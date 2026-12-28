/**
 * Control API contract types and constants (PRD 12.1). Pure module: client
 * components import this; the client itself lives in lib/control-api.ts.
 */
export interface ControlApiTenant {
  slug: string;
  displayName?: string;
  profile?: string;
  packVersion?: string;
  status?: string;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  budgets?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface ControlApiAuditEvent {
  id?: string;
  at?: string;
  ts?: string;
  event: string;
  actor?: string;
  subject?: string;
  data?: Record<string, unknown>;
  objectUri?: string | null;
  [k: string]: unknown;
}

export type RequestKind =
  | 'persona'
  | 'integration'
  | 'channel'
  | 'budget'
  | 'skill-promotion'
  | 'support'
  | 'rag-source';
export const REQUEST_KINDS: RequestKind[] = [
  'persona',
  'integration',
  'channel',
  'budget',
  'skill-promotion',
  'support',
  'rag-source',
];

/** rag-source request payload (Control API, docs/plan/rag-platform-plan.md RG11). */
export type RagSourceName = 'fireflies' | 'sharepoint' | 'gdrive';
export const RAG_SOURCE_NAMES: RagSourceName[] = ['fireflies', 'sharepoint', 'gdrive'];
export type RagSourceAction = 'enable' | 'disable' | 'resync';
export const RAG_SOURCE_ACTIONS: RagSourceAction[] = ['enable', 'resync', 'disable'];

/**
 * Tenant document memory as the spoke sidecar reports it in telemetry `body.documents`
 * (rag-api GET /status, bounded to 8 KiB by services/sidecar/src/ragstatus.js).
 */
export interface RagCollectionStatus {
  documents?: number;
  unembedded_documents?: number;
  embedded_chunks?: number;
  stale_profile_documents?: number;
  last_updated?: string | null;
  truncated?: number;
}
export interface RagSourceStatus {
  cursor?: string | null;
  last_run_at?: string | null;
  last_ok_at?: string | null;
  counts?: Record<string, unknown>;
  error?: string | null;
}
export interface RagEvalRun {
  id?: number;
  ran_at?: string | null;
  mode: string;
  rerank?: boolean;
  origin?: string;
  n?: number;
  recall_at_5?: number | null;
  recall_at_10?: number | null;
  mrr?: number | null;
  p95_ms?: number | null;
}
export interface RagDocuments {
  version?: string;
  collections: Record<string, RagCollectionStatus>;
  totals?: { documents?: number; unembedded_documents?: number; embedded_chunks?: number };
  sources: Record<string, RagSourceStatus>;
  eval: { questions?: number; last_runs: RagEvalRun[] };
  search?: {
    default_mode?: string;
    rerank_provider?: string;
    rerank_model?: string | null;
    rerank_default?: boolean;
    rrf_weight_lexical?: number;
  };
  embedding?: { model?: string; dimensions?: number; task_types?: boolean; profile?: string };
  reportedAt?: string | null;
}

/** `documents` from a telemetry read model (latest.body.documents), or null when the spoke reports none. */
export function documentsFromTelemetry(
  t: ControlApiTelemetry | null | undefined,
): RagDocuments | null {
  const latest = (t?.latest ?? null) as Record<string, unknown> | null;
  if (!latest) return null;
  const body = (latest.body && typeof latest.body === 'object' ? latest.body : latest) as Record<
    string,
    unknown
  >;
  const d = body.documents as Record<string, unknown> | undefined;
  if (!d || typeof d !== 'object') return null;
  const ev = (d.eval && typeof d.eval === 'object' ? d.eval : {}) as Record<string, unknown>;
  return {
    ...(d as object),
    collections: (d.collections && typeof d.collections === 'object'
      ? d.collections
      : {}) as Record<string, RagCollectionStatus>,
    sources: (d.sources && typeof d.sources === 'object' ? d.sources : {}) as Record<
      string,
      RagSourceStatus
    >,
    eval: {
      questions: typeof ev.questions === 'number' ? ev.questions : 0,
      last_runs: Array.isArray(ev.last_runs) ? (ev.last_runs as RagEvalRun[]) : [],
    },
    reportedAt: typeof latest.reportedAt === 'string' ? latest.reportedAt : null,
  } as RagDocuments;
}

export interface ControlApiRequest {
  id: string;
  slug: string;
  kind: RequestKind | 'site-publish' | 'module-optin';
  summary: string;
  payload?: Record<string, unknown>;
  status: 'open' | 'approved' | 'applied' | 'rejected' | 'needs-human' | 'cancelled' | 'closed';
  /** Plain-language result. `rejected` is a refusal. `closed` is not. */
  outcome?: string;
  closeReason?:
    | 'superseded'
    | 'tracked_elsewhere'
    | 'duplicate'
    | 'no_longer_needed'
    | 'completed_elsewhere'
    | 'other'
    | null;
  trackingRef?: string | null;
  /** Comment summary returned by list routes (no comment bodies). */
  commentCount?: number;
  lastCommentAt?: string | null;
  lastCommentBy?: string | null;
  /** Approval record (tenant-user: {kind, channel, identity, at, decision, …}). */
  approval?: Record<string, unknown> | null;
  /** Application record (site-publish: SitePublishApplication). */
  application?: Record<string, unknown> | null;
  updatedAt?: string;
  appliedAt?: string | null;
  requester?: string;
  decidedBy?: string | null;
  decisionNote?: string | null;
  createdAt?: string;
  [k: string]: unknown;
}

export interface ControlApiTelemetry {
  latest?: Record<string, unknown> | null;
  history?: Record<string, unknown>[];
  expectedHashes?: Record<string, string>;
  [k: string]: unknown;
}

export class ControlApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly path: string,
    /** Parsed JSON error body when the API sent one (e.g. 422 `errors`). Never shown raw to users. */
    public readonly body: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'ControlApiError';
  }
}

