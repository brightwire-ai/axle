// The `human` principal (ADR-010 (1); IT operator PRD F1-F3; plan OP03, risk R1): a bearer access token from the
// platform identity provider (Keycloak), verified offline against the issuing realm's published keys.
//
// Every check is pinned in configuration, never taken from the token:
//   issuer    exact match against a configured realm; the realm alone decides the binding (`hub` or
//             `tenant:<slug>`), and only that realm's keys verify the signature
//   audience  `aud` must contain one of the configured audiences (browser `mcp-axle`, exchanged `control-api`)
//   expiry    `exp` required and in the future; `nbf` / `iat` not in the future (30 s skew)
//   type      Keycloak `typ` must be `Bearer` when present (an ID token is refused)
//   group     `groups` must name a configured group; the group decides the role (hub-admins ->
//             hub-admin); no group maps to admin. The retired `operators` group maps to nothing
//   MFA       when required: `amr` must carry a second factor, or `acr` a configured MFA level; when not
//             required (SSO-only hub, IdP is the second factor), the claim check is skipped
//   identity  a person needs `sub` and a verified `email`. A service-account token
//             (preferred_username `service-account-<clientId>`) has no email and no
//             OTP. In the hub-admins group it is kind `service-account`, not a person:
//             no human scopes, no core approval. Mention routes admit it only when
//             mentionRouter.queue.callers lists that client id.
// Keys: fetched per realm (JWKS), cached, refreshed on an unknown `kid` (rate-limited) and on expiry, so the
// identity provider can rotate without a restart; a failed refresh keeps the last good keys.
// Algorithms: RS256/384/512, PS256/384/512, ES256/384/512, EdDSA through node:crypto; `none` and HMAC never.
// No token with an unconfigured issuer, and no token at all when OIDC_ISSUERS is unset, becomes a principal.

import { constants, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { ASSISTANT_ROLE, parseAssistantClients } from './assistant-session-contract.js';
import {
  lookupCodingAgentClient,
  parseCodingAgentClients,
  roleForAgentLane,
  scopesForAgentLane,
} from './coding-agent-contract.js';
import { HttpError } from './http.js';
import { hasGroupOverage } from './hub-admins.js';
import { log } from './log.js';
import {
  parseServiceAccountCallers,
  serviceAccountScopesForClient,
} from './mention-queue-contract.js';
import {
  ASSISTANT_POLLER_SCOPES,
  CORE_APPROVAL_ROLES,
  HUMAN_ROLES,
  SPOKE_ADMIN_SCOPES,
  scopesForHumanRole,
} from './scopes.js';
import {
  HUB_ADMIN_GROUP,
  isServiceAccountClaims,
  SPOKE_ADMIN_GROUP,
  SPOKE_USER_GROUP,
  serviceAccountClientId,
  tokenGroupNames,
} from './site-roles.js';

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/;
const CLIENT_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const CLOCK_SKEW_SECONDS = 30;
export const MAX_OIDC_GROUPS = 64;

const ALGS = Object.freeze({
  RS256: { kty: 'RSA', hash: 'sha256' },
  RS384: { kty: 'RSA', hash: 'sha384' },
  RS512: { kty: 'RSA', hash: 'sha512' },
  PS256: { kty: 'RSA', hash: 'sha256', pss: true },
  PS384: { kty: 'RSA', hash: 'sha384', pss: true },
  PS512: { kty: 'RSA', hash: 'sha512', pss: true },
  ES256: { kty: 'EC', hash: 'sha256', crv: 'P-256' },
  ES384: { kty: 'EC', hash: 'sha384', crv: 'P-384' },
  ES512: { kty: 'EC', hash: 'sha512', crv: 'P-521' },
  EdDSA: { kty: 'OKP', hash: null, crv: 'Ed25519' },
});
export const OIDC_ALGORITHMS = Object.freeze(Object.keys(ALGS));

/** A compact JWS (three base64url segments). Axle's own tokens (axt_/axh_/axr_, the hub token) never contain dots. */
export function looksLikeJwt(token) {
  return typeof token === 'string' && token.length < 16 * 1024 && JWT_RE.test(token);
}

function decodeSegment(seg) {
  const v = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
  return v;
}

function accessKindFromClaims(claims) {
  if (isServiceAccountClaims(claims)) return 'service';
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (EMAIL_RE.test(email)) return 'human';
  return 'anonymous';
}

// accessKind is only for the access log. It is not copied onto the response.
function refuse(status, message, accessKind = 'anonymous') {
  const err = new HttpError(status, message);
  err.accessKind = accessKind;
  return err;
}

const unauthorized = (reason, accessKind) => refuse(401, `invalid token: ${reason}`, accessKind);
const forbidden = (reason, accessKind) => refuse(403, reason, accessKind);

/** Import one JWK as a verification key, or null when it is not usable for signatures. */
function importJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || typeof jwk.kid !== 'string' || !jwk.kid) return null;
  if (jwk.use && jwk.use !== 'sig') return null;
  if (!['RSA', 'EC', 'OKP'].includes(jwk.kty)) return null;
  try {
    const key = createPublicKey({
      key: { kty: jwk.kty, n: jwk.n, e: jwk.e, crv: jwk.crv, x: jwk.x, y: jwk.y },
      format: 'jwk',
    });
    if (jwk.kty === 'RSA' && (key.asymmetricKeyDetails?.modulusLength || 0) < 2048) return null;
    return { kid: jwk.kid, kty: jwk.kty, crv: jwk.crv || null, alg: jwk.alg || null, key };
  } catch {
    return null;
  }
}

