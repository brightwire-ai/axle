/**
 * Policy gates for mcp-sharepoint site create: writes reuse SHAREPOINT_WRITES_ENABLED,
 * daily create quota, mailNickname charset, template allowlist.
 * Also the anonymous sharing-link switch (global env AND per-tenant key).
 *
 * SHAREPOINT_SITE_CREATE_AUTO_ALLOW is no longer read. It appended a created site to the
 * tenant's allowlist in memory, but the allowlist is re-read from the mounted
 * int--sharepoint--<slug>--SITE_ALLOWLIST on every tool call, so the append never outlived
 * the create call. Persisting it would mean this server writing its own tenant's Secret
 * Manager entry (it has read access only, and an agent must not widen its own scope), so the
 * allowlist stays operator-owned: create_site says when the new site still needs adding.
 *
 * Pure helpers are unit-tested without Graph network calls.
 */

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export type SharePointSitePolicy = {
  writesEnabled: boolean;
  maxSiteCreatesPerDay: number;
  /** Optional forced mailNickname/display prefix (empty = none). */
  siteNamePrefix: string;
  /** Allowed template tokens (hub ceiling). Default group. Tenant policy can only narrow this. */
  siteTemplates: string[];
  /**
   * SHAREPOINT_SITE_CREATE_ENABLED. Default false. File writes (SHAREPOINT_WRITES_ENABLED) do not
   * turn this on. Site creation also needs the tenant policy siteCreate opt-in.
   */
  siteCreateEnabled: boolean;
  /**
   * Global anonymous sharing-link switch (SHAREPOINT_ANONYMOUS_LINKS_ENABLED). Default true
   * (unset keeps the pre-existing behaviour); anything but "true" is a hub-wide kill switch.
   */
  anonymousLinksEnabled: boolean;
};

export function loadSharePointSitePolicy(
  env: NodeJS.ProcessEnv = process.env,
): SharePointSitePolicy {
  const templatesRaw = (env.SHAREPOINT_SITE_TEMPLATES ?? 'group').trim();
  const siteTemplates = templatesRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    writesEnabled: env.SHAREPOINT_WRITES_ENABLED === 'true',
    maxSiteCreatesPerDay: parsePositiveInt(env.SHAREPOINT_MAX_SITE_CREATES_PER_DAY, 3),
    siteNamePrefix: (env.SHAREPOINT_SITE_NAME_PREFIX ?? '').trim().toLowerCase(),
    siteTemplates: siteTemplates.length > 0 ? siteTemplates : ['group'],
    siteCreateEnabled: env.SHAREPOINT_SITE_CREATE_ENABLED === 'true',
    anonymousLinksEnabled: parseDefaultOnFlag(env.SHAREPOINT_ANONYMOUS_LINKS_ENABLED),
  };
}

/** Unset/empty = true (today's behaviour); otherwise only "true" enables (a typo fails closed). */
function parseDefaultOnFlag(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === '' || v === 'true';
}

/**
 * Gate for sharepoint_create_link scope=anonymous ("anyone with the link"). Both switches must
 * allow: the global SHAREPOINT_ANONYMOUS_LINKS_ENABLED (default on) AND the tenant's optional
 * int--sharepoint--<slug>--ANONYMOUS_LINKS_ENABLED (unset = follow the global; a tenant true
 * cannot re-enable what the global turned off). Returns the refusal message, or null when
 * allowed. Pure — unit-tested; the caller refuses before any Graph call.
 */
