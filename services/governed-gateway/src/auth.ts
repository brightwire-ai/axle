/**
 * Token -> tenant resolution. The tenant slug comes from the presented bearer
 * token only. Anything the caller says about its tenant (headers, path, body)
 * is ignored; the gateway overwrites X-Axle-Tenant upstream.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { type HumanActor, looksLikeJwt, type TenantJwtVerifier } from './jwt.js';
import type { TokensDocument } from './types.js';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

/** How a tenant was identified: legacy hashed token or a Control API JWT. */
export type AuthMode = 'hash' | 'jwt';
export type AuthResult =
  | {
      slug: string;
      mode: AuthMode;
      jti?: string;
      persona?: string;
      workspace?: import('./workspace.js').WorkspaceContext;
      human?: HumanActor;
    }
  | { slug: null; mode: AuthMode | null; reason: string };

export function sha256Hex(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class TenantAuthenticator {
  private entries: Array<{ slug: string; hash: Buffer }> = [];

  constructor(doc: TokensDocument = {}) {
    this.load(doc);
  }

  load(doc: TokensDocument): void {
    const entries: Array<{ slug: string; hash: Buffer }> = [];
    for (const [slug, v] of Object.entries(doc ?? {})) {
      if (!SLUG_RE.test(slug)) continue;
      const hashes = Array.isArray(v?.sha256) ? v.sha256 : v?.sha256 ? [v.sha256] : [];
      for (const h of hashes) {
        if (typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h)) {
          entries.push({ slug, hash: Buffer.from(h.toLowerCase(), 'hex') });
        }
      }
    }
    this.entries = entries;
  }

  get tenantCount(): number {
    return new Set(this.entries.map((e) => e.slug)).size;
  }

  /** Extract the bearer token from an Authorization header value. */
  static bearer(authorization: string | undefined): string | null {
    const h = (authorization ?? '').trim();
    if (!/^bearer\s+/i.test(h)) return null;
    const t = h.replace(/^bearer\s+/i, '').trim();
    return t.length >= 16 && t.length <= 4096 ? t : null;
  }

  /**
   * Resolve the tenant slug for a bearer token, or null. Compares the token's
   * sha256 against every stored hash in constant time per entry so timing does
   * not reveal which tenant (if any) matched.
   */
  resolve(authorization: string | undefined): string | null {
    const token = TenantAuthenticator.bearer(authorization);
    if (!token) return null;
    return this.resolveHash(token);
  }

  private resolveHash(token: string): string | null {
    const presented = Buffer.from(sha256Hex(token), 'hex');
    let match: string | null = null;
    for (const e of this.entries) {
      if (timingSafeEqual(presented, e.hash)) match = match ?? e.slug;
    }
    return match;
  }

  /**
   * Dual mode: a bearer shaped like a JWT is verified with the Control API's
   * public key; anything else is looked up in the hash map. A JWT is never
   * hashed and a hashed token is never parsed, so the two paths cannot be
   * confused. The result says which path identified the tenant.
   */
  resolveAny(
    authorization: string | undefined,
    jwt: TenantJwtVerifier | null,
    nowMs: number = Date.now(),
  ): AuthResult {
    const token = TenantAuthenticator.bearer(authorization);
    if (!token) return { slug: null, mode: null, reason: 'no-token' };
    if (looksLikeJwt(token)) {
      if (!jwt) return { slug: null, mode: 'jwt', reason: 'jwt-disabled' };
      const v = jwt.verify(token, nowMs);
      if (v.ok)
        return {
          slug: v.slug,
          mode: 'jwt',
          jti: v.jti,
          ...(v.persona ? { persona: v.persona } : {}),
          ...(v.workspace ? { workspace: v.workspace } : {}),
          ...(v.human ? { human: v.human } : {}),
        };
      return { slug: null, mode: 'jwt', reason: v.reason };
    }
    const slug = this.resolveHash(token);
    return slug ? { slug, mode: 'hash' } : { slug: null, mode: 'hash', reason: 'unknown-token' };
  }
}
