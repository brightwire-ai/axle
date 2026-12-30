// Project the control-api specialist registry into this gateway's overlay.
//
// The database is the source of truth. This module writes the pieces boot would
// otherwise undo: the seat entry (including subagents.model), main's allowAgents,
// the peer-send allow file, a per-seat document MCP client, and AGENTS.md (per-seat files
// plus the live Specialist Directory section in main/AGENTS.md and AGENTS.md).
// compose-config still refreshes pack seats and the coding-model standard still
// strips every other spawn model. Active ids are listed in specialists.local.json5
// so that standard and the model-chain reconciler leave these seats alone.
//
// The projection matches services/control-api/src/specialists.js toolsFor / projectEntry.

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseJson5 } from './json5.js';
import { log } from './log.js';
import { MAX_TIER_MODEL } from './model-tiers.js';
import { applyOverlayPatch } from './overlay.js';
import { awaitOverlayAdmission } from './overlay-admission.js';

export const SPECIALISTS_FILE = 'specialists.local.json5';
export const AGENT_TO_AGENT_FILE = 'agent-to-agent.local.json5';
export const SPECIALIST_CRONS_FILE = 'specialist-crons.json';
export const SPECIALISTS_MD_MAX = 1500;
export const SPECIALIST_DIRECTORY_MAX = 1500;
export const SPECIALIST_DIRECTORY_ROW_MAX = 95;
export const SPECIALIST_DIRECTORY_START = '<!-- axle:specialist-directory:start -->';
export const SPECIALIST_DIRECTORY_END = '<!-- axle:specialist-directory:end -->';
const LEGACY_MIGRATED_SUBSECTION_HEADING = '### Local notes (migrated from TOOLS.md)';
const LEGACY_TOOLS_MD_EMPTY = '# Specialists\n\nNo runtime specialists are active.';
const LEGACY_TOOLS_MD_HEADER =
  '# Specialists\n\nNever say you lack a tool for a domain below; delegate to the owning seat. Details: specialists/<id>.md.\n\n| Seat | Owns | Do not send |\n|---|---|---|';
const LEGACY_TOOLS_MD_TABLE_RE = new RegExp(
  `^${LEGACY_TOOLS_MD_HEADER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n(?:\\| \`[^\`|\\n]+\` \\| [^\\n]+ \\| [^\\n]+ \\|)(?:\\n\\| \`[^\`|\\n]+\` \\| [^\\n]+ \\| [^\\n]+ \\|)*(?:\\n{1,2}\\(\\+\\d+ more; see specialists\\/\\))?$`,
);
const SPECIALIST_TABLE_ROW_RE = /^\| `[^`|\n]+` \| .+ \| .+ \|$/;
const SPECIALIST_MORE_LINE_RE = /^\(\+\d+ more; see specialists\/\)$/;
const SPECIALIST_TABLE_SEP_RE = /^\|(?:\s*-+\s*\|){3}$/;
export const BINDINGS_FILE = 'bindings.local.json5';
/** A specialist channel is always under the spoke's one bot: the same account as main. */
export const CHANNEL_ACCOUNT = 'default';
const CHANNEL_PROVIDERS = Object.freeze(['msteams', 'mattermost']);
const LOOPBACK_MCP = /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-z][a-z0-9-]*$/;
const REVIEW_LANE_MODEL = 'litellm/reviewer';
const CODING_TAIL = 'litellm/default';
const BACKPLANE_DENY = Object.freeze(['message', 'exec', 'process', 'gateway']);
const MEMORY_TOOLS = Object.freeze(['memory_search', 'memory_get', 'mempalace__*', 'rag__*']);
// Platform file handoff. Every specialist seat gets these, including a seat with no workspace.
// Keep identical to services/control-api/src/specialists.js HANDOFF_TOOLS. compose-config unions
// the same names into pack seats; this list is what a later reconcile writes back.
const HANDOFF_TOOLS = Object.freeze(['artifact_publish', 'artifact_office_package']);
const SESSION_TOOLS = Object.freeze([
  'sessions_spawn',
  'sessions_send',
  'sessions_yield',
  'agents_list',
]);
// Built-in and plugin tools when skills include website-module. Not extraTools.
// No site publish or rollback tool. Keep identical to control-api specialists.js.
const WEBSITE_MODULE_SKILL = 'website-module';
const WEBSITE_MODULE_TOOLS = Object.freeze([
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
// Built-in and plugin tools for a seat whose skills include pageforge-module.
// Keep identical to services/control-api/src/specialists.js.
const PAGEFORGE_MODULE_SKILL = 'pageforge-module';
const PAGEFORGE_MODULE_TOOLS = Object.freeze(['edit', 'ls', 'view_image', 'brand_profile_get']);
// Hub Firecrawl tools for every seat, not only website-module.
// Keep identical to services/control-api/src/firecrawl-contract.js FIRECRAWL_TOOLS.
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
/**
 * Table-driven data domains for runtime specialists (Cohort Engine PRD F1, ADR-020).
 * Keep byte-identical to services/control-api/src/specialists.js DATA_DOMAINS.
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
const DOMAIN_SERVERS = Object.freeze([
  ...new Set(
    Object.values(DATA_DOMAINS)
      .map((d) => d.server)
      .filter(Boolean),
  ),
]);
// Explicit manifest grants; akaunting/* extraTools is redundant once books is granted.
export const AKAUNTING_TOOLS = Object.freeze([
  ...DATA_DOMAINS.books.readTools,
  ...DATA_DOMAINS.books.writeTools,
  ...DATA_DOMAINS.books.deleteTools,
]);
export const MERCURY_TOOLS = DATA_DOMAINS.bank.readTools;
const PLANKA_READ_TOOLS = Object.freeze([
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
// Per-seat Planka identity (D13): once Control API reports the seat active, the own client gets SEAT_READ_TOOLS
// + SEAT_WRITE_TOOLS (mcp-planka SEAT_TOOLS). Shared PLANKA_READ_TOOLS above stay for compatibility. Keep identical to control-api.
const SEAT_READ_TOOLS = Object.freeze(['planka_status', 'planka_get_card', 'planka_list_lists']);
const SEAT_WRITE_TOOLS = Object.freeze([
  'planka_move_card',
  'planka_create_comment',
  'planka_create_card',
]);
/** Role-specific read-only tools for dependency-steward (brightwire-ai/axle#2412). Keep identical to control-api specialists.js. */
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
const SPECIALIST_DOC_TOOL = /^(?:sharepoint|gdrive)-[a-z][a-z0-9-]{0,30}(?:__\*|\*)$/;
const PACK_SEAT_BOOTSTRAP = 16_000;
const OPENCLAW_BOOTSTRAP_DEFAULT = 20_000;

function laneModel(spec) {
  if (spec?.modelTier === 'review') return spec.laneModel || REVIEW_LANE_MODEL;
  if (spec?.modelTier === 'max') return spec.laneModel || MAX_TIER_MODEL;
  return spec?.modelTail || CODING_TAIL;
}

/** True when the Control API reports this row's own Planka user active and the live spec still holds it. */
export function plankaSeatActive(row) {
  return Boolean(row?.spec?.plankaSeat && row?.plankaSeat?.status === 'active');
}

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

export function projectIndex(rows) {
  const specialists = {};
  for (const row of rows) {
    const spec = row.spec || row;
    const id = row.id || spec.id;
    if (!id) continue;
    const owns = spec.laneContract?.owns || spec.description || spec.delegate || spec.name || id;
    const doesNotOwn = spec.laneContract?.doesNotOwn || '';
    const handoffRule = spec.laneContract?.handoffRule || spec.delegate || '';
    specialists[id] = {
      status: row.status,
      modelTier: spec.modelTier,
      modelTail: spec.modelTail || CODING_TAIL,
      laneModel: spec.laneModel || null,
      name: spec.name || id,
      owns,
      ...(doesNotOwn ? { doesNotOwn } : {}),
      ...(handoffRule ? { handoffRule } : {}),
      ...(Array.isArray(spec.exclusiveDomains) && spec.exclusiveDomains.length
        ? { exclusiveDomains: [...spec.exclusiveDomains] }
        : {}),
    };
  }
  return { version: 1, specialists };
}

function replySignature(spec) {
  return `— ${spec.identity?.name || spec.name}`;
}

function channelPlace(channel) {
  if (!channel) return '';
  const where = channel.provider === 'msteams' ? 'Teams' : 'Mattermost';
  return channel.label
    ? `${where} ${channel.label}`
    : `one ${where} ${channel.kind === 'group' ? 'group chat' : 'channel'}`;
}

/** Keep identical to control-api platformSoulLayers. */
function soulLead(spec) {
  return spec?.channel
    ? `You are a specialist on this spoke. People reach you directly in ${channelPlace(spec.channel)}, routed to you under the spoke's one bot. Everywhere else people talk to main. Replies there come from the same bot as main, so end every reply in that channel with "${replySignature(spec)}". You do not post in any other channel. You act with your own data access only: you do not have the delegated Microsoft Graph identity of the person writing to you.`
    : 'You are a specialist on this spoke. People talk to main. You do not post in chat channels.';
}

