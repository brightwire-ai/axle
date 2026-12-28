// Tenant window spend from LiteLLM spend logs (plan C23, PRD D7). Read-only: the Control API asks
// the LLM proxy for the spend-log rows of a time window and attributes each row to a tenant and,
// when the row carries one, a persona. No per-project tagging (Casey's decision): the unit is
// "spend of this tenant in this window", optionally narrowed to one persona or to a
// bw_correlation_id prefix (the bounded-turn read-back of C21).
//
// Attribution conventions (docs/runbooks/chat-module.md, docs/runbooks/tenant-spend.md):
//   tenant   key alias `tenant-<slug>` or `tenant-<slug>-<suffix>` (gateway key, chat key), request tag
//            `tenant:<slug>`, or the `user` / `end_user` field equal to the slug (litellm-end-user's
//            `user=<slug>`); never a free-text field.
//   persona  `end_user` (or metadata.user_api_key_end_user_id) shaped `agent:<id>`, request tag
//            `agent:<id>` / `persona:<id>`, or the `openclaw/<agentId>` model alias of the gateway's
//            OpenAI-compatible server. `agent:main` is the chief-of-staff seat. `agent:unknown`,
//            `agent:cron*`, `agent:heartbeat`, `agent:subagent*` and human tags (`mm:`, `kc:`,
//            `msteams:`) attribute to nobody. A `job:<key>` tag is a scheduled job, not a persona
//            (hub consolidation plan 4.4).
//   human    request tag `human:kc:<sub>` / `human:mm:<id>` / `human:msteams:<uuid>` / `human:email:<email>`,
//            or a historical end_user of `kc:` / `mm:` / `msteams:`. byUser keeps the id after `human:`
//            so it matches those end_user values. A human is not a persona.
//   correlation  metadata.spend_logs_metadata.bw_correlation_id, metadata.bw_correlation_id,
//            litellm_metadata.bw_correlation_id, or a `bw_correlation_id:<id>` request tag.
//
// The rows come from `/spend/logs/ui` (paginated, datetime precision) with the admin key from
// Secret Manager (platform--control-api--LITELLM_SPEND_KEY); `/spend/logs` (plain array) is
// accepted too. The walk folds each page into a bounded rollup and drops it (CTRL-OOM, the hub
// control-api heap death on GET /api/fleet/spend?since=48h): cached state is cells keyed by
// tenant identity, day, seat, job and model, never the raw rows and never their prompts. Distinct
// values past SPEND_CARDINALITY, and identifiers that are not id-shaped, fold into `other` so a
// unique correlation or persona per request cannot grow the map with the window. One walk per
// window serves every tenant, persona and correlation query for cacheSeconds. The key never
// appears in a response, a log line or an error.

import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { log } from './log.js';

export const SPEND_DEFAULTS = Object.freeze({
  logsPath: '/spend/logs/ui',
  // Small pages: LiteLLM spend-log rows can carry whole prompts and responses (hub turns reach ~350K tokens),
  // and each page is held as text plus parsed JSON at once. 100-row pages OOM-killed the Control API at the
  // ~512 MB heap (2026-10-07). 20 x 250 keeps the old 5,000-row reach with a fifth of the peak.
  pageSize: 20,
  maxPages: 250,
  cacheSeconds: 60,
  // Hard bound on cached window states (compact group arrays, never rows); expired entries are
  // dropped eagerly on every write and the oldest window is evicted past this many entries.
  cacheMaxEntries: 8,
  maxWindowDays: 31,
  defaultWindowHours: 24,
  timeoutMs: 15_000,
});

const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const PERSONA_RAW_RE = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
const CORRELATION_RE = /^[A-Za-z0-9:._-]{1,120}$/;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/;
// `main` is a seat (hub consolidation plan 4.4). cron/heartbeat/subagent stay jobs, not personas.
const NON_PERSONA_TAGS = /^(unknown|cron|heartbeat|subagent)(\b|[:-])/;
const JOB_TAG_RE = /^job:([A-Za-z0-9][A-Za-z0-9._:-]{0,120})$/;
const TIER_TAG_RE = /^tier:([a-z0-9][a-z0-9-]{0,31})$/;
const HUMAN_END_RE = /^(?:mm|kc|msteams):[A-Za-z0-9@._:+-]{1,180}$/;
const HUMAN_TAG_RE = /^human:((?:mm|kc|msteams):[A-Za-z0-9@._:+-]{1,180}|email:[^\s]{1,180})$/;
const DURATION_RE = /^(\d{1,5})([mhd])$/;
const DAY = 86_400_000;

