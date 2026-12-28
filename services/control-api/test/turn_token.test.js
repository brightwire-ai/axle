// Phase 3B: axle.actor.v1 end-user turn-token minting, OIDC raw-group preservation,
// spoke-users confinement, Teams chat-identities resolution, and HubAgentChat forwarding.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { HubAgentChat } from '../src/assistant/hub-agents.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { parseAssistantQueueConfig } from '../src/config.js';
import { HttpError } from '../src/http.js';
import {
  TenantJwtSigner,
  TURN_TOKEN_AUDIENCE,
  TURN_TOKEN_VERSION,
  verifyTurnToken,
} from '../src/jwt.js';
import { OidcVerifier } from '../src/oidc.js';
import { FakeAudit } from './fakes.js';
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
const hubKey = makeKey('RS256', 'hub-p3b-1');
const acmeKey = makeKey('RS256', 'acme-p3b-1');
const ENTRA_TID = '11111111-1111-4111-8111-111111111111';
const ENTRA_OID_HUB = '22222222-2222-4222-8222-222222222222';
const ENTRA_OID_ACME = '33333333-3333-4333-8333-333333333333';
const ENTRA_OID_OTHER = '44444444-4444-4444-8444-444444444444';

function makeSigner(now = Date.now) {
  const { privateKey } = generateKeyPairSync('ed25519');
  return new TenantJwtSigner({
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    ttlSeconds: 3600,
    now,
  });
}

async function invoke(handler, { method, path, headers = {}, body = null }) {
  const raw = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
  req.method = method;
  req.url = path;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.setTimeout = () => {};

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.setTimeout = () => {};
  res.flushHeaders = () => {};
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.writeHead = (status, hdrs = {}) => {
    res.statusCode = status;
    for (const [k, v] of Object.entries(hdrs)) res.headers[k.toLowerCase()] = v;
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.writableEnded = true;
    res.emit('finish');
  };
  await handler(req, res);
  const text = res.chunks.join('');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.statusCode, headers: res.headers, text, body: json };
}

// ---- 1. OIDC raw groups, realm, roles & spoke-users confinement ----

test('oidc.verify preserves deduped bounded raw groups, realm, and roles; spoke-users stays gated', async () => {
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });

  const hubAdmin = await verifier.verify(
    mint(
      hubKey,
      claims({
        groups: ['/hub-admins', '/platform-eng', 'platform-eng', '/sec/ops', ''],
      }),
    ),
  );
  assert.equal(hubAdmin.realm, 'hub');
  assert.deepEqual(hubAdmin.roles, ['hub-admins']);
  assert.deepEqual(hubAdmin.groups, ['hub-admins', 'platform-eng', 'sec/ops']);

  const spokeAdmin = await verifier.verify(
    mint(
      acmeKey,
      claims({
        iss: ACME_ISSUER,
        email: 'admin@acme.example',
        groups: ['/spoke-admins', '/eng-release', 'eng-release'],
      }),
    ),
  );
  assert.equal(spokeAdmin.realm, 'client-acme');
  assert.equal(spokeAdmin.role, 'spoke-admin');
  assert.deepEqual(spokeAdmin.roles, ['spoke-admins']);
  assert.deepEqual(spokeAdmin.groups, ['spoke-admins', 'eng-release']);

  const spokeUserToken = mint(
    acmeKey,
    claims({
      iss: ACME_ISSUER,
      email: 'staff@acme.example',
      groups: ['/spoke-users', '/finance-reviewers', 'finance-reviewers'],
    }),
  );
  // Default verify MUST still reject spoke-users (admin routes unchanged).
  await assert.rejects(
    verifier.verify(spokeUserToken),
    (e) => e instanceof HttpError && e.status === 403 && /no hub-admin group/.test(e.message),
  );

  // With allowSpokeUsers: true (used strictly on POST /api/tenants/:slug/turn-token):
  const spokeUser = await verifier.verify(spokeUserToken, { allowSpokeUsers: true });
  assert.equal(spokeUser.kind, 'human');
  assert.equal(spokeUser.role, 'spoke-user');
  assert.equal(spokeUser.binding, 'tenant:acme');
  assert.equal(spokeUser.slug, 'acme');
  assert.equal(spokeUser.realm, 'client-acme');
  assert.deepEqual(spokeUser.roles, ['spoke-users']);
  assert.deepEqual(spokeUser.groups, ['spoke-users', 'finance-reviewers']);
  assert.deepEqual(spokeUser.scopes, []);
  assert.equal(spokeUser.coreApproval, false);

  // Hub-realm spoke-users token is refused even with allowSpokeUsers: true.
  await assert.rejects(
    verifier.verify(mint(hubKey, claims({ groups: ['/spoke-users'] })), { allowSpokeUsers: true }),
    (e) => e instanceof HttpError && e.status === 403,
  );

  // More than 64 unique groups fails closed as group overage.
  const tooMany = Array.from({ length: 65 }, (_, i) => `/group-${i}`);
  tooMany[0] = '/hub-admins';
  await assert.rejects(
    verifier.verify(mint(hubKey, claims({ groups: tooMany }))),
    (e) => e instanceof HttpError && e.status === 403 && /group overage/.test(e.message),
  );
});

