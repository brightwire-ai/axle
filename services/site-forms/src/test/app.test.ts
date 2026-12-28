/**
 * Receiver contract over HTTP on an ephemeral port. Store and mail are spies.
 * The socket peer is 127.0.0.1 because the server listens on that address.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../app.js';
import type { Catalog, Config, FormConfig } from '../config.js';
import type { MailRequest, StoredSubmission } from '../store.js';

const PROD = 'https://www.example.test';
const DEV = 'https://site-dev.alpha.example.test';
const NOW = 1_700_000_000_000;

function form(id: string, origins: string[], mailbox = ''): FormConfig {
  return {
    id,
    origins,
    mailbox,
    store: mailbox ? 'twenty' : 'bucket',
    card: mailbox.length > 0,
  };
}

function catalog(): Catalog {
  const both = [PROD, DEV];
  const ids = [
    'rl-client',
    'rl-spoof',
    'rl-second',
    'rl-single',
    'rl-malformed',
    'rl-form',
    'rl-untrusted',
    'rl-empty',
    'rl-expire',
    'audit',
    'honeypot',
  ];
  return {
    tenants: [
      {
        slug: 'alpha',
        enabled: true,
        forms: [
          form('contact', [PROD], 'inbox@example.test'),
          form('contact-dev', [DEV]),
          ...ids.map((id) => form(id, both, 'inbox@example.test')),
        ],
      },
      {
        slug: 'beta',
        enabled: false,
        forms: [form('contact', [PROD], 'inbox@example.test')],
      },
    ],
  };
}

interface Harness {
  base: string;
  storeCalls: StoredSubmission[];
  mailCalls: MailRequest[];
  logs: Record<string, unknown>[];
  close: () => Promise<void>;
  now: { t: number };
}

async function boot(cidrs: string[], over: Partial<Config> = {}): Promise<Harness> {
  const storeCalls: StoredSubmission[] = [];
  const mailCalls: MailRequest[] = [];
  const logs: Record<string, unknown>[] = [];
  const now = { t: NOW };
  const config: Config = {
    port: 0,
    configFile: '',
    trustedCidrs: cidrs,
    maxPerClientHour: 5,
    maxPerFormHour: 30,
    maxBodyBytes: 8192,
    ...over,
  };
  const app = createApp({
    config,
    catalog: catalog(),
    store: {
      async put(record) {
        storeCalls.push(record);
      },
    },
    mailer: {
      async send(request) {
        mailCalls.push(request);
        return 'sent';
      },
    },
    nowMs: () => now.t,
    log: (line) => logs.push(line as Record<string, unknown>),
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    storeCalls,
    mailCalls,
    logs,
    now,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

interface Hit {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: 'POST' | 'OPTIONS',
  slug: string,
  formId: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Hit> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (
    method === 'POST' &&
    body !== undefined &&
    !headers['content-type'] &&
    !(body instanceof String) &&
    typeof body !== 'string'
  ) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  } else if (method === 'POST' && typeof body === 'string') {
    init.body = body;
  }
  const res = await fetch(`${base}/v1/${slug}/${formId}`, init);
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

function post(
  h: Harness,
  slug: string,
  formId: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Hit> {
  return call(h.base, 'POST', slug, formId, body, headers);
}

function assertCors(hit: Hit, origin: string): void {
  assert.equal(hit.headers.get('access-control-allow-origin'), origin);
  assert.equal(hit.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.equal(hit.headers.get('access-control-allow-headers'), 'content-type');
  assert.equal(hit.headers.get('vary'), 'Origin');
  assert.equal(hit.headers.get('access-control-max-age'), '600');
  assert.equal(hit.headers.get('access-control-allow-credentials'), null);
}

function assertNoAcao(hit: Hit): void {
  assert.equal(hit.headers.get('access-control-allow-origin'), null);
}

const good = {
  name: 'Ada Lovelace',
  email: 'ada@example.test',
  phone: '+1 555 0100',
  message: 'Hello from the site',
};

function xff(parts: string[]): Record<string, string> {
  return { origin: PROD, 'x-forwarded-for': parts.join(', ') };
}

describe('site-forms receiver', () => {
  let trusted: Harness;
  let untrusted: Harness;
  let empty: Harness;

  before(async () => {
    trusted = await boot(['127.0.0.0/8']);
    untrusted = await boot(['10.0.0.0/8']);
    empty = await boot([]);
  });

  after(async () => {
    await trusted.close();
    await untrusted.close();
    await empty.close();
  });

  it('answers healthz without secrets', async () => {
    const res = await fetch(`${trusted.base}/healthz`);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 200);
    assert.equal(body.service, 'site-forms');
    assert.equal(body.ok, true);
    assert.equal(JSON.stringify(body).includes('inbox@example.test'), false);
  });

  it('returns 404 for a bad slug, an unknown slug, an unknown form, and a disabled tenant', async () => {
    for (const [slug, formId] of [
      ['A', 'contact'],
      ['x', 'contact'],
      ['1abc', 'contact'],
      ['no-such-tenant', 'contact'],
      ['alpha', 'missing'],
      ['beta', 'contact'],
    ] as const) {
      const hit = await post(trusted, slug, formId, good, { origin: PROD });
      assert.equal(hit.status, 404, `${slug}/${formId}`);
      assertNoAcao(hit);
    }
    const opt = await call(trusted.base, 'OPTIONS', 'beta', 'contact', undefined, { origin: PROD });
    assert.equal(opt.status, 404);
    assertNoAcao(opt);
  });

  it('refuses a missing or unlisted origin with 403 and no allow-origin header', async () => {
    const missing = await post(trusted, 'alpha', 'contact', good, {});
    assert.equal(missing.status, 403);
    assertNoAcao(missing);
    const unlisted = await post(trusted, 'alpha', 'contact', good, {
      origin: 'https://evil.example',
    });
    assert.equal(unlisted.status, 403);
    assertNoAcao(unlisted);
    const preflight = await call(trusted.base, 'OPTIONS', 'alpha', 'contact', undefined, {
      origin: 'https://evil.example',
    });
    assert.equal(preflight.status, 403);
    assertNoAcao(preflight);
    const noOrigin = await call(trusted.base, 'OPTIONS', 'alpha', 'contact', undefined, {});
    assert.equal(noOrigin.status, 403);
    assertNoAcao(noOrigin);
  });

  it('sets the CORS headers on OPTIONS and POST for a listed origin and never sets allow-credentials', async () => {
    const opt = await call(trusted.base, 'OPTIONS', 'alpha', 'contact', undefined, {
      origin: PROD,
    });
    assert.equal(opt.status, 204);
    assertCors(opt, PROD);
    const hit = await post(trusted, 'alpha', 'contact', good, { origin: PROD });
    assert.equal(hit.status, 200);
    assert.equal(hit.json?.ok, true);
    assert.match(String(hit.json?.id), /^[a-f0-9]{32}$/);
    assertCors(hit, PROD);
  });

  it('returns 415 for a non-JSON body, 413 when it is over 8 KiB, and 400 for an invalid email', async () => {
    const plain = await post(trusted, 'alpha', 'contact', 'hello', {
      origin: PROD,
      'content-type': 'text/plain',
    });
    assert.equal(plain.status, 415);
    assertCors(plain, PROD);
    const form = await post(trusted, 'alpha', 'contact', 'a=b', {
      origin: PROD,
      'content-type': 'application/x-www-form-urlencoded',
    });
    assert.equal(form.status, 415);

    const big = JSON.stringify({ ...good, message: 'x'.repeat(9000) });
    assert.ok(Buffer.byteLength(big) > 8192);
    const over = await post(trusted, 'alpha', 'contact', big, {
      origin: PROD,
      'content-type': 'application/json',
    });
    assert.equal(over.status, 413);
    assertCors(over, PROD);

    const bad = await post(
      trusted,
      'alpha',
      'contact',
      { ...good, email: 'not-an-email' },
      { origin: PROD },
    );
    assert.equal(bad.status, 400);
    assert.equal(bad.json?.error, 'invalid email');
    assert.equal(bad.text.includes('not-an-email'), false);
    assertCors(bad, PROD);
    const two = await post(
      trusted,
      'alpha',
      'contact',
      { ...good, email: 'a@b@c.test' },
      { origin: PROD },
    );
    assert.equal(two.status, 400);
  });

  it('returns a synthetic id for a filled honeypot and does not call store or mail', async () => {
    const storeBefore = trusted.storeCalls.length;
    const mailBefore = trusted.mailCalls.length;
    const hit = await post(
      trusted,
      'alpha',
      'honeypot',
      {
        name: 'Bot',
        email: 'not-an-email',
        message: 'buy this',
        company_website: 'https://spam.example',
      },
      { origin: PROD },
    );
    assert.equal(hit.status, 200);
    assert.equal(hit.json?.ok, true);
    assert.match(String(hit.json?.id), /^[a-f0-9]{32}$/);
    assert.equal(trusted.storeCalls.length, storeBefore);
    assert.equal(trusted.mailCalls.length, mailBefore);
    const line = trusted.logs.at(-1);
    assert.equal(line?.reason, 'honeypot');
    assert.equal(line?.stored, false);
    assert.equal(line?.mail, 'skipped');
  });

  it('keys a trusted peer on the second-to-last X-Forwarded-For entry and never the first', async () => {
    const storeBefore = trusted.storeCalls.length;
    for (let i = 1; i <= 5; i++) {
      const hit = await post(
        trusted,
        'alpha',
        'rl-second',
        good,
        xff([`9.9.9.${i}`, '198.51.100.20', '35.191.1.1']),
      );
      assert.equal(hit.status, 200, `accepted ${i}`);
    }
    const other = await post(
      trusted,
      'alpha',
      'rl-second',
      good,
      xff(['9.9.9.9', '198.51.100.21', '35.191.1.1']),
    );
    assert.equal(other.status, 200);
    const again = await post(
      trusted,
      'alpha',
      'rl-second',
      good,
      xff(['8.8.8.8', '198.51.100.20', '35.191.9.9']),
    );
    assert.equal(again.status, 429);
    assert.equal(trusted.storeCalls.length, storeBefore + 6);
    assert.equal(trusted.logs.at(-1)?.reason, 'rate-client');
  });

  it('puts spoofed rotations of the first X-Forwarded-For entry in one bucket', async () => {
    const storeBefore = trusted.storeCalls.length;
    let last = 0;
    for (let i = 1; i <= 6; i++) {
      const hit = await post(
        trusted,
        'alpha',
        'rl-spoof',
        good,
        xff([`203.0.113.${i}`, '198.51.100.40', '35.191.1.2']),
      );
      last = hit.status;
      if (i < 6) assert.equal(hit.status, 200, `spoof ${i}`);
    }
    assert.equal(last, 429);
    assert.equal(trusted.storeCalls.length, storeBefore + 5);
  });

  it('ignores forwarded headers from an untrusted peer and does not reject them', async () => {
    const headers = {
      origin: PROD,
      'x-forwarded-for': '198.51.100.7, 203.0.113.8',
      'x-real-ip': '198.51.100.7',
      forwarded: 'for=198.51.100.7',
    };
    const first = await post(untrusted, 'alpha', 'rl-untrusted', good, headers);
    assert.equal(first.status, 200);
    for (let i = 2; i <= 5; i++) {
      const hit = await post(untrusted, 'alpha', 'rl-untrusted', good, {
        ...headers,
        'x-forwarded-for': `${i}.2.3.4, 198.51.100.${i}`,
      });
      assert.equal(hit.status, 200, `untrusted ${i}`);
    }
    const sixth = await post(untrusted, 'alpha', 'rl-untrusted', good, {
      ...headers,
      'x-forwarded-for': '9.9.9.9, 198.51.100.99',
    });
    assert.equal(sixth.status, 429);
    const storeBefore = untrusted.storeCalls.length;
    assert.equal(storeBefore, 5);
  });

  it('falls back to the socket peer when a trusted peer sends a single or malformed X-Forwarded-For', async () => {
    const real = await post(
      trusted,
      'alpha',
      'rl-single',
      good,
      xff(['203.0.113.50', '35.191.1.1']),
    );
    assert.equal(real.status, 200);
    for (let i = 0; i < 5; i++) {
      const hit = await post(trusted, 'alpha', 'rl-single', good, {
        origin: PROD,
        'x-forwarded-for': '203.0.113.50',
      });
      assert.equal(hit.status, 200, `single ${i}`);
    }
    const sixth = await post(trusted, 'alpha', 'rl-single', good, {
      origin: PROD,
      'x-forwarded-for': '203.0.113.50',
    });
    assert.equal(sixth.status, 429);
    const stillReal = await post(
      trusted,
      'alpha',
      'rl-single',
      good,
      xff(['203.0.113.50', '35.191.1.1']),
    );
    assert.equal(stillReal.status, 200);

    for (let i = 0; i < 5; i++) {
      const hit = await post(trusted, 'alpha', 'rl-malformed', good, {
        origin: PROD,
        'x-forwarded-for': 'not-an-ip, 198.51.100.8',
      });
      assert.equal(hit.status, 200, `malformed ${i}`);
    }
    const badSixth = await post(trusted, 'alpha', 'rl-malformed', good, {
      origin: PROD,
      'x-forwarded-for': '198.51.100.8, 999.1.1.1',
    });
    assert.equal(badSixth.status, 429);
    const storeBefore = trusted.storeCalls.length;
    assert.equal(trusted.logs.at(-1)?.stored, false);
    assert.equal(storeBefore > 0, true);
  });

  it('trusts no forwarded header when the CIDR list is empty', async () => {
    const first = await post(empty, 'alpha', 'rl-empty', good, {
      origin: PROD,
      'x-forwarded-for': '1.2.3.4, 198.51.100.1, 35.191.1.1',
      'x-real-ip': '198.51.100.1',
      forwarded: 'for=198.51.100.1',
    });
    assert.equal(first.status, 200);
    for (let i = 2; i <= 5; i++) {
      const hit = await post(
        empty,
        'alpha',
        'rl-empty',
        good,
        xff([`${i}.2.3.4`, `198.51.100.${i}`, '35.191.1.1']),
      );
      assert.equal(hit.status, 200, `empty ${i}`);
    }
    const sixth = await post(
      empty,
      'alpha',
      'rl-empty',
      good,
      xff(['9.9.9.9', '198.51.100.60', '35.191.1.9']),
    );
    assert.equal(sixth.status, 429);
    assert.equal(empty.logs.at(-1)?.stored, false);
  });

  it('returns 429 on the 31st post to a form and does not call the store', async () => {
    const storeBefore = trusted.storeCalls.length;
    for (let i = 1; i <= 30; i++) {
      const hit = await post(
        trusted,
        'alpha',
        'rl-form',
        good,
        xff(['9.9.9.9', `203.0.113.${i}`, '35.191.1.1']),
      );
      assert.equal(hit.status, 200, `form ${i}`);
    }
    const after = trusted.storeCalls.length;
    assert.equal(after, storeBefore + 30);
    const limited = await post(
      trusted,
      'alpha',
      'rl-form',
      good,
      xff(['9.9.9.9', '203.0.113.31', '35.191.1.1']),
    );
    assert.equal(limited.status, 429);
    assert.equal(trusted.storeCalls.length, after);
    assert.equal(trusted.logs.at(-1)?.reason, 'rate-form');
    assert.equal(trusted.logs.at(-1)?.stored, false);
  });

  it('opens the client window again an hour later', async () => {
    for (let i = 0; i < 5; i++) {
      const hit = await post(
        trusted,
        'alpha',
        'rl-expire',
        good,
        xff(['1.1.1.1', '198.51.100.70', '35.191.1.1']),
      );
      assert.equal(hit.status, 200);
    }
    const blocked = await post(
      trusted,
      'alpha',
      'rl-expire',
      good,
      xff(['2.2.2.2', '198.51.100.70', '35.191.1.1']),
    );
    assert.equal(blocked.status, 429);
    trusted.now.t += 61 * 60 * 1000;
    const again = await post(
      trusted,
      'alpha',
      'rl-expire',
      good,
      xff(['3.3.3.3', '198.51.100.70', '35.191.1.1']),
    );
    assert.equal(again.status, 200);
  });

  it('resolves contact-dev to its own allowlist and skips mail', async () => {
    const mailBefore = trusted.mailCalls.length;
    const storeBefore = trusted.storeCalls.length;
    const devOnProd = await post(trusted, 'alpha', 'contact-dev', good, { origin: PROD });
    assert.equal(devOnProd.status, 403);
    const prodOnDev = await post(trusted, 'alpha', 'contact', good, { origin: DEV });
    assert.equal(prodOnDev.status, 403);
    const dev = await post(trusted, 'alpha', 'contact-dev', good, { origin: DEV });
    assert.equal(dev.status, 200);
    assert.equal(trusted.mailCalls.length, mailBefore);
    assert.equal(trusted.storeCalls.length, storeBefore + 1);
    assert.equal(trusted.storeCalls.at(-1)?.form, 'contact-dev');
    assert.equal(trusted.storeCalls.at(-1)?.store, 'bucket');
    const line = trusted.logs.at(-1);
    assert.equal(line?.form, 'contact-dev');
    assert.equal(line?.mail, 'skipped');
    assert.equal(line?.stored, true);
  });

  it('keeps message, email, and name values out of the audit line', async () => {
    const name = 'PiiNameZed9';
    const email = 'pii-zed9@example.test';
    const message = 'PiiMessageZed9';
    const phone = '555-0199';
    const before = trusted.logs.length;
    const hit = await post(
      trusted,
      'alpha',
      'audit',
      { name, email, phone, message },
      { origin: PROD },
    );
    assert.equal(hit.status, 200);
    assert.equal(hit.text.includes(name), false);
    assert.equal(hit.text.includes(email), false);
    assert.equal(hit.text.includes(message), false);
    const fresh = trusted.logs.slice(before);
    assert.ok(fresh.length >= 1);
    const allowed = new Set([
      'type',
      'ts',
      'tenant',
      'form',
      'decision',
      'reason',
      'originHost',
      'bytes',
      'stored',
      'mail',
      'id',
    ]);
    for (const line of fresh) {
      const encoded = JSON.stringify(line);
      assert.equal(encoded.includes(name), false);
      assert.equal(encoded.includes(email), false);
      assert.equal(encoded.includes(message), false);
      assert.equal(encoded.includes(phone), false);
      for (const key of Object.keys(line)) assert.ok(allowed.has(key), key);
    }
    const audit = fresh.at(-1);
    assert.equal(audit?.type, 'site.form');
    assert.equal(audit?.decision, 'accepted');
    assert.equal(audit?.originHost, 'www.example.test');
    assert.equal(audit?.mail, 'sent');
    assert.equal(trusted.storeCalls.at(-1)?.name, name);
    assert.equal(trusted.mailCalls.at(-1)?.email, email);
  });

  it('does not call mail when the store fails, and still returns 200 when mail fails', async () => {
    const logs: Record<string, unknown>[] = [];
    const mailCalls: MailRequest[] = [];
    let storeFails = true;
    const config: Config = {
      port: 0,
      configFile: '',
      trustedCidrs: [],
      maxPerClientHour: 5,
      maxPerFormHour: 30,
      maxBodyBytes: 8192,
    };
    const app = createApp({
      config,
      catalog: catalog(),
      store: {
        async put() {
          if (storeFails) throw new Error('disk');
        },
      },
      mailer: {
        async send(request) {
          mailCalls.push(request);
          return 'failed';
        },
      },
      log: (line) => logs.push(line as Record<string, unknown>),
    });
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const denied = await call(base, 'POST', 'alpha', 'contact', good, { origin: PROD });
      assert.equal(denied.status, 503);
      assert.equal(mailCalls.length, 0);
      assert.equal(logs.at(-1)?.mail, 'skipped');
      storeFails = false;
      const accepted = await call(base, 'POST', 'alpha', 'contact', good, { origin: PROD });
      assert.equal(accepted.status, 200);
      assert.equal(mailCalls.length, 1);
      assert.equal(logs.at(-1)?.mail, 'failed');
      assert.equal(logs.at(-1)?.stored, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('re-reads contact-dev from the config file, including a later disable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-forms-dev-'));
    const file = join(dir, 'forms.json');
    const body = {
      tenants: [
        {
          slug: 'alpha',
          enabled: true,
          forms: [
            {
              id: 'contact',
              origins: [PROD],
              mailbox: 'inbox@example.test',
              store: 'twenty',
              card: true,
            },
            { id: 'contact-dev', origins: [DEV], store: 'bucket', card: false },
          ],
        },
      ],
    };
    writeFileSync(file, JSON.stringify(body));
    const storeCalls: StoredSubmission[] = [];
    const mailCalls: MailRequest[] = [];
    const logs: Record<string, unknown>[] = [];
    const app = createApp({
      config: {
        port: 0,
        configFile: file,
        trustedCidrs: [],
        maxPerClientHour: 5,
        maxPerFormHour: 30,
        maxBodyBytes: 8192,
      },
      store: {
        async put(record) {
          storeCalls.push(record);
        },
      },
      mailer: {
        async send(request) {
          mailCalls.push(request);
          return 'sent';
        },
      },
      log: (line) => logs.push(line as Record<string, unknown>),
    });
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const dev = await call(base, 'POST', 'alpha', 'contact-dev', good, { origin: DEV });
      assert.equal(dev.status, 200);
      assert.equal(mailCalls.length, 0);
      assert.equal(storeCalls.length, 1);
      assert.equal(storeCalls[0]?.store, 'bucket');
      assert.equal(logs.at(-1)?.mail, 'skipped');
      assert.equal(JSON.stringify(logs).includes('inbox@example.test'), false);
      const wrong = await call(base, 'POST', 'alpha', 'contact-dev', good, { origin: PROD });
      assert.equal(wrong.status, 403);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      body.tenants[0]!.enabled = false;
      writeFileSync(file, JSON.stringify(body));
      const off = await call(base, 'POST', 'alpha', 'contact-dev', good, { origin: DEV });
      assert.equal(off.status, 404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