const round = (n) => Math.round(n * 1_000_000) / 1_000_000;

/** Bucket for identifiers past a cardinality cap, or that are not id-shaped. */
export const OTHER_KEY = 'other';

/**
 * Hard bounds on the spend-log rollup. Cells are keyed by tenant identity, UTC day, seat, job and
 * model. Correlations are a side map on the cell. Past a cap, further distinct values fold into
 * `other`. maxCells bounds the cross product; overflow keeps tenant identity and collapses the
 * rest. The published cell count stays within maxCells + maxIdentities + 1.
 */
export const SPEND_CARDINALITY = Object.freeze({
  maxAliases: 128,
  maxPersonas: 128,
  maxJobs: 128,
  maxHumans: 128,
  maxModels: 64,
  maxCorrelations: 128,
  maxIdentities: 128,
  maxCells: 2048,
});

/** Planka/gateway agent id -> persona id (`sophia_marketing` -> `sophia-marketing`); null when not id-shaped. */
export function personaIdOf(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!PERSONA_RAW_RE.test(s)) return null;
  const id = s.toLowerCase().replace(/_/g, '-');
  return PERSONA_RE.test(id) ? id : null;
}

/** `since` / `until` values: ISO date-time or a duration (`30m`, `24h`, `7d`) before `now`; '' -> null. */
export function parseSince(v, now = Date.now()) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  const m = DURATION_RE.exec(s);
  if (m) {
    const unit = { m: 60_000, h: 3_600_000, d: DAY }[m[2]];
    return now - Number(m[1]) * unit;
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t) || !/^\d{4}-\d{2}-\d{2}/.test(s))
    throw new HttpError(400, `${s} is not an ISO date-time or a duration (30m, 24h, 7d)`);
  return t;
}

/** Query of GET /api/tenants/:slug/spend -> { sinceMs, untilMs, persona, correlation }. */
export function parseSpendQuery(
  query,
  {
    now = Date.now(),
    maxWindowDays = SPEND_DEFAULTS.maxWindowDays,
    defaultWindowHours = SPEND_DEFAULTS.defaultWindowHours,
  } = {},
) {
  const get = (k) => (typeof query?.get === 'function' ? query.get(k) : query?.[k]);
  let sinceMs;
  let untilMs;
  try {
    sinceMs = parseSince(get('since'), now);
    untilMs = parseSince(get('until'), now);
  } catch (err) {
    throw new HttpError(400, `since/until: ${err.message}`);
  }
  if (untilMs === null || untilMs > now) untilMs = now;
  if (sinceMs === null) sinceMs = untilMs - defaultWindowHours * 3_600_000;
  if (sinceMs >= untilMs) throw new HttpError(400, 'since must be before until');
  if (untilMs - sinceMs > maxWindowDays * DAY)
    throw new HttpError(400, `window exceeds the maximum of ${maxWindowDays} days`);
  const personaRaw = get('persona');
  let persona = null;
  if (personaRaw !== undefined && personaRaw !== null && personaRaw !== '') {
    persona = personaIdOf(personaRaw);
    if (!persona)
      throw new HttpError(400, 'persona must be a persona id (letters, digits, dashes)');
  }
  const corrRaw = get('correlation');
  let correlation = null;
  if (corrRaw !== undefined && corrRaw !== null && corrRaw !== '') {
    if (!CORRELATION_RE.test(String(corrRaw)))
      throw new HttpError(
        400,
        'correlation must be a bw_correlation_id prefix (letters, digits, : . _ -)',
      );
    correlation = String(corrRaw);
  }
  return { sinceMs, untilMs, persona, correlation };
}

// ---------------------------------------------------------------------------
// Row normalisation and attribution (pure)

function parseMaybeJson(v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s || !(s.startsWith('{') || s.startsWith('['))) return v;
  try {
    return JSON.parse(s);
  } catch {
    return v;
  }
}

function pushTags(out, raw) {
  const parsed = parseMaybeJson(raw);
  if (!Array.isArray(parsed)) return;
  for (const t of parsed) if (typeof t === 'string' && t && !out.includes(t)) out.push(t);
}

