// `digest` (docs/operations/fleet-operations-guide.md, ADR-006): what merged across the
// platform, fleet and packs repositories and what the Control API did in a window, in one
// read for the hub personas. Deterministic: the data comes from the GitHub App (merged PRs,
// changed paths) and the audit mirror (tokens, runners, reviews, requests, directives,
// break-glass, budget, rollout events); the judgment (what to fold into the guide) stays with the
// persona that reads it (hub pack skill `daily-digest`). `POST /api/digest/post` writes the
// rendered ~15-line digest to hub chat through the Control API's own bot and audits it.

import { HttpError } from './http.js';
import { renderLessonsLine } from './lessons.js';
import { log } from './log.js';
import { REF_RE } from './runners.js';
import { specialistAuditCounts } from './specialist-audit.js';

export const MAX_WINDOW_DAYS = 14;
export const MAX_PRS_WITH_FILES = 80;
// Busy windows list this many merges. Reading their files one at a time takes longer than the
// caller waits, so the reads run this many at a time and stop at DIGEST_DEADLINE_MS.
export const FILE_FETCH_CONCURRENCY = 8;
export const DIGEST_DEADLINE_MS = 20_000;
export const MAX_EVENTS = 500;
export const DEFAULT_GUIDE_PATH = 'docs/operations/fleet-operations-guide.md';
// The fixed branch the digest's rolling guide PR lives on (PRC1a): the day's change-log lines are
// appended to the one open PR on it, and a new PR is proposed only when none is open.
export const GUIDE_ROLLING_BRANCH = 'guide/rolling-digest';
export const EVENT_PREFIXES = Object.freeze([
  'token.',
  'runner.',
  'review.',
  'request.',
  'directive.',
  'breakglass.',
  'budget.',
  'rollout.',
  'digest.',
  'lesson.',
]);

/** since/until from the query: ISO-8601, since < until, window <= MAX_WINDOW_DAYS; default the last 24 h. */
export function parseWindow(query, now = Date.now()) {
  const get = (k) => (typeof query?.get === 'function' ? query.get(k) : query?.[k]) || null;
  const untilRaw = get('until');
  const sinceRaw = get('since');
  const until = untilRaw ? Date.parse(untilRaw) : now;
  if (Number.isNaN(until)) throw new HttpError(400, 'until must be an ISO-8601 timestamp');
  const since = sinceRaw ? Date.parse(sinceRaw) : until - 24 * 3600 * 1000;
  if (Number.isNaN(since)) throw new HttpError(400, 'since must be an ISO-8601 timestamp');
  if (since >= until) throw new HttpError(400, 'since must be before until');
  if (until - since > MAX_WINDOW_DAYS * 86400 * 1000)
    throw new HttpError(400, `window exceeds ${MAX_WINDOW_DAYS} days`);
  return { since: new Date(since).toISOString(), until: new Date(until).toISOString() };
}

/** Group changed files by their first two path segments: [{prefix, count}], most files first. */
export function summarizePaths(files, cap = 6) {
  const counts = new Map();
  for (const f of files) {
    const name = typeof f === 'string' ? f : f.filename;
    const parts = String(name).split('/');
    const prefix =
      parts.length > 2 ? parts.slice(0, 2).join('/') : parts.length === 2 ? parts[0] : parts[0];
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  const groups = [...counts.entries()]
    .map(([prefix, count]) => ({ prefix, count }))
    .sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix));
  return {
    count: files.length,
    groups: groups.slice(0, cap),
    more: Math.max(0, groups.length - cap),
  };
}

