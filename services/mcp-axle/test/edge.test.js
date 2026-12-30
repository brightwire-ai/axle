import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PREMIUM_MODEL_USE_SKILL,
  SHIPPED_SKILLS_REPO,
} from '../../control-api/src/shipped-skills-path.js';
import { OBSERVER_REPO_WRITE_TOOLS } from '../src/allowed-tools.js';
import { allowedToolNames, authorize, callTool, capabilities, toolCatalog } from '../src/edge.js';
import { EFFECTIVE_CAPABILITY_NOTE } from '../src/effective-capability-categories.js';
import { createEdgeServer, INITIALIZE_INSTRUCTIONS, toolContent } from '../src/server.js';

const principal = {
  subject: 'sub-1',
  email: 'casey@example.test',
  role: 'hub-admin',
  client: 'cursor',
};

test('docs_read and docs_list take repo from params or query and surface the control api error', async () => {
  const tools = toolCatalog();
  assert.match(
    tools.find((tool) => tool.name === 'docs_read').description,
    /query\.repo or params\.repo/,
  );
  assert.match(tools.find((tool) => tool.name === 'docs_list').description, /prefix/);
  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const query = new URL(url).searchParams;
    if (query.get('repo') === 'missing') {
      return {
        ok: false,
        status: 403,
        text: async () =>
          JSON.stringify({ error: 'repo missing is not in DIGEST_REPOS or DOCS_EXTRA_REPOS' }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ repo: 'brightwire-ai/axle', ok: true }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  await callTool(
    'docs_read',
    { params: { repo: 'axle' }, query: { path: 'docs/skills/hub-admin/work-continuity/SKILL.md' } },
    auth,
    deps,
  );
  await callTool(
    'docs_list',
    { params: { repo: 'axle' }, query: { prefix: 'docs/skills/hub-admin' } },
    auth,
    deps,
  );
  assert.equal(new URL(seen[0]).pathname, '/api/docs');
  assert.equal(new URL(seen[0]).searchParams.get('repo'), 'axle');
  assert.equal(
    new URL(seen[0]).searchParams.get('path'),
    'docs/skills/hub-admin/work-continuity/SKILL.md',
  );
  assert.equal(new URL(seen[1]).pathname, '/api/docs/list');
  assert.equal(new URL(seen[1]).searchParams.get('repo'), 'axle');
  assert.equal(new URL(seen[1]).searchParams.get('path'), 'docs/skills/hub-admin');
  assert.equal(new URL(seen[1]).searchParams.get('prefix'), null);
  await assert.rejects(
    () => callTool('docs_read', { query: { repo: 'missing', path: 'README.md' } }, auth, deps),
    (err) =>
      err.code === 'forbidden' &&
      /DIGEST_REPOS/.test(err.message) &&
      !/control api 403/.test(err.message),
  );
});

test('catalog is the reads plus one typed conversation tool', () => {
  const tools = toolCatalog();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes('operator_identity'));
  assert.ok(names.includes('tenants_list'));
  assert.equal(names.includes('requests_approve'), false);
  assert.equal(names.includes('requests_reject'), false);
  assert.equal(names.includes('requests_preview'), false);
  assert.equal(names.includes('requests_applied'), false);
  assert.equal(names.includes('requests_close'), false);
  assert.equal(names.filter((name) => name === 'requests_cancel').length, 1);
  const cancel = tools.find((tool) => tool.name === 'requests_cancel');
  assert.match(cancel.description, /pending requests only/);
  assert.match(cancel.description, /never approves/);
  assert.deepEqual(cancel.inputSchema.required, ['requestId', 'reason']);
  assert.equal(cancel.inputSchema.additionalProperties, false);
  assert.equal(cancel.inputSchema.properties.slug, undefined);
  assert.equal(names.includes('operator_queue'), false);
  assert.equal(names.includes('shell'), false);
  assert.equal(names.filter((name) => name === 'hub_conversation').length, 1);
  assert.equal(names.includes('planka_list_projects'), false);
  assert.equal(names.includes('planka_create_card'), false);
  assert.equal(names.includes('planka_delete_card'), false);
  assert.equal(names.includes('mattermost_status'), false);
  assert.equal(names.includes('mattermost_post'), false);
  assert.equal(names.includes('mention_queue_list'), false);
  assert.equal(names.includes('mention_queue_ack'), false);
  const conversation = tools.find((tool) => tool.name === 'hub_conversation');
  assert.match(conversation.description, /Hub Admin Assistant account/);
  assert.equal(conversation.description.includes('From the Hub Admin Assistant'), false);
  assert.equal(/footer/i.test(conversation.description), false);
  assert.deepEqual(conversation.inputSchema.required, ['persona', 'message']);
  assert.equal(conversation.inputSchema.additionalProperties, false);
  assert.equal(typeof conversation.inputSchema.properties.slug, 'object');
  assert.equal(conversation.inputSchema.properties.path, undefined);
  assert.equal(conversation.inputSchema.properties.command, undefined);
});

test('authorize refuses a missing token and a pass-through exchange', async () => {
  await assert.rejects(
    () => authorize('', { exchange: async () => ({}) }),
    /authentication required/,
  );
  await assert.rejects(
    () =>
      authorize('mcp-token', { exchange: async (token) => ({ principal, controlToken: token }) }),
    /refusing to pass the caller token/,
  );
});

test('a read tool calls the control API with the exchanged token only', async () => {
  const seen = [];
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const body = await callTool('tenants_get', { params: { slug: 'acme' } }, auth, {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization });
      return { ok: true, status: 200, text: async () => JSON.stringify({ slug: 'acme' }) };
    },
  });
  assert.deepEqual(body, { slug: 'acme' });
  assert.deepEqual(seen, [
    { url: 'http://control.internal/api/tenants/acme', authorization: 'Bearer api-token' },
  ]);
});

test('HTTP tools/list and identity do not reach the control API', async () => {
  let fetched = 0;
  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async () => ({ principal, controlToken: 'api-token' }),
    fetchImpl: async () => {
      fetched += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const meta = await fetch(`${base}/.well-known/oauth-protected-resource`);
    assert.equal(meta.status, 200);
    assert.equal((await meta.json()).resource, 'https://mcp.example.test');
    const denied = await fetch(`${base}/mcp`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(denied.status, 401);
    assert.equal(
      denied.headers.get('www-authenticate'),
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
    );
    assert.match((await denied.json()).error.message, /authentication required/);
    const listed = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const tools = (await listed.json()).result.tools.map((tool) => tool.name);
    assert.ok(tools.includes('operator_identity'));
    const who = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'operator_identity', arguments: {} },
      }),
    });
    const parsed = JSON.parse((await who.json()).result.content[0].text);
    assert.equal(parsed.principal.subject, 'sub-1');
    assert.equal(fetched, 0);
  } finally {
    server.close();
  }
});

function startServer(exchange) {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange,
    fetchImpl: async () => {
      throw new Error('control API must not be called');
    },
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const post = (base, body, headers = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('initialize without a token is a 401 challenge so clients start OAuth', async () => {
  const server = await startServer(async () => ({ principal, controlToken: 'api-token' }));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await post(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get('www-authenticate'),
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
    );
    const ok = await post(
      base,
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} },
      { authorization: 'Bearer mcp-token' },
    );
    assert.equal(ok.status, 200);
    // Fixture initialize result shape, recorded on card 1889324158475569044.
    assert.deepEqual((await ok.json()).result, {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'mcp-axle', version: '0.1.0' },
      instructions: INITIALIZE_INSTRUCTIONS,
    });
  } finally {
    server.close();
  }
});

test('initialize instructions name the shipped premium-model-use skill', () => {
  assert.match(INITIALIZE_INSTRUCTIONS, /docs_read/);
  assert.ok(
    INITIALIZE_INSTRUCTIONS.includes(
      `repo ${SHIPPED_SKILLS_REPO}, path ${PREMIUM_MODEL_USE_SKILL}`,
    ),
  );
  assert.equal(INITIALIZE_INSTRUCTIONS.includes('brightwire-ai'), false);
  assert.match(
    toolCatalog().find((tool) => tool.name === 'docs_read').description,
    /repo platform is the docs\/skills copy shipped with this hub/,
  );
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  assert.ok(readFileSync(join(root, PREMIUM_MODEL_USE_SKILL), 'utf8').length > 0);
});

test('a token the exchange rejects is a 401 invalid_token challenge', async () => {
  const server = await startServer(async () => {
    throw Object.assign(new Error('token exchange rejected the caller token (400)'), {
      code: 'unauthenticated',
    });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await post(
      base,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { authorization: 'Bearer expired' },
    );
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/);
  } finally {
    server.close();
  }
});

test('authorization-server metadata on this host redirects to the issuer discovery document', async () => {
  const server = await startServer(async () => ({ principal, controlToken: 'api-token' }));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const root = await fetch(`${base}/.well-known/oauth-authorization-server`, {
      redirect: 'manual',
    });
    assert.equal(root.status, 302);
    assert.equal(
      root.headers.get('location'),
      'https://auth.example.test/realms/hub/.well-known/openid-configuration',
    );
    assert.equal(root.headers.get('cache-control'), 'no-store');
    const suffixed = await fetch(`${base}/.well-known/oauth-authorization-server/mcp`, {
      redirect: 'manual',
    });
    assert.equal(suffixed.status, 302);
    assert.equal(
      suffixed.headers.get('location'),
      'https://auth.example.test/realms/hub/.well-known/openid-configuration',
    );
  } finally {
    server.close();
  }
});

test('notifications get 202, GET /mcp is 405, and path-suffixed metadata is served', async () => {
  const server = await startServer(async () => ({ principal, controlToken: 'api-token' }));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const note = await post(
      base,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { authorization: 'Bearer mcp-token' },
    );
    assert.equal(note.status, 202);
    const get = await fetch(`${base}/mcp`);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    const meta = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(meta.status, 200);
    assert.equal((await meta.json()).resource, 'https://mcp.example.test/mcp');
  } finally {
    server.close();
  }
});

test('hub conversation tool result fixture contains no chat token', async () => {
  const token = 'mm-chat-token-fixture-0123456789';
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const seen = [];
  const result = await callTool(
    'hub_conversation',
    { persona: 'reliability', message: 'Ship the migration.' },
    auth,
    {
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({
          url,
          method: init.method,
          authorization: init.headers.authorization,
          body: JSON.parse(init.body),
        });
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              conversationId: 'c1',
              person: 'casey@example.test',
              client: 'cursor',
              persona: 'reliability',
              sessionKey: 'agent:reliability:conversation:c1',
              correlationId: 'conversation:c1',
              threadId: `thread-1 ${token}`,
              chatToken: token,
              credential: token,
              nested: { mattermostToken: token },
            }),
        };
      },
    },
  );
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(result.conversationId, 'c1');
  assert.equal(result.persona, 'reliability');
  assert.equal(result.threadId, 'thread-1 [REDACTED]');
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/conversations',
      method: 'POST',
      authorization: 'Bearer api-token',
      body: { persona: 'reliability', message: 'Ship the migration.' },
    },
  ]);
  await assert.rejects(
    () =>
      callTool('hub_conversation', { persona: 'reliability', message: 'x', command: 'sh' }, auth, {
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /unexpected argument command/,
  );
  const spoke = [];
  await callTool(
    'hub_conversation',
    { persona: 'billing', slug: 'canary', message: 'Check the spoke invoice.' },
    auth,
    {
      controlApiBase: 'http://control.internal',
      // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
      fetchImpl: async (url, init) => {
        spoke.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({ conversationId: 'c2', persona: 'billing', threadId: 'thread-hub' }),
        };
      },
    },
  );
  assert.deepEqual(spoke, [
    { persona: 'billing', message: 'Check the spoke invoice.', slug: 'canary' },
  ]);
  await assert.rejects(
    () =>
      callTool('hub_conversation', { persona: 'billing', slug: 'Not A Slug', message: 'x' }, auth, {
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /slug must name a spoke/,
  );
});

test('hub conversation mode chat: schema, pass-through of mode and channel, unknown mode refused', async () => {
  const conversation = toolCatalog({}, principal).find((tool) => tool.name === 'hub_conversation');
  assert.deepEqual(conversation.inputSchema.properties.mode.enum, ['turn', 'chat']);
  assert.equal(conversation.inputSchema.properties.channel.type, 'string');
  assert.deepEqual(conversation.inputSchema.required, ['persona', 'message']);
  assert.match(conversation.description, /mode chat/);
  assert.match(conversation.description, /Hub Agent/);
  assert.match(conversation.description, /verify-turns/);
  assert.match(conversation.description, /does not verify a channel tool/);
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const sent = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({
            conversationId: 'c3',
            persona: 'antonio-admin',
            threadId: 'thread-hub',
            mode: 'chat',
          }),
      };
    },
  };
  const result = await callTool(
    'hub_conversation',
    {
      persona: 'antonio-admin',
      slug: 'brightwire',
      message: 'Say hi.',
      mode: 'chat',
      channel: 'brightwire/agent-tests',
    },
    auth,
    deps,
  );
  assert.equal(result.mode, 'chat');
  await callTool(
    'hub_conversation',
    { persona: 'reliability', message: 'Ship it.', mode: 'turn' },
    auth,
    deps,
  );
  assert.deepEqual(sent, [
    {
      persona: 'antonio-admin',
      message: 'Say hi.',
      slug: 'brightwire',
      mode: 'chat',
      channel: 'brightwire/agent-tests',
    },
    { persona: 'reliability', message: 'Ship it.', mode: 'turn' },
  ]);
  const never = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'hub_conversation',
        { persona: 'antonio-admin', slug: 'brightwire', message: 'x', mode: 'voice' },
        auth,
        never,
      ),
    /mode must be one of turn, chat/,
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_conversation',
        { persona: 'antonio-admin', slug: 'brightwire', message: 'x', channel: 'brightwire/hub' },
        auth,
        never,
      ),
    /channel is only used with mode chat/,
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_conversation',
        {
          persona: 'antonio-admin',
          slug: 'brightwire',
          message: 'x',
          mode: 'chat',
          channel: 'Town Square',
        },
        auth,
        never,
      ),
    /channel must look like/,
  );
  // The Control API refusal for the hub or a Teams-only spoke comes back as its code.
  await assert.rejects(
    () =>
      callTool('hub_conversation', { persona: 'reliability', message: 'x', mode: 'chat' }, auth, {
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => ({
          ok: false,
          status: 400,
          text: async () =>
            JSON.stringify({
              error:
                'mode chat is for a spoke with Mattermost and a Hub Agent; the hub uses mode turn',
              code: 'chat_mode_unavailable',
            }),
        }),
      }),
    (e) => e.code === 'chat_mode_unavailable' && /hub uses mode turn/.test(e.message),
  );
});

