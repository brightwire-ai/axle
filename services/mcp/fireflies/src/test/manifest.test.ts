/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14); gateway header contract. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);

test('tools.yaml lists every tool exactly once with a valid tier', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    name: m[1]!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    tier: m[2]!,
  }));
  assert.deepEqual(entries.map((e) => e.name).sort(), [...TOOL_NAMES].sort());
  for (const e of entries) assert.ok(TIERS.has(e.tier), `${e.name} has tier ${e.tier}`);
  const tier = (n: string) => entries.find((e) => e.name === n)?.tier;
  assert.equal(tier('fireflies_status'), 'read');
  assert.ok(
    entries.every((e) => e.tier === 'read'),
    'fireflies is read-only',
  );
});

test("the MCP server registers exactly the manifest's tools", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', new TenantResolver(new EnvCredSource({}))) as any;
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});

test('401 without tenant header; tools/list for any tenant; unconfigured tenant fails closed naming the secret', async () => {
  const { app } = createApp({} as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const post = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
  try {
    assert.equal(
      (await post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).status,
      401,
    );
    const res = await post(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { 'x-axle-tenant': 'alpha' },
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    for (const t of TOOL_NAMES) assert.ok(text.includes(`"${t}"`), `tools/list includes ${t}`);
    const t2 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'fireflies_list_transcripts', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t2, /Fireflies is not configured for tenant 'alpha'/);
    assert.match(t2, /int--fireflies--alpha--FIREFLIES_API_KEY/);
    assert.match(t2, /"isError":\s*true/);
    const t4 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'fireflies_status', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t4, /\\"configured\\":false/);
  } finally {
    srv.close();
  }
});
