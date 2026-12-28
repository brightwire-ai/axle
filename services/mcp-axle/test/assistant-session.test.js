import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { TenantJwtSigner } from '../../control-api/src/jwt.js';
import { ASSISTANT_RESTRICTED_SCOPES } from '../../control-api/src/scopes.js';
import { allowedToolNames, authorize, callTool, sessionView, toolCatalog } from '../src/edge.js';
import { createAssistantSessionVerifier, createTokenExchange } from '../src/exchange.js';
import { createEdgeServer } from '../src/server.js';

function unsignedJwt(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `eyJhbGciOiJub25lIn0.${body}.sig`;
}

const edKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

test('exchange maps listed assistantClients to kind assistant, role hub-admin-assistant (never hub-admin)', async () => {
  let issuer;
  const kc = createServer((req, res) => {
    req.resume();
    const claims =
      req.url && req.headers['x-test-client'] === 'legacy'
        ? {
            sub: 'sa-legacy',
            aud: 'control-api',
            azp: 'mcp-axle',
            iss: issuer,
            groups: ['/hub-admins'],
            preferred_username: 'service-account-axle-responder-legacy',
          }
        : {
            sub: 'sa-assistant',
            aud: 'control-api',
            azp: 'mcp-axle',
            iss: issuer,
            groups: ['/hub-admins'],
            preferred_username: 'service-account-axle-admin-example',
          };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: unsignedJwt(claims) }));
  });
  await new Promise((resolve) => kc.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${kc.address().port}/realms/hub`;
  try {
    const exchange = createTokenExchange({
      issuer,
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
      assistantClients: ['axle-admin-example'],
    });
    const { principal } = await exchange('poller-token');
    assert.equal(principal.kind, 'assistant');
    assert.equal(principal.role, 'hub-admin-assistant');
    assert.equal(principal.tier, 'poller');
    assert.equal(principal.client, 'axle-admin-example');
    assert.equal(principal.binding, 'hub');
    assert.notEqual(principal.role, 'hub-admin');
  } finally {
    kc.close();
  }
});

test('edge verifies Control API row-scoped assistant JWT against JWKS without Keycloak exchange and enforces explicit-scope-only catalog', async () => {
  const signer = new TenantJwtSigner({ privateKeyPem: edKey, ttlSeconds: 3600 });
  const jwks = { keys: [signer.publicJwk()] };
  const minted = signer.mintAssistantRow({
    client: 'axle-admin-example',
    hubId: 'hub',
    rowId: 'row-123',
    threadId: 'thread-abc',
    cardId: '1001',
    responder: 'claude-code',
    ttlSeconds: 300,
  });

  const jwksServer = createServer((req, res) => {
    if (req.url === '/api/hub/assistant/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  const jwksUrl = `http://127.0.0.1:${jwksServer.address().port}/api/hub/assistant/jwks`;

  try {
    let exchangeCalled = false;
    const verifyAssistantSession = createAssistantSessionVerifier({
      jwksUrl,
      hubId: 'hub',
    });
    const auth = await authorize(minted.token, {
      exchange: async () => {
        exchangeCalled = true;
        throw new Error('Keycloak exchange must not be called for assistant row JWT');
      },
      verifyAssistantSession,
    });
    assert.equal(exchangeCalled, false);
    assert.equal(auth.controlToken, minted.token);
    assert.equal(auth.principal.kind, 'assistant');
    assert.equal(auth.principal.tier, 'restricted');
    assert.equal(auth.principal.role, 'hub-admin-assistant');
    assert.equal(auth.principal.subject, 'assistant:axle-admin-example');
    assert.equal(auth.principal.session.rowId, 'row-123');
    assert.equal(auth.principal.session.threadId, 'thread-abc');
    assert.equal(auth.principal.session.cardId, '1001');
    assert.deepEqual(auth.principal.scopes, [...ASSISTANT_RESTRICTED_SCOPES]);

    // Tampered token fails verification with unauthenticated (401).
    const [h, p] = minted.token.split('.');
    await assert.rejects(
      () =>
        authorize(`${h}.${p}.AAAA`, {
          exchange: async () => {
            throw new Error('must not fall back to exchange');
          },
          verifyAssistantSession,
        }),
      (err) => err.code === 'unauthenticated',
    );

    // Explicit-scope-only catalog: restricted reads + section 6.2 writes only.
    const fullEnv = {
      MCP_AXLE_PLANKA_ENABLED: 'true',
      MCP_AXLE_PLANKA_ALLOW_WRITES: 'true',
      MCP_AXLE_MATTERMOST_ENABLED: 'true',
      MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true',
      MCP_AXLE_HUB_CHAT_PROVIDER: 'mattermost',
      MCP_AXLE_MENTION_QUEUE_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
      MCP_AXLE_WORKFLOWS_ENABLED: 'true',
      MCP_AXLE_RENDER_ENABLED: 'true',
    };
    const names = toolCatalog(fullEnv, auth.principal).map((t) => t.name);
    const allowed = allowedToolNames(fullEnv, auth.principal);
    assert.deepEqual(allowed, names);

    // Allowed restricted reads & section 6.2 writes:
    for (const expected of [
      'fleet_status',
      'diagnostics_namespaces',
      'repos_file',
      'operator_policy',
      'hub_memory_search',
      'hub_memory_catchup',
      'hub_memory_kg',
      'hub_memory_note',
      'hub_memory_upload',
      'planka_get_card',
      'planka_create_comment',
      'planka_move_card',
      'planka_set_checklist_item',
      'mattermost_reply',
      'hub_chat_reply',
      'mention_queue_ack',
      'assistant_turn_get',
      'assistant_reply',
      'assistant_progress',
      'repos_issue_create',
      'repos_issue_comment',
    ]) {
      assert.ok(names.includes(expected), `expected ${expected} in restricted assistant catalog`);
    }

    // Forbidden tools must NEVER be advertised or allowed:
    for (const forbidden of [
      'repos_pull_merge',
      'repos_pull_open',
      'repos_branch_create',
      'repos_comment',
      'repos_labels',
      'repos_workflow_dispatch',
      'requests_approve',
      'requests_reject',
      'requests_applied',
      'requests_cancel',
      'runners_list',
      'runners_create',
      'planka_archive_board',
      'planka_delete_card',
      'planka_create_card',
      'mattermost_post',
      'hub_chat_post',
      'tenants_diagnostic_run',
      'tenants_announce',
      'hub_conversation',
      'mention_queue_admin',
    ]) {
      assert.ok(!names.includes(forbidden), `${forbidden} must not be in restricted catalog`);
      assert.ok(
        !allowed.includes(forbidden),
        `${forbidden} must not be in restricted allowedTools`,
      );
    }

    // Restricted assistant files GitHub issues as itself (no audit parameter required).
    const issueCalls = [];
    const issueOut = await callTool(
      'repos_issue_create',
      { repo: 'axle', title: 'Platform bug', body: 'Repro steps' },
      auth,
      {
        env: fullEnv,
        controlApiBase: 'http://control.internal',
        fetchImpl: async (url, init) => {
          issueCalls.push({ url, init });
          return {
            ok: true,
            status: 201,
            text: async () =>
              JSON.stringify({
                repo: 'example-org/axle',
                number: 123,
                url: 'https://github.com/example-org/axle/issues/123',
              }),
          };
        },
      },
    );
    assert.equal(issueOut.number, 123);
    assert.equal(issueCalls.length, 1);
    assert.equal(issueCalls[0].url, 'http://control.internal/api/repos/axle/issues');
    assert.equal(issueCalls[0].init.headers['x-axle-hub-agent-audit'], undefined);

    // Calling a forbidden tool at the edge is refused locally.
    await assert.rejects(
      () =>
        callTool(
          'repos_pull_merge',
          { repo: 'example-org/example-fleet', number: 1, headSha: 'deadbeef' },
          auth,
          {
            env: fullEnv,
            controlApiBase: 'http://control.internal',
            fetchImpl: async () => {
              throw new Error('must not forward forbidden tool');
            },
          },
        ),
      /hub-admin|assistant|forbidden|not allowed|cannot/i,
    );

    const view = sessionView(fullEnv, auth.principal);
    assert.equal(view.role, 'hub-admin-assistant');
    assert.equal(view.kind, 'assistant');
    assert.equal(view.tier, 'restricted');
  } finally {
    jwksServer.close();
  }
});

test('POST /work/:rowId/session proxies to control-api with exchanged poller token and rejects traversal', async () => {
  const seen = [];
  const edge = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async () => ({
      controlToken: 'exchanged-poller-token',
      principal: {
        subject: 'sa-1',
        kind: 'assistant',
        tier: 'poller',
        role: 'hub-admin-assistant',
        client: 'axle-admin-example',
        binding: 'hub',
        scopes: [],
      },
    }),
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, auth: init.headers.authorization });
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ token: 'row.jwt.sig', tier: 'restricted' }),
      };
    },
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${edge.address().port}`;
  try {
    const ok = await fetch(`${base}/work/row-123/session`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ responder: 'claude-code' }),
    });
    assert.equal(ok.status, 201);
    assert.deepEqual(seen, [
      {
        url: 'http://control.internal/api/hub/work/row-123/session',
        method: 'POST',
        auth: 'Bearer exchanged-poller-token',
      },
    ]);

    const bad = await fetch(`${base}/work/..%2Fsecrets/session`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(bad.status, 404);
  } finally {
    edge.close();
  }
});
