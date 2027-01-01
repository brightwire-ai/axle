// AX0 tests: HubAdminDirectory (Keycloak view-users) and chat_identities enrollment
// (docs/prd/hub-admin-assistant-kit-prd.md section 9.4; plan unit AX0).
// Covers all required fail-closed fixtures: rename, reused email, wrong tenant,
// never signed in, disabled, duplicate, group overage, directory down, Planka ids,
// and live uncached group revocation.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import {
  ChatIdentities,
  MemoryChatIdentitiesStore,
  recordPendingSharedBoardGrant,
  verifiedPendingGrantSubject,
} from '../src/chat-identities.js';
import { HubAdminDirectory, hasGroupOverage } from '../src/hub-admins.js';
import { HumanPlankaBindings } from '../src/human-planka-bindings.js';
import { OidcVerifier } from '../src/oidc.js';
import { claims, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const HUB_ISSUER = 'https://auth.example.test/realms/hub';
const HUB_JWKS = `${HUB_ISSUER}/protocol/openid-connect/certs`;
const ALLOWED_TID = '11111111-1111-4111-8111-111111111111';
const FOREIGN_TID = '22222222-2222-4222-8222-222222222222';
const ADMIN_OID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_OID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const hubKey = makeKey('RS256', 'hub-k1');

function makeKeycloakMock({
  users = {},
  groupsByUser = {},
  down = false,
  tokenError = false,
} = {}) {
  const state = {
    users: structuredClone(users),
    groupsByUser: structuredClone(groupsByUser),
    down,
    tokenError,
    tokenCalls: 0,
    userCalls: 0,
    groupCalls: 0,
  };

  async function fetchImpl(url, opts = {}) {
    const u = String(url);
    if (u.endsWith('/protocol/openid-connect/token')) {
      state.tokenCalls += 1;
      if (state.down || state.tokenError) {
        return { ok: false, status: 503, text: async () => 'service unavailable' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'kc-dir-tok', expires_in: 300 }),
      };
    }
    if (state.down) {
      return { ok: false, status: 503, text: async () => 'directory down' };
    }
    assert.equal(opts.headers?.authorization, 'Bearer kc-dir-tok');
    const userGroupsMatch = /\/admin\/realms\/hub\/users\/([^/]+)\/groups$/.exec(u);
    if (userGroupsMatch) {
      state.groupCalls += 1;
      const sub = decodeURIComponent(userGroupsMatch[1]);
      if (!Object.hasOwn(state.users, sub)) {
        return { ok: false, status: 404, text: async () => 'not found' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => state.groupsByUser[sub] || [],
      };
    }
    const userMatch = /\/admin\/realms\/hub\/users\/([^/?]+)$/.exec(u);
    if (userMatch) {
      state.userCalls += 1;
      const sub = decodeURIComponent(userMatch[1]);
      const user = state.users[sub];
      if (!user) return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, status: 200, json: async () => user };
    }
    const groupSearchMatch = /\/admin\/realms\/hub\/groups\?/.exec(u);
    if (groupSearchMatch) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: 'grp-hub-admins', name: 'hub-admins', path: '/hub-admins' }],
      };
    }
    const membersMatch = /\/admin\/realms\/hub\/groups\/grp-hub-admins\/members/.exec(u);
    if (membersMatch) {
      const members = Object.values(state.users).filter((user) =>
        (state.groupsByUser[user.id] || []).some((g) => g.name === 'hub-admins'),
      );
      return { ok: true, status: 200, json: async () => members };
    }
    return { ok: false, status: 404, text: async () => `unhandled ${u}` };
  }

  return { state, fetchImpl };
}

function makeDirectory(kc, { now = Date.now } = {}) {
  return new HubAdminDirectory({
    baseUrl: 'https://auth.example.test',
    realm: 'hub',
    clientId: 'control-api-directory',
    clientSecret: 'dir-client-test-val',
    hubAdminsGroup: 'hub-admins',
    fetch: kc.fetchImpl,
    now,
  });
}

