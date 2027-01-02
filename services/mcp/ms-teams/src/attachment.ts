/**
 * teams_read_attachment (card 9000000000000001118, plan DR04): a document attached
 * to a Teams channel message — a Word file in a thread — read as text.
 *
 * teams_get_message shows only name, contentType and contentUrl; the bytes live in
 * SharePoint (the team's site for a standard channel, the channel's own site for a
 * private or shared one). The attachment's contentUrl is resolved through Graph —
 * site by host:path, then the drive whose webUrl matches the URL, then the item by
 * path — and the bytes are downloaded with the Graph app token and extracted
 * in-process by the SAME extractor as sharepoint_get_doc, imported from
 * mcp-sharepoint: no second parser, and the file is read where the team put it,
 * never uploaded or copied anywhere.
 *
 * Safety: the contentUrl only ever builds Graph paths on graph.microsoft.com — it
 * is never fetched directly, and the Graph token is never sent to the SharePoint
 * host the download redirect lands on (fetch strips Authorization across origins).
 * Sharing links (":u:"-style paths) are refused. The URL host must match the team
 * site, and the resolved file must sit in that channel's files folder (same drive,
 * under the folder), unless actor ACL is on and the actor is an ACL admin. With
 * actor ACL off the binding still applies. Attachment names
 * are untrusted data: collapsed to one line, never logged. No file bytes or
 * extracted text are logged. Size and character caps match sharepoint_get_doc
 * (TEAMS_MAX_ATTACHMENT_BYTES / TEAMS_MAX_ATTACHMENT_CHARS).
 */

import { capText, type DocText, extractDocumentText } from '../../sharepoint/src/document.js';
import { actorIsAdmin } from './actor-access.js';
import {
  type GraphChatMessage,
  getChannelMessage,
  graphFetch,
  graphJson,
  requireId,
} from './graph.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

export type ChatMessageAttachment = NonNullable<GraphChatMessage['attachments']>[number];