/** request_tags plus tags LiteLLM kept on metadata (either bag). Order preserved, duplicates dropped. */
function collectTags(raw, metadata, litellmMeta) {
  const out = [];
  pushTags(out, raw.request_tags ?? raw.tags);
  pushTags(out, metadata?.tags);
  pushTags(out, litellmMeta?.tags);
  const nested = metadata?.spend_logs_metadata;
  if (nested && typeof nested === 'object') pushTags(out, nested.tags);
  return out;
}

/** One SpendLogs row -> the fields this module reads, metadata/tags parsed, numbers coerced. */
export function normaliseRow(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const metadata = parseMaybeJson(r.metadata);
  const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const litellmMeta = parseMaybeJson(r.litellm_metadata);
  const lite =
    litellmMeta && typeof litellmMeta === 'object' && !Array.isArray(litellmMeta)
      ? litellmMeta
      : {};
  const tags = collectTags(r, meta, lite);
  const num = (v) => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const t = Date.parse(r.startTime || r.start_time || r.created_at || '');
  return {
    id: String(r.request_id || r.id || ''),
    spend: num(r.spend),
    promptTokens: num(r.prompt_tokens),
    completionTokens: num(r.completion_tokens),
    totalTokens: num(r.total_tokens) || num(r.prompt_tokens) + num(r.completion_tokens),
    startMs: Number.isFinite(t) ? t : null,
    model: typeof r.model === 'string' ? r.model : '',
    user: typeof r.user === 'string' ? r.user.trim() : '',
    endUser: typeof r.end_user === 'string' ? r.end_user.trim() : '',
    metadata: meta,
    litellmMetadata: lite,
    tags,
  };
}

export function keyAliasOfRow(row) {
  const a = row.metadata?.user_api_key_alias;
  return typeof a === 'string' && a ? a : null;
}

/** True when the row's key alias, tenant tag or end-user slug names this tenant. */
export function rowMatchesTenant(row, slug) {
  if (!SLUG_RE.test(String(slug || ''))) return false;
  const alias = keyAliasOfRow(row);
  if (alias && (alias === `tenant-${slug}` || alias.startsWith(`tenant-${slug}-`))) return true;
  if (row.tags.includes(`tenant:${slug}`)) return true;
  const keyMeta = row.metadata?.user_api_key_metadata;
  if (keyMeta && typeof keyMeta === 'object' && keyMeta.tenant === slug) return true;
  if (row.user === slug || row.endUser === slug) return true;
  return false;
}

/** Persona id the row belongs to, or null (unattributed). */
export function personaOfRow(row) {
  const fromAgentTag = (v) => {
    if (typeof v !== 'string') return null;
    const m = /^(?:agent|persona):(.+)$/.exec(v.trim());
    if (!m || NON_PERSONA_TAGS.test(m[1])) return null;
    return personaIdOf(m[1]);
  };
  for (const t of row.tags) {
    const p = fromAgentTag(t);
    if (p) return p;
  }
  for (const v of [
    row.endUser,
    row.metadata?.user_api_key_end_user_id,
    row.litellmMetadata?.end_user,
    row.user,
  ]) {
    const p = fromAgentTag(v);
    if (p) return p;
  }
  const mm = /^openclaw\/(.+)$/.exec(row.model);
  if (mm && mm[1] !== 'default') return personaIdOf(mm[1]);
  return null;
}

/**
 * Scheduled-job key of the row (`job:<declaration key>`, `job:heartbeat`, `job:subagent`), or null.
 * A job is not a persona. `bw_cron_job` is the same key when the gateway stamped it without a tag.
 */
export function jobOfRow(row) {
  const fromTag = (v) => {
    if (typeof v !== 'string') return null;
    const m = JOB_TAG_RE.exec(v.trim());
    return m ? m[1] : null;
  };
  for (const t of row.tags || []) {
    const j = fromTag(t);
    if (j) return j;
  }
  const bags = [row.metadata, row.litellmMetadata, row.metadata?.spend_logs_metadata];
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue;
    const tagged = fromTag(bag.job);
    if (tagged) return tagged;
    if (typeof bag.bw_cron_job === 'string' && bag.bw_cron_job.trim()) {
      const id = bag.bw_cron_job.trim().slice(0, 121);
      if (JOB_TAG_RE.test(`job:${id}`)) return id;
    }
  }
  return null;
}

