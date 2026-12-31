import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import {
  buildExchangeSetupScript,
  buildManualInstructions,
  computeOutlookAgentStatus,
  createOutlookMailboxProbes,
  ORG_WIDE_MAIL_ROLE_IDS,
  OutlookAgentMailbox,
  SCRIPT_VERSION,
} from '../src/outlook-agent-mailbox.js';
import { FakeAudit } from './fakes.js';

const TENANT_ID = '22222222-2222-2222-2222-222222222222';
const ACME_MAILBOX_ID = '11111111-1111-1111-1111-111111111111';
const ACME_APP_ID = '33333333-3333-3333-3333-333333333333';
const ACME_SP_ID = '44444444-4444-4444-4444-444444444444';
const BETA_MAILBOX_ID = '55555555-5555-5555-5555-555555555555';
const BETA_APP_ID = '66666666-6666-6666-6666-666666666666';
const BETA_SP_ID = '77777777-7777-7777-7777-777777777777';
const GENERAL_GRAPH_APP_ID = '88888888-8888-8888-8888-888888888888';
const GENERAL_GRAPH_SP_ID = '99999999-9999-9999-9999-999999999999';

const HUB_TOKEN = 'hub-token-outlook-mailbox-test';
const ACME_TENANT_TOKEN = 'acme-token-outlook-mailbox-test';
const BETA_TENANT_TOKEN = 'beta-token-outlook-mailbox-test';
const AGENT_READ_TOKEN = 'agent-read-outlook-mailbox-test';

const fakeJwt = (sub, sig) =>
  [
    Buffer.from('{"alg":"RS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    sig,
  ].join('.');

const HUB_ADMIN_JWT = fakeJwt('hub-admin', 'sig-hub-admin');
const ACME_ADMIN_JWT = fakeJwt('acme-admin', 'sig-acme-admin');
const BETA_ADMIN_JWT = fakeJwt('beta-admin', 'sig-beta-admin');
const ACME_USER_JWT = fakeJwt('acme-user', 'sig-acme-user');

const VALID_CONFIG_ACME = {
  mode: 'existing',
  mailboxAddress: 'agent-acme@example.com',
  mailboxDisplayName: 'Acme Assistant',
  mailboxObjectId: ACME_MAILBOX_ID,
  tenantId: TENANT_ID,
  appId: ACME_APP_ID,
  servicePrincipalObjectId: ACME_SP_ID,
  canaryDeniedMailbox: 'other-mailbox@example.com',
};

const VALID_CONFIG_BETA = {
  mode: 'new',
  mailboxAddress: 'agent-beta@example.com',
  mailboxDisplayName: 'Beta Assistant',
  mailboxObjectId: BETA_MAILBOX_ID,
  tenantId: TENANT_ID,
  appId: BETA_APP_ID,
  servicePrincipalObjectId: BETA_SP_ID,
  canaryDeniedMailbox: 'other-mailbox@example.com',
};

const PASSING_ROUND_TRIP = {
  passed: true,
  evidence: {
    inboundTurnOnIntendedSpoke: true,
    specialistUnderForwarderAuthority: true,
    reviewerApproved: true,
    singleReplyInOriginalThreadAndSentItems: true,
    blockedReviewYieldedNoReply: true,
    duplicateNotificationSuppressed: true,
    crossSpokeIsolationVerified: true,
  },
};

async function createPgPool() {
  const db = new PGlite();
  const ddl = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
  const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS outlook_agent_mailboxes');
  assert.ok(start >= 0, 'outlook_agent_mailboxes DDL must exist in schema.sql');
  await db.exec('CREATE TABLE tenants (slug text PRIMARY KEY);');
  await db.exec("INSERT INTO tenants (slug) VALUES ('acme'), ('beta');");
  await db.exec(ddl.slice(start));
  return {
    db,
    pool: {
      query: (sql, params) => db.query(sql, params),
    },
    close: () => db.close(),
  };
}

function makeAllPassingProbes(slug = 'acme', mailboxId = ACME_MAILBOX_ID) {
  return {
    fleet: { repo: 'example-org/fleet', base: 'main' },
    github: {
      headSha: async () => 'deadbeef',
      getFile: async () => {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
    },
    graphClient: {
      credentialPresent: true,
      secrets: () => ['super-secret-graph-value-12345'],
      graph: async (path) => {
        if (path.startsWith('/users/')) {
          return {
            ok: true,
            status: 200,
            body: {
              id: mailboxId,
              mail: `agent-${slug}@example.com`,
              accountEnabled: false,
              userType: 'Member',
              onPremisesExtensionAttributes: {
                extensionAttribute1: `axle-email-channel-${slug}`,
              },
            },
          };
        }
        if (path.includes('/appRoleAssignments')) {
          return { ok: true, status: 200, body: { value: [] } };
        }
        if (path.startsWith('/servicePrincipals/')) {
          const spId = slug === 'beta' ? BETA_SP_ID : ACME_SP_ID;
          const appId = slug === 'beta' ? BETA_APP_ID : ACME_APP_ID;
          return {
            ok: true,
            status: 200,
            body: { id: spId, appId, appOwnerOrganizationId: TENANT_ID },
          };
        }
        return { ok: false, status: 404, reason: 'unexpected path' };
      },
    },
    exchangeProbe: async ({
      kind,
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxAddress,
      canaryDeniedMailbox,
      inboundRuleName,
      outboundRuleName,
    }) => {
      const identity = { slug: reqSlug, tenantId, appId, servicePrincipalObjectId };
      if (kind === 'access_boundaries') {
        return {
          ...identity,
          allowedMailbox: { target: mailboxAddress, inScope: true },
          deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
        };
      }
      if (kind === 'mail_flow_rules') {
        return {
          ...identity,
          mailboxAddress,
          inboundRuleName,
          outboundRuleName,
          inboundEnabled: true,
          outboundEnabled: true,
          internalOnly: true,
        };
      }
      return null;
    },
    subscriptionProbe: async ({
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxObjectId,
      mailboxAddress,
    }) => ({
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxObjectId,
      mailboxAddress,
      active: true,
      ageHours: 2,
      lifecycleUrlValid: true,
      deltaCursorHealthy: true,
    }),
    replyPathProbe: async ({
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxObjectId,
      mailboxAddress,
    }) => ({
      ok: true,
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxObjectId,
      mailboxAddress,
    }),
    roundTripVerifier: async ({
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxAddress,
      mailboxObjectId,
    }) => ({
      ...PASSING_ROUND_TRIP,
      slug: reqSlug,
      tenantId,
      appId,
      servicePrincipalObjectId,
      mailboxAddress,
      mailboxObjectId,
    }),
    emailTurns: {
      consumerBound: true,
      bindings: new Map([[slug, { mailboxId, issuer: 'https://auth.example.com', client: 'fwd' }]]),
    },
  };
}

function makeHttpHarness(service) {
  const tokens = {
    lookupHash: async (hash) => {
      const crypto = await import('node:crypto');
      const h = (t) => crypto.createHash('sha256').update(t).digest('hex');
      if (hash === h(ACME_TENANT_TOKEN)) {
        return { id: 'tok-acme', slug: 'acme', kind: 'tenant', role: '', persona: '', scopes: [] };
      }
      if (hash === h(BETA_TENANT_TOKEN)) {
        return { id: 'tok-beta', slug: 'beta', kind: 'tenant', role: '', persona: '', scopes: [] };
      }
      if (hash === h(AGENT_READ_TOKEN)) {
        return {
          id: 'tok-agent',
          slug: 'hub',
          kind: 'hub-agent',
          role: 'reader',
          persona: 'ops',
          scopes: ['tenants:read'],
        };
      }
      return null;
    },
  };
  const oidc = {
    enabled: true,
    verify: async (tok) => {
      if (tok === HUB_ADMIN_JWT) {
        return {
          kind: 'human',
          role: 'hub-admin',
          binding: 'hub',
          email: 'hub-admin@example.com',
          client: 'pulse',
          scopes: ['tenants:read'],
        };
      }
      if (tok === ACME_ADMIN_JWT) {
        return {
          kind: 'human',
          role: 'spoke-admin',
          binding: 'tenant:acme',
          email: 'acme-admin@example.com',
          client: 'pulse',
          scopes: ['secrets:write-value'],
        };
      }
      if (tok === BETA_ADMIN_JWT) {
        return {
          kind: 'human',
          role: 'spoke-admin',
          binding: 'tenant:beta',
          email: 'beta-admin@example.com',
          client: 'pulse',
          scopes: ['secrets:write-value'],
        };
      }
      if (tok === ACME_USER_JWT) {
        return {
          kind: 'human',
          role: 'spoke-user',
          binding: 'tenant:acme',
          email: 'acme-user@example.com',
          client: 'pulse',
          scopes: [],
        };
      }
      return null;
    },
  };
  const stub = new Proxy({}, { get: () => async () => ({}) });
  const tenants = {
    mustExist: async (slug) => {
      if (slug !== 'acme' && slug !== 'beta') {
        const err = new Error('tenant not found');
        err.status = 404;
        throw err;
      }
      return { slug, status: 'active' };
    },
  };
  const router = buildRouter({
    db: stub,
    tenants,
    tokens,
    audit: stub,
    outlookAgentMailbox: service,
    config: {},
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: tokens.lookupHash,
    oidc,
  });
  const handler = createHandler({ router, authenticator });

  async function call(method, path, { token = null, body = undefined } = {}) {
    const { Readable } = await import('node:stream');
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.url = path;
    req.headers = { host: 'control-api.local' };
    if (token) req.headers.authorization = `Bearer ${token}`;
    if (payload !== null) {
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(payload));
    }
    let status = 200;
    let raw = '';
    const res = {
      headersSent: false,
      writeHead(code) {
        status = code;
        this.headersSent = true;
      },
      end(chunk) {
        if (chunk) raw += chunk.toString();
      },
      setHeader() {},
    };
    await handler(req, res);
    return { status, body: raw ? JSON.parse(raw) : null };
  }

  return { call };
}

test('schema.sql keeps mailbox address and object ID reserved even after disable', async () => {
  const { pool, close } = await createPgPool();
  try {
    await pool.query(
      `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, mailbox_object_id, activation_state)
       VALUES ('acme', 'Agent@Example.com', $1, 'inactive')`,
      [ACME_MAILBOX_ID],
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, activation_state)
         VALUES ('beta', 'agent@example.com', 'enabled')`,
      ),
      (err) => err.code === '23505',
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, mailbox_object_id, activation_state)
         VALUES ('beta', 'other@example.com', $1, 'inactive')`,
        [ACME_MAILBOX_ID.toUpperCase()],
      ),
      (err) => err.code === '23505',
    );
    await pool.query(
      `UPDATE outlook_agent_mailboxes SET activation_state = 'disabled' WHERE slug = 'acme'`,
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, activation_state)
         VALUES ('beta', 'agent@example.com', 'inactive')`,
      ),
      (err) => err.code === '23505',
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, mailbox_object_id, activation_state)
         VALUES ('beta', 'other@example.com', $1, 'inactive')`,
        [ACME_MAILBOX_ID],
      ),
      (err) => err.code === '23505',
    );
  } finally {
    await close();
  }
});

test('auth matrix enforces read and human-only write permissions on all 6 routes', async () => {
  const { pool, close } = await createPgPool();
  try {
    const audit = new FakeAudit();
    const svc = new OutlookAgentMailbox({ pool, audit, ...makeAllPassingProbes() });
    const { call } = makeHttpHarness(svc);
    const base = '/api/tenants/acme/integrations/outlook-agent-mailbox';

    // Unauthenticated -> 401
    assert.equal((await call('GET', base)).status, 401);
    assert.equal((await call('PUT', base, { body: VALID_CONFIG_ACME })).status, 401);

    // GET admits tenant token for :slug, tenants:read hub-agent, spoke-admin for :slug, hub-admin on hub, hub token
    assert.equal((await call('GET', base, { token: ACME_TENANT_TOKEN })).status, 200);
    assert.equal((await call('GET', base, { token: AGENT_READ_TOKEN })).status, 200);
    assert.equal((await call('GET', base, { token: ACME_ADMIN_JWT })).status, 200);
    assert.equal((await call('GET', base, { token: HUB_ADMIN_JWT })).status, 200);
    assert.equal((await call('GET', base, { token: HUB_TOKEN })).status, 200);

    // GET refuses cross-tenant token, cross-tenant spoke-admin, spoke-user
    assert.equal((await call('GET', base, { token: BETA_TENANT_TOKEN })).status, 403);
    assert.equal((await call('GET', base, { token: BETA_ADMIN_JWT })).status, 403);
    assert.equal((await call('GET', base, { token: ACME_USER_JWT })).status, 403);

    // All 5 mutating routes refuse service tokens, hub-agents, spoke-user, cross-tenant admins
    const writes = [
      ['PUT', base, VALID_CONFIG_ACME],
      ['POST', `${base}/verify`, {}],
      ['POST', `${base}/round-trip`, PASSING_ROUND_TRIP],
      ['POST', `${base}/activate`, {}],
      ['POST', `${base}/disable`, {}],
    ];
    for (const [method, path, body] of writes) {
      for (const badToken of [
        HUB_TOKEN,
        ACME_TENANT_TOKEN,
        BETA_TENANT_TOKEN,
        AGENT_READ_TOKEN,
        BETA_ADMIN_JWT,
        ACME_USER_JWT,
      ]) {
        const res = await call(method, path, { token: badToken, body });
        assert.equal(res.status, 403, `${method} ${path} should reject non-authorized principal`);
      }
    }

    // spoke-admin for :slug and hub-admin on hub succeed
    assert.equal(
      (await call('PUT', base, { token: ACME_ADMIN_JWT, body: VALID_CONFIG_ACME })).status,
      200,
    );
    assert.equal(
      (await call('PUT', base, { token: HUB_ADMIN_JWT, body: VALID_CONFIG_ACME })).status,
      200,
    );
  } finally {
    await close();
  }
});

