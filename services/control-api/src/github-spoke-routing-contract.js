// Pure configuration and read-only tool contract for opt-in GitHub App event routing
// to scoped maintenance-spoke personas (#2580). Kept dependency-light so config.js and
// directives.js never form an ESM cycle with github-spoke-routing.js.

import { MANDATORY_HOLD_LABELS, mergeExemptLabels } from './stale-drafts.js';

export const DEFAULT_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS = 86_400;
export const DEFAULT_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS = 300;
export const GITHUB_EVENT_RUN_TURN_RULE = 'GITHUB_EVENT';

// Strictly read-only tools permitted on GITHUB_EVENT run-turn directives.
export const GITHUB_EVENT_READ_ONLY_TOOLS = Object.freeze([
  'github__github_status',
  'github__github_list_repos',
  'github__github_get_tree',
  'github__github_get_file',
  'github__github_search_code',
  'github__github_list_issues',
  'github__github_get_issue',
  'github__github_list_comments',
  'github__github_get_comment',
  'github__github_list_pulls',
  'github__github_get_pull',
  'github__github_get_pull_diff',
  'github__github_issue_status',
  'planka_get_card',
  'planka_list_cards',
  'planka_list_comments',
  'planka_search_cards',
]);

// Strictly read-only per-persona tool allowlists enforced at dispatch.
// Every tool MUST remain inside GITHUB_EVENT_READ_ONLY_TOOLS.
export const SPOKE_PERSONA_READ_ONLY_TOOLS = Object.freeze({
  main: Object.freeze([
    'github__github_get_comment',
    'github__github_get_issue',
    'github__github_issue_status',
    'github__github_list_comments',
    'github__github_list_issues',
    'github__github_status',
    'planka_get_card',
    'planka_list_cards',
    'planka_list_comments',
    'planka_search_cards',
  ]),
  reviewer: Object.freeze([
    'github__github_get_comment',
    'github__github_get_file',
    'github__github_get_pull',
    'github__github_get_pull_diff',
    'github__github_get_tree',
    'github__github_list_comments',
    'github__github_list_pulls',
    'github__github_search_code',
    'github__github_status',
  ]),
  engineering: Object.freeze([
    'github__github_get_file',
    'github__github_get_issue',
    'github__github_get_pull',
    'github__github_get_pull_diff',
    'github__github_get_tree',
    'github__github_list_comments',
    'github__github_search_code',
    'github__github_status',
    'planka_get_card',
    'planka_list_comments',
  ]),
  'dependency-steward': Object.freeze([
    'github__github_get_file',
    'github__github_get_issue',
    'github__github_get_pull',
    'github__github_get_tree',
    'github__github_issue_status',
    'github__github_list_issues',
    'github__github_list_pulls',
    'github__github_list_repos',
    'github__github_search_code',
    'github__github_status',
  ]),
});

export const SUPPORTED_SPOKE_ROUTING_EVENTS = Object.freeze([
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'check_run',
  'check_suite',
  'workflow_run',
  'status',
  'dependabot_alert',
  'repository_vulnerability_alert',
]);

