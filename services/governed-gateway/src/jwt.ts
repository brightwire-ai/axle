/**
 * Tenant JWT verification (dual-mode auth, upgrade path in README). The Control
 * API mints EdDSA (Ed25519) tokens: iss axle-control-api, aud
 * axle-governed-gateway, sub tenant:<slug>, slug, exp <= 1h. The gateway holds
 * only the public key (Secret governed-gateway-tenant-jwt-public-key, ESO <-
 * platform--control-api--TENANT_JWT_PUBLIC_KEY). Several keys may be present
 * (rotation): the token verifies against any of them.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import { SLUG_RE } from './auth.js';
import { PERSONA_RE } from './policy.js';
import { validWorkspaceContext, type WorkspaceContext } from './workspace.js';

export const TENANT_JWT_ISSUER = 'axle-control-api';
export const TENANT_JWT_AUDIENCE = 'axle-governed-gateway';
/** Per-persona MCP gateway token (RS31). Dedicated audience so older gateways fail closed. */
export const TENANT_PERSONA_JWT_AUDIENCE = 'axle-governed-gateway-persona';
export const TENANT_PERSONA_JWT_MAX_TTL_SECONDS = 1800;
export const WORKSPACE_JWT_AUDIENCE = 'axle-workspace-gateway';
/** Control API mintHuman. A token with this audience carries the hub admin and must not be treated as the hub tenant key. */
export const HUMAN_PLANKA_JWT_AUDIENCE = 'axle-governed-gateway-human';
/** Control API mintTurnToken (`axle.actor.v1`). Carried in `X-Axle-Turn-Token`, never as Bearer tenant auth. */
export const TURN_TOKEN_AUDIENCE = 'axle.actor.v1';
export const TURN_TOKEN_MAX_TTL_SECONDS = 1800;
export const TURN_TOKEN_MAX_GROUPS = 64;

export const BUILTIN_AXLE_ROLES = ['hub-admins', 'spoke-admins', 'spoke-users'] as const;
export type BuiltinAxleRole = (typeof BUILTIN_AXLE_ROLES)[number];

export const TURN_VIA_VALUES = ['pulse', 'openwebui', 'mattermost', 'teams', 'delegated'] as const;
export type TurnVia = (typeof TURN_VIA_VALUES)[number];

export const GROUP_RE = /^[A-Za-z0-9._:/@-](?:[A-Za-z0-9._:/@ -]{0,126}[A-Za-z0-9._:/@-])?$/;
export const REALM_RE = /^[a-z][a-z0-9-]{1,62}$/;
export const TURN_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;

export type HumanActor = { subject: string; email: string };

export interface VerifiedTurnToken {
  jti: string;
  iat: number;
  exp: number;
  tenant: string;
  realm: string;
  persona: string;
  human: {
    subject: string;
    email: string;
    idp?: 'keycloak' | 'entra';
    entraOid?: string;
    entraTid?: string;
  };
  groups: string[];
  roles: BuiltinAxleRole[];
  turnId: string;
  msgId: string;
  via: TurnVia;
}

export type TurnTokenResult =
  | { ok: true; token: VerifiedTurnToken }
  | { ok: false; reason: string };

export type JwtResult =
  | {
      ok: true;
      slug: string;
      jti: string;
      exp: number;
      persona?: string;
      workspace?: WorkspaceContext;
      human?: HumanActor;
    }
  | { ok: false; reason: string };

const HUMAN_SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const BUILTIN_ROLE_SET = new Set<string>(BUILTIN_AXLE_ROLES);
const TURN_VIA_SET = new Set<string>(TURN_VIA_VALUES);