/**
 * Per-realm JWKS cache. `get(kid)` returns the key, refreshing when the cache is older than `ttlMs` or the kid is
 * unknown (at most once per `minRefreshMs`); concurrent refreshes share one fetch; a failed refresh keeps the last
 * good set. Throws 503 only when no key set was ever fetched.
 */
export class JwksCache {
  constructor({
    url,
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    ttlMs = 10 * 60 * 1000,
    minRefreshMs = 30 * 1000,
    timeoutMs = 5000,
  }) {
    this.url = url;
    this.fetch = fetchImpl;
    this.now = now;
    this.ttlMs = ttlMs;
    this.minRefreshMs = minRefreshMs;
    this.timeoutMs = timeoutMs;
    this.keys = null; // Map kid -> key
    this.fetchedAt = 0;
    this.attemptedAt = -Infinity;
    this.inflight = null;
  }

  async refresh() {
    if (this.inflight) return this.inflight;
    this.attemptedAt = this.now();
    this.inflight = (async () => {
      try {
        const res = await this.fetch(this.url, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`JWKS ${res.status}`);
        const body = await res.json();
        const keys = new Map();
        for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
          const k = importJwk(jwk);
          if (k) keys.set(k.kid, k);
        }
        if (!keys.size) throw new Error('JWKS has no usable signing keys');
        this.keys = keys;
        this.fetchedAt = this.now();
      } catch (err) {
        log.warn('oidc jwks refresh failed', {
          url: this.url,
          error: err.message,
          cachedKeys: this.keys ? this.keys.size : 0,
        });
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  async get(kid) {
    const stale = !this.keys || this.now() - this.fetchedAt >= this.ttlMs;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const unknown = !this.keys || !this.keys.has(kid);
    if ((stale || unknown) && (!this.keys || this.now() - this.attemptedAt >= this.minRefreshMs))
      await this.refresh();
    if (!this.keys) throw new HttpError(503, 'identity provider keys unavailable');
    return this.keys.get(kid) || null;
  }
}

function verifySignature(alg, keyEntry, signingInput, signature) {
  const spec = ALGS[alg];
  if (keyEntry.alg && keyEntry.alg !== alg) return false;
  if (keyEntry.kty !== spec.kty) return false;
  if (spec.crv && keyEntry.crv !== spec.crv) return false;
  const data = Buffer.from(signingInput, 'ascii');
  if (spec.kty === 'OKP') return cryptoVerify(null, data, keyEntry.key, signature);
  if (spec.kty === 'EC')
    return cryptoVerify(
      spec.hash,
      data,
      { key: keyEntry.key, dsaEncoding: 'ieee-p1363' },
      signature,
    );
  if (spec.pss)
    return cryptoVerify(
      spec.hash,
      data,
      {
        key: keyEntry.key,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
      },
      signature,
    );
  return cryptoVerify(spec.hash, data, keyEntry.key, signature);
}

/** True when `signatureB64` verifies `signingInput` with `keyEntry` under an accepted `alg` (never none/HMAC). */
export function verifyJwsSignature(alg, keyEntry, signingInput, signatureB64) {
  if (typeof alg !== 'string' || !Object.hasOwn(ALGS, alg)) return false;
  try {
    return verifySignature(alg, keyEntry, signingInput, Buffer.from(signatureB64, 'base64url'));
  } catch {
    return false;
  }
}

/** Group claim value -> bare top-level group name (Keycloak's full-path mapper emits `/operators`). */
function groupName(g) {
  if (typeof g !== 'string') return '';
  return g.startsWith('/') ? g.slice(1) : g;
}

/**
 * Verifier over the configured realms. `config` is the parsed `cfg.oidc` (config.js parseOidcConfig):
 * { issuers: [{ binding, issuer, jwksUrl }], audience, audiences, groupRoles, mfaRequired, mfaAmr, mfaAcr }.
 * `verify(token)` returns the `human` principal or throws 401 (not a valid token for this API) / 403 (a valid
 * token that the operator model refuses: no group, no MFA, unverified e-mail) / 503 (keys unavailable).
 */
export class OidcVerifier {
  constructor({
    config,
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    cacheTtlMs,
    minRefreshMs,
  }) {
    if (!config || !Array.isArray(config.issuers) || !config.issuers.length)
      throw new Error('OidcVerifier needs at least one issuer');
    const audiences =
      Array.isArray(config.audiences) && config.audiences.length
        ? config.audiences.map(String)
        : config.audience
          ? [String(config.audience)]
          : [];
    if (!audiences.length) throw new Error('OidcVerifier needs an audience');
    for (const role of Object.values(config.groupRoles || {})) {
      if (!Object.hasOwn(HUMAN_ROLES, role)) throw new Error(`unknown human role ${role}`);
    }
    this.audiences = audiences;
    this.audience = audiences[0];
    this.groupRoles = { ...(config.groupRoles || {}) };
    this.mfaRequired = config.mfaRequired !== false;
    this.mfaAmr = [...(config.mfaAmr || [])];
    this.mfaAcr = [...(config.mfaAcr || [])];
    this.assistantClients = new Set(
      parseAssistantClients(config.assistantClients || [], 'OIDC_ASSISTANT_CLIENTS'),
    );
    this.codingAgentClients = parseCodingAgentClients(
      config.codingAgentClients || [],
      'CODING_AGENT_CLIENTS',
    );
    this.serviceAccountCallers = parseServiceAccountCallers(
      config.serviceAccountCallers || [],
      config.serviceAccountCallersSource || 'MENTION_ROUTER_QUEUE_CALLERS',
    );
    for (const entry of this.codingAgentClients) {
      if (this.assistantClients.has(entry.clientId)) {
        throw new Error(
          `client ${entry.clientId} cannot be in both OIDC_ASSISTANT_CLIENTS and CODING_AGENT_CLIENTS`,
        );
      }
    }
    this.now = now;
    this.realms = new Map();
    for (const r of config.issuers) {
      this.realms.set(r.issuer, {
        binding: r.binding,
        issuer: r.issuer,
        jwks: new JwksCache({
          url: r.jwksUrl,
          fetch: fetchImpl,
          now,
          ttlMs: cacheTtlMs,
          minRefreshMs,
        }),
      });
    }
  }

  get issuers() {
    return [...this.realms.keys()];
  }

  async verify(token, { door = null, allowSpokeUsers = false } = {}) {
    if (!looksLikeJwt(token)) throw unauthorized('malformed');
    const [h, p, s] = token.split('.');
    let header;
    let claims;
    try {
      header = decodeSegment(h);
      claims = decodeSegment(p);
    } catch {
      throw unauthorized('malformed');
    }
    if (typeof header.alg !== 'string' || !Object.hasOwn(ALGS, header.alg))
      throw unauthorized('algorithm not accepted');
    if (header.crit !== undefined) throw unauthorized('critical header not supported');
    // Issuer first: it selects the only key set that may verify the signature, and the binding.
    const realm = typeof claims.iss === 'string' ? this.realms.get(claims.iss) : undefined;
    if (!realm) throw unauthorized('issuer not accepted');
    if (typeof header.kid !== 'string' || !header.kid) throw unauthorized('kid missing');
    const key = await realm.jwks.get(header.kid);
    if (!key) throw unauthorized('unknown signing key');
    let valid = false;
    try {
      valid = verifySignature(header.alg, key, `${h}.${p}`, Buffer.from(s, 'base64url'));
    } catch {
      valid = false;
    }
    if (!valid) throw unauthorized('bad signature');
    const knownKind = accessKindFromClaims(claims);

    const t = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp))
      throw unauthorized('exp missing', knownKind);
    if (claims.exp <= t - CLOCK_SKEW_SECONDS) throw unauthorized('expired', knownKind);
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== 'number' || claims.nbf > t + CLOCK_SKEW_SECONDS)
    )
      throw unauthorized('not yet valid', knownKind);
    if (
      claims.iat !== undefined &&
      (typeof claims.iat !== 'number' || claims.iat > t + CLOCK_SKEW_SECONDS)
    )
      throw unauthorized('issued in the future', knownKind);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const matchedAudience =
      aud.find((a) => this.audiences.includes(a)) ||
      (realm.binding === 'hub' && door?.audience && aud.includes(door.audience)
        ? door.audience
        : null);
    if (!matchedAudience) throw unauthorized('audience not accepted', knownKind);
    if (claims.typ !== undefined && claims.typ !== 'Bearer')
      throw unauthorized('not an access token', knownKind);
    if (typeof claims.sub !== 'string' || !claims.sub) throw unauthorized('sub missing', knownKind);
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    const groups = Array.isArray(claims.groups) ? claims.groups.map(groupName) : [];
    const roles = new Set(
      groups.filter((g) => Object.hasOwn(this.groupRoles, g)).map((g) => this.groupRoles[g]),
    );
    // A client-credentials token is the service-account user. It is not a person:
    // no email, no OTP, no human scopes. Hub-admins membership is what the edge
    // already requires to exchange it. Mention routes still need the caller list.
    // AX2 (PRD hub-admin-assistant-kit 9.6): clients listed in OIDC_ASSISTANT_CLIENTS
    // map to kind `assistant`, role `hub-admin-assistant` (tier `poller`), never `hub-admin`.
    if (isServiceAccountClaims(claims)) {
      const clientId = serviceAccountClientId(claims);
      // Governed local CLI coding agents & independent auditor (#2328, #2285): mapped strictly
      // from explicit CODING_AGENT_CLIENTS allowlist on the hub realm — never require or receive hub-admin role.
      const agentClient =
        realm.binding === 'hub' && clientId
          ? lookupCodingAgentClient(this.codingAgentClients, clientId)
          : null;
      if (agentClient) {
        return {
          kind: agentClient.lane,
          lane: agentClient.lane,
          agentTool: agentClient.tool,
          branchPrefix: agentClient.branchPrefix,
          matchedAudience,
          audiences: aud.filter((a) => typeof a === 'string'),
          binding: 'hub',
          slug: null,
          role: roleForAgentLane(agentClient.lane),
          scopes: scopesForAgentLane(agentClient.lane),
          coreApproval: false,
          email: '',
          subject: claims.sub,
          client: clientId,
          issuer: realm.issuer,
          persona: '',
          expiresAt: new Date(claims.exp * 1000).toISOString(),
        };
      }
      if (!roles.has('hub-admin'))
        throw forbidden('service account is in no hub-admin group', knownKind);
      if (realm.binding !== 'hub')
        throw forbidden('service account is not a hub principal', knownKind);
      if (!clientId) throw forbidden('service account token has no client', knownKind);
      if (this.assistantClients.has(clientId)) {
        return {
          kind: 'assistant',
          tier: 'poller',
          matchedAudience,
          audiences: aud.filter((a) => typeof a === 'string'),
          binding: 'hub',
          slug: null,
          role: ASSISTANT_ROLE,
          scopes: [...ASSISTANT_POLLER_SCOPES],
          coreApproval: false,
          email: '',
          subject: claims.sub,
          client: clientId,
          issuer: realm.issuer,
          persona: '',
          expiresAt: new Date(claims.exp * 1000).toISOString(),
        };
      }
      return {
        kind: 'service-account',
        matchedAudience,
        audiences: aud.filter((a) => typeof a === 'string'),
        binding: 'hub',
        slug: null,
        role: '',
        scopes: serviceAccountScopesForClient(this.serviceAccountCallers, clientId),
        coreApproval: false,
        email: '',
        subject: claims.sub,
        client: clientId,
        issuer: realm.issuer,
        persona: '',
        expiresAt: new Date(claims.exp * 1000).toISOString(),
      };
    }
    if (!EMAIL_RE.test(email)) throw forbidden('human principal needs an email claim', knownKind);
    if (claims.email_verified === false)
      throw forbidden('human principal needs a verified email', knownKind);
    if (hasGroupOverage(claims)) {
      throw forbidden('human token has group overage; unresolved groups are refused', knownKind);
    }
    const rawGroups = [];
    for (const g of groups) {
      if (g && !rawGroups.includes(g)) rawGroups.push(g);
    }
    if (rawGroups.length > MAX_OIDC_GROUPS) {
      throw forbidden('human token has group overage; unresolved groups are refused', knownKind);
    }
    // spoke-admin is a human account (Keycloak group `spoke-admins`), not an agent and not a
    // HUMAN_ROLES entry. A tenant-realm token in that group may cancel that
    // tenant's publish requests, and (secret entry, 2026-10-09; SPOKE_ADMIN_SCOPES) enter values for that tenant's
    // integration credentials and tenant-- placeholders. Nothing else.
    // Last path segment, so `/spoke-admins` and `/spokes/<slug>/spoke-admins` both match.
    // A hub-realm token is never a spoke admin. A service account is never a person.
    const groupLastSegments = tokenGroupNames(claims.groups);
    const spokeAdmin =
      !roles.size &&
      realm.binding.startsWith('tenant:') &&
      groupLastSegments.includes(SPOKE_ADMIN_GROUP) &&
      !isServiceAccountClaims(claims);
    // spoke-user is admitted ONLY when the route explicitly opts in (`allowSpokeUsers: true`,
    // restricted to POST /api/tenants/:slug/turn-token). It never carries admin scopes or coreApproval.
    const spokeUser =
      allowSpokeUsers === true &&
      !roles.size &&
      !spokeAdmin &&
      realm.binding.startsWith('tenant:') &&
      groupLastSegments.includes(SPOKE_USER_GROUP) &&
      !isServiceAccountClaims(claims);
    if (!roles.size && !spokeAdmin && !spokeUser) {
      throw forbidden('human principal is in no hub-admin group', knownKind);
    }
    const role = spokeAdmin
      ? 'spoke-admin'
      : spokeUser
        ? 'spoke-user'
        : CORE_APPROVAL_ROLES.find((r) => roles.has(r)) || [...roles][0];

