// Hub-admin second-factor reset: a different hub admin only, audit before any
// credential is removed, and no reset when the Keycloak client or the audit
// write is missing.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { ConfigError } from '../src/config.js';
import { HttpError } from '../src/http.js';
import {
  ENROLL_ACTIONS,
  factorCreatedAt,
  HubMfaReset,
  INVITE_ACTIONS,
  isSameAdmin,
  keycloakAdminFromEnv,
  RESET_TTL_MS,
} from '../src/hub-mfa-reset.js';
import { FakeAudit } from './fakes.js';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const APPROVER_ID = '33333333-3333-4333-8333-333333333333';
const TOTP_ID = '44444444-4444-4444-8444-444444444444';

function admin(over = {}) {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: ADMIN_ID,
    email: 'admin@example.test',
    client: 'pulse',
    ...over,
  };
}

function approver() {
  return admin({ subject: APPROVER_ID, email: 'approver@example.test' });
}

function targetUser(over = {}) {
  return {
    id: OTHER_ID,
    email: 'other@example.test',
    username: 'other',
    requiredActions: [],
    ...over,
  };
}

function fakeKeycloak(over = {}) {
  const calls = [];
  const creds = over.creds ?? [
    { id: 'otp-1', type: 'otp' },
    { id: 'web-1', type: 'webauthn' },
    { id: 'rec-1', type: 'recovery-authn-codes' },
    { id: 'pw-1', type: 'password' },
  ];
  const kc = {
    configured: true,
    group: 'hub-admins',
    calls,
    async getUser(id) {
      calls.push(['getUser', id]);
      if (over.missing) throw new HttpError(404, 'hub admin not found');
      const email = id === ADMIN_ID ? 'admin@example.test' : 'other@example.test';
      return targetUser({ email, requiredActions: [], ...(over.user || {}), id });
    },
    async groups(id) {
      calls.push(['groups', id]);
      return over.groups ?? [{ name: 'hub-admins', path: '/hub-admins' }];
    },
    async credentials(id) {
      calls.push(['credentials', id]);
      return creds;
    },
    async deleteCredential(userId, credentialId) {
      calls.push(['delete', userId, credentialId]);
      if (over.deleteFails) throw new HttpError(502, 'identity provider refused the reset');
    },
    async logout(id) {
      calls.push(['logout', id]);
      if (over.logoutFails) throw new HttpError(502, 'identity provider refused the reset');
    },
    async setRequiredActions(id, actions) {
      calls.push(['actions', id, actions]);
      if (over.actionsFails) throw new HttpError(502, 'identity provider refused the reset');
      return actions;
    },
    async sendEnrollEmail(id) {
      calls.push(['email', id]);
      return over.emailOk !== false;
    },
  };
  return kc;
}

function service(over = {}) {
  const audit = over.audit || new FakeAudit();
  const keycloak = over.keycloak === undefined ? fakeKeycloak(over.kc) : over.keycloak;
  return {
    reset: new HubMfaReset({ audit, keycloak, hubSlug: 'hub', now: over.now }),
    audit,
    keycloak,
  };
}

const body = { userId: OTHER_ID, verifiedOutOfBand: true };

