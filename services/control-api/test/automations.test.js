// Governed self-service scheduled automations tests (#2404).
// Covers:
//   - Policy default-off fail-closed & tenant allowlist + capability probe
//   - Hub persona (hub-agent) and spoke persona (tenant + x-axle-persona) full lifecycle
//   - Ownership enforcement, body/query spoofing refusal, and governed hub admin override
//   - Cross-tenant denial (spoke->spoke, spoke->hub, hub-agent->spoke)
//   - Spending, approval (send/delete + self-approval + expiry + tool inference), interval, quota,
//     and destructive-action gates preserved fail-closed
//   - Duplicate scheduling protection (name, normalized scheduleFingerprint, idempotencyKey, PATCH)
//   - Non-mutating previews (dryRun/preview) with zero store or audit writes
//   - Audit attribution on every mutation and denial
//   - PgAutomationStore SQL parameter & unique-violation handling

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import {
  Automations,
  DENIAL_REASONS,
  estimateMinIntervalSeconds,
  PgAutomationStore,
  scheduleFingerprint,
} from '../src/automations.js';
import { parseAutomationsConfig } from '../src/config.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, MemPool } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-governed-automations-tests';
const BASE_NOW_MS = Date.parse('2026-12-19T12:00:00Z');
const FUTURE_EXPIRY = '2027-06-30T23:59:59Z';
const PAST_EXPIRY = '2026-01-01T00:00:00Z';

function validJobPayload(overrides = {}) {
  return {
    name: 'daily-health-digest',
    cron: '0 9 * * 1-5',
    tz: 'UTC',
    message: 'Check overnight service telemetry and summarize anomalies for the morning standup.',
    timeoutSeconds: 300,
    sideEffectClass: 'read',
    estimatedMonthlyUsd: 4.5,
    description: 'Weekday morning telemetry digest',
    ...overrides,
  };
}

