/**
 * Tenant isolation for mcp-gmail: both keys required, mailbox allowlist fails closed
 * before any Google call, credentials only from the resolved slug, request-time dir
 * reads, header signature checks.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';
import {
  credSourceFromEnv,
  DirCredSource,
  EnvCredSource,
  MailboxNotAllowedError,
  NotConfiguredError,
  parseMailboxes,
  slugEnvKey,
  TenantResolver,
} from '../tenants.js';

const GSA_A = 'alpha-gmail@example-project.iam.gserviceaccount.com';
const GSA_B = 'beta-gmail@example-project.iam.gserviceaccount.com';

test('slugEnvKey / parseMailboxes', () => {
  assert.equal(slugEnvKey('alpha-corp'), 'ALPHA_CORP');
  assert.deepEqual(parseMailboxes(' Ops@example.test, ops@example.test ,\nbilling@example.test;'), [
    'ops@example.test',
    'billing@example.test',
  ]);
  assert.deepEqual(parseMailboxes(''), []);
  assert.deepEqual(parseMailboxes(undefined), []);
});

test('both keys are required; missing or empty ones fail closed naming the Secret Manager entry', () => {
  const r = new TenantResolver(
    new EnvCredSource({
      GMAIL__ALPHA__DWD_GSA_EMAIL: GSA_A,
      GMAIL__ALPHA__MAILBOXES: 'ops@example.test,billing@example.test',
      GMAIL__BETA__DWD_GSA_EMAIL: GSA_B,
      GMAIL__GAMMA__MAILBOXES: 'x@example.test',
      GMAIL__DELTA__DWD_GSA_EMAIL: GSA_B,
      GMAIL__DELTA__MAILBOXES: ' , ',
      GMAIL__EPSILON__DWD_GSA_EMAIL: 'not-an-email',
      GMAIL__EPSILON__MAILBOXES: 'x@example.test',
    } as NodeJS.ProcessEnv),
  );
  const a = r.credsFor('alpha');
  assert.equal(a.slug, 'alpha');
  assert.equal(a.dwdGsaEmail, GSA_A);
  assert.deepEqual(a.mailboxes, ['ops@example.test', 'billing@example.test']);

  const expectMissing = (slug: string, key: string) =>
    assert.throws(
      () => r.credsFor(slug),
      (e: unknown) =>
        e instanceof NotConfiguredError &&
        e.secretName === `int--gmail--${slug}--${key}` &&
        new RegExp(`not configured for tenant '${slug}'`).test(e.message),
      `${slug} should name ${key}`,
    );
  expectMissing('beta', 'MAILBOXES');
  expectMissing('gamma', 'DWD_GSA_EMAIL');
  expectMissing('delta', 'MAILBOXES'); // present but empty after parsing
  expectMissing('epsilon', 'DWD_GSA_EMAIL'); // not an email
  expectMissing('zeta', 'DWD_GSA_EMAIL');
  assert.equal(r.hasCreds('alpha'), true);
  assert.equal(r.hasCreds('beta'), false);
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test("mailbox allowlist fails closed: case-insensitive match, other tenant's mailbox refused", () => {
  const r = new TenantResolver(
    new EnvCredSource({
      GMAIL__ALPHA__DWD_GSA_EMAIL: GSA_A,
      GMAIL__ALPHA__MAILBOXES: 'ops@example.test',
      GMAIL__BETA__DWD_GSA_EMAIL: GSA_B,
      GMAIL__BETA__MAILBOXES: 'sales@example.test',
    } as NodeJS.ProcessEnv),
  );
  const ok = r.mailboxFor('alpha', ' Ops@Example.test ');
  assert.equal(ok.mailbox, 'ops@example.test');
  assert.equal(ok.creds.dwdGsaEmail, GSA_A);
  const refused = (slug: string, mailbox: string) =>
    assert.throws(
      () => r.mailboxFor(slug, mailbox),
      (e: unknown) =>
        e instanceof MailboxNotAllowedError &&
        /refusing without calling Google/.test((e as Error).message) &&
        new RegExp(`int--gmail--${slug}--MAILBOXES`).test((e as Error).message),
    );
  refused('alpha', 'sales@example.test'); // beta's mailbox
  refused('alpha', 'ceo@example.test');
  refused('alpha', '');
  refused('beta', 'ops@example.test');
  // Unconfigured tenant: NotConfiguredError wins (no allowlist to consult).
  assert.throws(() => r.mailboxFor('gamma', 'ops@example.test'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time (no restart for new tenants)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-creds-'));
  try {
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    assert.equal(r.hasCreds('alpha'), false);
    writeFileSync(join(dir, 'alpha__DWD_GSA_EMAIL'), `${GSA_A}\n`);
    assert.equal(r.hasCreds('alpha'), false, 'GSA alone is not enough');
    writeFileSync(join(dir, 'alpha__MAILBOXES'), 'ops@example.test\n');
    assert.deepEqual(r.credsFor('alpha'), {
      slug: 'alpha',
      dwdGsaEmail: GSA_A,
      mailboxes: ['ops@example.test'],
    });
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'MAILBOXES'), null);
    assert.equal(d.get('alpha', '../alpha__MAILBOXES'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'MAILBOXES'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant header: slug from X-Axle-Tenant only; gateway signature verified when a key is configured', () => {
  const th = new TenantHeader();
  assert.equal(th.resolve({ 'x-axle-tenant': 'alpha' }), 'alpha');
  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(th.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'alpha' }), null);

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const v = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const sig = `v1.${now}.${sign(null, Buffer.from(`alpha\nr1\n${now}`), privateKey).toString('base64url')}`;
  assert.equal(
    v.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': sig,
    }),
    'alpha',
  );
  assert.equal(
    v.resolve({
      'x-axle-tenant': 'beta',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': sig,
    }),
    null,
  );
  assert.equal(v.resolve({ 'x-axle-tenant': 'alpha' }), null);
});
