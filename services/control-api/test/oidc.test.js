// The `human` principal's token checks (ADR-010 (1); IT operator plan OP03 acceptance (1), risk R1): a valid
// Keycloak-shaped access token maps to role, binding and actor; every claim failure is 401 or 403; keys are
// pinned per realm, cached, and rotated; with OIDC unset every human token is refused.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  actorOf,
  createAuthenticator,
  hasScope,
  mintTenantToken,
  requireScope,
} from '../src/auth.js';
import { ConfigError, loadConfig, parseOidcConfig } from '../src/config.js';
import { HttpError } from '../src/http.js';
import { mentionQueueDecision } from '../src/mention-queue.js';
import { JwksCache, looksLikeJwt, OidcVerifier } from '../src/oidc.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  AUDIENCE,
  claims,
  HUB_ISSUER,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const hubKey = makeKey('RS256', 'hub-rsa-1');
const acmeKey = makeKey('RS256', 'acme-rsa-1');

function setup({ config = oidcConfig(), sets, now } = {}) {
  const fetch = jwksFetch(sets || { [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] });
  const clock = { t: now ?? Date.now() };
  const verifier = new OidcVerifier({ config, fetch, now: () => clock.t });
  return { verifier, fetch, clock };
}

const rejects = (p, status, re) =>
  assert.rejects(
    p,
    (e) => e instanceof HttpError && e.status === status && (!re || re.test(e.message)),
  );

// ---- valid tokens ----

test('valid hub-realm token in the hub-admins group -> hub admin, including core approval', async () => {
  const { verifier } = setup();
  const p = await verifier.verify(mint(hubKey, claims()));
  assert.equal(p.kind, 'human');
  assert.equal(p.binding, 'hub');
  assert.equal(p.slug, null);
  assert.equal(p.role, 'hub-admin');
  assert.equal(p.coreApproval, true);
  assert.equal(p.email, 'casey@example.test');
  assert.equal(p.subject, '5b0c0b7e-0000-4000-8000-000000000001');
  assert.equal(p.client, 'claude-code');
  assert.equal(p.issuer, HUB_ISSUER);
  assert.ok(p.scopes.includes('requests:approve') && p.scopes.includes('tickets:attest'));
  assert.ok(!p.scopes.includes('tokens:mint') && !p.scopes.includes('secrets:provision'));
  assert.equal(actorOf(p), 'human:casey@example.test via claude-code');
});

test('hub-admins -> hub-admin with core approval; bare group names accepted; e-mail lower-cased; the retired operators group is refused', async () => {
  const { verifier } = setup();
  const p = await verifier.verify(
    mint(hubKey, claims({ groups: ['operators', 'hub-admins'], email: 'Casey@Example.TEST' })),
  );
  assert.equal(p.role, 'hub-admin');
  assert.equal(p.coreApproval, true);
  assert.equal(p.email, 'casey@example.test');
  assert.deepEqual(
    p.scopes,
    (await verifier.verify(mint(hubKey, claims()))).scopes,
    'same scopes as /hub-admins',
  );
  await rejects(
    verifier.verify(mint(hubKey, claims({ groups: ['/operators'] }))),
    403,
    /no hub-admin group/,
  );
});

test('tenant-realm token -> binding tenant:<slug> from the realm, whatever the token says', async () => {
  const { verifier } = setup();
  const p = await verifier.verify(
    mint(acmeKey, claims({ iss: ACME_ISSUER, binding: 'hub', tenant: 'other' })),
  );
  assert.equal(p.binding, 'tenant:acme');
  assert.equal(p.slug, 'acme');
});

