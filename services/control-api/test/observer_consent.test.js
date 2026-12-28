import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObserverConsent, personasForObserverScopes } from '../src/observer-consent.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit } from './fakes.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  actor: 'human:admin@example.test via pulse',
};
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  actor: 'human:lead@acme.example via pulse',
};

class ConsentTestPool {
  constructor() {
    this.codes = new Map();
    this.tokens = new Map();
  }
  async query(sql, params = []) {
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q.startsWith('INSERT INTO observer_consent_codes')) {
      const [code_hash, label, scopes, expires_in_days, consumer_origin, approved_by, expires_at] =
        params;
      const row = {
        code_hash,
        label,
        scopes: JSON.parse(scopes),
        expires_in_days,
        consumer_origin,
        approved_by,
        expires_at,
        consumed_at: null,
      };
      this.codes.set(code_hash, row);
      return { rows: [row] };
    }
    if (q.startsWith('UPDATE observer_consent_codes SET consumed_at')) {
      const [code_hash, nowIso] = params;
      const row = this.codes.get(code_hash);
      if (!row || row.consumed_at !== null || Date.parse(row.expires_at) <= Date.parse(nowIso)) {
        return { rows: [] };
      }
      row.consumed_at = nowIso;
      return { rows: [row] };
    }
    if (q.startsWith('INSERT INTO tokens')) {
      const [id, slug, token_hash, label, created_by, role, scopes, expires_at] = params;
      const row = {
        id,
        slug,
        token_hash,
        label,
        created_by,
        kind: 'observer',
        role,
        scopes,
        expires_at,
      };
      this.tokens.set(id, row);
      return { rows: [row] };
    }
    throw new Error(`Unexpected SQL in ConsentTestPool: ${q}`);
  }
}

const fakeTenants = {
  async get(slug) {
    return slug === 'hub' ? { slug: 'hub' } : null;
  },
};

test('ObserverConsent: production hub refuses testbed:verify (403); approve never leaks axo_ in URL; single-use exchange refuses replay and expiry', async () => {
  const pool = new ConsentTestPool();
  const audit = new FakeAudit();
  let nowMs = Date.parse('2026-12-16T00:00:00Z');
  const tokens = new Tokens({ pool, audit, tenants: fakeTenants, hubSlug: 'hub' });

  // Production hub: testbed:verify is ALWAYS refused 403.
  const prodConsent = new ObserverConsent({
    pool,
    tokens,
    audit,
    config: {
      enabled: true,
      handoffEnabled: false,
      deploymentTier: 'production',
      testbedVerifyEnabled: false,
    },
    now: () => nowMs,
  });

  await assert.rejects(
    () =>
      prodConsent.approve(
        {
          label: 'maint-verifier',
          scopes: ['tenants:read', 'testbed:verify'],
          consumerCallback:
            'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
          state: 'state_12345678',
        },
        HUB_ADMIN,
      ),
    (err) => err.status === 403 && /testbed:verify/.test(err.message),
  );

  // Spoke admin cannot approve hub observer consent.
  await assert.rejects(
    () =>
      prodConsent.approve(
        {
          label: 'maint-ro',
          scopes: ['tenants:read'],
          consumerCallback:
            'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
          state: 'state_12345678',
        },
        SPOKE_ADMIN,
      ),
    (err) => err.status === 403,
  );

  // Valid read-only approval returns one-time code, NEVER axo_ in redirectUrl or Postgres.
  const approved = await prodConsent.approve(
    {
      label: 'maint-ro',
      scopes: ['tenants:read', 'diagnostics:read'],
      consumerCallback: 'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
      state: 'state_12345678',
    },
    HUB_ADMIN,
  );
  assert.ok(approved.code.startsWith('axc_'));
  assert.equal(approved.redirectUrl.includes('axo_'), false);
  assert.equal(new URL(approved.redirectUrl).searchParams.get('code'), approved.code);
  assert.equal(new URL(approved.redirectUrl).searchParams.get('state'), 'state_12345678');

  // Server-to-server exchange mints axo_... token with allowedPersonas=['main'].
  const exchanged = await prodConsent.exchange({ code: approved.code });
  assert.ok(exchanged.token.startsWith('axo_'));
  assert.deepEqual(exchanged.allowedPersonas, ['main']);
  assert.equal(exchanged.deploymentTier, 'production');

  // Replay of same code fails with 400.
  await assert.rejects(
    () => prodConsent.exchange({ code: approved.code }),
    (err) => err.status === 400 && /expired, unknown, or already used/.test(err.message),
  );

  // Expired code (>60s) fails with 400.
  const approved2 = await prodConsent.approve(
    {
      label: 'maint-ro-2',
      scopes: ['tenants:read'],
      consumerCallback: 'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
      state: 'state_87654321',
    },
    HUB_ADMIN,
  );
  nowMs += 61_000;
  await assert.rejects(
    () => prodConsent.exchange({ code: approved2.code }),
    (err) => err.status === 400,
  );
});

test('ObserverConsent on testbed hub with testbedAutoVerify=true permits testbed:verify and pins allowedPersonas to [testbed-verifier]', async () => {
  const pool = new ConsentTestPool();
  const audit = new FakeAudit();
  const tokens = new Tokens({ pool, audit, tenants: fakeTenants, hubSlug: 'hub' });
  const testbedConsent = new ObserverConsent({
    pool,
    tokens,
    audit,
    config: {
      enabled: true,
      handoffEnabled: false,
      deploymentTier: 'testbed',
      testbedVerifyEnabled: true,
    },
  });

  const approved = await testbedConsent.approve(
    {
      label: 'testbed-verifier-conn',
      scopes: ['tenants:read', 'testbed:verify'],
      consumerCallback: 'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
      state: 'state_testbed_1',
    },
    HUB_ADMIN,
  );
  const exchanged = await testbedConsent.exchange({ code: approved.code });
  assert.ok(exchanged.token.startsWith('axo_'));
  assert.equal(exchanged.deploymentTier, 'testbed');
  assert.deepEqual(exchanged.allowedPersonas, ['testbed-verifier']);
  assert.deepEqual(personasForObserverScopes(['tenants:read']), ['main']);
  assert.deepEqual(personasForObserverScopes(['tenants:read', 'testbed:verify']), [
    'testbed-verifier',
  ]);
});