/** Actions the console exposes that the Control API does not implement yet. */
export const PENDING_ACTIONS = {
  'models.change':
    'Model allowlist and defaults change through a Control API request (PRD 12.3); the legacy in-cluster Secret patch was removed.',
  'secrets.manage':
    'Integration credentials are minted and rotated by the Control API; Pulse no longer reads or writes Secret Manager.',
  'gateway.restart':
    'Restarts are Control API directives (restart with idle gate) issued by the hub; a tenant-initiated restart route is not exposed yet.',
  'integration.enable':
    'Integration enablement is a `requests` item of kind `integration`; approval and application happen on the hub side.',
} as const;
export type PendingAction = keyof typeof PENDING_ACTIONS;

// ---------------------------------------------------------------------------
// Website review read model (docs/plan/pulse-website-review-plan.md 2.2, WR04).
// Routes: GET /api/tenants/:slug/site-review{,/inventory,/history,/compare}.
// Every field is optional on the wire: the normalizers below map unknown or
// missing values to null / [] so the UI labels them "unknown" instead of
// guessing (PRD F2, F11). Keep all site-review wire types in this file.
// ---------------------------------------------------------------------------

export interface SiteSource {
  sha: string | null;
  ref: string | null;
  publishedAt: string | null;
}

export interface SiteCheckLink {
  route: string | null;
  href: string | null;
}

/** Builder readiness checks (WR02 manifest `checks`). */
export interface SiteChecks {
  internalLinks: { broken: SiteCheckLink[] };
  assets: { missing: SiteCheckLink[] };
  robots: { noindexRoutes: string[] };
  canonical: { mismatches: SiteCheckLink[] };
  ranAt: string | null;
}

/** Failure diagnostics are redacted by site-review before reaching Pulse. */
export interface SiteBuildFailure {
  sha: string | null;
  reason: string | null;
  errorTail: string[];
}

export interface SiteManifest {
  builtAt: string | null;
  sourceHash: string | null;
  source: SiteSource | null;
  checks: SiteChecks | null;
  nextScheduledAt: string | null;
  release: { tag: string | null; sha: string | null; publishedAt: string | null } | null;
  failed: SiteBuildFailure | null;
  /** Build result when the read model reports one ("ok" | "failed"); null = unknown. */
  build: 'ok' | 'failed' | null;
  /** The site chart's placeholder page, not a build (sitereview.js normManifest). */
  placeholder: boolean;
}

export interface SiteChangedRoute {
  /** Public route (/blog/hello/); null for assets (site/media/**). */
  route: string | null;
  /** Content repo path (site/blog/hello.mdx) when known. */
  path: string | null;
  /** page | blog | newsletter | docs | asset when known. */
  kind: string | null;
}

