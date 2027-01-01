// OP04 read edge, plus typed hub-admin tools (conversation, cancel, request preview
// and decision, run-diagnostic, hub Planka, hub chat / Mattermost, hub runners). No shell
// and no arbitrary Control API route. The inbound MCP token is never sent to the
// Control API; exchange() must return a different token. Request decision tools are
// advertised only to a human hub-admin session bound to hub. Hub Planka / Mattermost
// / runners tools are advertised only when their catalog flags are on. Foundry reads are
// advertised only when the same configuration the handlers use is present. The Control API
// is the authority. Approve, reject, and applied are a human hub-admin session.
// A hub agent is offered preview and close, and close is support tickets only.

import {
  isPollerAssistantPrincipal,
  isRestrictedAssistantPrincipal,
  looksLikeAssistantSessionJwt,
} from '../../control-api/src/assistant-session-contract.js';
import {
  CLOSE_REASONS,
  HUB_AGENT_CLOSE_REASONS,
  HUB_AGENT_REF_REASONS,
  isHubAgentTrackingRef,
} from '../../control-api/src/close-reasons.js';
import {
  AUDITOR_KIND,
  CODING_AGENT_KIND,
  REPO_FULL_NAME_RE,
  SAFE_AGENT_TOOL_RE,
  validateAgentBranch,
} from '../../control-api/src/coding-agent-contract.js';
import {
  assertFirecrawlArguments,
  FIRECRAWL_RESULT_KEYS,
  FIRECRAWL_TOOLS,
  firecrawlCapability,
  firecrawlCatalog,
  firecrawlControlPath,
  firecrawlEdgeEnabled,
  spokeWebPrincipal,
  spokeWebSlug,
} from '../../control-api/src/firecrawl-contract.js';
import {
  foundryReadsEnabled,
  foundryReadsUnavailable,
} from '../../control-api/src/foundry-config.js';
import {
  assertHubChatArguments,
  HUB_CHAT_TOOLS,
  hubChatCapability,
  hubChatCatalog,
  hubChatEdgeFlags,
  hubChatTool,
} from '../../control-api/src/hub-chat-contract.js';
import {
  assertMattermostArguments,
  HUB_MATTERMOST_TOOLS,
  hubMattermostCapability,
  hubMattermostCatalog,
  hubMattermostEdgeFlags,
  hubMattermostTool,
} from '../../control-api/src/hub-mattermost-contract.js';
import {
  HUB_MEMORY_CATCHUP_TOOL,
  HUB_MEMORY_KG_TOOL,
  HUB_MEMORY_SEARCH_TOOL,
  HUB_MEMORY_UPLOAD_TOOL,
  hubMemoryCatchupTool,
  hubMemoryKgTool,
  hubMemorySearchTool,
  hubMemoryUploadTool,
  normalizeMemoryCatchup,
  normalizeMemoryKg,
  normalizeMemorySearch,
  normalizeMemoryUpload,
} from '../../control-api/src/hub-memory-contract.js';
import {
  assertPlankaArguments,
  HUB_PLANKA_TOOLS,
  hubPlankaCapability,
  hubPlankaCatalog,
  hubPlankaEdgeFlags,
  hubPlankaTool,
} from '../../control-api/src/hub-planka-contract.js';
import {
  assertGithubExtensionArguments,
  assertReposArguments,
  githubExtensionsCapability,
  githubExtensionsCatalog,
  githubExtensionsEdgeFlags,
  githubExtensionsMayCall,
  githubExtensionTool,
  hubIssueFilesAsSelf,
  hubReposCatalog,
  hubReposHumanMayCall,
  hubReposHumanPrincipal,
  hubReposSpokePrincipal,
  hubReposTool,
  hubReposWithheld,
} from '../../control-api/src/hub-repos-contract.js';
import {
  assertRunnersArguments,
  HUB_RUNNERS_TOOLS,
  hubRunnersCapability,
  hubRunnersCatalog,
  hubRunnersEdgeFlags,
  hubRunnersTool,
} from '../../control-api/src/hub-runners-contract.js';
import {
  assertWorkflowsArguments,
  hubWorkflowsCapability,
  hubWorkflowsCatalog,
  hubWorkflowsEdgeFlags,
  hubWorkflowsMayCall,
  hubWorkflowsTool,
} from '../../control-api/src/hub-workflows-contract.js';
import {
  MAINTAINER_HANDOFF_OBSERVER_TOOL_NAMES,
  MAINTAINER_HANDOFF_RESPONDER_TOOL_NAMES,
  MAINTAINER_HANDOFF_TOOL_NAMES,
  OBSERVER_HANDOFF_TOOLS,
} from '../../control-api/src/maintainer-handoff-contract.js';
import {
  assertMentionQueueArguments,
  MENTION_QUEUE_TOOLS,
  mentionQueueCapability,
  mentionQueueCatalog,
  mentionQueueEdgeFlags,
  mentionQueueTool,
} from '../../control-api/src/mention-queue-contract.js';
import {
  edgeOperations,
  implementedOperations,
  operatorContract,
  plannedOperations,
} from '../../control-api/src/operator-contract.js';
import {
  CLOUD_POWER_FORBIDDEN_TARGET_KEYS,
  CLOUD_POWER_REQUEST_TOOL,
  CLOUD_POWER_REQUEST_TOOL_NAME,
  CLOUD_POWER_RESUME_ROUTES,
  PLAN_TOOLS,
  planTool,
} from '../../control-api/src/plans-contract.js';
import {
  looksLikeObserverToken,
  looksLikePartnerTelemetryToken,
} from '../../control-api/src/scopes.js';
import {
  assertSpokeIssueArguments,
  SPOKE_COMMENT_CREATE_TOOL,
  SPOKE_COMMENT_DELETE_TOOL,
  SPOKE_COMMENT_TOOL,
  SPOKE_COMMENT_UPDATE_TOOL,
  SPOKE_ISSUE_COMMENTS_TOOL,
  SPOKE_ISSUE_FILE_TOOL,
  SPOKE_ISSUE_GET_TOOL,
  SPOKE_ISSUE_STATUS_TOOL,
  SPOKE_ISSUE_TOOLS,
  SPOKE_ISSUES_TOOL,
  SPOKE_LABELS_TOOL,
  SPOKE_PULL_DIFF_TOOL,
  SPOKE_PULL_TOOL,
  SPOKE_REPO_FILE_TOOL,
  SPOKE_REPO_SEARCH_TOOL,
  SPOKE_REPO_TREE_TOOL,
  spokeIssueCatalog,
  spokeIssuePrincipal,
  spokeIssueSlug,
} from '../../control-api/src/spoke-issue-contract.js';
import {
  TESTBED_LEASE_ID_RE,
  TESTBED_LEASE_MAX_TTL_MINUTES,
  TESTBED_LEASE_MIN_TTL_MINUTES,
  TESTBED_LEASE_MODES,
  TESTBED_LEASE_TOOL_NAMES,
  TESTBED_LEASE_TOOLS,
} from '../../control-api/src/testbed-lease-contract.js';
import {
  isServiceAccountPolicyCaller,
  OBSERVER_REPO_WRITE_TOOLS,
  PARTNER_TELEMETRY_TOOLS,
  principalScopes,
  selectAllowed,
} from './allowed-tools.js';

export function toolName(op) {
  return op.id.replaceAll('.', '_');
}

export function readOperations() {
  return [...edgeOperations(), ...implementedOperations().filter((op) => op.method === 'GET')];
}

export const CONVERSATION_TOOL = 'hub_conversation';
export const CANCEL_TOOL = 'requests_cancel';
export const PREVIEW_TOOL = 'requests_preview';
export const APPROVE_TOOL = 'requests_approve';
export const REJECT_TOOL = 'requests_reject';
export const CLOSE_TOOL = 'requests_close';
export const APPLIED_TOOL = 'requests_applied';
export const NEEDS_HUMAN_TOOL = 'requests_needs_human';
export const COMMENT_TOOL = 'requests_comment';
export const COMMENTS_TOOL = 'requests_comments';
/** Matches COMMENT_BODY_MAX in control-api requests.js. The API enforces it. */
const COMMENT_BODY_MAX = 4000;
export const DIAGNOSTIC_RUN_TOOL = 'tenants_diagnostic_run';
export const DIAGNOSTIC_GET_TOOL = 'tenants_diagnostic_get';
export const PULSE_RENDER_TOOL = 'tenants_pulse_render';
export const PARTNER_TELEMETRY_TENANTS_TOOL = 'partner_telemetry_tenants';
export const TENANTS_TELEMETRY_TOOL = 'tenants_telemetry';
export const TENANTS_EXPECTED_HASHES_TOOL = 'tenants_expected_hashes';
export const DIAGRAM_RENDER_TOOL = 'diagram_render';
export const HTML_RENDER_TOOL = 'html_render';
export const RENDER_TOOLS = Object.freeze([DIAGRAM_RENDER_TOOL, HTML_RENDER_TOOL]);
const DIAGRAM_RENDER_ARGS = [
  'slug',
  'source',
  'format',
  'scale',
  'theme',
  'brand',
  'layout',
  'background',
  'maxEdge',
  'maxNodes',
  'includeArtifact',
];
const HTML_RENDER_ARGS = [
  'slug',
  'html',
  'paper',
  'landscape',
  'marginsIn',
  'printBackground',
  'preferCssPageSize',
  'scale',
  'previews',
  'includeArtifact',
];
export const ANNOUNCE_TOOL = 'tenants_announce';
export const ANNOUNCEMENT_GET_TOOL = 'tenants_announcement_get';
/** PRD hub-admin-kit F7: the hub's policies/hub-admin.yaml, read-only. Hub-admin session only. */
export const OPERATOR_POLICY_TOOL = 'operator_policy';
/** PRD cloud-cost-review F5 / N4: GET /api/fleet/cloud-cost as the session. Hub-admin session only. No cloud credential. */
export const CLOUD_COST_REPORT_TOOL = 'cloud_cost_report';
/** Read-only inventory of what this installation could pause. No cloud credential. No stop or start. */
export const CLOUD_POWER_INVENTORY_TOOL = 'cloud_power_inventory';
export const GITHUB_WEBHOOK_STATUS_TOOL = 'github_webhook_status';
export const GITHUB_WEBHOOK_HOOK_TOOL = 'github_webhook_hook';
/** Spoke build lane F14 / Q1: GET /api/runners/refusals hub-wide counted refused-request summary. Read-only. */
export const RUNNERS_REFUSALS_TOOL = 'runners_refusals';
const CLOUD_COST_PROVIDERS = Object.freeze(['gcp', 'azure']);
const CLOUD_POWER_PROVIDERS = Object.freeze(['gcp', 'azure']);
/** PRD hub-admin-kit 6.10.2 (HK-D12, phase 10g): queue one durable note for the hub palace. Hub-admin session only. */
export const HUB_MEMORY_NOTE_TOOL = 'hub_memory_note';
/** Matches NOTE_TEXT_MAX and NOTE_SOURCE_MAX in control-api hub-memory.js. The API enforces them. */
const HUB_MEMORY_TEXT_MAX = 1000;
const HUB_MEMORY_SOURCE_MAX = 500;
const HUB_MEMORY_KINDS = Object.freeze(['fact', 'rule', 'decision']);
const ANNOUNCEMENT_KEYS = [
  'id',
  'slug',
  'status',
  'requester',
  'target',
  'message',
  'posted',
  'messageId',
  'error',
  'createdAt',
  'completedAt',
];
const PULSE_RENDER_KEYS = [
  'slug',
  'path',
  'requested',
  'operator',
  'signedIn',
  'warning',
  'image',
  'width',
  'height',
  'fullPage',
  'url',
  'finalUrl',
  'status',
  'title',
  'text',
  'consoleErrors',
  'renderedAt',
];
const DECISION_TOOLS = Object.freeze([
  PREVIEW_TOOL,
  APPROVE_TOOL,
  REJECT_TOOL,
  CLOSE_TOOL,
  APPLIED_TOOL,
]);
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const DIRECTIVE_ID_RE = /^[0-9a-f-]{8,64}$/i;
const DIAGNOSTIC_RESULT_KEYS = [
  'id',
  'slug',
  'type',
  'status',
  'ticket',
  'requester',
  'createdAt',
  'dispatchedAt',
  'completedAt',
  'result',
];
const CONVERSATION_RESULT_KEYS = [
  'conversationId',
  'person',
  'client',
  'persona',
  'sessionKey',
  'correlationId',
  'threadId',
  'mode',
];
const CONVERSATION_MODES = Object.freeze(['turn', 'chat']);
const CHAT_CHANNEL_RE = /^(?:[a-z0-9][a-z0-9._-]*|[a-z0-9]{26})\/[a-z0-9][a-z0-9._-]*$/;
const SECRET_FIELD = /token|secret|password|authorization|credential/i;

function previewTool(principal = null) {
  const agent = isHubAgentPrincipal(principal);
  return {
    name: PREVIEW_TOOL,
    description: agent
      ? 'Read one request revision before a hub agent closes a support ticket: kind, payload hash, updatedAt, merge-class policy classification, and whether policies/delegation.yaml would let a hub agent approve it. Does not approve, reject, close, or publish.'
      : 'Read one request revision for a human hub-admin: kind, payload hash, updatedAt, merge-class policy classification, and whether the request is inside policies/delegation.yaml. Does not approve, reject, close, or publish. site-publish decisions stay on the Pulse path. A hub agent may also preview, and only to close a support request.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  };
}

function decisionTool(name) {
  const verb = name === APPROVE_TOOL ? 'Approve' : 'Reject';
  return {
    name,
    description: `${verb} one request as the signed-in hub admin. Send id, note, and the payloadHash and updatedAt from requests_preview. A changed request is refused. This does not approve or reject a site-publish; production publishes stay on the Pulse path. Hub agents and spoke agents cannot call this.`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id from requests_preview' },
        note: { type: 'string', description: 'Why this request is decided (1-1000 characters)' },
        payloadHash: { type: 'string', description: 'payloadHash from requests_preview' },
        updatedAt: { type: 'string', description: 'updatedAt from requests_preview' },
      },
      required: ['id', 'note', 'payloadHash', 'updatedAt'],
      additionalProperties: false,
    },
  };
}

function isHubAgentPrincipal(principal) {
  return principal?.kind === 'hub-agent';
}

function isHubBoundAgentPrincipal(principal) {
  return (
    principal?.kind === 'hub-agent' &&
    (!principal.binding || principal.binding === 'hub') &&
    !principal.slug
  );
}

function closeTool(principal = null) {
  const agent = isHubAgentPrincipal(principal);
  return {
    name: CLOSE_TOOL,
    description: agent
      ? 'Close one support request as this hub agent. Closed is not a reject. support is the only kind. closeReason is tracked_elsewhere, completed_elsewhere, duplicate, superseded, or no_longer_needed. note is required. tracked_elsewhere and completed_elsewhere also need trackingRef, a GitHub pull request URL or a request id. Send payloadHash and updatedAt from requests_preview. A changed request is refused. Approve, reject, applied, and every other kind stay with a human hub admin. Spoke agents cannot call this.'
      : 'Close one request as the signed-in hub admin. Closed means the ticket is finished without a refusal (duplicate, tracked elsewhere, superseded, no longer needed, completed elsewhere, or other). It is not a reject. Send id, closeReason, and the payloadHash and updatedAt from requests_preview. note and trackingRef (URL or card/PR id) are optional. A changed request is refused. A request already rejected can be closed once, as a correction. This does not close a site-publish; those stay on the Pulse path. A hub agent closes support only, and a spoke agent cannot call this.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id from requests_preview' },
        closeReason: {
          type: 'string',
          enum: [...(agent ? HUB_AGENT_CLOSE_REASONS : CLOSE_REASONS)],
          description: 'Why the ticket is closed. Not a refusal.',
        },
        note: {
          type: 'string',
          description: agent
            ? 'Why this support ticket is closed (1-1000 characters)'
            : 'Optional explanation (at most 1000 characters)',
        },
        payloadHash: { type: 'string', description: 'payloadHash from requests_preview' },
        updatedAt: { type: 'string', description: 'updatedAt from requests_preview' },
        trackingRef: {
          type: 'string',
          description: agent
            ? 'GitHub pull request URL or request id. Required for tracked_elsewhere and completed_elsewhere.'
            : 'Optional URL or card/PR id the spoke should follow instead of re-filing',
        },
      },
      required: agent
        ? ['id', 'closeReason', 'note', 'payloadHash', 'updatedAt']
        : ['id', 'closeReason', 'payloadHash', 'updatedAt'],
      additionalProperties: false,
    },
  };
}

function canHubAgentTriage(principal) {
  return isHubAgentPrincipal(principal) && principalScopes(principal).includes('requests:triage');
}

function appliedTool(principal = null) {
  const agent = isHubAgentPrincipal(principal);
  return {
    name: APPLIED_TOOL,
    description: agent
      ? 'Mark one support request applied as this hub agent after finishing and verifying the work. support is the only kind; kinds with an automated application path and site-publish stay refused. Send id, an evidence note of 20-1000 characters describing what was checked and where, and the payloadHash and updatedAt from requests_preview. A changed request is refused.'
      : 'Mark one request applied as the signed-in hub admin, after the work was done by hand. Only for request kinds with no automated application path (support today); a kind that approval applies automatically is refused, so approve it instead. Send id, a note describing the completed work, and the payloadHash and updatedAt from requests_preview. A changed request is refused. Never for a site-publish. A hub agent may call this for support requests only; spoke agents cannot.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id from requests_preview' },
        note: {
          type: 'string',
          description: agent
            ? 'Evidence of what was checked and where (PR, commit, verify-turns), 20-1000 characters'
            : 'What was done and where (PR, commit, check), 3-1000 characters',
        },
        payloadHash: { type: 'string', description: 'payloadHash from requests_preview' },
        updatedAt: { type: 'string', description: 'updatedAt from requests_preview' },
      },
      required: ['id', 'note', 'payloadHash', 'updatedAt'],
      additionalProperties: false,
    },
  };
}

function needsHumanTool() {
  return {
    name: NEEDS_HUMAN_TOOL,
    description:
      'Park an open request as needs-human as a hub agent holding requests:triage when a security, cost, delete, policy, or TCB gate requires human approval. Sets status to needs-human and records decidedBy so the spoke and Hub Pulse see the escalation.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id' },
        note: {
          type: 'string',
          description:
            'Why human review is needed and what decision is requested, 10-1000 characters',
        },
      },
      required: ['id', 'note'],
      additionalProperties: false,
    },
  };
}

function cancelTool() {
  return {
    name: CANCEL_TOOL,
    description:
      'Cancel a pending publish request by id. Cancel is for pending requests only and never approves or publishes. A reason is required. This does not reject through the approval path.',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          description:
            'Publish request id. The tenant is taken from that request, not from an argument.',
        },
        reason: { type: 'string', description: 'Why the pending request is cancelled' },
      },
      required: ['requestId', 'reason'],
      additionalProperties: false,
    },
  };
}

