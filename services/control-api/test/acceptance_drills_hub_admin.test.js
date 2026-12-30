// Acceptance drills (implementation plan 7.3, #1144) exercised by a human
// `hub-admin` principal (OIDC token, no HUB_TOKEN) end to end over node:http:
//
// 1. Directive audit (`run-diagnostic`): POST /api/tenants/:slug/directives and
//    GET /api/tenants/:slug/directives/:id emit `directive.created`; spoke /
//    non-hub-admin callers are refused (403); non-allowed directive types
//    (`restart`, `reload-config`) are refused for `hub-admin` (403).
// 2. Time-boxed break-glass: POST /api/tenants/:slug/breakglass and
//    POST /api/tenants/:slug/breakglass/:id/revoke emit `breakglass.granted` and
//    `breakglass.revoked` for the verified identity only; typing another
//    identity or calling as a spoke / non-hub-admin is refused (403).
// 3. Tenant secret rotation:
//    - Human-entered value (`POST /api/secrets/:name/value`) after one-use
//      confirmation emits `secret.value.set` without echoing the value;
//      missing confirmation fails closed (403); non-human / spoke callers are
//      refused (403).
//    - API-generated secret rotation (`secret-rotate` request approval via
//      `POST /api/requests/:id/approve`) after one-use confirmation rotates the
//      generated secret, emits `secret.rotated`, and optionally queues a
//      `restart` directive; `hub-agent` is refused because `secret-rotate` is
//      not delegable (409).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { Breakglass } from '../src/breakglass.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { Directives } from '../src/directives.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { OidcVerifier } from '../src/oidc.js';
import { Requests } from '../src/requests.js';
import { scopesForRole } from '../src/scopes.js';
import { parseProvisionPolicy, Secrets, VALUE_ACTION } from '../src/secrets.js';
import { FakeAudit, FakeGcp, FakeKube, FakePool, FakeReqPool } from './fakes.js';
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

const HUB_TOKEN = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-drill-1');
const acmeKey = makeKey('RS256', 'acme-drill-1');
const SENTINEL = 'fixture-drill-secret-value-9a2f';

const POLICY = { platformNames: ['platform--hub-agents--*'] };

