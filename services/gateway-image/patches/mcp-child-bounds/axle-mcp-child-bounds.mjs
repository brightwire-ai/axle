// Bound the gateway's session MCP children.
//
// OpenClaw 2026.10.35 keeps a session MCP runtime until the session ends when
// mcp.sessionIdleTtlMs is unset: the resolver returns 0, and 0 means "session
// lifetime". Each runtime owns one stdio memory server (mempalace-mcp) and the
// service-child relay / group-anchor helpers that supervise it. A spoke or hub
// gateway therefore accumulates those processes for as long as the session row
// lives (hours), and the only admission ceiling is 256 live runtimes.
//
// Idle runtimes are disposed after a bounded TTL, and the oldest idle runtimes
// are disposed when the live count is above the cap. A runtime with an active
// lease, or one waiting on the runtime work chain, is left alone so an
// in-flight turn is not killed. Disposal drops the runtime from the manager;
// the next tool call creates a new one.

export const DEFAULT_MCP_SESSION_IDLE_MS = 10 * 60 * 1000;
export const DEFAULT_MCP_MAX_LIVE_RUNTIMES = 4;
export const HARD_MCP_MAX_LIVE_RUNTIMES = 256;

function parsePositiveInt(raw, fallback, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.min(max, Math.floor(value));
}

/** Configured milliseconds win, including 0 (keep for the session lifetime). */
export function resolveMcpSessionIdleTtlMs(configured, env = process.env.AXLE_MCP_SESSION_IDLE_MS) {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return Math.floor(configured);
  }
  return parsePositiveInt(env, DEFAULT_MCP_SESSION_IDLE_MS, Number.MAX_SAFE_INTEGER);
}

/** Live session MCP runtimes kept per gateway process. Active leases may exceed it. */
export function resolveMcpMaxLiveRuntimes(env = process.env.AXLE_MCP_MAX_LIVE_RUNTIMES) {
  return parsePositiveInt(env, DEFAULT_MCP_MAX_LIVE_RUNTIMES, HARD_MCP_MAX_LIVE_RUNTIMES);
}

function reapReason(idleCount, capCount) {
  if (idleCount > 0 && capCount > 0) return 'idle+cap';
  if (capCount > 0) return 'cap';
  if (idleCount > 0) return 'idle';
  return 'sweep';
}

/**
 * Choose session MCP runtimes to dispose.
 *
 * entries: { key, lastUsedAt, activeLeases, busy, idleTtlMs, live }
 * targetLive: live runtimes to leave (the cap, or cap-1 when admitting one more).
 * keepKeys: runtimes this call already holds and will dispose or replace itself.
 * A non-live runtime past its TTL is still reaped so a map entry cannot keep a
 * child after its slot was released. Active leases and busy work chains stay.
 */
export function planMcpChildReaps({ entries, nowMs, targetLive, keepKeys }) {
  const list = Array.isArray(entries) ? entries : [];
  const keep = new Set(Array.isArray(keepKeys) ? keepKeys : []);
  const limit = Number.isFinite(targetLive) && targetLive >= 0 ? Math.floor(targetLive) : 0;
  const reap = new Set();
  let idleCount = 0;
  for (const entry of list) {
    if (!entry || keep.has(entry.key) || entry.busy || (entry.activeLeases ?? 0) > 0) continue;
    const ttl = entry.idleTtlMs ?? 0;
    if (ttl > 0 && nowMs - (entry.lastUsedAt ?? 0) >= ttl) {
      reap.add(entry.key);
      idleCount += 1;
    }
  }
  const live = list.filter((entry) => entry?.live);
  let liveLeft = live.filter((entry) => !reap.has(entry.key)).length;
  const idle = live
    .filter(
      (entry) =>
        !keep.has(entry.key) &&
        !reap.has(entry.key) &&
        !entry.busy &&
        (entry.activeLeases ?? 0) === 0,
    )
    .sort(
      (a, b) =>
        (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0) || String(a.key).localeCompare(String(b.key)),
    );
  let capCount = 0;
  for (const entry of idle) {
    if (liveLeft <= limit) break;
    reap.add(entry.key);
    liveLeft -= 1;
    capCount += 1;
  }
  return {
    reapKeys: [...reap],
    idleCount,
    capCount,
    blocked: liveLeft > limit,
    liveAfter: liveLeft,
    reason: reapReason(idleCount, capCount),
  };
}

/** One info line. `live` is session MCP runtimes, each of which owns the memory server and its helpers. */
export function mcpChildLogLine(live, reaped, reason) {
  return `bundle-mcp: children live=${live} reaped=${reaped} reason=${reason}`;
}
