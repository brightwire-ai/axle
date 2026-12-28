// Tenant JWTs for the governed MCP gateway (governed-gateway README "upgrade
// path"). EdDSA (Ed25519) signed with a dedicated key (Secret Manager
// platform--control-api--TENANT_JWT_SIGNING_KEY); the gateway verifies with
// the public half. Short-lived (1h default), minted for the tenant's own slug
// only, returned to the caller once and never stored.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import {
  ASSISTANT_CLIENT_RE,
  ASSISTANT_ROW_ID_RE,
  assistantSessionAudience,
} from './assistant-session-contract.js';
import { PERSONA_RE } from './auth.js';
import { validateWorkspaceContext } from './workspace.js';

export const TENANT_JWT_ISSUER = 'axle-control-api';
export const TENANT_JWT_AUDIENCE = 'axle-governed-gateway';
/** Per-persona MCP gateway token (RS31). Dedicated audience so older gateways fail closed instead of ignoring persona. */
export const TENANT_PERSONA_JWT_AUDIENCE = 'axle-governed-gateway-persona';
export const TENANT_PERSONA_JWT_MAX_TTL_SECONDS = 1800;
export const WORKSPACE_JWT_AUDIENCE = 'axle-workspace-gateway';
export const RENDER_JWT_AUDIENCE = 'axle-render';
/** Hub-admin Planka writes. An older gateway rejects this audience, so the call cannot fall through to the hub tenant key. */
export const HUMAN_PLANKA_JWT_AUDIENCE = 'axle-governed-gateway-human';
/** End-user per-turn identity token (Phase 3B, axle.actor.v1). */
export const TURN_TOKEN_AUDIENCE = 'axle.actor.v1';
export const TURN_TOKEN_VERSION = 'axle.actor.v1';
export const TURN_TOKEN_DEFAULT_TTL_SECONDS = 900;
export const TURN_TOKEN_MAX_TTL_SECONDS = 1800;
export const TURN_TOKEN_MAX_GROUPS = 64;
export const TURN_TOKEN_VIA = Object.freeze([
  'pulse',
  'openwebui',
  'mattermost',
  'teams',
  'delegated',
]);
export const TURN_TOKEN_ROLES = Object.freeze(['hub-admins', 'spoke-admins', 'spoke-users']);
export const TURN_TOKEN_IDPS = Object.freeze(['keycloak', 'entra']);

const HUMAN_SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const TURN_TENANT_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const TURN_REALM_RE = /^(hub|client-[a-z][a-z0-9-]{1,30}[a-z0-9])$/;
const TURN_PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const TURN_GROUP_RE = /^[A-Za-z0-9._:/@-](?:[A-Za-z0-9._:/@ -]{0,126}[A-Za-z0-9._:/@-])?$/;
export const TURN_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function humanPlankaClaim(human) {
  const subject = String(human?.subject || human?.sub || '').trim();
  const email = String(human?.email || '')
    .trim()
    .toLowerCase();
  if (!HUMAN_SUBJECT_RE.test(subject) || !HUMAN_EMAIL_RE.test(email)) {
    throw new Error('human Planka token needs a Keycloak subject and email');
  }
  return { sub: subject, email };
}

function validateTurnHuman(human) {
  if (!human || typeof human !== 'object' || Array.isArray(human)) {
    throw new Error('turn token requires a human identity object');
  }
  const sub = String(human.sub || human.subject || '').trim();
  if (!HUMAN_SUBJECT_RE.test(sub)) {
    throw new Error('turn token requires a valid human subject');
  }
  const email = String(human.email || '')
    .trim()
    .toLowerCase();
  if (!HUMAN_EMAIL_RE.test(email)) {
    throw new Error('turn token requires a valid human email');
  }
  const idp = String(human.idp || '')
    .trim()
    .toLowerCase();
  if (!TURN_TOKEN_IDPS.includes(idp)) {
    throw new Error(`turn token human.idp must be one of ${TURN_TOKEN_IDPS.join(', ')}`);
  }
  const out = { sub, email, idp };
  if (human.entraOid !== undefined && human.entraOid !== null && human.entraOid !== '') {
    const entraOid = String(human.entraOid).trim().toLowerCase();
    if (!UUID_RE.test(entraOid)) throw new Error('turn token human.entraOid must be a UUID');
    out.entraOid = entraOid;
  }
  if (human.entraTid !== undefined && human.entraTid !== null && human.entraTid !== '') {
    const entraTid = String(human.entraTid).trim().toLowerCase();
    if (!UUID_RE.test(entraTid)) throw new Error('turn token human.entraTid must be a UUID');
    out.entraTid = entraTid;
  }
  return out;
}

