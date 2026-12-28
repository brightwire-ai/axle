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
 * persona never travels unsigned.
 *
 * Human / actor attribution (`X-Axle-Human-Signature`):
 *   - h1 (legacy human-audience JWT, no persona allowed):
 *     "<tenant>\n<subject>\n<email>\n<request-id>\n<unix-ms>"
 *   - h2 (turn-token human or autonomous, allowed together with v2 persona):
 *     "<tenant>\n<actorKind>\n<subject>\n<email>\n<groupsCsv>\n<turnId>\n<request-id>\n<unix-ms>"
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

export interface HumanIdentity {
  subject: string;
  email: string;
  groups: string[];
  turnId: string | null;
}

export interface ResolvedIdentity {
  slug: string;
  persona: string | null;
  actorKind: 'human' | 'autonomous';
  /** Verified human identity from gateway h2 (or legacy h1). Null when autonomous. */
  human: HumanIdentity | null;
  /** True only for legacy direct human JWT calls (`h1`). False for `h2` turn-token calls and autonomous calls. */
  directHuman: boolean;
  requestId: string | null;
}

const HUMAN_SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const GROUP_RE = /^[A-Za-z0-9._:/@-](?:[A-Za-z0-9._:/@ -]{0,126}[A-Za-z0-9._:/@-])?$/;
const TURN_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const MAX_GROUPS = 64;

function headerOne(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return '';
  return raw.trim();
}

function parseGroups(
  raw: string | undefined,
): { ok: true; groups: string[]; csv: string } | { ok: false } {
  if (raw === undefined || raw === '') return { ok: true, groups: [], csv: '' };
  const items = raw.split(',');
  if (items.length > MAX_GROUPS) return { ok: false };
  const groups: string[] = [];
  for (const item of items) {
    if (!GROUP_RE.test(item)) return { ok: false };
    groups.push(item);
  }
  return { ok: true, groups, csv: raw };
}

export interface TenantHeaderOptions {
  /** PEM public key of the gateway signer. When set, unsigned or bad signatures are refused. */
  publicKeyPem?: string | null;
  maxAgeMs?: number;
  now?: () => number;
}

