// Runtime specialists (docs/plan/runtime-specialists-plan.md).
//
// A spoke's main agent creates a persistent colleague: its own OpenClaw seat, instructions,
// skills, data access, delegation and model tier. The row in spoke_specialists is the source
// of truth and survives a pod rebuild. The sidecar projects active rows into the overlay on
// every boot, so a redeploy does not drop the seat the way a pack refresh drops an invented
// overlay entry.
//
// Self-service stays inside the spoke's existing entitlement. A tool the gateway does not
// already have, a data source the spoke is not connected to, or a model outside the
// lanes (plan, review, coding, max) is refused. Extra tool grants wait for that spoke's
// admin. Nothing here is a pack or fleet pull request, and nothing here publishes the website.

import { randomUUID } from 'node:crypto';
import { parse as parseModuleYaml } from 'yaml';
import { actorOf, hasScope } from './auth.js';
import { readBudgets } from './fleet.js';
import { HttpError } from './http.js';
import { getPath, parseYaml } from './miniyaml.js';
import { MAX_TIER_MODEL } from './model-tiers.js';
import { assertSafeRemoteMcpUrl } from './remote-mcp.js';
import {
  cleanPlankaSeat,
  envKey,
  presentSeat,
  SEAT_READ_TOOLS,
  SEAT_WRITE_TOOLS,
  sameSeat,
  seatSlotReserved,
  seatWidens,
} from './specialist-planka-seats.js';
import {
  bindTemplate,
  computeTemplateDrift,
  instructionsDigestOf,
  parseTemplateRequest,
  recheckBinding,
  sameBinding,
} from './specialist-templates.js';
import {
  egressHostsFromAllowlist,
  registeredTenantMcpServers,
  validateTenantMcpServer,
} from './tenant-mcp.js';

export const SPECIALIST_ID_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const SKILL_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const TOOL_RE = /^[a-z][a-z0-9-]*\/(\*|[a-z0-9_-]+)$/;
/** Model-matrix lanes. `subscription` is accepted on input and stored as `plan`. `max` is opt-in. */
export const MODEL_LANES = Object.freeze(['plan', 'review', 'coding', 'max']);
export const MODEL_TIER_ALIASES = Object.freeze({ subscription: 'plan' });
/**
 * Table-driven data domains for runtime specialists (Cohort Engine PRD F1, ADR-020).
 * Keep byte-identical to services/sidecar/src/specialists.js DATA_DOMAINS.
 */
export const DATA_DOMAINS = Object.freeze({
  workspace: Object.freeze({
    server: null,
    entitlementKey: 'workspace',
    wildcard: false,
    projectWriteByDefault: false,
    readTools: Object.freeze([]),
    writeTools: Object.freeze([]),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([]),
    exclusivity: 'none',
    allowSpawnOverlapOnMain: false,
  }),
  sharepoint: Object.freeze({
    server: 'sharepoint',
    entitlementKey: 'sharepoint',
    wildcard: true,
    projectWriteByDefault: false,
    readTools: Object.freeze([]),
    writeTools: Object.freeze([]),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([]),
    exclusivity: 'none',
    allowSpawnOverlapOnMain: true,
  }),
  gdrive: Object.freeze({
    server: 'gdrive',
    entitlementKey: 'gdrive',
    wildcard: true,
    projectWriteByDefault: false,
    readTools: Object.freeze([]),
    writeTools: Object.freeze([]),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([]),
    exclusivity: 'none',
    allowSpawnOverlapOnMain: true,
  }),
  books: Object.freeze({
    server: 'akaunting',
    entitlementKey: 'books',
    wildcard: false,
    projectWriteByDefault: true,
    readTools: Object.freeze([
      'akaunting_list_invoices',
      'akaunting_list_bills',
      'akaunting_list_contacts',
      'akaunting_list_transactions',
      'akaunting_list_accounts',
      'akaunting_get_document',
      'akaunting_get_contact',
      'akaunting_get_account',
      'akaunting_get_category',
      'akaunting_get_transaction',
      'akaunting_get_payment',
      'akaunting_list_categories',
      'akaunting_get_report',
      'akaunting_get_settings',
      'akaunting_status',
    ]),
    writeTools: Object.freeze([
      'akaunting_create_contact',
      'akaunting_mark_invoice_sent',
      'akaunting_create_invoice',
      'akaunting_create_account',
      'akaunting_create_bill',
      'akaunting_create_transaction',
      'akaunting_record_payment',
      'akaunting_update_invoice',
      'akaunting_update_bill',
      'akaunting_update_contact',
      'akaunting_update_account',
      'akaunting_create_category',
      'akaunting_update_category',
      'akaunting_update_transaction',
      'akaunting_update_setting',
    ]),
    deleteTools: Object.freeze([
      'akaunting_delete_invoice',
      'akaunting_delete_bill',
      'akaunting_delete_contact',
      'akaunting_delete_account',
      'akaunting_delete_category',
      'akaunting_delete_transaction',
      'akaunting_delete_payment',
    ]),
    deniedTools: Object.freeze([]),
    exclusivity: 'exclusive-write',
    allowSpawnOverlapOnMain: false,
  }),
  bank: Object.freeze({
    server: 'mercury',
    entitlementKey: 'bank',
    wildcard: false,
    projectWriteByDefault: false,
    readTools: Object.freeze([
      'mercury_status',
      'mercury_list_accounts',
      'mercury_get_account',
      'mercury_list_transactions',
      'mercury_get_transaction',
      'mercury_list_recipients',
      'mercury_list_cards',
      'mercury_get_statement',
    ]),
    writeTools: Object.freeze([]),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([]),
    exclusivity: 'exclusive-all',
    allowSpawnOverlapOnMain: false,
  }),
  crm: Object.freeze({
    server: 'crm',
    entitlementKey: 'crm',
    wildcard: false,
    projectWriteByDefault: false,
    readTools: Object.freeze([
      'crm_status',
      'crm_list_objects',
      'crm_query_records',
      'crm_get_record',
    ]),
    writeTools: Object.freeze([
      'crm_create_record',
      'crm_update_record',
      'crm_create_note',
      'crm_create_task',
    ]),
    deleteTools: Object.freeze(['crm_delete_record']),
    deniedTools: Object.freeze([]),
    exclusivity: 'exclusive-write',
    allowSpawnOverlapOnMain: false,
  }),
  gmail: Object.freeze({
    server: 'gmail',
    entitlementKey: 'gmail',
    wildcard: false,
    projectWriteByDefault: true,
    readTools: Object.freeze([
      'gmail_status',
      'gmail_list_mailboxes',
      'gmail_search',
      'gmail_get_message',
      'gmail_get_thread',
      'gmail_get_profile',
    ]),
    writeTools: Object.freeze(['gmail_create_draft', 'gmail_update_draft']),
    deleteTools: Object.freeze(['gmail_delete_draft']),
    deniedTools: Object.freeze(['gmail_send']),
    exclusivity: 'exclusive-write',
    allowSpawnOverlapOnMain: false,
  }),
  gcal: Object.freeze({
    server: 'gmail',
    entitlementKey: 'gcal',
    wildcard: false,
    projectWriteByDefault: false,
    readTools: Object.freeze(['gcal_list_events', 'gcal_get_event']),
    writeTools: Object.freeze([]),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([]),
    exclusivity: 'none',
    allowSpawnOverlapOnMain: false,
  }),
  outlook: Object.freeze({
    server: 'outlook',
    entitlementKey: 'outlook',
    wildcard: false,
    projectWriteByDefault: true,
    readTools: Object.freeze([
      'outlook_whoami',
      'outlook_resolve_user',
      'outlook_list_calendars',
      'outlook_calendar_view',
      'outlook_get_event',
      'outlook_get_schedule',
      'outlook_list_mailboxes',
      'outlook_list_messages',
      'outlook_get_message',
      'outlook_search_messages',
      'outlook_list_attachments',
      'outlook_get_attachment',
    ]),
    writeTools: Object.freeze(['outlook_create_draft', 'outlook_update_draft']),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([
      'outlook_send_mail',
      'outlook_cancel_event',
      'outlook_save_attachment_to_sharepoint',
      'outlook_create_event',
      'outlook_update_event',
    ]),
    exclusivity: 'exclusive-write',
    allowSpawnOverlapOnMain: false,
  }),
  pageforge: Object.freeze({
    server: 'pageforge',
    entitlementKey: 'pageforge',
    wildcard: false,
    projectWriteByDefault: true,
    readTools: Object.freeze([
      'pageforge_list_folders',
      'pageforge_list_assets',
      'pageforge_resolve_url',
      'pageforge_diagram_read',
      'pageforge_mermaid_read',
      'pageforge_drawio_reference',
      'pageforge_drawio_search_shapes',
      'pageforge_drawio_validate',
    ]),
    writeTools: Object.freeze([
      'pageforge_create_folder',
      'pageforge_move_asset',
      'pageforge_diagram_render',
      'pageforge_diagram_save',
      'pageforge_mermaid_render',
      'pageforge_mermaid_save',
    ]),
    deleteTools: Object.freeze([]),
    deniedTools: Object.freeze([]),
    exclusivity: 'exclusive-write',
    allowSpawnOverlapOnMain: false,
  }),
});
export const DATA_ACCESS = Object.freeze(Object.keys(DATA_DOMAINS));
/** Omitted spend cap. Main may raise it up to the spoke's monthly budget. */
export const DEFAULT_SPEND_CAP_USD = 25;
/** Spoke-admin may not raise a seat above this when the spoke has no monthly budget on file. */
export const HARD_SPEND_CAP_USD = 500;
/** Pack validator cap for a non-main persona, across the bootstrap files. */
export const PACK_SEAT_BOOTSTRAP = 16_000;
/** OpenClaw default of agents.defaults.bootstrapMaxChars when the chart leaves it unset. */
export const OPENCLAW_BOOTSTRAP_DEFAULT = 20_000;
export const INSTRUCTIONS_MAX = PACK_SEAT_BOOTSTRAP;
export const INSTRUCTIONS_MIN = 20;
export const SKILLS_MAX = 20;
export const NAME_MAX = 80;
export const DELEGATE_MAX = 400;
export const DESCRIPTION_MAX = 500;
export const REQUESTED_BY_MAX = 120;
export const CRONS_MAX = 5;
export const IDLE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
export const REVIEW_LANE_MODEL = 'litellm/reviewer';
export const CODING_TAIL = 'litellm/default';
export const RESERVED_IDS = Object.freeze(['main', 'engineering']);
/** Backplane seats do not answer in a channel. Same deny the pack gives those seats. */
export const BACKPLANE_DENY = Object.freeze(['message', 'exec', 'process', 'gateway']);
export const MEMORY_TOOLS = Object.freeze([
  'memory_search',
  'memory_get',
  'mempalace__*',
  'rag__*',
]);
/**
 * Platform file handoff. Every specialist seat gets these, including a seat with no workspace.
 * Keep identical to services/sidecar/src/specialists.js HANDOFF_TOOLS.
 */
export const HANDOFF_TOOLS = Object.freeze(['artifact_publish', 'artifact_office_package']);
export const SESSION_TOOLS = Object.freeze([
  'sessions_spawn',
  'sessions_send',
  'sessions_yield',
  'agents_list',
]);
/**
 * Built-in and plugin tools for a seat whose skills include `website-module`.
 * These are not `extraTools`: that field is `server/tool` and the sidecar drops a
 * server that is not already an MCP server. Production publish and rollback are
 * not in this list. They stay `POST /api/tenants/:slug/requests` with `kind: site-publish`,
 * which a runtime specialist cannot file.
 * Keep this list identical to services/sidecar/src/specialists.js.
 */
export const WEBSITE_MODULE_SKILL = 'website-module';
export const WEBSITE_MODULE_TOOLS = Object.freeze([
  'edit',
  'ls',
  'browser',
  'view_image',
  'web_fetch',
  'brand_profile_get',
  'control_api_request',
  'site_preview_push',
  'pageforge_fetch_image',
]);
/**
 * Built-in and plugin tools for a seat whose skills include `pageforge-module`.
 * Keep identical to services/sidecar/src/specialists.js.
 */
export const PAGEFORGE_MODULE_SKILL = 'pageforge-module';
export const PAGEFORGE_MODULE_TOOLS = Object.freeze([
  'edit',
  'ls',
  'view_image',
  'brand_profile_get',
]);
/**
 * Hub Firecrawl tools for every seat, not only website-module.
 * Keep identical to services/control-api/src/firecrawl-contract.js FIRECRAWL_TOOLS
 * and services/sidecar/src/specialists.js FIRECRAWL_TOOLS. Granted only when the
 * spoke flag is on (sidecar AXLE_FIRECRAWL_TOOLS). The names match the Axle MCP tools.
 */
export const FIRECRAWL_TOOLS = Object.freeze([
  'web_scrape',
  'web_map',
  'web_crawl',
  'web_extract',
  'web_crawl_status',
  'web_crawl_schedule',
  'web_usage',
]);
/**
 * Built-in file tools for skills including books-module. These are not server/tool extraTools.
 * Keep these lists identical in control-api and sidecar specialists.js.
 */
