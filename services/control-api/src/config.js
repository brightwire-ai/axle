// Configuration from the environment. Fails closed: a missing hub token or an
// incomplete database configuration is a startup error, never a fallback
// (PRD 12.2: "an unset token configuration fails closed"; the legacy Fleet API
// dev-mode path is gone). No secret value is ever logged; secrets arrive as env
// vars mounted from Kubernetes Secrets synced by External Secrets.

import { readFileSync } from 'node:fs';
import { MAX_QUEUE_SECONDS_CEILING, MAX_TURN_SECONDS_CEILING } from './assistant/limits.js';
import {
  DEFAULT_ASSISTANT_WRITE_CAP,
  parseAssistantClients,
} from './assistant-session-contract.js';
import { parseMattermostBindings } from './chat-identities.js';
import { isObjectUrl } from './cloud/objects/url.js';
import { WORKFLOW_ID_RE } from './cloud/power-runner.js';
import { parseCodingAgentClients } from './coding-agent-contract.js';
import { codingTurnFloorMs, DEFAULT_CODING_TURN_TIMEOUT_MS } from './coding-turn.js';
import { parseFirecrawlEnv } from './firecrawl-contract.js';
import { foundrySettings } from './foundry.js';
import { parseGithubSpokeRoutingConfig } from './github-spoke-routing-contract.js';
import { haaAccessSettings } from './haa-access.js';
import { DEFAULT_HUB_PLANKA_PROJECTS } from './hub-planka-contract.js';
import { HUB_SEAT_DEFAULTS, isHubSeat } from './hub-seats.js';
import { parseWorkflowAllowlist } from './hub-workflows-contract.js';
import { HUB_CHAT_PROVIDERS } from './hubchat/index.js';
import { TEAMS_CHANNEL_RE } from './hubchat/teams.js';
import { HumanPlankaBindings, parseHumanPlankaBindings } from './human-planka-bindings.js';
import {
  parseMentionQueueCallers,
  parseMentionRouterConfig,
  parseResponders,
} from './mention-router.js';
import { parsePersonaAliases } from './persona-alias.js';
import {
  parseIssueCommentCallers,
  parsePlatformCallers,
  validatePlatformHubUrl,
} from './platform-repos.js';
import { parseSpokeRepoDefaults, parseSpokeRepoPolicies } from './repos.js';
import { DEFAULT_RUNNER_AUTHOR } from './runner-author.js';
import {
  mergeExemptLabels as mergeStaleDraftExemptLabels,
  normalizeRepoList as normalizeStaleDraftRepos,
} from './stale-drafts.js';
import { parseThreadLoopConfig } from './thread-loop.js';
import { parseWorkflowTokenGrants } from './workflow-token.js';

export class ConfigError extends Error {}

const RUNNER_AUTHOR_NAME_RE = /^[^\r\n<>]{1,128}$/;
const RUNNER_AUTHOR_EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[^\s@<>]{1,63}$/;

function runnerAuthorField(env, key, fallback) {
  if (env[key] === undefined) return fallback;
  const value = String(env[key]).trim();
  if (!value) throw new ConfigError(`${key} is empty`);
  return value;
}

/** Name and email for runner commits. An empty or unsafe value fails startup. */
export function parseRunnerAuthor(env) {
  const name = runnerAuthorField(env, 'RUNNER_AUTHOR_NAME', DEFAULT_RUNNER_AUTHOR.name);
  const email = runnerAuthorField(env, 'RUNNER_AUTHOR_EMAIL', DEFAULT_RUNNER_AUTHOR.email);
  if (!RUNNER_AUTHOR_NAME_RE.test(name)) {
    throw new ConfigError(
      'RUNNER_AUTHOR_NAME must be a single-line git author name without < or >',
    );
  }
  if (!RUNNER_AUTHOR_EMAIL_RE.test(email)) {
    throw new ConfigError('RUNNER_AUTHOR_EMAIL must be a single-line email address');
  }
  return Object.freeze({ name, email });
}

/** Fleet GitHub App slug named in permission errors. The chart default. */
export const DEFAULT_GITHUB_APP_SLUG = 'fleet-repo';
const GITHUB_APP_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,80}$/;

/** Slug of the deployment's fleet GitHub App. Blank keeps the chart default. */
export function githubAppSlugOf(env) {
  const raw = env.GITHUB_APP_SLUG;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_GITHUB_APP_SLUG;
  const slug = String(raw).trim();
  if (!GITHUB_APP_SLUG_RE.test(slug)) {
    throw new ConfigError('GITHUB_APP_SLUG must be a single GitHub App slug');
  }
  return slug;
}

/**
 * Slug safe to put in an error or a log line. A newline, a format character,
 * or any other character outside the slug charset is dropped, and a value that
 * is not a slug becomes the default. Callers that build the permission hint
 * use this, not the raw config string.
 */
export function githubAppSlugHint(slug) {
  const raw = String(slug ?? '');
  const cleaned = raw.replace(/[\r\n\u2028\u2029]/g, '');
  // A newline joined the lines into one token. That is not the configured slug.
  if (cleaned !== raw || !GITHUB_APP_SLUG_RE.test(cleaned)) return DEFAULT_GITHUB_APP_SLUG;
  return cleaned;
}

/** Parse opt-in Hub Pulse deployment GitHub App admin onboarding config (#1875). Default off. */
export function parseGithubDeploymentAppConfig(env) {
  const enabled = String(env.GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED || '').toLowerCase() === 'true';
  const rawRepos = String(env.GITHUB_DEPLOYMENT_APP_CONTENT_REPOS || '').trim();
  const repoRe = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;
  const fleetRepo = String(env.FLEET_REPO || '').trim();
  const fleetOrg = fleetRepo.includes('/') ? fleetRepo.split('/')[0].toLowerCase() : '';
  const contentRepos = [];
  const seen = new Set();
  let expectedOrg = fleetOrg;
  if (rawRepos) {
    for (const part of rawRepos.split(',')) {
      const repo = part.trim();
      if (!repo) {
        throw new ConfigError('GITHUB_DEPLOYMENT_APP_CONTENT_REPOS must not contain empty entries');
      }
      if (!repoRe.test(repo) || repo.split('/')[1] === '.' || repo.split('/')[1] === '..') {
        throw new ConfigError(
          `GITHUB_DEPLOYMENT_APP_CONTENT_REPOS entry ${JSON.stringify(repo)} must be <org>/<repo>`,
        );
      }
      const repoOrg = repo.split('/')[0].toLowerCase();
      if (!expectedOrg) expectedOrg = repoOrg;
      if (repoOrg !== expectedOrg) {
        throw new ConfigError(
          `GITHUB_DEPLOYMENT_APP_CONTENT_REPOS entry ${JSON.stringify(repo)} must belong to the same org (${expectedOrg})`,
        );
      }
      const lower = repo.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        contentRepos.push(repo);
      }
    }
  }
  return Object.freeze({ enabled, contentRepos: Object.freeze(contentRepos) });
}

/** One line of a GitHub error, safe to append to a hint that is logged and returned. */
export function githubErrorDetail(text, max = 400) {
  return String(text || '')
    .replace(/[\r\n\u2028\u2029]/g, ' ')
    .slice(0, max);
}

/** Relative fleet path of the hub gateway values. A bad override fails closed at startup. */
function hubAgentsValuesPath(env) {
  const path = (env.FLEET_HUB_AGENTS_VALUES_PATH || 'hub/agents-values.yaml').trim();
  if (!/^(?!\/)(?!.*\.\.)[a-z0-9][a-z0-9._/-]{0,160}\.ya?ml$/.test(path)) {
    throw new ConfigError(
      'FLEET_HUB_AGENTS_VALUES_PATH must be a relative yaml path inside the fleet repository',
    );
  }
  return path;
}

function loadHumanPlankaBindings(env) {
  const slug = env.HUB_TENANT_SLUG || 'hub';
  try {
    return new HumanPlankaBindings(
      parseHumanPlankaBindings(env.HUB_PLANKA_HUMAN_BINDINGS || '', slug),
      { slug },
    );
  } catch (err) {
    throw new ConfigError(`HUB_PLANKA_HUMAN_BINDINGS: ${err.message}`);
  }
}

function issueFromOf(env) {
  const s = String(env.REPOS_ISSUE_FROM ?? 'hub')
    .trim()
    .toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(s))
    throw new ConfigError('REPOS_ISSUE_FROM must be a caller id such as hub or acme');
  return s;
}

/** Display name or chat handle for public issue footers. An email address is refused. */
function publicHandleOf(env) {
  const raw = String(env.REPOS_PUBLIC_HANDLE ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!raw) return '';
  if (raw.length > 80 || /[\r\n@]/.test(raw)) {
    throw new ConfigError(
      'REPOS_PUBLIC_HANDLE must be a display name or chat handle, not an email address',
    );
  }
  return raw;
}

function required(env, name) {
  const v = env[name];
  if (v === undefined || v === '') throw new ConfigError(`${name} is required`);
  return v;
}

function intOr(env, name, dflt) {
  const v = env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new ConfigError(`${name} must be an integer`);
  return n;
}

function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}

export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

// Kubernetes namespace name (DNS label, <= 63 chars).
export const K8S_NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Comma-separated list -> trimmed, non-empty, de-duplicated array. */
export function splitList(v) {
  return [
    ...new Set(
      String(v || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
}

const PERSONA_ACCOUNT_RE = /^[a-z][a-z0-9-]{0,40}$/;

/** Env suffix for a persona id: `mateo-reliability` -> `MATEO_RELIABILITY`. */
/** HUB_ADMIN_POLICY_CALLERS: JSON array of {kind: service-account, clientId} or {kind: hub-agent, persona}; empty = none. */
export function parseHubAdminPolicyCallers(raw) {
  if (raw == null || String(raw).trim() === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new ConfigError('HUB_ADMIN_POLICY_CALLERS must be a JSON array');
  }
  if (!Array.isArray(parsed))
    throw new ConfigError('HUB_ADMIN_POLICY_CALLERS must be a JSON array');
  return parsed.map((caller, i) => {
    if (
      caller?.kind === 'service-account' &&
      /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(String(caller.clientId || '')) &&
      caller.clientId.length <= 63
    ) {
      return { kind: 'service-account', clientId: caller.clientId };
    }
    if (
      caller?.kind === 'hub-agent' &&
      /^[a-z0-9][a-z0-9-]{0,62}$/.test(String(caller.persona || ''))
    ) {
      return { kind: 'hub-agent', persona: caller.persona };
    }
    throw new ConfigError(
      `HUB_ADMIN_POLICY_CALLERS[${i}] must be {kind: service-account, clientId} or {kind: hub-agent, persona}`,
    );
  });
}

export function personaAccountEnvKey(persona) {
  return String(persona).toUpperCase().replace(/-/g, '_');
}

const HUB_SERVICE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const HUB_SERVICE_KEY_MODES = Object.freeze(['block', 'warn-only', 'throttle']);
const HUB_SERVICE_KEY_FIELDS = new Set([
  'monthlyUsd',
  'softAlertPercent',
  'alertPercent',
  'hardStop',
  'onExhaustion',
]);

/**
 * LLM_BUDGET_HUB_SERVICE_KEYS: JSON object mapping hub service key alias (e.g. reviewer, mcp-image-gen)
 * to a positive monthlyUsd number or { monthlyUsd, softAlertPercent?, hardStop?, onExhaustion? }.
 * Runner keys (runner-*) and tenant keys (tenant-*) are forbidden so per-run and spoke caps stay untouched.
 */
export function parseHubServiceKeys(
  raw,
  { strict = false, envName = 'LLM_BUDGET_HUB_SERVICE_KEYS' } = {},
) {
  const fail = (msg) => {
    if (strict) throw new ConfigError(`${envName}: ${msg}`);
    return null;
  };
  if (raw == null) return {};
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      fail('must be a JSON object');
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('must be a JSON object');
    return {};
  }
  const out = {};
  for (const [alias, entry] of Object.entries(parsed)) {
    if (!HUB_SERVICE_KEY_RE.test(alias)) {
      fail(`invalid key alias ${JSON.stringify(alias)}`);
      continue;
    }
    if (alias.startsWith('runner-')) {
      fail(`runner-* keys (${alias}) are forbidden; runner keys keep their per-run hard cap`);
      continue;
    }
    if (alias.startsWith('tenant-')) {
      fail(`tenant-* keys (${alias}) are forbidden; spoke keys are managed by spoke budgets`);
      continue;
    }
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry) || entry <= 0 || entry > 1_000_000) {
        fail(`${alias} monthlyUsd must be a positive number up to 1,000,000`);
        continue;
      }
      out[alias] = {
        monthlyUsd: Math.round(entry * 100) / 100,
        alertPercent: null,
        hardStop: null,
        onExhaustion: null,
      };
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`${alias} must be a positive number or an object`);
      continue;
    }
    let unknownField = null;
    for (const k of Object.keys(entry)) {
      if (!HUB_SERVICE_KEY_FIELDS.has(k)) {
        unknownField = k;
        break;
      }
    }
    if (unknownField) {
      fail(`${alias} has unknown field ${JSON.stringify(unknownField)}`);
      continue;
    }
    if (
      typeof entry.monthlyUsd !== 'number' ||
      !Number.isFinite(entry.monthlyUsd) ||
      entry.monthlyUsd <= 0 ||
      entry.monthlyUsd > 1_000_000
    ) {
      fail(`${alias}.monthlyUsd must be a positive number up to 1,000,000`);
      continue;
    }
    const usd = entry.monthlyUsd;
    const rawPct = entry.softAlertPercent ?? entry.alertPercent;
    let alertPercent = null;
    if (rawPct !== null && rawPct !== undefined) {
      if (typeof rawPct !== 'number' || !Number.isFinite(rawPct) || rawPct < 1 || rawPct > 99) {
        fail(`${alias}.softAlertPercent must be between 1 and 99`);
        continue;
      }
      alertPercent = rawPct;
    }
    const rawEx =
      entry.onExhaustion === null || entry.onExhaustion === undefined
        ? ''
        : typeof entry.onExhaustion === 'string'
          ? entry.onExhaustion.trim().toLowerCase()
          : null;
    if (rawEx === null || (rawEx !== '' && !HUB_SERVICE_KEY_MODES.includes(rawEx))) {
      fail(`${alias}.onExhaustion must be one of ${HUB_SERVICE_KEY_MODES.join(', ')}`);
      continue;
    }
    if (
      entry.hardStop !== undefined &&
      entry.hardStop !== null &&
      typeof entry.hardStop !== 'boolean'
    ) {
      fail(`${alias}.hardStop must be a boolean`);
      continue;
    }
    if (rawEx === 'warn-only' && entry.hardStop === true) {
      fail(`${alias} cannot combine hardStop: true with onExhaustion: warn-only`);
      continue;
    }
    const hardStop =
      rawEx === 'warn-only' ? false : typeof entry.hardStop === 'boolean' ? entry.hardStop : null;
    const onExhaustion = rawEx || (hardStop === null ? null : hardStop ? 'block' : 'warn-only');
    out[alias] = {
      monthlyUsd: Math.round(usd * 100) / 100,
      alertPercent,
      hardStop,
      onExhaustion,
    };
  }
  return out;
}

/**
 * Hub seats the Control API wakes or hands work to (hub-seats.js). HUB_TRIAGE_PERSONA is the
 * ticket and blocker wake target, HUB_DEPLOYMENT_PERSONA the seat-activation executor. Unset keeps
 * the Brightwire hub's seats; a value that is not a persona id is a startup error.
 */
export function loadHubSeats(env) {
  const seats = {};
  for (const [role, name] of [
    ['triage', 'HUB_TRIAGE_PERSONA'],
    ['deployment', 'HUB_DEPLOYMENT_PERSONA'],
  ]) {
    const raw = String(env[name] || '').trim();
    if (raw && !isHubSeat(raw)) throw new ConfigError(`${name} ${raw} is not a persona id`);
    seats[role] = raw || HUB_SEAT_DEFAULTS[role];
  }
  return seats;
}

/**
 * Hub Mattermost accounts a hub persona may post as. HUB_PERSONA_MM_ACCOUNTS is
 * the persona id list. Each id reads HUB_PERSONA_MM_TOKEN_<ID>. An empty token
 * (secret not mounted yet) omits that persona so the reply relays. A short
 * token is a startup error. Spoke persona ids are not entries here.
 */
export function loadPersonaMattermostAccounts(env) {
  const names = splitList(env.HUB_PERSONA_MM_ACCOUNTS || '');
  const accounts = [];
  for (const persona of names) {
    if (!PERSONA_ACCOUNT_RE.test(persona)) {
      throw new ConfigError(`HUB_PERSONA_MM_ACCOUNTS entry ${persona} is not a persona id`);
    }
    const envName = `HUB_PERSONA_MM_TOKEN_${personaAccountEnvKey(persona)}`;
    const token = String(env[envName] || '').trim();
    if (!token) continue;
    if (token.length < 8) throw new ConfigError(`${envName} is too short`);
    accounts.push({ persona, token });
  }
  return accounts;
}

function assistantQueueInt(env, name, fallback, min, max) {
  const value = intOr(env, name, fallback);
  if (value < min || value > max)
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function assistantTurnInt(env, name, fallback, max) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new ConfigError(`${name} must be an integer from 1 to ${max}`);
  return value;
}

function assistantResponder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const route =
    raw.route && typeof raw.route === 'object' && !Array.isArray(raw.route)
      ? { ...raw.route }
      : raw.route;
  if (route && typeof route === 'object') {
    if (route.urlSecretKey) route.urlEnv = route.urlSecretKey;
    if (route.authHeader?.secretKey)
      route.authHeader = { name: route.authHeader.name, valueEnv: route.authHeader.secretKey };
  }
  const normalized = { ...raw, route };
  if (raw.urlSecretKey) normalized.urlEnv = raw.urlSecretKey;
  if (raw.authHeader?.secretKey) {
    normalized.authHeader = {
      name: raw.authHeader.name,
      valueEnv: raw.authHeader.secretKey,
    };
  }
  if (raw.workUrlSecretKey) normalized.workUrlEnv = raw.workUrlSecretKey;
  if (raw.workSecretKey) normalized.workSecretEnv = raw.workSecretKey;
  if (raw.workAuthHeader?.secretKey) {
    normalized.workAuthHeader = {
      name: raw.workAuthHeader.name,
      valueEnv: raw.workAuthHeader.secretKey,
    };
  }
  return normalized;
}

