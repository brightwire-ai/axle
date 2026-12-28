/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14). */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);
const gates = { writes: false, ledgerWrites: false, settings: false };

test('tools.yaml lists every tool exactly once with a valid tier', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    name: m[1]!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    tier: m[2]!,
  }));
  assert.deepEqual(entries.map((e) => e.name).sort(), [...TOOL_NAMES].sort());
  for (const e of entries) assert.ok(TIERS.has(e.tier), `${e.name} has tier ${e.tier}`);
  assert.equal(entries.find((e) => e.name === 'akaunting_delete_invoice')?.tier, 'destructive');
  assert.equal(entries.find((e) => e.name === 'akaunting_record_payment')?.tier, 'financial');
  assert.equal(entries.find((e) => e.name === 'akaunting_list_invoices')?.tier, 'read');
});

test("the MCP server registers exactly the manifest's tools", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', new TenantResolver(new Map()), gates) as any;
  const registered = Object.keys(mcp._registeredTools ?? {});
  assert.deepEqual(registered.sort(), [...TOOL_NAMES].sort());
});

test('POST /mcp without a tenant header is 401; with one, tools/list works and an unconfigured tenant fails closed', async () => {
  const { app } = createApp({
    AKAUNTING_URL_TEMPLATE: 'http://akaunting-api.spoke-{slug}.svc:8080',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  try {
    const anon = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers, body });
    assert.equal(anon.status, 401);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'x-axle-tenant': 'alpha' },
      body,
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    for (const t of TOOL_NAMES) assert.ok(text.includes(`"${t}"`), `tools/list includes ${t}`);
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'akaunting_list_invoices', arguments: {} },
    });
    const r2 = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'x-axle-tenant': 'alpha' },
      body: call,
    });
    assert.equal(r2.status, 200);
    const t2 = await r2.text();
    assert.match(t2, /Akaunting not configured for tenant 'alpha'/);
    assert.match(t2, /"isError":\s*true/);
    const w = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'akaunting_create_contact',
        arguments: { name: 'x', type: 'customer', currency_code: 'USD' },
      },
    });
    const r3 = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'x-axle-tenant': 'alpha' },
      body: w,
    });
    assert.match(await r3.text(), /writes are disabled/);
  } finally {
    srv.close();
  }
});
