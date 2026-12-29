// Harness allow list for one signed-in principal.
// The names come from the Keycloak role's scopes (scopes.js, the same lists the
// control API stamps on the principal). This file does not read a workstation
// list, and it does not apply merge class: repos_pull_merge stays in the list
// for a principal who may call it. policies/merge-classes.yaml is enforced on
// the control API when the tool is called.

import {
  ASSISTANT_EXTRA_TOOL_SCOPES,
  assistantScopesForTier,
} from '../../control-api/src/assistant-session-contract.js';
import {
  AUDITOR_KIND,
  allowedMcpToolsForLane,
  CODING_AGENT_KIND,
  scopesForAgentLane,
} from '../../control-api/src/coding-agent-contract.js';
import { FIRECRAWL_TOOLS, spokeWebPrincipal } from '../../control-api/src/firecrawl-contract.js';
import {
  githubExtensionsMayCall,
  githubExtensionTool,
  hubReposTool,
} from '../../control-api/src/hub-repos-contract.js';
import {
  MAINTAINER_HANDOFF_OBSERVER_TOOL_NAMES,
  MAINTAINER_HANDOFF_RESPONDER_TOOL_NAMES,
  MAINTAINER_HANDOFF_TOOL_NAMES,
} from '../../control-api/src/maintainer-handoff-contract.js';
import {
  MENTION_QUEUE_TOOLS,
  parsePolicyServiceAccountCallers,
  SERVICE_ACCOUNT_ALLOWED_SCOPES,
} from '../../control-api/src/mention-queue-contract.js';
import { edgeOperations, implementedOperations } from '../../control-api/src/operator-contract.js';
import { CLOUD_POWER_REQUEST_TOOL_NAME } from '../../control-api/src/plans-contract.js';
import {
  SPOKE_ADMIN_SCOPES,
  scopesForHumanRole,
  scopesForRole,
} from '../../control-api/src/scopes.js';
import {
  SPOKE_ISSUE_TOOLS,
  spokeIssuePrincipal,
} from '../../control-api/src/spoke-issue-contract.js';
import { TESTBED_LEASE_TOOL_NAMES } from '../../control-api/src/testbed-lease-contract.js';

function mcpName(op) {
  return op.id.replaceAll('.', '_');
}

// Contract scope, plus the older diagnostics scope persona tokens still carry.
// Mention-queue scopes are control-api scopes. Planka and Mattermost "scope"
// fields name an argument, not a permission, and are not consulted here.
function contractScopes() {
  const map = new Map();
  const add = (name, scope) => {
    if (!scope) return;
    const cur = map.get(name);
    if (cur) {
      if (!cur.includes(scope)) cur.push(scope);
      return;
    }
    map.set(name, [scope]);
  };
  for (const op of [...edgeOperations(), ...implementedOperations()]) {
    add(mcpName(op), op.scope);
    if (op.scope === 'diagnostics:read') add(mcpName(op), 'directives:diagnostic');
  }
  for (const tool of MENTION_QUEUE_TOOLS) add(tool.name, tool.scope);
  return map;
}

const SCOPES_BY_TOOL = contractScopes();
const MENTION_QUEUE_SCOPE_BY_TOOL = new Map(
  MENTION_QUEUE_TOOLS.filter((tool) => tool.name !== 'mention_queue_admin').map((tool) => [
    tool.name,
    tool.scope,
  ]),
);
const SERVICE_ACCOUNT_ALLOWED_SCOPE_SET = new Set(SERVICE_ACCOUNT_ALLOWED_SCOPES);
// Hub-bound service accounts are admitted by control-api on issue filing/coordination
// (repos.js writeContext / spoke-issue-contract.js hubIssueCaller) and, when listed in
// HUB_ADMIN_POLICY_CALLERS (MCP_AXLE_POLICY_CALLERS), on operator_policy and hub_memory_*.
const SERVICE_ACCOUNT_ISSUE_TOOLS = new Set(['repos_issue_create', 'repos_issue_comment']);
const SERVICE_ACCOUNT_POLICY_TOOLS = new Set([
  'operator_policy',
  'hub_memory_note',
  'hub_memory_upload',
  'hub_memory_search',
  'hub_memory_catchup',
  'hub_memory_kg',
]);