function platformSoul(spec) {
  return [
    soulLead(spec),
    'Do the work you were delegated. Leave the result where main can read it. Do not invent tools or data access.',
    'Results that belong on a board go on the card.',
    `Specialty: ${spec.name}. ${spec.delegate || ''}`.trim(),
  ].join('\n\n');
}

function renderIdentity(spec) {
  const id = spec.identity || { name: spec.name };
  const lines = ['# IDENTITY', '', `- Name: ${id.name}`, `- agentId: \`${spec.id}\``];
  if (id.theme) lines.push(`- Theme: ${id.theme}`);
  if (id.emoji) lines.push(`- Emoji: ${id.emoji}`);
  if (spec.channel)
    lines.push(`- In your bound channel, end every reply with ${replySignature(spec)}`);
  lines.push('');
  return lines.join('\n');
}

function renderMemory(spec) {
  return `# MEMORY\n\nNo notes yet. Record durable facts about ${spec.name}'s work here.\n`;
}

export function renderSpecialistsMd(rows) {
  const header =
    '# Specialists\n\nRead this at session start. Delegate with sessions_send so the seat keeps its own memory. Spawn only when the block says the seat may be spawned. A seat with a Channel line also answers people in that one channel; send them there for its work.\n\n';
  const blocks = [];
  for (const row of rows) {
    const spec = row.spec;
    const docs = (spec.dataAccess || []).filter((d) => Boolean(DATA_DOMAINS[d]?.server));
    const reads = docs.length ? docs.join(', ') : 'workspace';
    const spawn = (spec.canSpawn || []).length
      ? `May spawn ${spec.canSpawn.join(', ')}.`
      : 'Do not spawn this seat for its own data; sessions_send keeps its memory.';
    const channel =
      row.channelBound && spec.channel
        ? `\nChannel: ${channelPlace(spec.channel)} (bound to this seat).`
        : '';
    blocks.push(
      `## ${spec.id}\nWhen: ${spec.description}\nDelegate: ${spec.delegate || ''}\nReads: ${reads}. Lane: ${spec.modelTier || 'plan'}. ${spawn}${channel}`,
    );
  }
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  let text = header + blocks.join('\n\n') + '\n';
  if (text.length <= SPECIALISTS_MD_MAX) return text;
  const short = blocks.map((b) => b.split('\n').slice(0, 3).join('\n'));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  text = header + short.join('\n\n') + '\n';
  return text.length <= SPECIALISTS_MD_MAX ? text : `${text.slice(0, SPECIALISTS_MD_MAX - 1)}\n`;
}

function compactCell(text, max) {
  const clean = String(text || '')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;:,\s]+$/, '');
  if (!clean) return '-';
  if (clean.length <= max) return clean;
  if (max <= 1) return clean.slice(0, max);
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function ownsAndDoNot(spec) {
  if (spec?.laneContract?.owns && spec?.laneContract?.doesNotOwn) {
    return { owns: spec.laneContract.owns, doNot: spec.laneContract.doesNotOwn };
  }
  const desc = String(spec?.description || '').trim();
  const idx = desc.search(/\bdo not\b/i);
  if (idx >= 0) {
    const owns = desc
      .slice(0, idx)
      .replace(/^send\s+/i, '')
      .trim();
    const doNot = desc
      .slice(idx)
      .replace(/^do not\s+(?:send\s+)?/i, '')
      .trim();
    return { owns: owns || spec.name || spec.id, doNot: doNot || 'other domains' };
  }
  return { owns: desc || spec.name || spec.id, doNot: 'other domains' };
}

/**
 * Auto-injected, compaction-proof Specialist Directory rendered inside main's AGENTS.md.
 * OpenClaw 2026.10.35 retired TOOLS.md from WORKSPACE_BOOTSTRAP_FILENAMES and merges it into
 * AGENTS.md during `doctor --fix`, so AGENTS.md is the per-turn bootstrap surface across all
 * session types. Returns '' when no runtime specialists are active so no frozen empty-roster
 * block is emitted.
 * Single 3-column table + 1-line anti-refusal rule, <= 95 chars/row and <= 1,500 chars total
 * (including marker lines) for 12 seats.
 */
export function renderSpecialistDirectory(rows) {
  if (!rows.length) return '';
  const header =
    '## Specialists\n\nNever say you lack a tool for a domain below; delegate to the owning seat. Details: specialists/<id>.md.\n\n| Seat | Owns | Do not send |\n|---|---|---|\n';
  const maxBody =
    SPECIALIST_DIRECTORY_MAX -
    SPECIALIST_DIRECTORY_START.length -
    SPECIALIST_DIRECTORY_END.length -
    2;
  const lines = [];
  for (const row of rows) {
    const spec = row.spec;
    const { owns, doNot } = ownsAndDoNot(spec);
    const prefix = `| \`${spec.id}\` | `;
    const sep = ' | ';
    const suffix = ' |';
    const avail = Math.max(
      4,
      SPECIALIST_DIRECTORY_ROW_MAX - prefix.length - sep.length - suffix.length,
    );
    const ownsMax = Math.max(2, Math.ceil(avail * 0.55));
    const doNotMax = Math.max(2, avail - ownsMax);
    lines.push(
      `${prefix}${compactCell(owns, ownsMax)}${sep}${compactCell(doNot, doNotMax)}${suffix}`,
    );
  }
  const full = `${header}${lines.join('\n')}\n`;
  if (full.length <= maxBody) return full;
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const remaining = lines.length - (i + 1);
    const footer = remaining > 0 ? `\n(+${remaining} more; see specialists/)\n` : '\n';
    const candidate = `${header}${[...kept, lines[i]].join('\n')}${footer}`;
    if (candidate.length > maxBody) break;
    kept.push(lines[i]);
  }
  const omitted = lines.length - kept.length;
  const tail = omitted > 0 ? `\n(+${omitted} more; see specialists/)\n` : '\n';
  return `${header}${kept.join('\n')}${tail}`;
}

export function renderSpecialistDirectoryBlock(rows) {
  const body = renderSpecialistDirectory(rows);
  if (!body) return '';
  return `${SPECIALIST_DIRECTORY_START}\n${body}${SPECIALIST_DIRECTORY_END}\n`;
}

/** True only for legacy sidecar-rendered TOOLS.md content; never matches user-authored notes. */
export function isSidecarToolsMd(content) {
  if (typeof content !== 'string') return false;
  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;
  return normalized === LEGACY_TOOLS_MD_EMPTY || LEGACY_TOOLS_MD_TABLE_RE.test(normalized);
}

function splitLinesPreserveEol(text) {
  if (!text) return [];
  const tokens = [];
  let pos = 0;
  while (pos < text.length) {
    let nlIdx = -1;
    let eolLen = 0;
    for (let i = pos; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\r') {
        nlIdx = i;
        eolLen = text[i + 1] === '\n' ? 2 : 1;
        break;
      }
      if (ch === '\n') {
        nlIdx = i;
        eolLen = 1;
        break;
      }
    }
    if (nlIdx < 0) {
      tokens.push({ raw: text.slice(pos), text: text.slice(pos), eol: '' });
      break;
    }
    const lineText = text.slice(pos, nlIdx);
    const eol = text.slice(nlIdx, nlIdx + eolLen);
    tokens.push({ raw: lineText + eol, text: lineText, eol });
    pos = nlIdx + eolLen;
  }
  return tokens;
}

