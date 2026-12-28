import type { ControlApiRequest } from '@/lib/control-api-types';
import type { Env } from '@/lib/modules';
import { FAN_OUT, mapLimit } from './concurrency';
import { type HubClientOptions, type HubResult, hubClient, SLUG_RE } from './control-api';

/**
 * Hub Admin page read model (docs/plan/hub-pulse-plan.md section 3 page 12; read-only first cut pulled forward from
 * P2). Every section is one or a few human-preferred Control API reads and degrades on its own: a refused read is a
 * notice in its section, never a page error. No writes here: break-glass revoke and token mint/revoke come later.
 */

/** The hub's own tenant slug on the Control API (control-api config `HUB_TENANT_SLUG`, default `hub`). */
export const HUB_SLUG = 'hub';

/**
 * The hub slug to read: in hub mode the chart renders the hub's `tenant.slug` as PULSE_TENANT_SLUG (the same value
 * the Control API's HUB_TENANT_SLUG names), else HUB_SLUG. Anything that is not a safe slug falls back too.
 */
export function hubSlug(env: Env = process.env): string {
  const v = (env.PULSE_TENANT_SLUG ?? '').trim();
  return env.PULSE_MODE === 'hub' && SLUG_RE.test(v) ? v : HUB_SLUG;
}
/** Namespaces summarised under "Hub workloads" (the hub tenant namespace and the platform namespace). */
export const HUB_NAMESPACES = ['hub', 'platform'] as const;

/** Event-prefix filter chips; any other prefix of the same shape is accepted from the query string too. */
export const AUDIT_PREFIXES = [
  'token.',
  'request.',
  'breakglass.',
  'fleet.',
  'diagnostics.',
] as const;
/**
 * Newest events read per page view with a prefix (the Control API filters `?prefix=` server-side, so older matching
 * events are found) or with "Show all".
 */
export const AUDIT_READ_LIMIT = 200;
/**
 * The default view hides high-volume machine events (isAuditNoise), so it reads more rows to still fill a page. This
 * is client-side on purpose: the Control API has no exclude filter, and a page view is one bounded read either way.
 */
export const AUDIT_NOISE_READ_LIMIT = 500;
export const AUDIT_SHOW_LIMIT = 100;

/** The Control API's `?prefix=` rule (app.js AUDIT_PREFIX_RE): lower-case dotted, ending in a dot, at most 40 chars. */
const PREFIX_RE = /^[a-z][a-z0-9-]*\.(?:[a-z0-9-]+\.){0,3}$/;

/** A prefix the Control API accepts, or "" (no filter). A bare word gets its trailing dot (`token` -> `token.`). */
export function parseAuditPrefix(raw: string | string[] | null | undefined): string {
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase() ?? '';
  if (!v) return '';
  const p = v.endsWith('.') ? v : `${v}.`;
  return p.length <= 40 && PREFIX_RE.test(p) ? p : '';
}

/**
 * Audit search (HP18): GET query params on /admin, all sent to the Control API (`GET /api/tenants/:slug/audit`,
 * auditPath) and filtered there over the whole stream: `prefix` (or the older `event`), `actor` (contains,
 * case-insensitive; `=x` exact; `x*` prefix), `q` (subject contains, case-insensitive) and `from`/`to` (UTC dates, inclusive, at most 366 days).
 * Pulse applies the same filters again over the answer (filterAudit, idempotent), so an older Control API that
 * ignores them still gets a filtered (if bounded) view. `tenant` reads that tenant's stream instead of the hub's.
 */
