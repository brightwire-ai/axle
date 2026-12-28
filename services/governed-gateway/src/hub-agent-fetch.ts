/**
 * Hub-agent fetch grant forwarded to mcp-sharepoint.
 * The header is a JSON list of {drive_id, item_id, path} for one runner fetch:
 * site/media/<file> and a media extension, ids rather than URLs. Anything else
 * is dropped here, so the upstream call has no grant and the download refuses.
 */
export const HUB_AGENT_AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;
const MEDIA_EXT = new Set([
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
]);
const MEDIA_PREFIX = 'site/media/';
const MAX_GRANTS = 8;
const MAX_CHARS = 4096;

export type FetchGrant = { driveId: string; itemId: string; path: string };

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
  const ext = m?.[1]?.toLowerCase() ?? '';
  if (!MEDIA_EXT.has(ext)) return null;
  return path;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Canonical header value, or null when the caller did not name a runner fetch. */
export function canonicalFetchGrant(raw: string): string | null {
  if (raw.length < 2 || raw.length > MAX_CHARS) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(data) || data.length < 1 || data.length > MAX_GRANTS) return null;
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
  const text = JSON.stringify(
    out.map((grant) => ({ drive_id: grant.driveId, item_id: grant.itemId, path: grant.path })),
  );
  return text.length <= MAX_CHARS ? text : null;
}

export function hubAgentAuditLine(raw: string | string[] | undefined): string {
  if (typeof raw !== 'string') return '';
  const line = raw.trim();
  return HUB_AGENT_AUDIT_RE.test(line) ? line : '';
}

export function hubAgentFetchHeader(raw: string | string[] | undefined): string {
  if (typeof raw !== 'string') return '';
  return canonicalFetchGrant(raw.trim()) ?? '';
}
