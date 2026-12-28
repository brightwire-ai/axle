// Shared contract for governed local CLI coding agents (`claude-code`, `antigravity`)
// and the read-only independent auditor (`grok-bot`) across Control API and mcp-axle (#2328, #2285).
// Off by default: only Keycloak service accounts explicitly listed in CODING_AGENT_CLIENTS /
// MCP_AXLE_CODING_AGENT_CLIENTS map to these lanes, and they never receive hub-admin or coreApproval.

export const CODING_AGENT_KIND = 'coding-agent';
export const AUDITOR_KIND = 'auditor';
export const CODING_AGENT_ROLE = 'coding-agent';
export const AUDITOR_ROLE = 'independent-auditor';

export const AGENT_LANES = Object.freeze([CODING_AGENT_KIND, AUDITOR_KIND]);

export const SAFE_AGENT_TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SAFE_CLIENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/;

export const CODING_AGENT_SCOPES = Object.freeze([
  'agent-profile:read',
  'agent-git:push',
  'repos:read',
  'docs:read',
]);

export const AUDITOR_SCOPES = Object.freeze([
  'agent-profile:read',
  'repos:read',
  'docs:read',
  'diagnostics:read',
  'tenants:read',
]);

// Explicit MCP tool allowlists enforced by mcp-axle/src/allowed-tools.js.
// Coding agents may read repo/docs state, fetch their profile, mint a branch-scoped push token
// (when enabled), comment on issues, and open forced-draft PRs from their own agent/<tool>/* branch.
// They never receive merge, approve, label, secret, token-admin, or deployment mutation tools.
export const CODING_AGENT_ALLOWED_MCP_TOOLS = Object.freeze([
  'agent_profile',
  'agent_git_token',
  'docs_list',
  'docs_read',
  'repos_list',
  'repos_branches',
  'repos_commits',
  'repos_file',
  'repos_tree',
  'repos_search',
  'repos_issues',
  'repos_issue',
  'repos_issue_comments',
  'repos_issue_comment',
  'repos_pulls',
  'repos_pull',
  'repos_pull_comments',
  'repos_pull_diff',
  'repos_pull_files',
  'repos_pull_reviews',
  'repos_pull_open',
]);

// Independent auditor is strictly read-only plus `maintainer:` audit observation comments.
export const AUDITOR_ALLOWED_MCP_TOOLS = Object.freeze([
  'agent_profile',
  'docs_list',
  'docs_read',
  'repos_list',
  'repos_branches',
  'repos_commits',
  'repos_file',
  'repos_tree',
  'repos_search',
  'repos_issues',
  'repos_issue',
  'repos_issue_comments',
  'repos_issue_comment',
  'repos_pulls',
  'repos_pull',
  'repos_pull_comments',
  'repos_pull_diff',
  'repos_pull_files',
  'repos_pull_reviews',
  'repos_pulls_overview',
  'tenants_list',
  'tenants_get',
  'fleet_status',
  'diagnostics_argocd',
  'diagnostics_pods',
  'diagnostics_events',
]);

export const AGENT_PROFILE_MCP_TOOL_NAMES = Object.freeze(['agent_profile', 'agent_git_token']);

export function branchPrefixForTool(tool) {
  const clean = String(tool || '').trim();
  if (!SAFE_AGENT_TOOL_RE.test(clean)) {
    throw new Error(`invalid agent tool name: ${JSON.stringify(tool)}`);
  }
  return `agent/${clean}/`;
}

/**
 * Validate that `branch` is a safe git branch strictly inside `agent/<tool>/...`.
 * Rejects `main`, `master`, `refs/...`, `..`, `//`, `/.`, `.lock`, whitespace, and cross-tool prefixes.
 */
export function validateAgentBranch(tool, branch) {
  const prefix = branchPrefixForTool(tool);
  const raw = String(branch ?? '').trim();
  if (!raw) throw new Error('branch is required');
  if (!raw.startsWith(prefix)) {
    throw new Error(`branch must start with ${prefix}`);
  }
  const rest = raw.slice(prefix.length);
  if (!rest || !SAFE_BRANCH_SEGMENT_RE.test(rest)) {
    throw new Error(`branch suffix after ${prefix} is invalid`);
  }
  if (
    raw.includes('..') ||
    raw.includes('//') ||
    raw.includes('/.') ||
    raw.includes('@{') ||
    raw.endsWith('/') ||
    raw.endsWith('.') ||
    raw.endsWith('.lock') ||
    raw.startsWith('refs/')
  ) {
    throw new Error(`branch ${raw} contains forbidden git ref syntax`);
  }
  return raw;
}