test('hub-admins service account is not a person: no email, no MFA, no human scopes, client id from the username', async () => {
  const { verifier } = setup();
  const p = await verifier.verify(
    mint(
      hubKey,
      claims({
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        acr: undefined,
        azp: 'mcp-axle',
        preferred_username: 'service-account-axle-responder-claude-code',
        groups: ['/hub-admins'],
      }),
    ),
  );
  assert.equal(p.kind, 'service-account');
  assert.equal(p.binding, 'hub');
  assert.equal(p.role, '');
  assert.equal(p.coreApproval, false);
  assert.equal(p.email, '');
  assert.deepEqual(p.scopes, []);
  assert.equal(p.client, 'axle-responder-claude-code');
  assert.equal(actorOf(p), 'service-account:axle-responder-claude-code');
  await rejects(
    verifier.verify(
      mint(
        hubKey,
        claims({
          email: undefined,
          preferred_username: 'service-account-axle-responder-claude-code',
          groups: [],
          amr: undefined,
        }),
      ),
    ),
    403,
    /no hub-admin group/,
  );
  await rejects(
    verifier.verify(
      mint(
        acmeKey,
        claims({
          iss: ACME_ISSUER,
          email: undefined,
          preferred_username: 'service-account-axle-responder-claude-code',
          groups: ['/hub-admins'],
          amr: undefined,
        }),
      ),
    ),
    403,
    /not a hub principal/,
  );
});

test('tenant-realm spoke-admins -> spoke-admin with only the secret-entry scope and no core approval; hub realm and service accounts are not spoke admins', async () => {
  const { verifier } = setup();
  const p = await verifier.verify(
    mint(
      acmeKey,
      claims({
        iss: ACME_ISSUER,
        groups: ['/spokes/acme/spoke-admins'],
        email: 'lead@acme.example',
      }),
    ),
  );
  assert.equal(p.role, 'spoke-admin');
  assert.equal(p.binding, 'tenant:acme');
  assert.equal(p.slug, 'acme');
  assert.equal(p.coreApproval, false);
  assert.deepEqual(p.scopes, ['secrets:write-value']);
  await rejects(
    verifier.verify(mint(hubKey, claims({ groups: ['/spoke-admins'] }))),
    403,
    /no hub-admin group/,
  );
  await rejects(
    verifier.verify(
      mint(
        acmeKey,
        claims({
          iss: ACME_ISSUER,
          groups: ['/spoke-admins'],
          preferred_username: 'service-account-pulse',
        }),
      ),
    ),
    403,
    /no hub-admin group/,
  );
  await rejects(
    verifier.verify(
      mint(acmeKey, claims({ iss: ACME_ISSUER, groups: ['/spoke-admins'], amr: ['pwd'] })),
    ),
    403,
    /multi-factor/,
  );
  await rejects(
    verifier.verify(mint(acmeKey, claims({ iss: ACME_ISSUER, groups: ['/spoke-users'] }))),
    403,
    /no hub-admin group/,
  );
});

test('ES256, PS256 and EdDSA realm keys verify; aud as a plain string; acr-only MFA when configured', async () => {
  for (const alg of ['ES256', 'PS256', 'EdDSA']) {
    const k = makeKey(alg);
    const { verifier } = setup({ sets: { [HUB_JWKS]: [k] } });
    assert.equal((await verifier.verify(mint(k, claims({ aud: AUDIENCE })))).kind, 'human', alg);
  }
  const { verifier } = setup({ config: oidcConfig({ mfaAcr: ['gold'] }) });
  assert.equal(
    (await verifier.verify(mint(hubKey, claims({ amr: undefined, acr: 'gold' })))).role,
    'hub-admin',
  );
});

test('client falls back to client_id, then unknown; a malformed azp is not echoed into the audit actor', async () => {
  const { verifier } = setup();
  assert.equal(
    (await verifier.verify(mint(hubKey, claims({ azp: undefined, client_id: 'pulse' })))).client,
    'pulse',
  );
  assert.equal(
    (await verifier.verify(mint(hubKey, claims({ azp: 'bad client\nname' })))).client,
    'unknown',
  );
});

// ---- negative tests, one per claim (R1) ----

