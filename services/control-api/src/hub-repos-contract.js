// Hub repository writes on the Axle MCP edge.
// Reads stay on the operator contract (repos_pulls and the other GET tools).
// These POSTs are hub-agent calls, and the same set for a signed-in hub-admin (no audit field;
// the token names them). Spoke principals are not offered them.
// The Control API is the authority: scope repos:write for hub agents, the hub-admin role for a
// human session, the audit line, and the merge-class gate (policies/merge-classes.yaml).

export const HUB_REPOS_POLICY_VERSION = '2026-11-05';

const AUDIT = {
  type: 'string',
  description:
    'Audit line Hub agent (Name) for Person. Required. The Control API records it on repo.write.',
};

const REPO = { type: 'string', description: 'Repository name in the org, or owner/name' };
// Issue filing and the platform-repo reads go through one path segment. A slash is rejected
// before the Control API can resolve owner/name, so callers pass the bare name.
const ISSUE_REPO = {
  type: 'string',
  description:
    'Bare repository name. Pass axle for the platform repo. Do not pass owner/name: a slash is rejected as an invalid path param. The server resolves axle to the issue-allowlist entry.',
};
const NUMBER = { type: 'string', description: 'Pull request or issue number' };

function tool(name, description, pattern, properties, required) {
  return {
    name,
    description,
    pattern,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export const HUB_REPOS_TOOLS = Object.freeze([
  tool(
    'repos_comment',
    'Comment on a pull request or issue in an allowlisted repo. target pull (default) or issue. Does not merge. Spoke agents are refused. audit is Hub agent (Name) for Person.',
    (args) =>
      args.target === 'issue'
        ? '/api/repos/:repo/issues/:number/comments'
        : '/api/repos/:repo/pulls/:number/comments',
    {
      repo: REPO,
      number: NUMBER,
      body: { type: 'string', description: 'Comment text' },
      target: { type: 'string', enum: ['pull', 'issue'] },
      audit: AUDIT,
    },
    ['repo', 'number', 'body', 'audit'],
  ),
  tool(
    'repos_issue_create',
    'Create an issue on the issue allowlist (REPOS_ISSUE_ALLOWLIST, default brightwire-ai/axle only). Pass repo as the bare name axle. owner/name is rejected (invalid path param). On by default for every hub agent and hub admin assistant, on every edge; no per-spoke opt-in. The platform applies from:<caller> (REPOS_ISSUE_FROM, default hub, so from:hub; a customer edge sets its own id, for example acme). Optional labels come from REPOS_ISSUE_LABELS (default bug, docs, enhancement, question); from:* and affects:* cannot be passed in. Optional affects is a known deployment id and is applied as affects:<id>. Title and body are secret-redacted. A customer edge also opens a hub support request. Capped at 50 per caller per UTC day (REPOS_ISSUE_DAILY_CAP). Plain spoke agents are refused; they use hub_issue_file, which is on unless SPOKE_ISSUE_ENABLED is off or the slug is opted out. A status comment on an issue labeled from:<caller> or affects:<caller> is repos_issue_comment. Does not close, merge, or push. Read the platform repo with repos_tree, repos_file, repos_search, repos_issues, and repos_issue, using the same bare repo name. audit is kept for backward compatibility only; attribution is derived server-side from the verified principal/session and caller-supplied audit strings are ignored.',
    () => '/api/repos/:repo/issues',
    {
      repo: ISSUE_REPO,
      title: { type: 'string', description: 'One line, at most 240 characters' },
      body: {
        type: 'string',
        description: 'Issue description. Redacted of secrets before it is filed.',
      },
      labels: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional labels from the allowed set. from:* and affects:* are refused here.',
      },
      affects: {
        type: 'string',
        description:
          'Optional deployment id this issue affects (affects:<id>), checked against known callers. Not a label string.',
      },
      requestId: { type: 'string', description: 'Optional hub request id the issue links back to' },
      audit: AUDIT,
    },
    ['repo', 'title', 'body', 'audit'],
  ),
  tool(
    'repos_issue_comment',
    'Post a public-safe status comment on a platform-repo issue labeled from:<caller> or affects:<caller>. Pass repo as the bare name axle and number as a string. On by default for hub and verified PLATFORM_REPOS_CALLERS edges unless REPOS_ISSUE_COMMENT_ENABLED is off, the caller is in REPOS_ISSUE_COMMENT_OPT_OUT, or a non-empty REPOS_ISSUE_COMMENT_CALLERS allowlist excludes it. The body is secret-redacted, at most 2000 characters including the attribution footer, and capped per caller per UTC day (REPOS_ISSUE_COMMENT_DAILY_CAP, default 15). A customer edge forwards the comment through the platform hub with the fleet App key it already holds. No new token and no PAT. A deployment that is neither the filer nor the affects: target is read-only and is refused. Close, reopen, relabel, assign, and edit are refused for every edge caller. Does not merge or push. audit is kept for backward compatibility only; attribution is derived server-side from the verified principal/session and caller-supplied audit strings are ignored.',
    () => '/api/repos/:repo/issues/:number/coordination',
    {
      repo: ISSUE_REPO,
      number: NUMBER,
      body: {
        type: 'string',
        description: 'Public-safe status or result. Redacted. At most 2000 characters.',
      },
      audit: AUDIT,
    },
    ['repo', 'number', 'body', 'audit'],
  ),
  tool(
    'repos_pull_open',
    'Open a pull request from a branch that already exists. draft defaults to true. This does not push commits; file changes stay on POST /api/runners. Does not merge and does not add an auto-merge policy.',
    () => '/api/repos/:repo/pulls',
    {
      repo: REPO,
      title: { type: 'string' },
      head: { type: 'string', description: 'Head branch that already exists' },
      base: { type: 'string', description: 'Base branch. Default main' },
      body: { type: 'string' },
      draft: { type: 'boolean', description: 'Default true. false opens it ready for review.' },
      audit: AUDIT,
    },
    ['repo', 'title', 'head', 'audit'],
  ),
  tool(
    'repos_pull_state',
    'Close or reopen a pull request. state is open or closed. Does not merge.',
    () => '/api/repos/:repo/pulls/:number',
    {
      repo: REPO,
      number: NUMBER,
      state: { type: 'string', enum: ['open', 'closed'] },
      audit: AUDIT,
    },
    ['repo', 'number', 'state', 'audit'],
  ),
  tool(
    'repos_pull_draft',
    'Mark a pull request as a draft. Does not merge.',
    () => '/api/repos/:repo/pulls/:number/draft',
    { repo: REPO, number: NUMBER, audit: AUDIT },
    ['repo', 'number', 'audit'],
  ),
  tool(
    'repos_pull_ready',
    'Mark a draft pull request ready for review. Does not merge. A repository that already has REVIEW_AUTO_MERGE can still merge a ready routine PR after the reviewer approves; this tool adds no auto-merge path.',
    () => '/api/repos/:repo/pulls/:number/ready',
    { repo: REPO, number: NUMBER, audit: AUDIT },
    ['repo', 'number', 'audit'],
  ),
  tool(
    'repos_pull_reviewers',
    'Request reviewers on a pull request. reviewers is a list of GitHub logins.',
    () => '/api/repos/:repo/pulls/:number/reviewers',
    {
      repo: REPO,
      number: NUMBER,
      reviewers: { type: 'array', items: { type: 'string' }, description: 'GitHub logins' },
      audit: AUDIT,
    },
    ['repo', 'number', 'reviewers', 'audit'],
  ),
  tool(
    'repos_pull_review',
    'Submit a pull-request review as the fleet GitHub App. event is APPROVE, COMMENT, or REQUEST_CHANGES. This does not merge and does not count as the hub reviewer App approval. An APPROVE on a pull request the fleet App opened is refused by GitHub.',
    () => '/api/repos/:repo/pulls/:number/reviews',
    {
      repo: REPO,
      number: NUMBER,
      event: { type: 'string', enum: ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'] },
      body: { type: 'string' },
      audit: AUDIT,
    },
    ['repo', 'number', 'event', 'audit'],
  ),
  tool(
    'repos_labels',
    'Add or remove labels on an issue or pull request. At least one of add or remove.',
    () => '/api/repos/:repo/issues/:number/labels',
    {
      repo: REPO,
      number: NUMBER,
      add: { type: 'array', items: { type: 'string' } },
      remove: { type: 'array', items: { type: 'string' } },
      audit: AUDIT,
    },
    ['repo', 'number', 'audit'],
  ),
  tool(
    'repos_pull_update_branch',
    'Update a pull request branch with its base (GitHub update-branch). expectedHeadSha pins the head. Does not push new commits.',
    () => '/api/repos/:repo/pulls/:number/update-branch',
    {
      repo: REPO,
      number: NUMBER,
      expectedHeadSha: { type: 'string', description: '40-character head sha' },
      audit: AUDIT,
    },
    ['repo', 'number', 'audit'],
  ),
  tool(
    'repos_branch_create',
    'Create a branch ref at from (a branch name or a 40-character sha). Does not push files. Push file changes through POST /api/runners.',
    () => '/api/repos/:repo/branches',
    {
      repo: REPO,
      name: { type: 'string', description: 'New branch name' },
      from: { type: 'string', description: 'Existing branch or 40-character sha' },
      audit: AUDIT,
    },
    ['repo', 'name', 'from', 'audit'],
  ),
  tool(
    'repos_pull_merge',
    "Merge a pull request by squash only when policies/merge-classes.yaml allows it. The class is recomputed from the current head. All classes require completed green checks (none failed, none pending). An explicit policy hubAgent.mergeWhenGreen grant allows hub agents to merge green, a or b without a separate review; it can never grant core. Without that grant, green and class a (yellow) need a hub-reviewer or reserved-human approval. A head GitHub reports BEHIND, with those checks already green, is updated once from the base for green or yellow and is not merged; wait for the new head's checks, then merge that sha. Class b and core are not updated automatically. Class b is refused without the explicit hub-agent grant. Core (including .github/**) is always refused for hub agents and reserved for the hub-admin human principal. This does not widen auto-merge. Spoke admin, spoke user, and tenant are refused. sha is the head you read, optional. When the base branch has a merge queue, this enqueues the pull request and reports the queue position instead of merging; a behind head is not updated first. When the repository has no merge queue, this squash-merges and says the queue is off. A failed merge group or a removal from the queue is an error and is not a direct merge.",
    () => '/api/repos/:repo/pulls/:number/merge',
    {
      repo: REPO,
      number: NUMBER,
      sha: { type: 'string', description: 'Head sha from repos_pull. Refused if the head moved.' },
      audit: AUDIT,
    },
    ['repo', 'number', 'audit'],
  ),
]);

const BY_NAME = new Map(HUB_REPOS_TOOLS.map((item) => [item.name, item]));

export function hubReposTool(name) {
  return BY_NAME.get(name) || null;
}

/** Spoke agents and tenant-bound humans do not see hub repository writes. */
export function hubReposSpokePrincipal(principal) {
  if (!principal) return false;
  if (principal.kind === 'tenant' || principal.kind === 'runner') return true;
  if (principal.role === 'spoke-admin' || principal.role === 'spoke-user') return true;
  if (typeof principal.binding === 'string' && principal.binding.startsWith('tenant:')) return true;
  return false;
}

// A signed-in hub-admin (binding hub) is offered every hub repo write, including repos_pull_merge (HP-D4).
// The token already names them, so their schema has no audit field. The audit row records
// Hub admin (<email>). Posted text uses a deployment handle and does not include that email.
// An App-posted review is still not the reserved-human GitHub approval the class-a gate needs.
// Core stays on this principal; class b additionally allows the explicit hub-agent policy grant. Spoke admin, spoke user, and tenant do not see the tools.
const HUMAN_DESCRIPTIONS = Object.freeze({
  repos_comment:
    'Comment on a pull request or issue in an allowlisted repo as yourself. target pull (default) or issue. The GitHub App posts it. The comment ends with a deployment handle (a configured display name or chat handle, or hub admin plus the deployment id), never your e-mail. The audit row names you.',
  repos_issue_create:
    'Create an issue as yourself on the issue allowlist (REPOS_ISSUE_ALLOWLIST, default brightwire-ai/axle only). Pass repo as the bare name axle. owner/name is rejected (invalid path param). On by default for this hub-admin session and for hub admin assistants on every edge; no per-spoke opt-in. The platform applies from:<caller> (REPOS_ISSUE_FROM, default from:hub; a customer edge sets its own id, for example from:acme). Optional labels come from the allowed set. Optional affects is a known deployment id. Title and body are secret-redacted. The footer names this deployment, not your e-mail, and the audit row names you. A customer edge also opens a hub support request. Capped at 50 per caller per UTC day. Plain spoke agents use hub_issue_file, which is on unless the fleet kill switch or an opt-out says otherwise. A status comment on an issue labeled from:<caller> or affects:<caller> is repos_issue_comment, which is on by default for verified callers unless opted out. Does not close, merge, or push. Read the platform repo with repos_tree, repos_file, repos_search, repos_issues, and repos_issue even when it is not on REPOS_ALLOWLIST, using the same bare repo name.',
  repos_issue_comment:
    'Post a public-safe status comment as yourself on a platform-repo issue labeled from:<caller> or affects:<caller>. Pass repo as the bare name axle and number as a string. On by default for hub and verified PLATFORM_REPOS_CALLERS edges unless REPOS_ISSUE_COMMENT_ENABLED is off, the caller is in REPOS_ISSUE_COMMENT_OPT_OUT, or a non-empty REPOS_ISSUE_COMMENT_CALLERS allowlist excludes it. The body is secret-redacted, at most 2000 characters, and capped per caller per UTC day (default 15). The footer names this deployment, not your e-mail. A customer edge forwards it through the platform hub. A deployment that is neither the filer nor the affects: target is refused. Close, reopen, relabel, assign, and edit are refused. The audit row names you.',
  repos_pull_open:
    'Open a pull request from a branch that already exists, as yourself. draft defaults to true. This does not push commits and does not merge. File changes stay on runners.',
  repos_pull_state:
    'Close or reopen a pull request as yourself. state is open or closed. Does not merge.',
  repos_pull_draft:
    'Convert a pull request to draft as yourself. The GitHub App makes the change; the audit row names you. Does not merge.',
  repos_pull_ready:
    'Mark a draft pull request ready for review as yourself. The GitHub App makes the change; the audit row names you. Does not merge and adds no auto-merge path.',
  repos_pull_reviewers:
    'Request reviewers on a pull request as yourself. reviewers is a list of GitHub logins.',
  repos_pull_review:
    'Submit a pull-request review as the fleet GitHub App, as yourself. event is APPROVE, COMMENT, or REQUEST_CHANGES. This does not merge and does not count as the reserved-human GitHub approval.',
  repos_labels:
    'Add or remove labels on a pull request or issue in an allowlisted repo as yourself. The GitHub App applies them; the audit row names you.',
  repos_pull_update_branch:
    'Update a pull request branch with its base as yourself. expectedHeadSha pins the head. Does not push new commits.',
  repos_branch_create:
    'Create a branch ref at from (a branch name or a 40-character sha) as yourself. Does not push files. Push file changes through runners.',
  repos_pull_merge:
    "Merge a pull request by squash when policies/merge-classes.yaml allows it and checks are green. The class is recomputed from the current head. The pull request must not be a draft. When policy hubAdmin.mergeWithoutApproval is true, a human hub-admin session may merge any class without a GitHub approval after green checks. Dedicated assistant accounts listed in assistantQueue.assistantAccounts never receive hubAdmin.mergeWithoutApproval and cannot merge class b or core; they require a hub-reviewer or reserved-human GitHub approval on green and class a. Otherwise green and class a (yellow) need a hub-reviewer or reserved-human GitHub approval. A head GitHub reports BEHIND, with those checks already green, is updated once from the base for green or yellow and is not merged; wait for the new head's checks, then merge that sha. Class b and core are not updated. Hub agents may merge class b only under the explicit policy hubAgent.mergeWhenGreen grant and green checks; core (including .github/**) is always refused for hub agents. This hub-admin human principal may merge class b and core. This does not widen auto-merge. Spoke admin, spoke user, and tenant are refused. When the base branch has a merge queue, this enqueues the pull request and reports the queue position instead of merging; a behind head is not updated first. When the repository has no merge queue, this squash-merges and says the queue is off. A failed merge group or a removal from the queue is an error and is not a direct merge.",
});
const HUMAN_TOOLS = new Map(
  HUB_REPOS_TOOLS.map((item) => [item.name, HUMAN_DESCRIPTIONS[item.name]]),
);
const HUMAN_GAP =
  'Hub repository writes, including repos_pull_merge, are a hub-admin human session bound to hub, or a hub agent. Spoke admin, spoke user, and tenant principals do not get them. Core stays with the hub-admin human principal; class b also allows an explicit hub-agent policy grant.';

/** Any `human` principal: the audit line does not apply, and only HUMAN_TOOLS reach the Control API. */
export function hubReposHumanPrincipal(principal) {
  return principal?.kind === 'human';
}

function hubAdminHuman(principal) {
  return (
    hubReposHumanPrincipal(principal) &&
    principal.role === 'hub-admin' &&
    principal.binding === 'hub'
  );
}

/** Hub-admin assistant client credentials or restricted assistant sessions file issues as themselves: no audit line. */
export function hubIssueFilesAsSelf(principal) {
  if (principal?.kind === 'service-account' && principal.binding === 'hub') {
    return true;
  }
  return (
    principal?.kind === 'assistant' &&
    principal.tier === 'restricted' &&
    (!principal.binding || principal.binding === 'hub')
  );
}

/** The tool as this principal sees it: humans and scoped observer tokens omit the audit field. */
function schemaFor(item, principal) {
  if (!hubReposHumanPrincipal(principal) && principal?.kind !== 'observer') return item.inputSchema;
  const properties = { ...item.inputSchema.properties };
  delete properties.audit;
  return {
    ...item.inputSchema,
    properties,
    required: item.inputSchema.required.filter((key) => key !== 'audit'),
  };
}

export function hubReposHumanTool(name) {
  return HUMAN_TOOLS.has(name) && Boolean(HUMAN_TOOLS.get(name));
}

/** True when this human session may call the tool. Spoke and non-admin humans may not. */
export function hubReposHumanMayCall(principal, name) {
  return hubAdminHuman(principal) && hubReposHumanTool(name);
}

export function hubReposCatalog(principal = null) {
  if (hubReposSpokePrincipal(principal)) return [];
  if (principal?.kind === 'observer') {
    if (principal.binding !== 'hub') return [];
    return HUB_REPOS_TOOLS.filter((item) => HUMAN_TOOLS.has(item.name)).map((item) => ({
      name: item.name,
      description: HUMAN_TOOLS.get(item.name),
      inputSchema: schemaFor(item, principal),
    }));
  }
  if (principal?.kind === 'coding-agent') {
    if (principal.binding !== 'hub') return [];
    const coderTools = new Set(['repos_issue_comment', 'repos_pull_open']);
    return HUB_REPOS_TOOLS.filter((item) => coderTools.has(item.name)).map((item) => ({
      name: item.name,
      description: HUMAN_DESCRIPTIONS[item.name] || item.description,
      inputSchema: schemaFor(item, { kind: 'human', role: 'hub-admin', binding: 'hub' }),
    }));
  }
  if (principal?.kind === 'auditor') {
    if (principal.binding !== 'hub') return [];
    const auditorTools = new Set(['repos_issue_comment']);
    return HUB_REPOS_TOOLS.filter((item) => auditorTools.has(item.name)).map((item) => ({
      name: item.name,
      description: HUMAN_DESCRIPTIONS[item.name] || item.description,
      inputSchema: schemaFor(item, { kind: 'human', role: 'hub-admin', binding: 'hub' }),
    }));
  }
  if (principal?.kind === 'assistant') {
    if (principal.tier !== 'restricted' || (principal.binding && principal.binding !== 'hub')) {
      return [];
    }
    const selfTools = new Set(['repos_issue_create', 'repos_issue_comment']);
    return HUB_REPOS_TOOLS.filter((item) => selfTools.has(item.name)).map((item) => ({
      name: item.name,
      description: HUMAN_DESCRIPTIONS[item.name],
      inputSchema: schemaFor(item, { kind: 'human', role: 'hub-admin', binding: 'hub' }),
    }));
  }
  if (principal?.kind === 'service-account') {
    if (principal.binding !== 'hub') return [];
    const selfTools = new Set(['repos_issue_create', 'repos_issue_comment']);
    return HUB_REPOS_TOOLS.filter((item) => selfTools.has(item.name)).map((item) => ({
      name: item.name,
      description: HUMAN_DESCRIPTIONS[item.name],
      inputSchema: schemaFor(item, { kind: 'human', role: 'hub-admin', binding: 'hub' }),
    }));
  }
  if (hubReposHumanPrincipal(principal)) {
    if (!hubAdminHuman(principal)) return [];
    return HUB_REPOS_TOOLS.filter((item) => HUMAN_TOOLS.has(item.name)).map((item) => ({
      name: item.name,
      description: HUMAN_TOOLS.get(item.name),
      inputSchema: schemaFor(item, principal),
    }));
  }
  const asSelf = hubIssueFilesAsSelf(principal);
  const selfTools = new Set(['repos_issue_create', 'repos_issue_comment']);
  return HUB_REPOS_TOOLS.map((item) => ({
    name: item.name,
    description:
      selfTools.has(item.name) && asSelf ? HUMAN_DESCRIPTIONS[item.name] : item.description,
    inputSchema:
      selfTools.has(item.name) && asSelf
        ? schemaFor(item, { kind: 'human', role: 'hub-admin', binding: 'hub' })
        : item.inputSchema,
  }));
}

export function hubReposWithheld(principal = null) {
  if (hubReposSpokePrincipal(principal)) {
    return HUB_REPOS_TOOLS.map((item) => ({
      name: item.name,
      gap: 'Hub repository writes are for hub agents. Spoke agents and spoke principals do not get them.',
    }));
  }
  if (hubReposHumanPrincipal(principal)) {
    const offered = new Set(hubReposCatalog(principal).map((item) => item.name));
    return HUB_REPOS_TOOLS.filter((item) => !offered.has(item.name)).map((item) => ({
      name: item.name,
      gap: HUMAN_GAP,
    }));
  }
  return [];
}

export function assertReposArguments(name, args, principal = null) {
  const item = hubReposTool(name);
  if (!item) {
    const err = new Error(`unknown hub repo tool ${name}`);
    err.code = 'invalid_params';
    throw err;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    const err = new Error('arguments must be an object');
    err.code = 'invalid_params';
    throw err;
  }
  const schema = schemaFor(item, principal);
  const allowed = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      const err = new Error(`unexpected argument ${key}`);
      err.code = 'invalid_params';
      throw err;
    }
  }
  for (const key of schema.required) {
    if (args[key] == null || args[key] === '') {
      const err = new Error(`${key} is required`);
      err.code = 'invalid_params';
      throw err;
    }
  }
  if (hubReposHumanPrincipal(principal) || principal?.kind === 'observer') return args;
  if (
    typeof args.audit !== 'string' ||
    !/^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/.test(args.audit.trim())
  ) {
    const err = new Error('audit must look like Hub agent (Name) for Person');
    err.code = 'invalid_params';
    throw err;
  }
  return args;
}

