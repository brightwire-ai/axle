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
import { HUB_AGENT_SCOPE_OFF, type HubAgentScope, parseFetchGrants } from './hub-agent.js';
import { parsePrivateOffice } from './private-office.js';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ACTOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUB_AGENT_ACTOR = 'hub-agent';
const AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;
const HUMAN_SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const GROUP_RE = /^[A-Za-z0-9._:/@-](?:[A-Za-z0-9._:/@ -]{0,126}[A-Za-z0-9._:/@-])?$/;
const TURN_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const MAX_GROUPS = 64;

export interface HumanIdentity {
  subject: string;
  email: string;
  groups: string[];
  turnId: string | null;
}

export interface ResolvedSharePointIdentity {
  slug: string;
  persona: string | null;
  actorKind: 'human' | 'autonomous';
  /** Verified human identity from gateway h2 (or legacy h1). Strictly orthogonal to Entra turn.actor (a1-a4). */
  human: HumanIdentity | null;
  requestId: string | null;
}

/**
 * A runtime specialist's per-turn passthrough (axle PRD website-module P10, D12), as the governed
 * gateway signed it (a3): the specialist id, how the turn got the person, the turn id and the
 * source message id. Absent on every other actor.
 */
export interface SpecialistPassthrough {
  specialist: string;
  via: 'channel' | 'delegated';
  turn: string;
  sourceMessage: string;
}

export interface TenantHeaderOptions {
  /** PEM public key of the gateway signer. When set, unsigned or bad signatures are refused. */
  publicKeyPem?: string | null;
  maxAgeMs?: number;
  now?: () => number;
}