function conversationTool() {
  return {
    name: CONVERSATION_TOOL,
    description:
      "Assign one hub persona a brief, or one spoke persona when slug names that spoke. Opens a thread in the hub chat: on a Mattermost hub as the Hub Admin Assistant account in the hub channel, on a Teams hub as the hub bot in the ops channel. The persona's reply lands in that thread. mode turn (default) delivers one run-turn on that persona's gateway. That run-turn uses the persona pack tool allowlist with the message tool off, so it does not verify a channel tool such as sessions_send. mode chat (a Mattermost hub and a spoke with Mattermost and a Hub Agent only) posts the brief on the spoke Mattermost as the spoke's Hub Agent, @mentioning the persona's bot in the spoke hub channel (or channel), and relays the persona's spoke posts into the hub thread. mode chat on a Teams hub, on the hub persona, or on a Teams-only spoke is refused. A channel-tool check is not this tool: a hub agent calls POST /api/tenants/{slug}/verify-turns, which does not post.",
    inputSchema: {
      type: 'object',
      properties: {
        persona: {
          type: 'string',
          description: 'Persona id on the hub, or on the spoke named by slug',
        },
        message: { type: 'string', description: 'Brief for that persona' },
        slug: {
          type: 'string',
          description: 'Spoke tenant. Omit for a hub persona. The thread stays in the hub chat.',
        },
        mode: {
          type: 'string',
          enum: ['turn', 'chat'],
          description:
            "turn (default): a run-turn on the persona's gateway, not visible on the spoke. chat: a visible chat turn on the spoke Mattermost as the Hub Agent (spoke only, Mattermost hub only).",
        },
        channel: {
          type: 'string',
          description:
            "mode chat only: the spoke channel as <team>/<channel>. Default: the spoke's hub channel. The hub thread always opens in the hub's configured channel (Mattermost hub channel, or the Teams ops channel).",
        },
      },
      required: ['persona', 'message'],
      additionalProperties: false,
    },
  };
}

function diagnosticRunTool() {
  return {
    name: DIAGNOSTIC_RUN_TOOL,
    description:
      'Start a run-diagnostic on one tenant gateway (the hub tenant or a spoke). Read-only probe: gateway health, layers, plugins, channels, cron errors and agents. checks ["web-scrape"] also asks that sidecar to POST https://example.com/ through its loopback control proxy to the spoke web/scrape route (one page-unit when Firecrawl is up; the URL is fixed). Returns the directive id. Read the result with tenants_diagnostic_get. Hub-admin session only. No other directive type is available here.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description:
            'Tenant slug, as diagnostics_namespaces lists it (the hub gateway tenant or a spoke)',
        },
        reason: { type: 'string', description: 'Why the diagnostic is run (3-500 characters)' },
        ticket: { type: 'string', description: 'Planka card id or other reference. Optional.' },
        checks: {
          type: 'array',
          items: { type: 'string', enum: ['web-scrape'] },
          minItems: 1,
          maxItems: 1,
          description:
            'Optional. ["web-scrape"] runs the authenticated spoke-path Firecrawl smoke. Omit for the read-only probe.',
        },
      },
      required: ['slug', 'reason'],
      additionalProperties: false,
    },
  };
}

function diagnosticGetTool() {
  return {
    name: DIAGNOSTIC_GET_TOOL,
    description:
      'Read one run-diagnostic directive by id: status (queued, dispatched, done, failed) and, when finished, the probe result. Hub-admin session only.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Tenant slug the diagnostic ran on' },
        directiveId: { type: 'string', description: 'id returned by tenants_diagnostic_run' },
      },
      required: ['slug', 'directiveId'],
      additionalProperties: false,
    },
  };
}

function pulseRenderTool() {
  return {
    name: PULSE_RENDER_TOOL,
    description:
      "Screenshot one page of a tenant's Pulse (a spoke, or `hub` for the hub Pulse) as a signed-in viewer, without a password: the Control API mints a one-time 120 s viewer ticket for you and the tenant gateway's browser signs in with it (15-minute read-only session, nothing can be changed). Returns the PNG plus title, HTTP status, visible text excerpt and console errors. Hub-admin session only.",
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Tenant slug (hub for the hub Pulse)' },
        path: {
          type: 'string',
          description:
            'Pulse path, e.g. / or /website or /admin?tab=models (same-origin path only). Default /',
        },
        width: {
          type: 'integer',
          minimum: 320,
          maximum: 1920,
          description: 'Viewport width (default 1280)',
        },
        height: {
          type: 'integer',
          minimum: 400,
          maximum: 4000,
          description: 'Viewport height (default 1600)',
        },
        fullPage: {
          type: 'boolean',
          description: 'Capture the whole page height (capped at 8000 px)',
        },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  };
}

function diagramRenderTool() {
  return {
    name: DIAGRAM_RENDER_TOOL,
    description:
      'Render Mermaid source on the hub render service as one tenant. Returns a PNG preview you can look at (longest side at most 1200 px), deterministic geometry checks (errors: node_overlap, label_clipped, label_overflow, canvas_too_large; warnings: edge_label_overlap, edge_crossing, too_many_nodes) and render metadata. Inspect the preview and the checks before embedding anything (mermaid skill: render, check, revise up to 3 rounds, then SHIP / FIX / ESCALATE). Set includeArtifact once you SHIP to get the full SVG or PNG as base64. Parse errors come back as an error with the Mermaid message. Nothing is stored; every render is audited without its content.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Tenant the render is for (hub for hub work)' },
        source: { type: 'string', description: 'Mermaid source, no fences (at most 64 KiB)' },
        format: {
          type: 'string',
          enum: ['png', 'svg'],
          description: 'svg for websites and archives, png for Docs, Word and chat (default png)',
        },
        scale: { type: 'integer', enum: [1, 2], description: 'PNG scale (default 2)' },
        theme: {
          type: 'string',
          enum: ['default', 'neutral', 'brand'],
          description: 'brand needs the brand argument (default default)',
        },
        brand: {
          type: 'object',
          description:
            'The brand.json diagram block: hex colours (primaryColor, primaryTextColor, primaryBorderColor, lineColor, secondaryColor, tertiaryColor, background, mainBkg, ...) and fontFamily (Inter, Open Sans, Noto Sans, Liberation Sans, DejaVu Sans, Noto Serif, Liberation Serif)',
        },
        layout: {
          type: 'string',
          enum: ['dagre', 'elk'],
          description:
            'Start with dagre; try elk when the checks or your eyes report crossings on a dense flowchart',
        },
        background: {
          type: 'string',
          enum: ['white', 'transparent'],
          description: 'Default white',
        },
        maxEdge: {
          type: 'integer',
          minimum: 512,
          maximum: 8192,
          description: 'canvas_too_large above this many px on the long side (default 4096)',
        },
        maxNodes: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'too_many_nodes above this (default 20, the style cap)',
        },
        includeArtifact: {
          type: 'boolean',
          description:
            'Return the full artifact as base64 (default false: preview and checks only)',
        },
      },
      required: ['slug', 'source'],
      additionalProperties: false,
    },
  };
}

/** The render tools exist only where the hub runs the render service: an agent without them keeps the fenced source. */
export function renderEnabled(env = process.env) {
  return env.MCP_AXLE_RENDER_ENABLED === 'true';
}

function renderCatalog(env) {
  return renderEnabled(env) ? [diagramRenderTool(), htmlRenderTool()] : [];
}

function htmlRenderTool() {
  return {
    name: HTML_RENDER_TOOL,
    description:
      'Render one self-contained HTML document to PDF on the hub render service (Gotenberg 9) as one tenant, with PNG page previews you can look at. Every image, stylesheet and font must be inlined as a data: URL; any other fetchable reference is refused with the list of offending references, and nothing is fetched. Page JavaScript does not run. Set includeArtifact to get the PDF as base64. Nothing is stored; every render is audited without its content.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Tenant the render is for (hub for hub work)' },
        html: {
          type: 'string',
          description:
            'The complete HTML document (the Control API accepts at most 256 KiB per call)',
        },
        paper: { type: 'string', enum: ['A4', 'Letter', 'Legal', 'A5'], description: 'Default A4' },
        landscape: { type: 'boolean' },
        marginsIn: {
          type: 'object',
          description: '{top, right, bottom, left} in inches (default 0.4 each)',
        },
        printBackground: { type: 'boolean', description: 'Default true' },
        preferCssPageSize: {
          type: 'boolean',
          description: "Use the document's @page size instead of paper",
        },
        scale: { type: 'number', minimum: 0.1, maximum: 2 },
        previews: {
          type: 'integer',
          minimum: 0,
          maximum: 10,
          description: 'Page previews to return, from page 1 (default 3)',
        },
        includeArtifact: {
          type: 'boolean',
          description: 'Return the PDF as base64 (default false)',
        },
      },
      required: ['slug', 'html'],
      additionalProperties: false,
    },
  };
}

/** Deep copy without secret-named string fields; other strings scrubbed of those values. */
function redactDeep(value, secrets) {
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && SECRET_FIELD.test(key)) continue;
      out[key] = redactDeep(item, secrets);
    }
    return out;
  }
  return typeof value === 'string' ? scrub(value, secrets) : value;
}

/** Public directive fields only, secret-named values dropped. */
export function diagnosticToolResult(body) {
  if (!body || typeof body !== 'object') return {};
  const secrets = [];
  collectSecretValues(body, secrets);
  const out = {};
  for (const key of DIAGNOSTIC_RESULT_KEYS) {
    if (Object.hasOwn(body, key)) out[key] = redactDeep(body[key], secrets);
  }
  const result = out.result && typeof out.result === 'object' ? out.result : null;
  if (
    result &&
    (Object.hasOwn(result, 'webScrape') ||
      Object.hasOwn(result, 'checksOk') ||
      Array.isArray(result.failedChecks))
  ) {
    const failed = new Set();
    if (Array.isArray(result.failedChecks)) {
      for (const name of result.failedChecks) {
        if (typeof name === 'string' && name.trim()) failed.add(name.trim());
      }
    }
    if (
      Object.hasOwn(result, 'webScrape') &&
      !(result.webScrape && typeof result.webScrape === 'object' && result.webScrape.ok === true)
    ) {
      failed.add('web-scrape');
    }
    out.checksOk = result.checksOk !== false && failed.size === 0;
    out.failedChecks = [...failed];
  }
  return out;
}

function collectSecretValues(value, out) {
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && SECRET_FIELD.test(key) && item.length >= 8) out.push(item);
    else if (item && typeof item === 'object') collectSecretValues(item, out);
  }
}

function scrub(text, secrets) {
  let out = String(text);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    out = out.split(secret).join('[REDACTED]');
  return out;
}

/** Public conversation fields only. Secret-named values are dropped and scrubbed out of the rest. */
export function conversationToolResult(body) {
  const secrets = [];
  collectSecretValues(body, secrets);
  const out = {};
  if (!body || typeof body !== 'object') return out;
  for (const key of CONVERSATION_RESULT_KEYS) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    out[key] = typeof value === 'string' ? scrub(value, secrets) : value;
  }
  return out;
}

function announceTool() {
  return {
    name: ANNOUNCE_TOOL,
    description:
      'Post one announcement in a spoke\'s Axle channel (HA10), verbatim as a new post prefixed "Brightwire: ". Teams spoke: the spoke\'s own Teams bot posts in its "Axle" channel (gateway.channels.msteams.hubNotices.target). Mattermost spoke: the Hub Agent bot posts in the spoke\'s Hub Agent channel (usually <team>/hub). No agent turn and no AI rewording. Use for platform changes, maintenance and outages, not routine requests. A spoke with neither is refused. At most 10 per spoke per 24 hours. Audited. Returns the announcement id and status; read the posted Teams message id with tenants_announcement_get. Hub-admin session only.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Spoke tenant slug (not the hub)' },
        message: {
          type: 'string',
          description: 'Plain text. Line breaks are kept. Up to 1988 characters.',
        },
      },
      required: ['slug', 'message'],
      additionalProperties: false,
    },
  };
}

function announcementGetTool() {
  return {
    name: ANNOUNCEMENT_GET_TOOL,
    description:
      'Read one Axle channel announcement by id: status (queued, dispatched, done, failed), whether it posted, and the Teams message id. Hub-admin session only.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Spoke tenant slug the announcement went to' },
        announcementId: { type: 'string', description: 'id returned by tenants_announce' },
      },
      required: ['slug', 'announcementId'],
      additionalProperties: false,
    },
  };
}

function githubWebhookStatusTool() {
  return {
    name: GITHUB_WEBHOOK_STATUS_TOOL,
    description:
      'Read GitHub webhook status for this hub: enabled, URL, last delivery time, signature failures, unmapped count, dedupe hits, and whether the issue-follow sweep is active. ping reads the latest GitHub ping delivery and does not redeliver it. The secret is not returned. Hub-admin session only.',
    inputSchema: {
      type: 'object',
      properties: {
        ping: {
          type: 'boolean',
          description: 'When true, include the latest ping delivery. This does not redeliver it.',
        },
      },
      additionalProperties: false,
    },
  };
}

function githubWebhookHookTool() {
  return {
    name: GITHUB_WEBHOOK_HOOK_TOOL,
    description:
      'Read or repair the GitHub App hook (url, JSON content type, secret, SSL verification). action read does not change the App. action repair PATCHes /app/hook/config and reports events the API cannot change. redeliverPing redelivers the latest ping and is off unless set. This tool does not run by itself. Hub-admin session only.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'repair'] },
        redeliverPing: {
          type: 'boolean',
          description: 'With action repair, redeliver the latest ping. Ignored on read.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  };
}

async function callGithubWebhookStatus(args, auth, deps) {
  assertHubAdminSession(auth, GITHUB_WEBHOOK_STATUS_TOOL);
  const extra = Object.keys(args || {}).filter((key) => key !== 'ping');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  if (args?.ping != null && typeof args.ping !== 'boolean')
    throw Object.assign(new Error('ping must be a boolean'), { code: 'invalid_params' });
  const query = args?.ping === true ? '?ping=true' : '';
  return controlJson(
    `${deps.controlApiBase}/api/github/webhooks/status${query}`,
    { headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' } },
    deps,
  );
}

async function callGithubWebhookHook(args, auth, deps) {
  assertHubAdminSession(auth, GITHUB_WEBHOOK_HOOK_TOOL);
  const extra = Object.keys(args || {}).filter(
    (key) => key !== 'action' && key !== 'redeliverPing',
  );
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  if (args?.action !== 'read' && args?.action !== 'repair')
    throw Object.assign(new Error('action must be read or repair'), { code: 'invalid_params' });
  if (args.redeliverPing != null && typeof args.redeliverPing !== 'boolean')
    throw Object.assign(new Error('redeliverPing must be a boolean'), { code: 'invalid_params' });
  if (args.action === 'read') {
    return controlJson(
      `${deps.controlApiBase}/api/github/hook/config`,
      { headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' } },
      deps,
    );
  }
  return controlJson(
    `${deps.controlApiBase}/api/github/hook/config`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ repair: true, redeliverPing: args.redeliverPing === true }),
    },
    deps,
  );
}

function operatorPolicyTool() {
  return {
    name: OPERATOR_POLICY_TOOL,
    description:
      "Read this hub's hub admin policy (the fleet repo's policies/hub-admin.yaml on main, schema hub-admin-policy.v1): handles, channels, hours, what the assistant may merge, when to ask, the decision-mention protocol, delegation routes, routine overrides and caps. Read-only. Skills name its values as policy.<key>. Hub-admin session only.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
}

async function callOperatorPolicy(auth, deps) {
  if (
    !isHubAdminSession(auth?.principal) &&
    !isRestrictedAssistantPrincipal(auth?.principal) &&
    !isPollerAssistantPrincipal(auth?.principal) &&
    !isServiceAccountPolicyCaller(auth?.principal, edgeEnv(deps))
  ) {
    assertHubAdminSession(auth, OPERATOR_POLICY_TOOL);
  }
  return controlJson(
    `${deps.controlApiBase}/api/hub/admin-policy`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

function cloudCostReportTool() {
  return {
    name: CLOUD_COST_REPORT_TOOL,
    description:
      "Read this hub's cloud cost report (cloud-cost-report.v1). since is the window sent to GET /api/fleet/cloud-cost (30d). provider, when set, is gcp or azure and is forwarded on that request. Read-only. The Control API reads the cloud and audits the call as this session (cost.read). This tool holds no cloud credential. Hub-admin session only.",
    inputSchema: {
      type: 'object',
      properties: {
        since: {
          type: 'string',
          description: 'Window passed to the route. The route accepts 30d.',
        },
        provider: {
          type: 'string',
          enum: [...CLOUD_COST_PROVIDERS],
          description: 'Optional provider (gcp or azure), forwarded to the route.',
        },
      },
      required: ['since'],
      additionalProperties: false,
    },
  };
}

/** GET /api/fleet/cloud-cost as the session's exchanged token. The route writes cost.read for that principal. */
async function callCloudCostReport(args, auth, deps) {
  if (!isHubAdminSession(auth?.principal) && !isRestrictedAssistantPrincipal(auth?.principal)) {
    assertHubAdminSession(auth, CLOUD_COST_REPORT_TOOL);
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('since is required'), { code: 'invalid_params' });
  }
  const extra = Object.keys(args).filter((key) => key !== 'since' && key !== 'provider');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const since = typeof args.since === 'string' ? args.since.trim() : '';
  if (!since) throw Object.assign(new Error('since is required'), { code: 'invalid_params' });
  const query = new URLSearchParams({ since });
  if (args.provider !== undefined) {
    if (typeof args.provider !== 'string' || !CLOUD_COST_PROVIDERS.includes(args.provider)) {
      throw Object.assign(new Error(`provider must be one of ${CLOUD_COST_PROVIDERS.join(', ')}`), {
        code: 'invalid_params',
      });
    }
    query.set('provider', args.provider);
  }
  return controlJson(
    `${deps.controlApiBase}/api/fleet/cloud-cost?${query}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

function cloudPowerInventoryTool() {
  return {
    name: CLOUD_POWER_INVENTORY_TOOL,
    description:
      'Read this installation\'s cloud power inventory (cloud-power-inventory.v1) from GET /api/fleet/cloud-power. Lists resources that carry this installation\'s ownership mark, each with its live state and support-matrix row, and whether a power runner is installed. provider, when set, is gcp or azure. Azure is the only adapter. Another provider answers "not supported yet". Read-only. This tool does not stop or start anything and holds no cloud credential. The Control API audits the call as this session (cloud-power.read). A hub admin, a hub-bound hub agent, or the hub admin assistant.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: [...CLOUD_POWER_PROVIDERS],
          description: 'Optional provider (gcp or azure), forwarded to the route.',
        },
      },
      additionalProperties: false,
    },
  };
}

/** GET /api/fleet/cloud-power as the session's exchanged token. The route writes cloud-power.read. */
async function callCloudPowerInventory(args, auth, deps) {
  const principal = auth?.principal;
  if (
    !isHubAdminSession(principal) &&
    !isHubBoundAgentPrincipal(principal) &&
    !isRestrictedAssistantPrincipal(principal)
  ) {
    throw Object.assign(
      new Error(
        `${CLOUD_POWER_INVENTORY_TOOL} is only for a hub admin, a hub agent, or the hub admin assistant`,
      ),
      { code: 'forbidden' },
    );
  }
  const input = args === undefined || args === null ? {} : args;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('arguments must be an object'), { code: 'invalid_params' });
  }
  const extra = Object.keys(input).filter((key) => key !== 'provider');
  if (extra.length) {
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  }
  const query = new URLSearchParams();
  if (input.provider !== undefined) {
    if (typeof input.provider !== 'string' || !CLOUD_POWER_PROVIDERS.includes(input.provider)) {
      throw Object.assign(
        new Error(`provider must be one of ${CLOUD_POWER_PROVIDERS.join(', ')}`),
        {
          code: 'invalid_params',
        },
      );
    }
    query.set('provider', input.provider);
  }
  const qs = query.toString();
  return controlJson(
    `${deps.controlApiBase}/api/fleet/cloud-power${qs ? `?${qs}` : ''}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

function runnersRefusalsTool() {
  return {
    name: RUNNERS_REFUSALS_TOOL,
    description:
      'Read the hub-wide counted refused build-request summary (Spoke Build Lane F14 / Section 10 Q1) from GET /api/runners/refusals, grouped by missingCapability with Q1 threshold flags. Optional filters: missingCapability (slug) and since (ISO-8601 timestamp). Read-only. Hub-admin and restricted assistant sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        missingCapability: {
          type: 'string',
          description: 'Optional normalized missing-capability slug filter (e.g. stored-input).',
        },
        since: {
          type: 'string',
          description: 'Optional ISO-8601 lower bound timestamp filter.',
        },
      },
      additionalProperties: false,
    },
  };
}

/** GET /api/runners/refusals as the session token (hub-admin or restricted assistant). */
async function callRunnersRefusals(args, auth, deps) {
  if (!isHubAdminSession(auth?.principal) && !isRestrictedAssistantPrincipal(auth?.principal)) {
    assertHubAdminSession(auth, RUNNERS_REFUSALS_TOOL);
  }
  const input = args === undefined || args === null ? {} : args;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('arguments must be an object'), { code: 'invalid_params' });
  }
  const extra = Object.keys(input).filter((k) => k !== 'missingCapability' && k !== 'since');
  if (extra.length) {
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  }
  const query = new URLSearchParams();
  if (input.missingCapability !== undefined) {
    if (typeof input.missingCapability !== 'string' || !input.missingCapability.trim()) {
      throw Object.assign(new Error('missingCapability must be a non-empty string'), {
        code: 'invalid_params',
      });
    }
    query.set('missingCapability', input.missingCapability.trim());
  }
  if (input.since !== undefined) {
    if (typeof input.since !== 'string' || !input.since.trim()) {
      throw Object.assign(new Error('since must be a non-empty ISO-8601 string'), {
        code: 'invalid_params',
      });
    }
    query.set('since', input.since.trim());
  }
  const qs = query.toString();
  return controlJson(
    `${deps.controlApiBase}/api/runners/refusals${qs ? `?${qs}` : ''}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

function hubMemoryNoteTool() {
  return {
    name: HUB_MEMORY_NOTE_TOOL,
    description: `Queue one durable fact, rule or decision for this hub's assistant memory (MemPalace wing hub-admin-assistant, room notes; the weekly archive job files it). Call it when you learn something durable that has no card, PR or thread of its own to carry it, or when you save one to your own private memory. source is required: the card, PR, thread or request link the note rests on. text is 1-${HUB_MEMORY_TEXT_MAX} characters, with no secrets, tokens, personal email addresses, machine ids or tailnet hostnames (the server refuses a match with 400 and stores nothing). The same text and source within 30 days returns the existing id. A kind: rule note changes no policy: it is a candidate for the memory port (a pull request to policies/hub-admin.yaml) and shows under "Waiting on you" in the decisions digest. Capped per hub per day. Hub-admin session only.`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [...HUB_MEMORY_KINDS],
          description: 'fact, rule or decision',
        },
        text: { type: 'string', description: `The note, 1-${HUB_MEMORY_TEXT_MAX} characters` },
        source: {
          type: 'string',
          description: 'Card, PR, thread or request link the note rests on',
        },
        date: {
          type: 'string',
          description: 'YYYY-MM-DD the fact dates from; defaults to today (UTC)',
        },
      },
      required: ['kind', 'text', 'source'],
      additionalProperties: false,
    },
  };
}

