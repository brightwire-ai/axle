/**
 * Tenant identity for mcp-mail: the sender is derived from the resolved slug
 * only; per-tenant alias/name entries are optional and read at request time
 * from the mounted directory (or env); the tenant header is the only identity
 * input.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { TenantHeader } from '../tenant-header.js';
import { DirCredSource, EnvCredSource, slugEnvKey, TenantResolver } from '../tenants.js';

const defaults = {
  domainSuffix: 'axle.example.test',
  localpart: 'agents',
  fromNameDefault: 'Agents',
};

describe('slugEnvKey', () => {
  it('uppercases and replaces dashes with underscores', () => {
    assert.equal(slugEnvKey('alpha-corp'), 'ALPHA_CORP');
    assert.equal(slugEnvKey('beta'), 'BETA');
  });
});

describe('defaults without any per-tenant entry', () => {
  const r = new TenantResolver(new EnvCredSource({}), defaults);
  it('derives agents@<slug>.<suffix> and the default display name; not an error', () => {
    const id = r.credsFor('alpha');
    assert.deepEqual(id, {
      slug: 'alpha',
      fromAddress: 'agents@alpha.axle.example.test',
      fromName: 'Agents',
      domain: 'alpha.axle.example.test',
      aliased: false,
      domainOverride: false,
    });
    assert.equal(r.hasCreds('alpha'), false);
  });
  it('honours MAIL_LOCALPART / MAIL_FROM_NAME_DEFAULT style defaults', () => {
    const r2 = new TenantResolver(new EnvCredSource({}), {
      ...defaults,
      localpart: 'team',
      fromNameDefault: 'Beta Team',
    });
    const id = r2.credsFor('beta');
    assert.equal(id.fromAddress, 'team@beta.axle.example.test');
    assert.equal(id.fromName, 'Beta Team');
  });
  it('refuses malformed slugs', () => {
    assert.throws(() => r.credsFor('../alpha'), /invalid tenant slug/);
    assert.throws(() => r.credsFor('Alpha'), /invalid tenant slug/);
  });
});

describe('MAIL_SENDING_DOMAIN_OVERRIDE (soak mode)', () => {
  const r = new TenantResolver(
    new EnvCredSource({ MAIL__BETA__FROM_ADDRESS: 'hello@beta-corp.example.test' }),
    { ...defaults, domainOverride: 'example.test' },
  );
  it('plus-addresses the default sender on the single verified domain', () => {
    const id = r.credsFor('alpha');
    assert.equal(id.fromAddress, 'agents+alpha@example.test');
    assert.equal(id.domain, 'example.test');
    assert.equal(id.domainOverride, true);
    assert.equal(id.aliased, false);
  });
  it('a tenant alias still wins over the override', () => {
    const id = r.credsFor('beta');
    assert.equal(id.fromAddress, 'hello@beta-corp.example.test');
    assert.equal(id.domain, 'beta-corp.example.test');
    assert.equal(id.domainOverride, false);
    assert.equal(id.aliased, true);
  });
});

describe('alias from the mounted directory (request time)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-creds-'));
  writeFileSync(join(dir, 'alpha__FROM_ADDRESS'), 'Support <support@alpha-corp.example.test>\n');
  writeFileSync(join(dir, 'alpha__FROM_NAME'), 'Alpha Support\n');
  writeFileSync(join(dir, '..data'), 'ignored');
  const r = new TenantResolver(new DirCredSource(dir), defaults);

  it('uses the alias address and its domain, and the display name', () => {
    const id = r.credsFor('alpha');
    assert.equal(id.fromAddress, 'support@alpha-corp.example.test');
    assert.equal(id.domain, 'alpha-corp.example.test');
    assert.equal(id.fromName, 'Alpha Support');
    assert.equal(id.aliased, true);
    assert.equal(r.hasCreds('alpha'), true);
  });
  it("a tenant without files gets the defaults from the same resolver (never alpha's alias)", () => {
    const id = r.credsFor('beta');
    assert.equal(id.fromAddress, 'agents@beta.axle.example.test');
    assert.equal(id.fromName, 'Agents');
    assert.equal(id.aliased, false);
  });
  it('picks up an entry that lands after boot, and its removal', () => {
    writeFileSync(join(dir, 'beta__FROM_NAME'), 'Beta Desk');
    assert.equal(r.credsFor('beta').fromName, 'Beta Desk');
    unlinkSync(join(dir, 'beta__FROM_NAME'));
    assert.equal(r.credsFor('beta').fromName, 'Agents');
  });
  it('a malformed alias fails closed naming the Secret Manager entry', () => {
    writeFileSync(join(dir, 'gamma__FROM_ADDRESS'), 'not an address');
    assert.throws(() => r.credsFor('gamma'), /int--mail--gamma--FROM_ADDRESS/);
  });
  it('a missing directory means defaults for everyone', () => {
    const r2 = new TenantResolver(new DirCredSource('/nonexistent'), defaults);
    assert.equal(r2.credsFor('alpha').fromAddress, 'agents@alpha.axle.example.test');
  });
});

describe('env source', () => {
  it('reads MAIL__<SLUG>__* only for the resolved slug', () => {
    const r = new TenantResolver(
      new EnvCredSource({
        MAIL__ALPHA_CORP__FROM_ADDRESS: 'desk@alpha-corp.example.test',
        MAIL__BETA__FROM_NAME: 'Beta',
      } as NodeJS.ProcessEnv),
      defaults,
    );
    assert.equal(r.credsFor('alpha-corp').fromAddress, 'desk@alpha-corp.example.test');
    assert.equal(r.credsFor('beta').fromAddress, 'agents@beta.axle.example.test');
    assert.equal(r.credsFor('beta').fromName, 'Beta');
    assert.equal(r.credsFor('alpha').fromAddress, 'agents@alpha.axle.example.test');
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