test('requireHumanRoute confines spoke-user strictly to own-tenant turn-token route', () => {
  const spokeUser = {
    kind: 'human',
    binding: 'tenant:acme',
    slug: 'acme',
    realm: 'client-acme',
    role: 'spoke-user',
    roles: ['spoke-users'],
    groups: ['spoke-users'],
    scopes: [],
  };
  assert.doesNotThrow(() =>
    requireHumanRoute(spokeUser, 'POST', '/api/tenants/:slug/turn-token', { slug: 'acme' }),
  );
  assert.throws(
    () => requireHumanRoute(spokeUser, 'POST', '/api/tenants/:slug/turn-token', { slug: 'other' }),
    (e) => e instanceof HttpError && e.status === 403,
  );
  for (const [method, pattern, params] of [
    ['GET', '/api/tenants', {}],
    ['GET', '/api/tenants/:slug/audit', { slug: 'acme' }],
    ['GET', '/api/requests', {}],
    ['POST', '/api/secrets/:name/value', { name: 'tenant--acme--KEY' }],
    ['POST', '/api/requests/:id/comments', { id: 'req-1' }],
    ['POST', '/api/requests/:id/cancel', { id: 'req-1' }],
    ['GET', '/api/tenants/:slug/specialists', { slug: 'acme' }],
    ['POST', '/api/tenants/:slug/breakglass', { slug: 'acme' }],
  ]) {
    assert.throws(
      () => requireHumanRoute(spokeUser, method, pattern, params),
      (e) => e instanceof HttpError && e.status === 403,
      `spoke-user refused on ${method} ${pattern}`,
    );
  }
});

// ---- 2. TenantJwtSigner.mintTurnToken validation & TTL ceiling ----

