// Ordered mention responders (docs/guides/mention-responder-escalation.md).
//
// A rule with `responders` does not fan out. The first responder is tried
// immediately. A later responder becomes eligible when every higher one has
// missed, been skipped, or let its `after` window elapse without a claim.
// HTTP 2xx on a webhook is delivery, not a claim. Claim is mention_queue_ack.

export const HEALTH_TTL_MS = 90_000;
export const DEFAULT_CLAIM_TIMEOUT_SECONDS = 600;
export const DEFAULT_WAKE_SECONDS = 60;

const AFTER_RE = /^(\d+)(s|m)?$/;

/** `120s`, `2m`, or a number of seconds. Empty is 0. */
export function parseAfterSeconds(raw) {
  if (raw == null || raw === '' || raw === 0 || raw === '0') return 0;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 86_400) return raw;
  const match = AFTER_RE.exec(String(raw).trim());
  if (!match) {
    const err = new Error('after must be seconds, 120s, or 2m');
    err.code = 'config';
    throw err;
  }
  const n = Number(match[1]) * (match[2] === 'm' ? 60 : 1);
  if (n > 86_400) {
    const err = new Error('after must be at most 86400 seconds');
    err.code = 'config';
    throw err;
  }
  return n;
}

/** A heartbeat is fresh for HEALTH_TTL_MS, or until `until` when that is later. */
export function freshHealth(entry, nowMs) {
  if (!entry || (entry.status !== 'up' && entry.status !== 'down' && entry.status !== 'quota'))
    return null;
  const at = Date.parse(entry.reportedAt || entry.reported_at || '');
  if (!Number.isFinite(at)) return null;
  const until = Date.parse(entry.until || '');
  const fresh = (Number.isFinite(until) && until > nowMs) || nowMs - at < HEALTH_TTL_MS;
  if (!fresh) return null;
  return entry;
}

function skipped(responder, attempts, health, nowMs) {
  const report = freshHealth(health?.[responder.name], nowMs);
  if (report && (report.status === 'down' || report.status === 'quota')) return true;
  const attempt = attempts[responder.name];
  return (
    attempt === 'missed' || attempt === 'skipped' || attempt === 'expired' || attempt === 'failed'
  );
}

/**
 * What the router should do with a still-unclaimed responders row.
 * `webhook` — POST this responder. `queue` — a pull harness may see it.
 * `wait` — a higher responder's window is still open. `none` — claimed, reserved, or nobody left.
 */
export function nextResponderAction(rule, row, health, nowMs) {
  const responders = rule?.responders;
  if (!responders?.length) return { action: 'none' };
  if (row?.status === 'handled' || row?.status === 'acked') return { action: 'none' };
  // A waking hold sticks to its responder until that responder releases it or
  // the claim timeout expires the row. wakingUntil only stops a second launch.
  if (row?.status === 'waking' && row.responder) return { action: 'none' };
  const received = Date.parse(row?.receivedAt || row?.received_at || '') || nowMs;
  const attempts = row?.attempts && typeof row.attempts === 'object' ? row.attempts : {};
  let higherSkipped = false;
  for (let i = 0; i < responders.length; i += 1) {
    const responder = responders[i];
    if (skipped(responder, attempts, health, nowMs)) {
      higherSkipped = true;
      continue;
    }
    const due = higherSkipped || nowMs >= received + responder.afterSeconds * 1000;
    if (!due) return { action: 'wait', responder };
    if (responder.route.type === 'webhook') {
      if (attempts[responder.name] === 'delivered') {
        // The backup failed after this webhook was delivered. Do not POST again.
        // Offer the mention back to this responder through ack.
        const later = responders.slice(i + 1);
        const laterAllSkipped =
          later.length > 0 && later.every((item) => skipped(item, attempts, health, nowMs));
        const laterTried = later.some((item) => attempts[item.name]);
        if (laterAllSkipped && laterTried) return { action: 'queue', responder };
        const next = responders[i + 1];
        const nextDue = next && (higherSkipped || nowMs >= received + next.afterSeconds * 1000);
        if (nextDue) {
          higherSkipped = true;
          continue;
        }
        return { action: 'wait', responder };
      }
      return { action: 'webhook', responder };
    }
    if (responder.route.type === 'queue') {
      const next = responders[i + 1];
      const nextDue = next && nowMs >= received + next.afterSeconds * 1000;
      if (nextDue) {
        higherSkipped = true;
        continue;
      }
      return { action: 'queue', responder };
    }
  }
  return { action: 'none' };
}

/** Responder allowed to ack now, or null. A waking or acked hold sticks until it is released. */
export function claimOwner(rule, row, health, nowMs) {
  if (!rule?.responders?.length) return null;
  if ((row?.status === 'waking' || row?.status === 'acked') && row.responder) return row.responder;
  const action = nextResponderAction(rule, row, health, nowMs);
  if (action.action === 'none') return null;
  return action.responder?.name || null;
}
