/**
 * Argument guards (decision D7, hub-guardrails Design A). Pure functions; no I/O.
 *
 * A tool's manifest entry may declare `effects`: which arguments carry recipients, principals,
 * the sending mailbox or a sharing scope. A policy set may declare `guards`: built-in rules over
 * those effects, in `shadow` (log would-deny, forward) or `enforce` (403 guard_denied) mode. The
 * tenant supplies `orgDomains` and time-limited `guardExceptions`. Nothing configured: no guard
 * applies and the gateway behaves exactly as it did without this module.
 *
 * Addresses are read conservatively. A value must be one plain address after unwrapping a display
 * name (`Name <a@b>`), a comma/semicolon/line list, a JSON array inside a string, or an
 * {address|email|emailAddress} object; anything else is malformed and refused (fail closed).
 * Domains compare exactly, case-insensitively, as IDNA ASCII without a trailing dot: a subdomain
 * is outside unless it is listed. A domain is letters, digits, dots and hyphens, and a non-ASCII
 * one must already be in canonical form, so what is compared is what the server sends. Guest UPNs
 * (`x_other.com#EXT#@tenant.onmicrosoft.com`) are outside whatever their domain. Principals (people
 * added to a resource) must also have an Entra UPN prefix before the '@'.
 */
import { domainToASCII, domainToUnicode } from 'node:url';
import { tenantPolicySet } from './policy.js';
import type {
  AutomationAuditFact,
  AutomationSideEffect,
  EffectKind,
  GuardFact,
  GuardMode,
  GuardRule,
  GuardType,
  PolicyDocument,
  PolicySet,
  TenantPolicy,
  ToolEffects,
} from './types.js';
import { UNREADABLE_GUARD } from './types.js';

/** The effect kind each built-in guard type reads. */
export const EFFECT_OF: Record<GuardType, EffectKind> = {
  'recipients-in-tenant-domains': 'recipients',
  'principals-in-tenant-domains': 'principals',
  'sender-in-tenant-domains': 'from',
  'sharing-scope-not-anonymous': 'sharingScope',
  'repo-in-spoke-allowlist': 'repository',
};

const MAX_DEPTH = 4;
const MAX_DOMAINS = 10;
// Audit facts per request: one per (guard, tool), at most this many (refusals kept first). A batch
// of thousands of calls must not grow the audit line past the log entry limit (256 KB).
export const MAX_FACTS = 20;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Linear-time patterns only: argument values are agent-controlled and bodies go up to 1 MiB.
const QUOTED_NAME_RE = /^"(?:[^"\\]|\\.)*"$/;
// Whitespace, quotes, brackets, comment and list separators, backslash, controls: not in a plain address.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
const BAD_ADDRESS_CHARS = /[\s"<>(),;:\\[\]\u0000-\u001f\u007f]/;
// Local parts are printable ASCII: a look-alike '@' (U+FF20) or other non-ASCII is refused.
const ASCII_LOCAL_RE = /^[\x21-\x7e]+$/;
// Principals: the characters Entra allows in a UPN prefix. Servers put principals into Graph paths
// and binds (users('<upn>')), so % / ? & = and the like must never get that far.
const UPN_LOCAL_RE = /^[A-Za-z0-9'._!#^~-]+$/;
// Before domainToASCII: the WHATWG host parser behind it cuts at / ? #, percent-decodes, and maps
// or drops code points (fullwidth letters, U+3002, soft hyphen, zero-width space). None of that
// may turn a value the server sends unchanged into one of the tenant's domains.
const DOMAIN_CHARS_RE = /^[\p{L}\p{M}\p{N}.-]+$/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
const NON_ASCII_RE = /[^\x00-\x7f]/;
const KNOWN_SCOPES = new Set(['organization', 'anonymous', 'users', 'existingaccess']);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const own = (o: object, k: string) => Object.hasOwn(o, k);

/**
 * Strict `owner/repo` normalizer (lowercased). Rejects whitespace, schemes/URLs, extra slashes,
 * path traversal (`..`), and dot-only segments. Returns null on any invalid value.
 */
export function normalizeRepo(raw: string): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 200) return null;
  if (!REPO_RE.test(raw) || raw.includes('..')) return null;
  const [owner, repo] = raw.split('/');
  if (!owner || !repo || owner === '.' || repo === '.') return null;
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/** Lower-case IDNA ASCII form of a DNS name without its trailing dot; null when it is not one. */
export function normalizeDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!s || s.length > 253 || !DOMAIN_CHARS_RE.test(s)) return null;
  const ascii = domainToASCII(s);
  if (!ascii || ascii.length > 253) return null;
  // A non-ASCII name must be canonical already: it comes back unchanged from its xn-- form.
  if (NON_ASCII_RE.test(s) && domainToUnicode(ascii) !== s) return null;
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return null;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) return null; // an IPv4 literal is not a domain
  return ascii;
}