// Phase 3 GitHub Platform Extensions (opt-in, default-off via MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true').
// Kept separate from HUB_REPOS_TOOLS so default tool catalogs and hub-admin skill parity stay untouched when off.
export const GITHUB_PLATFORM_EXTENSIONS_POLICY_VERSION = '2026-12-19';

const EXT_SHA_RE = /^[0-9a-f]{40}$/i;
const EXT_AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;

function extTool(name, tier, description, properties, required) {
  return {
    name,
    tier,
    description,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export const GITHUB_EXTENSION_TOOLS = Object.freeze([
  extTool(
    'repos_projects',
    'read',
    'Read GitHub Projects v2 fields and items for an allowlisted repository via GraphQL. Secret-redacted and bounded. Requires repos:read on REPOS_ALLOWLIST repos.',
    {
      repo: REPO,
      projectNumber: {
        type: 'integer',
        minimum: 1,
        description: 'Optional Project v2 number to fetch items and fields for',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Maximum projects or items to return (1..50, default 20)',
      },
      cursor: { type: 'string', description: 'Optional GraphQL pagination cursor' },
    },
    ['repo'],
  ),
  extTool(
    'repos_sub_issues',
    'mixed',
    'List sub-issues (action list, default, repos:read) or opt-in link an existing sub-issue within the same allowlisted repository (action link, requires repos:write and GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED).',
    {
      repo: REPO,
      number: NUMBER,
      action: {
        type: 'string',
        enum: ['list', 'link'],
        description: 'list (default) or link (requires repos:write + opt-in)',
      },
      subIssueNumber: {
        type: 'integer',
        minimum: 1,
        description: 'Existing issue number in the same repo to link when action is link',
      },
      page: { type: 'integer', minimum: 1, maximum: 100 },
      perPage: { type: 'integer', minimum: 1, maximum: 50 },
      audit: AUDIT,
    },
    ['repo', 'number'],
  ),
  extTool(
    'repos_check_run',
    'write',
    'Create or update a bounded check run status on a commit SHA in an allowlisted repository. Never bypasses required CI or SF-P3 independent-review gates. Requires repos:write (hub-admin or hub-agent).',
    {
      repo: REPO,
      checkRunId: {
        type: 'integer',
        minimum: 1,
        description: 'Optional existing check run id to update via PATCH',
      },
      name: { type: 'string', description: 'Check run name (required when creating)' },
      headSha: {
        type: 'string',
        description: '40-character commit sha (required when creating)',
      },
      status: { type: 'string', enum: ['queued', 'in_progress', 'completed'] },
      conclusion: {
        type: 'string',
        enum: [
          'success',
          'failure',
          'neutral',
          'cancelled',
          'skipped',
          'timed_out',
          'action_required',
        ],
      },
      title: { type: 'string', description: 'Optional bounded output title (<= 200 chars)' },
      summary: { type: 'string', description: 'Optional bounded output summary (<= 2000 chars)' },
      text: { type: 'string', description: 'Optional bounded output text (<= 4000 chars)' },
      detailsUrl: { type: 'string', description: 'Optional https:// details URL' },
      externalId: { type: 'string', description: 'Optional external correlation id' },
      audit: AUDIT,
    },
    ['repo', 'status'],
  ),
  extTool(
    'repos_deployments',
    'read',
    'List bounded deployments and deployment statuses for an allowlisted repository. Secret-redacted and payload-stripped. Requires repos:read.',
    {
      repo: REPO,
      environment: { type: 'string', description: 'Optional environment filter' },
      ref: { type: 'string', description: 'Optional git ref or sha filter' },
      deploymentId: {
        type: 'integer',
        minimum: 1,
        description: 'Optional deployment id to fetch statuses for',
      },
      page: { type: 'integer', minimum: 1, maximum: 100 },
      perPage: { type: 'integer', minimum: 1, maximum: 20 },
    },
    ['repo'],
  ),
  extTool(
    'repos_discussions',
    'read',
    'List GitHub Discussions or read one discussion with bounded comments via GraphQL for an allowlisted repository. Secret-redacted. Requires repos:read.',
    {
      repo: REPO,
      discussionNumber: {
        type: 'integer',
        minimum: 1,
        description: 'Optional discussion number to read comments for',
      },
      categoryId: { type: 'string', description: 'Optional GraphQL discussion category node id' },
      limit: { type: 'integer', minimum: 1, maximum: 30 },
      cursor: { type: 'string', description: 'Optional GraphQL pagination cursor' },
    },
    ['repo'],
  ),
]);

const EXT_BY_NAME = new Map(GITHUB_EXTENSION_TOOLS.map((item) => [item.name, item]));

export function githubExtensionTool(name) {
  return EXT_BY_NAME.get(name) || null;
}

export function githubExtensionsEdgeFlags(env = process.env) {
  return {
    enabled: env?.MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true',
  };
}

function extReadOnlyPrincipal(principal) {
  return (
    hubReposHumanPrincipal(principal) || principal?.kind === 'observer' || principal?.kind === 'hub'
  );
}

function extSchemaFor(item, principal) {
  const omitAudit = extReadOnlyPrincipal(principal) || !item.inputSchema.properties.audit;
  if (!omitAudit) return item.inputSchema;
  const properties = { ...item.inputSchema.properties };
  delete properties.audit;
  return {
    ...item.inputSchema,
    properties,
    required: item.inputSchema.required.filter((key) => key !== 'audit'),
  };
}

export function githubExtensionsMayCall(
  principal,
  _env = process.env,
  toolName = null,
  args = null,
) {
  if (!principal || typeof principal !== 'object') return false;
  if (hubReposSpokePrincipal(principal)) return false;
  if (
    principal.kind === 'coding-agent' ||
    principal.kind === 'auditor' ||
    principal.kind === 'assistant'
  ) {
    return false;
  }
  const isWriteAction =
    toolName === 'repos_check_run' || (toolName === 'repos_sub_issues' && args?.action === 'link');
  if (principal.kind === 'observer') {
    if (principal.binding !== 'hub') return false;
    if (isWriteAction) return false;
    return Array.isArray(principal.scopes) && principal.scopes.includes('repos:read');
  }
  if (principal.kind === 'human') {
    return principal.role === 'hub-admin' && principal.binding === 'hub';
  }
  if (principal.kind === 'hub') return true;
  if (principal.kind === 'hub-agent') {
    if (principal.binding && principal.binding !== 'hub') return false;
    const scopes = Array.isArray(principal.scopes) ? principal.scopes : [];
    return isWriteAction ? scopes.includes('repos:write') : scopes.includes('repos:read');
  }
  return false;
}

export function githubExtensionsCatalog(env = process.env, principal = null) {
  const flags = githubExtensionsEdgeFlags(env);
  if (!flags.enabled) return [];
  return GITHUB_EXTENSION_TOOLS.filter((item) =>
    githubExtensionsMayCall(principal, env, item.name),
  ).map((item) => ({
    name: item.name,
    description: item.description,
    inputSchema: extSchemaFor(item, principal),
  }));
}

export function githubExtensionsCapability(env = process.env, principal = null) {
  const flags = githubExtensionsEdgeFlags(env);
  return {
    policyVersion: GITHUB_PLATFORM_EXTENSIONS_POLICY_VERSION,
    enabled: flags.enabled,
    tools: GITHUB_EXTENSION_TOOLS.map((item) => ({
      name: item.name,
      tier: item.tier,
      advertised: flags.enabled && githubExtensionsMayCall(principal, env, item.name),
    })),
  };
}

function invalidExtParam(message) {
  const err = new Error(message);
  err.code = 'invalid_params';
  return err;
}

export function assertGithubExtensionArguments(name, args, principal = null) {
  const item = githubExtensionTool(name);
  if (!item) throw invalidExtParam(`unknown github extension tool ${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw invalidExtParam('arguments must be an object');
  }
  const schema = extSchemaFor(item, principal);
  const allowed = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw invalidExtParam(`unexpected argument ${key}`);
  }
  for (const key of schema.required) {
    if (args[key] == null || args[key] === '') throw invalidExtParam(`${key} is required`);
  }
  const repo = typeof args.repo === 'string' ? args.repo.trim() : '';
  if (!repo || repo.includes('/')) {
    throw invalidExtParam('repo must be a bare repository name without a slash');
  }
  const out = { ...args, repo };
  if (name === 'repos_sub_issues') {
    const action = args.action == null ? 'list' : String(args.action).trim();
    if (action !== 'list' && action !== 'link') {
      throw invalidExtParam('action must be list or link');
    }
    const number = String(args.number ?? '').trim();
    if (!/^[1-9]\d*$/.test(number)) throw invalidExtParam('number must be a positive integer');
    out.action = action;
    out.number = number;
    if (action === 'link') {
      if (!Number.isInteger(args.subIssueNumber) || args.subIssueNumber < 1) {
        throw invalidExtParam('subIssueNumber must be a positive integer when action is link');
      }
      if (!extReadOnlyPrincipal(principal)) {
        if (typeof args.audit !== 'string' || !EXT_AUDIT_RE.test(args.audit.trim())) {
          throw invalidExtParam('audit must look like Hub agent (Name) for Person');
        }
      }
    }
    return out;
  }
  if (name === 'repos_check_run') {
    if (!args.checkRunId) {
      if (typeof args.name !== 'string' || !args.name.trim()) {
        throw invalidExtParam('name is required when creating a check run');
      }
      if (typeof args.headSha !== 'string' || !EXT_SHA_RE.test(args.headSha.trim())) {
        throw invalidExtParam('headSha must be a 40-character hex sha');
      }
    } else if (!Number.isInteger(args.checkRunId) || args.checkRunId < 1) {
      throw invalidExtParam('checkRunId must be a positive integer');
    }
    if (!['queued', 'in_progress', 'completed'].includes(String(args.status || ''))) {
      throw invalidExtParam('status must be queued, in_progress, or completed');
    }
    if (args.status === 'completed' && !args.conclusion) {
      throw invalidExtParam('conclusion is required when status is completed');
    }
    if (!extReadOnlyPrincipal(principal)) {
      if (typeof args.audit !== 'string' || !EXT_AUDIT_RE.test(args.audit.trim())) {
        throw invalidExtParam('audit must look like Hub agent (Name) for Person');
      }
    }
  }
  return out;
}