function parseHubAgentsDoorConfig(raw, door) {
  if (raw === undefined) {
    return {
      enabled: false,
      personas: [],
      limits: { turnsPerMinute: 12, turnsPerDay: 200, maxTurnSeconds: 600, maxTextChars: 8000 },
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${door}.hubAgents must be an object`);
  }
  const enabled = raw.enabled === true;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${door}.hubAgents.enabled must be a boolean`);
  }
  const personasRaw = raw.personas === undefined ? [] : raw.personas;
  if (!Array.isArray(personasRaw) || personasRaw.length > 32) {
    throw new ConfigError(
      `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.personas must be an array of at most 32 entries`,
    );
  }
  const seen = new Set();
  const personas = personasRaw.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ConfigError(
        `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.personas[${idx}] must be an object`,
      );
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(id)) {
      throw new ConfigError(
        `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.personas[${idx}].id is invalid`,
      );
    }
    if (seen.has(id)) {
      throw new ConfigError(
        `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.personas duplicates persona ${id}`,
      );
    }
    seen.add(id);
    const name =
      entry.name === undefined ? id : typeof entry.name === 'string' ? entry.name.trim() : null;
    if (name === null || !name || name.length > 80) {
      throw new ConfigError(
        `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.personas[${idx}].name is invalid`,
      );
    }
    const description =
      entry.description === undefined
        ? ''
        : typeof entry.description === 'string'
          ? entry.description.trim()
          : null;
    if (description === null || description.length > 240) {
      throw new ConfigError(
        `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.personas[${idx}].description is invalid`,
      );
    }
    return { id, name, ...(description ? { description } : {}) };
  });
  const limitsRaw = raw.limits === undefined ? {} : raw.limits;
  if (!limitsRaw || typeof limitsRaw !== 'object' || Array.isArray(limitsRaw)) {
    throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${door}.hubAgents.limits must be an object`);
  }
  const bound = (field, dflt, min, max) => {
    const val = limitsRaw[field];
    if (val === undefined) return dflt;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
      throw new ConfigError(
        `ASSISTANT_QUEUE_DOORS.${door}.hubAgents.limits.${field} must be an integer between ${min} and ${max}`,
      );
    }
    return val;
  };
  return {
    enabled,
    personas,
    limits: {
      turnsPerMinute: bound('turnsPerMinute', 12, 1, 60),
      turnsPerDay: bound('turnsPerDay', 200, 1, 1000),
      maxTurnSeconds: bound('maxTurnSeconds', 600, 10, 900),
      maxTextChars: bound('maxTextChars', 8000, 1, 8000),
    },
  };
}

export function parseAssistantQueueConfig(env = process.env) {
  const enabled = env.ASSISTANT_QUEUE_ENABLED === 'true';
  let doors = {};
  const raw = String(env.ASSISTANT_QUEUE_DOORS || '').trim();
  if (raw) {
    try {
      doors = JSON.parse(raw);
    } catch {
      throw new ConfigError('ASSISTANT_QUEUE_DOORS must be a JSON object');
    }
    if (!doors || typeof doors !== 'object' || Array.isArray(doors))
      throw new ConfigError('ASSISTANT_QUEUE_DOORS must be a JSON object');
  }
  const rules = [];
  for (const [door, input] of Object.entries(doors)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(door))
      throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${door} is not a door name`);
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${door} must be an object`);
    for (const field of ['clientId', 'audience']) {
      if (
        input[field] !== undefined &&
        (typeof input[field] !== 'string' ||
          (input[field] !== '' && !/^[A-Za-z0-9._:-]{1,64}$/.test(input[field])))
      )
        throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${door}.${field} is malformed`);
    }
    const hubAgents = parseHubAgentsDoorConfig(input.hubAgents, door);
    if (input.enabled !== true) continue;
    const rule = {
      name: door,
      door,
      clientId: input.clientId || '',
      audience: input.audience || '',
      mention: 'hub-admin-assistant',
      routes: [],
      responders: Array.isArray(input.responders)
        ? input.responders.map(assistantResponder)
        : input.responders,
      hubAgents,
    };
    const responders = parseResponders(rule, door, env, 'ASSISTANT_QUEUE_DOORS');
    rules.push({ ...rule, ...(responders ? { responders } : {}) });
  }
  if (
    enabled &&
    rules.some((rule) =>
      rule.responders?.some((responder) => responder.route.type === 'webhook'),
    ) &&
    String(env.MENTION_ROUTER_SIGNING_SECRET || '').length < 16
  ) {
    throw new ConfigError(
      'ASSISTANT_QUEUE_DOORS webhooks require MENTION_ROUTER_SIGNING_SECRET of at least 16 characters',
    );
  }
  let assistantAccounts;
  try {
    assistantAccounts = JSON.parse(env.ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS || '[]');
  } catch {
    throw new ConfigError('ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS must be a JSON array');
  }
  if (
    !Array.isArray(assistantAccounts) ||
    assistantAccounts.some(
      (account) => typeof account !== 'string' || !/^human:[^@\s]+@[^@\s]+\.[^@\s]+$/.test(account),
    )
  )
    throw new ConfigError('ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS must list human principals');
  return {
    enabled,
    rules,
    assistantAccounts: [...new Set(assistantAccounts.map((account) => account.toLowerCase()))],
    limits: {
      turnsPerMinute: assistantTurnInt(env, 'ASSISTANT_QUEUE_TURNS_PER_MINUTE', 6, 6),
      turnsPerDay: assistantTurnInt(env, 'ASSISTANT_QUEUE_TURNS_PER_DAY', 100, 100),
      maxQueueSeconds: assistantTurnInt(
        env,
        'ASSISTANT_QUEUE_MAX_QUEUE_SECONDS',
        900,
        MAX_QUEUE_SECONDS_CEILING,
      ),
      maxTurnSeconds: assistantTurnInt(
        env,
        'ASSISTANT_QUEUE_MAX_TURN_SECONDS',
        900,
        MAX_TURN_SECONDS_CEILING,
      ),
      conversationMessages: assistantTurnInt(env, 'ASSISTANT_QUEUE_CONVERSATION_MESSAGES', 20, 20),
      conversationCharacters: assistantTurnInt(
        env,
        'ASSISTANT_QUEUE_CONVERSATION_CHARACTERS',
        32000,
        32000,
      ),
      maxFiles: assistantTurnInt(env, 'ASSISTANT_QUEUE_MAX_FILES', 5, 5),
      maxFileBytes: assistantTurnInt(env, 'ASSISTANT_QUEUE_MAX_FILE_BYTES', 26214400, 26214400),
    },
    queue: {
      rootGuardMaxAgeHours: assistantQueueInt(
        env,
        'ASSISTANT_QUEUE_ROOT_GUARD_MAX_AGE_HOURS',
        24,
        1,
        2160,
      ),
      retentionHours: assistantQueueInt(env, 'ASSISTANT_QUEUE_RETENTION_HOURS', 168, 1, 2160),
      maxPending: assistantQueueInt(env, 'ASSISTANT_QUEUE_MAX_PENDING', 500, 1, 5000),
      maxWaitSeconds: assistantQueueInt(env, 'ASSISTANT_QUEUE_MAX_WAIT_SECONDS', 25, 0, 60),
      claimTimeoutSeconds: assistantQueueInt(
        env,
        'ASSISTANT_QUEUE_CLAIM_TIMEOUT_SECONDS',
        600,
        30,
        86_400,
      ),
      callers: parseMentionQueueCallers(env.ASSISTANT_QUEUE_CALLERS, 'ASSISTANT_QUEUE_CALLERS'),
    },
  };
}

/** Keep the router's limits and callers while adding enabled doors. */
export function assistantWorkQueueConfig(mentionRouter, assistantQueue) {
  if (!assistantQueue?.enabled) return mentionRouter;
  const base = mentionRouter.enabled ? mentionRouter : assistantQueue;
  const mentionRules = mentionRouter.enabled ? mentionRouter.rules || [] : [];
  for (const rule of assistantQueue.rules || []) {
    if (mentionRules.some((item) => item.name === rule.name))
      throw new ConfigError(`ASSISTANT_QUEUE_DOORS.${rule.name} duplicates a mention rule`);
  }
  return {
    ...base,
    enabled: true,
    assistantQueueEnabled: true,
    assistantAccounts: assistantQueue.assistantAccounts || [],
    ...(assistantQueue.limits ? { limits: assistantQueue.limits } : {}),
    rules: [...mentionRules, ...(assistantQueue.rules || [])],
  };
}

const GITHUB_WEBHOOK_MODES = new Set(['auto', 'on', 'off']);
const GITHUB_WEBHOOK_PATHS = ['/api/github/webhooks', '/api/hooks/github'];

/** Parse and validate GitHub webhook receiver and admin config. */
export function parseGithubWebhookConfig(env = process.env) {
  const mode = String(env.GITHUB_WEBHOOK_MODE || 'auto')
    .trim()
    .toLowerCase();
  if (!GITHUB_WEBHOOK_MODES.has(mode)) {
    throw new ConfigError('GITHUB_WEBHOOK_MODE must be auto, on, or off');
  }
  const rawUrl = String(env.GITHUB_WEBHOOK_URL || '').trim();
  let url = '';
  if (rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new ConfigError('GITHUB_WEBHOOK_URL must be a valid https URL');
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !GITHUB_WEBHOOK_PATHS.some((p) => cleanPath.endsWith(p))
    ) {
      throw new ConfigError(
        `GITHUB_WEBHOOK_URL must be an https URL ending in ${GITHUB_WEBHOOK_PATHS.join(' or ')}`,
      );
    }
    url = `${parsed.origin}${cleanPath}`;
  }
  const ingress = env.GITHUB_WEBHOOK_INGRESS === 'true';
  const rawPoll = String(env.GITHUB_WEBHOOK_POLL_FALLBACK ?? '')
    .trim()
    .toLowerCase();
  const pollFallback = rawPoll === 'false' ? false : rawPoll === 'true' ? true : !ingress;
  const rawRepos = env.GITHUB_WEBHOOK_REPOS;
  const repos =
    rawRepos !== undefined && String(rawRepos).trim() !== '' ? splitList(rawRepos) : null;
  return {
    secret: env.GITHUB_WEBHOOK_SECRET || '',
    previous: env.GITHUB_WEBHOOK_SECRET_PREVIOUS || '',
    mode,
    url,
    ingress,
    pollFallback,
    prWakesEnabled: env.GITHUB_WEBHOOK_PR_WAKES_ENABLED === 'true',
    repairOnStart: env.GITHUB_WEBHOOK_REPAIR_ON_START === 'true',
    botLogin: String(env.GITHUB_WEBHOOK_BOT_LOGIN || '')
      .trim()
      .toLowerCase(),
    repos,
    replayWindowSeconds: Math.max(60, intOr(env, 'GITHUB_WEBHOOK_REPLAY_WINDOW_SECONDS', 3600)),
  };
}

function parseGithubApiUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return 'https://api.github.com';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new ConfigError('GITHUB_API_URL must be a valid https URL');
  }
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new ConfigError('GITHUB_API_URL must be an https URL');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Assemble the runtime configuration. `env` defaults to process.env.
 * DATABASE_URL is assembled in-process from its parts so the whole URL (with
 * the password) never exists in a Secret or a value file (sslmode=require).
 */
