/**
 * Drive file management for mcp-gdrive (spoke document capabilities, Casey 2026-10-08): everything a person can
 * do with a file inside the tenant's allowlisted folders, within the Workspace governance policy.
 *
 *   - Trash is the only delete. gdrive_trash moves a file or folder to Drive's Trash (restorable for 30 days by
 *     gdrive_restore or any person with access); nothing here purges Trash or deletes permanently (PRD F23).
 *     The caller must repeat the item's exact name (confirmName) and an allowlisted root is never trashed.
 *   - Rename, move, copy (with optional conversion of Office files to Google format), upload, replace a stored
 *     file's content, export a Google file to Office or PDF, list versions.
 *   - Sharing is internal-only: people, groups or a whole domain inside the tenant's internalDomains
 *     (tenant-policy.ts). No "anyone with the link", no external grant, no owner or organizer role. Removing a
 *     grant never touches the owner, an organizer, an inherited (Shared Drive or parent folder) grant or this
 *     server's own identity.
 *   - Comments: list, reply, resolve.
 *
 * Every argument that names a file or folder must resolve inside the allowlist before any Drive write; both
 * ends of a move or copy must. The writes kill switch is checked by the server before these run.
 */
import {
  allowedRootFor,
  assertFolder,
  assertWithinAllowlist,
  type DriveFile,
  type DriveOptions,
  driveJson,
  FOLDER_MIME,
  FolderNotAllowedError,
  GDOC_MIME,
  GSHEET_MIME,
  GSLIDES_MIME,
  getFileMeta,
  googleFetch,
  summarize,
} from './drive.js';
import { assertDriveId, assertName, assertWriteText, SafetyError } from './policy.js';
import { emailDomain, isInternalDomain, normalizeDomain } from './tenant-policy.js';
import type { TenantCreds } from './tenants.js';

const OFFICE_TO_GOOGLE: Record<string, string> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': GDOC_MIME,
  'application/msword': GDOC_MIME,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': GSHEET_MIME,
  'application/vnd.ms-excel': GSHEET_MIME,
  'text/csv': GSHEET_MIME,
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': GSLIDES_MIME,
  'application/vnd.ms-powerpoint': GSLIDES_MIME,
};

const EXPORT_FORMATS: Record<string, { mimeType: string; extension: string; from: string[] }> = {
  docx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: '.docx',
    from: [GDOC_MIME],
  },
  xlsx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
    from: [GSHEET_MIME],
  },
  pptx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extension: '.pptx',
    from: [GSLIDES_MIME],
  },
  pdf: {
    mimeType: 'application/pdf',
    extension: '.pdf',
    from: [GDOC_MIME, GSHEET_MIME, GSLIDES_MIME],
  },
  csv: { mimeType: 'text/csv', extension: '.csv', from: [GSHEET_MIME] },
  txt: { mimeType: 'text/plain', extension: '.txt', from: [GDOC_MIME, GSLIDES_MIME] },
  md: { mimeType: 'text/markdown', extension: '.md', from: [GDOC_MIME] },
};

const EXTENSION_MIME: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.html': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
};

const LINK_FIELDS = 'id,name,mimeType,parents,modifiedTime,webViewLink,size,trashed';

function out(f: DriveFile) {
  return summarize(f);
}

/** An allowlisted root is the boundary itself: it is never trashed, moved or renamed through this server. */
function assertNotRoot(creds: TenantCreds, id: string, action: string): void {
  if (creds.folderAllowlist.includes(id)) {
    throw new SafetyError(
      `${action} refused: '${id}' is one of this tenant's allowlisted root folders (FOLDER_ALLOWLIST); ask the Drive admin to change it`,
    );
  }
}

// ─── Trash and restore ───────────────────────────────────────────────────────