async function callHubMemoryNote(args, auth, deps) {
  assertHubMemoryCaller(auth, HUB_MEMORY_NOTE_TOOL, deps);
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw Object.assign(new Error('kind, text and source are required'), {
      code: 'invalid_params',
    });
  const extra = Object.keys(args).filter(
    (key) => !['kind', 'text', 'source', 'date'].includes(key),
  );
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  if (!HUB_MEMORY_KINDS.includes(args.kind))
    throw Object.assign(new Error(`kind must be one of ${HUB_MEMORY_KINDS.join(', ')}`), {
      code: 'invalid_params',
    });
  if (
    typeof args.text !== 'string' ||
    !args.text.trim() ||
    args.text.length > HUB_MEMORY_TEXT_MAX
  ) {
    throw Object.assign(new Error(`text must be 1-${HUB_MEMORY_TEXT_MAX} characters`), {
      code: 'invalid_params',
    });
  }
  if (
    typeof args.source !== 'string' ||
    !args.source.trim() ||
    args.source.length > HUB_MEMORY_SOURCE_MAX
  ) {
    throw Object.assign(new Error('source is required: a card, PR, thread or request link'), {
      code: 'invalid_params',
    });
  }
  if (args.date !== undefined && typeof args.date !== 'string')
    throw Object.assign(new Error('date must be YYYY-MM-DD'), { code: 'invalid_params' });
  const payload = { kind: args.kind, text: args.text, source: args.source };
  if (args.date) payload.date = args.date;
  const body = await controlJson(
    `${deps.controlApiBase}/api/hub/memory/notes`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    deps,
  );
  return { id: body?.id, status: body?.status, duplicate: body?.duplicate === true };
}

async function callPlanTool(name, args, auth, deps) {
  if (edgeEnv(deps).MCP_AXLE_PLANS_ENABLED !== 'true') {
    throw Object.assign(new Error(`tool ${name} is not enabled on this edge`), {
      code: 'forbidden',
    });
  }
  if (!isHubAdminSession(auth?.principal) && !isRestrictedAssistantPrincipal(auth?.principal)) {
    assertHubAdminSession(auth, name);
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (name === 'plan_record') {
    if (typeof a.actionId !== 'string' || !a.actionId.trim()) {
      throw Object.assign(new Error('actionId is required'), { code: 'invalid_params' });
    }
    if (!a.params || typeof a.params !== 'object' || Array.isArray(a.params)) {
      throw Object.assign(new Error('params object is required'), { code: 'invalid_params' });
    }
    if (typeof a.why !== 'string' || !a.why.trim()) {
      throw Object.assign(new Error('why is required'), { code: 'invalid_params' });
    }
    return controlJson(
      `${deps.controlApiBase}/api/hub/plans`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${auth.controlToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(a),
      },
      deps,
    );
  }
  if (name === 'plan_list') {
    rejectOutOfRange(a.limit, 'limit', 1, 100);
    const qs = new URLSearchParams();
    for (const k of ['threadRef', 'cardId', 'state', 'limit']) {
      if (a[k] !== undefined && a[k] !== null && a[k] !== '') qs.set(k, String(a[k]));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return controlJson(
      `${deps.controlApiBase}/api/hub/plans${suffix}`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
      },
      deps,
    );
  }
  if (name === 'plan_close') {
    if (typeof a.planId !== 'string' || !a.planId.trim()) {
      throw Object.assign(new Error('planId is required'), { code: 'invalid_params' });
    }
    const payload = {};
    if (typeof a.reason === 'string') payload.reason = a.reason;
    if (typeof a.resolution === 'string') payload.resolution = a.resolution;
    return controlJson(
      `${deps.controlApiBase}/api/hub/plans/${encodeURIComponent(a.planId.trim())}/close`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${auth.controlToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
      },
      deps,
    );
  }
  throw Object.assign(new Error(`unknown plan tool ${name}`), { code: 'forbidden' });
}

const CLOUD_POWER_REQUEST_ALLOWED_KEYS = new Set([
  'operation',
  'reason',
  'resumeRoute',
  'threadRef',
  'cardId',
]);
const CLOUD_POWER_FORBIDDEN_TARGET_KEY_SET = new Set(CLOUD_POWER_FORBIDDEN_TARGET_KEYS);

async function callCloudPowerRequest(args, auth, deps) {
  if (edgeEnv(deps).MCP_AXLE_PLANS_ENABLED !== 'true') {
    throw Object.assign(
      new Error(`tool ${CLOUD_POWER_REQUEST_TOOL_NAME} is not enabled on this edge`),
      {
        code: 'forbidden',
      },
    );
  }
  const principal = auth?.principal;
  const assistantAllowed =
    isRestrictedAssistantPrincipal(principal) &&
    principalScopes(principal).includes('assistant:cloud-power-request');
  if (!isHubAdminSession(principal) && !assistantAllowed && !isHubBoundAgentPrincipal(principal)) {
    throw Object.assign(
      new Error(
        `${CLOUD_POWER_REQUEST_TOOL_NAME} requires a hub-admin session, restricted assistant with assistant:cloud-power-request, or hub-bound hub-agent`,
      ),
      { code: 'forbidden' },
    );
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('arguments must be an object'), { code: 'invalid_params' });
  }
  for (const key of Object.keys(args)) {
    if (CLOUD_POWER_FORBIDDEN_TARGET_KEY_SET.has(key)) {
      throw Object.assign(
        new Error(`${CLOUD_POWER_REQUEST_TOOL_NAME} does not accept target parameter ${key}`),
        { code: 'invalid_params' },
      );
    }
    if (!CLOUD_POWER_REQUEST_ALLOWED_KEYS.has(key)) {
      throw Object.assign(new Error(`unknown parameter ${key}`), { code: 'invalid_params' });
    }
  }
  if (args.operation !== 'pause' && args.operation !== 'resume') {
    throw Object.assign(new Error('operation must be pause or resume'), { code: 'invalid_params' });
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!reason || reason.length > 1000) {
    throw Object.assign(new Error('reason is required (max 1000 chars)'), {
      code: 'invalid_params',
    });
  }
  const payload = {
    actionId: args.operation === 'pause' ? 'cloud-power-pause' : 'cloud-power-resume',
    params: {},
    why: reason,
  };
  if (args.resumeRoute !== undefined) {
    if (
      typeof args.resumeRoute !== 'string' ||
      !CLOUD_POWER_RESUME_ROUTES.includes(args.resumeRoute)
    ) {
      throw Object.assign(
        new Error(`resumeRoute must be one of ${CLOUD_POWER_RESUME_ROUTES.join(', ')}`),
        { code: 'invalid_params' },
      );
    }
    payload.resumeRoute = args.resumeRoute;
  }
  if (args.threadRef !== undefined) {
    if (typeof args.threadRef !== 'string' || args.threadRef.trim().length > 200) {
      throw Object.assign(new Error('threadRef must be a string (max 200 chars)'), {
        code: 'invalid_params',
      });
    }
    const threadRef = args.threadRef.trim();
    if (threadRef) payload.threadRef = threadRef;
  }
  if (args.cardId !== undefined) {
    if (typeof args.cardId !== 'string' || args.cardId.trim().length > 128) {
      throw Object.assign(new Error('cardId must be a string (max 128 chars)'), {
        code: 'invalid_params',
      });
    }
    const cardId = args.cardId.trim();
    if (cardId) payload.cardId = cardId;
  }
  return controlJson(
    `${deps.controlApiBase}/api/hub/plans`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    deps,
  );
}

const SAFE_KIT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KIT_TOOLS = Object.freeze([
  {
    name: 'skills_list',
    description:
      'List baked hub admin kit skills and deployment overlay skills with SHA-256 digests (served from /kit with no runtime GitHub dependency).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'skill_get',
    description: 'Read one hub admin kit or deployment overlay skill by name with its SHA-256.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Skill name (e.g. pr-cleanup)' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'action_get',
    description:
      'Read one vetted kit-action.v1 definition and its SHA-256 digest by action id (e.g. fleet-adopt-release).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Kit action id' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
]);

function kitTool(name) {
  return KIT_TOOLS.find((t) => t.name === name) || null;
}

const SAFE_HANDOFF_ID_RE = /^[0-9a-f-]{8,64}$/i;

async function callMaintainerHandoff(name, args, auth, deps) {
  if (edgeEnv(deps).MCP_AXLE_OBSERVER_HANDOFF_ENABLED !== 'true') {
    throw Object.assign(new Error(`tool ${name} is not enabled on this edge`), {
      code: 'forbidden',
    });
  }
  const principal = auth?.principal;
  const isObserver = principal?.kind === 'observer';
  const isResponder =
    isHubAdminSession(principal) ||
    isRestrictedAssistantPrincipal(principal) ||
    isHubAgentPrincipal(principal);
  if (name === 'maintainer_handoff_create' || name === 'maintainer_handoff_followup') {
    if (!isObserver) {
      throw Object.assign(new Error(`${name} requires an observer token`), { code: 'forbidden' });
    }
  } else if (name === 'maintainer_handoff_reply') {
    if (!isResponder) {
      throw Object.assign(new Error(`${name} requires a hub responder principal`), {
        code: 'forbidden',
      });
    }
  } else if (!isObserver && !isResponder) {
    throw Object.assign(new Error(`principal cannot call ${name}`), { code: 'forbidden' });
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const headers = {
    authorization: `Bearer ${auth.controlToken}`,
    accept: 'application/json',
  };
  const jsonHeaders = { ...headers, 'content-type': 'application/json' };
  if (name === 'maintainer_handoff_create') {
    return controlJson(
      `${deps.controlApiBase}/api/maintainer-handoffs`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify(a) },
      deps,
    );
  }
  if (name === 'maintainer_handoff_list') {
    rejectOutOfRange(a.limit, 'limit', 1, 200);
    const qs = new URLSearchParams();
    if (typeof a.status === 'string' && a.status.trim()) qs.set('status', a.status.trim());
    if (a.limit !== undefined && a.limit !== null && a.limit !== '')
      qs.set('limit', String(a.limit));
    const q = qs.toString();
    return controlJson(
      `${deps.controlApiBase}/api/maintainer-handoffs${q ? `?${q}` : ''}`,
      { method: 'GET', headers },
      deps,
    );
  }
  const id = typeof a.id === 'string' ? a.id.trim() : '';
  if (!id || !SAFE_HANDOFF_ID_RE.test(id)) {
    throw Object.assign(new Error('valid handoff id is required'), { code: 'invalid_params' });
  }
  if (name === 'maintainer_handoff_get') {
    return controlJson(
      `${deps.controlApiBase}/api/maintainer-handoffs/${encodeURIComponent(id)}`,
      { method: 'GET', headers },
      deps,
    );
  }
  const rest = { ...a };
  delete rest.id;
  if (name === 'maintainer_handoff_followup') {
    return controlJson(
      `${deps.controlApiBase}/api/maintainer-handoffs/${encodeURIComponent(id)}/followup`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify(rest) },
      deps,
    );
  }
  if (name === 'maintainer_handoff_reply') {
    return controlJson(
      `${deps.controlApiBase}/api/maintainer-handoffs/${encodeURIComponent(id)}/reply`,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify(rest) },
      deps,
    );
  }
  throw Object.assign(new Error(`unknown maintainer handoff tool ${name}`), { code: 'forbidden' });
}

function testbedLeaseEdgeEnabled(env) {
  return env?.HUB_DEPLOYMENT_TIER === 'testbed' && env?.MCP_AXLE_OBSERVER_TESTBED_LEASE === 'true';
}

async function callTestbedLease(name, args, auth, deps) {
  const env = edgeEnv(deps);
  if (!testbedLeaseEdgeEnabled(env)) {
    throw Object.assign(
      new Error(
        `tool ${name} is disabled (requires HUB_DEPLOYMENT_TIER=testbed and MCP_AXLE_OBSERVER_TESTBED_LEASE=true)`,
      ),
      { code: 'forbidden' },
    );
  }
  const principal = auth?.principal;
  const isObserver =
    principal?.kind === 'observer' &&
    principal.binding === 'hub' &&
    Array.isArray(principal.scopes) &&
    principal.scopes.includes('testbed:verify');
  const isAdmin = isHubAdminSession(principal);
  if (!isObserver && !isAdmin) {
    throw Object.assign(new Error(`${name} requires a hub-admin session or testbed:verify scope`), {
      code: 'forbidden',
    });
  }
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    throw Object.assign(new Error('arguments must be an object'), { code: 'invalid_params' });
  }
  const a = args || {};
  const headers = {
    authorization: `Bearer ${auth.controlToken}`,
    accept: 'application/json',
  };
  if (name === 'testbed_lease_status') {
    const extra = Object.keys(a);
    if (extra.length) {
      throw Object.assign(new Error(`unexpected argument ${extra[0]}`), {
        code: 'invalid_params',
      });
    }
    return controlJson(
      `${deps.controlApiBase}/api/testbed/leases`,
      { method: 'GET', headers },
      deps,
    );
  }
  if (name === 'testbed_lease_acquire') {
    const extra = Object.keys(a).filter(
      (k) => !['mode', 'reason', 'ttlMinutes', 'holderLabel'].includes(k),
    );
    if (extra.length) {
      throw Object.assign(new Error(`unexpected argument ${extra[0]}`), {
        code: 'invalid_params',
      });
    }
    const mode = typeof a.mode === 'string' ? a.mode.trim().toLowerCase() : '';
    if (!TESTBED_LEASE_MODES.includes(mode)) {
      throw Object.assign(new Error(`mode must be one of ${TESTBED_LEASE_MODES.join(', ')}`), {
        code: 'invalid_params',
      });
    }
    const reason = typeof a.reason === 'string' ? a.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) {
      throw Object.assign(new Error('reason must be 3..500 characters'), {
        code: 'invalid_params',
      });
    }
    const payload = { mode, reason };
    if (a.ttlMinutes !== undefined) {
      if (
        !Number.isInteger(a.ttlMinutes) ||
        a.ttlMinutes < TESTBED_LEASE_MIN_TTL_MINUTES ||
        a.ttlMinutes > TESTBED_LEASE_MAX_TTL_MINUTES
      ) {
        throw Object.assign(
          new Error(
            `ttlMinutes must be an integer between ${TESTBED_LEASE_MIN_TTL_MINUTES} and ${TESTBED_LEASE_MAX_TTL_MINUTES}`,
          ),
          { code: 'invalid_params' },
        );
      }
      payload.ttlMinutes = a.ttlMinutes;
    }
    if (a.holderLabel !== undefined) {
      if (typeof a.holderLabel !== 'string' || a.holderLabel.trim().length > 120) {
        throw Object.assign(new Error('holderLabel must be a string up to 120 characters'), {
          code: 'invalid_params',
        });
      }
      payload.holderLabel = a.holderLabel.trim();
    }
    return controlJson(
      `${deps.controlApiBase}/api/testbed/leases`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      deps,
    );
  }
  if (name === 'testbed_lease_release') {
    const extra = Object.keys(a).filter((k) => !['id', 'force', 'reason'].includes(k));
    if (extra.length) {
      throw Object.assign(new Error(`unexpected argument ${extra[0]}`), {
        code: 'invalid_params',
      });
    }
    let id = '';
    if (a.id !== undefined) {
      id = typeof a.id === 'string' ? a.id.trim() : '';
      if (!TESTBED_LEASE_ID_RE.test(id)) {
        throw Object.assign(new Error('invalid lease id'), { code: 'invalid_params' });
      }
    }
    const qs = new URLSearchParams();
    if (a.force !== undefined) {
      if (typeof a.force !== 'boolean') {
        throw Object.assign(new Error('force must be a boolean'), { code: 'invalid_params' });
      }
      if (a.force) qs.set('force', 'true');
    }
    if (a.reason !== undefined) {
      if (typeof a.reason !== 'string' || a.reason.trim().length > 500) {
        throw Object.assign(new Error('reason must be a string up to 500 characters'), {
          code: 'invalid_params',
        });
      }
      if (a.reason.trim()) qs.set('reason', a.reason.trim());
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const path = id ? `/api/testbed/leases/${encodeURIComponent(id)}` : '/api/testbed/leases';
    return controlJson(
      `${deps.controlApiBase}${path}${suffix}`,
      { method: 'DELETE', headers },
      deps,
    );
  }
  throw Object.assign(new Error(`unknown testbed lease tool ${name}`), { code: 'forbidden' });
}