export interface SitePr {
  number: number | null;
  title: string | null;
  url: string | null;
  author: string | null;
  mergedAt: string | null;
}

/**
 * Production verify (PRD F8): the Control API fetched the PUBLIC
 * `${prod.url}/.manifest.json` and `/` (sitereview.js prodVerify).
 * `servedSha` is the sha the public endpoint serves; a release is live only
 * when result is pass AND servedSha is the release's sha.
 */
export interface SiteVerify {
  result: 'pass' | 'fail' | 'pending' | 'unknown';
  at: string | null;
  detail: string | null;
  servedSha: string | null;
}

/** One open site-publish row in the waiting queue (sitereview.js publishing). */
export interface SiteWaitingRequest {
  id: string;
  status: string | null;
  sha: string | null;
  createdAt: string | null;
}

/** Result of POST /api/tenants/:slug/site-promote ({action: "start" | "continue"}). */
export interface SitePromoteResult {
  action: 'pr' | 'request';
  sha: string | null;
  pr?: { number: number; url: string | null } | null;
  merged?: boolean;
  mergeSha?: string | null;
  already?: boolean;
  queued?: boolean;
  reason?: string | null;
  request?: { id: string; status: string | null } | null;
  filed?: boolean;
  superseded?: string[];
}

export interface SiteReviewStatus {
  dev: {
    status: 'built' | 'failed' | 'none' | null;
    url: string | null;
    manifest: SiteManifest | null;
    sourceJson: SiteSource | null;
  };
  prod: {
    url: string | null;
    manifest: SiteManifest | null;
    release: { tag: string | null; sha: string | null; publishedAt: string | null } | null;
    verify: SiteVerify | null;
  };
  pending: ControlApiRequest | null;
  /** Recently approved/applied release request not yet verified live on prod (persists across reloads). */
  activePublish?: ControlApiRequest | null;
  /** Open site-publish rows that can hold the waiting slot; the pending request is the first. */
  waiting: SiteWaitingRequest[];
  /** Open site-publish rows whose sha already ships in production: stale, they never hold the slot. */
  staleWaiting: SiteWaitingRequest[];
  live: { sha: string | null; tag: string | null };
  candidate: {
    sha: string | null;
    /** The dev build's source ref (e.g. main, or a preview branch such as site-preview/<slug>). */
    ref: string | null;
    /** Is the dev build's commit on main? null = unknown. site-publish refuses a commit that is not. */
    onMain: boolean | null;
    /** Commits in the dev build that are not on main; null when the compare is unknown. */
    aheadBy: number | null;
    /** Commits on main that are not in the dev build; null when the compare is unknown. */
    behindBy: number | null;
    changedRoutes: SiteChangedRoute[];
    /** False when the read model could not compare (changedRoutes: null on the wire): unknown, not "no changes". */
    changedRoutesKnown: boolean;
    prs: SitePr[];
  };
  /** Listed publisher identities, lower-cased (display and UX only; the Control API decides). */
  publishers: string[];
  frozen: boolean;
  dailyRemaining: number | null;
  /** `main` head differs from the dev build's source.sha. */
  stale: boolean;
  /** Read model warnings (missing repo, compare failures), for display. */
  warnings: string[];
  /** Stable SSO approve/rollback links computed from PULSE_URL_TEMPLATE, when configured. */
  approveLinks?: { publish: string; rollback: string } | null;
}

export type SiteInventoryState =
  | 'live'
  | 'dev'
  | 'pending-pr'
  | 'draft'
  | 'scheduled'
  | 'build-failed';
export const SITE_INVENTORY_STATES: SiteInventoryState[] = [
  'live',
  'dev',
  'pending-pr',
  'draft',
  'scheduled',
  'build-failed',
];

export interface SiteInventoryRow {
  collection: string;
  /** Page group ids this row belongs to (from ?groups=). */
  groups: string[];
  route: string | null;
  title: string | null;
  /** "front-matter" or "heuristic" (.astro first <h1> / title= prop); null = unknown. */
  titleSource: string | null;
  type: string | null;
  path: string;
  author: string | null;
  pr: SitePr | null;
  states: SiteInventoryState[];
  pubDate: string | null;
  /** On main but not yet in the dev build, inside the build grace window (state dev, building). */
  building: boolean;
  /** Open PRs touching this path (read model `pendingPrs`); `pr` is the first one. */
  prs: SitePr[];
}

