/**
 * Opt-in persona- and recipient-allowlist-scoped Gmail send for mcp-gmail (issue #2361):
 * POST /users/me/messages/send using ONLY the existing gmail.compose delegated token
 * (policy.draftScopes). No broader Google OAuth scope is requested.
 *
 * Callers must already have passed:
 *   1. TenantResolver.mailboxFor (int--gmail--<slug>--MAILBOXES),
 *   2. strict input validation (validateSendArgs), and
 *   3. sendGate (tenant policy mailSend: exact persona, exact mailbox, exact recipient allowlist).
 *
 * Never calls import, insert, modify, batchModify, batchDelete, trash, untrash, labels, PATCH,
 * or DELETE.
 */
import {
  appendSignature,
  assertBodyCaps,
  buildRawMessage,
  type DraftArgs,
  type DraftOptions,
  htmlToText,
  resolveThreading,
  type ValidDraft,
} from './drafts.js';
import { type AuthOptions, GoogleApiError, mailboxToken } from './google-auth.js';
import { getFetch } from './http.js';
import { type GmailPolicy, SafetyError, scrubText } from './policy.js';
import { parseStrictEmailAddress } from './tenant-policy.js';
import type { TenantCreds } from './tenants.js';

export type SendArgs = DraftArgs;

export type SendResult = {
  sent: true;
  messageId: string;
  threadId: string;
  mailbox: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  signatureNote?: string;
};

function strictAddresses(raw: unknown, field: string, required: boolean): string[] {
  if (raw == null) {
    if (required) throw new SafetyError(`${field} is required and must be a non-empty array`);
    return [];
  }
  if (!Array.isArray(raw)) throw new SafetyError(`${field} must be an array of email addresses`);
  if (required && raw.length === 0) {
    throw new SafetyError(`${field} is required and must contain at least one recipient`);
  }
  const out: string[] = [];
  for (const item of raw) {
    const parsed = parseStrictEmailAddress(item);
    if (!parsed.ok) {
      throw new SafetyError(`${field} recipient is invalid (${parsed.reason})`);
    }
    if (!out.includes(parsed.address)) out.push(parsed.address);
  }
  return out;
}

/** Validate send content strictly before any policy gate, token, or Google call. */
export function validateSendArgs(
  args: SendArgs,
  policy: Pick<GmailPolicy, 'maxDraftRecipients' | 'maxDraftSubjectChars' | 'maxDraftBodyChars'>,
): ValidDraft {
  const rawCount =
    (Array.isArray(args.to) ? args.to.length : 0) +
    (Array.isArray(args.cc) ? args.cc.length : 0) +
    (Array.isArray(args.bcc) ? args.bcc.length : 0);
  if (rawCount > policy.maxDraftRecipients) {
    throw new SafetyError(
      `recipient count ${rawCount} exceeds GMAIL_MAX_DRAFT_RECIPIENTS (${policy.maxDraftRecipients})`,
    );
  }
  const to = strictAddresses(args.to, 'to', true);
  const cc = strictAddresses(args.cc, 'cc', false);
  const bcc = strictAddresses(args.bcc, 'bcc', false);
  const subject = args.subject != null ? String(args.subject) : '';
  if (!subject.trim()) throw new SafetyError('subject is required');
  if (/[\r\n]/.test(subject)) throw new SafetyError('subject must be a single line');
  if (subject.length > policy.maxDraftSubjectChars) {
    throw new SafetyError(
      `subject length ${subject.length} exceeds GMAIL_MAX_DRAFT_SUBJECT_CHARS (${policy.maxDraftSubjectChars})`,
    );
  }
  if (args.body == null && args.bodyHtml == null) {
    throw new SafetyError('body is required unless bodyHtml is supplied');
  }
  const ct = (args.bodyContentType ?? 'text').trim().toLowerCase();
  if (ct !== 'text' && ct !== 'html' && ct !== '') {
    throw new SafetyError("body_content_type must be 'text' or 'html'");
  }
  if (ct === 'html' && args.bodyHtml != null) {
    throw new SafetyError(
      'use body as plain text with bodyHtml; do not combine bodyHtml with body_content_type=html',
    );
  }
  const bodyHtml = args.bodyHtml ?? (ct === 'html' ? args.body : undefined);
  if (bodyHtml != null && bodyHtml.length > policy.maxDraftBodyChars) {
    throw new SafetyError(
      `body length ${bodyHtml.length} exceeds GMAIL_MAX_DRAFT_BODY_CHARS (${policy.maxDraftBodyChars})`,
    );
  }
  const body = ct === 'html' || args.body == null ? htmlToText(bodyHtml ?? '') : String(args.body);
  const valid: ValidDraft = { to, cc, bcc, subject, body, bodyHtml };
  assertBodyCaps(valid, policy.maxDraftBodyChars);
  return valid;
}

type GmailSentMessage = { id?: string; threadId?: string };

/**
 * users.messages.send: POST /users/me/messages/send {raw[, threadId]} using ONLY policy.draftScopes
 * (gmail.compose). Re-validates all arguments before sending.
 */
export async function sendMessage(
  creds: TenantCreds,
  mailbox: string,
  args: SendArgs,
  opts: DraftOptions,
): Promise<SendResult> {
  const d = validateSendArgs(args, opts);
  const threading =
    args.sourceThreadId != null || args.sourceMessageId != null
      ? await resolveThreading(creds, mailbox, args, opts)
      : undefined;
  const signatureNote = await appendSignature(creds, mailbox, d, args, opts, 'message sent');
  const payload = {
    raw: buildRawMessage(mailbox, d, threading),
    ...(threading ? { threadId: threading.threadId } : {}),
  };
  const token = await mailboxToken(creds, mailbox, {
    ...opts,
    scopes: opts.draftScopes,
  } as AuthOptions);
  const res = await getFetch()(`${opts.gmailApiBase}/users/me/messages/send`, {
    method: 'POST',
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
      'Gmail POST /messages/send',
      res.status,
      scrubText(text.replace(/\s+/g, ' ').trim(), 300),
    );
  }
  const r = (await res.json()) as GmailSentMessage;
  return {
    sent: true,
    messageId: r.id ?? '',
    threadId: r.threadId ?? '',
    mailbox,
    to: d.to,
    cc: d.cc,
    bcc: d.bcc,
    subject: d.subject,
    ...(signatureNote ? { signatureNote } : {}),
  };
}
