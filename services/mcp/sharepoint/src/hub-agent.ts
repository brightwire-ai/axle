/**
 * D4.3 hub agent on SharePoint. The actor is exactly "hub-agent".
 * Microsoft calls stay on the spoke's existing app-only Entra application.
 * Under a stamped turn the direct tools are the runner fetch, and no wider:
 * list_sites and list_drives stay read-only metadata (the tenant site allowlist
 * still applies when one is set). sharepoint_download_file is allowed only for
 * a drive_id/item_id pair named on the stamp or the active fetch directive, and
 * only for a media file the runner fetch accepts. sharepoint_create_site stays
 * limited to an approved template. Private conversation run-turns additionally
 * carry a signed Office scope: folder/item metadata, new DOCX upload (conflict
 * fail), and digest-bound download of same-turn saves. Everything else refuses
 * before Graph. Runner media grants remain separate and never admit Office.
 * This module never reads or returns a credential, and it does not import the
 * control-api contract: the SharePoint image contains only this package.
 * services/mcp/sharepoint/src/test/hub-agent.test.ts checks the names, the
 * media extensions, and the fetch-grant header against that contract when the
 * monorepo layout is present.
 */

import type { ActorAcl } from './actor-acl.js';
import { officeActive, officeReceipt, type PrivateOffice } from './private-office.js';
import { normalizeSiteTemplate } from './site-provision.js';

export const HUB_AGENT_ACTOR = 'hub-agent';
export const CREATE_SITE = 'sharepoint_create_site';
export const DOWNLOAD = 'sharepoint_download_file';
export const RUNNER_FETCH_TOOLS = [
  'sharepoint_list_sites',
  'sharepoint_list_drives',
  'sharepoint_download_file',
] as const;

const LIST_TOOLS = ['sharepoint_list_sites', 'sharepoint_list_drives'] as const;
const TEMPLATE_RE = /^[a-z][a-z0-9-]{0,40}$/;
const AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;
const MEDIA_PREFIX = 'site/media/';
/** Same extensions the runner fetch op accepts. SVG is script-capable and stays a write op. */
export const MEDIA_EXTENSIONS = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'heic',
  'heif',
  'pdf',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'ttc',
] as const;
const MEDIA_EXT = new Set<string>(MEDIA_EXTENSIONS);
export const MAX_FETCH_GRANTS = 8;
export const MAX_FETCH_GRANT_CHARS = 4096;

const EXT_TYPES: Record<string, readonly string[]> = {
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  avif: ['image/avif'],
  ico: ['image/x-icon', 'image/vnd.microsoft.icon'],
  bmp: ['image/bmp'],
  tif: ['image/tiff'],
  tiff: ['image/tiff'],
  heic: ['image/heic'],
  heif: ['image/heic'],
  pdf: ['application/pdf'],
  woff: ['font/woff'],
  woff2: ['font/woff2'],
  ttf: ['font/ttf', 'font/sfnt'],
  otf: ['font/otf', 'font/sfnt'],
  ttc: ['font/collection'],
};
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/heif': 'image/heic',
  'font/sfnt': 'font/ttf',
  'application/x-font-ttf': 'font/ttf',
  'application/font-woff': 'font/woff',
  'application/x-font-otf': 'font/otf',
};

export type FetchGrant = { driveId: string; itemId: string; path: string };

/** What this stamped turn may download. An empty grant list refuses every download. */
export type HubAgentScope = {
  office?: PrivateOffice;
  audit: string;
  grants: FetchGrant[];
  /** A fetch header was present and was not a grant list. Download refuses. */
  fetchMalformed: boolean;
};

export const HUB_AGENT_SCOPE_OFF: HubAgentScope = { audit: '', grants: [], fetchMalformed: false };

export function isHubAgent(actor: string | null | undefined): boolean {
  return (actor ?? '').trim().toLowerCase() === HUB_AGENT_ACTOR;
}

function auditLine(raw: string | null | undefined): string {
  const line = typeof raw === 'string' ? raw.trim() : '';
  return AUDIT_RE.test(line) ? line : '';
}

function sharePointId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (id.length < 1 || id.length > 512) return null;
  if (
    /[\s\\/]/.test(id) ||
    id.includes('://') ||
    id.includes('?') ||
    id.includes('#') ||
    /^https?:/i.test(id)
  )
    return null;
  return id;
}