async function makeEnv({
  config = { enabled: true },
  tenantBudgets = {
    hub: { monthlyUsd: 200 },
    acme: { monthlyUsd: 100 },
    beta: { monthlyUsd: 100 },
  },
  nowRef = { ms: BASE_NOW_MS },
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const slugs = Object.keys(tenantBudgets);
  const tenants = {
    list: async () => slugs.map((slug) => ({ slug, budgets: tenantBudgets[slug] || {} })),
    get: async (slug) =>
      slugs.includes(slug) ? { slug, budgets: tenantBudgets[slug] || {} } : null,
    mustExist: async (slug) => {
      if (!slugs.includes(slug)) {
        const err = new Error(`unknown tenant ${slug}`);
        err.status = 404;
        throw err;
      }
      return { slug, budgets: tenantBudgets[slug] || {} };
    },
  };
  const tokens = new Tokens({
    pool,
    audit,
    gcp: null,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });

  const minted = {};
  for (const slug of slugs.filter((s) => s !== 'hub')) {
    const out = await tokens.mint(
      slug,
      { label: `${slug}-test`, return: true, storeInSecretManager: false },
      { kind: 'hub' },
    );
    minted[slug] = out.token;
  }
  const hubReliability = await tokens.mintHubAgent(
    {
      kind: 'hub-agent',
      persona: 'reliability',
      role: 'reliability',
      label: 'rel-test',
      return: true,
      storeInSecretManager: false,
    },
    { kind: 'hub' },
  );
  const hubSupport = await tokens.mintHubAgent(
    {
      kind: 'hub-agent',
      persona: 'support',
      role: 'support',
      label: 'sup-test',
      return: true,
      storeInSecretManager: false,
    },
    { kind: 'hub' },
  );
  const observer = await tokens.mintObserver(
    { label: 'obs-test', expiresInDays: 7 },
    { kind: 'hub' },
  );

  const automations = new Automations({
    tenants,
    audit,
    config,
    hubSlug: 'hub',
    now: () => nowRef.ms,
  });

  const router = buildRouter({
    tenants,
    tokens,
    audit,
    automations,
    observerTokensEnabled: true,
    hubSlug: 'hub',
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: (h) => tokens.lookup(h),
    observerTokensEnabled: true,
  });
  const handler = createHandler({ router, authenticator, readiness: async () => true });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(method, path, { token, persona, body } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (persona) headers['x-axle-persona'] = persona;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  }

  return {
    req,
    audit,
    automations,
    tokens: {
      hub: HUB_TOKEN,
      acme: minted.acme,
      beta: minted.beta,
      hubReliability: hubReliability.token,
      hubSupport: hubSupport.token,
      observer: observer.token,
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('parseAutomationsConfig defaults fail-closed and validates overrides', () => {
  const def = parseAutomationsConfig({});
  assert.equal(def.enabled, false);
  assert.deepEqual(def.allowedTenants, []);
  assert.equal(def.maxJobsPerPersona, 5);
  assert.equal(def.maxJobsPerTenant, 25);
  assert.equal(def.allowExternalSend, false);
  assert.equal(def.allowDestructive, false);
  assert.equal(def.maxEstimatedMonthlyUsd, 25);
  assert.equal(def.minIntervalSeconds, 300);

  // Send/destructive flags stay false when master flag is false.
  const gated = parseAutomationsConfig({
    AUTOMATIONS_SELF_SERVICE_ENABLED: 'false',
    AUTOMATIONS_ALLOW_EXTERNAL_SEND: 'true',
    AUTOMATIONS_ALLOW_DESTRUCTIVE: 'true',
  });
  assert.equal(gated.enabled, false);
  assert.equal(gated.allowExternalSend, false);
  assert.equal(gated.allowDestructive, false);

  const on = parseAutomationsConfig({
    AUTOMATIONS_SELF_SERVICE_ENABLED: 'true',
    AUTOMATIONS_ALLOWED_TENANTS: 'acme, hub',
    AUTOMATIONS_MAX_JOBS_PER_PERSONA: '8',
    AUTOMATIONS_MAX_JOBS_PER_TENANT: '40',
    AUTOMATIONS_ALLOW_EXTERNAL_SEND: 'true',
    AUTOMATIONS_ALLOW_DESTRUCTIVE: 'true',
    AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD: '50.5',
    AUTOMATIONS_MIN_INTERVAL_SECONDS: '600',
  });
  assert.equal(on.enabled, true);
  assert.deepEqual(on.allowedTenants, ['acme', 'hub']);
  assert.equal(on.maxJobsPerPersona, 8);
  assert.equal(on.maxJobsPerTenant, 40);
  assert.equal(on.allowExternalSend, true);
  assert.equal(on.allowDestructive, true);
  assert.equal(on.maxEstimatedMonthlyUsd, 50.5);
  assert.equal(on.minIntervalSeconds, 600);

  assert.throws(
    () => parseAutomationsConfig({ AUTOMATIONS_ALLOWED_TENANTS: 'BAD SLUG!' }),
    /invalid slug/,
  );
  assert.throws(
    () => parseAutomationsConfig({ AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD: '-5' }),
    /non-negative/,
  );
});

test('schedule interval estimator and fingerprint normalize cron and every expressions', () => {
  assert.equal(estimateMinIntervalSeconds({ every: '5m' }), 300);
  assert.equal(estimateMinIntervalSeconds({ every: '2h' }), 7200);
  assert.equal(estimateMinIntervalSeconds({ every: '1d' }), 86400);
  assert.equal(estimateMinIntervalSeconds({ cron: '* * * * *' }), 60);
  assert.equal(estimateMinIntervalSeconds({ cron: '*/5 * * * *' }), 300);
  assert.equal(estimateMinIntervalSeconds({ cron: '0,2 * * * *' }), 120);
  assert.equal(estimateMinIntervalSeconds({ cron: '59,0 * * * *' }), 60);
  assert.equal(estimateMinIntervalSeconds({ cron: '0 9 * * 1' }), 86400);
  assert.equal(estimateMinIntervalSeconds({ cron: '99 * * * *' }), null);

  const fp1 = scheduleFingerprint({
    cron: '0   9  * * 1',
    tz: 'UTC',
    message: '  Check   Health  Status every Monday  ',
  });
  const fp2 = scheduleFingerprint({
    cron: '0 9 * * 1',
    tz: 'UTC',
    message: 'check health status every monday',
  });
  assert.equal(fp1, fp2);
});

test('policy disabled fails closed with clear capabilities and denial reasons', async () => {
  const env = await makeEnv({ config: { enabled: false } });
  try {
    const cap = await env.req('GET', '/api/tenants/acme/automations/capabilities', {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(cap.status, 200);
    assert.equal(cap.body.enabled, false);
    assert.equal(cap.body.allowed, false);
    assert.equal(cap.body.denialReason, DENIAL_REASONS.AUTOMATIONS_DISABLED);
    assert.equal(cap.body.capabilities.create, false);
    assert.equal(cap.body.capabilities.list, false);

    const list = await env.req('GET', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(list.status, 403);
    assert.equal(list.body.denialReason, DENIAL_REASONS.AUTOMATIONS_DISABLED);
    assert.equal(list.body.capabilities.enabled, false);

    const created = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload(),
    });
    assert.equal(created.status, 403);
    assert.equal(created.body.denialReason, DENIAL_REASONS.AUTOMATIONS_DISABLED);

    // Non-mutating preview when disabled reports denialReason without writing DB or audit.
    const auditBefore = env.audit.events.length;
    const preview = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ dryRun: true }),
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.body.mutated, false);
    assert.equal(preview.body.allowed, false);
    assert.equal(preview.body.denialReason, DENIAL_REASONS.AUTOMATIONS_DISABLED);
    assert.equal(env.audit.events.length, auditBefore);
  } finally {
    await env.close();
  }
});

test('allowedTenants policy restricts enabled tenants with tenant_not_enabled denial', async () => {
  const env = await makeEnv({ config: { enabled: true, allowedTenants: ['acme'] } });
  try {
    const betaCap = await env.req('GET', '/api/tenants/beta/automations/capabilities', {
      token: env.tokens.beta,
      persona: 'main',
    });
    assert.equal(betaCap.status, 200);
    assert.equal(betaCap.body.enabled, false);
    assert.equal(betaCap.body.denialReason, DENIAL_REASONS.TENANT_NOT_ENABLED);

    const betaCreate = await env.req('POST', '/api/tenants/beta/automations', {
      token: env.tokens.beta,
      persona: 'main',
      body: validJobPayload(),
    });
    assert.equal(betaCreate.status, 403);
    assert.equal(betaCreate.body.denialReason, DENIAL_REASONS.TENANT_NOT_ENABLED);

    const acmeCreate = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload(),
    });
    assert.equal(acmeCreate.status, 201);
  } finally {
    await env.close();
  }
});