test('AX0 Mattermost SSO enrollment & resolution: rename, reused email, bots, disabled, duplicate, and live revocation', async () => {
  const kc = makeKeycloakMock({
    users: {
      'kc-sub-admin': {
        id: 'kc-sub-admin',
        username: 'admin-one',
        email: 'admin@example.test',
        enabled: true,
      },
      'kc-sub-disabled': {
        id: 'kc-sub-disabled',
        username: 'former-admin',
        email: 'former@example.test',
        enabled: false,
      },
      'kc-sub-nonadmin': {
        id: 'kc-sub-nonadmin',
        username: 'regular-user',
        email: 'admin@example.test', // reused email must never grant admin
        enabled: true,
      },
    },
    groupsByUser: {
      'kc-sub-admin': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
      'kc-sub-disabled': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
      'kc-sub-nonadmin': [{ id: 'grp-2', name: 'spoke-users', path: '/spoke-users' }],
    },
  });

  const mmUsers = {
    mm111: {
      id: 'mm111',
      username: 'admin-one',
      email: 'admin@example.test',
      auth_service: 'openid',
      auth_data: 'kc-sub-admin',
      delete_at: 0,
      is_bot: false,
    },
    mm222: {
      id: 'mm222',
      username: 'admin-one-impostor',
      email: 'admin@example.test', // reused email, no openid link
      auth_service: '',
      auth_data: '',
      delete_at: 0,
      is_bot: false,
    },
    mm333: {
      id: 'mm333',
      username: 'hub-bot',
      email: 'bot@example.test',
      auth_service: 'openid',
      auth_data: 'kc-sub-admin',
      delete_at: 0,
      is_bot: true,
    },
    mm444: {
      id: 'mm444',
      username: 'former-admin',
      email: 'former@example.test',
      auth_service: 'openid',
      auth_data: 'kc-sub-disabled',
      delete_at: 0,
      is_bot: false,
    },
    mm555: {
      id: 'mm555',
      username: 'dup-mm-account',
      email: 'dup@example.test',
      auth_service: 'openid',
      auth_data: 'kc-sub-admin', // duplicate Mattermost user pointing at same KC subject
      delete_at: 0,
      is_bot: false,
    },
    mm666: {
      id: 'mm666',
      username: 'regular-user',
      email: 'admin@example.test',
      auth_service: 'openid',
      auth_data: 'kc-sub-nonadmin',
      delete_at: 0,
      is_bot: false,
    },
  };

  const directory = makeDirectory(kc);
  const store = new MemoryChatIdentitiesStore();
  const identities = new ChatIdentities({
    store,
    directory,
    realm: 'hub',
    allowedEntraTenantId: ALLOWED_TID,
    mattermostUser: async (id) => mmUsers[id] || null,
  });

  // Never signed in / unenrolled fails closed when auto-enroll is off.
  const unenrolled = await identities.resolveHubAdminAuthor({
    provider: 'mattermost',
    providerUserId: 'mm111',
  });
  assert.equal(unenrolled.ok, false);
  assert.equal(unenrolled.reason, 'not_enrolled');

  // Enroll verified Mattermost SSO user.
  const enrolled = await identities.enrollFromMattermostSso({ providerUserId: 'mm111' });
  assert.equal(enrolled.ok, true);
  assert.equal(enrolled.identity.keycloakSubject, 'kc-sub-admin');
  assert.equal(enrolled.identity.verifiedBy, 'mattermost_openid_sso');

  // Rename fixture: renaming mm111's username still resolves by immutable providerUserId,
  // and an impostor taking the old username with reused email NEVER resolves.
  mmUsers.mm111.username = 'admin-renamed';
  mmUsers.mm222.username = 'admin-one';
  const afterRename = await identities.resolveHubAdminAuthor({
    provider: 'mattermost',
    providerUserId: 'mm111',
  });
  assert.equal(afterRename.ok, true);
  assert.equal(afterRename.keycloakSubject, 'kc-sub-admin');

  const impostor = await identities.enrollFromMattermostSso({ providerUserId: 'mm222' });
  assert.equal(impostor.ok, false);
  assert.equal(impostor.reason, 'not_sso_linked');

  // Reused email on a different SSO user who is not in hub-admins fails closed.
  const reusedEmail = await identities.enrollFromMattermostSso({ providerUserId: 'mm666' });
  assert.equal(reusedEmail.ok, false);
  assert.equal(reusedEmail.reason, 'not_hub_admin');

  // Bot account fails closed even if auth_data points to an admin subject.
  const botAttempt = await identities.enrollFromMattermostSso({ providerUserId: 'mm333' });
  assert.equal(botAttempt.ok, false);
  assert.equal(botAttempt.reason, 'bot_user');

  // Disabled Keycloak account fails closed on enrollment.
  const disabledEnroll = await identities.enrollFromMattermostSso({ providerUserId: 'mm444' });
  assert.equal(disabledEnroll.ok, false);
  assert.equal(disabledEnroll.reason, 'disabled');

  // Duplicate mapping (second Mattermost id -> same Keycloak subject) fails closed.
  const dupEnroll = await identities.enrollFromMattermostSso({ providerUserId: 'mm555' });
  assert.equal(dupEnroll.ok, false);
  assert.equal(dupEnroll.reason, 'duplicate_mapping');

  // Live uncached membership check: removing hub-admins in Keycloak revokes IMMEDIATELY.
  const callsBefore = kc.state.groupCalls;
  kc.state.groupsByUser['kc-sub-admin'] = [];
  const afterRemoved = await identities.resolveHubAdminAuthor({
    provider: 'mattermost',
    providerUserId: 'mm111',
  });
  assert.equal(afterRemoved.ok, false);
  assert.equal(afterRemoved.reason, 'not_hub_admin');
  assert.ok(kc.state.groupCalls > callsBefore, 'membership must be read live, not cached');

  // Re-add to hub-admins, then disable the user -> fails closed with `disabled`.
  kc.state.groupsByUser['kc-sub-admin'] = [
    { id: 'grp-1', name: 'hub-admins', path: '/hub-admins' },
  ];
  kc.state.users['kc-sub-admin'].enabled = false;
  const afterDisable = await identities.resolveHubAdminAuthor({
    provider: 'mattermost',
    providerUserId: 'mm111',
  });
  assert.equal(afterDisable.ok, false);
  assert.equal(afterDisable.reason, 'disabled');

  // Re-enable user, then simulate Keycloak directory down -> fails closed with `directory_unavailable`.
  kc.state.users['kc-sub-admin'].enabled = true;
  kc.state.down = true;
  const dirDown = await identities.resolveHubAdminAuthor({
    provider: 'mattermost',
    providerUserId: 'mm111',
  });
  assert.equal(dirDown.ok, false);
  assert.equal(dirDown.reason, 'directory_unavailable');
});