function mediaPath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length < 1 || path.length > 200) return null;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null;
  const parts = path.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  if (!path.startsWith(MEDIA_PREFIX) || path.length === MEDIA_PREFIX.length) return null;
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(parts[parts.length - 1] ?? '');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const ext = m ? m[1]!.toLowerCase() : '';
  if (!MEDIA_EXT.has(ext)) return null;
  return path;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Inverse of the control-api fetch-grant header. Null when the value is not that list. */
export function parseFetchGrants(raw: unknown): FetchGrant[] | null {
  if (typeof raw !== 'string' || raw.length < 2 || raw.length > MAX_FETCH_GRANT_CHARS) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(data) || data.length < 1 || data.length > MAX_FETCH_GRANTS) return null;
  const out: FetchGrant[] = [];
  for (const entry of data) {
    if (!isPlainObject(entry)) return null;
    const keys = Object.keys(entry);
    if (
      keys.length !== 3 ||
      keys.some((key) => key !== 'drive_id' && key !== 'item_id' && key !== 'path')
    )
      return null;
    const path = mediaPath(entry.path);
    const drive = sharePointId(entry.drive_id);
    const item = sharePointId(entry.item_id);
    if (!path || !drive || !item) return null;
    out.push({ driveId: drive, itemId: item, path });
  }
  return out;
}

export function formatHubAgentRefusal(audit: string, reason: string): string {
  const line = auditLine(audit);
  return line ? `${line}: ${reason}` : reason;
}

/** One audit record. The line is `Hub agent (<name>) for <person>`. No ids, bytes, or secrets. */
export function logHubAgentDecision(
  audit: string,
  tool: string,
  decision: 'allowed' | 'refused',
  reason: string,
): void {
  const line = auditLine(audit);
  console.log(
    JSON.stringify({
      type: 'hub-agent.audit',
      server: 'sharepoint',
      audit: line || null,
      tool,
      decision,
      reason: reason.slice(0, 300),
    }),
  );
}

function fileExt(name: string): string {
  const base = name.trim().slice(name.trim().lastIndexOf('/') + 1);
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return m ? m[1]!.toLowerCase() : '';
}

/** Refuse a SharePoint item whose name is not a runner media file. Does not look at bytes. */
export function hubAgentFileNameRefusal(name: string | null | undefined): string | null {
  const ext = fileExt(name ?? '');
  if (!ext || !MEDIA_EXT.has(ext))
    return 'hub agent may download only a media file the runner fetch accepts';
  return null;
}

function at(buf: Buffer, off: number, bytes: number[]): boolean {
  return buf.length >= off + bytes.length && bytes.every((b, i) => buf[off + i] === b);
}
function ascii(s: string): number[] {
  return [...Buffer.from(s, 'latin1')];
}

