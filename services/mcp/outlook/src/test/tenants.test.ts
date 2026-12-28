/**
 * Tenant isolation for mcp-outlook: credentials only from the resolved slug,
 * loaded from the mounted credentials directory or env; unconfigured tenants
 * fail closed; the tenant header is the only identity input.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { TenantHeader } from '../tenant-header.js';
import {
  credSourceFromEnv,
  DirCredSource,
  EnvCredSource,
  NotConfiguredError,
  slugEnvKey,
  TenantResolver,
} from '../tenants.js';

describe('slugEnvKey', () => {
  it('uppercases and replaces dashes with underscores', () => {
    assert.equal(slugEnvKey('alpha-corp'), 'ALPHA_CORP');
    assert.equal(slugEnvKey('beta'), 'BETA');
  });
});

describe('credential loading', () => {
  it('reads MSFT__<SLUG>__* env for configured tenants only', () => {
    const env = {
      MSFT__ALPHA__TENANT_ID: 'tid-alpha',
      MSFT__ALPHA__CLIENT_ID: 'cid-alpha',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-alpha',
      MSFT__PARTIAL__TENANT_ID: 'tid-partial',
      MSFT__PARTIAL__CLIENT_ID: 'cid-partial',
    } as unknown as NodeJS.ProcessEnv;
    const r = new TenantResolver(new EnvCredSource(env));
    assert.deepEqual(r.credsFor('alpha'), {
      slug: 'alpha',
      tenantId: 'tid-alpha',
      clientId: 'cid-alpha',
      clientSecret: 'sec-alpha',
    });
    assert.equal(r.hasCreds('partial'), false);
    assert.equal(r.hasCreds('unconfigured'), false);
    assert.equal(r.tenantCount, 1);
  });

  it('reads <slug>__KEY files at request time: a tenant whose secret lands after start works without a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'outlook-creds-'));
    try {
      const r = new TenantResolver(
        credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
      );
      assert.equal(r.sourceDescription, `dir:${dir}`);
      assert.equal(r.tenantCount, 0);
      writeFileSync(join(dir, 'alpha__TENANT_ID'), 'tid-alpha\n');
      writeFileSync(join(dir, 'alpha__CLIENT_ID'), 'cid-alpha');
      writeFileSync(join(dir, '..data'), 'ignored');
      assert.equal(r.hasCreds('alpha'), false, 'CLIENT_SECRET still missing');
      assert.throws(
        () => r.credsFor('alpha'),
        (e: unknown) =>
          e instanceof NotConfiguredError &&
          /int--outlook--alpha--CLIENT_SECRET/.test((e as Error).message),
      );
      writeFileSync(join(dir, 'alpha__CLIENT_SECRET'), 'sec-alpha');
      assert.deepEqual(r.credsFor('alpha'), {
        slug: 'alpha',
        tenantId: 'tid-alpha',
        clientId: 'cid-alpha',
        clientSecret: 'sec-alpha',
      });
      assert.equal(r.tenantCount, 1);
      writeFileSync(join(dir, 'beta__TENANT_ID'), 'tid-beta');
      assert.equal(r.tenantCount, 1, 'partial tenant is not counted');
      const d = new DirCredSource(dir);
      assert.equal(d.get('Bad Slug', 'TENANT_ID'), null);
      assert.equal(d.get('alpha', '../alpha__TENANT_ID'), null);
      assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'TENANT_ID'), null);
      assert.deepEqual(new DirCredSource('/nonexistent/dir').slugs(), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('credsFor isolation', () => {
  const r = new TenantResolver(
    new EnvCredSource({
      MSFT__ALPHA__TENANT_ID: 'tid-alpha',
      MSFT__ALPHA__CLIENT_ID: 'cid-alpha',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-alpha',
      MSFT__BETA__TENANT_ID: 'tid-beta',
      MSFT__BETA__CLIENT_ID: 'cid-beta',
      MSFT__BETA__CLIENT_SECRET: ' sec-beta\n',
    } as unknown as NodeJS.ProcessEnv),
  );
  it("returns each tenant its own creds and never another tenant's", () => {
    assert.equal(r.credsFor('alpha').clientSecret, 'sec-alpha');
    assert.equal(r.credsFor('beta').clientSecret, 'sec-beta');
    for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  });
  it('fails closed for tenants without creds, naming the missing secret', () => {
    assert.equal(r.hasCreds('gamma'), false);
    assert.throws(() => r.credsFor('gamma'), /not configured for tenant 'gamma'/);
    assert.throws(() => r.credsFor('gamma'), /int--outlook--gamma--TENANT_ID/);
    assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
  });
});

describe('tenant header', () => {
  it('only X-Axle-Tenant names the tenant; malformed values are refused', () => {
    const th = new TenantHeader();
    assert.equal(th.resolve({ 'x-axle-tenant': 'alpha' }), 'alpha');
    assert.equal(th.resolve({ authorization: 'Bearer x', 'x-tenant': 'alpha' }), null);
    assert.equal(th.resolve({ 'x-axle-tenant': '../alpha' }), null);
  });
  it('verifies the gateway signature when a public key is configured', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const now = 1_700_000_000_000;
    const th = new TenantHeader({
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
      now: () => now,
    });
    const sig = `v1.${now}.${sign(null, Buffer.from(`alpha\nr1\n${now}`), privateKey).toString('base64url')}`;
    assert.equal(
      th.resolve({
        'x-axle-tenant': 'alpha',
        'x-axle-request-id': 'r1',
        'x-axle-tenant-signature': sig,
      }),
      'alpha',
    );
    assert.equal(
      th.resolve({
        'x-axle-tenant': 'beta',
        'x-axle-request-id': 'r1',
        'x-axle-tenant-signature': sig,
      }),
      null,
    );
    assert.equal(th.resolve({ 'x-axle-tenant': 'alpha' }), null);
  });
});

it("tenant header accepts the gateway's v2 persona signature (per-persona clients) and refuses mismatches", () => {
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
