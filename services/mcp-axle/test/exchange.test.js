import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { scopesForHumanRole } from '../../control-api/src/scopes.js';
import { allowedToolNames, authorize, callTool, capabilities, toolCatalog } from '../src/edge.js';
import { createTokenExchange, parseGroupRoles, roleFromGroups } from '../src/exchange.js';

function jwt(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `eyJhbGciOiJub25lIn0.${body}.sig`;
}

test('exchange posts RFC 8693 and returns a different audience-bound token', async () => {
  const server = createServer(async (req, res) => {
    const raw = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    const form = new URLSearchParams(raw);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
    assert.equal(form.get('subject_token'), 'caller-token');
    assert.equal(form.get('audience'), 'control-api');
    assert.equal(form.get('client_id'), 'mcp-axle');
    const access = jwt({
      sub: 'sub-1',
      email: 'casey@example.test',
      aud: 'control-api',
      azp: 'mcp-axle',
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: access }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}/realms/hub`;
  try {
    const exchange = createTokenExchange({
      issuer,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
    });
    const result = await exchange('caller-token');
    assert.equal(result.principal.subject, 'sub-1');
    assert.notEqual(result.controlToken, 'caller-token');
    const auth = await authorize('caller-token', { exchange });
    assert.equal(auth.controlToken, result.controlToken);
  } finally {
    server.close();
  }
});

test('exchange rejects a token endpoint that echoes the caller token', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'caller-token' }));
    req.resume();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const exchange = createTokenExchange({
      issuer: `http://127.0.0.1:${server.address().port}/realms/hub`,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
    });
    await assert.rejects(() => exchange('caller-token'), /refusing to pass the caller token/);
  } finally {
    server.close();
  }
});

test('a subject token Keycloak rejects is unauthenticated, other failures are forbidden', async () => {
  let status = 400;
  const server = createServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_token' }));
    req.resume();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const exchange = createTokenExchange({
      issuer: `http://127.0.0.1:${server.address().port}/realms/hub`,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
    });
    await assert.rejects(
      () => exchange('expired'),
      (err) => err.code === 'unauthenticated',
    );
    status = 403;
    await assert.rejects(
      () => exchange('caller-token'),
      (err) => err.code === 'forbidden',
    );
  } finally {
    server.close();
  }
});

