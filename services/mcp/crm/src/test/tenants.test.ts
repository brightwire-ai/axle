import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server.js';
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
      CRM__ALPHA__API_KEY: 'key-alpha',
      CRM__BETA__API_KEY: ' key-beta\n',
    } as NodeJS.ProcessEnv),
    'http://twenty-api.spoke-{slug}.svc:3000/',
  );
  assert.equal(r.credsFor('alpha').apiKey, 'key-alpha');
  assert.equal(r.credsFor('beta').apiKey, 'key-beta');
  assert.equal(
    r.credsFor('alpha').apiUrl,
    'http://twenty-api.spoke-alpha.svc:3000',
    'URL from the module template, trailing slash trimmed',
  );
  assert.notEqual(r.credsFor('alpha').apiKey, r.credsFor('beta').apiKey);
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError && /int--crm--gamma--API_KEY/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time (a tenant added after start needs no restart)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crm-creds-'));
  try {
    writeFileSync(join(dir, 'alpha__API_KEY'), 'key-alpha\n');
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
      'http://twenty-api.spoke-{slug}.svc:3000',
    );
    assert.equal(r.credsFor('alpha').apiKey, 'key-alpha');
    assert.equal(r.hasCreds('beta'), false);
    writeFileSync(join(dir, 'beta__API_KEY'), 'key-beta');
    assert.equal(r.credsFor('beta').apiKey, 'key-beta');
    writeFileSync(join(dir, 'beta__URL'), 'https://beta.example.test/');
    assert.equal(r.credsFor('beta').apiUrl, 'https://beta.example.test', 'per-tenant URL override');
    writeFileSync(join(dir, 'gamma__API_KEY'), '   ');
    assert.equal(r.hasCreds('gamma'), false, 'blank file is unconfigured');
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'API_KEY'), null);
    assert.equal(d.get('alpha', '../alpha__API_KEY'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'API_KEY'), null);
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

// ---- h2 actor / human signatures and mutation audit enrichment (Phase 5A)