function applySurgicalRemovals(tokens, removed) {
  const n = tokens.length;
  const drop = removed.slice();
  const isBlank = (idx) => tokens[idx].text.trim() === '';

  // Step A: drop blank lines bounded on both sides by removed tokens.
  let i = 0;
  while (i < n) {
    if (!drop[i] && isBlank(i)) {
      let j = i;
      while (j < n && !drop[j] && isBlank(j)) j++;
      if (i > 0 && drop[i - 1] && j < n && drop[j]) {
        for (let k = i; k < j; k++) drop[k] = true;
      }
      i = j;
    } else {
      i++;
    }
  }

  // Step B: collapse excess blank lines strictly adjacent to removed runs.
  i = 0;
  while (i < n) {
    if (!drop[i]) {
      i++;
      continue;
    }
    const rStart = i;
    while (i < n && drop[i]) i++;
    const rEnd = i;

    let leftBlankStart = rStart;
    while (leftBlankStart > 0 && !drop[leftBlankStart - 1] && isBlank(leftBlankStart - 1)) {
      leftBlankStart--;
    }
    let rightBlankEnd = rEnd;
    while (rightBlankEnd < n && !drop[rightBlankEnd] && isBlank(rightBlankEnd)) {
      rightBlankEnd++;
    }

    if (leftBlankStart === 0 || rightBlankEnd === n) {
      for (let k = leftBlankStart; k < rightBlankEnd; k++) drop[k] = true;
    } else {
      const adjBlanks = [];
      for (let k = leftBlankStart; k < rStart; k++) adjBlanks.push(k);
      for (let k = rEnd; k < rightBlankEnd; k++) adjBlanks.push(k);
      for (let b = 1; b < adjBlanks.length; b++) drop[adjBlanks[b]] = true;
    }
  }

  let out = '';
  for (let idx = 0; idx < n; idx++) {
    if (!drop[idx]) out += tokens[idx].raw;
  }
  return out;
}

function advanceFence(fence, line) {
  const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  const closeMatch = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (!fence && openMatch) return { marker: openMatch[1][0], length: openMatch[1].length };
  if (
    fence &&
    closeMatch &&
    closeMatch[1][0] === fence.marker &&
    closeMatch[1].length >= fence.length
  ) {
    return null;
  }
  return fence;
}

