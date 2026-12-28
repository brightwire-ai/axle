// Fail-closed testbed verification lease tests (#2529).
// Covers:
// - Double gating: default-off 403, production tier 403 even when flag is true.
// - Scope & principal isolation: observer without testbed:verify, partner-telemetry, spoke-admin refused.
// - Reader-writer lock semantics: concurrent shared leases, exclusive conflicts (409 lease_held),
//   same-holder renewal & shared->exclusive upgrade, exclusive->shared downgrade refusal, TTL expiry.
// - Release semantics: owner release, cross-holder observer 403, hub-admin force-release (409 without
//   force=true, 200 with force=true + audit).
// - Write-boundary enforcement: observer repos_workflow_dispatch and repos_pull_merge fail closed
//   with 409 lease_held when another holder holds any active lease (shared or exclusive); same holder
//   succeeds.
// - Input validation & secret redaction in reason / holderLabel.
// - Config parsing for OBSERVER_TESTBED_LEASE_ENABLED.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { PgTestbedLeaseStore, TestbedLeases } from '../src/testbed-leases.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, MemPool } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-testbed-lease-tests';
const syntheticJwt = (sub, sig) =>
  [
    Buffer.from('{"alg":"RS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    sig,
  ].join('.');
const HUB_ADMIN_JWT = syntheticJwt('admin', 'sig-hub-admin');
const SPOKE_ADMIN_JWT = syntheticJwt('spoke', 'sig-spoke-admin');

async function makeEnv({
  deploymentTier = 'testbed',
  observerTokensEnabled = true,
  observerTestbedLeaseEnabled = true,
  observerAllowWorkflowDispatch = true,
  observerAllowRepoWrites = true,
  partnerTelemetryEnabled = true,
  now = () => Date.parse('2026-12-19T20:00:00.000Z'),
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const tenants = {
    list: async () => [{ slug: 'hub', namespace: 'hub' }],
    get: async (slug) => (slug === 'hub' ? { slug: 'hub', namespace: 'hub' } : null),
    mustExist: async (slug) => {
      if (slug !== 'hub') {
        const err = new Error(`unknown tenant ${slug}`);
        err.status = 404;
        throw err;
      }
      return { slug: 'hub', namespace: 'hub' };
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
  const testbedLeases = new TestbedLeases({
    audit,
    deploymentTier,
    enabled: observerTokensEnabled && observerTestbedLeaseEnabled,
    hubSlug: 'hub',
    now,
  });
  const calls = { dispatch: [], merge: [] };
  const repos = {
    enabled: true,
    writeContext: () => ({ caller: 'observer' }),
    dispatchWorkflow: async (args) => {
      calls.dispatch.push(args);
      return { ok: true, dispatched: true, workflow: args.workflow };
    },
    merge: async (args) => {
      calls.merge.push(args);
      return { ok: true, merged: true, number: Number(args.number) };
    },
  };
  const oidc = {
    verify: async (tok) => {
      if (tok === HUB_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'admin@example.com',
          subject: 'admin-sub',
          client: 'pulse',
          role: 'hub-admin',
          binding: 'hub',
          scopes: ['fleet:read', 'tenants:read', 'audit:read', 'diagnostics:read'],
        };
      }
      if (tok === SPOKE_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'spoke@example.com',
          subject: 'spoke-sub',
          client: 'pulse',
          role: 'spoke-admin',
          binding: 'tenant:example-tenant',
          scopes: ['secrets:write-value'],
        };
      }
      throw Object.assign(new Error('invalid token'), { status: 401 });
    },
  };
  const router = buildRouter({
    tenants,
    tokens,
    audit,
    repos,
    observerTokensEnabled,
    partnerTelemetryEnabled,
    observerDeploymentTier: deploymentTier,
    observerTestbedVerifyEnabled: deploymentTier === 'testbed',
    observerTestbedLeaseEnabled,
    observerAllowWorkflowDispatch,
    observerAllowRepoWrites,
    testbedLeases,
    hubSlug: 'hub',
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: (h) => tokens.lookup(h),
    oidc,
    observerTokensEnabled,
    partnerTelemetryEnabled,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, path, token, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const mintObserver = async (label, scopes) => {
    const minted = await tokens.mintObserver(
      { label, expiresInDays: 7, scopes },
      { kind: 'hub' },
      {
        testbedVerifyEnabled: deploymentTier === 'testbed',
        allowWorkflowDispatch: deploymentTier === 'testbed' && observerAllowWorkflowDispatch,
        allowRepoWrites: deploymentTier === 'testbed' && observerAllowRepoWrites,
      },
    );
    return minted.token;
  };
  const mintPartner = async (label) => {
    const minted = await tokens.mintPartnerTelemetry({ label, expiresInDays: 7 }, { kind: 'hub' });
    return minted.token;
  };
  return {
    server,
    base,
    req,
    tokens,
    audit,
    calls,
    testbedLeases,
    mintObserver,
    mintPartner,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('config enables testbedLeaseEnabled only when all three flags hold', () => {
  const base = {
    HUB_TOKEN: 't'.repeat(32),
    DB_HOST: 'h',
    DB_PASSWORD: 'p',
  };
  assert.equal(loadConfig(base).observerTokens.testbedLeaseEnabled, false);
  assert.equal(
    loadConfig({
      ...base,
      OBSERVER_TOKENS_ENABLED: 'true',
      HUB_DEPLOYMENT_TIER: 'production',
      OBSERVER_TESTBED_LEASE_ENABLED: 'true',
    }).observerTokens.testbedLeaseEnabled,
    false,
  );
  assert.equal(
    loadConfig({
      ...base,
      OBSERVER_TOKENS_ENABLED: 'true',
      HUB_DEPLOYMENT_TIER: 'testbed',
      OBSERVER_TESTBED_LEASE_ENABLED: 'false',
    }).observerTokens.testbedLeaseEnabled,
    false,
  );
  assert.equal(
    loadConfig({
      ...base,
      OBSERVER_TOKENS_ENABLED: 'true',
      HUB_DEPLOYMENT_TIER: 'testbed',
      OBSERVER_TESTBED_LEASE_ENABLED: 'true',
    }).observerTokens.testbedLeaseEnabled,
    true,
  );
});

test('production hub refuses all lease routes with 403 even when flag is true', async () => {
  const env = await makeEnv({ deploymentTier: 'production', observerTestbedLeaseEnabled: true });
  try {
    const r1 = await env.req('GET', '/api/testbed/leases', HUB_ADMIN_JWT);
    assert.equal(r1.status, 403);
    const r2 = await env.req('POST', '/api/testbed/leases', HUB_ADMIN_JWT, {
      mode: 'shared',
      reason: 'should fail on prod',
    });
    assert.equal(r2.status, 403);
    const r3 = await env.req('DELETE', '/api/testbed/leases', HUB_ADMIN_JWT);
    assert.equal(r3.status, 403);
  } finally {
    await env.close();
  }
});

test('default-off testbed hub refuses all lease routes with 403', async () => {
  const env = await makeEnv({ deploymentTier: 'testbed', observerTestbedLeaseEnabled: false });
  try {
    assert.equal((await env.req('GET', '/api/testbed/leases', HUB_ADMIN_JWT)).status, 403);
    const tok = await env.mintObserver('obs-verify', ['fleet:read', 'testbed:verify']);
    assert.equal((await env.req('GET', '/api/testbed/leases', tok)).status, 403);
    const meta = await env.req('GET', '/api/observer-tokens', HUB_ADMIN_JWT);
    assert.equal(meta.status, 200);
    assert.equal(meta.json.testbedLeaseEnabled, false);
  } finally {
    await env.close();
  }
});

test('enforces scope and principal isolation on lease routes', async () => {
  const env = await makeEnv();
  try {
    const noScopeTok = await env.mintObserver('read-only', ['fleet:read']);
    const partnerTok = await env.mintPartner('partner-1');
    assert.equal((await env.req('GET', '/api/testbed/leases', noScopeTok)).status, 403);
    assert.equal(
      (
        await env.req('POST', '/api/testbed/leases', noScopeTok, {
          mode: 'shared',
          reason: 'no scope',
        })
      ).status,
      403,
    );
    assert.equal((await env.req('GET', '/api/testbed/leases', partnerTok)).status, 403);
    assert.equal((await env.req('GET', '/api/testbed/leases', SPOKE_ADMIN_JWT)).status, 403);
    const meta = await env.req('GET', '/api/observer-tokens', HUB_ADMIN_JWT);
    assert.equal(meta.status, 200);
    assert.equal(meta.json.testbedLeaseEnabled, true);
  } finally {
    await env.close();
  }
});

test('reader-writer semantics, renewal, upgrade, expiry, release, and force-release', async () => {
  let clock = Date.parse('2026-12-19T20:00:00.000Z');
  const env = await makeEnv({ now: () => clock });
  try {
    const obsA = await env.mintObserver('Verifier A', ['fleet:read', 'testbed:verify']);
    const obsB = await env.mintObserver('Verifier B', ['fleet:read', 'testbed:verify']);

    // Two concurrent shared leases succeed.
    const syntheticToken = `ghp_${'a'.repeat(36)}`;
    const a1 = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'shared',
      reason: `Check health with secret ${syntheticToken}`,
      ttlMinutes: 15,
    });
    assert.equal(a1.status, 201);
    assert.equal(a1.json.lease.mode, 'shared');
    assert.equal(a1.json.renewed, false);
    assert.doesNotMatch(a1.json.lease.reason, /ghp_/);
    assert.match(a1.json.lease.reason, /\[redacted:github-token\]/);

    const b1 = await env.req('POST', '/api/testbed/leases', obsB, {
      mode: 'shared',
      reason: 'Read-only Pulse check',
      ttlMinutes: 10,
    });
    assert.equal(b1.status, 201);

    const status1 = await env.req('GET', '/api/testbed/leases', obsA);
    assert.equal(status1.status, 200);
    assert.equal(status1.json.active, true);
    assert.equal(status1.json.mode, 'shared');
    assert.equal(status1.json.leases.length, 2);

    // Same holder re-acquiring shared renews in place.
    const aRenew = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'shared',
      reason: 'Renewing read-only check',
      ttlMinutes: 20,
    });
    assert.equal(aRenew.status, 200);
    assert.equal(aRenew.json.renewed, true);
    assert.equal(aRenew.json.lease.id, a1.json.lease.id);

    // Exclusive upgrade fails while B holds shared.
    const aUpgradeBlocked = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'exclusive',
      reason: 'Try upgrade while B active',
    });
    assert.equal(aUpgradeBlocked.status, 409);
    assert.equal(aUpgradeBlocked.json.code, 'lease_held');
    assert.equal(aUpgradeBlocked.json.lease.holderLabel, 'Verifier B');

    // Cross-holder release by observer is 403.
    const badRel = await env.req('DELETE', `/api/testbed/leases/${b1.json.lease.id}`, obsA);
    assert.equal(badRel.status, 403);

    // B releases its shared lease; A can now upgrade to exclusive.
    const bRel = await env.req('DELETE', '/api/testbed/leases', obsB);
    assert.equal(bRel.status, 200);
    assert.equal(bRel.json.released, true);

    const aUpgrade = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'exclusive',
      reason: 'Cumulative train adoption',
      ttlMinutes: 30,
    });
    assert.equal(aUpgrade.status, 200);
    assert.equal(aUpgrade.json.renewed, true);
    assert.equal(aUpgrade.json.upgraded, true);
    assert.equal(aUpgrade.json.lease.mode, 'exclusive');

    // Requesting shared while holding exclusive returns 409.
    const aDowngrade = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'shared',
      reason: 'Downgrade attempt',
    });
    assert.equal(aDowngrade.status, 409);
    assert.equal(aDowngrade.json.code, 'lease_held');

    // B cannot acquire shared while A holds exclusive.
    const bBlocked = await env.req('POST', '/api/testbed/leases', obsB, {
      mode: 'shared',
      reason: 'Blocked read check',
    });
    assert.equal(bBlocked.status, 409);
    assert.equal(bBlocked.json.code, 'lease_held');
    assert.equal(bBlocked.json.lease.mode, 'exclusive');
    assert.match(bBlocked.json.error, /lease_held/);

    // Hub admin without force=true gets 409; with force=true releases + audits.
    const noForce = await env.req(
      'DELETE',
      `/api/testbed/leases/${a1.json.lease.id}`,
      HUB_ADMIN_JWT,
    );
    assert.equal(noForce.status, 409);
    const forced = await env.req(
      'DELETE',
      `/api/testbed/leases/${a1.json.lease.id}?force=true&reason=operator+override`,
      HUB_ADMIN_JWT,
    );
    assert.equal(forced.status, 200);
    assert.equal(forced.json.forced, true);
    assert.equal(forced.json.lease.releaseReason, 'operator override');
    assert.ok(env.audit.events.some((e) => e.event === 'testbed_lease.force_released'));

    // TTL expiry automatically clears lease.
    const bEx = await env.req('POST', '/api/testbed/leases', obsB, {
      mode: 'exclusive',
      reason: 'Short TTL test',
      ttlMinutes: 5,
    });
    assert.equal(bEx.status, 201);
    clock += 6 * 60_000;
    const afterExpiry = await env.req('GET', '/api/testbed/leases', obsA);
    assert.equal(afterExpiry.status, 200);
    assert.equal(afterExpiry.json.active, false);
    assert.equal(afterExpiry.json.leases.length, 0);
  } finally {
    await env.close();
  }
});