function validateTurnGroups(groups) {
  if (groups === undefined || groups === null) return [];
  if (!Array.isArray(groups)) throw new Error('turn token groups must be an array');
  const out = [];
  for (const raw of groups) {
    if (typeof raw !== 'string') throw new Error('turn token group must be a string');
    const clean = raw.startsWith('/') ? raw.slice(1) : raw;
    if (!TURN_GROUP_RE.test(clean)) {
      throw new Error('turn token group has invalid format');
    }
    if (!out.includes(clean)) out.push(clean);
    if (out.length > TURN_TOKEN_MAX_GROUPS) {
      throw new Error(`turn token exceeds maximum of ${TURN_TOKEN_MAX_GROUPS} groups`);
    }
  }
  return out;
}

function validateTurnRoles(roles) {
  if (roles === undefined || roles === null) return [];
  if (!Array.isArray(roles)) throw new Error('turn token roles must be an array');
  const out = [];
  for (const raw of roles) {
    if (typeof raw !== 'string' || !TURN_TOKEN_ROLES.includes(raw)) {
      throw new Error(`turn token role must be one of ${TURN_TOKEN_ROLES.join(', ')}`);
    }
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

const b64url = (s) => Buffer.from(s).toString('base64url');

export class TenantJwtSigner {
  constructor({ privateKeyPem, ttlSeconds = 3600, now = Date.now }) {
    this.key = createPrivateKey(privateKeyPem);
    if (this.key.asymmetricKeyType !== 'ed25519')
      throw new Error('tenant JWT signing key must be Ed25519');
    this.publicKey = createPublicKey(this.key);
    this.publicKeyPem = this.publicKey.export({ type: 'spki', format: 'pem' });
    const rawJwk = this.publicKey.export({ format: 'jwk' });
    this.kid = createHash('sha256')
      .update(`${rawJwk.kty}:${rawJwk.crv}:${rawJwk.x}`, 'utf8')
      .digest('base64url')
      .slice(0, 16);
    this._publicJwk = Object.freeze({
      kty: 'OKP',
      crv: 'Ed25519',
      x: rawJwk.x,
      use: 'sig',
      alg: 'EdDSA',
      kid: this.kid,
    });
    this.ttlSeconds = ttlSeconds;
    this.now = now;
  }

  /** Public Ed25519 JWK for JWKS publishing (mcp-axle offline verification of row tokens). */
  publicJwk() {
    return { ...this._publicJwk };
  }

  /** ttlSeconds may shorten (never lengthen) the configured lifetime; minimum 60 s. */
  mintWorkspace(slug, context) {
    const workspace = validateWorkspaceContext(context);
    return this.mint(slug, Math.min(300, this.ttlSeconds), workspace);
  }

  mint(slug, ttlSeconds = this.ttlSeconds, workspace = undefined) {
    if (workspace !== undefined) workspace = validateWorkspaceContext(workspace);
    return this.#sign(slug, ttlSeconds, {
      workspace,
      audience: workspace ? WORKSPACE_JWT_AUDIENCE : TENANT_JWT_AUDIENCE,
      cap: workspace ? 300 : this.ttlSeconds,
    });
  }

  /**
   * Short-lived per-persona Ed25519 JWT (RS31): binds `sub: tenant:<slug>:persona:<persona>`
   * and `persona` under the dedicated `axle-governed-gateway-persona` audience.
   * Lifetime is capped at `min(1800, this.ttlSeconds)`.
   */
  mintPersona(slug, persona, ttlSeconds = TENANT_PERSONA_JWT_MAX_TTL_SECONDS) {
    if (typeof persona !== 'string' || !PERSONA_RE.test(persona)) {
      throw new Error('persona token requires a valid persona id');
    }
    const minted = this.#sign(slug, ttlSeconds, {
      audience: TENANT_PERSONA_JWT_AUDIENCE,
      sub: `tenant:${slug}:persona:${persona}`,
      cap: Math.min(TENANT_PERSONA_JWT_MAX_TTL_SECONDS, this.ttlSeconds),
      extra: { persona },
    });
    return { ...minted, persona };
  }

  /**
   * Short-lived hub token whose only extra claim is the OIDC subject and email.
   * Audience is HUMAN_PLANKA_JWT_AUDIENCE so a gateway that does not understand
   * per-person Planka writes rejects it instead of calling mcp-planka as the
   * hub tenant.
   */
  mintHuman(slug, human, ttlSeconds = 900) {
    const claim = humanPlankaClaim(human);
    return this.#sign(slug, ttlSeconds, {
      audience: HUMAN_PLANKA_JWT_AUDIENCE,
      human: claim,
      cap: 900,
    });
  }

  /**
   * Hub render service token (fleet-rendering PRD, services/render): audience axle-render, so neither it nor a
   * gateway token is accepted by the other. `caller` is the class (agent | module); `actor` the audit actor.
   * Minted per call, at most 5 minutes.
   */
  mintRender(slug, { caller = 'agent', actor = '', ttlSeconds = 120 } = {}) {
    if (!['agent', 'module'].includes(caller))
      throw new Error('render token caller must be agent or module');
    return this.#sign(slug, ttlSeconds, {
      audience: RENDER_JWT_AUDIENCE,
      cap: 300,
      extra: { caller, actor: String(actor).slice(0, 200) },
    });
  }

  /**
   * Row-scoped restricted assistant session JWT (AX2, PRD hub-admin-assistant-kit 9.6).
   * Audience is `mcp-axle:<hubId>`, subject is `assistant:<client>`, tier is `restricted`.
   * Expiry is clamped to `maxExpiresAtMs` (the claim's expiry) and at most `ttlSeconds`.
   */
  mintAssistantRow({
    client,
    hubId = 'hub',
    rowId,
    threadId = null,
    cardId = null,
    responder = null,
    ttlSeconds = 900,
    maxExpiresAtMs = null,
  } = {}) {
    const cleanClient = String(client || '').trim();
    if (!ASSISTANT_CLIENT_RE.test(cleanClient)) {
      throw new Error('assistant row token requires a valid client id');
    }
    const cleanRow = String(rowId || '').trim();
    if (!ASSISTANT_ROW_ID_RE.test(cleanRow)) {
      throw new Error('assistant row token requires a valid row id');
    }
    const audience = assistantSessionAudience(hubId);
    const nowMs = this.now();
    const iat = Math.floor(nowMs / 1000);
    const requestedTtl = Math.min(
      this.ttlSeconds,
      Math.max(1, Math.floor(Number(ttlSeconds) || 900)),
    );
    let exp = iat + requestedTtl;
    if (Number.isFinite(maxExpiresAtMs)) {
      const maxExp = Math.floor(maxExpiresAtMs / 1000);
      if (maxExp <= iat) {
        throw new Error('claim expiry has already passed');
      }
      exp = Math.min(exp, maxExp);
    }
    const jti = randomUUID();
    const claims = {
      iss: TENANT_JWT_ISSUER,
      aud: audience,
      sub: `assistant:${cleanClient}`,
      client: cleanClient,
      tier: 'restricted',
      row: cleanRow,
      thread: threadId ? String(threadId) : null,
      card: cardId ? String(cardId) : null,
      ...(responder ? { responder: String(responder) } : {}),
      iat,
      nbf: iat - 30,
      exp,
      jti,
    };
    const header = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: this.kid }));
    const payload = b64url(JSON.stringify(claims));
    const sig = sign(null, Buffer.from(`${header}.${payload}`), this.key).toString('base64url');
    return {
      token: `${header}.${payload}.${sig}`,
      jti,
      audience,
      claims,
      expiresAt: new Date(exp * 1000).toISOString(),
      issuedAt: new Date(iat * 1000).toISOString(),
    };
  }

  /**
   * End-user per-turn identity token (`axle.actor.v1`, Phase 3B, D4/Q1).
   * Signed with the Control API's Ed25519 key; raw OAuth tokens never enter spoke pods.
   * Default 900 s (15 min), hard ceiling 1800 s (30 min).
   */
  mintTurnToken({
    tenant,
    realm,
    persona,
    human,
    groups = [],
    roles = [],
    turnId,
    msgId,
    via,
    ttlSeconds = TURN_TOKEN_DEFAULT_TTL_SECONDS,
  } = {}) {
    const cleanTenant = String(tenant || '')
      .trim()
      .toLowerCase();
    if (!TURN_TENANT_RE.test(cleanTenant)) {
      throw new Error('turn token requires a valid tenant slug');
    }
    const cleanRealm = String(realm || '').trim();
    if (!TURN_REALM_RE.test(cleanRealm)) {
      throw new Error('turn token requires a valid realm (hub or client-<slug>)');
    }
    const cleanPersona = String(persona || '')
      .trim()
      .toLowerCase();
    if (!TURN_PERSONA_RE.test(cleanPersona)) {
      throw new Error('turn token requires a valid persona');
    }
    const humanClaim = validateTurnHuman(human);
    const cleanGroups = validateTurnGroups(groups);
    const cleanRoles = validateTurnRoles(roles);
    const cleanTurnId = String(turnId || '').trim();
    if (!TURN_ID_RE.test(cleanTurnId)) {
      throw new Error('turn token requires a valid turnId');
    }
    const cleanMsgId = String(msgId || '').trim();
    if (!TURN_ID_RE.test(cleanMsgId)) {
      throw new Error('turn token requires a valid msgId');
    }
    const cleanVia = String(via || '')
      .trim()
      .toLowerCase();
    if (!TURN_TOKEN_VIA.includes(cleanVia)) {
      throw new Error(`turn token via must be one of ${TURN_TOKEN_VIA.join(', ')}`);
    }
    let rawTtl = TURN_TOKEN_DEFAULT_TTL_SECONDS;
    if (ttlSeconds !== undefined && ttlSeconds !== null) {
      if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        throw new Error('turn token ttlSeconds must be a positive number');
      }
      rawTtl = ttlSeconds;
    }
    const ttl = Math.min(
      TURN_TOKEN_MAX_TTL_SECONDS,
      this.ttlSeconds,
      Math.max(60, Math.floor(rawTtl)),
    );
    const iat = Math.floor(this.now() / 1000);
    const exp = iat + ttl;
    const jti = randomUUID();
    const claims = {
      iss: TENANT_JWT_ISSUER,
      aud: TURN_TOKEN_AUDIENCE,
      ver: TURN_TOKEN_VERSION,
      sub: humanClaim.sub,
      tenant: cleanTenant,
      realm: cleanRealm,
      persona: cleanPersona,
      actorKind: 'human',
      human: humanClaim,
      groups: cleanGroups,
      roles: cleanRoles,
      turnId: cleanTurnId,
      msgId: cleanMsgId,
      via: cleanVia,
      iat,
      nbf: iat - 30,
      exp,
      jti,
    };
    const header = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: this.kid }));
    const payload = b64url(JSON.stringify(claims));
    const sig = sign(null, Buffer.from(`${header}.${payload}`), this.key).toString('base64url');
    return {
      token: `${header}.${payload}.${sig}`,
      jti,
      claims,
      expiresAt: new Date(exp * 1000).toISOString(),
      issuedAt: new Date(iat * 1000).toISOString(),
    };
  }

  #sign(slug, ttlSeconds, { workspace, audience, human, cap, extra, sub = `tenant:${slug}` }) {
    const ttl = Math.min(cap, this.ttlSeconds, Math.max(60, Number(ttlSeconds) || cap));
    const iat = Math.floor(this.now() / 1000);
    const exp = iat + ttl;
    const jti = randomUUID();
    const header = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: this.kid }));
    const payload = b64url(
      JSON.stringify({
        iss: TENANT_JWT_ISSUER,
        aud: audience,
        sub,
        slug,
        iat,
        nbf: iat - 30,
        exp,
        jti,
        ...(workspace ? { workspace } : {}),
        ...(human ? { human } : {}),
        ...(extra || {}),
      }),
    );
    const sig = sign(null, Buffer.from(`${header}.${payload}`), this.key).toString('base64url');
    return {
      token: `${header}.${payload}.${sig}`,
      jti,
      expiresAt: new Date(exp * 1000).toISOString(),
      issuedAt: new Date(iat * 1000).toISOString(),
    };
  }
}

