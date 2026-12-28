// Secret entry (Casey, 2026-10-09): POST /api/secrets/:name/value. A person (hub-admin, or a spoke-admin for its own
// tenant) adds a version holding a value they typed, to (a) a human placeholder or (b) a declared integration
// credential, after a one-use confirmation bound to the person, the action and the name. The value is write-only:
// never in a response, a log line, an audit record or an error. Agents and service tokens are refused.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { OidcVerifier } from '../src/oidc.js';
import { SPOKE_ADMIN_SCOPES, scopesForHumanRole, scopesForRole } from '../src/scopes.js';
import {
  labelSafe,
  parseProvisionPolicy,
  Secrets,
  VALUE_ACTION,
  VALUE_MAX_BYTES,
  VALUE_RATE_PER_HOUR,
  validateValueInput,
  valuePayloadHash,
  valueResource,
  valueSizeBucket,
} from '../src/secrets.js';
import { FakeAudit, FakeGcp } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const HUB_VALUES = `
mcp:
  servers:
    serpapi:
      tenants: [acme, hub]
    outlook:
      tenants: [acme]
`;
const POLICY = { platformNames: ['platform--hub-agents--*'] };

const hubAdmin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  slug: null,
  email: 'casey@example.test',
  subject: 'sub-casey',
  client: 'pulse',
  scopes: scopesForHumanRole('hub-admin'),
};
const spokeAdmin = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  slug: 'acme',
  email: 'lead@acme.example',
  subject: 'sub-lead',
  client: 'pulse',
  scopes: [...SPOKE_ADMIN_SCOPES],
};
const tenantHubAdmin = { ...hubAdmin, binding: 'tenant:acme', slug: 'acme', subject: 'sub-tha' };
const agentAdmin = {
  kind: 'hub-agent',
  persona: 'carlos',
  role: 'admin',
  scopes: scopesForRole('admin'),
};
const hubToken = { kind: 'hub', slug: null };
const tenantToken = { kind: 'tenant', slug: 'acme', scopes: [] };
const runner = { kind: 'runner', slug: 'acme', runnerId: 'r1', scopes: [] };

// Fixture values are plain words (gitleaks runs in CI); SENTINEL is the value the leak checks look for.
const SENTINEL = 'fixture-value-sentinel-7c1e';

