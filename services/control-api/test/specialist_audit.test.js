import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { AuditStream } from '../src/audit.js';
import { createAuthenticator } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { Digest } from '../src/digest.js';
import { HttpError } from '../src/http.js';
import {
  SPECIALIST_AUDIT_ACTOR,
  SPECIALIST_AUDIT_EVENT,
  specialistAuditCounts,
  specialistAuditMetadata,
} from '../src/specialist-audit.js';
import { MemPool } from './fakes.js';

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const HUB = 'example_hub_' + 'h'.repeat(40);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const GATEWAY = 'example_ingest_' + 'g'.repeat(40);
const ACTOR = '00000000-0000-0000-0000-0000000000a1';
const metadata = (overrides = {}) => ({
  tenant: 'sample',
  requestId: '65de88eb-a45b-4054-8954-8dd39aa37f90',
  persona: 'website',
  specialist: 'website',
  actor: ACTOR,
  actorState: 'passed',
  via: 'delegated',
  turn: 'turn-1',
  sourceMessage: 'message-1',
  status: 200,
  decision: 'allow',
  sourceReadAttempts: 1,
  ...overrides,
});
function rig({ ingestConfigured = true } = {}) {
  const pool = new MemPool();
  const objects = [];
  const audit = new AuditStream({
    pool,
    objects: {
      put: async (url, body, options) => {
        objects.push({ url, body, options });
        return { url };
      },
    },
    bucketTemplate: 'gs://example-{slug}-audit',
  });
  const tenants = {
    mustExist: async (slug) => {
      if (!['sample', 'other'].includes(slug)) throw new HttpError(404, 'tenant not found');
      return { slug };
    },
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    specialistAuditIngestConfigured: ingestConfigured,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    gatewayAuditToken: GATEWAY,
    lookupTenantToken: async (hash) => {
      const { sha256Hex } = await import('../src/auth.js');
      if (hash === sha256Hex('tenant')) return { kind: 'tenant', slug: 'sample' };
      if (hash === sha256Hex('other')) return { kind: 'tenant', slug: 'other' };
      if (hash === sha256Hex('agent'))
        return { kind: 'hub-agent', slug: 'hub', scopes: ['audit:read', 'requests:create'] };
      return null;
    },
    lookupRunnerToken: async () => ({ slug: 'sample', runnerId: 'runner-1' }),
    oidc: {
      verify: async () => ({
        kind: 'human',
        binding: 'tenant:sample',
        scopes: ['audit:read'],
        email: 'example@example.test',
        client: 'pulse',
      }),
    },
  });
  const handle = createHandler({
    router,
    authenticator,
    readiness: async () => true,
    hooks: { '/api/example-hook': async () => ({ status: 200, body: {} }) },
  });
  const call = async (method, url, body, token = GATEWAY) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: token ? { authorization: `Bearer ${token}` } : {} });
    let status;
    let result;
    const res = {
      setHeader() {},
      writeHead(s) {
        status = s;
      },
      end(text) {
        result = text ? JSON.parse(text) : null;
      },
    };
    await handle(req, res);
    return { status, body: result };
  };
  return { pool, objects, audit, router, authenticator, call };
}

test('dedicated ingest reaches immutable AuditStream object and SQL mirror, projects secrets/content, and uses server time', async () => {
  const { call, objects, pool } = rig();
  const before = Date.now();
  const res = await call(
    'POST',
    '/api/specialist-audit',
    metadata({
      content: 'private document',
      arguments: { token: 'private token' },
      ts: '2001-01-01',
      actorOf: 'hub',
    }),
  );
  assert.equal(res.status, 201);
  assert.equal(res.body.objectStored, true);
  assert.ok(Date.parse(res.body.ts) >= before);
  assert.equal(objects.length, 1);
  assert.equal(objects[0].options.ifNoneMatch, true);
  const record = JSON.parse(objects[0].body);
  assert.equal(record.actor, SPECIALIST_AUDIT_ACTOR);
  assert.equal(record.event, SPECIALIST_AUDIT_EVENT);
  assert.deepEqual(record.data, metadata());
  assert.equal(pool.tables.audit_events[0].object_uri, objects[0].url);
  for (const secret of ['private document', 'private token', 'arguments', GATEWAY]) {
    assert.ok(!JSON.stringify([res.body, objects, pool.tables.audit_events]).includes(secret));
  }
});