/**
 * Human id of the row, or null. `human:<id>` tags win; a historical end_user of `mm:` / `kc:` /
 * `msteams:` is the same id. The id keeps that prefix so byUser matches end_user. Not a persona.
 */
export function humanOfRow(row) {
  for (const t of row.tags || []) {
    if (typeof t !== 'string') continue;
    const m = HUMAN_TAG_RE.exec(t.trim());
    if (m) return m[1];
  }
  for (const v of [row.endUser, row.user]) {
    if (typeof v === 'string' && HUMAN_END_RE.test(v.trim())) return v.trim();
  }
  return null;
}

/**
 * `agent:` / `job:` / `human:` / `tier:` request tag -> `{ kind, id }`, or null. `agent:unknown` is
 * not a seat. `tier:<id>` is the proxy's opt-in tier tag (an explicit `max` call); `cf_tier:` is not.
 */
export function classifySpendTag(tag) {
  if (typeof tag !== 'string') return null;
  const t = tag.trim();
  const agent = /^(?:agent|persona):(.+)$/.exec(t);
  if (agent) {
    if (NON_PERSONA_TAGS.test(agent[1])) return null;
    const id = personaIdOf(agent[1]);
    return id ? { kind: 'agent', id } : null;
  }
  const tier = TIER_TAG_RE.exec(t);
  if (tier) return { kind: 'tier', id: tier[1] };
  const job = JOB_TAG_RE.exec(t);
  if (job) return { kind: 'job', id: job[1] };
  const human = HUMAN_TAG_RE.exec(t);
  return human ? { kind: 'human', id: human[1] } : null;
}

/** bw_correlation_id of the row, from any of the places the gateway plugin or the sweep stamps it. */
export function correlationOfRow(row) {
  const cands = [
    row.metadata?.spend_logs_metadata?.bw_correlation_id,
    row.metadata?.bw_correlation_id,
    row.litellmMetadata?.bw_correlation_id,
  ];
  for (const c of cands) if (typeof c === 'string' && CORRELATION_RE.test(c)) return c;
  for (const t of row.tags) {
    const m = /^bw_correlation_id:(.+)$/.exec(t);
    if (m && CORRELATION_RE.test(m[1])) return m[1];
  }
  return null;
}

/**
 * Aggregate normalised rows for one tenant over [sinceMs, untilMs], optionally one persona or a
 * correlation-id prefix. Pure; the shape is the route's response body minus the source block.
 */
export function aggregateSpend(
  rows,
  { slug, sinceMs, untilMs, persona = null, correlation = null },
) {
  const out = {
    slug,
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    persona,
    correlation,
    windowSpendUsd: 0,
    requests: 0,
    tokens: { prompt: 0, completion: 0, total: 0 },
    byPersona: {},
    byJob: {},
    byUser: {},
    byCorrelation: {},
    byModel: {},
    byKey: {},
    rows: 0,
  };
  const add = (bucket, key, r) => {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    const b = (bucket[key] ||= { spendUsd: 0, requests: 0 });
    b.spendUsd += r.spend;
    b.requests += 1;
  };
  for (const r of rows) {
    if (r.startMs !== null && (r.startMs < sinceMs || r.startMs > untilMs)) continue;
    if (!rowMatchesTenant(r, slug)) continue;
    const p = personaOfRow(r);
    if (persona && p !== persona) continue;
    const c = correlationOfRow(r);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (correlation && !(c && c.startsWith(correlation))) continue;
    const job = jobOfRow(r);
    const human = humanOfRow(r);
    out.rows += 1;
    out.requests += 1;
    out.windowSpendUsd += r.spend;
    out.tokens.prompt += r.promptTokens;
    out.tokens.completion += r.completionTokens;
    out.tokens.total += r.totalTokens;
    add(out.byPersona, p || 'unattributed', r);
    if (job) add(out.byJob, job, r);
    if (human) add(out.byUser, human, r);
    if (c) add(out.byCorrelation, c, r);
    if (r.model) add(out.byModel, r.model, r);
    const alias = keyAliasOfRow(r);
    if (alias) add(out.byKey, alias, r);
  }
  out.windowSpendUsd = round(out.windowSpendUsd);
  for (const bucket of [
    out.byPersona,
    out.byJob,
    out.byUser,
    out.byCorrelation,
    out.byModel,
    out.byKey,
  ])
    for (const b of Object.values(bucket)) b.spendUsd = round(b.spendUsd);
  return out;
}