test('PUT rejects credential fields, unknown fields, and invalid addresses/GUIDs with 400', async () => {
  const { pool, close } = await createPgPool();
  try {
    const svc = new OutlookAgentMailbox({ pool, audit: new FakeAudit() });
    const { call } = makeHttpHarness(svc);
    const base = '/api/tenants/acme/integrations/outlook-agent-mailbox';

    for (const badKey of [
      'clientSecret',
      'password',
      'token',
      'bearer',
      'cookie',
      'accessToken',
      'refreshToken',
    ]) {
      const res = await call('PUT', base, {
        token: ACME_ADMIN_JWT,
        body: { ...VALID_CONFIG_ACME, [badKey]: 'should-be-rejected' },
      });
      assert.equal(res.status, 400, `field ${badKey} must be rejected with 400`);
    }

    assert.equal(
      (
        await call('PUT', base, {
          token: ACME_ADMIN_JWT,
          body: { ...VALID_CONFIG_ACME, unknownField: true },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call('PUT', base, {
          token: ACME_ADMIN_JWT,
          body: { ...VALID_CONFIG_ACME, canaryDeniedMailbox: VALID_CONFIG_ACME.mailboxAddress },
        })
      ).status,
      400,
    );
  } finally {
    await close();
  }
});

test('full lifecycle, canonical payload, ready gating, collisions, disable isolation, and state reset', async () => {
  const { pool, close } = await createPgPool();
  try {
    const audit = new FakeAudit();
    const svc = new OutlookAgentMailbox({
      pool,
      audit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });
    const { call } = makeHttpHarness(svc);
    const acmeBase = '/api/tenants/acme/integrations/outlook-agent-mailbox';
    const betaBase = '/api/tenants/beta/integrations/outlook-agent-mailbox';

    // Unconfigured default response
    const initial = await call('GET', acmeBase, { token: ACME_ADMIN_JWT });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.slug, 'acme');
    assert.equal(initial.body.configured, false);
    assert.equal(initial.body.overallStatus, 'not_configured');
    assert.equal(initial.body.ready, false);
    assert.equal(initial.body.activationState, 'inactive');
    assert.equal(initial.body.channelAvailability.separateFromMailboxAccess, true);
    assert.equal(initial.body.mailboxCapabilities.calendarAccess, 'separate');
    assert.equal(initial.body.mailboxCapabilities.inboxReadAccess, 'separate');
    assert.equal(initial.body.mailboxCapabilities.draftAccess, 'separate');
    assert.equal(initial.body.handoff.scriptVersion, SCRIPT_VERSION);
    assert.equal(initial.body.spokeScope.managementScopeName, 'axle-email-acme');
    assert.equal(initial.body.spokeScope.readWriteAssignmentName, 'axle-email-acme-readwrite');
    assert.equal(initial.body.spokeScope.sendAssignmentName, 'axle-email-acme-send');
    assert.equal(initial.body.spokeScope.inboundRuleName, 'axle-agent-no-external-in-acme');
    assert.equal(initial.body.spokeScope.outboundRuleName, 'axle-agent-no-external-out-acme');

    // Save draft without identity GUIDs -> draft
    const draft = await call('PUT', acmeBase, {
      token: ACME_ADMIN_JWT,
      body: { mode: 'existing', mailboxAddress: 'agent-acme@example.com' },
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.overallStatus, 'draft');
    assert.equal(draft.body.ready, false);

    // Save full config -> awaiting_admin_handoff
    const saved = await call('PUT', acmeBase, { token: ACME_ADMIN_JWT, body: VALID_CONFIG_ACME });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.overallStatus, 'awaiting_admin_handoff');
    assert.equal(saved.body.ready, false);
    assert.equal(saved.body.tenantPrerequisites[0].status, 'passed');

    // Cross-spoke active collision -> 409 mailbox_collision
    const collision = await call('PUT', betaBase, {
      token: BETA_ADMIN_JWT,
      body: { ...VALID_CONFIG_BETA, mailboxAddress: 'AGENT-ACME@example.com' },
    });
    assert.equal(collision.status, 409);
    assert.equal(collision.body.error, 'mailbox_collision');
    assert.equal(collision.body.kind, 'bound_to_other_spoke');

    // Save valid separate config for beta
    const betaSaved = await call('PUT', betaBase, {
      token: BETA_ADMIN_JWT,
      body: VALID_CONFIG_BETA,
    });
    assert.equal(betaSaved.status, 200);
    assert.equal(betaSaved.body.mode, 'new');
    assert.equal(betaSaved.body.spokeScope.managementScopeName, 'axle-email-beta');

    // Activate before verify -> 409 with blockingChecks
    const blockedActivate = await call('POST', `${acmeBase}/activate`, {
      token: ACME_ADMIN_JWT,
      body: {},
    });
    assert.equal(blockedActivate.status, 409);
    assert.equal(blockedActivate.body.blockingChecks.length, 5);

    // Verify all 5 domains -> verified_inactive (still not ready!)
    const verified = await call('POST', `${acmeBase}/verify`, {
      token: ACME_ADMIN_JWT,
      body: {},
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.overallStatus, 'verified_inactive');
    assert.equal(verified.body.ready, false);
    assert.equal(verified.body.mailbox.verified, true);
    assert.equal(verified.body.checks.length, 5);
    assert.ok(verified.body.checks.every((c) => c.status === 'passed'));
    const boundary = verified.body.checks.find((c) => c.id === 'access_boundaries');
    assert.deepEqual(
      boundary.subchecks.map((s) => s.name),
      [
        'sp_app_tenant_binding',
        'org_wide_mail_grants_absent',
        'allowed_mailbox_probe',
        'denied_mailbox_probe',
      ],
    );
    assert.equal(verified.body.identity.dedicatedAppPerSpoke, true);

    // Activate without round trip -> awaiting_round_trip, ready: false
    const activated = await call('POST', `${acmeBase}/activate`, {
      token: ACME_ADMIN_JWT,
      body: {},
    });
    assert.equal(activated.status, 200);
    assert.equal(activated.body.activationState, 'enabled');
    assert.equal(activated.body.overallStatus, 'awaiting_round_trip');
    assert.equal(activated.body.ready, false);
    assert.ok(activated.body.activatedAt);

    // Round trip rejects ANY client-supplied payload (booleans, strings, unknown fields)
    assert.equal(
      (
        await call('POST', `${acmeBase}/round-trip`, {
          token: ACME_ADMIN_JWT,
          body: { ...PASSING_ROUND_TRIP, note: 'no strings allowed' },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call('POST', `${acmeBase}/round-trip`, {
          token: ACME_ADMIN_JWT,
          body: PASSING_ROUND_TRIP,
        })
      ).status,
      400,
    );

    // Server-verified round trip check with empty body -> ready: true!
    const readyRes = await call('POST', `${acmeBase}/round-trip`, {
      token: ACME_ADMIN_JWT,
      body: {},
    });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.body.overallStatus, 'ready');
    assert.equal(readyRes.body.ready, true);
    assert.equal(readyRes.body.liveRoundTrip.status, 'passed');
    assert.equal(readyRes.body.nextActor, 'none');

    // Changing mailboxAddress resets round trip, checks, lastVerifiedAt, and activation
    const changed = await call('PUT', acmeBase, {
      token: ACME_ADMIN_JWT,
      body: { ...VALID_CONFIG_ACME, mailboxAddress: 'agent-acme-v2@example.com' },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.liveRoundTrip.status, 'not_run');
    assert.equal(changed.body.liveRoundTrip.evidence.reviewerApproved, false);
    assert.equal(changed.body.checks.length, 0);
    assert.equal(changed.body.lastVerifiedAt, null);
    assert.equal(changed.body.activationState, 'inactive');
    assert.equal(changed.body.ready, false);

    // Disabling acme does not affect beta
    const disabled = await call('POST', `${acmeBase}/disable`, {
      token: ACME_ADMIN_JWT,
      body: {},
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.activationState, 'disabled');
    assert.equal(disabled.body.overallStatus, 'disabled');
    assert.ok(disabled.body.disabledAt);

    const betaAfter = await call('GET', betaBase, { token: BETA_ADMIN_JWT });
    assert.equal(betaAfter.body.activationState, 'inactive');
    assert.equal(betaAfter.body.overallStatus, 'awaiting_admin_handoff');

    // Audit trail covers all mutations with sanitized data only
    const events = audit.events.map((e) => e.event);
    assert.ok(events.includes('outlook.agent_mailbox.updated'));
    assert.ok(events.includes('outlook.agent_mailbox.verified'));
    assert.ok(events.includes('outlook.agent_mailbox.round_trip_verified'));
    assert.ok(events.includes('outlook.agent_mailbox.activated'));
    assert.ok(events.includes('outlook.agent_mailbox.disabled'));
  } finally {
    await close();
  }
});

test('PowerShell setup script enforces safety, idempotency, positive/negative checks, and rejects injection', () => {
  const scriptNew = buildExchangeSetupScript({
    slug: 'acme',
    mode: 'new',
    mailboxAddress: 'agent-acme@example.com',
    mailboxDisplayName: 'Acme Agent',
    tenantId: TENANT_ID,
    appId: ACME_APP_ID,
    servicePrincipalObjectId: ACME_SP_ID,
    canaryDeniedMailbox: 'canary@example.com',
  });
  assert.match(scriptNew, /ScriptVersion: 1\.0\.0/);
  assert.match(scriptNew, /SupportsShouldProcess = \$true/);
  assert.match(scriptNew, /Type APPLY to continue/);
  assert.match(scriptNew, /\[switch\]\$AutoApprove/);
  assert.match(
    scriptNew,
    /Connect-ExchangeOnline -Organization \$ExpectedTenantId -ShowBanner:\$false/,
  );
  assert.match(scriptNew, /New-Mailbox -Shared/);
  assert.match(scriptNew, /MessageCopyForSentAsEnabled \$true/);
  assert.match(scriptNew, /axle-email-channel-acme/);
  assert.match(scriptNew, /New-ServicePrincipal/);
  assert.match(scriptNew, /axle-email-acme/);
  assert.match(scriptNew, /axle-email-acme-readwrite/);
  assert.match(scriptNew, /axle-email-acme-send/);
  assert.match(scriptNew, /axle-agent-no-external-in-acme/);
  assert.match(scriptNew, /axle-agent-no-external-out-acme/);
  assert.match(
    scriptNew,
    /Test-ServicePrincipalAuthorization -Identity \$ServicePrincipalObjectId -Resource \$MailboxAddress/,
  );
  assert.match(
    scriptNew,
    /Test-ServicePrincipalAuthorization -Identity \$ServicePrincipalObjectId -Resource \$DeniedMailboxAddress/,
  );
  assert.match(scriptNew, /Mail\.ReadBasic\.All/);

  const scriptExisting = buildExchangeSetupScript({
    slug: 'acme',
    mode: 'existing',
    mailboxAddress: 'agent-acme@example.com',
    tenantId: TENANT_ID,
    appId: ACME_APP_ID,
    servicePrincipalObjectId: ACME_SP_ID,
  });
  assert.doesNotMatch(scriptExisting, /New-Mailbox -Shared/);
  assert.match(scriptExisting, /expected SharedMailbox/);
  assert.match(scriptExisting, /\[Parameter\(Mandatory = \$true\)\]/);

  // Injection attempts must fail loudly without interpolation
  assert.throws(() =>
    buildExchangeSetupScript({
      slug: 'acme;Remove-Mailbox',
      mode: 'existing',
      mailboxAddress: 'agent@example.com',
      tenantId: TENANT_ID,
      appId: ACME_APP_ID,
      servicePrincipalObjectId: ACME_SP_ID,
    }),
  );
  assert.throws(() =>
    buildExchangeSetupScript({
      slug: 'acme',
      mode: 'existing',
      mailboxAddress: "agent';Write-Host pwned;@example.com",
      tenantId: TENANT_ID,
      appId: ACME_APP_ID,
      servicePrincipalObjectId: ACME_SP_ID,
    }),
  );
  assert.throws(() =>
    buildExchangeSetupScript({
      slug: 'acme',
      mode: 'existing',
      mailboxAddress: 'agent$(whoami)@example.com',
      tenantId: TENANT_ID,
      appId: ACME_APP_ID,
      servicePrincipalObjectId: ACME_SP_ID,
    }),
  );
  assert.throws(() =>
    buildExchangeSetupScript({
      slug: 'acme',
      mode: 'existing',
      mailboxAddress: 'agent@example.com',
      mailboxDisplayName: 'Bad`nName',
      tenantId: TENANT_ID,
      appId: ACME_APP_ID,
      servicePrincipalObjectId: ACME_SP_ID,
    }),
  );

  const steps = buildManualInstructions({
    slug: 'acme',
    mode: 'new',
    mailboxAddress: 'agent-acme@example.com',
  });
  assert.ok(steps.some((s) => s.scope === 'tenant_prerequisite'));
  assert.ok(steps.some((s) => s.scope === 'per_spoke'));
});

test('verifier detects org-wide Mail.* grants, fleet app collision, probe failures, and scrubs secrets', async () => {
  const { pool, close } = await createPgPool();
  try {
    // 1. Org-wide Mail.* grant detection for every role ID in ORG_WIDE_MAIL_ROLE_IDS
    for (const [roleId, roleName] of Object.entries(ORG_WIDE_MAIL_ROLE_IDS)) {
      const svc = new OutlookAgentMailbox({
        pool,
        audit: new FakeAudit(),
        ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
        graphClient: {
          credentialPresent: true,
          secrets: () => ['top-secret-token-value-999'],
          graph: async (path) => {
            if (path.startsWith('/users/')) {
              return {
                ok: true,
                status: 200,
                body: {
                  id: ACME_MAILBOX_ID,
                  mail: 'agent-acme@example.com',
                  accountEnabled: false,
                  userType: 'Member',
                  onPremisesExtensionAttributes: {
                    extensionAttribute1: 'axle-email-channel-acme',
                  },
                },
              };
            }
            if (path.startsWith('/servicePrincipals/') && !path.includes('/appRoleAssignments')) {
              return {
                ok: true,
                status: 200,
                body: { id: ACME_SP_ID, appId: ACME_APP_ID, appOwnerOrganizationId: TENANT_ID },
              };
            }
            return {
              ok: true,
              status: 200,
              body: { value: [{ appRoleId: roleId, resourceId: TENANT_ID }] },
            };
          },
        },
      });
      await svc.update('acme', VALID_CONFIG_ACME, 'human:admin');
      const res = await svc.verify('acme', {}, 'human:admin');
      const boundary = res.checks.find((c) => c.id === 'access_boundaries');
      assert.equal(boundary.status, 'action_required', `must fail for org-wide ${roleName}`);
      assert.equal(boundary.subchecks[1].status, 'action_required');
      assert.match(boundary.subchecks[1].detail, new RegExp(roleName.replace('.', '\\.')));
    }

    // 2. Fleet graph-permissions.yaml app collision (rejected on PUT and activate)
    const fleetYaml = `
schemaVersion: 1
tenantId: ${TENANT_ID}
apps:
  - key: acme/custom-bot
    displayName: Acme Custom App
    appId: ${GENERAL_GRAPH_APP_ID}
    servicePrincipalObjectId: ${GENERAL_GRAPH_SP_ID}
`;
    const fleetSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      github: {
        headSha: async () => 'deadbeef',
        getFile: async () => ({ text: fleetYaml }),
      },
      fleet: { repo: 'example-org/fleet', base: 'main' },
    });
    await assert.rejects(
      () =>
        fleetSvc.update(
          'acme',
          {
            ...VALID_CONFIG_ACME,
            appId: GENERAL_GRAPH_APP_ID,
            servicePrincipalObjectId: GENERAL_GRAPH_SP_ID,
          },
          'human:admin',
        ),
      (err) => err.status === 409 && err.details?.error === 'identity_collision',
    );

    // 3. Pending propagation, missing privileges, denied mailbox breach, and zero remote free-text leakage
    const secretVal = 'ultra-sensitive-client-secret-xyz';
    const leakedBody = 'Subject: Confidential Merger Body 9981';
    const mixedAudit = new FakeAudit();
    const mixedSvc = new OutlookAgentMailbox({
      pool,
      audit: mixedAudit,
      fleet: { repo: 'example-org/fleet', base: 'main' },
      github: {
        headSha: async () => 'deadbeef',
        getFile: async () => {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      },
      graphClient: {
        credentialPresent: true,
        secrets: () => [secretVal],
        graph: async () => ({
          ok: false,
          status: 403,
          reason: `forbidden Bearer fake.jwt.value with ${secretVal} and ${leakedBody}`,
        }),
      },
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxAddress,
        canaryDeniedMailbox,
      }) => {
        if (kind === 'access_boundaries') {
          return {
            slug: reqSlug,
            tenantId,
            appId,
            servicePrincipalObjectId,
            allowedMailbox: {
              target: mailboxAddress,
              status: 'pending_propagation',
              detail: leakedBody,
            },
            deniedMailbox: {
              target: canaryDeniedMailbox,
              inScope: true,
              detail: leakedBody,
            },
          };
        }
        throw Object.assign(new Error(`denied ${secretVal} ${leakedBody}`), { status: 403 });
      },
      subscriptionProbe: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
      }) => ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
        status: 'pending_propagation',
        summary: leakedBody,
        detail: leakedBody,
        nextAction: leakedBody,
      }),
      replyPathProbe: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
      }) => ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
        ok: false,
        summary: leakedBody,
        detail: leakedBody,
        nextAction: leakedBody,
      }),
      emailTurns: {
        consumerBound: true,
        bindings: new Map([['acme', { mailboxId: ACME_MAILBOX_ID }]]),
      },
    });
    await mixedSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const mixedRes = await mixedSvc.verify('acme', {}, 'human:admin');
    const serialized = JSON.stringify(mixedRes) + JSON.stringify(mixedAudit.events);
    assert.doesNotMatch(serialized, new RegExp(secretVal));
    assert.doesNotMatch(serialized, /fake\.jwt\.value/);
    assert.doesNotMatch(serialized, /Confidential Merger Body/);
    assert.equal(
      mixedRes.checks.find((c) => c.id === 'mailbox_identity').status,
      'missing_privileges',
    );
    assert.equal(
      mixedRes.checks.find((c) => c.id === 'access_boundaries').status,
      'action_required',
    );
    assert.equal(
      mixedRes.checks.find((c) => c.id === 'access_boundaries').subchecks[3].status,
      'action_required',
    );
    assert.equal(
      mixedRes.checks.find((c) => c.id === 'mail_flow_rules').status,
      'missing_privileges',
    );
    assert.equal(
      mixedRes.checks.find((c) => c.id === 'inbound_subscription').status,
      'pending_propagation',
    );
    assert.equal(
      mixedRes.checks.find((c) => c.id === 'governed_reply_path').status,
      'action_required',
    );
  } finally {
    await close();
  }
});

