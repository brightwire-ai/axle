// D4.3: a secret-free stamp file the gateway plugin reads while a spoke
// hub-conversation run-turn is in flight. The file names the hub agent actor
// and the audit line. It is not a credential. Missing, expired, or malformed
// files stamp nothing (fail closed).

import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const HUB_AGENT_ACTOR = 'hub-agent';
const AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;
const STAMP_TTL_MS = 2 * 60 * 60 * 1000;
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
const MAX_FETCH_GRANTS = 8;
const MAX_FETCH_GRANT_CHARS = 4096;
// Only this sidecar's currently executing private turns may forward Office scope.
// Clearing a stamp revokes its transport grant; a restart loses every grant.
const activeOffice = new Map();
const MAX_ACTIVE_OFFICE = 256;

export function activePrivateOfficeHeader(raw, audit, tenant, now = Date.now()) {
  if (typeof raw !== 'string' || typeof audit !== 'string' || !tenant) return '';
  for (const [file, grant] of activeOffice) {
    if (grant.expires <= now) {
      activeOffice.delete(file);
      continue;
    }
    if (grant.wire === raw && grant.audit === audit && grant.tenant === tenant) return raw;
  }
  return '';
}

export function hubAgentStampName(sessionKey) {
  return `${createHash('sha256')
    .update(String(sessionKey || ''))
    .digest('hex')
    .slice(0, 24)}.json`;
}

export function hubAgentStampPath(dir, sessionKey) {
  return join(dir, hubAgentStampName(sessionKey));
}

function sharePointId(value) {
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

function mediaPath(path) {
  if (typeof path !== 'string' || path.length < 1 || path.length > 200) return null;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null;
  const parts = path.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  if (!path.startsWith(MEDIA_PREFIX) || path.length === MEDIA_PREFIX.length) return null;
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(parts[parts.length - 1]);
  const ext = m ? m[1].toLowerCase() : '';
  if (!MEDIA_EXT.has(ext)) return null;
  return path;
}

/**
 * Canonical fetch header for pairs named on the stamp, or null when a present
 * list is not a runner media fetch. Absent means no pairs (download stays closed).
 */
export function canonicalFetchHeader(stamp) {
  if (!stamp || (stamp.fetches == null && stamp.fetch == null)) return '';
  let data = stamp.fetches;
  if (stamp.fetch != null) {
    if (typeof stamp.fetch !== 'string') return null;
    try {
      data = JSON.parse(stamp.fetch);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(data)) return null;
  if (data.length === 0) return '';
  if (data.length > MAX_FETCH_GRANTS) return null;
  const out = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const keys = Object.keys(entry);
    const allowed =
      stamp.fetch != null
        ? keys.every((key) => key === 'drive_id' || key === 'item_id' || key === 'path') &&
          keys.length === 3
        : keys.every(
            (key) =>
              key === 'drive_id' ||
              key === 'item_id' ||
              key === 'path' ||
              key === 'driveId' ||
              key === 'itemId',
          );
    if (!allowed) return null;
    const path = mediaPath(entry.path);
    const drive = sharePointId(entry.drive_id ?? entry.driveId);
    const item = sharePointId(entry.item_id ?? entry.itemId);
    if (!path || !drive || !item) return null;
    out.push({ drive_id: drive, item_id: item, path });
  }
  const text = JSON.stringify(out);
  if (text.length > MAX_FETCH_GRANT_CHARS) return null;
  return text;
}

/** True when the directive stamp is the hub agent actor and the audit line matches. */
export function validHubAgentStamp(stamp, sessionSpoke) {
  if (!stamp || typeof stamp !== 'object') return false;
  if (stamp.actor !== HUB_AGENT_ACTOR || stamp.kind !== HUB_AGENT_ACTOR) return false;
  if (typeof stamp.audit !== 'string' || !AUDIT_RE.test(stamp.audit)) return false;
  if (sessionSpoke && stamp.tenant && stamp.tenant !== sessionSpoke) return false;
  const keys = Object.keys(stamp);
  if (keys.some((key) => /secret|token|password|credential|api[-_]?key|bearer/i.test(key)))
    return false;
  if (canonicalFetchHeader(stamp) == null) return false;
  return true;
}

export async function writeHubAgentStamp(
  dir,
  sessionKey,
  stamp,
  now = Date.now(),
  privateTurn = null,
) {
  if (!dir || !validHubAgentStamp(stamp)) return null;
  await mkdir(dir, { recursive: true });
  const file = hubAgentStampPath(dir, sessionKey);
  const fetchHeader = canonicalFetchHeader(stamp);
  const body = {
    actor: HUB_AGENT_ACTOR,
    audit: stamp.audit,
    sessionKey,
    expiresAt: new Date(now + STAMP_TTL_MS).toISOString(),
    ...(fetchHeader ? { fetch: fetchHeader } : {}),
    ...(typeof privateTurn === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(privateTurn) &&
    /^[a-z][a-z0-9-]{0,62}$/.test(stamp.tenant || '')
      ? {
          privateOffice: JSON.stringify({
            tenant: stamp.tenant,
            turn: privateTurn,
            expires: now + STAMP_TTL_MS,
          }),
        }
      : {}),
  };
  await writeFile(file, `${JSON.stringify(body)}\n`, { mode: 0o644 });
  activeOffice.delete(file);
  if (body.privateOffice) {
    for (const [oldFile, grant] of activeOffice)
      if (grant.expires <= now) activeOffice.delete(oldFile);
    if (activeOffice.size >= MAX_ACTIVE_OFFICE)
      activeOffice.delete(activeOffice.keys().next().value);
    activeOffice.set(file, {
      wire: body.privateOffice,
      audit: body.audit,
      tenant: stamp.tenant,
      expires: now + STAMP_TTL_MS,
    });
  }
  return file;
}

export async function clearHubAgentStamp(file) {
  if (!file) return;
  activeOffice.delete(file);
  await rm(file, { force: true });
}
