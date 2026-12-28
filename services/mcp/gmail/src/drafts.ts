/**
 * Gmail drafts for mcp-gmail (hub request 5af2bd62): users.drafts.create and users.drafts.update ONLY.
 * A person opens the draft in Gmail, adds or checks recipients, edits and sends it. This module, and
 * this server, never call users.drafts.send, users.messages.send, messages.import/insert, or any
 * modify/label/trash endpoint (src/test/draft-only.test.ts scans the sources for that).
 *
 * The access token is a separate delegated token with the draft scope (policy.draftScopes, gmail.compose),
 * so the read tools keep their gmail.readonly token and work for a tenant whose Workspace admin has not
 * granted compose. The mailbox has already passed MAILBOXES and the tenant policy gate (server.ts).
 *
 * Reply drafts (support request e43aa2da): optional source_thread_id + source_message_id resolve the
 * source message on the read-only token, derive a safe In-Reply-To and a deduplicated References chain,
 * and pass message.threadId so Gmail files the unsent draft in that conversation. Still no send path.
 */
import { randomUUID } from 'node:crypto';
import { convert } from 'html-to-text';
import { getSourceMessage } from './gmail.js';
import { type AuthOptions, GoogleApiError, mailboxToken } from './google-auth.js';
import { getFetch } from './http.js';
import {
  assertGmailId,
  type GmailPolicy,
  SafetyError,
  SIGNATURE_SCOPE,
  scrubText,
} from './policy.js';
import type { TenantCreds } from './tenants.js';

export type DraftOptions = GmailPolicy & { now?: () => number };

export type DraftArgs = {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  bodyContentType?: string;
  bodyHtml?: string;
  includeSignature?: boolean;
  /** Reply threading (support request e43aa2da): both must be supplied together, or neither. */
  sourceThreadId?: string;
  sourceMessageId?: string;
};

/** RFC 5322 threading of a reply draft: the Gmail thread to save in plus derived In-Reply-To and References. */
export type DraftThreading = { threadId: string; inReplyTo: string; references: string[] };

export type ValidDraft = {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  bodyHtml?: string;
};

/** One plain address: no display name, no list, no CR/LF, no routing tricks. */
const ADDRESS_RE =
  /^[A-Za-z0-9.!#$&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function addresses(raw: unknown, field: string): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new SafetyError(`${field} must be an array of email addresses`);
  const out: string[] = [];
  for (const item of raw) {
    const a = String(item ?? '').trim();
    if (!a) continue;
    if (!ADDRESS_RE.test(a))
      throw new SafetyError(`${field} address '${a.slice(0, 80)}' is not one plain email address`);
    out.push(a);
  }
  return out;
}

/** Validate draft content before any token or Google call. */
export function validateDraftArgs(
  args: DraftArgs,
  policy: Pick<GmailPolicy, 'maxDraftRecipients' | 'maxDraftSubjectChars' | 'maxDraftBodyChars'>,
): ValidDraft {
  const to = addresses(args.to, 'to');
  const cc = addresses(args.cc, 'cc');
  const bcc = addresses(args.bcc, 'bcc');
  const n = to.length + cc.length + bcc.length;
  if (n > policy.maxDraftRecipients)
    throw new SafetyError(
      `recipient count ${n} exceeds GMAIL_MAX_DRAFT_RECIPIENTS (${policy.maxDraftRecipients})`,
    );
  const subject = args.subject != null ? String(args.subject) : '';
  if (!subject.trim()) throw new SafetyError('subject is required');
  if (/[\r\n]/.test(subject)) throw new SafetyError('subject must be a single line');
  if (subject.length > policy.maxDraftSubjectChars)
    throw new SafetyError(
      `subject length ${subject.length} exceeds GMAIL_MAX_DRAFT_SUBJECT_CHARS (${policy.maxDraftSubjectChars})`,
    );
  if (args.body == null && args.bodyHtml == null)
    throw new SafetyError('body is required unless bodyHtml is supplied');
  const ct = (args.bodyContentType ?? 'text').trim().toLowerCase();
  if (ct !== 'text' && ct !== 'html' && ct !== '')
    throw new SafetyError("body_content_type must be 'text' or 'html'");
  if (ct === 'html' && args.bodyHtml != null)
    throw new SafetyError(
      'use body as plain text with bodyHtml; do not combine bodyHtml with body_content_type=html',
    );
  const bodyHtml = args.bodyHtml ?? (ct === 'html' ? args.body : undefined);
  if (bodyHtml != null && bodyHtml.length > policy.maxDraftBodyChars)
    throw new SafetyError(
      `body length ${bodyHtml.length} exceeds GMAIL_MAX_DRAFT_BODY_CHARS (${policy.maxDraftBodyChars})`,
    );
  const body = ct === 'html' || args.body == null ? htmlToText(bodyHtml ?? '') : String(args.body);
  const d = { to, cc, bcc, subject, body, bodyHtml };
  assertBodyCaps(d, policy.maxDraftBodyChars);
  return d;
}

