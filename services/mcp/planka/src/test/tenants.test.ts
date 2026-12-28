import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server.js';
import { TenantHeader } from '../tenant-header.js';
import {
  humanPlankaKeyId,
  loadTenantCreds,
  loadTenantCredsFromDir,
  TenantResolver,
} from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

test('credentials come from the resolved slug only; unconfigured tenants fail closed', () => {
  const env = {
    PLANKA_URL_TEMPLATE: 'http://planka.spoke-{slug}.svc.cluster.local:1337/api/',
    PLANKA__ALPHA__KEY: 'key-alpha',
    PLANKA__BETA__URL: 'https://beta.example.test/api',
    PLANKA__BETA__KEY: 'key-beta',
  } as unknown as NodeJS.ProcessEnv;
  const r = new TenantResolver(loadTenantCreds(env, ['alpha', 'beta', 'gamma']));
  assert.equal(r.credsFor('alpha').apiUrl, 'http://planka.spoke-alpha.svc.cluster.local:1337/api');
  assert.equal(r.credsFor('alpha').apiKey, 'key-alpha');
  assert.equal(r.credsFor('beta').apiUrl, 'https://beta.example.test/api');
  assert.notEqual(r.credsFor('alpha').apiKey, r.credsFor('beta').apiKey);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(() => r.credsFor('gamma'), /Planka not configured for tenant 'gamma'/);
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
});

test('credentials load from a mounted directory of <slug>__KEY files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'alpha__API_KEY'), 'key-alpha\n');
  writeFileSync(join(dir, 'beta__API_KEY'), 'key-beta');
  writeFileSync(join(dir, 'beta__URL'), 'https://beta.example.test/api/');
  writeFileSync(join(dir, '..data'), 'ignored');
  writeFileSync(join(dir, 'Bad Slug__API_KEY'), 'ignored');
  const m = loadTenantCredsFromDir(dir, 'http://planka.spoke-{slug}.svc:1337/api');
  assert.equal(m.size, 2);
  assert.equal(m.get('alpha')?.apiUrl, 'http://planka.spoke-alpha.svc:1337/api');
  assert.equal(m.get('alpha')?.apiKey, 'key-alpha');
  assert.equal(m.get('beta')?.apiUrl, 'https://beta.example.test/api');
  assert.equal(loadTenantCredsFromDir('/nonexistent/dir', 'x').size, 0);
});

test('mounted keys honor fleet URL overrides without crossing tenant routes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'hub__MAIN_API_KEY'), 'hub-main-key');
  writeFileSync(join(dir, 'alpha__MAIN_API_KEY'), 'alpha-main-key');
  const env = { PLANKA__HUB__URL: 'http://planka.hub.svc:1337/api/' };
  const resolve = () =>
    new TenantResolver(loadTenantCredsFromDir(dir, 'http://planka.spoke-{slug}.svc:1337/api', env));
  assert.equal(resolve().credsFor('hub', 'main').apiUrl, 'http://planka.hub.svc:1337/api');
  assert.equal(
    resolve().credsFor('alpha', 'main').apiUrl,
    'http://planka.spoke-alpha.svc:1337/api',
  );
  assert.equal(resolve().credsFor('alpha', 'main').apiKey, 'alpha-main-key');
  writeFileSync(join(dir, 'hub__URL'), 'http://explicit-hub.test/api/');
  assert.equal(resolve().credsFor('hub', 'main').apiUrl, 'http://explicit-hub.test/api');
});

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const th = new TenantHeader();
  assert.deepEqual(th.resolve({ 'x-axle-tenant': 'canary' }), {
    slug: 'canary',
    persona: null,
    actorKind: 'autonomous',
    human: null,
    directHuman: false,
    requestId: null,
  });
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
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    {
      slug: 'canary',
      persona: null,
      actorKind: 'autonomous',
      human: null,
      directHuman: false,
      requestId: 'r1',
    },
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

// ---- Per-persona keys (plan C13): <slug>__<PERSONA>_API_KEY files select the persona's own key; fail closed.