test('mintTurnToken produces Ed25519 axle.actor.v1 JWT with strict validation and 1800s TTL ceiling', () => {
  const t = Date.parse('2026-12-17T12:00:00Z');
  const signer = makeSigner(() => t);
  const base = {
    tenant: 'acme',
    realm: 'client-acme',
    persona: 'main',
    human: {
      sub: 'user-sub-1',
      email: 'Alice@Acme.Example',
      idp: 'keycloak',
      entraOid: ENTRA_OID_ACME.toUpperCase(),
      entraTid: ENTRA_TID.toUpperCase(),
    },
    groups: ['/spoke-users', '/eng/platform', 'eng/platform'],
    roles: ['spoke-users'],
    turnId: 'turn-123',
    msgId: 'msg-456',
    via: 'pulse',
  };

  const minted = signer.mintTurnToken(base);
  assert.equal(minted.expiresAt, '2026-12-17T12:15:00.000Z', 'default TTL is 900s');
  const verified = verifyTurnToken(minted.token, signer.publicKeyPem, () => t + 1000);
  assert.equal(verified.ok, true);
  assert.equal(verified.claims.iss, 'axle-control-api');
  assert.equal(verified.claims.aud, TURN_TOKEN_AUDIENCE);
  assert.equal(verified.claims.ver, TURN_TOKEN_VERSION);
  assert.equal(verified.claims.sub, 'user-sub-1');
  assert.equal(verified.claims.tenant, 'acme');
  assert.equal(verified.claims.realm, 'client-acme');
  assert.equal(verified.claims.persona, 'main');
  assert.equal(verified.claims.actorKind, 'human');
  assert.deepEqual(verified.claims.human, {
    sub: 'user-sub-1',
    email: 'alice@acme.example',
    idp: 'keycloak',
    entraOid: ENTRA_OID_ACME,
    entraTid: ENTRA_TID,
  });
  assert.deepEqual(verified.claims.groups, ['spoke-users', 'eng/platform']);
  assert.deepEqual(verified.claims.roles, ['spoke-users']);
  assert.equal(verified.claims.turnId, 'turn-123');
  assert.equal(verified.claims.msgId, 'msg-456');
  assert.equal(verified.claims.via, 'pulse');
  assert.equal(verified.claims.nbf, verified.claims.iat - 30);
  assert.equal(verified.claims.exp - verified.claims.iat, 900);
  assert.ok(verified.claims.jti);

  // Hard ceiling 1800s.
  const capped = signer.mintTurnToken({ ...base, ttlSeconds: 7200 });
  assert.equal(capped.expiresAt, '2026-12-17T12:30:00.000Z');
  assert.equal(capped.claims.exp - capped.claims.iat, 1800);

  // Floor 60s.
  const short = signer.mintTurnToken({ ...base, ttlSeconds: 10 });
  assert.equal(short.claims.exp - short.claims.iat, 60);

  // Invalid fields fail closed.
  assert.throws(
    () => signer.mintTurnToken({ ...base, human: { ...base.human, sub: '' } }),
    /subject/,
  );
  assert.throws(
    () => signer.mintTurnToken({ ...base, human: { ...base.human, email: 'bad' } }),
    /email/,
  );
  assert.throws(
    () => signer.mintTurnToken({ ...base, human: { ...base.human, idp: 'google' } }),
    /idp/,
  );
  assert.throws(
    () => signer.mintTurnToken({ ...base, human: { ...base.human, entraOid: 'not-uuid' } }),
    /entraOid/,
  );
  assert.throws(
    () =>
      signer.mintTurnToken({
        ...base,
        groups: Array.from({ length: 65 }, (_, i) => `g-${i}`),
      }),
    /maximum of 64/,
  );
  // Internal spaces in Keycloak/Entra group names are accepted; leading/trailing spaces, commas, newlines, and tabs fail closed.
  const withSpaces = signer.mintTurnToken({
    ...base,
    groups: ['Finance Team', '/Finance Team', 'Engineering / Core'],
  });
  assert.deepEqual(withSpaces.claims.groups, ['Finance Team', 'Engineering / Core']);
  assert.throws(
    () => signer.mintTurnToken({ ...base, groups: [' Finance Team'] }),
    /invalid format/,
  );
  assert.throws(
    () => signer.mintTurnToken({ ...base, groups: ['Finance Team '] }),
    /invalid format/,
  );
  assert.throws(
    () => signer.mintTurnToken({ ...base, groups: ['Finance\tTeam'] }),
    /invalid format/,
  );
  assert.throws(
    () => signer.mintTurnToken({ ...base, groups: ['Finance\nTeam'] }),
    /invalid format/,
  );
  assert.throws(() => signer.mintTurnToken({ ...base, groups: ['a,b'] }), /invalid format/);
  assert.throws(() => signer.mintTurnToken({ ...base, via: 'cron' }), /via/);
  assert.throws(() => signer.mintTurnToken({ ...base, via: 'heartbeat' }), /via/);
  assert.throws(() => signer.mintTurnToken({ ...base, roles: ['super-admin'] }), /role/);
  assert.throws(() => signer.mintTurnToken({ ...base, persona: 'BAD!' }), /persona/);
  assert.throws(() => signer.mintTurnToken({ ...base, turnId: '' }), /turnId/);
  assert.throws(() => signer.mintTurnToken({ ...base, msgId: '' }), /msgId/);
  assert.throws(() => signer.mintTurnToken({ ...base, ttlSeconds: -5 }), /ttlSeconds/);
});

// ---- 3. POST /api/tenants/:slug/turn-token (OIDC + Teams + cross-tenant 403) ----

