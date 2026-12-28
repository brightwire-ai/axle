/**
 * Tenant identity for an Axle MCP server package.
 *
 * The governed gateway is the only network path to this pod (NetworkPolicy
 * axle-ingress-mcp-servers) and it sets `X-Axle-Tenant` from the caller's
 * token. This module reads that header and, when a gateway public key is
 * configured, verifies the Ed25519 `X-Axle-Tenant-Signature` the gateway adds
 * (v1.<unix-ms>.<base64url sig> over "<tenant>\n<request-id>\n<unix-ms>", or v2 with a persona).
 * Nothing else in the request can name a tenant.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ACTOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUB_AGENT_ACTOR = 'hub-agent';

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

  /**
   * Resolve the tenant slug from gateway headers, or null (caller gets 401).
   *
   * Persona (plan C13): a per-persona client sends X-Axle-Persona, and the gateway then signs v2
   * over "<tenant>\n<persona>\n<request-id>\n<unix-ms>" (services/governed-gateway/src/signing.ts).
   * A persona header with a v1 signature, or a v2 signature without the header, is refused, as in
   * mcp-planka and mcp-gdrive. This server keys credentials by tenant only, so the persona is
   * verified and then not used.
   */
  resolve(headers: Record<string, string | string[] | undefined>): string | null {
    const raw = headers['x-axle-tenant'];
    const slug = Array.isArray(raw) ? null : (raw ?? '').trim();
    if (!slug || !SLUG_RE.test(slug)) return null;
    const pRaw = headers['x-axle-persona'];
    if (Array.isArray(pRaw)) return null;
    const persona = (pRaw ?? '').trim() || null;
    if (persona && !PERSONA_RE.test(persona)) return null;
    if (!this.key) return slug;
    const sigRaw = headers['x-axle-tenant-signature'];
    const reqRaw = headers['x-axle-request-id'];
    if (typeof sigRaw !== 'string' || typeof reqRaw !== 'string') return null;
    const parts = sigRaw.split('.');
    if (parts.length !== 3) return null;
    if (persona ? parts[0] !== 'v2' : parts[0] !== 'v1') return null;
    const ts = Number(parts[1]);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs) return null;
    const msg = persona
      ? `${slug}\n${persona}\n${reqRaw}\n${parts[1]}`
      : `${slug}\n${reqRaw}\n${parts[1]}`;
    try {
      const ok = verify(
        null,
        Buffer.from(msg, 'utf8'),
        this.key,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        Buffer.from(parts[2]!, 'base64url'),
      );
      return ok ? slug : null;
    } catch {
      return null;
    }
  }

  /**
   * Entra object id, or the exact hub-agent actor, from X-Axle-Actor. Unsigned headers
   * are trusted only when this server has no gateway public key (local tests). With a
   * key, the gateway's a1 signature over "<tenant>\n<actor>\n<request-id>\n<unix-ms>"
   * is required. A missing or bad actor is null, not a 401.
   */
  resolveActor(headers: Record<string, string | string[] | undefined>): string | null {
    const raw = headers['x-axle-actor'];
    const actor = (Array.isArray(raw) ? '' : (raw ?? '')).trim().toLowerCase();
    if (!actor || (actor !== HUB_AGENT_ACTOR && !ACTOR_RE.test(actor))) return null;
    if (!this.key) return actor;
    const sigRaw = headers['x-axle-actor-signature'];
    const reqRaw = headers['x-axle-request-id'];
    const tenantRaw = headers['x-axle-tenant'];
    if (typeof sigRaw !== 'string' || typeof reqRaw !== 'string' || typeof tenantRaw !== 'string')
      return null;
    const parts = sigRaw.split('.');
    if (parts.length !== 3 || parts[0] !== 'a1') return null;
    const ts = Number(parts[1]);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs) return null;
    try {
      const ok = verify(
        null,
        Buffer.from(`${tenantRaw}\n${actor}\n${reqRaw}\n${parts[1]}`, 'utf8'),
        this.key,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        Buffer.from(parts[2]!, 'base64url'),
      );
      return ok ? actor : null;
    } catch {
      return null;
    }
  }
}