test('persona keys load from <slug>__<PERSONA>_API_KEY files and credsFor(slug, persona) never falls back to the tenant key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'alpha__API_KEY'), 'key-alpha');
  writeFileSync(join(dir, 'alpha__SOPHIA_MARKETING_API_KEY'), 'key-sophia\n');
  writeFileSync(join(dir, 'alpha__CODING_AGENT_API_KEY'), 'key-coder');
  writeFileSync(join(dir, 'beta__API_KEY'), 'key-beta');
  const r = new TenantResolver(
    loadTenantCredsFromDir(dir, 'http://planka.spoke-{slug}.svc:1337/api'),
  );
  assert.equal(r.credsFor('alpha').apiKey, 'key-alpha');
  assert.equal(r.credsFor('alpha').persona, null);
  const sophia = r.credsFor('alpha', 'sophia-marketing');
  assert.equal(sophia.apiKey, 'key-sophia');
  assert.equal(sophia.persona, 'sophia-marketing');
  assert.equal(sophia.slug, 'alpha');
  assert.equal(sophia.apiUrl, r.credsFor('alpha').apiUrl);
  assert.equal(r.credsFor('alpha', 'coding-agent').apiKey, 'key-coder');
  assert.throws(
    () => r.credsFor('alpha', 'mallory'),
    /Planka key for persona 'mallory' of tenant 'alpha' not configured/,
  );
  assert.throws(
    () => r.credsFor('beta', 'sophia-marketing'),
    /persona 'sophia-marketing' of tenant 'beta'/,
  );
  assert.equal(r.hasPersona('alpha', 'sophia-marketing'), true);
  assert.equal(r.hasPersona('beta', 'sophia-marketing'), false);
  assert.deepEqual(r.personasOf('alpha').sort(), ['CODING_AGENT', 'SOPHIA_MARKETING']);
});

test('persona key files with digits in the persona id load (ops-1720 -> OPS_1720_API_KEY)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'delta__API_KEY'), 'key-tenant');
  writeFileSync(join(dir, 'delta__OPS_1720_API_KEY'), 'key-proto');
  writeFileSync(join(dir, 'delta__lowercase_api_key'), 'ignored');
  const r = new TenantResolver(
    loadTenantCredsFromDir(dir, 'http://planka.spoke-{slug}.svc:1337/api'),
  );
  assert.equal(r.credsFor('delta', 'ops-1720').apiKey, 'key-proto');
  assert.equal(r.credsFor('delta').apiKey, 'key-tenant');
  assert.deepEqual(r.personasOf('delta'), ['OPS_1720']);
});

test('persona keys from env: PLANKA__<SLUG>__PERSONA__<PERSONA>__KEY', () => {
  const env = {
    PLANKA_URL_TEMPLATE: 'http://planka.spoke-{slug}.svc:1337/api',
    PLANKA__ALPHA__KEY: 'key-alpha',
    PLANKA__ALPHA__PERSONA__SOPHIA_MARKETING__KEY: 'key-sophia',
  } as unknown as NodeJS.ProcessEnv;
  const r = new TenantResolver(loadTenantCreds(env, ['alpha']));
  assert.equal(r.credsFor('alpha', 'sophia-marketing').apiKey, 'key-sophia');
  assert.throws(() => r.credsFor('alpha', 'other'));
});

test('tenant header v2: persona is accepted only with a v2 signature over tenant+persona; v1 without persona still passes; v1 with a persona header is refused', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const v1 = (tenant: string, rid: string, ts: number) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const v2 = (tenant: string, persona: string, rid: string, ts: number) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v1('canary', 'r1', now),
    }),
    {
      slug: 'canary',
      persona: null,
      actorKind: 'autonomous',
      human: null,
      directHuman: false,
      requestId: 'r1',
    },
  );
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-persona': 'sophia-marketing',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v2('canary', 'sophia-marketing', 'r1', now),
    }),
    {
      slug: 'canary',
      persona: 'sophia-marketing',
      actorKind: 'autonomous',
      human: null,
      directHuman: false,
      requestId: 'r1',
    },
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-persona': 'sophia-marketing',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v1('canary', 'r1', now),
    }),
    null,
    'persona header with a v1 signature is unsigned persona -> refused',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-persona': 'mallory',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v2('canary', 'sophia-marketing', 'r1', now),
    }),
    null,
    'persona swapped',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v2('canary', 'sophia-marketing', 'r1', now),
    }),
    null,
    'v2 without the persona header',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-persona': 'Bad Persona',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v2('canary', 'Bad Persona', 'r1', now),
    }),
    null,
    'malformed persona',
  );
  const open = new TenantHeader();
  assert.deepEqual(
    open.resolve({ 'x-axle-tenant': 'canary', 'x-axle-persona': 'sophia-marketing' }),
    {
      slug: 'canary',
      persona: 'sophia-marketing',
      actorKind: 'autonomous',
      human: null,
      directHuman: false,
      requestId: null,
    },
  );
  assert.deepEqual(open.resolve({ 'x-axle-tenant': 'canary' }), {
    slug: 'canary',
    persona: null,
    actorKind: 'autonomous',
    human: null,
    directHuman: false,
    requestId: null,
  });
  assert.equal(open.resolve({ 'x-axle-tenant': 'canary', 'x-axle-persona': 'Bad Persona' }), null);
});

