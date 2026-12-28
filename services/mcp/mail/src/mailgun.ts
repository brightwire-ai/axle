/**
 * Mailgun HTTP client for mcp-mail (raw fetch; no SDK).
 *
 *   POST {MAILGUN_API_BASE}/v3/{domain}/messages
 *   Authorization: Basic base64("api:<key>")
 *   application/x-www-form-urlencoded: from, to (repeatable), cc, subject, text,
 *   html?, h:In-Reply-To, h:References, h:X-Axle-Agent-Email: 1,
 *   h:X-Axle-Agent-Tenant: <slug>, h:Auto-Submitted, o:tag: axle-mail
 *   -> { id, message }
 *
 * The key is platform-wide (MAILGUN_API_KEY or MAILGUN_API_KEY_FILE, mounted by
 * the chart). It is held in a closure, never logged, never returned and scrubbed
 * from every error message. The sending domain is chosen by the caller from the
 * RESOLVED tenant identity (tenants.ts), never from a tool argument.
 */
import { readFileSync } from 'node:fs';
import { redactSecrets } from './policy.js';

export type FetchLike = typeof fetch;

export type AutoSubmitted = 'auto-replied' | 'auto-generated';

export interface OutgoingMessage {
  /** RFC 5322 from, e.g. `Agents <agents@alpha.axle.example.test>`. */
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  html?: string;
  /** `<id@host>` of the inbound message (replies). */
  inReplyTo?: string;
  /** Space-joined `<id>` list (replies). */
  references?: string;
  autoSubmitted: AutoSubmitted;
  /** Resolved tenant slug for the loop stamp header. */
  tenant: string;
}

export interface MailgunSendResult {
  id: string;
  message: string;
}

export class MailgunError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'MailgunError';
  }
}

export const AGENT_EMAIL_HEADER = 'X-Axle-Agent-Email';
export const AGENT_TENANT_HEADER = 'X-Axle-Agent-Tenant';
export const MAILGUN_TAG = 'axle-mail';

/** Form body for POST /v3/{domain}/messages (exported for tests). */
export function buildForm(msg: OutgoingMessage): URLSearchParams {
  const form = new URLSearchParams();
  form.append('from', msg.from);
  for (const t of msg.to) form.append('to', t);
  for (const c of msg.cc ?? []) form.append('cc', c);
  form.append('subject', msg.subject);
  form.append('text', msg.text);
  if (msg.html) form.append('html', msg.html);
  if (msg.inReplyTo) form.append('h:In-Reply-To', msg.inReplyTo);
  if (msg.references) form.append('h:References', msg.references);
  form.append(`h:${AGENT_EMAIL_HEADER}`, '1');
  form.append(`h:${AGENT_TENANT_HEADER}`, msg.tenant);
  form.append('h:Auto-Submitted', msg.autoSubmitted);
  form.append('o:tag', MAILGUN_TAG);
  return form;
}

export class MailgunClient {
  private readonly apiBase: string;
  private readonly authHeader: string;
  private readonly key: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { apiBase: string; apiKey: string; fetchImpl?: FetchLike }) {
    const key = opts.apiKey.trim();
    if (!key) throw new Error('Mailgun API key is empty');
    this.key = key;
    this.apiBase = opts.apiBase.replace(/\/+$/, '');
    this.authHeader = `Basic ${Buffer.from(`api:${key}`, 'utf8').toString('base64')}`;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /** Never includes the key. */
  toJSON(): { apiBase: string } {
    return { apiBase: this.apiBase };
  }

  messagesUrl(domain: string): string {
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) {
      throw new MailgunError(`invalid sending domain '${domain}'`, 0);
    }
    return `${this.apiBase}/v3/${encodeURIComponent(domain.toLowerCase())}/messages`;
  }

  async send(domain: string, msg: OutgoingMessage): Promise<MailgunSendResult> {
    const url = this.messagesUrl(domain);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: this.authHeader,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: buildForm(msg).toString(),
      });
    } catch (e: unknown) {
      throw new MailgunError(
        `Mailgun request failed: ${this.scrub(e instanceof Error ? e.message : String(e))}`,
        0,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new MailgunError(this.mapError(res.status, domain, text), res.status);
    }
    let json: { id?: unknown; message?: unknown } = {};
    try {
      json = (await res.json()) as { id?: unknown; message?: unknown };
    } catch {
      throw new MailgunError('Mailgun accepted the message but returned no JSON body', res.status);
    }
    return {
      id: typeof json.id === 'string' ? json.id : '',
      message: typeof json.message === 'string' ? json.message : '',
    };
  }

  private mapError(status: number, domain: string, body: string): string {
    const detail = this.scrub(body).replace(/\s+/g, ' ').trim().slice(0, 300);
    const suffix = detail ? `: ${detail}` : '';
    switch (status) {
      case 401:
        return `Mailgun rejected the platform API key (HTTP 401); check MAILGUN_API_KEY${suffix}`;
      case 403:
        return `Mailgun forbade the request (HTTP 403) for domain '${domain}'${suffix}`;
      case 404:
        return `Mailgun domain '${domain}' is not found or not verified on the platform account (HTTP 404)${suffix}`;
      case 400:
        return `Mailgun rejected the message (HTTP 400)${suffix}`;
      case 429:
        return `Mailgun rate limit reached (HTTP 429); retry later${suffix}`;
      default:
        return `Mailgun request failed HTTP ${status}${suffix}`;
    }
  }

  /** Remove the literal key, its Basic form and anything token-shaped. */
  private scrub(text: string): string {
    let t = text.split(this.key).join('[REDACTED]');
    t = t.split(this.authHeader).join('Basic [REDACTED]');
    return String(redactSecrets(t));
  }
}

/**
 * Build the platform client from MAILGUN_API_KEY or MAILGUN_API_KEY_FILE.
 * Returns null (fail closed) when neither yields a key; the caller logs and
 * every send tool answers "not configured". Never logs the value.
 */
export function createMailgunFromEnv(
  env: NodeJS.ProcessEnv,
  apiBase: string,
  fetchImpl?: FetchLike,
): MailgunClient | null {
  let key = (env.MAILGUN_API_KEY ?? '').trim();
  if (!key && env.MAILGUN_API_KEY_FILE) {
    try {
      key = readFileSync(env.MAILGUN_API_KEY_FILE, 'utf8').trim();
    } catch {
      key = '';
    }
  }
  if (!key) return null;
  return new MailgunClient({ apiBase, apiKey: key, fetchImpl });
}
