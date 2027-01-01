// Spoke repository access: every spoke has a per-spoke repository policy (SPOKE_REPO_DEFAULTS,
// SPOKE_REPO_POLICIES, plus its own RUNNER_TENANT_REPOS content repositories when
// includeOwnContentRepos is enabled) and accesses GitHub only through the hub's fleet App
// (repos.js), never holding a GitHub credential. Pure module: no I/O. The Control API route
// (spoke-issue.js) is the authority: issue filing defaults to SPOKE_ISSUE_REPO (default axle),
// the from:<spoke> label is applied server-side, filing is on unless SPOKE_ISSUE_ENABLED is off
// or the slug is in SPOKE_ISSUE_OPT_OUT, the daily cap (SPOKE_ISSUE_DAILY_CAP, default 10) is
// enforced there, bodies are redacted, and every filed issue is linked to a hub `support`
// request. Core defaults admit only the platform repo (brightwire-ai/axle) plus each spoke's own
// content repositories (isolated from every other spoke). Any repository outside a spoke's
// effective policy is refused (403) and is never answered with the platform object of the same
// number. Coordination writes are comments, editing/deleting own comments, and existing labels.
// Elevated writes (pull draft/ready, reviews, issue/pull state) are default-denied unless
// explicitly granted in SPOKE_REPO_POLICIES. Pushes, branch/ref writes, pull merges, and
// repository settings stay refused for spokes.

export const SPOKE_ISSUE_POLICY_VERSION = '2026-12-16.1';
export const SPOKE_ISSUE_FILE_TOOL = 'hub_issue_file';
export const SPOKE_ISSUE_STATUS_TOOL = 'hub_issue_status';
export const SPOKE_REPO_TREE_TOOL = 'hub_repo_tree';
export const SPOKE_REPO_FILE_TOOL = 'hub_repo_file';
export const SPOKE_REPO_SEARCH_TOOL = 'hub_repo_search';
export const SPOKE_ISSUES_TOOL = 'hub_issues';
export const SPOKE_ISSUE_GET_TOOL = 'hub_issue';
export const SPOKE_PULL_TOOL = 'hub_repo_pull';
export const SPOKE_PULL_DIFF_TOOL = 'hub_repo_pull_diff';
export const SPOKE_ISSUE_COMMENTS_TOOL = 'hub_repo_comments';
export const SPOKE_COMMENT_TOOL = 'hub_repo_comment';
export const SPOKE_COMMENT_CREATE_TOOL = 'hub_repo_comment_create';
export const SPOKE_COMMENT_UPDATE_TOOL = 'hub_repo_comment_update';
export const SPOKE_COMMENT_DELETE_TOOL = 'hub_repo_comment_delete';
export const SPOKE_LABELS_TOOL = 'hub_repo_labels';
export const SPOKE_ISSUE_TOOLS = Object.freeze([
  SPOKE_ISSUE_FILE_TOOL,
  SPOKE_ISSUE_STATUS_TOOL,
  SPOKE_REPO_TREE_TOOL,
  SPOKE_REPO_FILE_TOOL,
  SPOKE_REPO_SEARCH_TOOL,
  SPOKE_ISSUES_TOOL,
  SPOKE_ISSUE_GET_TOOL,
  SPOKE_PULL_TOOL,
  SPOKE_PULL_DIFF_TOOL,
  SPOKE_ISSUE_COMMENTS_TOOL,
  SPOKE_COMMENT_TOOL,
  SPOKE_COMMENT_CREATE_TOOL,
  SPOKE_COMMENT_UPDATE_TOOL,
  SPOKE_COMMENT_DELETE_TOOL,
  SPOKE_LABELS_TOOL,
]);
/** Audit ops that spend the per-spoke coordination-write cap. Filing stays on spoke-issue. */
export const SPOKE_WRITE_OPS = Object.freeze([
  'spoke-comment',
  'spoke-comment-edit',
  'spoke-comment-delete',
  'spoke-labels',
  'spoke-pull-draft',
  'spoke-pull-ready',
  'spoke-pull-review',
  'spoke-issue-state',
  'spoke-pull-state',
]);
/** Named refusals. These are not routes and not tools. */
export const SPOKE_REFUSED_WRITES = Object.freeze([
  'push',
  'branch',
  'ref',
  'pull-create',
  'pull-update',
  'pull-merge',
  'review',
  'approval',
  'settings',
]);
export const SPOKE_ISSUE_DEFAULT_REPO = 'axle';
export const SPOKE_ISSUE_DEFAULT_DAILY_CAP = 10;
/** Payload key on the linked support request that marks a spoke-filed issue. */
export const SPOKE_ISSUE_MARKER = 'hubIssue';
/** Matches summary in requests.js (3-500 chars). */
const SUMMARY_MAX = 500;

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

