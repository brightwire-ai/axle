/**
 * Built-in `tools/list` response filtering (application/json + text/event-stream SSE, single +
 * batch, fail-closed) and end-to-end HTTP `repo-in-spoke-allowlist` + extended `personaOverrides`
 * enforcement through `createGateway`.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { validatePolicy } from '../config.js';
import { createGateway } from '../server.js';
import { filterJsonToolsList, filterSseToolsList, filterToolsListResponse } from '../tools-list.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const ALPHA_TOKEN = 'EXAMPLE-token-alpha-tools-list-012345';
const BETA_TOKEN = 'EXAMPLE-token-beta-tools-list-012345';

const ALL_UPSTREAM_TOOLS = [
  { name: 'github_status', description: 'read tool', inputSchema: { type: 'object' } },
  { name: 'github_get_file', description: 'repo read tool', inputSchema: { type: 'object' } },
  { name: 'github_create_comment', description: 'write tool', inputSchema: { type: 'object' } },
  {
    name: 'github_delete_comment',
    description: 'destructive tool',
    inputSchema: { type: 'object' },
  },
  { name: 'github_exec_shell', description: 'exec denied tool', inputSchema: { type: 'object' } },
  { name: 'github_policy_denied', description: 'set denied tool', inputSchema: { type: 'object' } },
  { name: 'github_untiered_tool', description: 'untiered tool', inputSchema: { type: 'object' } },
];

type UpstreamMode =
  | 'json'
  | 'sse'
  | 'sse-batch'
  | 'bad-json'
  | 'bad-sse'
  | 'bad-content-type'
  | 'oversized';

let upstreamMode: UpstreamMode = 'json';
let upstreamHits = 0;
let upstream: http.Server;
let gateway: http.Server;
let upstreamPort = 0;
let gatewayPort = 0;
const audits: AuditRecord[] = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      const isBatch = Array.isArray(parsed);
      const sessionHeaders = { 'mcp-session-id': 'sess-gh-123' };

      if (upstreamMode === 'bad-json') {
        res.writeHead(200, { 'content-type': 'application/json', ...sessionHeaders });
        res.end('{not-valid-json');
        return;
      }
      if (upstreamMode === 'bad-sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...sessionHeaders });
        res.end('event: message\ndata: {broken-json\n\n');
        return;
      }
      if (upstreamMode === 'bad-content-type') {
        res.writeHead(200, { 'content-type': 'text/html', ...sessionHeaders });
        res.end('<html><body>not mcp</body></html>');
        return;
      }
      if (upstreamMode === 'oversized') {
        res.writeHead(200, { 'content-type': 'application/json', ...sessionHeaders });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              tools: [
                {
                  name: 'github_status',
                  description: 'x'.repeat(20_000),
                  inputSchema: { type: 'object' },
                },
              ],
            },
          }),
        );
        return;
      }

      if (isBatch) {
        const responses = parsed.map((item: { id?: unknown; method?: string }) => {
          if (item.method === 'tools/list') {
            return { jsonrpc: '2.0', id: item.id ?? null, result: { tools: ALL_UPSTREAM_TOOLS } };
          }
          return { jsonrpc: '2.0', id: item.id ?? null, result: { pong: true } };
        });
        if (upstreamMode === 'sse' || upstreamMode === 'sse-batch') {
          res.writeHead(200, { 'content-type': 'text/event-stream', ...sessionHeaders });
          const frames = responses
            .map((r: unknown) => `event: message\ndata: ${JSON.stringify(r)}\n\n`)
            .join('');
          res.end(frames);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', ...sessionHeaders });
        res.end(JSON.stringify(responses));
        return;
      }

      if (parsed.method === 'tools/list') {
        const payload = {
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          result: { tools: ALL_UPSTREAM_TOOLS },
        };
        if (upstreamMode === 'sse') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            ...sessionHeaders,
          });
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', ...sessionHeaders });
        res.end(JSON.stringify(payload));
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json', ...sessionHeaders });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          result: { ok: true, tool: parsed?.params?.name ?? null },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamPort = (upstream.address() as { port: number }).port;

  const rawPolicy: PolicyDocument = {
    servers: {
      github: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          github_status: 'read',
          github_get_file: 'read',
          github_create_comment: 'write',
          github_delete_comment: 'destructive',
          github_exec_shell: 'exec',
          github_policy_denied: 'read',
        },
        effects: {
          github_get_file: { repository: ['repo'] },
          github_create_comment: { repository: ['repo'] },
          github_delete_comment: { repository: ['repo'] },
        },
      },
      planka: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: { planka_list_projects: 'read' },
      },
    },
    policySets: {
      spoke: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
          destructive: { decision: 'require-approval' },
          exec: { decision: 'deny' },
        },
        tools: { deny: ['github_policy_denied'] },
        guards: {
          mode: 'enforce',
          rules: [{ id: 'spoke-repos', type: 'repo-in-spoke-allowlist' }],
        },
        personaOverrides: {
          reader: {
            tools: { allow: ['github_status', 'github_get_file'] },
            repoAllowlist: ['example-org/alpha-app'],
          },
          'no-github': {
            servers: ['planka'],
          },
          widener: {
            repoAllowlist: ['example-org/alpha-app', 'other-org/forbidden'],
          },
        },
      },
    },
    tenants: {
      alpha: {
        policySet: 'spoke',
        servers: ['github', 'planka'],
        personas: ['main', 'reader', 'no-github', 'widener'],
        repoAllowlist: ['example-org/alpha-app', 'example-org/alpha-docs'],
      },
      beta: {
        policySet: 'spoke',
        servers: ['github'],
        personas: ['main'],
        repoAllowlist: ['example-org/beta-app'],
      },
    },
  };
  const policy = validatePolicy(rawPolicy);
  const tokens = {
    alpha: { sha256: sha256Hex(ALPHA_TOKEN) },
    beta: { sha256: sha256Hex(BETA_TOKEN) },
  };

  gateway = http.createServer(
    createGateway({
      policy: () => policy,
      tokens: () => tokens,
      audit: { write: (r) => audits.push(r) },
      maxToolsListResponseBytes: 8_192,
    }),
  );
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  gatewayPort = (gateway.address() as { port: number }).port;
});

after(async () => {
  await new Promise<void>((r) => gateway.close(() => r()));
  await new Promise<void>((r) => upstream.close(() => r()));
});

async function post(
  path: string,
  body: unknown,
  { token = ALPHA_TOKEN, persona }: { token?: string; persona?: string } = {},
) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (persona) headers['x-axle-persona'] = persona;
  const res = await fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    text: await res.text(),
  };
}

test('filterJsonToolsList & filterSseToolsList: single, batch, multiline data, comments, and fail-closed cases', () => {
  const onlyA = (name: string) => name === 'tool_a';

  // Single JSON
  const j1 = filterJsonToolsList(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [{ name: 'tool_a' }, { name: 'tool_b' }, { bad: true }] },
    }),
    onlyA,
  );
  assert.equal(j1.ok, true);
  assert.deepEqual(JSON.parse(j1.body).result.tools, [{ name: 'tool_a' }]);

  // Batch JSON (ping + tools/list + error)
  const jBatch = filterJsonToolsList(
    JSON.stringify([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'tool_a' }, { name: 'tool_b' }] } },
      { jsonrpc: '2.0', id: 3, error: { code: -32601, message: 'nope' } },
    ]),
    onlyA,
  );
  assert.equal(jBatch.ok, true);
  const parsedBatch = JSON.parse(jBatch.body);
  assert.deepEqual(parsedBatch[1].result.tools, [{ name: 'tool_a' }]);
  assert.equal(parsedBatch[2].error.code, -32601);

  // SSE with comment, priming empty data, multiline data, and CRLF
  const sseInput =
    ': keepalive\r\n\r\nid: 1\r\ndata:\r\n\r\nevent: message\r\nid: 2\r\ndata: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"tools":[{"name":"tool_a"},{"name":"tool_b"}]}}\r\n\r\n';
  const s1 = filterSseToolsList(sseInput, onlyA);
  assert.equal(s1.ok, true);
  assert.match(s1.body, /^: keepalive\n\nid: 1\ndata:\n\nevent: message\nid: 2\ndata: /);
  const dataLine = s1.body.split('\n').find((l) => l.startsWith('data: {'));
  assert.ok(dataLine);
  assert.deepEqual(JSON.parse(dataLine.slice(6)).result.tools, [{ name: 'tool_a' }]);

  // Fail-closed cases
  assert.equal(filterJsonToolsList('{bad', onlyA).ok, false);
  assert.equal(filterJsonToolsList('{"jsonrpc":"2.0","result":{"tools":"oops"}}', onlyA).ok, false);
  assert.equal(filterSseToolsList('event: message\ndata: {bad\n\n', onlyA).ok, false);
  assert.equal(filterSseToolsList('<html>not sse</html>', onlyA).ok, false);
  assert.equal(filterToolsListResponse('text/plain', 'hello', onlyA).ok, false);
  assert.equal(filterToolsListResponse(undefined, '{}', onlyA).ok, false);
});

test('HTTP built-in tools/list filtering: application/json and text/event-stream SSE (single + batch) respect tenant & personaOverrides', async () => {
  // 1. application/json as main persona: keeps allow + approval-required, strips exec, policy-denied, untiered.
  upstreamMode = 'json';
  const mainJson = await post(
    '/mcp/github',
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { persona: 'main' },
  );
  assert.equal(mainJson.status, 200);
  assert.match(mainJson.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(mainJson.headers.get('mcp-session-id'), 'sess-gh-123');
  assert.ok(mainJson.headers.get('x-axle-request-id'));
  assert.equal(
    Number(mainJson.headers.get('content-length')),
    Buffer.byteLength(mainJson.text, 'utf8'),
  );
  const mainTools = JSON.parse(mainJson.text).result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(mainTools, [
    'github_status',
    'github_get_file',
    'github_create_comment',
    'github_delete_comment',
  ]);

  // 2. application/json as reader persona: only persona tools.allow entries visible.
  const readerJson = await post(
    '/mcp/github',
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { persona: 'reader' },
  );
  assert.equal(readerJson.status, 200);
  const readerTools = JSON.parse(readerJson.text).result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(readerTools, ['github_status', 'github_get_file']);

  // 3. application/json as no-github persona (personaOverrides.servers = ['planka']): sees 0 tools on github.
  const noGhJson = await post(
    '/mcp/github',
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
    { persona: 'no-github' },
  );
  assert.equal(noGhJson.status, 200);
  assert.deepEqual(JSON.parse(noGhJson.text).result.tools, []);

  // 4. text/event-stream SSE (single) as reader persona: preserves content-type & session id, filters SSE data frame.
  upstreamMode = 'sse';
  const readerSse = await post(
    '/mcp/github',
    { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
    { persona: 'reader' },
  );
  assert.equal(readerSse.status, 200);
  assert.match(readerSse.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(readerSse.headers.get('mcp-session-id'), 'sess-gh-123');
  assert.ok(readerSse.headers.get('x-axle-request-id'));
  const sseDataLine = readerSse.text.split('\n').find((l) => l.startsWith('data: '));
  assert.ok(sseDataLine);
  assert.deepEqual(
    JSON.parse(sseDataLine.slice(6)).result.tools.map((t: { name: string }) => t.name),
    ['github_status', 'github_get_file'],
  );

  // 5. Batch JSON-RPC over application/json and text/event-stream SSE.
  const batchReq = [
    { jsonrpc: '2.0', id: 10, method: 'ping', params: {} },
    { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
  ];
  upstreamMode = 'json';
  const batchJson = await post('/mcp/github', batchReq, { persona: 'reader' });
  assert.equal(batchJson.status, 200);
  const batchParsed = JSON.parse(batchJson.text);
  assert.deepEqual(batchParsed[0].result, { pong: true });
  assert.deepEqual(
    batchParsed[1].result.tools.map((t: { name: string }) => t.name),
    ['github_status', 'github_get_file'],
  );

  upstreamMode = 'sse-batch';
  const batchSse = await post('/mcp/github', batchReq, { persona: 'reader' });
  assert.equal(batchSse.status, 200);
  assert.match(batchSse.headers.get('content-type') ?? '', /^text\/event-stream/);
  const ssePayloads = batchSse.text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  assert.equal(ssePayloads.length, 2);
  assert.deepEqual(ssePayloads[0].result, { pong: true });
  assert.deepEqual(
    ssePayloads[1].result.tools.map((t: { name: string }) => t.name),
    ['github_status', 'github_get_file'],
  );
});

test('HTTP built-in tools/list fails closed (502) on malformed JSON, malformed SSE, unexpected content-type, or oversized response', async () => {
  const req = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  for (const [mode, expectedReason] of [
    ['bad-json', 'invalid-json'],
    ['bad-sse', 'invalid-json'],
    ['bad-content-type', 'unsupported-content-type'],
    ['oversized', 'response-too-large'],
  ] as const) {
    upstreamMode = mode;
    audits.length = 0;
    const res = await post('/mcp/github', req, { persona: 'main' });
    assert.equal(res.status, 502, mode);
    const body = JSON.parse(res.text);
    assert.equal(body.error.data.type, 'tools_list_filter_failed', mode);
    assert.equal(body.error.data.reason, expectedReason, mode);
    assert.equal(audits[0]?.decision, 'deny:tools-list-filter', mode);
  }
});

test('HTTP repo-in-spoke-allowlist guard: enforces tenant allowlist, persona narrowing, no widening, and returns structured repos in 403 guard_denied', async () => {
  upstreamMode = 'json';
  const callGetFile = (repo: unknown) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'github_get_file', arguments: repo === undefined ? {} : { repo } },
  });

  // Allowed repo for alpha main -> 200 upstream called.
  upstreamHits = 0;
  const ok = await post('/mcp/github', callGetFile('Example-Org/Alpha-Docs'), { persona: 'main' });
  assert.equal(ok.status, 200);
  assert.equal(upstreamHits, 1);

  // Cross-tenant repo -> 403 guard_denied with repos in RPC error data; upstream NOT called.
  upstreamHits = 0;
  audits.length = 0;
  const denied = await post('/mcp/github', callGetFile('example-org/beta-app'), {
    persona: 'main',
  });
  assert.equal(denied.status, 403);
  assert.equal(upstreamHits, 0);
  const deniedBody = JSON.parse(denied.text);
  assert.equal(deniedBody.error.code, -32012);
  assert.equal(deniedBody.error.data.type, 'guard_denied');
  assert.equal(deniedBody.error.data.guardType, 'repo-in-spoke-allowlist');
  assert.deepEqual(deniedBody.error.data.fields, ['repo']);
  assert.deepEqual(deniedBody.error.data.repos, ['example-org/beta-app']);
  assert.deepEqual(audits[0]?.guards?.[0]?.repos, ['example-org/beta-app']);

  // Missing repo -> 403 guard_denied (malformed, fail-closed).
  upstreamHits = 0;
  const missing = await post('/mcp/github', callGetFile(undefined), { persona: 'main' });
  assert.equal(missing.status, 403);
  assert.equal(upstreamHits, 0);

  // Persona narrowing: reader allows alpha-app, denies alpha-docs.
  upstreamHits = 0;
  const readerOk = await post('/mcp/github', callGetFile('example-org/alpha-app'), {
    persona: 'reader',
  });
  assert.equal(readerOk.status, 200);
  assert.equal(upstreamHits, 1);

  upstreamHits = 0;
  const readerDenied = await post('/mcp/github', callGetFile('example-org/alpha-docs'), {
    persona: 'reader',
  });
  assert.equal(readerDenied.status, 403);
  assert.equal(upstreamHits, 0);
  assert.deepEqual(JSON.parse(readerDenied.text).error.data.repos, ['example-org/alpha-docs']);

  // Persona CANNOT widen beyond tenant ceiling!
  upstreamHits = 0;
  const widenDenied = await post('/mcp/github', callGetFile('other-org/forbidden'), {
    persona: 'widener',
  });
  assert.equal(widenDenied.status, 403);
  assert.equal(upstreamHits, 0);
  assert.deepEqual(JSON.parse(widenDenied.text).error.data.repos, ['other-org/forbidden']);

  // Tenant beta can access its own repo and cannot access alpha's repo.
  upstreamHits = 0;
  const betaOk = await post('/mcp/github', callGetFile('example-org/beta-app'), {
    token: BETA_TOKEN,
    persona: 'main',
  });
  assert.equal(betaOk.status, 200);
  assert.equal(upstreamHits, 1);

  upstreamHits = 0;
  const betaCross = await post('/mcp/github', callGetFile('example-org/alpha-app'), {
    token: BETA_TOKEN,
    persona: 'main',
  });
  assert.equal(betaCross.status, 403);
  assert.equal(upstreamHits, 0);
});