test('AX0 Teams enrollment, Planka ids, wrong tenant, overage, and duplicate fail closed', async () => {
  const kc = makeKeycloakMock({
    users: {
      'kc-sub-teams': {
        id: 'kc-sub-teams',
        username: 'teams-admin',
        email: 'teams-admin@example.test',
        enabled: true,
        attributes: {
          entra_oid: [ADMIN_OID],
          entra_tid: [ALLOWED_TID],
        },
      },
      'kc-sub-foreign': {
        id: 'kc-sub-foreign',
        username: 'guest-admin',
        email: 'guest@external.test',
        enabled: true,
        attributes: {
          entra_oid: [OTHER_OID],
          entra_tid: [FOREIGN_TID],
        },
      },
      'kc-sub-second': {
        id: 'kc-sub-second',
        username: 'second-admin',
        email: 'second@example.test',
        enabled: true,
        attributes: {
          entra_oid: [ADMIN_OID], // collides with kc-sub-teams
          entra_tid: [ALLOWED_TID],
        },
      },
    },
    groupsByUser: {
      'kc-sub-teams': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
      'kc-sub-foreign': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
      'kc-sub-second': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
    },
  });

  const directory = makeDirectory(kc);
  const store = new MemoryChatIdentitiesStore();
  const identities = new ChatIdentities({
    store,
    directory,
    realm: 'hub',
    allowedEntraTenantId: ALLOWED_TID,
  });

  const teamsPrincipal = {
    kind: 'human',
    binding: 'hub',
    role: 'hub-admin',
    subject: 'kc-sub-teams',
    email: 'teams-admin@example.test',
  };

  // Group overage fails closed even if principal has role hub-admin.
  assert.equal(hasGroupOverage({ hasgroups: true }), true);
  assert.equal(hasGroupOverage({ _claim_names: { groups: 'src1' } }), true);
  assert.equal(hasGroupOverage({ groups: ['hub-admins'] }), false);
  const overageEnroll = await identities.enrollFromTeamsSignIn(
    { ...teamsPrincipal, groupOverage: true },
    { claims: { hasgroups: true } },
  );
  assert.equal(overageEnroll.ok, false);
  assert.equal(overageEnroll.reason, 'group_overage');

  // Wrong tenant (guest from foreign Entra tenant) fails closed on enrollment AND resolution.
  const foreignEnroll = await identities.enrollFromTeamsSignIn({
    kind: 'human',
    binding: 'hub',
    role: 'hub-admin',
    subject: 'kc-sub-foreign',
    email: 'guest@external.test',
  });
  assert.equal(foreignEnroll.ok, false);
  assert.equal(foreignEnroll.reason, 'wrong_tenant');

  const foreignResolve = await identities.resolveHubAdminAuthor({
    provider: 'teams',
    providerUserId: ADMIN_OID,
    tenantId: FOREIGN_TID,
  });
  assert.equal(foreignResolve.ok, false);
  assert.equal(foreignResolve.reason, 'wrong_tenant');

  // Valid Teams broker sign-in enrolls (tid, oid) -> kc-sub-teams.
  const okEnroll = await identities.enrollFromTeamsSignIn(teamsPrincipal);
  assert.equal(okEnroll.ok, true);
  assert.equal(okEnroll.identity.provider, 'teams');
  assert.equal(okEnroll.identity.providerUserId, ADMIN_OID);
  assert.equal(okEnroll.identity.tenantId, ALLOWED_TID);
  assert.equal(okEnroll.identity.keycloakSubject, 'kc-sub-teams');

  const resolvedTeams = await identities.resolveHubAdminAuthor({
    provider: 'teams',
    providerUserId: ADMIN_OID,
    tenantId: ALLOWED_TID,
  });
  assert.equal(resolvedTeams.ok, true);
  assert.equal(resolvedTeams.keycloakSubject, 'kc-sub-teams');

  // Duplicate OID owned by another Keycloak subject fails closed.
  const collision = await identities.enrollFromTeamsSignIn({
    kind: 'human',
    binding: 'hub',
    role: 'hub-admin',
    subject: 'kc-sub-second',
    email: 'second@example.test',
  });
  assert.equal(collision.ok, false);
  assert.equal(collision.reason, 'duplicate_mapping');

  // Planka id enrollment from verified HumanPlankaBindings.
  const bindings = new HumanPlankaBindings([
    { subject: 'kc-sub-teams', email: 'teams-admin@example.test', plankaUserId: 'planka-usr-1' },
  ]);
  const resolvedBinding = bindings.resolve(teamsPrincipal);
  assert.equal(resolvedBinding.ok, true);
  const plankaEnroll = await identities.enrollFromPlankaBinding(resolvedBinding.binding);
  assert.equal(plankaEnroll.ok, true);
  assert.equal(plankaEnroll.identity.provider, 'planka');
  assert.equal(plankaEnroll.identity.providerUserId, 'planka-usr-1');

  const resolvedPlanka = await identities.resolveHubAdminAuthor({
    provider: 'planka',
    providerUserId: 'planka-usr-1',
  });
  assert.equal(resolvedPlanka.ok, true);
  assert.equal(resolvedPlanka.keycloakSubject, 'kc-sub-teams');

  // Unenrolled Planka user id fails closed.
  const unknownPlanka = await identities.resolveHubAdminAuthor({
    provider: 'planka',
    providerUserId: 'planka-usr-other',
  });
  assert.equal(unknownPlanka.ok, false);
  assert.equal(unknownPlanka.reason, 'not_enrolled');

  // P7 listHubAdmins filters out disabled users and service accounts.
  kc.state.users['kc-sa-bot'] = {
    id: 'kc-sa-bot',
    username: 'service-account-poller',
    enabled: true,
    serviceAccountClientId: 'poller',
  };
  kc.state.groupsByUser['kc-sa-bot'] = [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }];
  const admins = await directory.listHubAdmins();
  assert.ok(admins.some((a) => a.subject === 'kc-sub-teams'));
  assert.ok(!admins.some((a) => a.subject === 'kc-sa-bot'));
});