export async function trashFile(
  creds: TenantCreds,
  args: { fileId: string; confirmName: string },
  opts: DriveOptions,
) {
  const confirm = typeof args.confirmName === 'string' ? args.confirmName.trim() : '';
  if (!confirm)
    throw new SafetyError(
      'confirmName is required: repeat the exact name of the file or folder to move to Trash',
    );
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  assertNotRoot(creds, meta.id, 'trash');
  if (meta.name.trim() !== confirm) {
    throw new SafetyError(
      `trash refused: confirmName '${confirm.slice(0, 80)}' does not match the item's name '${meta.name}'; nothing was moved`,
    );
  }
  const f = await driveJson<DriveFile>(
    creds,
    'PATCH',
    `/files/${encodeURIComponent(meta.id)}`,
    { fields: LINK_FIELDS },
    { trashed: true },
    opts,
  );
  return {
    ...out({ ...meta, ...f }),
    trashed: true,
    restorable:
      'Moved to Drive Trash; gdrive_restore (or anyone with access, from Trash) brings it back. Drive empties Trash after 30 days.',
  };
}

export async function restoreFile(creds: TenantCreds, fileId: string, opts: DriveOptions) {
  // A trashed item keeps its parents, so the allowlist walk still applies; assertWithinAllowlist refuses
  // trashed items, which is why this walks the metadata directly.
  const meta = await getFileMeta(creds, fileId, opts);
  const root = await allowedRootFor(creds, meta, opts);
  if (!root) throw new FolderNotAllowedError(creds.slug, meta.id);
  if (!meta.trashed)
    return { ...out(meta), trashed: false, note: 'not in Trash; nothing to restore' };
  const f = await driveJson<DriveFile>(
    creds,
    'PATCH',
    `/files/${encodeURIComponent(meta.id)}`,
    { fields: LINK_FIELDS },
    { trashed: false },
    opts,
  );
  return { ...out({ ...meta, ...f }), trashed: false, allowedRoot: root };
}

// ─── Rename, move, copy ──────────────────────────────────────────────────────

export async function renameFile(
  creds: TenantCreds,
  args: { fileId: string; name: string },
  opts: DriveOptions,
) {
  const name = assertName(args.name, 'name');
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  assertNotRoot(creds, meta.id, 'rename');
  const f = await driveJson<DriveFile>(
    creds,
    'PATCH',
    `/files/${encodeURIComponent(meta.id)}`,
    { fields: LINK_FIELDS },
    { name },
    opts,
  );
  return { ...out({ ...meta, ...f }), previousName: meta.name };
}

export async function moveFile(
  creds: TenantCreds,
  args: { fileId: string; folderId: string },
  opts: DriveOptions,
) {
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  assertNotRoot(creds, meta.id, 'move');
  const dest = await assertFolder(creds, args.folderId, opts, 'folderId');
  if (dest.id === meta.id)
    throw new SafetyError('move refused: a folder cannot be moved into itself');
  // A folder must not move under its own subtree.
  if (meta.mimeType === FOLDER_MIME) {
    const probe: DriveFile = { ...dest, parents: dest.parents };
    const chain = await allowedRootFor({ ...creds, folderAllowlist: [meta.id] }, probe, opts);
    if (chain)
      throw new SafetyError('move refused: the destination is inside the folder being moved');
  }
  const previous = meta.parents ?? [];
  if (previous.length === 1 && previous[0] === dest.id)
    return { ...out(meta), folderId: dest.id, note: 'already in that folder' };
  const f = await driveJson<DriveFile>(
    creds,
    'PATCH',
    `/files/${encodeURIComponent(meta.id)}`,
    {
      fields: LINK_FIELDS,
      addParents: dest.id,
      ...(previous.length ? { removeParents: previous.join(',') } : {}),
    },
    {},
    opts,
  );
  return { ...out({ ...meta, ...f }), folderId: dest.id, previousParents: previous };
}

