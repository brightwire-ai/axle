// Deterministic GitHub-issue follow for one Planka board (the hub's Axle Issues board).
// No model is called. The sweep reads the issue, ignores this platform's own comments and
// label-only events, and tells the caller whether to record a baseline, wake the assistant,
// or move the card to Done.

const ISSUE_URL_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d{1,10})(?!\d)/;

/** Events that change neither the issue conversation nor its open/closed state. */
export const LABEL_NOISE_EVENTS = Object.freeze([
  'labeled',
  'unlabeled',
  'milestoned',
  'demilestoned',
  'assigned',
  'unassigned',
  'renamed',
  'locked',
  'unlocked',
  'pinned',
  'unpinned',
  'marked_as_duplicate',
  'unmarked_as_duplicate',
  'added_to_project',
  'removed_from_project',
  'added_to_project_v2',
  'removed_from_project_v2',
  'converted_to_discussion',
  'transferred',
  'connected',
  'disconnected',
]);
const LABEL_NOISE = new Set(LABEL_NOISE_EVENTS);

/** The first GitHub issue URL in `text`, or null. Pull-request URLs are not issue URLs. */
export function parseIssueUrl(text) {
  const match = ISSUE_URL_RE.exec(String(text || ''));
  if (!match) return null;
  const repo = match[1];
  const number = Number(match[2]);
  return { repo, number, url: `https://github.com/${repo}/issues/${number}` };
}

/** Issue URL from the card description, then the name, then STATE `issue` or `issue_url`. */
export function issueUrlFromCard(card) {
  if (!card || typeof card !== 'object') return null;
  const state =
    card.state && typeof card.state === 'object' && !Array.isArray(card.state) ? card.state : {};
  return (
    parseIssueUrl(card.description) ||
    parseIssueUrl(card.name) ||
    parseIssueUrl(state.issue) ||
    parseIssueUrl(state.issue_url) ||
    null
  );
}

/**
 * A comment this platform posted. `repos_issue_comment` appends an attribution footer
 * (`— <who>, via Axle MCP`). Those comments are the assistant's own and do not wake it.
 */
export function isOwnIssueComment(body) {
  return /(?:^|\n)— .+ via Axle MCP\s*$/.test(String(body || '').replace(/\r\n/g, '\n'));
}

export function isLabelNoise(event) {
  const name = typeof event === 'string' ? event : event?.event;
  return LABEL_NOISE.has(String(name || '').toLowerCase());
}

/** The newest `## ISSUE-FOLLOW` comment, or null when the card has not been baselined. */
export function parseFollowCursor(comments) {
  let best = null;
  let bestStamp = -Infinity;
  (comments || []).forEach((comment, index) => {
    const text = String(comment?.text ?? comment?.body ?? '');
    if (!/^##\s+ISSUE-FOLLOW\b/m.test(text.trimStart())) return;
    const state = /^state:\s*(open|closed)\s*$/m.exec(text)?.[1] || null;
    const seen = /^seen_comment:\s*(\d+)\s*$/m.exec(text)?.[1];
    const atMs = Date.parse(comment?.createdAt || comment?.at || '');
    const stamp = Number.isFinite(atMs) ? atMs : index;
    if (stamp < bestStamp) return;
    bestStamp = stamp;
    best = {
      state,
      seenComment: seen ? Number(seen) : 0,
      at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : null,
    };
  });
  return best;
}

function decision(action, reason, state, seenComment, external) {
  return { action, reason, state, seenComment, external };
}

/**
 * What this pass should do.
 * `cursor` null is the first sight of the issue: record a baseline, unless it is already closed.
 * Comments at or below `seenComment`, comments with the attribution footer, and label-only
 * events do not wake. A close moves the card to Done.
 */
export function classifyIssueFollow({ issue, comments = [], events = [], cursor = null } = {}) {
  const state = issue?.state === 'closed' ? 'closed' : 'open';
  const rows = (comments || []).filter((comment) => Number.isFinite(Number(comment?.id)));
  const maxId = rows.reduce((max, comment) => Math.max(max, Number(comment.id)), 0);
  if (!cursor) {
    if (state === 'closed') return decision('close', 'closed', state, maxId, []);
    return decision('baseline', 'baseline', state, maxId, []);
  }
  const seen = Number(cursor.seenComment) || 0;
  const external = rows
    .filter((comment) => Number(comment.id) > seen && !isOwnIssueComment(comment.body))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const since = cursor.at ? Date.parse(cursor.at) : NaN;
  const freshEvents = (events || []).filter((event) => {
    if (!Number.isFinite(since)) return true;
    const at = Date.parse(event?.createdAt || '');
    return Number.isFinite(at) && at > since;
  });
  const stateChanged = Boolean(cursor.state) && cursor.state !== state;
  if (state === 'closed' && cursor.state !== 'closed') {
    return decision('close', 'closed', state, Math.max(seen, maxId), external);
  }
  if (external.length || stateChanged) {
    const reason =
      external.length && stateChanged
        ? 'comment-and-state'
        : external.length
          ? 'external-comment'
          : 'state-change';
    return decision('wake', reason, state, Math.max(seen, maxId), external);
  }
  if (freshEvents.length && freshEvents.every((event) => isLabelNoise(event))) {
    return decision('ignore', 'label-noise', state, seen, []);
  }
  return decision('quiet', 'unchanged', state, Math.max(seen, maxId), []);
}

/** Card comment that is also the next pass's cursor. It does not include GitHub comment text. */
export function renderIssueFollowComment({ url, decision: row, runId = '' }) {
  const count = Array.isArray(row?.external) ? row.external.length : 0;
  return [
    '## ISSUE-FOLLOW',
    `issue: ${url}`,
    `state: ${row.state}`,
    `seen_comment: ${row.seenComment}`,
    `reason: ${row.reason}`,
    `external_comments: ${count}`,
    `sweep: issue-follow; run ${runId}; no model was called`,
  ].join('\n');
}
