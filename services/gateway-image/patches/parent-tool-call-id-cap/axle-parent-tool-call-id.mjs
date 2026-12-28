import { createHash } from 'node:crypto';

export const AXLE_PARENT_TOOL_CALL_ID_MAX_CHARS = 1024;
const BOUNDED_PREFIX = 'parent-sha256:';

/**
 * Bound oversized parentToolCallId strings (>1024 UTF-16 code units) to a
 * deterministic, content-free SHA-256 token so OpenClaw's nested-tool-activity
 * correlationId schema (min 1, max 1024) never rejects deferred tool calls and
 * raw oversized IDs (which can carry provider state or call content) are never
 * logged or persisted.
 *
 * Valid strings with length <= 1024, empty strings, undefined, and non-strings
 * are returned untouched so existing correlation and fail-closed schema checks
 * remain unchanged.
 */
export function boundParentToolCallId(value) {
  if (typeof value !== 'string' || value.length <= AXLE_PARENT_TOOL_CALL_ID_MAX_CHARS) {
    return value;
  }
  return `${BOUNDED_PREFIX}${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}