test('POST /api/tenants/:slug/turn-token mints for OIDC hub-admin/spoke-user, refuses cross-tenant & admin widening, and never logs token', async () => {
  const t = Date.parse('2026-12-17T12:00:00Z');
  const signer = makeSigner(() => t);
  const audit = new FakeAudit();
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });

  const acmeTenantToken = mintTenantToken('acme');
  const otherTenantToken = mintTenantToken('other');
  const agentToken = mintHubAgentToken('support');
  const tokensByHash = new Map([
    [acmeTenantToken.hash, { id: 'tok-acme', slug: 'acme', kind: 'tenant', scopes: [] }],
    [otherTenantToken.hash, { id: 'tok-other', slug: 'other', kind: 'tenant', scopes: [] }],
    [
      agentToken.hash,
      {
        id: 'tok-agent',
        slug: 'hub',
        kind: 'hub-agent',
        persona: 'support',
        scopes: ['tenants:read'],
      },
    ],
  ]);

  const chatStore = new MemoryChatIdentitiesStore();
  await chatStore.upsert({
    provider: 'teams',
    providerUserId: ENTRA_OID_HUB,
    tenantId: ENTRA_TID,
    keycloakRealm: 'hub',
    keycloakSubject: 'kc-hub-admin-1',
    verifiedBy: 'keycloak_entra_broker',
    verifiedAt: '2026-12-17T00:00:00.000Z',
  });
  await chatStore.upsert({
    provider: 'teams',
    providerUserId: ENTRA_OID_OTHER,
    tenantId: ENTRA_TID,
    keycloakRealm: 'client-other',
    keycloakSubject: 'kc-other-user-1',
    verifiedBy: 'keycloak_entra_broker',
    verifiedAt: '2026-12-17T00:00:00.000Z',
  });

  const fakeDirectory = {
    realm: 'hub',
    async isHubAdminSubject(sub) {
      if (sub === 'kc-hub-admin-1') {
        return {
          ok: true,
          realm: 'hub',
          subject: sub,
          user: { id: sub, enabled: true, email: 'ops@example.test', emailVerified: true },
          groups: ['hub-admins', 'infra-ops'],
        };
      }
      return { ok: false, reason: 'not_hub_admin' };
    },
  };

  const chatIdentities = new ChatIdentities({
    store: chatStore,
    directory: fakeDirectory,
    realm: 'hub',
    allowedEntraTenantId: ENTRA_TID,
  });

  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (h) => tokensByHash.get(h) || null,
    oidc,
  });
  const router = buildRouter({
    tenants: {
      mustExist: async (slug) => {
        if (!['hub', 'acme', 'other'].includes(slug)) throw new HttpError(404, 'tenant not found');
        return { slug };
      },
      list: async () => [{ slug: 'acme' }, { slug: 'other' }],
      get: async (slug) => ({ slug }),
    },
    audit,
    tenantJwt: signer,
    chatIdentities,
  });
  const handler = createHandler({ router, authenticator });

  // 1) Spoke-user OIDC token mints for own tenant `acme` with raw groups preserved.
  const spokeUserJwt = mint(
    acmeKey,
    claims({
      iss: ACME_ISSUER,
      sub: 'kc-acme-staff-1',
      email: 'staff@acme.example',
      groups: ['/spoke-users', '/eng-backend'],
    }),
  );
  const resSpoke = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: { authorization: `Bearer ${spokeUserJwt}`, 'content-type': 'application/json' },
    body: { persona: 'main', turnId: 'turn-s1', msgId: 'msg-s1', via: 'pulse' },
  });
  assert.equal(resSpoke.status, 201, resSpoke.text);
  const vSpoke = verifyTurnToken(resSpoke.body.token, signer.publicKeyPem, () => t + 1000);
  assert.equal(vSpoke.ok, true);
  assert.equal(vSpoke.claims.tenant, 'acme');
  assert.equal(vSpoke.claims.realm, 'client-acme');
  assert.deepEqual(vSpoke.claims.groups, ['spoke-users', 'eng-backend']);
  assert.deepEqual(vSpoke.claims.roles, ['spoke-users']);

  // Spoke-user is REFUSED on cross-tenant turn-token AND on admin routes!
  const resCross = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/other/turn-token',
    headers: { authorization: `Bearer ${spokeUserJwt}`, 'content-type': 'application/json' },
    body: { persona: 'main', turnId: 'turn-s2', msgId: 'msg-s2', via: 'pulse' },
  });
  assert.equal(resCross.status, 403);

  const resAdminRoute = await invoke(handler, {
    method: 'GET',
    path: '/api/tenants',
    headers: { authorization: `Bearer ${spokeUserJwt}` },
  });
  assert.equal(resAdminRoute.status, 403);

  // 2) Hub-admin OIDC token mints for spoke `acme` with realm='hub' & hub-admins role.
  const hubAdminJwt = mint(hubKey, claims({ groups: ['/hub-admins', '/sre-team'] }));
  const resHub = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: { authorization: `Bearer ${hubAdminJwt}`, 'content-type': 'application/json' },
    body: { turnId: 'turn-h1', msgId: 'msg-h1', via: 'openwebui' },
  });
  assert.equal(resHub.status, 201, resHub.text);
  const vHub = verifyTurnToken(resHub.body.token, signer.publicKeyPem, () => t + 1000);
  assert.equal(vHub.ok, true);
  assert.equal(vHub.claims.persona, 'main');
  assert.equal(vHub.claims.realm, 'hub');
  assert.deepEqual(vHub.claims.groups, ['hub-admins', 'sre-team']);
  assert.deepEqual(vHub.claims.roles, ['hub-admins']);

  // 3) Spoke tenant token with via='teams' resolves verified enrollment.
  const resTeams = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: {
      authorization: `Bearer ${acmeTenantToken.token}`,
      'content-type': 'application/json',
    },
    body: {
      via: 'teams',
      persona: 'main',
      turnId: 'turn-t1',
      msgId: 'msg-t1',
      entraOid: ENTRA_OID_HUB,
      entraTid: ENTRA_TID,
    },
  });
  assert.equal(resTeams.status, 201, resTeams.text);
  const vTeams = verifyTurnToken(resTeams.body.token, signer.publicKeyPem, () => t + 1000);
  assert.equal(vTeams.ok, true);
  assert.equal(vTeams.claims.human.idp, 'entra');
  assert.equal(vTeams.claims.human.entraOid, ENTRA_OID_HUB);
  assert.equal(vTeams.claims.human.entraTid, ENTRA_TID);
  assert.equal(vTeams.claims.human.email, 'ops@example.test');
  assert.deepEqual(vTeams.claims.groups, ['hub-admins', 'infra-ops']);
  assert.deepEqual(vTeams.claims.roles, ['hub-admins']);

  // Unenrolled Teams user -> 403 fail closed.
  const resUnenrolled = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: {
      authorization: `Bearer ${acmeTenantToken.token}`,
      'content-type': 'application/json',
    },
    body: {
      via: 'teams',
      persona: 'main',
      turnId: 'turn-t2',
      msgId: 'msg-t2',
      entraOid: '99999999-9999-4999-8999-999999999999',
      entraTid: ENTRA_TID,
    },
  });
  assert.equal(resUnenrolled.status, 403);

  // Enrollment bound to client-other calling for acme -> 403 fail closed.
  const resWrongRealm = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: {
      authorization: `Bearer ${acmeTenantToken.token}`,
      'content-type': 'application/json',
    },
    body: {
      via: 'teams',
      persona: 'main',
      turnId: 'turn-t3',
      msgId: 'msg-t3',
      entraOid: ENTRA_OID_OTHER,
      entraTid: ENTRA_TID,
    },
  });
  assert.equal(resWrongRealm.status, 403);

  // Tenant token trying non-teams via -> 403.
  const resBadVia = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: {
      authorization: `Bearer ${acmeTenantToken.token}`,
      'content-type': 'application/json',
    },
    body: { via: 'pulse', persona: 'main', turnId: 'turn-t4', msgId: 'msg-t4' },
  });
  assert.equal(resBadVia.status, 403);

  // Cross-tenant spoke token -> 403.
  const resCrossTenant = await invoke(handler, {
    method: 'POST',
    path: '/api/tenants/acme/turn-token',
    headers: {
      authorization: `Bearer ${otherTenantToken.token}`,
      'content-type': 'application/json',
    },
    body: {
      via: 'teams',
      persona: 'main',
      turnId: 'turn-t5',
      msgId: 'msg-t5',
      entraOid: ENTRA_OID_HUB,
      entraTid: ENTRA_TID,
    },
  });
  assert.equal(resCrossTenant.status, 403);

  // Hub shared token and hub-agent token cannot mint human turn tokens -> 403.
  for (const tok of [HUB_TOKEN, agentToken.token]) {
    const res = await invoke(handler, {
      method: 'POST',
      path: '/api/tenants/acme/turn-token',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: { via: 'pulse', persona: 'main', turnId: 'turn-x', msgId: 'msg-x' },
    });
    assert.equal(res.status, 403);
  }

  // Audit check: 3 issued events, metadata present, ZERO token string leakage!
  const issued = audit.events.filter((e) => e.event === 'token.turn.issued');
  assert.equal(issued.length, 3);
  const serializedAudit = JSON.stringify(issued);
  for (const tok of [resSpoke.body.token, resHub.body.token, resTeams.body.token]) {
    assert.equal(serializedAudit.includes(tok), false, 'turn token string must never be audited');
  }
  assert.deepEqual(issued[0].data, {
    persona: 'main',
    via: 'pulse',
    turnId: 'turn-s1',
    realm: 'client-acme',
    actorKind: 'human',
    expiresAt: resSpoke.body.expiresAt,
  });
});