function partnerTelemetryCatalog(principal) {
  if (principal?.kind !== 'partner-telemetry') return [];
  return [
    {
      name: PARTNER_TELEMETRY_TENANTS_TOOL,
      description:
        'List explicitly opted-in spoke slugs and their telemetry consent levels. Non-opted-in spokes are omitted.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: TENANTS_TELEMETRY_TOOL,
      description:
        'Read latest telemetry, history, and expected hashes for one explicitly opted-in spoke. Fails closed when opt-in is off or revoked.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Opted-in tenant slug' },
          history: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: 'Optional history length (default 20)',
          },
        },
        required: ['slug'],
        additionalProperties: false,
      },
    },
    {
      name: TENANTS_EXPECTED_HASHES_TOOL,
      description:
        'Read expected operator-layer hashes for one explicitly opted-in spoke. Fails closed when opt-in is off or revoked.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Opted-in tenant slug' },
        },
        required: ['slug'],
        additionalProperties: false,
      },
    },
  ];
}

async function callPartnerTelemetry(name, args, auth, deps) {
  const principal = auth?.principal;
  if (
    principal?.kind !== 'partner-telemetry' ||
    principal.binding !== 'hub' ||
    !principalScopes(principal).includes('telemetry:read')
  ) {
    throw Object.assign(new Error(`${name} requires a partner telemetry token`), {
      code: 'forbidden',
    });
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const headers = {
    authorization: `Bearer ${auth.controlToken}`,
    accept: 'application/json',
  };
  if (name === PARTNER_TELEMETRY_TENANTS_TOOL) {
    return controlJson(
      `${deps.controlApiBase}/api/partner-telemetry/tenants`,
      { method: 'GET', headers },
      deps,
    );
  }
  const slug = typeof a.slug === 'string' ? a.slug.trim() : '';
  if (!SLUG_RE.test(slug)) {
    throw Object.assign(new Error('valid tenant slug is required'), { code: 'invalid_params' });
  }
  if (name === TENANTS_TELEMETRY_TOOL) {
    const qs = new URLSearchParams();
    if (a.history !== undefined) {
      if (!Number.isInteger(a.history) || a.history < 1 || a.history > 500) {
        throw Object.assign(new Error('history must be an integer from 1 to 500'), {
          code: 'invalid_params',
        });
      }
      qs.set('history', String(a.history));
    }
    const q = qs.toString();
    return controlJson(
      `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/telemetry${q ? `?${q}` : ''}`,
      { method: 'GET', headers },
      deps,
    );
  }
  if (name === TENANTS_EXPECTED_HASHES_TOOL) {
    return controlJson(
      `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/expected-hashes`,
      { method: 'GET', headers },
      deps,
    );
  }
  throw Object.assign(new Error(`unknown partner telemetry tool ${name}`), { code: 'forbidden' });
}

async function callKitTool(name, args, auth, deps) {
  if (edgeEnv(deps).MCP_AXLE_KIT_ENABLED !== 'true') {
    throw Object.assign(new Error(`tool ${name} is not enabled on this edge`), {
      code: 'forbidden',
    });
  }
  if (!isHubAdminSession(auth?.principal) && !isRestrictedAssistantPrincipal(auth?.principal)) {
    assertHubAdminSession(auth, name);
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const headers = { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' };
  if (name === 'skills_list') {
    return controlJson(
      `${deps.controlApiBase}/api/hub/kit/skills`,
      { method: 'GET', headers },
      deps,
    );
  }
  if (name === 'skill_get') {
    const clean = typeof a.name === 'string' ? a.name.trim() : '';
    if (!clean) {
      throw Object.assign(new Error('name is required'), { code: 'invalid_params' });
    }
    if (!SAFE_KIT_ID_RE.test(clean)) {
      throw Object.assign(new Error(`invalid skill name ${clean}`), { code: 'invalid_params' });
    }
    return controlJson(
      `${deps.controlApiBase}/api/hub/kit/skills/${encodeURIComponent(clean)}`,
      { method: 'GET', headers },
      deps,
    );
  }
  if (name === 'action_get') {
    const clean = typeof a.id === 'string' ? a.id.trim() : '';
    if (!clean) {
      throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
    }
    if (!SAFE_KIT_ID_RE.test(clean)) {
      throw Object.assign(new Error(`invalid action id ${clean}`), { code: 'invalid_params' });
    }
    return controlJson(
      `${deps.controlApiBase}/api/hub/kit/actions/${encodeURIComponent(clean)}`,
      { method: 'GET', headers },
      deps,
    );
  }
  throw Object.assign(new Error(`unknown kit tool ${name}`), { code: 'forbidden' });
}

const AGENT_PROFILE_TOOLS = Object.freeze([
  {
    name: 'agent_profile',
    description:
      'Fetch this caller lane, effective MCP tool grants, shared roles.md, and versioned tool profile/runbook/skills with SHA-256 digests.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description:
            'Optional tool name (e.g. claude-code, antigravity, grok-bot). Required for hub-admin lookup; coding-agent and auditor callers always resolve their own bound tool.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agent_git_token',
    description:
      'Mint a short-lived, repo-scoped GitHub App installation token for a coding-agent service account pushing strictly to its own agent/<tool>/* branch.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: {
          type: 'string',
          description: 'Repository in owner/repo format (must be allowlisted).',
        },
        branch: {
          type: 'string',
          description:
            'Target branch strictly under agent/<tool>/* (never main or another tool prefix).',
        },
      },
      required: ['repo', 'branch'],
      additionalProperties: false,
    },
  },
]);

function agentProfileTool(name) {
  return AGENT_PROFILE_TOOLS.find((t) => t.name === name) || null;
}

function isAgentLanePrincipal(principal) {
  return (
    (principal?.kind === CODING_AGENT_KIND || principal?.kind === AUDITOR_KIND) &&
    principal.binding === 'hub'
  );
}

async function callAgentProfileTool(name, args, auth, deps) {
  const env = edgeEnv(deps);
  if (env.MCP_AXLE_AGENT_PROFILES_ENABLED !== 'true') {
    throw Object.assign(new Error(`tool ${name} is not enabled on this edge`), {
      code: 'forbidden',
    });
  }
  const principal = auth?.principal;
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const headers = { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' };
  if (name === 'agent_profile') {
    if (
      !isAgentLanePrincipal(principal) &&
      !isHubAdminSession(principal) &&
      !isRestrictedAssistantPrincipal(principal)
    ) {
      throw Object.assign(new Error('caller cannot invoke agent_profile'), { code: 'forbidden' });
    }
    const qs = new URLSearchParams();
    if (typeof a.tool === 'string' && a.tool.trim()) {
      const clean = a.tool.trim();
      if (!SAFE_AGENT_TOOL_RE.test(clean)) {
        throw Object.assign(new Error(`invalid tool name ${clean}`), { code: 'invalid_params' });
      }
      if (isAgentLanePrincipal(principal) && clean !== principal.agentTool) {
        throw Object.assign(
          new Error(`agent caller ${principal.agentTool} may only read its own profile`),
          { code: 'forbidden' },
        );
      }
      qs.set('tool', clean);
    }
    const query = qs.toString();
    return controlJson(
      `${deps.controlApiBase}/api/hub/agent-profile${query ? `?${query}` : ''}`,
      { method: 'GET', headers },
      deps,
    );
  }
  if (name === 'agent_git_token') {
    if (env.MCP_AXLE_AGENT_GIT_PUSH_ENABLED !== 'true') {
      throw Object.assign(new Error('agent_git_token is not enabled on this edge'), {
        code: 'forbidden',
      });
    }
    if (principal?.kind !== CODING_AGENT_KIND || principal.binding !== 'hub') {
      throw Object.assign(new Error('agent_git_token requires a coding-agent service account'), {
        code: 'forbidden',
      });
    }
    const repo = typeof a.repo === 'string' ? a.repo.trim() : '';
    if (!REPO_FULL_NAME_RE.test(repo)) {
      throw Object.assign(new Error('repo must use owner/repo format'), { code: 'invalid_params' });
    }
    let branch;
    try {
      branch = validateAgentBranch(principal.agentTool, a.branch);
    } catch (err) {
      throw Object.assign(new Error(err.message), {
        code: err.message.startsWith('branch must start with') ? 'forbidden' : 'invalid_params',
      });
    }
    return controlJson(
      `${deps.controlApiBase}/api/hub/agent-git/token`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ repo, branch }),
      },
      deps,
    );
  }
  throw Object.assign(new Error(`unknown agent profile tool ${name}`), { code: 'forbidden' });
}

const HUB_MEMORY_SEARCH_ARGS = ['query', 'scope', 'wing', 'room', 'since', 'limit'];
const HUB_MEMORY_UPLOAD_ARGS = [
  'kind',
  'harness',
  'text',
  'sessionId',
  'path',
  'workstation',
  'date',
];
const HUB_MEMORY_CATCHUP_ARGS = ['harness', 'dryRun', 'query', 'scope', 'limit'];
const HUB_MEMORY_KG_ARGS = ['mode', 'entity', 'asOf', 'direction'];

function assertHubMemoryCaller(auth, toolName, deps = null) {
  if (
    !isHubAdminSession(auth?.principal) &&
    !isRestrictedAssistantPrincipal(auth?.principal) &&
    !isServiceAccountPolicyCaller(auth?.principal, edgeEnv(deps))
  ) {
    assertHubAdminSession(auth, toolName);
  }
}