test('tenant header h2/h1: resolveIdentity verifies v2+h2 human, h2 autonomous, h1 compat, and fails closed on forged/expired/stray-turnId headers', () => {
  const { privateKey: pk, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    now: () => now,
  });
  const v1 = (tenant: string, rid: string, ts = now) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const v2 = (tenant: string, persona: string, rid: string, ts = now) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const h1 = (tenant: string, sub: string, email: string, rid: string, ts = now) =>
    `h1.${ts}.${sign(null, Buffer.from(`${tenant}\n${sub}\n${email}\n${rid}\n${ts}`), pk).toString('base64url')}`;
  const h2Human = (
    tenant: string,
    sub: string,
    email: string,
    groupsCsv: string,
    turnId: string,
    rid: string,
    ts = now,
    key = pk,
  ) =>
    `h2.${ts}.${sign(null, Buffer.from(`${tenant}\nhuman\n${sub}\n${email}\n${groupsCsv}\n${turnId}\n${rid}\n${ts}`), key).toString('base64url')}`;
  const h2Auto = (tenant: string, rid: string, ts = now, key = pk) =>
    `h2.${ts}.${sign(null, Buffer.from(`${tenant}\nautonomous\n\n\n\n\n${rid}\n${ts}`), key).toString('base64url')}`;

  // Absent actor/human headers -> backwards-compatible autonomous
  assert.deepEqual(
    th.resolveIdentity({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r0',
      'x-axle-tenant-signature': v1('alpha', 'r0'),
    }),
    { slug: 'alpha', persona: null, actorKind: 'autonomous', human: null, requestId: 'r0' },
  );

  // v2 + h2 human
  const h2Headers = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'sales-rep',
    'x-axle-request-id': 'r1',
    'x-axle-tenant-signature': v2('alpha', 'sales-rep', 'r1'),
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-bob',
    'x-axle-human-email': 'Bob@Example.Test',
    'x-axle-human-groups': 'revenue,sales team',
    'x-axle-turn-id': 'turn-55',
    'x-axle-human-signature': h2Human(
      'alpha',
      'sub-bob',
      'bob@example.test',
      'revenue,sales team',
      'turn-55',
      'r1',
    ),
  };
  assert.deepEqual(th.resolveIdentity(h2Headers), {
    slug: 'alpha',
    persona: 'sales-rep',
    actorKind: 'human',
    human: {
      subject: 'sub-bob',
      email: 'bob@example.test',
      groups: ['revenue', 'sales team'],
      turnId: 'turn-55',
    },
    requestId: 'r1',
  });
  assert.equal(th.resolve(h2Headers), 'alpha');

  // x-axle-human-turn-id takes precedence over x-axle-turn-id
  const splitTurn = {
    ...h2Headers,
    'x-axle-turn-id': 'outer-turn',
    'x-axle-human-turn-id': 'inner-turn-88',
    'x-axle-human-signature': h2Human(
      'alpha',
      'sub-bob',
      'bob@example.test',
      'revenue,sales team',
      'inner-turn-88',
      'r1',
    ),
  };
  assert.equal(th.resolveIdentity(splitTurn)?.human?.turnId, 'inner-turn-88');

  // Empty x-axle-human-turn-id is rejected on h2 human (parity with mcp-github)
  assert.equal(
    th.resolveIdentity({
      ...h2Headers,
      'x-axle-human-turn-id': '',
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-bob',
        'bob@example.test',
        'revenue,sales team',
        '',
        'r1',
      ),
    }),
    null,
    'empty x-axle-human-turn-id rejected on h2 human',
  );

  // v2 + h2 autonomous
  const autoHeaders = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'sales-rep',
    'x-axle-request-id': 'r2',
    'x-axle-tenant-signature': v2('alpha', 'sales-rep', 'r2'),
    'x-axle-actor-kind': 'autonomous',
    'x-axle-human-signature': h2Auto('alpha', 'r2'),
  };
  assert.deepEqual(th.resolveIdentity(autoHeaders), {
    slug: 'alpha',
    persona: 'sales-rep',
    actorKind: 'autonomous',
    human: null,
    requestId: 'r2',
  });

  // a3 passthrough + h2 autonomous: x-axle-turn-id allowed only when x-axle-actor-signature is present
  assert.deepEqual(
    th.resolveIdentity({
      ...autoHeaders,
      'x-axle-turn-id': 'run-a3-9',
      'x-axle-actor-signature': `a3.${now}.stub`,
    }),
    {
      slug: 'alpha',
      persona: 'sales-rep',
      actorKind: 'autonomous',
      human: null,
      requestId: 'r2',
    },
    'a3 passthrough x-axle-turn-id allowed alongside x-axle-actor-signature on h2 autonomous',
  );
  assert.equal(
    th.resolveIdentity({
      ...autoHeaders,
      'x-axle-turn-id': 'run-a3-9',
      'x-axle-actor-signature': `a3.${now}.stub`,
      'x-axle-human-turn-id': 'stray-human-turn',
    }),
    null,
    'x-axle-human-turn-id still rejected on h2 autonomous even when x-axle-actor-signature is present',
  );

  // Legacy h1 works without persona and rejects persona
  const h1Headers = {
    'x-axle-tenant': 'alpha',
    'x-axle-request-id': 'r3',
    'x-axle-tenant-signature': v1('alpha', 'r3'),
    'x-axle-human-subject': 'sub-bob',
    'x-axle-human-email': 'bob@example.test',
    'x-axle-human-signature': h1('alpha', 'sub-bob', 'bob@example.test', 'r3'),
  };
  assert.deepEqual(th.resolveIdentity(h1Headers), {
    slug: 'alpha',
    persona: null,
    actorKind: 'human',
    human: { subject: 'sub-bob', email: 'bob@example.test', groups: [], turnId: null },
    requestId: 'r3',
  });
  assert.equal(
    th.resolveIdentity({
      ...h1Headers,
      'x-axle-persona': 'sales-rep',
      'x-axle-tenant-signature': v2('alpha', 'sales-rep', 'r3'),
    }),
    null,
    'h1 + persona refused',
  );

  // Forged / expired / wrong-key / stray-turnId fail closed in both resolveIdentity and resolve
  assert.equal(
    th.resolve({ ...h2Headers, 'x-axle-human-groups': 'revenue,admins' }),
    null,
    'tampered groups',
  );
  assert.equal(
    th.resolve({
      ...h2Headers,
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-bob',
        'bob@example.test',
        'revenue,sales team',
        'turn-55',
        'r1',
        now - 600_000,
      ),
    }),
    null,
    'expired h2',
  );
  assert.equal(
    th.resolve({
      ...h2Headers,
      'x-axle-human-signature': h2Human(
        'alpha',
        'sub-bob',
        'bob@example.test',
        'revenue,sales team',
        'turn-55',
        'r1',
        now,
        other,
      ),
    }),
    null,
    'wrong key',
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
    th.resolve({ ...autoHeaders, 'x-axle-human-email': 'bob@example.test' }),
    null,
    'stray human email on autonomous',
  );
});