test('AX0 OIDC refuses group-overage human tokens and Control API /api/hub/identity/* enrolls verified hub-admin humans only', async () => {
  const kc = makeKeycloakMock({
    users: {
      'sub-human-1': {
        id: 'sub-human-1',
        username: 'hub-admin-1',
        email: 'admin@example.test',
        enabled: true,
        attributes: {
          entra_oid: [ADMIN_OID],
          entra_tid: [ALLOWED_TID],
        },
      },
    },
    groupsByUser: {
      'sub-human-1': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
    },
  });

  const oidc = new OidcVerifier({
    config: {
      ...oidcConfig({
        issuers: [{ binding: 'hub', issuer: HUB_ISSUER, jwksUrl: HUB_JWKS }],
      }),
      assistantClients: ['axle-admin-assistant'],
    },
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });

  // Group overage on an OIDC human token is rejected with 403 even if groups also lists hub-admins.
  const overageToken = mint(hubKey, {
    ...claims({ sub: 'sub-human-1', email: 'admin@example.test' }),
    hasgroups: true,
  });
  await assert.rejects(() => oidc.verify(overageToken), /group overage/i);

  const overageClaimNames = mint(hubKey, {
    ...claims({ sub: 'sub-human-1', email: 'admin@example.test' }),
    _claim_names: { groups: 'src1' },
  });
  await assert.rejects(() => oidc.verify(overageClaimNames), /group overage/i);

  // HTTP route wiring: POST /api/hub/identity/enroll/teams & GET /api/hub/identity/enrollments.
  const directory = makeDirectory(kc);
  const store = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store,
    directory,
    realm: 'hub',
    allowedEntraTenantId: ALLOWED_TID,
  });

  const authenticator = createAuthenticator({
    hubToken: 'hub-internal-token',
    oidc,
  });
  const router = buildRouter({
    chatIdentities,
    tenants: {
      async list() {
        return [];
      },
    },
    fleetStatus: {
      async status() {
        return { tenants: [], hub: [] };
      },
    },
  });
  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const humanToken = mint(hubKey, claims({ sub: 'sub-human-1', email: 'admin@example.test' }));
    const assistantToken = mint(
      hubKey,
      claims({
        sub: 'sa-sub-1',
        azp: 'axle-admin-assistant',
        preferred_username: 'service-account-axle-admin-assistant',
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        acr: undefined,
      }),
    );

    // Assistant principal is refused on enrollment endpoints (403).
    const asstEnroll = await fetch(`${base}/api/hub/identity/enroll/teams`, {
      method: 'POST',
      headers: { authorization: `Bearer ${assistantToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(asstEnroll.status, 403);

    const asstList = await fetch(`${base}/api/hub/identity/enrollments`, {
      headers: { authorization: `Bearer ${assistantToken}` },
    });
    assert.equal(asstList.status, 403);

    // Human hub-admin enrolls via verified Keycloak attributes (ignores any spoofed body fields).
    const enrollRes = await fetch(`${base}/api/hub/identity/enroll/teams`, {
      method: 'POST',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ oid: OTHER_OID, tid: FOREIGN_TID }),
    });
    assert.equal(enrollRes.status, 200);
    const enrollBody = await enrollRes.json();
    assert.equal(enrollBody.ok, true);
    assert.equal(enrollBody.identity.providerUserId, ADMIN_OID);
    assert.equal(enrollBody.identity.tenantId, ALLOWED_TID);

    const listRes = await fetch(`${base}/api/hub/identity/enrollments`, {
      headers: { authorization: `Bearer ${humanToken}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.identities.length, 1);
    assert.equal(listBody.identities[0].keycloakSubject, 'sub-human-1');
  } finally {
    server.close();
  }
});