export interface SiteReviewInventory {
  rows: SiteInventoryRow[];
  /** Collections present in the content tree (Docs only when it exists). */
  collections: string[];
}

export interface SiteHistoryEntry {
  id: string;
  at: string | null;
  env: 'dev' | 'prod' | 'unknown';
  event: string;
  sha: string | null;
  tag: string | null;
  sourceHash: string | null;
  requestId: string | null;
  prs: SitePr[];
  approver: { identity: string | null; channel: string | null } | null;
  /** Request status for request.* rows (open, approved, applied, ...). */
  status: string | null;
  note: string | null;
  changedRoutes: SiteChangedRoute[];
  build: 'ok' | 'failed' | null;
  verify: SiteVerify | null;
  /** Git ref the source was published from (`site-preview/<slug>` or `main`). Null when the row did not record one. */
  ref: string | null;
  /** When content CI wrote the source snapshot (`.source.json` `publishedAt`). */
  publishedAt: string | null;
  /** Read model says this entry is what the target serves now (null = not stated). */
  served: boolean | null;
}

export interface SiteReviewHistory {
  entries: SiteHistoryEntry[];
}

export interface SiteReviewCompare {
  a: string | null;
  b: string | null;
  changedRoutes: SiteChangedRoute[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** https URLs only: anything else (javascript:, http:, relative) is dropped so the UI never links it. */
export function httpsUrl(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? s.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}
/** First array found under `keys` (or the value itself when it is an array). */
function listOf(v: unknown, keys: string[]): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObj(v)) for (const k of keys) if (Array.isArray(v[k])) return v[k] as unknown[];
  return [];
}

function normSource(v: unknown): SiteSource | null {
  if (!isObj(v)) return null;
  return { sha: str(v.sha), ref: str(v.ref), publishedAt: str(v.publishedAt) };
}
function normRelease(v: unknown): SiteManifest['release'] {
  if (!isObj(v)) return null;
  return { tag: str(v.tag), sha: str(v.sha), publishedAt: str(v.publishedAt) };
}
function normLink(v: unknown): SiteCheckLink | null {
  if (typeof v === 'string') return { route: null, href: v };
  if (!isObj(v)) return null;
  return { route: str(v.route), href: str(v.href) ?? str(v.path) ?? str(v.src) ?? str(v.actual) };
}
function links(v: unknown): SiteCheckLink[] {
  return (Array.isArray(v) ? v : []).map(normLink).filter((x): x is SiteCheckLink => x !== null);
}
function normChecks(v: unknown): SiteChecks | null {
  if (!isObj(v)) return null;
  const il = isObj(v.internalLinks) ? v.internalLinks : {};
  const as = isObj(v.assets) ? v.assets : {};
  const rb = isObj(v.robots) ? v.robots : {};
  const cn = isObj(v.canonical) ? v.canonical : {};
  return {
    internalLinks: { broken: links(il.broken) },
    assets: { missing: links(as.missing) },
    robots: {
      noindexRoutes: (Array.isArray(rb.noindexRoutes) ? rb.noindexRoutes : []).filter(
        (x): x is string => typeof x === 'string',
      ),
    },
    canonical: { mismatches: links(cn.mismatches) },
    ranAt: str(v.ranAt),
  };
}
function normBuild(v: unknown): 'ok' | 'failed' | null {
  if (v === true) return 'ok';
  if (v === false) return 'failed';
  const s =
    typeof v === 'string'
      ? v.toLowerCase()
      : isObj(v)
        ? String(v.result ?? v.status ?? v.state ?? '').toLowerCase()
        : '';
  if (['ok', 'pass', 'passed', 'success', 'succeeded', 'built'].includes(s)) return 'ok';
  if (['failed', 'fail', 'failure', 'error'].includes(s)) return 'failed';
  return null;
}
function normSiteFailure(v: unknown): SiteBuildFailure | null {
  if (!isObj(v)) return null;
  // Keep the API's redaction markers; bound display size even for older servers.
  let tail = (Array.isArray(v.errorTail) ? v.errorTail : [])
    .filter((line): line is string => typeof line === 'string')
    .slice(-40)
    .map((line) => line.slice(0, 500));
  while (tail.length > 1 && tail.join('\n').length > 4000) tail = tail.slice(1);
  return { sha: str(v.sha), reason: str(v.reason)?.slice(0, 1500) ?? null, errorTail: tail };
}