export async function copyFile(
  creds: TenantCreds,
  args: { fileId: string; folderId?: string; name?: string; convertToGoogle?: boolean },
  opts: DriveOptions,
) {
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  if (meta.mimeType === FOLDER_MIME)
    throw new SafetyError(
      'copy refused: Drive copies files, not folders; create a folder and copy the files into it',
    );
  const dest = args.folderId ? await assertFolder(creds, args.folderId, opts, 'folderId') : null;
  const parent = dest?.id ?? meta.parents?.[0];
  if (!parent)
    throw new SafetyError('copy refused: the source has no parent folder; pass folderId');
  if (!dest) await assertFolder(creds, parent, opts, 'folderId');
  const name = args.name === undefined ? `Copy of ${meta.name}` : assertName(args.name, 'name');
  const body: Record<string, unknown> = { name, parents: [parent] };
  if (args.convertToGoogle) {
    const target = OFFICE_TO_GOOGLE[meta.mimeType];
    if (!target)
      throw new SafetyError(
        `convertToGoogle: ${meta.mimeType} has no Google format (Word, Excel, PowerPoint and CSV files convert)`,
      );
    body.mimeType = target;
    if (args.name === undefined) body.name = meta.name.replace(/\.(docx?|xlsx?|pptx?|csv)$/i, '');
  }
  const f = await driveJson<DriveFile>(
    creds,
    'POST',
    `/files/${encodeURIComponent(meta.id)}/copy`,
    { fields: LINK_FIELDS },
    body,
    opts,
  );
  return {
    ...out(f),
    folderId: parent,
    sourceId: meta.id,
    converted: Boolean(args.convertToGoogle),
  };
}

// ─── Upload, replace content, export ─────────────────────────────────────────

function decodeContent(
  args: { text?: string; base64?: string; attachmentBase64?: string },
  opts: DriveOptions,
): Buffer {
  const hasText = typeof args.text === 'string';
  const hasB64 = typeof args.base64 === 'string' && args.base64.length > 0;
  // attachmentBase64: the base64 blob gmail_get_message's attachment option returns.
  const hasAtt = typeof args.attachmentBase64 === 'string' && args.attachmentBase64.length > 0;
  if (Number(hasText) + Number(hasB64) + Number(hasAtt) !== 1) {
    throw new SafetyError(
      'pass exactly one of text (UTF-8 content), base64 (binary content) or attachmentBase64 (base64 from gmail_get_message)',
    );
  }
  let bytes: Buffer;
  if (hasText) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    bytes = Buffer.from(args.text!, 'utf8');
  } else {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const b64 = (args.base64 ?? args.attachmentBase64)!.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64)) throw new SafetyError('base64 is not valid base64');
    bytes = Buffer.from(b64, 'base64');
  }
  if (bytes.length > opts.maxUploadBytes)
    throw new SafetyError(
      `content is ${bytes.length} bytes, over GDRIVE_MAX_UPLOAD_BYTES (${opts.maxUploadBytes})`,
    );
  return bytes;
}

function mimeFor(name: string, explicit?: string): string {
  if (explicit) {
    if (
      !/^[a-z]+\/[a-z0-9.+-]+$/i.test(explicit) ||
      explicit.startsWith('application/vnd.google-apps.')
    )
      throw new SafetyError(
        'mimeType must be a plain media type (e.g. application/pdf), not a Google type',
      );
    return explicit;
  }
  const dot = name.lastIndexOf('.');
  return (
    EXTENSION_MIME[dot >= 0 ? name.slice(dot).toLowerCase() : ''] ?? 'application/octet-stream'
  );
}