export interface AuditFilters {
  prefix: string;
  actor: string;
  q: string;
  /** YYYY-MM-DD (UTC), inclusive. */
  from: string;
  to: string;
  /** A tenant slug, or "" for the hub stream. */
  tenant: string;
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = Object.freeze({
  prefix: '',
  actor: '',
  q: '',
  from: '',
  to: '',
  tenant: '',
});
/**
 * Events read with an actor, subject or date filter: the Control API filters them, and an older one that ignores
 * the filters still gives the fallback pass this many rows (the Control API caps a read at 1000).
 */
export const AUDIT_FILTER_READ_LIMIT = 500;
/** The Control API's limits (app.js auditListFilter): actor 120 characters of the actor charset, subject text 80. */
export const AUDIT_ACTOR_MAX = 120;
export const AUDIT_Q_MAX = 80;
/** Kept for callers of the HP18 name: the longest actor filter. */
export const AUDIT_TEXT_MAX = AUDIT_ACTOR_MAX;
/** `from` .. `to` inclusive days; the Control API refuses a range over 366 days (Pulse sends whole UTC days). */
export const AUDIT_RANGE_MAX_DAYS = 366;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
const TEXT_RE = /^[^\u0000-\u001f\u007f]+$/;
/** app.js AUDIT_ACTOR_RE: part of an actor (`casey`, `hub-agent:mateo-reliability`), optional leading `=` or trailing `*`. */
export const AUDIT_ACTOR_RE = /^=?[A-Za-z0-9 ._:@+/=-]+\*?$/;

/** The Control API's other actor rules (auditListFilter): something left besides `=`/`*`, and not both. */
function actorOk(v: string): boolean {
  const exact = v.startsWith('=');
  const body = v.slice(exact ? 1 : 0, v.endsWith('*') ? -1 : undefined);
  return (
    v.length <= AUDIT_ACTOR_MAX &&
    AUDIT_ACTOR_RE.test(v) &&
    body.trim() !== '' &&
    !(exact && v.endsWith('*'))
  );
}

type Params = Record<string, string | string[] | undefined | null>;
const first = (v: string | string[] | undefined | null) => (Array.isArray(v) ? v[0] : v) ?? '';

function parseDate(v: string): string | null {
  if (!DATE_RE.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v ? v : null;
}

/** Validated filters from the query string, and a plain sentence for each value that was ignored. */
export function parseAuditFilters(params: Params): { filters: AuditFilters; errors: string[] } {
  const errors: string[] = [];
  const rawPrefix = first(params.prefix) || first(params.event);
  const prefix = parseAuditPrefix(rawPrefix);
  if (rawPrefix.trim() && !prefix)
    errors.push(
      'The event prefix was ignored: use lower-case words separated by dots, like token. or request.site.',
    );
  const text = (name: 'actor' | 'q') => {
    const v = first(params[name]).trim();
    if (!v) return '';
    if (name === 'actor' && !actorOk(v)) {
      errors.push(
        `The actor filter was ignored: give part of an actor such as casey, =hub for an exact match, or the start of one followed by * (not both), at most ${AUDIT_ACTOR_MAX} characters.`,
      );
      return '';
    }
    if (name === 'q' && (v.length > AUDIT_Q_MAX || !TEXT_RE.test(v))) {
      errors.push(
        `The subject filter was ignored: at most ${AUDIT_Q_MAX} characters, on one line.`,
      );
      return '';
    }
    return v;
  };
  const date = (name: 'from' | 'to') => {
    const v = first(params[name]).trim();
    if (!v) return '';
    const d = parseDate(v);
    if (!d) errors.push(`The "${name}" date was ignored: use a date like 2026-10-08.`);
    return d ?? '';
  };
  const actor = text('actor');
  const q = text('q');
  const from = date('from');
  let to = date('to');
  if (from && to && to < from) {
    errors.push('The "to" date was before the "from" date and was ignored.');
    to = '';
  }
  if (
    from &&
    to &&
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 >=
      AUDIT_RANGE_MAX_DAYS
  ) {
    errors.push(
      `The "to" date was more than ${AUDIT_RANGE_MAX_DAYS} days after the "from" date and was ignored.`,
    );
    to = '';
  }
  const rawTenant = first(params.tenant).trim().toLowerCase();
  const tenant = rawTenant && SLUG_RE.test(rawTenant) ? rawTenant : '';
  if (rawTenant && !tenant) errors.push('The tenant was ignored: it is not a tenant name.');
  return { filters: { prefix, actor, q, from, to, tenant }, errors };
}

/** True when an actor, subject or date filter is set (sent to the Control API, and applied again by filterAudit). */
export const searchFiltered = (f: AuditFilters) => Boolean(f.actor || f.q || f.from || f.to);

/** Inclusive UTC-day bounds as the ISO-8601 times the Control API takes. */
const dayStart = (d: string) => `${d}T00:00:00.000Z`;
const dayEnd = (d: string) => `${d}T23:59:59.999Z`;

/**
 * `/api/tenants/<slug>/audit?...`: every set filter as a query param (fixed order), then `limit`. Dates become
 * inclusive whole UTC days (`from` at 00:00:00.000Z, `to` at 23:59:59.999Z).
 */
export function auditPath(slug: string, f: AuditFilters, limit: number): string {
  const q = new URLSearchParams();
  if (f.prefix) q.set('prefix', f.prefix);
  if (f.actor) q.set('actor', f.actor);
  if (f.q) q.set('q', f.q);
  if (f.from) q.set('from', dayStart(f.from));
  if (f.to) q.set('to', dayEnd(f.to));
  q.set('limit', String(limit));
  return `/api/tenants/${encodeURIComponent(slug)}/audit?${q.toString()}`;
}

/** The actor test of the Control API: `=x` exact, `x*` case-sensitive prefix, else case-insensitive substring. */
function actorMatches(actor: unknown, filter: string): boolean {
  if (typeof actor !== 'string') return false;
  if (filter.startsWith('=')) return actor === filter.slice(1);
  if (filter.endsWith('*')) return actor.startsWith(filter.slice(0, -1));
  return actor.toLowerCase().includes(filter.toLowerCase());
}

/**
 * The actor, subject and date filters over audit events, with the Control API's semantics (actor contains, `=exact`
 * or `prefix*`;
 * subject contains, case-insensitive; dates inclusive, UTC). A second pass over a filtering Control API's answer
 * changes nothing; over an older one that ignores the params it is the fallback.
 */
export function filterAudit(events: AuditEvent[], f: AuditFilters): AuditEvent[] {
  const actor = f.actor;
  const q = f.q.toLowerCase();
  const fromMs = f.from ? Date.parse(`${f.from}T00:00:00Z`) : null;
  const toMs = f.to ? Date.parse(`${f.to}T00:00:00Z`) + 86_400_000 : null;
  return events.filter((e) => {
    if (actor && !actorMatches(e.actor, actor)) return false;
    if (q && !(typeof e.subject === 'string' && e.subject.toLowerCase().includes(q))) return false;
    if (fromMs !== null || toMs !== null) {
      const t = Date.parse(e.ts ?? '');
      if (!Number.isFinite(t)) return false;
      if (fromMs !== null && t < fromMs) return false;
      if (toMs !== null && t >= toMs) return false;
    }
    return true;
  });
}

/** `/admin?...` with the given filters (empty values left out) and optional `all=1`. */
export function auditHref(f: AuditFilters, extra: { all?: boolean } = {}): string {
  const q = new URLSearchParams();
  for (const k of ['tenant', 'prefix', 'actor', 'q', 'from', 'to'] as const)
    if (f[k]) q.set(k, f[k]);
  if (extra.all) q.set('all', '1');
  const s = q.toString();
  return s ? `/admin?${s}` : '/admin';
}

/** Read events that hub Pulse, personas and datasets write on every page view or poll. */
const MACHINE_READ_EVENTS = new Set(['fleet.read', 'spend.read', 'llm.read']);

/** High-volume machine events hidden from the default Admin view: llm-proxy spend ticks and the fleet read audits. */
export function isAuditNoise(e: { event?: unknown; actor?: unknown }): boolean {
  if (e.event === 'budget.spend' && e.actor === 'llm-proxy') return true;
  return typeof e.event === 'string' && MACHINE_READ_EVENTS.has(e.event);
}

/** `GET /api/tenants/:slug/audit` row (control-api audit.js list). */
export interface AuditEvent {
  id?: string;
  ts?: string;
  slug?: string;
  event?: string;
  actor?: string;
  subject?: string;
  data?: unknown;
}

export interface AuditRow {
  id: string;
  ts: string | null;
  event: string;
  actor: string;
  subject: string;
  summary: string;
}

/**
 * `data` keys that may be shown, in this order. Free text (reason, note, message, body), payloads and anything
 * secret-shaped are never shown: the audit object in the bucket holds the full record for people who need it.
 */
export const AUDIT_SAFE_KEYS = [
  'ticket',
  'kind',
  'status',
  'action',
  'decision',
  'target',
  'scope',
  'persona',
  'identity',
  'name',
  'pack',
  'version',
  'tag',
  'channel',
  'requestId',
  'releaseId',
  'pr',
  'prNumber',
  'mode',
  'durationSeconds',
  'expiresAt',
  'tailLines',
  'bytes',
  'redactions',
] as const;

const SECRETISH_VALUE = /^(?:axh_|axt_|axp_|sk-|ghp_|ghs_|github_pat_|eyJ)|-----BEGIN/;
const MAX_VALUE = 60;
const MAX_SUMMARY = 200;

function safeValue(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (SECRETISH_VALUE.test(s)) return '[redacted]';
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s;
}

/** Short `key=value` summary of the allowlisted scalar keys of an audit `data` object; never the blob itself. */
export function auditSummary(data: unknown): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
  const obj = data as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of AUDIT_SAFE_KEYS) {
    if (!Object.hasOwn(obj, k)) continue;
    const v = safeValue(obj[k]);
    if (v !== null) parts.push(`${k}=${v}`);
  }
  const out = parts.join(', ');
  return out.length > MAX_SUMMARY ? `${out.slice(0, MAX_SUMMARY - 1)}…` : out;
}