const SUPPORTED_EVENT_SET = new Set(SUPPORTED_SPOKE_ROUTING_EVENTS);
const READ_ONLY_TOOL_UNION = new Set(GITHUB_EVENT_READ_ONLY_TOOLS);
const DEPENDENCY_ACCESS_STATES = new Set(['unknown', 'denied', 'granted']);
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const BINDING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}(?:\[bot\])?$/;
const BINDING_ALLOWED_KEYS = new Set([
  'id',
  'installationId',
  'repositoryId',
  'repository',
  'tenantSlug',
  'enabled',
  'revoked',
  'revokedAt',
  'dependencySignals',
  'personas',
  'reviewerIdentities',
  'engineeringLogins',
  'selfActors',
  'maintainerOwners',
  'holdLabels',
  'allowedEvents',
  'allowedPrBotAuthors',
]);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function positiveSafeInt(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function normLogin(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return LOGIN_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

function normLoginList(raw, fieldName) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${fieldName} must be an array of GitHub logins`);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const login = normLogin(item);
    if (!login) throw new Error(`${fieldName} contains invalid GitHub login`);
    if (!seen.has(login)) {
      seen.add(login);
      out.push(login);
    }
  }
  return out;
}

function parseIsoOrNull(raw) {
  if (raw == null || raw === '') return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function clampInt(raw, fallback, min, max, envName) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n)) throw new Error(`${envName} must be an integer`);
  return Math.min(Math.max(n, min), max);
}

/** Return a defensive copy of the strictly read-only tool allowlist for a logical spoke role. */
export function readOnlyToolsForSpokeRole(role) {
  const list = SPOKE_PERSONA_READ_ONLY_TOOLS[role];
  if (!list) throw new Error(`unknown spoke routing role: ${role}`);
  for (const tool of list) {
    if (!READ_ONLY_TOOL_UNION.has(tool)) {
      throw new Error(`tool ${tool} for role ${role} is outside the read-only allowlist`);
    }
  }
  return [...list];
}

export function parseSpokeRoutingBinding(entry, idx = 0) {
  if (!isPlainObject(entry)) {
    throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}] must be an object`);
  }
  for (const key of Object.keys(entry)) {
    if (!BINDING_ALLOWED_KEYS.has(key)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}] has unexpected field ${key}`);
    }
  }
  const installationId = positiveSafeInt(entry.installationId);
  if (!installationId) {
    throw new Error(
      `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].installationId must be a positive integer`,
    );
  }
  const repositoryId = positiveSafeInt(entry.repositoryId);
  if (!repositoryId) {
    throw new Error(
      `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].repositoryId must be a positive integer`,
    );
  }
  const repository = typeof entry.repository === 'string' ? entry.repository.trim() : '';
  if (!REPO_RE.test(repository) || repository.includes('..')) {
    throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].repository must be owner/repo`);
  }
  const tenantSlug =
    typeof entry.tenantSlug === 'string' ? entry.tenantSlug.trim().toLowerCase() : '';
  if (!SLUG_RE.test(tenantSlug)) {
    throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].tenantSlug must be a valid tenant slug`);
  }
  const id =
    entry.id !== undefined && entry.id !== ''
      ? String(entry.id).trim()
      : `${installationId}:${repositoryId}:${tenantSlug}`;
  if (!BINDING_ID_RE.test(id)) {
    throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].id is invalid`);
  }
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
    throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].enabled must be a boolean`);
  }
  if (entry.revoked !== undefined && typeof entry.revoked !== 'boolean') {
    throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].revoked must be a boolean`);
  }
  let revokedAt = null;
  if (entry.revokedAt !== undefined && entry.revokedAt !== null && entry.revokedAt !== '') {
    revokedAt = parseIsoOrNull(entry.revokedAt);
    if (!revokedAt) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].revokedAt must be an ISO timestamp`);
    }
  }

  let dependencySignals = { enabled: false, access: 'unknown' };
  if (entry.dependencySignals !== undefined) {
    if (!isPlainObject(entry.dependencySignals)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].dependencySignals must be an object`);
    }
    for (const k of Object.keys(entry.dependencySignals)) {
      if (k !== 'enabled' && k !== 'access') {
        throw new Error(
          `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].dependencySignals has unexpected field ${k}`,
        );
      }
    }
    if (
      entry.dependencySignals.enabled !== undefined &&
      typeof entry.dependencySignals.enabled !== 'boolean'
    ) {
      throw new Error(
        `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].dependencySignals.enabled must be a boolean`,
      );
    }
    const rawAccess =
      entry.dependencySignals.access === undefined
        ? 'unknown'
        : String(entry.dependencySignals.access).trim().toLowerCase();
    if (!DEPENDENCY_ACCESS_STATES.has(rawAccess)) {
      throw new Error(
        `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].dependencySignals.access must be unknown, denied, or granted`,
      );
    }
    dependencySignals = {
      enabled: entry.dependencySignals.enabled === true,
      access: rawAccess,
    };
  }

  const personas = {
    main: 'main',
    reviewer: 'reviewer',
    engineering: 'engineering',
    dependencySteward: 'dependency-steward',
  };
  if (entry.personas !== undefined) {
    if (!isPlainObject(entry.personas)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].personas must be an object`);
    }
    for (const [roleKey, personaVal] of Object.entries(entry.personas)) {
      if (!Object.hasOwn(personas, roleKey)) {
        throw new Error(
          `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].personas has unexpected role ${roleKey}`,
        );
      }
      const p = typeof personaVal === 'string' ? personaVal.trim() : '';
      if (!PERSONA_RE.test(p)) {
        throw new Error(
          `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].personas.${roleKey} is not a persona id`,
        );
      }
      personas[roleKey] = p;
    }
  }

  const reviewerIdentities = normLoginList(
    entry.reviewerIdentities,
    `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].reviewerIdentities`,
  );
  const engineeringLogins = normLoginList(
    entry.engineeringLogins,
    `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].engineeringLogins`,
  );
  const selfActors = normLoginList(
    entry.selfActors,
    `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].selfActors`,
  );
  const allowedPrBotAuthors = normLoginList(
    entry.allowedPrBotAuthors,
    `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].allowedPrBotAuthors`,
  );

  const maintainerOwners = new Set([tenantSlug, `tenant:${tenantSlug}`]);
  if (entry.maintainerOwners !== undefined) {
    if (!Array.isArray(entry.maintainerOwners)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].maintainerOwners must be an array`);
    }
    for (const rawOwner of entry.maintainerOwners) {
      const o = typeof rawOwner === 'string' ? rawOwner.trim().toLowerCase() : '';
      if (!o || o.length > 128) {
        throw new Error(
          `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].maintainerOwners contains invalid owner`,
        );
      }
      maintainerOwners.add(o);
    }
  }

  let holdLabels = [...MANDATORY_HOLD_LABELS];
  if (entry.holdLabels !== undefined) {
    if (!Array.isArray(entry.holdLabels)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].holdLabels must be an array`);
    }
    holdLabels = mergeExemptLabels(entry.holdLabels);
  }

  let allowedEvents = null;
  if (entry.allowedEvents !== undefined) {
    if (!Array.isArray(entry.allowedEvents) || !entry.allowedEvents.length) {
      throw new Error(
        `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].allowedEvents must be a non-empty array`,
      );
    }
    const evs = [];
    for (const rawEv of entry.allowedEvents) {
      const ev = String(rawEv || '')
        .trim()
        .toLowerCase();
      if (!SUPPORTED_EVENT_SET.has(ev)) {
        throw new Error(
          `GITHUB_SPOKE_ROUTING_BINDINGS[${idx}].allowedEvents contains unsupported event ${ev}`,
        );
      }
      if (!evs.includes(ev)) evs.push(ev);
    }
    allowedEvents = evs;
  }

  return {
    id,
    installationId,
    repositoryId,
    repository,
    repositoryLower: repository.toLowerCase(),
    tenantSlug,
    enabled: entry.enabled !== false,
    revoked: entry.revoked === true || Boolean(revokedAt),
    revokedAt,
    dependencySignals,
    personas,
    reviewerIdentities,
    engineeringLogins,
    selfActors,
    allowedPrBotAuthors,
    maintainerOwners: [...maintainerOwners],
    holdLabels,
    allowedEvents,
  };
}

/**
 * Parse and validate opt-in GitHub spoke routing config from environment variables.
 * Defaults strictly to enabled=false and dryRun=true.
 */
export function parseGithubSpokeRoutingConfig(env = process.env) {
  const enabled = env?.GITHUB_SPOKE_ROUTING_ENABLED === 'true';
  const dryRun = env?.GITHUB_SPOKE_ROUTING_DRY_RUN !== 'false';
  const replayWindowSeconds = clampInt(
    env?.GITHUB_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS,
    DEFAULT_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS,
    60,
    2_592_000,
    'GITHUB_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS',
  );
  const turnTimeoutSeconds = clampInt(
    env?.GITHUB_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS,
    DEFAULT_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS,
    30,
    600,
    'GITHUB_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS',
  );

  const rawBindings = env?.GITHUB_SPOKE_ROUTING_BINDINGS;
  let parsedList = [];
  if (Array.isArray(rawBindings)) {
    parsedList = rawBindings;
  } else if (rawBindings !== undefined && rawBindings !== null && String(rawBindings).trim()) {
    try {
      parsedList = JSON.parse(String(rawBindings).trim());
    } catch {
      throw new Error('GITHUB_SPOKE_ROUTING_BINDINGS must be a JSON array');
    }
    if (!Array.isArray(parsedList)) {
      throw new Error('GITHUB_SPOKE_ROUTING_BINDINGS must be a JSON array');
    }
  }

  const seenIds = new Set();
  const seenRepoIds = new Set();
  const bindings = [];
  for (let i = 0; i < parsedList.length; i += 1) {
    const b = parseSpokeRoutingBinding(parsedList[i], i);
    if (seenIds.has(b.id)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS duplicates binding id ${b.id}`);
    }
    if (seenRepoIds.has(b.repositoryId)) {
      throw new Error(`GITHUB_SPOKE_ROUTING_BINDINGS duplicates repositoryId ${b.repositoryId}`);
    }
    seenIds.add(b.id);
    seenRepoIds.add(b.repositoryId);
    bindings.push(b);
  }

  return {
    enabled,
    dryRun,
    replayWindowSeconds,
    turnTimeoutSeconds,
    bindings,
  };
}