/** True when this principal is a spoke (the only audience for the spoke issue tools). */
export function spokeIssuePrincipal(principal) {
  if (!principal) return false;
  if (principal.kind === 'tenant' || principal.kind === 'runner') return true;
  if (principal.role === 'spoke-admin' || principal.role === 'spoke-user') return true;
  if (typeof principal.binding === 'string' && principal.binding.startsWith('tenant:')) return true;
  return false;
}

/**
 * Hub agents and hub admin assistants file issues on every edge with repos_issue_create.
 * A hub-admin human is bound to hub. A hub-admin service account (the assistant's client
 * credentials) is the same binding with no email. Plain spoke agents are not these callers:
 * they use hub_issue_file, which is on unless the fleet kill switch or an opt-out says otherwise.
 */
export function hubIssueCaller(principal) {
  if (!principal) return false;
  if (principal.kind === 'hub' || principal.kind === 'hub-agent') return true;
  if (principal.kind === 'mcp-github' && principal.slug === 'hub' && principal.binding === 'hub')
    return true;
  if (principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
    return true;
  if (principal.kind === 'service-account' && principal.binding === 'hub') return true;
  if (
    principal.kind === 'assistant' &&
    principal.tier === 'restricted' &&
    principal.binding === 'hub'
  )
    return true;
  return false;
}

/** The spoke slug this principal files for, or null (not a spoke principal). */
export function spokeIssueSlug(principal) {
  if (!spokeIssuePrincipal(principal)) return null;
  if (typeof principal.slug === 'string' && SLUG_RE.test(principal.slug)) return principal.slug;
  const binding =
    typeof principal.binding === 'string' && principal.binding.startsWith('tenant:')
      ? principal.binding.slice('tenant:'.length)
      : '';
  return SLUG_RE.test(binding) ? binding : null;
}

export function spokeIssueFileTool() {
  return {
    name: SPOKE_ISSUE_FILE_TOOL,
    description:
      'File one issue on the platform repo (REPOS_ISSUE_ALLOWLIST, default brightwire-ai/axle) so the maintainer can fix or answer it. No GitHub credential is held or needed: the hub files it through its fleet GitHub App. The repo is fixed; do not name one. The issue carries the from:<spoke> label, the body is redacted of secrets, and a hub support request is opened and linked so the hub can triage it. On for every spoke unless SPOKE_ISSUE_ENABLED is off or this slug is in SPOKE_ISSUE_OPT_OUT. Per-spoke daily cap applies. Hub agents and hub admin assistants use repos_issue_create instead. Read what this spoke filed with hub_issue_status. This does not comment, open a pull request, push, or merge. A follow-up is another issue or the linked support request.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'One line, at most 240 characters' },
        body: {
          type: 'string',
          description:
            'What happened, what you expected, what you tried. Redacted of secrets before it is filed.',
        },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
  };
}

export function spokeIssueStatusTool() {
  return {
    name: SPOKE_ISSUE_STATUS_TOOL,
    description:
      'Read the issues this spoke filed on the platform repo and the hub support request each one is linked to, including filings that have since been closed. Read-only, this spoke only. Open issues from every caller are hub_issues.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  };
}

function readTool(name, description, properties, required = []) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export function spokeRepoTreeTool() {
  return readTool(
    SPOKE_REPO_TREE_TOOL,
    'List one directory of the platform repo (REPOS_ISSUE_ALLOWLIST, default brightwire-ai/axle). The repo is fixed; do not name one. Read-only, through the fleet GitHub App. No GitHub credential is held. path is optional (the repository root when omitted). ref defaults to main.',
    {
      path: { type: 'string', description: 'Directory path. Empty is the repository root.' },
      ref: { type: 'string', description: 'Branch, tag, or commit. Default main.' },
    },
  );
}

export function spokeRepoFileTool() {
  return readTool(
    SPOKE_REPO_FILE_TOOL,
    'Read one text file from the platform repo. The repo is fixed. Secret-shaped text is redacted. Binary files are refused. Read-only. path is required. ref defaults to main.',
    {
      path: { type: 'string', description: 'File path inside the platform repo.' },
      ref: { type: 'string', description: 'Branch, tag, or commit. Default main.' },
    },
    ['path'],
  );
}

export function spokeRepoSearchTool() {
  return readTool(
    SPOKE_REPO_SEARCH_TOOL,
    'Search code in the platform repo. The repo is fixed. q must not carry a repo:, org:, user:, or owner: qualifier. Issue lookup is hub_issues, not this tool. Read-only.',
    { q: { type: 'string', description: 'Code search query, one line, at most 200 characters.' } },
    ['q'],
  );
}

const REPO_ARG = {
  type: 'string',
  description:
    'Optional owner/name or bare name authorized by this spoke policy (SPOKE_REPO_DEFAULTS, SPOKE_REPO_POLICIES, and this spoke own content repositories; default is the platform repo brightwire-ai/axle). Omitted is the platform repo. An unauthorized name is refused and never falls back to the platform object.',
};

export function spokeIssuesTool() {
  return readTool(
    SPOKE_ISSUES_TOOL,
    'List open issues. The platform repo omits pull requests. Pass repo to read another repository authorized for this spoke and that list includes pull requests. Closed platform issues are not listed; the ones this spoke filed are hub_issue_status. Read-only. page, perPage, and cursor (for filtered continuation responses) optional.',
    {
      repo: REPO_ARG,
      page: { type: 'integer', description: 'Page, from 1. Default 1.' },
      perPage: { type: 'integer', description: 'Page size, 1 to 100. Default 30.' },
      cursor: {
        type: 'string',
        description: 'Optional opaque continuation cursor returned as nextCursor.',
      },
    },
  );
}

export function spokeIssueGetTool() {
  return readTool(
    SPOKE_ISSUE_GET_TOOL,
    'Read one issue or pull request by number. On the platform repo an open issue is readable, a closed issue is readable only when this spoke filed it, and a pull request returns title, body, state, head SHA, and branch. Pass repo for another repository authorized for this spoke. A named repository outside this spoke policy is refused and is never replaced with the platform object. Read-only. This does not comment, push, or merge.',
    {
      number: { type: 'integer', description: 'Issue or pull-request number.' },
      repo: REPO_ARG,
    },
    ['number'],
  );
}

export function spokePullTool() {
  return readTool(
    SPOKE_PULL_TOOL,
    'Read one pull request: title, body, state, head SHA, head branch, and base. Pass repo for an allowlisted repository. Omitted is the platform repo (axle). A repository that is not on the allowlist is refused and is never replaced with the platform object. Read-only. The diff is hub_repo_pull_diff. This does not open, update, or merge a pull request.',
    {
      number: { type: 'integer', description: 'Pull-request number.' },
      repo: REPO_ARG,
    },
    ['number'],
  );
}

export function spokePullDiffTool() {
  return readTool(
    SPOKE_PULL_DIFF_TOOL,
    'Read the unified diff of one pull request. The diff is capped and secret-redacted. Pass repo for an allowlisted repository. Omitted is the platform repo. Read-only.',
    {
      number: { type: 'integer', description: 'Pull-request number.' },
      repo: REPO_ARG,
    },
    ['number'],
  );
}

export function spokeIssueCommentsTool() {
  return readTool(
    SPOKE_ISSUE_COMMENTS_TOOL,
    'Read comments on one issue or pull request by number, including review comments on a pull request. Pass repo for an allowlisted repository. Omitted is the platform repo. Read-only. This does not post a comment.',
    {
      number: { type: 'integer', description: 'Issue or pull-request number.' },
      repo: REPO_ARG,
      page: { type: 'integer', description: 'Page, from 1. Default 1.' },
      perPage: { type: 'integer', description: 'Page size, 1 to 100. Default 100.' },
    },
    ['number'],
  );
}

export function spokeCommentTool() {
  return readTool(
    SPOKE_COMMENT_TOOL,
    'Read one issue or pull-request comment by comment id. The lookup stays in the named repository (the platform repo when repo is omitted) and does not fall back to another repository. Read-only. Posting is hub_repo_comment_create.',
    {
      id: { type: 'integer', description: 'GitHub comment id.' },
      repo: REPO_ARG,
    },
    ['id'],
  );
}

const WRITE_REPO_ARG = {
  type: 'string',
  description:
    'Optional owner/name or bare name authorized for writes by this spoke policy (SPOKE_REPO_DEFAULTS, SPOKE_REPO_POLICIES, and this spoke own content repositories). Omitted is the platform repo. An unauthorized name is refused and never writes the platform object.',
};

export function spokeCommentFooter(slug, persona, edge = null) {
  const who = spokeIssuePersona(persona);
  const agent = who ? ` (persona ${who})` : '';
  // A write forwarded by a customer edge names the verified edge, which the hub authenticated.
  const via = edge ? ` via edge ${edge}` : '';
  return `— spoke ${slug}${agent}${via}, via Axle MCP`;
}

const SPOKE_FOOTER_RE = /\n*— spoke [^\n]*via Axle MCP\s*$/;

/** Drop one trailing spoke attribution line so an edit does not stack footers. */
export function stripSpokeCommentFooter(text) {
  return String(text || '')
    .replace(SPOKE_FOOTER_RE, '')
    .trimEnd();
}

export function spokeWriteRefusal(action) {
  const name = String(action || '')
    .trim()
    .toLowerCase();
  if (!SPOKE_REFUSED_WRITES.includes(name)) return null;
  return `spoke agents cannot ${name}; pushes, branch and ref writes, pull-request create, update, and merge, reviews and approvals, and repository settings stay refused`;
}

export function spokeCommentCreateTool() {
  return readTool(
    SPOKE_COMMENT_CREATE_TOOL,
    'Post one comment on an issue or pull request in an allowlisted repository. Comments on pull requests use the issues API. The hub posts it with the fleet GitHub App. No PAT is held. The body is secret-redacted and ends with a footer naming this spoke and agent. Audited as repo.write op spoke-comment. Per-spoke daily cap applies (SPOKE_ISSUE_DAILY_CAP). This does not push, open a pull request, review, or merge.',
    {
      number: { type: 'integer', description: 'Issue or pull-request number.' },
      body: { type: 'string', description: 'Comment text. Redacted before it is posted.' },
      repo: WRITE_REPO_ARG,
    },
    ['number', 'body'],
  );
}

export function spokeCommentUpdateTool() {
  return readTool(
    SPOKE_COMMENT_UPDATE_TOOL,
    'Edit one issue or pull-request comment this spoke created. Another author, including another spoke, is refused. The body is secret-redacted and the spoke footer is kept. Audited as repo.write op spoke-comment-edit. The same daily cap as other coordination writes applies.',
    {
      id: { type: 'integer', description: 'GitHub comment id this spoke created.' },
      body: { type: 'string', description: 'Replacement comment text.' },
      repo: WRITE_REPO_ARG,
    },
    ['id', 'body'],
  );
}

export function spokeCommentDeleteTool() {
  return readTool(
    SPOKE_COMMENT_DELETE_TOOL,
    'Delete one issue or pull-request comment this spoke created. Another author is refused. Audited as repo.write op spoke-comment-delete. The same daily cap as other coordination writes applies.',
    {
      id: { type: 'integer', description: 'GitHub comment id this spoke created.' },
      repo: WRITE_REPO_ARG,
    },
    ['id'],
  );
}

export function spokeLabelsTool() {
  return readTool(
    SPOKE_LABELS_TOOL,
    'Add or remove labels that already exist on an allowlisted repository, on an issue or a pull request. from: and affects: labels are refused. A label the repository does not already have is refused, so this does not create labels. Audited as repo.write op spoke-labels. The same daily cap applies. This does not close, review, or merge.',
    {
      number: { type: 'integer', description: 'Issue or pull-request number.' },
      add: {
        type: 'array',
        items: { type: 'string' },
        description: 'Labels to add. Each must already exist on the repository.',
      },
      remove: {
        type: 'array',
        items: { type: 'string' },
        description: 'Labels to remove.',
      },
      repo: WRITE_REPO_ARG,
    },
    ['number'],
  );
}

export function spokeIssueCatalog(principal = null) {
  return spokeIssuePrincipal(principal)
    ? [
        spokeIssueFileTool(),
        spokeIssueStatusTool(),
        spokeRepoTreeTool(),
        spokeRepoFileTool(),
        spokeRepoSearchTool(),
        spokeIssuesTool(),
        spokeIssueGetTool(),
        spokePullTool(),
        spokePullDiffTool(),
        spokeIssueCommentsTool(),
        spokeCommentTool(),
        spokeCommentCreateTool(),
        spokeCommentUpdateTool(),
        spokeCommentDeleteTool(),
        spokeLabelsTool(),
      ]
    : [];
}

const SPOKE_READ_FIELDS = Object.freeze({
  [SPOKE_REPO_TREE_TOOL]: { optional: ['path', 'ref'], required: [], integers: [] },
  [SPOKE_REPO_FILE_TOOL]: { optional: ['path', 'ref'], required: ['path'], integers: [] },
  [SPOKE_REPO_SEARCH_TOOL]: { optional: ['q'], required: ['q'], integers: [] },
  [SPOKE_ISSUES_TOOL]: {
    optional: ['page', 'perPage', 'cursor', 'repo'],
    required: [],
    integers: ['page', 'perPage'],
  },
  [SPOKE_ISSUE_GET_TOOL]: {
    optional: ['number', 'repo'],
    required: ['number'],
    integers: ['number'],
  },
  [SPOKE_PULL_TOOL]: { optional: ['number', 'repo'], required: ['number'], integers: ['number'] },
  [SPOKE_PULL_DIFF_TOOL]: {
    optional: ['number', 'repo'],
    required: ['number'],
    integers: ['number'],
  },
  [SPOKE_ISSUE_COMMENTS_TOOL]: {
    optional: ['number', 'repo', 'page', 'perPage'],
    required: ['number'],
    integers: ['number', 'page', 'perPage'],
  },
  [SPOKE_COMMENT_TOOL]: { optional: ['id', 'repo'], required: ['id'], integers: ['id'] },
});

const SPOKE_WRITE_FIELDS = Object.freeze({
  [SPOKE_COMMENT_CREATE_TOOL]: {
    optional: ['number', 'body', 'repo'],
    required: ['number', 'body'],
    integers: ['number'],
    lists: [],
  },
  [SPOKE_COMMENT_UPDATE_TOOL]: {
    optional: ['id', 'body', 'repo'],
    required: ['id', 'body'],
    integers: ['id'],
    lists: [],
  },
  [SPOKE_COMMENT_DELETE_TOOL]: {
    optional: ['id', 'repo'],
    required: ['id'],
    integers: ['id'],
    lists: [],
  },
  [SPOKE_LABELS_TOOL]: {
    optional: ['number', 'repo', 'add', 'remove'],
    required: ['number'],
    integers: ['number'],
    lists: ['add', 'remove'],
  },
});

function labelList(key, value) {
  if (!Array.isArray(value)) throw invalid(`${key} must be a list of strings`);
  if (value.length > 20) throw invalid(`${key} has too many labels`);
  return value.map((item) => {
    if (typeof item !== 'string') throw invalid(`${key} must be a list of strings`);
    const s = item.trim();
    if (!s || s.length > 50 || /[\r\n]/.test(item)) throw invalid(`${key} has an invalid label`);
    return s;
  });
}

/** Validate tool arguments. Throws { message, code: 'invalid_params' } shaped for the edge. */
export function assertSpokeIssueArguments(name, args) {
  if (name === SPOKE_ISSUE_STATUS_TOOL) {
    if (args != null && (typeof args !== 'object' || Array.isArray(args)))
      throw invalid('arguments must be an object');
    return {};
  }
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw invalid('arguments must be an object');
  if (name === SPOKE_ISSUE_FILE_TOOL) {
    for (const key of Object.keys(args)) {
      if (key !== 'title' && key !== 'body') throw invalid(`unexpected argument ${key}`);
    }
    for (const key of ['title', 'body']) {
      if (args[key] == null || args[key] === '') throw invalid(`${key} is required`);
    }
    if (typeof args.title !== 'string' || typeof args.body !== 'string')
      throw invalid('title and body must be strings');
    return { title: args.title, body: args.body };
  }
  const write = SPOKE_WRITE_FIELDS[name];
  if (write) return assertSpokeWriteArguments(name, args, write);
  const fields = SPOKE_READ_FIELDS[name];
  if (!fields) throw invalid(`unknown spoke issue tool ${name}`);
  const allowed = new Set(fields.optional);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw invalid(`unexpected argument ${key}`);
  }
  const out = {};
  for (const key of fields.optional) {
    if (args[key] == null || args[key] === '') continue;
    out[key] = args[key];
  }
  for (const key of fields.required) {
    if (out[key] == null || out[key] === '') throw invalid(`${key} is required`);
  }
  const integers = new Set(fields.integers || []);
  for (const key of Object.keys(out)) {
    if (!integers.has(key)) {
      if (typeof out[key] !== 'string') throw invalid(`${key} must be a string`);
      continue;
    }
    const n = Number(out[key]);
    if (!Number.isInteger(n)) throw invalid(`${key} must be an integer`);
    out[key] = n;
  }
  return out;
}

function assertSpokeWriteArguments(name, args, fields) {
  const allowed = new Set(fields.optional);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw invalid(`unexpected argument ${key}`);
  }
  const lists = new Set(fields.lists || []);
  const integers = new Set(fields.integers || []);
  const out = {};
  for (const key of fields.optional) {
    if (args[key] == null || args[key] === '') continue;
    if (lists.has(key)) {
      const list = labelList(key, args[key]);
      if (list.length) out[key] = list;
      continue;
    }
    out[key] = args[key];
  }
  for (const key of fields.required) {
    if (out[key] == null || out[key] === '') throw invalid(`${key} is required`);
  }
  if (name === SPOKE_LABELS_TOOL && !out.add && !out.remove)
    throw invalid('add or remove is required');
  for (const key of Object.keys(out)) {
    if (lists.has(key)) continue;
    if (integers.has(key)) {
      const n = Number(out[key]);
      if (!Number.isInteger(n)) throw invalid(`${key} must be an integer`);
      out[key] = n;
      continue;
    }
    if (typeof out[key] !== 'string') throw invalid(`${key} must be a string`);
  }
  return out;
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid_params' });
}