const str = (v: unknown, max = 120) =>
  typeof v === 'string' ? (v.length > max ? `${v.slice(0, max - 1)}…` : v) : '';

export function auditRows(events: AuditEvent[], prefix: string): AuditRow[] {
  return events
    .filter(
      (e) =>
        e &&
        typeof e === 'object' &&
        typeof e.event === 'string' &&
        (!prefix || e.event.startsWith(prefix)),
    )
    .sort((a, b) => (Date.parse(b.ts ?? '') || 0) - (Date.parse(a.ts ?? '') || 0))
    .slice(0, AUDIT_SHOW_LIMIT)
    .map((e, i) => ({
      id: str(e.id, 80) || `row-${i}`,
      ts: typeof e.ts === 'string' ? e.ts : null,
      event: str(e.event, 80),
      actor: str(e.actor),
      subject: str(e.subject),
      summary: auditSummary(e.data),
    }));
}

/** `GET /api/tenants` row (control-api tenants.js list). The registry has no created time; `updatedAt` is shown. */
export interface TenantRecord {
  slug: string;
  displayName?: string | null;
  profile?: string | null;
  status?: string | null;
  packName?: string | null;
  packVersion?: string | null;
  namespace?: string | null;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  updatedAt?: string | null;
}

/** `GET /api/tenants/:slug/breakglass` row (control-api breakglass.js); `reason` is never shown. */
export interface BreakglassGrant {
  id: string;
  slug: string;
  identity?: string | null;
  ticket?: string | null;
  scope?: string | null;
  status: string;
  requester?: string | null;
  grantedAt?: string | null;
  expiresAt?: string | null;
}

