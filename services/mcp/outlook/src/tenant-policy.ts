/**
 * Per-tenant policy for mcp-outlook (hub-held guardrail; decisions D7/D8).
 *
 * The hub renders fleet values mcp.servers.outlook.tenantPolicy.<slug> into a
 * ConfigMap mounted at MCP_TENANT_POLICY_DIR (charts/axle-hub): one `<slug>.json`
 * per tenant, read AT REQUEST TIME (a fleet change applies without a restart).
 *
 *   {
 *     "mailRead": true,                  // mail read tools (opt-in; env OUTLOOK_MAIL_READ_ENABLED other than true vetoes)
 *     "mailWrites": true,                // send_mail and create/update draft (opt-in)
 *     "mailDrafts": true,                // create/update draft only, never send_mail (opt-in)
 *     "calendarWrites": true,            // create/update/cancel event (opt-in)
 *     "allowExternalAttendees": false,   // calendar invites outside allowedRecipientDomains (default off; mail send is unchanged)
 *     "sendAs": ["assistant@example.com"],        // replaces OUTLOOK_MAIL_SEND_ALLOWLIST for this tenant
 *     "allowedRecipientDomains": ["example.com"], // to/cc/bcc and, unless allowExternalAttendees, event attendees
 *     "mailReadMailboxes": ["agent@example.com"], // optional: the only mailboxes mail read may touch
 *     "draftMailboxes": ["agent@example.com"],    // optional: the only mailboxes that may hold drafts
 *     "calendarMailboxes": ["agent@example.com"], // the only mailboxes create/update/cancel may change
 *     "personScope": "off",              // off (default) | enforce: per-person mail read
 *     "personScopeServiceIdentities": ["ingest"], // ingest/service identities that keep tenant-wide mail read
 *     "personMailboxes": { "alex@example.com": ["intake@example.com"] } // extra mailboxes mapped to an actor
 *   }
 *
 * mailReadMailboxes narrows mail read (it never turns it on): when set, outlook_list_mailboxes
 * returns exactly that list and every mail read tool refuses any other mailbox, including one
 * named by object id. Unset, mail read reaches every mailbox the Graph app can (the app's own
 * Exchange scoping still applies) and outlook_list_mailboxes lists the directory's member mailboxes.
 *
 * draftMailboxes narrows drafts the same way (it never turns them on, and it never enables
 * send_mail). When set, outlook_create_draft and outlook_update_draft accept only those plain
 * addresses (case-insensitive) and refuse any other mailbox, including one named by object id,
 * before any token or Graph call. Unset, drafts keep the previous behavior: any mailbox the
 * Graph app can reach. The list can only be a subset of that reach; it cannot add a mailbox.
 *
 * calendarMailboxes is the allowlist for create/update/cancel. It never turns calendar writes on.
 * Once tenant policies are in use, a tenant with calendar writes and no calendarMailboxes (or an
 * empty list) is refused: object ids are refused too, because they cannot be checked against the
 * list without a Graph call. With no tenant policies at all, calendar writes stay on the env flag
 * and any mailbox, as before this list existed.
 *
 * allowExternalAttendees (default false) is calendar-only. While it is not true, every attendee on
 * create, and every attendee already on an event that update or cancel would notify, must be in
 * allowedRecipientDomains. If that list is unset, every attendee is refused (a meeting with no
 * attendees is still allowed). Mail send ignores this flag and keeps allowedRecipientDomains.
 *
 * Layering: the env flags stay platform-wide kill switches; a write needs BOTH the
 * env flag AND the tenant policy to allow it (the key set to true).
 * - No tenant policies at all (MCP_TENANT_POLICY_DIR unset; the chart sets it only
 *   when some tenant has one): calendar writes and send_mail follow the env flags
 *   exactly as before this module existed; mail read and drafts (new capabilities)
 *   are off, since only a tenant opt-in turns them on.
 * - Tenant policies in use: every write and mail read is a per-tenant opt-in. A
 *   tenant without a file (state "missing", e.g. one added to mcp.servers.outlook.tenants
 *   later) gets none of them, even with the env flags on.
 * - A file that cannot be read, fails validation or has an unknown key (a misspelt
 *   key must not silently leave a guard off) fails closed: every write and every mail
 *   read is refused for that tenant (calendar reads keep working) and outlook_whoami
 *   shows why.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PERSON_SCOPE_KEYS,
  type PersonScopeMode,
  parsePersonMailboxes,
  parsePersonScopeMode,
  parseServiceIdentities,
} from './person-scope.js';
import { mailWritesGateMessage, type OutlookPolicy, writesGateMessage } from './policy.js';
import { normalizeDomain, parseStrictAddress } from './recipients.js';

const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
const MAX_POLICY_BYTES = 64 * 1024;
const BOOL_KEYS = [
  'mailRead',
  'mailWrites',
  'mailDrafts',
  'calendarWrites',
  'allowExternalAttendees',
] as const;
export const TENANT_POLICY_KEYS: readonly string[] = [
  ...BOOL_KEYS,
  'sendAs',
  'allowedRecipientDomains',
  'mailReadMailboxes',
  'draftMailboxes',
  'calendarMailboxes',
  ...PERSON_SCOPE_KEYS,
];

export type TenantPolicy = {
  mailRead?: boolean;
  mailWrites?: boolean;
  /** Drafts only (create/update draft); never enables send_mail. */
  mailDrafts?: boolean;
  calendarWrites?: boolean;
  /** Calendar invites may leave allowedRecipientDomains. Default false. Does not affect mail send. */
  allowExternalAttendees?: boolean;
  /** Lowercase mailbox addresses allowed as `from`. */
  sendAs?: string[];
  /** Lowercase domains; exact match. */
  allowedRecipientDomains?: string[];
  /** Lowercase mailbox addresses; when set, the only mailboxes mail read may touch. */
  mailReadMailboxes?: string[];
  /** Lowercase mailbox addresses; when set, the only mailboxes that may hold drafts. */
  draftMailboxes?: string[];
  /** Lowercase mailbox addresses; the only calendars create/update/cancel may change once tenant policies are in use. */
  calendarMailboxes?: string[];
  /** off (default) keeps tenant-wide mail read; enforce limits a verified human to their mailboxes. */
  personScope?: PersonScopeMode;
  /** Ingest/service identities that keep tenant-wide mail read under enforce. */
  personScopeServiceIdentities?: string[];
  /** Extra mailboxes a verified human actor may read, keyed by actor email. */
  personMailboxes?: Record<string, string[]>;
};