// ---- 4. HubAgentChat turnToken forwarding without prompt or audit leakage ----

test('HubAgentChat.streamTurn mints axle.actor.v1 turnToken and forwards it in sidecar body without prompt or audit leakage', async () => {
  const t = Date.parse('2026-12-17T12:00:00Z');
  const signer = makeSigner(() => t);
  const audit = new FakeAudit();
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async () => null,
    oidc,
  });
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      openwebui: {
        enabled: true,
        clientId: 'hub-chat',
        audience: 'assistant-openwebui',
        responders: [{ name: 'poller', priority: 1, route: 'queue', kinds: ['turn'] }],
        hubAgents: {
          enabled: true,
          personas: [{ id: 'main', name: 'Hub Main', description: 'Coordinator' }],
        },
      },
    }),
  });

  const sidecarCalls = [];
  const hubAgentChat = new HubAgentChat({
    config,
    knownHubPersonas: async () => ['main'],
    audit,
    hubSlug: 'hub',
    tenantJwt: signer,
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
    namespaceOf: async () => 'hub',
    now: () => t,
    fetchImpl: async (url, init) => {
      sidecarCalls.push({ url, body: JSON.parse(init.body) });
      const sse =
        'event: status\ndata: {"phase":"accepted","persona":"main","runId":"run-42"}\n\n' +
        'event: done\ndata: {"text":"Done.","runId":"run-42","durationMs":10,"aborted":false}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    },
  });
  const router = buildRouter({ hubAgentChat });
  const handler = createHandler({ router, authenticator });

  const doorJwt = mint(
    hubKey,
    claims({
      aud: ['assistant-openwebui'],
      azp: 'hub-chat',
      groups: ['/hub-admins', '/platform-release', '/Finance Team'],
    }),
  );
  const res = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${doorJwt}`,
      'x-assistant-door': 'openwebui',
      'content-type': 'application/json',
    },
    body: {
      persona: 'main',
      conversationId: 'conv-1',
      messageId: 'msg-1',
      replyId: 'reply-1',
      text: 'Summarize today status',
    },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(sidecarCalls.length, 1);

  const sent = sidecarCalls[0].body;
  assert.equal(sent.message, 'Summarize today status', 'prompt text is untouched');
  assert.equal(typeof sent.turnToken, 'string');
  assert.equal(sent.message.includes(sent.turnToken), false);

  const v = verifyTurnToken(sent.turnToken, signer.publicKeyPem, () => t + 1000);
  assert.equal(v.ok, true);
  assert.equal(v.claims.tenant, 'hub');
  assert.equal(v.claims.realm, 'hub');
  assert.equal(v.claims.persona, 'main');
  assert.equal(v.claims.via, 'openwebui');
  assert.equal(v.claims.turnId, sent.idempotencyKey);
  assert.equal(v.claims.msgId, 'msg-1');
  assert.deepEqual(v.claims.groups, ['hub-admins', 'platform-release', 'Finance Team']);
  assert.deepEqual(v.claims.roles, ['hub-admins']);

  // token.turn.issued audit emitted with metadata only; token string NEVER appears anywhere.
  const issuedAudit = audit.events.filter((e) => e.event === 'token.turn.issued');
  assert.equal(issuedAudit.length, 1);
  assert.equal(issuedAudit[0].data.persona, 'main');
  assert.equal(issuedAudit[0].data.via, 'openwebui');
  assert.equal(issuedAudit[0].data.turnId, sent.idempotencyKey);
  assert.equal(issuedAudit[0].data.realm, 'hub');
  assert.equal(issuedAudit[0].data.actorKind, 'human');
  assert.equal(JSON.stringify(audit.events).includes(sent.turnToken), false);
  assert.equal(res.text.includes(sent.turnToken), false);

  // Invalid group (comma) fails closed with 403 and releases in-flight session slot cleanly.
  const badGroupJwt = mint(
    hubKey,
    claims({
      aud: ['assistant-openwebui'],
      azp: 'hub-chat',
      groups: ['/hub-admins', 'bad,group'],
    }),
  );
  const resBad = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${badGroupJwt}`,
      'x-assistant-door': 'openwebui',
      'content-type': 'application/json',
    },
    body: {
      persona: 'main',
      conversationId: 'conv-2',
      messageId: 'msg-2',
      replyId: 'reply-2',
      text: 'Should fail closed',
    },
  });
  assert.equal(resBad.status, 403);
  assert.equal(hubAgentChat.inFlightSessions.size, 0);
});