export const BOOKS_MODULE_SKILL = 'books-module';
export const BOOKS_MODULE_TOOLS = Object.freeze(['edit', 'ls', 'view_image']);
export const CRM_MODULE_SKILL = 'crm-module';
export const CRM_MODULE_TOOLS = Object.freeze(['edit', 'ls']);
// Explicit manifest grants; akaunting/* extraTools is redundant once books is granted.
export const AKAUNTING_TOOLS = Object.freeze([
  ...DATA_DOMAINS.books.readTools,
  ...DATA_DOMAINS.books.writeTools,
  ...DATA_DOMAINS.books.deleteTools,
]);
export const MERCURY_TOOLS = DATA_DOMAINS.bank.readTools;
/**
 * Shared tenant Planka client, read tools only (no persona). Kept for compatibility when a seat also has its
 * own Planka user: the per-seat client (`planka-<id>`, D13) then adds SEAT_READ_TOOLS + SEAT_WRITE_TOOLS once active.
 */
export const PLANKA_READ_TOOLS = Object.freeze([
  'planka__planka_status',
  'planka__planka_list_projects',
  'planka__planka_list_boards',
  'planka__planka_list_cards',
  'planka__planka_get_card',
  'planka__planka_list_lists',
  'planka__planka_list_labels',
  'planka__planka_list_comments',
  'planka__planka_board_summary',
  'planka__planka_search_cards',
  'planka__planka_list_mentions',
  'planka__planka_list_board_members',
]);
/** Role-specific read-only tools for dependency-steward (brightwire-ai/axle#2412). Keep identical to sidecar specialists.js. */
export const DEPENDENCY_STEWARD_ID = 'dependency-steward';
export const DEPENDENCY_STEWARD_REPO_READ_TOOLS = Object.freeze([
  'hub_repo_tree',
  'hub_repo_file',
  'hub_repo_search',
  'hub_issues',
  'hub_issue',
  'hub_issue_status',
  'hub_repo_pull',
  'hub_repo_pull_diff',
  'hub_repo_comments',
  'hub_repo_comment',
  'github__github_status',
  'github__github_list_repos',
  'github__github_get_tree',
  'github__github_get_file',
  'github__github_search_code',
  'github__github_list_issues',
  'github__github_get_issue',
  'github__github_list_comments',
  'github__github_get_comment',
  'github__github_list_pulls',
  'github__github_get_pull',
  'github__github_get_pull_diff',
  'github__github_issue_status',
]);
export const DEPENDENCY_STEWARD_RAG_TOOLS = Object.freeze(['rag_search']);
export const DEPENDENCY_STEWARD_PLANKA_READ_TOOLS = Object.freeze([
  'planka_list_projects',
  'planka_list_boards',
  'planka_list_cards',
  'planka_list_labels',
  'planka_list_comments',
  'planka_board_summary',
  'planka_search_cards',
  'planka_list_mentions',
  'planka_list_board_members',
]);
/** The runtime meter warns and audits. It does not halt a seat (Casey, 2026-10-06). */
export const SPEND_ENFORCEMENT = 'warn';
/**
 * Optional chat channel bound straight to a specialist (D10, reversed by Casey 2026-11-01). One per seat, a peer
 * route under the spoke's one bot (account `default`, the same bot as main), on the spoke's chat provider.
 * Adding or changing it always waits for the approval surface. It does not give the seat the user's delegated
 * Microsoft Graph identity (D5 stays).
 */
export const CHANNEL_PROVIDERS = Object.freeze(['msteams', 'mattermost']);
export const CHANNEL_KINDS = Object.freeze(['channel', 'group']);
export const CHANNEL_ACCOUNT = 'default';
export const CHANNEL_LABEL_MAX = 80;
/** Teams channel or group-chat conversation id. A `;messageid=` reply suffix is not a conversation. */
export const MSTEAMS_CONVERSATION_RE = /^19:[A-Za-z0-9_.-]{1,200}@thread\.[a-z0-9]{1,12}$/;
/** Mattermost channel ids are 26 lower-case base32 characters. */
export const MATTERMOST_CHANNEL_RE = /^[a-z0-9]{26}$/;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function parseFleet(text) {
  const src = String(text || '');
  if (!src.trim()) return null;
  try {
    return parseYaml(src);
  } catch {
    return null;
  }
}

function idList(value) {
  if (!Array.isArray(value) || !value.length) return null;
  if (!value.every((id) => typeof id === 'string' && SPECIALIST_ID_RE.test(id))) return null;
  return [...new Set(value)];
}

/** sharepoint or gdrive from an MCP server key (`sharepoint`, `sharepoint-main`, …). */
export function documentProviderOfKey(key) {
  const name = String(key || '');
  if (name === 'sharepoint' || name.startsWith('sharepoint-')) return 'sharepoint';
  if (name === 'gdrive' || name.startsWith('gdrive-')) return 'gdrive';
  return '';
}

function mcpServerKeys(doc) {
  const keys = [];
  for (const path of [
    'gateway.baseConfigOverrides.mcp.servers',
    'gateway.mcp.servers',
    'mcp.servers',
  ]) {
    const node = getPath(doc, path);
    if (node && typeof node === 'object' && !Array.isArray(node)) keys.push(...Object.keys(node));
  }
  return keys;
}

/**
 * Governed-gateway tenant entry. Personas and servers live on
 * `governedGateway.tenants.<slug>` in hub values, which is the policy the gateway already holds.
 */
function hubTenant(hubDoc, slug) {
  if (!hubDoc || !slug) return null;
  const node = getPath(hubDoc, `governedGateway.tenants.${slug}`);
  return node && typeof node === 'object' && !Array.isArray(node) ? node : null;
}

/**
 * True when the tenant realm lists at least one `spoke-admins` member.
 * False when the hub file parsed and that list is missing or empty.
 * Null when the hub file was not available.
 */
function spokeAdminGroupOf(hubDoc, slug) {
  if (!hubDoc) return null;
  const realms = getPath(hubDoc, 'keycloak.tenantRealms');
  if (!Array.isArray(realms)) return false;
  const realm = realms.find((r) => isObj(r) && (r.slug === slug || r.name === `client-${slug}`));
  if (!realm) return false;
  const members = isObj(realm.groupMembers) ? realm.groupMembers['spoke-admins'] : null;
  return Array.isArray(members) && members.some((m) => typeof m === 'string' && m.trim());
}

/** Only an explicitly enabled site module authorizes automatic website provisioning. */
export function siteModuleEnabled(text) {
  try {
    const doc = parseModuleYaml(String(text || ''));
    const entries = Array.isArray(doc?.modules)
      ? doc.modules
      : isObj(doc?.modules?.site)
        ? [{ ...doc.modules.site, name: 'site' }]
        : [];
    return entries.some((m) => m?.name === 'site' && m.enabled === true && m.state !== 'uninstall');
  } catch {
    return false;
  }
}

/** Books supports the list and named-map module file forms, like site. */
export function booksModuleEnabled(text) {
  try {
    const doc = parseModuleYaml(String(text || ''));
    const entries = Array.isArray(doc?.modules)
      ? doc.modules
      : ['akaunting', 'books']
          .filter((name) => isObj(doc?.modules?.[name]))
          .map((name) => ({ ...doc.modules[name], name }));
    return entries.some(
      (m) =>
        ['akaunting', 'books'].includes(m?.name) && m.enabled === true && m.state !== 'uninstall',
    );
  } catch {
    return false;
  }
}

/**
 * What this spoke may hand a specialist without a new integration.
 *
 * Data access is the connected document servers: `documents.provider`, MCP servers under
 * `gateway.baseConfigOverrides.mcp.servers` (Tenant D's SharePoint), and the same
 * server list the governed gateway holds for the tenant. Books additionally requires an enabled
 * akaunting/books module and the akaunting server; bank requires mercury. `workspace` is always included.
 *
 * The pack roster is that gateway persona list when it is set. Otherwise the spoke's
 * `gateway.mcpPersonaClients.personas`, otherwise a non-empty peer-send allow list.
 * An empty allow list means every agent of this gateway, not the triad, so it is not a roster.
 * `rosterSource: 'unlisted'` leaves `packSeats` empty; the sidecar still refuses an id that
 * exists in pack defaults. `backplane` also includes non-`main` seats from an enabled
 * `gateway.agents.agentToAgent.allow` list so a narrower governed-gateway or MCP persona client
 * list does not block spawning seats the spoke gateway already permits. `spendCeilingUsd` is
 * budgets.monthlyUsd, or 50 when that is unset.
 *
 * `options.hubText` is hub/values.yaml. `options.slug` selects the tenant entry.
 */
export function readSpokeEntitlement(text, budgets = {}, options = {}) {
  const src = String(text || '');
  const parsed = parseFleet(src);
  const hubDoc = parseFleet(options.hubText || '');
  const fromFile = parsed ? readBudgets(src) : { monthlyUsd: 0, maxPersonas: 0 };
  const monthly = Number(budgets.monthlyUsd) > 0 ? Number(budgets.monthlyUsd) : fromFile.monthlyUsd;
  // Budget reads have a targeted fallback for full fleet YAML that the subset
  // parser cannot read (for example a multiline flow-style persona list).
  // Do not discard the configured persona cap because an unrelated block failed.
  const personasCap =
    Number(budgets.maxPersonas) > 0 ? Number(budgets.maxPersonas) : readBudgets(src).maxPersonas;
  let provider = '';
  const connected = new Set();
  if (parsed) {
    const p = getPath(parsed, 'documents.provider');
    if (typeof p === 'string') provider = p.trim();
    for (const key of mcpServerKeys(parsed)) {
      const doc = documentProviderOfKey(key);
      if (doc) connected.add(doc);
    }
  }
  if (!provider) {
    const block = /^documents:\n((?:[ \t]+.*\n?)*)/m.exec(src);
    const m = block && /^\s+provider:\s*['"]?([a-z]+)['"]?\s*$/m.exec(block[1]);
    if (m) provider = m[1];
  }
  if (provider === 'sharepoint' || provider === 'gdrive') connected.add(provider);
  const tenant = hubTenant(hubDoc, options.slug);
  if (tenant && Array.isArray(tenant.servers)) {
    for (const name of tenant.servers) {
      const doc = documentProviderOfKey(name);
      if (doc) connected.add(doc);
    }
  }
  const tenantManifests = parseTenantMcpServers(src, parsed);
  const allowedHosts = egressHostsFromAllowlist(parsed ? getPath(parsed, 'egress.allowlist') : []);
  const tenantOpts = { allowedHosts };
  const tenantMcpServers = registeredTenantMcpServers(tenantManifests, tenantOpts);
  const tenantMcpUrlByName = {};
  for (const entry of tenantManifests) {
    const checked = validateTenantMcpServer(entry, tenantOpts);
    if (checked.ok && checked.server.url)
      tenantMcpUrlByName[checked.server.name] = checked.server.url;
  }
  const servers = new Set([
    ...(parsed ? mcpServerKeys(parsed) : []),
    ...(Array.isArray(tenant?.servers) ? tenant.servers : []),
    ...tenantMcpServers,
  ]);
  if (servers.has('akaunting') && booksModuleEnabled(options.modulesText)) connected.add('books');
  if (servers.has('mercury')) connected.add('bank');
  if (servers.has('crm')) connected.add('crm');
  if (servers.has('gmail')) {
    connected.add('gmail');
    connected.add('gcal');
  }
  if (servers.has('outlook')) connected.add('outlook');
  if (servers.has('pageforge')) connected.add('pageforge');
  const dataAccess = DATA_ACCESS.filter((d) => d === 'workspace' || connected.has(d));
  let packSeats = null;
  let rosterSource = 'unlisted';
  const fromGateway = idList(tenant?.personas);
  const fromClients = parsed ? idList(getPath(parsed, 'gateway.mcpPersonaClients.personas')) : null;
  const agentToAgentEnabled = parsed
    ? getPath(parsed, 'gateway.agents.agentToAgent.enabled') !== false
    : false;
  const fromAllow =
    parsed && agentToAgentEnabled
      ? idList(getPath(parsed, 'gateway.agents.agentToAgent.allow'))
      : null;
  if (fromGateway) {
    packSeats = fromGateway;
    rosterSource = 'governed-gateway';
  } else if (fromClients) {
    packSeats = fromClients;
    rosterSource = 'mcp-persona-clients';
  } else if (fromAllow) {
    packSeats = fromAllow;
    rosterSource = 'agent-to-agent';
  }
  const seats = packSeats || [];
  const backplane = [...new Set([...seats, ...(fromAllow || [])])].filter((id) => id !== 'main');
  const chartBudget = parsed ? Number(getPath(parsed, 'gateway.agents.bootstrapMaxChars')) : 0;
  const chat = chatChannelsOf(parsed);
  const spendCeilingUsd = monthly > 0 ? monthly : 50;
  return {
    siteModuleEnabled: siteModuleEnabled(options.modulesText),
    packSeats: seats,
    backplane,
    rosterSource,
    dataAccess,
    maxPersonas: personasCap > 0 ? personasCap : 8,
    spendCeilingUsd,
    selfServiceSpendUsd: spendCeilingUsd,
    documentsProvider:
      (['sharepoint', 'gdrive', 'none'].includes(provider) ? provider : '') ||
      (connected.has('sharepoint') ? 'sharepoint' : connected.has('gdrive') ? 'gdrive' : 'none'),
    // biome-ignore lint/complexity/useMathMinMax: ternary is the existing numeric selection
    bootstrapMaxChars: chartBudget > 0 ? chartBudget : 0,
    spokeAdminGroup: spokeAdminGroupOf(hubDoc, options.slug),
    spendEnforcement: SPEND_ENFORCEMENT,
    chatProviders: chat.providers,
    reservedChannels: chat.reserved,
    mcpServers: [...servers].sort(),
    tenantMcpServers,
    tenantMcpUrlByName,
  };
}

function parseTenantMcpServers(text, parsed) {
  try {
    const doc = parseModuleYaml(String(text || ''));
    if (Array.isArray(doc?.tenantMcpServers)) return doc.tenantMcpServers;
  } catch {
    /* Fall through to the subset parser. */
  }
  const fromSubset = parsed ? getPath(parsed, 'tenantMcpServers') : null;
  return Array.isArray(fromSubset) ? fromSubset : [];
}

/**
 * Chat providers this spoke's gateway runs (`gateway.channels.<provider>.enabled: true`) and the channel ids a
 * specialist may never take: the Teams Axle channel (`hubNotices.target`) and every peer named by a base-owned
 * route (`gateway.channels.<provider>.bindings`, `gateway.baseConfigOverrides.bindings`).
 */
export function chatChannelsOf(doc) {
  const providers = [];
  const reserved = [];
  if (!doc) return { providers, reserved };
  for (const provider of CHANNEL_PROVIDERS) {
    const node = getPath(doc, `gateway.channels.${provider}`);
    if (!isObj(node) || node.enabled !== true) continue;
    providers.push(provider);
    const target =
      isObj(node.hubNotices) && typeof node.hubNotices.target === 'string'
        ? node.hubNotices.target.trim()
        : '';
    if (target) reserved.push({ provider, id: target, why: 'the Axle notices channel' });
    if (Array.isArray(node.bindings)) reserved.push(...peersOf(node.bindings, provider));
  }
  const base = getPath(doc, 'gateway.baseConfigOverrides.bindings');
  if (Array.isArray(base)) reserved.push(...peersOf(base, null));
  return { providers, reserved };
}

function peersOf(routes, provider) {
  const out = [];
  for (const r of routes) {
    const m = isObj(r) && isObj(r.match) ? r.match : null;
    const id = m && isObj(m.peer) && typeof m.peer.id === 'string' ? m.peer.id.trim() : '';
    if (!id) continue;
    const p = provider || (typeof m.channel === 'string' ? m.channel : '');
    if (CHANNEL_PROVIDERS.includes(p))
      out.push({
        provider: p,
        id,
        why: `a base route to ${typeof r.agentId === 'string' ? r.agentId : 'another seat'}`,
      });
  }
  return out;
}

export function sameChannel(a, b) {
  if (!a || !b) return false;
  return a.provider === b.provider && String(a.id).toLowerCase() === String(b.id).toLowerCase();
}

/** Normalise `channel`: null clears it. accountId is not an input: the binding is always the spoke's one bot. */
export function cleanChannel(value) {
  if (value === null || value === '') return null;
  if (!isObj(value))
    throw new HttpError(400, 'channel must be {provider, id, kind?, label?} or null');
  const extra = Object.keys(value).filter((k) => !['provider', 'id', 'kind', 'label'].includes(k));
  if (extra.length) {
    throw new HttpError(
      400,
      `channel sets ${extra.join(', ')}: a specialist channel is always under the spoke's one bot (same account as main)`,
    );
  }
  const provider = String(value.provider || '').trim();
  if (!CHANNEL_PROVIDERS.includes(provider))
    throw new HttpError(400, `channel.provider must be one of ${CHANNEL_PROVIDERS.join(', ')}`);
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const re = provider === 'msteams' ? MSTEAMS_CONVERSATION_RE : MATTERMOST_CHANNEL_RE;
  if (!re.test(id)) {
    throw new HttpError(
      400,
      provider === 'msteams'
        ? 'channel.id must be a Teams conversation id (19:...@thread.tacv2), not a link or a reply id'
        : 'channel.id must be a Mattermost channel id (26 characters), not a name or a link',
    );
  }
  const kind = value.kind == null || value.kind === '' ? 'channel' : String(value.kind);
  if (!CHANNEL_KINDS.includes(kind))
    throw new HttpError(
      400,
      `channel.kind must be ${CHANNEL_KINDS.join(' or ')}; a direct message is not a specialist channel`,
    );
  const out = { provider, id, kind };
  if (value.label != null && value.label !== '')
    out.label = cleanString(String(value.label), 'channel.label', CHANNEL_LABEL_MAX);
  return out;
}

function cleanString(value, label, max) {
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be a string`);
  const text = value.trim();
  if (!text || text.length > max) throw new HttpError(400, `${label} must be 1-${max} characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))
    throw new HttpError(400, `${label} must be plain text`);
  return text;
}