/** Collapse whitespace so an attachment name set by a user can never start a new output line. */
function collapse(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function describeAttachments(list: ChatMessageAttachment[]): string {
  const shown = list
    .slice(0, 8)
    .map((a, i) => `${i + 1}=${collapse(a.name) || '(unnamed)'}`)
    .join(', ');
  return list.length > 8 ? `${shown} (+${list.length - 8} more)` : shown;
}

/**
 * Pick one attachment of a message by file name (case-insensitive) or 1-based
 * index. Exactly one of the two must be given; an ambiguous or missing name and
 * an out-of-range index error with the names the message actually carries.
 */
export function pickAttachment(
  attachments: ChatMessageAttachment[] | undefined,
  want: { name?: unknown; index?: unknown },
): { attachment: ChatMessageAttachment; index: number } {
  const list = attachments ?? [];
  const hasName = want.name != null && String(want.name).trim() !== '';
  const hasIndex = want.index != null;
  if (hasName === hasIndex) {
    throw new SafetyError(
      "give exactly one of name (the attachment's file name) or index (its 1-based position on the message)",
    );
  }
  if (list.length === 0) {
    throw new SafetyError('that message has no attachments');
  }
  if (hasName) {
    const name = String(want.name).trim().toLowerCase();
    const hits = list
      .map((a, i) => ({ a, i: i + 1 }))
      .filter((x) => collapse(x.a.name).toLowerCase() === name);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (hits.length === 1) return { attachment: hits[0]!.a, index: hits[0]!.i };
    if (hits.length > 1) {
      throw new SafetyError(
        `that message has ${hits.length} attachments named '${collapse(String(want.name))}'; pass index (${hits.map((h) => h.i).join(', ')})`,
      );
    }
    throw new SafetyError(
      `no attachment named '${collapse(String(want.name))}' on that message; attachments: ${describeAttachments(list)}`,
    );
  }
  const n = Number(want.index);
  if (!Number.isInteger(n) || n < 1 || n > list.length) {
    throw new SafetyError(
      `index must be between 1 and ${list.length}; attachments: ${describeAttachments(list)}`,
    );
  }
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return { attachment: list[n - 1]!, index: n };
}

const SHAREPOINT_HOST_RE =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.(sharepoint\.com|sharepoint\.us)$/i;

const OUTSIDE_CHANNEL_FILES =
  "the attachment is stored outside this channel's files, so it can't be read for you";

/** Deepest parent walk from a drive item up to the channel files folder. */
const MAX_PARENT_WALK = 16;

function hostOfWebUrl(webUrl: string | null | undefined): string | null {
  try {
    const host = new URL((webUrl ?? '').trim()).hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/** Host and decoded path segments of an attachment's SharePoint file URL, or a refusal. */
export function sharePointUrlParts(
  contentUrl: string | null | undefined,
  expectedHost?: string,
): {
  host: string;
  segments: string[];
} {
  const raw = (contentUrl ?? '').trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafetyError(
      'the attachment has no usable file URL (only SharePoint file attachments can be read)',
    );
  }
  if (url.protocol !== 'https:' || !SHAREPOINT_HOST_RE.test(url.hostname)) {
    throw new SafetyError(
      "the attachment is not a file stored in this tenant's SharePoint, so it cannot be read",
    );
  }
  if (expectedHost && url.hostname.toLowerCase() !== expectedHost.trim().toLowerCase()) {
    throw new SafetyError(OUTSIDE_CHANNEL_FILES);
  }
  let segments: string[];
  try {
    segments = url.pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
  } catch {
    throw new SafetyError("the attachment's file URL could not be decoded");
  }
  if (segments.some((s) => s.startsWith(':'))) {
    throw new SafetyError(
      "the attachment URL is a sharing link; this tool reads files stored in the team's SharePoint library, not links",
    );
  }
  if (segments.some((s) => s === '.' || s === '..')) {
    throw new SafetyError("the attachment's file URL is not a plain library path");
  }
  return { host: url.hostname.toLowerCase(), segments };
}

/** Graph "… → HTTP 404:" (or 403 for a site the app cannot see) from graphJson's error text. */
function unresolvable(e: unknown): boolean {
  return e instanceof Error && /→ HTTP 40[34]:/.test(e.message);
}

function drivePath(webUrl: string): string | null {
  try {
    return decodeURIComponent(new URL(webUrl).pathname).replace(/\/+$/, '').toLowerCase();
  } catch {
    return null;
  }
}

type DriveItemRef = { id?: string; name?: string; size?: number; folder?: unknown };

type ParentReference = { driveId?: string; id?: string; path?: string };

type ChannelFilesFolder = {
  id?: string;
  webUrl?: string;
  parentReference?: ParentReference;
};

type DriveItemParent = { id?: string; parentReference?: ParentReference };

async function channelFilesFolder(
  creds: TenantCreds,
  teamId: string,
  channelId: string,
): Promise<ChannelFilesFolder> {
  try {
    return await graphJson<ChannelFilesFolder>(
      creds,
      `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/filesFolder` +
        `?$select=id,parentReference,webUrl`,
    );
  } catch {
    throw new SafetyError(OUTSIDE_CHANNEL_FILES);
  }
}

/**
 * Require the resolved item to live on the channel files folder's drive and
 * under that folder. Walks parentReference ids with a bounded depth. No
 * download happens here.
 */
async function assertItemInChannelFiles(
  creds: TenantCreds,
  opts: { driveId: string; itemId: string; folder: ChannelFilesFolder },
): Promise<void> {
  const folderId = (opts.folder.id ?? '').trim();
  const folderDriveId = (opts.folder.parentReference?.driveId ?? '').trim();
  if (!folderId || !folderDriveId || opts.driveId !== folderDriveId) {
    throw new SafetyError(OUTSIDE_CHANNEL_FILES);
  }
  let item: DriveItemParent;
  try {
    item = await graphJson<DriveItemParent>(
      creds,
      `/drives/${encodeURIComponent(opts.driveId)}/items/${encodeURIComponent(opts.itemId)}` +
        `?$select=id,parentReference`,
    );
  } catch {
    throw new SafetyError(OUTSIDE_CHANNEL_FILES);
  }
  const itemDriveId = (item.parentReference?.driveId ?? opts.driveId).trim();
  if (itemDriveId !== folderDriveId) {
    throw new SafetyError(OUTSIDE_CHANNEL_FILES);
  }
  let parentId = (item.parentReference?.id ?? '').trim();
  const seen = new Set<string>();
  for (let depth = 0; depth < MAX_PARENT_WALK; depth += 1) {
    if (!parentId) throw new SafetyError(OUTSIDE_CHANNEL_FILES);
    if (parentId === folderId) return;
    if (seen.has(parentId)) throw new SafetyError(OUTSIDE_CHANNEL_FILES);
    seen.add(parentId);
    let parent: DriveItemParent;
    try {
      parent = await graphJson<DriveItemParent>(
        creds,
        `/drives/${encodeURIComponent(folderDriveId)}/items/${encodeURIComponent(parentId)}` +
          `?$select=id,parentReference`,
      );
    } catch {
      throw new SafetyError(OUTSIDE_CHANNEL_FILES);
    }
    parentId = (parent.parentReference?.id ?? '').trim();
  }
  throw new SafetyError(OUTSIDE_CHANNEL_FILES);
}

/**
 * Resolve a SharePoint file URL to its drive item: try the site path shortest
 * first (a team site is one name segment), and only grow it when no document
 * library under the resolved site matches the URL. Everything stays on
 * graph.microsoft.com; a 403 (the app cannot read sites) surfaces as-is.
 */
async function resolveDriveItem(
  creds: TenantCreds,
  parts: { host: string; segments: string[] },
): Promise<{ siteId: string; driveId: string; item: DriveItemRef }> {
  const { host, segments } = parts;
  for (let k = 2; k <= segments.length - 2; k += 1) {
    const sitePath = segments.slice(0, k);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const library = segments[k]!;
    let site: { id?: string } | undefined;
    try {
      site = await graphJson<{ id?: string }>(
        creds,
        `/sites/${encodeURIComponent(host)}:/${sitePath.map(encodeURIComponent).join('/')}`,
      );
    } catch (e) {
      if (unresolvable(e)) continue;
      throw e;
    }
    if (!site?.id) continue;
    let drives: { value?: Array<{ id?: string; webUrl?: string }> } | undefined;
    try {
      drives = await graphJson<{ value?: Array<{ id?: string; webUrl?: string }> }>(
        creds,
        `/sites/${encodeURIComponent(site.id)}/drives`,
      );
    } catch (e) {
      if (unresolvable(e)) continue;
      throw e;
    }
    const wanted = `/${[...sitePath, library].join('/')}`.toLowerCase();
    const drive = (drives?.value ?? []).find(
      (d) => d.id && d.webUrl && drivePath(d.webUrl) === wanted,
    );
    if (!drive?.id) continue;
    const itemPath = segments.slice(k + 1);
    let item: DriveItemRef | undefined;
    try {
      item = await graphJson<DriveItemRef>(
        creds,
        `/drives/${encodeURIComponent(drive.id)}/root:/${itemPath.map(encodeURIComponent).join('/')}`,
      );
    } catch (e) {
      if (unresolvable(e)) continue;
      throw e;
    }
    if (!item?.id) continue;
    if (item.folder) {
      throw new SafetyError('the attachment URL points at a folder, not a file');
    }
    return { siteId: site.id, driveId: drive.id, item };
  }
  throw new SafetyError(
    "the attachment's SharePoint location could not be resolved from its URL (no site, library and file matched it)",
  );
}

export type AttachmentDoc = {
  index: number;
  /** The attachment's name as the message shows it (untrusted, one line). */
  name: string;
  contentType: string | null;
  siteId: string;
  driveId: string;
  itemId: string;
  itemName: string;
  /** Content-Type of the download. */
  downloadContentType: string;
  /** Bytes downloaded (after the cap check). */
  size: number;
  doc: DocText;
  text: string;
  truncated: boolean;
};

/**
 * Read one attachment of a channel message (a root, or a reply addressed under
 * its root with rootMessageId) as extracted text. The caller has
 * already enforced the turn's actor access; maxChars is the clamped character
 * cap, maxBytes the download cap.
 */
export async function readAttachmentDocument(
  creds: TenantCreds,
  opts: {
    teamId: string;
    channelId: string;
    messageId: string;
    /** Root message id when messageId is a reply; the reply is fetched and checked under it. */
    rootMessageId?: string;
    name?: unknown;
    index?: unknown;
    maxChars: number;
    maxBytes: number;
  },
): Promise<AttachmentDoc> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const messageId = requireId(opts.messageId, 'messageId');
  const message = await getChannelMessage(creds, {
    teamId,
    channelId,
    messageId,
    rootMessageId: opts.rootMessageId,
  });
  const { attachment, index } = pickAttachment(message.attachments, opts);
  const adminException = await actorIsAdmin(creds);
  let parts: { host: string; segments: string[] };
  let folder: ChannelFilesFolder | undefined;
  if (adminException) {
    parts = sharePointUrlParts(attachment.contentUrl);
  } else {
    // Host regex first so a foreign host is refused before any further Graph call.
    sharePointUrlParts(attachment.contentUrl);
    folder = await channelFilesFolder(creds, teamId, channelId);
    const siteHost = hostOfWebUrl(folder.webUrl);
    if (!siteHost) throw new SafetyError(OUTSIDE_CHANNEL_FILES);
    parts = sharePointUrlParts(attachment.contentUrl, siteHost);
  }
  const { siteId, driveId, item } = await resolveDriveItem(creds, parts);
  if (!adminException) {
    if (!item.id) throw new SafetyError(OUTSIDE_CHANNEL_FILES);
    await assertItemInChannelFiles(creds, {
      driveId,
      itemId: item.id,
      folder: folder ?? {},
    });
  }
  if (typeof item.size === 'number' && item.size > opts.maxBytes) {
    throw new SafetyError(
      `Attachment size ${item.size} exceeds TEAMS_MAX_ATTACHMENT_BYTES (${opts.maxBytes})`,
    );
  }
  const res = await graphFetch(
    creds,
    `/drives/${encodeURIComponent(driveId)}/items/${
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      encodeURIComponent(item.id!)
    }/content`,
    { redirect: 'follow' },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Graph download → HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const downloadContentType = res.headers.get('content-type') ?? 'application/octet-stream';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > opts.maxBytes) {
    throw new SafetyError(
      `Downloaded size ${buf.byteLength} exceeds TEAMS_MAX_ATTACHMENT_BYTES (${opts.maxBytes})`,
    );
  }
  const itemName = collapse(item.name) || collapse(attachment.name) || 'attachment';
  const doc = await extractDocumentText(buf, itemName, downloadContentType, opts.maxBytes);
  const { text, truncated } = capText(doc.text, opts.maxChars);
  return {
    index,
    name: collapse(attachment.name) || '(unnamed)',
    contentType: attachment.contentType ?? null,
    siteId,
    driveId,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    itemId: item.id!,
    itemName,
    downloadContentType,
    size: buf.byteLength,
    doc,
    text,
    truncated,
  };
}
