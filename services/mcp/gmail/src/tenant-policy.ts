/**
 * Per-tenant policy for mcp-gmail (hub-held guardrail, the mcp-outlook pattern).
 *
 * The hub chart renders fleet values mcp.servers.gmail.tenantPolicy.<slug> into ConfigMap
 * mcp-gmail-tenant-policy, mounted at MCP_TENANT_POLICY_DIR (`<slug>.json`), read AT REQUEST TIME.
 *
 *   {
 *     "mailDrafts": true,                       // gmail_create_draft / gmail_update_draft (opt-in)
 *     "draftMailboxes": ["owner@example.com"],  // optional: the only mailboxes drafts may be saved in
 *     "mailSend": {                             // opt-in scoped send (default off; never a boolean)
 *       "persona": "sales",                     // exactly one lowercase X-Axle-Persona id
 *       "mailbox": "sales@example.com",         // exactly one from-mailbox (must also be in MAILBOXES)
 *       "allowedRecipients": ["a@example.com"]  // non-empty exact email allowlist (no wildcards/domains)
 *     }
 *   }
 *
 * Drafts and sending are always per-tenant opt-ins: no directory, no file, an unreadable or invalid
 * file, or an unknown key (a misspelt key must not silently leave a guard off) fails closed without
 * any Google call. The read tools never consult this file. Sending stays off for every persona and
 * tenant unless `mailSend` explicitly names one persona, one mailbox, and a non-empty exact
 * recipient list.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERSONA_RE } from './tenant-header.js';

const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
const MAX_POLICY_BYTES = 64 * 1024;
const ADDRESS_RE =
  /^[A-Za-z0-9.!#$&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** Strict RFC 5322 dot-atom local part without '%', '!' routing forms or '*' wildcards. */
