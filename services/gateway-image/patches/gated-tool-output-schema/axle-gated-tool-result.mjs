// Track results created by OpenClaw's gateAgentToolExecution wrapper so
// ToolSearchRuntime recognizes them as pre-execution blocked instead of
// running outputSchema validation on { gated: true }.
//
// WeakMap membership is private to this module: an untrusted tool returning
// { details: { gated: true } } cannot spoof a pre-execution block, while
// keying both the result and its freshly allocated details object keeps
// recognition intact if wrapToolWithBeforeToolCallHook shallow-clones the
// result via appendToolLoopWarning.

const DEFAULT_GATED_TOOL_REASON = 'Tool call blocked by policy';
const gatedToolResults = new WeakMap();

function normalizeReason(reason) {
  return typeof reason === 'string' && reason.trim() ? reason.trim() : DEFAULT_GATED_TOOL_REASON;
}

export function markGatedToolResult(result, reason) {
  if (result && typeof result === 'object') {
    const normalized = normalizeReason(reason);
    gatedToolResults.set(result, normalized);
    if (result.details && typeof result.details === 'object') {
      gatedToolResults.set(result.details, normalized);
    }
  }
  return result;
}

export function isGatedToolResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (gatedToolResults.has(result)) return true;
  return Boolean(
    result.details && typeof result.details === 'object' && gatedToolResults.has(result.details),
  );
}

export function readGatedToolReason(result) {
  if (!result || typeof result !== 'object') return undefined;
  const direct = gatedToolResults.get(result);
  if (direct !== undefined) return direct;
  if (result.details && typeof result.details === 'object') {
    return gatedToolResults.get(result.details);
  }
  return undefined;
}