test('hub planka tools appear only when the edge flags are on, and destructive tools stay hidden', async () => {
  const { capabilities } = await import('../src/edge.js');
  const hidden = capabilities({});
  assert.equal(hidden.planka.enabled, false);
  assert.ok(hidden.withheld.some((tool) => tool.name === 'planka_create_card'));
  assert.ok(
    hidden.withheld.some((tool) => tool.name === 'planka_delete_card' && /approval/.test(tool.gap)),
  );
  const env = { MCP_AXLE_PLANKA_ENABLED: 'true', MCP_AXLE_PLANKA_ALLOW_WRITES: 'true' };
  const names = toolCatalog(env).map((tool) => tool.name);
  assert.ok(names.includes('planka_list_projects'));
  assert.ok(names.includes('planka_create_board_from_template'));
  assert.ok(names.includes('planka_create_card'));
  assert.ok(names.includes('deploy_seed_board'));
  assert.equal(
    toolCatalog({ MCP_AXLE_PLANKA_ENABLED: 'true' }).some(
      (tool) => tool.name === 'deploy_seed_board',
    ),
    false,
    'hidden while writes are off',
  );
  for (const name of ['planka_create_list', 'planka_update_list', 'planka_archive_list']) {
    assert.ok(names.includes(name), name);
    assert.ok(
      hidden.withheld.some((tool) => tool.name === name),
      `${name} hidden while writes are off`,
    );
  }
  const updateList = toolCatalog(env).find((tool) => tool.name === 'planka_update_list');
  assert.deepEqual(Object.keys(updateList.inputSchema.properties).sort(), [
    'listId',
    'name',
    'position',
  ]);
  assert.equal(updateList.inputSchema.additionalProperties, false);
  assert.equal(names.includes('planka_delete_card'), false);
  assert.ok(names.includes('planka_archive_board'), 'the edge-composed archive is a write');
  assert.ok(
    hidden.withheld.some(
      (tool) => tool.name === 'planka_archive_board' && /disabled/.test(tool.gap),
    ),
  );
  const archive = toolCatalog(env).find((tool) => tool.name === 'planka_archive_board');
  assert.deepEqual(archive.inputSchema.required, ['boardId', 'reason']);
  assert.deepEqual(archive.inputSchema.properties.reason.enum, [
    'epic_done',
    'all_cards_done',
    'idle',
    'superseded',
  ]);
  assert.equal(
    toolCatalog({ MCP_AXLE_PLANKA_ENABLED: 'true' }).some(
      (tool) => tool.name === 'planka_archive_board',
    ),
    false,
    'hidden while writes are off',
  );
  for (const name of [
    'planka_create_project',
    'planka_update_project',
    'planka_create_board',
    'planka_create_label',
    'planka_update_label',
    'planka_add_board_member',
    'planka_remove_board_member',
    'planka_add_project_manager',
    'planka_remove_project_manager',
    'planka_list_board_members',
  ]) {
    assert.ok(names.includes(name), name);
  }
  for (const name of [
    'planka_delete_list',
    'planka_delete_label',
    'planka_delete_board',
    'planka_delete_project',
  ]) {
    assert.equal(names.includes(name), false, name);
    assert.ok(
      capabilities(env).withheld.some((tool) => tool.name === name && /approval/.test(tool.gap)),
      name,
    );
  }
  const readOnly = toolCatalog({ MCP_AXLE_PLANKA_ENABLED: 'true' }).map((tool) => tool.name);
  assert.ok(readOnly.includes('planka_list_board_members'));
  assert.ok(
    readOnly.includes('planka_list_human_review'),
    'the edge-only Human Review read is shown with writes off',
  );
  assert.ok(
    readOnly.includes('planka_list_admin_review'),
    'the edge-only Admin Review read is shown with writes off',
  );
  const review = toolCatalog({ MCP_AXLE_PLANKA_ENABLED: 'true' }).find(
    (tool) => tool.name === 'planka_list_human_review',
  );
  assert.deepEqual(Object.keys(review.inputSchema.properties).sort(), [
    'limit',
    'minDays',
    'projectId',
    'withComments',
  ]);
  const mentions = toolCatalog({ MCP_AXLE_PLANKA_ENABLED: 'true' }).find(
    (tool) => tool.name === 'planka_list_mentions',
  );
  assert.ok(mentions.inputSchema.properties.forMe && mentions.inputSchema.properties.unanswered);
  assert.equal(readOnly.includes('planka_add_board_member'), false);
  const shown = capabilities(env);
  assert.equal(
    shown.planka.tools.find((tool) => tool.name === 'planka_delete_card').advertised,
    false,
  );
  assert.equal(
    shown.planka.tools.find((tool) => tool.name === 'planka_create_card').advertised,
    true,
  );
});

test('a hub planka call posts only the exchanged token and refuses destructive tools locally', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const env = { MCP_AXLE_PLANKA_ENABLED: 'true', MCP_AXLE_PLANKA_ALLOW_WRITES: 'true' };
  const seen = [];
  const body = await callTool(
    'planka_create_comment',
    { cardId: '501', text: '## REPORT\n\nok' },
    auth,
    {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
        return { ok: true, status: 200, text: async () => JSON.stringify({ commented: true }) };
      },
    },
  );
  assert.deepEqual(body, { commented: true });
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/planka',
      authorization: 'Bearer api-token',
      body: {
        name: 'planka_create_comment',
        arguments: { cardId: '501', text: '## REPORT\n\nok' },
      },
    },
  ]);
  await assert.rejects(
    () =>
      callTool('planka_delete_card', { cardId: '501' }, auth, {
        env,
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /withheld/,
  );
  seen.length = 0;
  await callTool('planka_archive_board', { boardId: '101', reason: 'idle', dryRun: true }, auth, {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ dryRun: true, eligible: false }),
      };
    },
  });
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/planka',
      body: {
        name: 'planka_archive_board',
        arguments: { boardId: '101', reason: 'idle', dryRun: true },
      },
    },
  ]);
  seen.length = 0;
  await callTool(
    'deploy_seed_board',
    { customer: 'Acme', profile: 'azure-customer', dryRun: true },
    auth,
    {
      env: { MCP_AXLE_PLANKA_ENABLED: 'true' },
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ dryRun: true, written: false }),
        };
      },
    },
  );
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/planka',
      body: {
        name: 'deploy_seed_board',
        arguments: { customer: 'Acme', profile: 'azure-customer', dryRun: true },
      },
    },
  ]);
  await assert.rejects(
    () =>
      callTool('planka_archive_board', { boardId: '101' }, auth, {
        env,
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /reason is required/,
  );
  for (const [name, args] of [
    ['planka_delete_board', { boardId: '101' }],
    ['planka_delete_project', { projectId: '11' }],
    ['planka_delete_list', { listId: '1001' }],
    ['planka_delete_label', { boardId: '101', labelId: '7' }],
  ]) {
    await assert.rejects(
      () =>
        callTool(name, args, auth, {
          env,
          controlApiBase: 'http://control.internal',
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        }),
      /withheld/,
    );
  }
  await assert.rejects(
    () =>
      callTool('planka_list_projects', {}, auth, {
        env: {},
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /MCP_AXLE_PLANKA_ENABLED/,
  );
  await assert.rejects(
    () =>
      callTool('planka_create_card', { listId: '1001', name: 'x', slug: 'acme' }, auth, {
        env,
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /unexpected argument slug/,
  );
});

test('a render result becomes an image block followed by the rest as text', async () => {
  assert.deepEqual(toolContent({ slug: 'acme' }), [{ type: 'text', text: '{"slug":"acme"}' }]);
  const content = toolContent({
    slug: 'acme',
    env: 'dev',
    image: { mimeType: 'image/png', base64: 'UE5H' },
    status: 200,
  });
  assert.deepEqual(content, [
    { type: 'image', data: 'UE5H', mimeType: 'image/png' },
    { type: 'text', text: '{"slug":"acme","env":"dev","status":200}' },
  ]);
  assert.equal(toolContent({ image: { base64: 'x' } })[0].mimeType, 'image/png');
  assert.equal(toolContent({ image: 'not-an-object' })[0].type, 'text');
});

test('hub mattermost tools appear only when the edge flags are on', async () => {
  const { capabilities } = await import('../src/edge.js');
  const hidden = capabilities({});
  assert.equal(hidden.mattermost.enabled, false);
  assert.ok(hidden.withheld.some((tool) => tool.name === 'mattermost_post'));
  assert.ok(hidden.withheld.some((tool) => tool.name === 'mattermost_list_channels'));
  const env = { MCP_AXLE_MATTERMOST_ENABLED: 'true', MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true' };
  const names = toolCatalog(env).map((tool) => tool.name);
  assert.ok(names.includes('mattermost_status'));
  assert.ok(names.includes('mattermost_list_channels'));
  assert.ok(names.includes('mattermost_list_mentions'));
  assert.ok(names.includes('mattermost_get_thread'));
  assert.ok(names.includes('mattermost_list_threads'));
  assert.ok(
    toolCatalog({ MCP_AXLE_MATTERMOST_ENABLED: 'true' }).some(
      (tool) => tool.name === 'mattermost_list_threads',
    ),
    'a read, shown with writes off',
  );
  const mentionTool = toolCatalog(env).find((tool) => tool.name === 'mattermost_list_mentions');
  assert.deepEqual(Object.keys(mentionTool.inputSchema.properties).sort(), [
    'channel',
    'limit',
    'since',
    'unanswered',
    'user',
  ]);
  assert.ok(names.includes('mattermost_post'));
  assert.ok(names.includes('mattermost_reply'));
  const shown = capabilities(env);
  assert.equal(
    shown.mattermost.tools.find((tool) => tool.name === 'mattermost_post').advertised,
    true,
  );
  const readsOnly = toolCatalog({ MCP_AXLE_MATTERMOST_ENABLED: 'true' }).map((tool) => tool.name);
  assert.ok(readsOnly.includes('mattermost_list_channels'));
  assert.ok(readsOnly.includes('mattermost_list_mentions'));
  assert.equal(readsOnly.includes('mattermost_post'), false);
});

test('mention queue tools are advertised only when the edge flag is on', async () => {
  const hidden = toolCatalog({});
  assert.equal(
    hidden.some((tool) => tool.name === 'mention_queue_list'),
    false,
  );
  assert.ok(
    capabilities({}).withheld.some(
      (tool) =>
        tool.name === 'mention_queue_ack' && /MCP_AXLE_MENTION_QUEUE_ENABLED/.test(tool.gap),
    ),
  );
  const env = { MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' };
  const names = toolCatalog(env).map((tool) => tool.name);
  assert.ok(names.includes('mention_queue_list'));
  assert.ok(names.includes('mention_queue_ack'));
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const seen = [];
  const listed = await callTool('mention_queue_list', { waitSeconds: 0, limit: 5 }, auth, {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ mentions: [], waitSeconds: 0 }),
      };
    },
  });
  assert.deepEqual(listed, { mentions: [], waitSeconds: 0 });
  assert.equal(seen[0].url, 'http://control.internal/api/hub/mentions');
  assert.equal(seen[0].authorization, 'Bearer api-token');
  assert.equal(seen[0].body.name, 'mention_queue_list');
  await callTool('mention_queue_list', { kind: 'issue.watch', limit: 5 }, auth, {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ mentions: [], waitSeconds: 0 }),
      };
    },
  });
  assert.equal(seen[1].body.arguments.kind, 'issue.watch');
  await callTool('mention_queue_list', { kind: 'plan.finished', limit: 5 }, auth, {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ mentions: [], waitSeconds: 0 }),
      };
    },
  });
  assert.equal(seen[2].body.arguments.kind, 'plan.finished');
  await assert.rejects(
    callTool('mention_queue_list', { kind: 'bogus.kind' }, auth, {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    callTool('mention_queue_ack', {}, auth, {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    callTool('mention_queue_list', {}, auth, {
      controlApiBase: 'http://control.internal',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    }),
    (err) => err.code === 'forbidden',
  );
});

test('a hub mattermost call posts only the exchanged token and refuses writes when off', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const env = { MCP_AXLE_MATTERMOST_ENABLED: 'true', MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true' };
  const seen = [];
  const body = await callTool(
    'mattermost_post',
    { channel: 'hub-ops', message: 'CANARY ok' },
    auth,
    {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
        return { ok: true, status: 200, text: async () => JSON.stringify({ postId: 'p1' }) };
      },
    },
  );
  assert.deepEqual(body, { postId: 'p1' });
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/mattermost',
      authorization: 'Bearer api-token',
      body: { name: 'mattermost_post', arguments: { channel: 'hub-ops', message: 'CANARY ok' } },
    },
  ]);
  await assert.rejects(
    () =>
      callTool('mattermost_list_channels', {}, auth, {
        env: {},
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /MCP_AXLE_MATTERMOST_ENABLED/,
  );
  await assert.rejects(
    () =>
      callTool('mattermost_post', { channel: 'hub-ops', message: 'x', token: 'nope' }, auth, {
        env,
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /unexpected argument token/,
  );
});

test('hub_chat_* follow the Mattermost flags on a Mattermost hub and replace mattermost_* on a Teams hub', async () => {
  const mm = toolCatalog({
    MCP_AXLE_MATTERMOST_ENABLED: 'true',
    MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true',
  }).map((tool) => tool.name);
  assert.ok(mm.includes('hub_chat_post') && mm.includes('mattermost_post'));
  assert.equal(
    toolCatalog({}).some((tool) => tool.name.startsWith('hub_chat_')),
    false,
  );
  const env = {
    MCP_AXLE_HUB_CHAT_PROVIDER: 'teams',
    MCP_AXLE_HUB_CHAT_ENABLED: 'true',
    MCP_AXLE_HUB_CHAT_ALLOW_WRITES: 'true',
    MCP_AXLE_MATTERMOST_ENABLED: 'true',
  };
  const names = toolCatalog(env).map((tool) => tool.name);
  for (const name of [
    'hub_chat_status',
    'hub_chat_list_channels',
    'hub_chat_get_thread',
    'hub_chat_post',
    'hub_chat_reply',
  ])
    assert.ok(names.includes(name), name);
  assert.equal(
    names.some((name) => name.startsWith('mattermost_')),
    false,
  );
  const caps = capabilities(env);
  assert.equal(caps.hubChat.provider, 'teams');
  assert.ok(
    caps.withheld.some((tool) => tool.name === 'mattermost_post' && /hub_chat_\*/.test(tool.gap)),
  );
  assert.match(
    toolCatalog(env).find((tool) => tool.name === 'hub_conversation').description,
    /Teams hub as the hub bot in the ops channel/,
  );
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const seen = [];
  const body = await callTool(
    'hub_chat_reply',
    { threadId: '19:ops@thread.tacv2;messageid=1700', message: 'ok' },
    auth,
    {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ provider: 'teams', postId: '1701' }),
        };
      },
    },
  );
  assert.deepEqual(body, { provider: 'teams', postId: '1701' });
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/chat',
      authorization: 'Bearer api-token',
      body: {
        name: 'hub_chat_reply',
        arguments: { threadId: '19:ops@thread.tacv2;messageid=1700', message: 'ok' },
      },
    },
  ]);
  await assert.rejects(
    () =>
      callTool('mattermost_post', { channel: 'hub-ops', message: 'x' }, auth, {
        env,
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /disabled/,
  );
  await assert.rejects(
    () =>
      callTool('hub_chat_post', { channel: 'hub-ops', message: 'x' }, auth, {
        env: { ...env, MCP_AXLE_HUB_CHAT_ALLOW_WRITES: 'false' },
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /MCP_AXLE_HUB_CHAT_ALLOW_WRITES/,
  );
});

test('request preview and decisions are advertised only to a hub-admin session', async () => {
  const { capabilities } = await import('../src/edge.js');
  const hidden = toolCatalog();
  assert.equal(
    hidden.some((tool) => tool.name === 'requests_preview'),
    false,
  );
  const off = capabilities();
  assert.deepEqual(off.decisions, []);
  assert.ok(off.withheld.some((tool) => tool.name === 'requests_preview'));
  assert.ok(
    off.withheld.some((tool) => tool.name === 'requests_approve' && /site-publish/.test(tool.gap)),
  );
  assert.ok(off.withheld.some((tool) => tool.name === 'pr_decide'));
  assert.equal(off.reads.includes('requests_preview'), false);

  const shown = toolCatalog({}, principal);
  for (const name of [
    'requests_preview',
    'requests_approve',
    'requests_reject',
    'requests_close',
    'requests_applied',
  ]) {
    assert.equal(shown.filter((tool) => tool.name === name).length, 1);
  }
  const close = shown.find((tool) => tool.name === 'requests_close');
  assert.deepEqual(close.inputSchema.required, ['id', 'closeReason', 'payloadHash', 'updatedAt']);
  assert.equal(close.inputSchema.additionalProperties, false);
  assert.deepEqual(close.inputSchema.properties.closeReason.enum, [
    'superseded',
    'tracked_elsewhere',
    'duplicate',
    'no_longer_needed',
    'completed_elsewhere',
    'other',
  ]);
  assert.match(close.description, /not a reject/);
  const approve = shown.find((tool) => tool.name === 'requests_approve');
  assert.deepEqual(approve.inputSchema.required, ['id', 'note', 'payloadHash', 'updatedAt']);
  assert.equal(approve.inputSchema.additionalProperties, false);
  assert.match(approve.description, /site-publish/);
  const on = capabilities({}, principal);
  assert.deepEqual(on.decisions, [
    'requests_preview',
    'requests_approve',
    'requests_reject',
    'requests_close',
    'requests_applied',
  ]);
  assert.equal(
    on.withheld.some((tool) => tool.name === 'requests_approve'),
    false,
  );
  assert.ok(on.withheld.some((tool) => tool.name === 'pr_decide'));

  const agent = { ...principal, kind: 'hub-agent', role: 'admin', binding: 'hub' };
  const spoke = { ...principal, kind: 'tenant', role: 'hub-admin', binding: 'tenant:ec' };
  const agentTools = toolCatalog({}, agent);
  assert.equal(
    agentTools.some((tool) => tool.name === 'requests_approve'),
    false,
  );
  assert.equal(
    agentTools.some((tool) => tool.name === 'requests_reject'),
    false,
  );
  assert.equal(
    agentTools.some((tool) => tool.name === 'requests_applied'),
    true,
  );
  assert.equal(agentTools.filter((tool) => tool.name === 'requests_preview').length, 1);
  assert.equal(agentTools.filter((tool) => tool.name === 'requests_close').length, 1);
  const agentClose = agentTools.find((tool) => tool.name === 'requests_close');
  assert.deepEqual(agentClose.inputSchema.required, [
    'id',
    'closeReason',
    'note',
    'payloadHash',
    'updatedAt',
  ]);
  assert.deepEqual(agentClose.inputSchema.properties.closeReason.enum, [
    'tracked_elsewhere',
    'completed_elsewhere',
    'duplicate',
    'superseded',
    'no_longer_needed',
  ]);
  assert.match(agentClose.description, /support/);
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'requests_approve'),
    false,
  );
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'requests_close'),
    false,
  );
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'requests_preview'),
    false,
  );
  assert.deepEqual(capabilities({}, agent).decisions, [
    'requests_preview',
    'requests_close',
    'requests_applied',
    'requests_needs_human',
  ]);
  const agentCaps = capabilities({}, agent);
  assert.equal(
    agentCaps.withheld.some((tool) => tool.name === 'requests_preview'),
    false,
  );
  assert.equal(
    agentCaps.withheld.some((tool) => tool.name === 'requests_close'),
    false,
  );
  assert.equal(
    agentCaps.withheld.some((tool) => tool.name === 'requests_applied'),
    false,
  );
  assert.ok(agentCaps.withheld.some((tool) => tool.name === 'requests_approve'));
  assert.deepEqual(capabilities({}, spoke).decisions, []);
});