// ---------------------------------------------------------------------------
// Bounded window rollup (CTRL-OOM). Each page is folded into cells and discarded. A cell is keyed
// by tenant identity, UTC day, seat, job and model — not by start time, spend amount, prompt or
// correlation id. Correlations are a capped side map (`other` past the cap) so a unique id per
// request cannot split the cell. The cached value is the cell array only. Fleet spend reads those
// cells; it does not rebuild a row per request.

const UNIT = '\u0001';

function createRollup() {
  return {
    cells: new Map(),
    seen: {
      alias: new Set(),
      persona: new Set(),
      job: new Set(),
      human: new Set(),
      model: new Set(),
      correlation: new Set(),
      identity: new Set(),
    },
  };
}

/** Keep a seen value, or `other` once `max` distinct values are already kept. Empty stays empty. */
function capDim(seen, value, max) {
  if (value === null || value === undefined || value === '') return '';
  const v = String(value);
  if (v === OTHER_KEY) return OTHER_KEY;
  if (seen.has(v)) return v;
  if (seen.size >= max) return OTHER_KEY;
  seen.add(v);
  return v;
}

function slugOrEmpty(v) {
  return typeof v === 'string' && SLUG_RE.test(v) ? v : '';
}

function aliasOf(row) {
  const a = keyAliasOfRow(row);
  if (!a) return '';
  return ALIAS_RE.test(a) ? a : OTHER_KEY;
}

function modelOf(row) {
  const m = typeof row.model === 'string' ? row.model : '';
  if (!m) return '';
  return MODEL_RE.test(m) ? m : OTHER_KEY;
}

function identityKey(d) {
  return [d.alias, d.tenantTags.join('\u0002'), d.keyTenant, d.slugUser, d.slugEndUser].join(UNIT);
}

function cellKey(d) {
  return [identityKey(d), d.persona, d.job, d.human, d.model, d.day].join(UNIT);
}

function dimsFrom(row, rollup, untilMs) {
  const keyMeta = row.metadata?.user_api_key_metadata;
  const keyTenant = keyMeta && typeof keyMeta === 'object' ? slugOrEmpty(keyMeta.tenant) : '';
  const tenantTags = (row.tags || [])
    .filter((t) => t.startsWith('tenant:') && t.length <= 80)
    .slice(0, 8);
  let dims = {
    alias: capDim(rollup.seen.alias, aliasOf(row), SPEND_CARDINALITY.maxAliases),
    tenantTags,
    keyTenant,
    slugUser: slugOrEmpty(row.user),
    slugEndUser: slugOrEmpty(row.endUser),
    persona: capDim(rollup.seen.persona, personaOfRow(row) || '', SPEND_CARDINALITY.maxPersonas),
    job: capDim(rollup.seen.job, jobOfRow(row) || '', SPEND_CARDINALITY.maxJobs),
    human: capDim(rollup.seen.human, humanOfRow(row) || '', SPEND_CARDINALITY.maxHumans),
    model: capDim(rollup.seen.model, modelOf(row), SPEND_CARDINALITY.maxModels),
    day: new Date(row.startMs ?? untilMs).toISOString().slice(0, 10),
  };
  const id = identityKey(dims);
  if (!rollup.seen.identity.has(id)) {
    if (rollup.seen.identity.size >= SPEND_CARDINALITY.maxIdentities) {
      dims = {
        ...dims,
        alias: OTHER_KEY,
        tenantTags: [],
        keyTenant: '',
        slugUser: '',
        slugEndUser: '',
      };
    } else {
      rollup.seen.identity.add(id);
    }
  }
  return dims;
}

/** Collapse seat/job/model. Tenant identity and day stay, so tenant totals survive the cell cap. */
function overflowDims(d) {
  return {
    alias: d.alias,
    tenantTags: d.tenantTags,
    keyTenant: d.keyTenant,
    slugUser: d.slugUser,
    slugEndUser: d.slugEndUser,
    persona: d.persona ? OTHER_KEY : '',
    job: d.job ? OTHER_KEY : '',
    human: d.human ? OTHER_KEY : '',
    model: d.model ? OTHER_KEY : '',
    day: d.day,
  };
}

