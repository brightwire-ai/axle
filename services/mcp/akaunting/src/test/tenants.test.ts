import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';
import { loadTenantCreds, loadTenantCredsFromDir, TenantResolver } from '../tenants.js';

test('credentials come from the resolved slug only; unconfigured tenants fail closed', () => {
  const env = {
    AKAUNTING_URL_TEMPLATE: 'http://akaunting-api.spoke-{slug}.svc.cluster.local:8080/',
    AKAUNTING_HOST_TEMPLATE: '{slug}-books.example.test',
    AKAUNTING__ALPHA__EMAIL: 'api@alpha.example.test',
    AKAUNTING__ALPHA__PASS: 'pw-alpha',
    AKAUNTING__BETA__URL: 'https://beta.example.test',
    AKAUNTING__BETA__EMAIL: 'api@beta.example.test',
    AKAUNTING__BETA__PASS: 'pw-beta',
    AKAUNTING__BETA__COMPANY: '3',
    AKAUNTING__GAMMA__EMAIL: 'nopass@gamma.example.test',
  } as unknown as NodeJS.ProcessEnv;
  const r = new TenantResolver(loadTenantCreds(env, ['alpha', 'beta', 'gamma']));
  assert.equal(
    r.credsFor('alpha').apiUrl,
    'http://akaunting-api.spoke-alpha.svc.cluster.local:8080',
  );
  assert.equal(r.credsFor('alpha').host, 'alpha-books.example.test');
  assert.equal(r.credsFor('alpha').company, '1');
  assert.equal(r.credsFor('beta').apiUrl, 'https://beta.example.test');
  assert.equal(r.credsFor('beta').company, '3');
  assert.notEqual(r.credsFor('alpha').pass, r.credsFor('beta').pass);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(() => r.credsFor('gamma'), /Akaunting not configured for tenant 'gamma'/);
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
});

test('credentials load from a mounted directory of <slug>__KEY files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'akaunting-creds-'));
  writeFileSync(join(dir, 'alpha__EMAIL'), 'api@alpha.example.test\n');
  writeFileSync(join(dir, 'alpha__PASS'), 'pw-alpha');
  writeFileSync(join(dir, 'beta__EMAIL'), 'api@beta.example.test');
  writeFileSync(join(dir, 'beta__PASS'), 'pw-beta');
  writeFileSync(join(dir, 'beta__URL'), 'https://beta.example.test/');
  writeFileSync(join(dir, 'beta__COMPANY'), '2');
  writeFileSync(join(dir, 'gamma__EMAIL'), 'half@gamma.example.test');
  writeFileSync(join(dir, '..data'), 'ignored');
  writeFileSync(join(dir, 'Bad Slug__PASS'), 'ignored');
  const m = loadTenantCredsFromDir(dir, {
    AKAUNTING_URL_TEMPLATE: 'http://akaunting-api.spoke-{slug}.svc:8080',
  } as NodeJS.ProcessEnv);
  assert.equal(m.size, 2);
  assert.equal(m.get('alpha')?.apiUrl, 'http://akaunting-api.spoke-alpha.svc:8080');
  assert.equal(m.get('beta')?.apiUrl, 'https://beta.example.test');
  assert.equal(m.get('beta')?.company, '2');
  assert.equal(loadTenantCredsFromDir('/nonexistent/dir', {} as NodeJS.ProcessEnv).size, 0);
});

test('gateway tenant header: unsigned accepted only without a key; signed must verify and be fresh', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const open = new TenantHeader({ publicKeyPem: null });
  assert.equal(open.resolve({ 'x-axle-tenant': 'alpha' }), 'alpha');
  assert.equal(open.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  const now = 1_700_000_000_000;
  const strict = new TenantHeader({ publicKeyPem: pem, now: () => now });
  assert.equal(strict.resolve({ 'x-axle-tenant': 'alpha' }), null);
  const ts = String(now - 1000);
  const sig = sign(null, Buffer.from(`alpha\nreq-1\n${ts}`, 'utf8'), privateKey).toString(
    'base64url',
  );
  assert.equal(
    strict.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-1',
      'x-axle-tenant-signature': `v1.${ts}.${sig}`,
    }),
    'alpha',
  );
  assert.equal(
    strict.resolve({
      'x-axle-tenant': 'beta',
      'x-axle-request-id': 'req-1',
      'x-axle-tenant-signature': `v1.${ts}.${sig}`,
    }),
    null,
  );
  const old = String(now - 600_000);
  const sigOld = sign(null, Buffer.from(`alpha\nreq-1\n${old}`, 'utf8'), privateKey).toString(
    'base64url',
  );
  assert.equal(
    strict.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-1',
      'x-axle-tenant-signature': `v1.${old}.${sigOld}`,
    }),
    null,
  );
});

test("tenant header accepts the gateway's v2 persona signature (per-persona clients) and refuses mismatches", () => {
  const { privateKey: pk, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    now: () => now,
  });
  const v1 = (tenant: string, rid: string, ts: number) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const v2 = (tenant: string, persona: string, rid: string, ts: number) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const base = { 'x-axle-tenant': 'alpha', 'x-axle-request-id': 'r1' };
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'main',
      'x-axle-tenant-signature': v2('alpha', 'main', 'r1', now),
    }),
    'alpha',
  );
  assert.equal(
    th.resolve({ ...base, 'x-axle-tenant-signature': v1('alpha', 'r1', now) }),
    'alpha',
    'no persona: v1 as before',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'engineering',
      'x-axle-tenant-signature': v2('alpha', 'main', 'r1', now),
    }),
    null,
    'persona swapped',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'main',
      'x-axle-tenant-signature': v1('alpha', 'r1', now),
    }),
    null,
    'persona with v1',
  );
  assert.equal(
    th.resolve({ ...base, 'x-axle-tenant-signature': v2('alpha', 'main', 'r1', now) }),
    null,
    'v2 without persona header',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'main',
      'x-axle-tenant-signature': v2('alpha', 'main', 'r1', now - 600_000),
    }),
    null,
    'stale',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'Bad Persona',
      'x-axle-tenant-signature': v2('alpha', 'Bad Persona', 'r1', now),
    }),
    null,
    'bad persona id',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': ['main', 'x'],
      'x-axle-tenant-signature': v2('alpha', 'main', 'r1', now),
    }),
    null,
    'repeated persona header',
  );
});