type ActorResolution =
  | {
      ok: true;
      actorKind: 'human' | 'autonomous';
      human: HumanIdentity | null;
      version: 'none' | 'h1' | 'h2';
    }
  | { ok: false };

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

  /** Resolve the tenant slug, optional persona, and actor/human identity from gateway headers, or null (caller gets 401). */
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

    const actor = this.resolveActor(headers, slug, persona, reqIdRaw ?? '');
    if (!actor.ok) return null;

    if (!this.key) {
      return {
        slug,
        persona,
        actorKind: actor.actorKind,
        human: actor.human,
        directHuman: actor.version === 'h1',
        requestId,
      };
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
      if (!ok) return null;
      return {
        slug,
        persona,
        actorKind: actor.actorKind,
        human: actor.human,
        directHuman: actor.version === 'h1',
        requestId,
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolve human/autonomous actor headers (`h1` or `h2`).
   * - Absent actor/human headers -> `{ ok: true, actorKind: 'autonomous', human: null }` (legacy v1/v2 compat).
   * - Legacy `h1` never combines with `persona`.
   * - `h2` supports BOTH `v2 persona + h2 human` and `v1/v2 + h2 autonomous`.
   * - Any present but malformed, tampered, or expired actor/human header fails closed (`{ ok: false }`).
   */
  private resolveActor(
    headers: Record<string, string | string[] | undefined>,
    slug: string,
    persona: string | null,
    requestId: string,
  ): ActorResolution {
    const rawActorKind = headers['x-axle-actor-kind'];
    const rawSubject = headers['x-axle-human-subject'];
    const rawEmail = headers['x-axle-human-email'];
    const rawGroups = headers['x-axle-human-groups'];
    const rawTurnId = headers['x-axle-turn-id'];
    const rawHumanTurnId = headers['x-axle-human-turn-id'];
    const rawSig = headers['x-axle-human-signature'];
    if (
      Array.isArray(rawActorKind) ||
      Array.isArray(rawSubject) ||
      Array.isArray(rawEmail) ||
      Array.isArray(rawGroups) ||
      Array.isArray(rawTurnId) ||
      Array.isArray(rawHumanTurnId) ||
      Array.isArray(rawSig)
    ) {
      return { ok: false };
    }

    const actorKind = headerOne(headers, 'x-axle-actor-kind');
    const subject = headerOne(headers, 'x-axle-human-subject');
    const emailRaw = headerOne(headers, 'x-axle-human-email');
    const groupsRaw = headerOne(headers, 'x-axle-human-groups');
    const turnIdRaw = headerOne(headers, 'x-axle-turn-id');
    const humanTurnIdRaw = headerOne(headers, 'x-axle-human-turn-id');
    const sigRaw = headerOne(headers, 'x-axle-human-signature');
    const hasActorSig =
      typeof headers['x-axle-actor-signature'] === 'string' &&
      headers['x-axle-actor-signature'].trim().length > 0;

    if (
      actorKind === undefined &&
      subject === undefined &&
      emailRaw === undefined &&
      groupsRaw === undefined &&
      humanTurnIdRaw === undefined &&
      sigRaw === undefined
    ) {
      return { ok: true, actorKind: 'autonomous', human: null, version: 'none' };
    }

    const h2TurnIdRaw = humanTurnIdRaw ?? turnIdRaw;

    if (!this.key) {
      // Unsigned test/dev mode: if x-axle-actor-kind is present, treat as h2 (persona allowed);
      // otherwise treat human headers as legacy h1 (reject persona + human as before).
      if (actorKind !== undefined) {
        if (actorKind === 'autonomous') {
          if (
            subject !== undefined ||
            emailRaw !== undefined ||
            groupsRaw !== undefined ||
            humanTurnIdRaw !== undefined ||
            (turnIdRaw !== undefined && !hasActorSig)
          ) {
            return { ok: false };
          }
          return { ok: true, actorKind: 'autonomous', human: null, version: 'h2' };
        }
        if (actorKind !== 'human') return { ok: false };
        const email = (emailRaw ?? '').toLowerCase();
        if (!subject || !HUMAN_SUBJECT_RE.test(subject) || !HUMAN_EMAIL_RE.test(email)) {
          return { ok: false };
        }
        const parsedGroups = parseGroups(groupsRaw);
        if (!parsedGroups.ok) return { ok: false };
        if (humanTurnIdRaw !== undefined && !TURN_ID_RE.test(humanTurnIdRaw)) {
          return { ok: false };
        }
        const turnId = h2TurnIdRaw || null;
        if (turnId !== null && !TURN_ID_RE.test(turnId)) return { ok: false };
        return {
          ok: true,
          actorKind: 'human',
          human: { subject, email, groups: parsedGroups.groups, turnId },
          version: 'h2',
        };
      }
      // Legacy h1 in unsigned mode
      if (persona) return { ok: false };
      if (groupsRaw !== undefined || humanTurnIdRaw !== undefined) return { ok: false };
      const email = (emailRaw ?? '').toLowerCase();
      if (!subject || !HUMAN_SUBJECT_RE.test(subject) || !HUMAN_EMAIL_RE.test(email)) {
        return { ok: false };
      }
      return {
        ok: true,
        actorKind: 'human',
        human: { subject, email, groups: [], turnId: null },
        version: 'h1',
      };
    }

    // Signed mode: any actor/human header requires a valid h1 or h2 signature.
    if (!sigRaw || !requestId) return { ok: false };
    const parts = sigRaw.split('.');
    if (parts.length !== 3) return { ok: false };
    const [version, tsPart, sigPart] = parts;
    if (!version || !tsPart || !sigPart) return { ok: false };
    const ts = Number(tsPart);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs) return { ok: false };

    if (version === 'h1') {
      if (persona) return { ok: false };
      if (actorKind !== undefined && actorKind !== 'human') return { ok: false };
      if (groupsRaw !== undefined || humanTurnIdRaw !== undefined) return { ok: false };
      const email = (emailRaw ?? '').toLowerCase();
      if (!subject || !HUMAN_SUBJECT_RE.test(subject) || !HUMAN_EMAIL_RE.test(email)) {
        return { ok: false };
      }
      try {
        const ok = verify(
          null,
          Buffer.from(`${slug}\n${subject}\n${email}\n${requestId}\n${tsPart}`, 'utf8'),
          this.key,
          Buffer.from(sigPart, 'base64url'),
        );
        if (!ok) return { ok: false };
      } catch {
        return { ok: false };
      }
      return {
        ok: true,
        actorKind: 'human',
        human: { subject, email, groups: [], turnId: null },
        version: 'h1',
      };
    }

    if (version === 'h2') {
      if (actorKind === 'autonomous') {
        if (
          subject !== undefined ||
          emailRaw !== undefined ||
          groupsRaw !== undefined ||
          humanTurnIdRaw !== undefined ||
          (turnIdRaw !== undefined && !hasActorSig)
        ) {
          return { ok: false };
        }
        try {
          const ok = verify(
            null,
            Buffer.from(`${slug}\nautonomous\n\n\n\n\n${requestId}\n${tsPart}`, 'utf8'),
            this.key,
            Buffer.from(sigPart, 'base64url'),
          );
          if (!ok) return { ok: false };
        } catch {
          return { ok: false };
        }
        return { ok: true, actorKind: 'autonomous', human: null, version: 'h2' };
      }

      if (actorKind === 'human') {
        const email = (emailRaw ?? '').toLowerCase();
        if (!subject || !HUMAN_SUBJECT_RE.test(subject) || !HUMAN_EMAIL_RE.test(email)) {
          return { ok: false };
        }
        const parsedGroups = parseGroups(groupsRaw);
        if (!parsedGroups.ok) return { ok: false };
        if (humanTurnIdRaw !== undefined && !TURN_ID_RE.test(humanTurnIdRaw)) {
          return { ok: false };
        }
        const turnId = h2TurnIdRaw ?? '';
        if (turnId !== '' && !TURN_ID_RE.test(turnId)) return { ok: false };
        const payload = `${slug}\nhuman\n${subject}\n${email}\n${parsedGroups.csv}\n${turnId}\n${requestId}\n${tsPart}`;
        try {
          const ok = verify(
            null,
            Buffer.from(payload, 'utf8'),
            this.key,
            Buffer.from(sigPart, 'base64url'),
          );
          if (!ok) return { ok: false };
        } catch {
          return { ok: false };
        }
        return {
          ok: true,
          actorKind: 'human',
          human: { subject, email, groups: parsedGroups.groups, turnId: turnId || null },
          version: 'h2',
        };
      }

      return { ok: false };
    }

    return { ok: false };
  }
}