test('requests_preview, requests_approve and requests_reject forward the revision and refuse other sessions', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({
      url,
      method: init.method || 'GET',
      authorization: init.headers.authorization,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (url.endsWith('/preview')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            id: '81bb51d9',
            kind: 'integration',
            payloadHash: 'a'.repeat(64),
            updatedAt: '2026-10-08T00:00:00.000Z',
            delegation: { policy: 'policies/delegation.yaml', inside: false },
            policyClassification: { mergeClass: 'b', coreApprovalRequired: false },
            mcpDecision: 'allowed',
          }),
      };
    }
    const parsed = init.body ? JSON.parse(init.body) : null;
    if (parsed && parsed.payloadHash !== 'a'.repeat(64)) {
      return {
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({ error: 'request changed since preview (payload hash); preview again' }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: '81bb51d9',
          slug: 'acme',
          kind: 'integration',
          status: 'approved',
          decidedBy: 'hub-admin:casey@example.test',
          decisionNote: 'grant the tool',
          approval: { channel: 'mcp', decision: 'approved', identity: 'casey@example.test' },
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const preview = await callTool('requests_preview', { id: '81bb51d9' }, auth, deps);
  assert.equal(preview.kind, 'integration');
  assert.equal(preview.delegation.inside, false);
  assert.equal(preview.payloadHash, 'a'.repeat(64));
  const decided = await callTool(
    'requests_approve',
    {
      id: '81bb51d9',
      note: 'grant the tool',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-08T00:00:00.000Z',
    },
    auth,
    deps,
  );
  assert.equal(decided.decidedBy, 'hub-admin:casey@example.test');
  assert.equal(decided.approval.channel, 'mcp');
  assert.equal(decided.approval.identity, undefined);
  assert.deepEqual(seen[0], {
    url: 'http://control.internal/api/requests/81bb51d9/preview',
    method: 'GET',
    authorization: 'Bearer api-token',
    body: null,
  });
  assert.equal(seen[1].url, 'http://control.internal/api/requests/81bb51d9/approve');
  assert.deepEqual(seen[1].body, {
    channel: 'mcp',
    note: 'grant the tool',
    payloadHash: 'a'.repeat(64),
    updatedAt: '2026-10-08T00:00:00.000Z',
  });
  await assert.rejects(
    () =>
      callTool(
        'requests_approve',
        {
          id: '81bb51d9',
          note: 'again',
          payloadHash: 'b'.repeat(64),
          updatedAt: '2026-10-08T00:00:00.000Z',
        },
        auth,
        deps,
      ),
    (err) => err.code === 'conflict' && /payload hash/.test(err.message),
  );
  await assert.rejects(
    () =>
      callTool(
        'requests_reject',
        {
          id: '81bb51d9',
          note: 'x',
          payloadHash: 'a'.repeat(64),
          updatedAt: '2026-10-08T00:00:00.000Z',
          slug: 'acme',
        },
        auth,
        {
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        },
      ),
    /unexpected argument slug/,
  );
  const agent = { ...principal, kind: 'hub-agent', role: 'admin', binding: 'hub' };
  const agentAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: agent, controlToken: 'api-token' }),
  });
  const agentPreview = await callTool('requests_preview', { id: '81bb51d9' }, agentAuth, deps);
  assert.equal(agentPreview.payloadHash, 'a'.repeat(64));
  await assert.rejects(
    () =>
      callTool(
        'requests_approve',
        {
          id: '81bb51d9',
          note: 'no',
          payloadHash: 'a'.repeat(64),
          updatedAt: '2026-10-08T00:00:00.000Z',
        },
        agentAuth,
        {
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        },
      ),
    /hub-admin session/,
  );
  const tenantAuth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'tenant', role: 'hub-admin', binding: 'tenant:ec' },
      controlToken: 'api-token',
    }),
  });
  await assert.rejects(
    () =>
      callTool('requests_preview', { id: '81bb51d9' }, tenantAuth, {
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /hub-admin session|hub agent/,
  );
  const caps = await callTool('operator_capabilities', {}, auth, {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  });
  assert.deepEqual(caps.decisions, [
    'requests_preview',
    'requests_approve',
    'requests_reject',
    'requests_close',
    'requests_applied',
  ]);
});

test('requests_cancel posts reason only and is hub-admin sessions only', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const seen = [];
  const body = await callTool(
    'requests_cancel',
    { requestId: '81bb51d9', reason: 'stale preview' },
    auth,
    {
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({
          url,
          method: init.method,
          authorization: init.headers.authorization,
          body: JSON.parse(init.body),
        });
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: '81bb51d9',
              slug: 'ec',
              status: 'cancelled',
              decidedBy: 'human:casey@example.test via cursor',
              decisionNote: 'stale preview',
              payload: { sha: 'secret-body' },
              approval: { token: 'should-not-leak' },
            }),
        };
      },
    },
  );
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/requests/81bb51d9/cancel',
      method: 'POST',
      authorization: 'Bearer api-token',
      body: { reason: 'stale preview' },
    },
  ]);
  assert.deepEqual(body, {
    id: '81bb51d9',
    slug: 'ec',
    status: 'cancelled',
    decidedBy: 'human:casey@example.test via cursor',
    decisionNote: 'stale preview',
  });
  assert.equal(JSON.stringify(body).includes('secret-body'), false);
  await assert.rejects(
    () =>
      callTool('requests_cancel', { requestId: '81bb51d9' }, auth, {
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /reason is required/,
  );
  await assert.rejects(
    () =>
      callTool('requests_cancel', { requestId: '81bb51d9', reason: 'x', slug: 'ec' }, auth, {
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /unexpected argument slug/,
  );
  const spoke = { ...principal, kind: 'hub-agent', role: 'admin', binding: 'hub' };
  const spokeAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: spoke, controlToken: 'api-token' }),
  });
  await assert.rejects(
    () =>
      callTool('requests_cancel', { requestId: '81bb51d9', reason: 'no' }, spokeAuth, {
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /hub-admin session/,
  );
  const tenant = { ...principal, kind: 'tenant', role: 'hub-admin', binding: 'tenant:ec' };
  const tenantAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: tenant, controlToken: 'api-token' }),
  });
  await assert.rejects(
    () =>
      callTool('requests_cancel', { requestId: '81bb51d9', reason: 'no' }, tenantAuth, {
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    /hub-admin session/,
  );
});

test('hub runners tools appear only when the edge flags are on', async () => {
  const { capabilities } = await import('../src/edge.js');
  const off = toolCatalog({}).map((tool) => tool.name);
  assert.equal(
    off.some((name) => name.startsWith('runners_')),
    false,
  );
  const hidden = capabilities({});
  assert.equal(hidden.runners.enabled, false);
  assert.ok(
    hidden.withheld.some(
      (tool) => tool.name === 'runners_create' && /MCP_AXLE_RUNNERS_ENABLED/.test(tool.gap),
    ),
  );
  const reads = toolCatalog({ MCP_AXLE_RUNNERS_ENABLED: 'true' }).map((tool) => tool.name);
  assert.ok(reads.includes('runners_get'));
  assert.ok(reads.includes('runners_list'));
  assert.equal(reads.includes('runners_create'), false);
  assert.ok(
    capabilities({ MCP_AXLE_RUNNERS_ENABLED: 'true' }).withheld.some(
      (tool) => tool.name === 'runners_create' && /MCP_AXLE_RUNNERS_ALLOW_WRITES/.test(tool.gap),
    ),
  );
  const writes = toolCatalog({
    MCP_AXLE_RUNNERS_ENABLED: 'true',
    MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
  });
  const create = writes.find((tool) => tool.name === 'runners_create');
  assert.ok(create);
  assert.deepEqual(create.inputSchema.required, ['card']);
  assert.equal(create.inputSchema.additionalProperties, false);
  assert.equal(create.inputSchema.properties.slug, undefined);
  assert.equal(create.inputSchema.properties.command, undefined);
  assert.equal(create.inputSchema.properties.pullRequest.type, 'boolean');
  assert.equal(create.inputSchema.properties.branch.type, 'string');
  assert.equal(create.inputSchema.required.includes('pullRequest'), false);
  assert.equal(create.inputSchema.required.includes('branch'), false);
  assert.equal(
    toolCatalog({ MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true' }).some(
      (tool) => tool.name === 'runners_create',
    ),
    false,
    'writes need enabled too',
  );
});

test('a hub runners call posts only the exchanged token and checks flags and arguments locally', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const env = { MCP_AXLE_RUNNERS_ENABLED: 'true', MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true' };
  const never = async () => {
    throw new Error('must not be called');
  };
  const args = { card: 'https://boards.example.test/cards/42' };
  const seen = [];
  const body = await callTool('runners_create', args, auth, {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: 'r1', status: 'queued' }),
      };
    },
  });
  assert.deepEqual(body, { id: 'r1', status: 'queued' });
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/runners',
      authorization: 'Bearer api-token',
      body: { name: 'runners_create', arguments: args },
    },
  ]);
  const deps = (e) => ({ env: e, controlApiBase: 'http://control.internal', fetchImpl: never });
  await assert.rejects(
    () => callTool('runners_create', args, auth, deps({ MCP_AXLE_RUNNERS_ENABLED: 'true' })),
    /MCP_AXLE_RUNNERS_ALLOW_WRITES/,
  );
  await assert.rejects(
    () => callTool('runners_list', {}, auth, deps({})),
    /MCP_AXLE_RUNNERS_ENABLED/,
  );
  const preview = { ...args, pullRequest: false, branch: 'site-preview/brightwire' };
  const previewSeen = [];
  await callTool('runners_create', preview, auth, {
    env,
    controlApiBase: 'http://control.internal',
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    fetchImpl: async (url, init) => {
      previewSeen.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: 'r2', status: 'queued', pullRequest: false }),
      };
    },
  });
  assert.deepEqual(previewSeen, [{ name: 'runners_create', arguments: preview }]);
  const tagSeen = [];
  const tagArgs = { ...args, pullRequest: false, branch: 'refs/tags/site-v1' };
  await callTool('runners_create', tagArgs, auth, {
    env,
    controlApiBase: 'http://control.internal',
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    fetchImpl: async (url, init) => {
      tagSeen.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  assert.deepEqual(
    tagSeen,
    [{ name: 'runners_create', arguments: tagArgs }],
    'the edge forwards a tag; the Control API refuses it',
  );
  const mainSeen = [];
  const mainArgs = { ...args, pullRequest: false, branch: 'main' };
  await callTool('runners_create', mainArgs, auth, {
    env,
    controlApiBase: 'http://control.internal',
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    fetchImpl: async (url, init) => {
      mainSeen.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => '{}' };
    },
  });
  assert.deepEqual(
    mainSeen,
    [{ name: 'runners_create', arguments: mainArgs }],
    'the edge forwards main; the Control API refuses it',
  );
  await assert.rejects(
    () => callTool('runners_create', { ...args, review: false }, auth, deps(env)),
    /review is not accepted/,
  );
  await assert.rejects(
    () => callTool('runners_create', { ...args, slug: 'acme' }, auth, deps(env)),
    /slug is not accepted/,
  );
  await assert.rejects(
    () => callTool('runners_create', { ...args, pullRequest: false }, auth, deps(env)),
    /branch is required/,
  );
  await assert.rejects(
    () => callTool('runners_create', { ...args, branch: 'main' }, auth, deps(env)),
    /branch is not accepted/,
  );
  await assert.rejects(
    () =>
      callTool(
        'runners_create',
        { ...args, task: { kind: 'llm', brief: 'x'.repeat(40) } },
        auth,
        deps(env),
      ),
    /task is not accepted/,
  );
  await assert.rejects(() => callTool('runners_create', {}, auth, deps(env)), /card is required/);
  await assert.rejects(() => callTool('runners_list', { limit: 51 }, auth, deps(env)), /above 50/);
  const refused = callTool('runners_get', { id: '00000000-0000-4000-8000-000000000000' }, auth, {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: 'repo has no policy' }),
    }),
  });
  await assert.rejects(refused, (err) => err.code === 'forbidden' && /no policy/.test(err.message));
});

