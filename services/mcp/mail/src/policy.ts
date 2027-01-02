/**
 * Policy gates for mcp-mail: send kill switch, new-message gate, recipient
 * allow/deny rules (including agent-to-agent loop protection), size caps,
 * per-tenant daily quota, reply-header helpers and secret redaction.
 *
 * Pure helpers; unit-tested without any Mailgun network calls. Every send
 * tool runs: gate -> validate -> quota -> Mailgun, in that order, so a refused
 * request never burns quota or touches the network.
 */

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export type MailPolicy = {
  /** Mailgun API base (region). */
  apiBase: string;
  /** e.g. `axle.example.test`; the tenant's default sending domain is `<slug>.<suffix>`. */
  domainSuffix: string;
  /** Local part of the tenant's standard address (default `agents`). */
  localpart: string;
  /**
   * When set, every tenant sends through this one verified Mailgun domain and
   * the default from address becomes `<localpart>+<slug>@<override>` (soak the
   * reply path before per-tenant domains have DNS). Empty = per-tenant domains.
   */
  domainOverride: string;
  /** Display name when the tenant has no FROM_NAME entry. */
  fromNameDefault: string;
  /** Kill switch for every send (default true). */
  sendEnabled: boolean;
  /** Gates mail_send only; replies are allowed whenever sendEnabled (default false). */
  newMessageEnabled: boolean;
  maxSendsPerDay: number;
  /** to + cc, after de-duplication. */
  maxRecipients: number;
  maxBodyChars: number;
  maxSubjectChars: number;
  /** Lowercased recipient domains; empty and not enforced = any domain. */
  allowedRecipientDomains: string[];
  /**
   * When true, recipients must match allowedRecipientDomains. An empty enforced
   * list denies every domain (used when a tenant list intersects the env list
   * to nothing). Empty env with no tenant list leaves this false (any domain).
   */
  allowedRecipientDomainsEnforced: boolean;
  /** Lowercased address globs (`*` wildcard); always checked before the allowlist. */
  deniedRecipientPatterns: string[];
};

export const DEFAULT_API_BASE = 'https://api.mailgun.net';

export function loadMailPolicy(env: NodeJS.ProcessEnv = process.env): MailPolicy {
  const domainSuffix = normalizeDomain(env.MAIL_DOMAIN_SUFFIX ?? '');
  if (!domainSuffix) {
    throw new Error(
      'MAIL_DOMAIN_SUFFIX is required (e.g. axle.example.test): the tenant sending domain is <slug>.<suffix>',
    );
  }
  const localpart = (env.MAIL_LOCALPART ?? 'agents').trim().toLowerCase() || 'agents';
  if (!/^[a-z0-9][a-z0-9._+-]{0,63}$/.test(localpart)) {
    throw new Error('MAIL_LOCALPART must be a plain mailbox local part (letters, digits, . _ + -)');
  }
  const apiBase =
    (env.MAILGUN_API_BASE ?? DEFAULT_API_BASE).trim().replace(/\/+$/, '') || DEFAULT_API_BASE;
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(apiBase)) {
    throw new Error('MAILGUN_API_BASE must be an https origin such as https://api.mailgun.net');
  }
  const domainOverride = normalizeDomain(env.MAIL_SENDING_DOMAIN_OVERRIDE ?? '');
  if (
    domainOverride &&
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domainOverride)
  ) {
    throw new Error('MAIL_SENDING_DOMAIN_OVERRIDE must be a bare domain name (e.g. example.test)');
  }
  const denied = parseCsv(env.MAIL_DENIED_RECIPIENT_PATTERNS);
  const allowedRecipientDomains = parseCsv(env.MAIL_ALLOWED_RECIPIENT_DOMAINS)
    .map(normalizeDomain)
    .filter(Boolean);
  return {
    apiBase,
    domainSuffix,
    localpart,
    domainOverride,
    fromNameDefault: (env.MAIL_FROM_NAME_DEFAULT ?? 'Agents').trim() || 'Agents',
    sendEnabled: parseBool(env.MAIL_SEND_ENABLED, true),
    newMessageEnabled: parseBool(env.MAIL_NEW_MESSAGE_ENABLED, false),
    maxSendsPerDay: parsePositiveInt(env.MAIL_MAX_SENDS_PER_DAY, 100),
    maxRecipients: parsePositiveInt(env.MAIL_MAX_RECIPIENTS, 5),
    maxBodyChars: parsePositiveInt(env.MAIL_MAX_BODY_CHARS, 20000),
    maxSubjectChars: parsePositiveInt(env.MAIL_MAX_SUBJECT_CHARS, 255),
    allowedRecipientDomains,
    allowedRecipientDomainsEnforced: allowedRecipientDomains.length > 0,
    deniedRecipientPatterns:
      denied.length > 0
        ? denied
        : defaultDeniedRecipientPatterns(localpart, domainSuffix, domainOverride),
  };
}

