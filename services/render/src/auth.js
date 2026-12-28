// Caller identity (fleet-rendering PRD N2). Every render carries a short EdDSA (Ed25519) JWT minted by the Control
// API with the tenant JWT key: iss axle-control-api, aud axle-render, sub tenant:<slug>, and a caller class.
//
//   agent   an agent or operator render the Control API authorised and audited (POST /api/tenants/:slug/render/*);
//           lifetime at most RENDER_AGENT_TOKEN_MAX_SECONDS (default 600 s)
//   module  a module pod's per-tenant credential (Akaunting, PRD phase P4); lifetime at most
//           RENDER_MODULE_TOKEN_MAX_DAYS (default 90 days)
//
// The tenant of a render is the token's slug and nothing else: a body naming another tenant is refused (403
// tenant_mismatch), so a leaked credential renders only as the tenant it was minted for. This service holds the
// public half only (a ConfigMap; no secret is mounted in the render namespace). The governed gateway refuses this
// audience, and this service refuses every other audience, so a token is never usable on the other side.

import { createPublicKey, verify } from 'node:crypto';
import { RenderError } from './errors.js';

export const RENDER_JWT_ISSUER = 'axle-control-api';
export const RENDER_JWT_AUDIENCE = 'axle-render';
export const CALLERS = Object.freeze(['agent', 'module']);
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const ACTOR_RE = /^[\x20-\x7e]{1,200}$/;
const PEM_RE = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g;

const unauthorized = (reason) =>
  new RenderError(401, 'unauthorized', `render token refused: ${reason}`);

/** Ed25519 public keys from PEM text (one or more SPKI blocks: the current key and, during rotation, the next). */
export function loadPublicKeys(pemText) {
  const blocks = String(pemText || '').match(PEM_RE) || [];
  if (!blocks.length) throw new Error('no PEM public key found');
  return blocks.map((pem) => {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('render JWT keys must be Ed25519');
    return key;
  });
}

function decodePart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export class RenderAuth {
  constructor({
    keys,
    now = Date.now,
    agentMaxSeconds = 600,
    moduleMaxSeconds = 90 * 86_400,
    skewSeconds = 60,
  } = {}) {
    if (!Array.isArray(keys) || !keys.length)
      throw new Error('RenderAuth needs at least one public key');
    this.keys = keys;
    this.now = now;
    this.maxSeconds = { agent: agentMaxSeconds, module: moduleMaxSeconds };
    this.skewSeconds = skewSeconds;
  }

  /** @returns {{ slug: string, caller: 'agent'|'module', actor: string, jti: string, exp: number }} */
  verify(token) {
    if (typeof token !== 'string' || token.length > 4096)
      throw unauthorized('missing bearer token');
    const parts = token.split('.');
    if (parts.length !== 3) throw unauthorized('malformed');
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!header || header.alg !== 'EdDSA' || !claims || typeof claims !== 'object')
      throw unauthorized('malformed');
    const signature = Buffer.from(parts[2], 'base64url');
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (!this.keys.some((key) => verify(null, signed, key, signature)))
      throw unauthorized('bad signature');
    if (claims.iss !== RENDER_JWT_ISSUER) throw unauthorized('issuer');
    if (claims.aud !== RENDER_JWT_AUDIENCE) throw unauthorized('audience');
    if (!CALLERS.includes(claims.caller)) throw unauthorized('caller class');
    if (
      typeof claims.slug !== 'string' ||
      !SLUG_RE.test(claims.slug) ||
      claims.sub !== `tenant:${claims.slug}`
    )
      throw unauthorized('subject');
    const t = Math.floor(this.now() / 1000);
    for (const k of ['iat', 'exp'])
      if (!Number.isInteger(claims[k])) throw unauthorized(`${k} missing`);
    if (claims.exp <= t - this.skewSeconds) throw unauthorized('expired');
    if (Number.isInteger(claims.nbf) && claims.nbf > t + this.skewSeconds)
      throw unauthorized('not yet valid');
    if (claims.iat > t + this.skewSeconds) throw unauthorized('issued in the future');
    if (claims.exp - claims.iat > this.maxSeconds[claims.caller])
      throw unauthorized(`lifetime exceeds the ${claims.caller} maximum`);
    const actor =
      typeof claims.actor === 'string' && ACTOR_RE.test(claims.actor)
        ? claims.actor
        : `${claims.caller}:${claims.slug}`;
    return {
      slug: claims.slug,
      caller: claims.caller,
      actor,
      jti: typeof claims.jti === 'string' ? claims.jti.slice(0, 64) : '',
      exp: claims.exp,
    };
  }
}

/** The body's tenant must be the token's tenant. Absent is refused too: a caller always says whom it renders for. */
export function assertTenant(identity, bodyTenant) {
  if (typeof bodyTenant !== 'string' || !bodyTenant)
    throw new RenderError(400, 'invalid_request', 'tenant is required');
  if (bodyTenant !== identity.slug)
    throw new RenderError(403, 'tenant_mismatch', 'the render token is not scoped to this tenant');
}

export function bearer(header) {
  const value = String(header || '');
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}