/** multipart/related body: JSON metadata then the media. */
function multipart(
  metadata: unknown,
  mimeType: string,
  bytes: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `axle-gdrive-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
  return {
    body: Buffer.concat([head, bytes, tail]),
    contentType: `multipart/related; boundary=${boundary}`,
  };
}

async function uploadJson<T>(
  creds: TenantCreds,
  method: 'POST' | 'PATCH',
  path: string,
  params: Record<string, string>,
  body: Buffer,
  contentType: string,
  opts: DriveOptions,
): Promise<T> {
  const qs = new URLSearchParams({ ...params, supportsAllDrives: 'true', fields: LINK_FIELDS });
  const res = await googleFetch(
    creds,
    `Drive upload ${method} ${path.replace(/\/[A-Za-z0-9_-]{6,}(?=\/|$)/g, '/<id>')}`,
    `${opts.uploadApiBase}${path}?${qs}`,
    {
      method,
      headers: { 'Content-Type': contentType },
      body: new Uint8Array(body),
    },
    opts,
  );
  return (await res.json()) as T;
}

export async function uploadFile(
  creds: TenantCreds,
  args: {
    folderId?: string;
    fileId?: string;
    name?: string;
    text?: string;
    base64?: string;
    attachmentBase64?: string;
    mimeType?: string;
    convertToGoogle?: boolean;
  },
  opts: DriveOptions,
) {
  const bytes = decodeContent(args, opts);
  if (args.fileId) {
    // Replace the content of an existing stored (non-Google) file: Drive keeps the old content as a version.
    if (args.folderId || args.convertToGoogle)
      throw new SafetyError(
        'with fileId (replace content) do not pass folderId or convertToGoogle',
      );
    const meta = await assertWithinAllowlist(creds, args.fileId, opts);
    if (meta.mimeType.startsWith('application/vnd.google-apps.')) {
      throw new SafetyError(
        `'${meta.id}' is a Google file (${meta.mimeType}); edit it with the Docs, Sheets or Slides tools instead of replacing its content`,
      );
    }
    const mimeType = mimeFor(meta.name, args.mimeType ?? meta.mimeType);
    const meta2: Record<string, unknown> = {};
    if (args.name !== undefined) meta2.name = assertName(args.name, 'name');
    const { body, contentType } = multipart(meta2, mimeType, bytes);
    const f = await uploadJson<DriveFile>(
      creds,
      'PATCH',
      `/files/${encodeURIComponent(meta.id)}`,
      { uploadType: 'multipart' },
      body,
      contentType,
      opts,
    );
    return {
      ...out({ ...meta, ...f }),
      replaced: true,
      bytes: bytes.length,
      note: "The previous content is kept in the file's version history (gdrive_list_revisions).",
    };
  }
  if (!args.folderId)
    throw new SafetyError(
      "folderId is required for a new file (or pass fileId to replace an existing file's content)",
    );
  const name = assertName(args.name, 'name');
  const folder = await assertFolder(creds, args.folderId, opts, 'folderId');
  const mimeType = mimeFor(name, args.mimeType);
  const metadata: Record<string, unknown> = { name, parents: [folder.id] };
  if (args.convertToGoogle) {
    const target = OFFICE_TO_GOOGLE[mimeType];
    if (!target)
      throw new SafetyError(
        `convertToGoogle: ${mimeType} has no Google format (Word, Excel, PowerPoint and CSV files convert)`,
      );
    metadata.mimeType = target;
    metadata.name = name.replace(/\.(docx?|xlsx?|pptx?|csv)$/i, '');
  }
  const { body, contentType } = multipart(metadata, mimeType, bytes);
  const f = await uploadJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { uploadType: 'multipart' },
    body,
    contentType,
    opts,
  );
  return {
    ...out(f),
    folderId: folder.id,
    bytes: bytes.length,
    converted: Boolean(args.convertToGoogle),
  };
}

/** Upload raw bytes as a new stored file in an allowlisted folder (gdrive_doc_insert_image's PNG). */
export async function uploadStoredFile(
  creds: TenantCreds,
  folderId: string,
  name: string,
  mimeType: string,
  bytes: Buffer,
  opts: DriveOptions,
): Promise<DriveFile> {
  const folder = await assertFolder(creds, folderId, opts, 'folderId');
  const { body, contentType } = multipart({ name, parents: [folder.id] }, mimeType, bytes);
  return uploadJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { uploadType: 'multipart' },
    body,
    contentType,
    opts,
  );
}

export async function exportFile(
  creds: TenantCreds,
  args: { fileId: string; format: string; folderId?: string; name?: string },
  opts: DriveOptions,
) {
  const fmt = EXPORT_FORMATS[String(args.format ?? '').toLowerCase()];
  if (!fmt)
    throw new SafetyError(`format must be one of ${Object.keys(EXPORT_FORMATS).join(', ')}`);
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  if (!fmt.from.includes(meta.mimeType))
    throw new SafetyError(`'${meta.name}' (${meta.mimeType}) cannot be exported as ${args.format}`);
  const parent = args.folderId
    ? (await assertFolder(creds, args.folderId, opts, 'folderId')).id
    : meta.parents?.[0];
  if (!parent)
    throw new SafetyError('export refused: the source has no parent folder; pass folderId');
  if (!args.folderId) await assertFolder(creds, parent, opts, 'folderId');
  const name =
    args.name === undefined ? `${meta.name}${fmt.extension}` : assertName(args.name, 'name');
  const qs = new URLSearchParams({ mimeType: fmt.mimeType, supportsAllDrives: 'true' });
  const res = await googleFetch(
    creds,
    'Drive GET files/<id>/export',
    `${opts.driveApiBase}/files/${encodeURIComponent(meta.id)}/export?${qs}`,
    { method: 'GET', headers: { Accept: '*/*' } },
    opts,
  );
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > opts.maxUploadBytes)
    throw new SafetyError(
      `exported file is ${bytes.length} bytes, over GDRIVE_MAX_UPLOAD_BYTES (${opts.maxUploadBytes})`,
    );
  const { body, contentType } = multipart({ name, parents: [parent] }, fmt.mimeType, bytes);
  const f = await uploadJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { uploadType: 'multipart' },
    body,
    contentType,
    opts,
  );
  return {
    ...out(f),
    folderId: parent,
    sourceId: meta.id,
    format: args.format,
    bytes: bytes.length,
  };
}

// ─── Versions ────────────────────────────────────────────────────────────────

export async function listRevisions(creds: TenantCreds, fileId: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, fileId, opts);
  if (meta.mimeType === FOLDER_MIME) throw new SafetyError('folders have no versions');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await driveJson<{ revisions?: any[] }>(
    creds,
    'GET',
    `/files/${encodeURIComponent(meta.id)}/revisions`,
    {
      fields:
        'revisions(id,modifiedTime,keepForever,size,lastModifyingUser(displayName,emailAddress))',
      pageSize: '100',
    },
    undefined,
    opts,
  );
  const revisions = (r.revisions ?? []).map((x) => ({
    id: x.id,
    modifiedTime: x.modifiedTime,
    by: x.lastModifyingUser?.displayName ?? x.lastModifyingUser?.emailAddress,
    keepForever: x.keepForever,
    size: x.size === undefined ? undefined : Number(x.size),
  }));
  return {
    ...out(meta),
    revisions,
    note: meta.mimeType.startsWith('application/vnd.google-apps.')
      ? 'Google Docs, Sheets and Slides restore an older version from File > Version history in the editor; the API cannot restore one.'
      : 'To bring back an older version of a stored file, a person can use Manage versions in Drive.',
  };
}

// ─── Sharing (internal only) ─────────────────────────────────────────────────

export type ShareRole = 'reader' | 'commenter' | 'writer';
const SHARE_ROLES = new Set<ShareRole>(['reader', 'commenter', 'writer']);

export interface Recipient {
  email?: string;
  domain?: string;
  type?: 'user' | 'group' | 'domain';
  role: ShareRole;
}

/** Validate every recipient against the internal domains before any Drive call (atomic: one external -> none). */
export function planShares(
  raw: unknown,
  internal: string[],
): {
  type: 'user' | 'group' | 'domain';
  emailAddress?: string;
  domain?: string;
  role: ShareRole;
}[] {
  if (!Array.isArray(raw) || !raw.length)
    throw new SafetyError('recipients must be a non-empty list of {email | domain, role}');
  if (raw.length > 20) throw new SafetyError('at most 20 recipients per call');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const plan = raw.map((r: any, i: number) => {
    const role = r?.role as ShareRole;
    if (!SHARE_ROLES.has(role))
      throw new SafetyError(
        `recipients[${i}].role must be reader, commenter or writer (owner and organizer roles are never granted)`,
      );
    const type = r?.type ?? (r?.domain ? 'domain' : 'user');
    if (type === 'domain') {
      const d = normalizeDomain(r?.domain);
      if (!d) throw new SafetyError(`recipients[${i}].domain is not a domain`);
      if (!isInternalDomain(d, internal))
        throw new SafetyError(
          `sharing refused: '${d}' is not one of this tenant's internal domains (${internal.join(', ')}); nothing was shared`,
        );
      return { type: 'domain' as const, domain: d, role };
    }
    if (type !== 'user' && type !== 'group')
      throw new SafetyError(
        `recipients[${i}].type must be user, group or domain ("anyone" links are never created)`,
      );
    const d = emailDomain(r?.email);
    if (!d) throw new SafetyError(`recipients[${i}].email is not a single email address`);
    if (!isInternalDomain(d, internal))
      throw new SafetyError(
        `sharing refused: ${String(r.email).trim()} is outside this tenant's internal domains (${internal.join(', ')}); nothing was shared`,
      );
    return { type, emailAddress: String(r.email).trim().toLowerCase(), role };
  });
  return plan;
}