export type TenantPolicyStatus = {
  /**
   * none: no tenant policies on this server (env behaviour); missing: tenant policies
   * are in use but this tenant has no file (opt-ins off); loaded; invalid (fail closed).
   */
  state: 'none' | 'missing' | 'loaded' | 'invalid';
  /** File path (or "none") for whoami and refusals. */
  source: string;
  policy: TenantPolicy;
  error?: string;
};

export const NO_TENANT_POLICY: TenantPolicyStatus = { state: 'none', source: 'none', policy: {} };

/**
 * Validate a parsed policy document. Throws Error on an unknown key, a wrong type or
 * an invalid address/domain (the caller turns that into state "invalid", i.e. fail closed).
 */
export function parseTenantPolicy(raw: unknown): TenantPolicy {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tenant policy must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj)
    .filter((k) => !TENANT_POLICY_KEYS.includes(k))
    .sort();
  if (unknown.length > 0) {
    throw new Error(
      `unknown key(s) ${unknown.join(', ')} (known: ${TENANT_POLICY_KEYS.join(', ')})`,
    );
  }
  const policy: TenantPolicy = {};
  for (const k of BOOL_KEYS) {
    if (obj[k] === undefined) continue;
    if (typeof obj[k] !== 'boolean') throw new Error(`${k} must be true or false`);
    policy[k] = obj[k] as boolean;
  }
  if (obj.sendAs !== undefined) {
    policy.sendAs = dedupe(
      stringList(obj.sendAs, 'sendAs').map((s) => {
        const p = parseStrictAddress(s);
        if (!p.ok)
          throw new Error(
            `sendAs entry ${JSON.stringify(s)} is not a plain mailbox address: ${p.reason}`,
          );
        return p.address.toLowerCase();
      }),
    );
  }
  if (obj.allowedRecipientDomains !== undefined) {
    policy.allowedRecipientDomains = dedupe(
      stringList(obj.allowedRecipientDomains, 'allowedRecipientDomains').map((s) => {
        const d = normalizeDomain(s);
        if (!d)
          throw new Error(
            `allowedRecipientDomains entry ${JSON.stringify(s)} is not a plain ASCII domain (no '@', no wildcard)`,
          );
        return d;
      }),
    );
  }
  if (obj.mailReadMailboxes !== undefined) {
    policy.mailReadMailboxes = mailboxAddressList(obj.mailReadMailboxes, 'mailReadMailboxes');
  }
  if (obj.draftMailboxes !== undefined) {
    policy.draftMailboxes = mailboxAddressList(obj.draftMailboxes, 'draftMailboxes');
  }
  if (obj.calendarMailboxes !== undefined) {
    policy.calendarMailboxes = mailboxAddressList(obj.calendarMailboxes, 'calendarMailboxes');
  }
  const mode = parsePersonScopeMode(obj.personScope);
  if (mode !== undefined) policy.personScope = mode;
  const ids = parseServiceIdentities(obj.personScopeServiceIdentities);
  if (ids !== undefined) policy.personScopeServiceIdentities = ids;
  const mapped = parsePersonMailboxes(obj.personMailboxes);
  if (mapped !== undefined) policy.personMailboxes = mapped;
  return policy;
}