// Practice changes: merged files whose change means the Fleet Operations Guide (or a persona's
// doctrine) may be stale. Rules are keyed by the repository's role (platform | fleet | packs),
// derived from its name, and name the guide section that should absorb the change.
const RULES = Object.freeze([
  {
    kind: 'runbook',
    role: 'platform',
    re: /^docs\/runbooks\/[^/]+\.md$/,
    section: 'Runbook index (section 14)',
  },
  {
    kind: 'hub-admin-skill',
    role: 'platform',
    re: /^docs\/skills\/hub-admin\/.+\.md$/,
    section: 'Hub-admin skills (docs/skills/hub-admin)',
  },
  {
    kind: 'decision',
    role: 'platform',
    re: /^docs\/adr\/ADR-\d+[^/]*\.md$/,
    section: 'Operating model (section 1)',
  },
  {
    kind: 'guide',
    role: 'platform',
    re: /^docs\/operations\/.+\.md$/,
    section: 'the guide itself',
  },
  {
    kind: 'module',
    role: 'platform',
    re: /^modules\/[^/]+\/(module|data-contract)\.yaml$/,
    section: 'Module lifecycle (section 8)',
  },
  {
    kind: 'protocol',
    role: 'platform',
    re: /^services\/control-api\/(openapi\.yaml|src\/scopes\.js|README\.md)$/,
    section: 'Control API surface (section 4)',
  },
  {
    kind: 'protocol',
    role: 'platform',
    re: /^services\/runner\/.+/,
    section: 'Runner tasks (section 5)',
  },
  {
    kind: 'protocol',
    role: 'platform',
    re: /^services\/sidecar\/README\.md$/,
    section: 'Incident basics (section 11)',
  },
  {
    kind: 'policy',
    role: 'fleet',
    re: /^policies\/.+/,
    section: 'Budgets, model tiers and delegation (section 10)',
  },
  { kind: 'roster', role: 'fleet', re: /^roster\.yaml$/, section: 'Tenant lifecycle (section 7)' },
  {
    kind: 'hub-config',
    role: 'fleet',
    re: /^hub\/(values|agents-values)\.yaml$/,
    section: 'Who does what (section 2)',
  },
  {
    kind: 'cutover',
    role: 'fleet',
    re: /^docs\/migration\/cutover-[^/]+\.md$/,
    section: 'Tenant lifecycle (section 7)',
  },
  {
    kind: 'hub-skill',
    role: 'packs',
    re: /^hub\/skills\/[^/]+\/SKILL\.md$/,
    section: 'Who does what (section 2)',
  },
  {
    kind: 'hub-pack',
    role: 'packs',
    re: /^hub\/pack\.yaml$/,
    section: 'Who does what (section 2)',
  },
  {
    kind: 'skill',
    role: 'packs',
    re: /^(spoke-base|departments\/[^/]+|tenants\/[^/]+)\/skills\/[^/]+\/SKILL\.md$/,
    section: 'Module and pack lifecycle (sections 8-9)',
  },
]);

export function repoRole(repo) {
  const name = String(repo).split('/')[1] || String(repo);
  if (/-fleet$/.test(name)) return 'fleet';
  if (/packs$/.test(name)) return 'packs';
  return 'platform';
}

/** Practice changes in one PR: [{kind, path, status, section}]. */
export function classifyPracticeChanges(repo, files) {
  const role = repoRole(repo);
  const out = [];
  for (const f of files) {
    const name = typeof f === 'string' ? f : f.filename;
    const status = typeof f === 'string' ? 'modified' : f.status || 'modified';
    for (const rule of RULES) {
      if (rule.role === role && rule.re.test(name)) {
        out.push({ kind: rule.kind, path: name, status, section: rule.section });
        break;
      }
    }
  }
  return out;
}

