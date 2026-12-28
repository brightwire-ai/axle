/**
 * Tenant identity for an Axle MCP server package.
 *
 * The governed gateway is the only network path to this pod (NetworkPolicy
 * axle-ingress-mcp-servers) and it sets `X-Axle-Tenant` from the caller's
 * token. This module reads that header and, when a gateway public key is
 * configured, verifies the Ed25519 `X-Axle-Tenant-Signature` the gateway adds
 * (v1.<unix-ms>.<base64url sig> over "<tenant>\n<request-id>\n<unix-ms>").
 * Nothing else in the request can name a tenant.
 *
 * Persona (plan C13): the gateway may add `X-Axle-Persona` (a roster persona id it validated
 * against policy); then the signature is v2 over "<tenant>\n<persona>\n<request-id>\n<unix-ms>".
 * A persona header with a v1 signature, or a v2 signature without the header, is refused: a
 * persona never travels unsigned. Without a verifying key both headers are trusted as-is (the
 * NetworkPolicy is the only guard), exactly like the tenant header today.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

export interface ResolvedIdentity {
  slug: string;
  persona: string | null;
  /** Keycloak subject and email from a gateway h1 signature. Null on the tenant-key path. */
  human: { subject: string; email: string } | null;
}

const HUMAN_SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

function headerOne(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return '';
  return raw.trim();
}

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

  /** Resolve the tenant slug and optional persona from gateway headers, or null (caller gets 401). */
  resolve(headers: Record<string, string | string[] | undefined>): ResolvedIdentity | null {
    const raw = headers['x-axle-tenant'];
    const slug = Array.isArray(raw) ? null : (raw ?? '').trim();
    if (!slug || !SLUG_RE.test(slug)) return null;
    const pRaw = headers['x-axle-persona'];
    if (Array.isArray(pRaw)) return null;
    const persona = (pRaw ?? '').trim() || null;
    if (persona && !PERSONA_RE.test(persona)) return null;
    const human = this.humanOf(headers, slug);
    if (human === false) return null;
    if (human && persona) return null;
    if (!this.key) return { slug, persona, human };
    const sigRaw = headers['x-axle-tenant-signature'];
    const reqRaw = headers['x-axle-request-id'];
    if (typeof sigRaw !== 'string' || typeof reqRaw !== 'string') return null;
    const parts = sigRaw.split('.');
    if (parts.length !== 3) return null;
    const version = parts[0];
    if (persona ? version !== 'v2' : version !== 'v1') return null;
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
      if (!ok) return null;
      if (human && !this.humanSignatureOk(headers, slug, human, reqRaw)) return null;
      return { slug, persona, human };
    } catch {
      return null;
    }
  }

  /**
   * undefined headers -> null (tenant-key path). A present but bad human header
   * is false, and the caller refuses the request so it cannot fall through to
   * the hub tenant key.
   */
  private humanOf(
    headers: Record<string, string | string[] | undefined>,
    slug: string,
  ): { subject: string; email: string } | null | false {
    const subject = headerOne(headers, 'x-axle-human-subject');
    const emailRaw = headerOne(headers, 'x-axle-human-email');
    const signature = headerOne(headers, 'x-axle-human-signature');
    if (subject === undefined && emailRaw === undefined && signature === undefined) return null;
    const email = (emailRaw ?? '').toLowerCase();
    if (!subject || !HUMAN_SUBJECT_RE.test(subject) || !HUMAN_EMAIL_RE.test(email)) return false;
    if (!this.key) return { subject, email };
    return this.humanSignatureOk(
      headers,
      slug,
      { subject, email },
      headerOne(headers, 'x-axle-request-id') ?? '',
    )
      ? { subject, email }
      : false;
  }

  private humanSignatureOk(
    headers: Record<string, string | string[] | undefined>,
    slug: string,
    human: { subject: string; email: string },
    requestId: string,
  ): boolean {
    if (!this.key) return true;
    const sigRaw = headerOne(headers, 'x-axle-human-signature');
    if (!sigRaw || !requestId) return false;
    const parts = sigRaw.split('.');
    if (parts.length !== 3 || parts[0] !== 'h1') return false;
    const ts = Number(parts[1]);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs) return false;
    try {
      return verify(
        null,
        Buffer.from(`${slug}\n${human.subject}\n${human.email}\n${requestId}\n${parts[1]}`, 'utf8'),
        this.key,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        Buffer.from(parts[2]!, 'base64url'),
      );
    } catch {
      return false;
    }
  }
}