function cleanIdentity(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') return { name: cleanString(value, 'identity', 80) };
  if (!isObj(value)) throw new HttpError(400, 'identity must be a string or {name, theme, emoji}');
  const out = {};
  for (const k of ['name', 'theme', 'emoji']) {
    if (value[k] == null || value[k] === '') continue;
    out[k] = cleanString(String(value[k]), `identity.${k}`, 80);
  }
  if (!out.name) throw new HttpError(400, 'identity.name is required when identity is an object');
  return out;
}

/**
 * Normalise a create or update body. Update passes `previous` so omitted fields keep the live spec.
 * `knownSpecialists` is the other active ids this seat may name in canSpawn.
 */
export function normalizeSpecialist(body, { previous = null, knownSpecialists = [] } = {}) {
  const src = isObj(body) ? body : {};
  const id = previous?.id || String(src.id || '').trim();
  if (!SPECIALIST_ID_RE.test(id)) throw new HttpError(400, 'id must be a lower-case slug');
  if (RESERVED_IDS.includes(id)) throw new HttpError(400, `${id} is a platform seat`);
  const base = previous || {};
  const name = src.name != null ? cleanString(src.name, 'name', NAME_MAX) : base.name;
  if (!name) throw new HttpError(400, 'name is required');
  const description =
    src.description != null
      ? cleanString(src.description, 'description', DESCRIPTION_MAX)
      : base.description;
  if (!description) throw new HttpError(400, 'description is required');
  assertRoutingDescription(description);
  const delegate =
    src.delegate != null ? cleanString(src.delegate, 'delegate', DELEGATE_MAX) : base.delegate;
  if (!delegate) throw new HttpError(400, 'delegate is required');
  const requestedBy =
    src.requestedBy != null
      ? cleanString(src.requestedBy, 'requestedBy', REQUESTED_BY_MAX)
      : base.requestedBy;
  if (!requestedBy) throw new HttpError(400, 'requestedBy is required');
  let instructions = base.instructions;
  if (src.instructions != null) {
    instructions = cleanString(src.instructions, 'instructions', INSTRUCTIONS_MAX);
    if (instructions.length < INSTRUCTIONS_MIN)
      throw new HttpError(400, `instructions must be at least ${INSTRUCTIONS_MIN} characters`);
  }
  if (!instructions) throw new HttpError(400, 'instructions are required');
  const identity = src.identity !== undefined ? cleanIdentity(src.identity) : base.identity || null;
  let skills = base.skills || [];
  if (src.skills != null) {
    if (
      !Array.isArray(src.skills) ||
      src.skills.length > SKILLS_MAX ||
      !src.skills.every((s) => typeof s === 'string' && SKILL_RE.test(s))
    ) {
      throw new HttpError(400, `skills must be up to ${SKILLS_MAX} pack skill names`);
    }
    skills = [...new Set(src.skills)];
  }
  let dataAccess = base.dataAccess || ['workspace'];
  if (src.dataAccess != null) {
    if (
      !Array.isArray(src.dataAccess) ||
      !src.dataAccess.length ||
      !src.dataAccess.every((d) => DATA_ACCESS.includes(d))
    ) {
      throw new HttpError(400, `dataAccess must list one or more of ${DATA_ACCESS.join(', ')}`);
    }
    dataAccess = [...new Set(src.dataAccess)];
    if (!dataAccess.includes('workspace')) dataAccess.unshift('workspace');
  }
  if (Object.hasOwn(src, 'booksDeletes') && typeof src.booksDeletes !== 'boolean')
    throw new HttpError(400, 'booksDeletes must be a boolean');
  const booksDeletes = src.booksDeletes ?? base.booksDeletes ?? true;
  if (Object.hasOwn(src, 'gmailDraftDeletes') && typeof src.gmailDraftDeletes !== 'boolean')
    throw new HttpError(400, 'gmailDraftDeletes must be a boolean');
  const gmailDraftDeletes = src.gmailDraftDeletes ?? base.gmailDraftDeletes ?? false;
  if (
    Object.hasOwn(src, 'dependencyStewardReads') &&
    typeof src.dependencyStewardReads !== 'boolean'
  )
    throw new HttpError(400, 'dependencyStewardReads must be a boolean');
  const dependencyStewardReads = src.dependencyStewardReads ?? base.dependencyStewardReads ?? false;
  let exclusiveDomains = Array.isArray(base.exclusiveDomains) ? [...base.exclusiveDomains] : [];
  if (Object.hasOwn(src, 'exclusiveDomains')) {
    if (
      !Array.isArray(src.exclusiveDomains) ||
      !src.exclusiveDomains.every((d) => typeof d === 'string' && DATA_ACCESS.includes(d))
    ) {
      throw new HttpError(400, `exclusiveDomains must be a list of ${DATA_ACCESS.join(', ')}`);
    }
    exclusiveDomains = [...new Set(src.exclusiveDomains)].sort();
  }
  for (const d of exclusiveDomains) {
    if (DATA_DOMAINS[d]?.exclusivity === 'none') {
      throw new HttpError(400, `${d} does not support exclusive ownership`);
    }
    if (!dataAccess.includes(d)) {
      throw new HttpError(400, `exclusiveDomains entry ${d} must be included in dataAccess`);
    }
  }
  let modelTier = laneOf(base.modelTier) || 'plan';
  if (src.modelTier != null) {
    const lane = laneOf(src.modelTier);
    if (!lane)
      throw new HttpError(400, `modelTier must be a model-matrix lane: ${MODEL_LANES.join(', ')}`);
    modelTier = lane;
  }
  let spendCapUsd = base.spendCapUsd ?? DEFAULT_SPEND_CAP_USD;
  if (src.spendCapUsd != null) {
    const n = Number(src.spendCapUsd);
    if (!Number.isFinite(n) || n <= 0 || n > HARD_SPEND_CAP_USD)
      throw new HttpError(400, `spendCapUsd must be between 1 and ${HARD_SPEND_CAP_USD}`);
    spendCapUsd = Math.round(n * 100) / 100;
  }
  let canSpawn = base.canSpawn || [];
  if (src.canSpawn != null) {
    if (
      !Array.isArray(src.canSpawn) ||
      !src.canSpawn.every((s) => typeof s === 'string' && SPECIALIST_ID_RE.test(s))
    ) {
      throw new HttpError(400, 'canSpawn must be a list of seat ids');
    }
    canSpawn = [...new Set(src.canSpawn)];
    if (canSpawn.includes(id) || canSpawn.includes('main'))
      throw new HttpError(400, 'canSpawn cannot name the specialist or main');
  }
  let extraTools = base.extraTools || [];
  if (src.extraTools != null) {
    if (
      !Array.isArray(src.extraTools) ||
      src.extraTools.length > 20 ||
      !src.extraTools.every((t) => typeof t === 'string' && TOOL_RE.test(t))
    ) {
      throw new HttpError(400, 'extraTools must be server/tool or server/* strings');
    }
    extraTools = [...new Set(src.extraTools)];
  }
  let crons = base.crons || [];
  if (src.crons != null) crons = cleanCrons(src.crons, id);
  let channel = base.channel || null;
  let channelRequestedBy = base.channelRequestedBy || null;
  if (src.channel !== undefined) {
    channel = cleanChannel(src.channel);
    if (!channel) channelRequestedBy = null;
    else if (!sameChannel(channel, base.channel)) {
      // A new or moved binding is requested only on an explicit user ask, recorded in the audit.
      if (src.channelRequestedBy == null || src.channelRequestedBy === '') {
        throw new HttpError(
          400,
          'channelRequestedBy is required: bind a channel only when the user asked for it, in their words',
        );
      }
      channelRequestedBy = cleanString(
        src.channelRequestedBy,
        'channelRequestedBy',
        REQUESTED_BY_MAX,
      );
    }
  }
  let plankaSeat = base.plankaSeat || null;
  let plankaSeatRequestedBy = base.plankaSeatRequestedBy || null;
  if (src.plankaSeat !== undefined) {
    plankaSeat = cleanPlankaSeat(src.plankaSeat, HttpError);
    if (plankaSeat && seatSlotReserved(id))
      throw new HttpError(
        400,
        `${id} cannot hold a seat Planka identity: its key slot is reserved`,
      );
    if (!plankaSeat) plankaSeatRequestedBy = null;
    else if (seatWidens(plankaSeat, base.plankaSeat || null)) {
      // Board write identity is asked for explicitly, in the user's words, and always waits for a human.
      if (src.plankaSeatRequestedBy == null || src.plankaSeatRequestedBy === '') {
        throw new HttpError(
          400,
          'plankaSeatRequestedBy is required: ask for a seat Planka identity only when the user asked for it, in their words',
        );
      }
      plankaSeatRequestedBy = cleanString(
        src.plankaSeatRequestedBy,
        'plankaSeatRequestedBy',
        REQUESTED_BY_MAX,
      );
    }
  } else if (src.plankaSeatRequestedBy !== undefined) {
    throw new HttpError(400, 'plankaSeatRequestedBy is only accepted with plankaSeat');
  }
  void knownSpecialists;
  // Template binding (specialist-templates.js) is resolved by the service against the pack
  // catalog, never from this body. Omitted keeps the previous binding; legacy rows have none.
  return {
    ...(base.template ? { template: base.template } : {}),
    id,
    name,
    description,
    delegate,
    requestedBy,
    instructions,
    identity,
    skills,
    dataAccess,
    booksDeletes,
    gmailDraftDeletes,
    dependencyStewardReads,
    exclusiveDomains,
    modelTier,
    modelTail: CODING_TAIL,
    laneModel:
      modelTier === 'review' ? REVIEW_LANE_MODEL : modelTier === 'max' ? MAX_TIER_MODEL : null,
    spendCapUsd,
    spendEnforcement: SPEND_ENFORCEMENT,
    canSpawn,
    extraTools,
    crons,
    channel,
    channelRequestedBy,
    plankaSeat,
    plankaSeatRequestedBy,
  };
}