export async function shareFile(
  creds: TenantCreds,
  args: { fileId: string; recipients: unknown; notify?: boolean; message?: string },
  internal: string[],
  opts: DriveOptions,
) {
  const plan = planShares(args.recipients, internal);
  const message =
    args.message === undefined
      ? undefined
      : assertWriteText(args.message, 'message', opts).slice(0, 2000);
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  const notify = args.notify !== false;
  const granted: unknown[] = [];
  for (const p of plan) {
    const params: Record<string, string> = {
      fields: 'id,type,role,emailAddress,domain,displayName',
    };
    // Drive only accepts sendNotificationEmail for user and group grants.
    if (p.type !== 'domain') {
      params.sendNotificationEmail = String(notify);
      if (notify && message) params.emailMessage = message;
    }
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const g = await driveJson<any>(
      creds,
      'POST',
      `/files/${encodeURIComponent(meta.id)}/permissions`,
      params,
      { ...p, allowFileDiscovery: p.type === 'domain' ? false : undefined },
      opts,
    );
    granted.push({
      id: g.id,
      type: g.type,
      role: g.role,
      email: g.emailAddress,
      domain: g.domain,
      name: g.displayName,
    });
  }
  return { ...out(meta), granted, notified: notify };
}

const PERMISSION_FIELDS =
  'permissions(id,type,role,emailAddress,domain,displayName,deleted,permissionDetails(inherited,permissionType,role,inheritedFrom))';

