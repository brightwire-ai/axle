/** Every registered tool has a risk tier and effects contract in tools.yaml; gateway header & kill-switch contract. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ControlApiClient } from '../control-api.js';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);

const READ_TOOLS = [
  'github_status',
  'github_list_repos',
  'github_get_tree',
  'github_get_file',
  'github_search_code',
  'github_list_issues',
  'github_get_issue',
  'github_list_comments',
  'github_get_comment',
  'github_list_pulls',
  'github_get_pull',
  'github_get_pull_diff',
  'github_issue_status',
];

const WRITE_TOOLS = [
  'github_file_issue',
  'github_create_comment',
  'github_update_comment',
  'github_manage_labels',
  'github_pull_draft_ready',
  'github_pull_review',
];

const DESTRUCTIVE_TOOLS = [
  'github_delete_comment',
  'github_pull_merge',
  'github_close_issue',
  'github_close_pull',
];

const UNSCOPED_TOOLS = new Set(['github_status', 'github_list_repos', 'github_issue_status']);

interface RegisteredToolView {
  inputSchema?: { shape?: Record<string, unknown> };
}

function registeredToolsOf(mcp: unknown): Record<string, RegisteredToolView> {
  return (mcp as { _registeredTools?: Record<string, RegisteredToolView> })._registeredTools ?? {};
}

function manifestEffects(text: string): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const m of text.matchAll(/^ {4}- name: (\S+)\n {6}tier: \S+\n((?: {6}.*\n)*)/gm)) {
    const toolName = m[1];
    const block = m[2] ?? '';
    if (!toolName) continue;
    for (const e of block.matchAll(/^ {8}(\w+): (.+)$/gm)) {
      const kind = e[1];
      const valRaw = (e[2] ?? '').trim();
      if (!kind) continue;
      let entry = out[toolName];
      if (!entry) {
        entry = {};
        out[toolName] = entry;
      }
      entry[kind] = valRaw.startsWith('[')
        ? valRaw
            .slice(1, -1)
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        : [valRaw];
    }
  }
  return out;
}

test('tools.yaml lists all 23 tools exactly once with expected tiers and repository effects', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
    name: m[1] ?? '',
    tier: m[2] ?? '',
  }));
  assert.equal(entries.length, 23);
  assert.deepEqual(entries.map((e) => e.name).sort(), [...TOOL_NAMES].sort());
  for (const e of entries) {
    assert.ok(TIERS.has(e.tier), `${e.name} has invalid tier ${e.tier}`);
  }

  const tierOf = (name: string) => entries.find((e) => e.name === name)?.tier;
  for (const name of READ_TOOLS) assert.equal(tierOf(name), 'read', name);
  for (const name of WRITE_TOOLS) assert.equal(tierOf(name), 'write', name);
  for (const name of DESTRUCTIVE_TOOLS) assert.equal(tierOf(name), 'destructive', name);

  const effects = manifestEffects(manifest);
  assert.equal(Object.keys(effects).length, 20);
  for (const name of TOOL_NAMES) {
    if (UNSCOPED_TOOLS.has(name)) {
      assert.equal(effects[name], undefined, `${name} must not declare effects.repository`);
    } else {
      assert.deepEqual(effects[name], { repository: ['repo'] }, `${name} repository effect`);
    }
  }

  for (const key of ['GITHUB_TOKEN', 'APP_ID', 'INSTALLATION_ID', 'PRIVATE_KEY', 'ORGS', 'REPOS']) {
    assert.match(
      manifest,
      new RegExp(`^ {6}- ${key}$`, 'm'),
      `tools.yaml declares credential key ${key}`,
    );
  }
  assert.match(manifest, /^ {8}- api\.github\.com$/m, 'tools.yaml declares api.github.com egress');
});

test('buildMcpServer registers exact tools and every effects.repository arg exists in Zod inputSchema', () => {
  const mcp = buildMcpServer(
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'autonomous',
      human: null,
      requestId: 'req-1',
    },
    {
      client: new ControlApiClient({ baseUrl: 'http://127.0.0.1:1' }),
      policy: { writesEnabled: false, destructiveEnabled: false },
    },
  );
  const tools = registeredToolsOf(mcp);
  assert.deepEqual(Object.keys(tools).sort(), [...TOOL_NAMES].sort());

  const effects = manifestEffects(manifest);
  assert.equal(
    Object.keys(effects).length,
    (manifest.match(/^ {6}effects:$/gm) ?? []).length,
    'every effects block parsed',
  );
  for (const [tool, kinds] of Object.entries(effects)) {
    const args = Object.keys(tools[tool]?.inputSchema?.shape ?? {});
    for (const [kind, names] of Object.entries(kinds)) {
      assert.ok(names.length > 0, `${tool} effect ${kind} names no argument`);
      for (const argName of names) {
        assert.ok(
          args.includes(argName),
          `${tool} effect ${kind} names '${argName}' which is absent from schema (${args.join(', ')})`,
        );
      }
    }
  }
});

test('HTTP endpoints: /healthz, 405 on GET/DELETE /mcp, 401 without tenant, tools/list, and kill switches', async () => {
  let fetchCalls = 0;
  const audits: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ ok: true, id: 99 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  // 1) Default kill switches OFF, no token configured
  const { app } = createApp({} as NodeJS.ProcessEnv, { fetchImpl: fakeFetch });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const baseHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const post = (p: number, body: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${p}/mcp`, {
      method: 'POST',
      headers: { ...baseHeaders, ...extra },
      body: JSON.stringify(body),
    });

  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, 'mcp-github');
    assert.equal(healthJson.writesEnabled, false);
    assert.equal(healthJson.destructiveEnabled, false);
    assert.equal(healthJson.customerOrgsEnabled, false);

    assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET' })).status, 405);
    assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'DELETE' })).status, 405);

    assert.equal(
      (await post(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).status,
      401,
    );

    const listRes = await post(
      port,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { 'x-axle-tenant': 'alpha' },
    );
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    for (const toolName of TOOL_NAMES) {
      assert.ok(listText.includes(`"${toolName}"`), `tools/list includes ${toolName}`);
    }

    // github_status reports unconfigured without calling upstream
    const statusText = await (
      await post(
        port,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'github_status', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha', 'x-axle-persona': 'engineering' },
      )
    ).text();
    assert.match(statusText, /\\"configured\\":\s*false/);
    assert.match(statusText, /\\"tenant\\":\s*\\"alpha\\"/);
    assert.equal(fetchCalls, 0);

    // Unconfigured token fails closed before upstream fetch
    const readText = await (
      await post(
        port,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'github_list_repos', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(readText, /CONTROL_API_TOKEN/);
    assert.match(readText, /"isError":\s*true/);
    assert.equal(fetchCalls, 0);

    // Write tool denied by MCP_GITHUB_WRITES_ENABLED kill switch before upstream call
    const writeDenied = await (
      await post(
        port,
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'github_create_comment',
            arguments: { repo: 'example-org/example-repo', number: 1, body: 'hi' },
          },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(writeDenied, /MCP_GITHUB_WRITES_ENABLED/);
    assert.match(writeDenied, /"isError":\s*true/);
    assert.equal(fetchCalls, 0);
  } finally {
    srv.close();
  }

  // 2) Writes enabled, destructive still disabled
  const { app: writeOnlyApp } = createApp(
    {
      CONTROL_API_TOKEN: 'test-token-value-123456789012345678901234567890',
      MCP_GITHUB_WRITES_ENABLED: 'true',
      MCP_GITHUB_DESTRUCTIVE_ENABLED: 'false',
    },
    { fetchImpl: fakeFetch, logAudit: (entry) => audits.push(entry) },
  );
  const srv2 = writeOnlyApp.listen(0, '127.0.0.1');
  await new Promise((r) => srv2.once('listening', r));
  const port2 = (srv2.address() as { port: number }).port;
  try {
    // Write succeeds and emits structured mcp.mutation audit log
    const writeOk = await (
      await post(
        port2,
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'github_create_comment',
            arguments: { repo: 'example-org/example-repo', number: 7, body: 'note' },
          },
        },
        {
          'x-axle-tenant': 'alpha',
          'x-axle-persona': 'engineering',
          'x-axle-request-id': 'req-write-1',
        },
      )
    ).text();
    assert.doesNotMatch(writeOk, /"isError":\s*true/);
    assert.equal(fetchCalls, 1);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.type, 'mcp.mutation');
    assert.equal(audits[0]?.tool, 'github_create_comment');
    assert.equal(audits[0]?.tenant, 'alpha');
    assert.equal(audits[0]?.persona, 'engineering');
    assert.equal(audits[0]?.repo, 'example-org/example-repo');
    assert.equal(audits[0]?.backend, 'control-api');

    // Destructive still denied before upstream call
    const destDenied = await (
      await post(
        port2,
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'github_delete_comment',
            arguments: { repo: 'example-org/example-repo', id: 55 },
          },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(destDenied, /MCP_GITHUB_DESTRUCTIVE_ENABLED/);
    assert.match(destDenied, /"isError":\s*true/);
    assert.equal(fetchCalls, 1);
  } finally {
    srv2.close();
  }

  // 3) Both writes and destructive enabled
  const { app: fullApp } = createApp(
    {
      CONTROL_API_TOKEN: 'test-token-value-123456789012345678901234567890',
      MCP_GITHUB_WRITES_ENABLED: 'true',
      MCP_GITHUB_DESTRUCTIVE_ENABLED: 'true',
    },
    { fetchImpl: fakeFetch, logAudit: (entry) => audits.push(entry) },
  );
  const srv3 = fullApp.listen(0, '127.0.0.1');
  await new Promise((r) => srv3.once('listening', r));
  const port3 = (srv3.address() as { port: number }).port;
  try {
    const destOk = await (
      await post(
        port3,
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'github_delete_comment',
            arguments: { repo: 'example-org/example-repo', id: 55 },
          },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.doesNotMatch(destOk, /"isError":\s*true/);
    assert.equal(fetchCalls, 2);
    assert.equal(audits.length, 2);
    assert.equal(audits[1]?.tool, 'github_delete_comment');
  } finally {
    srv3.close();
  }
});

test('signed v2+h2 human mutation records actor telemetry in mcp.mutation audit and forwards headers to Control API', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const forwardedHeaders: Array<Record<string, string>> = [];
  const audits: Array<Record<string, unknown>> = [];

  const fakeFetch: typeof fetch = async (_url, init) => {
    const hdrs: Record<string, string> = {};
    if (init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        hdrs[k.toLowerCase()] = String(v);
      }
    }
    forwardedHeaders.push(hdrs);
    return new Response(JSON.stringify({ ok: true, id: 77 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const { app } = createApp(
    {
      CONTROL_API_TOKEN: 'test-token-value-123456789012345678901234567890',
      MCP_GITHUB_WRITES_ENABLED: 'true',
      AXLE_TENANT_PUBLIC_KEY: pubPem,
    },
    { fetchImpl: fakeFetch, logAudit: (entry) => audits.push(entry) },
  );
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  try {
    const ts = Date.now();
    const reqId = 'req-h2-e2e';
    const v2Sig = `v2.${ts}.${sign(null, Buffer.from(`alpha\nengineering\n${reqId}\n${ts}`, 'utf8'), privateKey).toString('base64url')}`;
    const h2Sig = `h2.${ts}.${sign(null, Buffer.from(`alpha\nhuman\nkc-alice\nalice@example.test\neng,release-managers\nturn-55\n${reqId}\n${ts}`, 'utf8'), privateKey).toString('base64url')}`;

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
        'x-axle-persona': 'engineering',
        'x-axle-request-id': reqId,
        'x-axle-tenant-signature': v2Sig,
        'x-axle-actor-kind': 'human',
        'x-axle-human-subject': 'kc-alice',
        'x-axle-human-email': 'alice@example.test',
        'x-axle-human-groups': 'eng,release-managers',
        'x-axle-turn-id': 'turn-55',
        'x-axle-human-signature': h2Sig,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'github_create_comment',
          arguments: { repo: 'example-org/example-repo', number: 12, body: 'Looks good!' },
        },
      }),
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.doesNotMatch(bodyText, /"isError":\s*true/);

    assert.equal(forwardedHeaders.length, 1);
    assert.equal(forwardedHeaders[0]?.['x-axle-actor-kind'], 'human');
    assert.equal(forwardedHeaders[0]?.['x-axle-human-subject'], 'kc-alice');
    assert.equal(forwardedHeaders[0]?.['x-axle-human-email'], 'alice@example.test');
    assert.equal(forwardedHeaders[0]?.['x-axle-turn-id'], 'turn-55');

    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.type, 'mcp.mutation');
    assert.equal(audits[0]?.actorKind, 'human');
    assert.equal(audits[0]?.humanSubject, 'kc-alice');
    assert.equal(audits[0]?.humanEmail, 'alice@example.test');
    assert.equal(audits[0]?.turnId, 'turn-55');
  } finally {
    srv.close();
  }
});