function seed(gcp) {
  gcp.secrets['tenant--acme--WEBHOOK_TOKEN'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['tenant--acme--LEGACY_KEY'] = { labels: {}, versions: ['fixture-value-one'] };
  gcp.secrets['tenant--acme--SIGNING_KEY'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'generate' },
    versions: ['fixture-value-two'],
  };
  gcp.secrets['tenant--other--WEBHOOK_TOKEN'] = {
    labels: { 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['platform--hub-agents--VENDOR_KEY'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['platform--hub--OPENAI_KEY'] = {
    labels: { 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['platform--control-api--HUB_TOKEN'] = {
    labels: { 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['int--crm--acme--API_KEY'] = { labels: { 'axle-kind': 'placeholder' }, versions: [] };
  gcp.secrets['int--outlook--acme--CLIENT_ID'] = {
    labels: { 'migrated-from': 'legacy' },
    versions: ['fixture-value-three'],
  };
  gcp.secrets['int--serpapi--acme--SERPAPI_API_KEY_OLD'] = {
    labels: {},
    versions: ['fixture-value-four'],
  };
  gcp.secrets['admin--OPENAI_API_KEY'] = { labels: { 'axle-kind': 'placeholder' }, versions: [] };
}

function build() {
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  seed(gcp);
  const github = { getFile: async () => ({ text: HUB_VALUES }) };
  const tenants = {
    get: async (slug) => (['acme', 'other', 'hub'].includes(slug) ? { slug } : null),
  };
  const secrets = new Secrets({
    gcp,
    audit,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    policy: parseProvisionPolicy(JSON.stringify(POLICY)),
    hubSlug: 'hub',
  });
  const confirmations = new ConfirmationStore();
  // Same binding as app.js: a confirmation accepted by this person for this action and name.
  const confirm = (principal, name) => {
    const c = confirmations.create({
      subject: principal.subject,
      action: VALUE_ACTION,
      payloadHash: valuePayloadHash(name),
      resource: valueResource(name),
    });
    confirmations.accept({ id: c.id, subject: principal.subject });
    return c.id;
  };
  const consumer = (principal) => ({
    consumeConfirmation: async (name, id) =>
      confirmations.consume({
        id,
        subject: principal.subject,
        action: VALUE_ACTION,
        payloadHash: valuePayloadHash(name),
        resource: valueResource(name),
      }),
  });
  const write = (principal, name, value = SENTINEL, extra = {}) =>
    secrets.setValue(
      name,
      { value, confirmationId: confirm(principal, name), ...extra },
      principal,
      consumer(principal),
    );
  return { audit, gcp, secrets, confirmations, confirm, consumer, write };
}

const rejectsWith = (p, status, re) =>
  assert.rejects(
    p,
    (e) =>
      e.status === status && (!re || re.test(e.message)) && !String(e.message).includes(SENTINEL),
  );

test('input: value required, string, non-blank, at most 16 KiB; unknown fields refused without quoting the value', () => {
  assert.equal(VALUE_MAX_BYTES, 16384);
  assert.deepEqual(
    validateValueInput({ value: SENTINEL, confirmationId: `cnf_${'a'.repeat(32)}` }),
    { value: SENTINEL, confirmationId: `cnf_${'a'.repeat(32)}`, note: '' },
  );
  for (const [body, re] of [
    [null, /object/],
    [[], /object/],
    [{}, /value must be a string/],
    [{ value: 5 }, /string/],
    [{ value: '   ' }, /empty/],
    [{ value: SENTINEL, confirmationId: 'cnf_x' }, /malformed/],
  ]) {
    assert.throws(
      () => validateValueInput(body),
      (e) => e.status === 400 && re.test(e.message),
    );
  }
  assert.throws(
    () => validateValueInput({ value: 'x'.repeat(VALUE_MAX_BYTES + 1) }),
    (e) => e.status === 413,
  );
  assert.throws(
    () => validateValueInput({ value: 'é'.repeat(VALUE_MAX_BYTES / 2 + 1) }),
    (e) => e.status === 413,
    'bytes, not characters',
  );
  assert.throws(
    () => validateValueInput({ value: SENTINEL, secret: SENTINEL, name: 'x' }),
    (e) => e.status === 400 && /unknown field/.test(e.message) && !e.message.includes(SENTINEL),
  );
  // A note that holds the value is dropped; control characters are flattened; notes are capped.
  assert.equal(validateValueInput({ value: SENTINEL, note: `pasted ${SENTINEL} here` }).note, '');
  assert.equal(
    validateValueInput({ value: SENTINEL, note: 'rotated\nfor the new app' }).note,
    'rotated for the new app',
  );
  assert.equal(validateValueInput({ value: SENTINEL, note: 'n'.repeat(900) }).note.length, 300);
});

test('helpers: the confirmation is bound to the action and the name only; size buckets are coarse; labels are label-safe', () => {
  assert.notEqual(valuePayloadHash('tenant--acme--A'), valuePayloadHash('tenant--acme--B'));
  assert.equal(valuePayloadHash('tenant--acme--A'), valuePayloadHash('tenant--acme--A'));
  assert.equal(valueResource('tenant--acme--A'), 'secret:tenant--acme--A');
  assert.deepEqual([1, 64, 65, 1024, 1025, 16384].map(valueSizeBucket), [
    'up-to-64B',
    'up-to-64B',
    'up-to-1KiB',
    'up-to-1KiB',
    'up-to-16KiB',
    'up-to-16KiB',
  ]);
  assert.equal(labelSafe('Casey.M@Example.test'), 'casey-m-at-example-test');
  assert.match(labelSafe('x'.repeat(200)), /^[a-z0-9_-]{1,63}$/);
  assert.equal(labelSafe(''), 'unknown');
});

test('hub-admin: placeholder fills (tenant--, platform--, int--), refills, and integration credentials (created with human labels)', async () => {
  const { gcp, audit, write } = build();
  const t = await write(hubAdmin, 'tenant--acme--WEBHOOK_TOKEN');
  assert.deepEqual(Object.keys(t).sort(), ['createdAt', 'name', 'version']);
  assert.deepEqual(
    { name: t.name, version: t.version },
    { name: 'tenant--acme--WEBHOOK_TOKEN', version: '1' },
  );
  assert.ok(Number.isFinite(Date.parse(t.createdAt)));
  assert.equal(
    (await write(hubAdmin, 'tenant--acme--WEBHOOK_TOKEN', 'fixture-value-five')).version,
    '2',
    'a placeholder can be refilled',
  );
  assert.equal((await write(hubAdmin, 'platform--hub-agents--VENDOR_KEY')).version, '1');
  assert.equal(
    (await write(hubAdmin, 'int--crm--acme--API_KEY')).version,
    '1',
    'int-- placeholder',
  );
  // Rule (b): absent, declared, catalogued -> created with the human labels, then the value.
  const created = await write(hubAdmin, 'int--outlook--acme--CLIENT_SECRET');
  assert.equal(created.version, '1');
  assert.deepEqual(gcp.secrets['int--outlook--acme--CLIENT_SECRET'].labels, {
    'axle-managed-by': 'control-api',
    'axle-kind': 'human',
    'axle-prefix': 'int',
    'axle-integration': 'outlook',
    'axle-tenant': 'acme',
    'axle-entered-by': 'casey-at-example-test',
  });
  // Rule (b) on an existing (migrated, unlabelled) credential: a new version, labels untouched.
  assert.equal((await write(hubAdmin, 'int--outlook--acme--CLIENT_ID')).version, '2');
  assert.deepEqual(gcp.secrets['int--outlook--acme--CLIENT_ID'].labels, {
    'migrated-from': 'legacy',
  });
  // Hub-scoped integration credential.
  assert.equal((await write(hubAdmin, 'int--serpapi--hub--SERPAPI_API_KEY')).version, '1');
  const set = audit.events.filter((e) => e.event === 'secret.value.set');
  assert.equal(set.length, 7);
  const ev = set.find((e) => e.subject === 'int--outlook--acme--CLIENT_SECRET');
  assert.equal(ev.slug, 'acme');
  assert.equal(ev.actor, 'human:casey@example.test via pulse');
  assert.deepEqual(ev.data, {
    name: 'int--outlook--acme--CLIENT_SECRET',
    family: 'int',
    server: 'outlook',
    tenant: 'acme',
    mode: 'integration',
    version: '1',
    created: true,
    size: 'up-to-64B',
  });
  assert.equal(set.find((e) => e.subject === 'platform--hub-agents--VENDOR_KEY').slug, 'hub');
  assert.equal(
    set.find((e) => e.subject === 'tenant--acme--WEBHOOK_TOKEN').data.mode,
    'placeholder',
  );
});

test('refused names: admin--, protected, generated, plain tenant--/int-- secrets, undeclared keys, unknown servers and tenants', async () => {
  const { write, audit, gcp } = build();
  await rejectsWith(write(hubAdmin, 'admin--OPENAI_API_KEY'), 403, /outside/);
  await rejectsWith(write(hubAdmin, 'platform--hub--OPENAI_KEY'), 403, /protected/);
  await rejectsWith(write(hubAdmin, 'platform--control-api--HUB_TOKEN'), 403, /protected/);
  await rejectsWith(write(hubAdmin, 'tenant--acme--SIGNING_KEY'), 409, /secret-rotate/);
  await rejectsWith(write(hubAdmin, 'tenant--acme--LEGACY_KEY'), 409, /only placeholders/);
  await rejectsWith(
    write(hubAdmin, 'int--serpapi--acme--SERPAPI_API_KEY_OLD'),
    409,
    /only placeholders/,
  );
  await rejectsWith(write(hubAdmin, 'tenant--acme--NEW_KEY'), 404, /no placeholder/);
  await rejectsWith(write(hubAdmin, 'platform--hub-agents--NEW_KEY'), 404, /no placeholder/);
  await rejectsWith(
    write(hubAdmin, 'int--outlook--acme--NOT_A_KEY'),
    404,
    /not a declared credential/,
  );
  await rejectsWith(
    write(hubAdmin, 'int--aws--acme--AWS_ACCESS_KEY_ID'),
    404,
    /not in the fleet MCP catalog/,
  );
  await rejectsWith(write(hubAdmin, 'int--outlook--ghost--CLIENT_ID'), 404, /unknown tenant/);
  await rejectsWith(write(hubAdmin, 'tenant--acme--lower'), 403, /outside/);
  await rejectsWith(write(hubAdmin, '../tenant--acme--WEBHOOK_TOKEN'), 403, /outside/);
  // Nothing was written, every refusal is on the audit stream without a value.
  assert.deepEqual(gcp.secrets['tenant--acme--SIGNING_KEY'].versions, ['fixture-value-two']);
  assert.equal(gcp.secrets['int--outlook--acme--NOT_A_KEY'], undefined);
  assert.ok(audit.events.filter((e) => e.event === 'secret.value_denied').length >= 13);
  assert.ok(!JSON.stringify(audit.events).includes(SENTINEL));
});

test('spoke-admin: its own int-- credentials and tenant-- placeholders only', async () => {
  const { write, gcp } = build();
  assert.equal((await write(spokeAdmin, 'int--serpapi--acme--SERPAPI_API_KEY')).version, '1');
  assert.equal(
    gcp.secrets['int--serpapi--acme--SERPAPI_API_KEY'].labels['axle-entered-by'],
    'lead-at-acme-example',
  );
  assert.equal(
    (await write(spokeAdmin, 'int--crm--acme--API_KEY')).version,
    '1',
    'its int-- placeholder',
  );
  assert.equal(
    (await write(spokeAdmin, 'tenant--acme--WEBHOOK_TOKEN')).version,
    '1',
    'its tenant-- placeholder',
  );
  await rejectsWith(write(spokeAdmin, 'tenant--other--WEBHOOK_TOKEN'), 403, /another tenant/);
  await rejectsWith(write(spokeAdmin, 'int--serpapi--hub--SERPAPI_API_KEY'), 403, /another tenant/);
  await rejectsWith(write(spokeAdmin, 'platform--hub-agents--VENDOR_KEY'), 403, /hub admin/);
  await rejectsWith(
    write(spokeAdmin, 'tenant--acme--LEGACY_KEY'),
    409,
    /tenant-- placeholders only/,
  );
  await rejectsWith(write(spokeAdmin, 'tenant--acme--SIGNING_KEY'), 409, /secret-rotate/);
  await rejectsWith(write(spokeAdmin, 'admin--OPENAI_API_KEY'), 403);
});

test('principals: agents, the hub token, tenant and runner tokens, scope-less and tenant-bound hub-admins are refused and audited', async () => {
  const { secrets, audit, gcp } = build();
  const body = { value: SENTINEL, confirmationId: `cnf_${'c'.repeat(32)}` };
  for (const p of [
    agentAdmin,
    hubToken,
    tenantToken,
    runner,
    tenantHubAdmin,
    { ...hubAdmin, scopes: [] },
    { ...spokeAdmin, role: 'spoke-user' },
    { ...spokeAdmin, binding: 'hub' },
  ]) {
    await rejectsWith(
      secrets.setValue('tenant--acme--WEBHOOK_TOKEN', body, p, {
        consumeConfirmation: async () => assert.fail('no confirmation for a refused principal'),
      }),
      403,
    );
    await rejectsWith(secrets.previewValueWrite('int--serpapi--acme--SERPAPI_API_KEY', p), 403);
  }
  // An agent with a malformed body is still refused as an agent (the principal check runs first).
  await rejectsWith(
    secrets.setValue('tenant--acme--WEBHOOK_TOKEN', { value: 5 }, agentAdmin, {
      consumeConfirmation: async () => {},
    }),
    403,
    /agent and service tokens/,
  );
  assert.deepEqual(gcp.secrets['tenant--acme--WEBHOOK_TOKEN'].versions, []);
  const denied = audit.events.filter((e) => e.event === 'secret.value_denied');
  assert.ok(denied.some((e) => e.actor === 'hub-agent:carlos'));
  assert.ok(denied.some((e) => e.actor === 'hub'));
  assert.ok(!JSON.stringify(audit.events).includes(SENTINEL));
});

test('confirmation: required, consumed after the name rules, and refused for another name or person', async () => {
  const { secrets, confirm, consumer, gcp } = build();
  const name = 'tenant--acme--WEBHOOK_TOKEN';
  await rejectsWith(
    secrets.setValue(name, { value: SENTINEL }, hubAdmin, consumer(hubAdmin)),
    403,
    /confirmation required/,
  );
  const other = confirm(hubAdmin, 'int--crm--acme--API_KEY');
  await assert.rejects(
    secrets.setValue(
      name,
      { value: SENTINEL, confirmationId: other },
      hubAdmin,
      consumer(hubAdmin),
    ),
    /does not match this action/,
  );
  const someoneElse = confirm(spokeAdmin, name);
  await assert.rejects(
    secrets.setValue(
      name,
      { value: SENTINEL, confirmationId: someoneElse },
      hubAdmin,
      consumer(hubAdmin),
    ),
    /does not match/,
  );
  const ok = confirm(hubAdmin, name);
  await secrets.setValue(
    name,
    { value: SENTINEL, confirmationId: ok },
    hubAdmin,
    consumer(hubAdmin),
  );
  await assert.rejects(
    secrets.setValue(name, { value: SENTINEL, confirmationId: ok }, hubAdmin, consumer(hubAdmin)),
    /already used/,
  );
  assert.equal(gcp.secrets[name].versions.length, 1);
});

test('preview: what happens and the audit event, never a value', async () => {
  const { secrets } = build();
  const p = await secrets.previewValueWrite('int--outlook--acme--CLIENT_SECRET', hubAdmin);
  assert.deepEqual(
    { ...p, effect: undefined },
    {
      name: 'int--outlook--acme--CLIENT_SECRET',
      family: 'int',
      server: 'outlook',
      tenant: 'acme',
      mode: 'integration',
      exists: false,
      versionCount: 0,
      effect: undefined,
      auditEvent: 'secret.value.set',
      auditStream: 'acme',
    },
  );
  assert.match(p.effect, /Creates the outlook credential CLIENT_SECRET for acme/);
  assert.match(p.effect, /write-only: nobody can view it in Pulse after saving/);
  const q = await secrets.previewValueWrite('platform--hub-agents--VENDOR_KEY', hubAdmin);
  assert.equal(q.mode, 'placeholder');
  assert.equal(q.tenant, null);
  assert.equal(q.auditStream, 'hub');
  const r = await secrets.previewValueWrite('int--outlook--acme--CLIENT_ID', hubAdmin);
  assert.equal(r.exists, true);
  assert.equal(r.versionCount, 1);
});

test('Secret Manager failures: 502 with no value and no upstream text; the failure is audited', async () => {
  const { write, gcp, audit } = build();
  gcp.addSecretVersion = async (name) => {
    throw new Error(`secret addVersion ${name} -> 403`);
  };
  await rejectsWith(write(hubAdmin, 'tenant--acme--WEBHOOK_TOKEN'), 502, /nothing was stored/);
  assert.ok(
    audit.events.some((e) => e.event === 'secret.value_failed' && e.data.stage === 'addVersion'),
  );
  gcp.getSecret = async () => {
    throw new Error('boom');
  };
  await rejectsWith(write(hubAdmin, 'tenant--acme--WEBHOOK_TOKEN'), 502, /could not be read/);
  assert.ok(!JSON.stringify(audit.events).includes(SENTINEL));
});

test('rate limit: 60 attempts per person per hour, denied ones included', async () => {
  const { secrets, consumer } = build();
  const p = { ...hubAdmin, subject: 'sub-rate' };
  for (let i = 0; i < VALUE_RATE_PER_HOUR; i += 1)
    await assert.rejects(
      secrets.setValue('tenant--acme--LEGACY_KEY', { value: SENTINEL }, p, consumer(p)),
      (e) => e.status === 409,
    );
  await rejectsWith(
    secrets.setValue('tenant--acme--WEBHOOK_TOKEN', { value: SENTINEL }, p, consumer(p)),
    429,
  );
  // Another person is unaffected.
  await rejectsWith(
    secrets.setValue(
      'tenant--acme--WEBHOOK_TOKEN',
      { value: SENTINEL },
      hubAdmin,
      consumer(hubAdmin),
    ),
    403,
    /confirmation required/,
  );
});

test('property: across names, principals and outcomes, the value never appears in a response, error, audit record or log line', async () => {
  const lines = [];
  const orig = process.stdout.write.bind(process.stdout);
  // Record and pass through: the test runner itself reports over stdout.
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return orig(chunk, ...rest);
  };
  const seen = [];
  try {
    const names = [
      'tenant--acme--WEBHOOK_TOKEN',
      'tenant--acme--SIGNING_KEY',
      'tenant--acme--LEGACY_KEY',
      'int--outlook--acme--CLIENT_SECRET',
      'int--outlook--acme--NOT_A_KEY',
      'admin--OPENAI_API_KEY',
      'platform--hub--OPENAI_KEY',
      'platform--hub-agents--VENDOR_KEY',
      'int--serpapi--acme--SERPAPI_API_KEY',
    ];
    const principals = [hubAdmin, spokeAdmin, agentAdmin, hubToken, tenantToken];
    for (let i = 0; i < 6; i += 1) {
      const value = `${SENTINEL}-${i}-${'q'.repeat(i * 7)}`;
      const { secrets, confirm, consumer, audit, gcp } = build();
      if (i === 3)
        gcp.addSecretVersion = async () => {
          throw new Error('addVersion -> 500');
        };
      for (const name of names) {
        for (const p of principals) {
          let confirmationId;
          try {
            confirmationId = p.kind === 'human' ? confirm(p, name) : `cnf_${'d'.repeat(32)}`;
          } catch {
            confirmationId = `cnf_${'d'.repeat(32)}`;
          }
          for (const body of [
            { value, confirmationId },
            { value, confirmationId, note: `note ${value}` },
            { value, confirmationId, extra: value },
          ]) {
            try {
              seen.push(JSON.stringify(await secrets.setValue(name, body, p, consumer(p))));
            } catch (e) {
              seen.push(
                JSON.stringify({ status: e.status, message: e.message, details: e.details }),
              );
            }
            try {
              seen.push(JSON.stringify(await secrets.previewValueWrite(name, p)));
            } catch (e) {
              seen.push(JSON.stringify({ status: e.status, message: e.message }));
            }
          }
        }
      }
      seen.push(JSON.stringify(audit.events));
      // Secret Manager is the one place the value goes.
      if (i !== 3)
        assert.ok(
          Object.values(gcp.secrets).some((s) => s.versions.includes(value)),
          'the value reached Secret Manager',
        );
    }
  } finally {
    process.stdout.write = orig;
  }
  const all = seen.join('\n') + lines.join('');
  assert.ok(seen.length > 500);
  assert.ok(!all.includes(SENTINEL), 'the value leaked');
});

// ---- over node:http with real token verification ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-sv');
const acmeKey = makeKey('RS256', 'acme-sv');
const agent = mintHubAgentToken('carlos');

async function withServer(fn) {
  const { gcp, audit, secrets } = build();
  const confirmations = new ConfirmationStore();
  const reqs = { 'req-acme': { id: 'req-acme', slug: 'acme', status: 'needs-human' } };
  const router = buildRouter({
    tenants: {
      mustExist: async (slug) => ({ slug }),
      get: async (slug) => ({ slug }),
      list: async () => [],
    },
    directives: {},
    telemetry: {},
    tokens: {},
    breakglass: {},
    audit: { list: async () => [], append: async (e) => e },
    requests: { get: async (id) => reqs[id] || null, list: async () => [] },
    secrets,
    confirmations,
  });
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) =>
      h === agent.hash
        ? {
            id: 'k',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'admin',
            persona: 'carlos',
            scopes: scopesForRole('admin'),
          }
        : null,
    oidc: verifier,
  });
  const lines = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return orig(chunk, ...rest);
  };
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body, raw) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn({ call, gcp, audit, lines });
  } finally {
    server.close();
    process.stdout.write = orig;
  }
}

