/**
 * Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14);
 * the HTTP surface: 401 without the gateway header, tools/list 200 with it,
 * fail-closed sends when the platform key is missing, an end-to-end reply
 * through /mcp with a mocked Mailgun, and the audit line shape.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DailyQuotaTracker, loadMailPolicy } from '../policy.js';
import { buildMcpServer, createApp, NOT_CONFIGURED_MESSAGE, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);
const BASE_ENV = { MAIL_DOMAIN_SUFFIX: 'axle.example.test' } as NodeJS.ProcessEnv;
const KEY = 'key-00000000000000000000000000000000';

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
  assert.equal(entries.find((e) => e.name === 'mail_status')?.tier, 'read');
  assert.equal(entries.find((e) => e.name === 'mail_send_reply')?.tier, 'write');
  assert.equal(entries.find((e) => e.name === 'mail_send')?.tier, 'write');
  assert.match(manifest, /secretPattern: int--mail--<slug>--<KEY>/);
  assert.match(manifest, /- FROM_ADDRESS\n\s+- FROM_NAME/);
});

test("the MCP server registers exactly the manifest's tools", async () => {
  const policy = loadMailPolicy(BASE_ENV);
  const resolver = new TenantResolver(new EnvCredSource({}), policy);
  const mcp = buildMcpServer('alpha', {
    resolver,
    policy,
    quotas: new DailyQuotaTracker(),
    mailgun: null,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  const registered = Object.keys(mcp._registeredTools ?? {});
  assert.deepEqual(registered.sort(), [...TOOL_NAMES].sort());
});

test("every argument a tool's effects name is in its registered input schema (a rename would leave the gateway guard blind)", () => {
  const mcp = buildMcpServer('alpha', {
    resolver: new TenantResolver(new EnvCredSource({}), loadMailPolicy(BASE_ENV)),
    policy: loadMailPolicy(BASE_ENV),
    quotas: new DailyQuotaTracker(),
    mailgun: null,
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

async function withServer<T>(
  env: NodeJS.ProcessEnv,
  opts: Parameters<typeof createApp>[1],
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const { app } = createApp(env, opts);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  try {
    return await fn(port);
  } finally {
    srv.close();
  }
}

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
function call(port: number, name: string, args: Record<string, unknown>, tenant = 'alpha') {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { ...headers, 'x-axle-tenant': tenant },
    body,
  });
}

test('POST /mcp without a tenant header is 401; with one, tools/list works and mail_status needs no per-tenant secret', async () => {
  const errs: string[] = [];
  const origErr = console.error;
  console.error = (line: string) => errs.push(String(line));
  try {
    await withServer(BASE_ENV, {}, async (port) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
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

      const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
      assert.equal(health.mailgunConfigured, false);
      assert.equal(health.service, 'mcp-mail');

      const r2 = await call(port, 'mail_status', {});
      assert.equal(r2.status, 200);
      const t2 = await r2.text();
      assert.doesNotMatch(t2, /"isError":\s*true/);
      assert.match(t2, /fromAddress: agents@alpha\.axle\.example\.test/);
      assert.match(t2, /sendingDomain: alpha\.axle\.example\.test/);
      assert.match(t2, /mailgunConfigured: false/);
      assert.match(t2, /remainingDailyQuota: 100/);
    });
  } finally {
    console.error = origErr;
  }
  assert.ok(
    errs.some((l) => l.includes('mcp.config') && l.includes('MAILGUN_API_KEY')),
    'boot logs the missing platform key',
  );
});

test("without the platform key every send tool is isError 'not configured' and Mailgun is never called", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const origErr = console.error;
  console.error = () => {};
  try {
    await withServer(
      { ...BASE_ENV, MAIL_NEW_MESSAGE_ENABLED: 'true' },
      { fetchImpl },
      async (port) => {
        const r = await call(port, 'mail_send_reply', {
          to: 'user@example.test',
          subject: 'Hi',
          text: 'Hello',
          inReplyTo: '<a@example.test>',
        });
        const t = await r.text();
        assert.match(t, /"isError":\s*true/);
        assert.ok(t.includes(NOT_CONFIGURED_MESSAGE.slice(0, 40)));
        const r2 = await call(port, 'mail_send', {
          to: ['user@example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.match(await r2.text(), /mail is not configured on the platform/);
      },
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(calls, 0);
});

test('mail_send_reply end to end: resolved slug picks the domain, Mailgun is called once, audit line has counts not addresses', async () => {
  const seen: { url: string; auth: string; form: URLSearchParams }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const h = init?.headers as Record<string, string>;
    seen.push({
      url: String(url),
      auth: h.authorization ?? '',
      form: new URLSearchParams(String(init?.body)),
    });
    return new Response(
      JSON.stringify({ id: '<mg-1@alpha.axle.example.test>', message: 'Queued. Thank you.' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const audit: string[] = [];
  await withServer(
    { ...BASE_ENV, MAILGUN_API_KEY: KEY, MAIL__BETA__FROM_ADDRESS: 'hello@beta-corp.example.test' },
    { fetchImpl, audit: (l) => audit.push(l) },
    async (port) => {
      const r = await call(port, 'mail_send_reply', {
        to: 'Person <person@example.test>',
        subject: 'Question',
        text: 'Answer',
        inReplyTo: 'abc@mail.example.test',
        references: ['<root@mail.example.test>'],
      });
      const t = await r.text();
      assert.doesNotMatch(t, /"isError":\s*true/);
      assert.match(
        t,
        /sent id=<mg-1@alpha\.axle\.example\.test> recipients=1 from=agents@alpha\.axle\.example\.test/,
      );
      assert.equal(seen.length, 1);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[0]!.url, 'https://api.mailgun.net/v3/alpha.axle.example.test/messages');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[0]!.form.get('from'), 'Agents <agents@alpha.axle.example.test>');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[0]!.form.get('subject'), 'Re: Question');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[0]!.form.get('h:In-Reply-To'), '<abc@mail.example.test>');
      assert.equal(
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        seen[0]!.form.get('h:References'),
        '<root@mail.example.test> <abc@mail.example.test>',
      );
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[0]!.form.get('h:Auto-Submitted'), 'auto-replied');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[0]!.form.get('h:X-Axle-Agent-Tenant'), 'alpha');

      // Another tenant with an alias sends through its alias domain; a tool argument can never pick the domain.
      const r2 = await call(
        port,
        'mail_send_reply',
        {
          to: 'person@example.test',
          subject: 'Re: x',
          text: 'y',
          inReplyTo: '<z@example.test>',
          domain: 'alpha.axle.example.test',
        },
        'beta',
      );
      assert.doesNotMatch(await r2.text(), /"isError":\s*true/);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[1]!.url, 'https://api.mailgun.net/v3/beta-corp.example.test/messages');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[1]!.form.get('from'), 'Agents <hello@beta-corp.example.test>');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(seen[1]!.form.get('h:X-Axle-Agent-Tenant'), 'beta');

      // mail_send is gated off by default.
      const r3 = await call(port, 'mail_send', {
        to: ['person@example.test'],
        subject: 'New',
        text: 'y',
      });
      assert.match(await r3.text(), /MAIL_NEW_MESSAGE_ENABLED/);
      assert.equal(seen.length, 2);
    },
  );
  assert.equal(audit.length, 2);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const line = JSON.parse(audit[0]!);
  assert.deepEqual(line, {
    type: 'mcp.mutation',
    tenant: 'alpha',
    tool: 'mail_send_reply',
    recipients: 1,
    domain: 'alpha.axle.example.test',
    inReplyTo: true,
    mailgunId: '<mg-1@alpha.axle.example.test>',
  });
  for (const l of audit) {
    assert.equal(l.includes('person@'), false, 'audit never carries addresses');
    assert.equal(l.includes('Question'), false, 'audit never carries subjects');
    assert.equal(l.includes(KEY), false);
  }
  for (const s of seen)
    assert.equal(s.auth, `Basic ${Buffer.from(`api:${KEY}`).toString('base64')}`);
});