    let mfaVerified = null;
    if (this.mfaRequired) {
      const amr = Array.isArray(claims.amr) ? claims.amr.map(String) : [];
      const mfa =
        amr.some((m) => this.mfaAmr.includes(m)) ||
        (claims.acr !== undefined && this.mfaAcr.includes(String(claims.acr)));
      if (!mfa) throw forbidden('human principal needs multi-factor authentication', knownKind);
      mfaVerified = true;
    }

    const rawClient =
      typeof claims.azp === 'string'
        ? claims.azp
        : typeof claims.client_id === 'string'
          ? claims.client_id
          : '';
    const client = CLIENT_RE.test(rawClient) ? rawClient : 'unknown';
    const binding = realm.binding;
    const slug = binding === 'hub' ? null : binding.slice('tenant:'.length);
    const realmName = binding === 'hub' ? 'hub' : `client-${slug}`;
    const humanRoles = [];
    if (roles.has('hub-admin')) humanRoles.push(HUB_ADMIN_GROUP);
    if (binding.startsWith('tenant:') && groupLastSegments.includes(SPOKE_ADMIN_GROUP)) {
      humanRoles.push(SPOKE_ADMIN_GROUP);
    }
    if (binding.startsWith('tenant:') && groupLastSegments.includes(SPOKE_USER_GROUP)) {
      humanRoles.push(SPOKE_USER_GROUP);
    }
    const rawOid = typeof claims.entra_oid === 'string' ? claims.entra_oid : claims.oid;
    const rawTid = typeof claims.entra_tid === 'string' ? claims.entra_tid : claims.tid;
    const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const entraOid =
      typeof rawOid === 'string' && guidRe.test(rawOid.trim()) ? rawOid.trim().toLowerCase() : '';
    const entraTid =
      typeof rawTid === 'string' && guidRe.test(rawTid.trim()) ? rawTid.trim().toLowerCase() : '';
    return {
      kind: 'human',
      matchedAudience,
      audiences: aud.filter((a) => typeof a === 'string'),
      authorizedParty: typeof claims.azp === 'string' ? claims.azp : '',
      binding,
      slug,
      realm: realmName,
      role,
      roles: humanRoles,
      groups: rawGroups,
      scopes: spokeAdmin ? [...SPOKE_ADMIN_SCOPES] : spokeUser ? [] : scopesForHumanRole(role),
      coreApproval: spokeAdmin || spokeUser ? false : CORE_APPROVAL_ROLES.includes(role),
      email,
      subject: claims.sub,
      client,
      issuer: realm.issuer,
      persona: '',
      mfaVerified,
      ...(entraOid ? { entraOid } : {}),
      ...(entraTid ? { entraTid } : {}),
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  }
}