test('expired token -> 401 (and exp missing, nbf and iat in the future)', async () => {
  const { verifier, clock } = setup();
  const t = Math.floor(clock.t / 1000);
  await rejects(verifier.verify(mint(hubKey, claims({ exp: t - 60 }))), 401, /expired/);
  await rejects(verifier.verify(mint(hubKey, claims({ exp: undefined }))), 401, /exp missing/);
  await rejects(
    verifier.verify(mint(hubKey, claims({ exp: String(t + 300) }))),
    401,
    /exp missing/,
  );
  await rejects(verifier.verify(mint(hubKey, claims({ nbf: t + 600 }))), 401, /not yet valid/);
  await rejects(verifier.verify(mint(hubKey, claims({ iat: t + 600 }))), 401, /future/);
  const tok = mint(hubKey, claims());
  clock.t += 400 * 1000;
  await rejects(verifier.verify(tok), 401, /expired/, 'a good token expires with the clock');
});

test('wrong issuer -> 401: unknown realm, trailing slash, prefix, missing; no key fetch for an unknown issuer', async () => {
  const { verifier, fetch } = setup();
  for (const iss of [
    'https://evil.example.test/realms/hub',
    `${HUB_ISSUER}/`,
    'https://auth.example.test/realms/hu',
    undefined,
    42,
  ]) {
    await rejects(verifier.verify(mint(hubKey, claims({ iss }))), 401, /issuer not accepted/);
  }
  assert.equal(fetch.calls.length, 0);
});

test('issuer pinned per realm: a hub-issuer token signed with the tenant realm key -> 401', async () => {
  const { verifier } = setup();
  await rejects(
    verifier.verify(mint(acmeKey, claims({ iss: HUB_ISSUER }))),
    401,
    /unknown signing key/,
  );
  // Same kid on both realms cannot cross over either.
  const imposter = makeKey('RS256', hubKey.kid);
  const { verifier: v2 } = setup({ sets: { [HUB_JWKS]: [hubKey], [ACME_JWKS]: [imposter] } });
  await rejects(v2.verify(mint(imposter, claims({ iss: HUB_ISSUER }))), 401, /bad signature/);
});

test('wrong audience -> 401 (other client, empty, missing)', async () => {
  const { verifier } = setup();
  for (const aud of ['account', ['account', 'pulse'], [], undefined, `${AUDIENCE}-x`]) {
    await rejects(verifier.verify(mint(hubKey, claims({ aud }))), 401, /audience/);
  }
});

test('any configured audience is accepted (browser mcp-axle or exchanged control-api)', async () => {
  const { verifier } = setup({
    config: oidcConfig({ audiences: [AUDIENCE, 'control-api'], audience: AUDIENCE }),
  });
  assert.equal((await verifier.verify(mint(hubKey, claims({ aud: AUDIENCE })))).kind, 'human');
  assert.equal((await verifier.verify(mint(hubKey, claims({ aud: 'control-api' })))).kind, 'human');
  assert.equal(
    (await verifier.verify(mint(hubKey, claims({ aud: ['account', 'control-api'] })))).kind,
    'human',
  );
  await rejects(verifier.verify(mint(hubKey, claims({ aud: 'account' }))), 401, /audience/);
});

test('missing group -> 403 (no groups, unmapped group, nested group of the same name, not an array)', async () => {
  const { verifier } = setup();
  for (const groups of [undefined, [], ['/staff'], ['/x/operators'], ['admin'], 'operators']) {
    await rejects(verifier.verify(mint(hubKey, claims({ groups }))), 403, /no hub-admin group/);
  }
});

