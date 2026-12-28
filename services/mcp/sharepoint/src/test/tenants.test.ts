import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseActorAcl } from '../actor-acl.js';
import { clearTokenCache } from '../graph.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer, createApp } from '../server.js';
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
      /int--sharepoint--gamma--TENANT_ID/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time; a tenant missing one of the three keys is unconfigured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sharepoint-creds-'));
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
        /int--sharepoint--alpha--CLIENT_SECRET/.test((e as Error).message),
    );
    writeFileSync(join(dir, 'alpha__CLIENT_SECRET'), 'sec-a');
    assert.deepEqual(r.credsFor('alpha'), {
      slug: 'alpha',
      tenantId: 'tid-a',
      clientId: 'cid-a',
      clientSecret: 'sec-a',
      siteAllowlist: [],
      anonymousLinksEnabled: null,
    });
    writeFileSync(
      join(dir, 'alpha__SITE_ALLOWLIST'),
      'site-1, example.sharepoint.com:/sites/ops\n',
    );
    assert.deepEqual(
      r.credsFor('alpha').siteAllowlist,
      ['site-1', 'example.sharepoint.com:/sites/ops'],
      'optional allowlist read at request time',
    );
    const coll = '2c71aaaa-1111-2222-3333-444455556666',
      web = '2d22bbbb-1111-2222-3333-444455556666';
    writeFileSync(
      join(dir, 'alpha__SITE_ALLOWLIST'),
      `example.sharepoint.com:/sites/ops, example.sharepoint.com,${coll},${web} ,example.sharepoint.com, ${coll}\n`,
    );
    assert.deepEqual(
      r.credsFor('alpha').siteAllowlist,
      [
        'example.sharepoint.com:/sites/ops',
        `example.sharepoint.com,${coll},${web}`,
        'example.sharepoint.com',
        coll,
      ],
      'a composite site id (hostname,guid,guid) stays one entry; a host followed by a single GUID does not',
    );
    for (const [raw, want] of [
      ['false\n', false],
      ['TRUE', true],
      ['deny', false],
      ['  ', null],
    ] as const) {
      writeFileSync(join(dir, 'alpha__ANONYMOUS_LINKS_ENABLED'), raw);
      assert.equal(
        r.credsFor('alpha').anonymousLinksEnabled,
        want,
        `ANONYMOUS_LINKS_ENABLED=${JSON.stringify(raw)} (anything but true fails closed; blank = unset)`,
      );
    }
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'TENANT_ID'), null);
    assert.equal(d.get('alpha', '../alpha__TENANT_ID'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'TENANT_ID'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an optional key that exists but cannot be read fails closed (never read as unset = unrestricted)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sharepoint-creds-'));
  try {
    const r = new TenantResolver(new DirCredSource(dir));
    for (const k of ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'])
      writeFileSync(join(dir, `alpha__${k}`), `${k}-a`);
    assert.deepEqual(r.credsFor('alpha').siteAllowlist, [], 'absent file = unset');
    for (const key of ['SITE_ALLOWLIST', 'ANONYMOUS_LINKS_ENABLED']) {
      mkdirSync(join(dir, `alpha__${key}`)); // EISDIR on read
      assert.throws(
        () => r.credsFor('alpha'),
        (e: unknown) =>
          new RegExp(`cannot read alpha__${key} .*EISDIR`).test((e as Error).message) &&
          !/TENANT_ID-a|CLIENT_SECRET-a/.test((e as Error).message),
        key,
      );
      assert.equal(r.hasCreds('alpha'), false);
      rmSync(join(dir, `alpha__${key}`), { recursive: true });
    }
    assert.equal(r.hasCreds('alpha'), true);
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
  const audit = 'Hub agent (Carlos) for Casey';
  const fetchGrant = JSON.stringify([
    { drive_id: 'b!drive', item_id: 'item-photo', path: 'site/media/team/photo.png' },
  ]);
  const a2 = `a2.${now}.${sign(null, Buffer.from(`canary\nhub-agent\nr1\n${now}\n${audit}\n${fetchGrant}`), privateKey).toString('base64url')}`;
  const scoped = signed.resolveTurn({
    ...headers,
    'x-axle-actor-signature': a2,
    'x-axle-hub-agent-audit': audit,
    'x-axle-hub-agent-fetch': fetchGrant,
  });
  assert.equal(scoped.actor, 'hub-agent');
  assert.equal(scoped.hubAgent.audit, audit);
  assert.deepEqual(scoped.hubAgent.grants, [
    { driveId: 'b!drive', itemId: 'item-photo', path: 'site/media/team/photo.png' },
  ]);
  const swapped = signed.resolveTurn({
    ...headers,
    'x-axle-actor-signature': a2,
    'x-axle-hub-agent-audit': audit,
    'x-axle-hub-agent-fetch': JSON.stringify([
      { drive_id: 'other', item_id: 'item-photo', path: 'site/media/team/photo.png' },
    ]),
  });
  assert.equal(swapped.actor, null, 'a grant swapped after the signature is not a hub agent');
  const a1Grant = signed.resolveTurn({
    ...headers,
    'x-axle-hub-agent-audit': audit,
    'x-axle-hub-agent-fetch': fetchGrant,
  });
  assert.equal(a1Grant.actor, 'hub-agent');
  assert.deepEqual(a1Grant.hubAgent.grants, [], 'a1 does not cover a fetch grant');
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

test("a3: a runtime specialist's per-turn passthrough (P10) verifies every bound field and refuses swaps", () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_800_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const oid = '00000000-0000-0000-0000-0000000000a1';
  const bound = {
    'x-axle-actor-specialist': 'marketing',
    'x-axle-actor-via': 'delegated',
    'x-axle-turn-id': 'run-7',
    'x-axle-source-message': 'm-42',
  };
  const a3 = (fields: string) =>
    `a3.${now}.${sign(null, Buffer.from(`ec\n${oid}\nr1\n${now}\n${fields}`), privateKey).toString('base64url')}`;
  const headers = {
    'x-axle-tenant': 'ec',
    'x-axle-request-id': 'r1',
    'x-axle-actor': oid,
    ...bound,
    'x-axle-actor-signature': a3('marketing\ndelegated\nrun-7\nm-42'),
  };
  const ok = th.resolveTurn(headers);
  assert.equal(ok.actor, oid);
  assert.deepEqual(ok.passthrough, {
    specialist: 'marketing',
    via: 'delegated',
    turn: 'run-7',
    sourceMessage: 'm-42',
  });
  for (const [k, v] of [
    ['x-axle-actor-specialist', 'website'],
    ['x-axle-actor-via', 'channel'],
    ['x-axle-turn-id', 'run-8'],
    ['x-axle-source-message', 'm-43'],
  ] as const) {
    assert.equal(th.resolveTurn({ ...headers, [k]: v }).actor, null, `swapped ${k}`);
  }
  const { 'x-axle-turn-id': _drop, ...missing } = headers;
  assert.equal(th.resolveTurn(missing).actor, null, 'a3 without its binding is no actor');
  const hub = {
    ...headers,
    'x-axle-actor': 'hub-agent',
    'x-axle-actor-signature': `a3.${now}.${sign(null, Buffer.from(`ec\nhub-agent\nr1\n${now}\nmarketing\ndelegated\nrun-7\nm-42`), privateKey).toString('base64url')}`,
  };
  assert.equal(th.resolveTurn(hub).actor, null, 'the hub-agent actor never travels as a3');
  // a1 for main is unchanged and carries no passthrough even if binding headers are present.
  const a1 = `a1.${now}.${sign(null, Buffer.from(`ec\n${oid}\nr1\n${now}`), privateKey).toString('base64url')}`;
  const main = th.resolveTurn({ ...headers, 'x-axle-actor-signature': a1 });
  assert.equal(main.actor, oid);
  assert.equal(main.passthrough, undefined);
});

// ---- h2 adoption strictly additive alongside a1/a2/a3/a4 (Phase 5A / D5)

test('h2 + a1/a3 coexistence: simultaneous a3 (x-axle-turn-id) and h2 (x-axle-human-turn-id) verify cleanly, h2 autonomous allows a3 x-axle-turn-id, and forged h2 fails closed', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = 1_800_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const oid = '00000000-0000-0000-0000-0000000000a1';
  const v1 = (tenant: string, rid: string, ts = now) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const v2 = (tenant: string, persona: string, rid: string, ts = now) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const a3 = (tenant: string, rid: string, fields: string, ts = now) =>
    `a3.${ts}.${sign(null, Buffer.from(`${tenant}\n${oid}\n${rid}\n${ts}\n${fields}`), privateKey).toString('base64url')}`;
  const h2Human = (
    tenant: string,
    subject: string,
    email: string,
    groupsCsv: string,
    turnId: string,
    rid: string,
    ts = now,
  ) =>
    `h2.${ts}.${sign(null, Buffer.from(`${tenant}\nhuman\n${subject}\n${email}\n${groupsCsv}\n${turnId}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const h2Auto = (tenant: string, rid: string, ts = now) =>
    `h2.${ts}.${sign(null, Buffer.from(`${tenant}\nautonomous\n\n\n\n\n${rid}\n${ts}`), privateKey).toString('base64url')}`;
  const h1 = (tenant: string, sub: string, email: string, rid: string, ts = now) =>
    `h1.${ts}.${sign(null, Buffer.from(`${tenant}\n${sub}\n${email}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;

  // 1. Simultaneous a3 (x-axle-turn-id: run-99) + h2 human (x-axle-human-turn-id: signed-turn-77)
  const bothDistinct = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'marketing',
    'x-axle-request-id': 'req-1',
    'x-axle-tenant-signature': v2('alpha', 'marketing', 'req-1'),
    'x-axle-actor': oid,
    'x-axle-actor-specialist': 'marketing',
    'x-axle-actor-via': 'delegated',
    'x-axle-turn-id': 'run-99',
    'x-axle-source-message': 'msg-5',
    'x-axle-actor-signature': a3('alpha', 'req-1', 'marketing\ndelegated\nrun-99\nmsg-5'),
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-alice',
    'x-axle-human-email': 'Alice@Example.Test',
    'x-axle-human-groups': 'finance,leadership',
    'x-axle-human-turn-id': 'signed-turn-77',
    'x-axle-human-signature': h2Human(
      'alpha',
      'sub-alice',
      'alice@example.test',
      'finance,leadership',
      'signed-turn-77',
      'req-1',
    ),
  };
  assert.deepEqual(th.resolveIdentity(bothDistinct), {
    slug: 'alpha',
    persona: 'marketing',
    actorKind: 'human',
    human: {
      subject: 'sub-alice',
      email: 'alice@example.test',
      groups: ['finance', 'leadership'],
      turnId: 'signed-turn-77',
    },
    requestId: 'req-1',
  });
  assert.equal(th.resolve(bothDistinct), 'alpha');
  const turnDistinct = th.resolveTurn(bothDistinct);
  assert.equal(turnDistinct.actor, oid);
  assert.deepEqual(turnDistinct.passthrough, {
    specialist: 'marketing',
    via: 'delegated',
    turn: 'run-99',
    sourceMessage: 'msg-5',
  });

  // 2. Simultaneous a3 + h2 human sharing x-axle-turn-id (no x-axle-human-turn-id header)
  const { 'x-axle-human-turn-id': _drop, ...sharedBase } = bothDistinct;
  const bothShared = {
    ...sharedBase,
    'x-axle-human-signature': h2Human(
      'alpha',
      'sub-alice',
      'alice@example.test',
      'finance,leadership',
      'run-99',
      'req-1',
    ),
  };
  assert.equal(th.resolveIdentity(bothShared)?.human?.turnId, 'run-99');
  assert.equal(th.resolveTurn(bothShared).passthrough?.turn, 'run-99');

  // 3. Simultaneous a3 (sets x-axle-turn-id) + h2 autonomous -> BOTH MUST verify cleanly!
  const a3WithH2Auto = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'marketing',
    'x-axle-request-id': 'req-2',
    'x-axle-tenant-signature': v2('alpha', 'marketing', 'req-2'),
    'x-axle-actor': oid,
    'x-axle-actor-specialist': 'marketing',
    'x-axle-actor-via': 'channel',
    'x-axle-turn-id': 'run-100',
    'x-axle-source-message': 'msg-6',
    'x-axle-actor-signature': a3('alpha', 'req-2', 'marketing\nchannel\nrun-100\nmsg-6'),
    'x-axle-actor-kind': 'autonomous',
    'x-axle-human-signature': h2Auto('alpha', 'req-2'),
  };
  assert.deepEqual(th.resolveIdentity(a3WithH2Auto), {
    slug: 'alpha',
    persona: 'marketing',
    actorKind: 'autonomous',
    human: null,
    requestId: 'req-2',
  });
  assert.equal(th.resolveTurn(a3WithH2Auto).passthrough?.turn, 'run-100');

  // Stray x-axle-human-turn-id, x-axle-human-subject, or x-axle-turn-id without x-axle-actor-signature on h2 autonomous -> fail closed
  assert.equal(
    th.resolveIdentity({ ...a3WithH2Auto, 'x-axle-human-turn-id': 'stray' }),
    null,
    'stray x-axle-human-turn-id on autonomous fails closed',
  );
  assert.equal(
    th.resolve({ ...a3WithH2Auto, 'x-axle-human-subject': 'sub-alice' }),
    null,
    'stray human subject on autonomous fails closed in resolve()',
  );
  const { 'x-axle-actor-signature': _dropActorSig, ...autoWithoutActorSig } = a3WithH2Auto;
  assert.equal(
    th.resolveIdentity(autoWithoutActorSig),
    null,
    'x-axle-turn-id on autonomous without x-axle-actor-signature fails closed',
  );

  // Empty x-axle-human-turn-id on h2 human is rejected (parity with mcp-github)
  assert.equal(
    th.resolveIdentity({
      ...bothDistinct,
      'x-axle-human-turn-id': '',
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-alice',
        'alice@example.test',
        'finance,leadership',
        '',
        'req-1',
      ),
    }),
    null,
    'empty x-axle-human-turn-id on h2 human fails closed',
  );

  // 4. Legacy v1/v2 + a3 without any h2 headers -> autonomous compat, a3 still works
  const legacyA3 = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'marketing',
    'x-axle-request-id': 'req-3',
    'x-axle-tenant-signature': v2('alpha', 'marketing', 'req-3'),
    'x-axle-actor': oid,
    'x-axle-actor-specialist': 'marketing',
    'x-axle-actor-via': 'channel',
    'x-axle-turn-id': 'run-101',
    'x-axle-source-message': 'msg-7',
    'x-axle-actor-signature': a3('alpha', 'req-3', 'marketing\nchannel\nrun-101\nmsg-7'),
  };
  assert.deepEqual(th.resolveIdentity(legacyA3), {
    slug: 'alpha',
    persona: 'marketing',
    actorKind: 'autonomous',
    human: null,
    requestId: 'req-3',
  });
  assert.equal(th.resolveTurn(legacyA3).actor, oid);

  // 5. Legacy h1 works without persona and rejects persona
  const h1Headers = {
    'x-axle-tenant': 'alpha',
    'x-axle-request-id': 'req-4',
    'x-axle-tenant-signature': v1('alpha', 'req-4'),
    'x-axle-human-subject': 'sub-casey',
    'x-axle-human-email': 'casey@example.test',
    'x-axle-human-signature': h1('alpha', 'sub-casey', 'casey@example.test', 'req-4'),
  };
  assert.deepEqual(th.resolveIdentity(h1Headers), {
    slug: 'alpha',
    persona: null,
    actorKind: 'human',
    human: { subject: 'sub-casey', email: 'casey@example.test', groups: [], turnId: null },
    requestId: 'req-4',
  });
  assert.equal(
    th.resolveIdentity({
      ...h1Headers,
      'x-axle-persona': 'marketing',
      'x-axle-tenant-signature': v2('alpha', 'marketing', 'req-4'),
    }),
    null,
    'h1 never combines with persona',
  );

  // 6. Tampered or expired h2 fails closed in BOTH resolveIdentity and resolve
  assert.equal(
    th.resolve({ ...bothDistinct, 'x-axle-human-email': 'other@example.test' }),
    null,
    'tampered email fails closed',
  );
  assert.equal(
    th.resolve({
      ...bothDistinct,
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-alice',
        'alice@example.test',
        'finance,leadership',
        'signed-turn-77',
        'req-1',
        now - 600_000,
      ),
    }),
    null,
    'expired h2 fails closed',
  );
});

