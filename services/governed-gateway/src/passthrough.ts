/**
 * Per-turn identity passthrough for runtime specialists (axle PRD
 * website-module-and-website-specialist P10, decision D12, Casey 2026-11-02).
 *
 * Main's person-scoped SharePoint access is the signed `X-Axle-Actor` the gateway plugin stamps
 * from the Teams session of the person who sent the turn. A runtime specialist gets the same
 * stamp only when every D12 condition holds, decided here at the hub, fail closed:
 *
 *  (a) source of truth: the actor and the turn binding come from the spoke gateway plugin
 *      (session pin, or a delegated grant it minted from main's pinned session); the sidecar
 *      forwards only well-formed values; the model never writes either header.
 *  (b) scope: the binding names one specialist id, one turn id, one source message id and an
 *      expiry no further away than PASSTHROUGH_MAX_TTL_MS.
 *  (c) no residue: a call from a spawned worker (it carries `X-Axle-Origin-Persona`) gets no
 *      actor; nothing is stored here.
 *  (d) fail closed: a missing, malformed, expired or mismatched binding drops the actor, so the
 *      connector applies its no-actor rule (`openSites` only).
 *  (e) audit and kill switch: the audit record carries the specialist, via, turn and message id,
 *      or the reason the actor was dropped; `tenants.<slug>.actorPassthrough` (default off).
 *  (f) people: the switch is fleet values (hub admin); the person notice is skill text
 *      (agent-packs runtime-specialists).
 *
 * Fleet personas (the tenant's `personas` list) and calls with no persona that a plugin does not
 * name as a specialist turn keep exactly the actor path they had.
 */

import { HUB_AGENT_ACTOR, PERSONA_RE } from './policy.js';
import type { PolicyDocument } from './types.js';

/** A delegated grant lives for the delegated run; no binding may claim more than this. */
export const PASSTHROUGH_MAX_TTL_MS = 30 * 60_000;
const ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const VIA = new Set(['channel', 'delegated']);

export interface TurnBinding {
  via: 'channel' | 'delegated';
  /** Session persona of the turn (the agent id in the OpenClaw session key). */
  persona: string;
  turn: string;
  msg: string;
  exp: number;
}

/**
 * `X-Axle-Turn: v1;via=<channel|delegated>;persona=<id>;turn=<id>;msg=<id>;exp=<unix-ms>`.
 * Returns the persona alone when the header names one but the rest is incomplete, so a specialist
 * session is still recognised (and refused) when its plugin could not bind a turn.
 */
export function parseTurnBinding(raw: string | string[] | undefined): {
  binding: TurnBinding | null;
  persona: string | null;
} {
  if (typeof raw !== 'string' || raw.length > 600) return { binding: null, persona: null };
  const parts = raw.trim().split(';');
  if (parts[0] !== 'v1') return { binding: null, persona: null };
  const kv = new Map<string, string>();
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=');
    if (i <= 0) return { binding: null, persona: null };
    const k = p.slice(0, i);
    if (kv.has(k)) return { binding: null, persona: null };
    kv.set(k, p.slice(i + 1));
  }
  const persona = (kv.get('persona') ?? '').toLowerCase();
  if (!PERSONA_RE.test(persona)) return { binding: null, persona: null };
  const via = kv.get('via') ?? '';
  const turn = kv.get('turn') ?? '';
  const msg = kv.get('msg') ?? '';
  const expRaw = kv.get('exp') ?? '';
  const exp = /^\d{1,15}$/.test(expRaw) ? Number(expRaw) : NaN;
  if (!VIA.has(via) || !ID_RE.test(turn) || !ID_RE.test(msg) || !Number.isFinite(exp))
    return { binding: null, persona };
  return { binding: { via: via as TurnBinding['via'], persona, turn, msg, exp }, persona };
}

export function parseOriginPersona(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const p = raw.trim().toLowerCase();
  return PERSONA_RE.test(p) ? p : null;
}

export type PassthroughDecision =
  /** Not a specialist call (fleet persona, no actor, or hub-agent): the actor path is unchanged. */
  | { kind: 'unchanged'; actor: string | null }
  | { kind: 'allow'; actor: string; specialist: string; binding: TurnBinding }
  | { kind: 'drop'; specialist: string; reason: string };

/**
 * Decide whether a Teams actor may travel on a call made for a runtime specialist. A persona is a
 * specialist when it is an active runtime id and not one of the tenant's fleet personas. The call
 * is a specialist call when the client persona, the turn's session persona or the origin persona
 * is one.
 */
export function decidePassthrough(
  doc: PolicyDocument,
  tenant: string,
  clientPersona: string | null,
  runtimePersonas: readonly string[],
  actor: string | null,
  rawTurn: string | string[] | undefined,
  rawOrigin: string | string[] | undefined,
  nowMs: number,
): PassthroughDecision {
  if (!actor || actor === HUB_AGENT_ACTOR) return { kind: 'unchanged', actor };
  const t = doc.tenants[tenant];
  const fleet = new Set(t?.personas ?? []);
  const runtime = new Set(runtimePersonas.filter((id) => PERSONA_RE.test(id)));
  const isSpecialist = (id: string | null): id is string =>
    !!id && runtime.has(id) && !fleet.has(id);
  const { binding, persona: sessionPersona } = parseTurnBinding(rawTurn);
  const origin = parseOriginPersona(rawOrigin);
  const specialist = [clientPersona, sessionPersona, origin].find(isSpecialist) ?? null;
  if (!specialist) return { kind: 'unchanged', actor };
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!t || t.actorPassthrough !== true)
    return { kind: 'drop', specialist, reason: 'passthrough-off' };
  if (origin) return { kind: 'drop', specialist, reason: 'spawned-worker' };
  if (!binding) return { kind: 'drop', specialist, reason: 'no-turn-binding' };
  if (binding.persona !== specialist || (clientPersona && clientPersona !== specialist)) {
    return { kind: 'drop', specialist, reason: 'persona-mismatch' };
  }
  if (binding.exp <= nowMs) return { kind: 'drop', specialist, reason: 'expired' };
  if (binding.exp - nowMs > PASSTHROUGH_MAX_TTL_MS)
    return { kind: 'drop', specialist, reason: 'ttl-too-long' };
  return { kind: 'allow', actor, specialist, binding };
}