export type AddressRead = { ok: true; domain: string; guest: boolean } | { ok: false };

/**
 * One address, bare or `Name <addr>`. A display name that itself holds an '@' is refused: which of
 * the two a server would use is not ours to guess. `upn`: the local part must be a UPN prefix.
 */
export function readAddress(raw: string, upn = false): AddressRead {
  let t = raw.trim();
  if (!t) return { ok: false };
  if (t.includes('<') || t.includes('>')) {
    // `Name <addr>` or `"Quoted, Name" <addr>`: the address is the one bracketed part at the end.
    const lt = t.lastIndexOf('<');
    if (lt < 0 || !t.endsWith('>')) return { ok: false };
    const name = t.slice(0, lt).trim();
    const inner = t.slice(lt + 1, -1);
    if (inner.includes('>')) return { ok: false };
    if (name.startsWith('"') ? !QUOTED_NAME_RE.test(name) : /["<>]/.test(name))
      return { ok: false };
    if (name.includes('@')) return { ok: false };
    t = inner.trim();
  }
  if (BAD_ADDRESS_CHARS.test(t)) return { ok: false };
  const parts = t.split('@');
  if (parts.length !== 2 || !parts[0] || !(upn ? UPN_LOCAL_RE : ASCII_LOCAL_RE).test(parts[0]))
    return { ok: false };
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const domain = normalizeDomain(parts[1]!);
  if (!domain) return { ok: false };
  return { ok: true, domain, guest: /#ext#/i.test(parts[0]) };
}

/** Split on , ; and line breaks outside double quotes and angle brackets. */
function splitList(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let angle = false;
  for (let i = 0; i < s.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const c = s[i]!;
    if (quoted) {
      cur += c;
      if (c === '\\' && i + 1 < s.length) cur += s[++i];
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === '<') angle = true;
    else if (c === '>') angle = false;
    else if (!angle && (c === ',' || c === ';' || c === '\n' || c === '\r')) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

export interface AddressReading {
  /** Values seen: addresses plus malformed values. */
  count: number;
  malformed: number;
  addresses: { domain: string; guest: boolean }[];
}

/** Every address in an argument value (string, list, JSON array in a string, address objects). */
export function readAddresses(value: unknown, upn = false): AddressReading {
  const r: AddressReading = { count: 0, malformed: 0, addresses: [] };
  collect(value, r, 0, upn);
  return r;
}

function bad(r: AddressReading): void {
  r.count += 1;
  r.malformed += 1;
}

function collect(v: unknown, r: AddressReading, depth: number, upn: boolean): void {
  if (v === undefined || v === null) return;
  // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
  if (depth > MAX_DEPTH) return bad(r);
  if (Array.isArray(v)) {
    for (const x of v) collect(x, r, depth + 1, upn);
    return;
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('[') || t.startsWith('{')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(t);
      } catch {
        // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
        return bad(r);
      }
      // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
      return collect(parsed, r, depth + 1, upn);
    }
    const parts = splitList(v)
      .map((p) => p.trim())
      .filter(Boolean);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (!parts.length) return bad(r);
    for (const p of parts) {
      const a = readAddress(p, upn);
      r.count += 1;
      if (a.ok) r.addresses.push({ domain: a.domain, guest: a.guest });
      else r.malformed += 1;
    }
    return;
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const before = r.count;
    for (const k of ['address', 'email', 'emailAddress'])
      if (own(o, k)) collect(o[k], r, depth + 1, upn);
    if (r.count === before) bad(r);
    return;
  }
  bad(r);
}

/** Argument names declared for one effect kind (one name or a list). */
export function effectArgs(v: string | string[] | undefined): string[] {
  if (typeof v === 'string') return [v];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** A tenant's readable org domains, normalized; anything else in the list is ignored (narrows). */
function orgDomainSet(orgDomains: unknown): Set<string> {
  const org = new Set<string>();
  for (const d of Array.isArray(orgDomains) ? orgDomains : []) {
    const n = typeof d === 'string' ? normalizeDomain(d) : null;
    if (n) org.add(n);
  }
  return org;
}

/** Domains a tenant allows for one guard: orgDomains plus live exceptions (domain -> ticket). */
function allowedDomains(
  t: TenantPolicy,
  guard: string,
  nowMs: number,
): { org: Set<string>; excepted: Map<string, string> } {
  const org = orgDomainSet(t.orgDomains);
  const excepted = new Map<string, string>();
  for (const e of Array.isArray(t.guardExceptions) ? t.guardExceptions : []) {
    if (!e || e.guard !== guard || !Array.isArray(e.allowDomains)) continue;
    const until = typeof e.until === 'string' ? Date.parse(e.until) : NaN;
    if (!(until > nowMs)) continue; // expired or unreadable: not honoured
    for (const d of e.allowDomains) {
      const n = typeof d === 'string' ? normalizeDomain(d) : null;
      if (n && !org.has(n)) excepted.set(n, String(e.ticket ?? ''));
    }
  }
  return { org, excepted };
}

/** A tenant's readable repository allowlist, normalized; invalid entries are ignored (narrows). */
function repoAllowlistSet(repos: unknown): Set<string> {
  const out = new Set<string>();
  for (const r of Array.isArray(repos) ? repos : []) {
    const n = typeof r === 'string' ? normalizeRepo(r) : null;
    if (n) out.add(n);
  }
  return out;
}

/**
 * Effective repository allowlist for `(tenant, persona)`. Starts from `t.repoAllowlist` (empty =
 * deny all). When `persona` has `personaOverrides[persona].repoAllowlist`, intersects with the
 * tenant's allowlist so a persona override can only narrow and never widen beyond the tenant's
 * ceiling.
 */
export function effectiveRepoAllowlist(
  t: TenantPolicy,
  set: PolicySet | null,
  persona: string | null = null,
): Set<string> {
  const tenantRepos = repoAllowlistSet(t.repoAllowlist);
  if (!tenantRepos.size) return tenantRepos;
  const personaOverride =
    persona !== null && set?.personaOverrides && own(set.personaOverrides, persona)
      ? set.personaOverrides[persona]
      : undefined;
  if (personaOverride && personaOverride.repoAllowlist !== undefined) {
    if (!Array.isArray(personaOverride.repoAllowlist)) return new Set<string>();
    const personaRepos = repoAllowlistSet(personaOverride.repoAllowlist);
    const narrowed = new Set<string>();
    for (const r of personaRepos) {
      if (tenantRepos.has(r)) narrowed.add(r);
    }
    return narrowed;
  }
  return tenantRepos;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function listDomains(domains: Iterable<string>): string {
  return [...domains].join(', ');
}

function defaultLead(type: GuardType, org: Set<string>, allowedRepos: Set<string>): string {
  if (type === 'sharing-scope-not-anonymous') {
    return "This workspace's policy does not allow anonymous (anyone with the link) sharing links; create an organization link instead.";
  }
  if (type === 'repo-in-spoke-allowlist') {
    if (!allowedRepos.size) {
      return "This workspace's policy allows access only to allowlisted repositories, and none are configured, so no repository can be accessed (ask a hub admin to set repoAllowlist).";
    }
    return `This workspace's policy allows repository access only to ${listDomains(allowedRepos)}.`;
  }
  if (!org.size) {
    return "This workspace's policy allows only its own domains here, and none are configured, so no address can be allowed (ask a hub admin to set them).";
  }
  const at = listDomains(org);
  if (type === 'principals-in-tenant-domains')
    return `This workspace's policy allows adding only people with an address at ${at}.`;
  if (type === 'sender-in-tenant-domains')
    return `This workspace's policy allows sending only from a mailbox at ${at}.`;
  return `This workspace's policy allows email and invitations only to addresses at ${at}.`;
}

/** The refusal the agent can relay: the rule's lead sentence plus domains/repos and counts, never addresses. */
export function refusalMessage(
  rule: GuardRule,
  fact: GuardFact,
  orgDomains: unknown = [],
  allowedRepos: Iterable<string> = [],
): string {
  const org = orgDomainSet(orgDomains);
  const repoSet = new Set<string>();
  for (const r of allowedRepos) {
    const n = normalizeRepo(r);
    if (n) repoSet.add(n);
  }
  const parts = [rule.message?.trim() || defaultLead(rule.type, org, repoSet)];
  if (rule.type === 'repo-in-spoke-allowlist') {
    if (fact.outside > 0) {
      parts.push(
        `Refused: ${plural(fact.outside, 'repository', 'repositories')} (${listDomains(fact.repos ?? [])}).`,
      );
    }
    if (fact.malformed) {
      parts.push(
        `${plural(fact.malformed, 'repository argument', 'repository arguments')} missing or could not be read as owner/repo.`,
      );
    }
    parts.push('The call was not made.');
    return parts.join(' ');
  }
  const byDomain = fact.outside - (fact.guests ?? 0);
  if (rule.type !== 'sharing-scope-not-anonymous' && byDomain > 0) {
    parts.push(
      `Refused: ${plural(byDomain, 'address', 'addresses')} at ${listDomains(fact.domains ?? [])}.`,
    );
  }
  if (fact.guests)
    parts.push(`${plural(fact.guests, 'guest account', 'guest accounts')} (#EXT#) cannot be used.`);
  if (fact.malformed) {
    parts.push(
      rule.type === 'principals-in-tenant-domains'
        ? `${plural(fact.malformed, 'value', 'values')} could not be read as a sign-in address; use the person's address (UPN), not an object id or a display name.`
        : rule.type === 'sharing-scope-not-anonymous'
          ? `${plural(fact.malformed, 'scope value', 'scope values')} could not be read.`
          : `${plural(fact.malformed, 'value', 'values')} could not be read as a plain address like name@${[...org][0] ?? 'example.com'}.`,
    );
  }
  parts.push('The call was not made.');
  return parts.join(' ');
}

interface RuleResult {
  fact: GuardFact;
  violated: boolean;
}

function evaluateRule(
  rule: GuardRule,
  mode: GuardMode,
  tool: string,
  fields: string[],
  args: unknown,
  t: TenantPolicy,
  set: PolicySet | null,
  persona: string | null,
  nowMs: number,
): RuleResult {
  const fact: GuardFact = {
    guard: rule.id,
    type: rule.type,
    mode,
    decision: 'pass',
    tool,
    count: 0,
    outside: 0,
    malformed: 0,
  };
  const badFields = new Set<string>();
  if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
    fact.count = 1;
    fact.malformed = 1;
    fact.fields = ['arguments'];
    return { fact, violated: true };
  }
  const a = (args ?? {}) as Record<string, unknown>;

  if (rule.type === 'sharing-scope-not-anonymous') {
    for (const f of fields) {
      if (!own(a, f) || a[f] === undefined || a[f] === null) continue; // absent: the server default (organization)
      const v = a[f];
      fact.count += 1;
      if (typeof v !== 'string') {
        fact.malformed += 1;
        badFields.add(f);
        continue;
      }
      const n = v.trim().toLowerCase();
      fact.scope = KNOWN_SCOPES.has(n) ? n : 'other';
      if (n.replace(/[^a-z]/g, '') === 'anonymous') {
        fact.scope = 'anonymous';
        fact.outside += 1;
        badFields.add(f);
      }
    }
  } else if (rule.type === 'repo-in-spoke-allowlist') {
    const allowed = effectiveRepoAllowlist(t, set, persona);
    const outsideRepos = new Set<string>();
    for (const f of fields) {
      fact.count += 1;
      if (!own(a, f) || typeof a[f] !== 'string') {
        fact.malformed += 1;
        badFields.add(f);
        continue;
      }
      const norm = normalizeRepo(a[f]);
      if (!norm) {
        fact.malformed += 1;
        badFields.add(f);
        continue;
      }
      if (!allowed.has(norm)) {
        fact.outside += 1;
        outsideRepos.add(norm);
        badFields.add(f);
      }
    }
    if (outsideRepos.size) fact.repos = [...outsideRepos].slice(0, MAX_DOMAINS);
  } else {
    const { org, excepted } = allowedDomains(t, rule.id, nowMs);
    const outsideDomains = new Set<string>();
    const tickets = new Set<string>();
    let guests = 0;
    for (const f of fields) {
      if (!own(a, f)) continue;
      const r = readAddresses(a[f], rule.type === 'principals-in-tenant-domains');
      fact.count += r.count;
      fact.malformed += r.malformed;
      if (r.malformed) badFields.add(f);
      for (const addr of r.addresses) {
        if (addr.guest) {
          guests += 1;
          fact.outside += 1;
          badFields.add(f);
        } else if (org.has(addr.domain)) {
        } else if (excepted.has(addr.domain)) {
          const ticket = excepted.get(addr.domain);
          if (ticket) tickets.add(ticket);
        } else {
          fact.outside += 1;
          outsideDomains.add(addr.domain);
          badFields.add(f);
        }
      }
    }
    if (outsideDomains.size) fact.domains = [...outsideDomains].slice(0, MAX_DOMAINS);
    if (guests) fact.guests = guests;
    if (tickets.size) fact.exceptions = [...tickets];
  }
  if (badFields.size) fact.fields = [...badFields];
  return { fact, violated: fact.outside > 0 || fact.malformed > 0 };
}

export interface GuardCall {
  id: unknown;
  tool: string | null;
  arguments?: unknown;
}

export interface GuardDenial {
  id: unknown;
  tool: string;
  /** The rule that refused, or UNREADABLE_GUARD when the configuration could not be read. */
  rule: { id: string; type: GuardFact['type'] };
  fact: GuardFact;
  message: string;
}

const SEVERITY: Record<GuardFact['decision'], number> = { deny: 2, 'would-deny': 1, pass: 0 };

function union(a: string[] | undefined, b: string[], max: number): string[] {
  return [...new Set([...(a ?? []), ...b])].slice(0, max);
}

/** Add one call's fact into the (guard, tool) fact: counts summed, lists merged and capped, worst decision. */
function mergeFact(into: GuardFact, f: GuardFact): void {
  into.calls = (into.calls ?? 1) + 1;
  into.count += f.count;
  into.outside += f.outside;
  into.malformed += f.malformed;
  if (SEVERITY[f.decision] > SEVERITY[into.decision]) into.decision = f.decision;
  if (f.fields) into.fields = union(into.fields, f.fields, MAX_DOMAINS);
  if (f.domains) into.domains = union(into.domains, f.domains, MAX_DOMAINS);
  if (f.repos) into.repos = union(into.repos, f.repos, MAX_DOMAINS);
  if (f.guests) into.guests = (into.guests ?? 0) + f.guests;
  if (f.exceptions) into.exceptions = union(into.exceptions, f.exceptions, MAX_DOMAINS);
  if (f.scope && (!into.scope || f.scope === 'anonymous')) into.scope = f.scope;
}

const UNREADABLE_MESSAGE =
  "This workspace's guard configuration could not be read by this gateway, so tools that reach people are refused until a hub admin fixes it. The call was not made.";

export interface GuardOutcome {
  /** One per (applicable rule, tool), summed over the calls; at most MAX_FACTS; empty when no guard applied. */
  facts: GuardFact[];
  /** Facts left out beyond MAX_FACTS (deny and would-deny facts are kept first). */
  truncated: number;
  /** First enforce-mode violation; the request is refused. */
  denial: GuardDenial | null;
  /** A shadow-mode rule would have refused; the request is forwarded. */
  wouldDeny: boolean;
}

/**
 * Evaluate the tenant's guards over the tools/call entries of one request (already allowed by
 * tool policy). A rule applies to a call when the tool's manifest declares the effect the rule
 * reads. Every applicable rule is evaluated so the audit line is complete; the first enforce-mode
 * violation is the denial. A rule whose mode is not `shadow` enforces (fail closed). Configuration
 * validatePolicy could not read fails closed here, for this tenant only: unreadable guards refuse
 * every tool that declares effects, unreadable server effects refuse every call on the server.
 */
export function decideGuards(
  doc: PolicyDocument,
  tenant: string,
  server: string,
  calls: GuardCall[],
  nowMs: number,
  persona: string | null = null,
): GuardOutcome {
  const out: GuardOutcome = { facts: [], truncated: 0, denial: null, wouldDeny: false };
  const set = tenantPolicySet(doc, tenant);
  const guardsError = !!set?.guardsError;
  const rules = guardsError ? [] : (set?.guards?.rules ?? []);
  if (!guardsError && !rules.length) return out;
  const srv = doc.servers[server];
  const effectsError = !!srv?.effectsError;
  const effects = !effectsError && srv?.effects ? srv.effects : {};
  const t = doc.tenants[tenant] ?? {};
  const byRuleTool = new Map<string, GuardFact>();
  const record = (f: GuardFact) => {
    const key = `${f.guard}\u0000${f.tool}`;
    const seen = byRuleTool.get(key);
    if (seen) mergeFact(seen, f);
    else byRuleTool.set(key, { ...f }); // a copy: the denial keeps this call's own fact
  };
  for (const c of calls) {
    const tool = c.tool ?? '';
    const eff: ToolEffects | undefined = own(effects, tool) ? effects[tool] : undefined;
    if (effectsError || (guardsError && eff)) {
      const fact: GuardFact = {
        guard: UNREADABLE_GUARD.id,
        type: UNREADABLE_GUARD.type,
        mode: 'enforce',
        decision: 'deny',
        tool,
        count: 0,
        outside: 0,
        malformed: 0,
      };
      if (!out.denial)
        out.denial = { id: c.id, tool, rule: UNREADABLE_GUARD, fact, message: UNREADABLE_MESSAGE };
      record(fact);
      continue;
    }
    if (!eff) continue;
    for (const rule of rules) {
      const kind = EFFECT_OF[rule.type];
      const fields = kind ? effectArgs(eff[kind]) : [];
      if (!fields.length) continue;
      const mode: GuardMode = (rule.mode ?? set?.guards?.mode) === 'shadow' ? 'shadow' : 'enforce';
      const { fact, violated } = evaluateRule(
        rule,
        mode,
        tool,
        fields,
        c.arguments,
        t,
        set,
        persona,
        nowMs,
      );
      if (violated && mode === 'enforce') {
        fact.decision = 'deny';
        if (!out.denial) {
          const allowedRepos =
            rule.type === 'repo-in-spoke-allowlist'
              ? effectiveRepoAllowlist(t, set, persona)
              : undefined;
          out.denial = {
            id: c.id,
            tool,
            rule,
            fact,
            message: refusalMessage(rule, fact, t.orgDomains, allowedRepos),
          };
        }
      } else if (violated) {
        fact.decision = 'would-deny';
        out.wouldDeny = true;
      }
      record(fact);
    }
  }
  const facts = [...byRuleTool.values()].sort(
    (a, b) => SEVERITY[b.decision] - SEVERITY[a.decision],
  );
  out.facts = facts.slice(0, MAX_FACTS);
  out.truncated = facts.length - out.facts.length;
  return out;
}

// ---- Scheduled automation send/delete approver gate (Spoke Build Lane Phase 4, L404/L405) ----

const CRON_VIA_RE = /(?:^|;)via=cron(?:$|;)/i;
const CRON_APPROVER_RE = /^[A-Za-z0-9._:@+-]{1,128}$/;
const CRON_TURN_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const CRON_CAP_RE = /^[1-9]\d{0,8}$/;
const CRON_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-](\d{2}):(\d{2}))$/;
const SEND_TOOL_RE = /(?:^|[_-])(?:send|external_send)(?:$|[0-9_-])/;
const DELETE_TOOL_RE = /(?:^|[_-])delete(?:$|[0-9_-])/;

/** Strict RFC 3339 / ISO-8601 timestamp with explicit timezone and real calendar date; null if invalid. */
export function parseAutomationIsoTimestamp(raw: string): number | null {
  const s = raw.trim();
  const m = CRON_ISO_RE.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (m[7] !== 'Z') {
    const offH = Number(m[8]);
    const offM = Number(m[9]);
    if (offH > 23 || offM > 59) return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export interface CronTurnContext {
  via: 'cron';
  malformed: boolean;
  persona: string | null;
  turn: string | null;
  approver: string | null;
  approverPresent: boolean;
  approverValid: boolean;
  expiresAtRaw: string | null;
  capRaw: string | null;
}

function malformedCronTurn(): CronTurnContext {
  return {
    via: 'cron',
    malformed: true,
    persona: null,
    turn: null,
    approver: null,
    approverPresent: false,
    approverValid: false,
    expiresAtRaw: null,
    capRaw: null,
  };
}

/**
 * Parse a scheduled automation (`via=cron`) `X-Axle-Turn` header.
 * Returns null for non-cron turns (absent, `via=channel`, `via=delegated`).
 * Any malformed, oversized, duplicated, or multi-value header claiming `via=cron` returns a
 * malformed context so send/delete tool calls fail closed.
 */
export function parseCronTurn(raw: string | string[] | undefined): CronTurnContext | null {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    return raw.some((v) => typeof v === 'string' && CRON_VIA_RE.test(v.trim()))
      ? malformedCronTurn()
      : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 600) {
    return CRON_VIA_RE.test(trimmed) ? malformedCronTurn() : null;
  }
  const parts = trimmed.split(';');
  if (parts[0] !== 'v1') {
    return CRON_VIA_RE.test(trimmed) ? malformedCronTurn() : null;
  }
  const kv = new Map<string, string>();
  let malformed = false;
  let sawCron = false;
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=');
    if (i <= 0) {
      malformed = true;
      continue;
    }
    const rawKey = p.slice(0, i);
    const k = rawKey.trim();
    const v = p.slice(i + 1);
    if (rawKey !== k) malformed = true;
    if (k.toLowerCase() === 'via' && v.trim().toLowerCase() === 'cron') {
      sawCron = true;
      if (k !== 'via') malformed = true;
    }
    if (kv.has(k)) {
      malformed = true;
      continue;
    }
    kv.set(k, v);
  }
  if (!sawCron) return null;
  const approverPresent = kv.has('approver');
  const rawApprover = kv.get('approver')?.trim() ?? '';
  const approverValid = approverPresent && CRON_APPROVER_RE.test(rawApprover);
  const turnRaw = kv.get('turn')?.trim() ?? '';
  const personaRaw = kv.get('persona')?.trim().toLowerCase() ?? '';
  return {
    via: 'cron',
    malformed,
    persona: personaRaw || null,
    turn: CRON_TURN_ID_RE.test(turnRaw) ? turnRaw : null,
    approver: approverValid ? rawApprover : null,
    approverPresent,
    approverValid,
    expiresAtRaw: kv.has('expiresAt') ? (kv.get('expiresAt') ?? '') : null,
    capRaw: kv.has('cap') ? (kv.get('cap') ?? '') : null,
  };
}

/**
 * Classify whether an MCP tool performs a send or delete side effect that requires a tenant
 * approver when invoked on a scheduled automation (`via=cron`) turn.
 */
export function classifyAutomationTool(
  tool: string,
  tier: string | undefined,
  effects?: ToolEffects,
): AutomationSideEffect | null {
  const t = (tier ?? '').trim().toLowerCase();
  if (t === 'destructive' || t === 'delete') return 'delete';
  if (t === 'send' || t === 'external_send') return 'send';
  if (t === 'read') return null;
  const normalized = tool
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  if (DELETE_TOOL_RE.test(normalized)) return 'delete';
  if (SEND_TOOL_RE.test(normalized)) return 'send';
  if (effects && effectArgs(effects.recipients).length > 0) return 'send';
  return null;
}

export type AutomationDenialCode =
  | 'malformed-turn'
  | 'missing-approver'
  | 'invalid-approver'
  | 'invalid-expiry'
  | 'approval-expired'
  | 'invalid-cap'
  | 'cap-exceeded';

export interface AutomationDenial {
  id: unknown;
  tool: string;
  sideEffectClass: AutomationSideEffect;
  code: AutomationDenialCode;
  message: string;
}

export interface AutomationGateOutcome {
  applicable: boolean;
  denial: AutomationDenial | null;
  fact: AutomationAuditFact | null;
  sendDeleteCount: number;
}

/**
 * Enforce the scheduled automation approver gate for `via=cron` turns invoking send or delete
 * tools. Applies even when a tenant policy set or persona override otherwise allows the tool or
 * tier for interactive turns. Pure function; per-run `usedCount` is supplied by the caller.
 */
export function decideAutomationGate(
  doc: PolicyDocument,
  server: string,
  calls: GuardCall[],
  cron: CronTurnContext | null,
  nowMs: number,
  usedCount = 0,
): AutomationGateOutcome {
  if (!cron || !calls.length) {
    return { applicable: false, denial: null, fact: null, sendDeleteCount: 0 };
  }
  const srv = doc.servers[server];
  const tools = srv?.tools ?? {};
  const effects = !srv?.effectsError && srv?.effects ? srv.effects : {};
  const flagged: Array<{ id: unknown; tool: string; sideEffectClass: AutomationSideEffect }> = [];
  for (const c of calls) {
    const tool = c.tool ?? '';
    const tier = own(tools, tool) ? tools[tool] : undefined;
    const eff: ToolEffects | undefined = own(effects, tool) ? effects[tool] : undefined;
    const sideEffectClass = classifyAutomationTool(tool, tier, eff);
    if (sideEffectClass) flagged.push({ id: c.id, tool, sideEffectClass });
  }
  if (!flagged.length) {
    return { applicable: false, denial: null, fact: null, sendDeleteCount: 0 };
  }
  const first = flagged[0] as { id: unknown; tool: string; sideEffectClass: AutomationSideEffect };
  const sendDeleteCount = flagged.length;
  const deny = (
    code: AutomationDenialCode,
    message: string,
    extra: Partial<AutomationAuditFact> = {},
  ): AutomationGateOutcome => ({
    applicable: true,
    sendDeleteCount,
    denial: {
      id: first.id,
      tool: first.tool,
      sideEffectClass: first.sideEffectClass,
      code,
      message,
    },
    fact: {
      via: 'cron',
      decision: 'deny',
      sideEffectClass: first.sideEffectClass,
      tool: first.tool,
      reason: code,
      approverPresent: cron.approverPresent,
      ...(cron.approver ? { approver: cron.approver } : {}),
      ...(cron.turn ? { turn: cron.turn } : {}),
      ...extra,
    },
  });

  if (cron.malformed) {
    return deny(
      'malformed-turn',
      `Scheduled automation ${first.sideEffectClass} tool '${first.tool}' refused: turn header is malformed. The call was not made.`,
    );
  }
  if (!cron.approverPresent || !cron.approverValid || !cron.approver) {
    return deny(
      cron.approverPresent ? 'invalid-approver' : 'missing-approver',
      `Scheduled automation ${first.sideEffectClass} tool '${first.tool}' requires a valid tenant approver record. The call was not made.`,
    );
  }
  let expiresAt: string | undefined;
  if (cron.expiresAtRaw !== null) {
    const expMs = parseAutomationIsoTimestamp(cron.expiresAtRaw);
    if (expMs === null) {
      return deny(
        'invalid-expiry',
        `Scheduled automation ${first.sideEffectClass} tool '${first.tool}' refused: approval expiresAt must be a valid ISO-8601 timestamp. The call was not made.`,
      );
    }
    if (expMs <= nowMs) {
      return deny(
        'approval-expired',
        `Scheduled automation ${first.sideEffectClass} tool '${first.tool}' refused: tenant approval expired at ${cron.expiresAtRaw.trim()}. The call was not made.`,
        { expiresAt: cron.expiresAtRaw.trim() },
      );
    }
    expiresAt = cron.expiresAtRaw.trim();
  }
  let cap: number | undefined;
  if (cron.capRaw !== null) {
    const capTrim = cron.capRaw.trim();
    const parsedCap = CRON_CAP_RE.test(capTrim) ? Number(capTrim) : NaN;
    if (!Number.isSafeInteger(parsedCap) || parsedCap < 1) {
      return deny(
        'invalid-cap',
        `Scheduled automation ${first.sideEffectClass} tool '${first.tool}' refused: approval cap must be a positive integer. The call was not made.`,
      );
    }
    cap = parsedCap;
    if (usedCount + sendDeleteCount > cap) {
      return deny(
        'cap-exceeded',
        `Scheduled automation ${first.sideEffectClass} tool '${first.tool}' refused: action cap (${cap}) exceeded. The call was not made.`,
        { cap, used: usedCount },
      );
    }
  }
  return {
    applicable: true,
    sendDeleteCount,
    denial: null,
    fact: {
      via: 'cron',
      decision: 'allow',
      sideEffectClass: first.sideEffectClass,
      tool: first.tool,
      approverPresent: true,
      approver: cron.approver,
      ...(expiresAt ? { expiresAt } : {}),
      ...(cap !== undefined ? { cap, used: usedCount + sendDeleteCount } : {}),
      ...(cron.turn ? { turn: cron.turn } : {}),
    },
  };
}