/** Description is what main sees from agents_list, so it has to say what to send and what not to. */
function assertRoutingDescription(text) {
  const low = text.toLowerCase();
  if (!low.includes('send') || !low.includes('do not')) {
    throw new HttpError(
      400,
      'description must be a routing rule: what to send, and what not to send (include "send" and "do not")',
    );
  }
}

const CRON_NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;
const EVERY_RE = /^([1-9][0-9]*)(m|h|d)$/;
const CRON_FIELD_RE = /^[0-9*/,-]+$/;
export const CRON_SIDE_EFFECT_CLASSES = Object.freeze(['read', 'internal_write', 'send', 'delete']);
const CRON_APPROVER_MAX = 120;
const CRON_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-](\d{2}):(\d{2}))$/;

function isValidCronIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const m = CRON_ISO_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[7] !== 'Z') {
    const offH = Number(m[8]);
    const offM = Number(m[9]);
    if (offH > 23 || offM > 59) return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function cleanCrons(value, id) {
  if (!Array.isArray(value) || value.length > CRONS_MAX)
    throw new HttpError(400, `crons must be a list of at most ${CRONS_MAX} jobs`);
  const names = new Set();
  return value.map((raw) => {
    if (!isObj(raw)) throw new HttpError(400, 'each cron must be an object');
    const name = cleanString(raw.name, 'cron.name', 40);
    if (!CRON_NAME_RE.test(name)) throw new HttpError(400, 'cron.name must be a lower-case slug');
    if (names.has(name)) throw new HttpError(400, `cron ${name} is listed twice`);
    names.add(name);
    const message = cleanString(raw.message, 'cron.message', 2000);
    if (message.length < INSTRUCTIONS_MIN)
      throw new HttpError(400, 'cron.message must be at least 20 characters');
    const hasCron = raw.cron != null && raw.cron !== '';
    const hasEvery = raw.every != null && raw.every !== '';
    if (hasCron === hasEvery) throw new HttpError(400, 'each cron sets cron or every, not both');
    let cron = null;
    let every = null;
    if (hasCron) {
      cron = cleanString(String(raw.cron), 'cron.cron', 80);
      const fields = cron.split(/\s+/);
      if (fields.length !== 5 || !fields.every((f) => CRON_FIELD_RE.test(f)))
        throw new HttpError(400, 'cron.cron must be a five-field expression');
    } else {
      every = cleanString(String(raw.every), 'cron.every', 8);
      if (!EVERY_RE.test(every))
        throw new HttpError(400, 'cron.every must look like 15m, 6h or 1d');
    }
    let timeoutSeconds = 300;
    if (raw.timeoutSeconds != null) {
      const n = Number(raw.timeoutSeconds);
      if (!Number.isInteger(n) || n < 30 || n > 1800)
        throw new HttpError(400, 'cron.timeoutSeconds must be an integer from 30 to 1800');
      timeoutSeconds = n;
    }
    const tz = raw.tz != null && raw.tz !== '' ? cleanString(String(raw.tz), 'cron.tz', 40) : 'UTC';
    if (!/^[A-Za-z0-9_/+-]+$/.test(tz)) throw new HttpError(400, 'cron.tz must be a timezone name');
    let sideEffectClass;
    if (raw.sideEffectClass !== undefined && raw.sideEffectClass !== null) {
      if (
        typeof raw.sideEffectClass !== 'string' ||
        !CRON_SIDE_EFFECT_CLASSES.includes(raw.sideEffectClass)
      ) {
        throw new HttpError(
          400,
          `cron.sideEffectClass must be one of ${CRON_SIDE_EFFECT_CLASSES.join(', ')}`,
        );
      }
      sideEffectClass = raw.sideEffectClass;
    }
    const requiresApproval = sideEffectClass === 'send' || sideEffectClass === 'delete';
    let approver;
    if (raw.approver !== undefined && raw.approver !== null) {
      approver = cleanString(raw.approver, 'cron.approver', CRON_APPROVER_MAX);
    } else if (requiresApproval) {
      throw new HttpError(
        400,
        `cron.approver is required when cron.sideEffectClass is ${sideEffectClass}`,
      );
    }
    let cap;
    if (raw.cap !== undefined && raw.cap !== null) {
      if (typeof raw.cap !== 'number' || !Number.isSafeInteger(raw.cap) || raw.cap < 1) {
        throw new HttpError(400, 'cron.cap must be a positive integer');
      }
      cap = raw.cap;
    } else if (requiresApproval) {
      throw new HttpError(
        400,
        `cron.cap is required when cron.sideEffectClass is ${sideEffectClass}`,
      );
    }
    let expiresAt;
    if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
      if (typeof raw.expiresAt !== 'string' || !isValidCronIsoTimestamp(raw.expiresAt.trim())) {
        throw new HttpError(400, 'cron.expiresAt must be a valid ISO-8601 timestamp');
      }
      expiresAt = raw.expiresAt.trim();
    } else if (requiresApproval) {
      throw new HttpError(
        400,
        `cron.expiresAt is required when cron.sideEffectClass is ${sideEffectClass}`,
      );
    }
    return {
      name,
      agent: id,
      declarationKey: `axle.specialist.${id}.${name}`,
      ...(cron ? { cron } : { every }),
      tz,
      message,
      timeoutSeconds,
      deliver: false,
      necessity: 'ops',
      description: `Standing job for ${id}`,
      ...(sideEffectClass ? { sideEffectClass } : {}),
      ...(approver ? { approver } : {}),
      ...(cap !== undefined ? { cap } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  });
}

export function laneOf(tier) {
  if (tier === 'subscription') return 'plan';
  if (MODEL_LANES.includes(tier)) return tier;
  return '';
}

/** Seat and spawn model for a lane. Plan stays on the tail; the sidecar leads it with the signed-in subscription chain. `max` is the LiteLLM alias and takes no subscription rung. */
export function laneModel(spec) {
  const lane = laneOf(spec?.modelTier);
  if (lane === 'review') return spec.laneModel || REVIEW_LANE_MODEL;
  if (lane === 'max') return spec.laneModel || MAX_TIER_MODEL;
  return spec?.modelTail || CODING_TAIL;
}

/** Signature a bound seat ends every channel reply with: replies come from the same bot as main. */
export function replySignature(spec) {
  return `— ${spec.identity?.name || spec.name}`;
}

export function channelPlace(channel) {
  if (!channel) return '';
  const where = channel.provider === 'msteams' ? 'Teams' : 'Mattermost';
  return channel.label
    ? `${where} ${channel.label}`
    : `one ${where} ${channel.kind === 'group' ? 'group chat' : 'channel'}`;
}

/**
 * Shared-language layers when the pack has not shipped agent-packs persona layers yet. A seat without a channel
 * is backplane only. A bound seat answers in its one channel and signs; it is still backplane everywhere else.
 * Keep the wording identical to services/sidecar/src/specialists.js.
 */
export function platformSoulLayers(spec = null) {
  const lead = spec?.channel
    ? `You are a specialist on this spoke. People reach you directly in ${channelPlace(spec.channel)}, routed to you under the spoke's one bot. Everywhere else people talk to main. Replies there come from the same bot as main, so end every reply in that channel with "${replySignature(spec)}". You do not post in any other channel. You act with your own data access only: you do not have the delegated Microsoft Graph identity of the person writing to you.`
    : 'You are a specialist on this spoke. People talk to main. You do not post in chat channels.';
  return [
    lead,
    'Do the work you were delegated. Leave the result where main can read it. Do not invent tools or data access.',
    'Results that belong on a board go on the card.',
  ];
}

export function renderSoul(spec, layers = null) {
  const parts = Array.isArray(layers) && layers.length ? layers : platformSoulLayers(spec);
  return `# SOUL\n\n${parts.join('\n\n')}\n\nSpecialty: ${spec.name}. ${spec.delegate}\n`;
}

export function renderIdentity(spec) {
  const id = spec.identity || { name: spec.name };
  const lines = ['# IDENTITY', '', `- Name: ${id.name}`, `- agentId: \`${spec.id}\``];
  if (id.theme) lines.push(`- Theme: ${id.theme}`);
  if (id.emoji) lines.push(`- Emoji: ${id.emoji}`);
  if (spec.channel)
    lines.push(`- In your bound channel, end every reply with ${replySignature(spec)}`);
  lines.push('');
  return lines.join('\n');
}

export function renderMemory(spec) {
  return `# MEMORY\n\nNo notes yet. Record durable facts about ${spec.name}'s work here.\n`;
}

export function bootstrapBudget(entitlement) {
  const chart =
    Number(entitlement?.bootstrapMaxChars) > 0
      ? Number(entitlement.bootstrapMaxChars)
      : OPENCLAW_BOOTSTRAP_DEFAULT;
  return Math.min(PACK_SEAT_BOOTSTRAP, chart);
}

/** Instructions plus SOUL, IDENTITY and the MEMORY seed, which OpenClaw injects together. */
export function renderedBootstrap(spec, layers = null) {
  return {
    agents: `${spec.instructions.trim()}\n`,
    soul: renderSoul(spec, layers),
    identity: renderIdentity(spec),
    memory: renderMemory(spec),
  };
}

export function assertBootstrapBudget(spec, entitlement, layers = null) {
  const files = renderedBootstrap(spec, layers);
  const total = Object.values(files).reduce((n, text) => n + text.length, 0);
  const budget = bootstrapBudget(entitlement);
  if (total > budget) {
    throw new HttpError(
      400,
      `instructions, SOUL, IDENTITY and MEMORY are ${total} characters, over the bootstrap budget ${budget}`,
    );
  }
  return { files, total, budget };
}

function serverReadTools(server) {
  const out = new Set();
  for (const def of Object.values(DATA_DOMAINS)) {
    if (def.server === server) {
      for (const tool of def.readTools) out.add(tool);
    }
  }
  return out;
}

/**
 * apply: main may do it now. spoke-admin: store a proposal. conflict: HTTP 409 exclusive-domain
 * ownership collision with another active specialist. refuse: HTTP 400 hard error (not even an
 * admin of this spoke can invent the integration or exceed maxPersonas).
 */
export function classifySpecialist(
  spec,
  entitlement,
  {
    activeOtherIds = [],
    updating = false,
    liveChannel = null,
    otherChannels = [],
    liveSeat = null,
    otherSeatIds = [],
    liveGmailDraftDeletes = false,
    liveDependencyStewardReads = false,
    otherClaims = [],
  } = {},
) {
  const hard = [];
  const conflicts = [];
  const approval = [];
  if (!entitlement) hard.push('spoke entitlement is not loaded');
  else {
    if (entitlement.packSeats.includes(spec.id)) hard.push(`${spec.id} is already a pack seat`);
    for (const d of spec.dataAccess) {
      if (!entitlement.dataAccess.includes(d)) hard.push(`${d} is not connected on this spoke`);
    }
    if (Array.isArray(entitlement.mcpServers)) {
      for (const entry of spec.extraTools || []) {
        const server = String(entry).split('/')[0];
        const perSeat = entitlement.mcpServers.some((name) => server === `${name}-${spec.id}`);
        const documentSeat =
          (server === `sharepoint-${spec.id}` && entitlement.dataAccess.includes('sharepoint')) ||
          (server === `gdrive-${spec.id}` && entitlement.dataAccess.includes('gdrive'));
        if (!perSeat && !documentSeat && !entitlement.mcpServers.includes(server)) {
          hard.push(`extraTools ${entry} names a server this spoke does not have`);
        }
      }
    }
    if (spec.gmailDraftDeletes === true && !spec.dataAccess.includes('gmail')) {
      hard.push('gmailDraftDeletes requires gmail in dataAccess');
    }
    if (spec.dependencyStewardReads === true && spec.id !== DEPENDENCY_STEWARD_ID) {
      hard.push(`dependencyStewardReads is only supported for ${DEPENDENCY_STEWARD_ID}`);
    }
    const claims = spec.exclusiveDomains || [];
    for (const d of claims) {
      const owner = otherClaims.find((c) => c.domain === d);
      if (owner) {
        conflicts.push(`domain ${d} is already exclusively claimed by specialist ${owner.id}`);
      }
    }
    for (const d of spec.dataAccess || []) {
      if (claims.includes(d)) continue;
      const owner = otherClaims.find((c) => c.domain === d);
      if (!owner) continue;
      if (owner.exclusivity === 'exclusive-all') {
        conflicts.push(
          `domain ${d} is exclusively claimed (exclusive-all) by specialist ${owner.id}`,
        );
      } else if (
        owner.exclusivity === 'exclusive-write' &&
        DATA_DOMAINS[d]?.projectWriteByDefault
      ) {
        conflicts.push(`domain ${d} write access is exclusively claimed by specialist ${owner.id}`);
      }
    }
    for (const entry of spec.extraTools || []) {
      const [server, tool] = entry.split('/');
      for (const owner of otherClaims) {
        if (!owner.server) continue;
        if (server !== owner.server && !server.startsWith(`${owner.server}-`)) continue;
        if (owner.exclusivity === 'exclusive-all') {
          conflicts.push(
            `extraTools ${entry} conflicts with exclusive-all claim on ${owner.domain} by specialist ${owner.id}`,
          );
        } else if (owner.exclusivity === 'exclusive-write') {
          const allowedReads = serverReadTools(owner.server);
          if (tool === '*' || !allowedReads.has(tool)) {
            conflicts.push(
              `extraTools ${entry} conflicts with exclusive-write claim on ${owner.domain} by specialist ${owner.id}`,
            );
          }
        }
      }
    }
    for (const id of spec.canSpawn) {
      const ok = entitlement.backplane.includes(id) || activeOtherIds.includes(id);
      if (!ok) hard.push(`canSpawn ${id} is not a seat on this spoke`);
    }
    const occupied = entitlement.packSeats.length + activeOtherIds.length + (updating ? 0 : 1);
    if (occupied > entitlement.maxPersonas)
      hard.push(`maxPersonas ${entitlement.maxPersonas} would be ${occupied}`);
    // Configure-time sanity only. A later meter warns and audits; it does not halt the seat.
    if (spec.spendCapUsd > entitlement.selfServiceSpendUsd) {
      if (
        spec.spendCapUsd > Math.max(entitlement.spendCeilingUsd, entitlement.selfServiceSpendUsd)
      ) {
        hard.push(
          `spendCapUsd ${spec.spendCapUsd} is above the spoke monthly budget ${entitlement.spendCeilingUsd}`,
        );
      } else
        approval.push(
          `spend cap ${spec.spendCapUsd} is above the self-service ceiling ${entitlement.selfServiceSpendUsd}`,
        );
    }
    if (spec.channel) {
      const ch = spec.channel;
      const providers = entitlement.chatProviders || [];
      if (!providers.includes(ch.provider)) {
        hard.push(
          providers.length
            ? `channel provider ${ch.provider} is not this spoke's chat (${providers.join(', ')})`
            : 'this spoke has no chat channel on its gateway',
        );
      }
      const reserved = (entitlement.reservedChannels || []).find((r) => sameChannel(r, ch));
      if (reserved) hard.push(`channel ${ch.id} is ${reserved.why}`);
      const taken = otherChannels.find((o) => sameChannel(o.channel, ch));
      if (taken) hard.push(`channel ${ch.id} is already bound to specialist ${taken.id}`);
      if (!sameChannel(ch, liveChannel)) {
        approval.push(
          entitlement.spokeAdminGroup === true
            ? 'a chat channel binding needs the spoke admin'
            : 'a chat channel binding needs a hub admin because this spoke has no spoke-admins group',
        );
      }
    }
    if (spec.plankaSeat) {
      if (entitlement.plankaSeats !== true)
        hard.push('per-seat Planka identity is not enabled for this spoke');
      const clash = otherSeatIds.find(
        (other) => other !== spec.id && envKey(other) === envKey(spec.id),
      );
      if (clash)
        hard.push(`a Planka seat for ${spec.id} would share the key slot of specialist ${clash}`);
      if (seatWidens(spec.plankaSeat, liveSeat)) {
        approval.push(
          entitlement.spokeAdminGroup === true
            ? 'a seat Planka identity (board editor on the named boards) needs the spoke admin'
            : 'a seat Planka identity (board editor on the named boards) needs a hub admin because this spoke has no spoke-admins group',
        );
      }
    }
    if (spec.gmailDraftDeletes === true && !liveGmailDraftDeletes) {
      approval.push(
        entitlement.spokeAdminGroup === true
          ? 'enabling gmail_delete_draft needs the spoke admin'
          : 'enabling gmail_delete_draft needs a hub admin because this spoke has no spoke-admins group',
      );
    }
    if (spec.dependencyStewardReads === true && !liveDependencyStewardReads) {
      approval.push(
        entitlement.spokeAdminGroup === true
          ? 'enabling dependency-steward read-only repository, RAG, and scoped Planka tools needs the spoke admin'
          : 'enabling dependency-steward read-only repository, RAG, and scoped Planka tools needs a hub admin because this spoke has no spoke-admins group',
      );
    }
    if (spec.extraTools.length)
      approval.push(
        entitlement.spokeAdminGroup === true
          ? 'extra tool grants need the spoke admin'
          : 'extra tool grants need a hub admin because this spoke has no spoke-admins group',
      );
  }
  if (hard.length) return { decision: 'refuse', reasons: hard };
  if (conflicts.length) return { decision: 'conflict', reasons: conflicts };
  if (approval.length) return { decision: 'spoke-admin', reasons: approval };
  return { decision: 'apply', reasons: [] };
}

/**
 * Tool allow list projected onto the seat. Document clients use OpenClaw `server__*` names.
 * `plankaSeat: true` (the seat's own Planka user is active) adds its own client's SEAT_READ_TOOLS + SEAT_WRITE_TOOLS.
 * Keep byte-identical to services/sidecar/src/specialists.js toolsFor.
 */
export function toolsFor(spec, { plankaSeat = false, firecrawl = false } = {}) {
  const allow = new Set(['read', ...MEMORY_TOOLS, ...PLANKA_READ_TOOLS, ...HANDOFF_TOOLS]);
  if (firecrawl) for (const tool of FIRECRAWL_TOOLS) allow.add(tool);
  const access = spec.dataAccess || [];
  if (access.includes('workspace')) allow.add('write');
  if ((spec.canSpawn || []).length) for (const tool of SESSION_TOOLS) allow.add(tool);

  const booksDeletesDisabled = access.includes('books') && spec.booksDeletes === false;
  const gmailDraftDeletesEnabled = access.includes('gmail') && spec.gmailDraftDeletes === true;
  const hasOutlook = access.includes('outlook');
  const hasCrm = access.includes('crm');
  const ownedServers = new Set(access.map((d) => DATA_DOMAINS[d]?.server).filter(Boolean));

  for (const d of access) {
    const def = DATA_DOMAINS[d];
    if (!def?.server) continue;
    if (def.wildcard) {
      allow.add(`${def.server}-${spec.id}__*`);
      allow.add(`${def.server}-${spec.id}/*`);
      continue;
    }
    for (const tool of def.readTools) allow.add(`${def.server}-${spec.id}__${tool}`);
    if (def.projectWriteByDefault) {
      for (const tool of def.writeTools) allow.add(`${def.server}-${spec.id}__${tool}`);
    }
    if (d === 'books' && !booksDeletesDisabled) {
      for (const tool of def.deleteTools) allow.add(`${def.server}-${spec.id}__${tool}`);
    }
    if (d === 'gmail' && gmailDraftDeletesEnabled) {
      for (const tool of def.deleteTools) allow.add(`${def.server}-${spec.id}__${tool}`);
    }
  }

  for (const t of spec.extraTools || []) {
    const [server, tool] = t.split('/');
    // A broad shared-server grant would bypass per-seat delete exclusions or ADR-020 denials.
    if (
      booksDeletesDisabled &&
      (tool?.startsWith('akaunting_delete_') ||
        (tool === '*' && (server === 'akaunting' || server.startsWith('akaunting-'))))
    )
      continue;
    if (
      !gmailDraftDeletesEnabled &&
      (tool === 'gmail_delete_draft' ||
        (tool === '*' && (server === 'gmail' || server.startsWith('gmail-'))))
    )
      continue;
    if (
      hasOutlook &&
      (DATA_DOMAINS.outlook.deniedTools.includes(tool) ||
        (tool === '*' && (server === 'outlook' || server.startsWith('outlook-'))))
    )
      continue;
    if (
      hasCrm &&
      (DATA_DOMAINS.crm.deleteTools.includes(tool) ||
        (tool === '*' && (server === 'crm' || server.startsWith('crm-'))))
    )
      continue;
    allow.add(server && tool && ownedServers.has(server) ? `${server}-${spec.id}__${tool}` : t);
  }
  if ((spec.skills || []).includes(BOOKS_MODULE_SKILL)) {
    for (const tool of BOOKS_MODULE_TOOLS) allow.add(tool);
  }
  if ((spec.skills || []).includes(CRM_MODULE_SKILL)) {
    for (const tool of CRM_MODULE_TOOLS) allow.add(tool);
  }
  if ((spec.skills || []).includes(WEBSITE_MODULE_SKILL)) {
    for (const tool of WEBSITE_MODULE_TOOLS) allow.add(tool);
  }
  if ((spec.skills || []).includes(PAGEFORGE_MODULE_SKILL)) {
    for (const tool of PAGEFORGE_MODULE_TOOLS) allow.add(tool);
  }
  if (plankaSeat && spec.plankaSeat) {
    for (const tool of [...SEAT_READ_TOOLS, ...SEAT_WRITE_TOOLS])
      allow.add(`planka-${spec.id}__${tool}`);
  }
  if (spec?.id === DEPENDENCY_STEWARD_ID && spec.dependencyStewardReads === true) {
    for (const tool of [...DEPENDENCY_STEWARD_REPO_READ_TOOLS, ...DEPENDENCY_STEWARD_RAG_TOOLS])
      allow.add(tool);
    if (plankaSeat && spec.plankaSeat) {
      for (const tool of DEPENDENCY_STEWARD_PLANKA_READ_TOOLS)
        allow.add(`planka-${spec.id}__${tool}`);
    }
  }
  return [...allow].sort();
}

function domainDeniesFor(spec) {
  const deny = [...BACKPLANE_DENY];
  for (const d of spec.dataAccess || []) {
    const def = DATA_DOMAINS[d];
    if (!def?.server || !def.deniedTools.length) continue;
    for (const tool of def.deniedTools) {
      deny.push(`${def.server}__${tool}`);
      deny.push(`${def.server}-${spec.id}__${tool}`);
    }
  }
  return deny;
}

function isPageforgeSeat(spec) {
  return (
    spec?.id === 'pageforge' ||
    (spec?.dataAccess || []).includes('pageforge') ||
    (spec?.skills || []).includes(PAGEFORGE_MODULE_SKILL)
  );
}

/** Overlay agents.local.json5 entry for one active specialist. */
export function projectEntry(spec, { plankaSeat = false, firecrawl = false } = {}) {
  const model = laneModel(spec);
  const entry = {
    name: spec.name,
    description: spec.description,
    skills: (spec.skills || []).slice(),
    tools: {
      allow: toolsFor(spec, { plankaSeat, firecrawl }),
      deny: domainDeniesFor(spec),
      ...(isPageforgeSeat(spec) ? { codeMode: false } : {}),
      fs: { workspaceOnly: true },
    },
    model,
    subagents: { allowAgents: (spec.canSpawn || []).slice(), model },
  };
  if (spec.identity) entry.identity = spec.identity;
  return entry;
}

/** Index the sidecar and the boot script share. Instructions stay in the database and the workspace. */
export function projectIndex(rows) {
  const specialists = {};
  for (const row of rows) {
    if (!row?.spec?.id) continue;
    specialists[row.spec.id] = {
      status: row.status,
      modelTier: row.spec.modelTier,
      modelTail: row.spec.modelTail || CODING_TAIL,
      laneModel: row.spec.laneModel || null,
    };
  }
  return { version: 1, specialists };
}

function claimedDomainsOf(row) {
  if (row?.status !== 'active') return [];
  const out = [];
  for (const domain of row.spec?.exclusiveDomains || []) {
    const def = DATA_DOMAINS[domain];
    if (!def?.server || def.exclusivity === 'none') continue;
    out.push({
      domain,
      server: def.server,
      exclusivity: def.exclusivity,
      ...(domain === 'gmail' ? { draftDeletes: row.spec?.gmailDraftDeletes === true } : {}),
    });
  }
  return out;
}

/**
 * Registry row as callers see it. `ctx` ({catalog, entitlement}) adds the template drift (U11);
 * `seatEnabled` false masks an active Planka seat as `disabled` (D13), so its client is not projected.
 */
function present(row, { seatEnabled = true, ctx = null, now = Date.now() } = {}) {
  if (!row) return null;
  const drift = ctx
    ? {
        templateDrift: computeTemplateDrift(row.spec, ctx.catalog, ctx.entitlement),
        ...(row.proposal
          ? {
              proposalTemplateDrift: computeTemplateDrift(
                row.proposal,
                ctx.catalog,
                ctx.entitlement,
              ),
            }
          : {}),
      }
    : {};
  return {
    id: row.id,
    slug: row.slug,
    status: row.status,
    spec: row.spec,
    proposal: row.proposal,
    claimedDomains: claimedDomainsOf(row),
    spendCapUsd: row.spendCapUsd,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    retiredAt: row.retiredAt,
    lastActivityAt: row.lastActivityAt || null,
    channelState: row.channelState || null,
    plankaSeat: presentSeat(row.plankaSeat, { enabled: seatEnabled }),
    idle: idleOf(row, now),
    spendEnforcement: SPEND_ENFORCEMENT,
    ...drift,
  };
}

function idleOf(row, now = Date.now()) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!row || row.status !== 'active') return false;
  const at = Date.parse(row.lastActivityAt || row.createdAt || '');
  if (!Number.isFinite(at)) return false;
  return now - at >= IDLE_AFTER_MS;
}