/** hub_memory_search: GET /api/hub/memory/search. Default scope is assistant (wing hub-admin-assistant); scope=hub searches the hub palace. */
async function callHubMemorySearch(args, auth, deps) {
  assertHubMemoryCaller(auth, HUB_MEMORY_SEARCH_TOOL, deps);
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw Object.assign(new Error('query is required'), { code: 'invalid_params' });
  const extra = Object.keys(args).filter((key) => !HUB_MEMORY_SEARCH_ARGS.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  if (args.wing !== undefined && args.wing !== null && args.wing !== '' && args.scope !== 'hub') {
    throw Object.assign(new Error('wing requires scope "hub"'), { code: 'invalid_params' });
  }
  let req;
  try {
    req = normalizeMemorySearch(args);
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const qs = new URLSearchParams({ query: req.query, limit: String(req.limit) });
  if (req.scope === 'hub') {
    qs.set('scope', 'hub');
    if (req.wing) qs.set('wing', req.wing);
  }
  if (req.room) qs.set('room', req.room);
  if (req.since) qs.set('since', req.since);
  return controlJson(
    `${deps.controlApiBase}/api/hub/memory/search?${qs}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

/** hub_memory_upload: POST /api/hub/memory/uploads. Harness-agnostic session-summary & memory-file write-back. */
async function callHubMemoryUpload(args, auth, deps) {
  assertHubMemoryCaller(auth, HUB_MEMORY_UPLOAD_TOOL, deps);
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw Object.assign(new Error('kind, harness and text are required'), {
      code: 'invalid_params',
    });
  const extra = Object.keys(args).filter((key) => !HUB_MEMORY_UPLOAD_ARGS.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  let req;
  try {
    req = normalizeMemoryUpload(args);
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const payload = { kind: req.kind, harness: req.harness, text: req.text, date: req.date };
  if (req.path) payload.path = req.path;
  if (req.sessionId) payload.sessionId = req.sessionId;
  if (req.workstation) payload.workstation = req.workstation;
  const body = await controlJson(
    `${deps.controlApiBase}/api/hub/memory/uploads`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    deps,
  );
  return {
    id: body?.id,
    status: body?.status,
    room: body?.room,
    duplicate: body?.duplicate === true,
  };
}

/** hub_memory_catchup: GET /api/hub/memory/catchup. Cross-harness handoff with per-harness mark. */
async function callHubMemoryCatchup(args, auth, deps) {
  assertHubMemoryCaller(auth, HUB_MEMORY_CATCHUP_TOOL, deps);
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw Object.assign(new Error('harness is required'), { code: 'invalid_params' });
  const extra = Object.keys(args).filter((key) => !HUB_MEMORY_CATCHUP_ARGS.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  let req;
  try {
    req = normalizeMemoryCatchup(args);
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const qs = new URLSearchParams({ harness: req.harness, limit: String(req.limit) });
  if (req.dryRun) qs.set('dryRun', 'true');
  if (req.query) {
    qs.set('query', req.query);
    if (req.scope === 'hub') qs.set('scope', 'hub');
  }
  return controlJson(
    `${deps.controlApiBase}/api/hub/memory/catchup?${qs}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

/** hub_memory_kg: GET /api/hub/memory/kg. Read-only Hub MemPalace KG query, timeline, and palace status. */
async function callHubMemoryKg(args, auth, deps) {
  assertHubMemoryCaller(auth, HUB_MEMORY_KG_TOOL, deps);
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const extra = Object.keys(a).filter((key) => !HUB_MEMORY_KG_ARGS.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  let req;
  try {
    req = normalizeMemoryKg(a);
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const qs = new URLSearchParams({ mode: req.mode });
  if (req.entity) qs.set('entity', req.entity);
  if (req.asOf) qs.set('asOf', req.asOf);
  if (req.direction) qs.set('direction', req.direction);
  return controlJson(
    `${deps.controlApiBase}/api/hub/memory/kg?${qs}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

function commentTool() {
  return {
    name: COMMENT_TOOL,
    description: `Append a markdown comment to one hub request as the signed-in hub admin or this hub agent. The author and time come from the server. Secrets in the body are redacted. The comment cannot be edited or deleted. This does not change status, decision, payloadHash, or updatedAt, so a requests_preview taken before the comment still matches requests_approve, requests_reject, requests_close, and requests_applied. Body is 1-${COMMENT_BODY_MAX} characters. Spoke agents and spoke admins cannot call this.`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id' },
        body: { type: 'string', description: `Markdown comment, 1-${COMMENT_BODY_MAX} characters` },
      },
      required: ['id', 'body'],
      additionalProperties: false,
    },
  };
}

function commentsTool() {
  return {
    name: COMMENTS_TOOL,
    description:
      'List comments on one hub request, oldest first. A human hub-admin or a hub agent can read any request. This does not change the request. The owning spoke reads the same comments from the Control API. Spoke agents are not offered this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Request id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  };
}

function catalogReads() {
  return readOperations().filter(
    (op) => op.id !== 'requests.preview' && op.id !== 'requests.comments',
  );
}

function foundryRead(op) {
  return op.id.startsWith('foundry.');
}

/** Contract reads the catalog may advertise. Foundry stays off until its handlers are enabled. */
function advertisedReads(env) {
  const on = foundryReadsEnabled(env);
  return catalogReads().filter((op) => on || !foundryRead(op));
}

/** Human hub-admin session bound to hub. A hub agent, spoke agent, service account, and assistant are not. */
export function isHubAdminSession(principal) {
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
    principal.kind === AUDITOR_KIND
  )
    return false;
  if (principal.binding && principal.binding !== 'hub') return false;
  return true;
}

export function toolCatalog(env = process.env, principal = null) {
  const reads = advertisedReads(env).map((op) => ({
    name: toolName(op),
    description: op.summary || (op.pattern ? `GET ${op.pattern}` : op.gap),
    inputSchema: {
      type: 'object',
      properties: { params: { type: 'object' }, query: { type: 'object' } },
      additionalProperties: false,
    },
  }));
  const assistant = principal?.kind === 'assistant';
  const observer = principal?.kind === 'observer';
  const decisions = isHubAdminSession(principal)
    ? [
        previewTool(principal),
        decisionTool(APPROVE_TOOL),
        decisionTool(REJECT_TOOL),
        closeTool(principal),
        appliedTool(principal),
      ]
    : isHubAgentPrincipal(principal)
      ? [
          previewTool(principal),
          closeTool(principal),
          appliedTool(principal),
          ...(canHubAgentTriage(principal) ? [needsHumanTool()] : []),
        ]
      : [];
  const comments =
    isHubAdminSession(principal) || isHubAgentPrincipal(principal)
      ? [commentTool(), commentsTool()]
      : [];
  // operator_policy, hub_memory_note, hub_memory_search (PRD hub-admin-kit F7, F16, F19, F20) and
  // cloud_cost_report (PRD cloud-cost-review F5, N4): hub-admin sessions and restricted assistant
  // sessions (explicit-scope-only filtering below drops any tool the assistant tier lacks a scope for).
  const policy =
    isHubAdminSession(principal) || assistant
      ? [
          operatorPolicyTool(),
          hubMemoryNoteTool(),
          hubMemoryUploadTool(),
          hubMemorySearchTool(),
          hubMemoryCatchupTool(),
          hubMemoryKgTool(),
          cloudCostReportTool(),
          runnersRefusalsTool(),
          ...(isHubAdminSession(principal)
            ? [githubWebhookStatusTool(), githubWebhookHookTool()]
            : []),
        ]
      : isServiceAccountPolicyCaller(principal, env)
        ? [
            operatorPolicyTool(),
            hubMemoryNoteTool(),
            hubMemoryUploadTool(),
            hubMemorySearchTool(),
            hubMemoryCatchupTool(),
            hubMemoryKgTool(),
          ]
        : [];
  // cloud_power_inventory: hub-admin session, hub-bound hub agent, and restricted assistant
  // (the assistant scope filter below drops it when assistant:cloud-power-read is absent).
  const powerInventory =
    isHubAdminSession(principal) || assistant || isHubBoundAgentPrincipal(principal)
      ? [cloudPowerInventoryTool()]
      : [];
  const plans =
    env.MCP_AXLE_PLANS_ENABLED === 'true' && (isHubAdminSession(principal) || assistant)
      ? PLAN_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
      : [];
  const cloudPowerRequest =
    env.MCP_AXLE_PLANS_ENABLED === 'true' &&
    (isHubAdminSession(principal) || assistant || isHubBoundAgentPrincipal(principal))
      ? [
          {
            name: CLOUD_POWER_REQUEST_TOOL.name,
            description: CLOUD_POWER_REQUEST_TOOL.description,
            inputSchema: CLOUD_POWER_REQUEST_TOOL.inputSchema,
          },
        ]
      : [];
  const kit =
    env.MCP_AXLE_KIT_ENABLED === 'true' && (isHubAdminSession(principal) || assistant)
      ? KIT_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
      : [];
  const agentProfileTools = [];
  if (
    env.MCP_AXLE_AGENT_PROFILES_ENABLED === 'true' &&
    (isAgentLanePrincipal(principal) || isHubAdminSession(principal) || assistant)
  ) {
    const profileTool = agentProfileTool('agent_profile');
    if (profileTool) {
      agentProfileTools.push({
        name: profileTool.name,
        description: profileTool.description,
        inputSchema: profileTool.inputSchema,
      });
    }
    if (
      env.MCP_AXLE_AGENT_GIT_PUSH_ENABLED === 'true' &&
      principal?.kind === CODING_AGENT_KIND &&
      principal.binding === 'hub'
    ) {
      const gitTool = agentProfileTool('agent_git_token');
      if (gitTool) {
        agentProfileTools.push({
          name: gitTool.name,
          description: gitTool.description,
          inputSchema: gitTool.inputSchema,
        });
      }
    }
  }
  const maintainerHandoffAllowed =
    env.MCP_AXLE_OBSERVER_HANDOFF_ENABLED === 'true'
      ? observer
        ? MAINTAINER_HANDOFF_OBSERVER_TOOL_NAMES
        : assistant || isHubAdminSession(principal) || isHubAgentPrincipal(principal)
          ? MAINTAINER_HANDOFF_RESPONDER_TOOL_NAMES
          : null
      : null;
  const maintainerHandoffs = maintainerHandoffAllowed
    ? OBSERVER_HANDOFF_TOOLS.filter(({ name }) => maintainerHandoffAllowed.has(name)).map(
        ({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        }),
      )
    : [];
  const testbedLeasesCatalog =
    testbedLeaseEdgeEnabled(env) && (isHubAdminSession(principal) || observer)
      ? TESTBED_LEASE_TOOLS.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        }))
      : [];
  const all = [
    ...reads,
    ...hubReposCatalog(principal),
    ...spokeIssueCatalog(principal),
    ...firecrawlCatalog(env, principal),
    ...decisions,
    ...comments,
    ...policy,
    ...powerInventory,
    ...plans,
    ...cloudPowerRequest,
    ...kit,
    ...agentProfileTools,
    ...maintainerHandoffs,
    ...testbedLeasesCatalog,
    ...partnerTelemetryCatalog(principal),
    conversationTool(),
    cancelTool(),
    diagnosticRunTool(),
    diagnosticGetTool(),
    pulseRenderTool(),
    ...renderCatalog(env),
    announceTool(),
    announcementGetTool(),
    ...hubPlankaCatalog(env),
    ...hubChatCatalog(env),
    ...hubMattermostCatalog(env),
    ...mentionQueueCatalog(env),
    ...hubRunnersCatalog(env),
    ...hubWorkflowsCatalog(env, principal),
    ...githubExtensionsCatalog(
      env,
      principal ? { ...principal, scopes: principalScopes(principal) } : null,
    ),
  ];
  if (
    assistant ||
    observer ||
    principal?.kind === 'partner-telemetry' ||
    principal?.kind === 'service-account' ||
    principal?.kind === AUDITOR_KIND
  ) {
    const allowed = new Set(
      selectAllowed(
        all.map((tool) => tool.name),
        principal,
        env,
      ),
    );
    return all.filter((tool) => allowed.has(tool.name));
  }
  return all;
}

/**
 * Tool names a harness may pass through for this principal. Derived from the
 * role's scopes and the catalog above. No local allow list. Write and merge
 * names stay; the control API still applies merge class on the call.
 */
export function allowedToolNames(env = process.env, principal = null) {
  return selectAllowed(
    toolCatalog(env, principal).map((tool) => tool.name),
    principal,
    env,
  );
}

/** GET /me and operator_identity. Role and scopes, no email and no token. */
export function sessionView(env = process.env, principal = null) {
  return {
    role: principal?.role ?? null,
    ...(principal?.kind === 'service-account' ? { kind: principal.kind } : {}),
    ...(principal?.kind === 'assistant'
      ? { kind: principal.kind, tier: principal.tier || 'poller' }
      : {}),
    ...(principal?.kind === 'observer' || principal?.kind === 'partner-telemetry'
      ? { kind: principal.kind, ...(principal.label ? { label: principal.label } : {}) }
      : {}),
    scopes: principalScopes(principal),
    allowedTools: allowedToolNames(env, principal),
  };
}

export function fillPattern(pattern, params = {}) {
  return pattern.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
    const value = params[name];
    if (typeof value !== 'string' || value.length === 0 || value.includes('/')) {
      throw Object.assign(new Error(`missing or invalid path param ${name}`), {
        code: 'invalid_params',
      });
    }
    return encodeURIComponent(value);
  });
}

export function capabilities(env = process.env, principal = null) {
  const planka = hubPlankaCapability(env);
  const mattermost = hubMattermostCapability(env);
  const hubChat = hubChatCapability(env);
  const mentionQueue = mentionQueueCapability(env);
  const runners = hubRunnersCapability(env);
  const workflows = hubWorkflowsCapability(env, principal);
  const githubExtensions = githubExtensionsCapability(
    env,
    principal ? { ...principal, scopes: principalScopes(principal) } : null,
  );
  const firecrawl = firecrawlCapability(env, principal);
  const hubAdmin = isHubAdminSession(principal);
  const hubAgent = isHubAgentPrincipal(principal);
  const hubAgentTriage = canHubAgentTriage(principal);
  const withheldDecisions = hubAdmin
    ? []
    : hubAgent
      ? [APPROVE_TOOL, REJECT_TOOL, ...(hubAgentTriage ? [] : [NEEDS_HUMAN_TOOL])]
      : [...DECISION_TOOLS];
  const canComment = hubAdmin || hubAgent;
  const withheldComments = canComment ? [] : [COMMENT_TOOL, COMMENTS_TOOL];
  const withheld = [
    ...plannedOperations().map((op) => ({ name: toolName(op), gap: op.gap })),
    ...withheldComments.map((name) => ({
      name,
      gap:
        name === COMMENT_TOOL
          ? 'Adding a request comment is a human hub-admin session bound to hub, or a hub agent. It does not change status, decision, payloadHash, or updatedAt. A spoke agent cannot comment.'
          : 'Listing request comments on this edge is a human hub-admin session or a hub agent. The owning spoke reads comments on its own requests through the Control API.',
    })),
    ...withheldDecisions.map((name) => ({
      name,
      gap:
        name === PREVIEW_TOOL
          ? 'Request preview is a human hub-admin session bound to hub, or a hub agent about to close or mark a support request applied. It reads the revision and does not decide.'
          : name === APPLIED_TOOL
            ? 'Marking a request applied is a human hub-admin session bound to hub, or a hub agent marking a support request applied with an evidence note. Compare-and-set on the previewed payload hash and updatedAt.'
            : name === NEEDS_HUMAN_TOOL
              ? 'Parking a request as needs-human requires a hub agent holding requests:triage.'
              : name === CLOSE_TOOL
                ? 'Closing a request is a human hub-admin session bound to hub, or a hub agent closing a support request. Compare-and-set on the previewed payload hash and updatedAt. Closed is not a refusal. site-publish stays on the Pulse path. A spoke agent cannot close.'
                : 'Approving or rejecting a request is a human hub-admin session bound to hub. Compare-and-set on the previewed payload hash and updatedAt. site-publish stays on the Pulse path. A hub agent does not approve or reject here.',
    })),
    ...planka.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap:
          tool.tier === 'destructive'
            ? 'Destructive Planka tools stay on the governed gateway approval path and are not forwarded.'
            : planka.enabled
              ? 'Hub Planka writes are disabled (MCP_AXLE_PLANKA_ALLOW_WRITES is not true).'
              : 'Hub Planka tools are disabled (MCP_AXLE_PLANKA_ENABLED is not true).',
      })),
    ...hubChat.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap:
          hubChat.provider === 'none'
            ? 'Hub chat is off on this hub (MCP_AXLE_HUB_CHAT_PROVIDER none).'
            : hubChat.enabled
              ? 'Hub chat writes are disabled (MCP_AXLE_HUB_CHAT_ALLOW_WRITES is not true).'
              : 'Hub chat tools are disabled (MCP_AXLE_HUB_CHAT_ENABLED is not true).',
      })),
    ...mattermost.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap:
          hubChat.provider !== 'mattermost'
            ? `This hub's chat is ${hubChat.provider}; use the hub_chat_* tools.`
            : mattermost.enabled
              ? 'Hub Mattermost writes are disabled (MCP_AXLE_MATTERMOST_ALLOW_WRITES is not true).'
              : 'Hub Mattermost tools are disabled (MCP_AXLE_MATTERMOST_ENABLED is not true).',
      })),
    ...mentionQueue.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap: 'Mention queue tools are disabled (MCP_AXLE_MENTION_QUEUE_ENABLED is not true).',
      })),
    ...runners.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap: runners.enabled
          ? 'Hub runner writes are disabled (MCP_AXLE_RUNNERS_ALLOW_WRITES is not true).'
          : 'Hub runners tools are disabled (MCP_AXLE_RUNNERS_ENABLED is not true).',
      })),
    ...workflows.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap: workflows.enabled
          ? 'Allowlisted fleet workflow tools are limited to hub-admin sessions bound to hub.'
          : 'Allowlisted fleet workflow tools are disabled (MCP_AXLE_WORKFLOWS_ENABLED is not true).',
      })),
    ...githubExtensions.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap: githubExtensions.enabled
          ? 'GitHub platform extension tools require hub-admin or hub-agent/observer with repos:read (writes require repos:write on hub-admin or hub-agent).'
          : 'GitHub platform extension tools are disabled (MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED is not true).',
      })),
    ...hubReposWithheld(principal),
    ...SPOKE_ISSUE_TOOLS.filter(() => !spokeIssuePrincipal(principal)).map((name) => ({
      name,
      gap: "Platform-repo filing and reads (issues, comments, pull-request metadata, the tree, a file, and code search) are a spoke principal's tools. Hub admins and hub agents file with repos_issue_create and read with the repos tools. Spoke reads do not post, push, or merge.",
    })),
    ...firecrawl.tools
      .filter((tool) => !tool.advertised)
      .map((tool) => ({
        name: tool.name,
        gap: firecrawl.enabled
          ? "Hub Firecrawl tools are a spoke principal's tools. The slug is taken from the principal."
          : 'Hub Firecrawl tools are disabled (MCP_AXLE_FIRECRAWL_ENABLED is not true).',
      })),
    ...(foundryReadsEnabled(env)
      ? []
      : readOperations()
          .filter(foundryRead)
          .map((op) => ({ name: toolName(op), gap: foundryReadsUnavailable(env) }))),
  ];
  return {
    policyVersion: operatorContract.policyVersion,
    reads: advertisedReads(env).map((op) => toolName(op)),
    repoWrites: hubReposCatalog(principal).map((tool) => tool.name),
    spokeIssue: spokeIssuePrincipal(principal) ? [...SPOKE_ISSUE_TOOLS] : [],
    firecrawl,
    decisions: hubAdmin
      ? [...DECISION_TOOLS]
      : hubAgent
        ? [PREVIEW_TOOL, CLOSE_TOOL, APPLIED_TOOL, ...(hubAgentTriage ? [NEEDS_HUMAN_TOOL] : [])]
        : [],
    requestComments: canComment ? [COMMENT_TOOL, COMMENTS_TOOL] : [],
    withheld,
    planka,
    hubChat,
    mattermost,
    mentionQueue,
    runners,
    workflows,
    githubExtensions,
    allowedTools: allowedToolNames(env, principal),
  };
}

/**
 * @param {string} inboundToken
 * @param {{ exchange: (token: string) => Promise<{ principal: object, controlToken: string }>, verifyAssistantSession?: (token: string) => Promise<{ principal: object, controlToken: string } | null>, verifyObserverToken?: (token: string) => Promise<{ principal: object, controlToken: string } | null> }} deps
 */
export async function authorize(inboundToken, deps) {
  if (!inboundToken)
    throw Object.assign(new Error('authentication required'), { code: 'unauthenticated' });
  // Read-only observer MCP tokens (`axo_...`) minted by a hub admin in Hub Pulse.
  // Verified online against Control API /api/observer-tokens/self so revocation is immediate.
  if (looksLikeObserverToken(inboundToken)) {
    if (typeof deps.verifyObserverToken !== 'function') {
      throw Object.assign(new Error('observer tokens are not enabled on this edge'), {
        code: 'unauthenticated',
      });
    }
    const verified = await deps.verifyObserverToken(inboundToken);
    if (!verified?.principal?.subject || !verified.controlToken) {
      throw Object.assign(new Error('invalid observer token'), {
        code: 'unauthenticated',
      });
    }
    return verified;
  }
  // Opt-in telemetry-only partner MCP tokens (`axp_...`).
  // Verified online against Control API /api/partner-telemetry-tokens/self so revocation is immediate.
  if (looksLikePartnerTelemetryToken(inboundToken)) {
    if (typeof deps.verifyPartnerTelemetryToken !== 'function') {
      throw Object.assign(new Error('partner telemetry tokens are not enabled on this edge'), {
        code: 'unauthenticated',
      });
    }
    const verified = await deps.verifyPartnerTelemetryToken(inboundToken);
    if (!verified?.principal?.subject || !verified.controlToken) {
      throw Object.assign(new Error('invalid partner telemetry token'), {
        code: 'unauthenticated',
      });
    }
    return verified;
  }
  // AX2 (PRD hub-admin-assistant-kit 9.6): row-scoped assistant JWTs signed by Control API
  // are verified offline against the Control API's JWKS without a Keycloak exchange and passed through.
  if (looksLikeAssistantSessionJwt(inboundToken)) {
    if (typeof deps.verifyAssistantSession !== 'function') {
      throw Object.assign(new Error('assistant session verification is not configured'), {
        code: 'unauthenticated',
      });
    }
    const verified = await deps.verifyAssistantSession(inboundToken);
    if (!verified?.principal?.subject || !verified.controlToken) {
      throw Object.assign(new Error('invalid assistant session token'), {
        code: 'unauthenticated',
      });
    }
    return verified;
  }
  const exchanged = await deps.exchange(inboundToken);
  if (!exchanged?.controlToken || exchanged.controlToken === inboundToken) {
    throw Object.assign(new Error('refusing to pass the caller token to the Control API'), {
      code: 'forbidden',
    });
  }
  if (!exchanged.principal?.subject) {
    throw Object.assign(new Error('exchange did not preserve the person'), { code: 'forbidden' });
  }
  return exchanged;
}

async function callConversation(args, auth, deps) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('persona and message are required'), { code: 'invalid_params' });
  }
  const extra = Object.keys(args).filter(
    (key) => !['persona', 'message', 'slug', 'mode', 'channel'].includes(key),
  );
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  if (typeof args.persona !== 'string' || !args.persona.trim()) {
    throw Object.assign(new Error('persona is required'), { code: 'invalid_params' });
  }
  if (typeof args.message !== 'string' || !args.message.trim()) {
    throw Object.assign(new Error('message is required'), { code: 'invalid_params' });
  }
  let slug;
  if (args.slug !== undefined) {
    if (typeof args.slug !== 'string' || !/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(args.slug.trim())) {
      throw Object.assign(new Error('slug must name a spoke'), { code: 'invalid_params' });
    }
    slug = args.slug.trim();
  }
  let mode;
  if (args.mode !== undefined) {
    if (typeof args.mode !== 'string' || !CONVERSATION_MODES.includes(args.mode.trim())) {
      throw Object.assign(new Error(`mode must be one of ${CONVERSATION_MODES.join(', ')}`), {
        code: 'invalid_params',
      });
    }
    mode = args.mode.trim();
  }
  let channel;
  if (args.channel !== undefined) {
    if (mode !== 'chat')
      throw Object.assign(new Error('channel is only used with mode chat'), {
        code: 'invalid_params',
      });
    if (
      typeof args.channel !== 'string' ||
      args.channel.trim().length > 130 ||
      !CHAT_CHANNEL_RE.test(args.channel.trim())
    ) {
      throw Object.assign(new Error('channel must look like <team>/<channel>'), {
        code: 'invalid_params',
      });
    }
    channel = args.channel.trim();
  }
  const res = await deps.fetchImpl(`${deps.controlApiBase}/api/conversations`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      persona: args.persona.trim(),
      message: args.message,
      ...(slug ? { slug } : {}),
      ...(mode ? { mode } : {}),
      ...(channel ? { channel } : {}),
    }),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const code = typeof body?.code === 'string' ? body.code : 'dependency_unavailable';
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    throw Object.assign(new Error(`${code}: ${scrub(detail, secrets)}`), { code });
  }
  return conversationToolResult(body);
}

function edgeEnv(deps) {
  return deps?.env || process.env;
}

/**
 * Reject pagination outside the advertised schema bounds. The edge does not
 * clamp: an out-of-range page, perPage, or limit is an invalid_params tool error.
 */
function rejectOutOfRange(value, name, min, max) {
  if (value === undefined || value === null || value === '') return;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw Object.assign(new Error(`${name} must be an integer from ${min} to ${max}`), {
      code: 'invalid_params',
    });
  }
}

function assertSpokePagination(args) {
  rejectOutOfRange(args.page, 'page', 1, 100);
  rejectOutOfRange(args.perPage, 'perPage', 1, 100);
}

function assertGithubExtensionPagination(name, args) {
  if (name === 'repos_projects') {
    rejectOutOfRange(args.limit, 'limit', 1, 50);
    return;
  }
  if (name === 'repos_sub_issues') {
    if (args.action === 'link') return;
    rejectOutOfRange(args.page, 'page', 1, 100);
    rejectOutOfRange(args.perPage, 'perPage', 1, 50);
    return;
  }
  if (name === 'repos_deployments') {
    rejectOutOfRange(args.page, 'page', 1, 100);
    rejectOutOfRange(args.perPage, 'perPage', 1, 20);
    return;
  }
  if (name === 'repos_discussions') {
    rejectOutOfRange(args.limit, 'limit', 1, 30);
  }
}