export function normalizeLane(lane) {
  const raw = String(lane || '')
    .trim()
    .toLowerCase();
  if (raw === 'coding-agent' || raw === 'coding_agent') return CODING_AGENT_KIND;
  if (raw === 'auditor' || raw === 'independent-auditor') return AUDITOR_KIND;
  return '';
}

export function scopesForAgentLane(lane) {
  const norm = normalizeLane(lane);
  if (norm === CODING_AGENT_KIND) return [...CODING_AGENT_SCOPES];
  if (norm === AUDITOR_KIND) return [...AUDITOR_SCOPES];
  return [];
}

export function roleForAgentLane(lane) {
  const norm = normalizeLane(lane);
  if (norm === CODING_AGENT_KIND) return CODING_AGENT_ROLE;
  if (norm === AUDITOR_KIND) return AUDITOR_ROLE;
  return '';
}

export function allowedMcpToolsForLane(lane, { gitPushEnabled = false } = {}) {
  const norm = normalizeLane(lane);
  if (norm === CODING_AGENT_KIND) {
    return CODING_AGENT_ALLOWED_MCP_TOOLS.filter((t) => gitPushEnabled || t !== 'agent_git_token');
  }
  if (norm === AUDITOR_KIND) return [...AUDITOR_ALLOWED_MCP_TOOLS];
  return [];
}

/**
 * Parse CODING_AGENT_CLIENTS / MCP_AXLE_CODING_AGENT_CLIENTS.
 * Accepts:
 * - empty string / null / [] -> []
 * - JSON array of { clientId, lane, tool }
 * - comma/whitespace-separated `clientId:lane:tool` strings
 */
export function parseCodingAgentClients(value, envName = 'CODING_AGENT_CLIENTS') {
  if (value == null || value === '') return [];
  let entries;
  if (Array.isArray(value)) {
    entries = value;
  } else {
    const raw = String(value).trim();
    if (!raw) return [];
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error('must be an array');
        entries = parsed;
      } catch (err) {
        throw new Error(`${envName}: invalid JSON (${err.message})`);
      }
    } else {
      entries = raw
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((token) => {
          const parts = token.split(':');
          if (parts.length !== 3) {
            throw new Error(
              `${envName}: entry ${JSON.stringify(token)} must be clientId:lane:tool`,
            );
          }
          return { clientId: parts[0], lane: parts[1], tool: parts[2] };
        });
    }
  }

  const seen = new Set();
  const out = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') {
      throw new Error(`${envName}: every entry must be an object`);
    }
    const clientId = String(item.clientId || '').trim();
    if (!SAFE_CLIENT_ID_RE.test(clientId)) {
      throw new Error(`${envName}: invalid clientId ${JSON.stringify(clientId)}`);
    }
    if (seen.has(clientId)) {
      throw new Error(`${envName}: duplicate clientId ${JSON.stringify(clientId)}`);
    }
    const lane = normalizeLane(item.lane);
    if (!lane) {
      throw new Error(`${envName}: invalid lane ${JSON.stringify(item.lane)} for ${clientId}`);
    }
    const tool = String(item.tool || '').trim();
    if (!SAFE_AGENT_TOOL_RE.test(tool)) {
      throw new Error(`${envName}: invalid tool ${JSON.stringify(tool)} for ${clientId}`);
    }
    seen.add(clientId);
    out.push(
      Object.freeze({
        clientId,
        lane,
        tool,
        branchPrefix: lane === CODING_AGENT_KIND ? branchPrefixForTool(tool) : '',
      }),
    );
  }
  return Object.freeze(out);
}

export function lookupCodingAgentClient(clients, clientId) {
  if (!Array.isArray(clients) || !clientId) return null;
  return clients.find((c) => c.clientId === clientId) || null;
}