export function normalizeSiteManifest(v: unknown): SiteManifest | null {
  if (!isObj(v)) return null;
  return {
    failed: normSiteFailure(v.failed),
    builtAt: str(v.builtAt),
    sourceHash: str(v.sourceHash),
    source: normSource(v.source),
    checks: normChecks(v.checks),
    nextScheduledAt: str(v.nextScheduledAt),
    release: normRelease(v.release),
    build: normBuild(v.build ?? v.buildResult),
    placeholder: v.placeholder === true,
  };
}
export function normalizeSiteVerify(v: unknown): SiteVerify | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean')
    return { result: v ? 'pass' : 'fail', at: null, detail: null, servedSha: null };
  if (typeof v === 'string')
    return {
      result: v === 'pass' ? 'pass' : v === 'fail' ? 'fail' : 'unknown',
      at: null,
      detail: null,
      servedSha: null,
    };
  if (!isObj(v)) return null;
  const raw =
    v.ok === true
      ? 'pass'
      : v.ok === false
        ? 'fail'
        : String(v.result ?? v.status ?? '').toLowerCase();
  const result = ['pass', 'passed', 'ok', 'success'].includes(raw)
    ? 'pass'
    : ['fail', 'failed', 'error'].includes(raw)
      ? 'fail'
      : 'unknown';
  return {
    result,
    at: str(v.at) ?? str(v.ranAt) ?? str(v.checkedAt),
    detail: str(v.detail) ?? str(v.reason) ?? str(v.message),
    servedSha: str(v.servedSha),
  };
}
export function normalizeSitePr(v: unknown): SitePr | null {
  if (typeof v === 'number')
    return { number: v, title: null, url: null, author: null, mergedAt: null };
  if (!isObj(v)) return null;
  const url = httpsUrl(v.url ?? v.html_url);
  return {
    number: num(v.number),
    title: str(v.title),
    url,
    author: str(v.author) ?? (isObj(v.user) ? str(v.user.login) : null),
    mergedAt: str(v.mergedAt) ?? str(v.merged_at),
  };
}
function prs(v: unknown): SitePr[] {
  return (Array.isArray(v) ? v : []).map(normalizeSitePr).filter((x): x is SitePr => x !== null);
}
export function normalizeSiteChangedRoutes(v: unknown): SiteChangedRoute[] {
  const out: SiteChangedRoute[] = [];
  for (const r of Array.isArray(v) ? v : []) {
    if (typeof r === 'string' && r.trim())
      out.push(
        r.startsWith('/')
          ? { route: r, path: null, kind: null }
          : { route: null, path: r, kind: null },
      );
    else if (isObj(r)) {
      const route = str(r.route);
      const path = str(r.path);
      if (!route && !path) continue;
      out.push({
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        route: route && route.startsWith('/') ? route : null,
        path,
        kind: str(r.kind) ?? str(r.type),
      });
    }
  }
  return out;
}
function normRequest(v: unknown): ControlApiRequest | null {
  if (!isObj(v) || typeof v.id !== 'string') return null;
  return v as unknown as ControlApiRequest;
}

function normWaiting(v: unknown): SiteWaitingRequest[] {
  const out: SiteWaitingRequest[] = [];
  for (const r of Array.isArray(v) ? v : []) {
    if (!isObj(r)) continue;
    const id = str(r.id);
    if (!id) continue;
    out.push({ id, status: str(r.status), sha: str(r.sha), createdAt: str(r.createdAt) });
  }
  return out;
}

