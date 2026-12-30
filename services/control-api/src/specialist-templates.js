// Runtime specialist template identity and drift (website plan U11/P11).
//
// Authority: the template catalog the spoke's own sidecar reads from its mounted pack
// (services/sidecar/src/templates.js) and reports in telemetry with the tenant token. The
// Control API cannot read the composed pack, so it never fetches a template from a URL and never
// takes template contents, digests, versions it did not see in that catalog, or a drift flag from
// a create or update body.
//
// A binding is conformance metadata only. It grants no tool, data source, seat or model: the
// entitlement and every extra-access approval check in specialists.js stay authoritative.

import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

export const TEMPLATE_ROLE_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const TEMPLATE_VERSION_RE =
  /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;
const SKILL_RE = /^[a-z][a-z0-9-]{0,40}$/;
const SEAT_RE = /^[a-z][a-z0-9-]{0,30}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const LANES = ['plan', 'review', 'coding', 'max'];
const DOC_SOURCES = ['sharepoint', 'gdrive'];
const TEMPLATE_DATA_ACCESS = Object.freeze([
  'workspace',
  'sharepoint',
  'gdrive',
  'books',
  'bank',
  'crm',
  'gmail',
  'gcal',
  'outlook',
  'pageforge',
]);
const TEMPLATE_EXCLUSIVE_DOMAINS = Object.freeze([
  'books',
  'bank',
  'crm',
  'gmail',
  'outlook',
  'pageforge',
]);
const LANE_CONTRACT_BOUNDS = Object.freeze({
  owns: 120,
  doesNotOwn: 120,
  handoffRule: 160,
  toolPosture: 120,
});
export const MAX_TEMPLATES = 12;
export const MAX_CATALOG_BYTES = 12 * 1024;
export const CATALOG_STATUSES = Object.freeze([
  'ok',
  'absent',
  'invalid',
  'oversize',
  'unreported',
  'untrusted',
]);
const BINDING_KEYS = ['name', 'version'];
/** Same bounds as specialists.js cleanCrons / sidecar templates.js. */
export const CRONS_MAX = 5;
export const CRON_SIDE_EFFECT_CLASSES = Object.freeze(['read', 'internal_write', 'send', 'delete']);
const CRON_NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;
const EVERY_RE = /^([1-9][0-9]*)(m|h|d)$/;
const CRON_FIELD_RE = /^[0-9*/,-]+$/;
const MESSAGE_MIN = 20;
const MESSAGE_MAX = 2000;
const CRON_APPROVER_MAX = 120;
const CRON_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-](\d{2}):(\d{2}))$/;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Same normalisation as services/sidecar/src/templates.js. */
export function normalizeInstructions(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function instructionsDigestOf(text) {
  return sha256(normalizeInstructions(text));
}

function trimCronText(value, label, max) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const text = value.trim();
  if (!text || text.length > max) throw new Error(`${label} must be 1-${max} characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))
    throw new Error(`${label} must be plain text`);
  return text;
}

function isValidCronIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const m = CRON_ISO_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[7] !== 'Z') {
    const offH = Number(m[8]);
    const offM = Number(m[9]);
    if (offH > 23 || offM > 59) return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

/**
 * Semantic cron set for conformance digests. Same rules as specialists.js cleanCrons for the
 * compared fields; projector-only agent/declarationKey/necessity/description are dropped.
 * Sorted by name. Keep identical to services/sidecar/src/templates.js.
 */
export function normalizeTemplateCrons(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > CRONS_MAX)
    throw new Error(`crons must be a list of at most ${CRONS_MAX} jobs`);
  const names = new Set();
  const out = value.map((raw) => {
    if (!isObj(raw)) throw new Error('each cron must be an object');
    // Present deliver must be false; undefined/absent is fine. Truthy strings/objects fail closed
    // so a template or live job cannot hide delivery behind a digest of non-delivery fields.
    if (raw.deliver !== undefined && raw.deliver !== false)
      throw new Error('cron.deliver must be false when set');
    const name = trimCronText(raw.name, 'cron.name', 40);
    if (!CRON_NAME_RE.test(name)) throw new Error('cron.name must be a lower-case slug');
    if (names.has(name)) throw new Error(`cron ${name} is listed twice`);
    names.add(name);
    const message = trimCronText(raw.message, 'cron.message', MESSAGE_MAX);
    if (message.length < MESSAGE_MIN)
      throw new Error('cron.message must be at least 20 characters');
    const hasCron = raw.cron != null && raw.cron !== '';
    const hasEvery = raw.every != null && raw.every !== '';
    if (hasCron === hasEvery) throw new Error('each cron sets cron or every, not both');
    let schedule;
    if (hasCron) {
      const cron = trimCronText(String(raw.cron), 'cron.cron', 80);
      const fields = cron.split(/\s+/);
      if (fields.length !== 5 || !fields.every((f) => CRON_FIELD_RE.test(f)))
        throw new Error('cron.cron must be a five-field expression');
      schedule = { cron: fields.join(' ') };
    } else {
      const every = trimCronText(String(raw.every), 'cron.every', 8);
      if (!EVERY_RE.test(every)) throw new Error('cron.every must look like 15m, 6h or 1d');
      schedule = { every };
    }
    let timeoutSeconds = 300;
    if (raw.timeoutSeconds != null) {
      const n = Number(raw.timeoutSeconds);
      if (!Number.isInteger(n) || n < 30 || n > 1800)
        throw new Error('cron.timeoutSeconds must be an integer from 30 to 1800');
      timeoutSeconds = n;
    }
    const tz =
      raw.tz != null && raw.tz !== '' ? trimCronText(String(raw.tz), 'cron.tz', 40) : 'UTC';
    if (!/^[A-Za-z0-9_/+-]+$/.test(tz)) throw new Error('cron.tz must be a timezone name');
    let sideEffectClass;
    if (raw.sideEffectClass !== undefined && raw.sideEffectClass !== null) {
      if (
        typeof raw.sideEffectClass !== 'string' ||
        !CRON_SIDE_EFFECT_CLASSES.includes(raw.sideEffectClass)
      ) {
        throw new Error(
          `cron.sideEffectClass must be one of ${CRON_SIDE_EFFECT_CLASSES.join(', ')}`,
        );
      }
      sideEffectClass = raw.sideEffectClass;
    }
    const requiresApproval = sideEffectClass === 'send' || sideEffectClass === 'delete';
    let approver;
    if (raw.approver !== undefined && raw.approver !== null) {
      approver = trimCronText(raw.approver, 'cron.approver', CRON_APPROVER_MAX);
    } else if (requiresApproval) {
      throw new Error(`cron.approver is required when cron.sideEffectClass is ${sideEffectClass}`);
    }
    let cap;
    if (raw.cap !== undefined && raw.cap !== null) {
      if (typeof raw.cap !== 'number' || !Number.isSafeInteger(raw.cap) || raw.cap < 1) {
        throw new Error('cron.cap must be a positive integer');
      }
      cap = raw.cap;
    } else if (requiresApproval) {
      throw new Error(`cron.cap is required when cron.sideEffectClass is ${sideEffectClass}`);
    }
    let expiresAt;
    if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
      if (typeof raw.expiresAt !== 'string' || !isValidCronIsoTimestamp(raw.expiresAt.trim())) {
        throw new Error('cron.expiresAt must be a valid ISO-8601 timestamp');
      }
      expiresAt = raw.expiresAt.trim();
    } else if (requiresApproval) {
      throw new Error(`cron.expiresAt is required when cron.sideEffectClass is ${sideEffectClass}`);
    }
    return {
      name,
      ...schedule,
      tz,
      timeoutSeconds,
      message,
      ...(sideEffectClass ? { sideEffectClass } : {}),
      ...(approver ? { approver } : {}),
      ...(cap !== undefined ? { cap } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  });
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Authoritative SHA-256 hex of the normalised top-level cron set. Empty list when crons are absent. */
export function cronsDigestOf(value) {
  return sha256(JSON.stringify(normalizeTemplateCrons(value)));
}

function skills(value) {
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    !value.every((s) => typeof s === 'string' && SKILL_RE.test(s))
  )
    return null;
  return [...new Set(value)].sort();
}

function text(value, max) {
  if (value == null) return null;
  return typeof value === 'string' && value.trim() && value.length <= max
    ? value.trim()
    : undefined;
}

function entryOf(role, raw) {
  if (!TEMPLATE_ROLE_RE.test(role) || !isObj(raw) || raw.role !== role) return null;
  if (typeof raw.version !== 'string' || !TEMPLATE_VERSION_RE.test(raw.version)) return null;
  if (typeof raw.digest !== 'string' || !HEX64.test(raw.digest)) return null;
  if (typeof raw.instructionsDigest !== 'string' || !HEX64.test(raw.instructionsDigest))
    return null;
  const body = isObj(raw.body) ? raw.body : null;
  if (!body || !LANES.includes(body.modelTier)) return null;
  const skillList = skills(body.skills);
  const canSpawn =
    Array.isArray(body.canSpawn) &&
    body.canSpawn.length <= 20 &&
    body.canSpawn.every((s) => typeof s === 'string' && SEAT_RE.test(s))
      ? [...new Set(body.canSpawn)].sort()
      : null;
  // Only "roster" is a legal rule. Any other value fails the catalog closed (a typo must
  // not fall through to a literal compare). Absence leaves the key off the compact entry.
  let canSpawnRule = null;
  if (body.canSpawnRule != null) {
    if (body.canSpawnRule !== 'roster') return null;
    canSpawnRule = 'roster';
  }
  const description = text(body.description, 500);
  const delegate = text(body.delegate, 400);
  if (!skillList || !canSpawn || description === undefined || delegate === undefined) return null;
  const documentSkills = {};
  if (raw.documentSkills != null) {
    if (!isObj(raw.documentSkills)) return null;
    for (const [k, v] of Object.entries(raw.documentSkills)) {
      const list = skills(v);
      if (!DOC_SOURCES.includes(k) || !list) return null;
      documentSkills[k] = list;
    }
  }
  const defaults = isObj(raw.defaults) ? raw.defaults : {};
  const defaultId =
    typeof defaults.id === 'string' && SEAT_RE.test(defaults.id) ? defaults.id : role;
  const defaultName = text(defaults.name, 80);
  // cronsDigest is optional only when absent. Any present value — including explicit null —
  // must be a lowercase hex digest or the catalog fails closed.
  let cronsDigest;
  if (Object.hasOwn(raw, 'cronsDigest')) {
    if (typeof raw.cronsDigest !== 'string' || !HEX64.test(raw.cronsDigest)) return null;
    cronsDigest = raw.cronsDigest;
  }
  let defaultDataAccess;
  if (Object.hasOwn(raw, 'defaultDataAccess')) {
    const list = raw.defaultDataAccess;
    if (
      !Array.isArray(list) ||
      !list.length ||
      list.length > TEMPLATE_DATA_ACCESS.length ||
      !list.every((d) => typeof d === 'string' && TEMPLATE_DATA_ACCESS.includes(d))
    ) {
      return null;
    }
    const set = new Set(list);
    defaultDataAccess = TEMPLATE_DATA_ACCESS.filter((d) => set.has(d));
  }
  let exclusiveDomains;
  if (Object.hasOwn(raw, 'exclusiveDomains')) {
    const list = raw.exclusiveDomains;
    if (
      !Array.isArray(list) ||
      list.length > TEMPLATE_EXCLUSIVE_DOMAINS.length ||
      !list.every((d) => typeof d === 'string' && TEMPLATE_EXCLUSIVE_DOMAINS.includes(d))
    ) {
      return null;
    }
    exclusiveDomains = [...new Set(list)].sort();
    if (defaultDataAccess && exclusiveDomains.some((d) => !defaultDataAccess.includes(d))) {
      return null;
    }
  }
  let laneContract;
  if (Object.hasOwn(raw, 'laneContract')) {
    if (!isObj(raw.laneContract)) return null;
    const keys = Object.keys(LANE_CONTRACT_BOUNDS);
    if (Object.keys(raw.laneContract).some((k) => !keys.includes(k))) return null;
    laneContract = {};
    for (const [k, max] of Object.entries(LANE_CONTRACT_BOUNDS)) {
      const val = text(raw.laneContract[k], max);
      if (!val) return null;
      laneContract[k] = val;
    }
  }
  return {
    role,
    version: raw.version,
    digest: raw.digest,
    instructionsDigest: raw.instructionsDigest,
    defaults: { id: defaultId, name: defaultName || null },
    body: {
      description,
      delegate,
      modelTier: body.modelTier,
      skills: skillList,
      canSpawn,
      ...(canSpawnRule ? { canSpawnRule } : {}),
    },
    documentSkills,
    ...(cronsDigest ? { cronsDigest } : {}),
    ...(defaultDataAccess ? { defaultDataAccess } : {}),
    ...(exclusiveDomains ? { exclusiveDomains } : {}),
    ...(laneContract ? { laneContract } : {}),
  };
}

/**
 * Validate the compact catalog a sidecar reported. Never throws. Anything malformed yields
 * `invalid` with no templates, so a bad catalog cannot vouch for a binding. A catalog posted by a
 * tenant principal that carries a persona (a model session through the loopback proxy) is
 * `untrusted`: only the sidecar's own tenant token, or the hub, reports pack contents.
 */
export function sanitizeTemplateCatalog(raw, principal = null) {
  if (raw === undefined || raw === null) return { status: 'unreported', templates: {} };
  if (principal && principal.kind === 'tenant' && principal.persona)
    return { status: 'untrusted', templates: {} };
  if (
    !isObj(raw) ||
    !CATALOG_STATUSES.includes(raw.status) ||
    raw.status === 'unreported' ||
    raw.status === 'untrusted'
  ) {
    return { status: 'invalid', error: 'catalog shape is not recognised', templates: {} };
  }
  if (raw.status !== 'ok') {
    const error = typeof raw.error === 'string' ? raw.error.slice(0, 300) : undefined;
    return { status: raw.status, ...(error ? { error } : {}), templates: {} };
  }
  // UTF-8 bytes, the same bound the sidecar applies (a JS length undercounts non-ASCII text).
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_CATALOG_BYTES)
    return { status: 'oversize', templates: {} };
  const src = isObj(raw.templates) ? raw.templates : null;
  if (!src || Object.keys(src).length > MAX_TEMPLATES)
    return {
      status: 'invalid',
      error: 'templates must be an object of at most 12 roles',
      templates: {},
    };
  const templates = {};
  for (const [role, value] of Object.entries(src)) {
    const entry = entryOf(role, value);
    if (!entry)
      return {
        status: 'invalid',
        error: `template ${TEMPLATE_ROLE_RE.test(role) ? role : '?'} is malformed`,
        templates: {},
      };
    templates[role] = entry;
  }
  return { status: 'ok', templates };
}

/**
 * The binding a create or update body may carry: `template: {name, version}` only, or null to
 * clear it. Any other key (contents, digest, drift, url, …) is refused, not ignored, so a
 * spoofed field is visible to the caller.
 */
export function parseTemplateRequest(value) {
  if (value === null) return null;
  if (!isObj(value)) throw new HttpError(400, 'template must be {name, version} or null');
  const extra = Object.keys(value).filter((k) => !BINDING_KEYS.includes(k));
  if (extra.length) {
    throw new HttpError(
      400,
      `template takes only name and version; ${extra.sort().join(', ')} come from this spoke's pack, not the request`,
    );
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const version = typeof value.version === 'string' ? value.version.trim() : '';
  if (!TEMPLATE_ROLE_RE.test(name))
    throw new HttpError(400, 'template.name must be a template role slug');
  if (!TEMPLATE_VERSION_RE.test(version))
    throw new HttpError(400, 'template.version must be MAJOR.MINOR.PATCH');
  return { name, version };
}