export function approvalSurface(entitlement) {
  const group = entitlement?.spokeAdminGroup === true;
  return {
    page: '/specialists',
    hubPage: '/fleet/<slug>/specialists',
    approver: group ? 'spoke-admin' : 'hub-admin',
    spokeAdminGroup: group,
    relay: group
      ? 'A proposal is waiting. Ask a spoke admin to open Pulse, Specialists, and approve or reject it. Main cannot approve its own extra-tool grant, channel binding or seat Planka identity.'
      : 'This spoke has no spoke-admins group, so nobody in the tenant realm can approve. Tell the user a hub admin opens Pulse, Fleet, this spoke, Specialists, and approves or rejects. Main cannot approve its own extra-tool grant, channel binding or seat Planka identity.',
  };
}

/** Agents reload live. Data-source clients and peer-send allow changes need a gateway restart between turns. */
export function projectionEffect(spec, previous = null) {
  const docs = [...(spec.dataAccess || []), ...(previous?.dataAccess || [])].some((d) =>
    Boolean(DATA_DOMAINS[d]?.server),
  );
  const bindingChanged =
    Boolean(spec.channel || previous?.channel) && !sameChannel(spec.channel, previous?.channel);
  // The seat's own Planka client (planka-<id>) is an MCP client: adding or removing it needs a gateway restart.
  // A board change on a seat that keeps its client only changes Planka memberships.
  const seatNow = Boolean(spec.plankaSeat);
  const seatBefore = Boolean(previous?.plankaSeat);
  const plankaSeatClient =
    seatNow && !seatBefore
      ? 'add'
      : !seatNow && seatBefore
        ? 'remove'
        : seatNow
          ? 'unchanged'
          : 'none';
  const seatClientChanged = plankaSeatClient === 'add' || plankaSeatClient === 'remove';
  return {
    agents: 'reload',
    mcpClient: docs || seatClientChanged ? 'restart' : 'none',
    agentToAgent: 'restart-when-the-floor-allow-list-changes',
    // OpenClaw applies bindings on restart only (runbooks/channels.md section 5).
    channelBinding: bindingChanged ? 'restart' : spec.channel ? 'unchanged' : 'none',
    plankaSeatClient,
    // A new seat writes only after its key reaches mcp-planka: the seat id in mcp.servers.planka.specialistSeats
    // (fleet PR) and the identity active. Until then its client is not projected.
    ...(plankaSeatClient === 'add' ? { plankaSeatKey: 'fleet-sync-then-restart' } : {}),
    usableAfter: docs || bindingChanged || seatClientChanged ? 'restart' : 'reload',
  };
}

