import { HttpError } from './http.js';

export const SPECIALIST_AUDIT_PATH = '/api/specialist-audit';
export const SPECIALIST_AUDIT_EVENT = 'specialist-passthrough.audit';
export const SPECIALIST_AUDIT_ACTOR = 'service:governed-gateway-audit';
const ID = /^[A-Za-z0-9._:@-]{1,128}$/;
const PERSONA = /^[a-z][a-z0-9-]{0,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = new Set([
  'passthrough-off',
  'spawned-worker',
  'no-turn-binding',
  'persona-mismatch',
  'expired',
  'ttl-too-long',
  'no-actor',
]);
const DECISIONS = new Set([
  'error',
  'allow',
  'allow:guard-shadow',
  'allow:attachment-transfer-failed',
  'allow:upstream-stream-error',
  'allow:upstream-error',
  ...[
    'no-route',
    'unauthenticated',
    'no-policy',
    'persona',
    'rate-limited',
    'body-too-large',
    'bad-json',
    'approval-required',
    'policy',
    'guard',
    'method',
    'workspace-token-server',
    'workspace-policy-invalid',
    'workspace-disabled',
    'workspace-identity-required',
    'workspace-revision',
    'workspace-persona-mismatch',
    'workspace-actor',
    'workspace-connection',
    'workspace-capability',
    'workspace-operation-unavailable',
  ].map((s) => `deny:${s}`),
]);

/** A bounded wire contract; project again on reads so unknown fields never leave this view. */
export function specialistAuditMetadata(body) {
  const bad = () => {
    throw new HttpError(400, 'invalid specialist audit metadata');
  };
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    JSON.stringify(body).length > 4096
  )
    bad();
  if (typeof body.tenant !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(body.tenant)) bad();
  if (
    typeof body.requestId !== 'string' ||
    !UUID.test(body.requestId) ||
    typeof body.specialist !== 'string' ||
    !PERSONA.test(body.specialist)
  )
    bad();
  if (body.persona !== null && (typeof body.persona !== 'string' || !PERSONA.test(body.persona)))
    bad();
  if (body.actor !== null && (typeof body.actor !== 'string' || !UUID.test(body.actor))) bad();
  if (
    !DECISIONS.has(body.decision) ||
    !Number.isInteger(body.status) ||
    body.status < 100 ||
    body.status > 599
  )
    bad();
  if (
    !Number.isInteger(body.sourceReadAttempts) ||
    body.sourceReadAttempts < 0 ||
    body.sourceReadAttempts > 1000
  )
    bad();
  const data = Object.fromEntries(
    [
      'tenant',
      'requestId',
      'persona',
      'specialist',
      'actor',
      'decision',
      'status',
      'sourceReadAttempts',
    ].map((k) => [k, body[k]]),
  );
  if (body.actorState === 'passed') {
    if (
      !body.actor ||
      body.persona !== body.specialist ||
      !['channel', 'delegated'].includes(body.via)
    )
      bad();
    if (
      typeof body.turn !== 'string' ||
      !ID.test(body.turn) ||
      typeof body.sourceMessage !== 'string' ||
      !ID.test(body.sourceMessage)
    )
      bad();
    Object.assign(data, {
      actorState: 'passed',
      via: body.via,
      turn: body.turn,
      sourceMessage: body.sourceMessage,
    });
  } else if (body.actorState === 'dropped' || body.actorState === 'no-actor') {
    if (
      (body.actorState === 'dropped' && !body.actor) ||
      !REASONS.has(body.reason) ||
      (body.actorState === 'no-actor') !== (body.reason === 'no-actor') ||
      (body.actorState === 'no-actor' && body.actor !== null)
    )
      bad();
    Object.assign(data, { actorState: body.actorState, reason: body.reason });
  } else bad();
  return data;
}

export function specialistAuditRow(row, slug) {
  if (
    row.slug !== slug ||
    row.actor !== SPECIALIST_AUDIT_ACTOR ||
    row.event !== SPECIALIST_AUDIT_EVENT
  )
    return null;
  try {
    const data = specialistAuditMetadata(
      typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
    );
    if (data.tenant !== slug) return null;
    return { id: row.id, ts: row.ts, ...data };
  } catch {
    return null;
  }
}

/** Keyset scan of only trusted rows: independent of the standard digest's 500-event cap. */
export async function specialistAuditCounts(pool, since, until) {
  const groups = new Map();
  let before = null;
  for (;;) {
    const args = [since, until, SPECIALIST_AUDIT_EVENT, SPECIALIST_AUDIT_ACTOR];
    let cursor = '';
    if (before) {
      args.push(before.ts, before.id);
      cursor = ' AND (ts < $5 OR (ts = $5 AND id < $6))';
    }
    const { rows } = await pool.query(
      `SELECT id, ts, slug, event, actor, data FROM audit_events WHERE ts >= $1 AND ts < $2 AND event = $3 AND actor = $4${cursor} ORDER BY ts DESC, id DESC LIMIT 1000`,
      args,
    );
    for (const row of rows) {
      const data = specialistAuditRow(row, row.slug);
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (!data || !data.sourceReadAttempts) continue;
      const key = `${row.slug}/${data.specialist}`;
      const group = groups.get(key) || {
        tenant: row.slug,
        specialist: data.specialist,
        sourceReadAttempts: 0,
        actorReads: 0,
        droppedActorReads: 0,
        noActorReads: 0,
        deniedReads: 0,
      };
      const n = data.sourceReadAttempts;
      group.sourceReadAttempts += n;
      if (data.actorState === 'passed' && data.decision.startsWith('allow')) group.actorReads += n;
      if (data.actorState === 'dropped') group.droppedActorReads += n;
      if (data.actorState === 'no-actor') group.noActorReads += n;
      if (!data.decision.startsWith('allow') || data.status >= 400) group.deniedReads += n;
      groups.set(key, group);
    }
    if (rows.length < 1000) break;
    before = rows.at(-1);
  }
  return [...groups.values()].sort(
    (a, b) => a.tenant.localeCompare(b.tenant) || a.specialist.localeCompare(b.specialist),
  );
}