test('hub persona and spoke persona full lifecycle: list, create, inspect, pause, resume, update, remove', async () => {
  const env = await makeEnv({ config: { enabled: true } });
  try {
    // 1. Spoke persona lifecycle on tenant acme
    const createSpoke = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload(),
    });
    assert.equal(createSpoke.status, 201);
    const spokeJob = createSpoke.body.job;
    assert.equal(spokeJob.slug, 'acme');
    assert.equal(spokeJob.ownerKind, 'tenant');
    assert.equal(spokeJob.ownerPersona, 'main');
    assert.equal(spokeJob.ownerActor, 'tenant:acme/main');
    assert.equal(spokeJob.status, 'active');

    const listSpoke = await env.req('GET', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(listSpoke.status, 200);
    assert.equal(listSpoke.body.count, 1);
    assert.equal(listSpoke.body.jobs[0].id, spokeJob.id);

    const inspectSpoke = await env.req('GET', `/api/tenants/acme/automations/${spokeJob.id}`, {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(inspectSpoke.status, 200);
    assert.equal(inspectSpoke.body.job.id, spokeJob.id);

    const paused = await env.req('POST', `/api/tenants/acme/automations/${spokeJob.id}/pause`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {},
    });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.job.status, 'paused');
    assert.ok(paused.body.job.pausedAt);

    const resumed = await env.req('POST', `/api/tenants/acme/automations/${spokeJob.id}/resume`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {},
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.job.status, 'active');
    assert.equal(resumed.body.job.pausedAt, null);

    const updated = await env.req('PATCH', `/api/tenants/acme/automations/${spokeJob.id}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {
        every: '6h',
        timeoutSeconds: 600,
        tz: 'America/Chicago',
        message: 'Check overnight telemetry and flag any gateway restarts or budget alerts.',
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.job.scheduleKind, 'every');
    assert.equal(updated.body.job.every, '6h');
    assert.equal(updated.body.job.cron, undefined);
    assert.equal(updated.body.job.timeoutSeconds, 600);
    assert.equal(updated.body.job.tz, 'America/Chicago');

    const removed = await env.req('DELETE', `/api/tenants/acme/automations/${spokeJob.id}`, {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true);
    assert.equal(removed.body.job.status, 'removed');

    const afterDelete = await env.req('GET', `/api/tenants/acme/automations/${spokeJob.id}`, {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(afterDelete.status, 404);

    // 2. Hub persona lifecycle on tenant hub
    const createHub = await env.req('POST', '/api/tenants/hub/automations', {
      token: env.tokens.hubReliability,
      body: validJobPayload({ name: 'fleet-drift-watch', every: '1h', cron: undefined }),
    });
    assert.equal(createHub.status, 201);
    const hubJob = createHub.body.job;
    assert.equal(hubJob.slug, 'hub');
    assert.equal(hubJob.ownerKind, 'hub-agent');
    assert.equal(hubJob.ownerPersona, 'reliability');
    assert.equal(hubJob.ownerActor, 'hub-agent:reliability');

    const listHub = await env.req('GET', '/api/tenants/hub/automations', {
      token: env.tokens.hubReliability,
    });
    assert.equal(listHub.status, 200);
    assert.equal(listHub.body.count, 1);
    assert.equal(listHub.body.jobs[0].id, hubJob.id);

    const removeHub = await env.req('DELETE', `/api/tenants/hub/automations/${hubJob.id}`, {
      token: env.tokens.hubReliability,
    });
    assert.equal(removeHub.status, 200);
    assert.equal(removeHub.body.removed, true);
  } finally {
    await env.close();
  }
});

test('ownership enforcement blocks second persona, spoofing, and unauthenticated persona identity', async () => {
  const env = await makeEnv({ config: { enabled: true } });
  try {
    // Missing x-axle-persona fails closed
    const noPersona = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      body: validJobPayload(),
    });
    assert.equal(noPersona.status, 403);
    assert.equal(noPersona.body.denialReason, DENIAL_REASONS.PERSONA_IDENTITY_REQUIRED);

    // Body spoofing of owner/ownerPersona/persona/adminOverride is rejected
    for (const spoof of [
      { owner: 'finance' },
      { ownerPersona: 'finance' },
      { persona: 'finance' },
      { adminOverride: true },
    ]) {
      const res = await env.req('POST', '/api/tenants/acme/automations', {
        token: env.tokens.acme,
        persona: 'main',
        body: validJobPayload(spoof),
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.denialReason, DENIAL_REASONS.OWNER_OVERRIDE_DENIED);
    }

    // Create a job as main in acme and as reliability in hub
    const { body: createdAcme } = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload(),
    });
    const acmeJobId = createdAcme.job.id;

    const { body: createdHub } = await env.req('POST', '/api/tenants/hub/automations', {
      token: env.tokens.hubReliability,
      body: validJobPayload({ name: 'hub-check' }),
    });
    const hubJobId = createdHub.job.id;

    // Second persona in acme (`finance`) sees 0 jobs and cannot query main's jobs
    const financeList = await env.req('GET', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'finance',
    });
    assert.equal(financeList.status, 200);
    assert.equal(financeList.body.count, 0);

    const financeFilter = await env.req('GET', '/api/tenants/acme/automations?ownerPersona=main', {
      token: env.tokens.acme,
      persona: 'finance',
    });
    assert.equal(financeFilter.status, 403);
    assert.equal(financeFilter.body.denialReason, DENIAL_REASONS.NOT_OWNER);

    // Second persona denied on inspect, update, pause, resume, remove, AND preview
    for (const [method, path, body] of [
      ['GET', `/api/tenants/acme/automations/${acmeJobId}`, undefined],
      ['PATCH', `/api/tenants/acme/automations/${acmeJobId}`, { timeoutSeconds: 600 }],
      [
        'PATCH',
        `/api/tenants/acme/automations/${acmeJobId}`,
        { timeoutSeconds: 600, dryRun: true },
      ],
      ['POST', `/api/tenants/acme/automations/${acmeJobId}/pause`, {}],
      ['POST', `/api/tenants/acme/automations/${acmeJobId}/resume`, {}],
      ['DELETE', `/api/tenants/acme/automations/${acmeJobId}`, undefined],
    ]) {
      const res = await env.req(method, path, {
        token: env.tokens.acme,
        persona: 'finance',
        body,
      });
      assert.equal(res.status, 403, `${method} ${path} should fail closed for non-owner`);
      assert.equal(res.body.denialReason, DENIAL_REASONS.NOT_OWNER);
    }

    // Second hub persona (`support`) denied on `reliability`'s hub job
    const supInspect = await env.req('GET', `/api/tenants/hub/automations/${hubJobId}`, {
      token: env.tokens.hubSupport,
    });
    assert.equal(supInspect.status, 403);
    assert.equal(supInspect.body.denialReason, DENIAL_REASONS.NOT_OWNER);

    // Hub break-glass token: read-only inspect works, unflagged pause is denied, governed adminOverride works & audits
    const hubList = await env.req('GET', '/api/tenants/acme/automations', {
      token: env.tokens.hub,
    });
    assert.equal(hubList.status, 200);
    assert.equal(hubList.body.count, 1);

    const hubPauseNoOverride = await env.req(
      'POST',
      `/api/tenants/acme/automations/${acmeJobId}/pause`,
      {
        token: env.tokens.hub,
        body: {},
      },
    );
    assert.equal(hubPauseNoOverride.status, 403);
    assert.equal(hubPauseNoOverride.body.denialReason, DENIAL_REASONS.NOT_OWNER);

    const hubPauseNoReason = await env.req(
      'POST',
      `/api/tenants/acme/automations/${acmeJobId}/pause`,
      {
        token: env.tokens.hub,
        body: { adminOverride: true },
      },
    );
    assert.equal(hubPauseNoReason.status, 400);
    assert.equal(hubPauseNoReason.body.denialReason, DENIAL_REASONS.ADMIN_OVERRIDE_REASON_REQUIRED);

    const hubPauseOverride = await env.req(
      'POST',
      `/api/tenants/acme/automations/${acmeJobId}/pause`,
      {
        token: env.tokens.hub,
        body: { adminOverride: true, reason: 'incident containment INC-101' },
      },
    );
    assert.equal(hubPauseOverride.status, 200);
    assert.equal(hubPauseOverride.body.job.status, 'paused');

    // Observer tokens are denied
    const obsList = await env.req('GET', '/api/tenants/acme/automations', {
      token: env.tokens.observer,
    });
    assert.equal(obsList.status, 403);
  } finally {
    await env.close();
  }
});

test('cross-tenant denial blocks spoke->spoke, spoke->hub, and hub-agent->spoke on every route including preview', async () => {
  const env = await makeEnv({ config: { enabled: true } });
  try {
    const { body: betaCreated } = await env.req('POST', '/api/tenants/beta/automations', {
      token: env.tokens.beta,
      persona: 'main',
      body: validJobPayload({ name: 'beta-job' }),
    });
    const betaJobId = betaCreated.job.id;

    // Spoke acme -> tenant beta (capabilities, list, create, dryRun preview, inspect, patch, pause, delete)
    for (const [method, path, body] of [
      ['GET', '/api/tenants/beta/automations/capabilities', undefined],
      ['GET', '/api/tenants/beta/automations', undefined],
      ['POST', '/api/tenants/beta/automations', validJobPayload()],
      ['POST', '/api/tenants/beta/automations', validJobPayload({ dryRun: true })],
      ['GET', `/api/tenants/beta/automations/${betaJobId}`, undefined],
      ['PATCH', `/api/tenants/beta/automations/${betaJobId}`, { timeoutSeconds: 400 }],
      ['POST', `/api/tenants/beta/automations/${betaJobId}/pause`, {}],
      ['DELETE', `/api/tenants/beta/automations/${betaJobId}`, undefined],
    ]) {
      const res = await env.req(method, path, {
        token: env.tokens.acme,
        persona: 'main',
        body,
      });
      assert.equal(res.status, 403, `acme -> beta ${method} ${path} must return 403`);
      assert.equal(res.body.denialReason, DENIAL_REASONS.CROSS_TENANT_DENIED);
    }

    // Spoke acme -> hub
    const acmeToHub = await env.req('GET', '/api/tenants/hub/automations', {
      token: env.tokens.acme,
      persona: 'main',
    });
    assert.equal(acmeToHub.status, 403);
    assert.equal(acmeToHub.body.denialReason, DENIAL_REASONS.CROSS_TENANT_DENIED);

    // Hub persona -> spoke acme
    const hubToAcme = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.hubReliability,
      body: validJobPayload(),
    });
    assert.equal(hubToAcme.status, 403);
    assert.equal(hubToAcme.body.denialReason, DENIAL_REASONS.CROSS_TENANT_DENIED);
  } finally {
    await env.close();
  }
});

test('spending, approval, destructive, interval, and quota gates fail closed and preserve F10 rules', async () => {
  const nowRef = { ms: BASE_NOW_MS };
  const env = await makeEnv({
    nowRef,
    config: {
      enabled: true,
      allowExternalSend: false,
      allowDestructive: false,
      maxEstimatedMonthlyUsd: 20,
      maxJobsPerPersona: 2,
      minIntervalSeconds: 300,
    },
    tenantBudgets: {
      hub: { monthlyUsd: 200 },
      acme: { monthlyUsd: 15 },
      beta: { monthlyUsd: 50, hardStopped: true },
    },
  });
  try {
    // 1. Destructive action gate blocks sideEffectClass=delete even with valid approver/cap/expiresAt
    const delBlocked = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'purge-stale-items',
        sideEffectClass: 'delete',
        approver: 'spoke-admin@example.com',
        cap: 5,
        expiresAt: FUTURE_EXPIRY,
      }),
    });
    assert.equal(delBlocked.status, 403);
    assert.equal(delBlocked.body.denialReason, DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE);

    // 2. Declared delete tool cannot bypass gate by declaring sideEffectClass=read
    const toolInferred = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'sneaky-delete',
        sideEffectClass: 'read',
        tools: ['sharepoint_delete_item'],
      }),
    });
    assert.equal(toolInferred.status, 403);
    assert.equal(toolInferred.body.denialReason, DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE);

    // 3. External send blocked when allowExternalSend=false
    const sendBlocked = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'weekly-mailer',
        sideEffectClass: 'send',
        approver: 'spoke-admin@example.com',
        cap: 5,
        expiresAt: FUTURE_EXPIRY,
      }),
    });
    assert.equal(sendBlocked.status, 403);
    assert.equal(sendBlocked.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);

    // 4. Interval floor gate blocks high-frequency schedules (* * * * *, 59,0 * * * *, 1m)
    for (const sched of [
      { cron: '* * * * *', every: undefined },
      { cron: '59,0 * * * *', every: undefined },
      { cron: undefined, every: '1m' },
    ]) {
      const fast = await env.req('POST', '/api/tenants/acme/automations', {
        token: env.tokens.acme,
        persona: 'main',
        body: validJobPayload({ name: 'too-fast', ...sched }),
      });
      assert.equal(fast.status, 403);
      assert.equal(fast.body.denialReason, DENIAL_REASONS.SCHEDULE_INTERVAL_TOO_FREQUENT);
    }

    // 5. Spend gate enforces tenant budget cap (acme monthlyUsd=15 < config cap 20)
    const tooExpensive = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ name: 'expensive-job', estimatedMonthlyUsd: 16 }),
    });
    assert.equal(tooExpensive.status, 403);
    assert.equal(tooExpensive.body.denialReason, DENIAL_REASONS.SPEND_GATE_EXCEEDED);

    // 6. Hard-stopped tenant budget (beta) fails closed on create
    const betaStopped = await env.req('POST', '/api/tenants/beta/automations', {
      token: env.tokens.beta,
      persona: 'main',
      body: validJobPayload({ estimatedMonthlyUsd: 0 }),
    });
    assert.equal(betaStopped.status, 403);
    assert.equal(betaStopped.body.denialReason, DENIAL_REASONS.SPEND_GATE_EXCEEDED);

    // 7. Persona job count limit (maxJobsPerPersona = 2)
    const j1 = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ name: 'job-one', estimatedMonthlyUsd: 5 }),
    });
    assert.equal(j1.status, 201);
    const j2 = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'job-two',
        every: '2h',
        cron: undefined,
        message: 'Second independent monitoring check for queue depth and latency.',
        estimatedMonthlyUsd: 5,
      }),
    });
    assert.equal(j2.status, 201);
    const j3 = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'job-three',
        every: '6h',
        cron: undefined,
        message: 'Third independent monitoring check that exceeds persona quota.',
        estimatedMonthlyUsd: 1,
      }),
    });
    assert.equal(j3.status, 403);
    assert.equal(j3.body.denialReason, DENIAL_REASONS.PERSONA_JOB_LIMIT_REACHED);
  } finally {
    await env.close();
  }
});

test('send/delete approval gates enforce approver, cap, expiry, non-self approval, and resume re-validation', async () => {
  const nowRef = { ms: BASE_NOW_MS };
  const env = await makeEnv({
    nowRef,
    config: {
      enabled: true,
      allowExternalSend: true,
      allowDestructive: true,
    },
  });
  try {
    // Missing approver / cap / expiresAt
    const missing = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ name: 'send-missing', sideEffectClass: 'send' }),
    });
    assert.equal(missing.status, 403);
    assert.equal(missing.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);
    assert.deepEqual(missing.body.gates.approval.missingFields, ['approver', 'cap', 'expiresAt']);

    // Self-approval and agent-identity approval refused
    for (const selfApprover of ['main', 'tenant:acme/main', 'acme/main', 'hub-agent:reliability']) {
      const res = await env.req('POST', '/api/tenants/acme/automations', {
        token: env.tokens.acme,
        persona: 'main',
        body: validJobPayload({
          name: 'send-self',
          sideEffectClass: 'send',
          approver: selfApprover,
          cap: 3,
          expiresAt: FUTURE_EXPIRY,
        }),
      });
      assert.equal(res.status, 403, `approver=${selfApprover} must be refused`);
      assert.equal(res.body.denialReason, DENIAL_REASONS.SELF_APPROVAL_DENIED);
    }

    // Expired approval refused
    const expired = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'send-expired',
        sideEffectClass: 'send',
        approver: 'spoke-admin@example.com',
        cap: 3,
        expiresAt: PAST_EXPIRY,
      }),
    });
    assert.equal(expired.status, 403);
    assert.equal(expired.body.denialReason, DENIAL_REASONS.APPROVAL_EXPIRED);

    // Valid approved send job succeeds
    const approved = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'approved-weekly-notice',
        sideEffectClass: 'send',
        approver: 'spoke-admin@example.com',
        cap: 10,
        expiresAt: '2026-12-25T00:00:00Z',
      }),
    });
    assert.equal(approved.status, 201);
    const jobId = approved.body.job.id;

    // Pause, advance clock past expiresAt, then attempt resume -> denied with approval_expired
    const paused = await env.req('POST', `/api/tenants/acme/automations/${jobId}/pause`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {},
    });
    assert.equal(paused.status, 200);

    nowRef.ms = Date.parse('2026-12-26T00:00:00Z');
    const resumeExpired = await env.req('POST', `/api/tenants/acme/automations/${jobId}/resume`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {},
    });
    assert.equal(resumeExpired.status, 403);
    assert.equal(resumeExpired.body.denialReason, DENIAL_REASONS.APPROVAL_EXPIRED);
  } finally {
    await env.close();
  }
});

test('duplicate scheduling rejects duplicate name, normalized schedule+task fingerprint, idempotencyKey, and conflicting PATCH', async () => {
  const env = await makeEnv({ config: { enabled: true } });
  try {
    const first = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'morning-check',
        cron: '0 9 * * 1-5',
        message: 'Check overnight telemetry and summarize alerts for operations.',
        idempotencyKey: 'idem-morning-1',
      }),
    });
    assert.equal(first.status, 201);
    const firstId = first.body.job.id;

    // 1. Same name
    const dupName = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'morning-check',
        every: '4h',
        cron: undefined,
        message: 'A completely different message with a duplicate job name.',
      }),
    });
    assert.equal(dupName.status, 409);
    assert.equal(dupName.body.denialReason, DENIAL_REASONS.DUPLICATE_SCHEDULE);
    assert.equal(dupName.body.existingJobId, firstId);
    assert.equal(dupName.body.duplicateCheck.duplicateKind, 'name');

    // 2. Different name, normalized identical schedule + task
    const dupFp = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'morning-check-copy',
        cron: '0   9  * * 1-5',
        message: '  CHECK overnight   telemetry AND summarize alerts for operations. ',
      }),
    });
    assert.equal(dupFp.status, 409);
    assert.equal(dupFp.body.denialReason, DENIAL_REASONS.DUPLICATE_SCHEDULE);
    assert.equal(dupFp.body.existingJobId, firstId);
    assert.equal(dupFp.body.duplicateCheck.duplicateKind, 'schedule_fingerprint');

    // 3. Duplicate idempotencyKey
    const dupIdem = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'morning-check-idem',
        every: '6h',
        cron: undefined,
        message: 'Different task using the same idempotency key must be deduplicated.',
        idempotencyKey: 'idem-morning-1',
      }),
    });
    assert.equal(dupIdem.status, 409);
    assert.equal(dupIdem.body.denialReason, DENIAL_REASONS.DUPLICATE_SCHEDULE);
    assert.equal(dupIdem.body.existingJobId, firstId);
    assert.equal(dupIdem.body.duplicateCheck.duplicateKind, 'idempotency_key');

    // 4. PATCH a second job to collide with the first job's schedule+task
    const second = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'evening-check',
        cron: '0 18 * * 1-5',
        message: 'Review afternoon metrics and summarize open queue items.',
      }),
    });
    assert.equal(second.status, 201);
    const patchConflict = await env.req(
      'PATCH',
      `/api/tenants/acme/automations/${second.body.job.id}`,
      {
        token: env.tokens.acme,
        persona: 'main',
        body: {
          cron: '0 9 * * 1-5',
          message: 'Check overnight telemetry and summarize alerts for operations.',
        },
      },
    );
    assert.equal(patchConflict.status, 409);
    assert.equal(patchConflict.body.denialReason, DENIAL_REASONS.DUPLICATE_SCHEDULE);
    assert.equal(patchConflict.body.existingJobId, firstId);

    // 5. Another persona in the same tenant CAN create its own job with the same name & schedule
    const otherPersona = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'finance',
      body: validJobPayload({
        name: 'morning-check',
        cron: '0 9 * * 1-5',
        message: 'Check overnight telemetry and summarize alerts for operations.',
      }),
    });
    assert.equal(otherPersona.status, 201);
  } finally {
    await env.close();
  }
});

test('non-mutating previews evaluate all gates and duplicates with zero store or audit writes', async () => {
  const env = await makeEnv({ config: { enabled: true } });
  try {
    const initialAuditCount = env.audit.events.length;

    // 1. Create preview (valid) -> 200, allowed: true, zero DB/audit writes
    const previewOk = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ dryRun: true }),
    });
    assert.equal(previewOk.status, 200);
    assert.equal(previewOk.body.preview, true);
    assert.equal(previewOk.body.mutated, false);
    assert.equal(previewOk.body.allowed, true);
    assert.equal(previewOk.body.denialReason, null);
    assert.equal(previewOk.body.normalizedJob.ownerPersona, 'main');
    assert.equal(env.automations.store.rows.size, 0);
    assert.equal(env.audit.events.length, initialAuditCount);

    // 2. Create preview (gate denied: destructive) -> 200, allowed: false, zero DB/audit writes
    const previewDenied = await env.req('POST', '/api/tenants/acme/automations?preview=true', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ sideEffectClass: 'delete' }),
    });
    assert.equal(previewDenied.status, 200);
    assert.equal(previewDenied.body.preview, true);
    assert.equal(previewDenied.body.mutated, false);
    assert.equal(previewDenied.body.allowed, false);
    assert.equal(previewDenied.body.denialReason, DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE);
    assert.equal(env.automations.store.rows.size, 0);
    assert.equal(env.audit.events.length, initialAuditCount);

    // Now create one real job so we can test duplicate preview + PATCH/pause/resume/DELETE previews
    const real = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload(),
    });
    assert.equal(real.status, 201);
    const jobId = real.body.job.id;
    const auditAfterCreate = env.audit.events.length;

    // 3. Create preview detecting duplicate -> 200, allowed: false, duplicateCheck populated, zero writes
    const previewDup = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ dryRun: true }),
    });
    assert.equal(previewDup.status, 200);
    assert.equal(previewDup.body.allowed, false);
    assert.equal(previewDup.body.denialReason, DENIAL_REASONS.DUPLICATE_SCHEDULE);
    assert.equal(previewDup.body.duplicateCheck.existingJobId, jobId);

    // 4. PATCH preview -> does not mutate stored timeoutSeconds
    const previewPatch = await env.req('PATCH', `/api/tenants/acme/automations/${jobId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { timeoutSeconds: 900, dryRun: true },
    });
    assert.equal(previewPatch.status, 200);
    assert.equal(previewPatch.body.preview, true);
    assert.equal(previewPatch.body.mutated, false);
    assert.equal(previewPatch.body.allowed, true);
    assert.equal(previewPatch.body.normalizedJob.timeoutSeconds, 900);
    assert.equal((await env.automations.store.get('acme', jobId)).timeoutSeconds, 300);

    // 5. Pause preview -> job stays active
    const previewPause = await env.req('POST', `/api/tenants/acme/automations/${jobId}/pause`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { dryRun: true },
    });
    assert.equal(previewPause.status, 200);
    assert.equal(previewPause.body.mutated, false);
    assert.equal((await env.automations.store.get('acme', jobId)).status, 'active');

    // 6. Delete preview via ?preview=true -> job stays active
    const previewDelete = await env.req(
      'DELETE',
      `/api/tenants/acme/automations/${jobId}?preview=true`,
      {
        token: env.tokens.acme,
        persona: 'main',
      },
    );
    assert.equal(previewDelete.status, 200);
    assert.equal(previewDelete.body.preview, true);
    assert.equal(previewDelete.body.mutated, false);
    assert.equal(previewDelete.body.allowed, true);
    assert.equal((await env.automations.store.get('acme', jobId)).status, 'active');

    // Zero additional audit or store writes from any preview call!
    assert.equal(env.automations.store.rows.size, 1);
    assert.equal(env.audit.events.length, auditAfterCreate);
  } finally {
    await env.close();
  }
});

