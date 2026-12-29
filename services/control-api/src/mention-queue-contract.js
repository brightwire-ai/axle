// Mention queue tools on the Axle MCP edge (ADR-011 amendment 2026-10-21).
// No third-party imports so mcp-axle can copy this file into its image.
//
// Who may call is decided by the control API: hub-admin human role scopes
// (mentions:read, mentions:ack) and mentionRouter.queue.callers in the chart.
// The client does not grant itself access.

export const MENTION_QUEUE_POLICY_VERSION = '2026-10-21';

/** Closed allowlist of scopes a configured service-account responder caller may hold. */
export const SERVICE_ACCOUNT_ALLOWED_SCOPES = Object.freeze([
  'mentions:read',
  'mentions:ack',
  'mentions:wait',
]);
const SERVICE_ACCOUNT_ALLOWED_SCOPE_SET = new Set(SERVICE_ACCOUNT_ALLOWED_SCOPES);
const SERVICE_ACCOUNT_CLIENT_ID_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const SERVICE_ACCOUNT_RESPONDER_RE = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * Parse and strictly validate service-account queue callers from JSON string or array
 * (MCP_AXLE_SERVICE_ACCOUNT_CALLERS / MENTION_ROUTER_QUEUE_CALLERS / ASSISTANT_QUEUE_CALLERS).
 *
 * Fail closed on bad shapes or escalated scopes: empty/unset -> []; rejects malformed JSON,
 * non-arrays, non-objects, non-service-account entries, entries carrying role/persona,
 * invalid clientId or string responder, empty scopes, or any scope outside
 * SERVICE_ACCOUNT_ALLOWED_SCOPES. Duplicate clientIds keep the first entry (matching
 * mention-queue.js callerMatches first-match semantics) and non-string responder values
 * are ignored (matching mention-router.js parseMentionQueueCallers).
 */
export function parseServiceAccountCallers(raw, envName = 'MCP_AXLE_SERVICE_ACCOUNT_CALLERS') {
  if (raw == null || raw === '') return [];
  let parsed;
  if (Array.isArray(raw)) {
    parsed = raw;
  } else {
    const trimmed = String(raw).trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${envName} must be a JSON array`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`${envName} must be a JSON array`);
    }
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const caller = parsed[i];
    if (!caller || typeof caller !== 'object' || Array.isArray(caller)) {
      throw new Error(`${envName}[${i}] must be an object`);
    }
    if (caller.kind !== 'service-account') {
      throw new Error(`${envName}[${i}].kind must be service-account`);
    }
    if (caller.role || caller.persona) {
      throw new Error(`${envName}[${i}] service-account names clientId, not role or persona`);
    }
    const clientId = typeof caller.clientId === 'string' ? caller.clientId.trim() : '';
    if (!SERVICE_ACCOUNT_CLIENT_ID_RE.test(clientId) || clientId.length > 63) {
      throw new Error(`${envName}[${i}].clientId must be a client id`);
    }
    const scopes = Array.isArray(caller.scopes) ? [...new Set(caller.scopes)] : [];
    if (
      !scopes.length ||
      scopes.some(
        (scope) => typeof scope !== 'string' || !SERVICE_ACCOUNT_ALLOWED_SCOPE_SET.has(scope),
      )
    ) {
      throw new Error(
        `${envName}[${i}].scopes must list only mentions:read, mentions:ack, or mentions:wait`,
      );
    }
    const responder = typeof caller.responder === 'string' ? caller.responder.trim() : '';
    if (responder && !SERVICE_ACCOUNT_RESPONDER_RE.test(responder)) {
      throw new Error(`${envName}[${i}].responder must be a short slug`);
    }
    if (seen.has(clientId)) continue;
    seen.add(clientId);
    out.push({
      kind: 'service-account',
      clientId,
      scopes,
      ...(responder ? { responder } : {}),
    });
  }
  return out;
}

/**
 * Parse and validate service-account entries from HUB_ADMIN_POLICY_CALLERS / MCP_AXLE_POLICY_CALLERS.
 * Empty/unset -> []; rejects malformed JSON, non-arrays, non-service-account entries,
 * invalid clientIds, or entries attempting to specify role/persona/scopes. Deduplicates clientIds.
 */
export function parsePolicyServiceAccountCallers(raw, envName = 'MCP_AXLE_POLICY_CALLERS') {
  if (raw == null || raw === '') return [];
  let parsed;
  if (Array.isArray(raw)) {
    parsed = raw;
  } else {
    const trimmed = String(raw).trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${envName} must be a JSON array`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`${envName} must be a JSON array`);
    }
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const caller = parsed[i];
    if (!caller || typeof caller !== 'object' || Array.isArray(caller)) {
      throw new Error(`${envName}[${i}] must be an object`);
    }
    if (caller.kind !== 'service-account') {
      throw new Error(`${envName}[${i}].kind must be service-account`);
    }
    if (caller.role || caller.persona || caller.scopes !== undefined) {
      throw new Error(`${envName}[${i}] service-account names clientId only`);
    }
    const clientId = typeof caller.clientId === 'string' ? caller.clientId.trim() : '';
    if (!SERVICE_ACCOUNT_CLIENT_ID_RE.test(clientId) || clientId.length > 63) {
      throw new Error(`${envName}[${i}].clientId must be a client id`);
    }
    if (seen.has(clientId)) continue;
    seen.add(clientId);
    out.push({ kind: 'service-account', clientId });
  }
  return out;
}