test('OTP, passkey, security key and recovery-code amr values each count as MFA', async () => {
  const { verifier } = setup();
  for (const factor of ['otp', 'hwk', 'swk', 'mfa']) {
    const principal = await verifier.verify(mint(hubKey, claims({ amr: ['pwd', factor] })));
    assert.equal(principal.kind, 'human', factor);
  }
  for (const amr of [['hwk'], ['otp'], ['pwd', 'hwk'], ['pwd', 'otp']]) {
    const principal = await verifier.verify(mint(hubKey, claims({ amr })));
    assert.equal(principal.kind, 'human', JSON.stringify(amr));
  }
});

test('no MFA -> 403 (password only, no amr, acr not configured as MFA)', async () => {
  const { verifier } = setup();
  await rejects(verifier.verify(mint(hubKey, claims({ amr: ['pwd'] }))), 403, /multi-factor/);
  await rejects(verifier.verify(mint(hubKey, claims({ amr: [] }))), 403, /multi-factor/);
  await rejects(verifier.verify(mint(hubKey, claims({ amr: undefined }))), 403, /multi-factor/);
  await rejects(
    verifier.verify(mint(hubKey, claims({ amr: 'otp' }))),
    403,
    /multi-factor/,
    'amr must be an array',
  );
  await rejects(
    verifier.verify(mint(hubKey, claims({ amr: undefined, acr: '2' }))),
    403,
    /multi-factor/,
  );
});

test('MFA not required: Google SSO tokens without amr are accepted; product default stays on', async () => {
  const { verifier } = setup({
    config: oidcConfig({ mfaRequired: false, mfaAmr: [], mfaAcr: [] }),
  });
  assert.equal(
    (await verifier.verify(mint(hubKey, claims({ amr: undefined, acr: '1' })))).kind,
    'human',
  );
  assert.equal((await verifier.verify(mint(hubKey, claims({ amr: ['pwd'] })))).kind, 'human');
});

test('identity claims: sub missing -> 401; e-mail missing or unverified -> 403', async () => {
  const { verifier } = setup();
  await rejects(verifier.verify(mint(hubKey, claims({ sub: undefined }))), 401, /sub/);
  await rejects(verifier.verify(mint(hubKey, claims({ email: undefined }))), 403, /email/);
  await rejects(verifier.verify(mint(hubKey, claims({ email: 'not-an-email' }))), 403, /email/);
  await rejects(verifier.verify(mint(hubKey, claims({ email_verified: false }))), 403, /verified/);
});

test('an ID token (typ ID) is not an access token -> 401', async () => {
  const { verifier } = setup();
  await rejects(verifier.verify(mint(hubKey, claims({ typ: 'ID' }))), 401, /access token/);
});

test('signature and header: tampered payload, alg none, HS256 with the public key, alg/key mismatch, no kid -> 401', async () => {
  const { verifier } = setup();
  const good = mint(hubKey, claims());
  const [h, , s] = good.split('.');
  const forged = Buffer.from(JSON.stringify(claims({ email: 'mallory@example.test' }))).toString(
    'base64url',
  );
  await rejects(verifier.verify(`${h}.${forged}.${s}`), 401, /bad signature/);
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', kid: hubKey.kid })).toString(
    'base64url',
  );
  await rejects(verifier.verify(`${noneHeader}.${forged}.AAAA`), 401, /algorithm/);
  const hsHeader = Buffer.from(JSON.stringify({ alg: 'HS256', kid: hubKey.kid })).toString(
    'base64url',
  );
  const hsSig = createHmac('sha256', JSON.stringify(hubKey.jwk))
    .update(`${hsHeader}.${forged}`)
    .digest('base64url');
  await rejects(verifier.verify(`${hsHeader}.${forged}.${hsSig}`), 401, /algorithm/);
  await rejects(
    verifier.verify(mint(hubKey, claims(), { alg: 'PS256' })),
    401,
    /bad signature/,
    'JWK alg RS256 pins the algorithm',
  );
  await rejects(
    verifier.verify(mint(hubKey, claims(), { alg: 'ES256' })),
    401,
    /bad signature/,
    'RSA key never verifies ES256',
  );
  await rejects(verifier.verify(mint(hubKey, claims(), { kid: undefined })), 401, /kid missing/);
  const ec = makeKey('ES256');
  const { verifier: v3 } = setup({ sets: { [HUB_JWKS]: [ec] } });
  const [eh, ep] = mint(ec, claims()).split('.');
  await rejects(
    v3.verify(`${eh}.${ep}.AAAA`),
    401,
    /bad signature/,
    'a truncated EC signature is refused, not a crash',
  );
  await rejects(verifier.verify(mint(hubKey, claims(), { crit: ['exp'] })), 401, /critical/);
  for (const bad of [
    'a.b',
    'not a jwt',
    `${h}.@@@.${s}`,
    `${h}.${Buffer.from('[1]').toString('base64url')}.${s}`,
  ]) {
    await rejects(verifier.verify(bad), 401, /malformed/);
  }
});