/** True when a hub-bound service-account principal is allowlisted in MCP_AXLE_POLICY_CALLERS. */
export function isServiceAccountPolicyCaller(principal, env = process.env) {
  if (principal?.kind !== 'service-account' || principal.binding !== 'hub') return false;
  if (principal.policyCaller === true) return true;
  if (typeof principal.client !== 'string' || !principal.client) return false;
  const raw = env?.MCP_AXLE_POLICY_CALLERS;
  if (!raw) return false;
  try {
    return parsePolicyServiceAccountCallers(raw, 'MCP_AXLE_POLICY_CALLERS').some(
      (entry) => entry.clientId === principal.client,
    );
  } catch {
    return false;
  }
}

// Strict GET/EDGE contract read tools permitted for `observer` tokens (`axo_...`).
// Excludes artifact downloads/renders and request-decision helpers.
const OBSERVER_EXCLUDED_TOOLS = new Set([
  'tenants_teams_package',
  'tenants_site_render',
  'requests_preview',
  'requests_comments',
]);
const OBSERVER_LOG_TOOLS = new Set(['diagnostics_logs', 'tenants_podLogs']);
// Bounded verification tools unlocked for observer tokens carrying `testbed:verify` ONLY when the
// hub runs as `HUB_DEPLOYMENT_TIER=testbed` with `MCP_AXLE_OBSERVER_TESTBED_VERIFY=true` (U7).
// Never unlocks secrets:*, tokens:*, IAM, or main-branch merges.
export const OBSERVER_TESTBED_VERIFY_TOOLS = new Set([
  'tenants_diagnostic_run',
  'tenants_diagnostic_get',
  'tenants_pulse_render',
  'tenants_site_render',
]);
// Allowlisted fleet GitHub Actions workflow tools unlocked for observer tokens carrying
// `repos:workflow-dispatch` ONLY when HUB_DEPLOYMENT_TIER=testbed and MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH=true.
export const OBSERVER_WORKFLOW_TOOLS = new Set(['repos_workflow_dispatch', 'repos_workflow_runs']);
// Allowlisted fleet repository write tools unlocked for observer tokens carrying `repos:write`
// ONLY when HUB_DEPLOYMENT_TIER=testbed and MCP_AXLE_OBSERVER_REPO_WRITES=true.
// Strictly bounded by Control API REPOS_ALLOWLIST and merge-class rules (core is always refused).
export const OBSERVER_REPO_WRITE_TOOLS = new Set([
  'repos_comment',
  'repos_pull_open',
  'repos_pull_state',
  'repos_pull_draft',
  'repos_pull_ready',
  'repos_pull_reviewers',
  'repos_pull_review',
  'repos_labels',
  'repos_pull_update_branch',
  'repos_branch_create',
  'repos_pull_merge',
]);

// Strictly isolated telemetry-only tool allowlist for `partner-telemetry` tokens (`axp_...`).
// Never unlocks repos:*, maintainer_handoff_*, testbed:verify, or any write tool.
export const PARTNER_TELEMETRY_TOOLS = new Set([
  'operator_identity',
  'partner_telemetry_tenants',
  'tenants_telemetry',
  'tenants_expected_hashes',
]);

function observerReadScopes() {
  const map = new Map();
  for (const op of [
    ...edgeOperations(),
    ...implementedOperations().filter((o) => o.method === 'GET'),
  ]) {
    const name = mcpName(op);
    if (OBSERVER_EXCLUDED_TOOLS.has(name) || !op.scope) continue;
    map.set(name, op.scope);
  }
  return map;
}

const OBSERVER_READ_SCOPES_BY_TOOL = observerReadScopes();

// Role grant, not a new scope. A hub agent without requests:read (modelops, reviewer)
// may still comment. The control API is the authority on the call.
const REQUEST_COMMENT_TOOLS = new Set(['requests_comment', 'requests_comments']);

// Hub render service (fleet-rendering PRD phase 1). Not operator-contract operations: a hub agent holding
// renders:create, or repos:read (every role; tokens minted before renders:create), and the hub-admin session.
const RENDER_TOOLS = new Set(['diagram_render', 'html_render']);