// #2802: a verification turn must never wait out a lease. The refusal is immediate, carries what a
// BLOCKED checkpoint needs (mode, holder, expiry, remaining seconds), and a default exclusive lease
// outlasts the default 900 s turn budget, so the only safe move is to end the turn and retry later.
test('lease_held is immediate and names holder and expiry so a turn never waits out a lease', async () => {
  const DEFAULT_MAX_TURN_SECONDS = 900;
  const start = Date.parse('2026-12-19T20:00:00.000Z');
  let clock = start;
  const env = await makeEnv({ now: () => clock });
  try {
    const obsA = await env.mintObserver('Verifier A', ['fleet:read', 'testbed:verify']);
    const obsB = await env.mintObserver('Verifier B', ['fleet:read', 'testbed:verify']);

    const held = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'exclusive',
      reason: 'Adopt release train',
    });
    assert.equal(held.status, 201);

    // Holder B's verification turn asks for the lease 5 s in: refused with no clock advance.
    clock = start + 5_000;
    const blocked = await env.req('POST', '/api/testbed/leases', obsB, {
      mode: 'exclusive',
      reason: 'Verify issue acceptance criteria',
    });
    assert.equal(clock, start + 5_000, 'acquire must not wait for the blocking lease');
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, 'lease_held');
    assert.equal(blocked.json.lease.mode, 'exclusive');
    assert.equal(blocked.json.lease.holderLabel, 'Verifier A');
    assert.equal(blocked.json.lease.expiresAt, '2026-12-19T20:30:00.000Z');
    assert.equal(blocked.json.lease.remainingSeconds, 1795);
    assert.match(blocked.json.error, /held by Verifier A until 2026-12-19T20:30:00\.000Z/);
    assert.ok(
      blocked.json.lease.remainingSeconds > DEFAULT_MAX_TURN_SECONDS,
      'waiting in-turn for a default exclusive lease would exceed the default turn budget',
    );

    // The status read used for the checkpoint reports the same holder and expiry.
    const status = await env.req('GET', '/api/testbed/leases', obsB);
    assert.equal(status.status, 200);
    assert.equal(status.json.leases.length, 1);
    assert.equal(status.json.leases[0].holderLabel, 'Verifier A');
    assert.equal(status.json.leases[0].remainingSeconds, 1795);

    // A later turn (after expiry) acquires without anyone releasing or re-sending anything.
    clock = start + 30 * 60_000 + 1_000;
    const retried = await env.req('POST', '/api/testbed/leases', obsB, {
      mode: 'exclusive',
      reason: 'Verify issue acceptance criteria',
    });
    assert.equal(retried.status, 201);
    assert.equal(retried.json.lease.holderLabel, 'Verifier B');
  } finally {
    await env.close();
  }
});