function humanOf(payload: Record<string, unknown>): HumanActor | null {
  if (!Object.hasOwn(payload, 'human')) return null;
  const human = payload.human;
  if (!human || typeof human !== 'object' || Array.isArray(human)) return null;
  const subject =
    typeof (human as { sub?: unknown }).sub === 'string' ? (human as { sub: string }).sub : '';
  const email =
    typeof (human as { email?: unknown }).email === 'string'
      ? (human as { email: string }).email
      : '';
  if (
    !HUMAN_SUBJECT_RE.test(subject) ||
    !HUMAN_EMAIL_RE.test(email) ||
    email !== email.toLowerCase()
  )
    return null;
  return { subject, email };
}

const JWT_SHAPE = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{43,}$/;

/** True when the bearer looks like a compact JWS (three base64url parts). */
export function looksLikeJwt(token: string): boolean {
  return JWT_SHAPE.test(token);
}

export class TenantJwtVerifier {
  private keys: KeyObject[] = [];

  constructor(pems: string[] = []) {
    this.load(pems);
  }

  load(pems: string[]): void {
    const keys: KeyObject[] = [];
    for (const pem of pems) {
      const k = createPublicKey(pem);
      if (k.asymmetricKeyType !== 'ed25519')
        throw new Error('tenant JWT public key must be Ed25519');
      keys.push(k);
    }
    this.keys = keys;
  }

  get keyCount(): number {
    return this.keys.length;
  }