async function callPlanka(name, args, auth, deps) {
  const env = edgeEnv(deps);
  const flags = hubPlankaEdgeFlags(env);
  const tool = hubPlankaTool(name);
  if (!tool || !HUB_PLANKA_TOOLS.some((item) => item.name === name)) {
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  }
  if (!flags.enabled) {
    throw Object.assign(
      new Error('hub planka tools are disabled (MCP_AXLE_PLANKA_ENABLED is not true)'),
      { code: 'forbidden' },
    );
  }
  if (tool.tier === 'destructive') {
    throw Object.assign(new Error('destructive Planka tools are withheld on the Axle MCP edge'), {
      code: 'forbidden',
    });
  }
  const seedPreview =
    name === 'deploy_seed_board' && args && typeof args === 'object' && args.dryRun === true;
  if (tool.tier === 'write' && !flags.allowWrites && !seedPreview) {
    throw Object.assign(
      new Error('hub planka writes are disabled (MCP_AXLE_PLANKA_ALLOW_WRITES is not true)'),
      { code: 'forbidden' },
    );
  }
  let forwarded;
  try {
    forwarded = assertPlankaArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const res = await deps.fetchImpl(`${deps.controlApiBase}/api/hub/planka`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ name, arguments: forwarded }),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code = res.status === 400 ? 'invalid_params' : 'forbidden';
    throw Object.assign(new Error(scrub(detail, secrets)), { code });
  }
  return body;
}

async function callMattermost(name, args, auth, deps) {
  const env = edgeEnv(deps);
  const flags = hubMattermostEdgeFlags(env);
  const tool = hubMattermostTool(name);
  if (!tool || !HUB_MATTERMOST_TOOLS.some((item) => item.name === name)) {
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  }
  if (!flags.enabled) {
    throw Object.assign(
      new Error('hub mattermost tools are disabled (MCP_AXLE_MATTERMOST_ENABLED is not true)'),
      { code: 'forbidden' },
    );
  }
  if (tool.tier === 'write' && !flags.allowWrites) {
    throw Object.assign(
      new Error(
        'hub mattermost writes are disabled (MCP_AXLE_MATTERMOST_ALLOW_WRITES is not true)',
      ),
      { code: 'forbidden' },
    );
  }
  let forwarded;
  try {
    forwarded = assertMattermostArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const res = await deps.fetchImpl(`${deps.controlApiBase}/api/hub/mattermost`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ name, arguments: forwarded }),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code = res.status === 400 ? 'invalid_params' : 'forbidden';
    throw Object.assign(new Error(scrub(detail, secrets)), { code });
  }
  return body;
}

async function callHubChat(name, args, auth, deps) {
  const flags = hubChatEdgeFlags(edgeEnv(deps));
  const tool = hubChatTool(name);
  if (!tool || !HUB_CHAT_TOOLS.some((item) => item.name === name)) {
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  }
  if (!flags.enabled || (tool.provider && tool.provider !== flags.provider)) {
    throw Object.assign(
      new Error('hub chat tools are disabled (MCP_AXLE_HUB_CHAT_ENABLED is not true)'),
      { code: 'forbidden' },
    );
  }
  if (tool.tier === 'write' && !flags.allowWrites) {
    throw Object.assign(
      new Error('hub chat writes are disabled (MCP_AXLE_HUB_CHAT_ALLOW_WRITES is not true)'),
      { code: 'forbidden' },
    );
  }
  let forwarded;
  try {
    forwarded = assertHubChatArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const res = await deps.fetchImpl(`${deps.controlApiBase}/api/hub/chat`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ name, arguments: forwarded }),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code = res.status === 400 ? 'invalid_params' : 'forbidden';
    throw Object.assign(new Error(scrub(detail, secrets)), { code });
  }
  return body;
}

async function callMentionQueue(name, args, auth, deps) {
  const flags = mentionQueueEdgeFlags(edgeEnv(deps));
  const tool = mentionQueueTool(name);
  if (!tool || !MENTION_QUEUE_TOOLS.some((item) => item.name === name)) {
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  }
  if (!flags.enabled) {
    throw Object.assign(
      new Error('mention queue tools are disabled (MCP_AXLE_MENTION_QUEUE_ENABLED is not true)'),
      { code: 'forbidden' },
    );
  }
  let forwarded;
  try {
    forwarded = assertMentionQueueArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const res = await deps.fetchImpl(`${deps.controlApiBase}/api/hub/mentions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ name, arguments: forwarded }),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const code =
      res.status === 400
        ? 'invalid_params'
        : res.status === 409
          ? 'conflict'
          : res.status === 404
            ? 'not_found'
            : res.status === 429
              ? 'rate_limited'
              : 'forbidden';
    throw Object.assign(new Error(detail), { code });
  }
  return body;
}

async function callRunners(name, args, auth, deps) {
  const flags = hubRunnersEdgeFlags(edgeEnv(deps));
  const tool = hubRunnersTool(name);
  if (!tool || !HUB_RUNNERS_TOOLS.some((item) => item.name === name)) {
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  }
  if (!flags.enabled) {
    throw Object.assign(
      new Error('hub runners tools are disabled (MCP_AXLE_RUNNERS_ENABLED is not true)'),
      { code: 'forbidden' },
    );
  }
  if (tool.tier === 'write' && !flags.allowWrites) {
    throw Object.assign(
      new Error('hub runner writes are disabled (MCP_AXLE_RUNNERS_ALLOW_WRITES is not true)'),
      { code: 'forbidden' },
    );
  }
  let forwarded;
  try {
    forwarded = assertRunnersArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: 'invalid_params' });
  }
  const res = await deps.fetchImpl(`${deps.controlApiBase}/api/hub/runners`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ name, arguments: forwarded }),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code =
      res.status === 400
        ? 'invalid_params'
        : res.status === 403 || res.status === 404
          ? 'forbidden'
          : 'dependency_unavailable';
    throw Object.assign(new Error(scrub(detail, secrets)), { code });
  }
  return body;
}

/** Human hub-admin session bound to hub, or testbed observer holding testbed:verify. */
function isTestbedVerifyObserver(principal, env) {
  if (principal?.kind !== 'observer' || principal.binding !== 'hub') return false;
  if (env?.HUB_DEPLOYMENT_TIER !== 'testbed' || env?.MCP_AXLE_OBSERVER_TESTBED_VERIFY !== 'true') {
    return false;
  }
  return Array.isArray(principal.scopes) && principal.scopes.includes('testbed:verify');
}

function assertHubAdminOrTestbedVerify(auth, env, tool) {
  if (isHubAdminSession(auth?.principal) || isTestbedVerifyObserver(auth?.principal, env)) {
    return;
  }
  throw Object.assign(new Error(`${tool} is only for a hub-admin session`), {
    code: 'forbidden',
  });
}

/** Human hub-admin session only. A hub agent and a spoke agent are refused. */
function assertHubAdminSession(auth, tool = CANCEL_TOOL) {
  if (!isHubAdminSession(auth?.principal)) {
    throw Object.assign(new Error(`${tool} is only for a hub-admin session`), {
      code: 'forbidden',
    });
  }
}

function diagnosticArgs(args, allowed) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error(`${allowed.join(' and ')} are required`), {
      code: 'invalid_params',
    });
  }
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
  if (!SLUG_RE.test(slug))
    throw Object.assign(new Error('slug must name a tenant'), { code: 'invalid_params' });
  return slug;
}

async function diagnosticFetch(url, init, deps) {
  const res = await deps.fetchImpl(url, init);
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code =
      res.status === 400
        ? 'invalid_params'
        : res.status === 403 || res.status === 404
          ? 'forbidden'
          : 'dependency_unavailable';
    throw Object.assign(new Error(scrub(detail, secrets)), { code, status: res.status });
  }
  return diagnosticToolResult(body);
}

async function callDiagnosticRun(args, auth, deps) {
  assertHubAdminOrTestbedVerify(auth, edgeEnv(deps), DIAGNOSTIC_RUN_TOOL);
  const slug = diagnosticArgs(args, ['slug', 'reason', 'ticket', 'checks']);
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500)
    throw Object.assign(new Error('reason is required (3-500 characters)'), {
      code: 'invalid_params',
    });
  if (args.ticket !== undefined && (typeof args.ticket !== 'string' || args.ticket.length > 120)) {
    throw Object.assign(new Error('ticket must be a string of at most 120 characters'), {
      code: 'invalid_params',
    });
  }
  let checks;
  if (args.checks !== undefined) {
    if (
      !Array.isArray(args.checks) ||
      args.checks.length !== 1 ||
      args.checks[0] !== 'web-scrape'
    ) {
      throw Object.assign(new Error('checks must be ["web-scrape"]'), { code: 'invalid_params' });
    }
    checks = ['web-scrape'];
  }
  return diagnosticFetch(
    `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/directives`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        type: 'run-diagnostic',
        reason,
        ...(args.ticket ? { ticket: args.ticket.trim() } : {}),
        ...(checks ? { params: { checks } } : {}),
      }),
    },
    deps,
  );
}

async function callDiagnosticGet(args, auth, deps) {
  assertHubAdminOrTestbedVerify(auth, edgeEnv(deps), DIAGNOSTIC_GET_TOOL);
  const slug = diagnosticArgs(args, ['slug', 'directiveId']);
  const id = typeof args.directiveId === 'string' ? args.directiveId.trim() : '';
  if (!DIRECTIVE_ID_RE.test(id))
    throw Object.assign(new Error('directiveId is required'), { code: 'invalid_params' });
  return diagnosticFetch(
    `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/directives/${encodeURIComponent(id)}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
}

async function callPulseRender(args, auth, deps) {
  assertHubAdminOrTestbedVerify(auth, edgeEnv(deps), PULSE_RENDER_TOOL);
  const slug = diagnosticArgs(args, ['slug', 'path', 'width', 'height', 'fullPage']);
  const query = new URLSearchParams();
  if (args.path !== undefined) {
    if (
      typeof args.path !== 'string' ||
      !args.path.startsWith('/') ||
      args.path.startsWith('//') ||
      args.path.length > 512
    ) {
      throw Object.assign(new Error('path must be a Pulse path starting with /'), {
        code: 'invalid_params',
      });
    }
    query.set('path', args.path);
  }
  for (const key of ['width', 'height']) {
    if (args[key] === undefined) continue;
    if (!Number.isInteger(args[key]))
      throw Object.assign(new Error(`${key} must be an integer`), { code: 'invalid_params' });
    query.set(key, String(args[key]));
  }
  if (args.fullPage !== undefined) {
    if (typeof args.fullPage !== 'boolean')
      throw Object.assign(new Error('fullPage must be a boolean'), { code: 'invalid_params' });
    query.set('fullPage', String(args.fullPage));
  }
  const qs = query.toString();
  const body = await controlJson(
    `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/pulse-render${qs ? `?${qs}` : ''}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
  if (!body || typeof body !== 'object') return {};
  const out = {};
  for (const key of PULSE_RENDER_KEYS) if (Object.hasOwn(body, key)) out[key] = body[key];
  return out;
}

/**
 * Hub-admin session or hub agent; the Control API decides (renders:create or repos:read, or the hub-admin role).
 * The reply puts previews in `images`, which toolContent turns into MCP image blocks; the artifact's base64 is
 * dropped unless includeArtifact, so a render-inspect-revise loop does not fill the context with full-size copies.
 */
async function callRender(name, args, auth, deps) {
  if (!isHubAdminSession(auth?.principal) && !isHubAgentPrincipal(auth?.principal)) {
    throw Object.assign(
      new Error(`${name} is only for a hub-admin session or a hub agent in this phase`),
      { code: 'forbidden' },
    );
  }
  if (!renderEnabled(edgeEnv(deps)))
    throw Object.assign(
      new Error(`${name} is not provisioned on this hub (MCP_AXLE_RENDER_ENABLED is not true)`),
      { code: 'forbidden' },
    );
  const diagram = name === DIAGRAM_RENDER_TOOL;
  const slug = diagnosticArgs(args, diagram ? DIAGRAM_RENDER_ARGS : HTML_RENDER_ARGS);
  const { slug: _slug, includeArtifact = false, ...body } = args;
  if (typeof includeArtifact !== 'boolean')
    throw Object.assign(new Error('includeArtifact must be a boolean'), { code: 'invalid_params' });
  const field = diagram ? 'source' : 'html';
  if (typeof body[field] !== 'string' || !body[field].trim())
    throw Object.assign(new Error(`${field} is required`), { code: 'invalid_params' });
  let out;
  try {
    out = await controlJson(
      `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/render/${diagram ? 'diagram' : 'html'}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${auth.controlToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
      },
      deps,
    );
  } catch (err) {
    // A parse error, an external reference or an oversized input is the caller's to fix, not an outage.
    if (err.status === 413 || err.status === 422) err.code = 'invalid_params';
    throw err;
  }
  if (!out || typeof out !== 'object') return {};
  const { preview, previews, artifact, ...rest } = out;
  const images = (diagram ? [preview] : Array.isArray(previews) ? previews : [])
    .filter((p) => p && typeof p.base64 === 'string')
    .map(({ base64, mimeType, ...meta }) => ({
      base64,
      mimeType: mimeType || 'image/png',
      ...meta,
    }));
  const { base64, ...artifactMeta } = artifact && typeof artifact === 'object' ? artifact : {};
  return {
    ...rest,
    slug,
    artifact:
      includeArtifact && typeof base64 === 'string' ? { ...artifactMeta, base64 } : artifactMeta,
    previews: images.map(({ base64: _b, ...meta }) => meta),
    images,
  };
}

function announcementView(body) {
  const out = {};
  if (!body || typeof body !== 'object') return out;
  for (const key of ANNOUNCEMENT_KEYS) if (Object.hasOwn(body, key)) out[key] = body[key];
  return out;
}

async function callAnnounce(args, auth, deps) {
  assertHubAdminSession(auth, ANNOUNCE_TOOL);
  const slug = diagnosticArgs(args, ['slug', 'message']);
  const message = typeof args.message === 'string' ? args.message : '';
  if (!message.trim() || message.length > 4000)
    throw Object.assign(new Error('message is required (plain text)'), { code: 'invalid_params' });
  const body = await controlJson(
    `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/announcements`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ message }),
    },
    deps,
  );
  return announcementView(body);
}

async function callAnnouncementGet(args, auth, deps) {
  assertHubAdminSession(auth, ANNOUNCEMENT_GET_TOOL);
  const slug = diagnosticArgs(args, ['slug', 'announcementId']);
  const id = typeof args.announcementId === 'string' ? args.announcementId.trim() : '';
  if (!DIRECTIVE_ID_RE.test(id))
    throw Object.assign(new Error('announcementId is required'), { code: 'invalid_params' });
  const body = await controlJson(
    `${deps.controlApiBase}/api/tenants/${encodeURIComponent(slug)}/announcements/${encodeURIComponent(id)}`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
  return announcementView(body);
}

async function callCancel(args, auth, deps) {
  assertHubAdminSession(auth);
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('requestId and reason are required'), { code: 'invalid_params' });
  }
  const extra = Object.keys(args).filter((key) => key !== 'requestId' && key !== 'reason');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const requestId = typeof args.requestId === 'string' ? args.requestId.trim() : '';
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!requestId || requestId.includes('/'))
    throw Object.assign(new Error('requestId is required'), { code: 'invalid_params' });
  if (!reason) throw Object.assign(new Error('reason is required'), { code: 'invalid_params' });
  const res = await deps.fetchImpl(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(requestId)}/cancel`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ reason }),
    },
  );
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code =
      res.status === 400
        ? 'invalid_params'
        : res.status === 403
          ? 'forbidden'
          : 'dependency_unavailable';
    throw Object.assign(new Error(scrub(detail, secrets)), { code, status: res.status });
  }
  if (!body || typeof body !== 'object') return {};
  return {
    id: body.id,
    slug: body.slug,
    status: body.status,
    decidedBy: body.decidedBy,
    decisionNote:
      typeof body.decisionNote === 'string' ? scrub(body.decisionNote, []) : body.decisionNote,
  };
}

function decisionArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('id, note, payloadHash and updatedAt are required'), {
      code: 'invalid_params',
    });
  }
  const allowed = ['id', 'note', 'payloadHash', 'updatedAt'];
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const note = typeof args.note === 'string' ? args.note.trim() : '';
  const payloadHash = typeof args.payloadHash === 'string' ? args.payloadHash.trim() : '';
  const updatedAt = typeof args.updatedAt === 'string' ? args.updatedAt.trim() : '';
  if (!id || id.includes('/'))
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  if (!note || note.length > 1000)
    throw Object.assign(new Error('note is required (1-1000 characters)'), {
      code: 'invalid_params',
    });
  if (!/^[a-f0-9]{64}$/.test(payloadHash))
    throw Object.assign(new Error('payloadHash must be the preview hash'), {
      code: 'invalid_params',
    });
  if (!updatedAt)
    throw Object.assign(new Error('updatedAt from the preview is required'), {
      code: 'invalid_params',
    });
  return { id, note, payloadHash, updatedAt };
}

function closeArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('id, closeReason, payloadHash and updatedAt are required'), {
      code: 'invalid_params',
    });
  }
  const allowed = ['id', 'closeReason', 'note', 'payloadHash', 'updatedAt', 'trackingRef'];
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const closeReason = typeof args.closeReason === 'string' ? args.closeReason.trim() : '';
  const payloadHash = typeof args.payloadHash === 'string' ? args.payloadHash.trim() : '';
  const updatedAt = typeof args.updatedAt === 'string' ? args.updatedAt.trim() : '';
  if (!id || id.includes('/'))
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  if (!CLOSE_REASONS.includes(closeReason)) {
    throw Object.assign(new Error(`closeReason must be one of ${CLOSE_REASONS.join(', ')}`), {
      code: 'invalid_params',
    });
  }
  if (!/^[a-f0-9]{64}$/.test(payloadHash))
    throw Object.assign(new Error('payloadHash must be the preview hash'), {
      code: 'invalid_params',
    });
  if (!updatedAt)
    throw Object.assign(new Error('updatedAt from the preview is required'), {
      code: 'invalid_params',
    });
  let note;
  if (args.note !== undefined) {
    if (typeof args.note !== 'string')
      throw Object.assign(new Error('note must be a string'), { code: 'invalid_params' });
    note = args.note.trim();
    if (note.length > 1000)
      throw Object.assign(new Error('note must be at most 1000 characters'), {
        code: 'invalid_params',
      });
    if (!note) note = undefined;
  }
  let trackingRef;
  if (args.trackingRef !== undefined && args.trackingRef !== null && args.trackingRef !== '') {
    if (typeof args.trackingRef !== 'string')
      throw Object.assign(new Error('trackingRef must be a URL or a card or PR id'), {
        code: 'invalid_params',
      });
    trackingRef = args.trackingRef.trim();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    if (!trackingRef || trackingRef.length > 500 || /[\u0000-\u001f\u007f]/.test(trackingRef)) {
      throw Object.assign(
        new Error('trackingRef must be a URL or a card or PR id (at most 500 characters)'),
        { code: 'invalid_params' },
      );
    }
  }
  return {
    id,
    closeReason,
    payloadHash,
    updatedAt,
    ...(note ? { note } : {}),
    ...(trackingRef ? { trackingRef } : {}),
  };
}

async function controlJson(url, init, deps) {
  const res = await deps.fetchImpl(url, init);
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof body?.error === 'string' ? body.error : `control api ${res.status}`;
    const secrets = [];
    collectSecretValues(body, secrets);
    const code =
      res.status === 400
        ? 'invalid_params'
        : res.status === 409
          ? body?.code === 'lease_held'
            ? 'lease_held'
            : 'conflict'
          : res.status === 403 || res.status === 404
            ? 'forbidden'
            : 'dependency_unavailable';
    throw Object.assign(new Error(scrub(detail, secrets)), { code, status: res.status });
  }
  return body;
}

async function callPreview(args, auth, deps) {
  if (!isHubAdminSession(auth?.principal) && !isHubAgentPrincipal(auth?.principal)) {
    throw Object.assign(
      new Error(`${PREVIEW_TOOL} is only for a hub-admin session or a hub agent`),
      { code: 'forbidden' },
    );
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  }
  const extra = Object.keys(args).filter((key) => key !== 'id');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id || id.includes('/'))
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  const body = await controlJson(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(id)}/preview`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
  return redactDeep(body, []);
}

