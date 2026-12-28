/**
 * Gmail REST v1 client for mcp-gmail (raw fetch, read-only; port of the legacy gmail.py
 * search/message/thread/whoami). The access token comes from google-auth.ts for a
 * mailbox that already passed the tenant allowlist; it is never logged or returned.
 * Response bodies are untrusted user data.
 */

import { type AuthOptions, GoogleApiError, mailboxToken } from './google-auth.js';
import { getFetch } from './http.js';
import {
  assertGmailId,
  clampMaxResults,
  type GmailPolicy,
  SafetyError,
  scrubText,
} from './policy.js';
import type { TenantCreds } from './tenants.js';

export type GmailOptions = GmailPolicy & { now?: () => number };

export const SEARCH_HEADERS = ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-Id'] as const;
export const MESSAGE_HEADERS = [...SEARCH_HEADERS, 'In-Reply-To', 'References'] as const;
export const THREAD_SNIPPET_CHARS = 500;
const SEARCH_FETCH_CONCURRENCY = 8;

// ─── Gmail API shapes (subset) ───────────────────────────────────────────────

export interface GmailHeader {
  name?: string;
  value?: string;
}
export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}
export interface GmailMessage {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  sizeEstimate?: number;
  payload?: GmailPart;
}

// ─── Output shapes ───────────────────────────────────────────────────────────

export interface SearchHit {
  id: string;
  threadId: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  messageId: string;
  snippet: string;
  labelIds: string[];
}
export interface SearchResult {
  mailbox: string;
  q: string;
  resultSizeEstimate?: number;
  messages: SearchHit[];
  nextPageToken?: string;
}
export interface AttachmentMeta {
  filename: string;
  mimeType: string;
  size: number;
}
/** One attachment's content: data is standard base64, capped at GMAIL_MAX_ATTACHMENT_BYTES. */
export interface AttachmentData {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  data: string;
}
/** Which attachment gmail_get_message should fetch: exactly one of filename or index. */
export interface AttachmentSelector {
  filename?: string;
  index?: number;
}
export interface FullMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate?: string;
  headers: Record<string, string>;
  snippet: string;
  text: string;
  textSource: 'text/plain' | 'text/html' | 'none';
  textTruncated: boolean;
  attachments: AttachmentMeta[];
}
export interface ThreadMessage {
  id: string;
  headers: Record<string, string>;
  labelIds: string[];
  snippet: string;
  attachments: number;
}
export interface ThreadResult {
  threadId: string;
  messageCount: number;
  messages: ThreadMessage[];
}
export interface Profile {
  emailAddress?: string;
  messagesTotal?: number;
  threadsTotal?: number;
  historyId?: string;
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** Case-insensitive header lookup; "" when absent. */
export function headerValue(headers: GmailHeader[] | undefined, name: string): string {
  const n = name.toLowerCase();
  for (const h of headers ?? []) if ((h.name ?? '').toLowerCase() === n) return h.value ?? '';
  return '';
}

export function pickHeaders(
  headers: GmailHeader[] | undefined,
  names: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = headerValue(headers, n);
    if (v) out[n] = v;
  }
  return out;
}

