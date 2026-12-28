/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14). */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DailyQuotaTracker, loadOutlookPolicy } from '../policy.js';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);

/** tool -> effect kind -> argument names, from the manifest's `effects` blocks (argument guards, D7). */
function manifestEffects(text: string): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const m of text.matchAll(/^ {4}- name: (\S+)\n {6}tier: \S+\n((?: {6}.*\n)*)/gm)) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    for (const e of m[2]!.matchAll(/^ {8}(\w+): (.+)$/gm)) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const v = e[2]!.trim();
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      (out[m[1]!] ??= {})[e[1]!] = v.startsWith('[')
        ? v
            .slice(1, -1)
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        : [v];
    }
  }
  return out;
}

test('tools.yaml lists every tool exactly once with a valid tier', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    name: m[1]!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    tier: m[2]!,
  }));
  assert.deepEqual(entries.map((e) => e.name).sort(), [...TOOL_NAMES].sort());
  for (const e of entries) assert.ok(TIERS.has(e.tier), `${e.name} has tier ${e.tier}`);
  assert.equal(entries.find((e) => e.name === 'outlook_cancel_event')?.tier, 'destructive');
});

test("the MCP server registers exactly the manifest's tools", async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({} as NodeJS.ProcessEnv)),
    loadOutlookPolicy({} as NodeJS.ProcessEnv),
    new DailyQuotaTracker(),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  const registered = Object.keys(mcp._registeredTools ?? {});
  assert.deepEqual(registered.sort(), [...TOOL_NAMES].sort());
});

test("every argument a tool's effects name is in its registered input schema (a rename would leave the gateway guard blind)", () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({} as NodeJS.ProcessEnv)),
    loadOutlookPolicy({} as NodeJS.ProcessEnv),
    new DailyQuotaTracker(),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  const effects = manifestEffects(manifest);
  assert.equal(
    Object.keys(effects).length,
    (manifest.match(/^ {6}effects:$/gm) ?? []).length,
    'every effects block parsed',
  );
  assert.ok(Object.keys(effects).length > 0);
  for (const [tool, kinds] of Object.entries(effects)) {
    const args = Object.keys(mcp._registeredTools?.[tool]?.inputSchema?.shape ?? {});
    for (const [kind, names] of Object.entries(kinds)) {
      assert.ok(names.length > 0, `${tool} effect ${kind} names no argument`);
      for (const n of names)
        assert.ok(
          args.includes(n),
          `${tool} effect ${kind} names '${n}', which is not one of its arguments (${args.join(', ')})`,
        );
    }
  }
});

test('POST /mcp without a tenant header is 401; with one, tools/list works even for an unconfigured tenant', async () => {
  const { app } = createApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'false' } as NodeJS.ProcessEnv);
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
      params: { name: 'outlook_list_calendars', arguments: { user: 'user@example.test' } },
    });
    const r2 = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'x-axle-tenant': 'alpha' },
      body: call,
    });
    assert.equal(r2.status, 200);
    const t2 = await r2.text();
    assert.match(t2, /not configured for tenant 'alpha'/);
    assert.match(t2, /"isError":\s*true/);
  } finally {
    srv.close();
  }
});

test('credentials that land after the pod started are picked up without a restart (healthz + tools/call)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'outlook-late-creds-'));
  const { app } = createApp({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': 'alpha',
  };
  const whoami = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'outlook_whoami', arguments: {} },
  });
  try {
    const h0 = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.equal(h0.tenantsConfigured, 0);
    assert.equal(h0.credentials, `dir:${dir}`);
    const before = await (
      await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers, body: whoami })
    ).text();
    assert.match(before, /not configured for tenant 'alpha'/);
    assert.match(before, /int--outlook--alpha--TENANT_ID/);
    writeFileSync(join(dir, 'alpha__TENANT_ID'), 'tid-late');
    writeFileSync(join(dir, 'alpha__CLIENT_ID'), 'cid-late');
    writeFileSync(join(dir, 'alpha__CLIENT_SECRET'), 'sec-late-never-returned');
    const h1 = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.equal(h1.tenantsConfigured, 1);
    const after = await (
      await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers, body: whoami })
    ).text();
    assert.match(after, /graphClientId: cid-late/);
    assert.equal(after.includes('sec-late-never-returned'), false);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
