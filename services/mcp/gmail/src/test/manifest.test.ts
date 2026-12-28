/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14); gateway header contract. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadGmailPolicy } from '../policy.js';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);

test('tools.yaml lists every tool exactly once with a valid tier; read except drafts (write/destructive) and opt-in gmail_send (write)', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    name: m[1]!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    tier: m[2]!,
  }));
  assert.deepEqual(entries.map((e) => e.name).sort(), [...TOOL_NAMES].sort());
  for (const e of entries) assert.ok(TIERS.has(e.tier), `${e.name} has tier ${e.tier}`);
  const write = entries
    .filter((e) => e.tier !== 'read')
    .map((e) => `${e.name}:${e.tier}`)
    .sort();
  assert.deepEqual(
    write,
    [
      'gmail_create_draft:write',
      'gmail_delete_draft:destructive',
      'gmail_send:write',
      'gmail_update_draft:write',
    ],
    'only drafts and opt-in gmail_send mutate; nothing labels, trashes, or deletes messages',
  );
  assert.match(manifest, /secretPattern: int--gmail--<slug>--<KEY>/);
  assert.match(manifest, /- DWD_GSA_EMAIL\n\s+- MAILBOXES/);
  for (const h of [
    'metadata.google.internal',
    'iamcredentials.googleapis.com',
    'oauth2.googleapis.com',
    'gmail.googleapis.com',
    'www.googleapis.com',
  ]) {
    assert.ok(manifest.includes(`- ${h}`), `egress lists ${h}`);
  }
});

test("the MCP server registers exactly the manifest's tools", async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({})),
    loadGmailPolicy({} as NodeJS.ProcessEnv),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});

test('createApp refuses a non-read-only scope; accepts readonly/metadata', () => {
  assert.throws(
    () =>
      createApp({
        GMAIL_SCOPES: 'https://www.googleapis.com/auth/gmail.modify',
      } as NodeJS.ProcessEnv),
    /read-only by design/,
  );
  assert.throws(
    () =>
      createApp({
        GMAIL_SCOPES: 'https://www.googleapis.com/auth/gmail.readonly https://mail.google.com/',
      } as NodeJS.ProcessEnv),
    /read-only/,
  );
  const { policy } = createApp({
    GMAIL_SCOPES:
      'https://www.googleapis.com/auth/gmail.readonly,https://www.googleapis.com/auth/gmail.metadata',
  } as NodeJS.ProcessEnv);
  assert.equal(policy.scopes.length, 2);
  assert.deepEqual(createApp({} as NodeJS.ProcessEnv).policy.scopes, [
    'https://www.googleapis.com/auth/gmail.readonly',
  ]);
});

test('401 without tenant header; tools/list for any tenant; unconfigured tenant fails closed naming the secret', async () => {
  const { app } = createApp({
    GMAIL__BETA__DWD_GSA_EMAIL: 'beta-gmail@example-project.iam.gserviceaccount.com',
  } as NodeJS.ProcessEnv);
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
  const call = (id: number, name: string, args: unknown, slug: string) =>
    post(
      { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
      { 'x-axle-tenant': slug },
    ).then((r) => r.text());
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
    for (const t of TOOL_NAMES.filter((name) => name !== 'gmail_send')) {
      assert.ok(text.includes(`"${t}"`), `tools/list includes ${t}`);
    }
    assert.ok(
      !text.includes('"gmail_send"'),
      'tools/list hides gmail_send by default when mailSend is not opted in',
    );

    const t2 = await call(2, 'gmail_list_mailboxes', {}, 'alpha');
    assert.match(t2, /Gmail is not configured for tenant 'alpha'/);
    assert.match(t2, /int--gmail--alpha--DWD_GSA_EMAIL/);
    assert.match(t2, /"isError":\s*true/);

    // beta has the GSA but no MAILBOXES: still unconfigured, naming the second key.
    const t3 = await call(3, 'gmail_search', { mailbox: 'ops@example.test', q: 'x' }, 'beta');
    assert.match(t3, /int--gmail--beta--MAILBOXES/);
    assert.match(t3, /"isError":\s*true/);

    const t4 = await call(4, 'gmail_status', {}, 'alpha');
    assert.match(t4, /\\"configured\\": false/);
    assert.doesNotMatch(t4, /isError/);
  } finally {
    srv.close();
  }
});