test('keycloakAdminFromEnv stays unconfigured without a secret and refuses a bad URL', () => {
  assert.equal(keycloakAdminFromEnv({}).configured, false);
  assert.equal(
    keycloakAdminFromEnv({
      KEYCLOAK_ADMIN_BASE_URL: 'http://keycloak-http.platform.svc.cluster.local:80',
      KEYCLOAK_ADMIN_REALM: 'hub',
      KEYCLOAK_ADMIN_CLIENT_ID: 'control-api-mfa',
    }).configured,
    false,
  );
  const ok = keycloakAdminFromEnv({
    KEYCLOAK_ADMIN_BASE_URL: 'http://keycloak-http.platform.svc.cluster.local:80',
    KEYCLOAK_ADMIN_REALM: 'hub',
    KEYCLOAK_ADMIN_CLIENT_ID: 'control-api-mfa',
    KEYCLOAK_ADMIN_CLIENT_SECRET: 'secret',
    KEYCLOAK_ADMIN_GROUP: 'hub-admins',
  });
  assert.equal(ok.configured, true);
  assert.equal(ok.baseUrl, 'http://keycloak-http.platform.svc.cluster.local:80');
  assert.equal(ok.passkeyRequired, false);
  const pk = keycloakAdminFromEnv({
    KEYCLOAK_ADMIN_BASE_URL: 'http://keycloak-http.platform.svc.cluster.local:80',
    KEYCLOAK_ADMIN_REALM: 'hub',
    KEYCLOAK_ADMIN_CLIENT_ID: 'control-api-mfa',
    KEYCLOAK_ADMIN_CLIENT_SECRET: 'secret',
    KEYCLOAK_ADMIN_PASSKEY_REQUIRED: 'true',
  });
  assert.equal(pk.passkeyRequired, true);
  assert.equal(
    keycloakAdminFromEnv({ KEYCLOAK_ADMIN_PASSKEY_REQUIRED: 'true' }).passkeyRequired,
    true,
  );
  assert.throws(
    () =>
      keycloakAdminFromEnv({
        KEYCLOAK_ADMIN_BASE_URL: 'http://auth.example.test',
        KEYCLOAK_ADMIN_REALM: 'hub',
        KEYCLOAK_ADMIN_CLIENT_ID: 'control-api-mfa',
        KEYCLOAK_ADMIN_CLIENT_SECRET: 'secret',
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      keycloakAdminFromEnv({
        KEYCLOAK_ADMIN_CLIENT_SECRET: 'secret',
      }),
    ConfigError,
  );
});

test('isSameAdmin matches the user id or the verified email', () => {
  assert.equal(isSameAdmin(admin(), { id: ADMIN_ID, email: 'other@example.test' }), true);
  assert.equal(isSameAdmin(admin(), { id: OTHER_ID, email: 'Admin@example.test' }), true);
  assert.equal(isSameAdmin(admin(), { id: OTHER_ID, email: 'other@example.test' }), false);
  assert.equal(isSameAdmin(admin({ email: '' }), { id: OTHER_ID, email: '' }), false);
});

test('a different hub admin approves a needs-human reset, and the audit names both people', async () => {
  const { reset, audit, keycloak } = service();
  const opened = await reset.open(admin(), body);
  assert.equal(opened.status, 'needs-human');
  assert.deepEqual(
    keycloak.calls.filter((c) => c[0] === 'delete' || c[0] === 'logout'),
    [],
    'filing the request removes nothing',
  );
  const out = await reset.approve(approver(), opened.id);
  assert.deepEqual(out.removed, ['otp', 'webauthn', 'recovery-authn-codes']);
  assert.deepEqual(out.requiredActions, [...ENROLL_ACTIONS]);
  assert.equal(out.sessionsEnded, true);
  assert.equal(out.email, 'sent');
  assert.equal(out.requesterEmail, 'admin@example.test');
  assert.equal(out.approverEmail, 'approver@example.test');
  assert.deepEqual(
    keycloak.calls.filter((c) => c[0] === 'delete').map((c) => c[2]),
    ['otp-1', 'web-1', 'rec-1'],
    'password credentials stay',
  );
  const completed = audit.events.filter(
    (e) => e.event === 'identity.mfa_reset' && e.data.outcome === 'completed',
  );
  assert.equal(completed.length, 1);
  assert.equal(completed[0].data.requesterEmail, 'admin@example.test');
  assert.equal(completed[0].data.approverEmail, 'approver@example.test');
  assert.equal(completed[0].subject, OTHER_ID);
  assert.equal(completed[0].slug, 'hub');
  const filed = audit.events.find((e) => e.data.outcome === 'filed');
  assert.equal(filed.data.requesterEmail, 'admin@example.test');
  assert.equal(filed.data.userId, OTHER_ID);
  const started = audit.events.findIndex((e) => e.data.outcome === 'started');
  const firstDelete = keycloak.calls.findIndex((c) => c[0] === 'delete');
  const logout = keycloak.calls.findIndex((c) => c[0] === 'logout');
  assert.ok(started >= 0 && firstDelete > 0 && logout > firstDelete);
  assert.equal(audit.events[started].data.requesterEmail, 'admin@example.test');
  assert.equal(audit.events[started].data.approverEmail, 'approver@example.test');
});

test('mail that is not configured is recorded and does not undo the reset', async () => {
  const { reset, audit, keycloak } = service({ kc: { emailOk: false } });
  const opened = await reset.open(admin(), body);
  const out = await reset.approve(approver(), opened.id);
  assert.equal(out.email, 'not-configured');
  assert.equal(out.sessionsEnded, true);
  assert.ok(keycloak.calls.some((c) => c[0] === 'logout'));
  assert.equal(
    audit.events.find((e) => e.data.outcome === 'completed').data.email,
    'not-configured',
  );
});

test('an admin cannot approve a reset of their own account, by user id or email', async () => {
  const { reset, audit, keycloak } = service();
  const opened = await reset.open(approver(), { userId: ADMIN_ID, verifiedOutOfBand: true });
  await assert.rejects(
    reset.approve(admin(), opened.id),
    (e) => e instanceof HttpError && e.status === 403 && /own account/.test(e.message),
  );
  assert.ok(!keycloak.calls.some((c) => c[0] === 'delete' || c[0] === 'logout'));
  assert.equal(audit.events.filter((e) => e.data.outcome === 'completed').length, 0);
  const refused = audit.events.filter((e) => e.data.outcome === 'refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].data.requesterEmail, 'approver@example.test');
  assert.equal(refused[0].data.approverEmail, 'admin@example.test');

  const email = service({ kc: { user: { email: 'admin@example.test' } } });
  const filed = await email.reset.open(approver(), body);
  await assert.rejects(
    email.reset.approve(admin(), filed.id),
    (e) => e.status === 403 && /own account/.test(e.message),
  );
  assert.ok(!email.keycloak.calls.some((c) => c[0] === 'delete' || c[0] === 'logout'));
  assert.ok(
    email.audit.events.some(
      (e) =>
        e.data.outcome === 'refused' &&
        e.data.reason === 'self-approval' &&
        e.data.approverEmail === 'admin@example.test',
    ),
  );
});

test('the admin who filed the reset cannot approve it, by user id or email', async () => {
  const { reset, audit, keycloak } = service();
  const opened = await reset.open(admin(), body);
  await assert.rejects(
    reset.approve(admin(), opened.id),
    (e) => e instanceof HttpError && e.status === 403 && /filed the reset/.test(e.message),
  );
  assert.ok(!keycloak.calls.some((c) => c[0] === 'delete' || c[0] === 'logout'));
  assert.ok(
    audit.events.some(
      (e) =>
        e.data.outcome === 'refused' &&
        e.data.reason === 'requester-approval' &&
        e.data.requesterEmail === 'admin@example.test' &&
        e.data.approverEmail === 'admin@example.test',
    ),
  );

  const email = service();
  const filed = await email.reset.open(admin(), body);
  await assert.rejects(
    email.reset.approve(admin({ subject: APPROVER_ID, email: 'admin@example.test' }), filed.id),
    (e) => e.status === 403 && /filed the reset/.test(e.message),
  );
  assert.ok(!email.keycloak.calls.some((c) => c[0] === 'delete' || c[0] === 'logout'));
});

test('a reset expires one hour after it is filed', async () => {
  let now = 1_700_000_000_000;
  const { reset, keycloak } = service({ now: () => now });
  const opened = await reset.open(admin(), body);
  now += RESET_TTL_MS + 1;
  await assert.rejects(
    reset.approve(approver(), opened.id),
    (e) => e instanceof HttpError && e.status === 410,
  );
  assert.ok(!keycloak.calls.some((c) => c[0] === 'delete' || c[0] === 'logout'));
});

test('a second approval does not run while the first is in flight', async () => {
  const { reset, keycloak } = service();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const read = keycloak.credentials.bind(keycloak);
  keycloak.credentials = async (id) => {
    const rows = await read(id);
    await gate;
    return rows;
  };
  const opened = await reset.open(admin(), body);
  const first = reset.approve(approver(), opened.id);
  for (let i = 0; i < 20 && !keycloak.calls.some((c) => c[0] === 'credentials'); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(keycloak.calls.some((c) => c[0] === 'credentials'));
  const third = admin({
    subject: '55555555-5555-4555-8555-555555555555',
    email: 'third@example.test',
  });
  await assert.rejects(reset.approve(third, opened.id), (e) => e.status === 409);
  release();
  const out = await first;
  assert.equal(out.sessionsEnded, true);
  assert.equal(keycloak.calls.filter((c) => c[0] === 'delete').length, 3);
});

test('a failure after a credential is removed still ends the session', async () => {
  const { reset, keycloak, audit } = service({ kc: { actionsFails: true } });
  const opened = await reset.open(admin(), body);
  await assert.rejects(reset.approve(approver(), opened.id), (e) => e.status === 502);
  assert.ok(keycloak.calls.some((c) => c[0] === 'delete'));
  assert.ok(keycloak.calls.some((c) => c[0] === 'logout'));
  assert.equal(audit.events.find((e) => e.data.outcome === 'failed').data.step, 'required-actions');
  assert.equal(audit.events.filter((e) => e.data.outcome === 'completed').length, 0);
});

test('unauthorized callers are refused and leave no audit of a completed reset', async () => {
  const callers = [
    { kind: 'hub', role: 'admin', binding: 'hub', subject: ADMIN_ID, email: 'hub@example.test' },
    {
      kind: 'hub-agent',
      role: 'hub-admin',
      binding: 'hub',
      persona: 'main',
      subject: ADMIN_ID,
      email: '',
    },
    {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:example',
      subject: ADMIN_ID,
      email: 'spoke@example.test',
    },
    {
      kind: 'human',
      role: 'hub-admin',
      binding: 'tenant:example',
      subject: ADMIN_ID,
      email: 'admin@example.test',
    },
    {
      kind: 'service-account',
      role: 'hub-admin',
      binding: 'hub',
      subject: 'service-account-mcp',
      email: '',
    },
    null,
  ];
  for (const caller of callers) {
    const { reset, audit, keycloak } = service();
    await assert.rejects(
      reset.open(caller, body),
      (e) => e instanceof HttpError && e.status === 403,
      JSON.stringify(caller),
    );
    assert.equal(keycloak.calls.length, 0);
    assert.equal(audit.events.length, 0);
    await assert.rejects(
      reset.approve(caller, OTHER_ID),
      (e) => e instanceof HttpError && e.status === 403,
      JSON.stringify(caller),
    );
    assert.equal(keycloak.calls.length, 0);
    assert.equal(audit.events.length, 0);
  }
});

test('requireHumanRoute admits only a hub-realm hub admin on the reset route', () => {
  const pattern = '/api/hub/identity/mfa-resets';
  assert.doesNotThrow(() => requireHumanRoute(admin(), 'POST', pattern));
  assert.doesNotThrow(() => requireHumanRoute(admin(), 'GET', '/api/hub/identity/mfa'));
  assert.doesNotThrow(() =>
    requireHumanRoute(admin(), 'POST', '/api/hub/identity/mfa-resets/:id/approve'),
  );
  assert.throws(
    () => requireHumanRoute({ ...admin(), binding: 'tenant:example' }, 'POST', pattern),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireHumanRoute({ ...admin(), role: 'spoke-admin' }, 'POST', pattern),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => requireHumanRoute({ kind: 'hub' }, 'POST', pattern));
});

test('the route fails closed: unconfigured, missing attestation, audit down, logout down', async () => {
  const unconfigured = service({ keycloak: { configured: false, calls: [] } });
  await assert.rejects(unconfigured.reset.open(admin(), body), (e) => e.status === 503);
  assert.equal(unconfigured.audit.events.length, 0);

  const { reset } = service();
  await assert.rejects(reset.open(admin(), { userId: OTHER_ID }), (e) => e.status === 400);
  await assert.rejects(
    reset.open(admin(), { userId: OTHER_ID, verifiedOutOfBand: 'true' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    reset.open(admin(), { userId: 'not-a-uuid', verifiedOutOfBand: true }),
    (e) => e.status === 400,
  );

  const audit = new FakeAudit();
  audit.append = async () => {
    throw new Error('db down');
  };
  const down = new HubMfaReset({ audit, keycloak: fakeKeycloak(), hubSlug: 'hub' });
  await assert.rejects(
    down.open(admin(), body),
    (e) => e.status === 503 && /audit/.test(e.message),
  );
  assert.ok(!down.keycloak.calls.some((c) => c[0] === 'logout' || c[0] === 'delete'));

  const later = new FakeAudit();
  const write = later.append.bind(later);
  later.append = async (ev) => {
    if (ev.data?.outcome === 'filed') return write(ev);
    throw new Error('db down');
  };
  const partial = new HubMfaReset({ audit: later, keycloak: fakeKeycloak(), hubSlug: 'hub' });
  const filed = await partial.open(admin(), body);
  await assert.rejects(
    partial.approve(approver(), filed.id),
    (e) => e.status === 503 && /audit/.test(e.message),
  );
  assert.ok(!partial.keycloak.calls.some((c) => c[0] === 'logout' || c[0] === 'delete'));

  const logout = service({ kc: { logoutFails: true } });
  const waiting = await logout.reset.open(admin(), body);
  await assert.rejects(logout.reset.approve(approver(), waiting.id), (e) => e.status === 502);
  assert.ok(logout.keycloak.calls.some((c) => c[0] === 'delete'));
  assert.ok(
    logout.audit.events.some((e) => e.data.outcome === 'failed' && e.data.step === 'logout'),
  );
  assert.equal(logout.audit.events.filter((e) => e.data.outcome === 'completed').length, 0);
});

test('a target outside the hub admin group is refused', async () => {
  const { reset, keycloak, audit } = service({ kc: { groups: [{ name: 'spoke-users' }] } });
  await assert.rejects(
    reset.open(admin(), body),
    (e) => e.status === 403 && /not a hub admin/.test(e.message),
  );
  assert.ok(!keycloak.calls.some((c) => c[0] === 'logout' || c[0] === 'delete'));
  assert.equal(audit.events.filter((e) => e.data.outcome === 'completed').length, 0);
  assert.ok(
    audit.events.some((e) => e.data.outcome === 'refused' && e.data.reason === 'not-hub-admin'),
  );
});

test('HTTP: no token is 401, a hub token and a spoke admin are 403, and a hub admin is audited', async () => {
  const { reset, audit } = service();
  const router = buildRouter({ hubMfaReset: reset });
  const principals = {
    'Bearer admin': admin(),
    'Bearer approver': approver(),
    'Bearer hub': { kind: 'hub', slug: null, role: 'admin', scopes: ['*'] },
    'Bearer spoke': {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:example',
      subject: OTHER_ID,
      email: 'spoke@example.test',
      client: 'pulse',
    },
  };
  const handler = createHandler({
    router,
    readiness: async () => true,
    authenticator: {
      async authenticate(req) {
        const token = req.headers.authorization;
        if (!token) throw new HttpError(401, 'missing bearer token');
        const principal = principals[token];
        if (!principal) throw new HttpError(401, 'invalid token');
        return principal;
      },
    },
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (authorization, payload = body) =>
    fetch(`http://127.0.0.1:${port}/api/hub/identity/mfa-resets`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify(payload),
    });
  try {
    assert.equal((await call(undefined)).status, 401);
    assert.equal((await call('Bearer hub')).status, 403);
    assert.equal((await call('Bearer spoke')).status, 403);
    const filed = await call('Bearer admin');
    assert.equal(filed.status, 202);
    const opened = await filed.json();
    assert.equal(opened.status, 'needs-human');
    assert.equal(opened.userId, OTHER_ID);
    const approved = await fetch(
      `http://127.0.0.1:${port}/api/hub/identity/mfa-resets/${opened.id}/approve`,
      { method: 'POST', headers: { authorization: 'Bearer approver' } },
    );
    assert.equal(approved.status, 200);
    const json = await approved.json();
    assert.equal(json.sessionsEnded, true);
    assert.equal(json.requesterEmail, 'admin@example.test');
    assert.equal(json.approverEmail, 'approver@example.test');
    assert.ok(
      audit.events.some(
        (e) =>
          e.event === 'identity.mfa_reset' &&
          e.data.outcome === 'completed' &&
          e.data.requesterEmail === 'admin@example.test' &&
          e.data.approverEmail === 'approver@example.test',
      ),
    );
    const own = await call('Bearer approver', { userId: ADMIN_ID, verifiedOutOfBand: true });
    assert.equal(own.status, 202);
    const ownBody = await own.json();
    const self = await fetch(
      `http://127.0.0.1:${port}/api/hub/identity/mfa-resets/${ownBody.id}/approve`,
      { method: 'POST', headers: { authorization: 'Bearer admin' } },
    );
    assert.equal(self.status, 403);
    const text = await self.json();
    assert.match(text.error, /own account/);
    const again = await call('Bearer admin');
    const againBody = await again.json();
    const same = await fetch(
      `http://127.0.0.1:${port}/api/hub/identity/mfa-resets/${againBody.id}/approve`,
      { method: 'POST', headers: { authorization: 'Bearer admin' } },
    );
    assert.equal(same.status, 403);
    assert.match((await same.json()).error, /filed the reset/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('factorCreatedAt accepts epoch milliseconds only', () => {
  assert.equal(factorCreatedAt(0), '1970-01-01T00:00:00.000Z');
  assert.equal(factorCreatedAt('1700000000000'), '2023-11-14T22:13:20.000Z');
  assert.equal(factorCreatedAt('not-a-date'), null);
  assert.equal(factorCreatedAt(undefined), null);
});

test('the factor list is types and dates only, and uses the same caller rules', async () => {
  const created = 1_700_000_000_000;
  const keycloak = {
    configured: true,
    calls: [],
    async listAdminMembers() {
      return [
        {
          id: OTHER_ID,
          username: 'other',
          email: 'other@example.test',
        },
        {
          id: TOTP_ID,
          username: 'totp-user',
          email: 'totp@example.test',
        },
        {
          id: ADMIN_ID,
          username: 'service-account-control-api-mfa',
          email: 'sa@example.test',
        },
        { id: 'not-a-uuid', username: 'bad' },
      ];
    },
    async getUser(id) {
      return {
        id,
        requiredActions:
          id === OTHER_ID
            ? ['CONFIGURE_RECOVERY_AUTHN_CODES']
            : id === TOTP_ID
              ? ['CONFIGURE_TOTP']
              : [],
      };
    },
    async credentials(id) {
      this.calls.push(id);
      return [
        { id: 'secret-cred', type: 'otp', createdDate: created, credentialData: 'secret' },
        { id: 'pw', type: 'password', createdDate: created, value: 'nope' },
        { type: 'webauthn', createdDate: created + 1000 },
      ];
    },
  };
  const { reset } = service({ keycloak });
  const out = await reset.list(admin());
  assert.deepEqual(out, {
    admins: [
      {
        userId: OTHER_ID,
        username: 'other',
        mfaPending: true,
        status: 'MFA pending',
        factors: [
          { type: 'otp', createdAt: '2023-11-14T22:13:20.000Z' },
          { type: 'webauthn', createdAt: '2023-11-14T22:13:21.000Z' },
        ],
      },
      {
        userId: TOTP_ID,
        username: 'totp-user',
        mfaPending: true,
        status: 'MFA pending',
        factors: [
          { type: 'otp', createdAt: '2023-11-14T22:13:20.000Z' },
          { type: 'webauthn', createdAt: '2023-11-14T22:13:21.000Z' },
        ],
      },
    ],
  });
  const text = JSON.stringify(out);
  assert.equal(text.includes('example.test'), false);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('nope'), false);
  assert.deepEqual(keycloak.calls, [OTHER_ID, TOTP_ID]);

  const denied = service({ keycloak });
  await assert.rejects(
    denied.reset.list({ kind: 'hub', subject: ADMIN_ID }),
    (e) => e.status === 403,
  );
  const dark = service({ keycloak: { configured: false } });
  await assert.rejects(dark.reset.list(admin()), (e) => e.status === 503);
});

test('list marks webauthn-register as MFA pending and empty requiredActions as enrolled', async () => {
  const keycloak = {
    configured: true,
    async listAdminMembers() {
      return [
        { id: OTHER_ID, username: 'needs-passkey' },
        { id: TOTP_ID, username: 'enrolled-user' },
      ];
    },
    async getUser(id) {
      return {
        id,
        requiredActions: id === OTHER_ID ? ['webauthn-register'] : [],
      };
    },
    async credentials(id) {
      return id === OTHER_ID
        ? [{ type: 'otp', createdDate: 1_700_000_000_000 }]
        : [
            { type: 'otp', createdDate: 1_700_000_000_000 },
            { type: 'webauthn', createdDate: 1_700_000_001_000 },
          ];
    },
  };
  const { reset } = service({ keycloak });
  const out = await reset.list(admin());
  const byName = Object.fromEntries(out.admins.map((a) => [a.username, a]));
  assert.equal(byName['needs-passkey'].mfaPending, true);
  assert.equal(byName['needs-passkey'].status, 'MFA pending');
  assert.equal(byName['enrolled-user'].mfaPending, false);
  assert.equal(byName['enrolled-user'].status, 'enrolled');
});

test('invite sends execute-actions-email to an unenrolled hub admin and is audited', async () => {
  const makeKc = (over = {}) => {
    const calls = [];
    return {
      configured: true,
      group: 'hub-admins',
      passkeyRequired: Boolean(over.passkeyRequired),
      calls,
      async getUser(id) {
        calls.push(['getUser', id]);
        return {
          id,
          username: 'newadmin',
          email: 'newadmin@example.test',
          enabled: true,
          requiredActions: [],
          ...(over.user || {}),
        };
      },
      async groups(id) {
        calls.push(['groups', id]);
        return over.groups ?? [{ name: 'hub-admins', path: '/hub-admins' }];
      },
      async credentials(id) {
        calls.push(['credentials', id]);
        return over.creds ?? [];
      },
      async sendEnrollEmail(id, actions) {
        calls.push(['email', id, actions]);
        if (over.emailThrows) throw new Error('smtp timeout');
        return over.emailOk !== false;
      },
    };
  };

  // Default actions (passkeyRequired=false)
  const audit1 = new FakeAudit();
  const kc1 = makeKc();
  const s1 = new HubMfaReset({ audit: audit1, keycloak: kc1, hubSlug: 'hub' });
  const out1 = await s1.invite(admin(), { userId: OTHER_ID });
  assert.deepEqual(out1, { userId: OTHER_ID, actions: [...INVITE_ACTIONS], email: 'sent' });
  assert.equal(JSON.stringify(out1).includes('example.test'), false);
  assert.deepEqual(
    audit1.events.map((e) => [e.event, e.data.outcome]),
    [
      ['identity.mfa_invite', 'started'],
      ['identity.mfa_invite', 'completed'],
    ],
  );
  const startedIdx = audit1.events.findIndex((e) => e.data.outcome === 'started');
  assert.ok(startedIdx === 0);

  // passkeyRequired=true appends webauthn-register
  const audit2 = new FakeAudit();
  const kc2 = makeKc({ passkeyRequired: true });
  const s2 = new HubMfaReset({ audit: audit2, keycloak: kc2, hubSlug: 'hub' });
  const out2 = await s2.invite(admin(), { userId: OTHER_ID });
  assert.deepEqual(out2.actions, [...ENROLL_ACTIONS]);

  // Refuses already enrolled (409 + refused audit)
  const auditEnrolled = new FakeAudit();
  const kcEnrolled = makeKc({ creds: [{ id: 'otp-1', type: 'otp' }] });
  const sEnrolled = new HubMfaReset({ audit: auditEnrolled, keycloak: kcEnrolled, hubSlug: 'hub' });
  await assert.rejects(sEnrolled.invite(admin(), { userId: OTHER_ID }), (e) => e.status === 409);
  assert.ok(!kcEnrolled.calls.some((c) => c[0] === 'email'));
  assert.ok(
    auditEnrolled.events.some(
      (e) =>
        e.event === 'identity.mfa_invite' &&
        e.data.outcome === 'refused' &&
        e.data.reason === 'already-enrolled',
    ),
  );

  // Refuses non-hub-admin target (403 + refused audit)
  const auditNonAdmin = new FakeAudit();
  const kcNonAdmin = makeKc({ groups: [{ name: 'spoke-users' }] });
  const sNonAdmin = new HubMfaReset({ audit: auditNonAdmin, keycloak: kcNonAdmin, hubSlug: 'hub' });
  await assert.rejects(sNonAdmin.invite(admin(), { userId: OTHER_ID }), (e) => e.status === 403);
  assert.ok(!kcNonAdmin.calls.some((c) => c[0] === 'email'));
  assert.ok(
    auditNonAdmin.events.some(
      (e) => e.data.outcome === 'refused' && e.data.reason === 'not-hub-admin',
    ),
  );

  // Refuses service account (403), disabled (409), no email (400), bad body (400), unconfigured (503)
  const sSa = new HubMfaReset({
    audit: new FakeAudit(),
    keycloak: makeKc({ user: { serviceAccountClientId: 'bot' } }),
  });
  await assert.rejects(sSa.invite(admin(), { userId: OTHER_ID }), (e) => e.status === 403);
  const sDis = new HubMfaReset({
    audit: new FakeAudit(),
    keycloak: makeKc({ user: { enabled: false } }),
  });
  await assert.rejects(sDis.invite(admin(), { userId: OTHER_ID }), (e) => e.status === 409);
  const sNoMail = new HubMfaReset({
    audit: new FakeAudit(),
    keycloak: makeKc({ user: { email: '' } }),
  });
  await assert.rejects(sNoMail.invite(admin(), { userId: OTHER_ID }), (e) => e.status === 400);
  await assert.rejects(s1.invite(admin(), { userId: 'not-a-uuid' }), (e) => e.status === 400);
  await assert.rejects(
    new HubMfaReset({ audit: new FakeAudit(), keycloak: { configured: false } }).invite(admin(), {
      userId: OTHER_ID,
    }),
    (e) => e.status === 503,
  );

  // Refuses non-hub-admin callers
  await assert.rejects(
    s1.invite({ kind: 'hub', role: 'admin', binding: 'hub' }, { userId: OTHER_ID }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    s1.invite(admin({ binding: 'tenant:example' }), { userId: OTHER_ID }),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => requireHumanRoute(admin(), 'POST', '/api/hub/identity/invites'));
  assert.throws(
    () =>
      requireHumanRoute(
        admin({ binding: 'tenant:example' }),
        'POST',
        '/api/hub/identity/invites',
      ),
    (e) => e.status === 403,
  );

  // Audit unavailable -> 503 and no email sent
  const kcAuditDown = makeKc();
  const auditDown = new FakeAudit();
  auditDown.append = async () => {
    throw new Error('db down');
  };
  await assert.rejects(
    new HubMfaReset({ audit: auditDown, keycloak: kcAuditDown }).invite(admin(), {
      userId: OTHER_ID,
    }),
    (e) => e.status === 503,
  );
  assert.ok(!kcAuditDown.calls.some((c) => c[0] === 'email'));

  // Mail failure -> 502 + failed audit
  const auditFail = new FakeAudit();
  await assert.rejects(
    new HubMfaReset({ audit: auditFail, keycloak: makeKc({ emailOk: false }) }).invite(admin(), {
      userId: OTHER_ID,
    }),
    (e) => e.status === 502,
  );
  assert.ok(
    auditFail.events.some(
      (e) => e.data.outcome === 'failed' && e.data.email === 'not-configured',
    ),
  );
});

test('HTTP POST /api/hub/identity/invites admits only hub-realm hub admins', async () => {
  const audit = new FakeAudit();
  const keycloak = {
    configured: true,
    group: 'hub-admins',
    passkeyRequired: false,
    async getUser(id) {
      return { id, username: 'newadmin', email: 'newadmin@example.test', enabled: true };
    },
    async groups() {
      return [{ name: 'hub-admins', path: '/hub-admins' }];
    },
    async credentials() {
      return [];
    },
    async sendEnrollEmail() {
      return true;
    },
  };
  const router = buildRouter({
    hubMfaReset: new HubMfaReset({ audit, keycloak, hubSlug: 'hub' }),
  });
  const principals = {
    'Bearer admin': admin(),
    'Bearer hub': { kind: 'hub', slug: null, role: 'admin', scopes: ['*'] },
  };
  const handler = createHandler({
    router,
    readiness: async () => true,
    authenticator: {
      async authenticate(req) {
        const token = req.headers.authorization;
        if (!token) throw new HttpError(401, 'missing bearer token');
        return principals[token];
      },
    },
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (authorization) =>
    fetch(`http://127.0.0.1:${port}/api/hub/identity/invites`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ userId: OTHER_ID }),
    });
  try {
    assert.equal((await call(undefined)).status, 401);
    assert.equal((await call('Bearer hub')).status, 403);
    const ok = await call('Bearer admin');
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      userId: OTHER_ID,
      actions: [...INVITE_ACTIONS],
      email: 'sent',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