test('computeOutlookAgentStatus enforces ready invariant strictly', () => {
  const allPassed = [
    'mailbox_identity',
    'access_boundaries',
    'mail_flow_rules',
    'inbound_subscription',
    'governed_reply_path',
  ].map((id) => ({ id, status: 'passed' }));
  const base = {
    configured: true,
    activationState: 'enabled',
    identity: { tenantId: TENANT_ID, appId: ACME_APP_ID, servicePrincipalObjectId: ACME_SP_ID },
    collision: { hasCollision: false, kind: 'none', detail: null },
    checks: allPassed,
    liveRoundTrip: { status: 'passed', evidence: PASSING_ROUND_TRIP.evidence },
  };
  assert.equal(computeOutlookAgentStatus(base).overallStatus, 'ready');
  assert.equal(computeOutlookAgentStatus(base).ready, true);

  assert.equal(computeOutlookAgentStatus({ ...base, activationState: 'inactive' }).ready, false);
  assert.equal(
    computeOutlookAgentStatus({
      ...base,
      collision: { hasCollision: true, kind: 'bound_to_other_spoke' },
    }).ready,
    false,
  );
  assert.equal(
    computeOutlookAgentStatus({ ...base, liveRoundTrip: { status: 'not_run' } }).overallStatus,
    'awaiting_round_trip',
  );
  assert.equal(
    computeOutlookAgentStatus({ ...base, liveRoundTrip: { status: 'not_run' } }).ready,
    false,
  );
  assert.equal(computeOutlookAgentStatus({ ...base, checks: allPassed.slice(0, 4) }).ready, false);
});

test('PUT accepts null optional fields, round-trip requires crossSpokeIsolationVerified, identity edits reset state, and appRoleAssignments paginates', async () => {
  const { pool, close } = await createPgPool();
  try {
    let pageCalls = 0;
    const svc = new OutlookAgentMailbox({
      pool,
      audit: { append: async () => ({}) },
      fleet: { repo: 'example-org/fleet', base: 'main' },
      github: {
        headSha: async () => 'deadbeef',
        getFile: async () => {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      },
      graphClient: {
        credentialPresent: true,
        graphUrl: 'https://graph.microsoft.com/v1.0',
        async graph(path) {
          if (path.startsWith('/users/')) {
            return {
              ok: true,
              status: 200,
              body: {
                id: ACME_MAILBOX_ID,
                mail: 'agent@example.com',
                accountEnabled: false,
                userType: 'Member',
                onPremisesExtensionAttributes: {
                  extensionAttribute1: 'axle-email-channel-acme',
                },
              },
            };
          }
          if (path.startsWith('/servicePrincipals/') && !path.includes('/appRoleAssignments')) {
            return {
              ok: true,
              status: 200,
              body: { id: ACME_SP_ID, appId: ACME_APP_ID, appOwnerOrganizationId: TENANT_ID },
            };
          }
          if (path.includes('/appRoleAssignments')) {
            pageCalls += 1;
            if (pageCalls === 1) {
              return {
                ok: true,
                status: 200,
                body: {
                  value: [],
                  '@odata.nextLink': `https://graph.microsoft.com/v1.0/servicePrincipals/${ACME_SP_ID}/appRoleAssignments?$select=appRoleId,resourceId&$skiptoken=page2`,
                },
              };
            }
            return {
              ok: true,
              status: 200,
              body: {
                value: [
                  { appRoleId: 'b633e1c5-b582-4048-a93e-9f11b44c7e96', resourceId: TENANT_ID },
                ],
              },
            };
          }
          return { ok: false, status: 404, reason: 'unexpected' };
        },
      },
      exchangeProbe: async ({ mailboxAddress, canaryDeniedMailbox }) => ({
        allowedMailbox: { target: mailboxAddress, inScope: true },
        deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
        inboundRule: { enabled: true, internalOnly: true },
        outboundRule: { enabled: true, internalOnly: true },
      }),
      subscriptionProbe: async () => ({ ok: true, ageMinutes: 10, lifecycleValid: true }),
      replyPathProbe: async () => ({ ok: true }),
      emailTurns: {
        consumerBound: true,
        bindings: new Map([['acme', { mailboxId: ACME_MAILBOX_ID }]]),
      },
    });

    // Optional fields explicitly sent as null (as Pulse UI does when blank)
    const saved = await svc.update(
      'acme',
      {
        mode: 'existing',
        mailboxAddress: 'agent@example.com',
        mailboxDisplayName: null,
        mailboxObjectId: null,
        tenantId: TENANT_ID,
        appId: ACME_APP_ID,
        servicePrincipalObjectId: ACME_SP_ID,
        canaryDeniedMailbox: null,
      },
      'human:admin',
    );
    assert.equal(saved.mailbox.address, 'agent@example.com');
    assert.equal(saved.mailbox.objectId, '');
    assert.equal(saved.identity.canaryDeniedMailbox, '');

    // appRoleAssignments pagination catches org-wide Mail.Send on page 2
    const verified = await svc.verify('acme', {}, 'human:admin');
    assert.equal(pageCalls, 2);
    const accessCheck = verified.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(accessCheck.status, 'action_required');
    assert.equal(accessCheck.subchecks[1].status, 'action_required');
    assert.match(accessCheck.subchecks[1].detail, /Mail\.Send/);

    // Changing tenantId resets verification checks
    const updated = await svc.update(
      'acme',
      {
        ...VALID_CONFIG_ACME,
        tenantId: '99999999-9999-9999-9999-999999999999',
      },
      'human:admin',
    );
    assert.equal(updated.checks.length, 0);
    assert.equal(updated.lastVerifiedAt, null);

    // Without roundTripVerifier, POST /round-trip fails closed with 503 (no self-attestation)
    const noVerifierSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      roundTripVerifier: null,
    });
    await noVerifierSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    await noVerifierSvc.verify('acme', {}, 'human:admin');
    await noVerifierSvc.activate('acme', {}, 'human:admin');
    await assert.rejects(
      () => noVerifierSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 503 && err.details?.error === 'round_trip_verifier_unavailable',
    );

    // Server-side verifier returning passed: true without crossSpokeIsolationVerified fails closed (502)
    const badVerifierSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      roundTripVerifier: async () => ({
        passed: true,
        evidence: {
          inboundTurnOnIntendedSpoke: true,
          specialistUnderForwarderAuthority: true,
          reviewerApproved: true,
          singleReplyInOriginalThreadAndSentItems: true,
          blockedReviewYieldedNoReply: true,
          duplicateNotificationSuppressed: true,
          crossSpokeIsolationVerified: false,
        },
      }),
    });
    await assert.rejects(
      () => badVerifierSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 502 && /invalid or incomplete evidence/.test(err.message),
    );
  } finally {
    await close();
  }
});

