/**
 * Per-tenant Teams/SharePoint actor policy (hub ConfigMap mcp.servers.<name>.tenantPolicy.<slug>).
 *
 * Read at request time from MCP_TENANT_POLICY_DIR/<slug>.json. No directory, or no file for
 * this tenant: actor checks stay off and the app token's existing reach is unchanged.
 * A file that cannot be parsed fails closed (enabled, with error set) so a typo cannot
 * leave every library open.
 *
 *   { "actorAcl": true,
 *     "adminObjectIds": ["<entra-oid>"],
 *     "adminTeamIds": ["<team-id>"],
 *     "openSites": ["https://<tenant>.sharepoint.com/sites/<firm-wide site>"],
 *     "indexAllSites": true,
 *     "internalDomains": ["contoso.com"],
 *     "excelCreate": false,
 *     "excelLibraries": ["contoso.sharepoint.com:/sites/Corporate/Shared Documents"] }
 *
 * Admins (an object id in adminObjectIds, or a member of a team in adminTeamIds) may read
 * every team the app can read. Everyone else may read a team they belong to, and a private
 * or shared channel only when they are on that channel.
 *
 * openSites (2026-10-01, fleet RAG fix): sites the firm approves for everyone. Every person may read them, and they
 * are the only sites a call with no Microsoft user may read (scheduled work, the RAG SharePoint connector), read-only.
 * Empty (the default) keeps no-user calls closed, as before.
 *
 * indexAllSites (2026-10-01, Casey: "default to indexing all SharePoint files, enforce access elsewhere"): a call that
 * carries no Microsoft user and is marked as an index read (header x-rag-purpose: index, set by the RAG connector) may
 * read every site the app can read, read-only. Personal OneDrive drives stay closed. Default true; false limits index
 * reads to openSites. Per-person access is enforced at retrieval, from the site recorded on each indexed document.
 *
 * internalDomains (2026-10-08, internal-only sharing): the firm's own email domains, the only ones
 * sharepoint_share_internal invites (exact domain or a subdomain). Lower-cased. Unlike the other keys, a bad value
 * here (not a list, or an entry that is not a domain name) does NOT fail the file closed: it only turns internal
 * sharing off for the tenant (internalDomains empty, internalDomainsError naming the entry), and the rest of the
 * policy loads exactly as if the key were absent. Empty or no file: every internal share is refused. Same key as
 * mcp-gdrive's tenantPolicy. It changes nothing else: actorAcl, openSites and indexAllSites keep their defaults.
 *
 * excelCreate (default false) and excelLibraries: sharepoint_excel_create_workbook and the append/update
 * tools that follow it. Absent, false, or an empty list refuses those tools before any write. A bad value
 * turns only that feature off (excelCreateError names the entry) and leaves the rest of the policy as it
 * was. A library entry is a Graph drive id, or a document-library path
 * `hostname:/sites/<site>/<library>` (`/teams/` and `/personal/` for a team site or OneDrive). It does
 * not widen the site allowlist.
 *
 * Site provisioning (siteCreate, siteNamePrefix, siteTemplates, siteOwners, siteMembers, sharePointHost)
 * is read here so one policy file stays the tenant's SharePoint policy. A bad value sets
 * siteProvisionError and forces siteCreate off; it does not fail the file closed (document reads
 * keep working). See src/site-provision.ts.
 *
 * Hub agent (D4.3): hubAgent (default false) and hubAgentTemplates.
 * hubAgent true turns the per-spoke kill switch off for the allowlisted actions only.
 * Absent or false refuses those actions before any Microsoft call. A bad value sets
 * hubAgentError and leaves the switch on; the rest of the policy loads as before.
 * Microsoft calls for that actor use the tenant's existing app-only Entra application.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSiteProvision, type SiteKind } from './site-provision.js';

export const ACTOR_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYS = [
  'actorAcl',
  'adminObjectIds',
  'adminTeamIds',
  'openSites',
  'indexAllSites',
  'internalDomains',
  'excelCreate',
  'excelLibraries',
  'siteCreate',
  'siteNamePrefix',
  'siteTemplates',
  'siteOwners',
  'siteMembers',
  'sharePointHost',
  'hubAgent',
  'hubAgentTemplates',
] as const;
/** A DNS domain name (lower case, at least one dot, alphabetic TLD). */
export const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_POLICY_BYTES = 64 * 1024;