test('write boundary blocks observer workflow dispatch and pull merge when another holder holds any lease', async () => {
  const env = await makeEnv();
  try {
    const obsA = await env.mintObserver('Conductor A', [
      'fleet:read',
      'testbed:verify',
      'repos:workflow-dispatch',
      'repos:write',
    ]);
    const obsB = await env.mintObserver('Reader B', ['fleet:read', 'testbed:verify']);

    // No active lease: dispatch and merge proceed.
    const d0 = await env.req(
      'POST',
      '/api/repos/example-fleet/workflows/adopt-release.yml/dispatch',
      obsA,
      { inputs: { version: 'main' } },
    );
    assert.equal(d0.status, 202);
    const m0 = await env.req('POST', '/api/repos/example-fleet/pulls/12/merge', obsA, {});
    assert.equal(m0.status, 200);

    // Reader B acquires a SHARED lease -> Conductor A is blocked on both dispatch and merge.
    const bShared = await env.req('POST', '/api/testbed/leases', obsB, {
      mode: 'shared',
      reason: 'Live read verification',
    });
    assert.equal(bShared.status, 201);

    const dBlocked = await env.req(
      'POST',
      '/api/repos/example-fleet/workflows/adopt-release.yml/dispatch',
      obsA,
      { inputs: { version: 'main' } },
    );
    assert.equal(dBlocked.status, 409);
    assert.equal(dBlocked.json.code, 'lease_held');
    assert.equal(dBlocked.json.lease.holderLabel, 'Reader B');

    const mBlocked = await env.req('POST', '/api/repos/example-fleet/pulls/12/merge', obsA, {});
    assert.equal(mBlocked.status, 409);
    assert.equal(mBlocked.json.code, 'lease_held');
    assert.equal(env.calls.dispatch.length, 1);
    assert.equal(env.calls.merge.length, 1);

    // Release B; Conductor A acquires EXCLUSIVE -> Conductor A itself can dispatch and merge.
    await env.req('DELETE', '/api/testbed/leases', obsB);
    const aEx = await env.req('POST', '/api/testbed/leases', obsA, {
      mode: 'exclusive',
      reason: 'Release train adoption',
    });
    assert.equal(aEx.status, 201);

    const dSelf = await env.req(
      'POST',
      '/api/repos/example-fleet/workflows/adopt-release.yml/dispatch',
      obsA,
      { inputs: { version: 'main' } },
    );
    assert.equal(dSelf.status, 202);
    const mSelf = await env.req('POST', '/api/repos/example-fleet/pulls/12/merge', obsA, {});
    assert.equal(mSelf.status, 200);
    assert.equal(env.calls.dispatch.length, 2);
    assert.equal(env.calls.merge.length, 2);
  } finally {
    await env.close();
  }
});