function blankCell(d) {
  return {
    alias: d.alias,
    tenantTags: d.tenantTags,
    keyTenant: d.keyTenant,
    slugUser: d.slugUser,
    slugEndUser: d.slugEndUser,
    persona: d.persona,
    job: d.job,
    human: d.human || '',
    model: d.model,
    day: d.day,
    correlations: {},
    spend: 0,
    requests: 0,
    prompt: 0,
    completion: 0,
    total: 0,
  };
}

/** Add one normalised row into the rollup. Rows outside [sinceMs, untilMs] are ignored. */
export function foldInto(rollup, row, { sinceMs, untilMs }) {
  if (row.startMs !== null && (row.startMs < sinceMs || row.startMs > untilMs)) return;
  let dims = dimsFrom(row, rollup, untilMs);
  let key = cellKey(dims);
  if (!rollup.cells.has(key) && rollup.cells.size >= SPEND_CARDINALITY.maxCells) {
    dims = overflowDims(dims);
    key = cellKey(dims);
    // One overflow cell per tenant identity per day, and no more than maxIdentities of those.
    if (
      !rollup.cells.has(key) &&
      rollup.cells.size >= SPEND_CARDINALITY.maxCells + SPEND_CARDINALITY.maxIdentities
    ) {
      dims = overflowDims({
        ...dims,
        alias: OTHER_KEY,
        tenantTags: [],
        keyTenant: '',
        slugUser: '',
        slugEndUser: '',
        day: 'other',
      });
      key = cellKey(dims);
    }
  }
  let cell = rollup.cells.get(key);
  if (!cell) {
    cell = blankCell(dims);
    rollup.cells.set(key, cell);
  }
  cell.spend += row.spend;
  cell.requests += 1;
  cell.prompt += row.promptTokens;
  cell.completion += row.completionTokens;
  cell.total += row.totalTokens;
  const correlation = correlationOfRow(row);
  if (correlation) {
    const id =
      capDim(rollup.seen.correlation, correlation, SPEND_CARDINALITY.maxCorrelations) || OTHER_KEY;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    const bucket = (cell.correlations[id] ||= {
      spend: 0,
      requests: 0,
      prompt: 0,
      completion: 0,
      total: 0,
    });
    bucket.spend += row.spend;
    bucket.requests += 1;
    bucket.prompt += row.promptTokens;
    bucket.completion += row.completionTokens;
    bucket.total += row.totalTokens;
  }
}

/** Fold normalised rows into a published rollup `{ cells, rowsInWindow }`. `rowsInWindow` counts every input row. */
export function rollupRows(rows, bounds) {
  const rollup = createRollup();
  for (const row of rows) foldInto(rollup, row, bounds);
  return { cells: [...rollup.cells.values()], rowsInWindow: rows.length };
}

function cellMatchesTenant(cell, slug) {
  if (!SLUG_RE.test(String(slug || ''))) return false;
  if (cell.alias && (cell.alias === `tenant-${slug}` || cell.alias.startsWith(`tenant-${slug}-`)))
    return true;
  if (cell.tenantTags.includes(`tenant:${slug}`)) return true;
  if (cell.keyTenant === slug) return true;
  if (cell.slugUser === slug || cell.slugEndUser === slug) return true;
  return false;
}

/**
 * aggregateSpend over rollup cells. Same response shape. On a window that fits in the caps this
 * matches aggregateSpend; past a cap, overflow identifiers are `other` and the totals still add up.
 */