/** Magic bytes the runner fetch accepts. Null is not a media file. */
export function sniffRunnerMedia(buf: Buffer): string | null {
  if (at(buf, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at(buf, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(buf, 0, ascii('GIF87a')) || at(buf, 0, ascii('GIF89a'))) return 'image/gif';
  if (at(buf, 0, ascii('RIFF')) && at(buf, 8, ascii('WEBP'))) return 'image/webp';
  if (at(buf, 4, ascii('ftyp')) && (at(buf, 8, ascii('avif')) || at(buf, 8, ascii('avis'))))
    return 'image/avif';
  if (
    at(buf, 4, ascii('ftyp')) &&
    ['heic', 'heix', 'mif1', 'msf1'].some((t) => at(buf, 8, ascii(t)))
  )
    return 'image/heic';
  if (at(buf, 0, [0, 0, 1, 0])) return 'image/x-icon';
  if (at(buf, 0, ascii('BM'))) return 'image/bmp';
  if (at(buf, 0, [0x49, 0x49, 0x2a, 0]) || at(buf, 0, [0x4d, 0x4d, 0, 0x2a])) return 'image/tiff';
  if (at(buf, 0, ascii('%PDF-'))) return 'application/pdf';
  if (at(buf, 0, ascii('wOFF'))) return 'font/woff';
  if (at(buf, 0, ascii('wOF2'))) return 'font/woff2';
  if (at(buf, 0, [0, 1, 0, 0]) || at(buf, 0, ascii('true'))) return 'font/ttf';
  if (at(buf, 0, ascii('OTTO'))) return 'font/otf';
  if (at(buf, 0, ascii('ttcf'))) return 'font/collection';
  return null;
}

function canonMime(raw: string): string {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const declared = raw.split(';')[0]!.trim().toLowerCase();
  return MIME_ALIASES[declared] ?? declared;
}

/**
 * The bytes and declared type have to be a media file the runner fetch would
 * accept for this item name. A mismatch returns a reason and the caller drops
 * the bytes.
 */
export function hubAgentBytesRefusal(
  name: string | null | undefined,
  declared: string | null | undefined,
  bytes: Buffer,
): string | null {
  const named = hubAgentFileNameRefusal(name);
  if (named) return named;
  const ext = fileExt(name ?? '');
  const sniffed = sniffRunnerMedia(bytes);
  if (!sniffed) return 'hub agent may download only a media file the runner fetch accepts';
  const allowed = (EXT_TYPES[ext] ?? []).map(canonMime);
  if (!allowed.includes(sniffed))
    return 'hub agent may download only a media file the runner fetch accepts';
  const contentType = canonMime(declared ?? '');
  if (!contentType || contentType === 'application/octet-stream') return null;
  if (contentType === 'image/svg+xml')
    return 'hub agent may download only a media file the runner fetch accepts';
  const family =
    /^image\/[a-z0-9.+-]+$/.test(contentType) ||
    contentType === 'application/pdf' ||
    /^font\/[a-z0-9.+-]+$/.test(contentType);
  if (!family || contentType !== sniffed)
    return 'hub agent may download only a media file the runner fetch accepts';
  return null;
}

/** Refusal text, or null when this tool call may proceed. Anything off the allowlist refuses. */
export function hubAgentToolRefusal(
  name: string,
  args:
    | {
        template?: unknown;
        site_id?: unknown;
        drive_id?: unknown;
        item_id?: unknown;
        name?: unknown;
        conflict?: unknown;
        content_text?: unknown;
      }
    | null
    | undefined,
  slug: string,
  acl: ActorAcl,
  scope: HubAgentScope = HUB_AGENT_SCOPE_OFF,
): string | null {
  const audit = auditLine(scope.audit);
  const say = (reason: string) => formatHubAgentRefusal(audit, reason);
  if (acl.hubAgent !== true || acl.hubAgentError) return say('hub agent identity is switched off');
  if ((LIST_TOOLS as readonly string[]).includes(name)) return null;
  if (audit && officeActive(scope.office, slug)) {
    if (['sharepoint_list_folder', 'sharepoint_get_item'].includes(name)) return null;
    if (name === 'sharepoint_upload_file') {
      if (
        typeof args?.name !== 'string' ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
        !/^[^/\\\x00-\x1f]+\.docx$/i.test(args.name) ||
        args.content_text != null ||
        (args.conflict != null && args.conflict !== 'fail')
      )
        return say('private hub Office allows only new DOCX uploads with conflict fail');
      return null;
    }
    if (
      name === DOWNLOAD &&
      typeof args?.site_id === 'string' &&
      typeof args?.drive_id === 'string' &&
      typeof args?.item_id === 'string' &&
      officeReceipt(scope.office, args.site_id, args.drive_id, args.item_id)
    )
      return null;
  }
  if (name === DOWNLOAD) {
    if (!audit) return 'hub agent download requires the audit line Hub agent (<name>) for <person>';
    if (scope.fetchMalformed) return say('hub agent fetch grant is not a named media file');
    const drive = sharePointId(args?.drive_id);
    const item = sharePointId(args?.item_id);
    const named =
      drive != null &&
      item != null &&
      scope.grants.some((grant) => grant.driveId === drive && grant.itemId === item);
    if (!named) return say('hub agent may download only a drive and item named on this turn');
    return null;
  }
  if (name === CREATE_SITE) {
    const raw = (
      typeof args?.template === 'string' && args.template.trim() ? args.template : 'group'
    )
      .trim()
      .toLowerCase();
    const template = normalizeSiteTemplate(raw) ?? raw;
    const approved = Array.isArray(acl.hubAgentTemplates) ? acl.hubAgentTemplates : [];
    if (!TEMPLATE_RE.test(template) || !approved.includes(template)) {
      return say('hub agent may create a site only from an approved template');
    }
    return null;
  }
  return say('hub agent action is not on the allowlist');
}