async function exchangeWith(claimsFor) {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: jwt(claimsFor(issuer)) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}/realms/hub`;
  const exchange = createTokenExchange({
    issuer,
    clientId: 'mcp-axle',
    clientSecret: 'secret',
    audience: 'control-api',
  });
  return { exchange, close: () => server.close() };
}

const never = {
  controlApiBase: 'http://control.internal',
  fetchImpl: async () => {
    throw new Error('must not be called');
  },
};

test('exchange sets hub-admin role and hub binding from groups and issuer, as the Control API reads them', async () => {
  const { exchange, close } = await exchangeWith((iss) => ({
    sub: 'sub-1',
    email: 'casey@example.test',
    aud: 'control-api',
    azp: 'mcp-axle',
    iss,
    groups: ['/hub-admins'],
  }));
  try {
    const { principal } = await exchange('caller-token');
    assert.deepEqual(principal, {
      subject: 'sub-1',
      email: 'casey@example.test',
      client: 'mcp-axle',
      kind: 'human',
      role: 'hub-admin',
      scopes: scopesForHumanRole('hub-admin'),
      binding: 'hub',
    });
    assert.ok(principal.scopes.includes('diagnostics:read'));
    const auth = await authorize('caller-token', { exchange });
    const seen = [];
    await callTool('tenants_diagnostic_run', { slug: 'hub', reason: 'hub diagnostic' }, auth, {
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({ url, method: init.method });
        return {
          ok: true,
          status: 202,
          text: async () => JSON.stringify({ id: 'd-1', type: 'run-diagnostic', status: 'queued' }),
        };
      },
    });
    assert.deepEqual(seen, [
      { url: 'http://control.internal/api/tenants/hub/directives', method: 'POST' },
    ]);
  } finally {
    close();
  }
});

test('exchange stamps empty role and scopes on an unlisted hub-admins service account (no hub-admin tools)', async () => {
  const { exchange, close } = await exchangeWith((iss) => ({
    sub: 'sa-1',
    aud: 'control-api',
    azp: 'mcp-axle',
    iss,
    groups: ['/hub-admins'],
    preferred_username: 'service-account-axle-responder-unlisted',
  }));
  try {
    const auth = await authorize('caller-token', { exchange });
    const { principal } = auth;
    assert.equal(principal.kind, 'service-account');
    assert.equal(principal.client, 'axle-responder-unlisted');
    assert.equal(principal.role, '');
    assert.equal(principal.email, null);
    assert.equal(principal.binding, 'hub');
    assert.deepEqual(principal.scopes, []);
    const env = {
      MCP_AXLE_MENTION_QUEUE_ENABLED: 'true',
      MCP_AXLE_PLANKA_ENABLED: 'true',
      MCP_AXLE_PLANKA_ALLOW_WRITES: 'true',
      MCP_AXLE_RUNNERS_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
    };
    // Control API's hubIssueCaller admits hub-bound service accounts only on issue filing/coordination.
    const names = allowedToolNames(env, principal);
    assert.deepEqual(names, ['repos_issue_create', 'repos_issue_comment']);
    const catalogNames = toolCatalog(env, principal).map((t) => t.name);
    assert.deepEqual(catalogNames, ['repos_issue_create', 'repos_issue_comment']);
    for (const forbidden of [
      'docs_read',
      'diagnostics_namespaces',
      'repos_pulls',
      'repos_pull_merge',
      'planka_list_cards',
      'runners_list',
      'mention_queue_list',
      'mention_queue_ack',
      'mention_queue_admin',
      'operator_policy',
      'hub_memory_search',
      'hub_memory_note',
      'cloud_cost_report',
    ]) {
      assert.equal(names.includes(forbidden), false, `${forbidden} must not be allowed`);
      assert.equal(catalogNames.includes(forbidden), false, `${forbidden} must not be cataloged`);
    }
    await assert.rejects(
      () =>
        callTool('docs_read', { query: { repo: 'axle', path: 'README.md' } }, auth, {
          ...never,
          env,
        }),
      (err) => err.code === 'forbidden',
    );
    await assert.rejects(
      () => callTool('mention_queue_ack', { id: 'm-1', action: 'ack' }, auth, { ...never, env }),
      (err) => err.code === 'forbidden',
    );
    await assert.rejects(
      () => callTool('operator_policy', {}, auth, { ...never, env }),
      (err) => err.code === 'forbidden',
    );
  } finally {
    close();
  }
});

test('exchange stamps exact configured scopes for an allowlisted service-account responder and advertises only matching mention queue + issue tools', async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        access_token: jwt({
          sub: 'sa-responder',
          aud: 'control-api',
          azp: 'mcp-axle',
          iss: issuer,
          groups: ['/hub-admins'],
          preferred_username: 'service-account-axle-responder-example',
        }),
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}/realms/hub`;
  try {
    const exchange = createTokenExchange({
      issuer,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
      serviceAccountCallers: [
        {
          kind: 'service-account',
          clientId: 'axle-responder-example',
          responder: 'example',
          scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
        },
        // Duplicate clientId with narrower scopes and non-string responder: first entry wins, no startup crash.
        {
          kind: 'service-account',
          clientId: 'axle-responder-example',
          responder: 123,
          scopes: ['mentions:wait'],
        },
      ],
    });
    const auth = await authorize('caller-token', { exchange });
    const { principal } = auth;
    assert.equal(principal.kind, 'service-account');
    assert.equal(principal.client, 'axle-responder-example');
    assert.equal(principal.role, '');
    assert.equal(principal.email, null);
    assert.equal(principal.binding, 'hub');
    assert.deepEqual(principal.scopes, ['mentions:read', 'mentions:ack', 'mentions:wait']);

    const env = {
      MCP_AXLE_MENTION_QUEUE_ENABLED: 'true',
      MCP_AXLE_PLANKA_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ENABLED: 'true',
    };
    const names = allowedToolNames(env, principal);
    const catalogNames = toolCatalog(env, principal).map((t) => t.name);
    assert.deepEqual(catalogNames, names);
    for (const expected of [
      'repos_issue_create',
      'repos_issue_comment',
      'mention_queue_list',
      'mention_responder_heartbeat',
      'mention_queue_ack',
      'assistant_turn_get',
      'assistant_reply',
      'assistant_progress',
      'mention_verify',
    ]) {
      assert.ok(names.includes(expected), `${expected} must be advertised`);
    }
    for (const forbidden of [
      'mention_queue_admin',
      'operator_policy',
      'hub_memory_search',
      'hub_memory_note',
      'cloud_cost_report',
      'docs_read',
      'diagnostics_namespaces',
      'repos_pulls',
      'repos_pull_merge',
      'planka_list_cards',
      'runners_list',
    ]) {
      assert.equal(names.includes(forbidden), false, `${forbidden} must not be advertised`);
    }

    const forwarded = [];
    const ackResult = await callTool(
      'mention_queue_ack',
      { id: 'm-1', action: 'ack', responder: 'example' },
      auth,
      {
        controlApiBase: 'http://control.internal',
        env,
        fetchImpl: async (url, init) => {
          forwarded.push({ url, method: init.method, body: JSON.parse(init.body) });
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
        },
      },
    );
    assert.deepEqual(ackResult, { ok: true });
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].url, 'http://control.internal/api/hub/mentions');
    assert.equal(forwarded[0].body.name, 'mention_queue_ack');

    await assert.rejects(
      () =>
        callTool('docs_read', { query: { repo: 'axle', path: 'README.md' } }, auth, {
          ...never,
          env,
        }),
      (err) => err.code === 'forbidden',
    );
    await assert.rejects(
      () =>
        callTool('mention_queue_admin', { id: 'm-1', action: 'release' }, auth, { ...never, env }),
      (err) => err.code === 'forbidden',
    );
  } finally {
    server.close();
  }
});