export function normalizeSiteReviewStatus(raw: unknown): SiteReviewStatus {
  const r = isObj(raw) ? raw : {};
  const dev = isObj(r.dev) ? r.dev : {};
  const prod = isObj(r.prod) ? r.prod : {};
  const live = isObj(r.live) ? r.live : {};
  const cand = isObj(r.candidate) ? r.candidate : {};
  const prodManifest = normalizeSiteManifest(prod.manifest);
  return {
    dev: {
      status:
        dev.status === 'built' || dev.status === 'failed' || dev.status === 'none'
          ? dev.status
          : null,
      url: httpsUrl(dev.url),
      manifest: normalizeSiteManifest(dev.manifest),
      sourceJson: normSource(dev.sourceJson),
    },
    prod: {
      url: httpsUrl(prod.url),
      manifest: prodManifest,
      release: normRelease(prod.release) ?? prodManifest?.release ?? null,
      verify: normalizeSiteVerify(prod.verify ?? r.verify),
    },
    pending: normRequest(r.pending),
    activePublish: normRequest(r.activePublish),
    waiting: normWaiting(r.waiting),
    staleWaiting: normWaiting(r.staleWaiting),
    live: { sha: str(live.sha), tag: str(live.tag) },
    candidate: {
      sha: str(cand.sha),
      ref: str(cand.ref),
      onMain: typeof cand.onMain === 'boolean' ? cand.onMain : null,
      aheadBy: num(cand.aheadBy),
      behindBy: num(cand.behindBy),
      changedRoutes: normalizeSiteChangedRoutes(cand.changedRoutes),
      changedRoutesKnown: Array.isArray(cand.changedRoutes),
      prs: prs(cand.prs),
    },
    publishers: (Array.isArray(r.publishers) ? r.publishers : [])
      .map((p) => (typeof p === 'string' ? p : isObj(p) ? p.identity : null))
      .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      .map((p) => p.trim().toLowerCase()),
    frozen: r.frozen === true,
    dailyRemaining: num(r.dailyRemaining),
    stale: r.stale === true,
    warnings: (Array.isArray(r.warnings) ? r.warnings : []).filter(
      (w): w is string => typeof w === 'string' && w.trim() !== '',
    ),
    approveLinks: (() => {
      if (!isObj(r.approveLinks)) return null;
      const publish = httpsUrl(r.approveLinks.publish);
      const rollback = httpsUrl(r.approveLinks.rollback);
      return publish && rollback ? { publish, rollback } : null;
    })(),
  };
}

function normStates(v: Obj): SiteInventoryState[] {
  const raw = Array.isArray(v.states) ? v.states : v.state !== undefined ? [v.state] : [];
  return raw.filter(
    (s): s is SiteInventoryState =>
      typeof s === 'string' && (SITE_INVENTORY_STATES as string[]).includes(s),
  );
}
export function normalizeSiteInventoryRow(
  v: unknown,
  collectionHint?: string,
): SiteInventoryRow | null {
  if (!isObj(v)) return null;
  const path = str(v.path) ?? str(v.sourcePath);
  if (!path) return null;
  const groups = Array.isArray(v.groups)
    ? v.groups.filter((g): g is string => typeof g === 'string')
    : str(v.group)
      ? [v.group as string]
      : [];
  const rowPrs = prs(v.pendingPrs ?? v.prs);
  const pr = normalizeSitePr(v.pr) ?? rowPrs[0] ?? null;
  return {
    collection: str(v.collection) ?? collectionHint ?? 'pages',
    groups,
    route: str(v.route),
    title: str(v.title),
    titleSource: str(v.titleSource),
    type: str(v.type),
    path,
    author: str(v.author) ?? pr?.author ?? null,
    pr,
    states: normStates(v),
    pubDate: str(v.pubDate) ?? str(v.issueDate),
    building: v.building === true,
    prs: rowPrs.length ? rowPrs : pr ? [pr] : [],
  };
}
export function normalizeSiteReviewInventory(raw: unknown): SiteReviewInventory {
  const rows: SiteInventoryRow[] = [];
  const seenCollections = new Set<string>();
  if (isObj(raw) && isObj(raw.collections)) {
    // {collections: {blog: [rows], pages: [rows]}}
    for (const [name, list] of Object.entries(raw.collections)) {
      seenCollections.add(name);
      for (const r of Array.isArray(list) ? list : listOf(list, ['rows', 'items'])) {
        const row = normalizeSiteInventoryRow(r, name);
        if (row) rows.push(row);
      }
    }
  }
  for (const r of listOf(raw, ['rows', 'items'])) {
    const row = normalizeSiteInventoryRow(r);
    if (row) rows.push(row);
  }
  for (const r of rows) seenCollections.add(r.collection);
  if (isObj(raw) && Array.isArray(raw.collections))
    for (const c of raw.collections) if (typeof c === 'string') seenCollections.add(c);
  return { rows, collections: [...seenCollections] };
}