function encodeHeaderWord(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

const MSG_ID_MAX_CHARS = 500;
/** Caps a derived References chain; a longer chain fails instead of silently dropping history. */
export const MAX_REFERENCE_IDS = 50;

/**
 * One RFC 5322 msg-id `<local@domain>`: printable ASCII only, no whitespace (so it cannot fold,
 * split or inject a header line), exactly one @ and no extra angle brackets. Every threading value
 * that reaches a raw draft header passes here; callers never supply threading headers themselves.
 */
export function validateMsgId(raw: string, field: string): string {
  const id = (raw ?? '').trim();
  if (!id || id.length > MSG_ID_MAX_CHARS)
    throw new SafetyError(`${field} is empty or longer than ${MSG_ID_MAX_CHARS} characters`);
  const inner = id.length > 2 && id.startsWith('<') && id.endsWith('>') ? id.slice(1, -1) : '';
  if (
    !inner ||
    !/^[\x21-\x7e]+$/.test(inner) ||
    inner.includes('<') ||
    inner.includes('>') ||
    (inner.match(/@/g) ?? []).length !== 1
  ) {
    throw new SafetyError(`${field} is not a well-formed RFC 5322 message id`);
  }
  return id;
}

/** Split a References header into msg-ids; a malformed token fails, it is never silently dropped. */
export function parseReferences(raw: string): string[] {
  return (raw ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => validateMsgId(t, 'source References'));
}

/** In-Reply-To is the source message's own Message-Id; References continues its chain, deduplicated. */
export function buildThreading(
  threadId: string,
  sourceMessageIdHeader: string,
  sourceReferencesHeader: string,
): DraftThreading {
  const inReplyTo = validateMsgId(sourceMessageIdHeader, 'source Message-Id');
  const references: string[] = [];
  for (const id of [...parseReferences(sourceReferencesHeader), inReplyTo])
    if (!references.includes(id)) references.push(id);
  if (references.length > MAX_REFERENCE_IDS)
    throw new SafetyError(
      `the reply References chain has ${references.length} message ids, over the cap of ${MAX_REFERENCE_IDS}`,
    );
  return { threadId, inReplyTo, references };
}

/** Convert blocks, links and entities to a readable fallback without script/style content. */
export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [{ selector: 'img', format: 'skip' }],
  }).trimEnd();
}

export function assertBodyCaps(d: ValidDraft, cap: number): void {
  for (const body of [d.body, d.bodyHtml]) {
    if (body != null && body.length > cap)
      throw new SafetyError(
        `body length ${body.length} exceeds GMAIL_MAX_DRAFT_BODY_CHARS (${cap})`,
      );
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r?\n/g, '<br>');
}