/** Test/diagnostic helper mirroring the gateway's verification. */
export function verifyTenantJwt(token, publicKeyPem, now = Date.now) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  if (header.alg !== 'EdDSA') return { ok: false, reason: 'alg' };
  const ok = verify(
    null,
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey(publicKeyPem),
    Buffer.from(parts[2], 'base64url'),
  );
  if (!ok) return { ok: false, reason: 'signature' };
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  const t = Math.floor(now() / 1000);
  if (payload.exp <= t) return { ok: false, reason: 'expired' };
  if (payload.iss !== TENANT_JWT_ISSUER || payload.aud !== TENANT_JWT_AUDIENCE)
    return { ok: false, reason: 'issuer' };
  return { ok: true, slug: payload.slug, jti: payload.jti };
}

/** Test/diagnostic helper verifying an axle.actor.v1 turn token. */
export function verifyTurnToken(token, publicKeyPem, now = Date.now) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (header.alg !== 'EdDSA') return { ok: false, reason: 'alg' };
  const ok = verify(
    null,
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey(publicKeyPem),
    Buffer.from(parts[2], 'base64url'),
  );
  if (!ok) return { ok: false, reason: 'signature' };
  const t = Math.floor(now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= t) return { ok: false, reason: 'expired' };
  if (
    payload.iss !== TENANT_JWT_ISSUER ||
    payload.aud !== TURN_TOKEN_AUDIENCE ||
    payload.ver !== TURN_TOKEN_VERSION
  ) {
    return { ok: false, reason: 'issuer' };
  }
  if (typeof payload.iat !== 'number' || payload.exp - payload.iat > TURN_TOKEN_MAX_TTL_SECONDS) {
    return { ok: false, reason: 'ttl' };
  }
  return { ok: true, claims: payload };
}