/** Resolve a request against the reported catalog. Refuses when the catalog is missing, the name is unknown or the version is not the current one. */
export function bindTemplate(request, catalog, now) {
  if (request === null) return null;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!catalog || catalog.status !== 'ok') {
    const status = catalog?.status || 'unreported';
    throw new HttpError(
      409,
      `this spoke's sidecar has not reported a valid template catalog (${status}); create the seat without template, or retry after the next telemetry report`,
    );
  }
  const entry = catalog.templates[request.name];
  if (!entry)
    throw new HttpError(400, `template ${request.name} is not shipped in this spoke's pack`);
  if (entry.version !== request.version) {
    throw new HttpError(
      409,
      `template ${request.name} is version ${entry.version} in this spoke's pack, not ${request.version}`,
    );
  }
  return {
    name: entry.role,
    role: entry.role,
    version: entry.version,
    digest: entry.digest,
    boundAt: now,
  };
}

export function sameBinding(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.name === b.name && a.version === b.version && a.digest === b.digest;
}

/** At approval: a binding that is new or changed in the proposal must still match the pack exactly. */
export function recheckBinding(binding, catalog) {
  if (!binding) return;
  const fresh = bindTemplate(
    { name: binding.name, version: binding.version },
    catalog,
    binding.boundAt,
  );
  if (fresh.digest !== binding.digest) {
    throw new HttpError(
      409,
      `template ${binding.name} ${binding.version} changed in this spoke's pack since the proposal; main re-proposes`,
    );
  }
}