/**
 * Control API scopes for this principal. An explicit `scopes` array is used
 * as-is (never widened). Otherwise the role's Keycloak scope list is used.
 * OAuth claims such as `openid` and `axle-mcp` are not a source.
 */
export function principalScopes(principal) {
  if (!principal || typeof principal !== 'object') return [];
  if (principal.kind === 'service-account') {
    if (!Array.isArray(principal.scopes)) return [];
    return principal.scopes.filter(
      (scope) => typeof scope === 'string' && SERVICE_ACCOUNT_ALLOWED_SCOPE_SET.has(scope),
    );
  }
  if (Array.isArray(principal.scopes))
    return principal.scopes.filter((scope) => typeof scope === 'string');
  if (principal.kind === 'observer' || principal.kind === 'partner-telemetry') return [];
  if (principal.kind === CODING_AGENT_KIND || principal.kind === AUDITOR_KIND) {
    return scopesForAgentLane(principal.kind);
  }
  if (principal.kind === 'assistant') return assistantScopesForTier(principal.tier);
  if (principal.kind === 'hub-agent') return scopesForRole(principal.role);
  if (principal.role === 'spoke-admin') return [...SPOKE_ADMIN_SCOPES];
  if (principal.role === 'hub-admin') return scopesForHumanRole('hub-admin');
  if (principal.role) return scopesForRole(principal.role);
  return [];
}

function hubAdminSession(principal) {
  if (
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    !principal ||
    principal.role !== 'hub-admin' ||
    principal.kind === 'hub-agent' ||
    principal.kind === 'tenant' ||
    principal.kind === 'service-account' ||
    principal.kind === 'assistant' ||
    principal.kind === 'observer' ||
    principal.kind === 'partner-telemetry' ||
    principal.kind === CODING_AGENT_KIND ||
    principal.kind === AUDITOR_KIND
  )
    return false;
  if (principal.binding && principal.binding !== 'hub') return false;
  return true;
}

/**
 * @param {string[]} catalogNames tools the edge would advertise to this principal
 * @returns {string[]} names the harness may be given. Order follows the catalog.
 */