/** RFC 5322 message, with text first and HTML second when available; base64url for Gmail. With threading, the raw draft carries the derived In-Reply-To and References (re-validated here so no unvalidated value can reach a header line). */
export function buildRawMessage(
  mailbox: string,
  d: ValidDraft,
  threading?: DraftThreading,
): string {
  const lines = [`From: ${mailbox}`];
  if (d.to.length) lines.push(`To: ${d.to.join(', ')}`);
  if (d.cc.length) lines.push(`Cc: ${d.cc.join(', ')}`);
  if (d.bcc.length) lines.push(`Bcc: ${d.bcc.join(', ')}`);
  lines.push(`Subject: ${encodeHeaderWord(d.subject)}`);
  if (threading) {
    lines.push(
      `In-Reply-To: ${validateMsgId(threading.inReplyTo, 'In-Reply-To')}`,
      `References: ${threading.references.map((id) => validateMsgId(id, 'References')).join(' ')}`,
    );
  }
  lines.push('MIME-Version: 1.0');
  const part = (type: string, body: string) =>
    `Content-Type: ${type}; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${
      Buffer.from(body, 'utf8')
        .toString('base64')
        .match(/.{1,76}/g)
        ?.join('\r\n') ?? ''
    }\r\n`;
  let mime: string;
  if (d.bodyHtml != null) {
    const boundary = `axle-${randomUUID()}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '');
    mime =
      lines.join('\r\n') +
      `\r\n--${boundary}\r\n` +
      part('text/plain', d.body) +
      `--${boundary}\r\n` +
      part('text/html', d.bodyHtml) +
      `--${boundary}--\r\n`;
  } else {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    mime = lines.join('\r\n') + '\r\n' + part('text/plain', d.body);
  }
  return Buffer.from(mime, 'utf8').toString('base64url');
}

type SendAs = { sendAsEmail?: string; isDefault?: boolean; signature?: string };

/** Best effort on a separate token: missing settings authorization must never block composing. */
export async function appendSignature(
  creds: TenantCreds,
  mailbox: string,
  d: ValidDraft,
  args: DraftArgs,
  opts: DraftOptions,
  actionLabel = 'draft saved',
): Promise<string | undefined> {
  if (args.includeSignature === false) return undefined;
  let aliases: SendAs[];
  try {
    const token = await mailboxToken(creds, mailbox, { ...opts, scopes: [SIGNATURE_SCOPE] });
    const res = await getFetch()(`${opts.gmailApiBase}/users/me/settings/sendAs`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new GoogleApiError('signature lookup', res.status, '');
    aliases = ((await res.json()) as { sendAs?: SendAs[] }).sendAs ?? [];
  } catch {
    // No provider error text or credentials in the successful result.
    return `Gmail signature lookup unavailable; ${actionLabel} without an automatic signature. Ask the Workspace admin to authorize ${SIGNATURE_SCOPE} on the DWD client and check settings access.`;
  }
  const signature = (
    aliases.find((a) => a.sendAsEmail?.toLowerCase() === mailbox.toLowerCase()) ??
    aliases.find((a) => a.isDefault)
  )?.signature;
  if (!signature?.trim()) return undefined;
  const text = htmlToText(signature).trim();
  // Updates replace content; inspect the caller's replacement to avoid signing it twice.
  const html = d.bodyHtml ?? escapeHtml(d.body);
  const hasHtmlSignature =
    html.includes(signature) || (text !== '' && htmlToText(html).trimEnd().endsWith(text));
  if (!hasHtmlSignature) {
    const addition = `<br><br><div class="gmail_signature">${signature}</div>`;
    d.bodyHtml = /<\/body\s*>/i.test(html)
      ? // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        html.replace(/<\/body\s*>/i, () => addition + '</body>')
      : html + addition;
  }
  if (text && !d.body.trimEnd().endsWith(text)) d.body += `\n\n${text}`;
  assertBodyCaps(d, opts.maxDraftBodyChars);
  return undefined;
}

async function draftsCall<T>(
  creds: TenantCreds,
  mailbox: string,
  method: 'POST' | 'PUT',
  path: string,
  payload: unknown,
  opts: DraftOptions,
): Promise<T> {
  const token = await mailboxToken(creds, mailbox, {
    ...opts,
    scopes: opts.draftScopes,
  } as AuthOptions);
  const res = await getFetch()(`${opts.gmailApiBase}/users/me${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GoogleApiError(
      `Gmail ${method} ${path.replace(/\/drafts\/.+$/, '/drafts/{id}')}`,
      res.status,
      scrubText(text.replace(/\s+/g, ' ').trim(), 300),
    );
  }
  return (await res.json()) as T;
}

export type DraftResult = {
  draftId: string;
  messageId: string;
  threadId: string;
  mailbox: string;
  to: string[];
  subject: string;
  signatureNote?: string;
};

type GmailDraft = { id?: string; message?: { id?: string; threadId?: string } };

/**
 * Resolve reply threading from the caller's source ids on the READ-ONLY token: fetch the source message
 * (users.messages.get, metadata only), require it to live in the supplied thread, and derive In-Reply-To
 * plus a deduplicated References chain from its own headers. A half-supplied pair, a malformed id, a
 * thread mismatch or a malformed derived header fails before any draft is written. Callers never
 * supply raw threading headers; everything in the raw draft is derived and validated server-side.
 */
export async function resolveThreading(
  creds: TenantCreds,
  mailbox: string,
  args: DraftArgs,
  opts: DraftOptions,
): Promise<DraftThreading> {
  if ((args.sourceThreadId == null) !== (args.sourceMessageId == null))
    throw new SafetyError(
      'source_thread_id and source_message_id must be supplied together to save a reply draft in an existing thread',
    );
  const threadId = assertGmailId(args.sourceThreadId, 'source_thread_id');
  const sourceMessageId = assertGmailId(args.sourceMessageId, 'source_message_id');
  const src = await getSourceMessage(creds, mailbox, sourceMessageId, opts);
  if (!src.threadId) throw new SafetyError(`source message ${sourceMessageId} has no thread id`);
  if (src.threadId !== threadId)
    throw new SafetyError(
      `source message ${sourceMessageId} is in thread ${src.threadId}, not the supplied source_thread_id ${threadId}`,
    );
  return buildThreading(threadId, src.messageIdHeader, src.referencesHeader);
}

/** users.drafts.create: POST /users/me/drafts {message:{raw[, threadId]}}. Saved in the mailbox's Drafts (in the source thread for a reply); never sent. */
export async function createDraft(
  creds: TenantCreds,
  mailbox: string,
  args: DraftArgs,
  opts: DraftOptions,
): Promise<DraftResult> {
  const d = validateDraftArgs(args, opts);
  const threading =
    args.sourceThreadId != null || args.sourceMessageId != null
      ? await resolveThreading(creds, mailbox, args, opts)
      : undefined;
  const signatureNote = await appendSignature(creds, mailbox, d, args, opts);
  const message = {
    raw: buildRawMessage(mailbox, d, threading),
    ...(threading ? { threadId: threading.threadId } : {}),
  };
  const r = await draftsCall<GmailDraft>(creds, mailbox, 'POST', '/drafts', { message }, opts);
  return {
    draftId: r.id ?? '',
    messageId: r.message?.id ?? '',
    threadId: r.message?.threadId ?? '',
    mailbox,
    to: d.to,
    subject: d.subject,
    ...(signatureNote ? { signatureNote } : {}),
  };
}

/**
 * users.drafts.update: PUT /users/me/drafts/{id} {id, message:{raw[, threadId]}}. Replaces the draft's content (subject,
 * body and recipients as given). The drafts collection holds only unsent drafts, so a received or sent
 * message cannot be addressed here; never sent.
 */
export async function updateDraft(
  creds: TenantCreds,
  mailbox: string,
  draftId: string,
  args: DraftArgs,
  opts: DraftOptions,
): Promise<DraftResult> {
  const id = assertGmailId(draftId, 'draft_id');
  const d = validateDraftArgs(args, opts);
  const threading =
    args.sourceThreadId != null || args.sourceMessageId != null
      ? await resolveThreading(creds, mailbox, args, opts)
      : undefined;
  const signatureNote = await appendSignature(creds, mailbox, d, args, opts);
  const message = {
    raw: buildRawMessage(mailbox, d, threading),
    ...(threading ? { threadId: threading.threadId } : {}),
  };
  const r = await draftsCall<GmailDraft>(
    creds,
    mailbox,
    'PUT',
    `/drafts/${encodeURIComponent(id)}`,
    { id, message },
    opts,
  );
  return {
    draftId: r.id ?? id,
    messageId: r.message?.id ?? '',
    threadId: r.message?.threadId ?? '',
    mailbox,
    to: d.to,
    subject: d.subject,
    ...(signatureNote ? { signatureNote } : {}),
  };
}

export type DeleteDraftResult = {
  deleted: true;
  draftId: string;
  mailbox: string;
  threadId: string;
  subject: string;
  to: string[];
};

type GmailDraftMeta = {
  id?: string;
  message?: {
    id?: string;
    threadId?: string;
    payload?: { headers?: Array<{ name?: string; value?: string }> };
  };
};

function draftHeader(meta: GmailDraftMeta, name: string): string {
  const want = name.toLowerCase();
  const h = meta.message?.payload?.headers?.find((x) => x.name?.toLowerCase() === want);
  return h?.value ? scrubText(h.value.trim(), 500) : '';
}

/**
 * users.drafts.delete (SC01, opt-in mailDraftDeletes=true): verifies the id exists as an unsent
 * draft via GET /users/me/drafts/{id}?format=metadata, then issues DELETE /users/me/drafts/{id}
 * using the separate gmail.compose token only. Never addresses /messages, /threads, or /send.
 */
export async function deleteDraft(
  creds: TenantCreds,
  mailbox: string,
  draftId: string,
  opts: DraftOptions,
): Promise<DeleteDraftResult> {
  const id = assertGmailId(draftId, 'draft_id');
  const encodedId = encodeURIComponent(id);
  const token = await mailboxToken(creds, mailbox, {
    ...opts,
    scopes: opts.draftScopes,
  } as AuthOptions);

  const metaRes = await getFetch()(
    `${opts.gmailApiBase}/users/me/drafts/${encodedId}?format=metadata`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    },
  );
  if (metaRes.status === 404) {
    throw new SafetyError(
      `draft '${id}' was not found in '${mailbox}' (only unsent drafts may be deleted)`,
    );
  }
  if (!metaRes.ok) {
    const text = await metaRes.text().catch(() => '');
    throw new GoogleApiError(
      'Gmail GET /drafts/{id}',
      metaRes.status,
      scrubText(text.replace(/\s+/g, ' ').trim(), 300),
    );
  }
  const meta = (await metaRes.json()) as GmailDraftMeta;
  const threadId = meta.message?.threadId ?? '';
  const subject = draftHeader(meta, 'Subject');
  const toRaw = draftHeader(meta, 'To');
  const to = toRaw
    ? toRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const delRes = await getFetch()(`${opts.gmailApiBase}/users/me/drafts/${encodedId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!delRes.ok) {
    const text = await delRes.text().catch(() => '');
    throw new GoogleApiError(
      'Gmail DELETE /drafts/{id}',
      delRes.status,
      scrubText(text.replace(/\s+/g, ' ').trim(), 300),
    );
  }
  return { deleted: true, draftId: id, mailbox, threadId, subject, to };
}