test('tenants_diagnostic_run / _get: run-diagnostic only, hub-admin sessions only, secret fields dropped', async () => {
  const names = toolCatalog().map((tool) => tool.name);
  assert.equal(names.filter((name) => name === 'tenants_diagnostic_run').length, 1);
  assert.equal(names.filter((name) => name === 'tenants_diagnostic_get').length, 1);
  const run = toolCatalog().find((tool) => tool.name === 'tenants_diagnostic_run');
  assert.deepEqual(run.inputSchema.required, ['slug', 'reason']);
  assert.equal(
    run.inputSchema.properties.type,
    undefined,
    'the directive type is fixed, not an argument',
  );
  assert.equal(run.inputSchema.additionalProperties, false);

  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({
      url,
      method: init.method || 'GET',
      authorization: init.headers.authorization,
      body: init.body ? JSON.parse(init.body) : null,
    });
    return {
      ok: true,
      status: init.method === 'POST' ? 201 : 200,
      text: async () =>
        JSON.stringify({
          id: 'd2b1c3a4-0000-4000-8000-000000000001',
          slug: 'hub',
          type: 'run-diagnostic',
          status: 'done',
          params: { x: 1 },
          result: {
            gateway: { health: 'ok' },
            surface: {
              channels: [{ id: 'mattermost', connected: true, botToken: 'leak-me-please' }],
            },
          },
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const started = await callTool(
    'tenants_diagnostic_run',
    { slug: 'hub', reason: 'agent silent in Mattermost', ticket: 'MR05' },
    auth,
    deps,
  );
  assert.equal(started.id, 'd2b1c3a4-0000-4000-8000-000000000001');
  assert.equal(started.params, undefined);
  const read = await callTool(
    'tenants_diagnostic_get',
    { slug: 'hub', directiveId: started.id },
    auth,
    deps,
  );
  assert.equal(read.result.gateway.health, 'ok');
  assert.equal(read.result.surface.channels[0].connected, true);
  assert.equal(JSON.stringify(read).includes('leak-me-please'), false);
  assert.deepEqual(
    seen.map((s) => [s.method, s.url, s.authorization]),
    [
      ['POST', 'http://control.internal/api/tenants/hub/directives', 'Bearer api-token'],
      [
        'GET',
        `http://control.internal/api/tenants/hub/directives/${started.id}`,
        'Bearer api-token',
      ],
    ],
  );
  assert.deepEqual(seen[0].body, {
    type: 'run-diagnostic',
    reason: 'agent silent in Mattermost',
    ticket: 'MR05',
  });

  const never = {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'tenants_diagnostic_run',
        { slug: 'hub', reason: 'x', type: 'restart' },
        auth,
        never,
      ),
    /unexpected argument type/,
  );
  await assert.rejects(
    () => callTool('tenants_diagnostic_run', { slug: 'hub', reason: 'no' }, auth, never),
    /reason is required/,
  );
  await assert.rejects(
    () => callTool('tenants_diagnostic_run', { slug: '../hub', reason: 'probe it' }, auth, never),
    /slug must name a tenant/,
  );
  await assert.rejects(
    () => callTool('tenants_diagnostic_get', { slug: 'hub', directiveId: '../x' }, auth, never),
    /directiveId is required/,
  );
  for (const p of [
    { ...principal, kind: 'hub-agent', role: 'admin', binding: 'hub' },
    { ...principal, kind: 'human', role: 'spoke-admin', binding: 'tenant:ec' },
    { ...principal, kind: 'human', role: 'hub-admin', binding: 'tenant:ec' },
  ]) {
    const other = await authorize('mcp-token', {
      exchange: async () => ({ principal: p, controlToken: 'api-token' }),
    });
    await assert.rejects(
      () => callTool('tenants_diagnostic_run', { slug: 'ec', reason: 'probe it' }, other, never),
      /hub-admin session/,
    );
    await assert.rejects(
      () =>
        callTool('tenants_diagnostic_get', { slug: 'ec', directiveId: started.id }, other, never),
      /hub-admin session/,
    );
  }
});

test('requests_applied posts channel mcp with the preview revision to .../applied and refuses other sessions', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({
      url,
      method: init.method || 'GET',
      authorization: init.headers.authorization,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (url.endsWith('/applied') && JSON.parse(init.body).note.includes('budget')) {
      return {
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({
            error:
              'kind budget has an automated application path; approve it instead of marking it applied',
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: '1b41ee45',
          slug: 'brightwire',
          kind: 'support',
          status: 'applied',
          decidedBy: 'hub-admin:casey@example.test',
          decisionNote: 'closed PR #34',
          appliedAt: '2026-10-08T19:00:00.000Z',
          application: { mode: 'manual' },
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const tool = toolCatalog({}, { ...principal, kind: 'human', binding: 'hub' }).find(
    (t) => t.name === 'requests_applied',
  );
  assert.deepEqual(tool.inputSchema.required, ['id', 'note', 'payloadHash', 'updatedAt']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /no automated application path/);
  assert.match(tool.description, /site-publish/);
  const done = await callTool(
    'requests_applied',
    {
      id: '1b41ee45',
      note: 'closed PR #34',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-08T18:02:32.545Z',
    },
    auth,
    deps,
  );
  assert.equal(done.status, 'applied');
  assert.equal(done.decidedBy, 'hub-admin:casey@example.test');
  assert.equal(done.appliedAt, '2026-10-08T19:00:00.000Z');
  assert.deepEqual(seen[0], {
    url: 'http://control.internal/api/requests/1b41ee45/applied',
    method: 'POST',
    authorization: 'Bearer api-token',
    body: {
      channel: 'mcp',
      note: 'closed PR #34',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-08T18:02:32.545Z',
    },
  });
  await assert.rejects(
    () =>
      callTool(
        'requests_applied',
        {
          id: 'b1',
          note: 'raise the budget',
          payloadHash: 'a'.repeat(64),
          updatedAt: '2026-10-08T00:00:00.000Z',
        },
        auth,
        deps,
      ),
    (err) => err.code === 'conflict' && /automated application path/.test(err.message),
  );
  const never = {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'requests_applied',
        { id: '1b41ee45', note: 'ok', payloadHash: 'a'.repeat(64), updatedAt: 'x' },
        auth,
        never,
      ),
    /completed work/,
  );
  await assert.rejects(
    () =>
      callTool(
        'requests_applied',
        { id: '1b41ee45', note: 'closed', payloadHash: 'a'.repeat(64), updatedAt: 'x', slug: 'bw' },
        auth,
        never,
      ),
    /unexpected argument slug/,
  );
  for (const other of [
    { ...principal, kind: 'tenant', role: 'hub-admin', binding: 'tenant:ec' },
    { ...principal, kind: 'human', role: 'operator', binding: 'hub' },
    { ...principal, kind: 'human', role: 'hub-admin', binding: 'tenant:ec' },
  ]) {
    const otherAuth = await authorize('mcp-token', {
      exchange: async () => ({ principal: other, controlToken: 'api-token' }),
    });
    assert.equal(
      toolCatalog({}, other).some((t) => t.name === 'requests_applied'),
      false,
      `${other.kind}/${other.role}/${other.binding}`,
    );
    await assert.rejects(
      () =>
        callTool(
          'requests_applied',
          { id: '1b41ee45', note: 'closed PR #34', payloadHash: 'a'.repeat(64), updatedAt: 'x' },
          otherAuth,
          never,
        ),
      /hub-admin session/,
    );
  }
  assert.equal(seen.length, 2);
});

test('requests_close posts channel mcp with the preview revision and refuses other sessions', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({
      url,
      method: init.method || 'GET',
      authorization: init.headers.authorization,
      body: init.body ? JSON.parse(init.body) : null,
    });
    const parsed = init.body ? JSON.parse(init.body) : null;
    if (parsed && parsed.payloadHash !== 'a'.repeat(64)) {
      return {
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({ error: 'request changed since preview (payload hash); preview again' }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: '00000000-0000-0000-0000-000000000007',
          slug: 'tenant-d',
          kind: 'support',
          status: 'closed',
          decidedBy: 'hub-admin:casey@example.test',
          decisionNote: 'tracked on the fleet card',
          closeReason: 'tracked_elsewhere',
          trackingRef: 'https://boards.example.test/cards/1878',
          outcome:
            'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
          payload: { secret: 'must-not-leak' },
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const closed = await callTool(
    'requests_close',
    {
      id: '00000000-0000-0000-0000-000000000007',
      closeReason: 'tracked_elsewhere',
      note: 'tracked on the fleet card',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-09T00:00:00.000Z',
      trackingRef: 'https://boards.example.test/cards/1878',
    },
    auth,
    deps,
  );
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closeReason, 'tracked_elsewhere');
  assert.equal(closed.trackingRef, 'https://boards.example.test/cards/1878');
  assert.equal(
    closed.outcome,
    'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
  );
  assert.equal(closed.payload, undefined);
  assert.deepEqual(seen[0].body, {
    channel: 'mcp',
    closeReason: 'tracked_elsewhere',
    note: 'tracked on the fleet card',
    payloadHash: 'a'.repeat(64),
    updatedAt: '2026-10-09T00:00:00.000Z',
    trackingRef: 'https://boards.example.test/cards/1878',
  });
  assert.equal(
    seen[0].url,
    'http://control.internal/api/requests/00000000-0000-0000-0000-000000000007/close',
  );
  const withoutNote = await callTool(
    'requests_close',
    {
      id: '00000000-0000-0000-0000-000000000007',
      closeReason: 'duplicate',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-09T00:00:00.000Z',
    },
    auth,
    deps,
  );
  assert.equal(withoutNote.status, 'closed');
  assert.equal(seen[1].body.note, undefined);
  assert.equal(seen[1].body.trackingRef, undefined);
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        {
          id: '4651edb7',
          closeReason: 'duplicate',
          payloadHash: 'b'.repeat(64),
          updatedAt: '2026-10-09T00:00:00.000Z',
        },
        auth,
        deps,
      ),
    (err) => err.code === 'conflict' && /payload hash/.test(err.message),
  );
  const never = {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        { id: '4651edb7', closeReason: 'nope', payloadHash: 'a'.repeat(64), updatedAt: 'x' },
        auth,
        never,
      ),
    /closeReason/,
  );
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        {
          id: '4651edb7',
          closeReason: 'duplicate',
          payloadHash: 'a'.repeat(64),
          updatedAt: 'x',
          slug: 'ec',
        },
        auth,
        never,
      ),
    /unexpected argument slug/,
  );
  const tenant = { ...principal, kind: 'tenant', role: 'hub-admin', binding: 'tenant:ec' };
  const tenantAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: tenant, controlToken: 'api-token' }),
  });
  assert.equal(
    toolCatalog({}, tenant).some((t) => t.name === 'requests_close'),
    false,
  );
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        { id: '4651edb7', closeReason: 'duplicate', payloadHash: 'a'.repeat(64), updatedAt: 'x' },
        tenantAuth,
        never,
      ),
    /hub-admin session/,
  );

  const agent = {
    ...principal,
    kind: 'hub-agent',
    role: 'support',
    persona: 'carlos',
    binding: 'hub',
  };
  const agentAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: agent, controlToken: 'api-token' }),
  });
  const beforeAgent = seen.length;
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        {
          id: '4651edb7',
          closeReason: 'other',
          note: 'no',
          payloadHash: 'a'.repeat(64),
          updatedAt: 'x',
        },
        agentAuth,
        never,
      ),
    /closeReason/,
  );
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        { id: '4651edb7', closeReason: 'duplicate', payloadHash: 'a'.repeat(64), updatedAt: 'x' },
        agentAuth,
        never,
      ),
    /note is required/,
  );
  await assert.rejects(
    () =>
      callTool(
        'requests_close',
        {
          id: '4651edb7',
          closeReason: 'tracked_elsewhere',
          note: 'the card',
          payloadHash: 'a'.repeat(64),
          updatedAt: 'x',
          trackingRef: 'https://boards.example.test/cards/1878',
        },
        agentAuth,
        never,
      ),
    /trackingRef/,
  );
  const agentClosed = await callTool(
    'requests_close',
    {
      id: '4651edb7',
      closeReason: 'duplicate',
      note: 'same ticket',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-09T00:00:00.000Z',
    },
    agentAuth,
    deps,
  );
  assert.equal(agentClosed.status, 'closed');
  assert.equal(seen[beforeAgent].body.note, 'same ticket');
  assert.equal(seen[beforeAgent].body.closeReason, 'duplicate');
  assert.equal(seen[beforeAgent].body.channel, 'mcp');
  assert.equal(seen[beforeAgent].body.trackingRef, undefined);
});

test('tenants_pulse_render: hub-admin sessions only, typed arguments, image block first', async () => {
  const tool = toolCatalog().find((t) => t.name === 'tenants_pulse_render');
  assert.ok(tool, 'advertised');
  assert.deepEqual(tool.inputSchema.required, ['slug']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, authorization: init.headers.authorization, method: init.method || 'GET' });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          slug: 'hub',
          path: '/website',
          operator: 'casey@example.test',
          signedIn: true,
          image: { mimeType: 'image/png', base64: 'UE5H' },
          title: 'Pulse',
          text: 'Website',
          status: 200,
          consoleErrors: [],
          kind: 'public',
          extra: 'dropped',
        }),
    };
  };
  const out = await callTool(
    'tenants_pulse_render',
    { slug: 'hub', path: '/website', width: 390, fullPage: true },
    auth,
    { controlApiBase: 'http://control.internal', fetchImpl },
  );
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/tenants/hub/pulse-render?path=%2Fwebsite&width=390&fullPage=true',
      authorization: 'Bearer api-token',
      method: 'GET',
    },
  ]);
  assert.equal(out.extra, undefined);
  assert.equal(out.signedIn, true);
  const content = toolContent(out);
  assert.equal(content[0].type, 'image');
  assert.equal(content[0].data, 'UE5H');
  assert.equal(content[1].type, 'text');
  assert.match(content[1].text, /"title": ?"Pulse"/);

  const never = {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool('tenants_pulse_render', { slug: 'hub', path: 'https://evil.example/' }, auth, never),
    /path must be a Pulse path/,
  );
  await assert.rejects(
    () => callTool('tenants_pulse_render', { slug: 'hub', path: '//evil.example' }, auth, never),
    /path must be a Pulse path/,
  );
  await assert.rejects(
    () => callTool('tenants_pulse_render', { slug: 'hub', width: '390' }, auth, never),
    /width must be an integer/,
  );
  await assert.rejects(
    () => callTool('tenants_pulse_render', { slug: 'hub', ticket: 'x' }, auth, never),
    /unexpected argument ticket/,
  );
  for (const p of [
    { ...principal, kind: 'hub-agent', role: 'admin', binding: 'hub' },
    { ...principal, kind: 'human', role: 'spoke-admin', binding: 'tenant:ec' },
    { ...principal, kind: 'human', role: 'hub-admin', binding: 'tenant:ec' },
  ]) {
    const other = await authorize('mcp-token', {
      exchange: async () => ({ principal: p, controlToken: 'api-token' }),
    });
    await assert.rejects(
      () => callTool('tenants_pulse_render', { slug: 'ec' }, other, never),
      /hub-admin session/,
    );
  }
});

test('secret entry: no tool sends a secret value; the value write route is not on the MCP edge for any session', async () => {
  const sessions = [
    null,
    principal,
    { ...principal, binding: 'hub' },
    { ...principal, role: 'spoke-admin', binding: 'tenant:acme' },
  ];
  const flags = {
    MCP_AXLE_PLANKA_ENABLED: 'true',
    MCP_AXLE_PLANKA_ALLOW_WRITES: 'true',
    MCP_AXLE_MATTERMOST_ENABLED: 'true',
    MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true',
    MCP_AXLE_RUNNERS_ENABLED: 'true',
    MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
  };
  for (const env of [{}, flags]) {
    for (const session of sessions) {
      for (const tool of toolCatalog(env, session)) {
        assert.equal(/secrets?_value|secret_entry|value_set/.test(tool.name), false, tool.name);
        assert.equal(/\/value\b/.test(tool.description || ''), false, tool.name);
        assert.equal(
          Object.hasOwn(tool.inputSchema?.properties || {}, 'value'),
          false,
          `${tool.name} takes no value field`,
        );
      }
    }
  }
  // The contract row exists (Pulse uses it) but is a POST, so the read edge never serves it, and calling it by name fails.
  const fetchImpl = async () => assert.fail('no Control API call for an unknown tool');
  await assert.rejects(
    callTool(
      'secrets_value_set',
      { params: { name: 'tenant--acme--K' } },
      { controlToken: 'control-token', principal },
      { fetchImpl, controlApiBase: 'http://control-api' },
    ),
    (err) => err.code === 'forbidden' && /unknown or withheld tool/.test(err.message),
  );
});

test('hub repo writes are catalogued for hub agents, withheld from spoke principals, and forward the audit line', async () => {
  const names = toolCatalog().map((tool) => tool.name);
  assert.ok(names.includes('repos_pulls'));
  assert.ok(names.includes('repos_pull'));
  assert.ok(names.includes('repos_pull_merge'));
  const pulls = toolCatalog().find((tool) => tool.name === 'repos_pulls');
  assert.match(pulls.description, /page/);
  assert.match(pulls.description, /per_page/);
  const merge = toolCatalog().find((tool) => tool.name === 'repos_pull_merge');
  assert.equal(merge.inputSchema.additionalProperties, false);
  assert.deepEqual(merge.inputSchema.required, ['repo', 'number', 'audit']);
  assert.match(merge.description, /does not widen auto-merge/);

  const spoke = { kind: 'tenant', role: 'spoke-admin', binding: 'tenant:acme' };
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'repos_pull_merge'),
    false,
  );
  assert.deepEqual(capabilities({}, spoke).repoWrites, []);
  assert.ok(capabilities({}, spoke).withheld.some((tool) => tool.name === 'repos_pull_merge'));
  assert.deepEqual(capabilities().repoWrites, []);
  assert.equal(capabilities().catalog.authoritative, false);
  assert.ok(capabilities().catalog.repoWrites.includes('repos_comment'));
  assert.ok(capabilities().catalog.repoWrites.includes('repos_pull_merge'));

  const auth = {
    principal: { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' },
    controlToken: 'api-token',
  };
  assert.ok(capabilities({}, auth.principal).repoWrites.includes('repos_comment'));
  assert.ok(capabilities({}, auth.principal).repoWrites.includes('repos_pull_merge'));
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({
      url,
      method: init.method,
      audit: init.headers['x-axle-hub-agent-audit'],
      body: JSON.parse(init.body),
    });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ number: 254, state: 'closed' }),
    };
  };
  const out = await callTool(
    'repos_pull_state',
    {
      repo: 'agent-packs',
      number: '254',
      state: 'closed',
      audit: 'Hub agent (Carlos) for Casey',
    },
    auth,
    { controlApiBase: 'http://control.internal', fetchImpl },
  );
  assert.equal(out.state, 'closed');
  assert.equal(seen[0].url, 'http://control.internal/api/repos/agent-packs/pulls/254');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].audit, 'Hub agent (Carlos) for Casey');
  assert.deepEqual(seen[0].body, { state: 'closed' });

  const never = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'repos_pull_merge',
        { repo: 'agent-packs', number: '254', audit: 'Hub agent (Carlos) for Casey' },
        { principal: spoke, controlToken: 't' },
        never,
      ),
    /spoke agents/,
  );

  const queried = [];
  await callTool(
    'repos_pulls',
    { params: { repo: 'axle' }, query: { state: 'all', page: 2, per_page: 100 } },
    auth,
    {
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url) => {
        queried.push(url);
        return { ok: true, status: 200, text: async () => JSON.stringify({ count: 0, pulls: [] }) };
      },
    },
  );
  assert.match(queried[0], /\/api\/repos\/axle\/pulls\?/);
  assert.match(queried[0], /state=all/);
  assert.match(queried[0], /page=2/);
  assert.match(queried[0], /per_page=100/);

  assert.ok(names.includes('repos_pulls_overview'));
  const overview = toolCatalog().find((tool) => tool.name === 'repos_pulls_overview');
  assert.match(overview.description, /Read-only/);
  await callTool('repos_pulls_overview', { query: { stale_days: '21', detail: 'false' } }, auth, {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      queried.push({ url, method: init?.method || 'GET' });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ counts: { open: 0 }, pulls: [] }),
      };
    },
  });
  assert.match(queried[1].url, /\/api\/repos\/pulls-overview\?/);
  assert.match(queried[1].url, /stale_days=21/);
  assert.equal(queried[1].method, 'GET');
});