/** Plain mailbox addresses only (parseStrictAddress), lowercased, de-duplicated. */
function mailboxAddressList(v: unknown, field: string): string[] {
  return dedupe(
    stringList(v, field).map((s) => {
      const p = parseStrictAddress(s);
      if (!p.ok)
        throw new Error(
          `${field} entry ${JSON.stringify(s)} is not a plain mailbox address: ${p.reason}`,
        );
      return p.address.toLowerCase();
    }),
  );
}

function stringList(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`${field} must be a list of strings`);
  }
  return (v as string[]).map((x) => x.trim()).filter(Boolean);
}

function dedupe(l: string[]): string[] {
  return [...new Set(l)];
}

/** Where tenant policies come from. */
export interface TenantPolicySource {
  forSlug(slug: string): TenantPolicyStatus;
  describe(): string;
}

/** Mounted directory of `<slug>.json` files, read on every call. A missing file = state "missing" (opt-ins off). */
export class DirTenantPolicySource implements TenantPolicySource {
  constructor(private readonly dir: string) {}
  forSlug(slug: string): TenantPolicyStatus {
    if (!SLUG_RE.test(slug)) return invalid('(bad slug)', 'tenant slug is not valid');
    const path = join(this.dir, `${slug}.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT')
        return { state: 'missing', source: path, policy: {} };
      return invalid(
        path,
        `cannot read the policy file (${(e as NodeJS.ErrnoException)?.code ?? 'error'})`,
      );
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES)
      return invalid(path, `policy file exceeds ${MAX_POLICY_BYTES} bytes`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return invalid(path, 'policy file is not valid JSON');
    }
    try {
      return { state: 'loaded', source: path, policy: parseTenantPolicy(json) };
    } catch (e: unknown) {
      return invalid(path, (e as Error).message);
    }
  }
  describe(): string {
    return `dir:${this.dir}`;
  }
}

/** No per-tenant policy configured (MCP_TENANT_POLICY_DIR unset): calendar writes and send_mail follow the env flags. */
export class NoTenantPolicySource implements TenantPolicySource {
  forSlug(_slug?: string): TenantPolicyStatus {
    return { ...NO_TENANT_POLICY };
  }
  describe(): string {
    return 'none';
  }
}

export function tenantPolicySourceFromEnv(env: NodeJS.ProcessEnv): TenantPolicySource {
  const dir = (env.MCP_TENANT_POLICY_DIR ?? '').trim();
  return dir ? new DirTenantPolicySource(dir) : new NoTenantPolicySource();
}

function invalid(source: string, error: string): TenantPolicyStatus {
  return { state: 'invalid', source, policy: {}, error };
}

/** The env-level switches an effective policy was derived from (whoami, refusal messages). */
export type GlobalSwitches = Pick<
  OutlookPolicy,
  'calendarWritesEnabled' | 'mailWritesEnabled' | 'mailReadEnabled' | 'mailSendAllowlist'
>;

export type EffectiveOutlookPolicy = OutlookPolicy & {
  /** create/update draft: env OUTLOOK_MAIL_WRITES_ENABLED AND tenant mailDrafts=true or mailWrites=true, always (drafts are new). */
  mailDraftsEnabled: boolean;
  /** Tenant mailReadMailboxes (lowercase); undefined = every mailbox the Graph app reaches. */
  mailReadMailboxes?: string[];
  /** Tenant draftMailboxes (lowercase); undefined = every mailbox the Graph app reaches (drafts still need their opt-in). */
  draftMailboxes?: string[];
  /** True only when the tenant policy sets allowExternalAttendees true. Calendar invites only. */
  allowExternalAttendees: boolean;
  /** Tenant calendarMailboxes (lowercase). Undefined and tenant policies in use = calendar writes refused. */
  calendarMailboxes?: string[];
  tenant: TenantPolicyStatus;
  global: GlobalSwitches;
};

/**
 * Combine the platform-wide env policy with one tenant's policy. Writes need both
 * layers (see the module comment for when a tenant key is required); sendAs replaces
 * the env allowlist; allowedRecipientDomains narrows recipients; an invalid tenant
 * policy refuses every write and every mail read.
 */
export function effectiveOutlookPolicy(
  global: OutlookPolicy,
  st: TenantPolicyStatus = NO_TENANT_POLICY,
): EffectiveOutlookPolicy {
  const g: GlobalSwitches = {
    calendarWritesEnabled: global.calendarWritesEnabled,
    mailWritesEnabled: global.mailWritesEnabled,
    mailReadEnabled: global.mailReadEnabled,
    mailSendAllowlist: global.mailSendAllowlist,
  };
  if (st.state === 'invalid') {
    return {
      ...global,
      calendarWritesEnabled: false,
      mailWritesEnabled: false,
      mailDraftsEnabled: false,
      mailReadEnabled: false,
      mailSendAllowlist: [],
      mailSendAllowlistSource: `tenant policy ${st.source} (invalid)`,
      allowedRecipientDomains: [],
      mailReadMailboxes: [],
      draftMailboxes: [],
      allowExternalAttendees: false,
      calendarMailboxes: [],
      tenant: st,
      global: g,
    };
  }
  const t = st.policy;
  // Without tenant policies the pre-existing writes keep their env behaviour; with them, a tenant opts in.
  const optIn = st.state !== 'none';
  return {
    ...global,
    calendarWritesEnabled:
      global.calendarWritesEnabled && (optIn ? t.calendarWrites === true : true),
    mailWritesEnabled: global.mailWritesEnabled && (optIn ? t.mailWrites === true : true),
    // New capabilities are always tenant opt-ins (no tenant policy = none, as before these tools existed).
    // mailDrafts turns on drafts only; it never feeds mailWritesEnabled, so send_mail stays refused.
    mailDraftsEnabled: global.mailWritesEnabled && (t.mailWrites === true || t.mailDrafts === true),
    mailReadEnabled: global.mailReadEnabled && t.mailRead === true,
    mailSendAllowlist: t.sendAs ?? global.mailSendAllowlist,
    mailSendAllowlistSource: t.sendAs
      ? `the tenant policy sendAs list (${st.source})`
      : global.mailSendAllowlistSource,
    allowedRecipientDomains: t.allowedRecipientDomains ?? global.allowedRecipientDomains,
    mailReadMailboxes: t.mailReadMailboxes,
    // Absent means unset (every mailbox the app can reach). A list only narrows; it never turns drafts on.
    draftMailboxes: t.draftMailboxes,
    allowExternalAttendees: t.allowExternalAttendees === true,
    calendarMailboxes: t.calendarMailboxes,
    tenant: st,
    global: g,
  };
}

function tenantRefusal(
  p: EffectiveOutlookPolicy,
  slug: string,
  key: string,
  what: string,
  action: string,
): string {
  const t = p.tenant;
  if (t.state === 'invalid') {
    return `Outlook tenant policy for '${slug}' is invalid (${t.error}; ${t.source}); refusing ${action} without calling Graph (fail closed)`;
  }
  const why =
    t.state === 'loaded'
      ? `${key} is not true in ${t.source}`
      : t.state === 'missing'
        ? `no tenant policy for '${slug}' (${t.source} absent) and ${key} is a tenant opt-in`
        : `this server has no tenant policies (mcp.servers.outlook.tenantPolicy) and ${key} is a tenant opt-in`;
  return `Outlook ${what} disabled for tenant '${slug}' by the hub tenant policy (${why}); refusing ${action} without calling Graph`;
}

/** Calendar write gate: env OUTLOOK_CALENDAR_WRITES_ENABLED AND tenant calendarWrites. Null = allowed. */
export function calendarWritesGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  action: string,
): string | null {
  if (!p.global.calendarWritesEnabled) return writesGateMessage(false, action);
  if (!p.calendarWritesEnabled)
    return tenantRefusal(p, slug, 'calendarWrites', 'calendar writes', action);
  return null;
}

/**
 * Mailbox allowlist for calendar writes. Null = allowed.
 * No tenant policies: any mailbox (the env-flag behaviour). Tenant policies in use: the mailbox
 * must be a plain address on calendarMailboxes. An object id cannot be checked, so it is refused.
 */
export function calendarMailboxGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  user: string | undefined,
  action: string,
): string | null {
  if (p.tenant.state === 'none') return null;
  const list = p.calendarMailboxes;
  if (list === undefined || list.length === 0) {
    const why = list === undefined ? 'calendarMailboxes is not set' : 'calendarMailboxes is empty';
    return `Outlook calendar writes for tenant '${slug}' are limited to calendarMailboxes (${why} in ${p.tenant.source}); refusing ${action} without calling Graph`;
  }
  const u = (user ?? '').trim().toLowerCase();
  if (list.includes(u)) return null;
  return `Mailbox ${JSON.stringify(user ?? '')} is not in the hub tenant policy calendarMailboxes for '${slug}' (${p.tenant.source}); refusing ${action} without calling Graph. Object ids are refused. outlook_whoami lists the calendars you may change`;
}

/**
 * Domains an event attendee must belong to, or null when calendar invites are not domain-restricted.
 * No tenant policies: the env list (null = not restricted). allowExternalAttendees: any plain address.
 * Otherwise allowedRecipientDomains, or an empty list (every attendee refused) when that key is unset.
 */
export function calendarAttendeeDomains(p: EffectiveOutlookPolicy): string[] | null {
  if (p.tenant.state === 'none') return p.allowedRecipientDomains;
  if (p.allowExternalAttendees) return null;
  return p.allowedRecipientDomains ?? [];
}

/**
 * Mail write gate: env OUTLOOK_MAIL_WRITES_ENABLED AND tenant mailWrites. With
 * requireSender (send_mail) the effective sender allowlist must be non-empty too.
 */
export function mailWritesGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  action: string,
  requireSender: boolean,
): string | null {
  if (!p.global.mailWritesEnabled) return mailWritesGateMessage(false, [], action);
  if (!p.mailWritesEnabled) return tenantRefusal(p, slug, 'mailWrites', 'mail writes', action);
  if (requireSender && p.mailSendAllowlist.length === 0) {
    if (p.tenant.policy.sendAs) {
      return `Outlook tenant policy sendAs list is empty for '${slug}' (${p.tenant.source}); refusing ${action} (fail closed)`;
    }
    return mailWritesGateMessage(true, [], action);
  }
  return null;
}

/** Draft gate (create/update draft): env OUTLOOK_MAIL_WRITES_ENABLED AND tenant mailDrafts=true or mailWrites=true (always an opt-in). */
export function mailDraftsGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  action: string,
): string | null {
  if (!p.global.mailWritesEnabled) return mailWritesGateMessage(false, [], action);
  if (!p.mailDraftsEnabled)
    return tenantRefusal(p, slug, 'mailDrafts or mailWrites', 'mail writes', action);
  return null;
}

/**
 * Mail read gate: env OUTLOOK_MAIL_READ_ENABLED (kill switch, default on) AND the
 * tenant opt-in mailRead (no tenant policy = no mail read, as before these tools existed).
 */
export function mailReadGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  action: string,
): string | null {
  if (!p.global.mailReadEnabled) {
    return `Outlook mail read disabled platform-wide (OUTLOOK_MAIL_READ_ENABLED is set and not "true"); refusing ${action} without calling Graph`;
  }
  if (!p.mailReadEnabled) return tenantRefusal(p, slug, 'mailRead', 'mail read', action);
  return null;
}

/**
 * Mailbox scope of mail read: with a tenant mailReadMailboxes list the mailbox must be one of
 * those addresses (an object id is refused, it cannot be checked against the list without a
 * Graph call). Null = allowed. Call after mailReadGate.
 */
export function mailboxScopeGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  user: string | undefined,
  action: string,
): string | null {
  const list = p.mailReadMailboxes;
  if (list === undefined) return null;
  const u = (user ?? '').trim().toLowerCase();
  if (list.includes(u)) return null;
  return `Mailbox ${JSON.stringify(user ?? '')} is not in the hub tenant policy mailReadMailboxes for '${slug}' (${p.tenant.source}); refusing ${action} without calling Graph. Use outlook_list_mailboxes for the mailboxes you may read`;
}

/**
 * Mailbox scope of drafts: with a tenant draftMailboxes list the mailbox must be one of those
 * plain addresses (case-insensitive). An object id is refused, it cannot be checked against the
 * list without a Graph call. Null = allowed (list absent: every mailbox the Graph app reaches,
 * the behavior without this key). Call after mailDraftsGate and before any token or Graph call.
 * The list never enables drafts and never enables send.
 */
export function draftMailboxGate(
  p: EffectiveOutlookPolicy,
  slug: string,
  user: string | undefined,
  action: string,
): string | null {
  const list = p.draftMailboxes;
  if (list === undefined) return null;
  const u = (user ?? '').trim().toLowerCase();
  if (list.includes(u)) return null;
  return `Mailbox ${JSON.stringify(user ?? '')} is not in the hub tenant policy draftMailboxes for '${slug}' (${p.tenant.source}); refusing ${action} without calling Graph. draftMailboxes only narrows which plain addresses may hold drafts (an object id is not on the list)`;
}