/**
 * Look up an allowlisted service-account caller by clientId and return a defensive copy
 * of its strictly permitted scopes (empty array when unlisted).
 */
export function serviceAccountScopesForClient(callers, clientId) {
  if (!Array.isArray(callers) || typeof clientId !== 'string' || !clientId) return [];
  const matched = callers.find(
    (entry) => entry?.kind === 'service-account' && entry.clientId === clientId,
  );
  if (!matched || !Array.isArray(matched.scopes)) return [];
  return matched.scopes.filter(
    (scope) => typeof scope === 'string' && SERVICE_ACCOUNT_ALLOWED_SCOPE_SET.has(scope),
  );
}

export const ASSISTANT_PROGRESS_MAX_CHARS = 500;
export const ASSISTANT_PROGRESS_MAX_UPDATES = 30;
export const ASSISTANT_PROGRESS_RING_SIZE = 20;
export const ASSISTANT_PROGRESS_MIN_INTERVAL_MS = 2000;

/**
 * Strip ASCII control characters, collapse whitespace to single spaces, trim, and bound length.
 * Used for non-terminal assistant turn progress updates so status banners stay concise and safe.
 */
export function sanitizeProgressText(value, maxChars = ASSISTANT_PROGRESS_MAX_CHARS) {
  if (typeof value !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
      cleaned += ' ';
    } else {
      cleaned += value[i];
    }
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

/** Closed allowlist of work kinds supported across producers, mention_queue storage, list, and wait. */
export const WORK_KINDS = Object.freeze([
  'mention',
  'routine',
  'event',
  'turn',
  'issue.watch',
  'plan.finished',
  'approval.resumed',
]);
const WORK_KIND_SET = new Set(WORK_KINDS);

/** Default kinds returned by GET /api/hub/mentions/wait when the caller omits `kinds` (legacy poller contract). */
export const DEFAULT_WAIT_KINDS = Object.freeze(['mention', 'routine', 'event']);

export const ISSUE_WATCH_WAKE_REASONS = Object.freeze([
  'external-comment',
  'label-signal',
  'closed',
  'reopened',
  'comment-and-state',
]);
const ISSUE_WATCH_WAKE_REASON_SET = new Set(ISSUE_WATCH_WAKE_REASONS);

export const ISSUE_WATCH_STATES = Object.freeze(['open', 'closed']);
export const ISSUE_WATCH_ACTIONS = Object.freeze(['wake', 'close']);
export const ISSUE_WATCH_CREATOR_KINDS = Object.freeze([
  'human',
  'assistant',
  'hub-agent',
  'spoke',
  'discovered',
]);
const ISSUE_WATCH_CREATOR_KIND_SET = new Set(ISSUE_WATCH_CREATOR_KINDS);

export const PLAN_FINISHED_STATES = Object.freeze(['done', 'failed', 'unknown']);
const PLAN_FINISHED_STATE_SET = new Set(PLAN_FINISHED_STATES);
export const PLAN_FINISHED_SOURCES = Object.freeze(['plan', 'workflow']);
export const PLAN_FINISHED_EXECUTORS = Object.freeze(['server', 'workflow']);

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SAFE_WORKFLOW_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ya?ml$/;
const SAFE_THREAD_REF_RE = /^[A-Za-z0-9._:@/;=+-]{1,200}$/;
const SAFE_LABEL_SLUG_RE = /^[a-z0-9][a-z0-9:._-]{0,49}$/i;
const COLLABORATION_LABEL_EXACT = new Set([
  'awaiting:reporter',
  'awaiting:maintainer',
  'needs:verification',
  'needs:info',
  'needs-verification',
  'needs-info',
  'ready-for-verification',
  'status:blocked',
  'blocked',
]);
const MAX_ISSUE_WATCH_LABELS = 10;
const MAX_SAFE_INT_ID = 1_000_000_000;
const MAX_EXTERNAL_COMMENTS = 10_000;

/** Normalize a queue row work kind to an allowlisted value (defaulting legacy/omitted kinds to `mention`). */
export function normalizedWorkKind(raw) {
  return typeof raw === 'string' && WORK_KIND_SET.has(raw) ? raw : 'mention';
}

/** True for structured/opaque work kinds whose mention_queue.body/text must stay empty. */
export function isTextlessWorkKind(kind) {
  return (
    kind === 'turn' ||
    kind === 'issue.watch' ||
    kind === 'plan.finished' ||
    kind === 'approval.resumed'
  );
}

function parseCapsObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function safeId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : null;
}