test('repos_issue_create: hub tool forwards title, body, labels and requestId with the audit line; spokes do not see it', async () => {
  const names = toolCatalog().map((tool) => tool.name);
  assert.ok(names.includes('repos_issue_create'));
  const create = toolCatalog().find((tool) => tool.name === 'repos_issue_create');
  assert.equal(create.inputSchema.additionalProperties, false);
  assert.deepEqual(create.inputSchema.required, ['repo', 'title', 'body', 'audit']);
  assert.match(create.description, /REPOS_ISSUE_ALLOWLIST/);
  assert.match(create.description, /hub_issue_file/);
  assert.match(create.description, /bare name axle/);
  assert.match(create.inputSchema.properties.repo.description, /Pass axle/);
  assert.match(create.inputSchema.properties.repo.description, /Do not pass owner\/name/);

  const spoke = { kind: 'tenant', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme' };
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'repos_issue_create'),
    false,
  );
  assert.ok(capabilities({}, spoke).withheld.some((tool) => tool.name === 'repos_issue_create'));

  const auth = {
    principal: { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' },
    controlToken: 'api-token',
  };
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({
      url,
      method: init.method,
      audit: init.headers['x-axle-hub-agent-audit'],
      body: JSON.parse(init.body),
    });
    return {
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({
          repo: 'brightwire-ai/axle',
          number: 1439,
          url: 'https://github.com/brightwire-ai/axle/issues/1439',
          labels: ['bug'],
          audit: 'Hub agent (Carlos) for Casey',
        }),
    };
  };
  const out = await callTool(
    'repos_issue_create',
    {
      repo: 'axle',
      title: 'Pulse dashboard 500s on save',
      body: 'Steps: ...',
      labels: ['bug'],
      requestId: '81bb51d9',
      audit: 'Hub agent (Carlos) for Casey',
    },
    auth,
    { controlApiBase: 'http://control.internal', fetchImpl },
  );
  assert.equal(out.number, 1439);
  assert.match(out.url, /brightwire-ai\/axle\/issues\/1439/);
  assert.equal(seen[0].url, 'http://control.internal/api/repos/axle/issues');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].audit, 'Hub agent (Carlos) for Casey');
  assert.deepEqual(seen[0].body, {
    title: 'Pulse dashboard 500s on save',
    body: 'Steps: ...',
    labels: ['bug'],
    requestId: '81bb51d9',
  });

  const never = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'repos_issue_create',
        {
          repo: 'brightwire-ai/axle',
          title: 't',
          body: 'b',
          audit: 'Hub agent (Carlos) for Casey',
        },
        auth,
        never,
      ),
    /missing or invalid path param repo/,
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_issue_create',
        { repo: 'axle', title: 't', body: 'b', audit: 'Hub agent (Carlos) for Casey' },
        { principal: spoke, controlToken: 't' },
        never,
      ),
    /spoke agents/,
  );

  // Hub-bound service account (role '') files issues as itself (no audit line), matching control-api hubIssueCaller.
  const assistant = {
    kind: 'service-account',
    role: '',
    scopes: [],
    binding: 'hub',
    client: 'grok-bot',
    subject: 'sa',
  };
  const assistantTool = toolCatalog({}, assistant).find(
    (tool) => tool.name === 'repos_issue_create',
  );
  assert.ok(assistantTool, 'a hub admin assistant sees repos_issue_create');
  assert.equal(Object.hasOwn(assistantTool.inputSchema.properties, 'audit'), false);
  assert.ok(allowedToolNames({}, assistant).includes('repos_issue_create'));
  const assistantSeen = [];
  await callTool(
    'repos_issue_create',
    { repo: 'axle', title: 't', body: 'b' },
    { principal: assistant, controlToken: 'sa-token' },
    {
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        assistantSeen.push({
          url,
          audit: init.headers['x-axle-hub-agent-audit'],
          body: JSON.parse(init.body),
        });
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              repo: 'brightwire-ai/axle',
              number: 1,
              url: 'https://github.com/brightwire-ai/axle/issues/1',
              labels: ['from:hub'],
            }),
        };
      },
    },
  );
  assert.equal(assistantSeen[0].url, 'http://control.internal/api/repos/axle/issues');
  assert.equal(assistantSeen[0].audit, undefined);
  assert.deepEqual(assistantSeen[0].body, { title: 't', body: 'b' });
  // A plain spoke agent is not offered the hub tool.
  assert.equal(
    allowedToolNames(
      {},
      { kind: 'tenant', role: 'spoke-user', binding: 'tenant:acme', slug: 'acme' },
    ).includes('repos_issue_create'),
    false,
  );
});

test('hub_issue_file / hub_issue_status: spoke principals only, slug from the principal, repo never an argument', async () => {
  const spoke = {
    kind: 'tenant',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    slug: 'acme',
    persona: 'main',
  };
  const catalog = toolCatalog({}, spoke);
  const file = catalog.find((tool) => tool.name === 'hub_issue_file');
  const status = catalog.find((tool) => tool.name === 'hub_issue_status');
  assert.ok(file);
  assert.ok(status);
  assert.deepEqual(file.inputSchema.required, ['title', 'body']);
  assert.deepEqual(Object.keys(file.inputSchema.properties), ['title', 'body']);
  assert.equal(file.inputSchema.additionalProperties, false);
  assert.match(file.description, /from:<spoke>/);
  assert.match(file.description, /hub support request/);
  assert.deepEqual(status.inputSchema.properties, {});

  // Not a spoke tool for anyone else, and not in the spoke's allowed list by accident.
  for (const other of [
    { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'casey@example.test', subject: 's' },
    { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' },
  ]) {
    assert.equal(
      toolCatalog({}, other).some((tool) => tool.name === 'hub_issue_file'),
      false,
      other.role || other.kind,
    );
    assert.ok(
      capabilities({}, other).withheld.some((tool) => tool.name === 'hub_issue_file'),
      other.role || other.kind,
    );
  }
  assert.ok(allowedToolNames({}, spoke).includes('hub_issue_file'));
  assert.ok(allowedToolNames({}, spoke).includes('hub_issue_status'));
  for (const name of [
    'hub_repo_tree',
    'hub_repo_file',
    'hub_repo_search',
    'hub_issues',
    'hub_issue',
    'hub_repo_pull',
    'hub_repo_pull_diff',
    'hub_repo_comments',
    'hub_repo_comment',
    'hub_repo_comment_create',
    'hub_repo_comment_update',
    'hub_repo_comment_delete',
    'hub_repo_labels',
  ]) {
    assert.ok(
      catalog.some((tool) => tool.name === name),
      name,
    );
    assert.ok(allowedToolNames({}, spoke).includes(name), name);
    assert.equal(
      allowedToolNames(
        {},
        {
          kind: 'human',
          role: 'hub-admin',
          binding: 'hub',
          email: 'casey@example.test',
          subject: 's',
        },
      ).includes(name),
      false,
      name,
    );
  }
  assert.equal(
    allowedToolNames({}, spoke).includes('repos_file'),
    false,
    'a spoke does not get the hub repo catalog',
  );
  assert.equal(allowedToolNames({}, spoke).includes('repos_comment'), false);
  assert.equal(
    allowedToolNames(
      {},
      {
        kind: 'human',
        role: 'hub-admin',
        binding: 'hub',
        email: 'casey@example.test',
        subject: 's',
      },
    ).includes('hub_issue_file'),
    false,
  );
  assert.deepEqual(capabilities({}, spoke).spokeIssue, [
    'hub_issue_file',
    'hub_issue_status',
    'hub_repo_tree',
    'hub_repo_file',
    'hub_repo_search',
    'hub_issues',
    'hub_issue',
    'hub_repo_pull',
    'hub_repo_pull_diff',
    'hub_repo_comments',
    'hub_repo_comment',
    'hub_repo_comment_create',
    'hub_repo_comment_update',
    'hub_repo_comment_delete',
    'hub_repo_labels',
  ]);
  assert.deepEqual(capabilities({}, spoke).repoWrites, [], 'a spoke gets no hub repo write');
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'repos_issue_create'),
    false,
  );

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({
      url,
      method: init.method,
      authorization: init.headers.authorization,
      persona: init.headers['x-axle-persona'],
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (init.method === 'GET') {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            slug: 'acme',
            count: 1,
            issues: [
              {
                requestId: 'r1',
                requestStatus: 'open',
                repo: 'brightwire-ai/axle',
                number: 1439,
                url: 'https://github.com/brightwire-ai/axle/issues/1439',
                filedBy: 'tenant:acme/main',
              },
            ],
            path: 'README.md',
            text: 'hello',
          }),
      };
    }
    return {
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({
          repo: 'brightwire-ai/axle',
          number: 1439,
          url: 'https://github.com/brightwire-ai/axle/issues/1439',
          labels: ['from:acme'],
          requestId: 'r1',
          requestStatus: 'open',
          remainingToday: 9,
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const auth = { principal: spoke, controlToken: 'tenant-token' };
  const out = await callTool(
    'hub_issue_file',
    { title: 'Runner briefs stall on retry', body: 'What happened ...' },
    auth,
    deps,
  );
  assert.equal(out.number, 1439);
  assert.equal(out.repo, 'brightwire-ai/axle');
  assert.deepEqual(out.labels, ['from:acme']);
  assert.equal(out.requestId, 'r1');
  assert.equal(seen[0].url, 'http://control.internal/api/tenants/acme/hub-issue');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].authorization, 'Bearer tenant-token');
  assert.equal(seen[0].persona, 'main');
  assert.deepEqual(seen[0].body, {
    title: 'Runner briefs stall on retry',
    body: 'What happened ...',
  });

  const listed = await callTool('hub_issue_status', {}, auth, deps);
  assert.equal(listed.count, 1);
  assert.equal(listed.issues[0].number, 1439);
  assert.equal(seen[1].url, 'http://control.internal/api/tenants/acme/hub-issue');
  assert.equal(seen[1].method, 'GET');
  assert.equal(seen[1].body, null);

  const pullUrl = await callTool(
    'hub_repo_pull',
    { number: 2285, repo: 'brightwire-ai/axle' },
    auth,
    deps,
  );
  assert.equal(pullUrl.text, 'hello');
  assert.equal(
    seen.at(-1).url,
    'http://control.internal/api/tenants/acme/hub-repo/pulls/2285?repo=brightwire-ai%2Faxle',
  );
  assert.equal(seen.at(-1).method, 'GET');
  const read = await callTool('hub_repo_file', { path: 'README.md', ref: 'main' }, auth, deps);
  assert.equal(read.text, 'hello');
  assert.equal(read.path, 'README.md');
  assert.equal(
    seen[3].url,
    'http://control.internal/api/tenants/acme/hub-repo/file?path=README.md&ref=main',
  );
  assert.equal(seen[3].method, 'GET');

  const commented = await callTool(
    'hub_repo_comment_create',
    { number: 2285, body: 'A note for the maintainer', repo: 'brightwire-ai/axle' },
    auth,
    deps,
  );
  assert.equal(commented.number, 1439);
  assert.equal(seen.at(-1).method, 'POST');
  assert.equal(
    seen.at(-1).url,
    'http://control.internal/api/tenants/acme/hub-repo/issues/2285/comments?repo=brightwire-ai%2Faxle',
  );
  assert.deepEqual(seen.at(-1).body, { body: 'A note for the maintainer' });
  assert.equal(seen.at(-1).persona, 'main');
  const removed = await callTool('hub_repo_comment_delete', { id: 9001 }, auth, deps);
  assert.equal(removed.number, 1439);
  assert.equal(seen.at(-1).method, 'DELETE');
  assert.equal(seen.at(-1).body, null);
  assert.equal(seen.at(-1).url, 'http://control.internal/api/tenants/acme/hub-repo/comments/9001');

  const never = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () => callTool('hub_repo_file', { path: 'README.md', repo: 'axle' }, auth, never),
    /unexpected argument repo/,
  );
  await assert.rejects(
    () => callTool('hub_issues', { state: 'all' }, auth, never),
    /unexpected argument state/,
  );
  for (const other of [
    { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'casey@example.test', subject: 's' },
    { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' },
  ]) {
    await assert.rejects(
      () =>
        callTool(
          'hub_issue_file',
          { title: 't', body: 'b' },
          { principal: other, controlToken: 't' },
          never,
        ),
      /spoke tool/,
    );
    await assert.rejects(
      () => callTool('hub_issue_status', {}, { principal: other, controlToken: 't' }, never),
      /spoke tool/,
    );
  }
  // A spoke principal that does not name a tenant never reaches the Control API.
  await assert.rejects(
    () =>
      callTool(
        'hub_issue_file',
        { title: 't', body: 'b' },
        { principal: { kind: 'tenant', binding: 'hub' }, controlToken: 't' },
        never,
      ),
    /does not name a tenant/,
  );
  // The repo is not an argument, and the control API's 429 (rate cap) travels with its message.
  await assert.rejects(
    () => callTool('hub_issue_file', { title: 't', body: 'b', repo: 'axle' }, auth, never),
    /unexpected argument repo/,
  );
  let capped;
  try {
    await callTool('hub_issue_file', { title: 't', body: 'b' }, auth, {
      controlApiBase: 'http://control.internal',
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: 'spoke acme filed 10 issues today (cap 10)' }),
      }),
    });
    assert.fail('the rate cap refusal must throw');
  } catch (err) {
    capped = err;
  }
  assert.equal(capped.code, 'rate_limited');
  assert.match(capped.message, /cap 10/);
});

test('repos_issue_comment: forwards number and body, assistant has no audit line, spokes do not see it', async () => {
  const auth = {
    principal: { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' },
    controlToken: 'api-token',
  };
  const tool = toolCatalog({}, auth.principal).find((item) => item.name === 'repos_issue_comment');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['repo', 'number', 'body', 'audit']);
  assert.match(tool.description, /REPOS_ISSUE_COMMENT_CALLERS/);
  const seen = [];
  const out = await callTool(
    'repos_issue_comment',
    {
      repo: 'axle',
      number: '1439',
      body: 'adopted on this edge',
      audit: 'Hub agent (Carlos) for Casey',
    },
    auth,
    {
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({
          url,
          method: init.method,
          audit: init.headers['x-axle-hub-agent-audit'],
          body: JSON.parse(init.body),
        });
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              repo: 'brightwire-ai/axle',
              number: 1439,
              id: 9,
              url: 'https://github.com/brightwire-ai/axle/issues/1439#issuecomment-9',
            }),
        };
      },
    },
  );
  assert.equal(out.id, 9);
  assert.equal(seen[0].url, 'http://control.internal/api/repos/axle/issues/1439/coordination');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].audit, 'Hub agent (Carlos) for Casey');
  assert.deepEqual(seen[0].body, { body: 'adopted on this edge' });
  const spoke = { kind: 'tenant', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme' };
  assert.equal(
    toolCatalog({}, spoke).some((item) => item.name === 'repos_issue_comment'),
    false,
  );
  const assistant = {
    kind: 'service-account',
    role: '',
    scopes: [],
    binding: 'hub',
    client: 'grok-bot',
    subject: 'sa',
  };
  const assistantTool = toolCatalog({}, assistant).find(
    (item) => item.name === 'repos_issue_comment',
  );
  assert.equal(Object.hasOwn(assistantTool.inputSchema.properties, 'audit'), false);
  await assert.rejects(
    () =>
      callTool(
        'repos_issue_comment',
        {
          repo: 'axle',
          number: '1',
          body: 'x',
          action: 'close',
          audit: 'Hub agent (Carlos) for Casey',
        },
        auth,
        {
          controlApiBase: 'http://control.internal',
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        },
      ),
    /unexpected argument action/,
  );
});

