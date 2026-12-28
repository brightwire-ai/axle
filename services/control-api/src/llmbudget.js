// LiteLLM budget reconciliation (budget control plane PRD docs/prd/budget-control-plane.md, phase 1: §5.2 layers
// 2 and 5, §8 cards 1-3; B-D1, B-D4, B-D8). The fleet repository is the policy; LiteLLM is enforcement; this
// module is the only writer between the two, so an approved `budget` request (a fleet PR on
// spokes/<slug>/values.yaml) reaches the proxy without a hand sync.
//
//   desired()    fleet `budgets` blocks from `main`: spokes/<slug>/values.yaml per spoke, the hub gateway's
//                values file (LLM_BUDGET_HUB_VALUES_PATH, default hub/agents-values.yaml) for the hub
//   reconcile()  one LiteLLM team per spoke (team_id `axle-tenant-<slug>`, alias `tenant-<slug>`) carrying
//                budgets.monthlyUsd as the team max_budget (30d, resets on the 1st UTC); the spoke's keys
//                (`tenant-<slug>`, `tenant-<slug>-<suffix>`) join it with NO key max_budget, because LiteLLM
//                1.102.0 enforces key and team budgets both (PRD 4.1) and a key cap would be a second cap;
//                one hub team (`axle-hub`) with the shared key (`hub-agents`, no key cap) and per-persona keys
//                (`hub-<persona>`, key cap budgets.principals.agents.<persona> or .agentDefaultUsd, soft_budget
//                at the alert percent so LiteLLM's own soft_budget_crossed / threshold_crossed webhooks fire)
//   alerts()     the spoke-cap thresholds, computed here from team spend: LiteLLM 1.102.0 alerts on a team
//                only once it is already over (team_budget), and a team soft budget reaches no webhook without
//                team.metadata.soft_budget_alerting_emails (PRD 4.1). budget.alert at the first rung,
//                budget.exceeded at 100 %, once per team per budget period, audit + hub chat
//   poll()       the loop behind LLM_BUDGET_SYNC_MODE=auto
//
// Warn-only policy (Casey 2026-10-07: spend is tracked, never a fault): `budgets.hardStop: false` keeps the
// monthly budget as the alert base but sends NO max_budget to LiteLLM (team and keys, hub persona keys
// included): only a soft_budget at the alert percent, and alerts() still posts budget.alert / budget.exceeded.
// A key cap is then dropped at once (no carried-period hold: nothing enforces, so nothing is lifted early).
// `hardStop` absent or true keeps the enforcing cap.
//
// Safety: nothing is ever deleted; unmanaged keys (other aliases, keys already in a team this module does not
// own) are reported, never moved; a key that carries spend in the current period keeps its old cap until its
// own reset (the new team starts at 0 spend, so dropping the key cap mid-month would lift enforcement);
// a spoke without a positive budgets.monthlyUsd is skipped, not zeroed; an empty desired state is refused.
// Only the fields named here are sent to /team/new, /team/update and /key/update; key tokens stay in-process.