const DECIMAL_INT_RE = /^\d+$/;

function parseStrictInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!DECIMAL_INT_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function safePositiveInt(value, max = MAX_SAFE_INT_ID) {
  const n = parseStrictInt(value);
  return n !== null && n >= 1 && n <= max ? n : null;
}

function safeNonNegativeInt(value, max = Number.MAX_SAFE_INTEGER) {
  const n = parseStrictInt(value);
  return n !== null && n >= 0 && n <= max ? n : 0;
}

function safeRepo(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_REPO_RE.test(trimmed)) return null;
  const [owner, name] = trimmed.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') {
    return null;
  }
  return trimmed;
}

function safePositiveFinite(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function sanitizeCollaborationLabels(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const label = item.trim().toLowerCase();
    if (!SAFE_LABEL_SLUG_RE.test(label)) continue;
    const allowed =
      COLLABORATION_LABEL_EXACT.has(label) ||
      label.startsWith('awaiting:') ||
      label.startsWith('needs:');
    if (!allowed || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
    if (out.length >= MAX_ISSUE_WATCH_LABELS) break;
  }
  return out;
}

/**
 * Strictly project bounded, trusted structured context for `kind: 'issue.watch'`.
 * Drops all unexpected/untrusted keys (raw issue title/body/comments, arbitrary URLs,
 * freeform labels, secrets) and derives the GitHub issue URL solely from validated `repo` + `issueNumber`.
 */
export function sanitizeIssueWatchContext(rawCaps, { requestId = null } = {}) {
  const caps = parseCapsObject(rawCaps);
  const watchId = safeId(caps.watchId);
  const repo = safeRepo(caps.repo);
  const issueNumber = safePositiveInt(caps.issueNumber);
  const url = repo && issueNumber ? `https://github.com/${repo}/issues/${issueNumber}` : null;
  const state = caps.state === 'open' || caps.state === 'closed' ? caps.state : null;
  const rawReason = typeof caps.reason === 'string' ? caps.reason.trim().toLowerCase() : '';
  const reason = ISSUE_WATCH_WAKE_REASON_SET.has(rawReason) ? rawReason : null;
  const explicitAction = caps.action === 'wake' || caps.action === 'close' ? caps.action : null;
  const action =
    explicitAction ||
    (reason === 'closed' || state === 'closed' ? 'close' : reason ? 'wake' : null);
  const seenCommentId = safeNonNegativeInt(caps.seenCommentId);
  const externalComments = safeNonNegativeInt(caps.externalComments, MAX_EXTERNAL_COMMENTS);
  const addedLabels = sanitizeCollaborationLabels(caps.addedLabels);
  const rawCreatorKind =
    typeof caps.creatorKind === 'string' ? caps.creatorKind.trim().toLowerCase() : '';
  const creatorKind = ISSUE_WATCH_CREATOR_KIND_SET.has(rawCreatorKind) ? rawCreatorKind : null;
  const validRequestId = normalizeRequestId(requestId) || normalizeRequestId(caps.requestId);

  return {
    source: 'issue.watch',
    watchId,
    repo,
    issueNumber,
    url,
    state,
    action,
    reason,
    seenCommentId,
    externalComments,
    addedLabels,
    ...(creatorKind ? { creatorKind } : {}),
    ...(validRequestId ? { requestId: validRequestId } : {}),
  };
}

/**
 * Strictly project bounded, trusted structured context for `kind: 'plan.finished'`.
 * Distinguishes ordinary plan completions (`source: 'plan'`) from workflow completions
 * (`source: 'workflow'`) while stripping freeform messages, `plan.why`, arbitrary URLs,
 * and unexpected keys.
 */
export function sanitizePlanFinishedContext(rawCaps, { runId = null } = {}) {
  const caps = parseCapsObject(rawCaps);
  const planId = safeId(caps.planId);
  const n = safePositiveInt(caps.n);
  const rawActionId = typeof caps.actionId === 'string' ? caps.actionId.trim() : '';
  const actionId = SAFE_CODE_RE.test(rawActionId) ? rawActionId : null;
  const rawState = typeof caps.state === 'string' ? caps.state.trim().toLowerCase() : '';
  const state = PLAN_FINISHED_STATE_SET.has(rawState) ? rawState : null;
  const validRunId = safeId(caps.runId) || safeId(runId);
  const rawSource = typeof caps.source === 'string' ? caps.source.trim().toLowerCase() : '';
  const source =
    rawSource === 'plan' || rawSource === 'workflow' ? rawSource : validRunId ? 'workflow' : 'plan';
  const rawExecutor = typeof caps.executor === 'string' ? caps.executor.trim().toLowerCase() : '';
  const executor =
    rawExecutor === 'server' || rawExecutor === 'workflow'
      ? rawExecutor
      : source === 'workflow'
        ? 'workflow'
        : 'server';
  const rawReason = typeof caps.reason === 'string' ? caps.reason.trim().toLowerCase() : '';
  const reason = SAFE_CODE_RE.test(rawReason) ? rawReason : null;
  const cardId = safeId(caps.cardId);
  const rawThreadRef = typeof caps.threadRef === 'string' ? caps.threadRef.trim() : '';
  const threadRef = SAFE_THREAD_REF_RE.test(rawThreadRef) ? rawThreadRef : null;
  const repo = safeRepo(caps.repo);
  const rawWorkflow = typeof caps.workflow === 'string' ? caps.workflow.trim() : '';
  const workflow = SAFE_WORKFLOW_FILE_RE.test(rawWorkflow) ? rawWorkflow : null;
  const prNumber = safePositiveInt(caps.prNumber);
  const prUrl = repo && prNumber ? `https://github.com/${repo}/pull/${prNumber}` : null;
  const draft = typeof caps.draft === 'boolean' ? caps.draft : undefined;
  const firewallClosed = typeof caps.firewallClosed === 'boolean' ? caps.firewallClosed : undefined;
  const turns = safePositiveInt(caps.turns, 10_000);
  const minutes = safePositiveInt(caps.minutes, 1_440);
  const usdPerRun = safePositiveFinite(caps.usd_per_run);
  const usdPerDay = safePositiveFinite(caps.usd_per_day);

  return {
    source,
    executor,
    planId,
    n,
    actionId,
    state,
    reason,
    runId: validRunId,
    cardId,
    threadRef,
    ...(repo ? { repo } : {}),
    ...(workflow ? { workflow } : {}),
    ...(prNumber != null ? { prNumber } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(draft !== undefined ? { draft } : {}),
    ...(firewallClosed !== undefined ? { firewallClosed } : {}),
    ...(turns != null ? { turns } : {}),
    ...(minutes != null ? { minutes } : {}),
    ...(usdPerRun != null ? { usd_per_run: usdPerRun } : {}),
    ...(usdPerDay != null ? { usd_per_day: usdPerDay } : {}),
  };
}

export const APPROVAL_RESUMED_TARGET_KINDS = Object.freeze(['plan', 'request', 'card']);
export const APPROVAL_RESUMED_SURFACES = Object.freeze([
  'pulse-support',
  'pulse-assistant',
  'pulse-chat',
  'planka',
  'mattermost',
  'teams',
  'mcp',
  'policy-auto',
]);
export const APPROVAL_RESUMED_TIERS = Object.freeze(['T1', 'T2', 'T3_VERIFIED']);
export const APPROVAL_RESUMED_OUTCOMES = Object.freeze(['approved', 'rejected']);
const SAFE_HEX16_RE = /^[a-f0-9]{12,64}$/i;

/**
 * Strictly project bounded, trusted structured context for `kind: 'approval.resumed'`.
 * Drops all freeform text, notes, prompts, and unexpected keys so verified cross-surface
 * approval events wake the assistant without trusting unverified prose.
 */
export function sanitizeApprovalResumedContext(rawCaps, { requestId = null } = {}) {
  const caps = parseCapsObject(rawCaps);
  const decisionId = safeId(caps.decisionId);
  const rawTargetKind =
    typeof caps.targetKind === 'string' ? caps.targetKind.trim().toLowerCase() : '';
  const targetKind = APPROVAL_RESUMED_TARGET_KINDS.includes(rawTargetKind) ? rawTargetKind : null;
  const targetId = safeId(caps.targetId);
  const planId = safeId(caps.planId);
  const validRequestId = normalizeRequestId(requestId) || normalizeRequestId(caps.requestId);
  const cardId = safeId(caps.cardId);
  const rawThreadRef = typeof caps.threadRef === 'string' ? caps.threadRef.trim() : '';
  const threadRef = SAFE_THREAD_REF_RE.test(rawThreadRef) ? rawThreadRef : null;
  const rawActionId = typeof caps.actionId === 'string' ? caps.actionId.trim() : '';
  const actionId = SAFE_CODE_RE.test(rawActionId) ? rawActionId : null;
  const rawRiskTier = typeof caps.riskTier === 'string' ? caps.riskTier.trim() : '';
  const riskTier = APPROVAL_RESUMED_TIERS.includes(rawRiskTier) ? rawRiskTier : null;
  const rawSurface = typeof caps.surface === 'string' ? caps.surface.trim().toLowerCase() : '';
  const surface = APPROVAL_RESUMED_SURFACES.includes(rawSurface) ? rawSurface : null;
  const rawOutcome = typeof caps.outcome === 'string' ? caps.outcome.trim().toLowerCase() : '';
  const outcome = APPROVAL_RESUMED_OUTCOMES.includes(rawOutcome) ? rawOutcome : 'approved';
  const rawHash =
    typeof caps.approverSubjectHash === 'string' ? caps.approverSubjectHash.trim() : '';
  const approverSubjectHash = SAFE_HEX16_RE.test(rawHash)
    ? rawHash.toLowerCase().slice(0, 16)
    : null;
  const approvedAtMs =
    typeof caps.approvedAt === 'string' ? Date.parse(caps.approvedAt) : Number.NaN;
  const approvedAt = Number.isFinite(approvedAtMs) ? new Date(approvedAtMs).toISOString() : null;

  return {
    source: 'approval',
    decisionId,
    targetKind,
    targetId,
    planId,
    requestId: validRequestId,
    cardId,
    threadRef,
    actionId,
    riskTier,
    surface,
    outcome,
    approverSubjectHash,
    approvedAt,
  };
}

/** Bounded Control API request id (UUID or safe identifier). Rejects raw text, spaces, and control characters. */
export const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

/** Return a validated Control API request id, or null when missing or malformed. */
export function normalizeRequestId(value) {
  if (typeof value !== 'string') return null;
  return REQUEST_ID_RE.test(value) ? value : null;
}

/** True when a mention_queue row represents a synthetic Control API request wake (`control-api/requests`). */
export function isControlApiRequestRow(row) {
  if (!row || typeof row !== 'object') return false;
  const channelId = String(row.channelId || row.channel_id || '');
  const channelName = String(row.channelName || row.channel_name || '').toLowerCase();
  return channelId === 'control-api' && channelName === 'requests';
}

const str = (maxLength, required = false) => ({ type: 'string', maxLength, required });

export const MENTION_QUEUE_TOOLS = Object.freeze([
  {
    name: 'mention_queue_list',
    tier: 'read',
    scope: 'mentions:read',
    description:
      'Pending Hub mention queue work rows stored by the mention router, oldest first, with thread context and typed work fields (mention, routine, event, turn, issue.watch, plan.finished). Optional kind filters to one work kind. waitSeconds long-polls up to the server cap. The server decides who may call. Message text is not written to the audit.',
    args: {
      waitSeconds: { type: 'integer', minimum: 0, maximum: 60 },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      rule: str(41),
      responder: str(41),
      kind: { type: 'string', enum: WORK_KINDS },
    },
  },
  {
    name: 'mention_responder_heartbeat',
    tier: 'write',
    scope: 'mentions:read',
    description:
      'Report a mention responder as up, down, or quota. A fresh down or quota skips that responder immediately. No report is not the same as down. Message text is not accepted.',
    args: {
      responder: str(41, true),
      status: { type: 'string', enum: ['up', 'down', 'quota'], required: true },
    },
  },
  {
    name: 'mention_queue_ack',
    tier: 'write',
    scope: 'mentions:ack',
    description:
      'Claim a queued mention (action ack), mark it handled, or renew the claim lease (action renew). Renew refreshes the claim timeout for the responder that already holds that mention id. The first ack wins. A repeat ack by the same responder is the same claim. A mention another responder already claimed is refused, so two harnesses do not both reply. Pass id or postId.',
    args: {
      id: str(80),
      postId: str(128),
      action: { type: 'string', enum: ['ack', 'handled', 'renew'] },
      responder: str(41),
    },
  },
  {
    name: 'mention_queue_admin',
    tier: 'write',
    scope: 'mentions:ack',
    description:
      'Release a stuck mention claim back to pending, or reassign it to a named responder on that rule. Human hub-admin only. Audited. Does not accept message text. Pass id or postId. responder is required for reassign.',
    args: {
      id: str(80),
      postId: str(128),
      action: { type: 'string', enum: ['release', 'reassign'], required: true },
      responder: str(41),
    },
  },
  {
    name: 'assistant_turn_get',
    tier: 'read',
    scope: 'mentions:read',
    description:
      'Read the claimed assistant turn envelope (axle.assistant.turn.v1): text, earlier conversation messages, attachment list, and verified actor identity (actor.principal as human:<email>, normalized actor.email, and actor.matchesHubAdminPrincipal against policy.identity.hub_admin_principal when hub admin policy is enabled). Holder-only: refused unless the caller holds the active claim. A claimed Mattermost mention projects the same envelope: the actor is the SSO-linked Keycloak user (empty principal when unlinked or unverified; matchesHubAdminPrincipal fails closed), and text plus earlier thread messages are read live when the stored row has no text. Pass id or postId, and responder.',
    args: {
      id: str(80),
      postId: str(128),
      responder: str(41),
    },
  },
  {
    name: 'assistant_reply',
    tier: 'write',
    scope: 'mentions:ack',
    description:
      'Deliver a reply for a claimed assistant turn or mention row. class defaults to terminal, sharing the single terminal reply slot with mattermost_reply (a second terminal write is 409) and moving the row to handled. class progress writes a non-terminal status update without taking the reply slot. Pass id or postId, responder, and text.',
    args: {
      id: str(80),
      postId: str(128),
      responder: str(41),
      text: str(16000, true),
      class: { type: 'string', enum: ['terminal', 'progress'] },
    },
  },
  {
    name: 'assistant_progress',
    tier: 'write',
    scope: 'mentions:ack',
    description:
      'Append a short non-terminal progress update to a claimed assistant turn without taking the terminal reply slot or closing the turn. Holder-only: refused unless the caller holds the active claim. Refreshes the claim lease (counts as liveness). Rate-limited and length-bounded; progress text is never written to audit logs. Pass id or postId, responder, and text.',
    args: {
      id: str(80),
      postId: str(128),
      responder: str(41),
      text: str(ASSISTANT_PROGRESS_MAX_CHARS, true),
    },
  },
  {
    name: 'mention_verify',
    tier: 'read',
    scope: 'mentions:read',
    description:
      'Verify the claimed row author server-side: for chat mentions, re-fetches raw provider metadata and checks live hub-admin membership, edit/delete state, and plain approve grammar; for authenticated chat turns (kind: turn), checks live hub-admin membership (when directory is configured), parses the verified human:<email> principal, compares case-insensitively against policy.identity.hub_admin_principal (matchesHubAdminPrincipal), and parses plain approve grammar. Claimant-only: refused (403) unless the caller holds the active claim on the row. Pass rowId, id, or postId, and responder.',
    args: {
      rowId: str(128),
      id: str(128),
      postId: str(128),
      responder: str(41),
    },
  },
]);

const BY_NAME = new Map(MENTION_QUEUE_TOOLS.map((tool) => [tool.name, tool]));

export function mentionQueueTool(name) {
  return BY_NAME.get(name) || null;
}

export function mentionQueueEdgeFlags(env = process.env) {
  return { enabled: env.MCP_AXLE_MENTION_QUEUE_ENABLED === 'true' };
}

export function mentionQueueAdvertised(flags) {
  return flags.enabled === true;
}

function jsonType(spec) {
  if (spec.type === 'integer') {
    return {
      type: 'integer',
      ...(spec.minimum != null ? { minimum: spec.minimum } : {}),
      ...(spec.maximum != null ? { maximum: spec.maximum } : {}),
    };
  }
  const out = { type: 'string' };
  if (spec.enum) out.enum = spec.enum;
  if (spec.maxLength) out.maxLength = spec.maxLength;
  return out;
}

export function mentionQueueInputSchema(tool) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(tool.args || {})) {
    properties[key] = jsonType(spec);
    if (spec.required) required.push(key);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

export function mentionQueueCatalog(env = process.env) {
  const flags = mentionQueueEdgeFlags(env);
  if (!mentionQueueAdvertised(flags)) return [];
  return MENTION_QUEUE_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: mentionQueueInputSchema(tool),
  }));
}