test('exchange unlocks operator_policy and hub_memory_* ONLY for service accounts in policyCallers (without cloud_cost_report or hub-admin tools)', async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        access_token: jwt({
          sub: 'sa-policy',
          aud: 'control-api',
          azp: 'mcp-axle',
          iss: issuer,
          groups: ['/hub-admins'],
          preferred_username: 'service-account-axle-responder-policy',
        }),
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}/realms/hub`;
  try {
    const exchange = createTokenExchange({
      issuer,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
      policyCallers: [
        { kind: 'service-account', clientId: 'axle-responder-policy' },
        { kind: 'service-account', clientId: 'axle-responder-policy' },
      ],
    });
    const auth = await authorize('caller-token', { exchange });
    assert.equal(auth.principal.kind, 'service-account');
    assert.equal(auth.principal.role, '');
    assert.deepEqual(auth.principal.scopes, []);
    assert.equal(auth.principal.policyCaller, true);

    const env = { MCP_AXLE_MENTION_QUEUE_ENABLED: 'true', MCP_AXLE_PLANKA_ENABLED: 'true' };
    const names = allowedToolNames(env, auth.principal);
    const catalogNames = toolCatalog(env, auth.principal).map((t) => t.name);
    assert.deepEqual(catalogNames, names);
    for (const expected of [
      'repos_issue_create',
      'repos_issue_comment',
      'operator_policy',
      'hub_memory_note',
      'hub_memory_upload',
      'hub_memory_search',
      'hub_memory_catchup',
      'hub_memory_kg',
    ]) {
      assert.ok(names.includes(expected), `${expected} must be advertised for policy caller`);
    }
    for (const forbidden of [
      'cloud_cost_report',
      'runners_refusals',
      'github_webhook_status',
      'docs_read',
      'repos_pulls',
      'repos_pull_merge',
      'planka_list_cards',
      'mention_queue_list',
      'mention_queue_ack',
    ]) {
      assert.equal(names.includes(forbidden), false, `${forbidden} must not be advertised`);
    }

    const seen = [];
    const policyRes = await callTool('operator_policy', {}, auth, {
      controlApiBase: 'http://control.internal',
      env,
      fetchImpl: async (url) => {
        seen.push(url);
        return { ok: true, status: 200, text: async () => JSON.stringify({ valid: true }) };
      },
    });
    assert.deepEqual(policyRes, { valid: true });
    assert.equal(seen[0], 'http://control.internal/api/hub/admin-policy');

    const memRes = await callTool('hub_memory_search', { query: 'decision' }, auth, {
      controlApiBase: 'http://control.internal',
      env,
      fetchImpl: async (url) => {
        seen.push(url);
        return { ok: true, status: 200, text: async () => JSON.stringify({ hits: [] }) };
      },
    });
    assert.deepEqual(memRes, { hits: [] });
    assert.match(seen[1], /\/api\/hub\/memory\/search/);

    await assert.rejects(
      () => callTool('cloud_cost_report', { since: '30d' }, auth, { ...never, env }),
      (err) => err.code === 'forbidden',
    );
  } finally {
    server.close();
  }
});

test('createTokenExchange fails closed on scope escalation or invalid serviceAccountCallers / policyCallers entries', () => {
  const base = {
    issuer: 'https://auth.example.test/realms/hub',
    clientId: 'mcp-axle',
    clientSecret: 'secret',
    audience: 'control-api',
  };
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        serviceAccountCallers: [
          {
            kind: 'service-account',
            clientId: 'axle-responder-example',
            scopes: ['mentions:read', 'repos:write'],
          },
        ],
      }),
    /mentions:read, mentions:ack, or mentions:wait/,
  );
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        serviceAccountCallers: [
          {
            kind: 'service-account',
            clientId: 'axle-responder-example',
            scopes: ['tenants:read'],
          },
        ],
      }),
    /mentions:read, mentions:ack, or mentions:wait/,
  );
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        serviceAccountCallers: [
          {
            kind: 'human',
            role: 'hub-admin',
            scopes: ['mentions:read'],
          },
        ],
      }),
    /kind must be service-account/,
  );
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        serviceAccountCallers: [
          {
            kind: 'service-account',
            clientId: 'axle-responder-example',
            role: 'hub-admin',
            scopes: ['mentions:read'],
          },
        ],
      }),
    /not role or persona/,
  );
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        serviceAccountCallers: 'not-json',
      }),
    /JSON array/,
  );
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        policyCallers: [{ kind: 'human', clientId: 'axle-responder-example' }],
      }),
    /kind must be service-account/,
  );
  assert.throws(
    () =>
      createTokenExchange({
        ...base,
        policyCallers: [
          { kind: 'service-account', clientId: 'axle-responder-example', scopes: ['repos:write'] },
        ],
      }),
    /clientId only/,
  );
});

test('service-account with spoofed role or escalated scopes fails closed in allowedToolNames and toolCatalog', () => {
  const spoofed = {
    subject: 'sa-spoof',
    email: null,
    client: 'axle-responder-spoof',
    kind: 'service-account',
    role: 'hub-admin',
    scopes: ['tenants:read', 'repos:write', 'diagnostics:read', 'mentions:read'],
    binding: 'hub',
  };
  const env = {
    MCP_AXLE_MENTION_QUEUE_ENABLED: 'true',
    MCP_AXLE_PLANKA_ENABLED: 'true',
    MCP_AXLE_RUNNERS_ENABLED: 'true',
  };
  const names = allowedToolNames(env, spoofed);
  const catalogNames = toolCatalog(env, spoofed).map((t) => t.name);
  assert.deepEqual(catalogNames, names);
  assert.ok(names.includes('mention_queue_list'));
  assert.ok(names.includes('repos_issue_create'));
  assert.equal(names.includes('mention_queue_ack'), false);
  assert.equal(names.includes('operator_policy'), false);
  assert.equal(names.includes('hub_memory_search'), false);
  assert.equal(names.includes('docs_read'), false);
  assert.equal(names.includes('repos_pull_merge'), false);
  assert.equal(names.includes('diagnostics_namespaces'), false);
  assert.equal(names.includes('planka_list_cards'), false);
  assert.equal(names.includes('runners_list'), false);
  // Non-hub binding fails closed to zero tools, even excluding issue filing.
  assert.deepEqual(allowedToolNames(env, { ...spoofed, binding: 'unknown' }), []);
});

test('exchange refuses a service account that is not in hub-admins', async () => {
  const { exchange, close } = await exchangeWith((iss) => ({
    sub: 'sa-2',
    aud: 'control-api',
    azp: 'mcp-axle',
    iss,
    groups: [],
    preferred_username: 'service-account-axle-responder-claude-code',
  }));
  try {
    await assert.rejects(() => exchange('caller-token'), /no hub-admin group/);
  } finally {
    close();
  }
});

test('exchange leaves the role off without a hub-admin group, and the hub-admin tools refuse', async () => {
  const { exchange, close } = await exchangeWith((iss) => ({
    sub: 'sub-2',
    email: 'x@example.test',
    aud: 'control-api',
    iss,
    groups: ['/spoke-admins'],
  }));
  try {
    const auth = await authorize('caller-token', { exchange });
    assert.equal(auth.principal.role, undefined);
    await assert.rejects(
      () => callTool('tenants_diagnostic_run', { slug: 'hub', reason: 'probe it' }, auth, never),
      /hub-admin session/,
    );
    await assert.rejects(
      () => callTool('requests_cancel', { requestId: 'r1', reason: 'no' }, auth, never),
      /hub-admin session/,
    );
  } finally {
    close();
  }
});

test('exchange binds another issuer to no hub, and the hub-admin tools refuse', async () => {
  const { exchange, close } = await exchangeWith(() => ({
    sub: 'sub-3',
    email: 'y@example.test',
    aud: 'control-api',
    iss: 'https://kc.example.test/realms/tenant-ec',
    groups: ['hub-admins'],
  }));
  try {
    const auth = await authorize('caller-token', { exchange });
    assert.equal(auth.principal.binding, 'unknown');
    await assert.rejects(
      () => callTool('tenants_diagnostic_run', { slug: 'hub', reason: 'probe it' }, auth, never),
      /hub-admin session/,
    );
  } finally {
    close();
  }
});

test('group roles: default is hub-admins only; the retired operators group is not a hub admin; bad pairs throw', () => {
  assert.deepEqual(parseGroupRoles(''), { 'hub-admins': 'hub-admin' });
  assert.equal(roleFromGroups(['/hub-admins']), 'hub-admin');
  assert.equal(roleFromGroups(['/operators']), undefined);
  assert.equal(roleFromGroups(['admins', 42]), undefined);
  assert.equal(roleFromGroups(['it'], parseGroupRoles('it=hub-admin')), 'hub-admin');
  assert.throws(() => parseGroupRoles('it=operator'), /MCP_AXLE_GROUP_ROLES/);
  assert.throws(() => parseGroupRoles('it=admin'), /MCP_AXLE_GROUP_ROLES/);
});

test('request decision tools follow the exchange role mapping: hub-admins on the hub issuer only', async () => {
  let claims = {};
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: jwt({
            sub: 'sub-1',
            email: 'casey@example.test',
            aud: 'control-api',
            azp: 'mcp-axle',
            ...claims,
          }),
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}/realms/hub`;
  const decisions = [
    'requests_preview',
    'requests_approve',
    'requests_reject',
    'requests_close',
    'requests_applied',
  ];
  const names = (principal) => toolCatalog({}, principal).map((tool) => tool.name);
  try {
    const exchange = createTokenExchange({
      issuer,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
    });
    claims = { iss: issuer, groups: ['/hub-admins'] };
    const admin = await exchange('caller-token');
    for (const name of decisions) assert.ok(names(admin.principal).includes(name), name);
    assert.deepEqual(capabilities({}, admin.principal).decisions, decisions);

    claims = { iss: issuer, groups: ['/operators'] };
    const retired = await exchange('caller-token');
    assert.equal(
      retired.principal.role,
      undefined,
      'the retired operators group is not a hub admin',
    );
    for (const name of decisions)
      assert.equal(names(retired.principal).includes(name), false, name);
    await assert.rejects(
      () =>
        callTool(
          'requests_reject',
          { id: 'r1', note: 'n', payloadHash: 'a', updatedAt: 'b' },
          { controlToken: retired.controlToken, principal: retired.principal },
          {
            fetchImpl: async () => {
              throw new Error('must not be called');
            },
          },
        ),
      /hub-admin session/,
    );

    claims = { iss: 'https://auth.example.test/realms/client-acme', groups: ['/hub-admins'] };
    const foreign = await exchange('caller-token');
    assert.equal(foreign.principal.binding, 'unknown');
    for (const name of decisions)
      assert.equal(names(foreign.principal).includes(name), false, name);
    await assert.rejects(
      () =>
        callTool(
          'requests_preview',
          { id: 'r1' },
          { controlToken: foreign.controlToken, principal: foreign.principal },
          {
            fetchImpl: async () => {
              throw new Error('must not be called');
            },
          },
        ),
      /hub-admin session/,
    );
  } finally {
    server.close();
  }
});