test('pending Planka board membership reconciles only the enrolled subject after first sign-in', async () => {
  const kc = makeKeycloakMock({
    users: {
      'kc-sub-requester': {
        id: 'kc-sub-requester',
        username: 'requester',
        email: 'requester@example.test',
        enabled: true,
      },
      'kc-sub-other': {
        id: 'kc-sub-other',
        username: 'other-admin',
        email: 'other@example.test',
        enabled: true,
      },
    },
    groupsByUser: {
      'kc-sub-requester': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
      'kc-sub-other': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
    },
  });
  const directory = makeDirectory(kc);
  const calls = [];
  const identities = new ChatIdentities({
    store: new MemoryChatIdentitiesStore(),
    directory,
    realm: 'hub',
    pendingBoardMembershipEnabled: true,
    pendingBoardMembershipReconciler: async (grant) => {
      calls.push(grant);
      return { ok: true, granted: 1 };
    },
  });

  const enrolled = await identities.enrollFromPlankaBinding({
    subject: 'kc-sub-requester',
    plankaUserId: 'planka-requester',
  });
  assert.equal(enrolled.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].subject, 'kc-sub-requester');
  assert.equal(calls[0].plankaUserId, 'planka-requester');
  assert.equal(calls[0].enrolledSubject, 'kc-sub-requester');

  const mismatch = await identities.reconcilePendingPlankaBoardMembership({
    subject: 'kc-sub-other',
    plankaUserId: 'planka-requester',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'identity_mismatch');
  assert.equal(calls.length, 1);

  const retry = await identities.reconcilePendingPlankaBoardMembership({
    subject: 'kc-sub-requester',
    plankaUserId: 'planka-requester',
  });
  assert.equal(retry.ok, true);
  assert.equal(calls.length, 2);
});