function normEnv(v: unknown): SiteHistoryEntry['env'] {
  return v === 'dev' || v === 'prod' ? v : v === 'production' ? 'prod' : 'unknown';
}
export function normalizeSiteHistoryEntry(v: unknown, i = 0): SiteHistoryEntry | null {
  if (!isObj(v)) return null;
  const data = isObj(v.data) ? v.data : {};
  const pick = (k: string) => v[k] ?? data[k];
  const event = str(v.event) ?? 'unknown';
  const env = normEnv(
    v.env ??
      v.target ??
      data.env ??
      (event === 'site.published' ? 'prod' : event === 'site.dev-built' ? 'dev' : undefined),
  );
  const approverRaw = pick('approver');
  const approver = isObj(approverRaw)
    ? { identity: str(approverRaw.identity), channel: str(approverRaw.channel) }
    : typeof approverRaw === 'string'
      ? { identity: approverRaw, channel: null }
      : null;
  const pr = normalizeSitePr(pick('pr'));
  const source = isObj(pick('source')) ? (pick('source') as Obj) : null;
  const builtAt = str(pick('builtAt'));
  // A dev build's clock is the manifest builtAt. A row written when someone opened site-review still shows the build.
  const at = event === 'site.dev-built' && builtAt ? builtAt : (str(v.at) ?? str(v.ts) ?? builtAt);
  const sha = str(pick('sha')) ?? (source ? str(source.sha) : null);
  const served = v.served ?? v.currentlyServed;
  return {
    id: str(v.id) ?? `${event}:${at ?? ''}:${sha ?? ''}:${i}`,
    at,
    env,
    event,
    sha,
    tag: str(pick('tag')),
    sourceHash: str(pick('sourceHash')),
    requestId:
      str(pick('requestId')) ??
      (event === 'site.published' || event.startsWith('request.') ? str(v.subject) : null),
    prs: [...prs(pick('prs')), ...(pr ? [pr] : [])],
    approver,
    status: str(pick('status')),
    note: str(pick('note')),
    // sitereview.js emits `routes` (route strings); `changedRoutes` stays a fallback.
    changedRoutes: normalizeSiteChangedRoutes(pick('routes') ?? pick('changedRoutes')),
    build: normBuild(pick('build')),
    verify: normalizeSiteVerify(pick('verify')),
    ref: str(pick('ref')) ?? (source ? str(source.ref) : null),
    publishedAt: str(pick('publishedAt')) ?? (source ? str(source.publishedAt) : null),
    served: typeof served === 'boolean' ? served : null,
  };
}
export function normalizeSiteReviewHistory(raw: unknown): SiteReviewHistory {
  return {
    entries: listOf(raw, ['entries', 'history', 'items', 'events'])
      .map((e, i) => normalizeSiteHistoryEntry(e, i))
      .filter((e): e is SiteHistoryEntry => e !== null),
  };
}
export function normalizeSiteReviewCompare(raw: unknown): SiteReviewCompare {
  const r = isObj(raw) ? raw : {};
  return {
    a: str(r.a),
    b: str(r.b),
    changedRoutes: normalizeSiteChangedRoutes(Array.isArray(raw) ? raw : r.changedRoutes),
  };
}

// ---------------------------------------------------------------------------
// Publisher approval through Pulse (plan 2.3, WR05).
// POST /api/tenants/:slug/requests/:id/publisher-confirmation
//   -> {confirmationId, nonce, expiresAt, summary: {host, sha, builtAt, changedRoutes}}
// POST …/publisher-approve {confirmationId, idToken}
// POST …/publisher-reject  {confirmationId, idToken, note}
// POST /api/tenants/:slug/requests {kind: "site-publish", payload: {sha, channel: "pulse", …}}
// ---------------------------------------------------------------------------

export interface PublisherConfirmationSummary {
  host: string | null;
  sha: string | null;
  builtAt: string | null;
  changedRoutes: SiteChangedRoute[];
}

export interface PublisherConfirmation {
  confirmationId: string;
  /** Bound into the step-up ID token; server-side only, never sent to the browser. */
  nonce: string;
  expiresAt: string | null;
  summary: PublisherConfirmationSummary;
}