const casey = () => mint(hubKey, claims({ azp: 'pulse' }));
const lead = () =>
  mint(
    acmeKey,
    claims({
      iss: ACME_ISSUER,
      email: 'lead@acme.example',
      sub: 'sub-lead-acme',
      groups: ['/spoke-admins'],
      azp: 'pulse',
    }),
  );
const acmeOperator = () =>
  mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'it@acme.example', sub: 'sub-it-acme' }));

async function enter(call, token, name, value, note) {
  const made = await call(token, 'POST', '/api/confirmations', { action: VALUE_ACTION, name });
  if (made.status !== 200) return { step: 'confirm', ...made };
  const acc = await call(token, 'POST', `/api/confirmations/${made.body.id}/accept`, {});
  if (acc.status !== 200) return { step: 'accept', ...acc };
  return {
    step: 'write',
    preview: made.body.preview,
    ...(await call(token, 'POST', `/api/secrets/${encodeURIComponent(name)}/value`, {
      value,
      confirmationId: made.body.id,
      ...(note ? { note } : {}),
    })),
  };
}

test('http: a hub-admin previews, confirms and writes; the answer is name, version and time; nothing echoes the value', async () => {
  await withServer(async ({ call, gcp, audit, lines }) => {
    const out = await enter(
      call,
      casey(),
      'int--outlook--acme--CLIENT_SECRET',
      SENTINEL,
      'new app registration',
    );
    assert.equal(out.status, 201, out.text);
    assert.deepEqual(Object.keys(out.body).sort(), ['createdAt', 'name', 'version']);
    assert.equal(out.body.version, '1');
    assert.equal(out.preview.mode, 'integration');
    assert.deepEqual(gcp.secrets['int--outlook--acme--CLIENT_SECRET'].versions, [SENTINEL]);
    const ev = audit.events.find((e) => e.event === 'secret.value.set');
    assert.equal(ev.actor, 'human:casey@example.test via pulse');
    assert.equal(ev.data.note, 'new app registration');
    // Errors on the same route never quote the value.
    const bad = await call(
      casey(),
      'POST',
      '/api/secrets/int--outlook--acme--CLIENT_SECRET/value',
      { value: SENTINEL, confirmationId: 'nope' },
    );
    assert.equal(bad.status, 400);
    const big = await call(
      casey(),
      'POST',
      '/api/secrets/int--outlook--acme--CLIENT_SECRET/value',
      { value: `${SENTINEL}${'x'.repeat(VALUE_MAX_BYTES)}` },
    );
    assert.equal(big.status, 413);
    const broken = await call(
      casey(),
      'POST',
      '/api/secrets/int--outlook--acme--CLIENT_SECRET/value',
      null,
      `{"value":"${SENTINEL}"`,
    );
    assert.equal(broken.status, 400);
    for (const r of [out, bad, big, broken]) assert.ok(!r.text.includes(SENTINEL));
    assert.ok(!lines.join('').includes(SENTINEL), 'request logs never carry the value');
    assert.ok(!JSON.stringify(audit.events).includes(SENTINEL));
    assert.ok(
      lines.some(
        (l) =>
          l.includes('/api/secrets/int--outlook--acme--CLIENT_SECRET/value') &&
          l.includes('"status":201'),
      ),
    );
  });
});