test('validates lease request parameters strictly', async () => {
  const env = await makeEnv();
  try {
    const obsA = await env.mintObserver('Validator', ['fleet:read', 'testbed:verify']);
    assert.equal(
      (await env.req('POST', '/api/testbed/leases', obsA, { mode: 'bogus', reason: 'abc' })).status,
      400,
    );
    assert.equal(
      (await env.req('POST', '/api/testbed/leases', obsA, { mode: 'shared', reason: 'ab' })).status,
      400,
    );
    assert.equal(
      (
        await env.req('POST', '/api/testbed/leases', obsA, {
          mode: 'shared',
          reason: 'bad ttl',
          ttlMinutes: 61,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await env.req('POST', '/api/testbed/leases', obsA, {
          mode: 'shared',
          reason: 'bad ttl',
          ttlMinutes: 0,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await env.req('POST', '/api/testbed/leases', obsA, {
          mode: 'shared',
          reason: 'float ttl',
          ttlMinutes: 5.5,
        })
      ).status,
      400,
    );
    assert.equal((await env.req('DELETE', '/api/testbed/leases/not-a-uuid', obsA)).status, 400);
  } finally {
    await env.close();
  }
});

test('PgTestbedLeaseStore uses transaction, advisory lock, expiry sweep, and rollback on error', async () => {
  const queries = [];
  let released = 0;
  const fakeRow = {
    id: '11111111-2222-3333-4444-555555555555',
    hub_slug: 'hub',
    mode: 'exclusive',
    holder_id: 'observer:obs-1',
    holder_label: 'Conductor',
    actor: 'observer:obs-1',
    reason: 'Train adoption',
    acquired_at: '2026-12-20T00:00:00.000Z',
    renewed_at: null,
    expires_at: '2026-12-20T00:30:00.000Z',
    released_at: null,
    released_by: null,
    release_reason: null,
  };
  const pool = {
    connect: async () => ({
      query: async (sql, params = []) => {
        queries.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
        if (String(sql).includes('INSERT INTO testbed_leases')) return { rows: [fakeRow] };
        if (String(sql).includes('SELECT * FROM testbed_leases')) return { rows: [] };
        return { rows: [] };
      },
      release: () => {
        released += 1;
      },
    }),
  };
  const store = new PgTestbedLeaseStore(pool);
  const nowIso = '2026-12-20T00:00:00.000Z';

  await store.withLock('hub', nowIso, async (tx) => {
    const active = await tx.listActive();
    assert.deepEqual(active, []);
    const inserted = await tx.insert({
      id: fakeRow.id,
      hubSlug: 'hub',
      mode: 'exclusive',
      holderId: fakeRow.holder_id,
      holderLabel: fakeRow.holder_label,
      actor: fakeRow.actor,
      reason: fakeRow.reason,
      acquiredAt: fakeRow.acquired_at,
      renewedAt: null,
      expiresAt: fakeRow.expires_at,
    });
    assert.equal(inserted.id, fakeRow.id);
    assert.equal(inserted.mode, 'exclusive');
  });

  assert.equal(released, 1);
  assert.equal(queries[0].sql, 'BEGIN');
  assert.match(queries[1].sql, /pg_advisory_xact_lock\(hashtext\('testbed_leases:' \|\| \$1\)\)/);
  assert.deepEqual(queries[1].params, ['hub']);
  assert.match(
    queries[2].sql,
    /UPDATE testbed_leases SET released_at = \$2, released_by = 'system', release_reason = 'expired'/,
  );
  assert.deepEqual(queries[2].params, ['hub', nowIso]);
  assert.match(
    queries[3].sql,
    /SELECT \* FROM testbed_leases WHERE hub_slug = \$1 AND released_at IS NULL/,
  );
  assert.match(queries[4].sql, /INSERT INTO testbed_leases/);
  assert.equal(queries[5].sql, 'COMMIT');

  queries.length = 0;
  await assert.rejects(
    () =>
      store.withLock('hub', nowIso, async () => {
        throw new Error('boom inside tx');
      }),
    /boom inside tx/,
  );
  assert.equal(released, 2);
  assert.equal(queries[0].sql, 'BEGIN');
  assert.equal(queries.at(-1).sql, 'ROLLBACK');
});