test('human keys load from HUMAN_*_API_KEY and never fall back to the tenant key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-human-'));
  const id = humanPlankaKeyId('casey@example.test');
  assert.equal(id, 'HUMAN_CASEY_D4CCFA84');
  writeFileSync(join(dir, 'hub__API_KEY'), 'key-tenant');
  writeFileSync(join(dir, `hub__${id}_API_KEY`), 'key-casey');
  writeFileSync(join(dir, 'hub__SOPHIA_MARKETING_API_KEY'), 'key-sophia');
  const r = new TenantResolver(loadTenantCredsFromDir(dir, 'http://planka.hub.svc:1337/api'));
  assert.equal(r.credsFor('hub').apiKey, 'key-tenant');
  assert.equal(r.credsForHuman('hub', 'Casey@Example.test').apiKey, 'key-casey');
  assert.deepEqual(r.personasOf('hub'), ['SOPHIA_MARKETING']);
  assert.throws(
    () => r.credsForHuman('hub', 'other@example.test'),
    /not configured; nothing was modified/,
  );
  writeFileSync(join(dir, `hub__${humanPlankaKeyId('copy@example.test')}_API_KEY`), 'key-tenant');
  const copied = new TenantResolver(loadTenantCredsFromDir(dir, 'http://planka.hub.svc:1337/api'));
  assert.throws(
    () => copied.credsForHuman('hub', 'copy@example.test'),
    /hub tenant key; nothing was modified/,
  );
});

test('a human header is accepted only with an h1 signature and never together with a persona', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const v1 = `v1.${now}.${sign(null, Buffer.from(`hub\nr1\n${now}`), privateKey).toString('base64url')}`;
  const h1 = `h1.${now}.${sign(null, Buffer.from(`hub\nsub-casey\ncasey@example.test\nr1\n${now}`), privateKey).toString('base64url')}`;
  const headers = {
    'x-axle-tenant': 'hub',
    'x-axle-request-id': 'r1',
    'x-axle-tenant-signature': v1,
    'x-axle-human-subject': 'sub-casey',
    'x-axle-human-email': 'casey@example.test',
    'x-axle-human-signature': h1,
  };
  assert.deepEqual(th.resolve(headers), {
    slug: 'hub',
    persona: null,
    actorKind: 'human',
    human: { subject: 'sub-casey', email: 'casey@example.test', groups: [], turnId: null },
    directHuman: true,
    requestId: 'r1',
  });
  assert.equal(th.resolve({ ...headers, 'x-axle-human-signature': 'h1.1.bad' }), null);
  assert.equal(
    th.resolve({ ...headers, 'x-axle-human-email': 'other@example.test' }),
    null,
    'email swapped under the same signature',
  );
  assert.equal(
    th.resolve({ ...headers, 'x-axle-persona': 'sophia-marketing' }),
    null,
    'persona and human together under h1',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': v1,
      'x-axle-human-subject': 'sub-casey',
    }),
    null,
    'partial human header',
  );
});

// ---- A tenant with persona keys and no tenant key (fresh Azure install, EC 2026-10-30: tenantsConfigured 0).