  verify(token: string, nowMs: number = Date.now()): JwtResult {
    if (!this.keys.length) return { ok: false, reason: 'jwt-no-keys' };
    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'jwt-malformed' };
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, reason: 'jwt-malformed' };
    }
    if (
      !header ||
      typeof header !== 'object' ||
      Array.isArray(header) ||
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload)
    )
      return { ok: false, reason: 'jwt-malformed' };
    if (header.alg !== 'EdDSA') return { ok: false, reason: 'jwt-alg' };
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const sig = Buffer.from(parts[2]!, 'base64url');
    let valid = false;
    for (const k of this.keys) {
      try {
        if (verify(null, signed, k, sig)) valid = true;
      } catch {
        /* key mismatch */
      }
    }
    if (!valid) return { ok: false, reason: 'jwt-signature' };
    const now = Math.floor(nowMs / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now)
      return { ok: false, reason: 'jwt-expired' };
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60)
      return { ok: false, reason: 'jwt-not-yet-valid' };
    if (payload.iss !== TENANT_JWT_ISSUER) return { ok: false, reason: 'jwt-issuer' };

    const slug = typeof payload.slug === 'string' ? payload.slug : '';
    const personaAudience = payload.aud === TENANT_PERSONA_JWT_AUDIENCE;
    if (personaAudience) {
      if (Object.hasOwn(payload, 'workspace') || Object.hasOwn(payload, 'human'))
        return { ok: false, reason: 'jwt-persona' };
      const persona = typeof payload.persona === 'string' ? payload.persona : '';
      if (!PERSONA_RE.test(persona)) return { ok: false, reason: 'jwt-persona' };
      if (!SLUG_RE.test(slug) || payload.sub !== `tenant:${slug}:persona:${persona}`)
        return { ok: false, reason: 'jwt-subject' };
      if (
        !Number.isInteger(payload.iat) ||
        !Number.isInteger(payload.exp) ||
        typeof payload.iat !== 'number' ||
        payload.iat > now + 30 ||
        payload.exp - payload.iat > TENANT_PERSONA_JWT_MAX_TTL_SECONDS ||
        payload.exp <= payload.iat ||
        typeof payload.jti !== 'string' ||
        !payload.jti
      )
        return { ok: false, reason: 'jwt-persona' };
      return { ok: true, slug, persona, jti: payload.jti, exp: payload.exp };
    }
    if (Object.hasOwn(payload, 'persona')) return { ok: false, reason: 'jwt-persona' };

    const humanAudience = payload.aud === HUMAN_PLANKA_JWT_AUDIENCE;
    const human = humanOf(payload);
    if (humanAudience) {
      if (!human || Object.hasOwn(payload, 'workspace')) return { ok: false, reason: 'jwt-human' };
    } else if (human) {
      return { ok: false, reason: 'jwt-human' };
    } else if (
      payload.aud !==
      (Object.hasOwn(payload, 'workspace') ? WORKSPACE_JWT_AUDIENCE : TENANT_JWT_AUDIENCE)
    ) {
      return { ok: false, reason: 'jwt-audience' };
    }
    if (!SLUG_RE.test(slug) || payload.sub !== `tenant:${slug}`)
      return { ok: false, reason: 'jwt-subject' };
    if (humanAudience && human) {
      if (
        !Number.isInteger(payload.iat) ||
        !Number.isInteger(payload.exp) ||
        typeof payload.iat !== 'number' ||
        payload.iat > now ||
        payload.exp - payload.iat > 900 ||
        payload.exp <= payload.iat ||
        typeof payload.jti !== 'string' ||
        !payload.jti
      )
        return { ok: false, reason: 'jwt-human' };
      return { ok: true, slug, jti: payload.jti, exp: payload.exp, human };
    }
    if (Object.hasOwn(payload, 'workspace')) {
      if (!validWorkspaceContext(payload.workspace))
        return { ok: false, reason: 'jwt-workspace-context' };
      if (
        !Number.isInteger(payload.iat) ||
        !Number.isInteger(payload.exp) ||
        typeof payload.iat !== 'number' ||
        payload.iat > now ||
        payload.exp - payload.iat > 300 ||
        payload.exp <= payload.iat ||
        typeof payload.jti !== 'string' ||
        !payload.jti
      )
        return { ok: false, reason: 'jwt-workspace-lifetime' };
      return { ok: true, slug, jti: payload.jti, exp: payload.exp, workspace: payload.workspace };
    }
    return {
      ok: true,
      slug,
      jti: typeof payload.jti === 'string' ? payload.jti : '',
      exp: payload.exp,
    };
  }

  /**
   * Verify an `axle.actor.v1` end-user turn token (`X-Axle-Turn-Token`) signed by the Control API
   * Ed25519 key. Fails closed on every malformed, expired, over-TTL, or invalid claim.
   */
  verifyTurnToken(token: string, nowMs: number = Date.now()): TurnTokenResult {
    if (!this.keys.length) return { ok: false, reason: 'no-keys' };
    if (typeof token !== 'string' || !token || token.length > 8192)
      return { ok: false, reason: 'malformed' };
    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed' };
    const [headPart, bodyPart, sigPart] = parts;
    if (!headPart || !bodyPart || !sigPart) return { ok: false, reason: 'malformed' };
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(headPart, 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(bodyPart, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (
      !header ||
      typeof header !== 'object' ||
      Array.isArray(header) ||
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload)
    )
      return { ok: false, reason: 'malformed' };
    if (header.alg !== 'EdDSA') return { ok: false, reason: 'alg' };
    const signed = Buffer.from(`${headPart}.${bodyPart}`);
    const sig = Buffer.from(sigPart, 'base64url');
    let valid = false;
    for (const k of this.keys) {
      try {
        if (verify(null, signed, k, sig)) valid = true;
      } catch {
        /* key mismatch */
      }
    }
    if (!valid) return { ok: false, reason: 'signature' };

    const now = Math.floor(nowMs / 1000);
    if (typeof payload.exp !== 'number' || !Number.isInteger(payload.exp) || payload.exp <= now)
      return { ok: false, reason: 'expired' };
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60)
      return { ok: false, reason: 'not-yet-valid' };
    if (typeof payload.iat !== 'number' || !Number.isInteger(payload.iat) || payload.iat > now + 30)
      return { ok: false, reason: 'iat' };
    if (payload.exp <= payload.iat || payload.exp - payload.iat > TURN_TOKEN_MAX_TTL_SECONDS)
      return { ok: false, reason: 'lifetime' };

    if (payload.iss !== TENANT_JWT_ISSUER) return { ok: false, reason: 'issuer' };
    if (payload.aud !== TURN_TOKEN_AUDIENCE) return { ok: false, reason: 'audience' };
    if (payload.ver !== TURN_TOKEN_AUDIENCE) return { ok: false, reason: 'version' };
    if (typeof payload.jti !== 'string' || !payload.jti || payload.jti.length > 128)
      return { ok: false, reason: 'jti' };
    if (payload.actorKind !== undefined && payload.actorKind !== 'human')
      return { ok: false, reason: 'actor-kind' };

    const baseHuman = humanOf(payload);
    if (!baseHuman) return { ok: false, reason: 'human' };
    if (payload.sub !== undefined && payload.sub !== baseHuman.subject)
      return { ok: false, reason: 'subject' };
    const rawHuman = payload.human as Record<string, unknown>;
    const human: VerifiedTurnToken['human'] = {
      subject: baseHuman.subject,
      email: baseHuman.email,
    };
    if (rawHuman.idp !== undefined) {
      if (rawHuman.idp !== 'keycloak' && rawHuman.idp !== 'entra')
        return { ok: false, reason: 'human' };
      human.idp = rawHuman.idp;
    }
    if (rawHuman.entraOid !== undefined) {
      if (typeof rawHuman.entraOid !== 'string' || !HUMAN_SUBJECT_RE.test(rawHuman.entraOid))
        return { ok: false, reason: 'human' };
      human.entraOid = rawHuman.entraOid;
    }
    if (rawHuman.entraTid !== undefined) {
      if (typeof rawHuman.entraTid !== 'string' || !HUMAN_SUBJECT_RE.test(rawHuman.entraTid))
        return { ok: false, reason: 'human' };
      human.entraTid = rawHuman.entraTid;
    }

    if (!Array.isArray(payload.groups) || payload.groups.length > TURN_TOKEN_MAX_GROUPS)
      return { ok: false, reason: 'groups' };
    const groupSet = new Set<string>();
    for (const g of payload.groups) {
      if (typeof g !== 'string' || !GROUP_RE.test(g)) return { ok: false, reason: 'groups' };
      groupSet.add(g);
    }

    if (!Array.isArray(payload.roles) || payload.roles.length > 8)
      return { ok: false, reason: 'roles' };
    const roleSet = new Set<BuiltinAxleRole>();
    for (const r of payload.roles) {
      if (typeof r !== 'string' || !BUILTIN_ROLE_SET.has(r)) return { ok: false, reason: 'roles' };
      roleSet.add(r as BuiltinAxleRole);
    }

    if (typeof payload.turnId !== 'string' || !TURN_ID_RE.test(payload.turnId))
      return { ok: false, reason: 'turn-id' };
    if (typeof payload.msgId !== 'string' || !TURN_ID_RE.test(payload.msgId))
      return { ok: false, reason: 'msg-id' };
    if (typeof payload.via !== 'string' || !TURN_VIA_SET.has(payload.via))
      return { ok: false, reason: 'via' };

    if (typeof payload.tenant !== 'string' || !SLUG_RE.test(payload.tenant))
      return { ok: false, reason: 'tenant' };
    if (typeof payload.realm !== 'string' || !REALM_RE.test(payload.realm))
      return { ok: false, reason: 'realm' };
    if (typeof payload.persona !== 'string' || !PERSONA_RE.test(payload.persona))
      return { ok: false, reason: 'persona' };

    return {
      ok: true,
      token: {
        jti: payload.jti,
        iat: payload.iat,
        exp: payload.exp,
        tenant: payload.tenant,
        realm: payload.realm,
        persona: payload.persona,
        human,
        groups: [...groupSet],
        roles: [...roleSet],
        turnId: payload.turnId,
        msgId: payload.msgId,
        via: payload.via as TurnVia,
      },
    };
  }
}
