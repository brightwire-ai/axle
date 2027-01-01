import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import type { AuditSink } from '../audit.js';
import {
  decideRemoteToolCall,
  filterToolsListBody,
  isSafeRemoteUpstreamUrl,
  type RemoteConnectorConfig,
  RemoteMcpBrokerClient,
} from '../remote-mcp.js';
import { parseRoute } from '../routing.js';
import { createGateway } from '../server.js';
import type { AuditRecord, PolicyDocument, TokensDocument } from '../types.js';

function makeAuditSink(): AuditSink & { records: AuditRecord[] } {
  const records: AuditRecord[] = [];
  return {
    records,
    write(rec: AuditRecord) {
      records.push(rec);
    },
  };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const ACME_TOKEN = 'fixture-acme-gateway-token-1';
const OTHER_TOKEN = 'fixture-other-gateway-token-2';
const UPSTREAM_BEARER = `fixture_upstream_${'u'.repeat(24)}`;
const CONNECTOR_ID = 'rmcp_0123456789abcdef';

const POLICY: PolicyDocument = {
  policySets: {
    default: {
      tiers: { read: { decision: 'allow' }, write: { decision: 'require-approval' } },
    },
  },
  servers: {},
  tenants: {
    acme: {
      policySet: 'default',
      servers: [],
      personas: ['main', 'testbed-verifier'],
    },
    other: {
      policySet: 'default',
      servers: [],
      personas: ['main'],
    },
  },
};

const TOKENS: TokensDocument = {
  acme: { sha256: sha256(ACME_TOKEN) },
  other: { sha256: sha256(OTHER_TOKEN) },
};

test('parseRoute parses /mcp/remote/:id and rejects malformed connector ids', () => {
  assert.deepEqual(parseRoute(`/mcp/remote/${CONNECTOR_ID}`), {
    server: 'remote',
    remoteId: CONNECTOR_ID,
    rest: '',
    query: '',
  });
  assert.equal(parseRoute('/mcp/remote/not-a-valid-id'), null);
  assert.equal(parseRoute(`/mcp/remote/${CONNECTOR_ID}/../escape`), null);
});

test('decideRemoteToolCall, isSafeRemoteUpstreamUrl, and filterToolsListBody enforce read-only allowlist and personas', () => {
  const conn: RemoteConnectorConfig = {
    id: CONNECTOR_ID,
    slug: 'acme',
    name: 'linear-ro',
    url: 'https://mcp.linear.example/mcp',
    host: 'mcp.linear.example',
    authType: 'bearer',
    mode: 'read-only',
    allowedTools: ['list_issues'],
    allowedPersonas: ['testbed-verifier'],
    status: 'active',
    bearerToken: UPSTREAM_BEARER,
  };
  assert.equal(isSafeRemoteUpstreamUrl('https://mcp.linear.example/mcp'), true);
  assert.equal(isSafeRemoteUpstreamUrl('http://mcp.linear.example/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://169.254.169.254/latest'), false);
  assert.equal(
    isSafeRemoteUpstreamUrl('https://control-api.platform.svc.cluster.local/mcp'),
    false,
  );
  assert.equal(isSafeRemoteUpstreamUrl('https://[::1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[::ffff:127.0.0.1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[::ffff:7f00:1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[64:ff9b::7f00:1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[2002:7f00:1::]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[fc00::1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[::127.0.0.1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[::7f00:1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[::ffff:0:127.0.0.1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://[fec0::1]/mcp'), false);
  assert.equal(isSafeRemoteUpstreamUrl('https://8.8.8.8/mcp'), true);

  assert.equal(
    decideRemoteToolCall(conn, 'other', 'testbed-verifier', 'tools/call', 'list_issues').allow,
    false,
  );
  assert.equal(
    decideRemoteToolCall(conn, 'acme', 'main', 'tools/call', 'list_issues').reason,
    'deny:remote-persona',
  );
  assert.equal(
    decideRemoteToolCall(conn, 'acme', 'testbed-verifier', 'tools/call', 'delete_issue').reason,
    'deny:remote-tool-not-allowed',
  );
  assert.equal(
    decideRemoteToolCall(conn, 'acme', 'testbed-verifier', 'tools/call', 'list_issues').allow,
    true,
  );
  assert.equal(
    decideRemoteToolCall(conn, 'acme', 'testbed-verifier', 'tools/list', null).allow,
    true,
  );

  const filtered = JSON.parse(
    filterToolsListBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          tools: [{ name: 'list_issues' }, { name: 'delete_issue' }],
        },
      }),
      ['list_issues'],
    ),
  ) as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(
    filtered.result.tools.map((t) => t.name),
    ['list_issues'],
  );
});