test('a tenant with persona keys but no tenant key is configured for persona calls and fails closed without a persona', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'alpha__MAIN_API_KEY'), 'key-main\n');
  writeFileSync(join(dir, 'alpha__CODING_AGENT_API_KEY'), 'key-coder');
  writeFileSync(join(dir, 'beta__URL'), 'https://beta.example.test/api');
  const m = loadTenantCredsFromDir(dir, 'http://planka.spoke-{slug}.svc:1337/api');
  assert.equal(m.size, 1, 'beta has a URL and no key: not configured');
  const r = new TenantResolver(m);
  assert.equal(r.hasCreds('alpha'), true);
  assert.equal(r.apiUrlOf('alpha'), 'http://planka.spoke-alpha.svc:1337/api');
  assert.equal(r.apiUrlOf('beta'), null);
  const main = r.credsFor('alpha', 'main');
  assert.equal(main.apiKey, 'key-main');
  assert.equal(main.persona, 'main');
  assert.throws(() => r.credsFor('alpha'), /Planka tenant key for 'alpha' is not configured/);
  assert.throws(
    () => r.credsFor('alpha', 'sophia-marketing'),
    /Planka key for persona 'sophia-marketing' of tenant 'alpha' not configured/,
  );
  assert.throws(() => r.credsFor('beta', 'main'), /Planka not configured for tenant 'beta'/);
});

test('a human key written after startup is read from the mounted file without a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'hub__API_KEY'), 'tenant-key\n');
  const r = new TenantResolver(loadTenantCredsFromDir(dir, 'http://planka.hub:1337/api'), dir);
  assert.equal(r.hasHuman('hub', 'casey@example.test'), false);
  assert.throws(() => r.credsForHuman('hub', 'casey@example.test'), /not configured/);
  const id = humanPlankaKeyId('casey@example.test');
  writeFileSync(join(dir, `hub__${id}_API_KEY`), 'human-key\n');
  assert.equal(r.hasHuman('hub', 'casey@example.test'), true);
  const human = r.credsForHuman('hub', 'casey@example.test');
  assert.equal(human.apiKey, 'human-key');
  assert.notEqual(human.apiKey, 'tenant-key');
});

test('env persona keys alone configure a tenant; the tenant key stays required for persona-less calls', () => {
  const env = {
    PLANKA_URL_TEMPLATE: 'http://planka.spoke-{slug}.svc:1337/api',
    PLANKA__ALPHA__PERSONA__MAIN__KEY: 'key-main',
  } as unknown as NodeJS.ProcessEnv;
  const r = new TenantResolver(loadTenantCreds(env, ['alpha', 'gamma']));
  assert.equal(r.hasTenantKey('alpha'), false);
  assert.equal(r.hasTenantKey('gamma'), false);
  assert.equal(r.credsFor('alpha', 'main').apiKey, 'key-main');
  assert.throws(() => r.credsFor('alpha'), /tenant key for 'alpha' is not configured/);
  assert.equal(r.hasCreds('gamma'), false);
});