// ---- keys: cache and rotation ----

test('keys are cached: many verifications, one JWKS fetch per realm', async () => {
  const { verifier, fetch } = setup();
  await Promise.all([1, 2, 3].map(() => verifier.verify(mint(hubKey, claims()))));
  await verifier.verify(mint(hubKey, claims()));
  await verifier.verify(mint(acmeKey, claims({ iss: ACME_ISSUER })));
  assert.deepEqual(fetch.calls, [HUB_JWKS, ACME_JWKS]);
});

test('rotation: an unknown kid refreshes the realm keys (rate-limited); the TTL refreshes; a failed refresh keeps the last good keys', async () => {
  const sets = { [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] };
  const { verifier, fetch, clock } = setup({ sets });
  await verifier.verify(mint(hubKey, claims()));
  const next = makeKey('RS256', 'hub-rsa-2');
  sets[HUB_JWKS] = [hubKey, next];
  // Within the minimum refresh interval the unknown kid is refused without a fetch (no fetch storm from random kids).
  await rejects(verifier.verify(mint(next, claims())), 401, /unknown signing key/);
  assert.equal(fetch.calls.length, 1);
  clock.t += 31 * 1000;
  assert.equal(
    (await verifier.verify(mint(next, claims({ exp: Math.floor(clock.t / 1000) + 300 })))).kind,
    'human',
    'rotated key accepted',
  );
  assert.equal(fetch.calls.length, 2);
  // The old key is retired: after the TTL the set is re-read and the old kid no longer verifies.
  sets[HUB_JWKS] = [next];
  clock.t += 11 * 60 * 1000;
  const exp = Math.floor(clock.t / 1000) + 300;
  await rejects(verifier.verify(mint(hubKey, claims({ exp }))), 401, /unknown signing key/);
  assert.equal(fetch.calls.length, 3);
  // Identity provider down: stale keys keep working.
  fetch.fail = true;
  clock.t += 11 * 60 * 1000;
  assert.equal(
    (await verifier.verify(mint(next, claims({ exp: Math.floor(clock.t / 1000) + 300 })))).kind,
    'human',
  );
  assert.equal(fetch.calls.length, 4);
});

test('no keys ever fetched -> 503; a JWKS without usable signing keys is not accepted', async () => {
  const { verifier, fetch } = setup();
  fetch.fail = true;
  await rejects(verifier.verify(mint(hubKey, claims())), 503, /keys unavailable/);
  const small = new JwksCache({
    url: 'x',
    fetch: async () => ({
      ok: true,
      json: async () => ({
        keys: [
          { kty: 'oct', kid: 'k', k: 'c2VjcmV0' },
          { ...hubKey.jwk, use: 'enc' },
        ],
      }),
    }),
  });
  await assert.rejects(small.get('k'), (e) => e.status === 503);
});

// ---- the authenticator: fail closed without configuration ----

