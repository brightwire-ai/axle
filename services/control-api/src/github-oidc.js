// GitHub Actions OIDC tokens for the release intake (plan unit A7; ADR-008 (3) §34-37): the publish job of a
// workflow requests an ID token (`id-token: write`, audience RELEASES_GITHUB_AUDIENCE) and posts the release
// manifest with it to POST /api/releases/intake. No shared secret, no GitHub App on the sending side.
//
// Verified offline against GitHub's published keys (JwksCache from oidc.js: cached, refreshed on an unknown kid,
// a failed refresh keeps the last good set):
//   alg       RS256 only (GitHub signs with RSA); never none/HMAC
//   issuer    exactly https://token.actions.githubusercontent.com
//   audience  `aud` (string or array) contains the configured audience
//   expiry    `exp` required and in the future; `nbf` / `iat` not in the future (30 s skew)
// The claims that decide what the token may record (`repository`, `ref`, `job_workflow_ref`, `run_id`, `sha`) are
// checked by Releases.authorizeWorkflow against configuration, never taken on trust.

import { HttpError } from './http.js';
import { CLOCK_SKEW_SECONDS, JwksCache, looksLikeJwt, verifyJwsSignature } from './oidc.js';

export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';
export const GITHUB_ACTIONS_JWKS_URL = `${GITHUB_ACTIONS_ISSUER}/.well-known/jwks`;
export const DEFAULT_RELEASES_AUDIENCE = 'axle-releases';

const unauthorized = (reason) => new HttpError(401, `invalid workflow token: ${reason}`);

function decodeSegment(seg) {
  const v = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
  return v;
}

/** The unverified `iss` of a compact JWT, or '' (routing only: which verifier gets the token). */
export function unverifiedIssuer(token) {
  if (!looksLikeJwt(token)) return '';
  try {
    const iss = decodeSegment(token.split('.')[1]).iss;
    return typeof iss === 'string' ? iss : '';
  } catch {
    return '';
  }
}

export class GithubActionsVerifier {
  constructor({
    audience = DEFAULT_RELEASES_AUDIENCE,
    jwksUrl = GITHUB_ACTIONS_JWKS_URL,
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    cacheTtlMs,
    minRefreshMs,
  } = {}) {
    if (!audience) throw new Error('GithubActionsVerifier needs an audience');
    this.audience = String(audience);
    this.now = now;
    this.jwks = new JwksCache({
      url: jwksUrl,
      fetch: fetchImpl,
      now,
      ttlMs: cacheTtlMs,
      minRefreshMs,
    });
  }

  /** Verified claims of a GitHub Actions ID token, or 401 (503 when GitHub's keys were never fetched). */
  async verify(token) {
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
    if (header.alg !== 'RS256') throw unauthorized('algorithm');
    if (claims.iss !== GITHUB_ACTIONS_ISSUER) throw unauthorized('issuer');
    if (typeof header.kid !== 'string' || !header.kid) throw unauthorized('kid');
    const key = await this.jwks.get(header.kid);
    if (!key) throw unauthorized('unknown key');
    if (!verifyJwsSignature(header.alg, key, `${h}.${p}`, s)) throw unauthorized('signature');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.audience)) throw unauthorized('audience');
    const t = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp <= t - CLOCK_SKEW_SECONDS)
      throw unauthorized('expired');
    if (typeof claims.nbf === 'number' && claims.nbf > t + CLOCK_SKEW_SECONDS)
      throw unauthorized('not yet valid');
    if (typeof claims.iat === 'number' && claims.iat > t + CLOCK_SKEW_SECONDS)
      throw unauthorized('issued in the future');
    return claims;
  }
}