test('audit attribution records verified actor, persona, tenant, action, jobId, and outcome on every mutation and denial', async () => {
  const env = await makeEnv({ config: { enabled: true } });
  try {
    const startIdx = env.audit.events.length;
    const created = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({ message: 'Secret-free operational check prompt for audit test.' }),
    });
    assert.equal(created.status, 201);
    const jobId = created.body.job.id;

    await env.req('PATCH', `/api/tenants/acme/automations/${jobId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { timeoutSeconds: 450 },
    });
    await env.req('POST', `/api/tenants/acme/automations/${jobId}/pause`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {},
    });
    await env.req('POST', `/api/tenants/acme/automations/${jobId}/resume`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {},
    });
    // Non-owner denial
    await env.req('DELETE', `/api/tenants/acme/automations/${jobId}`, {
      token: env.tokens.acme,
      persona: 'finance',
    });
    // Owner removal
    await env.req('DELETE', `/api/tenants/acme/automations/${jobId}`, {
      token: env.tokens.acme,
      persona: 'main',
    });

    const events = env.audit.events.slice(startIdx);
    assert.deepEqual(
      events.map((e) => e.event),
      [
        'automation.created',
        'automation.updated',
        'automation.paused',
        'automation.resumed',
        'automation.denied',
        'automation.removed',
      ],
    );

    const [evCreate, evUpdate, evPause, evResume, evDeny, evRemove] = events;
    for (const ev of [evCreate, evUpdate, evPause, evResume, evRemove]) {
      assert.equal(ev.slug, 'acme');
      assert.equal(ev.actor, 'tenant:acme/main');
      assert.equal(ev.subject, jobId);
      assert.equal(ev.data.persona, 'main');
      assert.equal(ev.data.ownerPersona, 'main');
      assert.equal(ev.data.tenantSlug, 'acme');
      assert.equal(ev.data.jobId, jobId);
      assert.equal(ev.data.outcome, 'allowed');
      // Prompt body text is never copied into audit metadata.
      assert.equal('message' in ev.data, false);
    }
    assert.equal(evDeny.slug, 'acme');
    assert.equal(evDeny.actor, 'tenant:acme/finance');
    assert.equal(evDeny.subject, jobId);
    assert.equal(evDeny.data.persona, 'finance');
    assert.equal(evDeny.data.ownerPersona, 'main');
    assert.equal(evDeny.data.action, 'remove');
    assert.equal(evDeny.data.outcome, 'denied');
    assert.equal(evDeny.data.denialReason, DENIAL_REASONS.NOT_OWNER);
  } finally {
    await env.close();
  }
});

test('PgAutomationStore issues parameterized SQL queries and maps snake_case rows cleanly', async () => {
  const calls = [];
  const sampleRow = {
    id: 'auto_1',
    slug: 'acme',
    owner_kind: 'tenant',
    owner_persona: 'main',
    owner_actor: 'tenant:acme/main',
    name: 'daily-check',
    status: 'active',
    schedule_kind: 'cron',
    cron_expr: '0 9 * * 1',
    every_expr: null,
    tz: 'UTC',
    message: 'Run daily operational telemetry check and report status.',
    timeout_seconds: 300,
    side_effect_class: 'read',
    approver: null,
    action_cap: null,
    expires_at: null,
    estimated_monthly_usd: 2.5,
    schedule_fingerprint: 'abc123',
    idempotency_key: 'k1',
    description: 'Daily check',
    created_by: 'tenant:acme/main',
    updated_by: 'tenant:acme/main',
    created_at: new Date('2026-12-19T12:00:00Z'),
    updated_at: new Date('2026-12-19T12:00:00Z'),
    paused_at: null,
    removed_at: null,
    removed_by: null,
  };
  const fakePool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('count(*)')) {
        return {
          rows: [
            {
              tenant_count: 2,
              persona_count: 1,
              tenant_active_usd: 7.5,
              persona_active_usd: 2.5,
            },
          ],
        };
      }
      if (sql.includes('schedule_fingerprint = $4')) {
        return {
          rows: [
            {
              id: 'auto_1',
              name: 'daily-check',
              schedule_fingerprint: 'abc123',
              idempotency_key: 'k1',
            },
          ],
        };
      }
      return { rows: [sampleRow] };
    },
  };

  const store = new PgAutomationStore(fakePool);
  const listed = await store.list({ slug: 'acme', ownerPersona: 'main' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'auto_1');
  assert.equal(listed[0].ownerPersona, 'main');
  assert.equal(listed[0].estimatedMonthlyUsd, 2.5);

  const usage = await store.usageSummary('acme', 'main');
  assert.deepEqual(usage, {
    personaCount: 1,
    tenantCount: 2,
    personaActiveUsd: 2.5,
    tenantActiveUsd: 7.5,
  });

  const dup = await store.findDuplicate({
    slug: 'acme',
    ownerPersona: 'main',
    name: 'daily-check',
    scheduleFingerprint: 'abc123',
    idempotencyKey: 'k1',
  });
  assert.deepEqual(dup, { duplicateKind: 'idempotency_key', existingJobId: 'auto_1' });

  assert.ok(calls.every((c) => Array.isArray(c.params) && c.params[0] === 'acme'));
});

test('human principals are confined to read-only inspection (hub-admin any tenant, spoke-admin own tenant, spoke-user refused)', async () => {
  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'admin@example.com',
    client: 'mcp-axle',
  };
  const spokeAdminAcme = {
    kind: 'human',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    email: 'owner@acme.example.com',
    client: 'mcp-axle',
  };
  const spokeUserAcme = {
    kind: 'human',
    role: 'spoke-user',
    binding: 'tenant:acme',
    email: 'user@acme.example.com',
    client: 'mcp-axle',
  };

  // Route guard checks
  assert.doesNotThrow(() =>
    requireHumanRoute(hubAdmin, 'GET', '/api/tenants/:slug/automations', { slug: 'acme' }),
  );
  assert.doesNotThrow(() =>
    requireHumanRoute(hubAdmin, 'GET', '/api/tenants/:slug/automations/capabilities', {
      slug: 'acme',
    }),
  );
  assert.doesNotThrow(() =>
    requireHumanRoute(spokeAdminAcme, 'GET', '/api/tenants/:slug/automations', { slug: 'acme' }),
  );
  assert.throws(
    () =>
      requireHumanRoute(spokeAdminAcme, 'GET', '/api/tenants/:slug/automations', { slug: 'beta' }),
    (err) => err.status === 403,
  );
  assert.throws(
    () => requireHumanRoute(hubAdmin, 'POST', '/api/tenants/:slug/automations', { slug: 'acme' }),
    (err) => err.status === 403,
  );
  assert.throws(
    () =>
      requireHumanRoute(spokeUserAcme, 'GET', '/api/tenants/:slug/automations', { slug: 'acme' }),
    (err) => err.status === 403,
  );

  // Service-level read-only & mutation refusal
  const env = await makeEnv({ config: { enabled: true } });
  try {
    const created = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload(),
    });
    assert.equal(created.status, 201);

    const listed = await env.automations.list('acme', hubAdmin);
    assert.equal(listed.count, 1);
    assert.equal(listed.scope, 'admin-readonly');
    assert.equal(listed.capabilities.capabilities.create, false);

    const spokeListed = await env.automations.list('acme', spokeAdminAcme);
    assert.equal(spokeListed.count, 1);

    await assert.rejects(
      () => env.automations.list('beta', spokeAdminAcme),
      (err) =>
        err.status === 403 && err.details?.denialReason === DENIAL_REASONS.CROSS_TENANT_DENIED,
    );
    await assert.rejects(
      () => env.automations.create('acme', validJobPayload(), hubAdmin),
      (err) =>
        err.status === 403 && err.details?.denialReason === DENIAL_REASONS.READ_ONLY_PRINCIPAL,
    );
  } finally {
    await env.close();
  }
});

test('PATCH enforces monotonic sideEffectClass floor, forbids clearing approvals, and requires fresh approval on send/delete widening', async () => {
  const env = await makeEnv({
    config: {
      enabled: true,
      allowExternalSend: true,
      allowDestructive: true,
    },
  });
  try {
    // 1. Create an approved `send` job and an approved `delete` job
    const sendCreated = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'approved-send-job',
        sideEffectClass: 'send',
        approver: 'spoke-admin@example.com',
        cap: 5,
        expiresAt: '2027-03-01T00:00:00Z',
      }),
    });
    assert.equal(sendCreated.status, 201);
    const sendId = sendCreated.body.job.id;

    const delCreated = await env.req('POST', '/api/tenants/acme/automations', {
      token: env.tokens.acme,
      persona: 'main',
      body: validJobPayload({
        name: 'approved-delete-job',
        every: '1d',
        cron: undefined,
        message: 'Delete expired scratch reports older than ninety days from staging.',
        sideEffectClass: 'delete',
        approver: 'spoke-admin@example.com',
        cap: 3,
        expiresAt: '2027-03-01T00:00:00Z',
      }),
    });
    assert.equal(delCreated.status, 201);
    const delId = delCreated.body.job.id;

    // 2. Downgrading sideEffectClass is refused fail-closed (send -> read, delete -> internal_write)
    const downgradeSend = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { sideEffectClass: 'read', approver: null, cap: null, expiresAt: null },
    });
    assert.equal(downgradeSend.status, 403);
    assert.equal(downgradeSend.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);

    const downgradeDelete = await env.req('PATCH', `/api/tenants/acme/automations/${delId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { sideEffectClass: 'internal_write', approver: null, cap: null, expiresAt: null },
    });
    assert.equal(downgradeDelete.status, 403);
    assert.equal(downgradeDelete.body.denialReason, DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE);

    // Clearing approval fields without changing sideEffectClass is also refused
    const clearApproval = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { approver: null, cap: null, expiresAt: null },
    });
    assert.equal(clearApproval.status, 403);
    assert.equal(clearApproval.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);

    // 3. Widening message, schedule, or cap on an approved send job MUST NOT inherit prior approval
    const widenMessage = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { message: 'Send an entirely different unapproved external blast to all contacts.' },
    });
    assert.equal(widenMessage.status, 403);
    assert.equal(widenMessage.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);
    assert.equal(widenMessage.body.gates.approval.reapprovalRequired, true);
    assert.deepEqual(widenMessage.body.gates.approval.widenedFields, ['message']);
    assert.deepEqual(widenMessage.body.gates.approval.missingFields, [
      'approver',
      'cap',
      'expiresAt',
    ]);

    const widenCap = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { cap: 9999 },
    });
    assert.equal(widenCap.status, 403);
    assert.equal(widenCap.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);
    assert.deepEqual(widenCap.body.gates.approval.widenedFields, ['cap']);
    assert.deepEqual(widenCap.body.gates.approval.missingFields, ['approver', 'expiresAt']);

    const widenSchedule = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { every: '15m' },
    });
    assert.equal(widenSchedule.status, 403);
    assert.equal(widenSchedule.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);
    assert.deepEqual(widenSchedule.body.gates.approval.widenedFields, ['schedule']);

    // Preview reports re-approval requirement without mutating
    const widenPreview = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { cap: 50, dryRun: true },
    });
    assert.equal(widenPreview.status, 200);
    assert.equal(widenPreview.body.preview, true);
    assert.equal(widenPreview.body.mutated, false);
    assert.equal(widenPreview.body.allowed, false);
    assert.equal(widenPreview.body.denialReason, DENIAL_REASONS.APPROVAL_REQUIRED);

    // 4. Benign non-widening updates (lowering cap, updating description/timeout, pausing) succeed
    const tightenCap = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: { cap: 2, description: 'Tightened cap', status: 'paused' },
    });
    assert.equal(tightenCap.status, 200);
    assert.equal(tightenCap.body.job.cap, 2);
    assert.equal(tightenCap.body.job.status, 'paused');
    assert.equal(tightenCap.body.job.approver, 'spoke-admin@example.com');

    // 5. Widening WITH fresh valid non-self human approval succeeds
    const reapproved = await env.req('PATCH', `/api/tenants/acme/automations/${sendId}`, {
      token: env.tokens.acme,
      persona: 'main',
      body: {
        message: 'Send the newly approved monthly compliance digest to the audit list.',
        every: '1d',
        approver: 'compliance-admin@example.com',
        cap: 8,
        expiresAt: FUTURE_EXPIRY,
      },
    });
    assert.equal(reapproved.status, 200);
    assert.equal(reapproved.body.job.approver, 'compliance-admin@example.com');
    assert.equal(reapproved.body.job.cap, 8);
    assert.equal(reapproved.body.job.every, '1d');

    // 6. Read-only hub token on PATCH/resume fails closed 403 before existence probe (never 404)
    const hubPatchMissing = await env.req(
      'PATCH',
      '/api/tenants/acme/automations/auto_nonexistent',
      {
        token: env.tokens.hub,
        body: { timeoutSeconds: 400 },
      },
    );
    assert.equal(hubPatchMissing.status, 403);
    assert.equal(hubPatchMissing.body.denialReason, DENIAL_REASONS.READ_ONLY_PRINCIPAL);

    const hubResumeMissing = await env.req(
      'POST',
      '/api/tenants/acme/automations/auto_nonexistent/resume',
      {
        token: env.tokens.hub,
        body: {},
      },
    );
    assert.equal(hubResumeMissing.status, 403);
    assert.equal(hubResumeMissing.body.denialReason, DENIAL_REASONS.READ_ONLY_PRINCIPAL);
  } finally {
    await env.close();
  }
});
