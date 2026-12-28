// Site-review read model (docs/plan/pulse-website-review-plan.md 2.2, WR04): what a tenant's website looks like
// on dev and prod, what is waiting to be published, and what happened before. Read-only; the only write is the
// idempotent `site.dev-built` audit row the first time a dev build (sourceHash) is observed.
//
// Sources:
//   tenant docs bucket (SITE_BUCKET_TEMPLATE: an object-URL prefix template or a bare GCS bucket, default the audit
//   template with -docs), object read on website/** through cloud/objects:
//     website/dev/.manifest.json, website/prod/.manifest.json      builder output (build.js; WR02 adds source,
//                                                                   checks, nextScheduledAt; tolerated absent)
//     website/src/main/.source.json                                 content CI snapshot of main {sha, ref, publishedAt}
//     website/release.json, website/src/release/<tag>/.source.json  prod release marker and its snapshot
//   tenant content repository (RUNNER_TENANT_REPOS) through the GitHub App: compare, tree, front matter, PRs.
//   audit stream: site.published, site.dev-built, request.* rows of site-publish requests.
//
// When the manifest has no `source` the build's commit is inferred from the matching .source.json and labelled
// `inferred: true`. Status is cached 30 s per tenant, inventory 60 s per tenant and groups query.
// `site.dev-built` is also recorded on a timer (watchDevBuilds) so the row exists without anyone opening
// site-review. The row's time is the manifest builtAt (when dev was built, and within one refresh of when it
// is live), not the time the row was noticed. History reports that same clock, plus source.publishedAt and ref.

import { objectValue } from './cloud/index.js';
import { fillObjectUrl, joinObjectUrl } from './cloud/objects/url.js';
import { globToRegExp } from './globs.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';

export const SITE_OBJECTS = Object.freeze({
  devManifest: 'website/dev/.manifest.json',
  prodManifest: 'website/prod/.manifest.json',
  mainSource: 'website/src/main/.source.json',
  releaseMarker: 'website/release.json',
  releaseSource: (tag) => `website/src/release/${tag}/.source.json`,
});

export const INVENTORY_STATES = Object.freeze([
  'live',
  'dev',
  'pending-pr',
  'draft',
  'scheduled',
  'build-failed',
]);
const SHA_RE = /^[0-9a-f]{7,40}$/;
const TAG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GROUP_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const KIND_ORDER = { blog: 0, newsletter: 1, page: 2, asset: 3, other: 4 };
const CONTENT_RE = /^site\/(blog|newsletter)\/([^/]+)\.(mdx|md)$/;
const PAGE_RE = /^site\/pages\/(.+)\.(astro|mdx|md)$/;
const MAX_PR_FILE_LOOKUPS = 20;
const MAX_FRONT_MATTER_READS = 300;
/** An expired cache entry is still served for this many TTLs while it refreshes in the background. */
const STALE_FACTOR = 10;
/** Parallel GitHub reads per inventory computation (front matter, PR files). */
const READ_CONCURRENCY = 8;

/** Promise.all with at most `limit` running; results in input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const HISTORY_ROUTE_COMPARES = 20;
const VERIFY_TIMEOUT_MS = 10_000;
/** How long after a prod build's builtAt a served-sha mismatch is `pending`, not `fail` (refresh poll is 60 s). */
export const VERIFY_SETTLE_MS = 180_000;
const VERIFY_MAX_BYTES = 256 * 1024;

/** Route of one content-repo path by the kit conventions; null outside site/. */
export function routeForPath(path) {
  const p = String(path || '');
  if (!p.startsWith('site/')) return null;
  let m = CONTENT_RE.exec(p);
  if (m) return { route: `/${m[1]}/${m[2]}/`, kind: m[1] };
  m = PAGE_RE.exec(p);
  if (m) {
    const r = m[1].replace(/(^|\/)index$/, '').replace(/^home$/, '');
    return { route: r ? `/${r}/` : '/', kind: 'page' };
  }
  if (p.startsWith('site/media/') && p.length > 'site/media/'.length)
    return { route: `/${p.slice('site/'.length)}`, kind: 'asset' };
  return { route: null, kind: 'other' };
}

/** Compare/PR files -> [{path, route, kind, status}] for site/** only (a rename also removes its old route). */
export function routesForFiles(files) {
  const out = [];
  for (const f of files || []) {
    const filename = typeof f === 'string' ? f : f?.filename;
    const status = typeof f === 'string' ? 'modified' : String(f?.status || 'modified');
    const r = routeForPath(filename);
    if (r) out.push({ path: filename, route: r.route, kind: r.kind, status });
    const prev = typeof f === 'object' ? f?.previousFilename : null;
    if (prev && prev !== filename) {
      const pr = routeForPath(prev);
      if (pr) out.push({ path: prev, route: pr.route, kind: pr.kind, status: 'removed' });
    }
  }
  return out.sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      String(a.route ?? '~').localeCompare(String(b.route ?? '~')) ||
      a.path.localeCompare(b.path),
  );
}

/** Top-level `key: value` scalars of a Markdown front matter block (quotes stripped, booleans typed). */
export function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*?)\s*$/.exec(line);
    if (!kv) continue;
    let v = kv[2];
    if (
      (v.startsWith('"') && v.endsWith('"') && v.length > 1) ||
      (v.startsWith("'") && v.endsWith("'") && v.length > 1)
    )
      v = v.slice(1, -1);
    else if (v === 'true') v = true;
    else if (v === 'false') v = false;
    out[kv[1]] = v;
  }
  return out;
}

/**
 * Title guess for an `.astro` page (no front matter title): the first <h1> text, else a `title=` prop
 * (`title="x"`, `title='x'`, `title={"x"}`). Expressions are not evaluated; null when nothing literal is found.
 */