test('D5 invariant: h2 human identity alone NEVER bypasses actorAcl/writeGate, and tampered h2 returns HTTP 401; successful write with a3 + h2 emits structured audit logs without file contents', async () => {
  // 1. Unit proof: h2 human set on TurnActor with actor: null and acl.enabled: true STILL fails writeGate
  const mcpNoActor = buildMcpServer(
    'alpha',
    {
      resolver: new TenantResolver(new EnvCredSource({})),
      sitePolicy: loadSharePointSitePolicy({ SHAREPOINT_WRITES_ENABLED: 'true' }),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1024,
      maxUploadBytes: 1024,
    },
    {
      actor: null,
      persona: 'marketing',
      actorKind: 'human',
      human: {
        subject: 'sub-alice',
        email: 'alice@example.test',
        groups: ['admins'],
        turnId: 'turn-77',
      },
      requestId: 'req-no-actor',
      acl: parseActorAcl({
        actorAcl: true,
        openSites: ['https://example.sharepoint.com/sites/Firm'],
      }),
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  const denied = await mcpNoActor._registeredTools.sharepoint_create_folder.handler(
    { site_id: 'site-1', drive_id: 'drive-1', name: 'Blocked' },
    {},
  );
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /no Microsoft user on it, so nothing is written/);

  // 2. HTTP proof: tampered h2 -> 401; valid v2 + a3 + h2 write -> 200 + structured passthrough & mcp.mutation logs
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const origFetch = globalThis.fetch;
  const origLog = console.log;
  const logs: Record<string, unknown>[] = [];
  console.log = (line?: unknown) => {
    if (typeof line === 'string') {
      try {
        logs.push(JSON.parse(line));
      } catch {
        /* ignore non-JSON */
      }
    }
  };

  const { app } = createApp({
    MSFT__ALPHA__TENANT_ID: 'tid-a',
    MSFT__ALPHA__CLIENT_ID: 'cid-a',
    MSFT__ALPHA__CLIENT_SECRET: 'sec-a',
    SHAREPOINT_WRITES_ENABLED: 'true',
    AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }) as string,
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`http://127.0.0.1:${port}`)) return origFetch(input, init);
    if (url.includes('/oauth2/v2.0/token')) {
      return new Response(JSON.stringify({ access_token: 'tok-test', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/drives/drive-1/root/children') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'folder-1',
          name: 'Q4',
          webUrl: 'https://example.sharepoint.com/sites/Firm/Shared/Q4',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/sites/site-1/drives')) {
      return new Response(
        JSON.stringify({
          value: [
            {
              id: 'drive-1',
              name: 'Documents',
              webUrl: 'https://example.sharepoint.com/sites/Firm/Shared',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/sites/site-1')) {
      return new Response(
        JSON.stringify({
          id: 'site-1',
          displayName: 'Firm',
          webUrl: 'https://example.sharepoint.com/sites/Firm',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: { message: `unexpected ${url}` } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const now = Date.now();
  const oid = '00000000-0000-0000-0000-0000000000a1';
  const v2 = `v2.${now}.${sign(null, Buffer.from(`alpha\nmarketing\nreq-sp-1\n${now}`), privateKey).toString('base64url')}`;
  const a3 = `a3.${now}.${sign(null, Buffer.from(`alpha\n${oid}\nreq-sp-1\n${now}\nmarketing\ndelegated\nrun-99\nmsg-1`), privateKey).toString('base64url')}`;
  const h2 = `h2.${now}.${sign(null, Buffer.from(`alpha\nhuman\nsub-alice\nalice@example.test\nfinance\nsigned-turn-77\nreq-sp-1\n${now}`), privateKey).toString('base64url')}`;

  const validHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'marketing',
    'x-axle-request-id': 'req-sp-1',
    'x-axle-tenant-signature': v2,
    'x-axle-actor': oid,
    'x-axle-actor-specialist': 'marketing',
    'x-axle-actor-via': 'delegated',
    'x-axle-turn-id': 'run-99',
    'x-axle-source-message': 'msg-1',
    'x-axle-actor-signature': a3,
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-alice',
    'x-axle-human-email': 'alice@example.test',
    'x-axle-human-groups': 'finance',
    'x-axle-human-turn-id': 'signed-turn-77',
    'x-axle-human-signature': h2,
  };
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'sharepoint_create_folder',
      arguments: { site_id: 'site-1', drive_id: 'drive-1', name: 'Q4' },
    },
  });

  try {
    // Tampered h2 fails closed with 401
    const badRes = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...validHeaders, 'x-axle-human-email': 'mallory@example.test' },
      body,
    });
    assert.equal(badRes.status, 401);

    // Valid simultaneous a3 + h2 write succeeds and emits enriched passthrough & mcp.mutation logs
    const okRes = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: validHeaders,
      body,
    });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.ok(!okText.includes('"isError":true'), okText);

    const ptLog = logs.find(
      (l) => l.type === 'specialist-passthrough.audit' && l.requestId === 'req-sp-1',
    );
    assert.ok(ptLog, 'specialist-passthrough.audit emitted with h2 fields');
    assert.equal(ptLog?.turn, 'run-99');
    assert.equal(ptLog?.actorKind, 'human');
    assert.equal(ptLog?.humanSubject, 'sub-alice');
    assert.equal(ptLog?.humanEmail, 'alice@example.test');
    assert.equal(ptLog?.turnId, 'signed-turn-77');

    const mutLog = logs.find((l) => l.type === 'mcp.mutation' && l.requestId === 'req-sp-1');
    assert.ok(mutLog, 'mcp.mutation emitted on successful write tool');
    assert.equal(mutLog?.server, 'sharepoint');
    assert.equal(mutLog?.tenant, 'alpha');
    assert.equal(mutLog?.persona, 'marketing');
    assert.equal(mutLog?.actorKind, 'human');
    assert.equal(mutLog?.actor, oid);
    assert.equal(mutLog?.humanSubject, 'sub-alice');
    assert.equal(mutLog?.humanEmail, 'alice@example.test');
    assert.equal(mutLog?.turnId, 'signed-turn-77');
    assert.equal(mutLog?.tool, 'sharepoint_create_folder');
  } finally {
    globalThis.fetch = origFetch;
    console.log = origLog;
    clearTokenCache();
    srv.close();
  }
});