function setDiff(actual, expected) {
  const a = new Set(actual || []);
  const e = new Set(expected || []);
  return {
    missing: [...e].filter((x) => !a.has(x)).sort(),
    extra: [...a].filter((x) => !e.has(x)).sort(),
  };
}

function listField(actual, expected) {
  const { missing, extra } = setDiff(actual, expected);
  return { status: missing.length || extra.length ? 'mismatch' : 'match', missing, extra };
}

const TRIAD_SEATS = ['engineering', 'reviewer'];

function canSpawnField(spec, entry, entitlement) {
  if (entry.body.canSpawnRule !== 'roster') return listField(spec.canSpawn, entry.body.canSpawn);
  if (!entitlement || !Array.isArray(entitlement.packSeats)) return { status: 'unknown' };
  if (TRIAD_SEATS.every((id) => entitlement.packSeats.includes(id)))
    return listField(spec.canSpawn, entry.body.canSpawn);
  if (!Array.isArray(entitlement.backplane)) return { status: 'unknown' };
  const live = Array.isArray(spec.canSpawn) ? spec.canSpawn : [];
  const extra = [
    ...new Set(live.filter((id) => id === spec.id || !entitlement.backplane.includes(id))),
  ].sort();
  return { status: extra.length ? 'mismatch' : 'match', missing: [], extra };
}