export function selectAllowed(catalogNames, principal, env = process.env) {
  const scopes = new Set(principalScopes(principal));
  // Strict lane-based allowlisting for governed local CLI coding agents & independent auditor (#2328).
  if (principal?.kind === CODING_AGENT_KIND || principal?.kind === AUDITOR_KIND) {
    if (principal.binding !== 'hub') return [];
    const gitPushEnabled =
      env?.MCP_AXLE_AGENT_PROFILES_ENABLED === 'true' &&
      env?.MCP_AXLE_AGENT_GIT_PUSH_ENABLED === 'true';
    const allowed = new Set(allowedMcpToolsForLane(principal.kind, { gitPushEnabled }));
    return catalogNames.filter((name) => allowed.has(name));
  }
  // Strict telemetry-only gating for kind `partner-telemetry` (`axp_...` tokens).
  // Distinct from `observer` tokens: never advertises or allows `repos:*`,
  // `maintainer_handoff_*`, `testbed:verify`, or any write tool even when testbed flags are set.
  if (principal?.kind === 'partner-telemetry') {
    if (principal.binding !== 'hub') return [];
    if (!scopes.has('telemetry:read')) return [];
    return catalogNames.filter((name) => PARTNER_TELEMETRY_TOOLS.has(name));
  }
  // Strict read-only gating for kind `observer` (`axo_...` tokens minted by a hub admin).
  // Only GET/EDGE operator-contract reads whose explicit scope the token holds are advertised or allowed,
  // plus opt-in `observer:handoff` tools and (on testbed hubs only) bounded `testbed:verify` tools.
  if (principal?.kind === 'observer') {
    if (principal.binding !== 'hub') return [];
    const testbedVerifyAllowed =
      scopes.has('testbed:verify') &&
      env?.HUB_DEPLOYMENT_TIER === 'testbed' &&
      env?.MCP_AXLE_OBSERVER_TESTBED_VERIFY === 'true';
    const testbedLeaseAllowed =
      scopes.has('testbed:verify') &&
      env?.HUB_DEPLOYMENT_TIER === 'testbed' &&
      env?.MCP_AXLE_OBSERVER_TESTBED_LEASE === 'true';
    const workflowDispatchAllowed =
      scopes.has('repos:workflow-dispatch') &&
      env?.HUB_DEPLOYMENT_TIER === 'testbed' &&
      env?.MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH === 'true';
    const repoWritesAllowed =
      scopes.has('repos:write') &&
      env?.HUB_DEPLOYMENT_TIER === 'testbed' &&
      env?.MCP_AXLE_OBSERVER_REPO_WRITES === 'true';
    const out = [];
    for (const name of catalogNames) {
      if (MAINTAINER_HANDOFF_OBSERVER_TOOL_NAMES.has(name)) {
        if (scopes.has('observer:handoff')) out.push(name);
        continue;
      }
      if (OBSERVER_TESTBED_VERIFY_TOOLS.has(name)) {
        if (testbedVerifyAllowed) out.push(name);
        continue;
      }
      if (TESTBED_LEASE_TOOL_NAMES.has(name)) {
        if (testbedLeaseAllowed) out.push(name);
        continue;
      }
      if (OBSERVER_WORKFLOW_TOOLS.has(name)) {
        if (workflowDispatchAllowed) out.push(name);
        continue;
      }
      if (OBSERVER_REPO_WRITE_TOOLS.has(name)) {
        if (repoWritesAllowed) out.push(name);
        continue;
      }
      if (githubExtensionTool(name)) {
        if (
          env?.MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true' &&
          scopes.has('repos:read') &&
          githubExtensionsMayCall({ ...principal, scopes: [...scopes] }, env, name)
        ) {
          out.push(name);
        }
        continue;
      }
      const need = OBSERVER_READ_SCOPES_BY_TOOL.get(name);
      if (!need || !scopes.has(need)) continue;
      if (OBSERVER_LOG_TOOLS.has(name) && !scopes.has('observer:logs')) continue;
      out.push(name);
    }
    return out;
  }
  // Fail-closed explicit gating for kind `service-account` (#2211).
  // Never inherits human hub-admin scopes or tools; strictly matches control-api:
  // - hub-bound issue filing/coordination (`repos_issue_create`, `repos_issue_comment`)
  // - `operator_policy` and `hub_memory_*` ONLY when listed in MCP_AXLE_POLICY_CALLERS
  // - mention-queue tools (excluding human-only `mention_queue_admin`) matching configured
  //   allowlisted mention scopes (`mentions:read`, `mentions:ack`, `mentions:wait`).
  if (principal?.kind === 'service-account') {
    if (principal.binding !== 'hub') return [];
    const policyAllowed = isServiceAccountPolicyCaller(principal, env);
    const out = [];
    for (const name of catalogNames) {
      if (SERVICE_ACCOUNT_ISSUE_TOOLS.has(name)) {
        out.push(name);
        continue;
      }
      if (policyAllowed && SERVICE_ACCOUNT_POLICY_TOOLS.has(name)) {
        out.push(name);
        continue;
      }
      const need = MENTION_QUEUE_SCOPE_BY_TOOL.get(name);
      if (need && scopes.has(need)) out.push(name);
    }
    return out;
  }
  // AX2 (PRD hub-admin-assistant-kit 9.6): explicit-scope-only gating for kind `assistant`.
  // No tool without an explicit assistant scope is ever advertised or allowed.
  if (principal?.kind === 'assistant') {
    if (principal.binding && principal.binding !== 'hub') return [];
    const out = [];
    for (const name of catalogNames) {
      if (name === 'mention_queue_admin') continue;
      if (MAINTAINER_HANDOFF_TOOL_NAMES.has(name)) {
        if (
          MAINTAINER_HANDOFF_RESPONDER_TOOL_NAMES.has(name) &&
          (scopes.has('mentions:ack') || scopes.has('mentions:read'))
        ) {
          out.push(name);
        }
        continue;
      }
      if (Object.hasOwn(ASSISTANT_EXTRA_TOOL_SCOPES, name)) {
        if (scopes.has(ASSISTANT_EXTRA_TOOL_SCOPES[name])) out.push(name);
        continue;
      }
      const need = SCOPES_BY_TOOL.get(name);
      if (need?.some((scope) => scopes.has(scope))) {
        out.push(name);
      }
    }
    return out;
  }
  const hubAdmin = hubAdminSession(principal);
  const out = [];
  const hubAgent = principal?.kind === 'hub-agent';
  for (const name of catalogNames) {
    // Spoke platform-repo tools (file, status, tree, file read, search, open issues, one issue).
    // The Control API fixes the repo, applies from:<spoke>, the kill switch, the opt-out, and the
    // daily cap. Every other principal is refused there and is not listed here.
    if (SPOKE_ISSUE_TOOLS.includes(name)) {
      if (spokeIssuePrincipal(principal)) out.push(name);
      continue;
    }
    // Hub Firecrawl tools. The Control API meters the spoke slug and refuses the
    // call when FIRECRAWL_ENABLED is off. Hub admins are not offered these names.
    if (FIRECRAWL_TOOLS.includes(name)) {
      if (spokeWebPrincipal(principal)) out.push(name);
      continue;
    }
    if (MAINTAINER_HANDOFF_TOOL_NAMES.has(name)) {
      if (MAINTAINER_HANDOFF_RESPONDER_TOOL_NAMES.has(name) && (hubAdmin || hubAgent)) {
        out.push(name);
      }
      continue;
    }
    if (TESTBED_LEASE_TOOL_NAMES.has(name)) {
      if (
        hubAdmin &&
        env?.HUB_DEPLOYMENT_TIER === 'testbed' &&
        env?.MCP_AXLE_OBSERVER_TESTBED_LEASE === 'true'
      ) {
        out.push(name);
      }
      continue;
    }
    if (name === 'mention_queue_admin') {
      if (
        principal?.kind === 'human' &&
        principal.role === 'hub-admin' &&
        (!principal.binding || principal.binding === 'hub')
      )
        out.push(name);
      continue;
    }
    if (REQUEST_COMMENT_TOOLS.has(name) && (hubAdmin || hubAgent)) {
      out.push(name);
      continue;
    }
    if (name === 'requests_applied' && hubAgent) {
      out.push(name);
      continue;
    }
    if (
      (name === 'requests_needs_admin' || name === 'requests_needs_human') &&
      hubAgent &&
      scopes.has('requests:triage')
    ) {
      out.push(name);
      continue;
    }
    if (name === CLOUD_POWER_REQUEST_TOOL_NAME) {
      if (
        hubAdmin ||
        (hubAgent && (!principal.binding || principal.binding === 'hub') && !principal.slug)
      ) {
        out.push(name);
      }
      continue;
    }
    // Cloud power inventory is not an operator-contract route. Hub admins and a hub-bound hub
    // agent holding fleet:read (tokens minted before cloud-power:read) or cloud-power:read.
    // The assistant path above requires assistant:cloud-power-read.
    if (name === 'cloud_power_inventory') {
      if (
        hubAdmin ||
        (hubAgent &&
          (!principal.binding || principal.binding === 'hub') &&
          !principal.slug &&
          (scopes.has('fleet:read') || scopes.has('cloud-power:read')))
      ) {
        out.push(name);
      }
      continue;
    }
    if (RENDER_TOOLS.has(name)) {
      if (hubAdmin || (hubAgent && (scopes.has('renders:create') || scopes.has('repos:read'))))
        out.push(name);
      continue;
    }
    if (githubExtensionTool(name)) {
      if (
        env?.MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true' &&
        githubExtensionsMayCall({ ...principal, scopes: [...scopes] }, env, name)
      ) {
        out.push(name);
      }
      continue;
    }
    const need = SCOPES_BY_TOOL.get(name);
    if (need) {
      if (need.some((scope) => scopes.has(scope))) out.push(name);
      continue;
    }
    // No contract scope. Hub-admin role grants (repo writes including merge,
    // run-diagnostic, conversation, cancel, announcements, Pulse render, and
    // flag-gated Planka, Mattermost, and runners) are included for that session.
    // A hub agent reaches repo writes through repos:write. Merge class is not applied.
    if (hubAdmin) {
      out.push(name);
      continue;
    }
    if (hubReposTool(name) && scopes.has('repos:write')) out.push(name);
  }
  return out;
}
