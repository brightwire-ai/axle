/** Metadata-only response of the protected tenant specialist audit endpoint. */
export interface SpecialistAuditEvent {
  id: string;
  ts: string;
  tenant: string;
  requestId: string;
  persona: string | null;
  specialist: string;
  actor: string | null;
  actorState: 'passed' | 'dropped' | 'no-actor';
  via?: string;
  turn?: string;
  sourceMessage?: string;
  reason?: string;
  decision: string;
  status: number;
  sourceReadAttempts: number;
}

/** Defense in depth: fixed keys, bounded metadata, and this Pulse's configured tenant only. */
export function specialistAuditEvents(body: unknown, tenant: string): SpecialistAuditEvent[] {
  const rows = (body as { events?: unknown })?.events;
  if (!Array.isArray(rows)) return [];
  const keys = [
    'id',
    'ts',
    'tenant',
    'requestId',
    'persona',
    'specialist',
    'actor',
    'actorState',
    'via',
    'turn',
    'sourceMessage',
    'reason',
    'decision',
    'status',
    'sourceReadAttempts',
  ];
  return rows.slice(0, 100).flatMap((row) => {
    if (!row || typeof row !== 'object' || row.tenant !== tenant) return [];
    if (!['passed', 'dropped', 'no-actor'].includes(row.actorState)) return [];
    if (
      !['id', 'ts', 'requestId', 'specialist', 'decision'].every(
        (key) => typeof row[key] === 'string' && row[key].length <= 128,
      )
    )
      return [];
    if (
      !['persona', 'actor', 'via', 'turn', 'sourceMessage', 'reason'].every(
        (key) => row[key] == null || (typeof row[key] === 'string' && row[key].length <= 128),
      )
    )
      return [];
    if (!Number.isInteger(row.status) || !Number.isInteger(row.sourceReadAttempts)) return [];
    return [
      Object.fromEntries(
        keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]),
      ) as unknown as SpecialistAuditEvent,
    ];
  });
}

export interface SpecialistAuditView {
  ingestConfigured: boolean;
  events: SpecialistAuditEvent[];
}
