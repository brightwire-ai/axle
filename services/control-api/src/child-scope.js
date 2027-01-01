// Secure software factory phase 5 (F2). A gateway child does not widen the
// caller's budget or spawn depth. The parent comes from the caller's own run,
// never from card text. OWNS on a sub-agent card is not a boundary: the child
// is a gateway turn, and a repository write goes through its own coding card.
// Recursive subagent dispatch stays refused. A governed coding job from that
// admitted seat is not this refusal.

/** Routes and tool names a child turn omits only when a directive still sets omitRunnerDispatch. */
export const RUNNER_DISPATCH_TOOLS = Object.freeze([
  'POST /api/runners',
  'POST /api/tenants/:slug/runners',
  'runners_create',
]);

const OPEN_CHILD = new Set(['queued', 'dispatched', 'running']);

export function roundUsd(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.round(x * 10000) / 10000;
}

/** Spend already recorded on a parent run. Missing spend is zero. */
export function parentSpend(result) {
  let row = result;
  if (typeof row === 'string') {
    try {
      row = JSON.parse(row);
    } catch {
      return 0;
    }
  }
  if (!row || typeof row !== 'object') return 0;
  const n = Number(row.spendUsd ?? row.keySpendUsd ?? 0);
  return Number.isFinite(n) && n > 0 ? roundUsd(n) : 0;
}

/** Parent budget left after recorded spend. Never negative. */
export function remainingUsd(budget, spend) {
  return roundUsd(Math.max(0, roundUsd(budget) - roundUsd(spend)));
}

/** True when the child's budget is above the parent's remainder. */
export function budgetExceeds(childBudget, remaining) {
  return roundUsd(childBudget) > roundUsd(remaining);
}

/** A tool name that dispatches a runner. Pack names and the three routes. */
export function isRunnerDispatchTool(name) {
  const s = String(name || '');
  if (!s) return false;
  if (s === 'runners_create' || s === 'POST /api/runners') return true;
  if (/^POST \/api\/tenants\/[^/]+\/runners$/.test(s)) return true;
  return s.includes('runners_create');
}

/** Tool list for a child turn: runner dispatch is not on it. */
export function omitRunnerDispatch(tools) {
  const list = Array.isArray(tools) ? tools : [];
  return list.filter((t) => typeof t === 'string' && t && !isRunnerDispatchTool(t));
}

export function childTurnOpen(status) {
  return OPEN_CHILD.has(status);
}

const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

function personaId(value) {
  const s = String(value || '')
    .trim()
    .toLowerCase();
  return PERSONA_RE.test(s) ? s : '';
}

/**
 * Child-scope identity. Hub-agent persona comes from the token. A tenant
 * turn uses the gateway-stamped admitted agent, never the caller
 * `X-Axle-Persona` header. A header that disagrees with the stamp fails closed.
 */
export function trustedChildPersona(principal, admittedPersona = '') {
  const kind = principal?.kind || '';
  if (kind === 'tenant') {
    const admitted = personaId(admittedPersona) || personaId(principal?.admittedAgent);
    const header = personaId(principal?.persona);
    if (header && admitted && header !== admitted)
      return { persona: '', mismatch: true, missing: false };
    if (!admitted) return { persona: '', mismatch: false, missing: true };
    return { persona: admitted, mismatch: false, missing: false };
  }
  return { persona: personaId(principal?.persona), mismatch: false, missing: false };
}