export class MemorySpecialistRepo {
  constructor() {
    this.rows = new Map();
  }

  key(slug, id) {
    return `${slug}/${id}`;
  }

  async list(slug) {
    return [...this.rows.values()]
      .filter((r) => r.slug === slug)
      .map((r) => ({ ...r, spec: { ...r.spec } }));
  }

  async get(slug, id) {
    const row = this.rows.get(this.key(slug, id));
    return row
      ? { ...row, spec: { ...row.spec }, proposal: row.proposal ? { ...row.proposal } : null }
      : null;
  }

  /** Row fields only. The seat state is written by saveSeat alone, so a stale row copy never rolls it back. */
  async save(row, { ifAbsent = false } = {}) {
    if (ifAbsent && this.rows.has(this.key(row.slug, row.id)))
      throw new HttpError(409, 'specialist already exists');
    const existing = this.rows.get(this.key(row.slug, row.id));
    const plankaSeat = existing ? existing.plankaSeat || null : row.plankaSeat || null;
    const stored = {
      ...row,
      spec: { ...row.spec },
      proposal: row.proposal ? { ...row.proposal } : null,
      plankaSeat,
    };
    this.rows.set(this.key(row.slug, row.id), stored);
    return this.get(row.slug, row.id);
  }

  async saveSeat(slug, id, state) {
    const existing = this.rows.get(this.key(slug, id));
    if (existing) existing.plankaSeat = state ? JSON.parse(JSON.stringify(state)) : null;
  }

  /** In-process per-seat serialization (one Control API process in tests). */
  async withSeatLock(slug, id, fn) {
    this.locks = this.locks || new Map();
    const k = this.key(slug, id);
    const prior = this.locks.get(k) || Promise.resolve();
    let release;
    const mine = new Promise((r) => {
      release = r;
    });
    const chain = prior.then(() => mine);
    this.locks.set(k, chain);
    await prior;
    try {
      return await fn(this);
    } finally {
      release();
      if (this.locks.get(k) === chain) this.locks.delete(k);
    }
  }
}

export class PgSpecialistRepo {
  constructor(pool) {
    this.pool = pool;
  }

  map(db) {
    if (!db) return null;
    const iso = (v) => (v instanceof Date ? v.toISOString() : v || null);
    return {
      slug: db.slug,
      id: db.id,
      status: db.status,
      spec: db.spec,
      proposal: db.proposal,
      spendCapUsd: Number(db.spend_cap_usd),
      createdBy: db.created_by,
      updatedBy: db.updated_by,
      createdAt: iso(db.created_at),
      updatedAt: iso(db.updated_at),
      retiredAt: iso(db.retired_at),
      lastActivityAt: iso(db.last_activity_at),
      channelState: db.channel_state || null,
      plankaSeat: db.planka_seat || null,
    };
  }

  async list(slug) {
    const { rows } = await this.pool.query(
      `SELECT slug, id, status, spec, proposal, spend_cap_usd, created_by, updated_by, created_at, updated_at, retired_at, last_activity_at, channel_state, planka_seat
       FROM spoke_specialists WHERE slug = $1 ORDER BY id`,
      [slug],
    );
    return rows.map((r) => this.map(r));
  }

  async get(slug, id) {
    const { rows } = await this.pool.query(
      `SELECT slug, id, status, spec, proposal, spend_cap_usd, created_by, updated_by, created_at, updated_at, retired_at, last_activity_at, channel_state, planka_seat
       FROM spoke_specialists WHERE slug = $1 AND id = $2`,
      [slug, id],
    );
    return this.map(rows[0]);
  }

  async save(row, { ifAbsent = false } = {}) {
    const result = await this.pool.query(
      `INSERT INTO spoke_specialists (slug, id, status, spec, proposal, spend_cap_usd, created_by, updated_by, created_at, updated_at, retired_at, last_activity_at, channel_state, planka_seat)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (slug, id) ${
         ifAbsent
           ? 'DO NOTHING'
           : `DO UPDATE SET
         status = EXCLUDED.status, spec = EXCLUDED.spec, proposal = EXCLUDED.proposal,
         spend_cap_usd = EXCLUDED.spend_cap_usd, updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at, retired_at = EXCLUDED.retired_at,
         last_activity_at = EXCLUDED.last_activity_at, channel_state = EXCLUDED.channel_state`
       }`,
      [
        row.slug,
        row.id,
        row.status,
        JSON.stringify(row.spec),
        row.proposal ? JSON.stringify(row.proposal) : null,
        row.spendCapUsd,
        row.createdBy,
        row.updatedBy,
        row.createdAt,
        row.updatedAt,
        row.retiredAt,
        row.lastActivityAt || null,
        row.channelState ? JSON.stringify(row.channelState) : null,
        row.plankaSeat ? JSON.stringify(row.plankaSeat) : null,
      ],
    );
    if (ifAbsent && result.rowCount === 0) throw new HttpError(409, 'specialist already exists');
    return this.get(row.slug, row.id);
  }

  /** The seat state only (spoke_specialists.planka_seat): identifiers and status, never a key. */
  async saveSeat(slug, id, state) {
    await this.pool.query(
      'UPDATE spoke_specialists SET planka_seat = $3 WHERE slug = $1 AND id = $2',
      [slug, id, state ? JSON.stringify(state) : null],
    );
  }

  /**
   * One seat provisioning at a time across Control API replicas: a session advisory lock on a dedicated
   * connection, released in finally. `fn` gets a repo bound to that same connection, and every query of the
   * locked section goes through it, so a pool of one cannot starve. Callers never nest it.
   */
  async withSeatLock(slug, id, fn) {
    const client = await this.pool.connect();
    const key = `specialist-planka-seat:${slug}/${id}`;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      try {
        return await fn(new PgSpecialistRepo(client));
      } finally {
        await client
          .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
          .catch(() => {});
      }
    } finally {
      client.release();
    }
  }
}

/** Channels held by the other non-retired seats of this spoke, live or proposed. */
function otherChannelsOf(rows, id) {
  const out = [];
  for (const r of rows) {
    if (r.id === id || r.status === 'retired') continue;
    if (r.spec?.channel) out.push({ id: r.id, channel: r.spec.channel });
    if (r.proposal?.channel && !sameChannel(r.proposal.channel, r.spec?.channel))
      out.push({ id: r.id, channel: r.proposal.channel });
  }
  return out;
}

/**
 * Other seats of this spoke that hold, ask for, or ever held a Planka seat. A key slot (and the user behind it)
 * stays reserved for its id forever, also after a revoke or retire, so an alias id never inherits it.
 */
function otherSeatIdsOf(rows, id) {
  return rows
    .filter((r) => r.id !== id && (r.spec?.plankaSeat || r.proposal?.plankaSeat || r.plankaSeat))
    .map((r) => r.id);
}

/** Active exclusive domain claims held by other seats of this spoke. */
function otherExclusiveClaimsOf(rows, id) {
  const out = [];
  for (const r of rows) {
    if (r.id === id || r.status !== 'active') continue;
    for (const domain of r.spec?.exclusiveDomains || []) {
      const def = DATA_DOMAINS[domain];
      if (!def || def.exclusivity === 'none') continue;
      out.push({ id: r.id, domain, exclusivity: def.exclusivity, server: def.server });
    }
  }
  return out;
}

export class Specialists {
  constructor({
    repo,
    audit,
    directives = null,
    entitlement,
    templates = null,
    plankaSeats = null,
    now = () => new Date(),
  }) {
    if (!repo) throw new Error('specialists require a repo');
    if (!audit) throw new Error('specialists require an audit stream');
    if (typeof entitlement !== 'function')
      throw new Error('specialists require an entitlement loader');
    this.repo = repo;
    this.audit = audit;
    this.directives = directives;
    this.entitlement = entitlement;
    this.plankaSeats = plankaSeats;
    // slug -> sanitised template catalog the spoke's sidecar reported (Telemetry.templateCatalog).
    this.templates = typeof templates === 'function' ? templates : null;
    this.now = now;
  }

  /** Fleet entitlement plus whether per-seat Planka identity is on for this spoke (off unless configured). */
  async loadEntitlement(slug) {
    const ent = await this.entitlement(slug);
    if (!ent) return ent;
    const next = { ...ent, plankaSeats: Boolean(this.plankaSeats?.enabledFor(slug)) };
    const byName =
      ent.tenantMcpUrlByName && typeof ent.tenantMcpUrlByName === 'object'
        ? ent.tenantMcpUrlByName
        : {};
    const dropped = new Set();
    for (const [name, url] of Object.entries(byName)) {
      try {
        await assertSafeRemoteMcpUrl(url);
      } catch {
        dropped.add(name);
      }
    }
    if (!dropped.size) return next;
    next.tenantMcpServers = (next.tenantMcpServers || []).filter((name) => !dropped.has(name));
    next.mcpServers = (next.mcpServers || []).filter((name) => !dropped.has(name));
    return next;
  }

  /**
   * Converge the seat's Planka identity with its live spec: provision the approved seat, or revoke one the spec
   * no longer holds. Runs before the sidecar reconcile, which projects the seat's own client only when active.
   */
  async syncPlankaSeat(slug, id, actor, { rotate = false } = {}) {
    // Nothing to converge (feature off and no seat asked for, or no seat state at all): no lock, no connection.
    const peek = await this.repo.get(slug, id);
    if (!peek) return null;
    const asked = peek.status === 'active' && peek.spec?.plankaSeat;
    if (!asked && !peek.plankaSeat) return null;
    if (!this.plankaSeats && !asked) return peek.plankaSeat || null;
    const lock =
      typeof this.repo.withSeatLock === 'function'
        ? (fn) => this.repo.withSeatLock(slug, id, fn)
        : (fn) => fn(this.repo);
    return lock((repo) => this.syncPlankaSeatLocked(repo, slug, id, actor, { rotate }));
  }

  /** The approved plankaSeat of the row as it is now (null when retired, pending-only or removed). */
  async wantedSeat(slug, id, repo = this.repo) {
    const row = await repo.get(slug, id);
    return row && row.status === 'active' ? row.spec?.plankaSeat || null : null;
  }

  /** Runs under the seat lock; every read and write goes through `repo` (the lock's own connection). */
  async syncPlankaSeatLocked(repo, slug, id, actor, { rotate = false } = {}) {
    const row = await repo.get(slug, id);
    if (!row) return null;
    const wanted = row.status === 'active' ? row.spec?.plankaSeat || null : null;
    const prev = row.plankaSeat || null;
    const persist = (state) => repo.saveSeat(slug, id, state);
    if (!this.plankaSeats) {
      if (!wanted) return prev;
      const state = {
        ...(prev || {}),
        status: 'failed',
        boards: prev?.boards || [],
        error: 'per-seat Planka identity is not configured on this Control API',
        updatedAt: this.now().toISOString(),
      };
      await persist(state);
      return state;
    }
    if (wanted) {
      const steady =
        !rotate && prev?.status === 'active' && !prev.keyPending && sameSeat(wanted, prev);
      if (steady) return prev;
      return this.plankaSeats.ensure(slug, id, wanted, prev, {
        actor,
        rotate,
        persist,
        current: () => this.wantedSeat(slug, id, repo),
      });
    }
    if (prev && (prev.status !== 'revoked' || (prev.pendingCleanup || []).length)) {
      return this.plankaSeats.revoke(slug, id, prev, { actor, persist });
    }
    return prev;
  }