export async function listPermissions(creds: TenantCreds, fileId: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, fileId, opts);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await driveJson<{ permissions?: any[] }>(
    creds,
    'GET',
    `/files/${encodeURIComponent(meta.id)}/permissions`,
    { fields: PERMISSION_FIELDS, pageSize: '100' },
    undefined,
    opts,
  );
  return {
    ...out(meta),
    permissions: (r.permissions ?? []).map((p) => ({
      id: p.id,
      type: p.type,
      role: p.role,
      email: p.emailAddress,
      domain: p.domain,
      name: p.displayName,
      inherited:
        Array.isArray(p.permissionDetails) &&
        p.permissionDetails.length > 0 &&
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        p.permissionDetails.every((d: any) => d.inherited),
    })),
  };
}

export async function unshareFile(
  creds: TenantCreds,
  args: { fileId: string; permissionId: string },
  opts: DriveOptions,
) {
  const permissionId = typeof args.permissionId === 'string' ? args.permissionId.trim() : '';
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(permissionId))
    throw new SafetyError('permissionId is required (from gdrive_list_permissions)');
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const p = await driveJson<any>(
    creds,
    'GET',
    `/files/${encodeURIComponent(meta.id)}/permissions/${encodeURIComponent(permissionId)}`,
    { fields: 'id,type,role,emailAddress,domain,permissionDetails(inherited)' },
    undefined,
    opts,
  );
  if (p.role === 'owner' || p.role === 'organizer')
    throw new SafetyError(
      `unshare refused: the ${p.role} grant is never removed through this server`,
    );
  if (
    Array.isArray(p.permissionDetails) &&
    p.permissionDetails.length &&
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    p.permissionDetails.every((d: any) => d.inherited)
  ) {
    throw new SafetyError(
      'unshare refused: this access is inherited from the Shared Drive or a parent folder; change it there (an admin task)',
    );
  }
  if (
    typeof p.emailAddress === 'string' &&
    p.emailAddress.toLowerCase() === creds.clientEmail.toLowerCase()
  ) {
    throw new SafetyError("unshare refused: that grant is the agents' own access to this file");
  }
  await driveJson(
    creds,
    'DELETE',
    `/files/${encodeURIComponent(meta.id)}/permissions/${encodeURIComponent(permissionId)}`,
    {},
    undefined,
    opts,
  );
  return {
    ...out(meta),
    removed: { id: p.id, type: p.type, role: p.role, email: p.emailAddress, domain: p.domain },
  };
}

