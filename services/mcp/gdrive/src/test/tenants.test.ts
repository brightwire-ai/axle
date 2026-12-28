/**
 * Tenant credential selection: resolved slug only, two identity modes, fail closed naming the
 * Secret Manager entry, request-time directory reads, the private key never leaves credsFor's
 * result summary, gateway header signature checks.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadDefaultShare, loadGdrivePolicy } from '../policy.js';
import { TenantHeader } from '../tenant-header.js';
import {
  assertMeetOrganizer,
  credSourceFromEnv,
  DirCredSource,
  type DomainShare,
  describeCreds,
  EnvCredSource,
  MeetOrganizerNotAllowedError,
  NotConfiguredError,
  parseFolderAllowlist,
  parseMeetOrganizers,
  TenantResolver,
} from '../tenants.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const SA_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'example-project',
  private_key_id: 'k1',
  private_key: PEM,
  client_email: 'alpha-docs@example-project.iam.gserviceaccount.com',
  token_uri: 'https://oauth2.googleapis.com/token',
});

test('shared-drive-reader requires keyless identity, no subject, known profile and bounded roots', () => {
  const env: NodeJS.ProcessEnv = {
    GDRIVE__ALPHA__AUTH_PROFILE: 'shared-drive-reader',
    GDRIVE__ALPHA__DWD_GSA_EMAIL: 'reader@example-project.iam.gserviceaccount.com',
    GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'root',
  };
  const resolver = new TenantResolver(new EnvCredSource(env));
  assert.equal(describeCreds(resolver.credsFor('alpha')).authProfile, 'shared-drive-reader');
  for (const override of [
    { GDRIVE__ALPHA__AUTH_PROFILE: 'unknown' },
    { GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON },
    { GDRIVE__ALPHA__DWD_SUBJECT: 'casey@example.test' },
    { GDRIVE__ALPHA__DWD_GSA_EMAIL: '' },
    { GDRIVE__ALPHA__FOLDER_ALLOWLIST: '' },
  ]) {
    assert.equal(
      new TenantResolver(new EnvCredSource({ ...env, ...override })).hasCreds('alpha'),
      false,
    );
  }
  env.GDRIVE__ALPHA__DWD_SUBJECT = 'casey@example.test';
  assert.throws(
    () => resolver.credsFor('alpha'),
    /cannot impersonate/,
    'request-time rotation fails closed',
  );
});

test('parseMeetOrganizers: CSV, lower-cased, de-duplicated; junk refuses; exact allowlist match fails closed', () => {
  assert.deepEqual(
    parseMeetOrganizers(' Alex@Example.test, alex@example.test \nother@example.test;'),
    ['alex@example.test', 'other@example.test'],
  );
  assert.deepEqual(parseMeetOrganizers(''), []);
  assert.deepEqual(parseMeetOrganizers(undefined), []);
  assert.throws(() => parseMeetOrganizers('alex@example.test, not-an-email'), /MEET_ORGANIZERS/);
  const creds = {
    slug: 'alpha',
    authMode: 'keyless-dwd' as const,
    clientEmail: 'a@example-project.iam.gserviceaccount.com',
    privateKey: null,
    subject: null,
    folderAllowlist: ['fld'],
    defaultShare: null,
    meetOrganizers: ['alex@example.test'],
    meetOrganizersError: null,
  };
  assert.equal(assertMeetOrganizer(creds, ' Alex@Example.test '), 'alex@example.test');
  for (const raw of [
    'other@example.test',
    'alex@example.test.com',
    'not-alex@example.test',
    '',
    'alex',
  ]) {
    assert.throws(() => assertMeetOrganizer(creds, raw), MeetOrganizerNotAllowedError);
  }
  assert.throws(
    () => assertMeetOrganizer({ ...creds, meetOrganizers: [] }, 'alex@example.test'),
    /missing or empty/,
  );
  assert.throws(
    () =>
      assertMeetOrganizer(
        { ...creds, meetOrganizers: [], meetOrganizersError: 'bad' },
        'alex@example.test',
      ),
    /malformed/,
  );
  assert.match(
    new MeetOrganizerNotAllowedError('alpha', 'nope').message,
    /No Google call was made/,
  );
});

test('parseFolderAllowlist: CSV/whitespace, trimmed, de-duplicated, Drive URLs reduced to ids, junk refused', () => {
  assert.deepEqual(parseFolderAllowlist('fld-a, fld-b\nfld-a ;fld-c'), ['fld-a', 'fld-b', 'fld-c']);
  assert.deepEqual(
    parseFolderAllowlist(
      'https://drive.google.com/drive/folders/1AbC_dEf-9?usp=sharing, https://drive.google.com/drive/u/0/folders/2XyZ',
    ),
    ['1AbC_dEf-9', '2XyZ'],
  );
  assert.deepEqual(parseFolderAllowlist(''), []);
  assert.deepEqual(parseFolderAllowlist(undefined), []);
  assert.throws(() => parseFolderAllowlist('fld-a, ../etc'), /FOLDER_ALLOWLIST/);
  assert.throws(() => parseFolderAllowlist('fld a'), /FOLDER_ALLOWLIST/);
});

test('credentials come from the resolved slug only; two modes; unconfigured tenants fail closed naming the secret', () => {
  const r = new TenantResolver(
    new EnvCredSource({
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__BETA__DWD_GSA_EMAIL: 'beta-docs@example-project.iam.gserviceaccount.com',
      GDRIVE__BETA__DWD_SUBJECT: ' Docs.Bot@beta.example.test\n',
      GDRIVE__BETA__FOLDER_ALLOWLIST: 'fld-beta-root,fld-beta-archive',
      GDRIVE__GAMMA__DWD_GSA_EMAIL: 'gamma@example-project.iam.gserviceaccount.com',
      GDRIVE__DELTA__FOLDER_ALLOWLIST: 'fld-delta',
    } as NodeJS.ProcessEnv),
  );
  const a = r.credsFor('alpha');
  assert.equal(a.slug, 'alpha');
  assert.equal(a.authMode, 'service-account-key');
  assert.equal(a.clientEmail, 'alpha-docs@example-project.iam.gserviceaccount.com');
  assert.equal(a.privateKey, PEM);
  assert.equal(a.subject, null);
  assert.deepEqual(a.folderAllowlist, ['fld-alpha-root']);
  const b = r.credsFor('beta');
  assert.equal(b.authMode, 'keyless-dwd');
  assert.equal(b.clientEmail, 'beta-docs@example-project.iam.gserviceaccount.com');
  assert.equal(b.privateKey, null);
  assert.equal(b.subject, 'docs.bot@beta.example.test', 'subject lower-cased and trimmed');
  assert.deepEqual(b.folderAllowlist, ['fld-beta-root', 'fld-beta-archive']);
  assert.notEqual(a.clientEmail, b.clientEmail);
  // gamma has an identity but no folder allowlist: fail closed (an unbounded tenant is not configured).
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--gdrive--gamma--FOLDER_ALLOWLIST/.test((e as Error).message),
  );
  // delta has folders but no identity.
  assert.throws(
    () => r.credsFor('delta'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--gdrive--delta--SERVICE_ACCOUNT_JSON/.test((e as Error).message) &&
      /DWD_GSA_EMAIL/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('epsilon'), NotConfiguredError);
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('a malformed SERVICE_ACCOUNT_JSON or DWD_GSA_EMAIL fails closed naming the secret; both set -> the key wins and the status says so', () => {
  const bad = new TenantResolver(
    new EnvCredSource({
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: '{not json',
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-a',
    } as NodeJS.ProcessEnv),
  );
  assert.throws(
    () => bad.credsFor('alpha'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--gdrive--alpha--SERVICE_ACCOUNT_JSON/.test((e as Error).message),
  );
  const noKey = new TenantResolver(
    new EnvCredSource({
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'x@y.iam.gserviceaccount.com',
      }),
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-a',
    } as NodeJS.ProcessEnv),
  );
  assert.throws(() => noKey.credsFor('alpha'), /SERVICE_ACCOUNT_JSON/);
  const badEmail = new TenantResolver(
    new EnvCredSource({
      GDRIVE__ALPHA__DWD_GSA_EMAIL: 'not an email',
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-a',
    } as NodeJS.ProcessEnv),
  );
  assert.throws(() => badEmail.credsFor('alpha'), /int--gdrive--alpha--DWD_GSA_EMAIL/);
  const both = new TenantResolver(
    new EnvCredSource({
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__DWD_GSA_EMAIL: 'other@example-project.iam.gserviceaccount.com',
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-a',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(both.credsFor('alpha').authMode, 'service-account-key');
  assert.equal(
    both.credsFor('alpha').clientEmail,
    'alpha-docs@example-project.iam.gserviceaccount.com',
  );
});

test('describeCreds is the only thing a tool may print: no private key, no key id, folder count and mode only', () => {
  const r = new TenantResolver(
    new EnvCredSource({
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__DWD_SUBJECT: 'bot@alpha.example.test',
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-a,fld-b',
    } as NodeJS.ProcessEnv),
  );
  const d = describeCreds(r.credsFor('alpha'));
  assert.deepEqual(d, {
    tenant: 'alpha',
    authMode: 'service-account-key',
    serviceAccount: 'alpha-docs@example-project.iam.gserviceaccount.com',
    subject: 'bot@alpha.example.test',
    folderCount: 2,
    folders: ['fld-a', 'fld-b'],
    meetOrganizers: [],
  });
  const s = JSON.stringify(d);
  assert.equal(s.includes('PRIVATE KEY'), false);
  assert.equal(s.includes('k1'), false);
});

test('credentials are read from the mounted directory at request time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gdrive-creds-'));
  try {
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    writeFileSync(
      join(dir, 'alpha__DWD_GSA_EMAIL'),
      'alpha-docs@example-project.iam.gserviceaccount.com\n',
    );
    assert.equal(r.hasCreds('alpha'), false, 'allowlist still missing');
    assert.throws(
      () => r.credsFor('alpha'),
      (e: unknown) =>
        e instanceof NotConfiguredError &&
        /int--gdrive--alpha--FOLDER_ALLOWLIST/.test((e as Error).message),
    );
    writeFileSync(join(dir, 'alpha__FOLDER_ALLOWLIST'), 'fld-alpha-root\n');
    assert.deepEqual(r.credsFor('alpha'), {
      slug: 'alpha',
      authMode: 'keyless-dwd',
      clientEmail: 'alpha-docs@example-project.iam.gserviceaccount.com',
      privateKey: null,
      subject: null,
      folderAllowlist: ['fld-alpha-root'],
      defaultShare: null,
      meetOrganizers: [],
      meetOrganizersError: null,
    });
    writeFileSync(join(dir, 'alpha__DWD_SUBJECT'), 'docs@alpha.example.test');
    assert.equal(
      r.credsFor('alpha').subject,
      'docs@alpha.example.test',
      'optional subject read at request time',
    );
    writeFileSync(join(dir, 'alpha__DEFAULT_SHARE_DOMAIN'), 'example.com\n');
    assert.deepEqual(
      r.credsFor('alpha').defaultShare,
      { type: 'domain', domain: 'example.com', role: 'writer' },
      'share domain read at request time',
    );
    writeFileSync(join(dir, 'alpha__DEFAULT_SHARE_ROLE'), 'commenter');
    assert.equal(r.credsFor('alpha').defaultShare?.role, 'commenter');
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'DWD_GSA_EMAIL'), null);
    assert.equal(d.get('alpha', '../alpha__DWD_GSA_EMAIL'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'DWD_GSA_EMAIL'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const th = new TenantHeader();
  assert.deepEqual(th.resolve({ 'x-axle-tenant': 'canary' }), { slug: 'canary', persona: null });
  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(th.resolve({ 'x-axle-tenant': ['a', 'b'] }), null);
  assert.equal(th.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'canary' }), null);
});

test('tenant header with a gateway public key refuses unsigned, forged, stale, or mismatched signatures', () => {
  const { privateKey: pk, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const mk = (tenant: string, rid: string, ts: number, key = pk) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), key).toString('base64url')}`;
  assert.equal(th.verifying, true);
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    { slug: 'canary', persona: null },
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

test('default share: unset is a no-op; invalid domain or role fails closed; tenant domain replaces the server fallback; a domain outside internalDomains fails closed', () => {
  const base = {
    GDRIVE__ALPHA__DWD_GSA_EMAIL: 'alpha-docs@example-project.iam.gserviceaccount.com',
    GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-a',
    GDRIVE__BETA__DWD_GSA_EMAIL: 'beta-docs@example-project.iam.gserviceaccount.com',
    GDRIVE__BETA__FOLDER_ALLOWLIST: 'fld-b',
  } as NodeJS.ProcessEnv;
  const fallback: DomainShare = { type: 'domain', domain: 'example.com', role: 'commenter' };
  assert.equal(
    new TenantResolver(new EnvCredSource(base)).credsFor('alpha').defaultShare,
    null,
    'unset tenant and no fallback: no share',
  );
  assert.deepEqual(
    new TenantResolver(new EnvCredSource(base), fallback).credsFor('alpha').defaultShare,
    fallback,
    'server fallback when the tenant domain is unset',
  );

  const tenantDomain = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'Example.COM',
    } as NodeJS.ProcessEnv),
    fallback,
  );
  assert.deepEqual(
    tenantDomain.credsFor('alpha').defaultShare,
    { type: 'domain', domain: 'example.com', role: 'writer' },
    'tenant domain wins, and an unset tenant role is writer rather than the fallback role',
  );
  assert.deepEqual(
    tenantDomain.credsFor('beta').defaultShare,
    fallback,
    "beta is untouched by alpha's domain",
  );

  const isolated = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'example.com',
      GDRIVE__ALPHA__DEFAULT_SHARE_ROLE: 'writer',
      GDRIVE__BETA__DEFAULT_SHARE_DOMAIN: 'beta.example.test',
      GDRIVE__BETA__DEFAULT_SHARE_ROLE: 'reader',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(isolated.credsFor('alpha').defaultShare?.domain, 'example.com');
  assert.equal(isolated.credsFor('beta').defaultShare?.domain, 'beta.example.test');
  assert.equal(isolated.credsFor('beta').defaultShare?.role, 'reader');
  assert.notEqual(
    isolated.credsFor('alpha').defaultShare?.domain,
    isolated.credsFor('beta').defaultShare?.domain,
  );
  const printed = JSON.stringify(describeCreds(isolated.credsFor('alpha')));
  assert.match(printed, /example\.com/);
  assert.equal(printed.includes('PRIVATE'), false);

  const badDomain = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'not a domain',
    } as NodeJS.ProcessEnv),
  );
  assert.throws(
    () => badDomain.credsFor('alpha'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--gdrive--alpha--DEFAULT_SHARE_DOMAIN/.test((e as Error).message),
  );
  assert.equal(badDomain.hasCreds('alpha'), false);
  assert.equal(badDomain.hasCreds('beta'), true, "alpha's bad domain does not unconfigure beta");
  for (const domain of [
    'user@example.com',
    'https://example.com',
    'example',
    '*.example.com',
    'example.com/path',
  ]) {
    const r = new TenantResolver(
      new EnvCredSource({
        ...base,
        GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: domain,
      } as NodeJS.ProcessEnv),
    );
    assert.throws(() => r.credsFor('alpha'), NotConfiguredError, domain);
  }
  const badRole = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'example.com',
      GDRIVE__ALPHA__DEFAULT_SHARE_ROLE: 'owner',
    } as NodeJS.ProcessEnv),
  );
  assert.throws(
    () => badRole.credsFor('alpha'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--gdrive--alpha--DEFAULT_SHARE_ROLE/.test((e as Error).message) &&
      /reader, commenter or writer/.test((e as Error).message),
  );
  const roleOnly = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_ROLE: 'reader',
    } as NodeJS.ProcessEnv),
    fallback,
  );
  assert.throws(
    () => roleOnly.credsFor('alpha'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /DEFAULT_SHARE_DOMAIN is missing/.test((e as Error).message),
    'a role without a domain fails closed instead of using the fallback',
  );

  const internal = (slug: string) => (slug === 'alpha' ? ['example.com'] : ['beta.example.test']);
  const guarded = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'evil.example',
    } as NodeJS.ProcessEnv),
    null,
    internal,
  );
  assert.throws(
    () => guarded.credsFor('alpha'),
    (e: unknown) =>
      e instanceof NotConfiguredError && /internal domains/.test((e as Error).message),
  );
  const allowed = new TenantResolver(
    new EnvCredSource({
      ...base,
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'docs.example.com',
    } as NodeJS.ProcessEnv),
    null,
    internal,
  );
  assert.equal(
    allowed.credsFor('alpha').defaultShare?.domain,
    'docs.example.com',
    'a subdomain of an internal domain is internal',
  );

  assert.equal(loadDefaultShare({}), null);
  assert.deepEqual(loadDefaultShare({ GDRIVE_DEFAULT_SHARE_DOMAIN: 'Example.COM' }), {
    type: 'domain',
    domain: 'example.com',
    role: 'writer',
  });
  assert.deepEqual(
    loadGdrivePolicy({
      GDRIVE_DEFAULT_SHARE_DOMAIN: 'share.example.test',
      GDRIVE_DEFAULT_SHARE_ROLE: 'Commenter',
    }).defaultShare,
    { type: 'domain', domain: 'share.example.test', role: 'commenter' },
  );
  assert.throws(
    () => loadDefaultShare({ GDRIVE_DEFAULT_SHARE_DOMAIN: 'not a domain' }),
    /GDRIVE_DEFAULT_SHARE_DOMAIN/,
  );
  assert.throws(
    () => loadDefaultShare({ GDRIVE_DEFAULT_SHARE_ROLE: 'owner' }),
    /GDRIVE_DEFAULT_SHARE_ROLE/,
  );
  assert.throws(
    () => loadDefaultShare({ GDRIVE_DEFAULT_SHARE_ROLE: 'reader' }),
    /GDRIVE_DEFAULT_SHARE_DOMAIN is empty/,
  );
});

test("tenant header accepts the gateway's v2 persona signature (gdrive-<persona> clients) and refuses mismatches", () => {
  const { privateKey: pk, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const v1 = (tenant: string, rid: string, ts: number) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const v2 = (tenant: string, persona: string, rid: string, ts: number) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const base = { 'x-axle-tenant': 'brightwire', 'x-axle-request-id': 'r1' };
  assert.deepEqual(
    th.resolve({
      ...base,
      'x-axle-persona': 'santiago-sales',
      'x-axle-tenant-signature': v2('brightwire', 'santiago-sales', 'r1', now),
    }),
    { slug: 'brightwire', persona: 'santiago-sales' },
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'main',
      'x-axle-tenant-signature': v2('brightwire', 'santiago-sales', 'r1', now),
    }),
    null,
    'persona swapped',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'main',
      'x-axle-tenant-signature': v1('brightwire', 'r1', now),
    }),
    null,
    'persona with v1',
  );
  assert.equal(
    th.resolve({ ...base, 'x-axle-tenant-signature': v2('brightwire', 'main', 'r1', now) }),
    null,
    'v2 without persona header',
  );
  assert.equal(
    th.resolve({
      ...base,
      'x-axle-persona': 'Bad Persona',
      'x-axle-tenant-signature': v2('brightwire', 'Bad Persona', 'r1', now),
    }),
    null,
    'bad persona id',
  );
});