export function mentionQueueCapability(env = process.env) {
  const flags = mentionQueueEdgeFlags(env);
  const advertised = mentionQueueAdvertised(flags);
  return {
    policyVersion: MENTION_QUEUE_POLICY_VERSION,
    enabled: flags.enabled,
    principals:
      'human hub-admin with mentions:read and mentions:ack, and the chart caller hub-admin-assistant; the control API enforces both the role scopes and mentionRouter.queue.callers',
    tools: MENTION_QUEUE_TOOLS.map((tool) => ({
      name: tool.name,
      tier: tool.tier,
      scope: tool.scope,
      advertised,
    })),
  };
}

function fail(message) {
  const err = new Error(message);
  err.code = 'invalid_params';
  throw err;
}

function checkValue(key, spec, value) {
  if (spec.type === 'string') {
    if (typeof value !== 'string') fail(`${key} must be a string`);
    if (spec.maxLength && value.length > spec.maxLength) fail(`${key} is too long`);
    if (spec.enum && !spec.enum.includes(value))
      fail(`${key} must be one of ${spec.enum.join(', ')}`);
    return;
  }
  if (spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) fail(`${key} must be an integer`);
    if (spec.minimum != null && value < spec.minimum) fail(`${key} is below ${spec.minimum}`);
    if (spec.maximum != null && value > spec.maximum) fail(`${key} is above ${spec.maximum}`);
  }
}