test('repos_issue_create maps a daily-cap 429 to rate_limited', async () => {
  const auth = {
    principal: { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' },
    controlToken: 'api-token',
  };
  let capped;
  try {
    await callTool(
      'repos_issue_create',
      {
        repo: 'axle',
        title: 't',
        body: 'b',
        audit: 'Hub agent (Carlos) for Casey',
      },
      auth,
      {
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => ({
          ok: false,
          status: 429,
          text: async () => JSON.stringify({ error: 'caller hub filed 10 issues today (cap 10)' }),
        }),
      },
    );
    assert.fail('the rate cap refusal must throw');
  } catch (err) {
    capped = err;
  }
  assert.equal(capped.code, 'rate_limited');
  assert.match(capped.message, /cap 10/);
});

test('hub-admin person: every hub repo write including repos_pull_merge, no audit field; spoke admin, spoke user, and tenant do not see merge', async () => {
  const human = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@example.test',
    subject: 's',
  };
  const writes = toolCatalog({}, human).filter(
    (tool) =>
      /^repos_(comment|pull_|branch_create|issue_|labels)/.test(tool.name) &&
      ![
        'repos_pull_comments',
        'repos_pull_diff',
        'repos_pull_files',
        'repos_pull_reviews',
        'repos_pulls',
        'repos_pull',
        'repos_issues',
        'repos_issue',
        'repos_issue_comments',
      ].includes(tool.name),
  );
  assert.deepEqual(
    writes.map((tool) => tool.name),
    [
      'repos_comment',
      'repos_issue_create',
      'repos_issue_comment',
      'repos_pull_open',
      'repos_pull_state',
      'repos_pull_draft',
      'repos_pull_ready',
      'repos_pull_reviewers',
      'repos_pull_review',
      'repos_labels',
      'repos_pull_update_branch',
      'repos_branch_create',
      'repos_pull_merge',
    ],
  );
  for (const tool of writes)
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'audit'), false, tool.name);
  const merge = writes.find((tool) => tool.name === 'repos_pull_merge');
  assert.match(merge.description, /does not widen auto-merge/);
  assert.match(merge.description, /hub-admin human/);
  assert.deepEqual(merge.inputSchema.required, ['repo', 'number']);
  assert.deepEqual(
    capabilities({}, human).repoWrites,
    writes.map((tool) => tool.name),
  );
  assert.equal(
    capabilities({}, human).withheld.some((tool) => tool.name === 'repos_pull_merge'),
    false,
  );
  assert.deepEqual(
    toolCatalog().find((tool) => tool.name === 'repos_comment').inputSchema.required,
    ['repo', 'number', 'body', 'audit'],
  );
  assert.ok(
    toolCatalog({}, { kind: 'hub-agent', role: 'admin', persona: 'carlos', binding: 'hub' }).some(
      (tool) => tool.name === 'repos_pull_merge',
    ),
  );
  assert.deepEqual(capabilities({}, { kind: 'human', binding: 'unknown' }).repoWrites, []);
  for (const principal of [
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', email: 'it@acme.example' },
    { kind: 'human', role: 'spoke-user', binding: 'tenant:acme', email: 'pat@acme.example' },
    { kind: 'tenant', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme' },
  ]) {
    assert.equal(
      toolCatalog({}, principal).some((tool) => tool.name === 'repos_pull_merge'),
      false,
      principal.role || principal.kind,
    );
    assert.deepEqual(capabilities({}, principal).repoWrites, []);
  }

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ number: 920, merged: true, audit: 'Hub admin (casey@example.test)' }),
    };
  };
  const auth = { principal: human, controlToken: 'human-token' };
  const out = await callTool('repos_pull_merge', { repo: 'axle', number: '920' }, auth, {
    controlApiBase: 'http://control.internal',
    fetchImpl,
  });
  assert.equal(out.merged, true);
  assert.equal(seen[0].url, 'http://control.internal/api/repos/axle/pulls/920/merge');
  assert.equal(Object.hasOwn(seen[0].headers, 'x-axle-hub-agent-audit'), false);
  assert.deepEqual(seen[0].body, {});

  const never = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'repos_pull_merge',
        { repo: 'axle', number: '920', audit: 'Hub agent (A) for B' },
        auth,
        never,
      ),
    /unexpected argument audit/,
  );
  for (const principal of [
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' },
    { kind: 'human', role: 'spoke-user', binding: 'tenant:acme' },
    { kind: 'tenant', slug: 'acme', binding: 'tenant:acme' },
  ]) {
    await assert.rejects(
      () =>
        callTool(
          'repos_pull_merge',
          { repo: 'axle', number: '920' },
          { principal, controlToken: 't' },
          never,
        ),
      /spoke agents/,
    );
  }
});

test('tenants_announce / tenants_announcement_get: hub-admin sessions only, text forwarded verbatim, view keys only', async () => {
  const tools = toolCatalog();
  const announce = tools.find((tool) => tool.name === 'tenants_announce');
  assert.ok(announce);
  assert.deepEqual(announce.inputSchema.required, ['slug', 'message']);
  assert.equal(announce.inputSchema.additionalProperties, false);
  assert.ok(tools.find((tool) => tool.name === 'tenants_announcement_get'));

  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const id = 'a1b2c3d4-0000-4000-8000-000000000001';
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({
      url,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    });
    return {
      ok: true,
      status: init.method === 'POST' ? 202 : 200,
      text: async () =>
        JSON.stringify({
          id,
          slug: 'tenant-d',
          status: init.method === 'POST' ? 'queued' : 'done',
          target: 'conversation:19:x@thread.tacv2',
          message: 'Brightwire: hi',
          posted: init.method === 'POST' ? null : true,
          messageId: init.method === 'POST' ? null : '1792449000000',
          params: { secret: 'x' },
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const posted = await callTool(
    'tenants_announce',
    { slug: 'tenant-d', message: 'Maintenance tonight.\nNo action needed.' },
    auth,
    deps,
  );
  assert.equal(posted.id, id);
  assert.equal(posted.params, undefined);
  const read = await callTool(
    'tenants_announcement_get',
    { slug: 'tenant-d', announcementId: id },
    auth,
    deps,
  );
  assert.equal(read.posted, true);
  assert.equal(read.messageId, '1792449000000');
  assert.deepEqual(
    seen.map((s) => [s.method, s.url]),
    [
      ['POST', 'http://control.internal/api/tenants/tenant-d/announcements'],
      ['GET', `http://control.internal/api/tenants/tenant-d/announcements/${id}`],
    ],
  );
  assert.deepEqual(seen[0].body, { message: 'Maintenance tonight.\nNo action needed.' });

  const never = {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () => callTool('tenants_announce', { slug: 'tenant-d', message: '  ' }, auth, never),
    /message is required/,
  );
  await assert.rejects(
    () =>
      callTool('tenants_announce', { slug: 'tenant-d', message: 'hi', channel: 'x' }, auth, never),
    /unexpected argument channel/,
  );
  await assert.rejects(
    () =>
      callTool(
        'tenants_announcement_get',
        { slug: 'tenant-d', announcementId: '../x' },
        auth,
        never,
      ),
    /announcementId is required/,
  );
  for (const p of [
    { ...principal, kind: 'hub-agent', role: 'admin', binding: 'hub' },
    { ...principal, kind: 'human', role: 'spoke-admin', binding: 'tenant:ec' },
    { ...principal, kind: 'human', role: 'hub-admin', binding: 'tenant:ec' },
  ]) {
    const other = await authorize('mcp-token', {
      exchange: async () => ({ principal: p, controlToken: 'api-token' }),
    });
    await assert.rejects(
      () => callTool('tenants_announce', { slug: 'tenant-d', message: 'hi' }, other, never),
      /only for a hub-admin session/,
    );
  }
});

test('allowed tools come from the role scopes, including diagnostics, and still list merge', async () => {
  const hub = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 's',
    email: 'casey@example.test',
  };
  const names = allowedToolNames({}, hub);
  for (const tool of [
    'diagnostics_namespaces',
    'diagnostics_pods',
    'diagnostics_logs',
    'diagnostics_events',
    'diagnostics_argocd',
    'diagnostics_argocdOne',
    'tenants_pods',
    'tenants_podLogs',
    'tenants_events',
    'tenants_diagnostic_run',
    'tenants_diagnostic_get',
    'repos_pull_merge',
    'operator_identity',
    'operator_capabilities',
  ]) {
    assert.ok(names.includes(tool), tool);
  }
  assert.equal(
    names.some((tool) => tool.startsWith('mcp__')),
    false,
  );
  assert.deepEqual(capabilities({}, hub).allowedTools, names);
  assert.ok(
    names.includes('repos_pull_merge'),
    'merge stays on the list; merge class is not applied here',
  );

  const narrow = allowedToolNames({}, { ...hub, scopes: ['fleet:read'] });
  assert.equal(narrow.includes('diagnostics_namespaces'), false);
  assert.equal(narrow.includes('tenants_pods'), false);
  assert.ok(narrow.includes('operator_identity'));
  assert.ok(narrow.includes('tenants_diagnostic_run'));
  assert.ok(narrow.includes('repos_pull_merge'));

  const governance = { kind: 'hub-agent', role: 'governance', binding: 'hub', persona: 'gov' };
  const gov = allowedToolNames({ MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' }, governance);
  assert.equal(gov.includes('diagnostics_namespaces'), false);
  assert.equal(gov.includes('tenants_podLogs'), false);
  assert.equal(gov.includes('tenants_diagnostic_run'), false);
  assert.equal(gov.includes('mention_queue_list'), false);
  assert.equal(gov.includes('mention_queue_admin'), false);
  assert.ok(gov.includes('repos_pull_merge'));
  const adminHuman = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    scopes: ['mentions:read', 'mentions:ack'],
  };
  assert.ok(
    allowedToolNames({ MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' }, adminHuman).includes(
      'mention_queue_admin',
    ),
  );
  const assistantSeat = {
    kind: 'hub-agent',
    role: 'reviewer',
    persona: 'hub-admin-assistant',
    binding: 'hub',
    scopes: ['mentions:ack'],
  };
  assert.equal(
    allowedToolNames({ MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' }, assistantSeat).includes(
      'mention_queue_admin',
    ),
    false,
  );

  const oldDiag = allowedToolNames(
    {},
    { kind: 'hub-agent', role: 'reliability', scopes: ['directives:diagnostic'], binding: 'hub' },
  );
  assert.ok(oldDiag.includes('diagnostics_namespaces'));
  assert.ok(oldDiag.includes('tenants_events'));

  const spoke = { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' };
  assert.equal(allowedToolNames({}, spoke).includes('repos_pull_merge'), false);
  assert.equal(allowedToolNames({}, spoke).includes('diagnostics_namespaces'), false);
  assert.equal(capabilities({}).allowedTools.includes('diagnostics_namespaces'), false);
});

test('GET /me returns the role allow list and does not echo the bearer', async () => {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    env: { MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' },
    exchange: async () => ({ principal, controlToken: 'api-token' }),
    fetchImpl: async () => {
      throw new Error('control API must not be called');
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${base}/me`);
    assert.equal(denied.status, 401);
    const who = await fetch(`${base}/me`, { headers: { authorization: 'Bearer mcp-token' } });
    assert.equal(who.status, 200);
    assert.equal(who.headers.get('cache-control'), 'no-store');
    const body = await who.json();
    assert.equal(body.role, 'hub-admin');
    assert.ok(body.scopes.includes('diagnostics:read'));
    assert.ok(body.allowedTools.includes('diagnostics_namespaces'));
    assert.ok(body.allowedTools.includes('tenants_podLogs'));
    assert.ok(body.allowedTools.includes('tenants_diagnostic_run'));
    assert.ok(body.allowedTools.includes('mention_queue_ack'));
    assert.ok(body.allowedTools.includes('repos_pull_merge'));
    assert.equal(Object.hasOwn(body, 'email'), false);
    assert.equal(JSON.stringify(body).includes('mcp-token'), false);
    assert.equal(JSON.stringify(body).includes('api-token'), false);

    const ident = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'operator_identity', arguments: {} },
      }),
    });
    const parsed = JSON.parse((await ident.json()).result.content[0].text);
    assert.deepEqual(parsed.allowedTools, body.allowedTools);
    assert.ok(parsed.principal.scopes.includes('diagnostics:read'));
  } finally {
    server.close();
  }
});

test('GET /me and /mentions/wait accept a responder service-account principal', async () => {
  const serviceAccount = {
    subject: 'sa-1',
    email: null,
    client: 'axle-responder-claude-code',
    kind: 'service-account',
    role: '',
    scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
    binding: 'hub',
  };
  const seen = [];
  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    env: { MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' },
    exchange: async () => ({ principal: serviceAccount, controlToken: 'api-token' }),
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization });
      return { ok: true, status: 200, text: async () => JSON.stringify({ mentions: [] }) };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const who = await fetch(`${base}/me`, { headers: { authorization: 'Bearer caller-token' } });
    assert.equal(who.status, 200);
    const body = await who.json();
    assert.equal(body.role, '');
    assert.equal(body.kind, 'service-account');
    assert.deepEqual(body.scopes, ['mentions:read', 'mentions:ack', 'mentions:wait']);
    assert.equal(Object.hasOwn(body, 'email'), false);
    assert.equal(body.allowedTools.includes('diagnostics_namespaces'), false);
    assert.equal(body.allowedTools.includes('docs_read'), false);
    assert.ok(body.allowedTools.includes('mention_queue_list'));
    assert.ok(body.allowedTools.includes('mention_queue_ack'));
    assert.equal(JSON.stringify(body).includes('caller-token'), false);
    assert.equal(JSON.stringify(body).includes('api-token'), false);
    const waited = await fetch(`${base}/mentions/wait?responder=claude-code&timeout=0`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(waited.status, 200);
    assert.equal(seen[0].authorization, 'Bearer api-token');
    assert.match(seen[0].url, /\/api\/hub\/mentions\/wait/);
  } finally {
    server.close();
  }
});

test('mention wait is a bearer proxy and does not return through MCP', async () => {
  const seen = [];
  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async () => ({ principal, controlToken: 'api-token' }),
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ mentions: [{ postId: 'p'.repeat(26) }] }),
      };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${base}/mentions/wait?responder=claude-code`);
    assert.equal(denied.status, 401);
    const waited = await fetch(`${base}/mentions/wait?responder=claude-code&timeout=0`, {
      headers: { authorization: 'Bearer mcp-token' },
    });
    assert.equal(waited.status, 200);
    const body = await waited.json();
    assert.equal(body.mentions[0].postId, 'p'.repeat(26));
    assert.equal(Object.hasOwn(body.mentions[0], 'text'), false);
    assert.equal(
      seen[0].url,
      'http://control.internal/api/hub/mentions/wait?responder=claude-code&timeout=0',
    );
    assert.equal(seen[0].authorization, 'Bearer api-token');
    const waitedExcluded = await fetch(
      `${base}/mentions/wait?responder=claude-code&timeout=0&excludePostIds=p1,turn%3Aabc`,
      {
        headers: { authorization: 'Bearer mcp-token' },
      },
    );
    assert.equal(waitedExcluded.status, 200);
    assert.equal(
      seen[1].url,
      'http://control.internal/api/hub/mentions/wait?responder=claude-code&timeout=0&excludePostIds=p1,turn%3Aabc',
    );
    const released = await fetch(`${base}/mentions/release`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ postId: 'p'.repeat(26), responder: 'claude-code' }),
    });
    assert.equal(released.status, 200);
    assert.equal(seen.at(-1).url, 'http://control.internal/api/hub/mentions/release');
    assert.equal(seen.at(-1).authorization, 'Bearer api-token');
  } finally {
    server.close();
  }
});

test('assistant_turn_get and assistant_reply are advertised with the mention queue and obey role scopes', async () => {
  const hidden = toolCatalog({}).map((tool) => tool.name);
  assert.equal(hidden.includes('assistant_turn_get'), false);
  assert.equal(hidden.includes('assistant_reply'), false);
  assert.ok(
    capabilities({}).withheld.some(
      (tool) =>
        tool.name === 'assistant_turn_get' && /MCP_AXLE_MENTION_QUEUE_ENABLED/.test(tool.gap),
    ),
  );
  assert.ok(
    capabilities({}).withheld.some(
      (tool) => tool.name === 'assistant_reply' && /MCP_AXLE_MENTION_QUEUE_ENABLED/.test(tool.gap),
    ),
  );

  const env = { MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' };
  const names = toolCatalog(env).map((tool) => tool.name);
  assert.ok(names.includes('assistant_turn_get'));
  assert.ok(names.includes('assistant_reply'));

  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 's',
    email: 'admin@example.test',
  };
  assert.ok(allowedToolNames(env, hubAdmin).includes('assistant_turn_get'));
  assert.ok(allowedToolNames(env, hubAdmin).includes('assistant_reply'));

  const readOnly = { ...hubAdmin, scopes: ['mentions:read'] };
  assert.ok(allowedToolNames(env, readOnly).includes('assistant_turn_get'));
  assert.equal(allowedToolNames(env, readOnly).includes('assistant_reply'), false);

  const agent = { kind: 'hub-agent', role: 'governance', binding: 'hub', persona: 'gov' };
  assert.equal(allowedToolNames(env, agent).includes('assistant_turn_get'), false);
  assert.equal(allowedToolNames(env, agent).includes('assistant_reply'), false);

  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const seen = [];
  const deps = {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      };
    },
  };
  const turnPostId = `turn:${'a'.repeat(24)}`;
  await callTool('assistant_turn_get', { postId: turnPostId, responder: 'poller' }, auth, deps);
  assert.equal(seen[0].url, 'http://control.internal/api/hub/mentions');
  assert.equal(seen[0].authorization, 'Bearer api-token');
  assert.deepEqual(seen[0].body, {
    name: 'assistant_turn_get',
    arguments: { postId: turnPostId, responder: 'poller' },
  });

  await callTool(
    'assistant_reply',
    { postId: turnPostId, responder: 'poller', text: 'Done.', class: 'terminal' },
    auth,
    deps,
  );
  assert.deepEqual(seen[1].body, {
    name: 'assistant_reply',
    arguments: { postId: turnPostId, responder: 'poller', text: 'Done.', class: 'terminal' },
  });

  await assert.rejects(
    callTool('assistant_turn_get', {}, auth, deps),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    callTool('assistant_reply', { postId: turnPostId, text: '   ' }, auth, deps),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    callTool('assistant_reply', { postId: turnPostId, text: 'ok', class: 'bad' }, auth, deps),
    (err) => err.code === 'invalid_params',
  );
});

test('issue #2359: assistant_progress is advertised with mention queue, obeys scopes, validates text, and maps 429', async () => {
  const hidden = toolCatalog({}).map((tool) => tool.name);
  assert.equal(hidden.includes('assistant_progress'), false);
  assert.ok(
    capabilities({}).withheld.some(
      (tool) =>
        tool.name === 'assistant_progress' && /MCP_AXLE_MENTION_QUEUE_ENABLED/.test(tool.gap),
    ),
  );

  const env = { MCP_AXLE_MENTION_QUEUE_ENABLED: 'true' };
  const names = toolCatalog(env).map((tool) => tool.name);
  assert.ok(names.includes('assistant_progress'));

  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 's',
    email: 'admin@example.test',
  };
  assert.ok(allowedToolNames(env, hubAdmin).includes('assistant_progress'));
  const readOnly = { ...hubAdmin, scopes: ['mentions:read'] };
  assert.equal(allowedToolNames(env, readOnly).includes('assistant_progress'), false);

  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const seen = [];
  let responseStatus = 200;
  let responseBody = { ok: true, seq: 1, delivered: true };
  const deps = {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return {
        ok: responseStatus >= 200 && responseStatus < 300,
        status: responseStatus,
        text: async () => JSON.stringify(responseBody),
      };
    },
  };
  const turnPostId = `turn:${'b'.repeat(24)}`;
  const res = await callTool(
    'assistant_progress',
    { postId: turnPostId, responder: 'poller', text: 'Checking pod health' },
    auth,
    deps,
  );
  assert.equal(res.seq, 1);
  assert.equal(seen[0].url, 'http://control.internal/api/hub/mentions');
  assert.deepEqual(seen[0].body, {
    name: 'assistant_progress',
    arguments: { postId: turnPostId, responder: 'poller', text: 'Checking pod health' },
  });

  await assert.rejects(
    callTool('assistant_progress', { postId: turnPostId, text: '   ' }, auth, deps),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    callTool('assistant_progress', { postId: turnPostId, text: 'x'.repeat(501) }, auth, deps),
    (err) => err.code === 'invalid_params',
  );

  responseStatus = 429;
  responseBody = { error: 'progress update rate limit reached' };
  await assert.rejects(
    callTool(
      'assistant_progress',
      { postId: turnPostId, responder: 'poller', text: 'fast' },
      auth,
      deps,
    ),
    (err) => err.code === 'rate_limited',
  );
});

