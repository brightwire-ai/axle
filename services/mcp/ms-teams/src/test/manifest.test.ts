/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14); gateway header contract. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DailyQuotaTracker, loadTeamsPolicy } from '../policy.js';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const manifest = readFileSync(join(process.cwd(), 'tools.yaml'), 'utf8');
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
  const tier = (n: string) => entries.find((e) => e.name === n)?.tier;
  for (const n of [
    'teams_status',
    'teams_whoami',
    'teams_list_teams',
    'teams_list_messages',
    'teams_get_transcript',
    'teams_list_channel_members',
    'teams_find_online_meeting',
  ])
    assert.equal(tier(n), 'read', n);
  for (const n of [
    'teams_create_team',
    'teams_create_channel',
    'teams_add_member',
    'teams_add_channel_member',
    'teams_install_app',
    'teams_create_tab',
    'teams_remove_member',
    'teams_remove_channel_member',
  ])
    assert.equal(tier(n), 'write', n);
  for (const n of ['teams_delete_tab']) assert.equal(tier(n), 'destructive', n);
  for (const k of ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'])
    assert.match(manifest, new RegExp(`- ${k}`));
});

test("the MCP server registers exactly the manifest's tools", async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({})),
    loadTeamsPolicy({}),
    new DailyQuotaTracker(),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});

test("every argument a tool's effects name is in its registered input schema (a rename would leave the gateway guard blind)", () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({})),
    loadTeamsPolicy({}),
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

test('401 without tenant header; tools/list for any tenant; unconfigured tenant fails closed naming the secret; writes denied by kill switch before any Graph call', async () => {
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
          params: { name: 'teams_list_teams', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t2, /Microsoft Teams is not configured for tenant 'alpha'/);
    assert.match(t2, /int--ms-teams--alpha--TENANT_ID/);
    assert.match(t2, /"isError":\s*true/);
    const t3 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'teams_create_team', arguments: { display_name: 'x' } },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t3, /TEAMS_WRITES_ENABLED/);
    assert.match(t3, /"isError":\s*true/);
    const t4 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'teams_status', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t4, /\\"configured\\":false/);
  } finally {
    srv.close();
  }
});