test('only the gateway principal can ingest; tenant, hub, hub-agent, human, runner and anonymous callers refused', async () => {
  const { call, pool } = rig();
  for (const token of [HUB, 'tenant', 'agent', 'runner', 'eyJ.example.jwt', null]) {
    assert.ok(
      [401, 403].includes((await call('POST', '/api/specialist-audit', metadata(), token)).status),
    );
  }
  assert.equal(pool.tables.audit_events.length, 0);
  const disabled = createAuthenticator({ hubToken: HUB, lookupTenantToken: async () => null });
  await assert.rejects(
    disabled.authenticate({
      method: 'POST',
      url: '/api/specialist-audit',
      headers: { authorization: `Bearer ${GATEWAY}` },
    }),
    (e) => e.status === 401,
  );
  assert.throws(() => createAuthenticator({ hubToken: HUB, gatewayAuditToken: HUB }), /dedicated/);
});

test('dedicated token is denied on every other protected route, wrong method, unknown path and pre-auth hook', async () => {
  const { router, authenticator, call } = rig();
  for (const route of router.routes) {
    if (route.pattern === '/api/specialist-audit') continue;
    const url = route.pattern.replace(/:[a-z]+/gi, 'sample');
    assert.throws(
      () =>
        authenticator.assertGatewayAuditRoute({
          method: route.method,
          url,
          headers: { authorization: `Bearer ${GATEWAY}` },
        }),
      (e) => e.status === 403,
      `${route.method} ${route.pattern}`,
    );
  }
  for (const [method, url] of [
    ['GET', '/api/specialist-audit'],
    ['GET', '/api/unknown'],
    ['POST', '/api/example-hook'],
    ['POST', '/api/tenants/sample/audit'],
    ['GET', '/api/tenants/sample/audit'],
  ]) {
    assert.equal((await call(method, url, {})).status, 403);
  }
});

test('ingest validates metadata identifiers, states, sizes, enums and known tenants', async () => {
  const { call, pool } = rig();
  for (const invalid of [
    { requestId: ['65de88eb-a45b-4054-8954-8dd39aa37f90'] },
    { specialist: ['website'] },
    { tenant: null },
    { tenant: '../other' },
    { specialist: '' },
    { persona: 'bad persona' },
    { actor: 'hub-agent' },
    { via: 'runner' },
    { turn: 'a'.repeat(129) },
    { sourceMessage: 'document content here' },
    { decision: 'invented' },
    { status: 999 },
    { sourceReadAttempts: -1 },
    { actorState: 'anything' },
    { actorState: 'dropped', reason: 'invented' },
    { actorState: 'no-actor', reason: 'no-actor' },
    { content: 'x'.repeat(4097) },
  ]) {
    assert.equal(
      (await call('POST', '/api/specialist-audit', metadata(invalid))).status,
      400,
      JSON.stringify(invalid).slice(0, 100),
    );
  }
  assert.equal(
    (await call('POST', '/api/specialist-audit', metadata({ tenant: 'unknown' }))).status,
    404,
  );
  assert.equal(pool.tables.audit_events.length, 0);
});