/**
 * Built-in deny list: every tenant's agent address under the platform suffix
 * and, when a sending-domain override is set, every plus-addressed agent
 * address on it (agent-to-agent loops), machine senders and bounce addresses.
 * The tenant's own from address is added at validation time.
 */
export function defaultDeniedRecipientPatterns(
  localpart: string,
  domainSuffix: string,
  domainOverride = '',
): string[] {
  return [
    `${localpart}@*.${domainSuffix}`,
    ...(domainOverride ? [`${localpart}+*@${domainOverride}`] : []),
    'noreply@*',
    'no-reply@*',
    'mailer-daemon@*',
    'postmaster@*',
    'bounce*@*',
  ];
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw == null || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

/** CSV -> trimmed, lowercased, de-duplicated, empties dropped. */
export function parseCsv(raw: string | undefined): string[] {
  if (raw == null || raw.trim() === '') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const v = part.trim().toLowerCase();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
}

// ─── Gates ────────────────────────────────────────────────────────────────

export type SendKind = 'reply' | 'new';

/** Returns the refusal message or null when the send may proceed. Never calls Mailgun. */
export function sendGateMessage(
  policy: Pick<MailPolicy, 'sendEnabled' | 'newMessageEnabled'>,
  kind: SendKind,
): string | null {
  if (!policy.sendEnabled) {
    return 'mail sending is disabled on the platform (MAIL_SEND_ENABLED!=true); refusing without calling Mailgun';
  }
  if (kind === 'new' && !policy.newMessageEnabled) {
    return 'new outbound messages are disabled (MAIL_NEW_MESSAGE_ENABLED!=true); only replies to inbound mail (mail_send_reply) are allowed';
  }
  return null;
}

// ─── Addresses and recipients ─────────────────────────────────────────────

const ADDR_RE =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * Accept `addr@example.test` or `Name <addr@example.test>`; return the bare,
 * lowercased address. Anything else (multiple addresses, header line breaks,
 * junk) is refused.
 */
export function normalizeAddress(raw: unknown, field: string): string {
  const s = String(raw ?? '').trim();
  if (!s) throw new SafetyError(`${field} is required (an email address)`);
  if (/[\r\n,;]/.test(s))
    throw new SafetyError(
      `${field} must be a single email address without line breaks or separators`,
    );
  let addr = s;
  const m = /<([^<>]+)>\s*$/.exec(s);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  if (m) addr = m[1]!.trim();
  if (addr.length > 254 || !ADDR_RE.test(addr))
    throw new SafetyError(`${field} is not a valid email address`);
  return addr.toLowerCase();
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

/** Glob with `*` wildcard, case-insensitive, anchored to the whole address. */
export function globToRegExp(glob: string): RegExp {
  const esc = glob
    .trim()
    .toLowerCase()
    .split('*')
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${esc}$`, 'i');
}

export function matchesAnyPattern(address: string, patterns: string[]): string | null {
  for (const p of patterns) {
    if (globToRegExp(p).test(address)) return p;
  }
  return null;
}

/**
 * Deny patterns first (incl. the tenant's own from address, so an agent can
 * never mail itself), then the optional domain allowlist.
 */
export function assertRecipientAllowed(
  address: string,
  policy: Pick<MailPolicy, 'allowedRecipientDomains' | 'deniedRecipientPatterns'> & {
    allowedRecipientDomainsSource?: string;
    allowedRecipientDomainsEnforced?: boolean;
  },
  ownFromAddress: string,
): void {
  if (address === ownFromAddress.toLowerCase()) {
    throw new SafetyError(
      `recipient '${address}' is this tenant's own sending address; refusing (loop protection)`,
    );
  }
  const hit = matchesAnyPattern(address, policy.deniedRecipientPatterns);
  if (hit) {
    throw new SafetyError(
      `recipient '${address}' matches denied pattern '${hit}' (MAIL_DENIED_RECIPIENT_PATTERNS); refusing`,
    );
  }
  const enforced =
    policy.allowedRecipientDomainsEnforced ?? policy.allowedRecipientDomains.length > 0;
  if (enforced) {
    const d = domainOf(address);
    const ok = policy.allowedRecipientDomains.some((a) => d === a || d.endsWith(`.${a}`));
    if (!ok) {
      const source = policy.allowedRecipientDomainsSource ?? 'MAIL_ALLOWED_RECIPIENT_DOMAINS';
      throw new SafetyError(`recipient domain '${d}' is not on ${source}; refusing`);
    }
  }
}