test('POST /mentions/renew passes through to control-api renew and surfaces refusals', async () => {
  const seen = [];
  let responderState = { owner: 'claude-code', claimed: true, expired: false };
  const server = createEdgeServer({
    resource: 'https://mcp.axle.example.test/mcp',
    issuer: 'https://auth.axle.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async (token) => {
      if (token !== 'mcp-token')
        throw Object.assign(new Error('invalid token'), { code: 'unauthenticated' });
      return { principal, controlToken: 'api-token' };
    },
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(init.body);
      seen.push({ url, authorization: init.headers.authorization, body: parsed });
      const args = parsed.arguments || {};
      if (!responderState.claimed || args.responder !== responderState.owner) {
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ error: 'mention is not claimed by this responder' }),
        };
      }
      if (responderState.expired) {
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ error: 'turn exceeded maxTurnSeconds' }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            id: 'turn-1',
            postId: args.postId,
            status: 'acked',
            action: 'renew',
            responder: args.responder,
          }),
      };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const turnPostId = `turn:${'d'.repeat(24)}`;
  try {
    // Missing auth -> 401
    const unauth = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ postId: turnPostId, responder: 'claude-code' }),
    });
    assert.equal(unauth.status, 401);

    // Bad body -> 400 without calling control-api
    const bad = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ responder: 'claude-code' }),
    });
    assert.equal(bad.status, 400);
    assert.equal(seen.length, 0);

    const extra = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ postId: turnPostId, responder: 'claude-code', action: 'handled' }),
    });
    assert.equal(extra.status, 400);
    assert.equal(seen.length, 0);

    // Own claim -> 200 and forwards exchanged token as mention_queue_ack action=renew
    const ok = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ postId: turnPostId, responder: 'claude-code' }),
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).action, 'renew');
    assert.equal(seen[0].url, 'http://control.internal/api/hub/mentions');
    assert.equal(seen[0].authorization, 'Bearer api-token');
    assert.deepEqual(seen[0].body, {
      name: 'mention_queue_ack',
      arguments: { action: 'renew', postId: turnPostId, responder: 'claude-code' },
    });

    // Another responder's claim -> 409
    const other = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ postId: turnPostId, responder: 'other-poller' }),
    });
    assert.equal(other.status, 409);

    // Unclaimed row -> 409
    responderState = { owner: 'claude-code', claimed: false, expired: false };
    const unclaimed = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ postId: turnPostId, responder: 'claude-code' }),
    });
    assert.equal(unclaimed.status, 409);

    // Past maxTurnSeconds -> 409
    responderState = { owner: 'claude-code', claimed: true, expired: true };
    const expired = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ postId: turnPostId, responder: 'claude-code' }),
    });
    assert.equal(expired.status, 409);
  } finally {
    server.close();
  }
});

test('requests_comment and requests_comments are hub-admin and hub-agent tools and do not send a preview hash', async () => {
  assert.equal(
    toolCatalog().some((tool) => tool.name === 'requests_comment'),
    false,
  );
  assert.equal(capabilities().requestComments.length, 0);
  assert.ok(
    capabilities().withheld.some(
      (tool) => tool.name === 'requests_comment' && /payloadHash/.test(tool.gap),
    ),
  );
  assert.equal(capabilities().reads.includes('requests_comments'), false);

  const shown = toolCatalog({}, principal);
  const add = shown.find((tool) => tool.name === 'requests_comment');
  const list = shown.find((tool) => tool.name === 'requests_comments');
  assert.deepEqual(add.inputSchema.required, ['id', 'body']);
  assert.equal(add.inputSchema.additionalProperties, false);
  assert.equal(add.inputSchema.properties.payloadHash, undefined);
  assert.match(add.description, /does not change status/);
  assert.deepEqual(list.inputSchema.required, ['id']);
  assert.deepEqual(capabilities({}, principal).requestComments, [
    'requests_comment',
    'requests_comments',
  ]);
  assert.equal(capabilities({}, principal).decisions.includes('requests_comment'), false);
  assert.ok(
    allowedToolNames(
      {},
      {
        kind: 'human',
        role: 'hub-admin',
        binding: 'hub',
        subject: 's',
        email: 'casey@example.test',
      },
    ).includes('requests_comment'),
  );
  assert.ok(
    allowedToolNames(
      {},
      {
        kind: 'human',
        role: 'hub-admin',
        binding: 'hub',
        subject: 's',
        email: 'casey@example.test',
      },
    ).includes('requests_comments'),
  );

  const agent = {
    ...principal,
    kind: 'hub-agent',
    role: 'modelops',
    binding: 'hub',
    persona: 'miguel',
    scopes: ['telemetry:read'],
  };
  assert.equal(toolCatalog({}, agent).filter((tool) => tool.name === 'requests_comment').length, 1);
  assert.equal(
    toolCatalog({}, agent).some((tool) => tool.name === 'requests_approve'),
    false,
  );
  assert.ok(allowedToolNames({}, agent).includes('requests_comment'));
  assert.ok(allowedToolNames({}, agent).includes('requests_comments'));
  assert.deepEqual(capabilities({}, agent).requestComments, [
    'requests_comment',
    'requests_comments',
  ]);

  const spoke = { ...principal, kind: 'tenant', role: 'hub-admin', binding: 'tenant:ec' };
  assert.equal(
    toolCatalog({}, spoke).some((tool) => tool.name === 'requests_comment'),
    false,
  );
  assert.equal(
    allowedToolNames({}, { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' }).includes(
      'requests_comment',
    ),
    false,
  );

  const auth = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...principal, kind: 'human', binding: 'hub' },
      controlToken: 'api-token',
    }),
  });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({
      url,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    });
    if ((init.method || 'GET') === 'POST') {
      return {
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({
            comment: {
              id: 'c1',
              requestId: 'c584dd79',
              author: 'hub-admin:casey@example.test',
              body: 'checked the log',
              createdAt: '2026-10-23T12:00:00.000Z',
              redactions: {},
            },
            request: {
              id: 'c584dd79',
              status: 'open',
              updatedAt: '2026-10-23T00:00:00.000Z',
              payloadHash: 'a'.repeat(64),
              decidedBy: null,
            },
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: 'c584dd79',
          slug: 'tenant-c',
          comments: [
            {
              id: 'c1',
              requestId: 'c584dd79',
              author: 'hub-admin:casey@example.test',
              body: 'checked the log',
              createdAt: '2026-10-23T12:00:00.000Z',
              redactions: {},
            },
          ],
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };
  const posted = await callTool(
    'requests_comment',
    { id: 'c584dd79', body: 'checked the log' },
    auth,
    deps,
  );
  assert.equal(posted.comment.author, 'hub-admin:casey@example.test');
  assert.equal(posted.request.status, 'open');
  assert.equal(posted.request.payloadHash, 'a'.repeat(64));
  assert.equal(posted.request.decidedBy, undefined);
  const listed = await callTool('requests_comments', { id: 'c584dd79' }, auth, deps);
  assert.equal(listed.slug, 'tenant-c');
  assert.equal(listed.comments.length, 1);
  assert.deepEqual(
    seen.map((call) => [call.method, call.url, call.body]),
    [
      [
        'POST',
        'http://control.internal/api/requests/c584dd79/comments',
        { body: 'checked the log' },
      ],
      ['GET', 'http://control.internal/api/requests/c584dd79/comments', null],
    ],
  );

  const never = {
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () =>
      callTool(
        'requests_comment',
        { id: 'c584dd79', body: 'x', payloadHash: 'a'.repeat(64) },
        auth,
        never,
      ),
    /unexpected argument payloadHash/,
  );
  await assert.rejects(
    () => callTool('requests_comment', { id: 'c584dd79', body: '' }, auth, never),
    /body must be markdown/,
  );
  const agentAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: agent, controlToken: 'api-token' }),
  });
  const agentPosted = await callTool(
    'requests_comment',
    { id: 'c584dd79', body: 'agent note' },
    agentAuth,
    deps,
  );
  assert.equal(agentPosted.request.status, 'open');
  const tenantAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: spoke, controlToken: 'api-token' }),
  });
  await assert.rejects(
    () => callTool('requests_comment', { id: 'c584dd79', body: 'no' }, tenantAuth, never),
    /hub-admin session or a hub agent/,
  );
  await assert.rejects(
    () => callTool('requests_comments', { id: 'c584dd79' }, tenantAuth, never),
    /hub-admin session or a hub agent/,
  );
});

test('hub_memory_search (PRD hub-admin-kit F16, F20): hub-admin session and restricted assistant; no wing argument; limit capped', async () => {
  const hubAdmin = { ...principal, kind: 'human', binding: 'hub' };
  const restrictedAssistant = {
    subject: 'assistant:axle-responder-claude-code',
    email: null,
    client: 'axle-responder-claude-code',
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
  };
  const serviceAccount = {
    subject: 'sub-sa',
    email: null,
    client: 'axle-responder-claude-code',
    kind: 'service-account',
    role: '',
    scopes: ['mentions:read', 'mentions:ack'],
    binding: 'hub',
  };
  const policyEnv = {
    ...process.env,
    MCP_AXLE_POLICY_CALLERS: JSON.stringify([
      { kind: 'service-account', clientId: 'axle-responder-claude-code' },
    ]),
  };
  const hubAgent = { kind: 'hub-agent', persona: 'hub-admin-assistant', role: 'admin' };
  for (const p of [hubAdmin, restrictedAssistant]) {
    assert.ok(toolCatalog(process.env, p).some((t) => t.name === 'hub_memory_search'));
    assert.ok(allowedToolNames(process.env, p).includes('hub_memory_search'));
  }
  assert.ok(toolCatalog(policyEnv, serviceAccount).some((t) => t.name === 'hub_memory_search'));
  assert.ok(allowedToolNames(policyEnv, serviceAccount).includes('hub_memory_search'));
  assert.equal(
    toolCatalog(process.env, serviceAccount).some((t) => t.name === 'hub_memory_search'),
    false,
  );
  assert.equal(allowedToolNames(process.env, serviceAccount).includes('hub_memory_search'), false);
  assert.equal(
    toolCatalog(process.env, hubAgent).some((t) => t.name === 'hub_memory_search'),
    false,
  );
  assert.equal(
    allowedToolNames(process.env, {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:acme',
    }).includes('hub_memory_search'),
    false,
  );
  const tool = toolCatalog(process.env, hubAdmin).find((t) => t.name === 'hub_memory_search');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.properties.scope.enum, ['assistant', 'hub']);
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            scope: 'assistant',
            wing: 'hub-admin-assistant',
            palace: 'unavailable',
            limit: 25,
            hits: [{ class: 'queued' }],
          }),
      };
    },
  };
  const auth = { principal: restrictedAssistant, controlToken: 'sa-token' };
  const body = await callTool(
    'hub_memory_search',
    { query: 'merge rule', room: 'notes', limit: 100 },
    auth,
    deps,
  );
  assert.equal(body.hits[0].class, 'queued');
  const url = new URL(seen[0].url);
  assert.equal(url.pathname, '/api/hub/memory/search');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.get('room'), 'notes');
  assert.equal(url.searchParams.get('scope'), null);
  assert.equal(seen[0].auth, 'Bearer sa-token');
  // Bare wing without scope: "hub" is rejected
  await assert.rejects(
    () => callTool('hub_memory_search', { query: 'x', wing: 'conversations' }, auth, deps),
    (e) => e.code === 'invalid_params' && /wing/.test(e.message),
  );
  // Explicit scope: "hub" (with or without wing) forwards to Control API
  await callTool(
    'hub_memory_search',
    { query: 'deploy', scope: 'hub', wing: 'hub-chat', room: 'ops' },
    auth,
    deps,
  );
  const hubUrl = new URL(seen[1].url);
  assert.equal(hubUrl.searchParams.get('scope'), 'hub');
  assert.equal(hubUrl.searchParams.get('wing'), 'hub-chat');
  assert.equal(hubUrl.searchParams.get('room'), 'ops');
  await assert.rejects(
    () => callTool('hub_memory_search', {}, auth, deps),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_memory_search',
        { query: 'x' },
        { principal: hubAgent, controlToken: 'agent-token' },
        {
          controlApiBase: 'http://control.internal',
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        },
      ),
    (e) => e.code === 'forbidden',
  );
  assert.equal(seen.length, 2);
});

test('hub_memory_upload, hub_memory_catchup, hub_memory_kg: hub-admin & assistant only; proxy to Control API', async () => {
  const hubAdmin = { ...principal, kind: 'human', binding: 'hub' };
  const hubAgent = { kind: 'hub-agent', persona: 'main', role: 'admin' };
  const spokeAdmin = { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' };
  for (const name of ['hub_memory_upload', 'hub_memory_catchup', 'hub_memory_kg']) {
    assert.ok(
      toolCatalog(process.env, hubAdmin).some((t) => t.name === name),
      name,
    );
    assert.ok(allowedToolNames(process.env, hubAdmin).includes(name), name);
    assert.equal(
      toolCatalog(process.env, hubAgent).some((t) => t.name === name),
      false,
      name,
    );
    assert.equal(allowedToolNames(process.env, spokeAdmin).includes(name), false, name);
  }
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({
        url,
        method: init.method || 'GET',
        auth: init.headers.authorization,
        body: init.body ? JSON.parse(init.body) : null,
      });
      if (url.includes('/uploads')) {
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              id: 'upload-1',
              status: 'queued',
              room: 'sessions',
              duplicate: false,
            }),
        };
      }
      if (url.includes('/catchup')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ harness: 'codex', items: [], palace: 'skipped' }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ mode: 'status', data: { wings: ['hub-chat'] } }),
      };
    },
  };
  const auth = { principal: hubAdmin, controlToken: 'tok-1' };
  const up = await callTool(
    'hub_memory_upload',
    {
      kind: 'session-summary',
      harness: 'codex',
      sessionId: 'sess-01',
      text: 'Decisions: unify MCP memory tools.',
    },
    auth,
    deps,
  );
  assert.deepEqual(up, { id: 'upload-1', status: 'queued', room: 'sessions', duplicate: false });
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].body.harness, 'codex');

  const cu = await callTool(
    'hub_memory_catchup',
    { harness: 'codex', dryRun: true, query: 'deploy', scope: 'hub', limit: 15 },
    auth,
    deps,
  );
  assert.equal(cu.harness, 'codex');
  const cuUrl = new URL(seen[1].url);
  assert.equal(cuUrl.pathname, '/api/hub/memory/catchup');
  assert.equal(cuUrl.searchParams.get('harness'), 'codex');
  assert.equal(cuUrl.searchParams.get('dryRun'), 'true');
  assert.equal(cuUrl.searchParams.get('scope'), 'hub');

  const kg = await callTool('hub_memory_kg', { mode: 'status' }, auth, deps);
  assert.equal(kg.mode, 'status');
  const kgUrl = new URL(seen[2].url);
  assert.equal(kgUrl.pathname, '/api/hub/memory/kg');
  assert.equal(kgUrl.searchParams.get('mode'), 'status');

  // Validation and hub-agent refusal
  await assert.rejects(
    () =>
      callTool(
        'hub_memory_upload',
        { kind: 'memory-file', harness: 'codex', text: 'x' },
        auth,
        deps,
      ),
    (e) => e.code === 'invalid_params' && /path/.test(e.message),
  );
  await assert.rejects(
    () => callTool('hub_memory_kg', { mode: 'query' }, auth, deps),
    (e) => e.code === 'invalid_params' && /entity/.test(e.message),
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_memory_kg',
        { mode: 'status' },
        { principal: hubAgent, controlToken: 'agent-tok' },
        deps,
      ),
    (e) => e.code === 'forbidden',
  );
});