test('createOutlookMailboxProbes validates HTTPS-only URLs, reads bearer file, enforces redirect:error, and hits /readyz', async () => {
  const empty = createOutlookMailboxProbes({});
  assert.equal(empty.exchangeProbe, null);
  assert.equal(empty.subscriptionProbe, null);
  assert.equal(empty.replyPathProbe, null);
  assert.equal(empty.roundTripVerifier, null);
  assert.deepEqual(empty.errors, []);

  const bad = createOutlookMailboxProbes({
    OUTLOOK_EXCHANGE_PROBE_URL: 'http://insecure.example.com/probe',
    OUTLOOK_SUBSCRIPTION_PROBE_URL: 'https://user:pass@example.com/sub',
    OUTLOOK_MAIL_SERVICE_URL: 'not-a-url',
  });
  assert.equal(bad.exchangeProbe, null);
  assert.equal(bad.subscriptionProbe, null);
  assert.equal(bad.replyPathProbe, null);
  assert.equal(bad.errors.length, 3);

  const seen = [];
  const good = createOutlookMailboxProbes(
    {
      OUTLOOK_EXCHANGE_PROBE_URL: 'https://probe.example.com/exchange',
      OUTLOOK_SUBSCRIPTION_PROBE_URL: 'https://probe.example.com/sub',
      OUTLOOK_MAIL_SERVICE_URL: 'https://mail.example.com:8443/internal/outlook',
      OUTLOOK_ROUND_TRIP_VERIFIER_URL: 'https://probe.example.com/round-trip',
      OUTLOOK_PROBE_BEARER_FILE: '/var/run/token',
    },
    {
      readTokenFile: async () => 'rotating-token-fixture\n',
      fetchImpl: async (url, init) => {
        seen.push({
          url: String(url),
          method: init.method,
          redirect: init.redirect,
          auth: init.headers.authorization,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
  );
  assert.deepEqual(good.errors, []);
  await good.exchangeProbe({ slug: 'acme', kind: 'mail_flow_rules' });
  await good.subscriptionProbe({ slug: 'acme', mailboxId: ACME_MAILBOX_ID });
  await good.replyPathProbe({ slug: 'acme', mailboxObjectId: ACME_MAILBOX_ID });
  await good.roundTripVerifier({ slug: 'acme', mailboxAddress: 'agent@example.com' });
  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.url.split('?')[0]}`),
    [
      'GET https://probe.example.com/exchange',
      'GET https://probe.example.com/sub',
      'GET https://mail.example.com:8443/internal/outlook',
      'POST https://probe.example.com/round-trip',
    ],
  );
  assert.match(seen[2].url, /slug=acme/);
  assert.match(seen[2].url, new RegExp(`mailboxObjectId=${ACME_MAILBOX_ID}`));
  assert.ok(
    seen.every((s) => s.redirect === 'error' && s.auth === 'Bearer rotating-token-fixture'),
  );
});

test('email-turn runtime gate enforces activation/disable per spoke, and SP/app/tenant binding fails closed', async () => {
  const { pool, close } = await createPgPool();
  try {
    const acmeSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });
    const betaSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('beta', BETA_MAILBOX_ID),
    });

    // Unconfigured spoke refuses email-turn
    await assert.rejects(
      () => acmeSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );

    // Saved + verified but NOT activated: dedicatedAppPerSpoke is true after verify, email-turn still 403
    const draft = await acmeSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    assert.equal(draft.identity.dedicatedAppPerSpoke, false);
    const verified = await acmeSvc.verify('acme', {}, 'human:admin');
    assert.equal(verified.identity.dedicatedAppPerSpoke, true);
    await assert.rejects(
      () => acmeSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );

    // Activated: both acme and beta allow email-turn with matching mailboxId
    await acmeSvc.activate('acme', {}, 'human:admin');
    assert.equal(await acmeSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID), true);
    await assert.rejects(
      () => acmeSvc.assertEmailTurnAllowed('acme', BETA_MAILBOX_ID),
      (err) => err.status === 403,
    );

    await betaSvc.update('beta', VALID_CONFIG_BETA, 'human:admin');
    await betaSvc.verify('beta', {}, 'human:admin');
    await betaSvc.activate('beta', {}, 'human:admin');
    assert.equal(await betaSvc.assertEmailTurnAllowed('beta', BETA_MAILBOX_ID), true);

    // Disabling acme immediately blocks acme email-turn while beta stays enabled
    await acmeSvc.disable('acme', {}, 'human:admin');
    await assert.rejects(
      () => acmeSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );
    assert.equal(await betaSvc.assertEmailTurnAllowed('beta', BETA_MAILBOX_ID), true);

    // Mismatched SP appId or appOwnerOrganizationId fails closed and keeps dedicatedAppPerSpoke false
    for (const spBody of [
      { id: ACME_SP_ID, appId: BETA_APP_ID, appOwnerOrganizationId: TENANT_ID },
      {
        id: ACME_SP_ID,
        appId: ACME_APP_ID,
        appOwnerOrganizationId: '99999999-9999-9999-9999-999999999999',
      },
    ]) {
      const mismatchSvc = new OutlookAgentMailbox({
        pool,
        audit: new FakeAudit(),
        ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
        graphClient: {
          credentialPresent: true,
          graph: async (path) => {
            if (path.startsWith('/users/')) {
              return {
                ok: true,
                status: 200,
                body: {
                  id: ACME_MAILBOX_ID,
                  mail: 'agent-acme@example.com',
                  accountEnabled: false,
                  userType: 'Member',
                  onPremisesExtensionAttributes: {
                    extensionAttribute1: 'axle-email-channel-acme',
                  },
                },
              };
            }
            if (path.includes('/appRoleAssignments')) {
              return { ok: true, status: 200, body: { value: [] } };
            }
            return { ok: true, status: 200, body: spBody };
          },
        },
      });
      await mismatchSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
      const res = await mismatchSvc.verify('acme', {}, 'human:admin');
      const boundary = res.checks.find((c) => c.id === 'access_boundaries');
      assert.equal(boundary.status, 'action_required');
      assert.equal(boundary.subchecks[0].name, 'sp_app_tenant_binding');
      assert.equal(boundary.subchecks[0].status, 'action_required');
      assert.equal(res.identity.dedicatedAppPerSpoke, false);
    }

    // Cross-spoke fleet manifest collision (spokes/beta/graph-permissions.yaml reuses acme's appId)
    const crossSpokeSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      fleet: { repo: 'example-org/fleet', base: 'main' },
      github: {
        headSha: async () => 'deadbeef',
        getFile: async (_repo, path) =>
          path === 'spokes/beta/graph-permissions.yaml'
            ? {
                text: `schemaVersion: 1\ntenantId: ${TENANT_ID}\napps:\n  - key: beta/anything\n    appId: ${ACME_APP_ID}\n    servicePrincipalObjectId: ${BETA_SP_ID}\n`,
              }
            : null,
      },
    });
    await assert.rejects(
      () => crossSpokeSvc.update('acme', VALID_CONFIG_ACME, 'human:admin'),
      (err) => err.status === 409 && err.details?.error === 'identity_collision',
    );

    // GitHub / manifest read failure fails closed (503 on update/activate, unavailable on verify); 404 still allowed
    const failingFleetSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      fleet: { repo: 'example-org/fleet', base: 'main' },
      github: {
        headSha: async () => 'deadbeef',
        getFile: async () => {
          throw Object.assign(new Error('GitHub 502'), { status: 502 });
        },
      },
    });
    await assert.rejects(
      () => failingFleetSvc.update('acme', VALID_CONFIG_ACME, 'human:admin'),
      (err) => err.status === 503 && err.details?.error === 'fleet_collision_unavailable',
    );
    const failVerify = await failingFleetSvc.verify('acme', {}, 'human:admin');
    assert.equal(failVerify.checks.find((c) => c.id === 'access_boundaries').status, 'unavailable');
    await assert.rejects(
      () => failingFleetSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 503 && err.details?.error === 'fleet_collision_unavailable',
    );

    const missingManifestSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      fleet: { repo: 'example-org/fleet', base: 'main' },
      github: {
        headSha: async () => 'deadbeef',
        getFile: async () => {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      },
    });
    const okMissing = await missingManifestSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    assert.equal(okMissing.mailbox.address, 'agent-acme@example.com');

    // Missing tenantId fails verification and blocks activate() (cannot activate a draft row)
    await acmeSvc.update('acme', { ...VALID_CONFIG_ACME, tenantId: null }, 'human:admin');
    const noTenantVerify = await acmeSvc.verify('acme', {}, 'human:admin');
    assert.equal(
      noTenantVerify.checks.find((c) => c.id === 'access_boundaries').status,
      'action_required',
    );
    await assert.rejects(
      () => acmeSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );
    await assert.rejects(
      () => acmeSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );
  } finally {
    await close();
  }
});

test('PowerShell tenant check prefers Get-OrganizationConfig ExternalDirectoryOrganizationId under Set-StrictMode -Version Latest', {
  skip: (() => {
    try {
      execFileSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
        stdio: 'ignore',
      });
      return false;
    } catch {
      return 'pwsh not installed';
    }
  })(),
}, () => {
  const script = buildExchangeSetupScript({
    slug: 'acme',
    mode: 'existing',
    mailboxAddress: 'agent-acme@example.com',
    tenantId: TENANT_ID,
    appId: ACME_APP_ID,
    servicePrincipalObjectId: ACME_SP_ID,
  });
  const start = script.indexOf("$actualTenantId = ''");
  const end = script.indexOf('Write-Host "[ok] Verified connected Microsoft tenant');
  assert.ok(start > 0 && end > start, 'tenant verification block must exist in script');
  const snippet = script.slice(start, end);

  const runSnippet = ({ orgConfigExpr = '$null', connExpr = '$null' }) => {
    const cmd = [
      'Set-StrictMode -Version Latest',
      "$ErrorActionPreference = 'Stop'",
      `$ExpectedTenantId = '${TENANT_ID}'`,
      `function Get-OrganizationConfig { ${orgConfigExpr} }`,
      `function Get-ConnectionInformation { ${connExpr} }`,
      snippet,
      "Write-Output 'TENANT_OK'",
    ].join('\n');
    return execFileSync('pwsh', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
  };

  // Authoritative Get-OrganizationConfig passes even when Get-ConnectionInformation only has domain Organization
  assert.equal(
    runSnippet({
      orgConfigExpr: `[pscustomobject]@{ ExternalDirectoryOrganizationId = '${TENANT_ID.toUpperCase()}' }`,
      connExpr: `[pscustomobject]@{ Organization = 'contoso.onmicrosoft.com' }`,
    }),
    'TENANT_OK',
  );
  // Mismatched ExternalDirectoryOrganizationId aborts immediately even if Get-ConnectionInformation matches
  assert.throws(
    () =>
      runSnippet({
        orgConfigExpr: `[pscustomobject]@{ ExternalDirectoryOrganizationId = '99999999-9999-9999-9999-999999999999' }`,
        connExpr: `[pscustomobject]@{ TenantID = '${TENANT_ID}' }`,
      }),
    /does not match ExpectedTenantId/,
  );
  // Absent or zero-GUID ExternalDirectoryOrganizationId falls back to Get-ConnectionInformation TenantID
  assert.equal(
    runSnippet({
      orgConfigExpr: '$null',
      connExpr: `[pscustomobject]@{ TenantID = '${TENANT_ID.toUpperCase()}' }`,
    }),
    'TENANT_OK',
  );
  assert.equal(
    runSnippet({
      orgConfigExpr: `[pscustomobject]@{ ExternalDirectoryOrganizationId = '00000000-0000-0000-0000-000000000000' }`,
      connExpr: `[pscustomobject]@{ Organization = '${TENANT_ID}' }`,
    }),
    'TENANT_OK',
  );
  // Domain-only Organization without ExternalDirectoryOrganizationId fails closed cleanly
  assert.throws(
    () =>
      runSnippet({
        orgConfigExpr: '$null',
        connExpr: `[pscustomobject]@{ Organization = 'contoso.onmicrosoft.com' }`,
      }),
    /does not match ExpectedTenantId/,
  );
  // Missing all properties fails closed cleanly (not PropertyNotFoundException)
  assert.throws(
    () =>
      runSnippet({
        orgConfigExpr: `[pscustomobject]@{ Name = 'contoso.onmicrosoft.com' }`,
        connExpr: `[pscustomobject]@{ UserPrincipalName = 'admin@example.com' }`,
      }),
    /does not match ExpectedTenantId/,
  );
});

test('review regressions: authoritative Mail.* role IDs, strict Graph mailbox identity, disabled-spoke identity reservation, <slug>/mail collision, and OpenAPI 7-check parity', async () => {
  // 1. Authoritative Microsoft Graph application role IDs (not delegated scope IDs)
  assert.deepEqual(ORG_WIDE_MAIL_ROLE_IDS, {
    '810c84a8-4a9e-49e6-bf7d-12d183f40d01': 'Mail.Read',
    'e2a3a72e-5f79-4c64-b1b1-878b674786c9': 'Mail.ReadWrite',
    'b633e1c5-b582-4048-a93e-9f11b44c7e96': 'Mail.Send',
    '6be147d2-ea4f-4b5a-a3fa-3eab6f3c140a': 'Mail.ReadBasic',
    '693c5e45-0940-467d-9b8a-1022fb9d42ef': 'Mail.ReadBasic.All',
  });

  // 2. OpenAPI round-trip description requires server-verified empty body and all 7 evidence booleans
  const openapi = await readFile(new URL('../openapi.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(openapi, /all 6 core evidence booleans/);
  assert.match(openapi, /all 7 required evidence booleans/);
  assert.match(openapi, /crossSpokeIsolationVerified/);
  assert.match(openapi, /OUTLOOK_ROUND_TRIP_VERIFIER_URL/);

  const { pool, close } = await createPgPool();
  try {
    // 3. _checkMailboxIdentity fails closed on missing/mismatched id, mail, accountEnabled, or userType
    for (const badBody of [
      { id: ACME_MAILBOX_ID, mail: 'agent-acme@example.com', userType: 'Member' }, // missing accountEnabled
      { id: ACME_MAILBOX_ID, mail: 'wrong@example.com', accountEnabled: false, userType: 'Member' },
      {
        id: ACME_MAILBOX_ID,
        mail: 'agent-acme@example.com',
        accountEnabled: false,
        userType: 'Guest',
      },
      { mail: 'agent-acme@example.com', accountEnabled: false, userType: 'Member' }, // missing id
    ]) {
      const svc = new OutlookAgentMailbox({
        pool,
        audit: new FakeAudit(),
        ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
        graphClient: {
          credentialPresent: true,
          graph: async (path) =>
            path.startsWith('/users/')
              ? { ok: true, status: 200, body: badBody }
              : { ok: true, status: 200, body: { value: [] } },
        },
      });
      await svc.update('acme', VALID_CONFIG_ACME, 'human:admin');
      const res = await svc.verify('acme', {}, 'human:admin');
      assert.equal(res.checks.find((c) => c.id === 'mailbox_identity').status, 'action_required');
    }

    // 4. <slug>/mail general fleet app is rejected as non-dedicated
    const mailFleetYaml = `
schemaVersion: 1
tenantId: ${TENANT_ID}
apps:
  - key: acme/mail
    displayName: Acme Mail
    appId: ${ACME_APP_ID}
    servicePrincipalObjectId: ${ACME_SP_ID}
`;
    const mailFleetSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      fleet: { repo: 'org/fleet', base: 'main' },
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      github: {
        headSha: async () => 'deadbeef',
        getFile: async () => ({ text: mailFleetYaml }),
      },
    });
    const mailFleetRes = await mailFleetSvc.verify('acme', {}, 'human:admin');
    assert.equal(
      mailFleetRes.checks.find((c) => c.id === 'access_boundaries').status,
      'action_required',
    );

    // 5. Disabling acme keeps its app/SP identity reserved (beta cannot reuse it)
    const lifecycleSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });
    await lifecycleSvc.disable('acme', {}, 'human:admin');
    await assert.rejects(
      () =>
        lifecycleSvc.update(
          'beta',
          {
            ...VALID_CONFIG_BETA,
            appId: ACME_APP_ID,
            servicePrincipalObjectId: ACME_SP_ID,
          },
          'human:admin',
        ),
      (err) => err.status === 409 && err.details?.error === 'identity_collision',
    );
  } finally {
    await close();
  }
});

test('review cff39a13 regressions: required canaryDeniedMailbox, target-bound Exchange probes, and zero remote free-text leakage', async () => {
  const leakedBody = 'Subject: Secret Merger Term Sheet 4471';
  const { pool, close } = await createPgPool();
  try {
    // 1. Missing canaryDeniedMailbox fails denied_mailbox_probe (spoke_admin) even if probe returns inScope: false
    const noCanarySvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      exchangeProbe: async ({ kind, mailboxAddress }) => {
        if (kind === 'access_boundaries') {
          return {
            allowedMailbox: { target: mailboxAddress, inScope: true },
            deniedMailbox: { inScope: false },
          };
        }
        return { inboundEnabled: true, outboundEnabled: true, internalOnly: true };
      },
    });
    await noCanarySvc.update(
      'acme',
      { ...VALID_CONFIG_ACME, canaryDeniedMailbox: '' },
      'human:admin',
    );
    const noCanaryVerify = await noCanarySvc.verify('acme', {}, 'human:admin');
    const noCanaryAccess = noCanaryVerify.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(noCanaryAccess.status, 'action_required');
    assert.equal(noCanaryAccess.actor, 'spoke_admin');
    assert.equal(
      noCanaryAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'action_required',
    );
    await assert.rejects(
      () => noCanarySvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409 && /canaryDeniedMailbox/.test(err.message),
    );

    // 2. Exchange probe target validation: omitted target -> unavailable, mismatched target -> action_required, status:'passed' without match fails closed
    const missingTargetSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      exchangeProbe: async ({ kind }) => {
        if (kind === 'access_boundaries') {
          return {
            allowedMailbox: { inScope: true },
            deniedMailbox: { inScope: false },
          };
        }
        return { inboundEnabled: true, outboundEnabled: true, internalOnly: true };
      },
    });
    await missingTargetSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const missingTargetRes = await missingTargetSvc.verify('acme', {}, 'human:admin');
    const missingAccess = missingTargetRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(missingAccess.status, 'unavailable');
    assert.equal(
      missingAccess.subchecks.find((s) => s.name === 'allowed_mailbox_probe').status,
      'unavailable',
    );
    assert.equal(
      missingAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'unavailable',
    );

    const mismatchedTargetSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      exchangeProbe: async ({ kind, mailboxAddress }) => {
        if (kind === 'access_boundaries') {
          return {
            allowedMailbox: { status: 'passed' },
            deniedMailbox: { target: mailboxAddress, inScope: false },
          };
        }
        return { inboundEnabled: true, outboundEnabled: true, internalOnly: true };
      },
    });
    const mismatchedRes = await mismatchedTargetSvc.verify('acme', {}, 'human:admin');
    const mismatchedAccess = mismatchedRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(mismatchedAccess.status, 'action_required');
    assert.equal(
      mismatchedAccess.subchecks.find((s) => s.name === 'allowed_mailbox_probe').status,
      'unavailable',
    );
    assert.equal(
      mismatchedAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'action_required',
    );

    // 3. _checkGovernedReplyPath discards remote summary/detail/nextAction/actor free text
    const scrubAudit = new FakeAudit();
    const replyLeakSvc = new OutlookAgentMailbox({
      pool,
      audit: scrubAudit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      replyPathProbe: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
      }) => ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
        status: 'pending_propagation',
        summary: leakedBody,
        detail: leakedBody,
        nextAction: leakedBody,
        actor: leakedBody,
      }),
    });
    const replyLeakRes = await replyLeakSvc.verify('acme', {}, 'human:admin');
    const replyCheck = replyLeakRes.checks.find((c) => c.id === 'governed_reply_path');
    assert.equal(replyCheck.status, 'pending_propagation');
    assert.equal(replyCheck.actor, 'hub_admin');
    assert.equal(replyCheck.detail, null);
    assert.doesNotMatch(
      JSON.stringify(replyLeakRes) + JSON.stringify(scrubAudit.events),
      /Secret Merger Term Sheet/,
    );

    // 4. recordRoundTrip discards remote verifier error messages and unexpected JSON keys
    const allPassSvc = new OutlookAgentMailbox({
      pool,
      audit: scrubAudit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });
    await allPassSvc.verify('acme', {}, 'human:admin');
    await allPassSvc.activate('acme', {}, 'human:admin');

    const throwingRtSvc = new OutlookAgentMailbox({
      pool,
      audit: scrubAudit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      roundTripVerifier: async () => {
        throw new Error(leakedBody);
      },
    });
    await assert.rejects(
      () => throwingRtSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 502 && !err.message.includes('Secret Merger Term Sheet'),
    );

    const badKeyRtSvc = new OutlookAgentMailbox({
      pool,
      audit: scrubAudit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      roundTripVerifier: async () => ({
        passed: false,
        [leakedBody]: true,
        evidence: {},
      }),
    });
    await assert.rejects(
      () => badKeyRtSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 502 && !err.message.includes('Secret Merger Term Sheet'),
    );

    // 5. createOutlookMailboxProbes discards remote HTTP 500 JSON error text
    const probeClient = createOutlookMailboxProbes(
      { OUTLOOK_ROUND_TRIP_VERIFIER_URL: 'https://probe.example.com/rt' },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ message: leakedBody }), { status: 500 }),
      },
    );
    await assert.rejects(
      () => probeClient.roundTripVerifier({ slug: 'acme' }),
      (err) =>
        err.status === 500 &&
        err.message === 'Probe returned HTTP 500' &&
        !err.message.includes('Secret Merger Term Sheet'),
    );
  } finally {
    await close();
  }
});

test('review 4502f043 regressions: unconfigured fleet check fails closed on verify/activate and Exchange script aborts on drift', async () => {
  const { pool, close } = await createPgPool();
  try {
    // 1. Without github/fleet.repo, update saves draft, verify fails closed (unavailable), and activate throws 503
    const baseProbes = makeAllPassingProbes('acme', ACME_MAILBOX_ID);
    const noFleetSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      github: null,
      fleet: {},
    });
    const draft = await noFleetSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    assert.equal(draft.activationState, 'inactive');
    const verifyRes = await noFleetSvc.verify('acme', {}, 'human:admin');
    const accessCheck = verifyRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(accessCheck.status, 'unavailable');
    assert.ok(accessCheck.subchecks.every((s) => s.status === 'unavailable'));
    await assert.rejects(
      () => noFleetSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 503 && err.details?.error === 'fleet_collision_unavailable',
    );
  } finally {
    await close();
  }

  // 2. Generated PowerShell script never overwrites scopes/rules and sets ownership comment
  const script = buildExchangeSetupScript({
    slug: 'acme',
    mode: 'existing',
    mailboxAddress: 'agent-acme@example.com',
    tenantId: TENANT_ID,
    appId: ACME_APP_ID,
    servicePrincipalObjectId: ACME_SP_ID,
    canaryDeniedMailbox: 'other-mailbox@example.com',
  });
  assert.doesNotMatch(script, /\bSet-ManagementScope\b/);
  assert.doesNotMatch(script, /\bSet-TransportRule\b/);
  assert.match(script, /-Comments \$RuleOwnershipComment/);
  assert.match(script, /\$RuleOwnershipComment = "axle-email-spoke:acme mailbox:\$MailboxAddress"/);

  // Live pwsh StrictMode test for mailbox CustomAttribute1, ManagementScope, and TransportRule drift guards
  let hasPwsh = true;
  try {
    execFileSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      stdio: 'ignore',
    });
  } catch {
    hasPwsh = false;
  }
  if (!hasPwsh) return;

  const preamble = [
    'Set-StrictMode -Version Latest',
    "$ErrorActionPreference = 'Stop'",
    "$MailboxAddress = 'agent-acme@example.com'",
    "$CustomAttr = 'axle-email-channel-acme'",
    "$ScopeName = 'axle-email-acme'",
    "$InboundRuleName = 'axle-agent-no-external-in-acme'",
    "$OutboundRuleName = 'axle-agent-no-external-out-acme'",
    `$ExpectedFilter = "PrimarySmtpAddress -eq '$MailboxAddress'"`,
    '$RuleOwnershipComment = "axle-email-spoke:acme mailbox:$MailboxAddress"',
    'function Set-Mailbox { throw "MUTATED_MAILBOX" }',
    'function Enable-TransportRule { throw "ENABLED_RULE" }',
    'function New-ManagementScope { throw "CREATED_SCOPE" }',
    'function New-TransportRule { throw "CREATED_RULE" }',
    '$PSCmdlet = [pscustomobject]@{}',
    '$PSCmdlet | Add-Member -MemberType ScriptMethod -Name ShouldProcess -Value { param($t,$a) $true }',
  ].join('\n');

  const scopeStart = script.indexOf('$existingScope = Get-ManagementScope');
  const scopeEnd = script.indexOf('# 4. Per-spoke Exchange RBAC role assignments.');
  const ruleStart = script.indexOf('$inRule = Get-TransportRule');
  const ruleEnd = script.indexOf('# 6. Post-apply read-only verification.');
  const attrStart = script.indexOf('if ($null -ne $existingMailbox) {');
  const attrEnd = script.indexOf(
    'if ($PSCmdlet.ShouldProcess($MailboxAddress, "Ensure MessageCopyForSentAsEnabled',
  );
  assert.ok(scopeStart > 0 && scopeEnd > scopeStart);
  assert.ok(ruleStart > 0 && ruleEnd > ruleStart);
  assert.ok(attrStart > 0 && attrEnd > attrStart);

  const runPs = (body) =>
    execFileSync('pwsh', ['-NoProfile', '-Command', `${preamble}\n${body}`], {
      encoding: 'utf8',
    }).trim();

  // Matching scope + matching owned rules pass with zero mutations
  assert.match(
    runPs(`
      function Get-ManagementScope { [pscustomobject]@{ RecipientFilter = $ExpectedFilter } }
      function Get-TransportRule {
        param($Identity)
        if ($Identity -eq $InboundRuleName) {
          return [pscustomobject]@{ Comments = $RuleOwnershipComment; FromScope = 'NotInOrganization'; SentTo = @($MailboxAddress); State = 'Enabled' }
        }
        return [pscustomobject]@{ Comments = $RuleOwnershipComment; SentToScope = 'NotInOrganization'; From = @($MailboxAddress); State = 'Enabled' }
      }
      ${script.slice(scopeStart, scopeEnd)}
      ${script.slice(ruleStart, ruleEnd)}
    `),
    /already matches ownership and targeting/,
  );

  // Drifted RecipientFilter aborts
  assert.throws(
    () =>
      runPs(`
        function Get-ManagementScope { [pscustomobject]@{ RecipientFilter = "PrimarySmtpAddress -eq 'other@example.com'" } }
        ${script.slice(scopeStart, scopeEnd)}
      `),
    /drifted RecipientFilter/,
  );

  // Missing ownership marker on inbound rule aborts without mutating
  assert.throws(
    () =>
      runPs(`
        function Get-TransportRule {
          param($Identity)
          if ($Identity -eq $InboundRuleName) {
            return [pscustomobject]@{ Comments = 'someone-else'; FromScope = 'NotInOrganization'; SentTo = @($MailboxAddress); State = 'Enabled' }
          }
          return [pscustomobject]@{ Comments = $RuleOwnershipComment; SentToScope = 'NotInOrganization'; From = @($MailboxAddress); State = 'Enabled' }
        }
        ${script.slice(ruleStart, ruleEnd)}
      `),
    /unexpected ownership or targeting/,
  );

  // Wrong mailbox targeting on outbound rule aborts without mutating
  assert.throws(
    () =>
      runPs(`
        function Get-TransportRule {
          param($Identity)
          if ($Identity -eq $InboundRuleName) {
            return [pscustomobject]@{ Comments = $RuleOwnershipComment; FromScope = 'NotInOrganization'; SentTo = @($MailboxAddress); State = 'Enabled' }
          }
          return [pscustomobject]@{ Comments = $RuleOwnershipComment; SentToScope = 'NotInOrganization'; From = @('other@example.com'); State = 'Enabled' }
        }
        ${script.slice(ruleStart, ruleEnd)}
      `),
    /unexpected ownership or targeting/,
  );

  // Drifted CustomAttribute1 on mailbox aborts before Set-Mailbox
  assert.throws(
    () =>
      runPs(`
        $existingMailbox = [pscustomobject]@{ CustomAttribute1 = 'axle-email-channel-other' }
        ${script.slice(attrStart, attrEnd)}
      `),
    /already has CustomAttribute1/,
  );
});

test('review 2c05476f regressions: immutable PowerShell identity constants and bound probe responses', async () => {
  // 1. Configured identity values are ReadOnly constants, not overridable param() arguments
  const script = buildExchangeSetupScript({
    slug: 'acme',
    mode: 'existing',
    mailboxAddress: 'agent-acme@example.com',
    tenantId: TENANT_ID,
    appId: ACME_APP_ID,
    servicePrincipalObjectId: ACME_SP_ID,
    canaryDeniedMailbox: 'other-mailbox@example.com',
  });
  const paramMatch = script.match(/param\(([\s\S]*?)\n\)/);
  assert.ok(paramMatch, 'script must have param() block');
  assert.doesNotMatch(paramMatch[1], /\$ExpectedTenantId/);
  assert.doesNotMatch(paramMatch[1], /\$MailboxAddress/);
  assert.doesNotMatch(paramMatch[1], /\$AppId/);
  assert.doesNotMatch(paramMatch[1], /\$ServicePrincipalObjectId/);
  assert.doesNotMatch(paramMatch[1], /\$DeniedMailboxAddress/);
  assert.match(
    script,
    new RegExp(`Set-Variable -Name ExpectedTenantId -Value '${TENANT_ID}' -Option ReadOnly`),
  );

  // Under live pwsh, passing -ExpectedTenantId fails parameter binding and reassigning fails ReadOnly
  let hasPwsh = true;
  try {
    execFileSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      stdio: 'ignore',
    });
  } catch {
    hasPwsh = false;
  }
  if (hasPwsh) {
    const tmpScript = `/tmp/axle-ps-immutable-${process.pid}.ps1`;
    const { writeFile, unlink } = await import('node:fs/promises');
    await writeFile(tmpScript, script, 'utf8');
    try {
      assert.throws(
        () =>
          execFileSync(
            'pwsh',
            [
              '-NoProfile',
              '-File',
              tmpScript,
              '-ExpectedTenantId',
              '99999999-9999-9999-9999-999999999999',
            ],
            { encoding: 'utf8', stdio: 'pipe' },
          ),
        /ExpectedTenantId/,
      );
      assert.throws(
        () =>
          execFileSync(
            'pwsh',
            [
              '-NoProfile',
              '-Command',
              `Set-Variable -Name ExpectedTenantId -Value '${TENANT_ID}' -Option ReadOnly; $ExpectedTenantId = '99999999-9999-9999-9999-999999999999'`,
            ],
            { encoding: 'utf8', stdio: 'pipe' },
          ),
        /read-only|constant/i,
      );
    } finally {
      await unlink(tmpScript).catch(() => {});
    }
  }

  // 2. Unbound or mismatched responses from mail-flow, subscription, and reply-path probes fail closed
  const { pool, close } = await createPgPool();
  try {
    const unboundSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      exchangeProbe: async ({ kind, mailboxAddress, canaryDeniedMailbox }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : { inboundEnabled: true, outboundEnabled: true, internalOnly: true },
      subscriptionProbe: async () => ({
        active: true,
        ageHours: 1,
        lifecycleUrlValid: true,
        deltaCursorHealthy: true,
      }),
      replyPathProbe: async () => ({ ok: true }),
    });
    await unboundSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const unboundRes = await unboundSvc.verify('acme', {}, 'human:admin');
    assert.equal(unboundRes.checks.find((c) => c.id === 'mail_flow_rules').status, 'unavailable');
    assert.equal(
      unboundRes.checks.find((c) => c.id === 'inbound_subscription').status,
      'unavailable',
    );
    assert.equal(
      unboundRes.checks.find((c) => c.id === 'governed_reply_path').status,
      'unavailable',
    );

    const mismatchedSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      exchangeProbe: async ({ kind, mailboxAddress, canaryDeniedMailbox }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : {
              slug: 'beta',
              mailboxAddress,
              inboundRuleName: 'axle-agent-no-external-in-acme',
              outboundRuleName: 'axle-agent-no-external-out-acme',
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
      subscriptionProbe: async () => ({
        slug: 'acme',
        mailboxObjectId: BETA_MAILBOX_ID,
        active: true,
        ageHours: 1,
        lifecycleUrlValid: true,
        deltaCursorHealthy: true,
      }),
      replyPathProbe: async () => ({
        ok: true,
        slug: 'beta',
        mailboxObjectId: ACME_MAILBOX_ID,
      }),
    });
    const mismatchedRes = await mismatchedSvc.verify('acme', {}, 'human:admin');
    assert.equal(
      mismatchedRes.checks.find((c) => c.id === 'mail_flow_rules').status,
      'action_required',
    );
    assert.equal(
      mismatchedRes.checks.find((c) => c.id === 'inbound_subscription').status,
      'action_required',
    );
    assert.equal(
      mismatchedRes.checks.find((c) => c.id === 'governed_reply_path').status,
      'action_required',
    );
  } finally {
    await close();
  }
});

test('review ac4ed619 regressions: verify drift revokes activation and email-turn/round-trip enforce passing checks', async () => {
  const { pool, close } = await createPgPool();
  try {
    const audit = new FakeAudit();
    const svc = new OutlookAgentMailbox({
      pool,
      audit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });
    await svc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    await svc.verify('acme', {}, 'human:admin');
    await svc.activate('acme', {}, 'human:admin');
    const rt = await svc.recordRoundTrip('acme', {}, 'human:admin');
    assert.equal(rt.ready, true);
    assert.equal(await svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID), true);

    // Subsequent verify() detecting drift preserves activation/round-trip (observational verify)
    // while runtime and Ready strictly fail closed until checks pass again.
    const driftSvc = new OutlookAgentMailbox({
      pool,
      audit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              slug: reqSlug,
              tenantId,
              appId,
              servicePrincipalObjectId,
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: true },
            }
          : {
              slug: reqSlug,
              tenantId,
              appId,
              servicePrincipalObjectId,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
    });
    const drifted = await driftSvc.verify('acme', {}, 'human:admin');
    assert.equal(drifted.activationState, 'enabled');
    assert.ok(drifted.activatedAt !== null);
    assert.equal(drifted.liveRoundTrip.status, 'passed');
    assert.equal(drifted.ready, false);
    assert.equal(drifted.overallStatus, 'action_required');
    await assert.rejects(
      () => driftSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => driftSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );

    // Transient unavailable probe also preserves activation while failing closed, and recovers cleanly
    const unavailableSvc = new OutlookAgentMailbox({
      pool,
      audit,
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      subscriptionProbe: async () => {
        throw Object.assign(new Error('transient timeout'), { status: 503 });
      },
    });
    const transient = await unavailableSvc.verify('acme', {}, 'human:admin');
    assert.equal(transient.activationState, 'enabled');
    assert.equal(transient.liveRoundTrip.status, 'passed');
    assert.equal(transient.ready, false);
    assert.equal(transient.overallStatus, 'awaiting_admin_handoff');
    await assert.rejects(
      () => unavailableSvc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );
    const recovered = await svc.verify('acme', {}, 'human:admin');
    assert.equal(recovered.activationState, 'enabled');
    assert.equal(recovered.ready, true);
    assert.equal(await svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID), true);

    // Even if a DB row is manually left enabled with failing checks or NULL last_verified_at, runtime gates fail closed
    await pool.query(
      `UPDATE outlook_agent_mailboxes SET activation_state = 'enabled', last_verified_at = NULL WHERE slug = 'acme'`,
    );
    await assert.rejects(
      () => svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => svc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );
  } finally {
    await close();
  }
});

test('review d09fb1cd regressions: verify, activate, and recordRoundTrip reject stale concurrent writes', async () => {
  const { pool, close } = await createPgPool();
  try {
    let tick = Date.parse('2026-12-31T19:00:00.000Z');
    const nextNow = () => {
      tick += 1000;
      return tick;
    };
    const baseProbes = makeAllPassingProbes('acme', ACME_MAILBOX_ID);
    const writer = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      now: nextNow,
      ...baseProbes,
    });

    // 1. Concurrent update() during verify() rejects stale verify with 409 and preserves empty checks
    await writer.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const racingVerifySvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      now: nextNow,
      ...baseProbes,
      subscriptionProbe: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
        mailboxAddress,
      }) => {
        await writer.update(
          'acme',
          { ...VALID_CONFIG_ACME, mailboxAddress: 'agent-acme-v2@example.com' },
          'human:admin',
        );
        return {
          slug: reqSlug,
          tenantId,
          appId,
          servicePrincipalObjectId,
          mailboxObjectId,
          mailboxAddress,
          active: true,
          ageHours: 1,
          lifecycleUrlValid: true,
          deltaCursorHealthy: true,
        };
      },
    });
    await assert.rejects(
      () => racingVerifySvc.verify('acme', {}, 'human:admin'),
      (err) => err.status === 409 && err.details?.error === 'stale_write',
    );
    const afterVerifyRace = await writer.get('acme');
    assert.equal(afterVerifyRace.mailbox.address, 'agent-acme-v2@example.com');
    assert.equal(afterVerifyRace.checks.length, 0);
    assert.equal(afterVerifyRace.lastVerifiedAt, null);

    // 2. Concurrent update() during activate()'s fleet check rejects stale activate with 409
    await writer.update('acme', VALID_CONFIG_ACME, 'human:admin');
    await writer.verify('acme', {}, 'human:admin');
    let racedActivate = false;
    const racingActivateSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      now: nextNow,
      ...baseProbes,
      github: {
        headSha: async () => {
          if (!racedActivate) {
            racedActivate = true;
            await writer.update(
              'acme',
              { ...VALID_CONFIG_ACME, mailboxAddress: 'agent-acme-v3@example.com' },
              'human:admin',
            );
          }
          return 'deadbeef';
        },
        getFile: async () => {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      },
    });
    await assert.rejects(
      () => racingActivateSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409 && err.details?.error === 'stale_write',
    );
    const afterActivateRace = await writer.get('acme');
    assert.equal(afterActivateRace.mailbox.address, 'agent-acme-v3@example.com');
    assert.equal(afterActivateRace.activationState, 'inactive');

    // 3. Concurrent disable() during recordRoundTrip() rejects stale round-trip with 409
    await writer.update('acme', VALID_CONFIG_ACME, 'human:admin');
    await writer.verify('acme', {}, 'human:admin');
    await writer.activate('acme', {}, 'human:admin');
    const racingRoundTripSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      now: nextNow,
      ...baseProbes,
      roundTripVerifier: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxAddress,
        mailboxObjectId,
      }) => {
        await writer.disable('acme', {}, 'human:admin');
        return {
          ...PASSING_ROUND_TRIP,
          slug: reqSlug,
          tenantId,
          appId,
          servicePrincipalObjectId,
          mailboxAddress,
          mailboxObjectId,
        };
      },
    });
    await assert.rejects(
      () => racingRoundTripSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 409 && err.details?.error === 'stale_write',
    );
    const afterRtRace = await writer.get('acme');
    assert.equal(afterRtRace.activationState, 'disabled');
    assert.equal(afterRtRace.liveRoundTrip.status, 'not_run');
    assert.equal(afterRtRace.ready, false);
  } finally {
    await close();
  }
});

test('review 059da443 regressions: contradictory and status-only passed probe responses fail closed', async () => {
  const { pool, close } = await createPgPool();
  try {
    const baseProbes = makeAllPassingProbes('acme', ACME_MAILBOX_ID);

    // 1. Contradictory deniedMailbox ({ status: 'passed', inScope: true }) fails closed and blocks activation
    const contradictoryDeniedSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { status: 'passed', target: canaryDeniedMailbox, inScope: true },
            }
          : {
              slug: reqSlug,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
    });
    await contradictoryDeniedSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const deniedRes = await contradictoryDeniedSvc.verify('acme', {}, 'human:admin');
    const deniedAccess = deniedRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(deniedAccess.status, 'action_required');
    assert.equal(
      deniedAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'action_required',
    );
    await assert.rejects(
      () => contradictoryDeniedSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );

    // 2. Contradictory allowedMailbox ({ status: 'passed', inScope: false }) fails closed
    const contradictoryAllowedSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { status: 'passed', target: mailboxAddress, inScope: false },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : {
              slug: reqSlug,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
    });
    const allowedRes = await contradictoryAllowedSvc.verify('acme', {}, 'human:admin');
    assert.equal(
      allowedRes.checks
        .find((c) => c.id === 'access_boundaries')
        .subchecks.find((s) => s.name === 'allowed_mailbox_probe').status,
      'action_required',
    );

    // 3. Status-only allowed/denied probes (missing inScope) return unavailable
    const statusOnlySvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { status: 'passed', target: mailboxAddress },
              deniedMailbox: { status: 'passed', target: canaryDeniedMailbox },
            }
          : {
              slug: reqSlug,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
    });
    const statusOnlyRes = await statusOnlySvc.verify('acme', {}, 'human:admin');
    const statusOnlyAccess = statusOnlyRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(statusOnlyAccess.status, 'unavailable');
    assert.equal(
      statusOnlyAccess.subchecks.find((s) => s.name === 'allowed_mailbox_probe').status,
      'unavailable',
    );
    assert.equal(
      statusOnlyAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'unavailable',
    );

    // 4. Contradictory status:'passed' on mail_flow_rules, inbound_subscription, and governed_reply_path fails closed
    const contradictoryOtherSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              slug: reqSlug,
              tenantId,
              appId,
              servicePrincipalObjectId,
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : {
              status: 'passed',
              slug: reqSlug,
              tenantId,
              appId,
              servicePrincipalObjectId,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: false,
              outboundEnabled: true,
              internalOnly: true,
            },
      subscriptionProbe: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
      }) => ({
        status: 'passed',
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
        active: false,
        ageHours: 1,
        lifecycleUrlValid: true,
        deltaCursorHealthy: true,
      }),
      replyPathProbe: async ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
      }) => ({
        status: 'passed',
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId,
        ok: false,
      }),
    });
    const otherRes = await contradictoryOtherSvc.verify('acme', {}, 'human:admin');
    assert.equal(otherRes.checks.find((c) => c.id === 'mail_flow_rules').status, 'action_required');
    assert.equal(
      otherRes.checks.find((c) => c.id === 'inbound_subscription').status,
      'action_required',
    );
    assert.equal(
      otherRes.checks.find((c) => c.id === 'governed_reply_path').status,
      'action_required',
    );
  } finally {
    await close();
  }
});

test('review dbdcd012 regressions: 7-flag Ready evidence invariant in status/DB and full PowerShell AST parse', async () => {
  // 1. computeOutlookAgentStatus requires all 7 evidence flags for Ready
  const allPassed = [
    'mailbox_identity',
    'access_boundaries',
    'mail_flow_rules',
    'inbound_subscription',
    'governed_reply_path',
  ].map((id) => ({ id, status: 'passed' }));
  const base = {
    configured: true,
    activationState: 'enabled',
    identity: { tenantId: TENANT_ID, appId: ACME_APP_ID, servicePrincipalObjectId: ACME_SP_ID },
    collision: { hasCollision: false, kind: 'none', detail: null },
    checks: allPassed,
  };
  const missingFlag = computeOutlookAgentStatus({
    ...base,
    liveRoundTrip: {
      status: 'passed',
      evidence: { ...PASSING_ROUND_TRIP.evidence, crossSpokeIsolationVerified: false },
    },
  });
  assert.equal(missingFlag.ready, false);
  assert.equal(missingFlag.overallStatus, 'action_required');
  const omittedEvidence = computeOutlookAgentStatus({
    ...base,
    liveRoundTrip: { status: 'passed' },
  });
  assert.equal(omittedEvidence.ready, false);
  assert.equal(omittedEvidence.overallStatus, 'action_required');

  // 2. Postgres schema CHECK constraint rejects passed round-trip without all 7 evidence flags
  const { pool, close } = await createPgPool();
  try {
    await assert.rejects(
      pool.query(
        `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, live_round_trip_status, live_round_trip_evidence)
         VALUES ('acme', 'agent@example.com', 'passed', $1::jsonb)`,
        [JSON.stringify({ ...PASSING_ROUND_TRIP.evidence, crossSpokeIsolationVerified: false })],
      ),
      (err) => err.code === '23514',
    );
    await pool.query(
      `INSERT INTO outlook_agent_mailboxes (slug, mailbox_address, live_round_trip_status, live_round_trip_evidence)
       VALUES ('acme', 'agent@example.com', 'passed', $1::jsonb)`,
      [JSON.stringify(PASSING_ROUND_TRIP.evidence)],
    );
  } finally {
    await close();
  }

  // 3. Full PowerShell AST parse check over generated scripts (existing/new, with/without canary)
  let hasPwsh = true;
  try {
    execFileSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      stdio: 'ignore',
    });
  } catch {
    hasPwsh = false;
  }
  if (!hasPwsh) return;

  const { writeFile, unlink } = await import('node:fs/promises');
  const cases = [
    { mode: 'existing', canaryDeniedMailbox: 'other-mailbox@example.com' },
    { mode: 'existing' },
    { mode: 'new', canaryDeniedMailbox: 'other-mailbox@example.com' },
    { mode: 'new' },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const script = buildExchangeSetupScript({
      slug: 'acme',
      mailboxAddress: 'agent-acme@example.com',
      tenantId: TENANT_ID,
      appId: ACME_APP_ID,
      servicePrincipalObjectId: ACME_SP_ID,
      ...cases[i],
    });
    const tmpScript = `/tmp/axle-ps-parse-${process.pid}-${i}.ps1`;
    await writeFile(tmpScript, script, 'utf8');
    try {
      const out = execFileSync(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `$errors = $null; $tokens = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${tmpScript}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { throw ($errors | ForEach-Object { $_.Message } | Out-String) }; Write-Output 'PARSE_OK'`,
        ],
        { encoding: 'utf8' },
      ).trim();
      assert.equal(out, 'PARSE_OK');
    } finally {
      await unlink(tmpScript).catch(() => {});
    }
  }
});

test('review cd7ae9d0 regressions: unmanaged email-turn compatibility and bound round-trip verifier response', async () => {
  const { emailTurnBindings, registerEmailTurn } = await import('../src/email-turn.js');
  // 1. emailTurnBindings accepts optional boolean requireActivation and rejects non-boolean values
  const bindings = emailTurnBindings(
    JSON.stringify({
      acme: {
        issuer: 'https://auth.example.com',
        client: 'fwd',
        mailboxId: ACME_MAILBOX_ID,
        requireActivation: true,
      },
      beta: {
        issuer: 'https://auth.example.com',
        client: 'fwd',
        mailboxId: BETA_MAILBOX_ID,
      },
    }),
  );
  assert.equal(bindings.get('acme').requireActivation, true);
  assert.equal(bindings.get('beta').requireActivation, false);
  assert.throws(() =>
    emailTurnBindings(
      JSON.stringify({
        acme: {
          issuer: 'https://auth.example.com',
          client: 'fwd',
          mailboxId: ACME_MAILBOX_ID,
          requireActivation: 'yes',
        },
      }),
    ),
  );

  // registerEmailTurn passes binding as 3rd argument to checkActivation
  const seenArgs = [];
  const routes = [];
  registerEmailTurn(
    { add: (m, p, fn) => routes.push({ m, p, fn }) },
    {
      bindings,
      consumerBound: true,
      tenants: { mustExist: async (slug) => ({ slug, status: 'active' }) },
      enqueue: async () => ({ id: 'dir-1', sessionKey: 'sess-1' }),
      checkActivation: async (...args) => {
        seenArgs.push(args);
      },
    },
  );
  assert.equal(routes.length, 1);
  await routes[0].fn({
    principal: {
      kind: 'service-account',
      binding: 'hub',
      client: 'fwd',
      issuer: 'https://auth.example.com',
    },
    params: { slug: 'acme' },
    body: {
      inboundId: 'msg-1',
      mailboxId: ACME_MAILBOX_ID,
      conversationId: 'conv-1',
      actor: { kind: 'email-forwarder', objectId: BETA_MAILBOX_ID },
      message: 'hello',
    },
  });
  assert.equal(seenArgs.length, 1);
  assert.equal(seenArgs[0][2]?.requireActivation, true);

  const { pool, close } = await createPgPool();
  try {
    const svc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });

    // 2. Unmanaged spoke (no DB row): allowUnmanaged=true admits, allowUnmanaged=false denies
    assert.equal(
      await svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID, { allowUnmanaged: true }),
      true,
    );
    await assert.rejects(
      () => svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID, { allowUnmanaged: false }),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID),
      (err) => err.status === 403,
    );

    // Once a managed row exists (inactive/disabled), allowUnmanaged=true STILL denies with 403
    await svc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    await assert.rejects(
      () => svc.assertEmailTurnAllowed('acme', ACME_MAILBOX_ID, { allowUnmanaged: true }),
      (err) => err.status === 403,
    );

    // 3. recordRoundTrip rejects unbound and mismatched verifier responses (502) without setting Ready
    await svc.verify('acme', {}, 'human:admin');
    await svc.activate('acme', {}, 'human:admin');

    const unboundRtSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      roundTripVerifier: async () => PASSING_ROUND_TRIP,
    });
    await assert.rejects(
      () => unboundRtSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 502 && /did not match this spoke or mailbox/.test(err.message),
    );
    const mismatchedRtSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      roundTripVerifier: async () => ({
        ...PASSING_ROUND_TRIP,
        slug: 'beta',
        mailboxAddress: 'agent-acme@example.com',
        mailboxObjectId: ACME_MAILBOX_ID,
      }),
    });
    await assert.rejects(
      () => mismatchedRtSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 502 && /did not match this spoke or mailbox/.test(err.message),
    );
    assert.equal((await svc.get('acme')).ready, false);
  } finally {
    await close();
  }
});

test('review a2e9b5c4 regressions: Graph CustomAttribute1 ownership marker prevents cross-spoke directory collision', async () => {
  const { pool, close } = await createPgPool();
  try {
    const otherMarker = 'axle-email-channel-other-secret-spoke';
    const collisionSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      graphClient: {
        credentialPresent: true,
        graph: async (path) => {
          if (path.startsWith('/users/')) {
            return {
              ok: true,
              status: 200,
              body: {
                id: ACME_MAILBOX_ID,
                mail: 'agent-acme@example.com',
                accountEnabled: false,
                userType: 'Member',
                onPremisesExtensionAttributes: { extensionAttribute1: otherMarker },
              },
            };
          }
          if (path.includes('/appRoleAssignments')) {
            return { ok: true, status: 200, body: { value: [] } };
          }
          return {
            ok: true,
            status: 200,
            body: { id: ACME_SP_ID, appId: ACME_APP_ID, appOwnerOrganizationId: TENANT_ID },
          };
        },
      },
    });
    await collisionSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const colRes = await collisionSvc.verify('acme', {}, 'human:admin');
    const colCheck = colRes.checks.find((c) => c.id === 'mailbox_identity');
    assert.equal(colCheck.status, 'action_required');
    assert.equal(colCheck.collision.hasCollision, true);
    assert.equal(colCheck.collision.kind, 'existing_directory_object');
    assert.doesNotMatch(JSON.stringify(colRes), new RegExp(otherMarker));
    await assert.rejects(
      () => collisionSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );

    const missingMarkerSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
      graphClient: {
        credentialPresent: true,
        graph: async (path) => {
          if (path.startsWith('/users/')) {
            return {
              ok: true,
              status: 200,
              body: {
                id: ACME_MAILBOX_ID,
                mail: 'agent-acme@example.com',
                accountEnabled: false,
                userType: 'Member',
              },
            };
          }
          if (path.includes('/appRoleAssignments')) {
            return { ok: true, status: 200, body: { value: [] } };
          }
          return {
            ok: true,
            status: 200,
            body: { id: ACME_SP_ID, appId: ACME_APP_ID, appOwnerOrganizationId: TENANT_ID },
          };
        },
      },
    });
    const missRes = await missingMarkerSvc.verify('acme', {}, 'human:admin');
    const missCheck = missRes.checks.find((c) => c.id === 'mailbox_identity');
    assert.equal(missCheck.status, 'action_required');
    assert.equal(missRes.collision.hasCollision, false);
    await assert.rejects(
      () => missingMarkerSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );
  } finally {
    await close();
  }
});

test('review 60002a8c regressions: disabling a spoke keeps its mailboxAddress and mailboxObjectId reserved', async () => {
  const { pool, close } = await createPgPool();
  try {
    const svc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...makeAllPassingProbes('acme', ACME_MAILBOX_ID),
    });
    await svc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    await svc.disable('acme', {}, 'human:admin');

    // Fresh appId/spId on beta still cannot reuse disabled acme's mailboxAddress
    await assert.rejects(
      () =>
        svc.update(
          'beta',
          { ...VALID_CONFIG_BETA, mailboxAddress: VALID_CONFIG_ACME.mailboxAddress },
          'human:admin',
        ),
      (err) => err.status === 409 && err.details?.error === 'mailbox_collision',
    );
    // Fresh appId/spId and fresh address on beta still cannot reuse disabled acme's mailboxObjectId
    await assert.rejects(
      () =>
        svc.update(
          'beta',
          { ...VALID_CONFIG_BETA, mailboxObjectId: VALID_CONFIG_ACME.mailboxObjectId },
          'human:admin',
        ),
      (err) => err.status === 409 && err.details?.error === 'mailbox_collision',
    );
  } finally {
    await close();
  }
});

test('review 1471b771 regressions: all probes and round-trip verifier must echo matching spoke/tenant/app/SP bindings', async () => {
  const { pool, close } = await createPgPool();
  try {
    const baseProbes = makeAllPassingProbes('acme', ACME_MAILBOX_ID);

    // 1. Access-boundary probe omitting identity bindings -> unavailable (blocks activate)
    const missingIdSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({ kind, mailboxAddress, canaryDeniedMailbox }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : {
              slug: 'acme',
              tenantId: TENANT_ID,
              appId: ACME_APP_ID,
              servicePrincipalObjectId: ACME_SP_ID,
              mailboxAddress,
              inboundRuleName: 'axle-agent-no-external-in-acme',
              outboundRuleName: 'axle-agent-no-external-out-acme',
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
    });
    await missingIdSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const missRes = await missingIdSvc.verify('acme', {}, 'human:admin');
    const missAccess = missRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(missAccess.status, 'unavailable');
    assert.equal(
      missAccess.subchecks.find((s) => s.name === 'allowed_mailbox_probe').status,
      'unavailable',
    );
    assert.equal(
      missAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'unavailable',
    );
    await assert.rejects(
      () => missingIdSvc.activate('acme', {}, 'human:admin'),
      (err) => err.status === 409,
    );

    // 2. Access-boundary probe returning mismatched appId -> action_required (blocks activate)
    const wrongAppSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        tenantId,
        servicePrincipalObjectId,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              slug: reqSlug,
              tenantId,
              appId: BETA_APP_ID,
              servicePrincipalObjectId,
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : {
              slug: reqSlug,
              tenantId,
              appId: ACME_APP_ID,
              servicePrincipalObjectId,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
    });
    const wrongAppRes = await wrongAppSvc.verify('acme', {}, 'human:admin');
    assert.equal(
      wrongAppRes.checks.find((c) => c.id === 'access_boundaries').status,
      'action_required',
    );

    // 3. Mail-flow, subscription, reply-path omitting/mismatching appId/SP fail closed
    const badOthersSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              slug: reqSlug,
              tenantId,
              appId,
              servicePrincipalObjectId,
              allowedMailbox: { target: mailboxAddress, inScope: true },
              deniedMailbox: { target: canaryDeniedMailbox, inScope: false },
            }
          : {
              slug: reqSlug,
              tenantId,
              appId: BETA_APP_ID,
              servicePrincipalObjectId,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              inboundEnabled: true,
              outboundEnabled: true,
              internalOnly: true,
            },
      subscriptionProbe: async ({ slug: reqSlug, mailboxObjectId }) => ({
        slug: reqSlug,
        mailboxObjectId,
        active: true,
        ageHours: 1,
        lifecycleUrlValid: true,
        deltaCursorHealthy: true,
      }),
      replyPathProbe: async ({ slug: reqSlug, tenantId, appId, mailboxObjectId }) => ({
        ok: true,
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId: BETA_SP_ID,
        mailboxObjectId,
      }),
    });
    const badOthers = await badOthersSvc.verify('acme', {}, 'human:admin');
    assert.equal(
      badOthers.checks.find((c) => c.id === 'mail_flow_rules').status,
      'action_required',
    );
    assert.equal(
      badOthers.checks.find((c) => c.id === 'inbound_subscription').status,
      'unavailable',
    );
    assert.equal(
      badOthers.checks.find((c) => c.id === 'governed_reply_path').status,
      'action_required',
    );

    // 4. roundTripVerifier omitting/mismatching appId rejects with 502
    const goodSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
    });
    await goodSvc.verify('acme', {}, 'human:admin');
    await goodSvc.activate('acme', {}, 'human:admin');
    const badRtSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      roundTripVerifier: async ({ slug: reqSlug, mailboxAddress, mailboxObjectId }) => ({
        ...PASSING_ROUND_TRIP,
        slug: reqSlug,
        mailboxAddress,
        mailboxObjectId,
      }),
    });
    await assert.rejects(
      () => badRtSvc.recordRoundTrip('acme', {}, 'human:admin'),
      (err) => err.status === 502,
    );
  } finally {
    await close();
  }
});

test('review 7b69b4ce regressions: non-passing probe statuses also validate identity and target bindings', async () => {
  const { pool, close } = await createPgPool();
  try {
    const baseProbes = makeAllPassingProbes('acme', ACME_MAILBOX_ID);

    // 1. Mismatched non-passing responses are rejected as action_required (not accepted as pending_propagation / missing_privileges)
    const mismatchedNonPassingSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({
        kind,
        slug: reqSlug,
        tenantId,
        servicePrincipalObjectId,
        mailboxAddress,
        canaryDeniedMailbox,
        inboundRuleName,
        outboundRuleName,
      }) =>
        kind === 'access_boundaries'
          ? {
              slug: reqSlug,
              tenantId,
              appId: BETA_APP_ID,
              servicePrincipalObjectId,
              allowedMailbox: { target: mailboxAddress, status: 'pending_propagation' },
              deniedMailbox: { target: canaryDeniedMailbox, status: 'missing_privileges' },
            }
          : {
              slug: 'beta',
              tenantId,
              appId: ACME_APP_ID,
              servicePrincipalObjectId,
              mailboxAddress,
              inboundRuleName,
              outboundRuleName,
              status: 'pending_propagation',
            },
      subscriptionProbe: async ({ slug: reqSlug, tenantId, appId, servicePrincipalObjectId }) => ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId,
        mailboxObjectId: BETA_MAILBOX_ID,
        status: 'pending_propagation',
      }),
      replyPathProbe: async ({ slug: reqSlug, tenantId, appId, mailboxObjectId }) => ({
        slug: reqSlug,
        tenantId,
        appId,
        servicePrincipalObjectId: BETA_SP_ID,
        mailboxObjectId,
        status: 'missing_privileges',
      }),
    });
    await mismatchedNonPassingSvc.update('acme', VALID_CONFIG_ACME, 'human:admin');
    const misRes = await mismatchedNonPassingSvc.verify('acme', {}, 'human:admin');
    const misAccess = misRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(misAccess.status, 'action_required');
    assert.equal(
      misAccess.subchecks.find((s) => s.name === 'allowed_mailbox_probe').status,
      'action_required',
    );
    assert.equal(
      misAccess.subchecks.find((s) => s.name === 'denied_mailbox_probe').status,
      'action_required',
    );
    assert.equal(misRes.checks.find((c) => c.id === 'mail_flow_rules').status, 'action_required');
    assert.equal(
      misRes.checks.find((c) => c.id === 'inbound_subscription').status,
      'action_required',
    );
    assert.equal(
      misRes.checks.find((c) => c.id === 'governed_reply_path').status,
      'action_required',
    );

    // 2. Omitted bindings on non-passing responses return unavailable (not pending_propagation)
    const unboundNonPassingSvc = new OutlookAgentMailbox({
      pool,
      audit: new FakeAudit(),
      ...baseProbes,
      exchangeProbe: async ({ kind }) =>
        kind === 'access_boundaries'
          ? {
              allowedMailbox: { status: 'pending_propagation' },
              deniedMailbox: { status: 'pending_propagation' },
            }
          : { status: 'pending_propagation' },
      subscriptionProbe: async () => ({ status: 'pending_propagation' }),
      replyPathProbe: async () => ({ status: 'pending_propagation' }),
    });
    const unboundRes = await unboundNonPassingSvc.verify('acme', {}, 'human:admin');
    const unboundAccess = unboundRes.checks.find((c) => c.id === 'access_boundaries');
    assert.equal(unboundAccess.status, 'unavailable');
    assert.equal(unboundRes.checks.find((c) => c.id === 'mail_flow_rules').status, 'unavailable');
    assert.equal(
      unboundRes.checks.find((c) => c.id === 'inbound_subscription').status,
      'unavailable',
    );
    assert.equal(
      unboundRes.checks.find((c) => c.id === 'governed_reply_path').status,
      'unavailable',
    );
  } finally {
    await close();
  }
});
