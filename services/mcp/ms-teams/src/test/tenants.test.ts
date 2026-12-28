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
  NotConfiguredError,
  TenantResolver,
} from '../tenants.js';

test('credentials come from the resolved slug only; unconfigured tenants fail closed naming the secret', () => {
  const r = new TenantResolver(
    new EnvCredSource({
      MSFT__ALPHA__TENANT_ID: 'tid-a',
      MSFT__ALPHA__CLIENT_ID: 'cid-a',
      MSFT__ALPHA__CLIENT_SECRET: 'key-alpha',
      MSFT__BETA__TENANT_ID: 'tid-b',
      MSFT__BETA__CLIENT_ID: 'cid-b',
      MSFT__BETA__CLIENT_SECRET: ' key-beta\n',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(r.credsFor('alpha').clientSecret, 'key-alpha');
  assert.equal(r.credsFor('beta').clientSecret, 'key-beta');
  assert.notEqual(r.credsFor('alpha').clientSecret, r.credsFor('beta').clientSecret);
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--ms-teams--gamma--TENANT_ID/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time; a tenant missing one of the three keys is unconfigured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'msteams-creds-'));
  try {
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    writeFileSync(join(dir, 'alpha__TENANT_ID'), 'tid-a\n');
    writeFileSync(join(dir, 'alpha__CLIENT_ID'), 'cid-a');
    assert.equal(r.hasCreds('alpha'), false, 'secret still missing');
    assert.throws(
      () => r.credsFor('alpha'),
      (e: unknown) =>
        e instanceof NotConfiguredError &&
        /int--ms-teams--alpha--CLIENT_SECRET/.test((e as Error).message),
    );
    writeFileSync(join(dir, 'alpha__CLIENT_SECRET'), 'sec-a');
    assert.deepEqual(r.credsFor('alpha'), {
      slug: 'alpha',
      tenantId: 'tid-a',
      clientId: 'cid-a',
      clientSecret: 'sec-a',
    });
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'TENANT_ID'), null);
    assert.equal(d.get('alpha', '../alpha__TENANT_ID'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'TENANT_ID'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const th = new TenantHeader();
  assert.equal(th.resolve({ 'x-axle-tenant': 'canary' }), 'canary');
  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(th.resolve({ 'x-axle-tenant': ['a', 'b'] }), null);
  assert.equal(th.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'canary' }), null);
});

test('tenant header with a gateway public key refuses unsigned, forged, stale, or mismatched signatures', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const mk = (tenant: string, rid: string, ts: number, key = privateKey) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), key).toString('base64url')}`;
  assert.equal(th.verifying, true);
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    'canary',
  );
  assert.equal(th.resolve({ 'x-axle-tenant': 'canary' }), null, 'unsigned');
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'other',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    null,
    'tenant swapped',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now, other),
    }),
    null,
    'wrong key',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now - 600_000),
    }),
    null,
    'stale',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': 'v1.garbage',
    }),
    null,
    'malformed',
  );
});

test('actor header accepts a signed hub-agent and drops lookalikes', () => {
  const open = new TenantHeader();
  assert.equal(open.resolveActor({ 'x-axle-actor': 'hub-agent' }), 'hub-agent');
  assert.equal(open.resolveActor({ 'x-axle-actor': 'Hub-Agent' }), 'hub-agent');
  assert.equal(open.resolveActor({ 'x-axle-actor': 'hub-agent-evil' }), null);
  assert.equal(open.resolveActor({ 'x-axle-actor': 'cynthia' }), null);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const signed = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const sig = `a1.${now}.${sign(null, Buffer.from(`canary\nhub-agent\nr1\n${now}`), privateKey).toString('base64url')}`;
  const headers = {
    'x-axle-tenant': 'canary',
    'x-axle-request-id': 'r1',
    'x-axle-actor': 'Hub-Agent',
    'x-axle-actor-signature': sig,
  };
  assert.equal(signed.resolveActor(headers), 'hub-agent');
  assert.equal(signed.resolveActor({ 'x-axle-actor': 'hub-agent' }), null, 'unsigned');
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