export function decodeBase64Url(data: string | undefined): string {
  if (!data) return '';
  try {
    return Buffer.from(data, 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Drop scripts/styles, tags and comments; unescape common entities; collapse whitespace. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>|<\/h[1-6]>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ent: string) => {
      if (ent[0] === '#') {
        const code =
          ent[1]?.toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return HTML_ENTITIES[ent.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function walkParts(part: GmailPart | undefined, visit: (p: GmailPart) => void): void {
  if (!part) return;
  visit(part);
  for (const sub of part.parts ?? []) walkParts(sub, visit);
}

/**
 * Body text of a message: the first text/plain part anywhere in the MIME tree (depth-first),
 * else the first text/html part with tags stripped. Attachments (parts with a filename)
 * are never used as text.
 */
export function extractText(payload: GmailPart | undefined): {
  text: string;
  source: FullMessage['textSource'];
} {
  let plain: string | null = null;
  let html: string | null = null;
  walkParts(payload, (p) => {
    if (p.filename) return;
    const mt = (p.mimeType ?? '').toLowerCase();
    const data = p.body?.data;
    if (!data) return;
    if (plain === null && mt.startsWith('text/plain')) plain = decodeBase64Url(data);
    else if (html === null && mt.startsWith('text/html')) html = decodeBase64Url(data);
  });
  if (plain !== null && (plain as string).trim() !== '')
    return { text: plain as string, source: 'text/plain' };
  if (html !== null) return { text: stripHtml(html as string), source: 'text/html' };
  if (plain !== null) return { text: plain as string, source: 'text/plain' };
  return { text: '', source: 'none' };
}

/** Attachment metadata only (filename, mimeType, size); content is never fetched. */
export function collectAttachments(payload: GmailPart | undefined): AttachmentMeta[] {
  const out: AttachmentMeta[] = [];
  walkParts(payload, (p) => {
    if (!p.filename) return;
    out.push({
      filename: p.filename,
      mimeType: p.mimeType ?? 'application/octet-stream',
      size: p.body?.size ?? 0,
    });
  });
  return out;
}

/** The attachment selector must name exactly one attachment: filename or index. */
export function assertAttachmentSelector(sel: AttachmentSelector): void {
  const hasName = typeof sel.filename === 'string' && sel.filename.trim() !== '';
  const hasIndex = typeof sel.index === 'number';
  if (hasName === hasIndex)
    throw new SafetyError('attachment must name exactly one of filename or index');
}

/**
 * The one attachment part the selector points at, from the same walk order as
 * collectAttachments. A filename that matches zero or two parts is refused.
 */
export function selectAttachment(
  payload: GmailPart | undefined,
  sel: AttachmentSelector,
): GmailPart & { filename: string } {
  const parts: (GmailPart & { filename: string })[] = [];
  walkParts(payload, (p) => {
    // walkParts yields GmailPart; only parts with a filename are attachments.
    if (p.filename) parts.push(p as GmailPart & { filename: string });
  });
  if (typeof sel.index === 'number') {
    if (!Number.isInteger(sel.index) || sel.index < 0 || sel.index >= parts.length) {
      throw new SafetyError(
        parts.length
          ? `attachment index ${sel.index} is out of range (0-${parts.length - 1})`
          : 'the message has no attachments',
      );
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    return parts[sel.index]!;
  }
  const name = (sel.filename ?? '').trim();
  const hits = parts.filter((p) => p.filename === name);
  if (hits.length === 0) {
    throw new SafetyError(
      `no attachment named '${name}'; the message has ${parts.length ? parts.map((p) => p.filename).join(', ') : 'no attachments'}`,
    );
  }
  if (hits.length > 1)
    throw new SafetyError(`${hits.length} attachments are named '${name}'; select one by index`);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return hits[0]!;
}

export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

export function toSearchHit(m: GmailMessage): SearchHit {
  const h = m.payload?.headers;
  return {
    id: m.id ?? '',
    threadId: m.threadId ?? '',
    from: headerValue(h, 'From'),
    to: headerValue(h, 'To'),
    cc: headerValue(h, 'Cc'),
    subject: headerValue(h, 'Subject'),
    date: headerValue(h, 'Date'),
    messageId: headerValue(h, 'Message-Id'),
    snippet: (m.snippet ?? '').slice(0, 200),
    labelIds: m.labelIds ?? [],
  };
}

export function toFullMessage(m: GmailMessage, maxBodyChars: number): FullMessage {
  const { text, source } = extractText(m.payload);
  const t = truncateText(text, maxBodyChars);
  return {
    id: m.id ?? '',
    threadId: m.threadId ?? '',
    labelIds: m.labelIds ?? [],
    internalDate: m.internalDate,
    headers: pickHeaders(m.payload?.headers, MESSAGE_HEADERS),
    snippet: m.snippet ?? '',
    text: t.text,
    textSource: source,
    textTruncated: t.truncated,
    attachments: collectAttachments(m.payload),
  };
}

export function toThreadMessage(m: GmailMessage): ThreadMessage {
  const { text } = extractText(m.payload);
  const snippet = (text.trim() || m.snippet || '').slice(0, THREAD_SNIPPET_CHARS);
  return {
    id: m.id ?? '',
    headers: pickHeaders(m.payload?.headers, MESSAGE_HEADERS),
    labelIds: m.labelIds ?? [],
    snippet,
    attachments: collectAttachments(m.payload).length,
  };
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

async function gmailGet<T>(
  creds: TenantCreds,
  mailbox: string,
  path: string,
  opts: GmailOptions,
): Promise<T> {
  const token = await mailboxToken(creds, mailbox, opts as AuthOptions);
  const res = await getFetch()(`${opts.gmailApiBase}/users/me${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GoogleApiError(
      `Gmail GET ${path.split('?')[0]}`,
      res.status,
      scrubText(text.replace(/\s+/g, ' ').trim(), 300),
    );
  }
  return (await res.json()) as T;
}

async function mapLimited<A, B>(items: A[], limit: number, fn: (a: A) => Promise<B>): Promise<B[]> {
  const out: B[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function search(
  creds: TenantCreds,
  mailbox: string,
  args: { q: string; maxResults?: number; pageToken?: string },
  opts: GmailOptions,
): Promise<SearchResult> {
  const q = (args.q ?? '').trim();
  const params = new URLSearchParams({
    maxResults: String(clampMaxResults(args.maxResults, opts.maxResults)),
  });
  if (q) params.set('q', q);
  if (args.pageToken) params.set('pageToken', args.pageToken);
  const list = await gmailGet<{
    messages?: { id: string; threadId?: string }[];
    nextPageToken?: string;
    resultSizeEstimate?: number;
  }>(creds, mailbox, `/messages?${params}`, opts);
  const ids = (list.messages ?? []).map((m) => m.id).filter(Boolean);
  const meta = new URLSearchParams({ format: 'metadata' });
  for (const h of SEARCH_HEADERS) meta.append('metadataHeaders', h);
  const messages = await mapLimited(ids, SEARCH_FETCH_CONCURRENCY, (id) =>
    gmailGet<GmailMessage>(
      creds,
      mailbox,
      `/messages/${encodeURIComponent(id)}?${meta}`,
      opts,
    ).then(toSearchHit),
  );
  const out: SearchResult = { mailbox, q, messages };
  if (list.resultSizeEstimate != null) out.resultSizeEstimate = list.resultSizeEstimate;
  if (list.nextPageToken) out.nextPageToken = list.nextPageToken;
  return out;
}

export async function getMessage(
  creds: TenantCreds,
  mailbox: string,
  id: string,
  opts: GmailOptions,
  attachment?: AttachmentSelector,
): Promise<AttachmentData | FullMessage> {
  const mid = assertGmailId(id, 'id');
  if (attachment) assertAttachmentSelector(attachment);
  const m = await gmailGet<GmailMessage>(
    creds,
    mailbox,
    `/messages/${encodeURIComponent(mid)}?format=full`,
    opts,
  );
  if (!attachment) return toFullMessage(m, opts.maxBodyChars);
  const part = selectAttachment(m.payload, attachment);
  const declared = part.body?.size ?? 0;
  if (declared > opts.maxAttachmentBytes) {
    throw new SafetyError(
      `attachment '${part.filename}' is ${declared} bytes, over GMAIL_MAX_ATTACHMENT_BYTES (${opts.maxAttachmentBytes})`,
    );
  }
  // Small attachments can carry their bytes inline in format=full; larger ones need users.messages.attachments.get.
  let raw = part.body?.data;
  if (!raw && part.body?.attachmentId) {
    const att = await gmailGet<{ data?: string; size?: number }>(
      creds,
      mailbox,
      `/messages/${encodeURIComponent(mid)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
      opts,
    );
    raw = att.data;
  }
  if (!raw) throw new SafetyError(`attachment '${part.filename}' has no retrievable content`);
  // Gmail encodes both inline and fetched attachment data as base64url.
  const bytes = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (bytes.length > opts.maxAttachmentBytes) {
    throw new SafetyError(
      `attachment '${part.filename}' is ${bytes.length} bytes, over GMAIL_MAX_ATTACHMENT_BYTES (${opts.maxAttachmentBytes})`,
    );
  }
  return {
    id: mid,
    filename: part.filename,
    mimeType: part.mimeType ?? 'application/octet-stream',
    size: bytes.length,
    data: bytes.toString('base64'),
  };
}

/** What a reply draft needs from the message being replied to, on the read-only token. */
export interface SourceMessageMeta {
  id: string;
  threadId: string;
  messageIdHeader: string;
  referencesHeader: string;
}

/**
 * Fetch one message's threading metadata (Message-Id, References) with format=metadata on the
 * read-only token, for deriving a reply draft's In-Reply-To and References. Read-only like every
 * other call here; the draft write itself stays on the separate gmail.compose token (drafts.ts).
 */
export async function getSourceMessage(
  creds: TenantCreds,
  mailbox: string,
  id: string,
  opts: GmailOptions,
): Promise<SourceMessageMeta> {
  const mid = assertGmailId(id, 'source_message_id');
  const meta = new URLSearchParams({ format: 'metadata' });
  for (const h of ['Message-Id', 'References']) meta.append('metadataHeaders', h);
  const m = await gmailGet<GmailMessage>(
    creds,
    mailbox,
    `/messages/${encodeURIComponent(mid)}?${meta}`,
    opts,
  );
  return {
    id: m.id ?? mid,
    threadId: m.threadId ?? '',
    messageIdHeader: headerValue(m.payload?.headers, 'Message-Id'),
    referencesHeader: headerValue(m.payload?.headers, 'References'),
  };
}

export async function getThread(
  creds: TenantCreds,
  mailbox: string,
  threadId: string,
  opts: GmailOptions,
): Promise<ThreadResult> {
  const tid = assertGmailId(threadId, 'threadId');
  const th = await gmailGet<{ id?: string; messages?: GmailMessage[] }>(
    creds,
    mailbox,
    `/threads/${encodeURIComponent(tid)}?format=full`,
    opts,
  );
  const messages = (th.messages ?? []).map(toThreadMessage);
  return { threadId: th.id ?? tid, messageCount: messages.length, messages };
}

export async function getProfile(
  creds: TenantCreds,
  mailbox: string,
  opts: GmailOptions,
): Promise<Profile> {
  const p = await gmailGet<Profile>(creds, mailbox, '/profile', opts);
  return {
    emailAddress: p.emailAddress,
    messagesTotal: p.messagesTotal,
    threadsTotal: p.threadsTotal,
    historyId: p.historyId,
  };
}
