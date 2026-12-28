// Shared by the Control API and the Axle MCP edge (the edge image copies this file, not requests.js).
export const CLOSE_REASONS = Object.freeze([
  'superseded',
  'tracked_elsewhere',
  'duplicate',
  'no_longer_needed',
  'completed_elsewhere',
  'other',
]);

/** Hub agents close support tickets with this set. `other` stays a human reason. */
export const HUB_AGENT_CLOSE_REASONS = Object.freeze([
  'tracked_elsewhere',
  'completed_elsewhere',
  'duplicate',
  'superseded',
  'no_longer_needed',
]);

/** These two reasons need a pull-request URL, request id, or (for tracked_elsewhere) GitHub issue URL. */
export const HUB_AGENT_REF_REASONS = Object.freeze(['tracked_elsewhere', 'completed_elsewhere']);

const PR_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?:[/?#]\S*)?$/;
const ISSUE_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+(?:[/?#]\S*)?$/;
const REQUEST_ID_RE =
  /^(?:request:)?(?:[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{8,64})$/;

/** True when `value` is a GitHub pull request URL or a request id. */
export function isPullOrRequestRef(value) {
  const ref = String(value || '').trim();
  return PR_URL_RE.test(ref) || REQUEST_ID_RE.test(ref);
}

/** True when `value` is a GitHub issue URL. */
export function isIssueUrl(value) {
  const ref = String(value || '').trim();
  return ISSUE_URL_RE.test(ref);
}

/** True when `value` satisfies the hub-agent trackingRef contract for `closeReason`. */
export function isHubAgentTrackingRef(closeReason, value) {
  if (closeReason === 'tracked_elsewhere') {
    return isPullOrRequestRef(value) || isIssueUrl(value);
  }
  return isPullOrRequestRef(value);
}