/**
 * Normalize, de-duplicate and police to + cc. Returns lowercased bare addresses.
 */
export function validateRecipients(
  to: unknown,
  cc: unknown,
  policy: Pick<
    MailPolicy,
    'allowedRecipientDomains' | 'deniedRecipientPatterns' | 'maxRecipients'
  > & {
    allowedRecipientDomainsSource?: string;
    allowedRecipientDomainsEnforced?: boolean;
  },
  ownFromAddress: string,
): { to: string[]; cc: string[] } {
  const toList = normalizeList(to, 'to');
  if (toList.length === 0) throw new SafetyError('to is required (at least one recipient)');
  const ccList = normalizeList(cc, 'cc').filter((a) => !toList.includes(a));
  const total = toList.length + ccList.length;
  if (total > policy.maxRecipients) {
    throw new SafetyError(
      `recipient count ${total} exceeds MAIL_MAX_RECIPIENTS (${policy.maxRecipients})`,
    );
  }
  for (const a of [...toList, ...ccList]) assertRecipientAllowed(a, policy, ownFromAddress);
  return { to: toList, cc: ccList };
}

function normalizeList(raw: unknown, field: string): string[] {
  if (raw == null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    if (item == null || String(item).trim() === '') continue;
    const a = normalizeAddress(item, field);
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

// ─── Subject, body, thread headers ────────────────────────────────────────

const HEADER_BREAK_RE = /[\r\n\u2028\u2029]/;

export function validateSubject(raw: unknown, policy: Pick<MailPolicy, 'maxSubjectChars'>): string {
  const s = String(raw ?? '').trim();
  if (!s) throw new SafetyError('subject is required');
  if (HEADER_BREAK_RE.test(s)) throw new SafetyError('subject must not contain line breaks');
  if (s.length > policy.maxSubjectChars) {
    throw new SafetyError(
      `subject length ${s.length} exceeds MAIL_MAX_SUBJECT_CHARS (${policy.maxSubjectChars})`,
    );
  }
  return s;
}

/** `Re: ` prefix unless the subject already starts with Re:/RE: (any case). */
export function replySubject(subject: string): string {
  const s = subject.trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

export function validateBody(
  text: unknown,
  html: unknown,
  policy: Pick<MailPolicy, 'maxBodyChars'>,
): { text: string; html?: string } {
  if (text == null || String(text).trim() === '')
    throw new SafetyError('text is required (plain text body)');
  const t = String(text);
  if (t.length > policy.maxBodyChars) {
    throw new SafetyError(
      `text length ${t.length} exceeds MAIL_MAX_BODY_CHARS (${policy.maxBodyChars})`,
    );
  }
  if (html == null || String(html).trim() === '') return { text: t };
  const h = String(html);
  if (h.length > policy.maxBodyChars) {
    throw new SafetyError(
      `html length ${h.length} exceeds MAIL_MAX_BODY_CHARS (${policy.maxBodyChars})`,
    );
  }
  return { text: t, html: h };
}

/** `<id@host>`; wraps a bare id; refuses whitespace (header injection) and empties. */
export function normalizeMessageId(raw: unknown, field: string): string {
  const s = String(raw ?? '').trim();
  if (!s) throw new SafetyError(`${field} is required (the inbound Message-Id)`);
  const inner = s.replace(/^<+|>+$/g, '').trim();
  if (!inner || /[\s<>]/.test(inner)) throw new SafetyError(`${field} is not a valid Message-Id`);
  if (inner.length > 998) throw new SafetyError(`${field} is too long`);
  return `<${inner}>`;
}

/**
 * Outgoing References = inbound References (in order, de-duplicated) + In-Reply-To
 * as the last entry (RFC 5322 §3.6.4). Returns the space-joined header value.
 */
export function buildReferences(references: unknown, inReplyTo: string): string {
  const out: string[] = [];
  const items = references == null ? [] : Array.isArray(references) ? references : [references];
  for (const item of items) {
    // A caller may hand us a whole References header as one string.
    for (const piece of String(item ?? '').split(/\s+/)) {
      if (!piece) continue;
      const id = normalizeMessageId(piece, 'references');
      if (!out.includes(id)) out.push(id);
    }
  }
  const irt = normalizeMessageId(inReplyTo, 'inReplyTo');
  const idx = out.indexOf(irt);
  if (idx >= 0) out.splice(idx, 1);
  out.push(irt);
  return out.join(' ');
}

/** RFC 5322 display name: quoted when needed, header breaks and quotes refused. */
export function formatFrom(name: string, address: string): string {
  const n = name.trim();
  if (!n) return address;
  if (HEADER_BREAK_RE.test(n))
    throw new SafetyError('from display name must not contain line breaks');
  const safe = n.replace(/["\\]/g, '');
  const needsQuote = /[^A-Za-z0-9 !#$%&'*+/=?^_`{|}~-]/.test(safe);
  return `${needsQuote ? `"${safe}"` : safe} <${address}>`;
}

// ─── Quota ────────────────────────────────────────────────────────────────

/** UTC day key YYYY-MM-DD for quota buckets. */
export function utcDayKey(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/**
 * In-memory per-slug daily counters. Process-local (fine for single-replica;
 * multi-replica would need a shared store later).
 */
export class DailyQuotaTracker {
  private counts = new Map<string, number>();

  private key(slug: string, kind: string, day: string): string {
    return `${slug}::${kind}::${day}`;
  }

  get(slug: string, kind: string, day: string = utcDayKey()): number {
    return this.counts.get(this.key(slug, kind, day)) ?? 0;
  }

  /** Atomically check-and-increment. Throws SafetyError at/over the limit. */
  consume(slug: string, kind: string, limit: number, day: string = utcDayKey()): number {
    if (limit < 1) {
      throw new SafetyError(`Quota limit for ${kind} is disabled/invalid (${limit})`);
    }
    const k = this.key(slug, kind, day);
    const cur = this.counts.get(k) ?? 0;
    if (cur >= limit) {
      throw new SafetyError(
        `Daily quota exceeded for ${kind}: ${cur}/${limit} (slug=${slug}, day=${day})`,
      );
    }
    const next = cur + 1;
    this.counts.set(k, next);
    return next;
  }

  /** Test helper: reset all counters. */
  reset(): void {
    this.counts.clear();
  }

  /** Test helper: set a counter without consume. */
  set(slug: string, kind: string, value: number, day: string = utcDayKey()): void {
    this.counts.set(this.key(slug, kind, day), value);
  }
}

export const MAIL_SEND_QUOTA = 'mail_sends';

// ─── Redaction ────────────────────────────────────────────────────────────

/**
 * Redact secrets from arbitrary objects/strings before returning or logging.
 * Never leak the Mailgun key, Basic/Bearer credentials or anything that looks
 * like an opaque token.
 */
const SECRET_KEY_RE =
  /secret|password|passwd|token|authorization|api[_-]?key|mailgun[_-]?key|private[_-]?key/i;

export function redactSecrets<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactString(s: string): string {
  let out = s
    .replace(/Basic\s+[A-Za-z0-9+/=_-]{8,}/g, 'Basic [REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/g, 'Bearer [REDACTED]')
    .replace(/\bkey-[0-9a-f]{20,}\b/gi, '[REDACTED]')
    .replace(/\b[0-9a-f]{32}(?:-[0-9a-f]{8})?\b/gi, '[REDACTED]')
    .replace(/api:[^@\s"']{8,}/g, 'api:[REDACTED]');
  // Whole-value opaque tokens (JWTs, long base64 blobs).
  if (/^(eyJ|[A-Za-z0-9+/]{40,}={0,2})$/.test(out) && out.length > 32) out = '[REDACTED]';
  return out;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 8) return '[truncated]';
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
  }
  return out;
}