/** `GET /api/releases` row (control-api releases.js COLUMNS). */
export interface Release {
  id: string;
  kind: string;
  name: string;
  pack?: string | null;
  version?: string | null;
  image?: string | null;
  gitSha?: string | null;
  provenance?: string | null;
  onMain?: boolean | null;
  channel?: string | null;
  createdAt?: string | null;
}

export interface AdoptRow {
  id: string;
  kind: string;
  slug: string;
  release: string;
  target: string;
  status: string;
  createdAt: string | null;
}

/** `GET /api/diagnostics/namespaces/:ns/pods` (control-api diagnostics.js pods + summarizePod). */
export interface PodSummary {
  name: string;
  phase?: string;
  ready?: string;
  restarts?: number;
  startedAt?: string | null;
}
export interface PodList {
  namespace: string;
  count?: number;
  pods: PodSummary[];
}

/** `GET /api/diagnostics/argocd/applications` (summarizeArgoApplication), the fields shown. */
export interface ArgoApp {
  name: string;
  destination?: { namespace?: string; name?: string };
  sync?: { status?: string; revision?: string | null };
  health?: { status?: string };
  operation?: { phase?: string } | null;
}

export interface HubAdminModel {
  prefix: string;
  /** The audit filters applied (prefix included). The HP18 fields are optional so older models still render. */
  filters?: AuditFilters;
  /** The stream read: the filter's tenant, else the hub's (hubSlug()). */
  slug: string;
  /** The hub's own slug (the "Hub" stream option). */
  hubSlug?: string;
  /** True when the stream is a tenant's, not the hub's. */
  tenantStream?: boolean;
  /** Events asked for in the one audit read. */
  readLimit?: number;
  /** Actor, subject or date filters were set: the Control API filtered (Pulse checks again over the answer). */
  searchFiltered?: boolean;
  /** Events read (null when the read failed). */
  scanned?: number | null;
  /** Plain sentences for query values that were ignored (parseAuditFilters). */
  filterErrors?: string[];
  /** "Show all": machine events are not hidden (only meaningful without a prefix). */
  showAll: boolean;
  /** Machine events hidden from this view (0 with a prefix or "Show all"). */
  hiddenNoise: number;
  /** Read time (ms), for age columns: the view stays pure. */
  now: number;
  audit: HubResult<AuditRow[]>;
  tenants: HubResult<TenantRecord[]>;
  breakglass: HubResult<BreakglassGrant[]>;
  releases: HubResult<Release[]>;
  adopts: HubResult<AdoptRow[]>;
  pods: { namespace: string; result: HubResult<PodSummary[]> }[];
  argo: HubResult<ArgoApp[]>;
}