test('HTTP /mcp/remote/:id proxy: default-off 404, cross-tenant denial, persona restriction, write-tool refusal, tools/list filtering, bearer injection, and audit', async () => {
  const audit = makeAuditSink();
  const connector: RemoteConnectorConfig = {
    id: CONNECTOR_ID,
    slug: 'acme',
    name: 'linear-ro',
    url: 'https://mcp.linear.example/mcp',
    host: 'mcp.linear.example',
    authType: 'bearer',
    mode: 'read-only',
    allowedTools: ['list_issues'],
    allowedPersonas: ['testbed-verifier'],
    status: 'active',
    bearerToken: UPSTREAM_BEARER,
  };
  let seenAuth = '';
  const fakeFetch: typeof fetch = async (_url, init) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    seenAuth = h.authorization ?? '';
    const rpc = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')) as {
      id: number;
      method: string;
    };
    if (rpc.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: [{ name: 'list_issues' }, { name: 'delete_issue' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: 'ok' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  // Default-off -> 404.
  const offServer = http.createServer(
    createGateway({
      policy: () => POLICY,
      tokens: () => TOKENS,
      audit: makeAuditSink(),
    }),
  );
  await new Promise<void>((r) => offServer.listen(0, '127.0.0.1', r));
  try {
    const offPort = (offServer.address() as { port: number }).port;
    const offRes = await fetch(`http://127.0.0.1:${offPort}/mcp/remote/${CONNECTOR_ID}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ACME_TOKEN}`,
        'x-axle-persona': 'testbed-verifier',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(offRes.status, 404);
  } finally {
    await new Promise<void>((r) => offServer.close(() => r()));
  }

  // Enabled server with short-TTL broker client.
  const broker = new RemoteMcpBrokerClient('http://control-api:8080', {
    brokerSecret: 'sec',
    fetchImpl: async (url) => {
      if (String(url).includes(`/acme/${CONNECTOR_ID}/`)) {
        return new Response(JSON.stringify(connector), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    },
  });
  const srv = http.createServer(
    createGateway({
      policy: () => POLICY,
      tokens: () => TOKENS,
      audit,
      remoteMcpEnabled: true,
      remoteMcpBroker: broker,
      remoteMcpFetch: fakeFetch,
    }),
  );
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const call = async (token: string, persona: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/remote/${CONNECTOR_ID}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-axle-persona': persona,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };

  try {
    // Cross-tenant denied (404).
    assert.equal(
      (await call(OTHER_TOKEN, 'main', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status,
      404,
    );

    // Wrong persona (`main` when only `testbed-verifier` is allowed) -> 403.
    assert.equal(
      (
        await call(ACME_TOKEN, 'main', {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_issues' },
        })
      ).status,
      403,
    );

    // Non-allowlisted / write tool -> 403.
    assert.equal(
      (
        await call(ACME_TOKEN, 'testbed-verifier', {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'delete_issue' },
        })
      ).status,
      403,
    );

    // tools/list returns ONLY allowlisted read-only tools and injects bearer upstream.
    const listed = await call(ACME_TOKEN, 'testbed-verifier', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
    });
    assert.equal(listed.status, 200);
    assert.equal(seenAuth, `Bearer ${UPSTREAM_BEARER}`);
    assert.deepEqual(
      (JSON.parse(listed.text) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      ),
      ['list_issues'],
    );

    // Allowlisted read-only tool succeeds.
    const okCall = await call(ACME_TOKEN, 'testbed-verifier', {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_issues', arguments: {} },
    });
    assert.equal(okCall.status, 200);

    // Audit records emitted for allow & deny and NEVER contain bearer token.
    assert.ok(audit.records.some((r) => r.decision === 'deny:remote-persona'));
    assert.ok(audit.records.some((r) => r.decision === 'deny:remote-tool-not-allowed'));
    assert.ok(audit.records.some((r) => r.decision === 'allow:remote-tool'));
    assert.equal(JSON.stringify(audit.records).includes(UPSTREAM_BEARER), false);
    assert.equal(okCall.text.includes(UPSTREAM_BEARER), false);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
