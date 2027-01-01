/**
 * Opt-in per-person Meet transcript scoping for mcp-gdrive.
 *
 * Default `personScope` is off: Meet tools keep the organizer-allowlist reach.
 * `enforce` returns only transcripts whose organizer or attendee list contains
 * the verified human actor. Drive file tools are unchanged. An allowlisted
 * ingest/service identity keeps tenant-wide Meet access. A persona turn with no
 * verified human actor is refused.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

export type PersonScopeMode = 'off' | 'enforce';

export type PersonScopePolicy = {
  personScope?: PersonScopeMode;
  personScopeServiceIdentities?: string[];
};

export type CallerIdentity = {
  persona: string | null;
  actor: string | null;
  humanEmail: string | null;
  humanSubject: string | null;
  actorKind: 'human' | 'autonomous' | null;
};

export type PersonScopeDecision =
  | { kind: 'off' }
  | { kind: 'service' }
  | { kind: 'human'; email: string; subject: string | null }
  | { kind: 'refuse'; error: string };

const HUMAN_SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ACTOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUB_AGENT_ACTOR = 'hub-agent';
const IDENTITY_RE = /^[a-z0-9][a-z0-9._:@+-]{0,199}$/;

export const PERSON_SCOPE_KEYS = ['personScope', 'personScopeServiceIdentities'] as const;

export const NO_CALLER: CallerIdentity = {
  persona: null,
  actor: null,
  humanEmail: null,
  humanSubject: null,
  actorKind: null,
};

export const MISSING_ACTOR =
  'personScope is enforce and this turn has no verified human actor; refusing without returning transcript content';

export const DENIED_TRANSCRIPT =
  "This transcript is outside this person's meeting scope; no transcript content was returned";

function headerOne(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return '';
  return raw.trim();
}

export function parsePersonScopeMode(v: unknown): PersonScopeMode | undefined {
  if (v === undefined) return undefined;
  if (v !== 'off' && v !== 'enforce') throw new Error('personScope must be off or enforce');
  return v;
}

export function parseServiceIdentities(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error('personScopeServiceIdentities must be a list of strings');
  }
  const out: string[] = [];
  for (const raw of v as string[]) {
    const s = raw.trim().toLowerCase();
    if (!s) continue;
    if (!IDENTITY_RE.test(s) && !HUMAN_EMAIL_RE.test(s)) {
      throw new Error(
        `personScopeServiceIdentities entry ${JSON.stringify(raw)} is not a persona, actor, or mailbox address`,
      );
    }
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function verifySig(key: KeyObject, payload: string, sigPart: string): boolean {
  try {
    return verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(sigPart, 'base64url'));
  } catch {
    return false;
  }
}

export function resolveCaller(
  headers: Record<string, string | string[] | undefined>,
  opts: { publicKeyPem?: string | null; maxAgeMs?: number; now?: () => number } = {},
): CallerIdentity {
  const key = opts.publicKeyPem ? createPublicKey(opts.publicKeyPem) : null;
  const maxAgeMs = opts.maxAgeMs ?? 300_000;
  const now = opts.now ?? (() => Date.now());
  const tenant = headerOne(headers, 'x-axle-tenant') ?? '';
  const requestId = headerOne(headers, 'x-axle-request-id') ?? '';
  const personaRaw = headerOne(headers, 'x-axle-persona');
  const persona = personaRaw && PERSONA_RE.test(personaRaw) ? personaRaw : null;

  let actor: string | null = null;
  const actorRaw = (headerOne(headers, 'x-axle-actor') ?? '').toLowerCase();
  if (actorRaw && (actorRaw === HUB_AGENT_ACTOR || ACTOR_RE.test(actorRaw))) {
    if (!key) actor = actorRaw;
    else {
      const sigRaw = headerOne(headers, 'x-axle-actor-signature');
      if (sigRaw && requestId && tenant) {
        const parts = sigRaw.split('.');
        if (parts.length === 3 && parts[0] === 'a1') {
          const ts = Number(parts[1]);
          if (Number.isFinite(ts) && Math.abs(now() - ts) <= maxAgeMs) {
            if (
              verifySig(key, `${tenant}\n${actorRaw}\n${requestId}\n${parts[1]}`, parts[2] ?? '')
            ) {
              actor = actorRaw;
            }
          }
        }
      }
    }
  }

  let humanEmail: string | null = null;
  let humanSubject: string | null = null;
  let actorKind: CallerIdentity['actorKind'] = null;
  const kind = headerOne(headers, 'x-axle-actor-kind');
  const subject = headerOne(headers, 'x-axle-human-subject');
  const emailRaw = (headerOne(headers, 'x-axle-human-email') ?? '').toLowerCase();
  const groupsRaw = headerOne(headers, 'x-axle-human-groups');
  const turnId =
    headerOne(headers, 'x-axle-human-turn-id') ?? headerOne(headers, 'x-axle-turn-id') ?? '';
  const sigRaw = headerOne(headers, 'x-axle-human-signature');

  if (kind === 'autonomous') actorKind = 'autonomous';
  if (kind === 'human' || (!kind && subject && emailRaw)) {
    const emailOk = HUMAN_EMAIL_RE.test(emailRaw) && !!subject && HUMAN_SUBJECT_RE.test(subject);
    if (emailOk) {
      if (!key) {
        humanEmail = emailRaw;
        humanSubject = subject ?? null;
        actorKind = 'human';
      } else if (sigRaw && requestId && tenant) {
        const parts = sigRaw.split('.');
        if (parts.length === 3) {
          const ts = Number(parts[1]);
          if (Number.isFinite(ts) && Math.abs(now() - ts) <= maxAgeMs) {
            const version = parts[0];
            const sig = parts[2] ?? '';
            let payload = '';
            if (version === 'h1' && !persona) {
              payload = `${tenant}\n${subject}\n${emailRaw}\n${requestId}\n${parts[1]}`;
            } else if (version === 'h2' && (kind === 'human' || kind === undefined)) {
              const csv = groupsRaw ?? '';
              payload = `${tenant}\nhuman\n${subject}\n${emailRaw}\n${csv}\n${turnId}\n${requestId}\n${parts[1]}`;
            }
            if (payload && verifySig(key, payload, sig)) {
              humanEmail = emailRaw;
              humanSubject = subject ?? null;
              actorKind = 'human';
            }
          }
        }
      }
    }
  }

  return { persona, actor, humanEmail, humanSubject, actorKind };
}

function identityMatches(caller: CallerIdentity, allow: string[]): boolean {
  const ids = [caller.persona, caller.actor, caller.humanEmail]
    .filter((x): x is string => !!x)
    .map((x) => x.toLowerCase());
  return ids.some((id) => allow.includes(id));
}

export function decidePersonScope(
  policy: PersonScopePolicy,
  caller: CallerIdentity,
  slug: string,
): PersonScopeDecision {
  if (policy.personScope !== 'enforce') return { kind: 'off' };
  const allow = policy.personScopeServiceIdentities ?? [];
  if (allow.length && identityMatches(caller, allow)) return { kind: 'service' };
  if (caller.humanEmail) {
    return { kind: 'human', email: caller.humanEmail, subject: caller.humanSubject };
  }
  return { kind: 'refuse', error: `${MISSING_ACTOR} (tenant '${slug}')` };
}

export function participantMatchesActor(
  participant: {
    signedinUser?: { displayName?: string; user?: string; email?: string };
    anonymousUser?: { displayName?: string };
    phoneUser?: { displayName?: string };
    email?: string;
  },
  email: string,
  subject: string | null,
): boolean {
  const want = email.trim().toLowerCase();
  const candidates = [
    participant.email,
    participant.signedinUser?.email,
    participant.signedinUser?.displayName,
    participant.anonymousUser?.displayName,
    participant.phoneUser?.displayName,
  ]
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim().toLowerCase());
  if (candidates.includes(want)) return true;
  const user = (participant.signedinUser?.user ?? '').trim();
  if (subject && user) {
    const id = user.startsWith('users/') ? user.slice('users/'.length) : user;
    if (id.toLowerCase() === subject.trim().toLowerCase()) return true;
  }
  return false;
}

export function meetVisibleToActor(
  organizer: string,
  participants: Array<{
    signedinUser?: { displayName?: string; user?: string; email?: string };
    anonymousUser?: { displayName?: string };
    phoneUser?: { displayName?: string };
    email?: string;
  }>,
  email: string,
  subject: string | null,
): boolean {
  if (organizer.trim().toLowerCase() === email.trim().toLowerCase()) return true;
  return participants.some((p) => participantMatchesActor(p, email, subject));
}