export function astroTitle(text) {
  const t = String(text || '');
  const clean = (v) =>
    v
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(t);
  if (h1 && !/[{}]/.test(h1[1])) {
    const v = clean(h1[1]);
    if (v) return v.slice(0, 200);
  }
  const prop = /\btitle=(?:"([^"]+)"|'([^']+)'|\{\s*(?:"([^"]+)"|'([^']+)'|`([^`$]+)`)\s*\})/.exec(
    t,
  );
  const v = prop ? clean(prop.slice(1).find((x) => x !== undefined) || '') : '';
  return v ? v.slice(0, 200) : null;
}

/** `?groups=learn:site/pages/learn/**,legal:site/pages/legal/*` -> [{id, glob}]; 400 on a bad entry. */
export function parseGroups(raw) {
  const out = [];
  for (const part of String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const i = part.indexOf(':');
    const id = i > 0 ? part.slice(0, i).trim() : '';
    const glob = i > 0 ? part.slice(i + 1).trim() : '';
    if (!GROUP_ID_RE.test(id)) throw new HttpError(400, `groups: bad group id in "${part}"`);
    if (!glob.startsWith('site/') || glob.length > 200)
      throw new HttpError(400, `groups: glob for ${id} must start with site/`);
    out.push({ id, glob });
  }
  if (out.length > 20) throw new HttpError(400, 'groups: at most 20 groups');
  return out;
}