export type ActorAcl = {
  enabled: boolean;
  adminObjectIds: string[];
  adminTeamIds: string[];
  /** Site URLs every person may read; the only sites a call with no Microsoft user may read. */
  openSites: string[];
  /** Index reads (no user, x-rag-purpose: index) may read every site the app can read. Default true. */
  indexAllSites: boolean;
  /** The firm's own email domains (lower case); the only ones sharepoint_share_internal invites. Empty = sharing refused. */
  internalDomains: string[];
  /** Set when internalDomains had a bad value: sharing is refused with this message; nothing else is affected. */
  internalDomainsError?: string;
  /** sharepoint_excel_create_workbook and append/update of workbooks that tool created. Default false. */
  excelCreate: boolean;
  /**
   * Normalized library entries (a drive id, or `host/sites|teams|personal/.../library`). Empty refuses
   * workbook creation even when excelCreate is true.
   */
  excelLibraries: string[];
  /** Set when excelCreate or excelLibraries had a bad value: workbook creation is refused; nothing else is affected. */
  excelCreateError?: string;
  /** Site provisioning opt-in. Default false. A bad site* value forces this off without failing the file. */
  siteCreate: boolean;
  /** Required URL-leaf prefix when siteCreate is on. The tool refuses a name that does not already start with it. */
  siteNamePrefix: string;
  /** Allowlisted site kinds (group, communication, sts). Empty when site creation is not configured. */
  siteTemplates: SiteKind[];
  /** UPNs and Entra object ids that may be site owners. */
  siteOwners: string[];
  /** UPNs and Entra object ids that may be site members. Empty: no members may be added. */
  siteMembers: string[];
  /** Hostname only (contoso.sharepoint.com), used in the Graph JSON body for communication and sts sites. */
  sharePointHost: string;
  /** Set when a site* value was bad: site creation is refused with this message; nothing else is affected. */
  siteProvisionError?: string;
  /**
   * Per-spoke hub agent kill switch. True means the switch is off and the allowlisted
   * actions may run. Default false refuses before Microsoft.
   */
  hubAgent: boolean;
  /** Site templates the hub agent may pass to sharepoint_create_site. Empty refuses creation. */
  hubAgentTemplates: string[];
  /** Set when a hubAgent* value was bad: the kill switch stays on; nothing else is affected. */
  hubAgentError?: string;
  /** Set when the file could not be read; callers refuse content. */
  error?: string;
};

export const ACL_OFF: ActorAcl = {
  enabled: false,
  adminObjectIds: [],
  adminTeamIds: [],
  openSites: [],
  indexAllSites: true,
  internalDomains: [],
  excelCreate: false,
  excelLibraries: [],
  siteCreate: false,
  siteNamePrefix: '',
  siteTemplates: [],
  siteOwners: [],
  siteMembers: [],
  sharePointHost: '',
  hubAgent: false,
  hubAgentTemplates: [],
};

export function parseActorAcl(raw: unknown): ActorAcl {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tenant policy must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj)
    .filter((k) => !(KEYS as readonly string[]).includes(k))
    .sort();
  if (unknown.length > 0) {
    throw new Error(`unknown key(s) ${unknown.join(', ')} (known: ${KEYS.join(', ')})`);
  }
  if (obj.indexAllSites !== undefined && typeof obj.indexAllSites !== 'boolean') {
    throw new Error('indexAllSites must be true or false');
  }
  if (obj.actorAcl !== undefined && typeof obj.actorAcl !== 'boolean') {
    throw new Error('actorAcl must be true or false');
  }
  return {
    enabled: obj.actorAcl === true,
    adminObjectIds: guidList(obj.adminObjectIds, 'adminObjectIds'),
    adminTeamIds: guidList(obj.adminTeamIds, 'adminTeamIds'),
    openSites: siteUrlList(obj.openSites),
    indexAllSites: obj.indexAllSites !== false,
    ...domainList(obj.internalDomains),
    ...excelPolicy(obj),
    ...readSiteProvision(obj),
    ...hubAgentPolicy(obj),
  };
}

const LIBRARY_HOST_RE = /^[a-z0-9.-]+\.sharepoint\.com$/;
const LIBRARY_PATH_RE = /^\/(sites|teams|personal)\/[^/]+\/.+/;
// Graph drive ids are base64-ish (b!…); a dot would also accept a bare hostname as an id.
const DRIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_!-]{7,199}$/;

/**
 * A library allowlist entry, stored for an exact match: a Graph drive id, or
 * `hostname/sites|teams|personal/...` (lower case, percent-decoding and a `hostname:` prefix removed).
 * Null when the entry is not one of those.
 */
