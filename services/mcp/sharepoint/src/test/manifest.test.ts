/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14); gateway header contract. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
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
  const tier = (n: string) => entries.find((e) => e.name === n)?.tier;
  for (const n of [
    'sharepoint_status',
    'sharepoint_whoami',
    'sharepoint_list_sites',
    'sharepoint_search',
    'sharepoint_download_file',
    'sharepoint_download_version',
    'sharepoint_word_review_preflight',
    'sharepoint_list_archive',
    'sharepoint_read_archive_file',
    'sharepoint_access_scope',
    'sharepoint_file_status',
    'sharepoint_excel_list_sheets',
    'sharepoint_excel_read_range',
    'sharepoint_list_permissions',
  ])
    assert.equal(tier(n), 'read', n);
  for (const n of [
    'sharepoint_create_site',
    'sharepoint_create_folder',
    'sharepoint_upload_file',
    'sharepoint_replace_file',
    'sharepoint_word_accept_tracked_changes',
    'sharepoint_move_item',
    'sharepoint_copy_item',
    'sharepoint_rename_item',
    'sharepoint_create_link',
    'sharepoint_extract_archive',
    'sharepoint_restore_version',
    'sharepoint_checkout',
    'sharepoint_checkin',
    'sharepoint_discard_checkout',
    'sharepoint_delete_item',
    'sharepoint_excel_write_range',
    'sharepoint_excel_append_rows',
    'sharepoint_excel_clear_range',
    'sharepoint_excel_insert_delete',
    'sharepoint_excel_add_sheet',
    'sharepoint_excel_rename_sheet',
    'sharepoint_excel_delete_sheet',
    'sharepoint_excel_format_range',
    'sharepoint_excel_create_workbook',
    'sharepoint_excel_append_created',
    'sharepoint_excel_update_created',
    'sharepoint_share_internal',
    'sharepoint_remove_permission',
  ])
    assert.equal(tier(n), 'write', n);
  assert.equal(tier('sharepoint_list_versions'), 'read');
  assert.equal(tier('sharepoint_download_version'), 'read');
  assert.equal(tier('sharepoint_word_review_preflight'), 'read');
  // Recycle-bin delete is a write (2026-10-08); only the site delete stays destructive (approval).
  assert.deepEqual(
    entries.filter((e) => e.tier === 'destructive').map((e) => e.name),
    ['sharepoint_delete_site'],
  );
  assert.doesNotMatch(
    manifest,
    /- INTERNAL_DOMAINS/,
    'internal domains are tenant policy, not a credential',
  );
  for (const k of [
    'TENANT_ID',
    'CLIENT_ID',
    'CLIENT_SECRET',
    'FEDERATED_GSA_EMAIL',
    'SITE_ALLOWLIST',
    'ANONYMOUS_LINKS_ENABLED',
  ])
    assert.match(manifest, new RegExp(`- ${k}`));
});

test("the MCP server registers exactly the manifest's tools", async () => {
  const mcp = buildMcpServer('alpha', {
    resolver: new TenantResolver(new EnvCredSource({})),
    sitePolicy: loadSharePointSitePolicy({}),
    quotas: new DailyQuotaTracker(),
    maxDownloadBytes: 1024,
    maxUploadBytes: 1024,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});

test("every argument a tool's effects name is in its registered input schema (a rename would leave the gateway guard blind)", () => {
  const mcp = buildMcpServer('alpha', {
    resolver: new TenantResolver(new EnvCredSource({})),
    sitePolicy: loadSharePointSitePolicy({}),
    quotas: new DailyQuotaTracker(),
    maxDownloadBytes: 1024,
    maxUploadBytes: 1024,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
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
          params: { name: 'sharepoint_list_sites', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t2, /SharePoint is not configured for tenant 'alpha'/);
    assert.match(t2, /int--sharepoint--alpha--TENANT_ID/);
    assert.match(t2, /"isError":\s*true/);
    const t3 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'sharepoint_create_folder',
            arguments: { site_id: 's', drive_id: 'd', name: 'x' },
          },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t3, /SHAREPOINT_WRITES_ENABLED/);
    assert.match(t3, /"isError":\s*true/);
    const t4 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'sharepoint_status', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t4, /\\"configured\\":false/);
  } finally {
    srv.close();
  }
});