function short(s, n) {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

// A change-log line is `- <date> <repo>#<n> (<kind>[, <status>]) …`; the dedupe key is
// `date + repo#number + kind` (PRC1a): status and the folded path may differ between reads, the
// recorded change may not.
const CHANGE_LOG_LINE_RE = /^- (\d{4}-\d{2}-\d{2}) (\S+?)#(\d+) \(([^,)]+)/;

/** Dedupe key of a change-log line in the guide, or null for a line that is not one. */
export function changeLogLineKey(line) {
  const m = CHANGE_LOG_LINE_RE.exec(String(line));
  return m ? `${m[1]}|${m[2].split('/').pop()}#${m[3]}|${m[4]}` : null;
}

/** All dedupe keys in a guide text (main or the rolling branch): each matching line's key. */
export function changeLogKeys(text) {
  return String(text || '')
    .split('\n')
    .map(changeLogLineKey)
    .filter(Boolean);
}

/** Dedupe key of a practice change: `date + repo#number + kind`. */
export function practiceChangeKey(c) {
  return `${String(c.mergedAt).slice(0, 10)}|${String(c.repo).split('/')[1]}#${c.number}|${c.kind}`;
}

/** Group audit events by resource prefix with per-event-name counts and a few notable lines. */
export function summarizeEvents(events) {
  const byResource = {};
  for (const e of events) {
    const [resource, ...rest] = String(e.event).split('.');
    const name = rest.join('.') || resource;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    const r = (byResource[resource] ||= { total: 0, byEvent: {}, notable: [] });
    r.total += 1;
    r.byEvent[name] = (r.byEvent[name] || 0) + 1;
    if (r.notable.length < 8) {
      const d = e.data && typeof e.data === 'object' ? e.data : {};
      let note = '';
      switch (resource) {
        case 'token':
          note = [d.kind, d.persona, d.role].filter(Boolean).join(' ');
          break;
        case 'runner':
          note = [
            d.requester,
            d.repo,
            d.pr?.url || d.pr?.number ? `PR ${d.pr?.number ?? ''}`.trim() : '',
            d.error ? `error: ${short(d.error, 60)}` : '',
          ]
            .filter(Boolean)
            .join(' ');
          break;
        case 'review':
          note = [d.verdict, d.postedAs ? `as ${d.postedAs}` : '', d.pr?.url || '']
            .filter(Boolean)
            .join(' ');
          break;
        case 'request':
          note = [d.kind, d.decidedBy, d.pr?.url || ''].filter(Boolean).join(' ');
          break;
        case 'directive':
          note = [d.type, d.requester].filter(Boolean).join(' ');
          break;
        case 'breakglass':
          note = [d.identity, d.ticket].filter(Boolean).join(' ');
          break;
        case 'budget':
          note = [d.keyAlias || d.alias, d.spend != null ? `spend ${d.spend}` : '']
            .filter(Boolean)
            .join(' ');
          break;
        case 'rollout':
          note = d.pod || '';
          break;
        default:
          note = '';
      }
      r.notable.push({
        ts: e.ts,
        event: e.event,
        slug: e.slug,
        actor: e.actor,
        note: short(note, 140),
      });
    }
  }
  return byResource;
}

/** rollout.snag rows per slug (PRD 4.8): the digest's per-spoke snag line and the counter P0 baselines and G1 counts down. */
export function snagCounts(events) {
  const bySlug = {};
  for (const e of events) {
    if (String(e.event) !== 'rollout.snag') continue;
    bySlug[e.slug] = (bySlug[e.slug] || 0) + 1;
  }
  return bySlug;
}

/** The stale-draft sweeper's per-run lines (PRC2): one `warned/closed` summary line per run in the window. */
export function renderStaleDraftsLines(s, cap = 5) {
  if (!s || !Array.isArray(s.runs) || !s.runs.length) return [];
  const day = (iso) => String(iso).slice(0, 16).replace('T', ' ');
  const lines = s.runs
    .slice(0, cap)
    .map(
      (r) =>
        `Stale-draft sweeper (run ${String(r.runId).slice(0, 8)} at ${day(r.at)} UTC): warned ${r.warned}, closed ${r.closed}`,
    );
  if (s.runs.length > cap) lines.push(`… ${s.runs.length - cap} more run(s)`);
  return lines;
}

/** The ~15-line chat rendering. */
export function renderDigest(
  d,
  { requestedBy = 'control-api', maxPrLines = 6, maxChangeLines = 5 } = {},
) {
  const lines = [];
  const day = (iso) => iso.slice(0, 16).replace('T', ' ');
  const perRepo = d.repos
    .map((r) => `${r.split('/')[1] || r} ${d.pullRequests.filter((p) => p.repo === r).length}`)
    .join(', ');
  lines.push(
    `**Fleet digest** ${day(d.since)} → ${day(d.until)} UTC (requested by ${requestedBy})`,
  );
  lines.push(`Merged PRs: ${d.pullRequests.length} (${perRepo})`);
  const practiceNumbers = new Set(d.practiceChanges.map((c) => `${c.repo}#${c.number}`));
  const ordered = [...d.pullRequests].sort(
    (a, b) =>
      Number(practiceNumbers.has(`${b.repo}#${b.number}`)) -
        Number(practiceNumbers.has(`${a.repo}#${a.number}`)) ||
      Date.parse(b.mergedAt) - Date.parse(a.mergedAt),
  );
  for (const p of ordered.slice(0, maxPrLines)) {
    const paths = p.changedPaths?.groups?.length
      ? ` [${p.changedPaths.groups
          .slice(0, 2)
          .map((g) => g.prefix)
          .join(', ')}${p.changedPaths.more || p.changedPaths.groups.length > 2 ? ', …' : ''}]`
      : '';
    lines.push(`- ${p.repo.split('/')[1]}#${p.number} ${short(p.title, 80)}${paths}`);
  }
  if (d.pullRequests.length > maxPrLines)
    lines.push(`- … ${d.pullRequests.length - maxPrLines} more (full list in GET /api/digest)`);
  if (d.practiceChanges.length) {
    lines.push(`Practice changes for the Fleet Operations Guide: ${d.practiceChanges.length}`);
    for (const c of d.practiceChanges.slice(0, maxChangeLines))
      lines.push(
        `- ${c.kind} (${c.status}) ${c.path} — ${c.repo.split('/')[1]}#${c.number} → ${c.section}`,
      );
    if (d.practiceChanges.length > maxChangeLines)
      lines.push(`- … ${d.practiceChanges.length - maxChangeLines} more`);
  } else {
    lines.push('Practice changes for the Fleet Operations Guide: none');
  }
  const ev = d.events.byResource;
  const fmt = (res) => {
    const r = ev[res];
    if (!r) return `${res} 0`;
    const parts = Object.entries(r.byEvent)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${v} ${k}`)
      .join(', ');
    return `${res} ${r.total}${parts ? ` (${parts})` : ''}`;
  };
  lines.push(
    `Control API: ${['token', 'runner', 'review', 'request', 'directive', 'breakglass', 'budget', 'rollout'].map(fmt).join('; ')}`,
  );
  const snags = Object.entries(d.events?.snags || {})
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (snags.length)
    lines.push(
      `Gateway snags (rollout.snag): ${snags.map(([slug, n]) => `${slug} ${n}`).join(', ')}`,
    );
  const auditState = d.specialistAuditIngestConfigured
    ? 'ingest configured; collection/delivery still requires verification'
    : 'ingest not configured; no current collection coverage';
  if (d.specialistActorReads?.length) {
    lines.push(
      `Specialist source-read attempts (${auditState}; received records only): ${d.specialistActorReads.map((r) => `${r.tenant}/${r.specialist}: ${r.actorReads} actor attempts, ${r.droppedActorReads} dropped, ${r.noActorReads} no actor (${r.sourceReadAttempts} attempts, ${r.deniedReads} failed/refused)`).join('; ')}`,
    );
  } else if (d.specialistActorReads) {
    lines.push(
      `Specialist source-read attempts: ${auditState}; none received (does not establish that no reads occurred)`,
    );
  }
  // The stale-draft sweeper's per-run warned/closed lines (PRC2): absent when no run fell in the window.
  lines.push(...renderStaleDraftsLines(d.staleDrafts));
  // The self-improvement loop's one line (fleet self-improvement PRD F9): absent when lessons are not wired.
  if (d.lessons) lines.push(renderLessonsLine(d.lessons));
  if (d.truncated)
    lines.push(
      d.pullRequests.length > MAX_PRS_WITH_FILES
        ? '(window truncated: more PRs than the digest inspects; narrow `since`)'
        : '(window truncated: file details hit the digest deadline; narrow `since`)',
    );
  return lines.join('\n');
}

/** Config integer. Missing stays at `fallback`. A value below `min` falls back too. */
function intConfig(value, fallback, min) {
  if (value == null || value === '') return fallback;
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * `fn` over `items` with at most `limit` in flight, until `deadlineMs`. The returned map is keyed
 * by index. An item that does not finish is absent. A result that arrives after the deadline is
 * ignored, so the map does not change once this returns.
 */
async function mapLimitUntil(items, limit, deadlineMs, fn) {
  if (items.length === 0 || deadlineMs <= 0) return new Map();
  const out = new Map();
  let next = 0;
  let closed = false;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      closed = true;
      resolve();
    }, deadlineMs);
    timer.unref?.();
  });
  const worker = async () => {
    while (!closed) {
      const i = next++;
      if (i >= items.length) return;
      try {
        const value = await fn(items[i]);
        if (!closed) out.set(i, { ok: true, value });
      } catch (error) {
        if (!closed) out.set(i, { ok: false, error });
      }
    }
  };
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.race([Promise.all(Array.from({ length: workers }, () => worker())), deadline]);
  closed = true;
  clearTimeout(timer);
  return out;
}

export class Digest {
  /**
   * @param {object} o
   * @param {object|null} o.github GitHubClient (listMergedPullRequests, pullRequestFileDetails; plus
   *   listPullRequests and getFile for the rolling guide proposal, which degrades to open-mode when absent); null disables
   * @param {object} o.pool Postgres pool (audit_events mirror)
   * @param {object} o.audit AuditStream
   * @param {object} o.config repos, guide, cache, hub slug, fileConcurrency, deadlineMs
   * @param {object|null} o.chat MattermostNotifier
   * @param {object|null} o.staleDrafts StaleDraftSweeper: its `stats({since, until})` is the per-run
   *   warned/closed line; null (or a sweeper with no run in the window) leaves the line out
   */
  constructor({
    github,
    pool,
    audit,
    config,
    chat = null,
    now = Date.now,
    lessons = null,
    staleDrafts = null,
  }) {
    this.github = github;
    this.lessons = lessons;
    this.staleDrafts = staleDrafts;
    this.pool = pool;
    this.audit = audit;
    this.chat = chat;
    this.now = now;
    this.cfg = {
      repos: config.repos || [],
      guideRepo:
        config.guideRepo ||
        (config.repos || []).find((r) => repoRole(r) === 'platform') ||
        (config.repos || [])[0] ||
        '',
      guidePath: config.guidePath || DEFAULT_GUIDE_PATH,
      cacheSeconds: config.cacheSeconds ?? 300,
      hubSlug: config.hubSlug || 'hub',
      specialistAuditIngestConfigured: config.specialistAuditIngestConfigured === true,
      fileConcurrency: intConfig(config.fileConcurrency, FILE_FETCH_CONCURRENCY, 1),
      deadlineMs: intConfig(config.deadlineMs, DIGEST_DEADLINE_MS, 0),
    };
    this.cache = new Map();
  }

  get enabled() {
    return Boolean(this.github && this.cfg.repos.length);
  }

  async events(since, until) {
    const { rows } = await this.pool.query(
      `SELECT id, ts, slug, event, actor, subject, data FROM audit_events WHERE ts >= $1 AND ts < $2 AND (${EVENT_PREFIXES.map((_, i) => `event LIKE $${i + 3}`).join(' OR ')}) ORDER BY ts DESC LIMIT ${MAX_EVENTS}`,
      [since, until, ...EVENT_PREFIXES.map((prefix) => `${prefix}%`)],
    );
    return rows
      .filter((e) => EVENT_PREFIXES.some((p) => String(e.event).startsWith(p)))
      .map((e) => ({
        ...e,
        ts: e.ts instanceof Date ? e.ts.toISOString() : e.ts,
        data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data || {},
      }));
  }

  /** Build the digest for a window (cached for cacheSeconds per window). */
  async build({ since, until }) {
    if (!this.enabled)
      throw new HttpError(503, 'digest is not configured (GitHub App and DIGEST_REPOS required)');
    const key = `${since}|${until}`;
    const hit = this.cache.get(key);
    if (hit && hit.exp > this.now()) return hit.value;
    const startedAt = Date.now();
    const pullRequests = [];
    const errors = [];
    for (const repo of this.cfg.repos) {
      try {
        pullRequests.push(...(await this.github.listMergedPullRequests(repo, { since, until })));
      } catch (err) {
        errors.push({ repo, error: short(err.message, 200) });
        log.warn('digest: merged PR listing failed', { repo, error: err.message });
      }
    }
    pullRequests.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
    const inspected = pullRequests.slice(0, MAX_PRS_WITH_FILES);
    const budgetMs = Math.max(0, this.cfg.deadlineMs - (Date.now() - startedAt));
    const fetched = await mapLimitUntil(inspected, this.cfg.fileConcurrency, budgetMs, (pr) =>
      this.github.pullRequestFileDetails(pr.repo, pr.number),
    );
    const practiceChanges = [];
    const omitted = [];
    for (let i = 0; i < inspected.length; i++) {
      const pr = inspected[i];
      const result = fetched.get(i);
      if (!result) {
        omitted.push({ repo: pr.repo, number: pr.number });
        continue;
      }
      if (!result.ok) {
        pr.changedPaths = {
          count: null,
          groups: [],
          more: 0,
          error: short(result.error?.message, 120),
        };
        continue;
      }
      try {
        const files = result.value;
        pr.changedPaths = summarizePaths(files);
        for (const c of classifyPracticeChanges(pr.repo, files))
          practiceChanges.push({
            ...c,
            repo: pr.repo,
            number: pr.number,
            title: pr.title,
            url: pr.url,
            mergedAt: pr.mergedAt,
          });
      } catch (err) {
        pr.changedPaths = { count: null, groups: [], more: 0, error: short(err.message, 120) };
      }
    }
    for (const pr of pullRequests.slice(MAX_PRS_WITH_FILES))
      omitted.push({ repo: pr.repo, number: pr.number });
    const truncated = omitted.length > 0;
    if (fetched.size < inspected.length)
      log.warn('digest: file-detail deadline reached', {
        read: fetched.size,
        inspected: inspected.length,
        deadlineMs: this.cfg.deadlineMs,
      });
    const events = await this.events(since, until);
    let lessons = null;
    if (this.lessons) {
      try {
        lessons = await this.lessons.stats({ days: 7 });
      } catch (err) {
        log.warn('digest: lesson stats failed', { error: err.message });
      }
    }
    let staleDrafts = null;
    if (this.staleDrafts) {
      try {
        staleDrafts = await this.staleDrafts.stats({ since, until });
      } catch (err) {
        log.warn('digest: stale-draft stats failed', { error: err.message });
      }
    }
    const value = {
      since,
      until,
      repos: [...this.cfg.repos],
      guide: { repo: this.cfg.guideRepo, path: this.cfg.guidePath },
      pullRequests,
      practiceChanges,
      events: {
        count: events.length,
        byResource: summarizeEvents(events),
        snags: snagCounts(events),
      },
      lessons,
      specialistAuditIngestConfigured: this.cfg.specialistAuditIngestConfigured,
      specialistActorReads: await specialistAuditCounts(this.pool, since, until),
      staleDrafts,
      truncated,
      omitted,
      errors,
      generatedAt: new Date(this.now()).toISOString(),
    };
    value.text = renderDigest(value);
    value.guideProposal = await this.buildGuideProposal(practiceChanges);
    this.cache.set(key, { value, exp: this.now() + this.cfg.cacheSeconds * 1000 });
    if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value);
    return value;
  }

  /** The guide at one ref (main or the rolling branch), or null when the read fails. */
  async readGuide(ref) {
    try {
      return await this.github.getFile(this.cfg.guideRepo, this.cfg.guidePath, ref);
    } catch (err) {
      log.warn('digest: guide read failed', { repo: this.cfg.guideRepo, ref, error: err.message });
      return null;
    }
  }

  /**
   * The guide's rolling-PR state (PRC1a): the one open PR on GUIDE_ROLLING_BRANCH (null when none is
   * open) plus the dedupe keys `date + repo#number + kind` already recorded on main and on that PR's
   * branch. A GitHub client that cannot list open PRs or read files degrades to `open` with no known
   * keys (the proposal then says to open a PR, and nothing is deduplicated).
   */
  async rollingGuide() {
    if (
      typeof this.github.listPullRequests !== 'function' ||
      typeof this.github.getFile !== 'function'
    ) {
      return { pr: null, seen: [] };
    }
    const seen = new Set(changeLogKeys((await this.readGuide('main'))?.text));
    let pr = null;
    try {
      const owner = this.cfg.guideRepo.split('/')[0];
      const pulls = await this.github.listPullRequests(this.cfg.guideRepo, {
        state: 'open',
        head: `${owner}:${GUIDE_ROLLING_BRANCH}`,
      });
      const open = (Array.isArray(pulls) ? pulls : []).find(
        (p) => p.headRef === GUIDE_ROLLING_BRANCH,
      );
      if (open) {
        pr = { number: open.number, url: open.url };
        for (const k of changeLogKeys((await this.readGuide(GUIDE_ROLLING_BRANCH))?.text))
          seen.add(k);
      }
    } catch (err) {
      log.warn('digest: rolling guide PR listing failed', {
        repo: this.cfg.guideRepo,
        error: err.message,
      });
    }
    return { pr, seen: [...seen] };
  }

  /**
   * The rolling guide proposal (PRC1a): append the day's change-log lines to the one open PR on
   * GUIDE_ROLLING_BRANCH, or propose opening one when none is. Ops are deduplicated by
   * `date + repo#number + kind` against main, against the open PR's branch and within the window,
   * so consecutive or overlapping windows never re-propose a line; the persona still edits or drops
   * lines before it briefs the runner (guide section 13).
   */
  async buildGuideProposal(practiceChanges) {
    const rolling = await this.rollingGuide();
    const seen = new Set(rolling.seen);
    const ops = [];
    for (const c of practiceChanges) {
      if (ops.length >= 20) break;
      const key = practiceChangeKey(c);
      if (seen.has(key)) continue;
      seen.add(key);
      ops.push({
        op: 'append-line',
        path: this.cfg.guidePath,
        line: `- ${c.mergedAt.slice(0, 10)} ${c.repo.split('/')[1]}#${c.number} (${c.kind}, ${c.status}) ${short(c.title, 90)} — \`${c.path}\` → fold into ${c.section}`,
      });
    }
    return {
      repo: this.cfg.guideRepo,
      path: this.cfg.guidePath,
      branch: GUIDE_ROLLING_BRANCH,
      mode: rolling.pr ? 'append' : 'open',
      pr: rolling.pr,
      ops,
    };
  }

  /** Render, post to hub chat, audit `digest.posted`. */
  async post({ since, until, requestedBy, note = '' }) {
    const d = await this.build({ since, until });
    let text = renderDigest(d, { requestedBy });
    if (note) text += `\n${short(note, 300)}`;
    if (!this.chat)
      throw new HttpError(503, 'hub chat is not configured; the digest was built but not posted');
    const posted = await this.chat.post(text, { digest: `${since}|${until}`, requestedBy });
    if (!posted.ok) throw new HttpError(502, `chat post failed: ${posted.reason}`);
    await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'digest.posted',
      actor: requestedBy,
      subject: posted.postId || '',
      data: {
        since,
        until,
        pullRequests: d.pullRequests.length,
        practiceChanges: d.practiceChanges.length,
        events: d.events.count,
        postId: posted.postId || null,
      },
    });
    return { posted: true, postId: posted.postId || null, text, digest: d };
  }
}

/** Validate `ref` for the docs proxy and digest (a branch or tag name, never a path). */
export function validateRef(ref) {
  const r = ref == null || ref === '' ? 'main' : String(ref).trim();
  if (!REF_RE.test(r) || r.includes('..'))
    throw new HttpError(400, 'ref must match ^[A-Za-z0-9._/-]{1,100}$');
  return r;
}