test('hasTenantKey tracks mounted <slug>__API_KEY files live across write, rotation, and removal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-tenant-key-'));
  try {
    writeFileSync(join(dir, 'hub__MAIN_API_KEY'), 'main-key\n');
    const r = new TenantResolver(
      loadTenantCredsFromDir(dir, 'http://planka.{slug}:1337/api'),
      dir,
      'http://planka.{slug}:1337/api',
    );
    assert.equal(r.hasCreds('hub'), true);
    assert.equal(r.hasTenantKey('hub'), false);
    assert.equal(r.hasTenantKey('missing'), false);

    writeFileSync(join(dir, 'hub__API_KEY'), 'tenant-key-1\n');
    assert.equal(r.hasTenantKey('hub'), true);
    assert.equal(r.credsFor('hub').apiKey, 'tenant-key-1');

    writeFileSync(join(dir, 'hub__API_KEY'), 'tenant-key-2\n');
    assert.equal(r.hasTenantKey('hub'), true);
    assert.equal(r.credsFor('hub').apiKey, 'tenant-key-2');

    rmSync(join(dir, 'hub__API_KEY'));
    assert.equal(r.hasTenantKey('hub'), false);
    assert.equal(r.hasCreds('hub'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- h2 actor / human signatures alongside v2 persona (Phase 5A)

test('tenant header h2: supports v2 persona + h2 human and v1/v2 + h2 autonomous, failing closed on tampering or stray headers', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const v1 = (tenant: string, rid: string, ts = now) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const v2 = (tenant: string, persona: string, rid: string, ts = now) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const h2Human = (
    tenant: string,
    subject: string,
    email: string,
    groupsCsv: string,
    turnId: string,
    rid: string,
    ts = now,
    key = privateKey,
  ) =>
    `h2.${ts}.${sign(null, Buffer.from(`${tenant}\nhuman\n${subject}\n${email}\n${groupsCsv}\n${turnId}\n${rid}\n${ts}`), key).toString('base64url')}`;
  const h2Auto = (tenant: string, rid: string, ts = now, key = privateKey) =>
    `h2.${ts}.${sign(null, Buffer.from(`${tenant}\nautonomous\n\n\n\n\n${rid}\n${ts}`), key).toString('base64url')}`;

  const humanHeaders = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'sophia-marketing',
    'x-axle-request-id': 'req-1',
    'x-axle-tenant-signature': v2('alpha', 'sophia-marketing', 'req-1'),
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-alice',
    'x-axle-human-email': 'Alice@Example.Test',
    'x-axle-human-groups': 'engineering,ops team',
    'x-axle-turn-id': 'turn-42',
    'x-axle-human-signature': h2Human(
      'alpha',
      'sub-alice',
      'alice@example.test',
      'engineering,ops team',
      'turn-42',
      'req-1',
    ),
  };
  assert.deepEqual(th.resolve(humanHeaders), {
    slug: 'alpha',
    persona: 'sophia-marketing',
    actorKind: 'human',
    human: {
      subject: 'sub-alice',
      email: 'alice@example.test',
      groups: ['engineering', 'ops team'],
      turnId: 'turn-42',
    },
    directHuman: false,
    requestId: 'req-1',
  });

  // x-axle-human-turn-id takes precedence over x-axle-turn-id when present
  const splitTurnHeaders = {
    ...humanHeaders,
    'x-axle-turn-id': 'run-outer',
    'x-axle-human-turn-id': 'signed-turn-99',
    'x-axle-human-signature': h2Human(
      'alpha',
      'sub-alice',
      'alice@example.test',
      'engineering,ops team',
      'signed-turn-99',
      'req-1',
    ),
  };
  assert.equal(th.resolve(splitTurnHeaders)?.human?.turnId, 'signed-turn-99');

  // Empty x-axle-human-turn-id is rejected on h2 human (parity with mcp-github)
  assert.equal(
    th.resolve({
      ...humanHeaders,
      'x-axle-human-turn-id': '',
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-alice',
        'alice@example.test',
        'engineering,ops team',
        '',
        'req-1',
      ),
    }),
    null,
    'empty x-axle-human-turn-id rejected on h2 human',
  );

  // h2 autonomous with v2 persona and v1 tenant
  const autoHeaders = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'sophia-marketing',
    'x-axle-request-id': 'req-2',
    'x-axle-tenant-signature': v2('alpha', 'sophia-marketing', 'req-2'),
    'x-axle-actor-kind': 'autonomous',
    'x-axle-human-signature': h2Auto('alpha', 'req-2'),
  };
  assert.deepEqual(th.resolve(autoHeaders), {
    slug: 'alpha',
    persona: 'sophia-marketing',
    actorKind: 'autonomous',
    human: null,
    directHuman: false,
    requestId: 'req-2',
  });
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-3',
      'x-axle-tenant-signature': v1('alpha', 'req-3'),
      'x-axle-actor-kind': 'autonomous',
      'x-axle-human-signature': h2Auto('alpha', 'req-3'),
    }),
    {
      slug: 'alpha',
      persona: null,
      actorKind: 'autonomous',
      human: null,
      directHuman: false,
      requestId: 'req-3',
    },
  );

  // a3 passthrough + h2 autonomous: x-axle-turn-id allowed when x-axle-actor-signature is present
  assert.deepEqual(
    th.resolve({
      ...autoHeaders,
      'x-axle-turn-id': 'run-a3-7',
      'x-axle-actor-signature': `a3.${now}.stub`,
    }),
    {
      slug: 'alpha',
      persona: 'sophia-marketing',
      actorKind: 'autonomous',
      human: null,
      directHuman: false,
      requestId: 'req-2',
    },
    'a3 passthrough x-axle-turn-id allowed alongside x-axle-actor-signature on h2 autonomous',
  );
  assert.equal(
    th.resolve({
      ...autoHeaders,
      'x-axle-turn-id': 'run-a3-7',
      'x-axle-actor-signature': `a3.${now}.stub`,
      'x-axle-human-turn-id': 'stray-human-turn',
    }),
    null,
    'x-axle-human-turn-id still rejected on h2 autonomous even when x-axle-actor-signature is present',
  );

  // Fail-closed rejections
  assert.equal(
    th.resolve({ ...humanHeaders, 'x-axle-human-groups': 'engineering,admins' }),
    null,
    'tampered groups',
  );
  assert.equal(
    th.resolve({
      ...humanHeaders,
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-alice',
        'alice@example.test',
        'engineering,ops team',
        'turn-42',
        'req-1',
        now - 600_000,
      ),
    }),
    null,
    'expired h2',
  );
  assert.equal(
    th.resolve({
      ...humanHeaders,
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-alice',
        'alice@example.test',
        'engineering,ops team',
        'turn-42',
        'req-1',
        now,
        otherKey,
      ),
    }),
    null,
    'wrong signing key',
  );
  assert.equal(
    th.resolve({ ...autoHeaders, 'x-axle-turn-id': 'stray-turn' }),
    null,
    'stray x-axle-turn-id on autonomous without x-axle-actor-signature',
  );
  assert.equal(
    th.resolve({ ...autoHeaders, 'x-axle-human-turn-id': 'stray-human-turn' }),
    null,
    'stray x-axle-human-turn-id on autonomous',
  );
  assert.equal(
    th.resolve({ ...autoHeaders, 'x-axle-human-subject': 'sub-alice' }),
    null,
    'stray human subject on autonomous',
  );
  const tooManyGroups = Array.from({ length: 65 }, (_, i) => `g${i}`).join(',');
  assert.equal(
    th.resolve({
      ...humanHeaders,
      'x-axle-human-groups': tooManyGroups,
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-alice',
        'alice@example.test',
        tooManyGroups,
        'turn-42',
        'req-1',
      ),
    }),
    null,
    'more than 64 groups rejected',
  );
});

