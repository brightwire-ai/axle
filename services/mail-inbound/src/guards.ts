/**
 * Loop / spam / allowlist / rate guards. Each returns a stable machine reason
 * that ends up in the 406 body and the audit line; nothing here logs.
 */
import { domainOf, type HeaderMap, localPartOf } from './headers.js';

export type GuardReason =
  | 'loop-stamp'
  | 'auto-submitted'
  | 'precedence'
  | 'list-mail'
  | 'spam-flag'
  | 'self-addressed'
  | 'agent-to-agent'
  | 'system-sender'
  | 'empty-from'
  | 'sender-not-allowed'
  | 'rate-sender'
  | 'rate-tenant';

export interface GuardInput {
  headers: HeaderMap;
  fromAddress: string;
  senderAddress: string;
  recipient: string;
  localpart: string;
  mailDomainSuffix: string;
}

const SYSTEM_LOCALPARTS = new Set(['noreply', 'no-reply', 'mailer-daemon', 'postmaster']);
const BULK_PRECEDENCE = new Set(['bulk', 'list', 'junk', 'auto_reply']);

function isAgentAddress(addr: string, localpart: string, suffix: string): boolean {
  if (!addr) return false;
  if (localPartOf(addr) !== localpart) return false;
  const d = domainOf(addr);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  return d.endsWith('.' + suffix) && d.length > suffix.length + 1;
}

function isSystemSender(addr: string): boolean {
  const lp = localPartOf(addr);
  return SYSTEM_LOCALPARTS.has(lp) || lp.startsWith('bounce');
}

/** Header/sender-based guards (no allowlist, no rate). */
export function checkMessageGuards(g: GuardInput): GuardReason | null {
  const h = g.headers;
  if (h.has('X-Axle-Agent-Email')) return 'loop-stamp';
  const auto = h.get('Auto-Submitted');
  if (auto !== undefined && auto.trim().toLowerCase() !== 'no') return 'auto-submitted';
  const prec = h.get('Precedence');
  if (prec !== undefined && BULK_PRECEDENCE.has(prec.trim().toLowerCase())) return 'precedence';
  if (h.has('List-Id') || h.has('List-Unsubscribe')) return 'list-mail';
  if ((h.get('X-Mailgun-Sflag') ?? '').trim().toLowerCase() === 'yes') return 'spam-flag';

  if (!g.fromAddress) return 'empty-from';
  for (const a of [g.fromAddress, g.senderAddress]) {
    if (!a) continue;
    if (a === g.recipient) return 'self-addressed';
    if (isAgentAddress(a, g.localpart, g.mailDomainSuffix)) return 'agent-to-agent';
    if (isSystemSender(a)) return 'system-sender';
  }
  return null;
}

/** Exact address or `@domain` match against a lowercased list. */
export function senderAllowed(address: string, list: string[]): boolean {
  const a = address.toLowerCase();
  const d = domainOf(a);
  for (const entry of list) {
    if (entry.startsWith('@')) {
      if (d === entry.slice(1)) return true;
    } else if (a === entry) return true;
  }
  return false;
}

/**
 * Allowlist semantics: an empty/absent list imposes no restriction; when both
 * the global and the tenant list are configured, the sender must satisfy both.
 */
export function checkAllowlist(
  address: string,
  global: string[],
  tenant: string[] | null,
): GuardReason | null {
  if (global.length > 0 && !senderAllowed(address, global)) return 'sender-not-allowed';
  if (tenant && tenant.length > 0 && !senderAllowed(address, tenant)) return 'sender-not-allowed';
  return null;
}

/** In-memory sliding-window counter keyed by string. */
export class SlidingCounter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly windowMs = 60 * 60 * 1000) {}

  /** Records a hit and returns the count within the window (including this one). */
  hit(key: string, nowMs: number): number {
    const arr = (this.hits.get(key) ?? []).filter((t) => t > nowMs - this.windowMs);
    arr.push(nowMs);
    this.hits.set(key, arr);
    if (this.hits.size > 50000) {
      // bound memory: drop the oldest keys
      for (const k of this.hits.keys()) {
        if (this.hits.size <= 25000) break;
        this.hits.delete(k);
      }
    }
    return arr.length;
  }

  count(key: string, nowMs: number): number {
    return (this.hits.get(key) ?? []).filter((t) => t > nowMs - this.windowMs).length;
  }
}

export class RateGuard {
  readonly perSender = new SlidingCounter();
  readonly perTenant = new SlidingCounter();
  constructor(
    private readonly maxPerSender: number,
    private readonly maxPerTenant: number,
  ) {}

  /** Counts the message and returns a reason if either cap is exceeded. Zero disables a cap. */
  check(tenant: string, sender: string, nowMs: number): GuardReason | null {
    const t = this.perTenant.hit(tenant, nowMs);
    const s = this.perSender.hit(`${tenant}|${sender}`, nowMs);
    if (this.maxPerTenant > 0 && t > this.maxPerTenant) return 'rate-tenant';
    if (this.maxPerSender > 0 && s > this.maxPerSender) return 'rate-sender';
    return null;
  }
}