test('tenant query uses only trusted rows, cannot forge via ordinary audit, and isolates tenants', async () => {
  const { call, audit } = rig();
  await call('POST', '/api/specialist-audit', metadata());
  await call('POST', '/api/specialist-audit', metadata({ tenant: 'other' }));
  const forged = await call(
    'POST',
    '/api/tenants/sample/audit',
    {
      event: SPECIALIST_AUDIT_EVENT,
      actor: SPECIALIST_AUDIT_ACTOR,
      data: metadata({ specialist: 'forged' }),
    },
    'tenant',
  );
  assert.equal(forged.status, 201);
  assert.notEqual(forged.body.actor, SPECIALIST_AUDIT_ACTOR);
  const listed = await call(
    'GET',
    '/api/tenants/sample/specialist-audit?actor=sidecar&tenant=other',
    undefined,
    'tenant',
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.events.length, 1);
  assert.equal(listed.body.events[0].specialist, 'website');
  assert.equal(listed.body.events[0].tenant, 'sample');
  assert.equal(
    (await call('GET', '/api/tenants/other/specialist-audit', undefined, 'tenant')).status,
    403,
  );
  assert.equal(
    (await call('GET', '/api/tenants/sample/specialist-audit', undefined, null)).status,
    401,
  );
  // Even a corrupt historical row is projected on read and a mismatched payload tenant is excluded.
  await audit.append({
    slug: 'sample',
    event: SPECIALIST_AUDIT_EVENT,
    actor: SPECIALIST_AUDIT_ACTOR,
    data: metadata({ tenant: 'other', content: 'never returned' }),
  });
  assert.equal(
    (await call('GET', '/api/tenants/sample/specialist-audit', undefined, 'tenant')).body.events
      .length,
    1,
  );
});

test('weekly digest derives per-specialist read counts from real ingested records, excluding mutations/protocol and forged rows', async () => {
  const { call, pool, audit } = rig();
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  for (const patch of [
    { sourceReadAttempts: 2 },
    { actorState: 'dropped', reason: 'passthrough-off' },
    { actorState: 'no-actor', reason: 'no-actor', actor: null },
    { sourceReadAttempts: 0 },
    { decision: 'deny:policy', status: 403 },
    { tenant: 'other', specialist: 'writer', persona: 'writer' },
  ]) {
    assert.equal((await call('POST', '/api/specialist-audit', metadata(patch))).status, 201);
  }
  await call(
    'POST',
    '/api/tenants/sample/audit',
    { event: SPECIALIST_AUDIT_EVENT, data: metadata({ sourceReadAttempts: 1000 }) },
    'tenant',
  );
  await audit.append({
    slug: 'sample',
    event: SPECIALIST_AUDIT_EVENT,
    actor: SPECIALIST_AUDIT_ACTOR,
    data: metadata(),
    at: '2001-01-01',
  });
  const digest = new Digest({
    pool,
    audit,
    github: { listMergedPullRequests: async () => [] },
    config: { repos: ['example/platform'], specialistAuditIngestConfigured: true },
  });
  const built = await digest.build({ since, until: new Date(Date.now() + 1000).toISOString() });
  assert.deepEqual(
    built.specialistActorReads.find((r) => r.tenant === 'sample'),
    {
      tenant: 'sample',
      specialist: 'website',
      sourceReadAttempts: 5,
      actorReads: 2,
      droppedActorReads: 1,
      noActorReads: 1,
      deniedReads: 1,
    },
  );
  assert.equal(built.specialistActorReads.length, 2);
  assert.match(built.text, /sample\/website: 2 actor attempts, 1 dropped, 1 no actor/);
  assert.match(built.text, /Control API:/);
});