export function normalizeLibraryEntry(raw: string): string | null {
  const s = (raw ?? '').trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (!s || s.length > 500 || /[\u0000-\u001f]/.test(s)) return null;
  if (!/[/:]/.test(s)) return DRIVE_ID_RE.test(s) ? s : null;
  let decoded = s;
  try {
    decoded = decodeURIComponent(s);
  } catch {
    return null;
  }
  const needle = decoded
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^([^/]+):(\/)/, '$1$2')
    .toLowerCase()
    .replace(/\/+$/, '');
  const slash = needle.indexOf('/');
  if (slash < 1) return null;
  const host = needle.slice(0, slash);
  const path = needle.slice(slash);
  if (!LIBRARY_HOST_RE.test(host) || !LIBRARY_PATH_RE.test(path)) return null;
  return `${host}${path}`;
}

/** True when the drive's id or its webUrl is exactly one allowlist entry. */
export function libraryMatches(
  libraries: readonly string[],
  drive: { id?: string | null; webUrl?: string | null },
): boolean {
  let hostPath = '';
  const webUrl = (drive.webUrl ?? '').trim();
  if (webUrl) {
    try {
      const u = new URL(webUrl);
      hostPath = `${u.hostname}${decodeURIComponent(u.pathname)}`.toLowerCase().replace(/\/+$/, '');
    } catch {
      hostPath = '';
    }
  }
  for (const entry of libraries) {
    if (entry.includes('/')) {
      if (hostPath && hostPath === entry) return true;
    } else if (drive.id && drive.id === entry) {
      return true;
    }
  }
  return false;
}

/**
 * Refusal for the workbook-create tools, or null when the flag is on and at least one library is
 * listed. A bad value and an empty list both refuse before any Graph write.
 */
export function excelCreateGateMessage(acl: ActorAcl, slug: string): string | null {
  const key = `mcp.servers.sharepoint.tenantPolicy.${slug}`;
  if (acl.error)
    return `File access for this firm is closed: the access policy could not be read (${acl.error}).`;
  if (acl.excelCreateError) {
    return `Excel workbook creation is off for tenant '${slug}': ${acl.excelCreateError} in ${key}; refusing without calling Graph.`;
  }
  if (!acl.excelCreate) {
    return `Excel workbook creation is off for tenant '${slug}' (${key}.excelCreate is not true); refusing without calling Graph.`;
  }
  if (acl.excelLibraries.length === 0) {
    return `Excel workbook creation is off for tenant '${slug}' (${key}.excelLibraries is empty); refusing without calling Graph.`;
  }
  return null;
}

/** One line for sharepoint_whoami. */
export function excelCreateSummary(acl: ActorAcl, slug: string): string {
  const key = `mcp.servers.sharepoint.tenantPolicy.${slug}`;
  if (acl.excelCreateError)
    return `off (${acl.excelCreateError} in ${key}; workbook creation refused)`;
  if (!acl.excelCreate) return `off (${key}.excelCreate is not true)`;
  if (acl.excelLibraries.length === 0) return `off (${key}.excelLibraries is empty)`;
  const n = acl.excelLibraries.length;
  return `on (${n} ${n === 1 ? 'library' : 'libraries'})`;
}

/**
 * excelCreate defaults false. A bad flag or a bad library entry turns the feature off and names the
 * problem; it does not fail the rest of the policy closed.
 */
const HUB_AGENT_TEMPLATE_RE = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * hubAgent defaults false (kill switch on). A bad flag or template list turns the
 * feature off and names the problem; it does not fail the rest of the policy closed.
 */
function hubAgentPolicy(obj: Record<string, unknown>): {
  hubAgent: boolean;
  hubAgentTemplates: string[];
  hubAgentError?: string;
} {
  const flag = obj.hubAgent;
  const templates = obj.hubAgentTemplates;
  const off = { hubAgent: false, hubAgentTemplates: [] as string[] };
  if (flag === undefined && templates === undefined) return off;
  if (flag !== undefined && typeof flag !== 'boolean') {
    return { ...off, hubAgentError: 'hubAgent must be true or false' };
  }
  if (
    templates !== undefined &&
    (!Array.isArray(templates) || (templates as unknown[]).some((x) => typeof x !== 'string'))
  ) {
    return { ...off, hubAgentError: 'hubAgentTemplates must be a list of template ids' };
  }
  const approved: string[] = [];
  for (const raw of (templates as string[] | undefined) ?? []) {
    const kind = raw.trim().toLowerCase();
    if (!kind) continue;
    if (!HUB_AGENT_TEMPLATE_RE.test(kind)) {
      return {
        ...off,
        hubAgentError: `hubAgentTemplates entry ${JSON.stringify(raw)} is not a template id`,
      };
    }
    if (!approved.includes(kind)) approved.push(kind);
  }
  return { hubAgent: flag === true, hubAgentTemplates: approved };
}