function isWellFormedManagedDirectoryBody(bodyLines) {
  let idx = 0;
  while (idx < bodyLines.length && bodyLines[idx].trim() === '') idx++;
  if (idx >= bodyLines.length || !/^##\s+Specialists\s*$/.test(bodyLines[idx])) return false;
  idx++;
  while (idx < bodyLines.length && bodyLines[idx].trim() === '') idx++;
  if (
    idx < bodyLines.length &&
    bodyLines[idx] !== '| Seat | Owns | Do not send |' &&
    /^Never say you lack a tool\b/i.test(bodyLines[idx])
  ) {
    idx++;
    while (idx < bodyLines.length && bodyLines[idx].trim() === '') idx++;
  }
  if (idx + 1 >= bodyLines.length) return false;
  if (bodyLines[idx] !== '| Seat | Owns | Do not send |') return false;
  if (!SPECIALIST_TABLE_SEP_RE.test(bodyLines[idx + 1])) return false;
  idx += 2;
  let rowCount = 0;
  while (idx < bodyLines.length && SPECIALIST_TABLE_ROW_RE.test(bodyLines[idx])) {
    rowCount++;
    idx++;
  }
  if (rowCount === 0) return false;
  if (idx < bodyLines.length && SPECIALIST_MORE_LINE_RE.test(bodyLines[idx])) {
    idx++;
  } else if (
    idx + 1 < bodyLines.length &&
    bodyLines[idx].trim() === '' &&
    SPECIALIST_MORE_LINE_RE.test(bodyLines[idx + 1])
  ) {
    idx += 2;
  }
  while (idx < bodyLines.length && bodyLines[idx].trim() === '') idx++;
  return idx === bodyLines.length;
}

/**
 * Strip legacy sidecar-authored Specialist Directory blocks merged into AGENTS.md by OpenClaw
 * `doctor --fix` under `### Local notes (migrated from TOOLS.md)`. Preserves user-authored notes,
 * fenced code examples, CRLF line endings on untouched lines, blank lines inside fences, and any
 * unrelated `## Tools` section.
 */
export function stripLegacyMigratedSpecialistBlock(content) {
  if (typeof content !== 'string' || !content.includes(LEGACY_MIGRATED_SUBSECTION_HEADING)) {
    return content;
  }
  const tokens = splitLinesPreserveEol(content);
  const removed = new Array(tokens.length).fill(false);
  const headerLines = LEGACY_TOOLS_MD_HEADER.split('\n');
  const emptyLines = LEGACY_TOOLS_MD_EMPTY.split('\n');
  const strippedToolsHeadings = new Set();
  let currentToolsHeadingIdx = -1;
  let fence = null;
  let changed = false;
  let i = 0;

  while (i < tokens.length) {
    const line = tokens[i].text;
    if (fence) {
      fence = advanceFence(fence, line);
      i++;
      continue;
    }
    const nextFence = advanceFence(fence, line);
    if (nextFence) {
      fence = nextFence;
      i++;
      continue;
    }
    if (/^##\s+Tools\s*#*\s*$/i.test(line)) {
      currentToolsHeadingIdx = i;
      i++;
      continue;
    }
    if (/^#{1,2}\s+/.test(line) || line.trim() === SPECIALIST_DIRECTORY_START) {
      currentToolsHeadingIdx = -1;
      i++;
      continue;
    }
    if (line.trim() === LEGACY_MIGRATED_SUBSECTION_HEADING) {
      // Subsection may contain `# Specialists` (H1) pasted by doctor --fix, so only stop at
      // H2/H3 headings, a managed directory marker, or EOF outside code fences.
      let j = i + 1;
      let subFence = null;
      while (j < tokens.length) {
        const sl = tokens[j].text;
        if (!subFence && (/^#{2,3}\s+/.test(sl) || sl.trim() === SPECIALIST_DIRECTORY_START)) {
          break;
        }
        subFence = advanceFence(subFence, sl);
        j++;
      }
      let subStripped = false;
      let k = i + 1;
      let scanFence = null;
      while (k < j) {
        const sl = tokens[k].text;
        if (scanFence) {
          scanFence = advanceFence(scanFence, sl);
          k++;
          continue;
        }
        const nextScanFence = advanceFence(scanFence, sl);
        if (nextScanFence) {
          scanFence = nextScanFence;
          k++;
          continue;
        }
        if (
          k + emptyLines.length <= j &&
          emptyLines.every((expected, off) => tokens[k + off].text === expected)
        ) {
          for (let off = 0; off < emptyLines.length; off++) removed[k + off] = true;
          subStripped = true;
          k += emptyLines.length;
          continue;
        }
        if (
          k + headerLines.length <= j &&
          headerLines.every((expected, off) => tokens[k + off].text === expected)
        ) {
          let m = k + headerLines.length;
          let rowCount = 0;
          while (m < j && SPECIALIST_TABLE_ROW_RE.test(tokens[m].text)) {
            rowCount++;
            m++;
          }
          if (rowCount > 0) {
            if (m < j && SPECIALIST_MORE_LINE_RE.test(tokens[m].text)) {
              m += 1;
            } else if (
              m + 1 < j &&
              tokens[m].text === '' &&
              SPECIALIST_MORE_LINE_RE.test(tokens[m + 1].text)
            ) {
              m += 2;
            }
            for (let idx = k; idx < m; idx++) removed[idx] = true;
            subStripped = true;
            k = m;
            continue;
          }
        }
        k++;
      }
      if (subStripped) {
        changed = true;
        if (currentToolsHeadingIdx >= 0) strippedToolsHeadings.add(currentToolsHeadingIdx);
        let hasRemainingBody = false;
        for (let idx = i + 1; idx < j; idx++) {
          if (!removed[idx] && tokens[idx].text.trim() !== '') {
            hasRemainingBody = true;
            break;
          }
        }
        if (!hasRemainingBody) {
          removed[i] = true;
          for (let idx = i + 1; idx < j; idx++) removed[idx] = true;
        }
      }
      i = j;
      continue;
    }
    i++;
  }

  if (!changed) return content;

  // Drop an enclosing `## Tools` heading only if stripping inside that specific section left
  // its entire body empty. Never touch unrelated empty `## Tools` headings.
  for (const toolsIdx of strippedToolsHeadings) {
    let m = toolsIdx + 1;
    let sectionFence = null;
    let hasBody = false;
    while (m < tokens.length) {
      const sl = tokens[m].text;
      if (
        !removed[m] &&
        !sectionFence &&
        (/^#{1,2}\s+/.test(sl) || sl.trim() === SPECIALIST_DIRECTORY_START)
      ) {
        break;
      }
      if (!removed[m] && sl.trim() !== '') {
        hasBody = true;
        break;
      }
      if (!removed[m]) sectionFence = advanceFence(sectionFence, sl);
      m++;
    }
    if (!hasBody) {
      removed[toolsIdx] = true;
      for (let idx = toolsIdx + 1; idx < m; idx++) removed[idx] = true;
    }
  }

  return applySurgicalRemovals(tokens, removed);
}

/**
 * Update the sidecar-managed Specialist Directory block inside AGENTS.md, removing any legacy
 * `doctor --fix` migrated sidecar blocks. Only well-formed marker blocks outside code fences are
 * replaced; stray/orphan marker lines are dropped individually without deleting user content.
 * Idempotent and safe with empty rosters.
 */
export function syncSpecialistDirectoryInAgentsMd(existingContent, rows) {
  const raw = typeof existingContent === 'string' ? existingContent : '';
  const tokens = splitLinesPreserveEol(raw);
  const managedBlocks = [];
  const strayLines = new Set();
  let fence = null;
  let i = 0;

  while (i < tokens.length) {
    const line = tokens[i].text;
    if (fence) {
      fence = advanceFence(fence, line);
      i++;
      continue;
    }
    const nextFence = advanceFence(fence, line);
    if (nextFence) {
      fence = nextFence;
      i++;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === SPECIALIST_DIRECTORY_START) {
      let matchedEnd = -1;
      let k = i + 1;
      while (k < tokens.length) {
        const sl = tokens[k].text;
        if (advanceFence(null, sl)) break;
        const sTrim = sl.trim();
        if (sTrim === SPECIALIST_DIRECTORY_START) break;
        if (sTrim === SPECIALIST_DIRECTORY_END) {
          const bodyLines = tokens.slice(i + 1, k).map((t) => t.text);
          if (isWellFormedManagedDirectoryBody(bodyLines)) {
            matchedEnd = k + 1;
          }
          break;
        }
        k++;
      }
      if (matchedEnd > i) {
        managedBlocks.push({ start: i, end: matchedEnd });
        i = matchedEnd;
        continue;
      }
      strayLines.add(i);
      i++;
      continue;
    }
    if (trimmed === SPECIALIST_DIRECTORY_END) {
      strayLines.add(i);
      i++;
      continue;
    }
    i++;
  }

  const block = renderSpecialistDirectoryBlock(rows);
  if (managedBlocks.length === 0 && strayLines.size === 0) {
    const cleaned = stripLegacyMigratedSpecialistBlock(raw);
    if (cleaned === raw && !block) return raw;
    const parts = [cleaned.trimEnd(), block.trimEnd()].filter(Boolean);
    return parts.length ? `${parts.join('\n\n')}\n` : '';
  }

  if (managedBlocks.length === 0) {
    const removed = new Array(tokens.length).fill(false);
    for (const idx of strayLines) removed[idx] = true;
    const withoutStrays = applySurgicalRemovals(tokens, removed);
    const cleaned = stripLegacyMigratedSpecialistBlock(withoutStrays);
    const parts = [cleaned.trimEnd(), block.trimEnd()].filter(Boolean);
    return parts.length ? `${parts.join('\n\n')}\n` : '';
  }

  const primary = managedBlocks[0];
  const beforeTokens = tokens.slice(0, primary.start);
  const beforeRemoved = new Array(beforeTokens.length).fill(false);
  for (const idx of strayLines) {
    if (idx < primary.start) beforeRemoved[idx] = true;
  }
  const rawBefore = applySurgicalRemovals(beforeTokens, beforeRemoved);

  const afterTokens = tokens.slice(primary.end);
  const afterRemoved = new Array(afterTokens.length).fill(false);
  for (const idx of strayLines) {
    if (idx >= primary.end) afterRemoved[idx - primary.end] = true;
  }
  for (const extra of managedBlocks.slice(1)) {
    for (let idx = extra.start; idx < extra.end; idx++) {
      afterRemoved[idx - primary.end] = true;
    }
  }
  const rawAfter = applySurgicalRemovals(afterTokens, afterRemoved);

  const before = stripLegacyMigratedSpecialistBlock(rawBefore);
  const after = stripLegacyMigratedSpecialistBlock(rawAfter);
  const trimmedAfter = after.replace(/^(?:[^\S\r\n]*(?:\r\n|\n|\r))+/, '').trimEnd();
  const parts = [before.trimEnd(), block.trimEnd(), trimmedAfter].filter(Boolean);
  return parts.length ? `${parts.join('\n\n')}\n` : '';
}

/**
 * Atomically sync the Specialist Directory block in an AGENTS.md file using a temp file in the
 * same directory + rename, preserving file mode and retrying if content changes concurrently.
 */
export async function syncAgentsMdFile(filePath, rows, { maxRetries = 3, beforeRename } = {}) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    let existing = null;
    let mode;
    try {
      const st = await fs.stat(filePath);
      mode = st.mode & 0o777;
      existing = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      existing = null;
      mode = 0o640;
    }
    if (existing === null && !rows.length) return { changed: false };
    const next = syncSpecialistDirectoryInAgentsMd(existing ?? '', rows);
    if (existing !== null && existing === next) return { changed: false };
    const dir = dirname(filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o750 });
    const tmp = join(
      dir,
      `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      await fs.writeFile(tmp, next, { mode });
      await fs.chmod(tmp, mode);
      if (typeof beforeRename === 'function') {
        await beforeRename({ tmp, filePath, attempt });
      }
      let latest = null;
      try {
        latest = await fs.readFile(filePath, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (latest !== existing) {
        await fs.unlink(tmp).catch(() => {});
        continue;
      }
      await fs.rename(tmp, filePath);
      return { changed: true, attempts: attempt + 1 };
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }
  log.warn('specialists: AGENTS.md changed concurrently during sync; skipping write', {
    path: filePath,
  });
  return { changed: false, skippedConcurrent: true };
}

/** Detailed per-seat playbook written to workspace/main/specialists/<id>.md (read on demand). */
export function renderSpecialistDetailMd(row) {
  const spec = row.spec;
  const docs = (spec.dataAccess || []).filter((d) => Boolean(DATA_DOMAINS[d]?.server));
  const reads = docs.length ? docs.join(', ') : 'workspace';
  const exclusive = (spec.exclusiveDomains || []).length
    ? spec.exclusiveDomains.join(', ')
    : 'none';
  const spawn = (spec.canSpawn || []).length
    ? `May spawn ${spec.canSpawn.join(', ')}.`
    : 'Do not spawn this seat for its own data; sessions_send keeps its memory.';
  const lines = [
    `# ${spec.id}`,
    '',
    `- Name: ${spec.name || spec.id}`,
    `- When: ${spec.description || ''}`,
    `- Delegate: ${spec.delegate || ''}`,
    `- Reads: ${reads}`,
    `- Exclusive domains: ${exclusive}`,
    `- Lane: ${spec.modelTier || 'plan'}`,
    `- Spawn: ${spawn}`,
  ];
  if (row.channelBound && spec.channel) {
    lines.push(`- Channel: ${channelPlace(spec.channel)} (bound to this seat)`);
  }
  if (spec.laneContract) {
    lines.push(
      '',
      '## Lane contract',
      `- Owns: ${spec.laneContract.owns}`,
      `- Does not own: ${spec.laneContract.doesNotOwn}`,
      `- Handoff rule: ${spec.laneContract.handoffRule}`,
      `- Tool posture: ${spec.laneContract.toolPosture}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function activeClaimsOf(projected) {
  const out = [];
  for (const row of projected) {
    const ownerId = row.spec.id;
    for (const domain of row.spec.exclusiveDomains || []) {
      const def = DATA_DOMAINS[domain];
      if (!def?.server || def.exclusivity === 'none') continue;
      out.push({ ownerId, domain, server: def.server, exclusivity: def.exclusivity, def });
    }
  }
  return out;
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

function siblingHasReadGrantForClaim(spec, claim) {
  if (claim.exclusivity !== 'exclusive-write') return false;
  for (const d of spec.dataAccess || []) {
    const def = DATA_DOMAINS[d];
    if (def?.server === claim.server && !def.projectWriteByDefault) return true;
  }
  const reads = serverReadTools(claim.server);
  for (const t of spec.extraTools || []) {
    const [server, tool] = t.split('/');
    if (server === claim.server && reads.has(tool)) return true;
  }
  return false;
}

/**
 * Pack persona read grant on an exclusive-write claim: the persona's pack allow (including entries a
 * previous reconcile removed) names the claimed server's wildcard or one of its read tools. Owner-scoped
 * clients (<server>-<owner>__*) and a bare "*" allow do not count. Exclusive-all claims never keep reads.
 */
function packPersonaHasReadGrantForClaim(tools, prevRemovedAllow, claim) {
  if (claim.exclusivity !== 'exclusive-write') return false;
  const allow = [
    ...(isPlainObject(tools) && Array.isArray(tools.allow) ? tools.allow : []),
    ...(Array.isArray(prevRemovedAllow) ? prevRemovedAllow : []),
  ];
  const reads = serverReadTools(claim.server);
  for (const item of allow) {
    if (typeof item !== 'string') continue;
    const m = /^([a-z0-9-]+)(?:__|\/)(.+)$/.exec(item);
    if (!m || m[1] !== claim.server) continue;
    if (m[2] === '*' || reads.has(m[2])) return true;
  }
  return false;
}

function deniesForNonOwner(
  agentId,
  claims,
  { siblingSpec = null, hasReadGrant = null, exposeWriteTools = false } = {},
) {
  const out = new Set();
  for (const claim of claims) {
    if (claim.ownerId === agentId) continue;
    out.add(`${claim.server}-${claim.ownerId}__*`);
    out.add(`${claim.server}-${claim.ownerId}/*`);
    const keepsRead = siblingSpec
      ? siblingHasReadGrantForClaim(siblingSpec, claim)
      : typeof hasReadGrant === 'function' && hasReadGrant(claim);
    if (keepsRead) {
      // Write tools stay visible only when specialist redirects are explicitly enabled so
      // policy-engine before_tool_call can block and redirect to the owning seat. When redirects
      // are off (default), keep claimed write tools denied (fail-closed). Delete tools, denied
      // tools, and the owner client stay denied either way.
      const restricted = [
        ...(exposeWriteTools === true ? [] : claim.def.writeTools),
        ...claim.def.deleteTools,
        ...claim.def.deniedTools,
      ];
      for (const tool of restricted) {
        out.add(`${claim.server}__${tool}`);
        out.add(`${claim.server}/${tool}`);
      }
    } else {
      out.add(`${claim.server}__*`);
      out.add(`${claim.server}/*`);
    }
  }
  return [...out].sort();
}

function allowMatchesManagedDenies(entry, denyPatterns) {
  if (typeof entry !== 'string' || entry === '*') return false;
  if (denyPatterns.includes(entry)) return true;
  for (const pat of denyPatterns) {
    if (pat.endsWith('__*')) {
      const prefix = pat.slice(0, -1);
      if (entry.startsWith(prefix)) return true;
    } else if (pat.endsWith('/*')) {
      const prefix = pat.slice(0, -1);
      if (entry.startsWith(prefix)) return true;
    }
  }
  return false;
}

function reconcilePersonaTools(
  existingTools,
  prevManagedDenies = [],
  nextManagedDenies = [],
  prevManagedRemovedAllow = [],
) {
  const hadTools = isPlainObject(existingTools);
  const hadDeny = hadTools && Array.isArray(existingTools.deny);
  const prevDeny = hadDeny ? existingTools.deny : [];
  const prevManagedSet = new Set(prevManagedDenies);
  const baseDeny = prevDeny.filter((d) => !prevManagedSet.has(d));
  const baseDenySet = new Set(baseDeny);
  // Only track denies added by the sidecar; never claim ownership of pre-existing
  // pack-authored denies so toggling specialistRedirects or retiring a seat preserves them.
  const ownedManagedDenies = nextManagedDenies.filter((d) => !baseDenySet.has(d));
  const nextDeny = [...new Set([...baseDeny, ...ownedManagedDenies])];

  const nextTools = hadTools ? { ...existingTools } : {};
  if (nextDeny.length || hadDeny) nextTools.deny = nextDeny;
  else delete nextTools.deny;

  let nextRemovedAllow = [];
  if (hadTools && Array.isArray(existingTools.allow) && !existingTools.allow.includes('*')) {
    const restored = [...new Set([...existingTools.allow, ...prevManagedRemovedAllow])];
    const kept = [];
    for (const item of restored) {
      if (nextManagedDenies.length && allowMatchesManagedDenies(item, nextManagedDenies)) {
        nextRemovedAllow.push(item);
      } else {
        kept.push(item);
      }
    }
    nextRemovedAllow = [...new Set(nextRemovedAllow)].sort();
    nextTools.allow = kept;
  }

  const toolsOut =
    !hadTools && !nextDeny.length
      ? null
      : Object.keys(nextTools).length === 1 &&
          Array.isArray(nextTools.deny) &&
          !nextTools.deny.length &&
          prevManagedDenies.length > 0 &&
          !hadDeny
        ? null
        : nextTools;
  const cleanEmpty =
    toolsOut &&
    Object.keys(toolsOut).length === 1 &&
    Array.isArray(toolsOut.deny) &&
    !toolsOut.deny.length &&
    prevManagedDenies.length > 0 &&
    !baseDeny.length &&
    !Array.isArray(existingTools?.allow)
      ? null
      : toolsOut;
  return {
    tools: cleanEmpty,
    managedDenies: ownedManagedDenies,
    managedRemovedAllow: nextRemovedAllow,
  };
}

export async function readSpawnIndex(overlayDir) {
  try {
    const text = await fs.readFile(join(overlayDir, SPECIALISTS_FILE), 'utf8');
    const doc = text.trim() ? parseJson5(text) : {};
    return doc?.specialists && typeof doc.specialists === 'object' ? doc.specialists : {};
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

async function readJson5(path, fallback) {
  try {
    const text = await fs.readFile(path, 'utf8');
    return text.trim() ? parseJson5(text) : fallback;
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
  await fs.rename(tmp, path);
}

function activeRows(rows) {
  return rows.filter((r) => r.status === 'active' && r.spec?.id);
}

async function installedSkill(packDir, name) {
  const direct = join(packDir, 'skills', name, 'SKILL.md');
  try {
    await fs.access(direct);
    return true;
  } catch {
    /* groups */
  }
  const groups = join(packDir, 'groups');
  let names = [];
  try {
    names = await fs.readdir(groups);
  } catch {
    return false;
  }
  for (const g of names) {
    try {
      await fs.access(join(groups, g, 'skills', name, 'SKILL.md'));
      return true;
    } catch {
      /* next */
    }
  }
  return false;
}

async function filterSkills(packDir, names, known) {
  if (known) {
    const kept = names.filter((n) => known.has(n));
    return { kept, dropped: names.filter((n) => !known.has(n)) };
  }
  const kept = [];
  const dropped = [];
  for (const name of names) {
    if (await installedSkill(packDir, name)) kept.push(name);
    else dropped.push(name);
  }
  return { kept, dropped };
}

function connectedServers(base, overlayMcp) {
  const keys = new Set([
    ...Object.keys(base?.mcp?.servers || {}),
    ...Object.keys(overlayMcp || {}),
  ]);
  return keys;
}

/**
 * Apply one registry snapshot. `rows` are { id, status, spec }. Retired ids that
 * this registry knows are removed. Pack seats are never removed.
 */
export async function applySpecialistRegistry({
  rows,
  overlayDir,
  packDir = '',
  workspaceDir = '',
  baseConfig = null,
  floor = { enabled: false },
  mcpProxyPort = 0,
  limits = {},
  knownSkills = null,
  stateDir = '',
  verifyChannel = null,
  firecrawl = false,
  stripExclusiveTools = false,
  dropClaimedBaseClients = false,
  specialistRedirects = false,
}) {
  await awaitOverlayAdmission();
  const prevIndexDoc = await readJson5(join(overlayDir, SPECIALISTS_FILE), {});
  const prevManagedDenies = isPlainObject(prevIndexDoc?.managedDenies)
    ? prevIndexDoc.managedDenies
    : {};
  const prevManagedRemovedAllow = isPlainObject(prevIndexDoc?.managedRemovedAllow)
    ? prevIndexDoc.managedRemovedAllow
    : {};

  const index = projectIndex(rows);
  const active = activeRows(rows);
  const retiredIds = rows
    .filter((r) => r.status === 'retired')
    .map((r) => r.id || r.spec?.id)
    .filter(Boolean);

  const agentsPath = join(overlayDir, 'agents.local.json5');
  const agentsDoc = await readJson5(agentsPath, { entries: {} });
  const entries =
    agentsDoc.entries && typeof agentsDoc.entries === 'object' ? agentsDoc.entries : {};
  const packDoc = packDir
    ? await readJson5(join(packDir, 'defaults', 'agents.local.json5'), { entries: {} })
    : { entries: {} };
  const packIds = new Set(Object.keys(packDoc.entries || {}));
  const packAllow = Array.isArray(packDoc.entries?.main?.subagents?.allowAgents)
    ? packDoc.entries.main.subagents.allowAgents
    : Array.isArray(entries.main?.subagents?.allowAgents)
      ? entries.main.subagents.allowAgents.filter((id) => !index.specialists[id])
      : [];

  const droppedSkills = {};
  const droppedTools = {};
  const refusedPackIds = [];
  const patch = {};
  const servers = connectedServers(
    baseConfig,
    await readJson5(join(overlayDir, 'mcp.local.json5'), {}),
  );
  const mcpPatch = {};
  const mcpRemove = {};
  const projected = [];

  for (const row of active) {
    if (packIds.has(row.spec.id)) {
      refusedPackIds.push(row.spec.id);
      continue;
    }
    const spec = { ...row.spec };
    const filtered = await filterSkills(packDir, spec.skills || [], knownSkills);
    if (filtered.dropped.length) droppedSkills[spec.id] = filtered.dropped;
    spec.skills = filtered.kept;
    const wantedServers = new Set(
      (spec.dataAccess || []).map((d) => DATA_DOMAINS[d]?.server).filter(Boolean),
    );
    const perSeatServers = new Set([...wantedServers].map((s) => `${s}-${spec.id}`));
    const extra = [];
    const missing = [];
    for (const tool of spec.extraTools || []) {
      const server = tool.split('/')[0];
      if (
        servers.has(server) ||
        server === `sharepoint-${spec.id}` ||
        server === `gdrive-${spec.id}` ||
        perSeatServers.has(server)
      )
        extra.push(tool);
      else missing.push(tool);
    }
    if (missing.length) droppedTools[spec.id] = missing;
    spec.extraTools = extra;
    const seat = plankaSeatActive(row);
    patch[spec.id] = projectEntry(spec, { plankaSeat: seat && Boolean(mcpProxyPort), firecrawl });
    projected.push({ ...row, spec });
    // The seat's own Planka client: same loopback proxy, the seat's persona header, so mcp-planka uses the seat's key
    // (int--planka--<slug>--SEAT_<ID>_API_KEY) and never the tenant key. Gone as soon as the seat is not active.
    if (seat && mcpProxyPort) {
      const key = `planka-${spec.id}`;
      mcpPatch[key] = {
        url: `http://127.0.0.1:${mcpProxyPort}/mcp/planka`,
        transport: 'streamable-http',
        headers: { 'X-Axle-Persona': spec.id },
      };
      if (!LOOPBACK_MCP.test(mcpPatch[key].url))
        throw new Error('specialist mcp url must be loopback');
    } else {
      mcpRemove[`planka-${spec.id}`] = null;
    }
    for (const server of DOMAIN_SERVERS) {
      const key = `${server}-${spec.id}`;
      if (!wantedServers.has(server)) {
        mcpRemove[key] = null;
        continue;
      }
      if (!mcpProxyPort) continue;
      mcpPatch[key] = {
        url: `http://127.0.0.1:${mcpProxyPort}/mcp/${server}`,
        transport: 'streamable-http',
        headers: { 'X-Axle-Persona': spec.id },
      };
      if (!LOOPBACK_MCP.test(mcpPatch[key].url))
        throw new Error('specialist mcp url must be loopback');
    }
  }

  for (const id of retiredIds) {
    if (packIds.has(id) || id === 'main') continue;
    if (entries[id]) patch[id] = null;
    for (const server of [...DOMAIN_SERVERS, 'planka']) mcpRemove[`${server}-${id}`] = null;
  }

  const claims = stripExclusiveTools ? activeClaimsOf(projected) : [];
  const exposeWriteTools = stripExclusiveTools === true && specialistRedirects === true;
  const nextManagedDenies = {};
  const nextManagedRemovedAllow = {};

  // Strip claimed exclusive tools from sibling runtime seats (preserving read-only grants on exclusive-write).
  if (claims.length) {
    for (const row of projected) {
      const siblingDenies = deniesForNonOwner(row.spec.id, claims, {
        siblingSpec: row.spec,
        exposeWriteTools,
      });
      if (siblingDenies.length && patch[row.spec.id]?.tools) {
        patch[row.spec.id].tools.deny = [
          ...new Set([...(patch[row.spec.id].tools.deny || []), ...siblingDenies]),
        ];
      }
    }
  }

  if (dropClaimedBaseClients) {
    for (const claim of activeClaimsOf(projected)) {
      if (claim.exclusivity === 'exclusive-all') mcpRemove[claim.server] = null;
    }
  }

  const projectedIds = projected.map((r) => r.spec.id);
  const projectedIdSet = new Set(projectedIds);
  const retiredIdSet = new Set(retiredIds);

  if (entries.main && typeof entries.main === 'object') {
    const sub =
      entries.main.subagents && typeof entries.main.subagents === 'object'
        ? { ...entries.main.subagents }
        : {};
    const allow = [...new Set([...packAllow, ...projectedIds])];
    sub.allowAgents = allow;
    delete sub.model;
    const mainPatch = { subagents: sub };
    const haveAllow =
      entries.main.tools && Array.isArray(entries.main.tools.allow)
        ? entries.main.tools.allow
        : null;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (haveAllow && haveAllow.length) {
      const docTools = new Set();
      for (const row of projected) {
        for (const d of row.spec.dataAccess || []) {
          if (d === 'sharepoint' || d === 'gdrive') {
            docTools.add(`${d}-${row.spec.id}__*`);
            docTools.add(`${d}-${row.spec.id}/*`);
          }
        }
      }
      const next = new Set(
        haveAllow.filter(
          (t) => typeof t === 'string' && !(SPECIALIST_DOC_TOOL.test(t) && !docTools.has(t)),
        ),
      );
      for (const t of docTools) next.add(t);
      if (!haveAllow.includes('*')) for (const t of HANDOFF_TOOLS) next.add(t);
      mainPatch.tools = { ...entries.main.tools, allow: [...next].sort() };
    }

    const prevMainDenies = Array.isArray(prevManagedDenies.main) ? prevManagedDenies.main : [];
    const prevMainRemoved = Array.isArray(prevManagedRemovedAllow.main)
      ? prevManagedRemovedAllow.main
      : [];
    const wantedMainDenies = claims.length ? deniesForNonOwner('main', claims) : [];
    if (wantedMainDenies.length || prevMainDenies.length || prevMainRemoved.length) {
      const rec = reconcilePersonaTools(
        mainPatch.tools ?? entries.main.tools,
        prevMainDenies,
        wantedMainDenies,
        prevMainRemoved,
      );
      if (rec.tools === null) {
        if (entries.main.tools !== undefined) mainPatch.tools = null;
        else delete mainPatch.tools;
      } else {
        mainPatch.tools = rec.tools;
      }
      if (rec.managedDenies.length) nextManagedDenies.main = rec.managedDenies;
      if (rec.managedRemovedAllow.length) nextManagedRemovedAllow.main = rec.managedRemovedAllow;
    }
    patch.main = mainPatch;
  }

  // Strip claimed exclusive tools from every pack persona (e.g. engineering, reviewer) and restore on retire.
  for (const [pid, entry] of Object.entries(entries)) {
    if (pid === 'main' || projectedIdSet.has(pid) || retiredIdSet.has(pid)) continue;
    if (!isPlainObject(entry)) continue;
    const prevDenies = Array.isArray(prevManagedDenies[pid]) ? prevManagedDenies[pid] : [];
    const prevRemoved = Array.isArray(prevManagedRemovedAllow[pid])
      ? prevManagedRemovedAllow[pid]
      : [];
    // Shared read on exclusive-write (PRD D1/F3): a pack persona whose pack grants the claimed
    // server's reads keeps them. Claimed write tools stay visible only when specialistRedirects
    // is explicitly enabled so policy-engine before_tool_call can redirect; otherwise they stay
    // denied (fail-closed). Delete tools, denied tools, and the owner's client stay denied.
    const wantedDenies = claims.length
      ? deniesForNonOwner(pid, claims, {
          hasReadGrant: (claim) => packPersonaHasReadGrantForClaim(entry.tools, prevRemoved, claim),
          exposeWriteTools,
        })
      : [];
    if (!wantedDenies.length && !prevDenies.length && !prevRemoved.length) continue;
    const rec = reconcilePersonaTools(entry.tools, prevDenies, wantedDenies, prevRemoved);
    if (rec.managedDenies.length) nextManagedDenies[pid] = rec.managedDenies;
    if (rec.managedRemovedAllow.length) nextManagedRemovedAllow[pid] = rec.managedRemovedAllow;
    const beforeStr = JSON.stringify(entry.tools ?? null);
    const afterStr = JSON.stringify(rec.tools ?? null);
    if (beforeStr !== afterStr) {
      patch[pid] = { tools: rec.tools };
    }
  }

  const serializedClaims = activeClaimsOf(projected).map((c) => ({
    ownerId: c.ownerId,
    domain: c.domain,
    server: c.server,
    exclusivity: c.exclusivity,
    readTools: [...c.def.readTools],
    writeTools: [...c.def.writeTools],
    deleteTools: [...c.def.deleteTools],
    deniedTools: [...c.def.deniedTools],
  }));

  await writeJson(join(overlayDir, SPECIALISTS_FILE), {
    ...index,
    ...(serializedClaims.length ? { claims: serializedClaims } : {}),
    ...(Object.keys(nextManagedDenies).length ? { managedDenies: nextManagedDenies } : {}),
    ...(Object.keys(nextManagedRemovedAllow).length
      ? { managedRemovedAllow: nextManagedRemovedAllow }
      : {}),
  });

  if (Object.keys(patch).length) {
    const remove = {};
    const merge = {};
    for (const [id, body] of Object.entries(patch)) {
      if (body === null) remove[id] = null;
      else merge[id] = body;
    }
    if (Object.keys(remove).length) {
      await applyOverlayPatch({
        overlayDir,
        file: 'agents.local.json5',
        op: 'remove',
        patch: { entries: remove },
        limits,
        baseConfig,
        packKeys: ['subagents', 'tools'],
      });
    }
    if (Object.keys(merge).length) {
      await applyOverlayPatch({
        overlayDir,
        file: 'agents.local.json5',
        op: 'merge',
        patch: { entries: merge },
        limits,
        baseConfig,
        packKeys: ['subagents', 'tools'],
      });
    }
  }

  const mcpBefore = await readJson5(join(overlayDir, 'mcp.local.json5'), {});
  if (Object.keys(mcpPatch).length) {
    await applyOverlayPatch({
      overlayDir,
      file: 'mcp.local.json5',
      op: 'merge',
      patch: mcpPatch,
      baseConfig,
      packKeys: ['transport'],
    });
  }
  const mcpRemoveLive = {};
  const mcpDoc = await readJson5(join(overlayDir, 'mcp.local.json5'), {});
  for (const key of Object.keys(mcpRemove)) if (mcpDoc[key]) mcpRemoveLive[key] = null;
  if (Object.keys(mcpRemoveLive).length) {
    await applyOverlayPatch({
      overlayDir,
      file: 'mcp.local.json5',
      op: 'remove',
      patch: mcpRemoveLive,
      baseConfig,
      packKeys: ['transport'],
    });
  }

  const prevA2a = await readJson5(join(overlayDir, AGENT_TO_AGENT_FILE), {});
  const floorAllow = Array.isArray(floor?.allow) ? floor.allow : [];
  const allow = floorAllow.length
    ? [...new Set([...floorAllow, ...projectedIds])].sort()
    : floorAllow;
  const a2aDoc = {
    enabled: floor?.enabled === true,
    ...(floor?.enabled === true ? { allow } : {}),
  };
  await writeJson(join(overlayDir, AGENT_TO_AGENT_FILE), a2aDoc);
  const a2aChanged =
    Boolean(prevA2a.enabled) !== Boolean(a2aDoc.enabled) ||
    JSON.stringify([...(prevA2a.allow || [])].sort()) !==
      JSON.stringify([...(a2aDoc.allow || [])].sort());

  let mcpChanged = Object.keys(mcpRemoveLive).length > 0;
  for (const [key, body] of Object.entries(mcpPatch)) {
    const have = mcpBefore[key];
    if (
      !have ||
      have.url !== body.url ||
      have.transport !== body.transport ||
      have.headers?.['X-Axle-Persona'] !== body.headers['X-Axle-Persona']
    )
      mcpChanged = true;
  }

  const binding = await projectChannelBindings({
    overlayDir,
    rows,
    projected,
    packIds,
    verifyChannel,
  });

  const crons = [];
  for (const row of projected) for (const job of row.spec.crons || []) crons.push(job);
  await writeJson(join(overlayDir, SPECIALIST_CRONS_FILE), { crons });

  const files = [];
  const layers = await packSoulLayers(packDir);
  if (workspaceDir) {
    for (const row of projected) {
      // The seat is told about its channel only once the route is live.
      const seat = row.channelBound ? row.spec : { ...row.spec, channel: null };
      const written = await writeSeatFiles(workspaceDir, seat, layers, limits.bootstrapMaxChars);
      files.push(...written);
    }
    const writeIfChanged = async (rel, content) => {
      const path = join(workspaceDir, rel);
      await fs.mkdir(dirname(path), { recursive: true, mode: 0o750 });
      let prev = '';
      try {
        prev = await fs.readFile(path, 'utf8');
      } catch {
        /* new */
      }
      if (prev !== content) {
        await fs.writeFile(path, content, { mode: 0o640 });
        files.push(path);
      }
    };
    const md = renderSpecialistsMd(projected);
    for (const rel of ['SPECIALISTS.md', join('main', 'SPECIALISTS.md')]) {
      await writeIfChanged(rel, md);
    }
    for (const rel of ['TOOLS.md', join('main', 'TOOLS.md')]) {
      const toolsPath = join(workspaceDir, rel);
      let st = null;
      try {
        st = await fs.lstat(toolsPath);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (st?.isFile()) {
        const existingTools = await fs.readFile(toolsPath, 'utf8');
        if (isSidecarToolsMd(existingTools)) {
          await fs.unlink(toolsPath).catch(() => {});
        }
      }
    }
    for (const rel of ['AGENTS.md', join('main', 'AGENTS.md')]) {
      const agentsFilePath = join(workspaceDir, rel);
      const res = await syncAgentsMdFile(agentsFilePath, projected);
      if (res.changed) files.push(agentsFilePath);
    }
    for (const row of projected) {
      const detail = renderSpecialistDetailMd(row);
      for (const rel of [
        join('specialists', `${row.spec.id}.md`),
        join('main', 'specialists', `${row.spec.id}.md`),
      ]) {
        await writeIfChanged(rel, detail);
      }
    }
    for (const id of retiredIds) {
      if (packIds.has(id) || id === 'main' || projectedIdSet.has(id)) continue;
      for (const rel of [
        join('specialists', `${id}.md`),
        join('main', 'specialists', `${id}.md`),
      ]) {
        await fs.unlink(join(workspaceDir, rel)).catch(() => {});
      }
    }
  }

  const activity = await sessionActivity(
    stateDir || (workspaceDir ? dirname(workspaceDir) : ''),
    projectedIds,
  );
  return {
    active: projectedIds,
    retired: retiredIds.filter((id) => !packIds.has(id)),
    refusedPackIds,
    droppedSkills,
    droppedTools,
    files,
    activity,
    channels: binding.channels,
    bindingsChanged: binding.changed,
    needsRestart: mcpChanged || a2aChanged || binding.changed,
  };
}

const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

function peerMatches(route, channel) {
  const m = isPlainObject(route?.match) ? route.match : null;
  if (
    !m ||
    m.channel !== channel.provider ||
    !isPlainObject(m.peer) ||
    typeof m.peer.id !== 'string'
  )
    return false;
  return m.peer.id.toLowerCase() === String(channel.id).toLowerCase();
}

export function channelRoute(id, channel) {
  return {
    type: 'route',
    agentId: id,
    match: {
      channel: channel.provider,
      accountId: CHANNEL_ACCOUNT,
      peer: { kind: channel.kind || 'channel', id: channel.id },
    },
  };
}

/**
 * Peer routes for bound specialists in bindings.local.json5 (D10, Casey 2026-11-01). The sidecar owns only routes
 * whose agentId is a registry id and that carry match.peer; every other route (main's account routes, a pack seat's
 * peer route) is left exactly as it is. A route is added only when no other route already sends that peer, and,
 * for a new binding, only when the spoke's bot has a session in the channel. A retired, unbound or pending-only seat
 * loses its route. OpenClaw applies bindings on restart only, so a change sets needsRestart.
 */
async function projectChannelBindings({ overlayDir, rows, projected, packIds, verifyChannel }) {
  const path = join(overlayDir, BINDINGS_FILE);
  const raw = await readJson5(path, []);
  const before = Array.isArray(raw) ? raw : [];
  const registryIds = new Set(
    rows.map((r) => r.id || r.spec?.id).filter((id) => id && id !== 'main' && !packIds.has(id)),
  );
  const owned = (r) =>
    isPlainObject(r) && registryIds.has(r.agentId) && isPlainObject(r.match?.peer);
  const kept = before.filter((r) => !owned(r));
  const desired = [];
  const channels = {};
  for (const row of projected) {
    const ch = row.spec.channel;
    if (!ch) continue;
    const id = row.spec.id;
    if (!CHANNEL_PROVIDERS.includes(ch.provider) || typeof ch.id !== 'string' || !ch.id) {
      channels[id] = { state: 'conflict', reason: 'channel is not a msteams or mattermost peer' };
      continue;
    }
    const other = kept.find((r) => peerMatches(r, ch)) || desired.find((r) => peerMatches(r, ch));
    if (other) {
      channels[id] = {
        state: 'conflict',
        reason: `a live route already sends this channel to ${other.agentId}`,
      };
      continue;
    }
    const existing = before.some((r) => owned(r) && r.agentId === id && peerMatches(r, ch));
    if (!existing) {
      let seen = null;
      if (typeof verifyChannel === 'function') {
        try {
          seen = await verifyChannel(ch);
        } catch {
          seen = null;
        }
      }
      if (seen !== true) {
        channels[id] = {
          state: 'unverified',
          reason:
            seen === false
              ? "the spoke's bot has no conversation in this channel yet: add the bot there, post one message to it, then update the specialist again"
              : 'the gateway session list could not be read; the binding is retried at the next reconcile (any specialist update, or the next boot)',
        };
        continue;
      }
    }
    desired.push(channelRoute(id, ch));
    channels[id] = { state: 'bound' };
    row.channelBound = true;
  }
  // Peer routes first: a peer match is more specific than the account-wide route to main.
  const next = [...desired, ...kept];
  const changed = JSON.stringify(next) !== JSON.stringify(before);
  if (changed) {
    const prior = await fs.readFile(path, 'utf8').catch(() => '');
    if (prior)
      await fs
        .writeFile(join(overlayDir, `.${BINDINGS_FILE}.prev`), prior, { mode: 0o640 })
        .catch(() => {});
    const header =
      `// Tenant-owned overlay (${BINDINGS_FILE}). Peer routes for runtime specialists are written by the Axle sidecar\n` +
      '// from the specialist registry; every other route is kept as it was.\n';
    const tmp = join(overlayDir, `.${BINDINGS_FILE}.${process.pid}.tmp`);
    await fs.writeFile(tmp, `${header}${JSON.stringify(next, null, 2)}\n`, { mode: 0o640 });
    await fs.rename(tmp, path);
  }
  return { channels, changed };
}

async function packSoulLayers(packDir) {
  if (!packDir) return null;
  const files = [join(packDir, 'layers', 'soul.md'), join(packDir, 'persona-layers', 'SOUL.md')];
  for (const path of files) {
    try {
      const text = (await fs.readFile(path, 'utf8')).trim();
      if (text) return [text];
    } catch {
      /* next */
    }
  }
  const dir = join(packDir, 'defaults', 'persona-layers');
  try {
    const names = (await fs.readdir(dir)).filter((n) => n.endsWith('.md')).sort();
    const parts = [];
    for (const name of names) {
      const text = (await fs.readFile(join(dir, name), 'utf8')).trim();
      if (text) parts.push(text);
    }
    return parts.length ? parts : null;
  } catch {
    return null;
  }
}

function bootstrapChars(spec, soulBody) {
  const agents = `${spec.instructions.trim()}\n`;
  const soul = `# SOUL\n\n${soulBody}\n`;
  return agents.length + soul.length + renderIdentity(spec).length + renderMemory(spec).length;
}

async function writeSeatFiles(workspaceDir, spec, layers, chartBudget) {
  const dir = join(workspaceDir, spec.id);
  await fs.mkdir(join(dir, 'memory'), { recursive: true, mode: 0o750 });
  const budget = Math.min(
    PACK_SEAT_BOOTSTRAP,
    Number(chartBudget) > 0 ? Number(chartBudget) : OPENCLAW_BOOTSTRAP_DEFAULT,
  );
  const layered = Array.isArray(layers) && layers.length ? layers.join('\n\n') : '';
  const soulBody =
    layered && bootstrapChars(spec, layered) <= budget ? layered : platformSoul(spec);
  const files = {
    'AGENTS.md': `${spec.instructions.trim()}\n`,
    'SOUL.md': `# SOUL\n\n${soulBody}\n`,
    'IDENTITY.md': renderIdentity(spec),
  };
  const written = [];
  for (const [name, next] of Object.entries(files)) {
    const path = join(dir, name);
    let prev = '';
    try {
      prev = await fs.readFile(path, 'utf8');
    } catch {
      /* new */
    }
    if (prev !== next) {
      await fs.writeFile(path, next, { mode: 0o640 });
      written.push(path);
    }
  }
  const memory = join(dir, 'MEMORY.md');
  try {
    await fs.access(memory);
  } catch {
    await fs.writeFile(memory, renderMemory(spec), { mode: 0o640 });
    written.push(memory);
  }
  return written;
}

async function newestMtime(dir, depth) {
  let newest = 0;
  let names;
  try {
    names = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const n of names) {
    const path = join(dir, n.name);
    if (n.isDirectory() && depth > 0) {
      const sub = await newestMtime(path, depth - 1);
      if (sub && sub > newest) newest = sub;
    } else if (n.isFile()) {
      const st = await fs.stat(path);
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  }
  return newest || null;
}

async function sessionActivity(stateDir, ids) {
  const activity = {};
  if (!stateDir) return activity;
  for (const id of ids) {
    const ms = await newestMtime(join(stateDir, 'runtime', 'agents', id, 'sessions'), 2);
    if (ms) activity[id] = new Date(ms).toISOString();
  }
  return activity;
}

/** Pull the registry and project it. A control-api miss leaves the last index in place. */
export async function reconcileSpecialists({
  controlApi,
  overlayDir,
  packDir,
  workspaceDir,
  baseConfig,
  floor,
  mcpProxyPort,
  limits,
  knownSkills,
  stateDir = '',
  verifyChannel = null,
  firecrawl = false,
  stripExclusiveTools = false,
  dropClaimedBaseClients = false,
  specialistRedirects = false,
}) {
  if (!controlApi?.enabled || typeof controlApi.getSpecialists !== 'function') {
    return { status: 'skipped' };
  }
  let body;
  try {
    body = await controlApi.getSpecialists();
  } catch (err) {
    log.warn('specialist registry read failed', { error: String(err.message).slice(0, 160) });
    return { status: 'unavailable' };
  }
  const rows = Array.isArray(body?.specialists) ? body.specialists : [];
  const result = await applySpecialistRegistry({
    rows,
    overlayDir,
    packDir,
    workspaceDir,
    baseConfig,
    floor,
    mcpProxyPort,
    limits,
    knownSkills,
    stateDir,
    verifyChannel,
    firecrawl,
    stripExclusiveTools,
    dropClaimedBaseClients,
    specialistRedirects,
  });
  log.info('specialists reconciled', {
    active: result.active,
    retired: result.retired,
    channels: result.channels,
  });
  return { status: 'applied', ...result };
}