  present(row, ctx = null) {
    return present(row, {
      seatEnabled: Boolean(this.plankaSeats?.enabledFor(row?.slug)),
      ctx,
      now: this.now().getTime(),
    });
  }

  /** present() with the template context (catalog + entitlement) loaded for this spoke. */
  async view(slug, row, ent = undefined) {
    let entitlement = ent;
    if (entitlement === undefined) {
      try {
        entitlement = await this.entitlement(slug);
      } catch {
        entitlement = null;
      }
    }
    return this.present(row, { catalog: await this.catalog(slug), entitlement });
  }

  async catalog(slug) {
    if (!this.templates) return { status: 'unreported', templates: {} };
    try {
      return (await this.templates(slug)) || { status: 'unreported', templates: {} };
    } catch {
      return { status: 'unreported', templates: {} };
    }
  }

  /** Bind, keep or clear the template on a normalised spec. A body template is always validated. */
  async applyTemplate(slug, spec, body) {
    if (!isObj(body) || !Object.hasOwn(body, 'template')) return spec;
    const request = parseTemplateRequest(body.template);
    const out = { ...spec };
    delete out.template;
    if (request === null) return out;
    const binding = bindTemplate(request, await this.catalog(slug), this.now().toISOString());
    // Re-sending the same binding keeps the original bind time.
    if (sameBinding(binding, spec.template))
      binding.boundAt = spec.template.boundAt || binding.boundAt;
    out.template = binding;
    return out;
  }

  /**
   * Human operations on a seat identity: reconcile (re-run the approved state), rotate (new key) or revoke
   * (removes plankaSeat from the live spec too, so a later edit cannot quietly re-provision it).
   * reconcile and rotate need the same approver as a proposal; revoke also accepts a hub admin at any time.
   */
  async plankaSeatAction(slug, id, body, principal) {
    const action = body?.action;
    if (!['reconcile', 'rotate', 'revoke'].includes(action))
      throw new HttpError(400, 'action must be reconcile, rotate or revoke');
    const extra =
      body && typeof body === 'object' ? Object.keys(body).filter((k) => k !== 'action') : [];
    if (extra.length) throw new HttpError(400, `unknown field(s): ${extra.join(', ')}`);
    const ent = await this.loadEntitlement(slug);
    const human = principal?.kind === 'human';
    const spoke =
      human &&
      principal.role === 'spoke-admin' &&
      principal.binding === `tenant:${slug}` &&
      ent?.spokeAdminGroup === true;
    const hubAdmin = human && principal.role === 'hub-admin' && principal.binding === 'hub';
    const hub = hubAdmin && (ent?.spokeAdminGroup !== true || action === 'revoke');
    if (!spoke && !hub)
      throw new HttpError(
        403,
        'a seat Planka identity is operated by the approver of this spoke (a hub admin may always revoke)',
      );
    const row = await this.repo.get(slug, id);
    if (!row) throw new HttpError(404, 'unknown specialist');
    const actor = actorOf(principal);
    if (action === 'revoke') {
      if (row.spec?.plankaSeat) {
        await this.repo.save({
          ...row,
          spec: { ...row.spec, plankaSeat: null, plankaSeatRequestedBy: null },
          updatedBy: actor,
          updatedAt: this.now().toISOString(),
        });
      }
      await this.syncPlankaSeat(slug, id, actor);
    } else {
      if (row.status !== 'active' || !row.spec?.plankaSeat)
        throw new HttpError(409, 'this specialist has no approved seat Planka identity');
      if (!this.plankaSeats)
        throw new HttpError(503, 'per-seat Planka identity is not configured on this Control API');
      await this.syncPlankaSeat(slug, id, actor, { rotate: action === 'rotate' });
    }
    await this.reconcile(slug, id);
    return this.present(await this.repo.get(slug, id));
  }

  /** After a restart: finish seats left mid-way (provisioning, revoking, failed) on the given spokes. */
  async resumePlankaSeats(slugs = []) {
    const done = [];
    if (!this.plankaSeats) return done;
    for (const slug of slugs) {
      for (const row of await this.repo.list(slug)) {
        const st = row.plankaSeat?.status;
        const wanted = row.status === 'active' ? row.spec?.plankaSeat || null : null;
        const stale =
          ['provisioning', 'revoking', 'failed'].includes(st) ||
          Boolean(row.plankaSeat?.keyPending) ||
          (wanted && !st) ||
          (!wanted && st && st !== 'revoked') ||
          (st === 'revoked' && (row.plankaSeat.pendingCleanup || []).length > 0);
        if (!stale) continue;
        await this.syncPlankaSeat(slug, row.id, 'control-api:resume');
        await this.reconcile(slug, row.id);
        done.push(`${slug}/${row.id}`);
      }
    }
    return done;
  }

  async list(slug, { status } = {}) {
    const rows = await this.repo.list(slug);
    const filtered = status ? rows.filter((r) => r.status === status) : rows;
    let surface = null;
    let ent = null;
    try {
      ent = await this.loadEntitlement(slug);
      surface = approvalSurface(ent);
    } catch {
      surface = null;
    }
    const ctx = { catalog: await this.catalog(slug), entitlement: ent };
    return { specialists: filtered.map((r) => this.present(r, ctx)), approvalSurface: surface };
  }

  async get(slug, id) {
    const row = await this.repo.get(slug, id);
    if (!row) throw new HttpError(404, 'unknown specialist');
    return this.view(slug, row);
  }

  /** Install the website module's default seat. Never update an existing seat or proposal. */
  async ensureSiteSeat(slug, body, principal) {
    const ent = await this.loadEntitlement(slug);
    if (!ent?.siteModuleEnabled) throw new HttpError(403, 'site module is not enabled');
    const rows = await this.repo.list(slug);
    const existing = rows.find(
      (r) =>
        r.status !== 'retired' &&
        (r.spec?.template?.name === 'website' || r.spec?.skills?.includes('website-module')),
    );
    if (existing) return { id: existing.id, status: existing.status, created: false };
    // Reserved ids, pending proposals and retired seats belong to their existing lifecycle.
    if (rows.some((r) => r.id === 'website') || ent.packSeats.includes('website')) {
      throw new HttpError(409, 'website seat id is already reserved');
    }
    const catalog = await this.catalog(slug);
    const template = catalog?.status === 'ok' && catalog.templates?.website;
    if (!template || instructionsDigestOf(body?.instructions) !== template.instructionsDigest) {
      throw new HttpError(
        409,
        'mounted website template is missing or differs from reported catalog',
      );
    }
    // Template helper seats are defaults, not a requirement that every spoke
    // ship the triad. Fill only helpers already available on this spoke; create()
    // still independently enforces the normal seat and cap validation.
    const availableHelpers = new Set([
      ...ent.backplane,
      ...rows.filter((r) => r.status === 'active').map((r) => r.id),
    ]);
    const canSpawn = template.body.canSpawn.filter((id) => availableHelpers.has(id));
    // Scope grants to template.defaultDataAccess ∩ ent.dataAccess (Cohort Engine PRD F2),
    // falling back to workspace + document sources for legacy v1 templates so books/bank/mail
    // never leak onto the auto-provisioned website seat.
    const defaultSources = Array.isArray(template.defaultDataAccess)
      ? template.defaultDataAccess
      : ['workspace', 'sharepoint', 'gdrive'];
    const dataAccess = ent.dataAccess.filter((d) => defaultSources.includes(d));
    if (!dataAccess.includes('workspace') && ent.dataAccess.includes('workspace')) {
      dataAccess.unshift('workspace');
    }
    const exclusiveDomains = Array.isArray(template.exclusiveDomains)
      ? template.exclusiveDomains.filter((d) => dataAccess.includes(d))
      : [];
    const skills = [...template.body.skills];
    for (const source of dataAccess) skills.push(...(template.documentSkills[source] || []));
    const result = await this.create(
      slug,
      {
        id: 'website',
        name: 'Website',
        ...template.body,
        canSpawn,
        instructions: body.instructions,
        requestedBy: 'Website module enablement includes its default website specialist',
        skills: [...new Set(skills)],
        dataAccess,
        ...(exclusiveDomains.length ? { exclusiveDomains } : {}),
        spendCapUsd: Math.min(DEFAULT_SPEND_CAP_USD, ent.selfServiceSpendUsd),
        template: { name: 'website', version: template.version },
      },
      principal,
      { ifAbsent: true },
    );
    return { id: 'website', status: result.status, created: true };
  }

  async create(slug, body, principal, { ifAbsent = false } = {}) {
    const ent = await this.loadEntitlement(slug);
    const rows = await this.repo.list(slug);
    if (rows.some((r) => r.id === String(body?.id || '').trim() && r.status !== 'retired')) {
      throw new HttpError(409, 'a specialist with that id already exists');
    }
    const activeOtherIds = rows.filter((r) => r.status === 'active').map((r) => r.id);
    const spec = await this.applyTemplate(
      slug,
      normalizeSpecialist(body, { knownSpecialists: activeOtherIds }),
      body,
    );
    assertBootstrapBudget(spec, ent);
    const verdict = classifySpecialist(spec, ent, {
      activeOtherIds,
      updating: false,
      otherChannels: otherChannelsOf(rows, spec.id),
      otherSeatIds: otherSeatIdsOf(rows, spec.id),
      otherClaims: otherExclusiveClaimsOf(rows, spec.id),
    });
    if (verdict.decision === 'refuse') throw new HttpError(400, verdict.reasons.join('; '));
    const actor = actorOf(principal);
    if (verdict.decision === 'conflict') {
      await this.audit.append({
        slug,
        event: 'specialist.conflict',
        actor,
        subject: spec.id,
        data: {
          dataAccess: spec.dataAccess,
          exclusiveDomains: spec.exclusiveDomains,
          reasons: verdict.reasons,
        },
      });
      throw new HttpError(409, verdict.reasons.join('; '));
    }
    const now = this.now().toISOString();
    const pending = verdict.decision === 'spoke-admin';
    await this.repo.save(
      {
        slug,
        id: spec.id,
        status: pending ? 'pending' : 'active',
        spec,
        proposal: pending ? spec : null,
        spendCapUsd: spec.spendCapUsd,
        createdBy: actor,
        updatedBy: actor,
        createdAt: now,
        updatedAt: now,
        retiredAt: null,
        lastActivityAt: now,
        channelState: null,
        // A retired row re-created under the same id keeps its seat record, so the old user is reused, not duplicated.
        plankaSeat: rows.find((r) => r.id === spec.id)?.plankaSeat || null,
      },
      { ifAbsent },
    );
    const saved = await this.repo.get(slug, spec.id);
    await this.audit.append({
      slug,
      event: pending ? 'specialist.pending' : 'specialist.created',
      actor,
      subject: spec.id,
      data: {
        status: saved.status,
        modelTier: spec.modelTier,
        dataAccess: spec.dataAccess,
        booksDeletes: spec.booksDeletes,
        gmailDraftDeletes: spec.gmailDraftDeletes,
        dependencyStewardReads: spec.dependencyStewardReads,
        exclusiveDomains: spec.exclusiveDomains,
        spendCapUsd: spec.spendCapUsd,
        requestedBy: spec.requestedBy,
        reasons: verdict.reasons,
        template: templateAudit(spec),
        ...channelAudit(spec),
        ...seatAudit(spec),
      },
    });
    if (!pending) {
      await this.syncPlankaSeat(slug, spec.id, actor);
      await this.reconcile(slug, spec.id);
    }
    return outcome(await this.repo.get(slug, spec.id), {
      pending,
      reasons: verdict.reasons,
      entitlement: ent,
      spec,
      catalog: await this.catalog(slug),
    });
  }