test('OIDC_ISSUERS unset: every human token is rejected (401), Axle tokens keep working', async () => {
  const tenant = mintTenantToken('acme');
  const auth = createAuthenticator({
    hubToken: 'h'.repeat(48),
    lookupTenantToken: async (h) => (h === tenant.hash ? { id: 't', slug: 'acme' } : null),
  });
  await rejects(
    auth.authenticate({ headers: { authorization: `Bearer ${mint(hubKey, claims())}` } }),
    401,
    /invalid token/,
  );
  assert.equal(
    (await auth.authenticate({ headers: { authorization: `Bearer ${tenant.token}` } })).kind,
    'tenant',
  );
  assert.equal(
    (await auth.authenticate({ headers: { authorization: `Bearer ${'h'.repeat(48)}` } })).kind,
    'hub',
  );
  assert.deepEqual(parseOidcConfig({}), {
    enabled: false,
    issuers: [],
    audience: '',
    audiences: [],
    groupRoles: {},
    mfaRequired: true,
    mfaAmr: [],
    mfaAcr: [],
  });
  assert.equal(
    loadConfig({ HUB_TOKEN: 'h'.repeat(48), DB_HOST: 'db', DB_PASSWORD: 'pw' }).oidc.enabled,
    false,
  );
});

test('with OIDC configured the authenticator returns the human principal; JWTs never reach the token table', async () => {
  const { verifier } = setup();
  let lookups = 0;
  const auth = createAuthenticator({
    hubToken: 'h'.repeat(48),
    lookupTenantToken: async () => {
      lookups += 1;
      return null;
    },
    oidc: verifier,
  });
  assert.equal(
    (await auth.authenticate({ headers: { authorization: `Bearer ${mint(hubKey, claims())}` } }))
      .kind,
    'human',
  );
  await rejects(
    auth.authenticate({
      headers: { authorization: `Bearer ${mint(hubKey, claims({ aud: 'account' }))}` },
    }),
    401,
  );
  assert.equal(lookups, 0);
  assert.equal(looksLikeJwt('axt_acme_abc'), false);
  assert.equal(looksLikeJwt(mint(hubKey, claims())), true);
});

// ---- configuration ----

test('parseOidcConfig: bindings, issuers, JWKS override, audience, group roles, MFA', () => {
  const cfg = parseOidcConfig({
    OIDC_ISSUERS: `hub=${HUB_ISSUER}, tenant:acme=${ACME_ISSUER}`,
    OIDC_JWKS_URLS:
      'hub=http://keycloak-http.platform.svc.cluster.local:80/realms/hub/protocol/openid-connect/certs',
    OIDC_AUDIENCE: AUDIENCE,
  });
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.issuers, [
    {
      binding: 'hub',
      issuer: HUB_ISSUER,
      jwksUrl:
        'http://keycloak-http.platform.svc.cluster.local:80/realms/hub/protocol/openid-connect/certs',
    },
    { binding: 'tenant:acme', issuer: ACME_ISSUER, jwksUrl: ACME_JWKS },
  ]);
  assert.equal(cfg.audience, AUDIENCE);
  assert.deepEqual(cfg.audiences, [AUDIENCE]);
  assert.equal(cfg.mfaRequired, true);
  assert.deepEqual(cfg.groupRoles, { 'hub-admins': 'hub-admin' });
  assert.deepEqual(cfg.mfaAmr, ['mfa', 'otp', 'hwk', 'swk']);
  assert.deepEqual(
    parseOidcConfig({
      OIDC_ISSUERS: `hub=${HUB_ISSUER}`,
      OIDC_AUDIENCE: AUDIENCE,
      OIDC_GROUP_ROLES: 'it-ops=hub-admin',
      OIDC_MFA_AMR: '',
      OIDC_MFA_ACR: 'gold',
    }).groupRoles,
    { 'it-ops': 'hub-admin' },
  );
  const multi = parseOidcConfig({
    OIDC_ISSUERS: `hub=${HUB_ISSUER}`,
    OIDC_AUDIENCE: `${AUDIENCE},control-api`,
    OIDC_MFA_REQUIRED: 'false',
    OIDC_MFA_AMR: '',
    OIDC_MFA_ACR: '',
  });
  assert.deepEqual(multi.audiences, [AUDIENCE, 'control-api']);
  assert.equal(multi.mfaRequired, false);
  assert.deepEqual(multi.mfaAmr, []);
});