const STRICT_LOCAL_RE = /^[A-Za-z0-9#$&'+/=?^_`{|}~-]+(?:\.[A-Za-z0-9#$&'+/=?^_`{|}~-]+)*$/;
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const TENANT_POLICY_KEYS: readonly string[] = [
  'mailDrafts',
  'draftMailboxes',
  'mailDraftDeletes',
  'allowedDraftRecipientDomains',
  'mailSend',
];
const MAIL_SEND_KEYS: readonly string[] = ['persona', 'mailbox', 'allowedRecipients'];

export type ParsedStrictEmail = { ok: true; address: string } | { ok: false; reason: string };

/**
 * Strict parser for one plain ASCII email address (`local@domain`), lowercased.
 * Rejects control characters (including CR/LF before trimming), display names, route addresses,
 * comments, quoted/bracketed forms, comma/semicolon lists, wildcards, domain-only entries,
 * '%'/'!' routing forms, IP literals, and non-ASCII/zero-width look-alikes.
 */
export function parseStrictEmailAddress(raw: unknown): ParsedStrictEmail {
  if (typeof raw !== 'string') return { ok: false, reason: 'address must be a string' };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character rejection is intentional
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, reason: 'control characters are refused' };
  }
  const a = raw.trim();
  if (!a) return { ok: false, reason: 'empty address' };
  if (a.length > 320) return { ok: false, reason: 'address exceeds 320 characters' };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: non-ASCII rejection is intentional
  if (/[^\x00-\x7e]/.test(a)) {
    return { ok: false, reason: 'non-ASCII characters are refused' };
  }
  if (a.includes('*')) {
    return { ok: false, reason: 'wildcards are refused; pass an exact email address' };
  }
  if (/[<>"(),;:[\]\\]/.test(a)) {
    return {
      ok: false,
      reason:
        'display names, route addresses, comments, quoted/bracketed forms and lists are refused; pass one plain email address',
    };
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: whitespace/control rejection is intentional
  if (/[\x00-\x20\x7f]/.test(a)) {
    return { ok: false, reason: 'whitespace and control characters are refused' };
  }
  const at = a.indexOf('@');
  if (at < 0 || at !== a.lastIndexOf('@')) {
    return { ok: false, reason: "an address must contain exactly one '@'" };
  }
  const local = a.slice(0, at);
  if (!local || local.length > 64 || !STRICT_LOCAL_RE.test(local)) {
    return {
      ok: false,
      reason: "local part is not a plain dot-atom ('%' and '!' routing forms are refused)",
    };
  }
  const domain = a.slice(at + 1).toLowerCase();
  if (!domain || domain.length > 253 || !DOMAIN_RE.test(domain)) {
    return { ok: false, reason: 'domain is not a plain ASCII hostname' };
  }
  return { ok: true, address: `${local.toLowerCase()}@${domain}` };
}

export type MailSendPolicy = {
  /** Exactly one lowercase X-Axle-Persona id allowed to call gmail_send. */
  persona: string;
  /** Lower-cased single from-mailbox allowed to send (narrows MAILBOXES, never widens it). */
  mailbox: string;
  /** Non-empty lower-cased exact email allowlist (to, cc, bcc must all be in this list). */
  allowedRecipients: string[];
};

export type TenantPolicy = {
  mailDrafts?: boolean;
  /** Lower-cased; when set, the only mailboxes a draft may be saved in (narrows MAILBOXES, never widens it). */
  draftMailboxes?: string[];
  /** Opt-in: enables gmail_delete_draft (users.drafts.delete only; also requires mailDrafts=true). */
  mailDraftDeletes?: boolean;
  /** Optional lower-cased hostnames: when set, every draft to/cc/bcc must be in one of these exact domains. */
  allowedDraftRecipientDomains?: string[];
  /** Opt-in: enables gmail_send for exactly one persona, one mailbox, and an exact recipient list. */
  mailSend?: MailSendPolicy;
};

export type TenantPolicyStatus = {
  state: 'none' | 'missing' | 'loaded' | 'invalid';
  source: string;
  policy: TenantPolicy;
  error?: string;
};

/** Validate a parsed policy document; throws on an unknown key, a wrong type or a bad address/domain. */
export function parseTenantPolicy(raw: unknown): TenantPolicy {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('tenant policy must be a JSON object');
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !TENANT_POLICY_KEYS.includes(k));
  if (unknown.length)
    throw new Error(
      `unknown key(s) ${unknown.join(', ')} (known: ${TENANT_POLICY_KEYS.join(', ')})`,
    );
  const out: TenantPolicy = {};
  if (obj.mailDrafts !== undefined) {
    if (typeof obj.mailDrafts !== 'boolean') throw new Error('mailDrafts must be a boolean');
    out.mailDrafts = obj.mailDrafts;
  }
  if (obj.mailDraftDeletes !== undefined) {
    if (typeof obj.mailDraftDeletes !== 'boolean')
      throw new Error('mailDraftDeletes must be a boolean');
    out.mailDraftDeletes = obj.mailDraftDeletes;
  }
  if (obj.draftMailboxes !== undefined) {
    if (!Array.isArray(obj.draftMailboxes) || obj.draftMailboxes.length === 0)
      throw new Error('draftMailboxes must be a non-empty array of addresses');
    const list: string[] = [];
    for (const v of obj.draftMailboxes) {
      if (typeof v !== 'string' || !ADDRESS_RE.test(v.trim()))
        throw new Error(`draftMailboxes entry ${JSON.stringify(v)} is not a plain address`);
      const m = v.trim().toLowerCase();
      if (!list.includes(m)) list.push(m);
    }
    out.draftMailboxes = list;
  }
  if (obj.allowedDraftRecipientDomains !== undefined) {
    if (
      !Array.isArray(obj.allowedDraftRecipientDomains) ||
      obj.allowedDraftRecipientDomains.length === 0
    )
      throw new Error('allowedDraftRecipientDomains must be a non-empty array of hostnames');
    const domains: string[] = [];
    for (const v of obj.allowedDraftRecipientDomains) {
      const d = typeof v === 'string' ? v.trim().toLowerCase() : '';
      if (!d || d.length > 253 || !DOMAIN_RE.test(d))
        throw new Error(
          `allowedDraftRecipientDomains entry ${JSON.stringify(v)} is not a valid domain`,
        );
      if (!domains.includes(d)) domains.push(d);
    }
    out.allowedDraftRecipientDomains = domains;
  }
  if (obj.mailSend !== undefined) {
    if (obj.mailSend == null || typeof obj.mailSend !== 'object' || Array.isArray(obj.mailSend)) {
      throw new Error(
        'mailSend must be a JSON object with persona, mailbox, and allowedRecipients (never a boolean)',
      );
    }
    const ms = obj.mailSend as Record<string, unknown>;
    const unknownMs = Object.keys(ms).filter((k) => !MAIL_SEND_KEYS.includes(k));
    if (unknownMs.length) {
      throw new Error(
        `mailSend has unknown key(s) ${unknownMs.join(', ')} (known: ${MAIL_SEND_KEYS.join(', ')})`,
      );
    }
    if (typeof ms.persona !== 'string' || !PERSONA_RE.test(ms.persona)) {
      throw new Error(
        `mailSend.persona ${JSON.stringify(ms.persona)} must be one lowercase persona id matching ${PERSONA_RE.source}`,
      );
    }
    const parsedMailbox = parseStrictEmailAddress(ms.mailbox);
    if (!parsedMailbox.ok) {
      throw new Error(
        `mailSend.mailbox ${JSON.stringify(ms.mailbox)} is not a plain email address: ${parsedMailbox.reason}`,
      );
    }
    if (!Array.isArray(ms.allowedRecipients) || ms.allowedRecipients.length === 0) {
      throw new Error(
        'mailSend.allowedRecipients must be a non-empty array of exact email addresses',
      );
    }
    const recipients: string[] = [];
    for (const v of ms.allowedRecipients) {
      const parsed = parseStrictEmailAddress(v);
      if (!parsed.ok) {
        throw new Error(
          `mailSend.allowedRecipients entry ${JSON.stringify(v)} is not an exact plain email address: ${parsed.reason}`,
        );
      }
      if (!recipients.includes(parsed.address)) recipients.push(parsed.address);
    }
    out.mailSend = {
      persona: ms.persona,
      mailbox: parsedMailbox.address,
      allowedRecipients: recipients,
    };
  }
  return out;
}