const malformed = (what: string) => ({
  ok: false as const,
  status: 502,
  notice: `Not available: the ${what} answer was malformed.`,
});

const BREAKGLASS_FORBIDDEN =
  "Not available: break-glass windows need a hub admin's `audit:read` (sign in as a member of `hub-admins`).";

async function readBreakglass(
  client: ReturnType<typeof hubClient>,
  tenants: HubResult<TenantRecord[]>,
): Promise<HubResult<BreakglassGrant[]>> {
  if (!tenants.ok)
    return {
      ok: false,
      status: tenants.status,
      notice: `Not available without the tenant list. ${tenants.notice}`,
    };
  const slugs = tenants.data
    .map((t) => t.slug)
    .filter((s) => typeof s === 'string' && SLUG_RE.test(s))
    .slice(0, 100);
  if (!slugs.length) return { ok: true, data: [] };
  const read = (slug: string) =>
    client.read<BreakglassGrant[]>(
      `/api/tenants/${encodeURIComponent(slug)}/breakglass?status=active`,
      { forbidden: BREAKGLASS_FORBIDDEN },
    );
  // One probe first: a refused principal is refused for every tenant, so do not fan out 403s.
  const first = await read(slugs[0]);
  if (!first.ok) return first;
  const rest = await mapLimit(slugs.slice(1), FAN_OUT, read);
  const failed = rest.find((r) => !r.ok);
  if (failed) return failed;
  const grants = [first, ...rest].flatMap((r) => (r.ok && Array.isArray(r.data) ? r.data : []));
  return {
    ok: true,
    data: grants
      .filter((g) => g && g.status === 'active')
      .sort((a, b) => (Date.parse(a.expiresAt ?? '') || 0) - (Date.parse(b.expiresAt ?? '') || 0)),
  };
}

/** Adoption is a request kind (control-api requests.js REQUEST_KINDS), not a release route. */
const ADOPT_KINDS = new Set(['pack-pin', 'image-pin']);

function adoptRows(requests: ControlApiRequest[], releases: Release[]): AdoptRow[] {
  const byId = new Map(releases.map((r) => [r.id, r]));
  return requests
    .filter((r) => r && typeof r.id === 'string' && ADOPT_KINDS.has(String(r.kind)))
    .map((r) => {
      const p = (r.payload ?? {}) as Record<string, unknown>;
      const rel = byId.get(String(p.releaseId ?? ''));
      const release = rel
        ? `${rel.name}${rel.version ? ` ${rel.version}` : ''}`
        : str(p.releaseName, 80) || str(p.releaseId, 80) || '—';
      return {
        id: r.id,
        kind: r.kind,
        slug: str(r.slug, 40),
        release,
        target: str(p.target, 80) || '—',
        status: r.status,
        createdAt: r.createdAt ?? null,
      };
    })
    .sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0))
    .slice(0, 25);
}

/**
 * Hub Admin model. `prefix` (a string, or the full AuditFilters) and the actor, subject and date filters are query
 * params of the one audit read (auditPath), filtered by the Control API; filterAudit and auditRows apply them again
 * for an older Control API that ignores them. Without a prefix the default view hides isAuditNoise events;
 * `showAll` keeps them. `tenant` reads that tenant's stream with the same filters.
 */
