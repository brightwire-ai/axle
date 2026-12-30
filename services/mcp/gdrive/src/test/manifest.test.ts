/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14); gateway header contract; fail-closed defaults. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadGdrivePolicy } from '../policy.js';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);

test('tools.yaml lists every tool exactly once with a valid tier; no destructive tool (delete is Drive Trash); credential keys declared', () => {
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
    'gdrive_status',
    'gdrive_list_folder',
    'gdrive_get_doc',
    'gdrive_download_file',
    'gdrive_search',
    'gdrive_get_file',
    'gdrive_sheet_read',
    'meet_list_conferences',
    'meet_list_transcripts',
    'meet_get_transcript',
  ])
    assert.equal(tier(n), 'read', n);
  for (const n of [
    'gdrive_create_doc',
    'gdrive_append_doc',
    'gdrive_create_folder',
    'gdrive_comment',
    'gdrive_sheet_create',
    'gdrive_sheet_write',
    'gdrive_sheet_append',
    'gdrive_sheet_add',
  ])
    assert.equal(tier(n), 'write', n);
  for (const n of [
    'gdrive_list_revisions',
    'gdrive_list_permissions',
    'gdrive_list_comments',
    'gdrive_doc_outline',
    'gdrive_slides_read',
  ])
    assert.equal(tier(n), 'read', n);
  for (const n of [
    'gdrive_trash',
    'gdrive_restore',
    'gdrive_share',
    'gdrive_unshare',
    'gdrive_doc_section',
    'gdrive_doc_apply_brand',
    'gdrive_sheet_update',
    'gdrive_slides_update',
    'gdrive_slides_insert_image',
  ])
    assert.equal(tier(n), 'write', n);
  assert.equal(
    entries.some((e) => e.tier === 'destructive'),
    false,
    'nothing is deleted permanently: delete is Drive Trash',
  );
  assert.match(
    manifest,
    /- name: gdrive_share\n\s+tier: write\n\s+effects:\n\s+principals: \[recipients\]/,
    'sharing declares its recipients to the gateway guards',
  );
  for (const k of [
    'SERVICE_ACCOUNT_JSON',
    'DWD_GSA_EMAIL',
    'DWD_SUBJECT',
    'FOLDER_ALLOWLIST',
    'AUTH_PROFILE',
    'DEFAULT_SHARE_DOMAIN',
    'DEFAULT_SHARE_ROLE',
    'MEET_ORGANIZERS',
  ])
    assert.match(manifest, new RegExp(`- ${k}`));
  assert.match(manifest, /secretPattern: int--gdrive--<slug>--<KEY>/);
  for (const h of [
    'www.googleapis.com',
    'docs.googleapis.com',
    'sheets.googleapis.com',
    'slides.googleapis.com',
    'oauth2.googleapis.com',
    'iamcredentials.googleapis.com',
    'metadata.google.internal',
    'meet.googleapis.com',
  ])
    assert.match(manifest, new RegExp(`- ${h.replace(/\./g, '\\.')}`));
});

test("the MCP server registers exactly the manifest's tools", async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({})),
    loadGdrivePolicy({}),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});

test('401 without tenant header; tools/list for any tenant; unconfigured tenant fails closed naming the secret; writes denied by kill switch before any Google call', async () => {
  const { app } = createApp({ GDRIVE_WRITES_ENABLED: 'false' } as NodeJS.ProcessEnv);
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
          params: { name: 'gdrive_list_folder', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t2, /Google Drive is not configured for tenant 'alpha'/);
    assert.match(t2, /int--gdrive--alpha--/);
    assert.match(t2, /"isError":\s*true/);
    const t3 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'gdrive_create_folder', arguments: { parentId: 'fld-x', name: 'x' } },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t3, /GDRIVE_WRITES_ENABLED/);
    assert.match(t3, /"isError":\s*true/);
    for (const [name, args] of [
      ['gdrive_sheet_write', { spreadsheetId: 'sheet-x', range: 'A1', values: [['x']] }],
      ['gdrive_sheet_append', { spreadsheetId: 'sheet-x', range: 'A:B', values: [['x']] }],
      ['gdrive_sheet_create', { folderId: 'fld-x', title: 'x' }],
      ['gdrive_sheet_add', { spreadsheetId: 'sheet-x', title: 'x' }],
      [
        'gdrive_doc_apply_brand',
        {
          docId: 'doc-x',
          brand: {
            schemaVersion: 1,
            company: 'Example Firm',
            revision: 1,
            status: 'LOCKED',
            colors: {
              primary: '#112233',
              secondary: '#334455',
              accent: '#DDAA33',
              muted: '#666666',
            },
            fonts: { heading: 'Georgia', body: 'Arial' },
            logo: null,
            approval: { by: 'owner', at: '2026-09-27T12:00:00Z', evidence: 'Approved revision 1' },
          },
        },
      ],
    ] as const) {
      const t = await (
        await post(
          { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name, arguments: args } },
          { 'x-axle-tenant': 'alpha' },
        )
      ).text();
      assert.match(t, /GDRIVE_WRITES_ENABLED/, `${name} stops at the kill switch`);
    }
    const t4 = await (
      await post(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'gdrive_status', arguments: {} },
        },
        { 'x-axle-tenant': 'alpha' },
      )
    ).text();
    assert.match(t4, /\\"configured\\":\s*false/);
    assert.match(t4, /\\"writesEnabled\\":\s*false/);
    const health = (await (
      await fetch(`http://127.0.0.1:${port}/healthz`)
    )
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      .json()) as any;
    assert.equal(health.service, 'mcp-gdrive');
    assert.equal(health.writesEnabled, false);
    assert.equal(JSON.stringify(health).includes('private'), false);
  } finally {
    srv.close();
  }
});