async function callDecision(name, args, auth, deps) {
  const agentApplied = name === APPLIED_TOOL && isHubAgentPrincipal(auth?.principal);
  if (!agentApplied) assertHubAdminSession(auth, name);
  const forwarded = decisionArgs(args);
  if (name === APPLIED_TOOL) {
    const minLen = agentApplied ? 20 : 3;
    if (forwarded.note.length < minLen) {
      throw Object.assign(
        new Error(
          agentApplied
            ? 'a hub agent marks support applied with an evidence note of at least 20 characters'
            : 'note must describe the completed work (3-1000 characters)',
        ),
        { code: 'invalid_params' },
      );
    }
  }
  const verb = name === APPROVE_TOOL ? 'approve' : name === REJECT_TOOL ? 'reject' : 'applied';
  const payload = agentApplied
    ? {
        note: forwarded.note,
        payloadHash: forwarded.payloadHash,
        updatedAt: forwarded.updatedAt,
      }
    : {
        channel: 'mcp',
        note: forwarded.note,
        payloadHash: forwarded.payloadHash,
        updatedAt: forwarded.updatedAt,
      };
  const body = await controlJson(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(forwarded.id)}/${verb}`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    deps,
  );
  if (!body || typeof body !== 'object') return {};
  const approval =
    body.approval && typeof body.approval === 'object'
      ? { channel: body.approval.channel, decision: body.approval.decision }
      : undefined;
  return {
    id: body.id,
    slug: body.slug,
    kind: body.kind,
    status: body.status,
    decidedBy: body.decidedBy,
    decisionNote:
      typeof body.decisionNote === 'string' ? scrub(body.decisionNote, []) : body.decisionNote,
    ...(approval ? { approval } : {}),
    ...(typeof body.appliedAt === 'string' ? { appliedAt: body.appliedAt } : {}),
  };
}

async function callNeedsHuman(args, auth, deps) {
  if (!canHubAgentTriage(auth?.principal)) {
    throw Object.assign(
      new Error(`${NEEDS_HUMAN_TOOL} requires a hub agent holding requests:triage`),
      { code: 'forbidden' },
    );
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('id and note are required'), { code: 'invalid_params' });
  }
  const extra = Object.keys(args).filter((key) => key !== 'id' && key !== 'note');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id || id.includes('/'))
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  const note = typeof args.note === 'string' ? args.note.trim() : '';
  if (note.length < 10 || note.length > 1000) {
    throw Object.assign(new Error('note must be 10-1000 characters'), { code: 'invalid_params' });
  }
  const body = await controlJson(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(id)}/needs-human`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ note }),
    },
    deps,
  );
  if (!body || typeof body !== 'object') return {};
  return {
    id: body.id,
    slug: body.slug,
    kind: body.kind,
    status: body.status,
    decidedBy: body.decidedBy,
    decisionNote:
      typeof body.decisionNote === 'string' ? scrub(body.decisionNote, []) : body.decisionNote,
    outcome: typeof body.outcome === 'string' ? scrub(body.outcome, []) : body.outcome,
  };
}

async function callClose(args, auth, deps) {
  const agent = isHubAgentPrincipal(auth?.principal);
  if (!isHubAdminSession(auth?.principal) && !agent) {
    throw Object.assign(
      new Error(
        `${CLOSE_TOOL} is only for a hub-admin session or a hub agent closing a support request`,
      ),
      { code: 'forbidden' },
    );
  }
  const forwarded = closeArgs(args);
  if (agent) {
    if (!HUB_AGENT_CLOSE_REASONS.includes(forwarded.closeReason)) {
      throw Object.assign(
        new Error(`closeReason must be one of ${HUB_AGENT_CLOSE_REASONS.join(', ')}`),
        { code: 'invalid_params' },
      );
    }
    if (!forwarded.note)
      throw Object.assign(new Error('note is required (1-1000 characters)'), {
        code: 'invalid_params',
      });
    if (
      HUB_AGENT_REF_REASONS.includes(forwarded.closeReason) &&
      !isHubAgentTrackingRef(forwarded.closeReason, forwarded.trackingRef)
    ) {
      const expected =
        forwarded.closeReason === 'tracked_elsewhere'
          ? 'a GitHub issue or pull request URL or a request id'
          : 'a GitHub pull request URL or a request id';
      throw Object.assign(new Error(`${forwarded.closeReason} needs trackingRef (${expected})`), {
        code: 'invalid_params',
      });
    }
  }
  const body = await controlJson(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(forwarded.id)}/close`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        channel: 'mcp',
        closeReason: forwarded.closeReason,
        payloadHash: forwarded.payloadHash,
        updatedAt: forwarded.updatedAt,
        ...(forwarded.note ? { note: forwarded.note } : {}),
        ...(forwarded.trackingRef ? { trackingRef: forwarded.trackingRef } : {}),
      }),
    },
    deps,
  );
  if (!body || typeof body !== 'object') return {};
  const secrets = [];
  collectSecretValues(body, secrets);
  const text = (value) => (typeof value === 'string' ? scrub(value, secrets) : value);
  return {
    id: body.id,
    slug: body.slug,
    kind: body.kind,
    status: body.status,
    decidedBy: body.decidedBy,
    decisionNote: text(body.decisionNote),
    closeReason: body.closeReason ?? null,
    trackingRef: text(body.trackingRef) ?? null,
    outcome: text(body.outcome),
  };
}

function commentId(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  }
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id || id.includes('/'))
    throw Object.assign(new Error('id is required'), { code: 'invalid_params' });
  return id;
}

function assertCommentCaller(auth) {
  if (!isHubAdminSession(auth?.principal) && !isHubAgentPrincipal(auth?.principal)) {
    throw Object.assign(
      new Error('request comments are only for a hub-admin session or a hub agent'),
      { code: 'forbidden' },
    );
  }
}

async function callComment(args, auth, deps) {
  assertCommentCaller(auth);
  const extra = Object.keys(args || {}).filter((key) => key !== 'id' && key !== 'body');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const id = commentId(args);
  if (
    typeof args.body !== 'string' ||
    args.body.trim().length < 1 ||
    args.body.length > COMMENT_BODY_MAX
  ) {
    throw Object.assign(
      new Error(`body must be markdown text (1-${COMMENT_BODY_MAX} characters)`),
      { code: 'invalid_params' },
    );
  }
  const body = await controlJson(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(id)}/comments`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ body: args.body }),
    },
    deps,
  );
  return presentCommentResult(body);
}

async function callComments(args, auth, deps) {
  assertCommentCaller(auth);
  const extra = Object.keys(args || {}).filter((key) => key !== 'id');
  if (extra.length)
    throw Object.assign(new Error(`unexpected argument ${extra[0]}`), { code: 'invalid_params' });
  const id = commentId(args);
  const body = await controlJson(
    `${deps.controlApiBase}/api/requests/${encodeURIComponent(id)}/comments`,
    {
      headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
    },
    deps,
  );
  return presentCommentResult(body);
}

function presentCommentResult(body) {
  if (!body || typeof body !== 'object') return {};
  const secrets = [];
  collectSecretValues(body, secrets);
  const text = (value) => (typeof value === 'string' ? scrub(value, secrets) : value);
  const comment = (row) =>
    row && typeof row === 'object'
      ? {
          id: row.id,
          requestId: row.requestId,
          author: text(row.author),
          body: text(row.body),
          createdAt: row.createdAt,
          redactions: row.redactions && typeof row.redactions === 'object' ? row.redactions : {},
        }
      : null;
  if (body.comment) {
    const request = body.request && typeof body.request === 'object' ? body.request : {};
    return {
      comment: comment(body.comment),
      request: {
        id: request.id,
        status: request.status,
        updatedAt: request.updatedAt,
        payloadHash: request.payloadHash,
      },
    };
  }
  return {
    id: body.id,
    slug: body.slug,
    comments: Array.isArray(body.comments) ? body.comments.map(comment) : [],
  };
}