/** Validate a tools/call argument object. Returns a copy of the accepted fields. */
export function assertMentionQueueArguments(name, args) {
  const tool = mentionQueueTool(name);
  if (!tool) fail(`unknown mention queue tool ${name}`);
  if (args == null) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('arguments must be an object');
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(tool.args, key)) fail(`unexpected argument ${key}`);
  }
  for (const [key, spec] of Object.entries(tool.args)) {
    if (!Object.hasOwn(args, key)) {
      if (spec.required) fail(`${key} is required`);
      continue;
    }
    checkValue(key, spec, args[key]);
  }
  const copy = {};
  for (const key of Object.keys(tool.args)) if (Object.hasOwn(args, key)) copy[key] = args[key];
  if (
    name === 'mention_queue_ack' ||
    name === 'mention_queue_admin' ||
    name === 'assistant_turn_get' ||
    name === 'assistant_reply' ||
    name === 'assistant_progress' ||
    name === 'mention_verify'
  ) {
    const rowId = typeof copy.rowId === 'string' ? copy.rowId.trim() : '';
    const id = typeof copy.id === 'string' ? copy.id.trim() : '';
    const postId = typeof copy.postId === 'string' ? copy.postId.trim() : '';
    if (!rowId && !id && !postId) fail('id or postId is required');
    if (rowId) copy.rowId = rowId;
    if (id) copy.id = id;
    if (postId) copy.postId = postId;
    if (typeof copy.responder === 'string') copy.responder = copy.responder.trim();
  }
  if (name === 'assistant_reply') {
    if (!copy.text.trim()) fail('text is required');
  }
  if (name === 'assistant_progress') {
    if (!sanitizeProgressText(copy.text)) fail('text is required');
  }
  if (name === 'mention_queue_admin' && copy.action === 'reassign' && !copy.responder) {
    fail('responder is required');
  }
  if (name === 'mention_queue_list' && typeof copy.rule === 'string') copy.rule = copy.rule.trim();
  return copy;
}