export function normalizePublisherConfirmation(raw: unknown): PublisherConfirmation | null {
  if (!isObj(raw)) return null;
  const confirmationId = str(raw.confirmationId);
  const nonce = str(raw.nonce);
  if (!confirmationId || !nonce) return null;
  const s = isObj(raw.summary) ? raw.summary : {};
  return {
    confirmationId,
    nonce,
    expiresAt: str(raw.expiresAt),
    summary: {
      host: str(s.host),
      sha: str(s.sha),
      builtAt: str(s.builtAt),
      changedRoutes: normalizeSiteChangedRoutes(s.changedRoutes),
    },
  };
}

/** site-publish request payload Pulse files (channel pulse: the Control API skips the Teams check, WR05). */
export interface SitePublishPayload {
  sha: string;
  channel: 'pulse';
  hostnames?: string[];
  requestedBy?: string;
  via?: 'pulse';
}

/** Release application recorded on an applied site-publish (requests.js applyViaReleaseTag). */
export interface SitePublishApplication {
  mode?: string;
  repo?: string;
  tag?: string;
  sha?: string;
  ref?: string;
  openedAt?: string;
}

// ---- Microsoft Teams app package (docs/plan/pulse-teams-package-plan.md 2.2, TP02/TP04) ----

/** Why the hub cannot build a Teams package for this tenant. */
export type TeamsPackageNotConfiguredReason = 'no_fleet_file' | 'no_app_id' | 'teams_disabled';
export const TEAMS_PACKAGE_REASONS: readonly TeamsPackageNotConfiguredReason[] = [
  'no_fleet_file',
  'no_app_id',
  'teams_disabled',
];

export type TeamsPackageMeta =
  | { configured: false; reason: TeamsPackageNotConfiguredReason | null }
  | {
      configured: true;
      version: string;
      filename: string;
      /** Fleet commit the package was built from (40 hex). */
      sourceSha: string;
      sha256: string;
      size: number | null;
      appName: string;
      appId: string | null;
      /** False when the package exists but the gateway channel is not enabled (#1229). */
      channelReady?: boolean;
      channelNotice?: string;
    };

/** Full answer (no `meta=1`): configured packages carry the zip as base64. */
export type TeamsPackage = TeamsPackageMeta & { zipBase64?: string };

const SAFE_ZIP_NAME = /^[A-Za-z0-9._-]{1,120}\.zip$/;

/** Validate the Control API answer; throws on a configured answer that lacks the fields Pulse needs. */
export function normalizeTeamsPackage(raw: unknown, path: string, withZip: boolean): TeamsPackage {
  const r = isObj(raw) ? raw : {};
  if (r.configured !== true) {
    const reason = TEAMS_PACKAGE_REASONS.includes(r.reason as TeamsPackageNotConfiguredReason)
      ? (r.reason as TeamsPackageNotConfiguredReason)
      : null;
    return { configured: false, reason };
  }
  const version = str(r.version);
  const sourceSha = str(r.sourceSha);
  const sha256 = str(r.sha256);
  if (!version || !/^\d+\.\d+\.\d+$/.test(version))
    throw new ControlApiError(502, 'Teams package answer has no valid version', path);
  if (!sourceSha || !/^[0-9a-f]{7,40}$/i.test(sourceSha))
    throw new ControlApiError(502, 'Teams package answer has no fleet commit', path);
  if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256))
    throw new ControlApiError(502, 'Teams package answer has no sha256', path);
  const filename = str(r.filename);
  const out: TeamsPackage = {
    configured: true,
    version,
    filename: filename && SAFE_ZIP_NAME.test(filename) ? filename : `teams-app-${version}.zip`,
    sourceSha: sourceSha.toLowerCase(),
    sha256: sha256.toLowerCase(),
    size: num(r.size),
    appName: str(r.appName)?.trim() || 'your assistant',
    appId: str(r.appId),
    ...(r.channelReady === true || r.channelReady === false
      ? { channelReady: r.channelReady === true }
      : {}),
    ...(typeof r.channelNotice === 'string' && r.channelNotice.trim()
      ? { channelNotice: r.channelNotice.trim().slice(0, 400) }
      : {}),
  };
  if (withZip) {
    const zip = str(r.zipBase64);
    if (!zip) throw new ControlApiError(502, 'Teams package answer has no zip', path);
    out.zipBase64 = zip;
  }
  return out;
}
