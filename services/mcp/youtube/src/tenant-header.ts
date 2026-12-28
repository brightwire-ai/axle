/**
 * Tenant identity for an Axle MCP server package.
 *
 * The governed gateway is the only network path to this pod (NetworkPolicy
 * axle-ingress-mcp-servers) and it sets `X-Axle-Tenant` from the caller's
 * token. This module reads that header and, when a gateway public key is
 * configured, verifies the Ed25519 `X-Axle-Tenant-Signature` the gateway adds
 * (v1.<unix-ms>.<base64url sig> over "<tenant>\n<request-id>\n<unix-ms>").
 * Nothing else in the request can name a tenant.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantHeaderOptions {
  /** PEM public key of the gateway signer. When set, unsigned or bad signatures are refused. */
  publicKeyPem?: string | null;
  maxAgeMs?: number;
  now?: () => number;
}

export class TenantHeader {
  private key: KeyObject | null;
  private maxAgeMs: number;
  private now: () => number;

  constructor(opts: TenantHeaderOptions = {}) {
    this.key = opts.publicKeyPem ? createPublicKey(opts.publicKeyPem) : null;
    this.maxAgeMs = opts.maxAgeMs ?? 300_000;
    this.now = opts.now ?? (() => Date.now());
  }

  get verifying(): boolean {
    return this.key !== null;
  }

  /** Resolve the tenant slug from gateway headers, or null (caller gets 401). */
  resolve(headers: Record<string, string | string[] | undefined>): string | null {
    const raw = headers['x-axle-tenant'];
    const slug = Array.isArray(raw) ? null : (raw ?? '').trim();
    if (!slug || !SLUG_RE.test(slug)) return null;
    if (!this.key) return slug;
    const sigRaw = headers['x-axle-tenant-signature'];
    const reqRaw = headers['x-axle-request-id'];
    if (typeof sigRaw !== 'string' || typeof reqRaw !== 'string') return null;
    const parts = sigRaw.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return null;
    const ts = Number(parts[1]);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs) return null;
    try {
      const ok = verify(
        null,
        Buffer.from(`${slug}\n${reqRaw}\n${parts[1]}`, 'utf8'),
        this.key,
        // biome-ignore lint/style/noNonNullAssertion: copied with the gateway header check; parts.length === 3
        Buffer.from(parts[2]!, 'base64url'),
      );
      return ok ? slug : null;
    } catch {
      return null;
    }
  }
}