test('HTTP h2 end-to-end: v2 persona uses persona key, specialist seat stays restricted under h2 human, h1 direct human uses credsForHuman, v1+h2 human uses tenant key, and mutations emit h2 audit fields', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'planka-h2-http-'));
  const fake = await new FakePlanka([
    'key-tenant',
    'key-sophia',
    'key-seat-marketing',
    'key-casey-human',
  ]).start();
  fake.fixture.me = { item: { id: 'u-seat' } };
  fake.fixture.boards.b1.included.boardMemberships = [
    { boardId: 'b1', userId: 'u-seat', role: 'editor' },
  ];

  const caseyKeyId = humanPlankaKeyId('casey@example.test');
  writeFileSync(join(dir, 'alpha__API_KEY'), 'key-tenant');
  writeFileSync(join(dir, 'alpha__URL'), fake.apiUrl);
  writeFileSync(join(dir, 'alpha__SOPHIA_MARKETING_API_KEY'), 'key-sophia');
  writeFileSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'), 'key-seat-marketing');
  writeFileSync(join(dir, `alpha__${caseyKeyId}_API_KEY`), 'key-casey-human');

  const { app } = createApp({
    MCP_TENANT_CREDS_DIR: dir,
    PLANKA_URL_TEMPLATE: 'http://unused-{slug}/api',
    AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    MCP_PLANKA_ALLOW_WRITES: 'true',
  } as NodeJS.ProcessEnv);

  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  const now = Date.now();
  const signV1 = (rid: string) =>
    `v1.${now}.${sign(null, Buffer.from(`alpha\n${rid}\n${now}`), privateKey).toString('base64url')}`;
  const signV2 = (persona: string, rid: string) =>
    `v2.${now}.${sign(null, Buffer.from(`alpha\n${persona}\n${rid}\n${now}`), privateKey).toString('base64url')}`;
  const signH1 = (sub: string, email: string, rid: string) =>
    `h1.${now}.${sign(null, Buffer.from(`alpha\n${sub}\n${email}\n${rid}\n${now}`), privateKey).toString('base64url')}`;
  const signH2Human = (sub: string, email: string, groups: string, turnId: string, rid: string) =>
    `h2.${now}.${sign(null, Buffer.from(`alpha\nhuman\n${sub}\n${email}\n${groups}\n${turnId}\n${rid}\n${now}`), privateKey).toString('base64url')}`;

  const logs: Record<string, unknown>[] = [];
  const origLog = console.log;
  console.log = (line?: unknown) => {
    if (typeof line === 'string') {
      try {
        logs.push(JSON.parse(line));
      } catch {
        /* ignore non-JSON */
      }
    }
  };

  const rpc = async (
    headers: Record<string, string>,
    name: string,
    args: Record<string, unknown>,
  ) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });

  try {
    // 1. Trap 1: v2 persona + h2 human (spoke user has NO HUMAN_*_API_KEY) MUST use persona key
    const n1 = fake.seen.length;
    const h2PersonaHeaders = {
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'sophia-marketing',
      'x-axle-request-id': 'req-h2-persona',
      'x-axle-tenant-signature': signV2('sophia-marketing', 'req-h2-persona'),
      'x-axle-actor-kind': 'human',
      'x-axle-human-subject': 'sub-alice',
      'x-axle-human-email': 'alice@example.test',
      'x-axle-human-groups': 'sales',
      'x-axle-turn-id': 'turn-101',
      'x-axle-human-signature': signH2Human(
        'sub-alice',
        'alice@example.test',
        'sales',
        'turn-101',
        'req-h2-persona',
      ),
    };
    const r1 = await rpc(h2PersonaHeaders, 'planka_create_comment', {
      cardId: 'c1',
      text: '## REPORT\nh2 persona comment',
    });
    assert.equal(r1.status, 200);
    const t1 = await r1.text();
    assert.ok(!t1.includes('"isError":true'), t1);
    const reqs1 = fake.since(n1);
    assert.ok(reqs1.length > 0);
    assert.ok(
      reqs1.every((s) => s.apiKey === 'key-sophia'),
      'v2 + h2 human MUST use persona key, never credsForHuman or tenant key',
    );
    const audit1 = logs.find((l) => l.type === 'mcp.mutation' && l.requestId === 'req-h2-persona');
    assert.ok(audit1, 'mcp.mutation audit emitted');
    assert.equal(audit1?.persona, 'sophia-marketing');
    assert.equal(audit1?.actorKind, 'human');
    assert.equal(audit1?.human, 'alice@example.test');
    assert.equal(audit1?.humanSubject, 'sub-alice');
    assert.equal(audit1?.humanEmail, 'alice@example.test');
    assert.equal(audit1?.turnId, 'turn-101');

    // planka_status reports actorKind and leaves humanConfigured null when persona is set
    const stRes = await rpc(h2PersonaHeaders, 'planka_status', {});
    assert.equal(stRes.status, 200);
    const stText = await stRes.text();
    assert.match(stText, /\\"actorKind\\":\\"human\\"/);
    assert.match(stText, /\\"personaConfigured\\":true/);

    // 2. Trap 2: v2 specialist seat + h2 human MUST STILL be restricted to SEAT_TOOLS & seatWriteScope
    const seatHeaders = (rid: string) => ({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'marketing',
      'x-axle-request-id': rid,
      'x-axle-tenant-signature': signV2('marketing', rid),
      'x-axle-actor-kind': 'human',
      'x-axle-human-subject': 'sub-alice',
      'x-axle-human-email': 'alice@example.test',
      'x-axle-human-groups': 'sales',
      'x-axle-turn-id': 'turn-seat-1',
      'x-axle-human-signature': signH2Human(
        'sub-alice',
        'alice@example.test',
        'sales',
        'turn-seat-1',
        rid,
      ),
    });
    const nSeatDeny = fake.seen.length;
    const seatDenied = await rpc(seatHeaders('req-seat-deny'), 'planka_delete_card', {
      cardId: 'c1',
    });
    assert.equal(seatDenied.status, 200);
    const seatDeniedText = await seatDenied.text();
    assert.match(seatDeniedText, /not a seat tool/);
    assert.equal(fake.seen.length, nSeatDeny, 'non-seat tool refused before any upstream request');

    // Seat write on allowed board uses seat key and still enforces seatWriteScope
    const nSeatOk = fake.seen.length;
    const seatOk = await rpc(seatHeaders('req-seat-ok'), 'planka_create_comment', {
      cardId: 'c3',
      text: '## REPORT\nseat with h2 human',
    });
    assert.equal(seatOk.status, 200);
    const seatOkText = await seatOk.text();
    assert.ok(!seatOkText.includes('"isError":true'), seatOkText);
    const seatReqs = fake.since(nSeatOk);
    assert.ok(seatReqs.length > 0 && seatReqs.every((s) => s.apiKey === 'key-seat-marketing'));
    assert.ok(
      seatReqs.some((s) => s.path.endsWith('/users/me')),
      'seatWriteScope preflight still ran under h2 human',
    );

    // 3. Legacy direct h1 human (no persona) STILL uses credsForHuman, and h1 + persona is 401
    const nH1 = fake.seen.length;
    const h1Headers = {
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-h1',
      'x-axle-tenant-signature': signV1('req-h1'),
      'x-axle-human-subject': 'sub-casey',
      'x-axle-human-email': 'casey@example.test',
      'x-axle-human-signature': signH1('sub-casey', 'casey@example.test', 'req-h1'),
    };
    const rH1 = await rpc(h1Headers, 'planka_create_comment', {
      cardId: 'c1',
      text: '## REPORT\ndirect h1 human',
    });
    assert.equal(rH1.status, 200);
    const tH1 = await rH1.text();
    assert.ok(!tH1.includes('"isError":true'), tH1);
    const h1Reqs = fake.since(nH1);
    assert.ok(h1Reqs.length > 0);
    assert.ok(h1Reqs.every((s) => s.apiKey === 'key-casey-human'));

    const rH1WithPersona = await rpc(
      {
        ...h1Headers,
        'x-axle-persona': 'sophia-marketing',
        'x-axle-tenant-signature': signV2('sophia-marketing', 'req-h1'),
      },
      'planka_status',
      {},
    );
    assert.equal(rH1WithPersona.status, 401);

    // 4. Persona-less v1 + h2 human (directHuman: false) uses tenant key (NOT credsForHuman even if email has HUMAN_*_API_KEY)
    const nV1H2 = fake.seen.length;
    const v1H2Headers = {
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-v1-h2',
      'x-axle-tenant-signature': signV1('req-v1-h2'),
      'x-axle-actor-kind': 'human',
      'x-axle-human-subject': 'sub-casey',
      'x-axle-human-email': 'casey@example.test',
      'x-axle-human-groups': 'ops',
      'x-axle-turn-id': 'turn-v1-h2',
      'x-axle-human-signature': signH2Human(
        'sub-casey',
        'casey@example.test',
        'ops',
        'turn-v1-h2',
        'req-v1-h2',
      ),
    };
    const rV1H2 = await rpc(v1H2Headers, 'planka_create_comment', {
      cardId: 'c1',
      text: '## REPORT\nv1 h2 human',
    });
    assert.equal(rV1H2.status, 200);
    const tV1H2 = await rV1H2.text();
    assert.ok(!tV1H2.includes('"isError":true'), tV1H2);
    const v1H2Reqs = fake.since(nV1H2);
    assert.ok(v1H2Reqs.length > 0);
    assert.ok(
      v1H2Reqs.every((s) => s.apiKey === 'key-tenant'),
      'v1 + h2 human MUST use tenant key, never credsForHuman',
    );
    const stV1H2 = await rpc(v1H2Headers, 'planka_status', {});
    assert.equal(stV1H2.status, 200);
    assert.match(await stV1H2.text(), /\\"humanConfigured\\":null/);

    // 5. Tampered h2 signature returns HTTP 401
    const rBad = await rpc(
      { ...h2PersonaHeaders, 'x-axle-human-email': 'mallory@example.test' },
      'planka_status',
      {},
    );
    assert.equal(rBad.status, 401);
  } finally {
    console.log = origLog;
    srv.close();
    fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