  async update(slug, id, body, principal) {
    const current = await this.repo.get(slug, id);
    if (!current || current.status === 'retired') throw new HttpError(404, 'unknown specialist');
    const ent = await this.loadEntitlement(slug);
    const rows = await this.repo.list(slug);
    const activeOtherIds = rows
      .filter((r) => r.status === 'active' && r.id !== id)
      .map((r) => r.id);
    const live = current.status === 'pending' ? current.proposal || current.spec : current.spec;
    const spec = await this.applyTemplate(
      slug,
      normalizeSpecialist(body, { previous: { ...live, id }, knownSpecialists: activeOtherIds }),
      body,
    );
    assertBootstrapBudget(spec, ent);
    const liveChannel = current.status === 'active' ? current.spec.channel || null : null;
    const liveSeat = current.status === 'active' ? current.spec.plankaSeat || null : null;
    const liveGmailDraftDeletes =
      current.status === 'active' ? current.spec.gmailDraftDeletes === true : false;
    const liveDependencyStewardReads =
      current.status === 'active' ? current.spec.dependencyStewardReads === true : false;
    const verdict = classifySpecialist(spec, ent, {
      activeOtherIds,
      updating: current.status === 'active',
      liveChannel,
      otherChannels: otherChannelsOf(rows, id),
      liveSeat,
      otherSeatIds: otherSeatIdsOf(rows, id),
      liveGmailDraftDeletes,
      liveDependencyStewardReads,
      otherClaims: otherExclusiveClaimsOf(rows, id),
    });
    if (verdict.decision === 'refuse') throw new HttpError(400, verdict.reasons.join('; '));
    const actor = actorOf(principal);
    if (verdict.decision === 'conflict') {
      await this.audit.append({
        slug,
        event: 'specialist.conflict',
        actor,
        subject: id,
        data: {
          dataAccess: spec.dataAccess,
          exclusiveDomains: spec.exclusiveDomains,
          reasons: verdict.reasons,
        },
      });
      throw new HttpError(409, verdict.reasons.join('; '));
    }
    const now = this.now().toISOString();
    const pending = verdict.decision === 'spoke-admin';
    const row = {
      ...current,
      status: pending && current.status !== 'active' ? 'pending' : current.status,
      spec: pending && current.status === 'active' ? current.spec : spec,
      proposal: pending ? spec : null,
      spendCapUsd: pending && current.status === 'active' ? current.spendCapUsd : spec.spendCapUsd,
      updatedBy: actor,
      updatedAt: now,
      lastActivityAt: pending ? current.lastActivityAt : now,
    };
    if (!pending) {
      row.status = 'active';
      row.spec = spec;
      row.spendCapUsd = spec.spendCapUsd;
      row.proposal = null;
      row.lastActivityAt = now;
    }
    await this.repo.save(row);
    await this.audit.append({
      slug,
      event: pending ? 'specialist.pending' : 'specialist.updated',
      actor,
      subject: id,
      data: {
        status: row.status,
        modelTier: spec.modelTier,
        dataAccess: spec.dataAccess,
        booksDeletes: spec.booksDeletes,
        gmailDraftDeletes: spec.gmailDraftDeletes,
        dependencyStewardReads: spec.dependencyStewardReads,
        exclusiveDomains: spec.exclusiveDomains,
        spendCapUsd: spec.spendCapUsd,
        requestedBy: spec.requestedBy,
        reasons: verdict.reasons,
        template: templateAudit(spec),
        ...channelAudit(spec, liveChannel),
        ...seatAudit(spec, liveSeat),
      },
    });
    if (!pending) {
      await this.syncPlankaSeat(slug, id, actor);
      await this.reconcile(slug, id);
    }
    const saved = await this.repo.get(slug, id);
    return outcome(saved, {
      pending,
      reasons: verdict.reasons,
      entitlement: ent,
      spec,
      previous: current.status === 'active' ? current.spec : null,
      catalog: await this.catalog(slug),
    });
  }

  async retire(slug, id, principal) {
    const current = await this.repo.get(slug, id);
    if (!current || current.status === 'retired') throw new HttpError(404, 'unknown specialist');
    const now = this.now().toISOString();
    const actor = actorOf(principal);
    await this.repo.save({
      ...current,
      status: 'retired',
      proposal: null,
      updatedBy: actor,
      updatedAt: now,
      retiredAt: now,
      channelState: null,
    });
    await this.audit.append({
      slug,
      event: 'specialist.retired',
      actor,
      subject: id,
      data: {
        status: 'retired',
        ...(current.spec?.channel ? { channelUnbound: current.spec.channel } : {}),
      },
    });
    await this.syncPlankaSeat(slug, id, actor);
    await this.reconcile(slug, id);
    return this.present(await this.repo.get(slug, id));
  }

  /**
   * Apply or discard a proposal. The spoke admin decides when the realm has a spoke-admins group.
   * A hub admin decides only when that group is absent. Applying re-checks the hard refuses.
   */
  async decide(slug, id, body, principal) {
    const decision = body?.decision;
    if (decision !== 'approve' && decision !== 'reject')
      throw new HttpError(400, 'decision must be approve or reject');
    const ent = await this.loadEntitlement(slug);
    const spoke =
      principal?.kind === 'human' &&
      principal.role === 'spoke-admin' &&
      principal.binding === `tenant:${slug}`;
    const hub =
      principal?.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub' &&
      ent.spokeAdminGroup !== true;
    if (!spoke && !hub) {
      throw new HttpError(
        403,
        ent.spokeAdminGroup === true
          ? 'a proposal is approved by the spoke admin of this spoke'
          : 'a proposal is approved by a hub admin because this spoke has no spoke-admins group',
      );
    }
    const current = await this.repo.get(slug, id);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!current || !current.proposal)
      throw new HttpError(409, 'this specialist has no proposal waiting');
    const now = this.now().toISOString();
    const actor = actorOf(principal);
    if (decision === 'reject') {
      const status = current.status === 'pending' ? 'retired' : current.status;
      await this.repo.save({
        ...current,
        status,
        proposal: null,
        updatedBy: actor,
        updatedAt: now,
        retiredAt: status === 'retired' ? now : current.retiredAt,
      });
      await this.audit.append({
        slug,
        event: 'specialist.rejected',
        actor,
        subject: id,
        data: { status },
      });
      return this.present(await this.repo.get(slug, id));
    }
    assertBootstrapBudget(current.proposal, ent);
    // A binding the proposal adds or changes must still be exactly what this spoke's pack ships.
    // A binding carried unchanged from the live seat is not re-checked, so a pack update does not
    // block an unrelated approval; it shows as drift instead. This runs before any save, so a stale
    // binding never reaches the seat Planka identity provisioning below.
    const liveBinding = current.status === 'active' ? current.spec?.template || null : null;
    const catalog = await this.catalog(slug);
    if (current.proposal.template && !sameBinding(current.proposal.template, liveBinding))
      recheckBinding(current.proposal.template, catalog);
    const rows = await this.repo.list(slug);
    const activeOtherIds = rows
      .filter((r) => r.status === 'active' && r.id !== id)
      .map((r) => r.id);
    const verdict = classifySpecialist(current.proposal, ent, {
      activeOtherIds,
      updating: current.status === 'active',
      otherChannels: otherChannelsOf(rows, id),
      otherSeatIds: otherSeatIdsOf(rows, id),
      otherClaims: otherExclusiveClaimsOf(rows, id),
    });
    if (verdict.decision === 'refuse') throw new HttpError(400, verdict.reasons.join('; '));
    if (verdict.decision === 'conflict') {
      await this.audit.append({
        slug,
        event: 'specialist.conflict',
        actor,
        subject: id,
        data: {
          dataAccess: current.proposal.dataAccess,
          exclusiveDomains: current.proposal.exclusiveDomains || [],
          reasons: verdict.reasons,
        },
      });
      throw new HttpError(409, verdict.reasons.join('; '));
    }
    const previous = current.status === 'active' ? current.spec : null;
    await this.repo.save({
      ...current,
      status: 'active',
      spec: current.proposal,
      proposal: null,
      spendCapUsd: current.proposal.spendCapUsd,
      updatedBy: actor,
      updatedAt: now,
      retiredAt: null,
      lastActivityAt: now,
    });
    await this.audit.append({
      slug,
      event: 'specialist.approved',
      actor,
      subject: id,
      data: {
        modelTier: current.proposal.modelTier,
        dataAccess: current.proposal.dataAccess,
        gmailDraftDeletes: current.proposal.gmailDraftDeletes === true,
        dependencyStewardReads: current.proposal.dependencyStewardReads === true,
        exclusiveDomains: current.proposal.exclusiveDomains || [],
        extraTools: current.proposal.extraTools,
        template: templateAudit(current.proposal),
        ...channelAudit(current.proposal, previous?.channel || null),
        ...seatAudit(current.proposal, previous?.plankaSeat || null),
      },
    });
    await this.syncPlankaSeat(slug, id, actor);
    await this.reconcile(slug, id);
    const saved = await this.repo.get(slug, id);
    return {
      ...this.present(saved, { catalog, entitlement: ent }),
      approval: 'applied',
      projection: projectionEffect(saved.spec, previous),
    };
  }

  /** Session-dir mtimes reported by the sidecar. A newer stamp moves lastActivityAt. Workspace mtimes are ignored. */
  async noteActivity(slug, activity) {
    if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return { noted: [] };
    const rows = await this.repo.list(slug);
    const noted = [];
    for (const row of rows) {
      if (row.status !== 'active') continue;
      const raw = activity[row.id];
      if (typeof raw !== 'string') continue;
      const ts = Date.parse(raw);
      if (!Number.isFinite(ts)) continue;
      const prev = Date.parse(row.lastActivityAt || '');
      if (Number.isFinite(prev) && ts <= prev) continue;
      await this.repo.save({ ...row, lastActivityAt: new Date(ts).toISOString() });
      noted.push(row.id);
    }
    return { noted };
  }

  /**
   * Channel binding state reported by the sidecar after a reconcile: bound, unverified (the spoke's bot has no
   * session in that channel yet), or conflict (a live route already sends it to main or another seat).
   */
  async noteChannels(slug, channels) {
    if (!channels || typeof channels !== 'object' || Array.isArray(channels)) return { noted: [] };
    const rows = await this.repo.list(slug);
    const noted = [];
    const at = this.now().toISOString();
    for (const row of rows) {
      const raw = channels[row.id];
      if (!raw || typeof raw !== 'object') continue;
      const state = ['bound', 'unverified', 'conflict'].includes(raw.state) ? raw.state : null;
      if (!state || row.status !== 'active' || !row.spec?.channel) continue;
      const next = {
        state,
        at,
        ...(typeof raw.reason === 'string' && raw.reason
          ? { reason: raw.reason.slice(0, 300) }
          : {}),
      };
      if (row.channelState?.state === next.state && row.channelState?.reason === next.reason)
        continue;
      await this.repo.save({ ...row, channelState: next });
      noted.push(row.id);
    }
    return { noted };
  }

  async reconcile(slug, id) {
    if (!this.directives?.create) return;
    await this.directives.create(
      slug,
      {
        type: 'reconcile-specialists',
        reason: `specialist ${id} changed`.slice(0, 500),
        ticket: `specialist:${slug}/${id}`.slice(0, 120),
        params: { revision: randomUUID() },
      },
      { kind: 'control-api', requester: 'control-api:specialists' },
    );
  }
}

export function assertSpecialistWriter(principal, slug) {
  if (principal?.kind === 'hub') return;
  if (principal?.kind === 'tenant' && principal.slug === slug && principal.persona === 'main')
    return;
  throw new HttpError(403, 'only the spoke main agent creates, updates and retires specialists');
}

export function assertSpecialistReader(principal, slug) {
  if (principal?.kind === 'hub') return;
  if (principal?.kind === 'tenant' && principal.slug === slug) return;
  if (principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
    return;
  if (
    principal?.kind === 'human' &&
    principal.role === 'spoke-admin' &&
    principal.binding === `tenant:${slug}`
  )
    return;
  if (principal?.kind === 'hub-agent' && hasScope(principal, 'tenants:read')) return;
  throw new HttpError(403, 'specialists on this spoke are not visible to this caller');
}

function templateAudit(spec) {
  return spec?.template
    ? { name: spec.template.name, version: spec.template.version, digest: spec.template.digest }
    : null;
}

function seatAudit(spec, previous = null) {
  if (!spec?.plankaSeat && !previous) return {};
  if (sameSeat(spec?.plankaSeat || null, previous))
    return { plankaSeatBoards: spec.plankaSeat.boards };
  return {
    plankaSeatBoards: spec?.plankaSeat?.boards || [],
    ...(previous ? { plankaSeatPreviousBoards: previous.boards } : {}),
    ...(spec?.plankaSeat ? { plankaSeatRequestedBy: spec.plankaSeatRequestedBy } : {}),
  };
}

function channelAudit(spec, previous = null) {
  if (!spec?.channel && !previous) return {};
  if (sameChannel(spec?.channel, previous)) return { channel: spec.channel };
  return {
    channel: spec?.channel || null,
    ...(previous ? { channelPrevious: previous } : {}),
    ...(spec?.channel ? { channelRequestedBy: spec.channelRequestedBy } : {}),
  };
}

function outcome(saved, { pending, reasons, entitlement, spec, previous = null, catalog = null }) {
  const surface = approvalSurface(entitlement);
  return {
    ...present(saved, {
      seatEnabled: entitlement?.plankaSeats === true,
      ctx: { catalog, entitlement },
    }),
    approval: pending ? surface.approver : 'applied',
    reasons,
    approvalSurface: surface,
    projection: projectionEffect(spec, previous),
  };
}

/** After a specialist reconcile: record session activity, and queue a restart when the sidecar could not restart itself. */
export async function specialistDirectiveFollowup(directive, { specialists, directives } = {}) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!directive || directive.type !== 'reconcile-specialists' || directive.status !== 'done')
    return;
  const result = directive.result && typeof directive.result === 'object' ? directive.result : {};
  if (specialists && result.activity)
    await specialists.noteActivity(directive.slug, result.activity);
  if (specialists && result.channels && typeof specialists.noteChannels === 'function')
    await specialists.noteChannels(directive.slug, result.channels);
  if (!result.restartDeferred || !directives?.create) return;
  if (typeof directives.list === 'function') {
    const open = await directives.list(directive.slug, { limit: 30 });
    const inflight = (Array.isArray(open) ? open : []).some(
      (d) => d.type === 'restart' && (d.status === 'queued' || d.status === 'dispatched'),
    );
    if (inflight) return;
  }
  try {
    await directives.create(
      directive.slug,
      {
        type: 'restart',
        reason: 'specialist projection needs a gateway restart between turns',
        ticket: `specialist-restart:${directive.slug}`.slice(0, 120),
        params: { requireIdle: true, idleWaitSeconds: 90 },
      },
      { kind: 'control-api', requester: 'control-api:specialists' },
    );
  } catch (err) {
    if (err?.status !== 409) throw err;
  }
}

export function assertSpecialistDecider(principal, slug) {
  if (
    principal?.kind === 'human' &&
    principal.role === 'spoke-admin' &&
    principal.binding === `tenant:${slug}`
  )
    return;
  throw new HttpError(403, 'a proposal is approved by the spoke admin of this spoke');
}
