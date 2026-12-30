/**
 * Tenant identity for mcp-pageforge.
 *
 * The governed gateway is the only network path to this pod (NetworkPolicy
 * mcp-pageforge-strict) and sets `X-Axle-Tenant` from the caller's token.
 * When a gateway public key is configured, this module verifies the Ed25519
 * `X-Axle-Tenant-Signature` (v1.<unix-ms>.<base64url sig> over
 * "<tenant>\n<request-id>\n<unix-ms>") and v2 when `X-Axle-Persona` is set
 * ("<tenant>\n<persona>\n<request-id>\n<unix-ms>").
 * Nothing else in the request can name a tenant or persona.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

export interface ResolvedIdentity {
  slug: string;
  persona: string | null;
  /** Gateway request id forwarded to Control API for audit correlation. */
  requestId: string | null;
}

export interface TenantHeaderOptions {
  /** PEM public key of the gateway signer. When set, unsigned or bad signatures are refused. */
  publicKeyPem?: string | null;
  maxAgeMs?: number;
  now?: () => number;
}

export class TenantHeader {
  private readonly key: KeyObject | null;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(opts: TenantHeaderOptions = {}) {
    this.key = opts.publicKeyPem ? createPublicKey(opts.publicKeyPem) : null;
    this.maxAgeMs = opts.maxAgeMs ?? 300_000;
    this.now = opts.now ?? (() => Date.now());
  }

  get verifying(): boolean {
    return this.key !== null;
  }

  /** Resolve tenant slug, optional persona, and request id from gateway headers, or null (401). */
  resolve(headers: Record<string, string | string[] | undefined>): ResolvedIdentity | null {
    const raw = headers['x-axle-tenant'];
    const slug = Array.isArray(raw) ? null : (raw ?? '').trim();
    if (!slug || !SLUG_RE.test(slug)) return null;

    const pRaw = headers['x-axle-persona'];
    if (Array.isArray(pRaw)) return null;
    const persona = (pRaw ?? '').trim() || null;
    if (persona && !PERSONA_RE.test(persona)) return null;

    const reqIdRaw = headers['x-axle-request-id'];
    if (Array.isArray(reqIdRaw)) return null;
    const requestId = (reqIdRaw ?? '').trim() || null;

    if (!this.key) {
      return { slug, persona, requestId };
    }

    const sigRaw = headers['x-axle-tenant-signature'];
    if (typeof sigRaw !== 'string' || typeof reqIdRaw !== 'string') return null;
    const parts = sigRaw.split('.');
    if (parts.length !== 3) return null;
    const [version, tsPart, sigPart] = parts;
    if (!version || !tsPart || !sigPart) return null;
    if (persona ? version !== 'v2' : version !== 'v1') return null;
    const ts = Number(tsPart);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs) return null;

    const msg = persona
      ? `${slug}\n${persona}\n${reqIdRaw}\n${tsPart}`
      : `${slug}\n${reqIdRaw}\n${tsPart}`;
    try {
      const ok = verify(
        null,
        Buffer.from(msg, 'utf8'),
        this.key,
        Buffer.from(sigPart, 'base64url'),
      );
      return ok ? { slug, persona, requestId } : null;
    } catch {
      return null;
    }
  }
}

/**
 * Extract only the signed gateway headers required by internal `mcp-drawio` so
 * `mcp-drawio`'s `TenantHeader` verifies the caller identically.
 */
export function extractDrawioAuthHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [
    'x-axle-tenant',
    'x-axle-persona',
    'x-axle-request-id',
    'x-axle-tenant-signature',
  ]) {
    const raw = headers[name];
    if (typeof raw === 'string' && raw.length > 0) {
      out[name] = raw;
    }
  }
  return out;
}