export function aggregateRollup(
  cells,
  { slug, sinceMs, untilMs, persona = null, correlation = null },
) {
  const out = {
    slug,
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    persona,
    correlation,
    windowSpendUsd: 0,
    requests: 0,
    tokens: { prompt: 0, completion: 0, total: 0 },
    byPersona: {},
    byJob: {},
    byUser: {},
    byCorrelation: {},
    byModel: {},
    byKey: {},
    rows: 0,
  };
  const add = (bucket, key, spend, requests) => {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    const b = (bucket[key] ||= { spendUsd: 0, requests: 0 });
    b.spendUsd += spend;
    b.requests += requests;
  };
  const take = (cell, spend, requests, prompt, completion, total, correlationId) => {
    out.rows += requests;
    out.requests += requests;
    out.windowSpendUsd += spend;
    out.tokens.prompt += prompt;
    out.tokens.completion += completion;
    out.tokens.total += total;
    add(out.byPersona, cell.persona || 'unattributed', spend, requests);
    if (cell.job) add(out.byJob, cell.job, spend, requests);
    if (cell.human) add(out.byUser, cell.human, spend, requests);
    if (correlationId) add(out.byCorrelation, correlationId, spend, requests);
    if (cell.model) add(out.byModel, cell.model, spend, requests);
    if (cell.alias) add(out.byKey, cell.alias, spend, requests);
  };
  for (const cell of cells) {
    if (!cellMatchesTenant(cell, slug)) continue;
    if (persona && (cell.persona || null) !== persona) continue;
    const buckets = cell.correlations || {};
    if (correlation) {
      for (const [id, bucket] of Object.entries(buckets)) {
        if (!id.startsWith(correlation)) continue;
        take(
          cell,
          bucket.spend,
          bucket.requests,
          bucket.prompt,
          bucket.completion,
          bucket.total,
          id,
        );
      }
      continue;
    }
    take(cell, cell.spend, cell.requests, cell.prompt, cell.completion, cell.total, null);
    for (const [id, bucket] of Object.entries(buckets))
      add(out.byCorrelation, id, bucket.spend, bucket.requests);
  }
  out.windowSpendUsd = round(out.windowSpendUsd);
  for (const bucket of [
    out.byPersona,
    out.byJob,
    out.byUser,
    out.byCorrelation,
    out.byModel,
    out.byKey,
  ])
    for (const b of Object.values(bucket)) b.spendUsd = round(b.spendUsd);
  return out;
}

// ---------------------------------------------------------------------------

const fmtLitellm = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

export class SpendClient {
  /** { url, key, fetch, now, logsPath, pageSize, maxPages, cacheSeconds, cacheMaxEntries, maxWindowDays, defaultWindowHours, timeoutMs } */
  constructor({ url, key, fetch: fetchImpl = globalThis.fetch, now = Date.now, ...opts } = {}) {
    this.url = String(url || '').replace(/\/$/, '');
    this.key = key || '';
    this.fetch = fetchImpl;
    this.now = now;
    this.cfg = {
      ...SPEND_DEFAULTS,
      ...Object.fromEntries(
        Object.entries(opts).filter(([, v]) => v !== undefined && v !== null && v !== ''),
      ),
    };
    this.cfg.pageSize = Math.min(
      Math.max(Number(this.cfg.pageSize) || SPEND_DEFAULTS.pageSize, 1),
      500,
    );
    this.cfg.maxPages = Math.max(Number(this.cfg.maxPages) || SPEND_DEFAULTS.maxPages, 1);
    this.cfg.cacheMaxEntries = Math.max(
      Number(this.cfg.cacheMaxEntries) || SPEND_DEFAULTS.cacheMaxEntries,
      1,
    );
    this.cache = new Map();
    // One walk at a time (peak memory is one page plus the bounded cells), and callers asking for
    // the same window share it.
    this.inflight = new Map();
    this.queue = Promise.resolve();
    this.stats = { fetches: 0, pages: 0, cacheHits: 0, errors: 0, lastAt: null };
  }

  get enabled() {
    return Boolean(this.url && this.key);
  }

  /** Public description (never the key). */
  describe() {
    return {
      enabled: this.enabled,
      url: this.url || null,
      logsPath: this.cfg.logsPath,
      maxWindowDays: this.cfg.maxWindowDays,
      cacheSeconds: this.cfg.cacheSeconds,
    };
  }