test('pending Planka board membership stays off by default and fails closed when disabled', async () => {
  const kc = makeKeycloakMock({
    users: {
      'kc-sub-requester': {
        id: 'kc-sub-requester',
        username: 'requester',
        email: 'requester@example.test',
        enabled: true,
      },
    },
    groupsByUser: {
      'kc-sub-requester': [{ id: 'grp-1', name: 'hub-admins', path: '/hub-admins' }],
    },
  });
  const calls = [];
  const identities = new ChatIdentities({
    store: new MemoryChatIdentitiesStore(),
    directory: makeDirectory(kc),
    realm: 'hub',
    pendingBoardMembershipReconciler: async (grant) => {
      calls.push(grant);
      return { ok: true, granted: 1 };
    },
  });
  const enrolled = await identities.enrollFromPlankaBinding({
    subject: 'kc-sub-requester',
    plankaUserId: 'planka-requester',
  });
  assert.equal(enrolled.ok, true);
  assert.equal(calls.length, 0);
  const skipped = await identities.reconcilePendingPlankaBoardMembership({
    subject: 'kc-sub-requester',
    plankaUserId: 'planka-requester',
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.reason, 'disabled');
  assert.equal(calls.length, 0);
});

test('pending grant subject comes from the verified Control API principal, not a raw header', () => {
  const principal = {
    kind: 'human',
    role: 'hub-admin',
    subject: 'kc-sub-requester',
    email: 'requester@example.test',
  };
  assert.equal(verifiedPendingGrantSubject(principal), 'kc-sub-requester');
  assert.equal(verifiedPendingGrantSubject({ kind: 'agent', subject: 'kc-sub-requester' }), '');
  const rows = [];
  const store = {
    record(grant) {
      rows.push(grant);
      return true;
    },
  };
  assert.equal(
    recordPendingSharedBoardGrant({
      enabled: true,
      store,
      principal,
      tenant: 'hub',
      boardId: 'b1',
      projectId: 'p1',
      headerSubject: 'kc-sub-header',
    }),
    false,
  );
  assert.equal(rows.length, 0);
  assert.equal(
    recordPendingSharedBoardGrant({
      enabled: true,
      store,
      principal,
      tenant: 'hub',
      boardId: 'b1',
      projectId: 'p1',
      headerSubject: 'kc-sub-requester',
    }),
    true,
  );
  assert.equal(rows[0].subject, 'kc-sub-requester');
  assert.equal(
    recordPendingSharedBoardGrant({
      enabled: false,
      store,
      principal,
      tenant: 'hub',
      boardId: 'b2',
      projectId: 'p1',
    }),
    false,
  );
});
