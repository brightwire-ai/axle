import assert from 'node:assert/strict';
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
      AWS__ALPHA__AWS_ACCESS_KEY_ID: 'key-alpha',
      AWS__ALPHA__AWS_SECRET_ACCESS_KEY: 's',
      AWS__BETA__AWS_ACCESS_KEY_ID: ' key-beta\n',
      AWS__BETA__AWS_SECRET_ACCESS_KEY: 's',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(r.credsFor('alpha').accessKeyId, 'key-alpha');
  assert.equal(r.credsFor('beta').accessKeyId, 'key-beta');
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--aws--gamma--AWS_ACCESS_KEY_ID/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time (no restart for new tenants)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aws-creds-'));
  try {
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    assert.equal(r.hasCreds('alpha'), false);
    writeFileSync(join(dir, 'alpha__AWS_ACCESS_KEY_ID'), 'key-alpha\n');
    assert.throws(() => r.credsFor('alpha'), /int--aws--alpha--AWS_SECRET_ACCESS_KEY/);
    writeFileSync(join(dir, 'alpha__AWS_SECRET_ACCESS_KEY'), 'sec-a');
    assert.equal(r.credsFor('alpha').accessKeyId, 'key-alpha');
    assert.equal(r.credsFor('alpha').region, 'us-east-1', 'default region');
    assert.equal(r.credsFor('alpha').route53HostedZoneId, undefined);
    writeFileSync(join(dir, 'alpha__AWS_ROUTE53_HOSTED_ZONE_ID'), 'Z123');
    writeFileSync(join(dir, 'alpha__AWS_DEFAULT_REGION'), 'eu-west-1');
    assert.equal(
      r.credsFor('alpha').route53HostedZoneId,
      'Z123',
      'optional zone pin read at request time',
    );
    assert.equal(r.credsFor('alpha').region, 'eu-west-1');
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'AWS_ACCESS_KEY_ID'), null);
    assert.equal(d.get('alpha', '../alpha__AWS_ACCESS_KEY_ID'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'AWS_ACCESS_KEY_ID'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const th = new TenantHeader();
  assert.equal(th.resolve({ 'x-axle-tenant': 'canary' }), 'canary');
  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(th.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'canary' }), null);
});