  async fetchPage(sinceMs, untilMs, page) {
    const q = new URLSearchParams({
      start_date: fmtLitellm(sinceMs),
      end_date: fmtLitellm(untilMs),
      page: String(page),
      page_size: String(this.cfg.pageSize),
    });
    let res;
    try {
      res = await this.fetch(`${this.url}${this.cfg.logsPath}?${q}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.key}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (err) {
      throw new HttpError(
        502,
        `llm proxy unreachable: ${String(err?.message || err)
          .replace(this.key, '[redacted]')
          .slice(0, 200)}`,
      );
    }
    const text = await res.text();
    if (!res.ok) throw new HttpError(502, `llm proxy answered ${res.status} on spend logs`);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new HttpError(502, 'llm proxy answered non-JSON on spend logs');
    }
    if (Array.isArray(body)) return { rows: body, totalPages: 1 };
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.logs) ? body.logs : [];
    const totalPages =
      Number(body?.total_pages) || (rows.length >= this.cfg.pageSize ? page + 1 : page);
    return { rows, totalPages };
  }

  /**
   * The window's rollup (`{ cells, truncated, pages, rowsInWindow }`), walked page-at-a-time and
   * cached per window-minute for cacheSeconds. `truncated` when maxPages stopped the walk. The same
   * window shares one walk; walks run one at a time so only one page is ever in flight. `cells` is
   * the bounded aggregate — there is no `rows` array.
   */
  async windowRollup(sinceMs, untilMs) {
    if (!this.enabled)
      throw new HttpError(503, 'tenant spend is not configured (LITELLM_SPEND_KEY)');
    const cacheKey = `${Math.floor(sinceMs / 60_000)}:${Math.floor(untilMs / 60_000)}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      this.stats.cacheHits++;
      return hit.value;
    }
    const pending = this.inflight.get(cacheKey);
    if (pending) return pending;
    const run = this.queue.then(() => this.walk(sinceMs, untilMs, cacheKey));
    this.queue = run.catch(() => {});
    this.inflight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  async walk(sinceMs, untilMs, cacheKey) {
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      this.stats.cacheHits++;
      return hit.value;
    }
    const rollup = createRollup();
    let truncated = false;
    let pages = 0;
    let rowsInWindow = 0;
    try {
      for (let page = 1; ; page++) {
        if (page > this.cfg.maxPages) {
          truncated = true;
          break;
        }
        const { rows: batch, totalPages } = await this.fetchPage(sinceMs, untilMs, page);
        pages++;
        rowsInWindow += batch.length;
        // Fold and forget: the page (text + parsed rows, prompts included) is dropped before the next fetch.
        for (const raw of batch) foldInto(rollup, normaliseRow(raw), { sinceMs, untilMs });
        if (page >= totalPages || batch.length === 0) break;
      }
    } catch (err) {
      this.stats.errors++;
      throw err;
    }
    this.stats.fetches++;
    this.stats.pages += pages;
    this.stats.lastAt = new Date(this.now()).toISOString();
    const value = { cells: [...rollup.cells.values()], truncated, pages, rowsInWindow };
    if (this.cfg.cacheSeconds > 0) {
      const now = this.now();
      for (const [k, v] of this.cache) if (v.expiresAt <= now) this.cache.delete(k);
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, { value, expiresAt: now + this.cfg.cacheSeconds * 1000 });
      while (this.cache.size > this.cfg.cacheMaxEntries)
        this.cache.delete(this.cache.keys().next().value);
    }
    return value;
  }

  /** Window spend of one tenant: the cached rollup projected into the aggregateSpend shape plus a `source` block. */
  async windowSpend(slug, { sinceMs, untilMs, persona = null, correlation = null }) {
    const { cells, truncated, pages, rowsInWindow } = await this.windowRollup(sinceMs, untilMs);
    const out = aggregateRollup(cells, { slug, sinceMs, untilMs, persona, correlation });
    return {
      ...out,
      truncated,
      source: { kind: 'litellm', path: this.cfg.logsPath, pages, rowsInWindow },
      generatedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * The sweep's hook (sweep.js `spend(slug, sinceIso)`): spend since the EPIC started, clamped to the
   * maximum window; null when unconfigured (the spend rules then stay quiet). Errors propagate; the
   * sweep logs and continues.
   */
  async spendForSweep(slug, sinceIso) {
    if (!this.enabled) return null;
    const untilMs = this.now();
    const floor = untilMs - this.cfg.maxWindowDays * DAY;
    const parsed = sinceIso ? Date.parse(sinceIso) : NaN;
    const sinceMs = Number.isFinite(parsed) ? Math.max(parsed, floor) : floor;
    if (sinceMs >= untilMs) return 0;
    const out = await this.windowSpend(slug, { sinceMs, untilMs });
    if (out.truncated) log.warn('window spend truncated', { slug, pages: out.source.pages });
    return out.windowSpendUsd;
  }
}