// ─── Comments ────────────────────────────────────────────────────────────────

export async function listComments(
  creds: TenantCreds,
  args: { fileId: string; includeResolved?: boolean },
  opts: DriveOptions,
) {
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  if (meta.mimeType === FOLDER_MIME) throw new SafetyError('folders have no comments');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await driveJson<{ comments?: any[] }>(
    creds,
    'GET',
    `/files/${encodeURIComponent(meta.id)}/comments`,
    {
      fields:
        'comments(id,content,createdTime,resolved,quotedFileContent(value),author(displayName),replies(id,content,createdTime,action,author(displayName)))',
      pageSize: '100',
      includeDeleted: 'false',
    },
    undefined,
    opts,
  );
  const comments = (r.comments ?? [])
    .filter((c) => args.includeResolved || !c.resolved)
    .map((c) => ({
      id: c.id,
      author: c.author?.displayName,
      createdTime: c.createdTime,
      resolved: Boolean(c.resolved),
      content: c.content,
      quoted: c.quotedFileContent?.value,
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      replies: (c.replies ?? []).map((x: any) => ({
        id: x.id,
        author: x.author?.displayName,
        createdTime: x.createdTime,
        content: x.content,
        action: x.action,
      })),
    }));
  return { ...out(meta), comments };
}

export async function replyComment(
  creds: TenantCreds,
  args: {
    fileId: string;
    commentId: string;
    content?: string;
    resolve?: boolean;
    reopen?: boolean;
  },
  opts: DriveOptions,
) {
  const commentId = assertDriveId(args.commentId, 'commentId');
  if (args.resolve && args.reopen) throw new SafetyError('pass resolve or reopen, not both');
  const content =
    args.content === undefined || args.content === ''
      ? undefined
      : assertWriteText(args.content, 'content', opts).trim();
  if (!content && !args.resolve && !args.reopen)
    throw new SafetyError('content is required unless resolve or reopen is set');
  const meta = await assertWithinAllowlist(creds, args.fileId, opts);
  const body: Record<string, unknown> = {};
  if (content) body.content = content;
  if (args.resolve) body.action = 'resolve';
  if (args.reopen) body.action = 'reopen';
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await driveJson<any>(
    creds,
    'POST',
    `/files/${encodeURIComponent(meta.id)}/comments/${encodeURIComponent(commentId)}/replies`,
    { fields: 'id,content,createdTime,action,author(displayName)' },
    body,
    opts,
  );
  return {
    ...out(meta),
    commentId,
    reply: { id: r.id, content: r.content, action: r.action, createdTime: r.createdTime },
  };
}
