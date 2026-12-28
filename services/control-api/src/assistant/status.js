import { freshHealth } from '../mention-responders.js';

export const DEFAULT_FAILOVER_ORDER = Object.freeze(['cursor-agent', 'codex', 'claude', 'xai']);

function iso(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : null;
}

function progressOf(row) {
  if (typeof row?.progress === 'string' && row.progress) return row.progress.slice(0, 240);
  if (typeof row?.caps?.progress === 'string' && row.caps.progress)
    return row.caps.progress.slice(0, 240);
  return null;
}

/**
 * Pure, secret-free summary of HAA responders, active/recent turns, and availability
 * for Hub Pulse `/assistant`. Never includes prompt text, reply bodies, envelopes,
 * turn handle hashes, or OAuth tokens.
 */
export function buildAssistantStatus({
  config = null,
  health = {},
  openClaims = [],
  recentTurns = [],
  now = Date.now(),
} = {}) {
  const claimTimeoutSeconds = Number(config?.queue?.claimTimeoutSeconds) || 600;
  const stuckThresholdMs = Math.max(60_000, Math.floor((claimTimeoutSeconds * 1000) / 2));

  const claimsByResponder = new Map();
  for (const row of openClaims) {
    if (!row?.responder) continue;
    claimsByResponder.set(row.responder, (claimsByResponder.get(row.responder) || 0) + 1);
  }

  // Collect configured responders across assistant rules first, then any responder seen in health or claims.
  const responderMeta = new Map();
  for (const rule of config?.rules || []) {
    for (const r of rule?.responders || []) {
      if (!r?.name) continue;
      const existing = responderMeta.get(r.name);
      const kinds = Array.isArray(r.kinds) ? r.kinds.filter((k) => typeof k === 'string') : [];
      if (!existing) {
        responderMeta.set(r.name, {
          name: r.name,
          routeType: r.route?.type === 'webhook' ? 'webhook' : 'queue',
          kinds,
        });
      } else if (kinds.length) {
        existing.kinds = [...new Set([...existing.kinds, ...kinds])];
      }
    }
  }
  for (const name of [...Object.keys(health || {}), ...claimsByResponder.keys()]) {
    if (!name || responderMeta.has(name)) continue;
    responderMeta.set(name, { name, routeType: 'queue', kinds: [] });
  }

  const responders = [...responderMeta.values()].map((meta) => {
    const raw = health?.[meta.name] || null;
    const report = freshHealth(raw, now);
    const activeClaims = claimsByResponder.get(meta.name) || 0;
    let status = 'offline';
    if (activeClaims > 0) status = 'working';
    else if (report?.status === 'up') status = 'online';
    else if (report?.status === 'quota') status = 'quota-cooldown';
    else if (meta.routeType === 'webhook' && report?.status !== 'down') {
      status = 'online';
    }
    return {
      name: meta.name,
      routeType: meta.routeType,
      status,
      activeClaims,
      reportedAt: iso(raw?.reportedAt || raw?.reported_at),
      cooldownUntil: status === 'quota-cooldown' ? iso(report?.until || raw?.until) : null,
      kinds: meta.kinds,
    };
  });

  let availability = 'offline';
  if (responders.some((r) => r.status === 'online')) availability = 'online';
  else if (responders.some((r) => r.status === 'working')) availability = 'working';
  else if (responders.some((r) => r.status === 'quota-cooldown')) availability = 'quota-cooldown';

  // Strict allowlist of non-sensitive turn metadata.
  const turns = (recentTurns || []).map((row) => {
    const status = typeof row?.status === 'string' ? row.status : 'pending';
    const ackedAt = iso(row?.ackedAt || row?.acked_at);
    const ackedMs = ackedAt ? Date.parse(ackedAt) : Number.NaN;
    const claimed = status === 'acked' || status === 'waking';
    const stuck = claimed && Number.isFinite(ackedMs) && now - ackedMs >= stuckThresholdMs;
    return {
      id: typeof row?.id === 'string' ? row.id : '',
      postId: typeof row?.postId === 'string' ? row.postId : '',
      kind: typeof row?.kind === 'string' ? row.kind : 'turn',
      door: typeof row?.door === 'string' ? row.door : null,
      rule: typeof row?.rule === 'string' ? row.rule : null,
      status,
      responder: typeof row?.responder === 'string' && row.responder ? row.responder : null,
      createdAt: iso(row?.createdAt || row?.created_at),
      receivedAt: iso(row?.receivedAt || row?.received_at),
      ackedAt,
      wakingUntil: iso(row?.wakingUntil || row?.waking_until),
      replyState: typeof row?.replyState === 'string' ? row.replyState : null,
      closedReason: typeof row?.closedReason === 'string' ? row.closedReason : null,
      claimedEver: Boolean(row?.claimedEver ?? row?.claimed_ever),
      attemptCount: Number(row?.attemptCount ?? row?.attempt_count ?? 0) || 0,
      lastClaimOwner:
        typeof (row?.lastClaimOwner ?? row?.last_claim_owner) === 'string' &&
        (row?.lastClaimOwner ?? row?.last_claim_owner)
          ? (row?.lastClaimOwner ?? row?.last_claim_owner)
          : null,
      lastClaimedAt: iso(row?.lastClaimedAt ?? row?.last_claimed_at),
      lastFailureReason:
        typeof (row?.lastFailureReason ?? row?.last_failure_reason) === 'string' &&
        (row?.lastFailureReason ?? row?.last_failure_reason)
          ? (row?.lastFailureReason ?? row?.last_failure_reason)
          : null,
      lastFailureCategory:
        typeof (row?.lastFailureCategory ?? row?.last_failure_category) === 'string' &&
        (row?.lastFailureCategory ?? row?.last_failure_category)
          ? (row?.lastFailureCategory ?? row?.last_failure_category)
          : null,
      progress: progressOf(row),
      stuck,
    };
  });

  const configuredOrder = Array.isArray(config?.failoverOrder)
    ? config.failoverOrder.filter((id) => typeof id === 'string' && id.trim())
    : [];
  const failoverOrder = configuredOrder.length ? configuredOrder : [...DEFAULT_FAILOVER_ORDER];

  return {
    enabled: config?.enabled === true,
    availability,
    responders,
    turns,
    failoverOrder,
    reportedAt: new Date(now).toISOString(),
  };
}