function sameSha(a, b) {
  if (!a || !b) return false;
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

/** Waiting-queue summary of one open site-publish row for the status answer. */
function waitingSummary(r) {
  return {
    id: r.id,
    status: r.status || null,
    sha: typeof r.payload?.sha === 'string' ? r.payload.sha : null,
    createdAt: r.createdAt || null,
  };
}

function parsed(v) {
  if (v == null) return null;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return typeof v === 'object' ? v : null;
}

function normSource(s) {
  if (!s || typeof s !== 'object' || !SHA_RE.test(String(s.sha || ''))) return null;
  return {
    sha: String(s.sha),
    ref: s.ref ? String(s.ref) : null,
    publishedAt: s.publishedAt ? String(s.publishedAt) : null,
  };
}

function normRelease(r) {
  if (!r || typeof r !== 'object' || !TAG_RE.test(String(r.tag || ''))) return null;
  return {
    tag: String(r.tag),
    sha: r.sha ? String(r.sha) : null,
    publishedAt: r.publishedAt ? String(r.publishedAt) : null,
  };
}

/** Bounds of the failed build tail the read model returns (the builder writes at most the same). */
const FAILED_TAIL_LINES = 40;
const FAILED_TAIL_CHARS = 4000;

/**
 * The builder's `failed` record (site-builder failureRecord): the last build attempt failed and the site still serves
 * the previous build. Re-bounded and re-redacted here because the spoke agent and Pulse read it. A record from a
 * builder before failureRecord (no status, sha or errorTail) still reads as failed.
 */
export function normFailed(f) {
  if (!f || typeof f !== 'object') return null;
  const clean = (v) => redactSecrets(String(v)).text;
  let tail = (Array.isArray(f.errorTail) ? f.errorTail : [])
    .map((l) => clean(l).slice(0, 500))
    .slice(-FAILED_TAIL_LINES);
  while (tail.length > 1 && tail.join('\n').length > FAILED_TAIL_CHARS) tail = tail.slice(1);
  return {
    status: 'failed',
    at: f.at ? String(f.at) : null,
    sourceHash: f.sourceHash ? String(f.sourceHash) : null,
    sha: typeof f.sha === 'string' && f.sha ? f.sha : null,
    ref: typeof f.ref === 'string' && f.ref ? f.ref : null,
    reason: clean(f.reason || 'build failed').slice(0, 1500),
    errorTail: tail,
  };
}

/** Manifest as the read model reports it; `source` falls back to the snapshot .source.json (inferred). */
function normManifest(m, snapshot) {
  if (!m) return null;
  const own = normSource(m.source);
  const fallback = own ? null : normSource(snapshot);
  return {
    builtAt: m.builtAt ? String(m.builtAt) : null,
    sourceHash: m.sourceHash ? String(m.sourceHash) : null,
    target: m.target || null,
    placeholder: m.placeholder === true,
    source: own ? { ...own, inferred: false } : fallback ? { ...fallback, inferred: true } : null,
    checks: m.checks && typeof m.checks === 'object' ? m.checks : null,
    nextScheduledAt: m.nextScheduledAt ? String(m.nextScheduledAt) : null,
    failed: normFailed(m.failed),
  };
}

/** `failed` when the last dev build attempt failed (the site serves the previous build), `built`, or `none`. */
function buildStatus(manifest) {
  if (!manifest) return 'none';
  return manifest.failed ? 'failed' : 'built';
}

/** Counts for the audit row; the full checks stay in the manifest. */
export function summarizeChecks(checks) {
  if (!checks || typeof checks !== 'object') return null;
  const n = (x) => (Array.isArray(x) ? x.length : 0);
  return {
    internalLinksBroken: n(checks.internalLinks?.broken),
    assetsMissing: n(checks.assets?.missing),
    noindexRoutes: n(checks.robots?.noindexRoutes),
    canonicalMismatches: n(checks.canonical?.mismatches),
    ranAt: checks.ranAt || null,
  };
}

/** PR numbers named by squash / merge commit messages: "Title (#12)" or "Merge pull request #12 from ...". */
export function prsFromCommits(commits) {
  const out = [];
  const seen = new Set();
  for (const c of commits || []) {
    const first = String(c.message || '').split('\n')[0];
    const m = /\(#(\d+)\)\s*$/.exec(first) || /^Merge pull request #(\d+)\b/.exec(first);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ number: Number(m[1]), title: first.replace(/\s*\(#\d+\)\s*$/, ''), sha: c.sha });
  }
  return out;
}

function toIso(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(ts);
}

const APPROVE_LINK_PLACEHOLDER = /\{[^{}]+\}/;

/**
 * Pulse URLs a spoke copies from site-review. `{slug}` is filled; the result must be https, with no userinfo
 * and no placeholder left. Empty, http, or a leftover `{...}` yields null so the agent does not invent a host.
 * The URLs carry intent only: no token, nonce, or confirmation.
 */
export function approveLinksFor(template, slug) {
  const raw = String(template || '').trim();
  if (!raw || !slug) return null;
  const origin = raw.replaceAll('{slug}', String(slug)).replace(/\/+$/, '');
  if (!origin || APPROVE_LINK_PLACEHOLDER.test(origin)) return null;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    return null;
  return {
    publish: `${origin}/website/publish/link?intent=publish`,
    rollback: `${origin}/website/publish/link?intent=rollback`,
  };
}

/** A manifest clock more than an hour ahead of the hub is not used as the event time. */
const DEV_BUILD_FUTURE_SKEW_MS = 60 * 60_000;

/**
 * The time a dev build happened. History and the audit row use this, so a late site-review read does not
 * move the clock. Unparseable or far-future values fall back to `now`.
 */
export function devBuildEventTime(builtAt, now = Date.now()) {
  const t = Date.parse(String(builtAt ?? ''));
  if (!Number.isFinite(t) || t > now + DEV_BUILD_FUTURE_SKEW_MS) return new Date(now);
  return new Date(t);
}

export class SiteReview {
  constructor({
    objects,
    github = null,
    audit,
    requests = null,
    siteRepos = {},
    sitePublish = {},
    bucketTemplate = '',
    pulseUrlTemplate = '',
    now = Date.now,
    statusTtlMs = 30_000,
    inventoryTtlMs = 60_000,
    buildGraceMinutes = 30,
    fetch: fetchImpl = globalThis.fetch,
    verifyTimeoutMs = VERIFY_TIMEOUT_MS,
    verifySettleMs = VERIFY_SETTLE_MS,
  }) {
    this.fetch = fetchImpl;
    this.verifyTimeoutMs = verifyTimeoutMs;
    this.verifySettleMs = verifySettleMs;
    this.objects = objects;
    this.github = github;
    this.audit = audit;
    this.requests = requests;
    this.siteRepos = siteRepos || {};
    this.sitePublish = sitePublish || {};
    this.bucketTemplate = bucketTemplate;
    this.pulseUrlTemplate = String(pulseUrlTemplate || '');
    this.now = now;
    this.statusTtlMs = statusTtlMs;
    this.inventoryTtlMs = inventoryTtlMs;
    // Stale-while-revalidate (cached): refreshes in flight, keyed like the cache maps, and every pending promise.
    this.refreshing = new Map();
    this.inflight = new Set();
    this.buildGraceMs = buildGraceMinutes * 60_000;
    this.statusCache = new Map();
    this.inventoryCache = new Map();
    this.compareCache = new Map(); // immutable sha pairs
    this.frontMatterCache = new Map(); // blob sha -> front matter
    this.devBuiltSeen = new Set();
    this.devBuiltInflight = new Map();
  }

  get enabled() {
    return Boolean(this.objects?.get && this.bucketTemplate);
  }

  bucket(slug) {
    return fillObjectUrl(this.bucketTemplate, { slug });
  }

  requireEnabled() {
    if (!this.enabled)
      throw new HttpError(
        503,
        'site review is not configured (object storage and SITE_BUCKET_TEMPLATE)',
      );
  }

  /**
   * Read-through cache. With `swr` (inventory, 9 s cold on brightwire) an expired entry up to STALE_FACTOR TTLs old is
   * returned at once while one refresh runs in the background; anything older, or any expired entry without `swr`
   * (status, which must show a new build or decision on the next view), is recomputed inline.
   */
  async cached(map, key, ttl, fn, { swr = false } = {}) {
    const hit = map.get(key);
    const age = hit ? this.now() - hit.at : Infinity;
    if (hit && age < ttl) return hit.value;
    const refreshKey = `${ttl}|${key}`;
    const refresh = () => {
      if (this.refreshing.has(refreshKey)) return this.refreshing.get(refreshKey);
      const p = Promise.resolve()
        .then(fn)
        .then((value) => {
          map.set(key, { at: this.now(), value });
          if (map.size > 500) map.delete(map.keys().next().value);
          return value;
        })
        .finally(() => {
          this.refreshing.delete(refreshKey);
          this.inflight.delete(p);
        });
      this.refreshing.set(refreshKey, p);
      this.inflight.add(p);
      return p;
    };
    if (swr && hit && age < ttl * STALE_FACTOR) {
      refresh().catch((err) =>
        log.warn('site-review: background refresh failed', { key, error: err.message }),
      );
      return hit.value;
    }
    return refresh();
  }

  /** Tests and shutdown: wait for every background refresh. */
  async settle() {
    await Promise.allSettled([...this.inflight]);
  }

  async readJson(slug, name) {
    return parsed(objectValue(await this.objects.get(joinObjectUrl(this.bucket(slug), name))));
  }

  /** Dev and prod build facts straight from the bucket (uncached). */
  async builds(slug) {
    this.requireEnabled();
    const [devM, mainSrc, prodM, marker] = await Promise.all([
      this.readJson(slug, SITE_OBJECTS.devManifest),
      this.readJson(slug, SITE_OBJECTS.mainSource),
      this.readJson(slug, SITE_OBJECTS.prodManifest),
      this.readJson(slug, SITE_OBJECTS.releaseMarker),
    ]);
    const release = prodM?.placeholder ? null : normRelease(prodM?.release) || normRelease(marker);
    const prodSnapshot =
      prodM && !normSource(prodM.source) && release
        ? await this.readJson(slug, SITE_OBJECTS.releaseSource(release.tag))
        : null;
    const devManifest = normManifest(devM, mainSrc);
    const dev = {
      url: devM?.url || null,
      status: buildStatus(devManifest),
      manifest: devManifest,
      sourceJson: normSource(mainSrc),
    };
    const prod = { url: prodM?.url || null, manifest: normManifest(prodM, prodSnapshot), release };
    return { dev, prod };
  }

  /** Tenants whose dev manifest this hub can see: a content repo or a site-publish config. */
  siteTenants() {
    return [
      ...new Set([...Object.keys(this.siteRepos || {}), ...Object.keys(this.sitePublish || {})]),
    ].sort();
  }

  /** The current dev manifest, uncached, or null. Does not call GitHub. */
  async devManifest(slug) {
    this.requireEnabled();
    const [devM, mainSrc] = await Promise.all([
      this.readJson(slug, SITE_OBJECTS.devManifest),
      this.readJson(slug, SITE_OBJECTS.mainSource),
    ]);
    const m = normManifest(devM, mainSrc);
    if (!m || m.placeholder) return null;
    return m;
  }

  /**
   * Record site.dev-built for every site tenant from the bucket, without a site-review read.
   * Idempotent on sourceHash. One tenant's failure does not stop the others.
   */
  async watchDevBuilds() {
    if (!this.enabled || !this.audit) return { slugs: 0, recorded: 0 };
    const slugs = this.siteTenants();
    let recorded = 0;
    for (const slug of slugs) {
      const before = this.devBuiltSeen.size;
      try {
        const m = await this.devManifest(slug);
        if (m) await this.recordDevBuild(slug, m);
        if (this.devBuiltSeen.size > before) recorded += 1;
      } catch (err) {
        log.warn('site dev watch failed', { slug, error: err.message });
      }
    }
    return { slugs: slugs.length, recorded };
  }

  /**
   * Dev build identity for the Pulse publisher confirmation (WR05 `siteDevBuild` hook): read fresh, never cached.
   * {source: {sha, ref, publishedAt, inferred}, sourceHash, builtAt, changedRoutes} or null when there is no dev
   * build. `changedRoutes` (route strings) are the status candidate's, only when the candidate is this build's sha.
   */
  async devBuild(slug) {
    const m = await this.devManifest(slug);
    if (!m) return null;
    let changedRoutes = [];
    try {
      const st = await this.status(slug);
      if (
        m.source?.sha &&
        sameSha(st.candidate?.sha, m.source.sha) &&
        Array.isArray(st.candidate.changedRoutes)
      ) {
        changedRoutes = [
          ...new Set(st.candidate.changedRoutes.map((r) => r.route).filter(Boolean)),
        ];
      }
    } catch (err) {
      log.warn('site devBuild: candidate routes unavailable', { slug, error: err.message });
    }
    return { source: m.source, sourceHash: m.sourceHash, builtAt: m.builtAt, changedRoutes };
  }

  /**
   * PRD F8 / section 8: a release is live only once the PUBLIC endpoint serves it. Fetches `${prod.url}/.manifest.json`
   * (https, no credentials, 10 s) and `${prod.url}/`. {result: pass|fail|unknown, at, detail, servedSha}.
   */
  async prodVerify(prod) {
    const at = new Date(this.now()).toISOString();
    const expected = prod.manifest?.source?.sha || prod.release?.sha || null;
    if (!expected || prod.manifest?.placeholder)
      return { result: 'unknown', at, detail: 'no production release', servedSha: null };
    const fail = (detail, servedSha = null) => ({
      result: 'fail',
      at,
      detail: String(detail).slice(0, 300),
      servedSha,
    });
    let base;
    try {
      const u = new URL(String(prod.url || ''));
      if (u.protocol !== 'https:') return fail(`production URL is not https (${u.protocol})`);
      base = u.toString().replace(/\/+$/, '');
    } catch {
      return { result: 'unknown', at, detail: 'production URL unknown', servedSha: null };
    }
    if (typeof this.fetch !== 'function')
      return { result: 'unknown', at, detail: 'no fetch available', servedSha: null };
    const get = async (url, accept) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.verifyTimeoutMs);
      try {
        const res = await this.fetch(url, {
          method: 'GET',
          credentials: 'omit',
          redirect: 'manual',
          cache: 'no-store',
          headers: { accept },
          signal: ctrl.signal,
        });
        const body =
          accept === 'application/json'
            ? (await res.text()).slice(0, VERIFY_MAX_BYTES)
            : // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
              (res.body?.cancel?.().catch(() => {}), '');
        return { status: res.status, body };
      } finally {
        clearTimeout(timer);
      }
    };
    let served;
    try {
      const r = await get(`${base}/.manifest.json`, 'application/json');
      if (r.status !== 200) return fail(`${base}/.manifest.json answered HTTP ${r.status}`);
      try {
        served = JSON.parse(r.body);
      } catch {
        return fail(`${base}/.manifest.json is not JSON`);
      }
    } catch (err) {
      return fail(
        `${base}/.manifest.json unreachable: ${err.name === 'AbortError' ? 'timeout' : err.message}`,
      );
    }
    const servedSha = normSource(served?.source)?.sha || normRelease(served?.release)?.sha || null;
    if (!servedSha || !sameSha(servedSha, expected)) {
      // The site-prod refresh sidecar polls the bucket manifest every 60 s, so the public endpoint lags a fresh
      // build by up to a minute or two. Within VERIFY_SETTLE_MS of the bucket manifest's builtAt, report `pending`
      // (Pulse and site_review keep polling) instead of a false `fail`.
      const builtAt = Date.parse(prod.manifest?.builtAt || '');
      if (Number.isFinite(builtAt) && this.now() - builtAt < this.verifySettleMs) {
        return {
          result: 'pending',
          at,
          detail: `production still serves ${servedSha ? servedSha.slice(0, 8) : 'no source sha'}; waiting for the refresh to pick up ${expected.slice(0, 8)} (built ${prod.manifest.builtAt})`,
          servedSha,
        };
      }
      return fail(
        `production serves ${servedSha ? servedSha.slice(0, 8) : 'no source sha'}, expected ${expected.slice(0, 8)}`,
        servedSha,
      );
    }
    try {
      const r = await get(`${base}/`, 'text/html');
      if (r.status < 200 || r.status >= 400)
        return fail(`${base}/ answered HTTP ${r.status}`, servedSha);
    } catch (err) {
      return fail(
        `${base}/ unreachable: ${err.name === 'AbortError' ? 'timeout' : err.message}`,
        servedSha,
      );
    }
    return { result: 'pass', at, detail: null, servedSha };
  }

  async compareRaw(repo, base, head) {
    const key = `${repo}|${base}...${head}`;
    if (this.compareCache.has(key)) return this.compareCache.get(key);
    const c = await this.github.compareCommits(repo, base, head);
    // Only full-sha pairs are immutable; a branch name as head is not cached here.
    if (c && SHA_RE.test(base) && SHA_RE.test(head) && base.length === 40 && head.length === 40) {
      this.compareCache.set(key, c);
      if (this.compareCache.size > 500)
        this.compareCache.delete(this.compareCache.keys().next().value);
    }
    return c;
  }

  /** Merged PRs in the compare range that touch site/**: [{number, title, author, mergedAt, url, mergeCommit, routes}]. */
  async rangePrs(repo, cmp, fallbackSince) {
    const commitShas = new Set(cmp.commits.map((c) => c.sha));
    if (!commitShas.size) return [];
    const dates = cmp.commits.map((c) => Date.parse(c.date)).filter(Number.isFinite);
    const sinceMs = dates.length
      ? Math.min(...dates) - 3600_000
      : Date.parse(fallbackSince || '') || this.now() - 30 * 86400_000;
    const merged = await this.github.listMergedPullRequests(repo, {
      since: new Date(sinceMs).toISOString(),
      until: new Date(this.now() + 60_000).toISOString(),
    });
    // A PR is in the range by its merge commit, or by its head when dev was built from the branch tip (a preview
    // branch publishes dev from its own head, whose merge commit lands on main outside live...dev).
    const inRange = merged
      .filter(
        (p) =>
          (p.mergeCommit && commitShas.has(p.mergeCommit)) ||
          (p.headSha && commitShas.has(p.headSha)),
      )
      .slice(0, MAX_PR_FILE_LOOKUPS);
    const files = await mapLimit(inRange, READ_CONCURRENCY, (p) =>
      this.github.pullRequestFiles(repo, p.number),
    );
    const out = [];
    inRange.forEach((p, i) => {
      const routes = routesForFiles(files[i]);
      if (!routes.length) return;
      out.push({
        number: p.number,
        title: p.title,
        author: p.author,
        mergedAt: p.mergedAt,
        url: p.url,
        mergeCommit: p.mergeCommit,
        routes: [...new Set(routes.map((r) => r.route).filter(Boolean))],
      });
    });
    return out.sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
  }

  async publishing(slug, devSha = null, liveSha = null) {
    const cfg = this.sitePublish[slug];
    let pending = null;
    let waiting = [];
    let staleWaiting = [];
    let latestReleaseRequest = null;
    let appliedToday = 0;
    if (this.requests) {
      const rows = (await this.requests.list({ slug, limit: 200 })).filter(
        (r) => r.kind === 'site-publish',
      );
      // The request for the commit dev serves wins over an older stuck one (a superseded preview or build); otherwise
      // the newest pending request is shown. A waiting row whose sha already ships in production cannot hold the
      // slot (it would surface the moment an older request closes): it is reported as stale for a human to close.
      const open = rows.filter((r) => ['open', 'needs-human', 'approved'].includes(r.status));
      const stale = liveSha ? open.filter((r) => sameSha(r.payload?.sha, liveSha)) : [];
      const queue = open.filter((r) => !stale.includes(r));
      pending = (devSha && queue.find((r) => sameSha(r.payload?.sha, devSha))) || queue[0] || null;
      waiting = queue.map(waitingSummary);
      staleWaiting = stale.map(waitingSummary);
      const now = this.now();
      const activeCutoff = now - 2 * 3600_000;
      const releaseTime = (r) => {
        const t = Date.parse(r.appliedAt || r.updatedAt || r.createdAt || '');
        return Number.isFinite(t) ? t : NaN;
      };
      const candidates = rows
        .filter((r) => {
          if (r.status === 'approved') return true;
          if (r.status !== 'applied') return false;
          const t = releaseTime(r);
          return Number.isFinite(t) && t >= activeCutoff && t <= now + 60_000;
        })
        .sort((a, b) => (releaseTime(b) || 0) - (releaseTime(a) || 0));
      latestReleaseRequest = candidates[0] || null;
      const since = now - 24 * 3600_000;
      appliedToday = rows.filter(
        (r) => r.status === 'applied' && Date.parse(r.appliedAt) >= since,
      ).length;
    }
    return {
      pending,
      waiting,
      staleWaiting,
      latestReleaseRequest,
      publishers: cfg ? cfg.publishers.map((p) => p.identity) : [],
      frozen: Boolean(cfg?.frozen),
      dailyRemaining: cfg ? Math.max(0, cfg.dailyLimit - appliedToday) : null,
    };
  }

  /** Drop the cached status for a tenant: a site-publish request was created or moved (Requests.onSiteChange, RO02). */
  invalidateStatus(slug) {
    this.statusCache.delete(slug);
  }

  /** GET /api/tenants/:slug/site-review (plan 2.2). */
  async status(slug) {
    return this.cached(this.statusCache, slug, this.statusTtlMs, () => this.computeStatus(slug));
  }

  async computeStatus(slug) {
    const { dev, prod } = await this.builds(slug);
    const warnings = [];
    const failed = dev.manifest?.failed;
    if (failed) {
      const served = dev.manifest.source?.sha
        ? dev.manifest.source.sha.slice(0, 8)
        : 'the previous build';
      warnings.push(
        `the last dev build failed${failed.sha ? ` for ${failed.sha.slice(0, 8)}` : ''}${failed.at ? ` at ${failed.at}` : ''}: ${failed.reason.slice(0, 300)}; the dev site still serves ${served}. Fix the code (dev.manifest.failed.errorTail) and push again; re-pushing the same files fails the same way`,
      );
    }
    const live = {
      sha: prod.manifest?.source?.sha || prod.release?.sha || null,
      tag: prod.release?.tag || null,
    };
    const candidate = {
      sha: dev.manifest?.source?.sha || null,
      ref: dev.manifest?.source?.ref || null,
      onMain: null,
      aheadBy: null,
      behindBy: null,
      changedRoutes: [],
      prs: [],
      firstPublish: !live.sha,
    };
    const main = { sha: null };
    // Files main changed after the dev build's commit (null: unknown). Only site routes there make the build stale.
    let mainDelta = null;
    const repo = this.siteRepos[slug];
    if (!repo || !this.github) {
      warnings.push(
        repo
          ? 'GitHub App not configured'
          : `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`,
      );
      candidate.changedRoutes = null;
      candidate.prs = null;
    } else {
      try {
        main.sha = await this.github.headSha(repo, 'main');
      } catch (err) {
        warnings.push(`main head unknown: ${err.message}`.slice(0, 300));
      }
      // Is the dev build's commit on main? A preview branch (e.g. site-preview/<slug>) may publish dev from a commit that
      // is not; site-publish refuses such a SHA, so Pulse must not offer to publish it. aheadBy/behindBy are user-facing
      // (the dev build against main): aheadBy counts commits in the dev build that are not on main, behindBy the
      // main-only commits. GitHub's compare is base=dev head=main, so its ahead_by is the main-only count.
      if (main.sha && candidate.sha) {
        if (sameSha(main.sha, candidate.sha)) candidate.onMain = true;
        else {
          try {
            const c = await this.compareRaw(repo, candidate.sha, main.sha);
            if (c?.status === 'ahead' || c?.status === 'identical') {
              candidate.onMain = true;
              candidate.aheadBy = 0;
              candidate.behindBy = c.aheadBy || 0;
              mainDelta = Array.isArray(c?.files) ? c.files : null;
            } else if (c?.status === 'behind' || c?.status === 'diverged') {
              candidate.onMain = false;
              candidate.aheadBy = c.behindBy || 0;
              candidate.behindBy = c.aheadBy || 0;
              warnings.push(
                `the dev site serves ${candidate.sha.slice(0, 8)}${candidate.ref ? ` (${candidate.ref})` : ''}, which is not on main; merge it before publishing`,
              );
            }
          } catch (err) {
            log.warn('site-review: onMain compare failed', { slug, error: err.message });
          }
        }
      }
      if (live.sha && candidate.sha && !sameSha(live.sha, candidate.sha)) {
        try {
          const cmp = await this.compareRaw(repo, live.sha, candidate.sha);
          if (!cmp) {
            warnings.push(
              `compare ${live.sha.slice(0, 8)}...${candidate.sha.slice(0, 8)} not found on ${repo}`,
            );
            candidate.changedRoutes = null;
            candidate.prs = null;
          } else {
            candidate.changedRoutes = routesForFiles(cmp.files);
            candidate.prs = await this.rangePrs(repo, cmp, prod.release?.publishedAt);
          }
        } catch (err) {
          warnings.push(`compare failed: ${err.message}`.slice(0, 300));
          candidate.changedRoutes = null;
          candidate.prs = null;
        }
      }
    }
    // "Newer commit on main" only when main moved past the dev commit AND that change touches site routes; a main
    // commit that changes nothing the site builds from (or an unknown compare on a preview) is not stale.
    const stale =
      Boolean(main.sha) &&
      !sameSha(main.sha, candidate.sha) &&
      candidate.onMain !== false &&
      (mainDelta === null || routesForFiles(mainDelta).length > 0);
    const pub = await this.publishing(slug, candidate.sha, live.sha);
    prod.verify = await this.prodVerify(prod);
    const activeCandidate = pub.latestReleaseRequest;
    const activePublish =
      activeCandidate &&
      !(
        prod.verify?.result === 'pass' &&
        sameSha(prod.verify?.servedSha, activeCandidate.payload?.sha)
      )
        ? activeCandidate
        : null;
    await this.recordDevBuild(slug, dev.manifest);
    return {
      slug,
      dev,
      prod,
      pending: pub.pending,
      waiting: pub.waiting,
      staleWaiting: pub.staleWaiting,
      activePublish,
      live,
      candidate,
      main,
      publishers: pub.publishers,
      frozen: pub.frozen,
      dailyRemaining: pub.dailyRemaining,
      stale,
      warnings,
      approveLinks: approveLinksFor(this.pulseUrlTemplate, slug),
      generatedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Append site.dev-built once per sourceHash (memory first, then the audit stream, so restarts stay idempotent).
   * The row's timestamp is the manifest builtAt, so the history clock is the build and not the read.
   */
  async recordDevBuild(slug, m) {
    if (!m?.sourceHash || m.placeholder || !this.audit) return;
    const key = `${slug}|${m.sourceHash}`;
    if (this.devBuiltSeen.has(key)) return;
    if (this.devBuiltInflight.has(key)) return this.devBuiltInflight.get(key);
    const p = (async () => {
      try {
        const rows = await this.audit.list(slug, { event: 'site.dev-built', limit: 200 });
        if (!rows.some((r) => r.data?.sourceHash === m.sourceHash)) {
          await this.audit.append({
            slug,
            event: 'site.dev-built',
            actor: 'control-api',
            subject: m.sourceHash,
            at: devBuildEventTime(m.builtAt, this.now()),
            data: {
              sourceHash: m.sourceHash,
              source: m.source,
              builtAt: m.builtAt,
              checks: summarizeChecks(m.checks),
            },
          });
        }
        this.devBuiltSeen.add(key);
      } catch (err) {
        log.warn('site.dev-built audit failed', { slug, error: err.message });
      } finally {
        this.devBuiltInflight.delete(key);
      }
    })();
    this.devBuiltInflight.set(key, p);
    return p;
  }

  /** GET …/site-review/inventory (plan 2.2). */
  async inventory(slug, { groups: rawGroups = '' } = {}) {
    const groups = parseGroups(rawGroups);
    return this.cached(
      this.inventoryCache,
      `${slug}|${rawGroups || ''}`,
      this.inventoryTtlMs,
      () => this.computeInventory(slug, groups),
      { swr: true },
    );
  }

  async computeInventory(slug, groups) {
    const repo = this.siteRepos[slug];
    if (!repo)
      throw new HttpError(503, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    if (!this.github) throw new HttpError(503, 'GitHub App not configured');
    const st = await this.status(slug);
    const mainSha = st.main.sha || (await this.github.headSha(repo, 'main'));
    const liveSha = st.live.sha;
    // An inferred source (manifest without `source`, before WR02) is the best available guess for the dev commit.
    const devSha = st.dev.manifest?.source?.sha || null;
    const now = this.now();

    const tree = await this.github.treeFiles(repo, mainSha || 'main');
    const content = tree.files.filter((f) => {
      const r = routeForPath(f.path);
      return r && ['blog', 'newsletter', 'page'].includes(r.kind);
    });

    const changedSince = async (base) => {
      if (!base) return null;
      if (sameSha(base, mainSha)) return { files: new Set(), commits: [] };
      const c = await this.compareRaw(repo, base, mainSha);
      return c
        ? {
            files: new Set(
              c.files.flatMap((f) => [f.filename, f.previousFilename].filter(Boolean)),
            ),
            commits: c.commits,
          }
        : null;
    };
    const [sinceLive, sinceDev] = await Promise.all([changedSince(liveSha), changedSince(devSha)]);
    const lastMainCommit = sinceDev?.commits?.length
      ? Date.parse(sinceDev.commits[sinceDev.commits.length - 1].date)
      : NaN;
    const buildOverdue = Number.isFinite(lastMainCommit)
      ? now - lastMainCommit > this.buildGraceMs
      : !devSha;

    // Open PRs touching site/** (capped); PR-only paths become pending-pr rows.
    const pendingByPath = new Map();
    try {
      const open = (await this.github.listPullRequests(repo, { state: 'open', perPage: 50 })).slice(
        0,
        MAX_PR_FILE_LOOKUPS,
      );
      const perPr = await mapLimit(open, READ_CONCURRENCY, async (pr) =>
        (await this.github.pullRequestFiles(repo, pr.number)).filter((f) => f.startsWith('site/')),
      );
      open.forEach((pr, i) => {
        for (const f of perPr[i]) {
          if (!pendingByPath.has(f)) pendingByPath.set(f, []);
          pendingByPath.get(f).push({
            number: pr.number,
            title: pr.title,
            url: pr.url,
            author: pr.author,
            draft: Boolean(pr.draft),
          });
        }
      });
    } catch (err) {
      log.warn('site inventory: open PRs unreadable', { slug, error: err.message });
    }

    const group = (path) => groups.find((g) => globToRegExp(g.glob).test(path))?.id || null;
    // Front matter: one GitHub read per content file not seen before (cached by blob sha), READ_CONCURRENCY at a time.
    const cacheKeyOf = (f) => f.sha || `${mainSha}:${f.path}`;
    const toRead = content
      .filter((f) => !this.frontMatterCache.has(cacheKeyOf(f)))
      .slice(0, MAX_FRONT_MATTER_READS);
    const reads = toRead.length;
    await mapLimit(toRead, READ_CONCURRENCY, async (f) => {
      const astro = f.path.endsWith('.astro');
      const file = await this.github.getFile(repo, f.path, mainSha || 'main');
      // .astro front matter is code, not data: only the heuristic title is taken from it.
      const heuristic = astro && file ? astroTitle(file.text) : null;
      const fm = !file
        ? {}
        : astro
          ? heuristic
            ? { title: heuristic, titleSource: 'heuristic' }
            : {}
          : frontMatter(file.text);
      this.frontMatterCache.set(cacheKeyOf(f), fm);
      if (this.frontMatterCache.size > 5000)
        this.frontMatterCache.delete(this.frontMatterCache.keys().next().value);
    });
    const rows = [];
    for (const f of content) {
      const r = routeForPath(f.path);
      const fm = this.frontMatterCache.get(cacheKeyOf(f)) || {};
      const draft = fm.draft === true;
      const pubDate = fm.pubDate ? String(fm.pubDate) : null;
      const issueDate = fm.issueDate ? String(fm.issueDate) : null;
      const when = Date.parse(pubDate || issueDate || '');
      const onLive = Boolean(sinceLive) && !sinceLive.files.has(f.path);
      const onDev = Boolean(sinceDev) && !sinceDev.files.has(f.path);
      let state;
      let building = false;
      if (draft) state = 'draft';
      else if (Number.isFinite(when) && when > now) state = 'scheduled';
      else if (onLive) state = 'live';
      else if (onDev) state = 'dev';
      else if (buildOverdue) state = 'build-failed';
      else {
        state = 'dev';
        building = true;
      }
      rows.push({
        path: f.path,
        route: r.route,
        collection: r.kind === 'page' ? 'pages' : r.kind,
        group: group(f.path),
        title: fm.title ? String(fm.title) : null,
        titleSource: fm.title
          ? fm.titleSource === 'heuristic'
            ? 'heuristic'
            : 'front-matter'
          : null,
        draft,
        pubDate,
        issueDate,
        state,
        building,
        onMain: true,
        pendingPrs: pendingByPath.get(f.path) || [],
      });
    }
    const onMain = new Set(content.map((f) => f.path));
    for (const [path, prs] of pendingByPath) {
      if (onMain.has(path)) continue;
      const r = routeForPath(path);
      if (!r || !['blog', 'newsletter', 'page'].includes(r.kind)) continue;
      rows.push({
        path,
        route: r.route,
        collection: r.kind === 'page' ? 'pages' : r.kind,
        group: group(path),
        title: null,
        titleSource: null,
        draft: false,
        pubDate: null,
        issueDate: null,
        state: 'pending-pr',
        building: false,
        onMain: false,
        pendingPrs: prs,
      });
    }
    rows.sort((a, b) => a.collection.localeCompare(b.collection) || a.path.localeCompare(b.path));
    const counts = Object.fromEntries(
      INVENTORY_STATES.map((s) => [s, rows.filter((r) => r.state === s).length]),
    );
    return {
      slug,
      repo,
      ref: 'main',
      sha: mainSha,
      live: { sha: liveSha, tag: st.live.tag },
      dev: { sha: devSha, builtAt: st.dev.manifest?.builtAt || null },
      groups: groups.map((g) => ({ ...g, count: rows.filter((r) => r.group === g.id).length })),
      counts,
      truncated: Boolean(tree.truncated) || reads >= MAX_FRONT_MATTER_READS,
      rows,
      generatedAt: new Date(now).toISOString(),
    };
  }

  /** GET …/site-review/history?env=dev|prod&route= (plan 2.2). */
  async history(slug, { env = '', route = '', limit = 100 } = {}) {
    if (env && !['dev', 'prod'].includes(env)) throw new HttpError(400, 'env must be dev or prod');
    if (route && (!route.startsWith('/') || route.length > 300))
      throw new HttpError(400, 'route must be a path starting with /');
    const [published, devBuilt, reqRows] = await Promise.all([
      env === 'dev' ? [] : this.audit.list(slug, { event: 'site.published', limit: 200 }),
      env === 'prod' ? [] : this.audit.list(slug, { event: 'site.dev-built', limit: 200 }),
      env === 'dev' ? [] : this.audit.list(slug, { eventPrefix: 'request.', limit: 1000 }),
    ]);
    const base = (row, envName) => ({
      ts: toIso(row.ts),
      env: envName,
      event: row.event,
      actor: row.actor,
      requestId: null,
      sha: null,
      tag: null,
      ref: null,
      publishedAt: null,
      sourceHash: null,
      builtAt: null,
      status: null,
      approver: null,
      note: null,
      checks: null,
      prs: null,
      routes: null,
    });
    const entries = [
      ...published.map((r) => ({
        ...base(r, 'prod'),
        requestId: r.subject || null,
        sha: r.data?.sha || null,
        tag: r.data?.tag || null,
        approver: r.data?.approver ?? null,
      })),
      ...devBuilt.map((r) => {
        const source = r.data?.source && typeof r.data.source === 'object' ? r.data.source : {};
        const builtAt = r.data?.builtAt || null;
        // Show the build, which is when dev is live after the refresh sidecar, not when someone opened this page.
        return {
          ...base(r, 'dev'),
          ts: toIso(builtAt || r.ts),
          sha: source.sha || null,
          ref: source.ref || null,
          publishedAt: source.publishedAt || null,
          sourceHash: r.data?.sourceHash || r.subject || null,
          builtAt,
          checks: r.data?.checks ?? null,
        };
      }),
      ...reqRows
        .filter((r) => r.data?.kind === 'site-publish')
        .map((r) => ({
          ...base(r, 'prod'),
          requestId: r.subject || null,
          status: r.event.slice('request.'.length),
          note: r.data?.note || null,
          approver: r.data?.approval ?? null,
          sha: r.data?.payload?.sha || r.data?.application?.sha || null,
        })),
    ].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) || b.event.localeCompare(a.event));

    // Routes and PRs per build: compare with the previous build of the same kind (newest HISTORY_ROUTE_COMPARES).
    const repo = this.siteRepos[slug];
    if (repo && this.github) {
      for (const kind of ['site.published', 'site.dev-built']) {
        const builds = entries.filter((e) => e.event === kind && e.sha);
        for (let i = 0; i < builds.length - 1 && i < HISTORY_ROUTE_COMPARES; i++) {
          const cur = builds[i];
          const prev = builds.slice(i + 1).find((b) => !sameSha(b.sha, cur.sha));
          if (!prev) continue;
          try {
            const c = await this.compareRaw(repo, prev.sha, cur.sha);
            if (!c) continue;
            cur.routes = [
              ...new Set(
                routesForFiles(c.files)
                  .map((r) => r.route)
                  .filter(Boolean),
              ),
            ];
            cur.prs = prsFromCommits(c.commits);
          } catch (err) {
            log.warn('site history compare failed', { slug, error: err.message });
          }
        }
      }
    }
    let out = entries;
    if (route) {
      const keptRequests = new Set(
        entries
          .filter((e) => e.event === 'site.published' && e.routes?.includes(route))
          .map((e) => e.requestId),
      );
      out = entries.filter((e) =>
        e.routes
          ? e.routes.includes(route)
          : e.event.startsWith('request.') && keptRequests.has(e.requestId),
      );
    }
    return {
      slug,
      env: env || 'all',
      route: route || null,
      entries: out.slice(0, Math.min(Math.max(Number(limit) || 100, 1), 500)),
    };
  }

  /** GET …/site-review/compare?a=<sha>&b=<sha>: changed routes between two SHAs (plan 2.2). */
  async compare(slug, a, b) {
    if (!SHA_RE.test(String(a || '')) || !SHA_RE.test(String(b || '')))
      throw new HttpError(400, 'a and b must be commit SHAs (7-40 hex)');
    const repo = this.siteRepos[slug];
    if (!repo)
      throw new HttpError(503, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    if (!this.github) throw new HttpError(503, 'GitHub App not configured');
    const c = await this.compareRaw(repo, a, b);
    if (!c)
      throw new HttpError(404, `compare ${a.slice(0, 8)}...${b.slice(0, 8)} not found on ${repo}`);
    return {
      slug,
      repo,
      a,
      b,
      status: c.status,
      aheadBy: c.aheadBy,
      behindBy: c.behindBy,
      changedRoutes: routesForFiles(c.files),
      prs: prsFromCommits(c.commits),
    };
  }
}