/**
 * Compare live spec.crons to the catalog's authoritative digest.
 * No digest (old telemetry): nonempty still mismatches, empty matches — never a false match for
 * a template that required jobs. Pass crons through the shared normalizer (nullish → []); a
 * non-array or bad deliver fails closed as mismatch via the catch.
 */
function cronsField(spec, entry) {
  if (entry.cronsDigest == null) {
    return (spec.crons || []).length ? 'mismatch' : 'match';
  }
  try {
    return cronsDigestOf(spec.crons ?? []) === entry.cronsDigest ? 'match' : 'mismatch';
  } catch {
    return 'mismatch';
  }
}

/**
 * Server-side drift of one spec against the authoritative catalog. `entitlement` may be null.
 * status: unbound (legacy or no template), unknown (no valid catalog), in-sync, or drift.
 * Field statuses are match, mismatch, narrower (fewer data sources than the template fills:
 * an opt-out or a narrower seat, still drift) or unknown. Name and id are the person's choice
 * and are not compared.
 */
export function computeTemplateDrift(spec, catalog, entitlement = null) {
  const binding = spec?.template;
  if (!binding) return { status: 'unbound' };
  const bound = { name: binding.name, version: binding.version, digest: binding.digest };
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!catalog || catalog.status !== 'ok') {
    return {
      status: 'unknown',
      template: bound,
      catalogStatus: catalog?.status || 'unreported',
      current: null,
      fields: {},
    };
  }
  const entry = catalog.templates[binding.name];
  if (!entry)
    return {
      status: 'drift',
      template: bound,
      catalogStatus: 'ok',
      current: null,
      reasons: ['template is no longer shipped in this pack'],
      fields: {},
    };
  const fields = {};
  fields.version = entry.version === binding.version ? 'match' : 'mismatch';
  fields.digest = entry.digest === binding.digest ? 'match' : 'mismatch';
  fields.description =
    entry.body.description == null
      ? 'unknown'
      : spec.description === entry.body.description
        ? 'match'
        : 'mismatch';
  fields.delegate =
    entry.body.delegate == null
      ? 'unknown'
      : spec.delegate === entry.body.delegate
        ? 'match'
        : 'mismatch';
  fields.modelTier = spec.modelTier === entry.body.modelTier ? 'match' : 'mismatch';
  fields.instructions =
    instructionsDigestOf(spec.instructions) === entry.instructionsDigest ? 'match' : 'mismatch';
  const dataAccess = spec.dataAccess || ['workspace'];
  const expectedSkills = new Set(entry.body.skills);
  for (const d of dataAccess) for (const s of entry.documentSkills[d] || []) expectedSkills.add(s);
  fields.skills = listField(spec.skills, [...expectedSkills]);
  // `canSpawnRule` absent: literal compare, unchanged.
  // `roster`: the written ids name the triad seats. When both engineering and reviewer are pack
  // seats, those written ids are the expected set (same literal compare). Otherwise do not
  // compare to the written ids: every live id must be on the entitlement backplane and must
  // not be this seat. Empty matches (no spawn). A roster-legal set matches, including a
  // substitution such as the spoke's own backplane seats. An id off that roster mismatches.
  // No entitlement, or no array to read, is `unknown` — not a false match — same as dataAccess.
  fields.canSpawn = canSpawnField(spec, entry, entitlement);
  fields.extraTools = (spec.extraTools || []).length ? 'mismatch' : 'match';
  fields.crons = cronsField(spec, entry);
  if (!entitlement || !Array.isArray(entitlement.dataAccess))
    fields.dataAccess = { status: 'unknown' };
  else {
    const expectedDataAccess = Array.isArray(entry.defaultDataAccess)
      ? entitlement.dataAccess.filter((d) => entry.defaultDataAccess.includes(d))
      : entitlement.dataAccess;
    const { missing, extra } = setDiff(dataAccess, expectedDataAccess);
    fields.dataAccess = {
      status: extra.length ? 'mismatch' : missing.length ? 'narrower' : 'match',
      missing,
      extra,
    };
  }
  if (Array.isArray(entry.exclusiveDomains)) {
    if (!entitlement || !Array.isArray(entitlement.dataAccess)) {
      fields.exclusiveDomains = { status: 'unknown' };
    } else {
      const expectedExclusive = entry.exclusiveDomains.filter((d) =>
        entitlement.dataAccess.includes(d),
      );
      fields.exclusiveDomains = listField(spec.exclusiveDomains || [], expectedExclusive);
    }
  }
  const states = Object.values(fields).map((f) => (typeof f === 'string' ? f : f.status));
  const drifted = states.some((s) => s === 'mismatch' || s === 'narrower');
  const unknown = states.some((s) => s === 'unknown');
  return {
    status: drifted ? 'drift' : unknown ? 'unknown' : 'in-sync',
    template: bound,
    catalogStatus: 'ok',
    current: { version: entry.version, digest: entry.digest },
    fields,
  };
}