test('digest counts use stable keyset paging beyond the normal event cap', async () => {
  const { pool, audit } = rig();
  for (let n = 0; n < 1002; n++)
    await audit.append({
      slug: 'sample',
      event: SPECIALIST_AUDIT_EVENT,
      actor: SPECIALIST_AUDIT_ACTOR,
      data: specialistAuditMetadata(metadata()),
      at: '2026-11-02T12:00:00Z',
    });
  const counts = await specialistAuditCounts(pool, '2026-11-01T00:00:00Z', '2026-11-03T00:00:00Z');
  assert.equal(counts[0].actorReads, 1002);
  assert.ok(pool.log.some((q) => q.includes('id < $6')));
  await audit.append({
    slug: 'sample',
    event: 'runner.succeeded',
    actor: 'control-api',
    data: {},
    at: '2026-11-01T12:00:00Z',
  });
  const digest = new Digest({
    pool,
    audit,
    github: { listMergedPullRequests: async () => [] },
    config: { repos: ['example/platform'], specialistAuditIngestConfigured: true },
  });
  const built = await digest.build({
    since: '2026-11-01T00:00:00Z',
    until: '2026-11-03T00:00:00Z',
  });
  assert.equal(
    built.events.byResource.runner.total,
    1,
    'new specialist rows must not crowd standard events out of their limit',
  );
  assert.equal(built.specialistActorReads[0].actorReads, 1002);
});

test('dedicated credential file/env wiring is opt-in, file wins and invalid configuration fails closed', () => {
  const base = { HUB_TOKEN: HUB, DB_HOST: 'example', DB_PASSWORD: 'synthetic' };
  assert.equal(loadConfig(base).gatewayAuditToken, '');
  assert.equal(loadConfig({ ...base, GATEWAY_AUDIT_TOKEN: GATEWAY }).gatewayAuditToken, GATEWAY);
  for (const token of [
    HUB,
    'short',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    'axh_example_' + 'x'.repeat(48),
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    'axt_example_' + 'x'.repeat(48),
  ]) {
    assert.throws(() => loadConfig({ ...base, GATEWAY_AUDIT_TOKEN: token }), /dedicated/);
  }
  const dir = mkdtempSync(join(tmpdir(), 'specialist-audit-'));
  const file = join(dir, 'token');
  try {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    writeFileSync(file, GATEWAY + '\n');
    assert.equal(
      loadConfig({ ...base, GATEWAY_AUDIT_TOKEN_FILE: file, GATEWAY_AUDIT_TOKEN: HUB })
        .gatewayAuditToken,
      GATEWAY,
    );
    writeFileSync(file, '');
    assert.throws(() => loadConfig({ ...base, GATEWAY_AUDIT_TOKEN_FILE: file }), /dedicated/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('upstream HTTP 403 after gateway allow counts as a failed/refused actor read attempt', async () => {
  const { call, pool } = rig();
  assert.equal(
    (await call('POST', '/api/specialist-audit', metadata({ status: 403, decision: 'allow' })))
      .status,
    201,
  );
  const counts = await specialistAuditCounts(
    pool,
    new Date(Date.now() - 1000).toISOString(),
    new Date(Date.now() + 1000).toISOString(),
  );
  assert.equal(counts[0].sourceReadAttempts, 1);
  assert.equal(counts[0].actorReads, 1, 'identity was attempted, not proof of document access');
  assert.equal(counts[0].deniedReads, 1);
});

test('read metadata and digest distinguish disabled ingest from configured empty collection', async () => {
  for (const ingestConfigured of [false, true]) {
    const { call, pool, audit } = rig({ ingestConfigured });
    const listed = await call('GET', '/api/tenants/sample/specialist-audit', undefined, 'tenant');
    assert.equal(listed.body.ingestConfigured, ingestConfigured);
    assert.deepEqual(listed.body.events, []);
    const digest = new Digest({
      pool,
      audit,
      github: { listMergedPullRequests: async () => [] },
      config: { repos: ['example/platform'], specialistAuditIngestConfigured: ingestConfigured },
    });
    const built = await digest.build({
      since: new Date(Date.now() - 86400000).toISOString(),
      until: new Date().toISOString(),
    });
    assert.equal(built.specialistAuditIngestConfigured, ingestConfigured);
    assert.match(built.text, ingestConfigured ? /ingest configured/ : /ingest not configured/);
    assert.match(built.text, /does not establish that no reads occurred/);
  }
});