type HumanActorResolution =
  | {
      ok: true;
      actorKind: 'human' | 'autonomous';
      human: HumanIdentity | null;
      version: 'none' | 'h1' | 'h2';
    }
  | { ok: false };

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
   * Resolve the tenant slug, optional persona, and optional h1/h2 actor identity from gateway
   * headers, or null (caller gets 401).
   *
   * Strictly additive alongside Entra turn actor (`a1`/`a2`/`a3`/`a4` via `resolveTurn`):
   * - Absent actor/human headers -> `{ actorKind: 'autonomous', human: null }` (v1/v2 compat).
   * - Forged, malformed, or expired `h1`/`h2` headers fail closed (`null` -> 401).
   * - For `h2`, turnId reads `x-axle-human-turn-id ?? x-axle-turn-id` so simultaneous Teams `a3`
   *   passthrough (which binds `x-axle-turn-id`) and `h2` (which can emit `x-axle-human-turn-id`)
   *   both verify cleanly.
   */
  resolveIdentity(
    headers: Record<string, string | string[] | undefined>,
  ): ResolvedSharePointIdentity | null {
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

    const actor = this.resolveHumanActor(headers, slug, persona, reqIdRaw ?? '');
    if (!actor.ok) return null;

    if (!this.key) {
      return {
        slug,
        persona,
        actorKind: actor.actorKind,
        human: actor.human,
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
        requestId,
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolve the tenant slug from gateway headers, or null (caller gets 401).
   * Delegates to `resolveIdentity` so forged `h1`/`h2` headers also fail closed.
   */
  resolve(headers: Record<string, string | string[] | undefined>): string | null {
    return this.resolveIdentity(headers)?.slug ?? null;
  }

  private resolveHumanActor(
    headers: Record<string, string | string[] | undefined>,
    slug: string,
    persona: string | null,
    requestId: string,
  ): HumanActorResolution {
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
      if (actorKind !== undefined) {
        if (actorKind === 'autonomous') {
          // Allow x-axle-turn-id on autonomous only when x-axle-actor-signature (Teams a3
          // passthrough) is also present; still reject x-axle-human-turn-id and human headers.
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
        // Allow x-axle-turn-id on autonomous only when x-axle-actor-signature (Teams a3
        // passthrough) is also present; still reject x-axle-human-turn-id and x-axle-human-* headers.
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

  /**
   * Entra object id, or the exact hub-agent actor, from X-Axle-Actor. Unsigned headers
   * are trusted only when this server has no gateway public key (local tests). With a
   * key, the gateway's a1 signature over "<tenant>\n<actor>\n<request-id>\n<unix-ms>"
   * is required. A missing or bad actor is null, not a 401.
   */
  resolveActor(headers: Record<string, string | string[] | undefined>): string | null {
    return this.resolveTurn(headers).actor;
  }

  /**
   * Actor plus the hub-agent fetch scope. a1 signs the actor only, so a fetch grant
   * beside it is ignored. a2 signs "<tenant>\n<actor>\n<request-id>\n<unix-ms>\n<audit>\n<fetch>".
   * a4 additionally signs the private Office capability after the fetch field.
   * Older versions never grant Office authority.
   * A grant that does not parse fails closed (fetchMalformed) and is not a download allow.
   */
  resolveTurn(headers: Record<string, string | string[] | undefined>): {
    actor: string | null;
    hubAgent: HubAgentScope;
    passthrough?: SpecialistPassthrough;
  } {
    const raw = headers['x-axle-actor'];
    const actor = (Array.isArray(raw) ? '' : (raw ?? '')).trim().toLowerCase();
    if (!actor || (actor !== HUB_AGENT_ACTOR && !ACTOR_RE.test(actor)))
      return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
    const passthrough = passthroughFromHeaders(headers);
    if (!this.key) {
      if (passthrough && actor !== HUB_AGENT_ACTOR)
        return { actor, hubAgent: HUB_AGENT_SCOPE_OFF, passthrough };
      return {
        actor,
        hubAgent: actor === HUB_AGENT_ACTOR ? scopeFromHeaders(headers) : HUB_AGENT_SCOPE_OFF,
      };
    }
    const sigRaw = headers['x-axle-actor-signature'];
    const reqRaw = headers['x-axle-request-id'];
    const tenantRaw = headers['x-axle-tenant'];
    if (typeof sigRaw !== 'string' || typeof reqRaw !== 'string' || typeof tenantRaw !== 'string')
      return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
    const parts = sigRaw.split('.');
    if (
      parts.length !== 3 ||
      (parts[0] !== 'a1' && parts[0] !== 'a2' && parts[0] !== 'a3' && parts[0] !== 'a4')
    )
      return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
    const ts = Number(parts[1]);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.maxAgeMs)
      return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
    if (parts[0] === 'a3') {
      // A specialist passthrough is a Teams user only, with every binding field signed.
      if (actor === HUB_AGENT_ACTOR || !passthrough)
        return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
      const p = passthrough;
      const payload = `${tenantRaw}\n${actor}\n${reqRaw}\n${parts[1]}\n${p.specialist}\n${p.via}\n${p.turn}\n${p.sourceMessage}`;
      try {
        if (
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          !verify(null, Buffer.from(payload, 'utf8'), this.key, Buffer.from(parts[2]!, 'base64url'))
        )
          return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
      } catch {
        return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
      }
      return { actor, hubAgent: HUB_AGENT_SCOPE_OFF, passthrough: p };
    }
    const audit = headerString(headers['x-axle-hub-agent-audit']);
    const fetchGrant = headerString(headers['x-axle-hub-agent-fetch']);
    const officeRaw = headerString(headers['x-axle-private-office']);
    const payload =
      parts[0] === 'a4'
        ? `${tenantRaw}\n${actor}\n${reqRaw}\n${parts[1]}\n${audit}\n${fetchGrant}\n${officeRaw}`
        : parts[0] === 'a2'
          ? `${tenantRaw}\n${actor}\n${reqRaw}\n${parts[1]}\n${audit}\n${fetchGrant}`
          : `${tenantRaw}\n${actor}\n${reqRaw}\n${parts[1]}`;
    try {
      const ok = verify(
        null,
        Buffer.from(payload, 'utf8'),
        this.key,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        Buffer.from(parts[2]!, 'base64url'),
      );
      if (!ok) return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
    } catch {
      return { actor: null, hubAgent: HUB_AGENT_SCOPE_OFF };
    }
    if (actor !== HUB_AGENT_ACTOR || (parts[0] !== 'a2' && parts[0] !== 'a4'))
      return { actor, hubAgent: HUB_AGENT_SCOPE_OFF };
    const office = parts[0] === 'a4' ? parsePrivateOffice(officeRaw, tenantRaw, this.now()) : null;
    return {
      actor,
      hubAgent: { ...scopeFromValues(audit, fetchGrant), ...(office ? { office } : {}) },
    };
  }
}

function passthroughFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): SpecialistPassthrough | undefined {
  const specialist = headerString(headers['x-axle-actor-specialist']).trim();
  const via = headerString(headers['x-axle-actor-via']).trim();
  const turn = headerString(headers['x-axle-turn-id']).trim();
  const sourceMessage = headerString(headers['x-axle-source-message']).trim();
  if (
    !PERSONA_RE.test(specialist) ||
    (via !== 'channel' && via !== 'delegated') ||
    !TURN_ID_RE.test(turn) ||
    !TURN_ID_RE.test(sourceMessage)
  )
    return undefined;
  return { specialist, via, turn, sourceMessage };
}

function headerString(raw: string | string[] | undefined): string {
  return typeof raw === 'string' ? raw : '';
}

function scopeFromHeaders(headers: Record<string, string | string[] | undefined>): HubAgentScope {
  const office = parsePrivateOffice(
    headers['x-axle-private-office'],
    headerString(headers['x-axle-tenant']),
  );
  return {
    ...scopeFromValues(
      headerString(headers['x-axle-hub-agent-audit']),
      headerString(headers['x-axle-hub-agent-fetch']),
    ),
    ...(office ? { office } : {}),
  };
}

function scopeFromValues(auditRaw: string, fetchRaw: string): HubAgentScope {
  const audit = AUDIT_RE.test(auditRaw.trim()) ? auditRaw.trim() : '';
  if (!fetchRaw) return { audit, grants: [], fetchMalformed: false };
  const grants = parseFetchGrants(fetchRaw);
  if (!grants) return { audit, grants: [], fetchMalformed: true };
  return { audit, grants, fetchMalformed: false };
}