test('parseOidcConfig refuses loose configurations (ConfigError)', () => {
  const ok = { OIDC_ISSUERS: `hub=${HUB_ISSUER}`, OIDC_AUDIENCE: AUDIENCE };
  for (const bad of [
    { OIDC_ISSUERS: HUB_ISSUER, OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: `admin=${HUB_ISSUER}`, OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: `tenant:Bad_Slug=${HUB_ISSUER}`, OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: 'hub=http://auth.example.test/realms/hub', OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: `hub=${HUB_ISSUER}/`, OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: `hub=${HUB_ISSUER},hub=${ACME_ISSUER}`, OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: `hub=${HUB_ISSUER},tenant:acme=${HUB_ISSUER}`, OIDC_AUDIENCE: AUDIENCE },
    { OIDC_ISSUERS: `hub=${HUB_ISSUER}` },
    { ...ok, OIDC_GROUP_ROLES: 'operators=admin' },
    { ...ok, OIDC_GROUP_ROLES: 'operators=operator' },
    { ...ok, OIDC_JWKS_URLS: 'tenant:acme=https://x.example.test/certs' },
    { ...ok, OIDC_JWKS_URLS: 'hub=http://keys.example.test/certs' },
    { ...ok, OIDC_MFA_AMR: '', OIDC_MFA_ACR: '' },
  ])
    assert.throws(() => parseOidcConfig(bad), ConfigError, JSON.stringify(bad));
});

test('OidcVerifier refuses to build without issuers, audience or with a non-human role', () => {
  assert.throws(() => new OidcVerifier({ config: oidcConfig({ issuers: [] }) }));
  assert.throws(() => new OidcVerifier({ config: oidcConfig({ audience: '', audiences: [] }) }));
  assert.throws(
    () => new OidcVerifier({ config: oidcConfig({ groupRoles: { operators: 'admin' } }) }),
    /unknown human role/,
  );
  assert.throws(
    () => new OidcVerifier({ config: oidcConfig({ groupRoles: { operators: 'operator' } }) }),
    /unknown human role/,
  );
});

test('door audience is verified only with request context, and matched audience is reported', async () => {
  const { verifier } = setup();
  const door = { clientId: 'fixture-client', audience: 'fixture-audience' };
  const token = mint(hubKey, claims({ aud: 'fixture-audience', azp: 'fixture-client' }));
  await rejects(verifier.verify(token), 401, /audience/);
  const p = await verifier.verify(token, { door });
  assert.equal(p.matchedAudience, 'fixture-audience');
  assert.equal(p.authorizedParty, 'fixture-client');
  assert.deepEqual(p.audiences, ['fixture-audience']);
  await rejects(verifier.verify(token), 401, /audience/);
  await rejects(
    verifier.verify(mint(acmeKey, claims({ iss: ACME_ISSUER, aud: 'fixture-audience' })), { door }),
    401,
    /audience/,
  );
  const normal = await verifier.verify(mint(hubKey, claims()));
  assert.equal(normal.matchedAudience, AUDIENCE);
});