function excelPolicy(obj: Record<string, unknown>): {
  excelCreate: boolean;
  excelLibraries: string[];
  excelCreateError?: string;
} {
  const flag = obj.excelCreate;
  const libs = obj.excelLibraries;
  if (flag === undefined && libs === undefined) return { excelCreate: false, excelLibraries: [] };
  if (flag !== undefined && typeof flag !== 'boolean') {
    return {
      excelCreate: false,
      excelLibraries: [],
      excelCreateError: 'excelCreate must be true or false',
    };
  }
  if (
    libs !== undefined &&
    (!Array.isArray(libs) || (libs as unknown[]).some((x) => typeof x !== 'string'))
  ) {
    return {
      excelCreate: false,
      excelLibraries: [],
      excelCreateError: 'excelLibraries must be a list of library ids or paths',
    };
  }
  const out: string[] = [];
  for (const raw of (libs as string[] | undefined) ?? []) {
    const n = normalizeLibraryEntry(raw);
    if (!n) {
      return {
        excelCreate: false,
        excelLibraries: [],
        excelCreateError: `excelLibraries entry ${JSON.stringify(raw)} is not a drive id or a SharePoint library path (hostname:/sites/<site>/<library>, /teams/ or /personal/)`,
      };
    }
    if (!out.includes(n)) out.push(n);
  }
  return { excelCreate: flag === true, excelLibraries: out };
}

/**
 * Lower-cased, de-duplicated domain names; a leading "@" or trailing dot is dropped. A bad value never throws (it
 * must not fail the rest of the policy closed): it yields no domains and an error naming the bad entry, so only
 * internal sharing is refused.
 */
function domainList(v: unknown): { internalDomains: string[]; internalDomainsError?: string } {
  if (v === undefined) return { internalDomains: [] };
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    return {
      internalDomains: [],
      internalDomainsError: 'internalDomains must be a list of domain names',
    };
  }
  const out: string[] = [];
  for (const raw of v as string[]) {
    const d = raw.trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, '');
    if (!d) continue;
    if (!DOMAIN_RE.test(d))
      return {
        internalDomains: [],
        internalDomainsError: `internalDomains entry ${JSON.stringify(raw)} is not a domain name`,
      };
    if (!out.includes(d)) out.push(d);
  }
  return { internalDomains: out };
}

function siteUrlList(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    throw new Error('openSites must be a list of site URLs');
  const out: string[] = [];
  for (const raw of v as string[]) {
    const s = raw.trim();
    if (!s) continue;
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      throw new Error(`openSites entry ${JSON.stringify(raw)} is not a URL`);
    }
    if (
      u.protocol !== 'https:' ||
      !/\.sharepoint\.com$/i.test(u.hostname) ||
      !/^\/(sites|teams)\/[^/]+\/?$/i.test(u.pathname)
    ) {
      throw new Error(
        `openSites entry ${JSON.stringify(raw)} must be a site URL like https://<tenant>.sharepoint.com/sites/<name>`,
      );
    }
    const norm = `https://${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

function guidList(v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`${field} must be a list of strings`);
  }
  const out: string[] = [];
  for (const raw of v as string[]) {
    const s = raw.trim().toLowerCase();
    if (!s) continue;
    if (!ACTOR_GUID_RE.test(s))
      throw new Error(`${field} entry ${JSON.stringify(raw)} is not an Entra object id`);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** Load one tenant's actor policy. Missing file = off. Unreadable file = fail closed. */
export function loadActorAcl(dir: string | undefined, slug: string): ActorAcl {
  const root = (dir ?? '').trim();
  if (!root || !/^[a-z][a-z0-9-]{1,22}$/.test(slug)) return ACL_OFF;
  let text: string;
  try {
    text = readFileSync(join(root, `${slug}.json`), 'utf8');
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT') return ACL_OFF;
    return failedClosed(err instanceof Error ? err.message : String(e));
  }
  if (text.length > MAX_POLICY_BYTES) {
    return failedClosed('tenant policy is too large');
  }
  try {
    return parseActorAcl(JSON.parse(text));
  } catch (e) {
    return failedClosed(e instanceof Error ? e.message : String(e));
  }
}

/** Unreadable policy: membership checks on and content refused. Site creation and workbook creation stay off. */
function failedClosed(error: string): ActorAcl {
  return { ...ACL_OFF, enabled: true, indexAllSites: false, error };
}