import YAML from 'yaml';
import { actorOf } from './auth.js';
import { parseHubServiceKeys, SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { getPath, parseYaml } from './miniyaml.js';

export { parseHubServiceKeys };

export const BUDGET_SYNC_MODES = Object.freeze(['off', 'manual', 'auto']);
export const BUDGET_DURATION = '30d';
export const BUDGET_DURATIONS = Object.freeze(['1d', '7d', '30d']);
export const EXHAUSTION_MODES = Object.freeze(['block', 'warn-only', 'throttle']);
export const BUDGET_TARGET_KINDS = Object.freeze(['spoke', 'hub', 'agent', 'job', 'user']);
export const SPOKE_TEAM_PREFIX = 'axle-tenant-';
export const HUB_TEAM_ID = 'axle-hub';
export const HUB_TEAM_ALIAS = 'hub';
export const MANAGED_BY = 'axle-control-api';
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const HUMAN_ID_RE =
  /^(?:(?:kc|mm|msteams):[A-Za-z0-9@._:+-]{1,180}|email:[^\s]{1,180}|[A-Za-z0-9@._:+-]{1,180})$/;
const SUFFIX_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const EPS = 1e-6;

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const same = (a, b) =>
  a === null || a === undefined
    ? b === null || b === undefined
    : b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < EPS;
const positive = (v) => {
  const n = num(v);
  return n !== null && n > 0 && n <= 1_000_000 ? n : null;
};

export function spokeTeamId(slug) {
  return `${SPOKE_TEAM_PREFIX}${slug}`;
}

/**
 * The top-level `budgets:` block of a fleet values file, parsed on its own: hub and spoke values files carry
 * constructs the minimal YAML reader does not need to understand elsewhere, and only this block matters here.
 * Returns {} when the file has no such block.
 */
export function readBudgetsBlock(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^budgets:\s*(#.*)?$/.test(l));
  if (start < 0) return {};
  const out = ['budgets:'];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^[^\s#]/.test(l)) break; // next top-level key
    out.push(l);
  }
  try {
    const doc = YAML.parse(out.join('\n'));
    if (doc && typeof doc.budgets === 'object' && doc.budgets && !Array.isArray(doc.budgets)) {
      return doc.budgets;
    }
  } catch {
    // Fallback to minimal YAML reader for legacy syntax.
  }
  const b = getPath(parseYaml(out.join('\n')), 'budgets');
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}

/**
 * Replace or append the top-level `budgets:` block in a fleet values YAML file without disturbing other sections.
 */
export function updateBudgetsYaml(text, mutate) {
  const src = String(text || '');
  const current = readBudgetsBlock(src);
  const next = mutate(structuredClone(current && typeof current === 'object' ? current : {}));
  const rendered = YAML.stringify({ budgets: next }, { lineWidth: 120 }).trimEnd();
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => /^budgets:\s*(#.*)?$/.test(l));
  if (start < 0) {
    const trimmed = src.trimEnd();
    return trimmed ? `${trimmed}\n\n${rendered}\n` : `${rendered}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[^\s#]/.test(lines[i])) {
      end = i;
      break;
    }
  }
  // Keep trailing blank lines between sections intact if the block ran into another section.
  let trimEnd = end;
  while (trimEnd > start + 1 && lines[trimEnd - 1].trim() === '') trimEnd -= 1;
  const before = lines.slice(0, start);
  const after = lines.slice(trimEnd);
  return [...before, ...rendered.split('\n'), ...after].join('\n').replace(/\n*$/, '\n');
}

function parsePrincipalMap(raw, keyRe) {
  const out = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, usd] of Object.entries(raw)) {
      if (keyRe.test(id) && positive(usd) !== null) out[id] = positive(usd);
    }
  }
  return out;
}

/**
 * Normalised policy from a `budgets` block. The alert percent is the first `ladder` rung (PRD 5.2; the phase-1
 * schema), else the legacy `softAlertPercent`, else the default; always 1..99 so the soft budget stays under
 * the cap (LiteLLM refuses soft_budget >= max_budget on teams).
 */
export function normaliseBudgets(b, { defaultAlertPercent = 80 } = {}) {
  const block = b && typeof b === 'object' ? b : {};
  const pct = (v) => {
    const n = num(v);
    return n !== null && n >= 1 && n <= 99 ? n : null;
  };
  const ladder = Array.isArray(block.ladder)
    ? block.ladder
        .map((r) => pct(r && typeof r === 'object' ? r.at : r))
        .filter((n) => n !== null)
        .sort((x, y) => x - y)
    : [];
  const alertPercent = ladder[0] ?? pct(block.softAlertPercent) ?? pct(defaultAlertPercent) ?? 80;
  const rawEx =
    typeof block.onExhaustion === 'string' ? block.onExhaustion.trim().toLowerCase() : '';
  const hardStop = rawEx === 'warn-only' ? false : block.hardStop !== false;
  const onExhaustion = EXHAUSTION_MODES.includes(rawEx) ? rawEx : hardStop ? 'block' : 'warn-only';
  const p = block.principals && typeof block.principals === 'object' ? block.principals : {};
  const agents = parsePrincipalMap(p.agents, PERSONA_RE);
  const jobs = parsePrincipalMap(p.jobs, JOB_ID_RE);
  const humans = parsePrincipalMap(p.humans, HUMAN_ID_RE);
  const agentDefaultUsd = positive(p.agentDefaultUsd);
  const perCronDailyUsd = positive(p.perCronDailyUsd);
  const humanDefaultUsd = positive(p.humanDefaultUsd);
  const serviceKeys = parseHubServiceKeys(block.serviceKeys, { strict: false });
  return {
    monthlyUsd: positive(block.monthlyUsd),
    alertPercent,
    hardStop,
    onExhaustion,
    agentDefaultUsd,
    agents,
    principals: {
      agentDefaultUsd,
      agents,
      perCronDailyUsd,
      jobs,
      humanDefaultUsd,
      humans,
    },
    ...(Object.keys(serviceKeys).length ? { serviceKeys } : {}),
  };
}

/** Soft budget at `pct` % of `cap`, or null when it would not sit strictly under the cap. */
export function softBudgetFor(cap, pct) {
  if (cap === null || cap === undefined) return null;
  const s = round2((Number(cap) * Number(pct)) / 100);
  return s > 0 && s < Number(cap) ? s : null;
}

/** Soft budget for a policy: under the cap when it enforces, else simply `pct` % of the (warn-only) budget. */
export function softFor(usd, pct, hardStop) {
  if (hardStop) return softBudgetFor(usd, pct);
  if (usd === null || usd === undefined) return null;
  const s = round2((Number(usd) * Number(pct)) / 100);
  return s > 0 ? s : null;
}

/** The soft budget LiteLLM enforces for a key row: the key column, else its budget-table row (1.102.0 view). */
export function keySoftBudget(row) {
  return num(row?.soft_budget) ?? num(row?.litellm_budget_table?.soft_budget);
}

/** The hard cap LiteLLM enforces for a key row: the key column and/or its budget-table row (1.102.0 view). */
export function keyMaxBudget(row) {
  const k = num(row?.max_budget);
  const t = num(row?.litellm_budget_table?.max_budget);
  if (k !== null && t !== null) return Math.min(k, t);
  return k ?? t;
}

/** True for persistent hub key aliases (excludes spoke `tenant-*` and ephemeral per-run `runner-*` keys). */
export function isHubKeyAlias(alias) {
  return (
    typeof alias === 'string' &&
    alias.length > 0 &&
    !alias.startsWith('tenant-') &&
    !alias.startsWith('runner-')
  );
}

/** Resolve one hub service key policy against the hub team defaults. */
function resolveServiceKeyPolicy(entry, team) {
  if (!entry || !team) return null;
  const monthlyUsd = positive(entry.monthlyUsd);
  if (monthlyUsd === null) return null;
  const hardStop =
    entry.onExhaustion === 'warn-only'
      ? false
      : typeof entry.hardStop === 'boolean'
        ? entry.hardStop
        : team.hardStop !== false;
  const alertPercent =
    entry.alertPercent !== null && entry.alertPercent !== undefined
      ? entry.alertPercent
      : team.alertPercent;
  return {
    monthlyUsd,
    alertPercent,
    hardStop,
    maxBudget: hardStop ? monthlyUsd : null,
    softBudget: softFor(monthlyUsd, alertPercent, hardStop),
  };
}

/**
 * Which desired team a key alias belongs to. Spoke keys are `tenant-<slug>` or `tenant-<slug>-<suffix>`; the
 * longest known slug wins (`tenant-tenant-a-energy` is tenant-a-energy's, not a suffix of a spoke `tenant-a`). Hub keys
 * are the explicitly declared service keys, the shared aliases and `<personaPrefix><persona>`. Null for anything else.
 */
export function classifyAlias(
  alias,
  { spokeSlugs = [], hubShared = [], hubService = [], personaPrefix = 'hub-', exclude = [] } = {},
) {
  if (typeof alias !== 'string' || !alias) return null;
  // Explicitly declared hub service keys (e.g. reviewer, mcp-image-gen) reconcile budgets independently
  // of `exclude` (which protects model-allowlist sync in llmproxy.js). Runner and tenant keys never match.
  if (isHubKeyAlias(alias) && hubService.includes(alias)) {
    return { kind: 'hub-service', teamId: HUB_TEAM_ID };
  }
  if (exclude.includes(alias)) return null;
  if (hubShared.includes(alias)) return { kind: 'hub-shared', teamId: HUB_TEAM_ID };
  if (alias.startsWith('tenant-')) {
    const rest = alias.slice('tenant-'.length);
    const match = [...spokeSlugs]
      .sort((a, b) => b.length - a.length)
      .find(
        (s) => rest === s || (rest.startsWith(`${s}-`) && SUFFIX_RE.test(rest.slice(s.length + 1))),
      );
    return match ? { kind: 'spoke', slug: match, teamId: spokeTeamId(match) } : null;
  }
  if (personaPrefix && alias.startsWith(personaPrefix)) {
    const persona = alias.slice(personaPrefix.length);
    if (PERSONA_RE.test(persona)) return { kind: 'hub-persona', persona, teamId: HUB_TEAM_ID };
  }
  return null;
}

/** Budget period of a team or key row, for alert de-duplication: its reset instant, else the UTC month. */
export function periodOf(row, now) {
  const t = Date.parse(row?.budget_reset_at || '');
  if (Number.isFinite(t)) return new Date(t).toISOString();
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export class BudgetReconciler {
  /** `llmproxy` is the LlmProxy instance: its transport (admin key, 502 mapping) and key listing are reused. */
  constructor({
    llmproxy,
    github = null,
    audit = null,
    chat = null,
    config = {},
    now = Date.now,
  } = {}) {
    this.llm = llmproxy;
    this.github = github;
    this.audit = audit;
    this.chat = chat;
    this.now = now;
    const c = config || {};
    this.cfg = {
      syncMode: BUDGET_SYNC_MODES.includes(c.syncMode) ? c.syncMode : 'off',
      syncSeconds: Math.max(60, Number(c.syncSeconds) || 300),
      alertPercent:
        Number(c.alertPercent) >= 1 && Number(c.alertPercent) <= 99 ? Number(c.alertPercent) : 80,
      fleet: {
        repo: c.fleet?.repo || '',
        base: c.fleet?.base || 'main',
        spokesPath: c.fleet?.spokesPath || 'spokes',
        hubValuesPath: c.fleet?.hubValuesPath || 'hub/agents-values.yaml',
      },
      hubShared:
        Array.isArray(c.hubSharedAliases) && c.hubSharedAliases.length
          ? c.hubSharedAliases
          : ['hub-agents'],
      hubServiceKeys: parseHubServiceKeys(c.hubServiceKeys || {}, { strict: false }),
      personaPrefix: typeof c.hubPersonaPrefix === 'string' ? c.hubPersonaPrefix : 'hub-',
      exclude: Array.isArray(c.excludeAliases) ? c.excludeAliases : ['reviewer'],
      cacheSeconds: Math.max(0, Number(c.cacheSeconds ?? 60) || 0),
      keyCapAlertCooldownSeconds: Math.min(
        Math.max(Number(c.keyCapAlertCooldownSeconds) || 21_600, 60),
        604_800,
      ),
      hubSlug: c.hubSlug || 'hub',
    };
    this.cache = null;
    this.running = false;
    this.alerted = new Set(); // `${teamId}|${period}|${threshold}` already recorded
    this.keyCapAlertedAt = new Map(); // `${HUB_TEAM_ID}|key-capped|${alias}|${period}|${cap}` -> ms
    this.lastRun = null;
  }

  get enabled() {
    return Boolean(this.llm?.enabled && this.github && this.cfg.fleet.repo);
  }

  get autoSync() {
    return this.enabled && this.cfg.syncMode === 'auto';
  }

  // ---- policy -------------------------------------------------------------------------------

  async readFleetFile(path) {
    try {
      return await this.github.getFile(this.cfg.fleet.repo, path, this.cfg.fleet.base);
    } catch (err) {
      log.warn('fleet budgets read failed', { path, error: err.message });
      throw new HttpError(503, 'fleet budgets unavailable', {
        reason: `fleet repository read failed (${path})`,
      });
    }
  }

  /**
   * Desired teams from the fleet on `main` (cached cacheSeconds). 503 when the fleet cannot be read (the
   * reconciler never guesses); a spoke whose values file is missing, unreadable or has no positive
   * budgets.monthlyUsd is listed under `skipped` and its keys are left alone.
   */
  async desired() {
    const now = this.now();
    if (this.cache && this.cache.exp > now) return this.cache.value;
    if (!this.enabled)
      throw new HttpError(503, 'budget reconcile not configured', {
        reason: 'LITELLM_ADMIN_KEY, GitHub App or FLEET_REPO missing',
      });
    const { repo, base, spokesPath, hubValuesPath } = this.cfg.fleet;
    let entries;
    try {
      entries = await this.github.listDirectory(repo, spokesPath, base);
    } catch (err) {
      log.warn('fleet spokes listing failed', { error: err.message });
      throw new HttpError(503, 'fleet budgets unavailable', {
        reason: `cannot list ${spokesPath}/ on ${repo}@${base}`,
      });
    }
    if (!Array.isArray(entries))
      throw new HttpError(503, 'fleet budgets unavailable', {
        reason: `${spokesPath}/ missing on ${repo}@${base}`,
      });
    const slugs = entries
      .filter((e) => e.type === 'dir' && SLUG_RE.test(e.name))
      .map((e) => e.name)
      .sort();
    const teams = [];
    const skipped = [];
    const opts = { defaultAlertPercent: this.cfg.alertPercent };
    for (const slug of slugs) {
      const path = `${spokesPath}/${slug}/values.yaml`;
      const file = await this.readFleetFile(path);
      if (!file) {
        skipped.push({ slug, reason: `${path} missing` });
        continue;
      }
      let b;
      try {
        b = normaliseBudgets(readBudgetsBlock(file.text), opts);
      } catch (err) {
        skipped.push({ slug, reason: `budgets block unreadable: ${err.message}`.slice(0, 200) });
        continue;
      }
      if (b.monthlyUsd === null) {
        skipped.push({ slug, reason: 'no positive budgets.monthlyUsd' });
        continue;
      }
      teams.push({
        teamId: spokeTeamId(slug),
        alias: `tenant-${slug}`,
        kind: 'spoke',
        slug,
        budgetUsd: b.monthlyUsd,
        hardStop: b.hardStop,
        onExhaustion: b.onExhaustion,
        maxBudget: b.hardStop ? b.monthlyUsd : null,
        softBudget: softFor(b.monthlyUsd, b.alertPercent, b.hardStop),
        alertPercent: b.alertPercent,
        principals: b.principals,
        source: { path, sha: file.sha || null },
      });
    }
    let hub = null;
    const hubFile = await this.readFleetFile(hubValuesPath);
    if (!hubFile) skipped.push({ slug: this.cfg.hubSlug, reason: `${hubValuesPath} missing` });
    else {
      try {
        const b = normaliseBudgets(readBudgetsBlock(hubFile.text), opts);
        if (b.monthlyUsd === null)
          skipped.push({ slug: this.cfg.hubSlug, reason: 'no positive budgets.monthlyUsd' });
        else {
          hub = {
            teamId: HUB_TEAM_ID,
            alias: HUB_TEAM_ALIAS,
            kind: 'hub',
            slug: this.cfg.hubSlug,
            budgetUsd: b.monthlyUsd,
            hardStop: b.hardStop,
            onExhaustion: b.onExhaustion,
            maxBudget: b.hardStop ? b.monthlyUsd : null,
            softBudget: softFor(b.monthlyUsd, b.alertPercent, b.hardStop),
            alertPercent: b.alertPercent,
            agentDefaultUsd: b.agentDefaultUsd,
            agents: b.agents,
            serviceKeys: {
              ...this.cfg.hubServiceKeys,
              ...(b.serviceKeys || {}),
            },
            principals: b.principals,
            source: { path: hubValuesPath, sha: hubFile.sha || null },
          };
          teams.push(hub);
        }
      } catch (err) {
        skipped.push({
          slug: this.cfg.hubSlug,
          reason: `budgets block unreadable: ${err.message}`.slice(0, 200),
        });
      }
    }
    const value = {
      teams,
      hub,
      skipped,
      spokeSlugs: slugs,
      fetchedAt: new Date(now).toISOString(),
    };
    this.cache = { value, exp: now + this.cfg.cacheSeconds * 1000 };
    return value;
  }

  // ---- LiteLLM reads ------------------------------------------------------------------------

  /** /team/info for one team id; null when LiteLLM has no such team (404). Other failures are 502. */
  async teamInfo(teamId) {
    const res = await this.llm.request('GET', `/team/info?team_id=${encodeURIComponent(teamId)}`, {
      raw: true,
    });
    if (res.status === 404) return null;
    if (!res.ok)
      throw new HttpError(502, 'llm-proxy unavailable', {
        upstream: { path: '/team/info', status: res.status },
      });
    let j;
    try {
      j = await res.json();
    } catch {
      throw new HttpError(502, 'llm-proxy unavailable', {
        upstream: { path: '/team/info', status: res.status, reason: 'invalid json' },
      });
    }
    const t = j?.team_info && typeof j.team_info === 'object' ? j.team_info : null;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    return t && t.team_id ? t : null;
  }

  // ---- plan ---------------------------------------------------------------------------------

  /** Team drift: the body to send (null when in sync) and a per-field change list. */
  teamPlan(want, have) {
    const metadata = {
      ...(have?.metadata && typeof have.metadata === 'object' ? have.metadata : {}),
      axle_managed_by: MANAGED_BY,
      axle_kind: want.kind,
      axle_slug: want.slug,
    };
    if (!have) {
      return {
        action: 'create',
        body: {
          team_id: want.teamId,
          team_alias: want.alias,
          max_budget: want.maxBudget,
          soft_budget: want.softBudget,
          budget_duration: BUDGET_DURATION,
          models: [],
          metadata,
        },
        changes: {
          maxBudget: { from: null, to: want.maxBudget },
          softBudget: { from: null, to: want.softBudget },
          budgetDuration: { from: null, to: BUDGET_DURATION },
        },
      };
    }
    const changes = {};
    const body = { team_id: want.teamId };
    if (!same(have.max_budget, want.maxBudget))
      changes.maxBudget = { from: num(have.max_budget), to: want.maxBudget };
    if (!same(have.soft_budget, want.softBudget))
      changes.softBudget = { from: num(have.soft_budget), to: want.softBudget };
    if (have.budget_duration !== BUDGET_DURATION)
      changes.budgetDuration = { from: have.budget_duration ?? null, to: BUDGET_DURATION };
    if (have.team_alias !== want.alias)
      changes.alias = { from: have.team_alias ?? null, to: want.alias };
    const hm = have.metadata && typeof have.metadata === 'object' ? have.metadata : {};
    if (
      hm.axle_managed_by !== MANAGED_BY ||
      hm.axle_kind !== want.kind ||
      hm.axle_slug !== want.slug
    )
      changes.metadata = {
        from: null,
        to: { axle_managed_by: MANAGED_BY, axle_kind: want.kind, axle_slug: want.slug },
      };
    if (!Object.keys(changes).length) return { action: 'none', body: null, changes };
    // max_budget and soft_budget travel together: LiteLLM validates each against the other's stored value.
    if (changes.maxBudget || changes.softBudget)
      Object.assign(body, { max_budget: want.maxBudget, soft_budget: want.softBudget });
    if (changes.budgetDuration) body.budget_duration = BUDGET_DURATION;
    if (changes.alias) body.team_alias = want.alias;
    if (changes.metadata) body.metadata = metadata; // /team/update replaces metadata: send the merged object
    return { action: 'update', body, changes };
  }

  /** Key drift against its team's policy; `ownTeamIds` are the teams this module owns. */
  keyPlan(row, cls, team, ownTeamIds) {
    const alias = row.key_alias;
    const now = this.now();
    const haveTeam = typeof row.team_id === 'string' && row.team_id ? row.team_id : null;
    if (haveTeam && haveTeam !== cls.teamId && !ownTeamIds.has(haveTeam)) {
      return {
        alias,
        teamId: cls.teamId,
        action: 'conflict',
        changes: {},
        note: `key is in team ${haveTeam}, which the reconciler does not own; not moved`,
      };
    }
    let enforce = team.hardStop !== false;
    let wantCap = null;
    let wantSoft = null;
    let wantDuration = null;
    let keyPolicy = false;
    if (cls.kind === 'hub-persona') {
      const usd = team.agents?.[cls.persona] ?? team.agentDefaultUsd ?? undefined; // undefined: no policy, cap untouched
      if (usd === undefined) wantCap = undefined;
      else {
        keyPolicy = true;
        wantCap = enforce ? usd : null;
        wantSoft = softFor(usd, team.alertPercent, enforce);
        wantDuration = BUDGET_DURATION;
      }
    } else if (cls.kind === 'hub-service') {
      const pol = resolveServiceKeyPolicy(team.serviceKeys?.[alias], team);
      if (!pol) wantCap = undefined;
      else {
        keyPolicy = true;
        enforce = pol.hardStop;
        wantCap = pol.maxBudget;
        wantSoft = pol.softBudget;
        wantDuration = BUDGET_DURATION;
      }
    }
    const changes = {};
    const body = { key: row.token };
    const notes = [];
    if (haveTeam !== cls.teamId) {
      changes.teamId = { from: haveTeam, to: cls.teamId };
      body.team_id = cls.teamId;
    }
    const haveCap = num(row.max_budget);
    if (wantCap !== undefined && !same(haveCap, wantCap)) {
      const resetAt = Date.parse(row.budget_reset_at || '');
      const carrying =
        enforce &&
        wantCap === null &&
        haveCap !== null &&
        (num(row.spend) || 0) > 0 &&
        Number.isFinite(resetAt) &&
        resetAt > now;
      if (carrying)
        notes.push(
          `key cap ${haveCap} kept until ${new Date(resetAt).toISOString()}: the key carries ${round2(num(row.spend))} USD this period and the team counts from 0`,
        );
      else {
        changes.maxBudget = { from: haveCap, to: wantCap };
        body.max_budget = wantCap;
      }
    }
    if (keyPolicy) {
      if (!same(keySoftBudget(row), wantSoft)) {
        changes.softBudget = { from: keySoftBudget(row), to: wantSoft };
        body.soft_budget = wantSoft;
      }
      if (wantDuration && row.budget_duration !== wantDuration) {
        changes.budgetDuration = { from: row.budget_duration ?? null, to: wantDuration };
        body.budget_duration = wantDuration;
      }
    }
    // 1.102.0 view: a budget-table max_budget stands in for a null key cap, so clearing the column would not
    // clear the cap. Reported, never rewritten (the budget row can be shared).
    if (wantCap === null && num(row.litellm_budget_table?.max_budget) !== null)
      notes.push(
        `its budget-table row still caps this key at ${num(row.litellm_budget_table.max_budget)} USD`,
      );
    const out = {
      alias,
      teamId: cls.teamId,
      kind: cls.kind,
      action: Object.keys(changes).length ? 'update' : 'none',
      changes,
      body: Object.keys(changes).length ? body : null,
    };
    if (notes.length) out.note = notes.join('; ');
    return out;
  }

  // ---- reconcile ----------------------------------------------------------------------------

  /**
   * Plan (dryRun) or apply the fleet budgets onto LiteLLM teams and keys. `slugs` narrows to some teams (the
   * hub team is `hub`). Audits `llmproxy.budget.team` / `llmproxy.budget.key` per applied change and one
   * `llmproxy.budget.reconciled` summary (the automatic path only when something changed or failed); an
   * applying run also records the thresholds (alerts()). A dry run writes nothing, audit included.
   */
  async reconcile({ dryRun = false, slugs = null, auto = false } = {}, principal = null) {
    if (this.running) throw new HttpError(409, 'budget reconcile in progress');
    if (!dryRun && this.cfg.syncMode === 'off')
      throw new HttpError(409, 'budget reconcile is off (LLM_BUDGET_SYNC_MODE=off); dry-run only');
    this.running = true;
    try {
      const want = await this.desired();
      if (!want.teams.length)
        throw new HttpError(
          409,
          'no spoke or hub budgets found in the fleet; refusing to reconcile',
          { skipped: want.skipped },
        );
      const filter = Array.isArray(slugs) && slugs.length ? new Set(slugs) : null;
      const teams = want.teams.filter((t) => !filter || filter.has(t.slug));
      const ownTeamIds = new Set(want.teams.map((t) => t.teamId));
      const actor = principal ? actorOf(principal) : 'control-api';
      const at = new Date(this.now()).toISOString();
      const result = {
        dryRun: Boolean(dryRun),
        syncMode: this.cfg.syncMode,
        teams: [],
        keys: [],
        skipped: want.skipped,
        checked: 0,
        changed: 0,
        failed: 0,
        at,
      };
      const byTeam = new Map();
      for (const t of teams) {
        let have;
        try {
          have = await this.teamInfo(t.teamId);
        } catch (err) {
          result.teams.push({
            teamId: t.teamId,
            alias: t.alias,
            slug: t.slug,
            action: 'error',
            error: err.message,
          });
          result.failed += 1;
          continue;
        }
        const p = this.teamPlan(t, have);
        const entry = {
          teamId: t.teamId,
          alias: t.alias,
          slug: t.slug,
          kind: t.kind,
          action: p.action,
          changes: p.changes,
          budgetUsd: t.budgetUsd ?? t.maxBudget,
          hardStop: t.hardStop !== false,
          maxBudget: t.maxBudget,
          softBudget: t.softBudget,
          alertPercent: t.alertPercent,
          spend: num(have?.spend),
          budgetResetAt: have?.budget_reset_at ?? null,
          source: t.source,
        };
        result.checked += 1;
        let ready = Boolean(have) || dryRun;
        if (p.action !== 'none') {
          if (dryRun) result.changed += 1;
          else {
            try {
              await this.llm.request('POST', p.action === 'create' ? '/team/new' : '/team/update', {
                body: p.body,
              });
              result.changed += 1;
              ready = true;
              if (this.audit)
                await this.audit.append({
                  slug: t.slug,
                  event: 'llmproxy.budget.team',
                  actor,
                  subject: t.alias,
                  data: {
                    teamId: t.teamId,
                    action: p.action,
                    changes: p.changes,
                    source: t.source,
                  },
                });
            } catch (err) {
              entry.error = err instanceof HttpError ? err.message : 'team write failed';
              entry.upstreamStatus = err?.details?.upstream?.status ?? null;
              result.failed += 1;
              ready = Boolean(have);
              log.warn('llm-proxy team write failed', {
                teamId: t.teamId,
                action: p.action,
                error: err.message,
              });
            }
          }
        }
        result.teams.push(entry);
        if (ready) byTeam.set(t.teamId, t);
      }
      const rows = await this.llm.listKeyRows();
      const appliedCaps = new Map();
      const classOpts = {
        spokeSlugs: want.spokeSlugs,
        hubShared: this.cfg.hubShared,
        hubService: Object.keys(want.hub?.serviceKeys || {}),
        personaPrefix: this.cfg.personaPrefix,
        exclude: this.cfg.exclude,
      };
      for (const row of rows) {
        const cls = classifyAlias(row.key_alias, classOpts);
        if (!cls) continue;
        const team = want.teams.find((t) => t.teamId === cls.teamId);
        if (!team || (filter && !filter.has(team.slug))) continue; // skipped spoke, or narrowed out
        if (!byTeam.has(cls.teamId)) {
          result.keys.push({
            alias: row.key_alias,
            teamId: cls.teamId,
            kind: cls.kind,
            action: 'blocked',
            note: 'team not available; key left as is',
          });
          continue;
        }
        const p = this.keyPlan(row, cls, team, ownTeamIds);
        const { body, ...entry } = p;
        result.checked += 1;
        if (p.action === 'update') {
          if (dryRun) result.changed += 1;
          else if (typeof row.token !== 'string' || !row.token) {
            entry.error = 'key row has no token reference';
            result.failed += 1;
          } else {
            try {
              await this.llm.request('POST', '/key/update', { body });
              if ('max_budget' in body) appliedCaps.set(row.token, body.max_budget);
              result.changed += 1;
              if (this.audit)
                await this.audit.append({
                  slug: team.slug,
                  event: 'llmproxy.budget.key',
                  actor,
                  subject: row.key_alias,
                  data: {
                    alias: row.key_alias,
                    teamId: cls.teamId,
                    kind: cls.kind,
                    changes: p.changes,
                  },
                });
            } catch (err) {
              entry.error = err instanceof HttpError ? err.message : 'key update failed';
              entry.upstreamStatus = err?.details?.upstream?.status ?? null;
              result.failed += 1;
              log.warn('llm-proxy key budget update failed', {
                alias: row.key_alias,
                error: err.message,
              });
            }
          }
        }
        result.keys.push(entry);
      }
      result.teams.sort((a, b) => a.teamId.localeCompare(b.teamId));
      result.keys.sort((a, b) => a.alias.localeCompare(b.alias));
      if (!dryRun && this.audit && (!auto || result.changed > 0 || result.failed > 0)) {
        await this.audit.append({
          slug: this.cfg.hubSlug,
          event: 'llmproxy.budget.reconciled',
          actor,
          subject: 'budgets',
          data: {
            auto: Boolean(auto),
            checked: result.checked,
            changed: result.changed,
            failed: result.failed,
            teams: result.teams.filter((t) => t.action !== 'none').map((t) => t.teamId),
            keys: result.keys.filter((k) => k.action === 'update').map((k) => k.alias),
          },
        });
      }
      if (!dryRun) {
        const teamAlerts = await this.alerts(result.teams);
        const includeHub = !filter || filter.has(this.cfg.hubSlug);
        const svcAlerts = includeHub ? await this.serviceKeyAlerts(rows, want.hub) : [];
        const cappedAlerts = includeHub ? await this.keyCappedAlerts(rows, { appliedCaps }) : [];
        result.alerts = [...teamAlerts, ...svcAlerts, ...cappedAlerts];
        this.lastRun = {
          at,
          changed: result.changed,
          failed: result.failed,
          alerts: result.alerts.length,
        };
      }
      return result;
    } finally {
      this.running = false;
    }
  }

  // ---- thresholds ---------------------------------------------------------------------------

  /** True when this threshold was already recorded for the team's period (memory, then the audit stream). */
  async alreadyAlerted(slug, key, event) {
    if (this.alerted.has(key)) return true;
    if (!this.audit?.list) return false;
    try {
      const rows = await this.audit.list(slug, { event, limit: 200 });
      if (rows.some((r) => r?.data?.source === 'control-api' && r?.data?.alertKey === key)) {
        this.alerted.add(key);
        return true;
      }
    } catch (err) {
      log.warn('budget alert de-dup lookup failed', { slug, error: err.message });
    }
    return false;
  }

  /**
   * Spoke-cap and hub-cap thresholds from team spend: budget.alert at the team's alert percent, budget.exceeded
   * at 100 %; the highest crossed rung only, once per team per period; audit on the team's stream + hub chat.
   * `teams` are reconcile() entries (spend and reset read in the same pass). Never throws.
   */
  async alerts(teams) {
    const out = [];
    for (const t of teams || []) {
      const base = t.budgetUsd ?? t.maxBudget; // the monthly budget, enforced or warn-only
      if (t.spend === null || t.spend === undefined || !(base > 0)) continue;
      const percent = (t.spend / base) * 100;
      const threshold = percent >= 100 ? 100 : percent >= t.alertPercent ? t.alertPercent : null;
      if (threshold === null) continue;
      const period = periodOf({ budget_reset_at: t.budgetResetAt }, this.now());
      const alertKey = `${t.teamId}|${period}|${threshold}`;
      const event = threshold === 100 ? 'budget.exceeded' : 'budget.alert';
      try {
        if (await this.alreadyAlerted(t.slug, alertKey, event)) continue;
        const data = {
          source: 'control-api',
          alertKey,
          teamId: t.teamId,
          teamAlias: t.alias,
          spend: round2(t.spend),
          maxBudget: base,
          hardStop: t.hardStop !== false,
          percent: round2(percent),
          threshold,
          period,
          budgetResetAt: t.budgetResetAt,
        };
        const rec = this.audit
          ? await this.audit.append({
              slug: t.slug,
              event,
              actor: 'control-api',
              subject: t.alias,
              data,
            })
          : null;
        this.alerted.add(alertKey);
        out.push({ teamId: t.teamId, event, threshold, percent: data.percent });
        if (this.chat?.enabled) {
          const icon = event === 'budget.exceeded' ? ':rotating_light:' : ':warning:';
          const who = t.kind === 'hub' ? 'the **hub**' : `tenant **${t.slug}**`;
          const reset = t.budgetResetAt ? ` Resets ${String(t.budgetResetAt).slice(0, 10)}.` : '';
          const mode = t.hardStop === false ? ' Warning only: nothing is stopped.' : '';
          const msg = `${icon} **${event}** for ${who}: ${data.spend} of ${base} USD this period (${Math.floor(data.percent)} %, threshold ${threshold} %).${mode}${reset}${rec ? ` Audit ${rec.id}.` : ''}`;
          this.chat.post(msg, { audit: rec?.id, slug: t.slug }).catch(() => {});
        }
      } catch (err) {
        log.warn('budget alert failed', { teamId: t.teamId, error: err.message });
      }
    }
    return out;
  }

  /**
   * Soft-alert and 100%-exceeded thresholds for declared hub service keys (e.g. reviewer, mcp-image-gen),
   * using the same per-period de-duplication and warn-only wording as team alerts. Never throws.
   */
  async serviceKeyAlerts(rows, hub) {
    const out = [];
    const serviceKeys = hub?.serviceKeys;
    if (!serviceKeys || !Object.keys(serviceKeys).length) return out;
    const byAlias = new Map();
    for (const row of rows || []) {
      if (isHubKeyAlias(row?.key_alias)) byAlias.set(row.key_alias, row);
    }
    for (const alias of Object.keys(serviceKeys).sort()) {
      const row = byAlias.get(alias);
      if (!row) continue;
      const pol = resolveServiceKeyPolicy(serviceKeys[alias], hub);
      const spend = num(row.spend);
      if (!pol || spend === null || !(pol.monthlyUsd > 0)) continue;
      const percent = (spend / pol.monthlyUsd) * 100;
      const threshold =
        percent >= 100 ? 100 : percent >= pol.alertPercent ? pol.alertPercent : null;
      if (threshold === null) continue;
      const period = periodOf(row, this.now());
      const alertKey = `${HUB_TEAM_ID}|key:${alias}|${period}|${threshold}`;
      const event = threshold === 100 ? 'budget.exceeded' : 'budget.alert';
      try {
        if (await this.alreadyAlerted(this.cfg.hubSlug, alertKey, event)) continue;
        const data = {
          source: 'control-api',
          alertKey,
          teamId: HUB_TEAM_ID,
          keyAlias: alias,
          spend: round2(spend),
          maxBudget: pol.monthlyUsd,
          hardStop: pol.hardStop,
          percent: round2(percent),
          threshold,
          period,
          budgetResetAt: row.budget_reset_at ?? null,
        };
        const rec = this.audit
          ? await this.audit.append({
              slug: this.cfg.hubSlug,
              event,
              actor: 'control-api',
              subject: alias,
              data,
            })
          : null;
        this.alerted.add(alertKey);
        out.push({
          teamId: HUB_TEAM_ID,
          keyAlias: alias,
          event,
          threshold,
          percent: data.percent,
        });
        if (this.chat?.enabled) {
          const icon = event === 'budget.exceeded' ? ':rotating_light:' : ':warning:';
          const reset = row.budget_reset_at
            ? ` Resets ${String(row.budget_reset_at).slice(0, 10)}.`
            : '';
          const mode = !pol.hardStop ? ' Warning only: nothing is stopped.' : '';
          const msg = `${icon} **${event}** for hub key \`${alias}\`: ${data.spend} of ${pol.monthlyUsd} USD this period (${Math.floor(data.percent)} %, threshold ${threshold} %).${mode}${reset}${rec ? ` Audit ${rec.id}.` : ''}`;
          this.chat.post(msg, { audit: rec?.id, slug: this.cfg.hubSlug }).catch(() => {});
        }
      } catch (err) {
        log.warn('hub service key budget alert failed', { alias, error: err.message });
      }
    }
    return out;
  }

  /** True when a capped-key alert for `alertKey` was already recorded within the cooldown window. */
  async alreadyAlertedKeyCap(slug, alertKey, now) {
    const cooldownMs = this.cfg.keyCapAlertCooldownSeconds * 1000;
    const prevMem = this.keyCapAlertedAt.get(alertKey);
    if (prevMem !== undefined && now - prevMem < cooldownMs) return true;
    if (!this.audit?.list) return false;
    try {
      const rows = await this.audit.list(slug, { event: 'budget.key_capped', limit: 200 });
      for (const r of rows) {
        if (r?.data?.source !== 'control-api' || r?.data?.alertKey !== alertKey) continue;
        const ts = Date.parse(r?.data?.alertedAt || r?.ts || '');
        if (Number.isFinite(ts) && now - ts < cooldownMs) {
          this.keyCapAlertedAt.set(alertKey, ts);
          return true;
        }
      }
    } catch (err) {
      log.warn('budget key_capped alert de-dup lookup failed', { slug, error: err.message });
    }
    return false;
  }

  /**
   * Report any capped hub key (`spend >= effective max_budget`) as a hub alert (`budget.key_capped`,
   * audit on hub stream + hub chat) with cooldown de-duplication across ticks and restarts.
   * Skips spoke `tenant-*` keys and ephemeral per-run `runner-*` keys. Never throws.
   */
  async keyCappedAlerts(rows, { appliedCaps = null } = {}) {
    const out = [];
    const now = this.now();
    const candidates = (rows || [])
      .filter((r) => isHubKeyAlias(r?.key_alias))
      .sort((a, b) => a.key_alias.localeCompare(b.key_alias));
    for (const row of candidates) {
      const alias = row.key_alias;
      const keyCap =
        appliedCaps && typeof row.token === 'string' && appliedCaps.has(row.token)
          ? appliedCaps.get(row.token)
          : num(row.max_budget);
      const tableCap = num(row.litellm_budget_table?.max_budget);
      const effectiveCap =
        keyCap !== null && tableCap !== null ? Math.min(keyCap, tableCap) : (keyCap ?? tableCap);
      const spend = num(row.spend);
      if (effectiveCap === null || spend === null || spend < effectiveCap) continue;
      const period = periodOf(row, now);
      const alertKey = `${HUB_TEAM_ID}|key-capped|${alias}|${period}|${effectiveCap}`;
      try {
        if (await this.alreadyAlertedKeyCap(this.cfg.hubSlug, alertKey, now)) continue;
        const data = {
          source: 'control-api',
          alertKey,
          alertedAt: new Date(now).toISOString(),
          teamId: HUB_TEAM_ID,
          keyAlias: alias,
          spend: round2(spend),
          maxBudget: effectiveCap,
          keyMaxBudget: keyCap,
          budgetTableMaxBudget: tableCap,
          period,
          budgetResetAt: row.budget_reset_at ?? null,
        };
        const rec = this.audit
          ? await this.audit.append({
              slug: this.cfg.hubSlug,
              event: 'budget.key_capped',
              actor: 'control-api',
              subject: alias,
              data,
            })
          : null;
        this.keyCapAlertedAt.set(alertKey, now);
        out.push({
          teamId: HUB_TEAM_ID,
          keyAlias: alias,
          event: 'budget.key_capped',
          spend: data.spend,
          maxBudget: effectiveCap,
        });
        if (this.chat?.enabled) {
          const reset = row.budget_reset_at
            ? ` Resets ${String(row.budget_reset_at).slice(0, 10)}.`
            : '';
          const msg = `:rotating_light: **budget.key_capped** for hub key \`${alias}\`: ${data.spend} of ${effectiveCap} USD (capped; LiteLLM refuses requests on this key).${reset}${rec ? ` Audit ${rec.id}.` : ''}`;
          this.chat.post(msg, { audit: rec?.id, slug: this.cfg.hubSlug }).catch(() => {});
        }
      } catch (err) {
        log.warn('hub key_capped alert failed', { alias, error: err.message });
      }
    }
    return out;
  }

  // ---- hybrid fine-grained policy mutation (immediate LiteLLM enforcement + audited GitOps PR) ----

  validatePolicyInput(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(400, 'budget policy payload must be a JSON object');
    }
    const targetKind =
      typeof raw.targetKind === 'string' ? raw.targetKind.trim().toLowerCase() : '';
    if (!BUDGET_TARGET_KINDS.includes(targetKind)) {
      throw new HttpError(400, `targetKind must be one of ${BUDGET_TARGET_KINDS.join(', ')}`);
    }
    const rawSlug =
      typeof raw.slug === 'string' && raw.slug.trim()
        ? raw.slug.trim()
        : targetKind === 'hub'
          ? this.cfg.hubSlug
          : '';
    if (!rawSlug || (rawSlug !== this.cfg.hubSlug && !SLUG_RE.test(rawSlug))) {
      throw new HttpError(400, 'slug must be a valid tenant slug or the hub slug');
    }
    const principalId =
      typeof raw.principalId === 'string' && raw.principalId.trim() ? raw.principalId.trim() : null;
    if (targetKind === 'agent') {
      if (!principalId || !PERSONA_RE.test(principalId)) {
        throw new HttpError(400, 'agent target requires a valid principalId (e.g. persona slug)');
      }
    } else if (targetKind === 'job') {
      if (!principalId || !JOB_ID_RE.test(principalId)) {
        throw new HttpError(400, 'job target requires a valid principalId (e.g. job key)');
      }
    } else if (targetKind === 'user') {
      if (!principalId || !HUMAN_ID_RE.test(principalId)) {
        throw new HttpError(
          400,
          'user target requires a valid principalId (e.g. kc:sub or email:...)',
        );
      }
    }
    const monthlyUsd = positive(raw.monthlyUsd ?? raw.limitUsd);
    if (monthlyUsd === null) {
      throw new HttpError(400, 'monthlyUsd must be a positive number up to 1,000,000');
    }
    const rawDuration =
      typeof raw.budgetDuration === 'string' && raw.budgetDuration.trim()
        ? raw.budgetDuration.trim()
        : targetKind === 'job'
          ? '1d'
          : BUDGET_DURATION;
    if (!BUDGET_DURATIONS.includes(rawDuration)) {
      throw new HttpError(400, `budgetDuration must be one of ${BUDGET_DURATIONS.join(', ')}`);
    }
    const alertPctRaw =
      raw.alertPercent !== undefined ? num(raw.alertPercent) : this.cfg.alertPercent;
    if (alertPctRaw === null || alertPctRaw < 1 || alertPctRaw > 99) {
      throw new HttpError(400, 'alertPercent must be a number between 1 and 99');
    }
    const alertPercent = Math.round(alertPctRaw);
    const rawEx = typeof raw.onExhaustion === 'string' ? raw.onExhaustion.trim().toLowerCase() : '';
    if (rawEx && !EXHAUSTION_MODES.includes(rawEx)) {
      throw new HttpError(400, `onExhaustion must be one of ${EXHAUSTION_MODES.join(', ')}`);
    }
    const hardStop =
      rawEx === 'warn-only' ? false : raw.hardStop !== undefined ? Boolean(raw.hardStop) : true;
    const onExhaustion = rawEx || (hardStop ? 'block' : 'warn-only');
    const enforceNow = raw.enforceNow !== false;
    const syncGitOps = raw.syncGitOps !== false;
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 300) : null;
    return {
      targetKind,
      slug: rawSlug,
      principalId,
      monthlyUsd: round2(monthlyUsd),
      budgetDuration: rawDuration,
      alertPercent,
      hardStop,
      onExhaustion,
      enforceNow,
      syncGitOps,
      reason,
    };
  }

  async upsertLiteLlmEntity(updatePath, createPath, body) {
    const res = await this.llm.request('POST', updatePath, { body, raw: true });
    if (res.ok) return { endpoint: updatePath };
    if (res.status === 404 || res.status === 400) {
      await this.llm.request('POST', createPath, { body });
      return { endpoint: createPath };
    }
    throw new HttpError(502, 'llm-proxy unavailable', {
      upstream: { path: updatePath, status: res.status },
    });
  }

  async enforceImmediate(spec) {
    if (!this.llm?.enabled) {
      throw new HttpError(503, 'llm-proxy not configured (LITELLM_ADMIN_KEY)');
    }
    const maxBudget = spec.hardStop ? spec.monthlyUsd : null;
    const softBudget = softFor(spec.monthlyUsd, spec.alertPercent, spec.hardStop);
    if (spec.targetKind === 'spoke' || spec.targetKind === 'hub') {
      const isHub = spec.targetKind === 'hub' || spec.slug === this.cfg.hubSlug;
      const teamId = isHub ? HUB_TEAM_ID : spokeTeamId(spec.slug);
      const alias = isHub ? HUB_TEAM_ALIAS : `tenant-${spec.slug}`;
      const have = await this.teamInfo(teamId);
      const metadata = {
        ...(have?.metadata && typeof have.metadata === 'object' ? have.metadata : {}),
        axle_managed_by: MANAGED_BY,
        axle_kind: isHub ? 'hub' : 'spoke',
        axle_slug: spec.slug,
        axle_on_exhaustion: spec.onExhaustion,
      };
      const path = have ? '/team/update' : '/team/new';
      const body = have
        ? {
            team_id: teamId,
            team_alias: alias,
            max_budget: maxBudget,
            soft_budget: softBudget,
            budget_duration: spec.budgetDuration,
            metadata,
          }
        : {
            team_id: teamId,
            team_alias: alias,
            max_budget: maxBudget,
            soft_budget: softBudget,
            budget_duration: spec.budgetDuration,
            models: [],
            metadata,
          };
      await this.llm.request('POST', path, { body });
      return {
        applied: true,
        method: path,
        entity: teamId,
        maxBudget,
        softBudget,
        budgetDuration: spec.budgetDuration,
      };
    }
    if (spec.targetKind === 'agent') {
      const candidateAliases =
        spec.slug === this.cfg.hubSlug
          ? [`${this.cfg.personaPrefix}${spec.principalId}`]
          : [`tenant-${spec.slug}-${spec.principalId}`];
      const rows = await this.llm.listKeyRows();
      const match = rows.find(
        (r) => typeof r.key_alias === 'string' && candidateAliases.includes(r.key_alias) && r.token,
      );
      if (match) {
        await this.llm.request('POST', '/key/update', {
          body: {
            key: match.token,
            max_budget: maxBudget,
            soft_budget: softBudget,
            budget_duration: spec.budgetDuration,
          },
        });
        return {
          applied: true,
          method: '/key/update',
          entity: match.key_alias,
          maxBudget,
          softBudget,
          budgetDuration: spec.budgetDuration,
        };
      }
      const tagName = `agent:${spec.principalId}`;
      const { endpoint } = await this.upsertLiteLlmEntity('/tag/update', '/tag/new', {
        name: tagName,
        max_budget: maxBudget,
        soft_budget: softBudget,
        budget_duration: spec.budgetDuration,
      });
      return {
        applied: true,
        method: endpoint,
        entity: tagName,
        maxBudget,
        softBudget,
        budgetDuration: spec.budgetDuration,
      };
    }
    if (spec.targetKind === 'job') {
      const tagName = `job:${spec.principalId}`;
      const { endpoint } = await this.upsertLiteLlmEntity('/tag/update', '/tag/new', {
        name: tagName,
        max_budget: maxBudget,
        soft_budget: softBudget,
        budget_duration: spec.budgetDuration,
      });
      return {
        applied: true,
        method: endpoint,
        entity: tagName,
        maxBudget,
        softBudget,
        budgetDuration: spec.budgetDuration,
      };
    }
    // targetKind === 'user'
    const { endpoint } = await this.upsertLiteLlmEntity('/customer/update', '/customer/new', {
      user_id: spec.principalId,
      max_budget: maxBudget,
      budget_duration: spec.budgetDuration,
    });
    return {
      applied: true,
      method: endpoint,
      entity: spec.principalId,
      maxBudget,
      softBudget,
      budgetDuration: spec.budgetDuration,
    };
  }

  async syncPolicyPr(spec, actor) {
    const { repo, base, spokesPath, hubValuesPath } = this.cfg.fleet;
    if (!this.github || !repo || typeof this.github.openPullRequest !== 'function') {
      return {
        status: 'skipped',
        path: null,
        reason: 'fleet GitOps repository is not configured for PR sync',
      };
    }
    const isHub = spec.targetKind === 'hub' || spec.slug === this.cfg.hubSlug;
    const path = isHub ? hubValuesPath : `${spokesPath}/${spec.slug}/values.yaml`;
    try {
      const file = await this.github.getFile(repo, path, base);
      if (!file) {
        return { status: 'failed', path, reason: `${path} not found on ${repo}@${base}` };
      }
      const updated = updateBudgetsYaml(file.text, (b) => {
        if (spec.targetKind === 'spoke' || spec.targetKind === 'hub') {
          b.monthlyUsd = spec.monthlyUsd;
          b.softAlertPercent = spec.alertPercent;
          b.hardStop = spec.hardStop;
          b.onExhaustion = spec.onExhaustion;
        } else {
          if (!b.principals || typeof b.principals !== 'object' || Array.isArray(b.principals)) {
            b.principals = {};
          }
          const bucketKey =
            spec.targetKind === 'agent' ? 'agents' : spec.targetKind === 'job' ? 'jobs' : 'humans';
          if (
            !b.principals[bucketKey] ||
            typeof b.principals[bucketKey] !== 'object' ||
            Array.isArray(b.principals[bucketKey])
          ) {
            b.principals[bucketKey] = {};
          }
          b.principals[bucketKey][spec.principalId] = spec.monthlyUsd;
        }
        return b;
      });
      const targetSlug = [spec.slug, spec.targetKind, spec.principalId]
        .filter(Boolean)
        .join('-')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .slice(0, 64);
      const branch = `budget/${targetSlug}`;
      const label = spec.principalId
        ? `${spec.targetKind} ${spec.principalId} (${spec.slug})`
        : `${spec.targetKind} ${spec.slug}`;
      const title = `budget(${spec.slug}): set ${label} cap to $${spec.monthlyUsd} (${spec.budgetDuration})`;
      const body = [
        `Updated via HubPulse Model Usage by \`${actor}\`.`,
        '',
        `- **Target:** ${label}`,
        `- **Limit:** $${spec.monthlyUsd} / ${spec.budgetDuration}`,
        `- **Soft alert:** ${spec.alertPercent}%`,
        `- **Exhaustion policy:** ${spec.onExhaustion}`,
        ...(spec.reason ? [`- **Reason:** ${spec.reason}`] : []),
        '',
        'Live LiteLLM enforcement has already been applied; merging this PR keeps GitOps policy in sync.',
      ].join('\n');
      const pr = await this.github.openPullRequest({
        repo,
        base,
        branch,
        files: { [path]: updated },
        title,
        body,
        draft: false,
      });
      return {
        status: 'pr_opened',
        path,
        prUrl: pr.url || null,
        prNumber: pr.number ?? null,
        branch: pr.branch || branch,
        reused: Boolean(pr.reused),
      };
    } catch (err) {
      log.warn('budget policy GitOps PR sync failed', { path, error: err?.message });
      return {
        status: 'failed',
        path,
        reason: err instanceof Error ? err.message.slice(0, 200) : 'fleet PR sync failed',
      };
    }
  }

  /**
   * Hybrid fine-grained budget mutation:
   * 1. Enforces immediately in LiteLLM (team / virtual key / tag / end-user customer budget).
   * 2. Optionally opens an audited GitOps PR updating the fleet values `budgets:` block.
   * 3. Records an audit event and invalidates cached desired state.
   */
  async applyPolicyChange(raw, principal = null) {
    const spec = this.validatePolicyInput(raw);
    const actor = principal ? actorOf(principal) : 'control-api';
    const at = new Date(this.now()).toISOString();
    const enforcement = spec.enforceNow
      ? await this.enforceImmediate(spec)
      : {
          applied: false,
          method: null,
          entity: spec.principalId || spec.slug,
          maxBudget: spec.hardStop ? spec.monthlyUsd : null,
          softBudget: softFor(spec.monthlyUsd, spec.alertPercent, spec.hardStop),
          budgetDuration: spec.budgetDuration,
        };
    const gitops = spec.syncGitOps
      ? await this.syncPolicyPr(spec, actor)
      : { status: 'skipped', path: null, reason: 'GitOps PR sync not requested' };
    this.cache = null;
    if (this.audit) {
      await this.audit.append({
        slug: spec.slug,
        event: 'llmproxy.budget.policy.updated',
        actor,
        subject: spec.principalId ? `${spec.targetKind}:${spec.principalId}` : spec.slug,
        data: {
          targetKind: spec.targetKind,
          slug: spec.slug,
          principalId: spec.principalId,
          monthlyUsd: spec.monthlyUsd,
          budgetDuration: spec.budgetDuration,
          alertPercent: spec.alertPercent,
          hardStop: spec.hardStop,
          onExhaustion: spec.onExhaustion,
          reason: spec.reason,
          enforcement,
          gitops,
        },
      });
    }
    return {
      ok: true,
      target: {
        targetKind: spec.targetKind,
        slug: spec.slug,
        principalId: spec.principalId,
      },
      policy: {
        monthlyUsd: spec.monthlyUsd,
        budgetDuration: spec.budgetDuration,
        alertPercent: spec.alertPercent,
        hardStop: spec.hardStop,
        onExhaustion: spec.onExhaustion,
      },
      enforcement,
      gitops,
      at,
    };
  }

  /** The auto loop tick (LLM_BUDGET_SYNC_MODE=auto): reconcile (thresholds included). Never throws. */
  async poll() {
    if (!this.autoSync) return null;
    try {
      const out = await this.reconcile({ dryRun: false, auto: true }, null);
      if (out.changed > 0 || out.failed > 0 || out.alerts.length)
        log.info('llm-proxy budgets synced', {
          checked: out.checked,
          changed: out.changed,
          failed: out.failed,
          alerts: out.alerts.length,
        });
      return out;
    } catch (err) {
      log.warn('llm-proxy budget sync failed', { error: err.message, status: err.status });
      return null;
    }
  }
}