test('authenticator confines door context to the exact create method and path', async () => {
  const { verifier } = setup();
  const auth = createAuthenticator({
    hubToken: 'hub-secret',
    lookupTenantToken: async () => null,
    oidc: verifier,
  });
  const door = { clientId: 'fixture-client', audience: 'fixture-audience' };
  const req = (url, method, over = {}) => ({
    url,
    method,
    headers: {
      authorization: `Bearer ${mint(hubKey, claims({ aud: door.audience, azp: door.clientId, ...over }))}`,
    },
  });
  assert.equal(
    (await auth.authenticate(req('/api/hub/assistant/turns', 'POST'), { assistantDoor: door }))
      .kind,
    'human',
  );
  for (const [url, method] of [
    ['/api/hub/chat', 'POST'],
    ['/api/hub/assistant/turns', 'GET'],
    ['/api/hub/assistant/turns/extra', 'POST'],
  ])
    await rejects(auth.authenticate(req(url, method), { assistantDoor: door }), 401, /audience/);
  for (const over of [
    { azp: 'other' },
    { aud: AUDIENCE },
    { preferred_username: 'service-account-fixture-client' },
  ])
    await rejects(
      auth.authenticate(req('/api/hub/assistant/turns', 'POST', over), { assistantDoor: door }),
      403,
    );
});

test('oidc service-account callers preserve exact configured mention scopes without widening general scoped routes (#2211)', async () => {
  const callers = [
    {
      kind: 'service-account',
      clientId: 'axle-responder-example',
      responder: 'example',
      scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
    },
    // Duplicate clientId with narrower scopes and non-string responder: first entry wins, no startup crash.
    {
      kind: 'service-account',
      clientId: 'axle-responder-example',
      responder: 42,
      scopes: ['mentions:wait'],
    },
  ];
  const { verifier } = setup({
    config: {
      ...oidcConfig(),
      serviceAccountCallers: callers,
      serviceAccountCallersSource: 'ASSISTANT_QUEUE_CALLERS',
    },
  });
  const responder = await verifier.verify(
    mint(
      hubKey,
      claims({
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        acr: undefined,
        azp: 'mcp-axle',
        preferred_username: 'service-account-axle-responder-example',
        groups: ['/hub-admins'],
      }),
    ),
  );
  assert.equal(responder.kind, 'service-account');
  assert.equal(responder.role, '');
  assert.equal(responder.coreApproval, false);
  assert.deepEqual(responder.scopes, ['mentions:read', 'mentions:ack', 'mentions:wait']);
  assert.equal(mentionQueueDecision(responder, callers, 'mentions:read').ok, true);
  assert.equal(mentionQueueDecision(responder, callers, 'mentions:ack').ok, true);
  assert.equal(mentionQueueDecision(responder, callers, 'mentions:wait').ok, true);
  // auth.js never widens general scoped routes (docs_read, repos_*, etc.) for service-account.
  assert.equal(hasScope(responder, 'tenants:read'), false);
  assert.equal(hasScope(responder, 'repos:read'), false);
  assert.throws(() => requireScope(responder, 'tenants:read'), /403|required/);
  assert.throws(() => requireScope(responder, 'repos:read'), /403|required/);

  const unlisted = await verifier.verify(
    mint(
      hubKey,
      claims({
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        acr: undefined,
        azp: 'mcp-axle',
        preferred_username: 'service-account-axle-unlisted',
        groups: ['/hub-admins'],
      }),
    ),
  );
  assert.equal(unlisted.kind, 'service-account');
  assert.equal(unlisted.role, '');
  assert.deepEqual(unlisted.scopes, []);
  assert.equal(mentionQueueDecision(unlisted, callers, 'mentions:read').ok, false);

  // Attempted scope escalation on serviceAccountCallers fails closed at construction and names the real source env.
  assert.throws(
    () =>
      setup({
        config: {
          ...oidcConfig(),
          serviceAccountCallersSource: 'ASSISTANT_QUEUE_CALLERS',
          serviceAccountCallers: [
            {
              kind: 'service-account',
              clientId: 'axle-responder-example',
              scopes: ['mentions:read', 'tenants:read'],
            },
          ],
        },
      }),
    /ASSISTANT_QUEUE_CALLERS\[0\]\.scopes must list only mentions:read, mentions:ack, or mentions:wait/,
  );
});