/** Table-backed fake understanding only the SQL shapes breakglass.js issues. */
class FakeBgPool {
  constructor() {
    this.rows = [];
    this.now = Date.now();
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const now = new Date(this.now);
    const pick = (r) => ({ ...r });
    if (s.startsWith('SELECT id FROM breakglass_grants WHERE slug = $1 AND identity = $2')) {
      return {
        rows: this.rows
          .filter(
            (r) =>
              r.slug === args[0] &&
              r.identity === args[1] &&
              r.status === 'active' &&
              r.expiresAt > now,
          )
          .map((r) => ({ id: r.id })),
      };
    }
    if (s.startsWith('INSERT INTO breakglass_grants')) {
      const [id, slug, identity, ticket, reason, scope, requester, seconds] = args;
      this.rows.push({
        id,
        slug,
        identity,
        ticket,
        reason,
        scope,
        status: 'active',
        requester,
        durationSeconds: Number(seconds),
        grantedAt: now,
        expiresAt: new Date(now.getTime() + Number(seconds) * 1000),
        endedAt: null,
        endedBy: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM breakglass_grants WHERE slug = $1 AND id = $2')) {
      return { rows: this.rows.filter((r) => r.slug === args[0] && r.id === args[1]).map(pick) };
    }
    if (s.includes('FROM breakglass_grants WHERE slug = $1')) {
      let out = this.rows.filter((r) => r.slug === args[0]);
      if (args.length > 2) out = out.filter((r) => r.status === args[2]);
      return { rows: out.slice(0, args[1]).map(pick) };
    }
    if (s.startsWith("UPDATE breakglass_grants SET status = 'revoked'")) {
      const r = this.rows.find(
        (x) => x.slug === args[0] && x.id === args[1] && x.status === 'active',
      );
      if (r) Object.assign(r, { status: 'revoked', endedAt: now, endedBy: args[2] });
      return { rows: [], rowCount: r ? 1 : 0 };
    }
    // biome-ignore lint/style/useTemplate: matches breakglass.test.js FakeBgPool
    throw new Error('FakeBgPool: unhandled SQL ' + s);
  }
}

const hubAdminToken = () => mint(hubKey, claims({ azp: 'pulse' }));
const spokeAdminToken = () =>
  mint(
    acmeKey,
    claims({
      iss: ACME_ISSUER,
      email: 'lead@acme.example.test',
      sub: 'sub-spoke-lead',
      groups: ['/spoke-admins'],
      azp: 'pulse',
    }),
  );

async function withDrillServer(fn) {
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  gcp.secrets['tenant--acme--WEBHOOK_TOKEN'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'placeholder' },
    versions: ['fixture-initial-value'],
  };
  gcp.secrets['tenant--other--WEBHOOK_TOKEN'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['tenant--acme--SIGNING_KEY'] = {
    labels: {
      'axle-managed-by': 'control-api',
      'axle-kind': 'generate',
      'axle-bytes': '32',
      'axle-encoding': 'hex',
    },
    versions: ['a'.repeat(64)],
  };

  const tenants = {
    mustExist: async (slug) => {
      if (!['acme', 'other', 'hub'].includes(slug)) {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return { slug };
    },
    get: async (slug) => (['acme', 'other', 'hub'].includes(slug) ? { slug } : null),
    list: async () => [{ slug: 'acme' }, { slug: 'other' }],
  };

  const kube = new FakeKube();
  const directives = new Directives({
    pool: new FakePool(),
    kube,
    audit,
    tenants,
    k8sConfig: {
      namespacePrefix: 'tenant-',
      directiveConfigMap: 'gateway-directive',
      directiveAnnotation: 'axle.io/directive',
    },
    timeoutSeconds: 60,
  });

  const breakglass = new Breakglass({ pool: new FakeBgPool(), audit });

  const secrets = new Secrets({
    gcp,
    audit,
    tenants,
    github: { getFile: async () => ({ text: 'mcp:\n  servers: {}\n' }) },
    fleet: { repo: 'org/fleet', base: 'main' },
    policy: parseProvisionPolicy(JSON.stringify(POLICY)),
    hubSlug: 'hub',
  });

  const confirmations = new ConfirmationStore();
  const reqPool = new FakeReqPool();
  const requests = new Requests({
    pool: reqPool,
    audit,
    github: null,
    fleet: {},
    secrets,
    directives,
  });

  const tenantAcme = mintTenantToken('acme');
  const agentAdmin = mintHubAgentToken('admin');
  const agentReviewer = mintHubAgentToken('reviewer');
  const tokenRows = new Map([
    [tenantAcme.hash, { id: 'tok-acme', slug: 'acme', kind: 'tenant', scopes: [] }],
    [
      agentAdmin.hash,
      {
        id: 'tok-admin',
        slug: null,
        kind: 'hub-agent',
        persona: 'ops-admin',
        role: 'admin',
        scopes: scopesForRole('admin'),
      },
    ],
    [
      agentReviewer.hash,
      {
        id: 'tok-reviewer',
        slug: null,
        kind: 'hub-agent',
        persona: 'ops-reviewer',
        role: 'reviewer',
        scopes: scopesForRole('reviewer'),
      },
    ],
  ]);

  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });

  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (hash) => tokenRows.get(hash) || null,
    oidc,
  });

  const router = buildRouter({
    tenants,
    directives,
    breakglass,
    secrets,
    requests,
    confirmations,
    audit,
    mentionQueue: new MemoryMentionQueue(),
    hubSlug: 'hub',
    telemetry: { latest: async () => ({}) },
    tokens: {},
  });

  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };

  try {
    await fn({
      call,
      audit,
      gcp,
      directives,
      requests,
      tenantAcme: tenantAcme.token,
      agentAdmin: agentAdmin.token,
      agentReviewer: agentReviewer.token,
    });
  } finally {
    server.close();
  }
}