test('operator_policy (PRD hub-admin-kit F7): hub-admin session only; proxies GET /api/hub/admin-policy', async () => {
  const hubAdmin = { ...principal, kind: 'human', binding: 'hub' };
  const hubAgent = { kind: 'hub-agent', persona: 'main', role: 'admin' };
  assert.ok(toolCatalog(process.env, hubAdmin).some((t) => t.name === 'operator_policy'));
  assert.ok(allowedToolNames(process.env, hubAdmin).includes('operator_policy'));
  assert.equal(
    toolCatalog(process.env, hubAgent).some((t) => t.name === 'operator_policy'),
    false,
  );
  assert.equal(
    allowedToolNames(process.env, {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:acme',
    }).includes('operator_policy'),
    false,
  );
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  const seen = [];
  const body = await callTool('operator_policy', {}, auth, {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ schema: 'hub-admin-policy.v1', policy: { hub: { slug: 'hub' } } }),
      };
    },
  });
  assert.deepEqual(seen, [
    { url: 'http://control.internal/api/hub/admin-policy', auth: 'Bearer api-token' },
  ]);
  assert.equal(body.policy.hub.slug, 'hub');
  const agentAuth = { principal: hubAgent, controlToken: 'agent-token' };
  await assert.rejects(
    () =>
      callTool('operator_policy', {}, agentAuth, {
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => {
          throw new Error('must not be called');
        },
      }),
    (e) => e.code === 'forbidden',
  );
});

test('hub_memory_note (PRD hub-admin-kit 6.10.2): hub-admin session only, like operator_policy; proxies POST /api/hub/memory/notes', async () => {
  const hubAdmin = { ...principal, kind: 'human', binding: 'hub' };
  const hubAgent = { kind: 'hub-agent', persona: 'main', role: 'admin' };
  const tool = toolCatalog(process.env, hubAdmin).find((t) => t.name === 'hub_memory_note');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['kind', 'text', 'source']);
  assert.deepEqual(tool.inputSchema.properties.kind.enum, ['fact', 'rule', 'decision']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.ok(allowedToolNames(process.env, hubAdmin).includes('hub_memory_note'));
  assert.equal(
    toolCatalog(process.env, hubAgent).some((t) => t.name === 'hub_memory_note'),
    false,
  );
  assert.equal(allowedToolNames(process.env, hubAgent).includes('hub_memory_note'), false);
  assert.equal(
    allowedToolNames(process.env, {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:acme',
    }).includes('hub_memory_note'),
    false,
  );
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({
        url,
        method: init.method,
        auth: init.headers.authorization,
        body: JSON.parse(init.body),
      });
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ id: 'note-1', status: 'queued', duplicate: false }),
      };
    },
  };
  const out = await callTool(
    'hub_memory_note',
    {
      kind: 'rule',
      text: 'Ask before merging core.',
      source: 'https://boards.example.test/cards/1',
    },
    auth,
    deps,
  );
  assert.deepEqual(out, { id: 'note-1', status: 'queued', duplicate: false });
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/hub/memory/notes',
      method: 'POST',
      auth: 'Bearer api-token',
      body: {
        kind: 'rule',
        text: 'Ask before merging core.',
        source: 'https://boards.example.test/cards/1',
      },
    },
  ]);
  const never = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
  await assert.rejects(
    () => callTool('hub_memory_note', { kind: 'fact', text: 'x' }, auth, never),
    (e) => e.code === 'invalid_params' && /source/.test(e.message),
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_memory_note',
        { kind: 'fact', text: 'x'.repeat(1001), source: 's' },
        auth,
        never,
      ),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () => callTool('hub_memory_note', { kind: 'order', text: 'x', source: 's' }, auth, never),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_memory_note',
        { kind: 'fact', text: 'x', source: 's', wing: 'other' },
        auth,
        never,
      ),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () =>
      callTool(
        'hub_memory_note',
        { kind: 'fact', text: 'x', source: 's' },
        { principal: hubAgent, controlToken: 'agent-token' },
        never,
      ),
    (e) => e.code === 'forbidden',
  );
  const refused = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error:
            'note refused: it matches a secret or personal-id rule (ghp_token); remove it and retry',
          rules: ['ghp_token'],
        }),
    }),
  };
  await assert.rejects(
    () => callTool('hub_memory_note', { kind: 'fact', text: 'x', source: 's' }, auth, refused),
    (e) => e.code === 'invalid_params' && /ghp_token/.test(e.message),
  );
  const off = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ error: 'hub memory is not enabled (HUB_MEMORY_ENABLED)' }),
    }),
  };
  await assert.rejects(
    () => callTool('hub_memory_note', { kind: 'fact', text: 'x', source: 's' }, auth, off),
    (e) => e.code === 'dependency_unavailable' && /HUB_MEMORY_ENABLED/.test(e.message),
  );
});

test('channel administration tools forward typed calls through the existing authenticated Mattermost proxy', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const env = { MCP_AXLE_MATTERMOST_ENABLED: 'true', MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true' };
  for (const [name, args] of [
    [
      'mattermost_create_channel',
      { channel: 'new-channel', displayName: 'New channel', visibility: 'private' },
    ],
    ['mattermost_add_channel_member', { channel: 'existing', user: 'alice' }],
  ]) {
    let seen;
    await callTool(name, args, auth, {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen = { url, authorization: init.headers.authorization, body: JSON.parse(init.body) };
        return { ok: true, status: 200, text: async () => '{}' };
      },
    });
    assert.deepEqual(seen, {
      url: 'http://control.internal/api/hub/mattermost',
      authorization: 'Bearer api-token',
      body: { name, arguments: args },
    });
  }
});

test('Teams channel administration catalog, forwarding, provider and write gates', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
  const env = {
    MCP_AXLE_HUB_CHAT_PROVIDER: 'teams',
    MCP_AXLE_HUB_CHAT_ENABLED: 'true',
    MCP_AXLE_HUB_CHAT_ALLOW_WRITES: 'true',
  };
  for (const [name, args] of [
    [
      'hub_chat_create_channel',
      {
        displayName: 'New',
        membershipType: 'private',
        owner: '11111111-2222-4333-8444-555555555555',
      },
    ],
    [
      'hub_chat_add_channel_member',
      { channel: 'Private', user: '11111111-2222-4333-8444-555555555555' },
    ],
  ]) {
    assert.ok(toolCatalog(env).some((t) => t.name === name));
    assert.ok(
      !toolCatalog({
        MCP_AXLE_MATTERMOST_ENABLED: 'true',
        MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true',
      }).some((t) => t.name === name),
    );
    let seen;
    await callTool(name, args, auth, {
      env,
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen = { url, authorization: init.headers.authorization, body: JSON.parse(init.body) };
        return { ok: true, status: 200, text: async () => '{}' };
      },
    });
    assert.deepEqual(seen, {
      url: 'http://control.internal/api/hub/chat',
      authorization: 'Bearer api-token',
      body: { name, arguments: args },
    });
    await assert.rejects(
      callTool(name, args, auth, { env: { ...env, MCP_AXLE_HUB_CHAT_ALLOW_WRITES: 'false' } }),
      /writes are disabled/,
    );
    await assert.rejects(
      callTool(name, args, auth, { env: { ...env, MCP_AXLE_HUB_CHAT_PROVIDER: 'mattermost' } }),
      /disabled/,
    );
  }
});

test('hub agents can call requests_applied (20+ char evidence) and requests_needs_human (with requests:triage)', async () => {
  const supportAgent = {
    ...principal,
    kind: 'hub-agent',
    role: 'support',
    persona: 'sonya-support',
    binding: 'hub',
    scopes: ['requests:read', 'requests:triage', 'requests:approve'],
  };
  const reviewerAgent = {
    ...principal,
    kind: 'hub-agent',
    role: 'reviewer',
    persona: 'reviewer',
    binding: 'hub',
    scopes: ['repos:read'],
  };
  const supportTools = toolCatalog({}, supportAgent);
  assert.equal(
    supportTools.some((t) => t.name === 'requests_applied'),
    true,
    'hub agent gets requests_applied',
  );
  assert.equal(
    supportTools.some((t) => t.name === 'requests_needs_human'),
    true,
    'hub agent with requests:triage gets requests_needs_human',
  );
  assert.equal(
    toolCatalog({}, reviewerAgent).some((t) => t.name === 'requests_needs_human'),
    false,
    'hub agent without requests:triage does not get requests_needs_human',
  );

  const auth = await authorize('agent-token', {
    exchange: async () => ({ principal: supportAgent, controlToken: 'api-token' }),
  });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({
      url,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (url.endsWith('/applied')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            id: 'req-1',
            slug: 'acme',
            kind: 'support',
            status: 'applied',
            decidedBy: 'hub-agent:sonya-support',
            decisionNote: 'Verified fix with verify-turns on spoke acme.',
            appliedAt: '2026-12-10T16:00:00.000Z',
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: 'req-2',
          slug: 'acme',
          kind: 'support',
          status: 'needs-human',
          decidedBy: 'hub-agent:sonya-support',
          decisionNote: 'Delete policy requires human approval',
          outcome: 'Waiting on a human. Not a refusal.',
        }),
    };
  };
  const deps = { controlApiBase: 'http://control.internal', fetchImpl };

  await assert.rejects(
    () =>
      callTool(
        'requests_applied',
        {
          id: 'req-1',
          note: 'too short',
          payloadHash: 'a'.repeat(64),
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        auth,
        deps,
      ),
    /20/,
  );

  const applied = await callTool(
    'requests_applied',
    {
      id: 'req-1',
      note: 'Verified fix with verify-turns on spoke acme.',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    auth,
    deps,
  );
  assert.equal(applied.status, 'applied');
  assert.equal(applied.decidedBy, 'hub-agent:sonya-support');
  assert.equal(seen[0].url, 'http://control.internal/api/requests/req-1/applied');
  assert.equal(seen[0].body.channel, undefined, 'hub-agent applied does not send channel mcp');

  const parked = await callTool(
    'requests_needs_human',
    { id: 'req-2', note: 'Delete policy requires human approval' },
    auth,
    deps,
  );
  assert.equal(parked.status, 'needs-human');
  assert.equal(parked.decidedBy, 'hub-agent:sonya-support');
  assert.equal(seen[1].url, 'http://control.internal/api/requests/req-2/needs-human');
  assert.deepEqual(seen[1].body, { note: 'Delete policy requires human approval' });
});

test('operator_capabilities reconciles reads and repoWrites to effective allowedTools across observer, spoke, admin, and gated fixtures', async () => {
  const assertReconciled = (caps, label) => {
    const allowed = new Set(caps.allowedTools);
    for (const name of [...caps.reads, ...caps.repoWrites]) {
      assert.ok(allowed.has(name), `${label}: ${name} must be in allowedTools`);
    }
    assert.equal(caps.catalog.authoritative, false, `${label}: catalog must be non-authoritative`);
    assert.equal(
      caps.note,
      EFFECTIVE_CAPABILITY_NOTE,
      `${label}: note must state per-repository authorization`,
    );
  };
  const noFetch = async () => {
    throw new Error('must not be called');
  };

  // 1. Read-only observer (direct capabilities(), callTool(), and live HTTP /mcp)
  const observer = {
    kind: 'observer',
    role: 'observer',
    binding: 'hub',
    subject: 'observer:obs-ro',
    scopes: ['fleet:read', 'repos:read'],
  };
  const observerCaps = capabilities({}, observer);
  const observerCallCaps = await callTool(
    'operator_capabilities',
    {},
    { principal: observer, controlToken: 'obs-token' },
    { env: {}, fetchImpl: noFetch },
  );
  assert.deepEqual(observerCallCaps, observerCaps);
  assertReconciled(observerCaps, 'observer');
  assert.deepEqual(observerCaps.repoWrites, []);
  for (const name of ['operator_capabilities', 'repos_list', 'fleet_status']) {
    assert.ok(observerCaps.reads.includes(name), `observer reads should include ${name}`);
  }
  for (const name of ['diagnostics_logs', 'secrets_list', 'tenants_teams_package']) {
    assert.equal(observerCaps.reads.includes(name), false, `observer reads must exclude ${name}`);
  }
  assert.ok(observerCaps.catalog.repoWrites.includes('repos_comment'));
  assert.ok(observerCaps.catalog.repoWrites.includes('repos_pull_merge'));
  assert.ok(observerCaps.catalog.reads.includes('diagnostics_logs'));

  const observerToken = `axo_${'a'.repeat(43)}`;
  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    env: { MCP_AXLE_OBSERVER_TOKENS_ENABLED: 'true' },
    exchange: async () => {
      throw new Error('observer must not use exchange');
    },
    verifyObserverToken: async (token) =>
      token === observerToken ? { principal: observer, controlToken: 'obs-token' } : null,
    fetchImpl: noFetch,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const listedRes = await post(
      base,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { authorization: `Bearer ${observerToken}` },
    );
    const listedTools = (await listedRes.json()).result.tools.map((tool) => tool.name);

    const capsRes = await post(
      base,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'operator_capabilities', arguments: {} },
      },
      { authorization: `Bearer ${observerToken}` },
    );
    const httpCaps = JSON.parse((await capsRes.json()).result.content[0].text);
    assertReconciled(httpCaps, 'observer-http');
    assert.deepEqual(httpCaps.allowedTools, listedTools);
    assert.deepEqual(httpCaps.repoWrites, []);
    assert.ok(httpCaps.catalog.repoWrites.includes('repos_comment'));
    assert.ok(httpCaps.catalog.repoWrites.includes('repos_pull_merge'));
  } finally {
    server.close();
  }

  // 2. Ordinary spoke
  const spoke = {
    kind: 'tenant',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    slug: 'acme',
  };
  const spokeCaps = capabilities({}, spoke);
  assertReconciled(spokeCaps, 'spoke');
  assert.deepEqual(spokeCaps.repoWrites, []);
  assert.ok(spokeCaps.spokeIssue.includes('hub_issue_file'));

  // 3. Permitted admin
  const admin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 'sub-admin',
    email: 'operator@example.test',
  };
  const adminCaps = capabilities({}, admin);
  assertReconciled(adminCaps, 'admin');
  assert.ok(adminCaps.repoWrites.length > 0);
  for (const name of ['repos_comment', 'repos_issue_create', 'repos_pull_merge']) {
    assert.ok(adminCaps.repoWrites.includes(name), `admin repoWrites should include ${name}`);
  }
  assert.deepEqual(adminCaps.repoWrites, adminCaps.catalog.repoWrites);

  // 4. Explicitly gated fixture
  const gatedObserver = {
    kind: 'observer',
    role: 'observer',
    binding: 'hub',
    subject: 'observer:obs-gated',
    scopes: ['fleet:read', 'repos:read', 'repos:write'],
  };
  for (const gatedOffEnv of [
    {},
    { HUB_DEPLOYMENT_TIER: 'production', MCP_AXLE_OBSERVER_REPO_WRITES: 'true' },
    { HUB_DEPLOYMENT_TIER: 'testbed' },
  ]) {
    const offCaps = capabilities(gatedOffEnv, gatedObserver);
    assertReconciled(offCaps, `gated-off:${JSON.stringify(gatedOffEnv)}`);
    assert.deepEqual(offCaps.repoWrites, []);
    assert.ok(offCaps.catalog.repoWrites.includes('repos_pull_merge'));
  }

  const gatedOnEnv = {
    HUB_DEPLOYMENT_TIER: 'testbed',
    MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
  };
  const gatedOnCaps = await callTool(
    'operator_capabilities',
    {},
    { principal: gatedObserver, controlToken: 'obs-token' },
    { env: gatedOnEnv, fetchImpl: noFetch },
  );
  assertReconciled(gatedOnCaps, 'gated-on');
  assert.deepEqual(
    gatedOnCaps.repoWrites,
    gatedOnCaps.catalog.repoWrites.filter((name) => OBSERVER_REPO_WRITE_TOOLS.has(name)),
  );
  for (const name of ['repos_comment', 'repos_pull_open', 'repos_labels', 'repos_pull_merge']) {
    assert.ok(gatedOnCaps.repoWrites.includes(name), `gated-on repoWrites should include ${name}`);
  }
  for (const name of ['repos_issue_create', 'repos_issue_comment']) {
    assert.equal(
      gatedOnCaps.repoWrites.includes(name),
      false,
      `gated-on repoWrites must exclude ${name}`,
    );
    assert.ok(
      gatedOnCaps.catalog.repoWrites.includes(name),
      `gated-on catalog.repoWrites should retain ${name}`,
    );
  }
  assert.deepEqual(
    gatedOnCaps.allowedTools,
    toolCatalog(gatedOnEnv, gatedObserver).map((tool) => tool.name),
  );
});