test('HTTP h2 end-to-end: crm_status exposes persona/actorKind, tampered h2 returns 401, and crm_create_record emits h2 fields in mcp.mutation audit', async () => {
  const { privateKey: pk, publicKey } = generateKeyPairSync('ed25519');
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
    CRM__ALPHA__API_KEY: 'key-alpha',
    CRM_URL_TEMPLATE: 'http://twenty-api.spoke-{slug}.svc:3000',
    MCP_CRM_WRITE_MODE: 'safe',
    AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`http://127.0.0.1:${port}`)) return origFetch(input, init);
    if (url.endsWith('/rest/companies') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ data: { createCompany: { id: 'co-123', name: 'Acme' } } }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ message: `unexpected ${url}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const now = Date.now();
  const v2 = (rid: string) =>
    `v2.${now}.${sign(null, Buffer.from(`alpha\nsales-rep\n${rid}\n${now}`), pk).toString('base64url')}`;
  const h2 = (rid: string) =>
    `h2.${now}.${sign(null, Buffer.from(`alpha\nhuman\nsub-bob\nbob@example.test\nrevenue\nturn-crm-9\n${rid}\n${now}`), pk).toString('base64url')}`;

  const makeHeaders = (rid: string) => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'sales-rep',
    'x-axle-request-id': rid,
    'x-axle-tenant-signature': v2(rid),
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-bob',
    'x-axle-human-email': 'bob@example.test',
    'x-axle-human-groups': 'revenue',
    'x-axle-turn-id': 'turn-crm-9',
    'x-axle-human-signature': h2(rid),
  });

  try {
    // 1. Tampered h2 -> 401
    const badRes = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...makeHeaders('req-bad'), 'x-axle-human-email': 'mallory@example.test' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crm_status', arguments: {} },
      }),
    });
    assert.equal(badRes.status, 401);

    // 2. crm_status reports persona and actorKind
    const stRes = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: makeHeaders('req-status'),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crm_status', arguments: {} },
      }),
    });
    assert.equal(stRes.status, 200);
    const stText = await stRes.text();
    assert.match(stText, /\\"persona\\":\\"sales-rep\\"/);
    assert.match(stText, /\\"actorKind\\":\\"human\\"/);

    // 3. crm_create_record emits mcp.mutation with persona, actorKind, humanSubject, humanEmail, turnId, requestId
    const createRes = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: makeHeaders('req-create'),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'crm_create_record',
          arguments: { object: 'companies', data: { name: 'Acme' } },
        },
      }),
    });
    assert.equal(createRes.status, 200);
    const createText = await createRes.text();
    assert.ok(!createText.includes('"isError":true'), createText);

    const mutLog = logs.find((l) => l.type === 'mcp.mutation' && l.requestId === 'req-create');
    assert.ok(mutLog, 'mcp.mutation audit emitted');
    assert.equal(mutLog?.server, 'crm');
    assert.equal(mutLog?.tenant, 'alpha');
    assert.equal(mutLog?.persona, 'sales-rep');
    assert.equal(mutLog?.actorKind, 'human');
    assert.equal(mutLog?.humanSubject, 'sub-bob');
    assert.equal(mutLog?.humanEmail, 'bob@example.test');
    assert.equal(mutLog?.turnId, 'turn-crm-9');
    assert.equal(mutLog?.tool, 'crm_create_record');
    assert.equal(mutLog?.object, 'companies');
    assert.equal(mutLog?.id, 'co-123');
    assert.deepEqual(mutLog?.fields, ['name']);
  } finally {
    globalThis.fetch = origFetch;
    console.log = origLog;
    srv.close();
  }
});