/**
 * One-at-a-time gate for a caller key. Overlapping filings on one process share a bucket;
 * a second replica can still overlap. The previous call's rejection does not block the next.
 */
export function chainLock(map, key, fn) {
  const id = String(key);
  const prev = map.get(id) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  map.set(id, tail);
  return prev
    .catch(() => {})
    .then(fn)
    .finally(() => {
      release();
      if (map.get(id) === tail) map.delete(id);
    });
}

/** UTC day start (ms), the same window the blocker cap uses. */
export function utcDayStartMs(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Daily cap over the spoke's support rows already stored. A row counts when its payload carries the
 * hubIssue marker and it was filed in the current UTC day. Blocked means "at or over the cap".
 */
export function assessSpokeIssueCap(
  rows,
  { cap = SPOKE_ISSUE_DEFAULT_DAILY_CAP, now = Date.now() } = {},
) {
  const start = utcDayStartMs(now);
  const filed = (Array.isArray(rows) ? rows : []).filter(
    (row) => row?.payload && typeof row.payload[SPOKE_ISSUE_MARKER] === 'object',
  );
  const today = filed.filter((row) => new Date(row.createdAt).getTime() >= start);
  const limit = Math.max(1, Number(cap) || 0);
  return { blocked: today.length >= limit, filedToday: today.length, cap: limit };
}

/** Read-only status rows: one per support request linked to a spoke-filed issue, oldest first. */
export function spokeIssueStatusRows(rows) {
  const time = (value) => {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
  };
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row?.payload && typeof row.payload[SPOKE_ISSUE_MARKER] === 'object')
    .map((row) => {
      const issue = row.payload[SPOKE_ISSUE_MARKER];
      return {
        requestId: row.id,
        requestStatus: row.status,
        repo: typeof issue.repo === 'string' ? issue.repo : null,
        number: Number(issue.number) || null,
        url: typeof issue.url === 'string' ? issue.url : null,
        filedBy: typeof issue.filedBy === 'string' ? issue.filedBy : null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    })
    .sort((a, b) => time(a.createdAt) - time(b.createdAt));
}

/** Summary for the linked support request: short, redacted by the caller, always inside 3-500 chars. */
export function spokeIssueSummary(title, number) {
  const base = String(title || '')
    .replace(/\s+/g, ' ')
    .trim();
  const head = `Issue #${number}: ${base}`;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  return head.length > SUMMARY_MAX ? head.slice(0, SUMMARY_MAX - 1) + '…' : head;
}

/** Persona header value, or null. The tenant principal carries the persona the sidecar forwarded. */
export function spokeIssuePersona(persona) {
  const s = String(persona || '')
    .trim()
    .toLowerCase();
  return PERSONA_RE.test(s) ? s : null;
}