export function loadConfig(env = process.env) {
  const hubToken = required(env, 'HUB_TOKEN');
  if (hubToken.length < 32) throw new ConfigError('HUB_TOKEN is too short (min 32 chars)');
  const gatewayAuditToken = env.GATEWAY_AUDIT_TOKEN_FILE
    ? readFileSync(env.GATEWAY_AUDIT_TOKEN_FILE, 'utf8').trim()
    : (env.GATEWAY_AUDIT_TOKEN || '').trim();
  if (
    (env.GATEWAY_AUDIT_TOKEN_FILE || env.GATEWAY_AUDIT_TOKEN) &&
    (gatewayAuditToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(gatewayAuditToken) ||
      /^(axh_|axt_|axr_)/.test(gatewayAuditToken) ||
      gatewayAuditToken === hubToken)
  )
    throw new ConfigError(
      'gateway audit token must be dedicated, opaque and at least 32 characters',
    );
  const mcpGithubToken = env.MCP_GITHUB_TOKEN_FILE
    ? readFileSync(env.MCP_GITHUB_TOKEN_FILE, 'utf8').trim()
    : (env.MCP_GITHUB_TOKEN || '').trim();
  if (
    (env.MCP_GITHUB_TOKEN_FILE || env.MCP_GITHUB_TOKEN) &&
    (mcpGithubToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(mcpGithubToken) ||
      /^(axh_|axt_|axr_|axo_|axm_|axp_)/.test(mcpGithubToken) ||
      mcpGithubToken === hubToken ||
      (gatewayAuditToken && mcpGithubToken === gatewayAuditToken))
  )
    throw new ConfigError('mcp-github token must be dedicated, opaque and at least 32 characters');

  const mcpPlankaToken = env.MCP_PLANKA_TOKEN_FILE
    ? readFileSync(env.MCP_PLANKA_TOKEN_FILE, 'utf8').trim()
    : (env.MCP_PLANKA_TOKEN || '').trim();
  if (
    (env.MCP_PLANKA_TOKEN_FILE || env.MCP_PLANKA_TOKEN) &&
    (mcpPlankaToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(mcpPlankaToken) ||
      /^(axh_|axt_|axr_|axo_|axm_|axp_)/.test(mcpPlankaToken) ||
      mcpPlankaToken === hubToken ||
      (gatewayAuditToken && mcpPlankaToken === gatewayAuditToken) ||
      (mcpGithubToken && mcpPlankaToken === mcpGithubToken))
  )
    throw new ConfigError('mcp-planka token must be dedicated, opaque and at least 32 characters');

  const mcpPageforgeToken = env.MCP_PAGEFORGE_TOKEN_FILE
    ? readFileSync(env.MCP_PAGEFORGE_TOKEN_FILE, 'utf8').trim()
    : (env.MCP_PAGEFORGE_TOKEN || '').trim();
  if (
    (env.MCP_PAGEFORGE_TOKEN_FILE || env.MCP_PAGEFORGE_TOKEN) &&
    (mcpPageforgeToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(mcpPageforgeToken) ||
      /^(axh_|axt_|axr_|axo_|axm_|axp_)/.test(mcpPageforgeToken) ||
      mcpPageforgeToken === hubToken ||
      (gatewayAuditToken && mcpPageforgeToken === gatewayAuditToken) ||
      (mcpGithubToken && mcpPageforgeToken === mcpGithubToken) ||
      (mcpPlankaToken && mcpPageforgeToken === mcpPlankaToken))
  )
    throw new ConfigError(
      'mcp-pageforge token must be dedicated, opaque and at least 32 characters',
    );

  const db = {
    host: required(env, 'DB_HOST'),
    port: intOr(env, 'DB_PORT', 5432),
    user: env.DB_USER || 'control_api',
    database: env.DB_NAME || 'control_api',
    password: required(env, 'DB_PASSWORD'),
    // Without DB_SSL_CA: sslmode=require semantics, TLS on, server certificate not
    // verified (Cloud SQL enforces TLS on the instance; its Google-CA certificate on a
    // private IP cannot be verified). With DB_SSL_CA (chart controlApi.db.sslCa, required
    // on azure): verify-full, chain against that bundle and hostname (plan unit A5).
    sslCaPath: env.DB_SSL_CA || '',
  };
  const sslQuery = db.sslCaPath
    ? `sslmode=verify-full&sslrootcert=${encodeURIComponent(db.sslCaPath)}`
    : 'sslmode=require';
  db.url = `postgresql://${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}?${sslQuery}`;

  // Object-URL prefix templates (plan unit A3): az://<account>/{slug}-audit, gs://<bucket>, or a bare GCS bucket name.
  const auditTemplate = env.AUDIT_BUCKET_TEMPLATE || '';
  if (auditTemplate && !auditTemplate.includes('{slug}')) {
    throw new ConfigError('AUDIT_BUCKET_TEMPLATE must contain {slug}');
  }
  if (auditTemplate && !isObjectUrl(auditTemplate))
    throw new ConfigError(
      'AUDIT_BUCKET_TEMPLATE must be an object URL (gs://, az://) or a bucket name',
    );
  // The hub's own audit events (slug hub) when they do not follow the template (Azure: az://<account>/audit).
  const auditHubBucket = env.AUDIT_HUB_BUCKET || '';
  if (auditHubBucket && !isObjectUrl(auditHubBucket))
    throw new ConfigError('AUDIT_HUB_BUCKET must be an object URL (gs://, az://) or a bucket name');

  // Tenant docs bucket (site module website/** objects) for the site-review read model (sitereview.js).
  // Default: the audit template with -docs (Terraform names both <bucket_prefix>-<slug>-<purpose>).
  const siteBucketTemplate =
    env.SITE_BUCKET_TEMPLATE ||
    (auditTemplate.endsWith('-audit') ? `${auditTemplate.slice(0, -'-audit'.length)}-docs` : '');
  if (siteBucketTemplate && !siteBucketTemplate.includes('{slug}')) {
    throw new ConfigError('SITE_BUCKET_TEMPLATE must contain {slug}');
  }
  if (siteBucketTemplate && !isObjectUrl(siteBucketTemplate))
    throw new ConfigError(
      'SITE_BUCKET_TEMPLATE must be an object URL (gs://, az://) or a bucket name',
    );

  const cloudProvider = (
    env.AXLE_CLOUD_PROVIDER ||
    (env.GCP_PROJECT ? 'gcp' : '') ||
    'gcp'
  ).toLowerCase();
  if (!['gcp', 'azure'].includes(cloudProvider))
    throw new ConfigError('AXLE_CLOUD_PROVIDER must be gcp or azure');
  const cloud = {
    provider: cloudProvider,
    azure: {
      tenantId: env.AZURE_TENANT_ID || '',
      clientId: env.AZURE_CLIENT_ID || '',
      federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE || '',
      authorityHost: env.AZURE_AUTHORITY_HOST || 'https://login.microsoftonline.com',
      keyVaultPrefix: env.AXLE_KEYVAULT_PREFIX || '',
      vaultDomain: env.AZURE_KEYVAULT_DOMAIN || 'vault.azure.net',
      // Blob endpoint template for az:// object URLs ({account} is replaced); empty = https://{account}.blob.core.windows.net.
      blobEndpoint: env.AZURE_BLOB_ENDPOINT || '',
      // Content-repo publish (plan unit A3): the subscription and the client id of the Terraform content-publisher
      // identity, written as repository variables on a tenant content repo at site opt-in. Empty = left to a human.
      subscriptionId: env.AZURE_SUBSCRIPTION_ID || '',
      contentPublisherClientId: env.AZURE_CONTENT_PUBLISHER_CLIENT_ID || '',
      // Optional VNet-attached publish runner label (Option A1), written as AZURE_PUBLISH_RUNNER at site opt-in.
      publishRunner: env.AZURE_PUBLISH_RUNNER || '',
    },
  };
  if (
    cloud.azure.publishRunner &&
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cloud.azure.publishRunner)
  ) {
    throw new ConfigError(
      'AZURE_PUBLISH_RUNNER must be a valid runner label (1-64 chars: alphanumerics, ., _, -)',
    );
  }
  if (cloudProvider === 'azure') {
    for (const [k, v] of Object.entries({
      AZURE_TENANT_ID: cloud.azure.tenantId,
      AZURE_CLIENT_ID: cloud.azure.clientId,
      AZURE_FEDERATED_TOKEN_FILE: cloud.azure.federatedTokenFile,
      AXLE_KEYVAULT_PREFIX: cloud.azure.keyVaultPrefix,
    })) {
      if (!v) throw new ConfigError(`${k} is required when AXLE_CLOUD_PROVIDER=azure`);
    }
    if (!/^[a-z][a-z0-9]{2,5}$/.test(cloud.azure.keyVaultPrefix))
      throw new ConfigError(
        'AXLE_KEYVAULT_PREFIX must be 3-6 lowercase alphanumerics starting with a letter',
      );
  }
  let foundry;
  try {
    foundry = foundrySettings(env, cloud);
  } catch (err) {
    throw new ConfigError(err.message);
  }

  // Release ingest (plan unit A7): GCP identity only where the Pub/Sub path reads; the workflow intake fails closed
  // without an allowlist and a source repository to match the token against.
  const releasesIngest = String(env.RELEASES_INGEST || 'pubsub')
    .trim()
    .toLowerCase();
  if (!['pubsub', 'github', 'both'].includes(releasesIngest))
    throw new ConfigError('RELEASES_INGEST must be pubsub, github or both');
  if (
    releasesIngest !== 'github' &&
    env.RELEASES_SUBSCRIPTION &&
    !env.RELEASES_BUILD_SERVICE_ACCOUNT &&
    !env.GCP_PROJECT
  ) {
    throw new ConfigError(
      `RELEASES_BUILD_SERVICE_ACCOUNT or GCP_PROJECT is required when RELEASES_INGEST=${releasesIngest} reads RELEASES_SUBSCRIPTION`,
    );
  }
  if (releasesIngest !== 'pubsub') {
    for (const k of ['RELEASES_GITHUB_WORKFLOWS', 'RELEASES_SOURCES']) {
      if (!env[k]) throw new ConfigError(`${k} is required when RELEASES_INGEST=${releasesIngest}`);
    }
  }
  // Scoped GitHub Actions workflow token exchange (#2052): audience must stay distinct from release intake.
  const workflowTokenGrantsRaw = env.GITHUB_WORKFLOW_TOKEN_GRANTS || '';
  let workflowTokenGrants;
  try {
    workflowTokenGrants = parseWorkflowTokenGrants(workflowTokenGrantsRaw);
  } catch (err) {
    throw new ConfigError(err.message);
  }
  const workflowTokenAudience = env.GITHUB_WORKFLOW_TOKEN_AUDIENCE || 'axle-workflow-token';
  const releasesGithubAudience = env.RELEASES_GITHUB_AUDIENCE || 'axle-releases';
  if (workflowTokenGrants.length && workflowTokenAudience === releasesGithubAudience) {
    throw new ConfigError(
      'GITHUB_WORKFLOW_TOKEN_AUDIENCE must differ from RELEASES_GITHUB_AUDIENCE',
    );
  }

  return {
    port: intOr(env, 'PORT', 8080),
    hubToken,
    // Optional ingest-only service credential. Never defaults to HUB_TOKEN.
    gatewayAuditToken,
    // Optional repository-only internal service credential for mcp-github. Never defaults to HUB_TOKEN.
    mcpGithubToken,
    // Optional issue-ownership-only internal service credential for mcp-planka. Never defaults to HUB_TOKEN.
    mcpPlankaToken,
    // Optional PageForge-only internal service credential for mcp-pageforge. Never defaults to HUB_TOKEN.
    mcpPageforgeToken,
    db,
    gcpProject: env.GCP_PROJECT || '',
    // Cloud provider for secrets (plan unit A1, PRD D6): `gcp` = Secret Manager through GcpClient (default when
    // GCP_PROJECT is set), `azure` = Key Vault through Entra Workload Identity (src/cloud/azure.js). On Azure the
    // vault names derive from AXLE_KEYVAULT_PREFIX (the Terraform name_prefix) and the tenant slug; the token
    // file, client id and tenant id are the AZURE_* variables the workload-identity webhook projects.
    cloud,
    // Power runner resource id (Azure Logic App). Empty means this installation has no runner,
    // and cloud-power plans are refused. The callback URL is not configured here.
    cloudPower: (() => {
      const workflowId = String(env.CLOUD_POWER_WORKFLOW_ID || '').trim();
      if (workflowId && !WORKFLOW_ID_RE.test(workflowId)) {
        throw new ConfigError('CLOUD_POWER_WORKFLOW_ID is invalid');
      }
      return { workflowId };
    })(),
    // Microsoft Foundry reads (docs/design/foundry-control.md). Disabled unless azure and the
    // account, resource group, and region are set. No credential is read from the environment.
    foundry,
    // Hub Admin Assistant access card (#2199). An empty principal shows the template and no script.
    haaAccess: haaAccessSettings(env),
    // e.g. "<project>-{slug}-audit"; empty disables the object-storage stream
    // (the Postgres mirror still records every event).
    auditBucketTemplate: auditTemplate,
    auditHubBucket,
    siteBucketTemplate,
    // How often to record site.dev-built from the dev manifest, without a site-review read. Floor 15 s.
    siteDevWatchSeconds: Math.max(15, intOr(env, 'SITE_DEV_WATCH_SECONDS', 60)),
    // Site render (siterender.js): the tenant sidecar and the in-cluster dev site; {namespace} and {slug} are filled
    // per tenant. Templates default to the chart's Service names; SITE_RENDER_TIMEOUT_MS bounds one render.
    siteRender: {
      sidecarUrlTemplate:
        env.SIDECAR_URL_TEMPLATE || 'http://gateway.{namespace}.svc.cluster.local:9090',
      devUrlTemplate:
        env.SITE_DEV_URL_TEMPLATE || 'http://site-dev-nginx.{namespace}.svc.cluster.local:8080',
      timeoutMs: Math.max(5000, Number(env.SITE_RENDER_TIMEOUT_MS) || 45_000),
    },
    // Pulse render (pulserender.js, MS11): the tenant Pulse public origin, {slug} and {namespace} filled per tenant
    // (fleet convention https://{slug}-pulse.<domain>, hub included). Empty disables the route (503). The sidecar
    // template is siteRender's. HUB_PULSE_PERSONA is the hub Pulse's hub-agent token persona that may consume tickets.
    pulseRender: {
      pulseUrlTemplate: env.PULSE_URL_TEMPLATE || '',
      hubPulsePersona: env.HUB_PULSE_PERSONA || 'pulse',
    },
    // Hub render service (renderservice.js, fleet-rendering PRD). RENDER_URL empty disables the routes (503).
    // RENDER_AUTH none is the in-cluster Service; gcp-identity is Cloud Run (ID token via the metadata server,
    // audience RENDER_ID_TOKEN_AUDIENCE or the URL). RENDER_COLD_START_RETRIES applies only to gcp-identity.
    // RENDER_TENANTS (chart render.tenants, comma-separated, default empty) is the phase-2 allowlist: a tenant
    // token is admitted on render/diagram for its own slug only when its slug is listed. RENDER_DAILY_CAP (chart
    // render.dailyCap) caps those renders per tenant per UTC day; 0 disables the cap.
    render: {
      url: env.RENDER_URL || '',
      timeoutMs: Math.max(5000, Number(env.RENDER_TIMEOUT_MS) || 90_000),
      auth: env.RENDER_AUTH || 'none',
      audience: env.RENDER_ID_TOKEN_AUDIENCE || '',
      coldStartRetries: Number.isInteger(Number(env.RENDER_COLD_START_RETRIES))
        ? Math.max(0, Math.min(3, Number(env.RENDER_COLD_START_RETRIES)))
        : 0,
      tenants: String(env.RENDER_TENANTS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      dailyCap: Math.max(0, Math.floor(Number(env.RENDER_DAILY_CAP) || 0)),
    },
    // Secret Manager name template for minted tenant tokens (PRD T5 naming).
    tenantTokenSecretTemplate:
      env.TENANT_TOKEN_SECRET_TEMPLATE || 'tenant--{slug}--CONTROL_API_TOKEN',
    roster: { path: env.ROSTER_PATH || '' },
    k8s: {
      enabled: (env.K8S_ENABLED ?? 'true') !== 'false',
      namespacePrefix: env.TENANT_NAMESPACE_PREFIX || 'spoke-',
      directivesConfigMap: env.DIRECTIVES_CONFIGMAP || 'axle-directives',
      directiveAnnotation: env.DIRECTIVE_ANNOTATION || 'axle.dev/directive',
      // Model sign-ins (MS01): the model-auth lane's own channel on the same ConfigMap.
      modelAuthDirectiveAnnotation:
        env.MODEL_AUTH_DIRECTIVE_ANNOTATION || 'axle.dev/model-auth-directive',
      resultAnnotation: env.DIRECTIVE_RESULT_ANNOTATION || 'axle.dev/directive-result',
      apiServer: env.KUBERNETES_SERVICE_HOST
        ? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT || '443'}`
        : 'https://kubernetes.default.svc',
      tokenPath: env.K8S_TOKEN_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/token',
      caPath: env.K8S_CA_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
    },
    directives: {
      // A dispatched directive without a result after this long is timed out
      // and the next queued one is dispatched.
      timeoutSeconds: intOr(env, 'DIRECTIVE_TIMEOUT_SECONDS', 900),
      sweepIntervalSeconds: intOr(env, 'DIRECTIVE_SWEEP_SECONDS', 30),
      // Model sign-ins (MS01): the model-auth lane times out after 1200 s (a device code lives ~15 min, the gateway
      // session 25 min); verification links Pulse may show are https on these host suffixes only.
      modelAuthTimeoutSeconds: intOr(env, 'MODEL_AUTH_TIMEOUT_SECONDS', 1200),
      modelAuthVerificationHosts: env.MODEL_AUTH_VERIFICATION_HOSTS || '',
      // `off` once hub admins manage spoke subscriptions from Hub Pulse. A tenant token may then no
      // longer start a sign-in, a sign-out, a cooldown clear or a default-model proposal; its reads and the status
      // refresh stay. Default `on`: each spoke's own Pulse admin signs in (MS04b).
      modelAuthSpokeWrites: (env.MODEL_AUTH_SPOKE_WRITES || 'on').toLowerCase() !== 'off',
    },
    // Opt-in read-only observer MCP tokens (axo_...): off by default (fail closed).
    // Optional async handoff lane (#2263) additionally requires OBSERVER_HANDOFF_ENABLED=true.
    // Phase 2 lock: when testbed verification is enabled on a testbed hub, force all
    // observer testbed write/verify scopes off.
    ...(() => {
      const testbedVerificationEnabled =
        env.HUB_DEPLOYMENT_TIER === 'testbed' && env.TESTBED_VERIFICATION_ENABLED === 'true';
      return {
        testbedVerification: {
          enabled: testbedVerificationEnabled,
          intervalSeconds: Math.max(
            60,
            Math.min(86400, intOr(env, 'TESTBED_VERIFICATION_INTERVAL_SECONDS', 300)),
          ),
          webhookWakeEnabled:
            testbedVerificationEnabled && env.TESTBED_VERIFICATION_WEBHOOK_WAKE === 'true',
          platformTestbedCallers: (() => {
            try {
              return parseIssueCommentCallers(
                env.PLATFORM_REPOS_TESTBED_CALLERS,
                'PLATFORM_REPOS_TESTBED_CALLERS',
              );
            } catch (err) {
              throw new ConfigError(err.message);
            }
          })(),
        },
        observerTokens: {
          enabled: env.OBSERVER_TOKENS_ENABLED === 'true',
          deploymentTier: env.HUB_DEPLOYMENT_TIER === 'testbed' ? 'testbed' : 'production',
          testbedVerifyEnabled:
            !testbedVerificationEnabled &&
            env.OBSERVER_TOKENS_ENABLED === 'true' &&
            env.HUB_DEPLOYMENT_TIER === 'testbed' &&
            env.OBSERVER_TESTBED_AUTO_VERIFY === 'true',
          testbedLeaseEnabled:
            env.OBSERVER_TOKENS_ENABLED === 'true' &&
            env.HUB_DEPLOYMENT_TIER === 'testbed' &&
            env.OBSERVER_TESTBED_LEASE_ENABLED === 'true',
          allowWorkflowDispatch:
            !testbedVerificationEnabled &&
            env.OBSERVER_TOKENS_ENABLED === 'true' &&
            env.HUB_DEPLOYMENT_TIER === 'testbed' &&
            env.OBSERVER_ALLOW_WORKFLOW_DISPATCH === 'true',
          allowRepoWrites:
            !testbedVerificationEnabled &&
            env.OBSERVER_TOKENS_ENABLED === 'true' &&
            env.HUB_DEPLOYMENT_TIER === 'testbed' &&
            env.OBSERVER_ALLOW_REPO_WRITES === 'true',
          handoffEnabled:
            env.OBSERVER_TOKENS_ENABLED === 'true' && env.OBSERVER_HANDOFF_ENABLED === 'true',
          handoffTarget: env.OBSERVER_HANDOFF_TARGET === 'hub-agent' ? 'hub-agent' : 'assistant',
          handoffMaxExchanges: intOr(env, 'OBSERVER_HANDOFF_MAX_EXCHANGES', 2),
          handoffDailyPerToken: intOr(env, 'OBSERVER_HANDOFF_DAILY_CAP', 10),
          handoffHourlyPerHub: intOr(env, 'OBSERVER_HANDOFF_HOURLY_CAP', 20),
          handoffRetentionDays: intOr(env, 'OBSERVER_HANDOFF_RETENTION_DAYS', 30),
        },
      };
    })(),
    // Opt-in partner telemetry MCP tokens (axp_...): off by default (fail closed).
    // Strictly isolated from observerTokens (no repos, no handoffs, no testbed:verify).
    partnerTelemetry: {
      enabled: env.PARTNER_TELEMETRY_ENABLED === 'true',
    },
    // Opt-in hub-mediated cross-spoke handoff broker (#2266): off by default (fail closed).
    spokeHandoffs: {
      enabled: env.SPOKE_HANDOFFS_ENABLED === 'true',
      routes: env.SPOKE_HANDOFFS_ROUTES || '',
      maxExchanges: intOr(env, 'SPOKE_HANDOFFS_MAX_EXCHANGES', 2),
      dailyPerSource: intOr(env, 'SPOKE_HANDOFFS_DAILY_CAP', 20),
      hourlyPerHub: intOr(env, 'SPOKE_HANDOFFS_HOURLY_CAP', 30),
      retentionDays: intOr(env, 'SPOKE_HANDOFFS_RETENTION_DAYS', 30),
      notifySource: (env.SPOKE_HANDOFFS_NOTIFY_SOURCE || 'true').toLowerCase() !== 'false',
      plankaMirror: {
        enabled: env.SPOKE_HANDOFFS_PLANKA_MIRROR_ENABLED === 'true',
        boardId: (env.SPOKE_HANDOFFS_PLANKA_BOARD_ID || '').trim(),
        listId: (env.SPOKE_HANDOFFS_PLANKA_LIST_ID || '').trim(),
        doneListId: (env.SPOKE_HANDOFFS_PLANKA_DONE_LIST_ID || '').trim(),
      },
    },
    // Standard Remote MCP Server Integrations (PRD remote-mcp-integrations, U3): off by default.
    remoteMcp: {
      enabled: env.REMOTE_MCP_ENABLED === 'true',
      allowedHosts: splitList(env.REMOTE_MCP_ALLOWED_HOSTS || ''),
      allowWriteTools: env.REMOTE_MCP_ALLOW_WRITE_TOOLS === 'true',
      brokerSecret: (env.REMOTE_MCP_BROKER_SECRET || '').trim(),
    },
    // Versioned local CLI agent profiles & branch-scoped git push tokens (#2328, #2285): off by default.
    agentProfiles: parseAgentProfilesConfig(env),
    // Maintenance-spoke Antigravity external harness bridge (#2323): opt-in, default off.
    antigravityBridge: parseAntigravityBridgeConfig(env),
    // Governed self-service scheduled automations for hub and spoke personas (#2404): off by default.
    automations: parseAutomationsConfig(env),
    // Fleet PR application of approved requests (PRD 12.3). GitHub App
    // credentials from Secret Manager platform--control-api--GITHUB_APP_*; all
    // three unset disables the feature (approvals then need a human and
    // `applied` stays an explicit transition).
    github: {
      appId: env.GITHUB_APP_ID || '',
      installationId: env.GITHUB_APP_INSTALL_ID || '',
      privateKeyPem: env.GITHUB_APP_PRIVATE_KEY || '',
      appSlug: githubAppSlugOf(env),
      apiBase: parseGithubApiUrl(env.GITHUB_API_URL),
    },
    // Hub Pulse admin deployment GitHub App onboarding & drift view (#1875): default-off.
    githubDeploymentApp: parseGithubDeploymentAppConfig(env),
    // Optional second GitHub App for posting PR reviews (reviewer identity). GitHub
    // refuses APPROVE/REQUEST_CHANGES from the account that authored the PR, and
    // runner PRs are authored by the App above; with these three set (Secret
    // Manager platform--control-api--REVIEWER_GITHUB_APP_*) reviews are posted
    // by that App and approvals count. Unset: same App, verdict posted as a comment.
    reviewerGithub: {
      appId: env.REVIEWER_GITHUB_APP_ID || '',
      installationId: env.REVIEWER_GITHUB_APP_INSTALL_ID || '',
      privateKeyPem: env.REVIEWER_GITHUB_APP_PRIVATE_KEY || '',
    },
    fleet: {
      repo: env.FLEET_REPO || '',
      base: env.FLEET_BASE_BRANCH || 'main',
      delegationPath: env.FLEET_DELEGATION_PATH || 'policies/delegation.yaml',
      // roster.yaml `canary`: where pack pins land first (ADR-007).
      rosterPath: env.FLEET_ROSTER_PATH || 'roster.yaml',
      // Hub gateway values (axle-spoke in hub mode). The subscription default Save writes this file for the
      // hub tenant, not spokes/<slug>/values.yaml.
      hubAgentsValuesPath: hubAgentsValuesPath(env),
    },
    // Shared edge as customers see it (plan unit A4; azure site custom domains): the AGC frontend FQDN
    // (Terraform edge_hostname) and/or the edge's public IPv4s (ngf: edge_public_ip). A custom domain is
    // written into the platform listener list only once its DNS points here. Empty = custom domains refused.
    siteEdge: {
      hostname: (env.AXLE_EDGE_HOSTNAME || '').replace(/\.$/, '').toLowerCase(),
      addresses: (env.AXLE_EDGE_ADDRESSES || '')
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean),
      platformValuesPath: env.FLEET_PLATFORM_VALUES_PATH || 'bootstrap/values/axle-platform.yaml',
    },
    requests: { pollSeconds: Math.max(15, intOr(env, 'REQUEST_POLL_SECONDS', 60)) },
    // LiteLLM budget webhook shared secret (platform--llm-proxy--WEBHOOK_SECRET); empty = endpoint 503.
    litellmWebhookSecret: env.LITELLM_WEBHOOK_SECRET || '',
    // Hub chat bot (platform--control-api--MATTERMOST_BOT_TOKEN); any part empty disables posting.
    chat: {
      url: env.MATTERMOST_URL || '',
      token: env.MATTERMOST_BOT_TOKEN || '',
      team: env.MATTERMOST_TEAM || '',
      channel: env.MATTERMOST_CHANNEL || '',
      // Gateway OOMKilled / restart notices. Empty channel leaves the watcher off.
      // Town-square (channel) is unchanged.
      alertsChannel: env.GATEWAY_ALERTS_CHANNEL || '',
      alertsIntervalSeconds: clamp(intOr(env, 'GATEWAY_ALERTS_INTERVAL_SECONDS', 60), 30, 3600),
    },
    // Hub chat transport (plan unit A11; src/hubchat): HUB_CHAT_PROVIDER mattermost (default; the MATTERMOST_* chat
    // above), teams (the hub bot, PRD D9) or none. On teams the bot credential is platform--hub-msteams--* mounted as
    // HUB_MSTEAMS_*, notices go to the ops and alerts channel conversations on HUB_CHAT_TEAMS_SERVICE_URL, and the
    // hub_chat_* reads list channels of HUB_CHAT_TEAMS_TEAM_ID through Microsoft Graph.
    hubChat: parseHubChatConfig(env),
    // Tenant JWTs for the governed gateway (platform--control-api--TENANT_JWT_SIGNING_KEY, Ed25519 PEM).
    tenantJwt: {
      privateKeyPem: env.TENANT_JWT_SIGNING_KEY || '',
      ttlSeconds: Math.min(Math.max(intOr(env, 'TENANT_JWT_TTL_SECONDS', 3600), 300), 86400),
    },
    // The hub itself is a tenant row (namespace `hub`, see tenants.namespace);
    // hub-agent tokens hang off it and hub-issued runners are recorded against it.
    // hostname: the hub's public host (Teams app package validDomains on a Teams hub, plan unit A11).
    hub: {
      tenantSlug: env.HUB_TENANT_SLUG || 'hub',
      hostname: (env.HUB_HOSTNAME || '').replace(/\.$/, '').toLowerCase(),
      // Ticket/blocker wake seat and seat-activation executor (controlApi.hubSeats). A seat missing from the
      // hub's minted hub-agent tokens falls back to main at wake time (hub-seats.js).
      seats: loadHubSeats(env),
    },
    // Axle MCP hub Planka (docs/runbooks/axle-mcp-hub-planka.md). Both flags default
    // off. Projects default to the hub SoT boards; a caller cannot name a slug.
    hubPlanka: {
      enabled: env.HUB_PLANKA_ENABLED === 'true',
      allowWrites: env.HUB_PLANKA_ALLOW_WRITES === 'true',
      // Off until mcp-planka from this release is running. On, writes mint a
      // human-audience tenant JWT. Off, writes fail closed and never use the hub tenant key.
      humanWrites: env.HUB_PLANKA_HUMAN_WRITES === 'true',
      projects: splitList(env.HUB_PLANKA_PROJECTS || DEFAULT_HUB_PLANKA_PROJECTS.join(',')),
      bindings: loadHumanPlankaBindings(env),
    },
    // Axle MCP hub Mattermost (docs/runbooks/axle-mcp-hub-mattermost.md). Flags default
    // off. Channel access is membership on the hub team (public and private) for
    // the acting Mattermost account. HUB_MATTERMOST_CHANNELS is not an access gate.
    // Writes use HUB_MATTERMOST_ASSISTANT_TOKEN and fail closed when it is unset.
    // Reads use that token when set, otherwise hub_chat_credentials.
    // MATTERMOST_BOT_TOKEN is never used on this edge. Team/url reuse chat config.
    // hub_conversation posts with the same assistant token.
    // Axle MCP hub runners (docs/runbooks/axle-mcp-hub-runners.md). Both flags default off. The repo
    // policy (RUNNER_REPO_POLICIES) must also name principal human, or a brief is refused.
    hubRunners: {
      enabled: env.HUB_RUNNERS_ENABLED === 'true',
      allowWrites: env.HUB_RUNNERS_ALLOW_WRITES === 'true',
    },
    hubMattermost: {
      enabled: env.HUB_MATTERMOST_ENABLED === 'true',
      allowWrites: env.HUB_MATTERMOST_ALLOW_WRITES === 'true',
      humanWrites: env.HUB_MATTERMOST_HUMAN_WRITES === 'true',
      assistantToken: String(env.HUB_MATTERMOST_ASSISTANT_TOKEN || '').trim(),
      // Hub-gateway personas that post conversation replies as themselves.
      // Empty token entries are omitted (the reply relays). Spoke turns never use these.
      personaAccounts: loadPersonaMattermostAccounts(env),
    },
    // Secret Manager name template for minted hub-agent tokens; {PERSONA} is the
    // persona upper-cased with `-` -> `_` (platform--hub-agents--CONTROL_API_TOKEN_RELIABILITY).
    hubAgentTokenSecretTemplate:
      env.HUB_AGENT_TOKEN_SECRET_TEMPLATE || 'platform--hub-agents--CONTROL_API_TOKEN_{PERSONA}',
    // Secret provision for hub agents (docs/plan/control-api-provision-plan.md 4.2): JSON
    // {"platformNames": ["platform--hub-agents--*"], "deny": ["prefix--"], "ratePerHour": 10}; empty or `off`
    // leaves POST/GET .../secrets at 503. Parsed by secrets.parseProvisionPolicy; admin--, platform--control-api--,
    // platform--hub--, platform--llm-proxy--, platform--governed-gateway-- are denied whatever the value.
    secretProvision: { policy: env.SECRET_PROVISION_POLICY || '' },
    // Release catalog (plan 4.3, plan unit A7). RELEASES_INGEST picks the build-event path: `pubsub` (default)
    // reads the Pub/Sub pull subscription on the project's cloud-builds topic (Terraform cloudbuild-events, output
    // release_subscription_name; empty = ingest off), `github` accepts POST /api/releases/intake from the allowlisted
    // workflows' OIDC tokens, `both` runs the two during the transition. The catalog routes and the import intake
    // work whatever the mode. The build identity whose SUCCESS builds count defaults to cloud-build@<GCP_PROJECT>
    // (needed only when pubsub is in play). RELEASES_SOURCES maps kind -> owner/repo of the source (main check and
    // the repositories whose workflows may post); RELEASES_TRIGGERS maps kind -> Cloud Build trigger ids that grade
    // a build `trigger-main` (P1.5) and, deprecated, the triggers POST /api/releases/build runs where
    // RELEASES_WORKFLOWS (kind -> workflow files dispatched at main) is unset.
    releases: {
      ingest: releasesIngest,
      workflows: env.RELEASES_WORKFLOWS || '',
      github: {
        // owner/repo/.github/workflows/<file>, comma-separated: the job_workflow_ref values the intake accepts.
        workflows: env.RELEASES_GITHUB_WORKFLOWS || '',
        audience: env.RELEASES_GITHUB_AUDIENCE || 'axle-releases',
        jwksUrl:
          env.RELEASES_GITHUB_JWKS_URL ||
          'https://token.actions.githubusercontent.com/.well-known/jwks',
      },
      subscription: env.RELEASES_SUBSCRIPTION || '',
      pollSeconds: Math.max(15, intOr(env, 'RELEASES_POLL_SECONDS', 60)),
      buildServiceAccount:
        env.RELEASES_BUILD_SERVICE_ACCOUNT ||
        (env.GCP_PROJECT ? `cloud-build@${env.GCP_PROJECT}.iam.gserviceaccount.com` : ''),
      sources: env.RELEASES_SOURCES || '',
      triggers: env.RELEASES_TRIGGERS || '',
      // POST /api/releases/build (HC11): trigger runs per actor per hour.
      buildRatePerHour: Math.min(Math.max(intOr(env, 'RELEASES_BUILD_RATE_PER_HOUR', 6), 1), 60),
      // image-pin targets: JSON release name -> dotted `image:` path in hub/values.yaml (fleet.parseReleaseTargets).
      targets: env.RELEASE_TARGETS || '',
    },
    // Scoped GitHub Actions workflow token exchange (#2052). Empty grant list fails closed.
    workflowTokens: {
      grants: workflowTokenGrantsRaw,
      audience: workflowTokenAudience,
      jwksUrl:
        env.GITHUB_WORKFLOW_TOKEN_JWKS_URL ||
        env.RELEASES_GITHUB_JWKS_URL ||
        'https://token.actions.githubusercontent.com/.well-known/jwks',
      installationOwner: env.GITHUB_INSTALLATION_OWNER || '',
    },
    // Coding runners (PRD 9.3): disabled unless RUNNER_JOB_TEMPLATE_PATH is set
    // (and the Kubernetes client is enabled). The template is a JSON file (a
    // full batch/v1 Job skeleton rendered by the chart into a ConfigMap, e.g.
    // /config/runners/job.json); the API sets metadata.name/namespace/labels
    // and appends the runner env to every container, nothing else.
    // site-publish tenant-user approval (option B, sitepublish.js): JSON per tenant slug, parsed by parseSitePublish.
    // Empty: only the hub-token human approval publishes a tenant site.
    sitePublish: env.SITE_PUBLISH || '',
    // Gate for tenant-filed site-publish: `tenant-user` (verified message) or `open` (ADR-006 (4) interim, 2026-09-29:
    // the persona's attestation applies after the mechanical checks). SITE_PUBLISH.<slug>.gate overrides per tenant.
    sitePublishGate: env.SITE_PUBLISH_GATE || 'tenant-user',
    runners: {
      author: parseRunnerAuthor(env),
      jobTemplatePath: env.RUNNER_JOB_TEMPLATE_PATH || '',
      namespace: env.RUNNER_NAMESPACE || 'runners',
      // Comma-separated owner/repo list a runner may open PRs against; default the fleet repo.
      allowedRepos: splitList(env.RUNNER_ALLOWED_REPOS || env.FLEET_REPO || ''),
      // queued|running longer than this -> timed-out (the Job is deleted best-effort).
      timeoutSeconds: Math.max(60, intOr(env, 'RUNNER_TIMEOUT_SECONDS', 1800)),
      // Heartbeat lease TTL (SF unit S602, SF decisions 41 & 44): when softwareFactory.enabled
      // && softwareFactory.readyQueue is on, a running row without a heartbeat past this TTL is
      // reclaimed and its active lease freed.
      heartbeatLeaseSeconds: Math.max(60, intOr(env, 'RUNNER_HEARTBEAT_LEASE_SECONDS', 300)),
      // Bounded reconciliation interval for durable runner terminal notifications (#2309).
      // Clamped to 5..60 seconds so recovery stays within the <= 2-minute SLA.
      notificationsReconcileSeconds: clamp(
        intOr(env, 'RUNNER_NOTIFICATIONS_RECONCILE_SECONDS', 30),
        5,
        60,
      ),
      // Lifetime of the single-purpose bootstrap token carried by the Job.
      bootstrapTtlSeconds: Math.max(60, intOr(env, 'RUNNER_BOOTSTRAP_TTL_SECONDS', 900)),
      // In-cluster URL handed to the runner as AXLE_CONTROL_API_URL.
      controlApiUrl:
        env.CONTROL_API_INTERNAL_URL || 'http://control-api.platform.svc.cluster.local:8080',
      // Same value as hub.tenantSlug. Claim topology and Pulse both read it.
      // A missing slug is not the name "hub": transport then fails closed.
      hubSlug: env.HUB_TENANT_SLUG || 'hub',
      // Per-repository op policy, JSON: {"owner/docs-repo": {"paths": ["wiki/**"], "ops": ["write"]}}.
      // Repos without an entry accept every op; parsed (and validated) by runners.parseRepoPolicies.
      repoPolicies: env.RUNNER_REPO_POLICIES || '',
      // Tenant runner briefs (docs/runbooks/spoke-wiki.md; plan C60): the repositories a tenant token may brief
      // runners against. RUNNER_TENANT_REPOS is JSON, per slug either "owner/<slug>-content" (legacy: that one
      // repo with the defaults below) or a list [{repo, paths: [globs], ops: [ops]}] whose first entry is the
      // content repository. Defaults for an entry without paths/ops: RUNNER_TENANT_OPS (write) on
      // RUNNER_TENANT_PATHS (wiki/**). An entry may set fetchSources (["sharepoint"]) to allow a SharePoint
      // fetch; absent means that source stays off. The first entry may set sourcePaths (globs) for
      // GET /api/tenants/:slug/source; absent means site/** and .github/CODEOWNERS. Empty map: tenant
      // runners and source reads are 403. Parsed by runners.parseTenantPolicies.
      tenantRepos: env.RUNNER_TENANT_REPOS || '',
      tenantPaths: splitList(env.RUNNER_TENANT_PATHS || 'wiki/**'),
      tenantOps: splitList(env.RUNNER_TENANT_OPS || 'write'),
      // Largest budget_usd a card brief may carry (plan C60); the llm task kind (C62) turns it into a key budget.
      maxBudgetUsd: Math.max(1, Number(env.RUNNER_MAX_BUDGET_USD) || 500),
      // Cap on queued and running coding (llm) runs on this hub, all slugs together (plan unit
      // S012). A whole number of 1 or more; unset, empty, 0 or anything else is null (no cap).
      maxActiveCoding:
        Number.isInteger(Number(env.RUNNER_MAX_ACTIVE_CODING)) &&
        Number(env.RUNNER_MAX_ACTIVE_CODING) >= 1
          ? Number(env.RUNNER_MAX_ACTIVE_CODING)
          : null,
      // Card reports (plan C63): `## REPORT coding-agent` on the runner's card at every state change, through
      // the governed gateway (GOVERNED_GATEWAY_URL, tenant JWT) with RUNNER_REPORT_PERSONA signed into
      // X-Axle-Persona. On by default whenever the tenant JWT signer exists; RUNNER_CARD_REPORTS=false disables.
      // F10: every llm coding run opens a draft, whatever the repo policy says.
      // Off until a person sets RUNNER_FORCE_DRAFT=true. pullRequest false stays a preview.
      forceDraft: (env.RUNNER_FORCE_DRAFT || 'false') === 'true',
      // F9: a coding dispatch with no binding policy is 403 before a row or a Job.
      // Off until a person sets RUNNER_POLICY_FAIL_CLOSED=true. Does not widen policies.
      policyFailClosed: (env.RUNNER_POLICY_FAIL_CLOSED || 'false') === 'true',
      // F2: a child cannot widen budget, depth, or runner dispatch.
      // Off until a person sets RUNNER_CHILD_SCOPE=true. Does not change the
      // gateway profile depth used by non-coding seats.
      childScope: (env.RUNNER_CHILD_SCOPE || 'false') === 'true',
      // F3: a second control heading refuses the dispatch, a fenced heading is
      // text, and the run stores provenance. Off until a person sets
      // RUNNER_BRIEF_IS_DATA=true. Off, parsing stays first-wins.
      briefIsData: (env.RUNNER_BRIEF_IS_DATA || 'false') === 'true',
      // F4. Both off until a person turns them on. Egress names are enforced in
      // the runner namespace; this flag is the same chart value, for the report
      // and for a job that reads it. The ceiling adds max_budget on the run key.
      egressAllowlist: (env.RUNNER_EGRESS_ALLOWLIST || 'false') === 'true',
      spendCeiling: (env.RUNNER_SPEND_CEILING || 'false') === 'true',
      // F5. Off until a person sets RUNNER_PACKAGE_MIRROR_ONLY=true. The Job
      // points npm and pip at the configured mirrors only when this and the
      // egress allowlist are both on. Off, package clients are unchanged.
      packageMirrorOnly: (env.RUNNER_PACKAGE_MIRROR_ONLY || 'false') === 'true',
      // F6. Off until a person sets RUNNER_AUDIT_RECORD=true. On, a coding run
      // writes one append-only record before the Job starts. A failed object
      // write starts no Job. Off, the job starts as it does today.
      auditRecord: (env.RUNNER_AUDIT_RECORD || 'false') === 'true',
      // Coder version stored on that record. Matches the runner image pin.
      coderVersion: (env.RUNNER_CODER_VERSION || '2.1.278').trim() || '2.1.278',
      cardReports: (env.RUNNER_CARD_REPORTS ?? 'true') === 'true',
      // ADR-019. Off until RESULT_DELIVERY=true (chart controlApi.resultDelivery).
      // On, one RESULT run-turn may post into the requester session recorded for that run.
      resultDelivery:
        String(env.RESULT_DELIVERY || '')
          .trim()
          .toLowerCase() === 'true',
      reportPersona: (env.RUNNER_REPORT_PERSONA || 'coding-agent').trim().toLowerCase(),
      // Same tool call as the dispatch: long enough for the proxy timeout, a slow
      // database, and one retry. Not long enough for a later turn. 30s..600s.
      dispatchGrantTtlSeconds: Math.min(
        600,
        Math.max(30, intOr(env, 'DISPATCH_GRANT_TTL_SECONDS', 120)),
      ),
      // llm task kind (plan C62): off unless RUNNER_LLM_ENABLED=true. The Control API mints one LiteLLM virtual key
      // per run with the LiteLLM admin key (LITELLM_ADMIN_KEY, Secret Manager platform--control-api--LITELLM_ADMIN_KEY;
      // without it llm claims are 503), budget = budget_usd, lifetime = timeout + grace; the runner reaches the proxy
      // at LLM_PROXY_URL with model alias RUNNER_LLM_MODEL.
      llm: {
        enabled: (env.RUNNER_LLM_ENABLED || 'false') === 'true',
        adminKey: env.LITELLM_ADMIN_KEY || '',
        proxyUrl: (env.LLM_PROXY_URL || 'http://llm-proxy.platform.svc.cluster.local:4000').replace(
          /\/$/,
          '',
        ),
        model: env.RUNNER_LLM_MODEL || 'coder',
        // The runner process's harness (RUNNER_CODER_ENGINE). When llm tasks
        // are enabled and neither the engine nor the command is set, the
        // runner defaults to claude, and billing uses that same default.
        // An explicit unknown engine stays unsupported and bills coder.
        harness: (() => {
          const engine = (env.RUNNER_CODER_ENGINE || '').trim().toLowerCase();
          if (engine) return engine;
          const command = (env.RUNNER_CODER_COMMAND || '').trim();
          const llmOn = (env.RUNNER_LLM_ENABLED || 'false') === 'true';
          if (llmOn && !command) return 'claude';
          return '';
        })(),
        // The argv the runner spawns (RUNNER_CODER_COMMAND). Billing reads the
        // first token only when RUNNER_CODER_ENGINE is unset.
        coderCommand: (env.RUNNER_CODER_COMMAND || '').trim(),
        keyGraceSeconds: Math.max(0, intOr(env, 'RUNNER_LLM_KEY_GRACE_SECONDS', 300)),
      },
      // Hub gateway subscription chain for a coding-runner turn (card C01).
      // The token is the gateway's existing auth token, held by this process.
      // Empty token: the coding-turn route answers 503. It is not mounted into
      // the runner namespace and it is not a LiteLLM key.
      codingGateway: {
        url: (env.HUB_GATEWAY_URL || 'http://gateway.hub.svc.cluster.local:3737').replace(
          /\/$/,
          '',
        ),
        token: env.HUB_GATEWAY_TOKEN || '',
        // Must stay above the gateway idle-retry floor. The runner's own
        // deadline (RUNNER_CODING_TURN_TIMEOUT_MS) must stay strictly above this.
        timeoutMs: (() => {
          const floor = codingTurnFloorMs();
          const timeoutMs = intOr(env, 'CODING_TURN_TIMEOUT_MS', DEFAULT_CODING_TURN_TIMEOUT_MS);
          if (timeoutMs <= floor)
            throw new ConfigError(
              `CODING_TURN_TIMEOUT_MS must be greater than the gateway coding-turn floor (${floor})`,
            );
          return timeoutMs;
        })(),
      },
      // Machine-enforced check-fix loop (Work-Topology units 5 & 7, WT F19; Spoke Build Lane L219, PL F11).
      // Off by default (inert until RUNNER_CHECKFIX_ENABLED=true). Dollar warning thresholds warn and never halt.
      checkfix: {
        enabled: (env.RUNNER_CHECKFIX_ENABLED || 'false') === 'true',
        maxAutoReruns: clamp(intOr(env, 'RUNNER_CHECKFIX_MAX_AUTO_RERUNS', 1), 0, 3),
        maxFixRounds: clamp(intOr(env, 'RUNNER_CHECKFIX_MAX_FIX_ROUNDS', 2), 1, 5),
        spendWarnQuickUsd:
          Number(env.RUNNER_CHECKFIX_SPEND_WARN_QUICK_USD) > 0
            ? Number(env.RUNNER_CHECKFIX_SPEND_WARN_QUICK_USD)
            : 5,
        spendWarnFullUsd:
          Number(env.RUNNER_CHECKFIX_SPEND_WARN_FULL_USD) > 0
            ? Number(env.RUNNER_CHECKFIX_SPEND_WARN_FULL_USD)
            : 15,
      },
      // Write-time canonical GitHub issue ownership lock (#2408, #2461, #2575). Off by default so
      // non-issue and multi-card workflows are unaffected until RUNNER_ISSUE_OWNERSHIP_ENABLED=true.
      // Default claim TTL aligns with the 4-hour maintainer claim rule (14400 seconds).
      issueOwnership: {
        enabled: (env.RUNNER_ISSUE_OWNERSHIP_ENABLED || 'false') === 'true',
        claimTtlSeconds: Math.max(60, intOr(env, 'RUNNER_ISSUE_CLAIM_TTL_SECONDS', 14400)),
        reservationTtlSeconds: Math.max(
          30,
          intOr(env, 'RUNNER_ISSUE_RESERVATION_TTL_SECONDS', 300),
        ),
        tenants: String(env.RUNNER_ISSUE_OWNERSHIP_TENANTS || '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        boards: String(env.RUNNER_ISSUE_OWNERSHIP_BOARDS || '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      },
    },
    // Software Factory module flags (PRD sections 3 & 8; plan unit S104).
    // Every key defaults to false and parses true only when its SF_* variable
    // is the exact string 'true'. Each phase key is true only when SF_ENABLED
    // is also 'true'. Later-phase keys are parsed here and left unread until
    // their phase lands so future phases do not contend on config.js.
    softwareFactory: parseSoftwareFactoryConfig(env),
    // Reviewer persona for runner PRs (plan Section 8). Auto review calls the
    // LiteLLM proxy with REVIEWER_LLM_KEY (Secret Manager
    // platform--control-api--REVIEWER_LLM_KEY); empty key disables auto review
    // (manual decisions through POST /api/reviews/:id/decision still work).
    reviews: {
      // Globs (`**`, `*`) of paths a persona may approve alone; anything else is comment-only.
      routinePaths: splitList(
        env.REVIEW_ROUTINE_PATHS ||
          'docs/**,spokes/*/values.yaml,spokes/*/modules.yaml,versions.yaml',
      ),
      auto: (env.REVIEWER_AUTO ?? (env.REVIEWER_LLM_KEY ? 'true' : 'false')) === 'true',
      model: env.REVIEWER_MODEL || 'reviewer',
      persona: env.REVIEWER_PERSONA || 'governance',
      display: env.REVIEWER_DISPLAY || 'Gabriela — Governance',
      llmProxyUrl: (
        env.LLM_PROXY_URL || 'http://llm-proxy.platform.svc.cluster.local:4000'
      ).replace(/\/$/, ''),
      llmKey: env.REVIEWER_LLM_KEY || '',
      // The one merge the Control API makes (guide section 13, ADR-006 (3)): JSON per repository,
      // {"owner/docs-repo": {"paths": ["wiki/**"], "method": "squash", "waitSeconds": 600}}. After an
      // `approve` on a routine review whose files all match, the PR is merged once its checks pass.
      autoMerge: env.REVIEW_AUTO_MERGE || '',
      // F11: REVIEW_AUTO_MERGE skips a pull request whose diff touches a core
      // glob in policies/merge-classes.yaml. Off until a person sets
      // REVIEW_CORE_REQUIRES_HUMAN=true. Routine paths keep auto-merge.
      coreRequiresHuman: (env.REVIEW_CORE_REQUIRES_HUMAN || 'false') === 'true',
      // F1: a hub runner pull request merges only when required checks concluded
      // success on the head sha, the work-topology reviewer approved that sha,
      // and the approval of record for the changed paths exists. Off until a
      // person sets REVIEW_REQUIRE_VERIFIED=true. Skipped does not count.
      requireIndependentVerification: (env.REVIEW_REQUIRE_VERIFIED || 'false') === 'true',
      // SSF F1 universal reviewer: when true alongside REVIEW_REQUIRE_VERIFIED,
      // independent verification applies to all non-tenant PRs (human, IDE, external,
      // or runner). Off until a person sets REVIEW_ALL_PR_SOURCES=true.
      reviewAllSources: (env.REVIEW_ALL_PR_SOURCES || 'false') === 'true',
      // After a real no-blocker review, dismiss this reviewer App's own earlier
      // CHANGES_REQUESTED reviews. Default on. Only the exact strings omitted
      // or "true" enable it; "false" and any other value disable it.
      selfDismissSuperseded:
        env.REVIEWS_SELF_DISMISS_SUPERSEDED == null || env.REVIEWS_SELF_DISMISS_SUPERSEDED === ''
          ? true
          : env.REVIEWS_SELF_DISMISS_SUPERSEDED === 'true',
      // Tenant reviews (spoke wiki; project workflow, plan C61): a tenant runner's review is never auto-reviewed
      // by the hub reviewer (tenant content stays in the tenant); the tenant's own reviewer persona decides
      // through the tenant-scoped routes. `routine` for a tenant review means every file is under the tenant
      // routine paths REVIEW_TENANT_ROUTINE_PATHS (default wiki/**, datasets/**, dashboards/**, content/**);
      // an approve outside them is downgraded to a comment (human merge). A routine approve merges when
      // REVIEW_TENANT_AUTO_MERGE (JSON {paths?, method?, waitSeconds?}; paths default to the routine list;
      // squash, 600 s; `off` disables) covers every changed file. Parsed by automerge.parseTenantAutoMerge.
      tenantAutoMerge: env.REVIEW_TENANT_AUTO_MERGE ?? '{"method":"squash","waitSeconds":600}',
      tenantPaths: splitList(
        env.REVIEW_TENANT_ROUTINE_PATHS || 'wiki/**,datasets/**,dashboards/**,content/**',
      ),
      // PL F8 (L203): tenant persona ids allowed to submit `approve` on tenant reviews (default `reviewer`).
      // Non-reviewer seats attempting `approve` get 403; `comment` and `request_changes` stay allowed.
      tenantReviewerPersonas: splitList(env.REVIEW_TENANT_REVIEWER_PERSONAS || 'reviewer').map(
        (p) => p.toLowerCase(),
      ),
    },
    // Daily digest and docs proxy (ADR-006; docs/operations/fleet-operations-guide.md). Repositories
    // whose merged PRs the digest lists and whose docs personas may read: DIGEST_REPOS, else the runner
    // allowlist, else the fleet repo. The guide lives in the platform repo (the one not named *-fleet or
    // *packs) unless DIGEST_GUIDE_REPO says otherwise.
    digest: {
      // Repositories the digest lists (merged PRs, practice changes). Defaults to the runner allowlist,
      // minus any repository named in DOCS_EXTRA_REPOS: the product-wiki repo is a runner target and a
      // docs source, but its own PRs are the digest's output, not its input.
      repos: (() => {
        const extra = new Set(splitList(env.DOCS_EXTRA_REPOS || '').map((e) => e.split(':')[0]));
        return splitList(
          env.DIGEST_REPOS || env.RUNNER_ALLOWED_REPOS || env.FLEET_REPO || '',
        ).filter((r) => env.DIGEST_REPOS || !extra.has(r));
      })(),
      // Extra repositories the docs proxy (not the digest) serves, each limited to path globs:
      // `owner/repo[:glob|glob]`, e.g. the product-wiki repo restricted to `wiki/**`.
      extraRepos: splitList(env.DOCS_EXTRA_REPOS || ''),
      guideRepo: env.DIGEST_GUIDE_REPO || '',
      guidePath: env.DIGEST_GUIDE_PATH || 'docs/operations/fleet-operations-guide.md',
      cacheSeconds: Math.max(0, intOr(env, 'DIGEST_CACHE_SECONDS', 300)),
    },
    // Stale-draft PR sweeper (PRC2): deterministic daily sweep. Mutation scope is explicit:
    // STALE_DRAFT_REPOS MUST list exact `owner/repo` slugs and never falls back to DIGEST_REPOS,
    // RUNNER_ALLOWED_REPOS, or FLEET_REPO (unset or empty yields [] and fails closed with zero
    // writes). The sweep closes pull requests and keeps their branches, so it is an explicit
    // opt-in: STALE_DRAFT_ENABLED=true. STALE_DRAFT_DRY_RUN=true lists candidates without writing
    // anything. STALE_DRAFT_EXEMPT_LABELS adds exemptions on top of mandatory human holds
    // (human-review, needs-human, human-gated, needs-casey, hold, on-hold, keep-open, do-not-close).
    staleDrafts: (() => {
      const warnDays = Math.max(1, intOr(env, 'STALE_DRAFT_WARN_DAYS', 7));
      const closeDays = Math.max(1, intOr(env, 'STALE_DRAFT_CLOSE_DAYS', 14));
      if (closeDays <= warnDays)
        throw new ConfigError('STALE_DRAFT_CLOSE_DAYS must be greater than STALE_DRAFT_WARN_DAYS');
      const parsedRepos = normalizeStaleDraftRepos(splitList(env.STALE_DRAFT_REPOS || ''));
      if (parsedRepos.invalid.length > 0) {
        throw new ConfigError(
          `STALE_DRAFT_REPOS entries must be exact owner/repo names: ${parsedRepos.invalid.join(', ')}`,
        );
      }
      return {
        enabled: env.STALE_DRAFT_ENABLED === 'true',
        dryRun: env.STALE_DRAFT_DRY_RUN === 'true',
        repos: parsedRepos.valid,
        warnDays,
        closeDays,
        exemptLabels: mergeStaleDraftExemptLabels(
          env.STALE_DRAFT_EXEMPT_LABELS !== undefined
            ? splitList(env.STALE_DRAFT_EXEMPT_LABELS)
            : [],
        ),
        intervalSeconds: Math.max(3600, intOr(env, 'STALE_DRAFT_INTERVAL_SECONDS', 86_400)),
      };
    })(),
    // Read-only repository access for hub personas (GET /api/repos/*; repos.js). REPOS_ALLOWLIST is a
    // comma list of repository names in REPOS_ORG (`axle,ghost-theme-*`) or `owner/name` entries; empty
    // disables the routes (503). REPOS_ORG defaults to the fleet repo's owner.
    repos: {
      org: env.REPOS_ORG || String(env.FLEET_REPO || '').split('/')[0] || '',
      allowlist: splitList(env.REPOS_ALLOWLIST || ''),
      maxFileBytes: Math.min(
        Math.max(intOr(env, 'REPOS_MAX_FILE_BYTES', 256 * 1024), 4 * 1024),
        1024 * 1024,
      ),
      cacheSeconds: Math.max(0, intOr(env, 'REPOS_CACHE_SECONDS', 120)),
      // Explicit merge gate. Empty human list fails closed for class b/core. Reviewer logins are added
      // to the reviewer App's bot login when that App is configured. Neither list widens auto-merge.
      mergeHumanLogins: splitList(env.REPOS_MERGE_HUMAN_LOGINS || ''),
      mergeReviewerLogins: splitList(env.REPOS_MERGE_REVIEWER_LOGINS || ''),
      mergeClassesPath: env.FLEET_MERGE_CLASSES_PATH || 'policies/merge-classes.yaml',
      // Issue creation (repos_issue_create, spoke hub_issue_file) is narrower than the read allowlist:
      // same entry syntax. The default is the platform repo itself (brightwire-ai/axle), not "axle"
      // in whatever org this edge's REPOS_ORG names.
      issueAllowlist: splitList(env.REPOS_ISSUE_ALLOWLIST ?? 'brightwire-ai/axle'),
      issueLabels: splitList(env.REPOS_ISSUE_LABELS ?? 'bug,docs,enhancement,question'),
      // from:<caller> on hub-agent and hub-admin filings. `hub` files directly. Any other id
      // (for example acme) is a customer edge: the same callers are still on, and each issue also
      // opens a hub support request. This is the edge's name, not an opt-in.
      // A customer edge does not call GitHub for a repository outside REPOS_ORG. It signs with
      // its existing fleet App key and calls PLATFORM_REPOS_URL. That origin is a fleet value
      // (no default hostname: core knows no installation). Unset, the edge refuses those calls
      // instead of using its own App. The platform hub (issueFrom hub) keeps calling GitHub
      // itself and ignores the URL. platformCallers is the inbound allowlist on that hub.
      issueFrom: issueFromOf(env),
      // Public name on issue and comment footers. A display name or chat handle.
      // Empty uses "hub admin (<issueFrom>)". Never an email address.
      publicHandle: publicHandleOf(env),
      platformHubUrl: (() => {
        const set = env.PLATFORM_REPOS_URL;
        if (set === undefined || set === '') return '';
        try {
          return validatePlatformHubUrl(set);
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      platformCallers: (() => {
        try {
          return parsePlatformCallers(env.PLATFORM_REPOS_CALLERS || '');
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      // Status comments on an issue labeled from:<caller> or affects:<caller>
      // (repos_issue_comment). Opt-out by default: hub and every verified caller in
      // PLATFORM_REPOS_CALLERS may comment unless REPOS_ISSUE_COMMENT_ENABLED is off
      // or the caller is listed in REPOS_ISSUE_COMMENT_OPT_OUT. When
      // REPOS_ISSUE_COMMENT_CALLERS is explicitly non-empty, it narrows comments to
      // that allowlist. A customer edge forwards the comment through the platform hub.
      issueCommentEnabled: (() => {
        const v = env.REPOS_ISSUE_COMMENT_ENABLED;
        if (v === undefined || v === '') return true;
        const s = String(v).trim().toLowerCase();
        if (['1', 'true', 'on', 'yes'].includes(s)) return true;
        if (['0', 'false', 'off', 'no'].includes(s)) return false;
        throw new ConfigError('REPOS_ISSUE_COMMENT_ENABLED must be on or off');
      })(),
      issueCommentOptOut: (() => {
        try {
          return parseIssueCommentCallers(
            env.REPOS_ISSUE_COMMENT_OPT_OUT || '',
            'REPOS_ISSUE_COMMENT_OPT_OUT',
          );
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      issueCommentCallers: (() => {
        try {
          return parseIssueCommentCallers(env.REPOS_ISSUE_COMMENT_CALLERS || '');
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      // Hub-caller issue filings per caller per UTC day (repos_issue_create and platform-edge relays).
      // Separate from SPOKE_ISSUE_DAILY_CAP (default 10) so hub callers are not constrained by the spoke cap.
      issueDailyCap: Math.max(1, intOr(env, 'REPOS_ISSUE_DAILY_CAP', 50)),
      // Separate from REPOS_ISSUE_DAILY_CAP / SPOKE_ISSUE_DAILY_CAP so a status note does not spend the filing budget.
      issueCommentDailyCap: Math.max(1, intOr(env, 'REPOS_ISSUE_COMMENT_DAILY_CAP', 15)),
      // Plain spoke agents. On for every spoke unless the fleet kill switch is off or the slug is
      // opted out. Hub agents and hub admin assistants do not consult this.
      spokeIssue: {
        enabled: (() => {
          const v = env.SPOKE_ISSUE_ENABLED;
          if (v === undefined || v === '') return true;
          const s = String(v).trim().toLowerCase();
          if (['1', 'true', 'on', 'yes'].includes(s)) return true;
          if (['0', 'false', 'off', 'no'].includes(s)) return false;
          throw new ConfigError('SPOKE_ISSUE_ENABLED must be on or off');
        })(),
        optOut: splitList(env.SPOKE_ISSUE_OPT_OUT || '').map((s) => s.toLowerCase()),
        // Per-spoke opt-out disabling legacy tenant control_api_request /hub-repo/* and /hub-issue
        // routes with HTTP 410 (brightwire-ai/axle#2358 Phase 5B). Does not affect principal.kind === 'mcp-github'.
        legacyControlApiOptOut: new Set(
          splitList(env.SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT || '').map((s) => s.toLowerCase()),
        ),
        repo: env.SPOKE_ISSUE_REPO || 'axle',
        dailyCap: Math.max(1, intOr(env, 'SPOKE_ISSUE_DAILY_CAP', 10)),
        // Deprecated optional override for spoke hub-repo reads/writes (owner/name entries).
        // Default is the platform repo only (brightwire-ai/axle); per-spoke grants belong in
        // SPOKE_REPO_DEFAULTS, SPOKE_REPO_POLICIES, and RUNNER_TENANT_REPOS.
        readAllowlist: (() => {
          const raw = env.SPOKE_REPO_READ_ALLOWLIST;
          const entries = splitList(raw === undefined ? 'brightwire-ai/axle' : raw);
          for (const entry of entries) {
            if (!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(entry) || entry.includes('*'))
              throw new ConfigError(`SPOKE_REPO_READ_ALLOWLIST entry ${entry} must be owner/name`);
          }
          return entries;
        })(),
        readAllowlistExplicit:
          env.SPOKE_REPO_READ_ALLOWLIST !== undefined &&
          String(env.SPOKE_REPO_READ_ALLOWLIST).trim() !== '',
      },
      // Product director bounded issue decisions (issue #1665). Off unless both tenant and
      // persona are set. Uses a dedicated GitHub App (Issues R/W, Metadata R only).
      productDecision: {
        tenant: String(env.PRODUCT_DECISION_TENANT || '')
          .trim()
          .toLowerCase(),
        persona: String(env.PRODUCT_DECISION_PERSONA || '')
          .trim()
          .toLowerCase(),
        dailyCap: Math.max(1, intOr(env, 'PRODUCT_DECISION_DAILY_CAP', 30)),
        appId: env.PRODUCT_DECISION_GITHUB_APP_ID || '',
        installationId: env.PRODUCT_DECISION_GITHUB_APP_INSTALL_ID || '',
        privateKeyPem: env.PRODUCT_DECISION_GITHUB_APP_PRIVATE_KEY || '',
      },
      spokeDefaults: (() => {
        try {
          return parseSpokeRepoDefaults(env.SPOKE_REPO_DEFAULTS);
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      spokePolicies: (() => {
        try {
          return parseSpokeRepoPolicies(env.SPOKE_REPO_POLICIES);
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      // Allowlisted fleet workflows a hub-admin session may dispatch and inspect through Axle MCP.
      // Empty fails closed. Each entry pins the ref (default main) and optional server-enforced
      // fixedInputs (for example verify_only: "true" on install.yml).
      workflowAllowlist: (() => {
        const raw = env.REPOS_WORKFLOW_ALLOWLIST;
        if (raw === undefined || raw === '') return [];
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new ConfigError('REPOS_WORKFLOW_ALLOWLIST must be a JSON array');
        }
        try {
          return parseWorkflowAllowlist(
            parsed,
            env.REPOS_ORG || String(env.FLEET_REPO || '').split('/')[0] || '',
          );
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      // Implicit Hub Pulse / auto-update permit for the configured fleet repo's adopt-release.yml.
      // Default on. Explicit false disables it. Malformed values fail closed at startup.
      // Does not widen REPOS_WORKFLOW_ALLOWLIST, general dispatch, or MCP workflow tools.
      releaseAdoptImplicit: (() => {
        const raw = env.REPOS_RELEASE_ADOPT_IMPLICIT;
        if (raw === undefined || raw === '') return true;
        const s = String(raw).trim().toLowerCase();
        if (['1', 'true', 'on', 'yes'].includes(s)) return true;
        if (['0', 'false', 'off', 'no'].includes(s)) return false;
        throw new ConfigError('REPOS_RELEASE_ADOPT_IMPLICIT must be on or off');
      })(),
    },
    // Opt-out GitHub issue watch poller (issue-watch.js). Automatically watches issues filed
    // through repos_issue_create / hub_issue_file and discovers open from:<caller>/affects:<caller>
    // issues, waking the creator when maintainers comment, add collaboration labels, or close.
    issueWatch: {
      enabled: (() => {
        const v = env.ISSUE_WATCH_ENABLED;
        if (v === undefined || v === '') return true;
        const s = String(v).trim().toLowerCase();
        if (['1', 'true', 'on', 'yes'].includes(s)) return true;
        if (['0', 'false', 'off', 'no'].includes(s)) return false;
        throw new ConfigError('ISSUE_WATCH_ENABLED must be on or off');
      })(),
      intervalSeconds: Math.max(60, intOr(env, 'ISSUE_WATCH_INTERVAL_SECONDS', 600)),
      coalesceSeconds: Math.max(60, intOr(env, 'ISSUE_WATCH_COALESCE_SECONDS', 600)),
      maxWakesPerDay: Math.max(1, Math.min(50, intOr(env, 'ISSUE_WATCH_MAX_WAKES_PER_DAY', 6))),
      discoveryEnabled: (() => {
        const v = env.ISSUE_WATCH_DISCOVERY_ENABLED;
        if (v === undefined || v === '') return true;
        const s = String(v).trim().toLowerCase();
        if (['1', 'true', 'on', 'yes'].includes(s)) return true;
        if (['0', 'false', 'off', 'no'].includes(s)) return false;
        throw new ConfigError('ISSUE_WATCH_DISCOVERY_ENABLED must be on or off');
      })(),
      optOutRepos: splitList(env.ISSUE_WATCH_OPT_OUT_REPOS || '').map((s) => s.toLowerCase()),
    },
    // Per-seat Planka identity for runtime specialists (runtime-specialists D13, website plan U13). Off unless
    // SPECIALIST_PLANKA_SEATS=on; then only spokes in SPECIALIST_PLANKA_SEAT_TENANTS that also have their own
    // provisioner key file <slug>__SEAT_ADMIN_API_KEY in SPECIALIST_PLANKA_SEAT_ADMIN_DIR (chart-mounted).
    specialistPlankaSeats: {
      enabled: (env.SPECIALIST_PLANKA_SEATS || 'off') === 'on',
      tenants: splitList(env.SPECIALIST_PLANKA_SEAT_TENANTS || ''),
      emailDomain: env.SPECIALIST_PLANKA_SEAT_EMAIL_DOMAIN || '',
      adminDir: env.SPECIALIST_PLANKA_SEAT_ADMIN_DIR || '',
      urlTemplate: env.SPECIALIST_PLANKA_SEAT_URL_TEMPLATE || env.PLANKA_URL_TEMPLATE || '',
      // Board seating persona on the governed gateway; `main` by default, empty = the legacy tenant key.
      seatingPersona: env.SPECIALIST_PLANKA_SEAT_SEATING_PERSONA ?? 'main',
    },
    // Deterministic project sweep (plan C20, PRD 5.6): hourly, no model, per tenant in SWEEP_TENANTS
    // (JSON {"<slug>": {"enabled": true, "mode": "report|comment|act", "thresholds": {...}}}; empty = off).
    // Reads boards through the governed gateway with a self-minted tenant JWT (needs tenantJwt).
    sweep: {
      intervalSeconds: Math.max(300, intOr(env, 'SWEEP_INTERVAL_SECONDS', 3600)),
      mode: (() => {
        const m = env.SWEEP_MODE || 'report';
        if (!['report', 'comment', 'act'].includes(m))
          throw new ConfigError('SWEEP_MODE must be report, comment or act');
        return m;
      })(),
      gatewayUrl: (
        env.GOVERNED_GATEWAY_URL || 'http://governed-gateway.platform.svc.cluster.local:8080'
      ).replace(/\/$/, ''),
      tenants: env.SWEEP_TENANTS || '',
      // JSON overrides of the placeholder thresholds (D11): noReportHours, humanWaitBusinessDays,
      // questionWaitHours, qaWaitHours, maxFindingsPerCard.
      thresholds: env.SWEEP_THRESHOLDS || '',
      // Planka account -> persona id, per tenant slug. Empty leaves the image builtin: server.js
      // maps the hub chief-of-staff names onto `main` for cfg.hub.tenantSlug only. A spoke stays
      // unmapped unless this object names it. A key here overrides the builtin for that name.
      personaAliases: (() => {
        try {
          return parsePersonaAliases(env.SWEEP_PERSONA_ALIASES || '');
        } catch (err) {
          throw new ConfigError(err.message);
        }
      })(),
      // GitHub issue follow on one hub Planka board. Off unless ISSUE_FOLLOW_ENABLED=true
      // and ISSUE_FOLLOW_BOARD_ID names that board. The sweep then checks linked issues
      // without a model call. See docs/guides/agent-escalation.md.
      issueFollow: (() => {
        const enabled = env.ISSUE_FOLLOW_ENABLED === 'true';
        const boardId = String(env.ISSUE_FOLLOW_BOARD_ID || '').trim();
        const rawMode = String(env.ISSUE_FOLLOW_MODE || '')
          .trim()
          .toLowerCase();
        const mode = rawMode || 'inherit';
        if (!['inherit', 'report', 'act'].includes(mode)) {
          throw new ConfigError('ISSUE_FOLLOW_MODE must be one of inherit, report, or act');
        }
        if (enabled && !/^\d{1,32}$/.test(boardId)) {
          throw new ConfigError(
            'ISSUE_FOLLOW_BOARD_ID must be a numeric Planka board id when ISSUE_FOLLOW_ENABLED is true',
          );
        }
        return { enabled, boardId, mode };
      })(),
    },
    // Tenant window spend from LiteLLM spend logs (plan C23, D7): GET /api/tenants/:slug/spend and the
    // sweep's window-spend source. LITELLM_SPEND_KEY (Secret Manager platform--control-api--LITELLM_SPEND_KEY,
    // an admin/read key of the proxy) enables it; empty = route 503 and the sweep's spend rules stay quiet.
    spend: {
      url: (
        env.LITELLM_SPEND_URL ||
        env.LLM_PROXY_URL ||
        'http://llm-proxy.platform.svc.cluster.local:4000'
      ).replace(/\/$/, ''),
      key: env.LITELLM_SPEND_KEY || '',
      // /spend/logs/ui (paginated, datetime precision) or /spend/logs (plain array).
      logsPath: env.LITELLM_SPEND_LOGS_PATH || '/spend/logs/ui',
      pageSize: Math.min(Math.max(intOr(env, 'LITELLM_SPEND_PAGE_SIZE', 20), 1), 500),
      maxPages: Math.max(intOr(env, 'LITELLM_SPEND_MAX_PAGES', 250), 1),
      cacheSeconds: Math.max(0, intOr(env, 'LITELLM_SPEND_CACHE_SECONDS', 60)),
      maxWindowDays: Math.min(Math.max(intOr(env, 'LITELLM_SPEND_MAX_WINDOW_DAYS', 31), 1), 366),
      defaultWindowHours: Math.max(1, intOr(env, 'LITELLM_SPEND_DEFAULT_WINDOW_HOURS', 24)),
    },
    // LiteLLM management for hub personas (docs/plan/llm-proxy-management-plan.md; PRD 12.1 policies):
    // GET /api/llm-proxy/{health,models,keys,allowlist}, POST reconcile and probe. LITELLM_ADMIN_KEY is the
    // same secret the llm runner tasks use (platform--control-api--LITELLM_ADMIN_KEY); empty = routes 503.
    // The reconciler copies the fleet allowlist tier onto the keys whose alias matches LLM_PROXY_MANAGED_ALIASES
    // minus LLM_PROXY_EXCLUDE_ALIASES (`reviewer` keeps its own alias map; exclusion wins). Sync modes: `off`
    // (reads and probe only), `manual` (POST reconcile), `auto` (a loop every LLM_PROXY_SYNC_SECONDS replaces
    // tools/llm-proxy-sync-keys.sh). runners.llm keeps its own copy of the URL and key on purpose.
    llmProxy: {
      url: (env.LLM_PROXY_URL || 'http://llm-proxy.platform.svc.cluster.local:4000').replace(
        /\/$/,
        '',
      ),
      adminKey: env.LITELLM_ADMIN_KEY || '',
      allowlistPath: env.LLM_PROXY_ALLOWLIST_PATH || 'policies/model-allowlist.yaml',
      tier: env.LLM_PROXY_ALLOWLIST_TIER || 'default',
      managedAliases: splitList(env.LLM_PROXY_MANAGED_ALIASES || 'tenant-*,hub-agents'),
      excludeAliases: splitList(env.LLM_PROXY_EXCLUDE_ALIASES || 'reviewer'),
      syncMode: (() => {
        const m = env.LLM_PROXY_SYNC_MODE || 'manual';
        if (!['off', 'manual', 'auto'].includes(m))
          throw new ConfigError('LLM_PROXY_SYNC_MODE must be off, manual or auto');
        return m;
      })(),
      syncSeconds: Math.max(60, intOr(env, 'LLM_PROXY_SYNC_SECONDS', 300)),
      probePerHour: Math.max(1, intOr(env, 'LLM_PROXY_PROBE_PER_HOUR', 30)),
      cacheSeconds: Math.max(0, intOr(env, 'LLM_PROXY_CACHE_SECONDS', 60)),
      // Budget reconcile (docs/prd/budget-control-plane.md phase 1; llmbudget.js): fleet `budgets` -> one LiteLLM
      // team per spoke + the hub team, keys under them, persona key caps, spoke-cap thresholds. `off` (the
      // default: dry-run reads only, nothing written), `manual` (POST /api/llm-proxy/budgets/reconcile), `auto`
      // (also a loop every LLM_BUDGET_SYNC_SECONDS).
      budgets: {
        syncMode: (() => {
          const m = env.LLM_BUDGET_SYNC_MODE || 'off';
          if (!['off', 'manual', 'auto'].includes(m))
            throw new ConfigError('LLM_BUDGET_SYNC_MODE must be off, manual or auto');
          return m;
        })(),
        syncSeconds: Math.max(60, intOr(env, 'LLM_BUDGET_SYNC_SECONDS', 300)),
        alertPercent: Math.min(Math.max(intOr(env, 'LLM_BUDGET_ALERT_PERCENT', 80), 1), 99),
        spokesPath: env.LLM_BUDGET_SPOKES_PATH || 'spokes',
        hubValuesPath: env.LLM_BUDGET_HUB_VALUES_PATH || 'hub/agents-values.yaml',
        hubSharedAliases: splitList(env.LLM_BUDGET_HUB_SHARED_ALIASES || 'hub-agents'),
        hubPersonaPrefix: env.LLM_BUDGET_HUB_PERSONA_PREFIX ?? 'hub-',
        hubServiceKeys: parseHubServiceKeys(env.LLM_BUDGET_HUB_SERVICE_KEYS, { strict: true }),
        keyCapAlertCooldownSeconds: clamp(
          intOr(env, 'LLM_BUDGET_KEY_CAP_ALERT_COOLDOWN_SECONDS', 21_600),
          60,
          604_800,
        ),
      },
    },
    // Fast path (plan C22, PRD 5.6 (3)): the 5-minute no-model mention / report / human-comment check
    // over the same tenants as the sweep (SWEEP_TENANTS), waking the mentioned or owning persona with a
    // bounded run-turn in act mode. FASTPATH_ENABLED=false turns the poll off (the webhook still pokes).
    fastpath: {
      cardBaseUrl: env.FASTPATH_CARD_BASE_URL || '',
      assistantRoute: ['off', 'shadow', 'live'].includes(env.FASTPATH_ASSISTANT_ROUTE)
        ? env.FASTPATH_ASSISTANT_ROUTE
        : 'off',
      enabled: (env.FASTPATH_ENABLED ?? 'true') !== 'false',
      intervalSeconds: Math.max(60, intOr(env, 'FASTPATH_INTERVAL_SECONDS', 300)),
      // One wake per card per cooldown (15 min): later events inside it are consumed, not acted on.
      cooldownSeconds: Math.max(60, intOr(env, 'FASTPATH_COOLDOWN_SECONDS', 900)),
      commentsPerCard: Math.min(Math.max(intOr(env, 'FASTPATH_COMMENTS_PER_CARD', 10), 1), 50),
    },
    // Planka webhook receiver (POST /api/tenants/:slug/hooks/planka): per-tenant secrets as JSON
    // {"<slug>": "<secret>"} (PLANKA_WEBHOOK_SECRETS) and/or one shared secret (PLANKA_WEBHOOK_SECRET,
    // Secret Manager platform--control-api--PLANKA_WEBHOOK_SECRET). Neither set = endpoint 503.
    plankaWebhook: {
      secrets: env.PLANKA_WEBHOOK_SECRETS || '',
      secret: env.PLANKA_WEBHOOK_SECRET || '',
      replayWindowSeconds: Math.max(60, intOr(env, 'PLANKA_WEBHOOK_REPLAY_SECONDS', 600)),
    },
    // Hub admin policy (PRD hub-admin-kit F7, F9): policies/hub-admin.yaml in the fleet repo, served on
    // GET /api/hub/admin-policy (MCP operator_policy) and used for the `Decision needed:` reply check. Off unless
    // HUB_ADMIN_POLICY_ENABLED=true. HUB_ADMIN_POLICY_CALLERS (JSON array) adds non-human readers: the assistant's
    // responder service accounts ({kind: service-account, clientId}) or a persona ({kind: hub-agent, persona}).
    hubAdminPolicy: {
      enabled: env.HUB_ADMIN_POLICY_ENABLED === 'true',
      repo: env.HUB_ADMIN_POLICY_REPO || env.FLEET_REPO || '',
      base: env.FLEET_BASE_BRANCH || 'main',
      path: env.HUB_ADMIN_POLICY_PATH || 'policies/hub-admin.yaml',
      callers: parseHubAdminPolicyCallers(env.HUB_ADMIN_POLICY_CALLERS),
    },
    // Hub admin assistant memory (PRD hub-admin-kit 6.10.2, phase 10g): the hub_memory_note queue. Off unless
    // HUB_MEMORY_ENABLED=true (chart controlApi.hubMemory.enabled). Callers are the hubAdminPolicy readers
    // (HUB_ADMIN_POLICY_CALLERS). notesPerDay: chart memoryArchive.hubAdminAssistant.notesPerDay.
    // Optional GitHub webhook fast-path (hooks/github.js): POST /api/hooks/github & /api/github/webhooks. Empty secret = 503.
    githubWebhook: parseGithubWebhookConfig(env),
    // Opt-in GitHub App event routing to scoped maintenance-spoke personas (#2580).
    // Disabled (enabled=false) and dry-run (dryRun=true) by default.
    githubSpokeRouting: (() => {
      try {
        return parseGithubSpokeRoutingConfig(env);
      } catch (err) {
        throw new ConfigError(err.message);
      }
    })(),
    hubMemory: {
      enabled: env.HUB_MEMORY_ENABLED === 'true',
      notesPerDay: Math.max(1, intOr(env, 'HUB_MEMORY_NOTES_PER_DAY', 50)),
    },
    // Hub admin routine scheduler (PRD hub-admin-kit 6.3, ADR-015). Off unless ASSISTANT_SCHEDULER_ENABLED=true.
    // mode shadow (default) audits routine.scheduled and wakes nothing; live enqueues a routine row on the mention
    // queue for the responders rule. Needs the hub admin policy (HUB_ADMIN_POLICY_ENABLED) and the docs proxy.
    // repo unset means the platform docs repo (like digest.guideRepo), not the first listed — on Brightwire that
    // first entry is the fleet repo and every tick failed.
    assistantScheduler: {
      enabled: env.ASSISTANT_SCHEDULER_ENABLED === 'true',
      mode: (() => {
        const m = env.ASSISTANT_SCHEDULER_MODE || 'shadow';
        if (m !== 'shadow' && m !== 'live')
          throw new ConfigError('ASSISTANT_SCHEDULER_MODE must be shadow or live');
        return m;
      })(),
      rule: env.ASSISTANT_SCHEDULER_RULE || 'hub-admin-assistant',
      repo: env.ASSISTANT_SCHEDULER_ROUTINES_REPO || '',
      path: env.ASSISTANT_SCHEDULER_ROUTINES_PATH || 'docs/routines/hub-admin',
      missAfterSeconds: Math.max(300, intOr(env, 'ASSISTANT_SCHEDULER_MISS_AFTER_SECONDS', 1800)),
      missNotice: env.ASSISTANT_SCHEDULER_MISS_NOTICE !== 'false',
    },
    // Agent liveness alarm. On unless AGENT_HEARTBEAT_ENABLED=false. Probes every tenant
    // sidecar's /agent-liveness (a state-database read, no model turn). A slug in
    // AGENT_HEARTBEAT_TENANTS can set enabled:false or a different agent id.
    agentHeartbeat: parseAgentHeartbeat(env),
    // Hub Mattermost mention router (ADR-011). Off unless MENTION_ROUTER_ENABLED=true.
    // The webhook token and the outbound HMAC secret come from Secret Manager and are
    // never written into a values file. A bad rule set refuses to start.
    mentionRouter: (() => {
      try {
        return parseMentionRouterConfig(env);
      } catch (err) {
        throw new ConfigError(err.message);
      }
    })(),
    assistantQueue: (() => {
      try {
        return parseAssistantQueueConfig(env);
      } catch (err) {
        throw new ConfigError(err.message);
      }
    })(),
    // Opt-in thread loop. Unset stays off: one reply per mention, per-card stall wakes, mentions webhook.
    threadLoop: (() => {
      try {
        return parseThreadLoopConfig(env);
      } catch (err) {
        throw new ConfigError(err.message);
      }
    })(),
    // Diagnostics lane (hub-agent capabilities plan 4.2; PRD 9.2 Kubernetes row): read-only pods, logs,
    // events and Argo CD Applications through GET /api/diagnostics/*. Readable namespaces are every tenant
    // namespace plus DIAG_PLATFORM_NAMESPACES; needs the Kubernetes client (K8S_ENABLED). Log reads are
    // capped by bytes and tail lines so a persona's context window cannot be flooded.
    diagnostics: {
      enabled: (env.DIAG_ENABLED ?? 'true') !== 'false',
      platformNamespaces: splitList(env.DIAG_PLATFORM_NAMESPACES || 'platform,argocd,runners').map(
        (ns) => {
          if (!K8S_NAMESPACE_RE.test(ns))
            throw new ConfigError(`DIAG_PLATFORM_NAMESPACES: ${ns} is not a namespace name`);
          return ns;
        },
      ),
      argocdNamespace: env.DIAG_ARGOCD_NAMESPACE || 'argocd',
      logMaxBytes: clamp(intOr(env, 'DIAG_LOG_MAX_BYTES', 65536), 4096, 1048576),
      logMaxTailLines: clamp(intOr(env, 'DIAG_LOG_MAX_TAIL_LINES', 1000), 10, 5000),
    },
    // IT operator `human` principal (ADR-010 (1), plan OP03): Keycloak access tokens from the listed realms.
    // Unset OIDC_ISSUERS = no human token is ever accepted (fail closed; R1 rollback).
    oidc: parseOidcConfig(env),
    // AX2 row-scoped restricted assistant sessions (PRD hub-admin-assistant-kit 9.6).
    assistantSession: {
      hubId:
        String(env.ASSISTANT_SESSION_HUB_ID || 'hub')
          .trim()
          .toLowerCase() || 'hub',
      writeCap: clamp(intOr(env, 'ASSISTANT_RUN_WRITE_CAP', DEFAULT_ASSISTANT_WRITE_CAP), 1, 100),
    },
    // AX0/P7 Keycloak hub-admin directory (read-only view-users) & chat_identities enrollment.
    // Disabled when KEYCLOAK_DIRECTORY_CLIENT_ID is unset (fail closed).
    hubDirectory: (() => {
      const clientId = String(env.KEYCLOAK_DIRECTORY_CLIENT_ID || '').trim();
      const clientSecret = String(env.KEYCLOAK_DIRECTORY_CLIENT_SECRET || '').trim();
      const baseUrl = String(env.KEYCLOAK_ADMIN_URL || '').trim();
      const realm = String(env.KEYCLOAK_HUB_REALM || 'hub').trim() || 'hub';
      const hubAdminsGroup =
        String(env.KEYCLOAK_HUB_ADMINS_GROUP || 'hub-admins').trim() || 'hub-admins';
      const allowedEntraTenantId = String(env.ENTRA_ALLOWED_TENANT_ID || '')
        .trim()
        .toLowerCase();
      return {
        enabled: Boolean(clientId && clientSecret && baseUrl),
        mattermostBindings: parseMattermostBindings(
          env.KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS || '',
        ),
        baseUrl,
        realm,
        clientId,
        clientSecret,
        hubAdminsGroup,
        allowedEntraTenantId,
      };
    })(),
    // AX3/AX6/AX7/AX9 assistantKit flags (PRD hub-admin-assistant-kit 9.4, 9.8, 9.9, 9.11, compatibility matrix):
    // all default false so existing hubs keep unchanged behavior until opted in.
    assistantKit: {
      enabled: env.ASSISTANT_KIT_ENABLED === 'true',
      humanEscalation: env.ASSISTANT_KIT_HUMAN_ESCALATION === 'true',
      plansEnabled: env.ASSISTANT_KIT_PLANS_ENABLED === 'true',
      workflowOidcAudience:
        String(env.PLANS_GITHUB_OIDC_AUDIENCE || 'axle-plan-envelopes').trim() ||
        'axle-plan-envelopes',
      independentAuditSinkUrl: String(env.PLANS_INDEPENDENT_AUDIT_SINK_URL || '').trim(),
      independentAuditSinkToken: String(env.PLANS_INDEPENDENT_AUDIT_SINK_TOKEN || '').trim(),
    },
    // Hub ticket loop (docs/plan/hub-ticket-loop-plan.md). TICKET_ESCALATION=assistant routes ticket
    // Decision needed handoffs to the hub-admin-assistant queue even under AX3. Default keeps AX3.
    ticketEscalation: env.TICKET_ESCALATION === 'assistant' ? 'assistant' : 'default',
    // When true (default), an unstored Auto mode setting still follows TICKET_ESCALATION=assistant.
    // A stored admin choice always wins. Set false to make an unstored setting resolve off.
    assistantAutoModeLegacyFallback: env.ASSISTANT_AUTO_MODE_LEGACY_FALLBACK !== 'false',
    // Follow-up timer for quiet tickets (ticket-followup.js). Off unless TICKET_FOLLOWUP_ENABLED=true.
    ticketFollowup: {
      enabled: env.TICKET_FOLLOWUP_ENABLED === 'true',
      intervalSeconds: Math.max(60, intOr(env, 'TICKET_FOLLOWUP_INTERVAL_SECONDS', 900)),
      idleHours: Math.min(168, Math.max(1, intOr(env, 'TICKET_FOLLOWUP_IDLE_HOURS', 4))),
      maxFollowups: Math.min(5, Math.max(1, intOr(env, 'TICKET_FOLLOWUP_MAX', 3))),
      needsHumanIdleHours: Math.min(
        168,
        Math.max(1, intOr(env, 'TICKET_FOLLOWUP_NEEDS_HUMAN_HOURS', 2)),
      ),
      maxReminders: Math.min(5, Math.max(0, intOr(env, 'TICKET_FOLLOWUP_MAX_REMINDERS', 2))),
      maxPerRun: Math.min(25, Math.max(1, intOr(env, 'TICKET_FOLLOWUP_MAX_PER_RUN', 5))),
      lookbackDays: Math.min(90, Math.max(1, intOr(env, 'TICKET_FOLLOWUP_LOOKBACK_DAYS', 30))),
      excludeIds: splitList(env.TICKET_FOLLOWUP_EXCLUDE_IDS || ''),
      excludeSlugs: splitList(env.TICKET_FOLLOWUP_EXCLUDE_SLUGS || ''),
    },
    // Optional Hub tickets Planka board mirror reconciliation (hub-tickets-board.js, issue #2403).
    // Off unless TICKET_BOARD_ID is set. listIds maps wire statuses (`open`, `needs-human`, ...) to
    // stable Planka list IDs so renamed or legacy lists resolve without creating duplicates.
    ticketBoard: (() => {
      const boardId = String(env.TICKET_BOARD_ID || '').trim();
      const listIds = {};
      const rawListIds = String(env.TICKET_BOARD_LIST_IDS || '').trim();
      if (rawListIds) {
        let parsed;
        try {
          parsed = JSON.parse(rawListIds);
        } catch (err) {
          throw new ConfigError(`TICKET_BOARD_LIST_IDS must be JSON: ${err.message}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new ConfigError('TICKET_BOARD_LIST_IDS must be a JSON object');
        }
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) listIds[k] = v.trim();
        }
      }
      return {
        boardId,
        listIds,
        ensureLists: env.TICKET_BOARD_ENSURE_LISTS === 'true',
      };
    })(),
    // AX5 Teams admin intake (PRD hub-admin-assistant-kit 9.3, A13): off unless TEAMS_ADMIN_INTAKE_ENABLED=true.
    // Secret values come strictly from env/secret slots (TEAMS_ADMIN_BOT_APP_ID, TEAMS_ADMIN_BOT_SECRET).
    teamsAdminIntake: (() => {
      const enabled = env.TEAMS_ADMIN_INTAKE_ENABLED === 'true';
      const appId = String(env.TEAMS_ADMIN_BOT_APP_ID || '').trim();
      const appSecret = String(env.TEAMS_ADMIN_BOT_SECRET || '').trim();
      const tenantId = String(env.TEAMS_ADMIN_INTAKE_TENANT_ID || env.HUB_MSTEAMS_TENANT_ID || '')
        .trim()
        .toLowerCase();
      const rule =
        String(env.TEAMS_ADMIN_INTAKE_RULE || 'hub-admin-assistant').trim() ||
        'hub-admin-assistant';
      const jwksUrl = String(
        env.TEAMS_ADMIN_INTAKE_JWKS_URL || 'https://login.botframework.com/v1/.well-known/keys',
      ).trim();
      let allow = [];
      const rawAllow = String(env.TEAMS_ADMIN_INTAKE_ALLOW || '').trim();
      if (rawAllow) {
        let parsed;
        try {
          parsed = JSON.parse(rawAllow);
        } catch (err) {
          throw new ConfigError(`TEAMS_ADMIN_INTAKE_ALLOW must be JSON: ${err.message}`);
        }
        if (!Array.isArray(parsed)) {
          throw new ConfigError('TEAMS_ADMIN_INTAKE_ALLOW must be a JSON array');
        }
        allow = parsed.map((entry, idx) => {
          const teamId = String(entry?.teamId || '')
            .trim()
            .toLowerCase();
          const channelId = String(entry?.channelId || '').trim();
          if (!GUID_RE.test(teamId)) {
            throw new ConfigError(`TEAMS_ADMIN_INTAKE_ALLOW[${idx}].teamId must be a GUID`);
          }
          if (!TEAMS_CHANNEL_RE.test(channelId)) {
            throw new ConfigError(
              `TEAMS_ADMIN_INTAKE_ALLOW[${idx}].channelId must be a Teams channel conversation id`,
            );
          }
          return { teamId, channelId };
        });
      }
      if (enabled) {
        if (!GUID_RE.test(tenantId)) {
          throw new ConfigError(
            'TEAMS_ADMIN_INTAKE_TENANT_ID (or HUB_MSTEAMS_TENANT_ID) must be a GUID when TEAMS_ADMIN_INTAKE_ENABLED=true',
          );
        }
      }
      return { enabled, appId, appSecret, tenantId, allow, rule, jwksUrl };
    })(),
    // Self-hosted Firecrawl proxy (card FIRECRAWL-HUB). Off unless FIRECRAWL_ENABLED=true
    // and FIRECRAWL_URL is set. The API key is optional and is never logged.
    firecrawl: (() => {
      try {
        return parseFirecrawlEnv(env);
      } catch (err) {
        throw new ConfigError(err.message);
      }
    })(),
    // Opt-in Phase 3 GitHub Platform Extensions (Projects v2 GraphQL, Sub-Issues, Check Runs,
    // Deployments, Discussions). Off by default; fails closed with 503 unless explicitly enabled.
    githubPlatformExtensions: parseGithubPlatformExtensionsConfig(env),
    // #2325 Pulse GitHub Governance: default off unless GITHUB_GOVERNANCE_ENABLED=true.
    githubGovernance: {
      enabled: env.GITHUB_GOVERNANCE_ENABLED === 'true',
      trackedRepos: splitList(env.GITHUB_GOVERNANCE_REPOS || ''),
      policyRepo: String(env.GITHUB_GOVERNANCE_POLICY_REPO || '').trim(),
      policyPath:
        String(env.GITHUB_GOVERNANCE_POLICY_PATH || '.github/maintainer-policy.yml').trim() ||
        '.github/maintainer-policy.yml',
      ownerEmails: splitList(env.GITHUB_GOVERNANCE_OWNER_EMAILS || '').map((e) => e.toLowerCase()),
      spokeOptInSlugs: splitList(env.GITHUB_GOVERNANCE_SPOKE_SLUGS || ''),
      stalledHours: clamp(intOr(env, 'GITHUB_GOVERNANCE_STALLED_HOURS', 4), 1, 168),
    },
    slugPattern: SLUG_RE,
    logLevel: env.LOG_LEVEL || 'info',
  };
}

const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;

function httpsUrl(name, value) {
  const v = String(value || '')
    .trim()
    .replace(/\/$/, '');
  if (!v) return '';
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${name}: ${v} is not a URL`);
  }
  if (u.protocol !== 'https:' || u.search || u.hash)
    throw new ConfigError(`${name}: ${v} must be an https URL without query or fragment`);
  return v;
}

/**
 * HUB_CHAT_PROVIDER                       mattermost (default) | teams | none
 * HUB_MSTEAMS_APP_ID / _APP_PASSWORD / _TENANT_ID   hub bot (platform--hub-msteams--*); teams only
 * HUB_CHAT_TEAMS_SERVICE_URL              Bot Framework service URL for the hub's Teams tenant (https)
 * HUB_CHAT_TEAMS_OPS_CONVERSATION_ID      ops channel (19:...@thread.tacv2): briefs, relays, notices
 * HUB_CHAT_TEAMS_ALERTS_CONVERSATION_ID   alerts channel; empty leaves the gateway alert watcher off
 * HUB_CHAT_TEAMS_TEAM_ID                  the ops team's group id: the channels hub_chat_* may read and post in
 * HUB_CHAT_TOOLS_ENABLED / _ALLOW_WRITES  hub_chat_* tools; default the HUB_MATTERMOST_* flags
 * A bad value refuses to start. Missing Teams values leave posting off (status says so), as on Mattermost.
 */
export function parseHubChatConfig(env = process.env) {
  const provider = String(env.HUB_CHAT_PROVIDER || 'mattermost').trim();
  if (!HUB_CHAT_PROVIDERS.includes(provider))
    throw new ConfigError(`HUB_CHAT_PROVIDER must be one of ${HUB_CHAT_PROVIDERS.join(', ')}`);
  const conv = (name) => {
    const v = String(env[name] || '').trim();
    if (v && !TEAMS_CHANNEL_RE.test(v))
      throw new ConfigError(
        `${name} must be a Teams channel conversation id (19:...@thread.tacv2)`,
      );
    return v;
  };
  const teamId = String(env.HUB_CHAT_TEAMS_TEAM_ID || '')
    .trim()
    .toLowerCase();
  if (teamId && !GUID_RE.test(teamId))
    throw new ConfigError('HUB_CHAT_TEAMS_TEAM_ID must be the team group id (a GUID)');
  const flag = (name, fallback) =>
    env[name] === undefined || env[name] === '' ? env[fallback] === 'true' : env[name] === 'true';
  return {
    provider,
    teams: {
      appId: String(env.HUB_MSTEAMS_APP_ID || '').trim(),
      appPassword: env.HUB_MSTEAMS_APP_PASSWORD || '',
      tenantId: String(env.HUB_MSTEAMS_TENANT_ID || '').trim(),
      serviceUrl: httpsUrl('HUB_CHAT_TEAMS_SERVICE_URL', env.HUB_CHAT_TEAMS_SERVICE_URL),
      opsConversationId: conv('HUB_CHAT_TEAMS_OPS_CONVERSATION_ID'),
      alertsConversationId: conv('HUB_CHAT_TEAMS_ALERTS_CONVERSATION_ID'),
      teamId,
      authorityHost:
        httpsUrl('HUB_CHAT_TEAMS_AUTHORITY_HOST', env.HUB_CHAT_TEAMS_AUTHORITY_HOST) ||
        'https://login.microsoftonline.com',
      graphUrl:
        httpsUrl('HUB_CHAT_TEAMS_GRAPH_URL', env.HUB_CHAT_TEAMS_GRAPH_URL) ||
        'https://graph.microsoft.com/v1.0',
    },
    tools: {
      enabled: flag('HUB_CHAT_TOOLS_ENABLED', 'HUB_MATTERMOST_ENABLED'),
      allowWrites: flag('HUB_CHAT_TOOLS_ALLOW_WRITES', 'HUB_MATTERMOST_ALLOW_WRITES'),
    },
  };
}

/** Human roles a group may map to. The retired `operator` role name is rejected. Never `admin`. */
export const OIDC_HUMAN_ROLES = Object.freeze(['hub-admin']);
const OIDC_BINDING_RE = /^(hub|tenant:[a-z][a-z0-9-]{1,30}[a-z0-9])$/;
const OIDC_GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** "<key>=<value>,..." -> [[key, value]] (split on the first `=`); malformed entries are a ConfigError. */
function pairs(name, v) {
  return splitList(v).map((entry) => {
    const i = entry.indexOf('=');
    if (i <= 0 || i === entry.length - 1)
      throw new ConfigError(`${name}: "${entry}" is not <key>=<value>`);
    return [entry.slice(0, i).trim(), entry.slice(i + 1).trim()];
  });
}

/**
 * OIDC_ISSUERS      "<binding>=<issuer URL>,..."; binding `hub` or `tenant:<slug>`, one realm per binding;
 *                   the issuer is compared exactly with the token's `iss` (https only)
 * OIDC_JWKS_URLS    optional "<binding>=<JWKS URL>,..."; default <issuer>/protocol/openid-connect/certs (Keycloak);
 *                   the chart points it at the in-cluster Keycloak service so no public egress is needed
 * OIDC_AUDIENCE     required with issuers: comma-separated `aud` values a human token may carry
 *                   (browser token `mcp-axle`, exchanged edge token `control-api`)
 * OIDC_GROUP_ROLES  "<group>=<role>,..." with role hub-admin; default hub-admins=hub-admin (the operators group is retired, 2026-10-08).
 *                   The retired `operator` role name is rejected (no group maps to admin).
 * OIDC_MFA_REQUIRED default true; when false (IdP-backed SSO-only hubs), empty amr/acr are allowed and the
 *                   claim check is skipped — Google/Microsoft is the second factor, not Keycloak OTP
 * OIDC_MFA_AMR      `amr` values that count as a second factor; default mfa,otp,hwk,swk when MFA is required
 * OIDC_MFA_ACR      `acr` values that count as MFA (e.g. a Keycloak LoA mapped to OTP); default none
 */
export function parseOidcConfig(env = process.env) {
  const issuersRaw = String(env.OIDC_ISSUERS || '').trim();
  if (!issuersRaw) {
    return {
      enabled: false,
      issuers: [],
      audience: '',
      audiences: [],
      groupRoles: {},
      mfaRequired: true,
      mfaAmr: [],
      mfaAcr: [],
    };
  }
  const issuers = [];
  for (const [binding, issuer] of pairs('OIDC_ISSUERS', issuersRaw)) {
    if (!OIDC_BINDING_RE.test(binding))
      throw new ConfigError(`OIDC_ISSUERS: binding ${binding} must be hub or tenant:<slug>`);
    let u;
    try {
      u = new URL(issuer);
    } catch {
      throw new ConfigError(`OIDC_ISSUERS: ${issuer} is not a URL`);
    }
    if (u.protocol !== 'https:' || u.search || u.hash || issuer.endsWith('/'))
      throw new ConfigError(
        `OIDC_ISSUERS: ${issuer} must be an https issuer URL without query, fragment or trailing slash`,
      );
    if (issuers.some((x) => x.binding === binding))
      throw new ConfigError(`OIDC_ISSUERS: binding ${binding} is listed twice`);
    if (issuers.some((x) => x.issuer === issuer))
      throw new ConfigError(`OIDC_ISSUERS: issuer ${issuer} is listed twice`);
    issuers.push({ binding, issuer, jwksUrl: `${issuer}/protocol/openid-connect/certs` });
  }
  for (const [binding, url] of pairs('OIDC_JWKS_URLS', env.OIDC_JWKS_URLS || '')) {
    const entry = issuers.find((x) => x.binding === binding);
    if (!entry) throw new ConfigError(`OIDC_JWKS_URLS: binding ${binding} is not in OIDC_ISSUERS`);
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new ConfigError(`OIDC_JWKS_URLS: ${url} is not a URL`);
    }
    if (!['https:', 'http:'].includes(u.protocol))
      throw new ConfigError(`OIDC_JWKS_URLS: ${url} must be http(s)`);
    if (u.protocol === 'http:' && !/\.svc(\.cluster\.local)?$/.test(u.hostname))
      throw new ConfigError(`OIDC_JWKS_URLS: plain http only to an in-cluster service (${url})`);
    entry.jwksUrl = url;
  }
  const audiences = splitList(env.OIDC_AUDIENCE || '');
  if (!audiences.length)
    throw new ConfigError('OIDC_AUDIENCE is required when OIDC_ISSUERS is set');
  const audience = audiences[0];
  const groupRoles = {};
  for (const [group, role] of pairs(
    'OIDC_GROUP_ROLES',
    env.OIDC_GROUP_ROLES || 'hub-admins=hub-admin',
  )) {
    if (!OIDC_GROUP_RE.test(group))
      throw new ConfigError(`OIDC_GROUP_ROLES: ${group} is not a group name`);
    if (!OIDC_HUMAN_ROLES.includes(role))
      throw new ConfigError(
        `OIDC_GROUP_ROLES: role ${role} must be one of ${OIDC_HUMAN_ROLES.join(', ')} (no group maps to admin)`,
      );
    if (Object.hasOwn(groupRoles, group))
      throw new ConfigError(`OIDC_GROUP_ROLES: group ${group} is listed twice`);
    groupRoles[group] = role;
  }
  if (!Object.keys(groupRoles).length) throw new ConfigError('OIDC_GROUP_ROLES maps no group');
  const mfaRequired = !['0', 'false', 'no', 'off'].includes(
    String(env.OIDC_MFA_REQUIRED ?? 'true')
      .trim()
      .toLowerCase(),
  );
  const mfaAmr = splitList(env.OIDC_MFA_AMR ?? (mfaRequired ? 'mfa,otp,hwk,swk' : ''));
  const mfaAcr = splitList(env.OIDC_MFA_ACR || '');
  if (mfaRequired && !mfaAmr.length && !mfaAcr.length) {
    throw new ConfigError('OIDC_MFA_AMR and OIDC_MFA_ACR are both empty: MFA cannot be verified');
  }
  let assistantClients;
  let codingAgentClients;
  try {
    assistantClients = parseAssistantClients(
      env.OIDC_ASSISTANT_CLIENTS || '',
      'OIDC_ASSISTANT_CLIENTS',
    );
    codingAgentClients = parseCodingAgentClients(
      env.CODING_AGENT_CLIENTS || '',
      'CODING_AGENT_CLIENTS',
    );
  } catch (err) {
    throw new ConfigError(err.message);
  }
  return {
    enabled: true,
    issuers,
    audience,
    audiences,
    groupRoles,
    mfaRequired,
    mfaAmr,
    mfaAcr,
    assistantClients,
    codingAgentClients,
  };
}

export function parseAgentProfilesConfig(env = process.env) {
  let clients;
  try {
    clients = parseCodingAgentClients(env?.CODING_AGENT_CLIENTS || '', 'CODING_AGENT_CLIENTS');
  } catch (err) {
    throw new ConfigError(err.message);
  }
  const enabled = env?.AGENT_PROFILES_ENABLED === 'true';
  return {
    enabled,
    gitPushEnabled: enabled && env?.AGENT_GIT_PUSH_ENABLED === 'true',
    allowedRepos: splitList(env?.AGENT_GIT_ALLOWED_REPOS || ''),
    maxMintsPerHour: clamp(intOr(env || {}, 'AGENT_GIT_MAX_MINTS_PER_HOUR', 20), 1, 200),
    clients,
  };
}

export function parseAntigravityBridgeConfig(env = process.env) {
  const enabled = env?.ANTIGRAVITY_BRIDGE_ENABLED === 'true';
  const maintenanceSpokeSlug = String(env?.ANTIGRAVITY_BRIDGE_SPOKE_SLUG || 'axle-maint')
    .trim()
    .toLowerCase();
  if (!SLUG_RE.test(maintenanceSpokeSlug)) {
    throw new ConfigError('ANTIGRAVITY_BRIDGE_SPOKE_SLUG must be a valid spoke slug');
  }
  const webhookUrl = String(env?.ANTIGRAVITY_BRIDGE_WEBHOOK_URL || '').trim();
  if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) {
    throw new ConfigError('ANTIGRAVITY_BRIDGE_WEBHOOK_URL must use http:// or https://');
  }
  return {
    enabled,
    maintenanceSpokeSlug,
    allowedRepos: splitList(
      env?.ANTIGRAVITY_BRIDGE_ALLOWED_REPOS || env?.AGENT_GIT_ALLOWED_REPOS || '',
    ),
    webhookUrl,
    webhookSecret: String(env?.ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET || '').trim(),
  };
}

const HEARTBEAT_AGENT_RE = /^[a-z][a-z0-9-]{0,40}$/;
const HEARTBEAT_MENTION_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/;

function parseAgentHeartbeat(env) {
  const enabled = (env.AGENT_HEARTBEAT_ENABLED ?? 'true') !== 'false';
  const intervalSeconds = clamp(intOr(env, 'AGENT_HEARTBEAT_INTERVAL_SECONDS', 180), 60, 300);
  const failureThreshold = clamp(intOr(env, 'AGENT_HEARTBEAT_FAILURES', 2), 1, 10);
  const reminderSeconds = clamp(intOr(env, 'AGENT_HEARTBEAT_REMINDER_SECONDS', 1800), 300, 86_400);
  let staleAfterSeconds = clamp(
    intOr(env, 'AGENT_HEARTBEAT_STALE_AFTER_SECONDS', intervalSeconds * 2 + 120),
    120,
    3600,
  );
  if (staleAfterSeconds < intervalSeconds + 60)
    staleAfterSeconds = Math.min(3600, intervalSeconds * 2 + 60);
  const agent = env.AGENT_HEARTBEAT_AGENT || 'main';
  if (!HEARTBEAT_AGENT_RE.test(agent))
    throw new ConfigError('AGENT_HEARTBEAT_AGENT must be a persona id');
  const channel = env.AGENT_HEARTBEAT_CHANNEL || 'hub-ops';
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(channel))
    throw new ConfigError('AGENT_HEARTBEAT_CHANNEL must be a channel slug');
  const mentions = heartbeatMentions(env);
  const rule = env.AGENT_HEARTBEAT_RULE || 'hub-admin-assistant';
  if (!HEARTBEAT_AGENT_RE.test(rule))
    throw new ConfigError('AGENT_HEARTBEAT_RULE must be a rule name');
  const watchIntervalSeconds = clamp(intOr(env, 'AGENT_HEARTBEAT_WATCH_SECONDS', 60), 15, 300);
  // Recovery posts the note either way. The work event is opt-in: the assistant
  // has nothing to do once the thread already says the probe is healthy.
  const wakeOnRecovery = ['1', 'true', 'yes', 'on'].includes(
    String(env.AGENT_HEARTBEAT_WAKE_ON_RECOVERY ?? '')
      .trim()
      .toLowerCase(),
  );
  return {
    enabled,
    intervalSeconds,
    failureThreshold,
    reminderSeconds,
    staleAfterSeconds,
    watchIntervalSeconds,
    agent,
    channel,
    mentions,
    rule,
    wakeOnRecovery,
    tenants: parseHeartbeatTenants(env.AGENT_HEARTBEAT_TENANTS || ''),
  };
}

// Unset keeps casey and hub-admin-assistant. A present empty value, or the
// sentinel "none", tags nobody. Helm's `default` treats [] as unset, so the
// chart must render "" with hasKey; this side must not put the default back.
function heartbeatMentions(env) {
  if (!Object.hasOwn(env, 'AGENT_HEARTBEAT_MENTIONS') || env.AGENT_HEARTBEAT_MENTIONS == null) {
    return splitList('casey,hub-admin-assistant');
  }
  const raw = String(env.AGENT_HEARTBEAT_MENTIONS).trim();
  if (raw === '' || raw.toLowerCase() === 'none') return [];
  const mentions = splitList(raw);
  for (const name of mentions) {
    if (!HEARTBEAT_MENTION_RE.test(name))
      throw new ConfigError(`AGENT_HEARTBEAT_MENTIONS: ${name} is not a username`);
  }
  return mentions;
}

function parseHeartbeatTenants(raw) {
  if (!String(raw || '').trim()) return {};
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new ConfigError('AGENT_HEARTBEAT_TENANTS must be a JSON object keyed by slug');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new ConfigError('AGENT_HEARTBEAT_TENANTS must be a JSON object keyed by slug');
  const out = {};
  for (const [slug, value] of Object.entries(obj)) {
    if (!SLUG_RE.test(slug))
      throw new ConfigError(`AGENT_HEARTBEAT_TENANTS: bad slug ${JSON.stringify(slug)}`);
    const entry = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const row = { enabled: entry.enabled !== false };
    if (entry.agent != null && entry.agent !== '') {
      if (!HEARTBEAT_AGENT_RE.test(String(entry.agent)))
        throw new ConfigError(`AGENT_HEARTBEAT_TENANTS: ${slug}: bad agent`);
      row.agent = String(entry.agent);
    }
    out[slug] = row;
  }
  return out;
}

/**
 * Software Factory flags (PRD sections 3 & 8; plan unit S104).
 * Strict F3 rule: a key parses true only when its SF_* variable is the exact
 * string 'true', and every phase key also requires SF_ENABLED === 'true'.
 */
export function parseSoftwareFactoryConfig(env = process.env) {
  const enabled = env?.SF_ENABLED === 'true';
  return {
    enabled,
    evidenceLog: enabled && env?.SF_EVIDENCE_LOG === 'true',
    evalGate: enabled && env?.SF_EVAL_GATE === 'true',
    playbooks: enabled && env?.SF_PLAYBOOKS === 'true',
    signals: enabled && env?.SF_SIGNALS === 'true',
    contracts: enabled && env?.SF_CONTRACTS === 'true',
    readyQueue: enabled && env?.SF_READY_QUEUE === 'true',
    remediation: enabled && env?.SF_REMEDIATION === 'true',
  };
}

/**
 * Opt-in Phase 3 GitHub Platform Extensions config. Default-off; sub-issue linking is a
 * separate opt-in flag that also requires GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true'.
 */
export function parseGithubPlatformExtensionsConfig(env = process.env) {
  const enabled = env?.GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true';
  return {
    enabled,
    allowSubIssueLink:
      enabled && env?.GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED === 'true',
  };
}

/**
 * Governed self-service scheduled automations (#2404).
 * Default-off (fail closed): AUTOMATIONS_SELF_SERVICE_ENABLED must be the exact string 'true'.
 * Destructive and external-send policy gates stay independently off by default.
 */
export function parseAutomationsConfig(env = process.env) {
  const enabled = env?.AUTOMATIONS_SELF_SERVICE_ENABLED === 'true';
  const allowedTenants = splitList(env?.AUTOMATIONS_ALLOWED_TENANTS || '').map((s) =>
    s.toLowerCase(),
  );
  for (const slug of allowedTenants) {
    if (!SLUG_RE.test(slug)) {
      throw new ConfigError(`AUTOMATIONS_ALLOWED_TENANTS contains invalid slug ${slug}`);
    }
  }
  const maxJobsPerPersona = clamp(intOr(env || {}, 'AUTOMATIONS_MAX_JOBS_PER_PERSONA', 5), 1, 50);
  const maxJobsPerTenant = clamp(intOr(env || {}, 'AUTOMATIONS_MAX_JOBS_PER_TENANT', 25), 1, 500);
  const minIntervalSeconds = clamp(
    intOr(env || {}, 'AUTOMATIONS_MIN_INTERVAL_SECONDS', 300),
    60,
    86_400,
  );
  const rawMaxUsd = env?.AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD;
  let maxEstimatedMonthlyUsd = 25;
  if (rawMaxUsd !== undefined && rawMaxUsd !== '') {
    const n = Number(rawMaxUsd);
    if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
      throw new ConfigError(
        'AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD must be a non-negative number up to 1,000,000',
      );
    }
    maxEstimatedMonthlyUsd = Math.round(n * 100) / 100;
  }
  return {
    enabled,
    allowedTenants,
    maxJobsPerPersona,
    maxJobsPerTenant,
    allowExternalSend: enabled && env?.AUTOMATIONS_ALLOW_EXTERNAL_SEND === 'true',
    allowDestructive: enabled && env?.AUTOMATIONS_ALLOW_DESTRUCTIVE === 'true',
    maxEstimatedMonthlyUsd,
    minIntervalSeconds,
  };
}