test('http: confirmation is required, bound to the name and the person, and one-use', async () => {
  await withServer(async ({ call, gcp }) => {
    const name = 'tenant--acme--WEBHOOK_TOKEN';
    const none = await call(casey(), 'POST', `/api/secrets/${name}/value`, { value: SENTINEL });
    assert.equal(none.status, 403);
    assert.match(none.body.error, /confirmation required/);
    // Confirmation for another name.
    const other = await call(casey(), 'POST', '/api/confirmations', {
      action: VALUE_ACTION,
      name: 'int--crm--acme--API_KEY',
    });
    await call(casey(), 'POST', `/api/confirmations/${other.body.id}/accept`, {});
    assert.equal(
      (
        await call(casey(), 'POST', `/api/secrets/${name}/value`, {
          value: SENTINEL,
          confirmationId: other.body.id,
        })
      ).status,
      403,
    );
    // Not accepted yet.
    const fresh = await call(casey(), 'POST', '/api/confirmations', { action: VALUE_ACTION, name });
    const notAccepted = await call(casey(), 'POST', `/api/secrets/${name}/value`, {
      value: SENTINEL,
      confirmationId: fresh.body.id,
    });
    assert.equal(notAccepted.status, 403);
    assert.match(notAccepted.body.error, /already used|not been accepted/);
    // Another person cannot accept or use it.
    const mine = await call(casey(), 'POST', '/api/confirmations', { action: VALUE_ACTION, name });
    assert.equal(
      (await call(lead(), 'POST', `/api/confirmations/${mine.body.id}/accept`, {})).status,
      403,
    );
    await call(casey(), 'POST', `/api/confirmations/${mine.body.id}/accept`, {});
    assert.equal(
      (
        await call(lead(), 'POST', `/api/secrets/${name}/value`, {
          value: SENTINEL,
          confirmationId: mine.body.id,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(casey(), 'POST', `/api/secrets/${name}/value`, {
          value: SENTINEL,
          confirmationId: mine.body.id,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await call(casey(), 'POST', `/api/secrets/${name}/value`, {
          value: SENTINEL,
          confirmationId: mine.body.id,
        })
      ).status,
      403,
      'one use',
    );
    assert.equal(gcp.secrets[name].versions.length, 1);
    // A refused name never gets a confirmation.
    const refused = await call(casey(), 'POST', '/api/confirmations', {
      action: VALUE_ACTION,
      name: 'admin--OPENAI_API_KEY',
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.id, undefined);
  });
});

test('http: a spoke-admin enters its own tenant credentials; other tenants, request confirmations and every other route stay refused', async () => {
  await withServer(async ({ call, gcp }) => {
    const ok = await enter(call, lead(), 'int--serpapi--acme--SERPAPI_API_KEY', SENTINEL);
    assert.equal(ok.status, 201, ok.text);
    assert.equal(
      gcp.secrets['int--serpapi--acme--SERPAPI_API_KEY'].labels['axle-entered-by'],
      'lead-at-acme-example',
    );
    const other = await enter(call, lead(), 'tenant--other--WEBHOOK_TOKEN', SENTINEL);
    assert.equal(other.step, 'confirm');
    assert.equal(other.status, 403);
    const platform = await enter(call, lead(), 'platform--hub-agents--VENDOR_KEY', SENTINEL);
    assert.equal(platform.status, 403);
    // No request decisions: the spoke-admin has no requests:approve.
    assert.equal(
      (
        await call(lead(), 'POST', '/api/confirmations', {
          action: 'request.approve',
          requestId: 'req-acme',
        })
      ).status,
      403,
    );
    // The secret-entry exception opens nothing else.
    for (const [m, p] of [
      ['GET', '/api/secrets?view=metadata'],
      ['GET', '/api/tenants/acme/audit'],
      ['POST', '/api/secrets'],
      ['POST', '/api/tenants/acme/secrets'],
      ['POST', '/api/requests/req-acme/approve'],
    ]) {
      assert.equal(
        (await call(lead(), m, p, m === 'POST' ? {} : undefined)).status,
        403,
        `${m} ${p}`,
      );
    }
    // A tenant-realm human that is not a spoke-admin is refused (no group -> 403 at sign-in).
    assert.equal(
      (
        await call(acmeOperator(), 'POST', '/api/confirmations', {
          action: VALUE_ACTION,
          name: 'int--serpapi--acme--SERPAPI_API_KEY',
        })
      ).status,
      403,
    );
  });
});

test('http: a spoke-admin enters its Microsoft 365 credentials (the Pulse Integrations batch) for its own slug only', async () => {
  await withServer(async ({ call, gcp, lines }) => {
    // One confirmation per name (there is no batch confirmation): TENANT_ID, CLIENT_ID, CLIENT_SECRET in turn.
    for (const key of ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET']) {
      const out = await enter(
        call,
        lead(),
        `int--outlook--acme--${key}`,
        `${SENTINEL}-${key.toLowerCase()}`,
      );
      assert.equal(out.status, 201, out.text);
      assert.equal(out.preview.mode, 'integration');
      assert.ok(!out.text.includes(SENTINEL));
    }
    assert.equal(gcp.secrets['int--outlook--acme--CLIENT_SECRET'].labels['axle-tenant'], 'acme');
    // Another tenant's names, by slug, never get a confirmation; nothing is created for them.
    for (const name of [
      'int--outlook--other--CLIENT_SECRET',
      'int--serpapi--other--SERPAPI_API_KEY',
    ]) {
      const r = await enter(call, lead(), name, SENTINEL);
      assert.equal(r.step, 'confirm');
      assert.equal(r.status, 403);
      assert.match(r.body.error, /another tenant/);
      assert.equal(gcp.secrets[name], undefined);
    }
    // A key the server does not declare is refused before any confirmation.
    const undeclared = await enter(call, lead(), 'int--outlook--acme--PASSWORD', SENTINEL);
    assert.equal(undeclared.step, 'confirm');
    assert.equal(undeclared.status, 404);
    assert.ok(!lines.join('').includes(SENTINEL));
  });
});

test('http: hub-agent tokens and the hub token cannot set values (agents never do)', async () => {
  await withServer(async ({ call, gcp, audit }) => {
    for (const token of [agent.token, HUB]) {
      assert.equal(
        (
          await call(token, 'POST', '/api/confirmations', {
            action: VALUE_ACTION,
            name: 'tenant--acme--WEBHOOK_TOKEN',
          })
        ).status,
        403,
      );
      const r = await call(token, 'POST', '/api/secrets/tenant--acme--WEBHOOK_TOKEN/value', {
        value: SENTINEL,
        confirmationId: `cnf_${'e'.repeat(32)}`,
      });
      assert.equal(r.status, 403);
      assert.match(r.body.error, /agent and service tokens/);
    }
    assert.deepEqual(gcp.secrets['tenant--acme--WEBHOOK_TOKEN'].versions, []);
    assert.ok(audit.events.filter((e) => e.event === 'secret.value_denied').length >= 2);
  });
});

test('requireHumanRoute: the spoke-admin exception covers exactly the three secret-entry routes', () => {
  const p = { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' };
  for (const [m, r] of [
    ['POST', '/api/confirmations'],
    ['POST', '/api/confirmations/:id/accept'],
    ['POST', '/api/secrets/:name/value'],
  ])
    assert.doesNotThrow(() => requireHumanRoute(p, m, r));
  for (const [m, r] of [
    ['GET', '/api/secrets'],
    ['POST', '/api/secrets'],
    ['POST', '/api/requests/:id/approve'],
    ['POST', '/api/tenants/:slug/breakglass'],
  ])
    assert.throws(
      () => requireHumanRoute(p, m, r, { slug: 'acme' }),
      (e) => e.status === 403,
    );
  // A hub-admin bound to a tenant realm does not reach the value route.
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'hub-admin', binding: 'tenant:acme' },
        'POST',
        '/api/secrets/:name/value',
      ),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() =>
    requireHumanRoute(
      { kind: 'human', role: 'hub-admin', binding: 'hub' },
      'POST',
      '/api/secrets/:name/value',
    ),
  );
});