export function anonymousLinkGateMessage(
  globalEnabled: boolean,
  tenantEnabled: boolean | null | undefined,
  slug: string,
): string | null {
  if (!globalEnabled) {
    return (
      'Anonymous sharing links are disabled hub-wide (SHAREPOINT_ANONYMOUS_LINKS_ENABLED is not true); ' +
      'refusing create_link scope=anonymous without calling Graph. Use scope=organization.'
    );
  }
  if (tenantEnabled === false) {
    return (
      `Anonymous sharing links are disabled for tenant '${slug}' (int--sharepoint--${slug}--ANONYMOUS_LINKS_ENABLED is not true); ` +
      'refusing create_link scope=anonymous without calling Graph. Use scope=organization.'
    );
  }
  return null;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

/** UTC day key YYYY-MM-DD for quota buckets. */
export function utcDayKey(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/**
 * In-memory per-slug daily counters. Process-local (single-replica P1).
 */
export class DailyQuotaTracker {
  private counts = new Map<string, number>();

  private key(slug: string, kind: string, day: string): string {
    return `${slug}::${kind}::${day}`;
  }

  get(slug: string, kind: string, day: string = utcDayKey()): number {
    return this.counts.get(this.key(slug, kind, day)) ?? 0;
  }

  /**
   * Atomically check-and-increment. Throws SafetyError if at/over limit.
   * Returns new count after increment.
   */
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

export const SITE_CREATE_QUOTA = 'site_creates';

/** Graph mailNickname: lowercase alphanumeric only, no hyphens. */
const MAIL_NICK_RE = /^[a-z0-9]+$/;

/** Max mailNickname length (Graph). */
export const MAIL_NICKNAME_MAX = 64;
/** Practical min length. */
export const MAIL_NICKNAME_MIN = 1;
/** displayName max. */
export const DISPLAY_NAME_MAX = 256;

/**
 * Validate / normalize mailNickname (site URL leaf / group mail nick).
 * Charset [a-z0-9] only — Graph rejects hyphens for mailNickname.
 */
export function assertMailNickname(name: string, label = 'name'): string {
  const n = (name ?? '').trim().toLowerCase();
  if (!n) throw new SafetyError(`${label} is required (mailNickname / site URL leaf)`);
  if (n.length < MAIL_NICKNAME_MIN) {
    throw new SafetyError(`${label} is too short (min ${MAIL_NICKNAME_MIN})`);
  }
  if (n.length > MAIL_NICKNAME_MAX) {
    throw new SafetyError(`${label} exceeds ${MAIL_NICKNAME_MAX} characters`);
  }
  if (!MAIL_NICK_RE.test(n)) {
    throw new SafetyError(
      `${label} must be [a-z0-9] only (Graph mailNickname — no hyphens, spaces, or punctuation); got '${name}'`,
    );
  }
  return n;
}

export type ValidatedCreateSite = {
  displayName: string;
  name: string;
  description?: string;
  owner: string;
  visibility: 'Private' | 'Public';
  template: 'group';
};

/**
 * Validate sharepoint_create_site args before quota burn / Graph.
 * P1: template group|team-group only; communication → SafetyError (deferred).
 * Owner UPN (or GUID) required.
 */
export function validateCreateSiteArgs(
  args: {
    display_name?: string;
    name?: string;
    description?: string;
    owner?: string;
    visibility?: string;
    template?: string;
  },
  policy: Pick<SharePointSitePolicy, 'siteNamePrefix' | 'siteTemplates'>,
): ValidatedCreateSite {
  const displayName = (args.display_name ?? '').trim();
  if (!displayName) {
    throw new SafetyError('display_name is required to create a site');
  }
  if (displayName.length > DISPLAY_NAME_MAX) {
    throw new SafetyError(`display_name exceeds ${DISPLAY_NAME_MAX} characters`);
  }

  let name = assertMailNickname(args.name ?? '', 'name');
  const prefix = (policy.siteNamePrefix ?? '').trim().toLowerCase();
  if (prefix) {
    if (!MAIL_NICK_RE.test(prefix)) {
      throw new SafetyError(
        `SHAREPOINT_SITE_NAME_PREFIX must be [a-z0-9] only; got '${policy.siteNamePrefix}'`,
      );
    }
    if (!name.startsWith(prefix)) {
      // Auto-prefix when missing (still must fit length)
      name = assertMailNickname(prefix + name, 'name');
    }
  }

  const owner = (args.owner ?? '').trim();
  if (!owner) {
    throw new SafetyError(
      'owner is required (user UPN or AAD object id) for group-backed site create',
    );
  }

  const visibilityRaw = (args.visibility ?? 'Private').trim();
  const visibilityNorm =
    visibilityRaw.toLowerCase() === 'public'
      ? 'Public'
      : visibilityRaw.toLowerCase() === 'private'
        ? 'Private'
        : visibilityRaw;
  if (visibilityNorm !== 'Private' && visibilityNorm !== 'Public') {
    throw new SafetyError(
      `visibility '${visibilityRaw}' not allowed (use Private|Public; default Private)`,
    );
  }

  const templateRaw = (args.template ?? 'group').trim().toLowerCase();
  if (templateRaw === 'communication' || templateRaw === 'sitepagepublishing') {
    throw new SafetyError(
      "template 'communication' is deferred (standalone communication site create not enabled in P1; " +
        "use template 'group' for group-backed team sites, or omit template)",
    );
  }
  const templateAlias =
    templateRaw === 'team-group' || templateRaw === 'team' || templateRaw === 'group'
      ? 'group'
      : templateRaw;

  const allowed = (policy.siteTemplates ?? ['group']).map((t) => t.toLowerCase());
  const allowedNormalized = allowed.map((t) => (t === 'team-group' || t === 'team' ? 'group' : t));
  if (!allowedNormalized.includes(templateAlias)) {
    throw new SafetyError(
      `template '${templateRaw}' not allowed (allowed: ${policy.siteTemplates.join(', ') || 'group'})`,
    );
  }
  if (templateAlias !== 'group') {
    throw new SafetyError(
      `template '${templateRaw}' not supported in P1 (only group-backed sites)`,
    );
  }

  const description =
    args.description != null && String(args.description).trim() !== ''
      ? String(args.description)
      : undefined;

  return {
    displayName,
    name,
    description,
    owner,
    visibility: visibilityNorm,
    template: 'group',
  };
}

/**
 * After sharepoint_create_site: when the tenant's site allowlist does not cover the new site
 * (the allowlist is operator-owned, see the header), say what to add. `covered` is
 * siteAllowed(creds, new site): true without an allowlist, and true when a host or parent-path
 * entry already covers it, so the note never sends the operator to add what is there. Pure —
 * unit-tested.
 */
export function newSiteAllowlistNote(
  slug: string,
  covered: boolean,
  siteId: string,
  webUrl?: string,
): string | null {
  if (covered) return null;
  let pathForm = '';
  try {
    const u = new URL(webUrl ?? '');
    pathForm = `${u.hostname}:${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    pathForm = '';
  }
  return (
    `siteAllowlist: this tenant has a site allowlist and the new site is not on it; file tools refuse it until the hub operator adds ` +
    `${pathForm ? `${pathForm} (or ${siteId})` : siteId} to int--sharepoint--${slug}--SITE_ALLOWLIST`
  );
}