async function callReposWrite(name, args, auth, deps) {
  if (hubReposSpokePrincipal(auth?.principal)) {
    throw Object.assign(new Error('spoke agents cannot use hub repository tools'), {
      code: 'forbidden',
    });
  }
  const item = hubReposTool(name);
  if (!item)
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  // A hub-admin human calls as themselves: no audit line (the Control API names them from the token).
  // Any other human is refused. The class gate still refuses a red merge from a hub agent.
  const human = hubReposHumanPrincipal(auth?.principal);
  if (human && !hubReposHumanMayCall(auth?.principal, name)) {
    throw Object.assign(new Error('hub repository writes are a hub-admin session bound to hub'), {
      code: 'forbidden',
    });
  }
  const effectiveArgs = args && typeof args === 'object' ? { ...args } : {};
  let agentLaneSelfFiled = false;
  if (auth?.principal?.kind === CODING_AGENT_KIND) {
    if (name !== 'repos_issue_comment' && name !== 'repos_pull_open') {
      throw Object.assign(new Error(`coding-agent lane may not call ${name}`), {
        code: 'forbidden',
      });
    }
    if (name === 'repos_pull_open') {
      try {
        effectiveArgs.head = validateAgentBranch(auth.principal.agentTool, effectiveArgs.head);
      } catch (err) {
        throw Object.assign(new Error(err.message), { code: 'forbidden' });
      }
      // Coding agents open draft pull requests only (#2285, #2328).
      effectiveArgs.draft = true;
    }
    agentLaneSelfFiled = true;
  } else if (auth?.principal?.kind === AUDITOR_KIND) {
    if (name !== 'repos_issue_comment') {
      throw Object.assign(new Error(`auditor lane may not call ${name}`), { code: 'forbidden' });
    }
    const commentBody =
      typeof effectiveArgs.body === 'string' ? effectiveArgs.body.trimStart() : '';
    if (!commentBody.startsWith('maintainer:')) {
      throw Object.assign(new Error('auditor comments must start with maintainer:'), {
        code: 'forbidden',
      });
    }
    agentLaneSelfFiled = true;
  } else if (auth?.principal?.kind === 'observer') {
    const env = edgeEnv(deps);
    const scopes = Array.isArray(auth.principal.scopes) ? auth.principal.scopes : [];
    const allowed =
      auth.principal.binding === 'hub' &&
      env.HUB_DEPLOYMENT_TIER === 'testbed' &&
      env.MCP_AXLE_OBSERVER_REPO_WRITES === 'true' &&
      scopes.includes('repos:write') &&
      OBSERVER_REPO_WRITE_TOOLS.has(name);
    if (!allowed) {
      throw Object.assign(new Error(`observer token may not call ${name}`), {
        code: 'forbidden',
      });
    }
    agentLaneSelfFiled = true;
  }
  // A hub-admin assistant service account files an issue as itself. Other repo writes stay on repos:write.
  const selfFiled =
    agentLaneSelfFiled ||
    (!human &&
      (name === 'repos_issue_create' || name === 'repos_issue_comment') &&
      hubIssueFilesAsSelf(auth?.principal));
  let forwarded;
  try {
    forwarded = assertReposArguments(
      name,
      effectiveArgs,
      selfFiled ? { kind: 'human', role: 'hub-admin', binding: 'hub' } : auth?.principal,
    );
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'invalid_params' });
  }
  const params = { repo: String(forwarded.repo) };
  if (forwarded.number != null) params.number = String(forwarded.number);
  const path = fillPattern(item.pattern(forwarded), params);
  const body = { ...forwarded };
  delete body.audit;
  delete body.repo;
  delete body.number;
  delete body.target;
  const res = await deps.fetchImpl(`${deps.controlApiBase}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
      ...(human || selfFiled ? {} : { 'x-axle-hub-agent-audit': String(forwarded.audit).trim() }),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof parsed?.error === 'string' ? parsed.error : `control api ${res.status}`;
    const code =
      res.status === 403
        ? 'forbidden'
        : res.status === 409
          ? parsed?.code === 'lease_held'
            ? 'lease_held'
            : 'conflict'
          : res.status === 400
            ? 'invalid_params'
            : res.status === 429
              ? 'rate_limited'
              : 'dependency_unavailable';
    const secrets = [];
    collectSecretValues(parsed, secrets);
    throw Object.assign(new Error(scrub(detail, secrets)), { code, body: parsed });
  }
  return parsed;
}

/**
 * Spoke platform-repo tools (hub_issue_file, hub_issue_status, hub_repo_*, hub_issues, hub_issue,
 * hub_repo_pull, hub_repo_pull_diff, hub_repo_comments, hub_repo_comment). Filing applies from:<spoke>, the daily cap, and the
 * linked support request. The filing repo is fixed. Comment and pull reads may name a repository
 * on the spoke read allowlist. The slug comes from the principal, never from the arguments. Hub
 * admins and hub agents are refused here and use repos_issue_create plus the repos read tools.
 * Result fields are whitelisted. Coordination writes post a comment, edit or delete a comment
 * this spoke created, and change labels. Close and reopen are refused.
 * They do not push, open or merge a pull request, or submit a review.
 */
const SPOKE_ISSUE_RESULT_KEYS = [
  'repo',
  'number',
  'url',
  'labels',
  'redactions',
  'requestId',
  'requestStatus',
  'remainingToday',
  'slug',
  'count',
  'issues',
  'path',
  'ref',
  'sha',
  'size',
  'text',
  'entries',
  'q',
  'kind',
  'page',
  'perPage',
  'total',
  'incomplete',
  'hasNext',
  'items',
  'state',
  'title',
  'body',
  'author',
  'createdAt',
  'updatedAt',
  'closedAt',
  'pullRequest',
  'headSha',
  'headRef',
  'branch',
  'baseRef',
  'base',
  'draft',
  'diff',
  'files',
  'comments',
  'reviewComments',
  'id',
  'added',
  'removed',
  'deleted',
];

export function spokeIssueResult(body) {
  if (!body || typeof body !== 'object') return {};
  const secrets = [];
  collectSecretValues(body, secrets);
  const out = {};
  for (const key of SPOKE_ISSUE_RESULT_KEYS) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    out[key] = Array.isArray(value)
      ? value.map((row) => redactDeep(row, secrets))
      : redactDeep(value, secrets);
  }
  return out;
}

/** Control API path for one spoke platform tool. Filing does not take a repository. */
export function spokePlatformUrl(base, slug, name, args) {
  const root = `${base}/api/tenants/${encodeURIComponent(slug)}`;
  const query = new URLSearchParams();
  if (args.repo) query.set('repo', args.repo);
  if (name === SPOKE_ISSUE_FILE_TOOL || name === SPOKE_ISSUE_STATUS_TOOL)
    return `${root}/hub-issue`;
  if (name === SPOKE_REPO_TREE_TOOL) {
    if (args.path) query.set('path', args.path);
    if (args.ref) query.set('ref', args.ref);
    const qs = query.toString();
    return `${root}/hub-repo/tree${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_REPO_FILE_TOOL) {
    query.set('path', args.path);
    if (args.ref) query.set('ref', args.ref);
    return `${root}/hub-repo/file?${query}`;
  }
  if (name === SPOKE_REPO_SEARCH_TOOL) {
    query.set('q', args.q);
    return `${root}/hub-repo/search?${query}`;
  }
  if (name === SPOKE_ISSUES_TOOL) {
    if (args.page != null) query.set('page', String(args.page));
    if (args.perPage != null) query.set('per_page', String(args.perPage));
    const qs = query.toString();
    return `${root}/hub-repo/issues${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_ISSUE_GET_TOOL) {
    const qs = query.toString();
    return `${root}/hub-repo/issues/${encodeURIComponent(String(args.number))}${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_PULL_TOOL) {
    const qs = query.toString();
    return `${root}/hub-repo/pulls/${encodeURIComponent(String(args.number))}${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_PULL_DIFF_TOOL) {
    const qs = query.toString();
    return `${root}/hub-repo/pulls/${encodeURIComponent(String(args.number))}/diff${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_ISSUE_COMMENTS_TOOL) {
    if (args.page != null) query.set('page', String(args.page));
    if (args.perPage != null) query.set('per_page', String(args.perPage));
    const qs = query.toString();
    return `${root}/hub-repo/issues/${encodeURIComponent(String(args.number))}/comments${qs ? `?${qs}` : ''}`;
  }
  if (
    name === SPOKE_COMMENT_TOOL ||
    name === SPOKE_COMMENT_UPDATE_TOOL ||
    name === SPOKE_COMMENT_DELETE_TOOL
  ) {
    const qs = query.toString();
    return `${root}/hub-repo/comments/${encodeURIComponent(String(args.id))}${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_COMMENT_CREATE_TOOL) {
    const qs = query.toString();
    return `${root}/hub-repo/issues/${encodeURIComponent(String(args.number))}/comments${qs ? `?${qs}` : ''}`;
  }
  if (name === SPOKE_LABELS_TOOL) {
    const qs = query.toString();
    return `${root}/hub-repo/issues/${encodeURIComponent(String(args.number))}/labels${qs ? `?${qs}` : ''}`;
  }
  throw Object.assign(new Error(`unknown spoke issue tool ${name}`), { code: 'invalid_params' });
}

const SPOKE_WRITE_METHODS = Object.freeze({
  [SPOKE_ISSUE_FILE_TOOL]: 'POST',
  [SPOKE_COMMENT_CREATE_TOOL]: 'POST',
  [SPOKE_COMMENT_UPDATE_TOOL]: 'PATCH',
  [SPOKE_COMMENT_DELETE_TOOL]: 'DELETE',
  [SPOKE_LABELS_TOOL]: 'POST',
});

function spokeWriteBody(name, args) {
  if (name === SPOKE_COMMENT_DELETE_TOOL) return undefined;
  if (name === SPOKE_COMMENT_CREATE_TOOL) return { body: args.body };
  if (name === SPOKE_COMMENT_UPDATE_TOOL) return { body: args.body };
  if (name === SPOKE_LABELS_TOOL) {
    const body = {};
    if (args.add) body.add = args.add;
    if (args.remove) body.remove = args.remove;
    return body;
  }
  if (name === SPOKE_ISSUE_FILE_TOOL) return args;
  return undefined;
}

async function callSpokeIssue(name, args, auth, deps) {
  if (!spokeIssuePrincipal(auth?.principal)) {
    throw Object.assign(
      new Error(
        'spoke issue filing is a spoke tool; hub admins and hub agents use repos_issue_create',
      ),
      { code: 'forbidden' },
    );
  }
  const slug = spokeIssueSlug(auth.principal);
  if (!slug)
    throw Object.assign(new Error('the spoke principal does not name a tenant'), {
      code: 'forbidden',
    });
  let forwarded;
  try {
    forwarded = assertSpokeIssueArguments(name, args || {});
    assertSpokePagination(forwarded);
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'invalid_params' });
  }
  const target = spokePlatformUrl(deps.controlApiBase, slug, name, forwarded);
  const method = SPOKE_WRITE_METHODS[name] || 'GET';
  const payload = spokeWriteBody(name, forwarded);
  const writing = method !== 'GET';
  const res = await deps.fetchImpl(target, {
    method,
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      accept: 'application/json',
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(writing ? { 'x-axle-persona': String(auth.principal.persona || '').toLowerCase() } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof parsed?.error === 'string' ? parsed.error : `control api ${res.status}`;
    const code =
      res.status === 403
        ? 'forbidden'
        : res.status === 429
          ? 'rate_limited'
          : res.status === 400
            ? 'invalid_params'
            : 'dependency_unavailable';
    throw Object.assign(new Error(detail), { code, body: parsed });
  }
  return spokeIssueResult(parsed);
}

/**
 * Spoke Firecrawl tools. The slug comes from the principal. The Control API
 * proxies to the self-hosted service, meters the spoke, and applies the cache
 * and SSRF rules. Hub admins and hub agents are refused here.
 */
function firecrawlResult(body) {
  if (!body || typeof body !== 'object') return {};
  const out = {};
  for (const key of FIRECRAWL_RESULT_KEYS) {
    if (Object.hasOwn(body, key)) out[key] = body[key];
  }
  return out;
}

async function callFirecrawl(name, args, auth, deps) {
  if (!firecrawlEdgeEnabled(edgeEnv(deps))) {
    throw Object.assign(
      new Error('hub Firecrawl tools are disabled (MCP_AXLE_FIRECRAWL_ENABLED is not true)'),
      { code: 'forbidden' },
    );
  }
  if (!spokeWebPrincipal(auth?.principal)) {
    throw Object.assign(new Error('Firecrawl tools are a spoke tool'), { code: 'forbidden' });
  }
  const slug = spokeWebSlug(auth.principal);
  if (!slug)
    throw Object.assign(new Error('the spoke principal does not name a tenant'), {
      code: 'forbidden',
    });
  let forwarded;
  try {
    forwarded = assertFirecrawlArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'invalid_params' });
  }
  const target = firecrawlControlPath(slug, name, forwarded);
  const outbound = { ...forwarded };
  delete outbound.private;
  const res = await deps.fetchImpl(`${deps.controlApiBase}${target.path}`, {
    method: target.method,
    headers: {
      authorization: `Bearer ${auth.controlToken}`,
      accept: 'application/json',
      ...(target.method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(auth.principal.persona
        ? { 'x-axle-persona': String(auth.principal.persona).toLowerCase() }
        : {}),
    },
    ...(target.method === 'POST' ? { body: JSON.stringify(outbound) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof parsed?.error === 'string' ? parsed.error : `control api ${res.status}`;
    const code =
      res.status === 403
        ? 'forbidden'
        : res.status === 429
          ? 'rate_limited'
          : res.status === 400
            ? 'invalid_params'
            : 'dependency_unavailable';
    throw Object.assign(new Error(detail), { code, body: parsed });
  }
  return firecrawlResult(parsed);
}

/**
 * Docs tools take repo, path, and ref in query or params. Harnesses that learned
 * params.repo from the repository tools, or that pass a directory as prefix, still
 * reach GET /api/docs. query wins when both are set. prefix is not forwarded.
 */
export function docsReadArgs(args) {
  const query =
    args?.query && typeof args.query === 'object' && !Array.isArray(args.query)
      ? { ...args.query }
      : {};
  const params =
    args?.params && typeof args.params === 'object' && !Array.isArray(args.params)
      ? args.params
      : {};
  for (const key of ['repo', 'path', 'ref']) {
    if (query[key] == null && typeof params[key] === 'string') query[key] = params[key];
  }
  if (query.path == null) {
    const prefix =
      typeof query.prefix === 'string'
        ? query.prefix
        : typeof params.prefix === 'string'
          ? params.prefix
          : null;
    if (prefix != null) query.path = prefix;
  }
  delete query.prefix;
  return query;
}

async function callHubWorkflows(name, args, auth, deps) {
  const env = edgeEnv(deps);
  const flags = hubWorkflowsEdgeFlags(env);
  if (!flags.enabled) {
    throw Object.assign(
      new Error('allowlisted fleet workflow tools are disabled (MCP_AXLE_WORKFLOWS_ENABLED)'),
      { code: 'forbidden' },
    );
  }
  if (!hubWorkflowsMayCall(auth?.principal, env)) {
    throw Object.assign(
      new Error('allowlisted fleet workflow tools are limited to hub-admin sessions bound to hub'),
      { code: 'forbidden' },
    );
  }
  let validated;
  try {
    validated = assertWorkflowsArguments(name, args || {});
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'invalid_params' });
  }
  const basePath = fillPattern('/api/repos/:repo/workflows/:workflow', {
    repo: validated.repo,
    workflow: validated.workflow,
  });
  let url;
  let init;
  if (name === 'repos_workflow_runs') {
    const qs = validated.limit !== undefined ? `?limit=${encodeURIComponent(validated.limit)}` : '';
    url = `${deps.controlApiBase}${basePath}/runs${qs}`;
    init = {
      method: 'GET',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        accept: 'application/json',
      },
    };
  } else {
    url = `${deps.controlApiBase}${basePath}/dispatch`;
    init = {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(validated.inputs !== undefined ? { inputs: validated.inputs } : {}),
    };
  }
  const res = await deps.fetchImpl(url, init);
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof parsed?.error === 'string' ? parsed.error : `control api ${res.status}`;
    const code =
      res.status === 403
        ? 'forbidden'
        : res.status === 409
          ? parsed?.code === 'lease_held'
            ? 'lease_held'
            : 'conflict'
          : res.status === 400
            ? 'invalid_params'
            : 'upstream';
    const secrets = [];
    collectSecretValues(parsed, secrets);
    throw Object.assign(new Error(scrub(detail, secrets)), { code, status: res.status });
  }
  return parsed;
}

function buildGithubExtensionRequest(name, args) {
  const qs = new URLSearchParams();
  if (name === 'repos_projects') {
    if (args.projectNumber !== undefined) qs.set('project_number', String(args.projectNumber));
    if (args.limit !== undefined) qs.set('limit', String(args.limit));
    if (args.cursor !== undefined) qs.set('cursor', String(args.cursor));
    const q = qs.toString();
    return {
      method: 'GET',
      path: `${fillPattern('/api/repos/:repo/projects', { repo: args.repo })}${q ? `?${q}` : ''}`,
      write: false,
    };
  }
  if (name === 'repos_sub_issues') {
    const basePath = fillPattern('/api/repos/:repo/issues/:number/sub-issues', {
      repo: args.repo,
      number: String(args.number),
    });
    if (args.action === 'link') {
      return {
        method: 'POST',
        path: basePath,
        body: { subIssueNumber: args.subIssueNumber },
        write: true,
      };
    }
    if (args.page !== undefined) qs.set('page', String(args.page));
    if (args.perPage !== undefined) qs.set('per_page', String(args.perPage));
    const q = qs.toString();
    return { method: 'GET', path: `${basePath}${q ? `?${q}` : ''}`, write: false };
  }
  if (name === 'repos_check_run') {
    const body = { ...args };
    delete body.repo;
    delete body.audit;
    delete body.checkRunId;
    const path = args.checkRunId
      ? fillPattern('/api/repos/:repo/check-runs/:id', {
          repo: args.repo,
          id: String(args.checkRunId),
        })
      : fillPattern('/api/repos/:repo/check-runs', { repo: args.repo });
    return {
      method: args.checkRunId ? 'PATCH' : 'POST',
      path,
      body,
      write: true,
    };
  }
  if (name === 'repos_deployments') {
    if (args.environment !== undefined) qs.set('environment', String(args.environment));
    if (args.ref !== undefined) qs.set('ref', String(args.ref));
    if (args.deploymentId !== undefined) qs.set('deployment_id', String(args.deploymentId));
    if (args.page !== undefined) qs.set('page', String(args.page));
    if (args.perPage !== undefined) qs.set('per_page', String(args.perPage));
    const q = qs.toString();
    return {
      method: 'GET',
      path: `${fillPattern('/api/repos/:repo/deployments', { repo: args.repo })}${q ? `?${q}` : ''}`,
      write: false,
    };
  }
  if (args.discussionNumber !== undefined)
    qs.set('discussion_number', String(args.discussionNumber));
  if (args.categoryId !== undefined) qs.set('category_id', String(args.categoryId));
  if (args.limit !== undefined) qs.set('limit', String(args.limit));
  if (args.cursor !== undefined) qs.set('cursor', String(args.cursor));
  const q = qs.toString();
  return {
    method: 'GET',
    path: `${fillPattern('/api/repos/:repo/discussions', { repo: args.repo })}${q ? `?${q}` : ''}`,
    write: false,
  };
}

async function callGithubExtension(name, args, auth, deps) {
  const env = edgeEnv(deps);
  if (!githubExtensionsEdgeFlags(env).enabled) {
    throw Object.assign(
      new Error(
        'GitHub platform extension tools are disabled (MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED is not true)',
      ),
      { code: 'forbidden' },
    );
  }
  const principalWithScopes = auth?.principal
    ? { ...auth.principal, scopes: principalScopes(auth.principal) }
    : null;
  if (!githubExtensionsMayCall(principalWithScopes, env, name, args)) {
    throw Object.assign(new Error(`principal cannot call ${name}`), { code: 'forbidden' });
  }
  let validated;
  try {
    validated = assertGithubExtensionArguments(name, args || {}, auth?.principal);
    assertGithubExtensionPagination(name, validated);
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'invalid_params' });
  }
  if (!githubExtensionsMayCall(principalWithScopes, env, name, validated)) {
    throw Object.assign(new Error(`principal cannot call ${name}`), { code: 'forbidden' });
  }
  const reqSpec = buildGithubExtensionRequest(name, validated);
  const humanOrReadOnly =
    hubReposHumanPrincipal(auth?.principal) ||
    auth?.principal?.kind === 'observer' ||
    auth?.principal?.kind === 'hub';
  const headers = {
    authorization: `Bearer ${auth.controlToken}`,
    accept: 'application/json',
    ...(reqSpec.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(reqSpec.write && !humanOrReadOnly && validated.audit
      ? { 'x-axle-hub-agent-audit': String(validated.audit).trim() }
      : {}),
  };
  const res = await deps.fetchImpl(`${deps.controlApiBase}${reqSpec.path}`, {
    method: reqSpec.method,
    headers,
    ...(reqSpec.body !== undefined ? { body: JSON.stringify(reqSpec.body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail = typeof parsed?.error === 'string' ? parsed.error : `control api ${res.status}`;
    const code =
      res.status === 403
        ? 'forbidden'
        : res.status === 404
          ? 'not_found'
          : res.status === 409
            ? 'conflict'
            : res.status === 400
              ? 'invalid_params'
              : 'dependency_unavailable';
    throw Object.assign(new Error(detail), { code, status: res.status, body: parsed });
  }
  return parsed;
}

export async function callTool(name, args, auth, deps) {
  if (auth?.principal?.kind === 'service-account') {
    const allowed = allowedToolNames(edgeEnv(deps), auth.principal);
    if (!allowed.includes(name)) {
      throw Object.assign(new Error(`service-account principal cannot call ${name}`), {
        code: 'forbidden',
      });
    }
  }
  if (auth?.principal?.kind === 'assistant') {
    const allowed = allowedToolNames(edgeEnv(deps), auth.principal);
    if (!allowed.includes(name)) {
      throw Object.assign(new Error(`assistant principal cannot call ${name}`), {
        code: 'forbidden',
      });
    }
  }
  if (auth?.principal?.kind === 'observer') {
    const allowed = allowedToolNames(edgeEnv(deps), auth.principal);
    if (!allowed.includes(name)) {
      throw Object.assign(new Error(`observer principal cannot call ${name}`), {
        code: 'forbidden',
      });
    }
  }
  if (auth?.principal?.kind === 'partner-telemetry') {
    const allowed = allowedToolNames(edgeEnv(deps), auth.principal);
    if (!allowed.includes(name)) {
      throw Object.assign(new Error(`partner telemetry principal cannot call ${name}`), {
        code: 'forbidden',
      });
    }
  }
  if (auth?.principal?.kind === AUDITOR_KIND) {
    const allowed = allowedToolNames(edgeEnv(deps), auth.principal);
    if (!allowed.includes(name)) {
      throw Object.assign(new Error(`auditor principal cannot call ${name}`), {
        code: 'forbidden',
      });
    }
  }
  if (PARTNER_TELEMETRY_TOOLS.has(name) && name !== 'operator_identity') {
    return callPartnerTelemetry(name, args, auth, deps);
  }
  if (name === CONVERSATION_TOOL) return callConversation(args, auth, deps);
  if (name === CANCEL_TOOL) return callCancel(args, auth, deps);
  if (name === PREVIEW_TOOL) return callPreview(args, auth, deps);
  if (name === APPROVE_TOOL || name === REJECT_TOOL || name === APPLIED_TOOL)
    return callDecision(name, args, auth, deps);
  if (name === NEEDS_HUMAN_TOOL) return callNeedsHuman(args, auth, deps);
  if (name === CLOSE_TOOL) return callClose(args, auth, deps);
  if (name === COMMENT_TOOL) return callComment(args, auth, deps);
  if (name === COMMENTS_TOOL) return callComments(args, auth, deps);
  if (name === DIAGNOSTIC_RUN_TOOL) return callDiagnosticRun(args, auth, deps);
  if (name === DIAGNOSTIC_GET_TOOL) return callDiagnosticGet(args, auth, deps);
  if (name === PULSE_RENDER_TOOL) return callPulseRender(args, auth, deps);
  if (RENDER_TOOLS.includes(name)) return callRender(name, args, auth, deps);
  if (name === ANNOUNCE_TOOL) return callAnnounce(args, auth, deps);
  if (name === ANNOUNCEMENT_GET_TOOL) return callAnnouncementGet(args, auth, deps);
  if (name === GITHUB_WEBHOOK_STATUS_TOOL) return callGithubWebhookStatus(args, auth, deps);
  if (name === GITHUB_WEBHOOK_HOOK_TOOL) return callGithubWebhookHook(args, auth, deps);
  if (name === OPERATOR_POLICY_TOOL) return callOperatorPolicy(auth, deps);
  if (name === CLOUD_COST_REPORT_TOOL) return callCloudCostReport(args, auth, deps);
  if (name === CLOUD_POWER_INVENTORY_TOOL) return callCloudPowerInventory(args, auth, deps);
  if (name === RUNNERS_REFUSALS_TOOL) return callRunnersRefusals(args, auth, deps);
  if (name === HUB_MEMORY_NOTE_TOOL) return callHubMemoryNote(args, auth, deps);
  if (name === HUB_MEMORY_UPLOAD_TOOL) return callHubMemoryUpload(args, auth, deps);
  if (name === HUB_MEMORY_SEARCH_TOOL) return callHubMemorySearch(args, auth, deps);
  if (name === HUB_MEMORY_CATCHUP_TOOL) return callHubMemoryCatchup(args, auth, deps);
  if (name === HUB_MEMORY_KG_TOOL) return callHubMemoryKg(args, auth, deps);
  if (planTool(name)) return callPlanTool(name, args, auth, deps);
  if (name === CLOUD_POWER_REQUEST_TOOL_NAME) return callCloudPowerRequest(args, auth, deps);
  if (kitTool(name)) return callKitTool(name, args, auth, deps);
  if (agentProfileTool(name)) return callAgentProfileTool(name, args, auth, deps);
  if (MAINTAINER_HANDOFF_TOOL_NAMES.has(name)) {
    return callMaintainerHandoff(name, args, auth, deps);
  }
  if (TESTBED_LEASE_TOOL_NAMES.has(name)) {
    return callTestbedLease(name, args, auth, deps);
  }
  if (hubPlankaTool(name)) return callPlanka(name, args, auth, deps);
  if (hubChatTool(name)) return callHubChat(name, args, auth, deps);
  if (hubMattermostTool(name)) return callMattermost(name, args, auth, deps);
  if (mentionQueueTool(name)) return callMentionQueue(name, args, auth, deps);
  if (hubRunnersTool(name)) return callRunners(name, args, auth, deps);
  if (hubWorkflowsTool(name)) return callHubWorkflows(name, args, auth, deps);
  if (githubExtensionTool(name)) return callGithubExtension(name, args, auth, deps);
  if (hubReposTool(name)) return callReposWrite(name, args, auth, deps);
  if (SPOKE_ISSUE_TOOLS.includes(name)) return callSpokeIssue(name, args, auth, deps);
  if (FIRECRAWL_TOOLS.includes(name)) return callFirecrawl(name, args, auth, deps);
  const op = readOperations().find((item) => toolName(item) === name);
  if (!op)
    throw Object.assign(new Error(`unknown or withheld tool ${name}`), { code: 'forbidden' });
  // Hidden from tools/list when unconfigured. A direct call still fails the way the handlers do.
  if (foundryRead(op) && !foundryReadsEnabled(edgeEnv(deps))) {
    throw Object.assign(new Error(foundryReadsUnavailable(edgeEnv(deps))), {
      code: 'dependency_unavailable',
    });
  }
  if (op.id === 'operator.identity') {
    const view = sessionView(edgeEnv(deps), auth.principal);
    return {
      principal: { ...auth.principal, scopes: view.scopes },
      allowedTools: view.allowedTools,
    };
  }
  if (op.id === 'operator.capabilities') return capabilities(edgeEnv(deps), auth.principal);
  const path = fillPattern(op.pattern, args?.params || {});
  const query = new URLSearchParams();
  const queryArgs =
    op.id === 'docs.read' || op.id === 'docs.list' ? docsReadArgs(args) : args?.query || {};
  for (const [key, value] of Object.entries(queryArgs)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      query.set(key, String(value));
      continue;
    }
    if (typeof value === 'boolean') {
      query.set(key, value ? 'true' : 'false');
      continue;
    }
    if (typeof value !== 'string')
      throw Object.assign(new Error(`query ${key} must be a string`), { code: 'invalid_params' });
    query.set(key, value);
  }
  const qs = query.toString();
  const url = `${deps.controlApiBase}${path}${qs ? `?${qs}` : ''}`;
  const res = await deps.fetchImpl(url, {
    headers: { authorization: `Bearer ${auth.controlToken}` },
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    const detail =
      typeof body?.error === 'string' && body.error.trim()
        ? body.error.slice(0, 300)
        : `control api ${res.status}`;
    const code =
      res.status === 400
        ? 'invalid_params'
        : res.status === 403
          ? 'forbidden'
          : res.status === 404
            ? 'not_found'
            : 'dependency_unavailable';
    throw Object.assign(new Error(detail), { code, body });
  }
  return body;
}