test('drill 1 (directive audit): hub-admin dispatches and reads run-diagnostic without HUB_TOKEN; unauthorized callers and disallowed types get 403', async () => {
  await withDrillServer(async ({ call, audit, directives, tenantAcme, agentReviewer }) => {
    const admin = hubAdminToken();

    // Positive: hub-admin dispatches run-diagnostic and reads it back.
    const created = await call(admin, 'POST', '/api/tenants/acme/directives', {
      type: 'run-diagnostic',
      reason: 'acceptance drill 7.3: directive audit',
      ticket: 'DRILL-1144',
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.type, 'run-diagnostic');
    assert.equal(created.body.requester, 'human:casey@example.test via pulse');

    const fetched = await call(admin, 'GET', `/api/tenants/acme/directives/${created.body.id}`);
    assert.equal(fetched.status, 200, fetched.text);
    assert.equal(fetched.body.id, created.body.id);
    assert.equal(fetched.body.type, 'run-diagnostic');

    const ev = audit.events.find(
      (e) => e.event === 'directive.created' && e.subject === created.body.id,
    );
    assert.ok(ev, 'expected directive.created audit event');
    assert.equal(ev.slug, 'acme');
    assert.equal(ev.actor, 'human:casey@example.test via pulse');
    assert.equal(ev.data.type, 'run-diagnostic');
    assert.equal(ev.data.ticket, 'DRILL-1144');

    // Negative: hub-admin cannot send non-allowed directive types.
    for (const disallowed of ['restart', 'reload-config', 'rotate-tokens']) {
      const res = await call(admin, 'POST', '/api/tenants/acme/directives', {
        type: disallowed,
        reason: 'must be refused for hub-admin',
      });
      assert.equal(res.status, 403, `expected 403 for ${disallowed}, got ${res.status}`);
    }

    // Negative: hub-admin cannot read a non-allowed directive type (returns 404).
    const restart = await directives.create(
      'acme',
      { type: 'restart', reason: 'created by control-api', ticket: 'DRILL-1144', params: {} },
      { kind: 'hub', slug: null },
    );
    const hidden = await call(admin, 'GET', `/api/tenants/acme/directives/${restart.id}`);
    assert.equal(hidden.status, 404);

    // Negative: spoke tenant token targeting another tenant, spoke-admin, and
    // hub-agent without directives:diagnostic are refused (403).
    assert.equal(
      (
        await call(tenantAcme, 'POST', '/api/tenants/other/directives', {
          type: 'run-diagnostic',
          reason: 'cross-tenant probe',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(spokeAdminToken(), 'POST', '/api/tenants/acme/directives', {
          type: 'run-diagnostic',
          reason: 'spoke-admin refused',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(agentReviewer, 'POST', '/api/tenants/acme/directives', {
          type: 'run-diagnostic',
          reason: 'reviewer agent lacks directives:diagnostic',
        })
      ).status,
      403,
    );
  });
});

test('drill 2 (break-glass): hub-admin grants and revokes a time-boxed window for its own identity; other identities and callers get 403', async () => {
  await withDrillServer(async ({ call, audit, tenantAcme, agentAdmin }) => {
    const admin = hubAdminToken();

    // Positive: hub-admin grants a window (identity comes from verified token).
    const granted = await call(admin, 'POST', '/api/tenants/acme/breakglass', {
      ticket: 'DRILL-1144',
      reason: 'acceptance drill 7.3: time-boxed break-glass',
      durationMinutes: 5,
    });
    assert.equal(granted.status, 201, granted.text);
    assert.equal(granted.body.identity, 'casey@example.test');
    assert.equal(granted.body.status, 'active');
    assert.equal(granted.body.durationSeconds, 300);
    assert.equal(granted.body.requester, 'human:casey@example.test via pulse');

    const grantEv = audit.events.find(
      (e) => e.event === 'breakglass.granted' && e.subject === granted.body.id,
    );
    assert.ok(grantEv, 'expected breakglass.granted audit event');
    assert.equal(grantEv.actor, 'human:casey@example.test via pulse');

    // Positive: hub-admin revokes the window.
    const revoked = await call(
      admin,
      'POST',
      `/api/tenants/acme/breakglass/${granted.body.id}/revoke`,
      { note: 'drill complete' },
    );
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.body.status, 'revoked');
    assert.equal(revoked.body.endedBy, 'human:casey@example.test via pulse');

    const revokeEv = audit.events.find(
      (e) => e.event === 'breakglass.revoked' && e.subject === granted.body.id,
    );
    assert.ok(revokeEv, 'expected breakglass.revoked audit event');
    assert.equal(revokeEv.actor, 'human:casey@example.test via pulse');

    // Negative: typing another identity is refused (403).
    const impersonate = await call(admin, 'POST', '/api/tenants/acme/breakglass', {
      identity: 'someone-else@example.test',
      ticket: 'DRILL-1144',
      reason: 'must refuse another identity',
      durationMinutes: 5,
    });
    assert.equal(impersonate.status, 403, impersonate.text);

    // Negative: spoke tenant token, spoke-admin, and hub-agent (even admin) are refused (403).
    for (const [label, tok] of [
      ['tenant token', tenantAcme],
      ['spoke-admin', spokeAdminToken()],
      ['hub-agent admin', agentAdmin],
    ]) {
      const g = await call(tok, 'POST', '/api/tenants/acme/breakglass', {
        identity: 'other@example.test',
        ticket: 'DRILL-1144',
        reason: `${label} refused`,
        durationMinutes: 5,
      });
      assert.equal(g.status, 403, `grant should refuse ${label}`);

      const r = await call(tok, 'POST', `/api/tenants/acme/breakglass/${granted.body.id}/revoke`, {
        note: `${label} refused`,
      });
      assert.equal(r.status, 403, `revoke should refuse ${label}`);
    }
  });
});

test('drill 3a (secret rotation via value entry): hub-admin rotates a placeholder secret with confirmation; missing confirmation and non-human callers fail closed (403)', async () => {
  await withDrillServer(async ({ call, audit, gcp, tenantAcme, agentAdmin }) => {
    const admin = hubAdminToken();
    const secretName = 'tenant--acme--WEBHOOK_TOKEN';

    // Negative: missing confirmation fails closed.
    const noConfirm = await call(admin, 'POST', `/api/secrets/${secretName}/value`, {
      value: SENTINEL,
    });
    assert.equal(noConfirm.status, 403, noConfirm.text);
    assert.match(noConfirm.body.error, /confirmation required/);
    assert.equal(gcp.secrets[secretName].versions.length, 1);

    // Positive: confirm -> accept -> write new version.
    const confirm = await call(admin, 'POST', '/api/confirmations', {
      action: VALUE_ACTION,
      name: secretName,
    });
    assert.equal(confirm.status, 200, confirm.text);
    const accepted = await call(admin, 'POST', `/api/confirmations/${confirm.body.id}/accept`, {});
    assert.equal(accepted.status, 200, accepted.text);

    const written = await call(admin, 'POST', `/api/secrets/${secretName}/value`, {
      value: SENTINEL,
      confirmationId: confirm.body.id,
      note: 'acceptance drill 7.3: rotate secret',
    });
    assert.equal(written.status, 201, written.text);
    assert.deepEqual(Object.keys(written.body).sort(), ['createdAt', 'name', 'version']);
    assert.equal(written.body.version, '2');
    assert.equal(gcp.secrets[secretName].versions.length, 2);
    assert.ok(!written.text.includes(SENTINEL), 'response must never echo secret value');

    const ev = audit.events.find((e) => e.event === 'secret.value.set');
    assert.ok(ev, 'expected secret.value.set audit event');
    assert.equal(ev.actor, 'human:casey@example.test via pulse');
    assert.equal(ev.subject, secretName);
    assert.equal(ev.data.note, 'acceptance drill 7.3: rotate secret');
    assert.ok(!JSON.stringify(audit.events).includes(SENTINEL), 'audit must never carry value');

    // Negative: non-human callers (hub-agent, tenant token, HUB_TOKEN) are refused (403).
    for (const [label, tok] of [
      ['hub-agent admin', agentAdmin],
      ['tenant token', tenantAcme],
      ['HUB_TOKEN', HUB_TOKEN],
    ]) {
      const denied = await call(tok, 'POST', `/api/secrets/${secretName}/value`, {
        value: SENTINEL,
        confirmationId: 'unused',
      });
      assert.equal(denied.status, 403, `expected 403 for ${label}`);
    }

    // Negative: spoke-admin cannot rotate another tenant's secret.
    const crossTenantConfirm = await call(spokeAdminToken(), 'POST', '/api/confirmations', {
      action: VALUE_ACTION,
      name: 'tenant--other--WEBHOOK_TOKEN',
    });
    assert.equal(crossTenantConfirm.status, 403, crossTenantConfirm.text);
  });
});

test('drill 3b (secret rotation via secret-rotate request): hub-admin approves a non-delegable secret-rotate request without HUB_TOKEN; hub-agent is refused', async () => {
  await withDrillServer(async ({ call, audit, gcp, requests, agentAdmin }) => {
    const admin = hubAdminToken();
    const secretName = 'tenant--acme--SIGNING_KEY';

    const req = await requests.create(
      'acme',
      {
        kind: 'secret-rotate',
        summary: 'acceptance drill 7.3: rotate generated signing key',
        payload: { name: secretName, restart: false },
      },
      { kind: 'hub', slug: null },
    );

    // Negative: non-delegable kind refuses hub-agent approval (409).
    const agentAttempt = await call(agentAdmin, 'POST', `/api/requests/${req.id}/approve`, {
      note: 'agent must not rotate secrets',
    });
    assert.equal(agentAttempt.status, 409, agentAttempt.text);
    assert.equal(gcp.secrets[secretName].versions.length, 1);

    // Negative: human approval without confirmation fails closed (403).
    const noConfirm = await call(admin, 'POST', `/api/requests/${req.id}/approve`, {
      note: 'missing confirmation',
    });
    assert.equal(noConfirm.status, 403, noConfirm.text);
    assert.equal(gcp.secrets[secretName].versions.length, 1);

    // Positive: confirm -> accept -> approve rotates the generated secret and emits secret.rotated.
    const confirm = await call(admin, 'POST', '/api/confirmations', {
      action: 'request.approve',
      requestId: req.id,
    });
    assert.equal(confirm.status, 200, confirm.text);
    const accepted = await call(admin, 'POST', `/api/confirmations/${confirm.body.id}/accept`, {});
    assert.equal(accepted.status, 200, accepted.text);

    const approved = await call(admin, 'POST', `/api/requests/${req.id}/approve`, {
      confirmationId: confirm.body.id,
      note: 'acceptance drill 7.3: approved by hub-admin',
    });
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.body.status, 'applied');
    assert.equal(gcp.secrets[secretName].versions.length, 2);

    const rotEv = audit.events.find(
      (e) => e.event === 'secret.rotated' && e.subject === secretName,
    );
    assert.ok(rotEv, 'expected secret.rotated audit event');
    assert.equal(rotEv.data.requestId, req.id);
    assert.equal(rotEv.data.versionCount, 2);
  });
});