export async function loadHubAdmin(
  prefixOrFilters: string | Partial<AuditFilters>,
  opts: HubClientOptions = {},
  view: { showAll?: boolean } = {},
): Promise<HubAdminModel> {
  const client = hubClient(opts);
  const filters: AuditFilters =
    typeof prefixOrFilters === 'string'
      ? { ...EMPTY_AUDIT_FILTERS, prefix: prefixOrFilters }
      : { ...EMPTY_AUDIT_FILTERS, ...prefixOrFilters };
  const prefix = filters.prefix;
  const tenantStream = Boolean(
    filters.tenant && SLUG_RE.test(filters.tenant) && filters.tenant !== hubSlug(),
  );
  const slug = tenantStream ? filters.tenant : hubSlug();
  const showAll = Boolean(view.showAll);
  const hideNoise = !prefix && !showAll;
  const searched = searchFiltered(filters);
  const readLimit = searched
    ? AUDIT_FILTER_READ_LIMIT
    : prefix
      ? AUDIT_READ_LIMIT
      : hideNoise
        ? AUDIT_NOISE_READ_LIMIT
        : AUDIT_READ_LIMIT;
  const [audit, tenants, releases, packPins, imagePins, argo, pods] = await Promise.all([
    client.read<AuditEvent[]>(auditPath(slug, filters, readLimit), { scope: 'audit:read' }),
    client.read<TenantRecord[]>('/api/tenants', { scope: 'tenants:read' }),
    client.read<Release[]>('/api/releases?limit=50', { scope: 'releases:read' }),
    client.read<ControlApiRequest[]>('/api/requests?kind=pack-pin&limit=25', {
      scope: 'requests:read',
    }),
    client.read<ControlApiRequest[]>('/api/requests?kind=image-pin&limit=25', {
      scope: 'requests:read',
    }),
    client.read<{ applications?: ArgoApp[] }>('/api/diagnostics/argocd/applications', {
      scope: 'diagnostics:read',
    }),
    Promise.all(
      HUB_NAMESPACES.map((ns) =>
        client.read<PodList>(`/api/diagnostics/namespaces/${ns}/pods`, {
          scope: 'diagnostics:read',
        }),
      ),
    ),
  ]);
  const tenantsResult: HubResult<TenantRecord[]> =
    tenants.ok && !Array.isArray(tenants.data) ? malformed('tenants') : tenants;
  const releasesResult: HubResult<Release[]> =
    releases.ok && !Array.isArray(releases.data) ? malformed('releases') : releases;
  const pins = [packPins, imagePins];
  const pinFail = pins.find((p) => !p.ok);
  const adopts: HubResult<AdoptRow[]> =
    pinFail && !pinFail.ok
      ? pinFail
      : {
          ok: true,
          data: adoptRows(
            pins.flatMap((p) => (p.ok && Array.isArray(p.data) ? p.data : [])),
            releasesResult.ok ? releasesResult.data : [],
          ),
        };
  const events =
    audit.ok && Array.isArray(audit.data)
      ? audit.data.filter((e) => e && typeof e === 'object')
      : null;
  const kept = events && hideNoise ? events.filter((e) => !isAuditNoise(e)) : events;
  const matched = kept && searched ? filterAudit(kept, filters) : kept;
  return {
    prefix,
    filters,
    slug,
    hubSlug: hubSlug(),
    tenantStream,
    readLimit,
    searchFiltered: searched,
    scanned: events ? events.length : null,
    showAll,
    hiddenNoise: events && kept ? events.length - kept.length : 0,
    now: Date.now(),
    // The Control API filters; filterAudit (above) and auditRows (prefix) filter again for one that ignores the params.
    audit: audit.ok
      ? matched
        ? { ok: true, data: auditRows(matched, prefix) }
        : malformed('audit')
      : audit,
    tenants: tenantsResult,
    breakglass: await readBreakglass(client, tenantsResult),
    releases: releasesResult.ok
      ? { ok: true, data: releasesResult.data.slice(0, 50) }
      : releasesResult,
    adopts,
    pods: HUB_NAMESPACES.map((namespace, i) => {
      const r = pods[i];
      if (!r.ok) return { namespace, result: r };
      return {
        namespace,
        result: Array.isArray(r.data?.pods) ? { ok: true, data: r.data.pods } : malformed('pods'),
      };
    }),
    argo: argo.ok
      ? Array.isArray(argo.data?.applications)
        ? { ok: true, data: argo.data.applications }
        : malformed('Argo applications')
      : argo,
  };
}
