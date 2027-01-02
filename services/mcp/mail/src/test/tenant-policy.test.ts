/**
 * Per-tenant allowed recipient domains for mcp-mail: a tenant file replaces
 * MAIL_ALLOWED_RECIPIENT_DOMAINS for that tenant; no file falls back to env;
 * subdomain matching; cc coverage; a malformed file fails closed with no send.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadMailPolicy } from '../policy.js';
import { createApp } from '../server.js';
import {
  DirTenantPolicySource,
  effectiveMailPolicy,
  NoTenantPolicySource,
  parseTenantPolicy,
  tenantPolicySourceFromEnv,
} from '../tenant-policy.js';

const KEY = 'key-00000000000000000000000000000000';
const BASE_ENV = {
  MAIL_DOMAIN_SUFFIX: 'axle.example.test',
  MAILGUN_API_KEY: KEY,
  MAIL_NEW_MESSAGE_ENABLED: 'true',
} as NodeJS.ProcessEnv;

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

async function withServer<T>(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const { app } = createApp(env, { fetchImpl });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  try {
    return await fn(port);
  } finally {
    srv.close();
  }
}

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

function countingFetch(seen: { n: number }): typeof fetch {
  return (async () => {
    seen.n++;
    return new Response(
      JSON.stringify({ id: '<mg-1@alpha.axle.example.test>', message: 'Queued. Thank you.' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
}

describe('parseTenantPolicy', () => {
  it('accepts bare domains, lowercases, de-duplicates, and allows an empty list', () => {
    assert.deepEqual(
      parseTenantPolicy({
        allowedRecipientDomains: ['Example.TEST', 'other.example.test', 'example.test'],
      }),
      { allowedRecipientDomains: ['example.test', 'other.example.test'] },
    );
    assert.deepEqual(parseTenantPolicy({ allowedRecipientDomains: [] }), {
      allowedRecipientDomains: [],
    });
    assert.deepEqual(parseTenantPolicy({}), {});
  });
  it('fails closed on unknown keys, wildcards, @, and non-arrays', () => {
    assert.throws(
      () => parseTenantPolicy({ allowedRecipientDomain: ['example.test'] }),
      /unknown key/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowedRecipientDomains: ['*.example.test'] }),
      /bare domain/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowedRecipientDomains: ['@example.test'] }),
      /bare domain/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowedRecipientDomains: 'example.test' }),
      /array of bare domains/,
    );
    assert.throws(() => parseTenantPolicy([]), /JSON object/);
  });
});

describe('tenant policy source', () => {
  it('reads <slug>.json at request time and treats a missing file as fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-src-'));
    try {
      const src = tenantPolicySourceFromEnv({ MCP_TENANT_POLICY_DIR: dir });
      assert.ok(src instanceof DirTenantPolicySource);
      assert.equal(src.load('alpha').state, 'missing');
      writeFileSync(
        join(dir, 'alpha.json'),
        JSON.stringify({ allowedRecipientDomains: ['example.test'] }),
      );
      const loaded = src.load('alpha');
      assert.equal(loaded.state, 'loaded');
      assert.deepEqual(loaded.policy.allowedRecipientDomains, ['example.test']);
      writeFileSync(
        join(dir, 'alpha.json'),
        JSON.stringify({ allowedRecipientDomains: ['other.example.test'] }),
      );
      assert.deepEqual(src.load('alpha').policy.allowedRecipientDomains, ['other.example.test']);
      writeFileSync(join(dir, 'alpha.json'), '{nope');
      assert.equal(src.load('alpha').state, 'invalid');
      assert.match(src.load('alpha').error ?? '', /not valid JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const none = tenantPolicySourceFromEnv({});
    assert.ok(none instanceof NoTenantPolicySource);
    assert.equal(none.load('alpha').state, 'none');
  });
  it('missing key or missing file keeps env; empty list falls back to env; tenant list only narrows', () => {
    const env = loadMailPolicy({
      MAIL_DOMAIN_SUFFIX: 'axle.example.test',
      MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
    });
    const omitted = effectiveMailPolicy(env, { state: 'loaded', source: 'alpha.json', policy: {} });
    assert.deepEqual(omitted.allowedRecipientDomains, ['example.test']);
    assert.equal(omitted.allowedRecipientDomainsEnforced, true);
    const missing = effectiveMailPolicy(env, { state: 'missing', source: 'beta.json', policy: {} });
    assert.deepEqual(missing.allowedRecipientDomains, ['example.test']);
    const empty = effectiveMailPolicy(env, {
      state: 'loaded',
      source: 'alpha.json',
      policy: { allowedRecipientDomains: [] },
    });
    assert.deepEqual(
      empty.allowedRecipientDomains,
      ['example.test'],
      'empty tenant list falls back to env, matching empty-env = no extra tenant restriction',
    );
    assert.equal(empty.allowedRecipientDomainsEnforced, true);
    const narrower = effectiveMailPolicy(env, {
      state: 'loaded',
      source: 'alpha.json',
      policy: { allowedRecipientDomains: ['partner.example.test'] },
    });
    assert.deepEqual(narrower.allowedRecipientDomains, ['partner.example.test']);
    const wider = effectiveMailPolicy(env, {
      state: 'loaded',
      source: 'alpha.json',
      policy: { allowedRecipientDomains: ['example.test', 'outside.test'] },
    });
    assert.deepEqual(wider.allowedRecipientDomains, ['example.test']);
    const disjoint = effectiveMailPolicy(env, {
      state: 'loaded',
      source: 'alpha.json',
      policy: { allowedRecipientDomains: ['outside.test'] },
    });
    assert.deepEqual(disjoint.allowedRecipientDomains, []);
    assert.equal(disjoint.allowedRecipientDomainsEnforced, true, 'empty intersection denies all');
  });
});

describe('mcp-mail tenant allowedRecipientDomains', () => {
  let policyDir = '';

  afterEach(() => {
    if (policyDir) rmSync(policyDir, { recursive: true, force: true });
    policyDir = '';
  });

  it('a tenant file narrows the env allowlist for that tenant', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowedRecipientDomains: ['partner.example.test'] }),
    );
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const okSend = await call(port, 'mail_send', {
          to: ['user@partner.example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        const okText = await okSend.text();
        assert.doesNotMatch(okText, /"isError":\s*true/, okText);
        assert.equal(seen.n, 1);

        const refused = await call(port, 'mail_send', {
          to: ['user@example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        const refusedText = await refused.text();
        assert.match(refusedText, /"isError":\s*true/);
        assert.match(refusedText, /allowedRecipientDomains|not on/);
        assert.equal(seen.n, 1, 'refused send must not call Mailgun');

        const status = await (await call(port, 'mail_status', {})).text();
        assert.match(status, /allowedRecipientDomains: partner\.example\.test/);
        assert.doesNotMatch(status, /allowedRecipientDomains: example\.test/);
      },
    );
  });

  it('no tenant file falls back to MAIL_ALLOWED_RECIPIENT_DOMAINS', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowedRecipientDomains: ['partner.example.test'] }),
    );
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const okSend = await call(
          port,
          'mail_send',
          { to: ['user@example.test'], subject: 'Hi', text: 'Hello' },
          'beta',
        );
        const okText = await okSend.text();
        assert.doesNotMatch(okText, /"isError":\s*true/, okText);
        assert.equal(seen.n, 1);

        const refused = await call(
          port,
          'mail_send',
          { to: ['user@outside.test'], subject: 'Hi', text: 'Hello' },
          'beta',
        );
        assert.match(await refused.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const status = await (await call(port, 'mail_status', {}, 'beta')).text();
        assert.match(status, /allowedRecipientDomains: example\.test/);
      },
    );
  });

  it('tenant allowlist matches a subdomain of a listed domain', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowedRecipientDomains: ['example.test'] }),
    );
    const seen = { n: 0 };
    await withServer(
      { ...BASE_ENV, MCP_TENANT_POLICY_DIR: policyDir },
      countingFetch(seen),
      async (port) => {
        const okSend = await call(port, 'mail_send_reply', {
          to: 'user@sub.example.test',
          subject: 'Hi',
          text: 'Hello',
          inReplyTo: '<a@example.test>',
        });
        assert.doesNotMatch(await okSend.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const refused = await call(port, 'mail_send_reply', {
          to: 'user@notexample.test',
          subject: 'Hi',
          text: 'Hello',
          inReplyTo: '<a@example.test>',
        });
        assert.match(await refused.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);
      },
    );
  });

  it('cc recipients are checked against the tenant allowlist', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowedRecipientDomains: ['example.test'] }),
    );
    const seen = { n: 0 };
    await withServer(
      { ...BASE_ENV, MCP_TENANT_POLICY_DIR: policyDir },
      countingFetch(seen),
      async (port) => {
        const refused = await call(port, 'mail_send', {
          to: ['user@example.test'],
          cc: ['other@outside.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        const refusedText = await refused.text();
        assert.match(refusedText, /"isError":\s*true/);
        assert.match(refusedText, /outside\.test|not on/);
        assert.equal(seen.n, 0, 'cc miss must not call Mailgun');

        const okSend = await call(port, 'mail_send_reply', {
          to: 'user@example.test',
          cc: ['peer@sub.example.test'],
          subject: 'Hi',
          text: 'Hello',
          inReplyTo: '<a@example.test>',
        });
        assert.doesNotMatch(await okSend.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);
      },
    );
  });

  it('a malformed tenant file fails closed with a clear error and no send', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(join(policyDir, 'alpha.json'), '{not valid json');
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const refused = await call(port, 'mail_send', {
          to: ['user@example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        const text = await refused.text();
        assert.match(text, /"isError":\s*true/);
        assert.match(text, /invalid|not valid JSON|fail closed/i);
        assert.equal(seen.n, 0, 'malformed policy must not call Mailgun');

        const reply = await call(port, 'mail_send_reply', {
          to: 'user@example.test',
          subject: 'Hi',
          text: 'Hello',
          inReplyTo: '<a@example.test>',
        });
        assert.match(await reply.text(), /"isError":\s*true/);
        assert.equal(seen.n, 0);
      },
    );
  });

  it('a missing allowedRecipientDomains key falls back to the env list', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({}));
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const okSend = await call(port, 'mail_send', {
          to: ['user@example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.doesNotMatch(await okSend.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const refused = await call(port, 'mail_send', {
          to: ['user@outside.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.match(await refused.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const status = await (await call(port, 'mail_status', {})).text();
        assert.match(status, /allowedRecipientDomains: example\.test/);
      },
    );
  });

  it('an empty tenant allowedRecipientDomains array falls back to the env list', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ allowedRecipientDomains: [] }));
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const refused = await call(port, 'mail_send', {
          to: ['user@outside.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.match(await refused.text(), /"isError":\s*true/);
        assert.equal(seen.n, 0, 'empty tenant list must not lift the env allowlist');

        const okSend = await call(port, 'mail_send', {
          to: ['user@sub.example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.doesNotMatch(await okSend.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const status = await (await call(port, 'mail_status', {})).text();
        assert.match(status, /allowedRecipientDomains: example\.test/);
        assert.doesNotMatch(status, /allowedRecipientDomains: \(any\)/);
      },
    );
  });

  it('a narrower tenant list intersects the env list', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowedRecipientDomains: ['partner.example.test'] }),
    );
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const okSend = await call(port, 'mail_send', {
          to: ['user@partner.example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.doesNotMatch(await okSend.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const refused = await call(port, 'mail_send', {
          to: ['user@example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.match(await refused.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);
      },
    );
  });

  it('a wider tenant list cannot add domains outside the env list', async () => {
    policyDir = mkdtempSync(join(tmpdir(), 'mcp-mail-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowedRecipientDomains: ['example.test', 'outside.test'] }),
    );
    const seen = { n: 0 };
    await withServer(
      {
        ...BASE_ENV,
        MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test',
        MCP_TENANT_POLICY_DIR: policyDir,
      },
      countingFetch(seen),
      async (port) => {
        const refused = await call(port, 'mail_send', {
          to: ['user@outside.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.match(await refused.text(), /"isError":\s*true/);
        assert.equal(seen.n, 0, 'tenant list must not widen MAIL_ALLOWED_RECIPIENT_DOMAINS');

        const okSend = await call(port, 'mail_send', {
          to: ['user@example.test'],
          subject: 'Hi',
          text: 'Hello',
        });
        assert.doesNotMatch(await okSend.text(), /"isError":\s*true/);
        assert.equal(seen.n, 1);

        const status = await (await call(port, 'mail_status', {})).text();
        assert.match(status, /allowedRecipientDomains: example\.test/);
        assert.doesNotMatch(status, /outside\.test/);
      },
    );
  });
});