export interface TenantPolicySource {
  load(slug: string): TenantPolicyStatus;
  describe(): string;
}

export class NoTenantPolicySource implements TenantPolicySource {
  load(): TenantPolicyStatus {
    return { state: 'none', source: 'none', policy: {} };
  }
  describe(): string {
    return 'none';
  }
}

export class DirTenantPolicySource implements TenantPolicySource {
  constructor(private readonly dir: string) {}
  load(slug: string): TenantPolicyStatus {
    if (!SLUG_RE.test(slug))
      return { state: 'invalid', source: this.dir, policy: {}, error: 'invalid tenant slug' };
    const file = join(this.dir, `${slug}.json`);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT')
        return { state: 'missing', source: file, policy: {} };
      return { state: 'invalid', source: file, policy: {}, error: 'cannot read the policy file' };
    }
    if (text.length > MAX_POLICY_BYTES)
      return { state: 'invalid', source: file, policy: {}, error: 'policy file too large' };
    try {
      return { state: 'loaded', source: file, policy: parseTenantPolicy(JSON.parse(text)) };
    } catch (e: unknown) {
      return {
        state: 'invalid',
        source: file,
        policy: {},
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }
  describe(): string {
    return `dir:${this.dir}`;
  }
}

export function tenantPolicySourceFromEnv(env: NodeJS.ProcessEnv): TenantPolicySource {
  const dir = (env.MCP_TENANT_POLICY_DIR ?? '').trim();
  return dir ? new DirTenantPolicySource(dir) : new NoTenantPolicySource();
}

/**
 * Draft gate for a mailbox that already passed the MAILBOXES allowlist. Null = allowed; otherwise the
 * refusal text (no Google call is made).
 */
export function draftsGate(
  st: TenantPolicyStatus,
  slug: string,
  mailbox: string,
  action: string,
): string | null {
  if (st.state === 'invalid') {
    return `Gmail tenant policy for '${slug}' is invalid (${st.error}; ${st.source}); refusing ${action} without calling Google (fail closed)`;
  }
  if (st.policy.mailDrafts !== true) {
    const why =
      st.state === 'loaded'
        ? `mailDrafts is not true in ${st.source}`
        : st.state === 'missing'
          ? `no tenant policy for '${slug}' (${st.source} absent) and mailDrafts is a tenant opt-in`
          : 'this server has no tenant policies (mcp.servers.gmail.tenantPolicy) and mailDrafts is a tenant opt-in';
    return `Gmail drafts disabled for tenant '${slug}' by the hub tenant policy (${why}); refusing ${action} without calling Google`;
  }
  const only = st.policy.draftMailboxes;
  if (only && !only.includes(mailbox)) {
    return `mailbox '${mailbox}' is not in tenant '${slug}' draftMailboxes (${st.source}); refusing ${action} without calling Google`;
  }
  return null;
}

/**
 * Draft-delete gate (SC01): requires every draftsGate precondition PLUS mailDraftDeletes === true.
 * Null = allowed; otherwise refusal text (no Google call is made).
 */
export function draftDeleteGate(
  st: TenantPolicyStatus,
  slug: string,
  mailbox: string,
): string | null {
  const base = draftsGate(st, slug, mailbox, 'delete_draft');
  if (base) return base;
  if (st.policy.mailDraftDeletes !== true) {
    return `Gmail draft deletes disabled for tenant '${slug}' by the hub tenant policy (mailDraftDeletes is not true in ${st.source}); refusing delete_draft without calling Google`;
  }
  return null;
}

/**
 * Optional draft recipient-domain gate (SC01): when allowedDraftRecipientDomains is configured,
 * every to/cc/bcc address must belong to an exact listed domain (case-insensitive, no wildcards).
 * Unset = unrestricted (default). Null = allowed; otherwise refusal text.
 */
export function draftRecipientsGate(
  st: TenantPolicyStatus,
  slug: string,
  recipients: string[],
): string | null {
  if (st.state === 'invalid') {
    return `Gmail tenant policy for '${slug}' is invalid (${st.error}; ${st.source}); refusing draft without calling Google (fail closed)`;
  }
  const allowed = st.policy.allowedDraftRecipientDomains;
  if (!allowed || recipients.length === 0) return null;
  for (const addr of recipients) {
    const at = addr.lastIndexOf('@');
    const domain =
      at >= 0
        ? addr
            .slice(at + 1)
            .trim()
            .toLowerCase()
        : '';
    if (!domain || !allowed.includes(domain)) {
      return `recipient domain '${domain || addr}' is not in tenant '${slug}' allowedDraftRecipientDomains (${st.source}); refusing draft without calling Google`;
    }
  }
  return null;
}

/**
 * True ONLY when tenant policy loaded cleanly, configures mailSend, AND the verified request
 * persona matches mailSend.persona exactly. Used to gate tools/list visibility and gmail_status.
 */
export function isSendPersonaAllowed(st: TenantPolicyStatus, persona: string | null): boolean {
  return (
    st.state === 'loaded' &&
    st.policy.mailSend !== undefined &&
    persona !== null &&
    persona === st.policy.mailSend.persona
  );
}

/**
 * Opt-in scoped send gate (issue #2361): fails closed unless the tenant policy loaded cleanly with
 * mailSend, the verified persona matches mailSend.persona exactly, the mailbox matches
 * mailSend.mailbox exactly (after passing MAILBOXES), to is non-empty, and EVERY address across
 * to/cc/bcc is a strict plain email address in mailSend.allowedRecipients (exact match, no
 * wildcards, no domains). Null = allowed; otherwise refusal text (zero Google calls).
 */
export function sendGate(
  st: TenantPolicyStatus,
  slug: string,
  persona: string | null,
  mailbox: string,
  recipients: { to: readonly string[]; cc: readonly string[]; bcc: readonly string[] },
): string | null {
  if (st.state === 'invalid') {
    return `Gmail tenant policy for '${slug}' is invalid (${st.error}; ${st.source}); refusing gmail_send without calling Google (fail closed)`;
  }
  const ms = st.policy.mailSend;
  if (!ms) {
    const why =
      st.state === 'loaded'
        ? `mailSend is not configured in ${st.source}`
        : st.state === 'missing'
          ? `no tenant policy for '${slug}' (${st.source} absent) and mailSend is a tenant opt-in`
          : 'this server has no tenant policies (mcp.servers.gmail.tenantPolicy) and mailSend is a tenant opt-in';
    return `Gmail sending disabled for tenant '${slug}' by the hub tenant policy (${why}); refusing gmail_send without calling Google`;
  }
  if (!persona || persona !== ms.persona) {
    return `persona '${persona ?? '(none)'}' is not authorized for Gmail sending on tenant '${slug}'; refusing gmail_send without calling Google (fail closed)`;
  }
  const normalizedMailbox = mailbox.trim().toLowerCase();
  if (normalizedMailbox !== ms.mailbox) {
    return `mailbox '${normalizedMailbox}' is not the allowed mailSend mailbox for tenant '${slug}' (${st.source}); refusing gmail_send without calling Google`;
  }
  if (recipients.to.length === 0) {
    return 'gmail_send requires at least one To recipient; refusing without calling Google';
  }
  const allowSet = new Set(ms.allowedRecipients);
  for (const [field, list] of [
    ['to', recipients.to],
    ['cc', recipients.cc],
    ['bcc', recipients.bcc],
  ] as const) {
    for (const rawAddr of list) {
      const parsed = parseStrictEmailAddress(rawAddr);
      if (!parsed.ok) {
        return `${field} recipient is not a valid plain email address (${parsed.reason}); refusing gmail_send without calling Google`;
      }
      if (!allowSet.has(parsed.address)) {
        return `${field} recipient '${parsed.address}' is not in tenant '${slug}' mailSend.allowedRecipients (${st.source}); refusing gmail_send without calling Google`;
      }
    }
  }
  return null;
}
