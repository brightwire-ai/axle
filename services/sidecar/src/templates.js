// Runtime specialist template catalog (website plan U11/P11).
//
// The mounted pack ships generic seat templates at
//   <pack>/skills/runtime-specialists/templates/<role>/{template.json,AGENTS.md,SOUL.md}
// This scans that tree read-only and reports a compact, bounded catalog in telemetry so the
// Control API can validate a specialist's template binding and compute drift against what this
// spoke actually runs. The Control API cannot read the composed OCI pack itself.
//
// The catalog is conformance metadata. It grants nothing: entitlement and every extra-access
// approval check stay authoritative on the Control API.
//
// Safety: no symlinks (file or directory), names are slugs (no traversal), every file and the
// whole catalog are size-bounded, and an invalid template marks the catalog `invalid` instead
// of being silently dropped. Keep the compact shape identical to
// services/control-api/src/specialist-templates.js.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

export const TEMPLATE_ROLE_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const TEMPLATE_VERSION_RE =
  /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;
const SKILL_RE = /^[a-z][a-z0-9-]{0,40}$/;
const SEAT_RE = /^[a-z][a-z0-9-]{0,30}$/;
const DATA_SOURCES = ['sharepoint', 'gdrive'];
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
const LANES = ['plan', 'review', 'coding', 'max'];
export const MAX_TEMPLATES = 12;
export const MAX_TEMPLATE_JSON_BYTES = 16 * 1024;
export const MAX_TEMPLATE_DOC_BYTES = 16 * 1024;
/** Compact catalog cap. Telemetry is capped at 64 KiB in total; this leaves the rest room. */
export const MAX_CATALOG_BYTES = 12 * 1024;
export const TEMPLATES_SUBDIR = join('runtime-specialists', 'templates');
/** Same bounds as services/control-api/src/specialists.js cleanCrons. */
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

/**
 * Instructions as the template fill rule builds them: AGENTS.md, one blank line, SOUL.md.
 * Line endings, trailing spaces and runs of blank lines are normalised so a whitespace-only
 * difference is not drift. The Control API applies the same function to the stored spec.
 */
export function normalizeInstructions(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function instructionsDigest(agents, soul) {
  return sha256(normalizeInstructions(`${agents}\n\n${soul}`));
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
 * Semantic cron set for conformance digests. Same rules as Control API cleanCrons for the
 * compared fields; projector-only agent/declarationKey/necessity/description are dropped.
 * Sorted by name. Keep identical to services/control-api/src/specialist-templates.js.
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

function skillList(value, label) {
  if (value == null) return [];
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    !value.every((s) => typeof s === 'string' && SKILL_RE.test(s))
  ) {
    throw new Error(`${label} must be a list of skill names`);
  }
  return [...new Set(value)].sort();
}

function shortText(value, label, max) {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new Error(`${label} must be 1-${max} characters`);
  return value.trim();
}

function cleanDefaultDataAccess(value) {
  if (value == null) return undefined;
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > TEMPLATE_DATA_ACCESS.length ||
    !value.every((d) => typeof d === 'string' && TEMPLATE_DATA_ACCESS.includes(d))
  ) {
    throw new Error(
      `defaultDataAccess must be a non-empty list of ${TEMPLATE_DATA_ACCESS.join(', ')}`,
    );
  }
  const set = new Set(value);
  return TEMPLATE_DATA_ACCESS.filter((d) => set.has(d));
}

function cleanExclusiveDomains(value, defaultDataAccess) {
  if (value == null) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > TEMPLATE_EXCLUSIVE_DOMAINS.length ||
    !value.every((d) => typeof d === 'string' && TEMPLATE_EXCLUSIVE_DOMAINS.includes(d))
  ) {
    throw new Error(`exclusiveDomains must be a list of ${TEMPLATE_EXCLUSIVE_DOMAINS.join(', ')}`);
  }
  const unique = [...new Set(value)].sort();
  if (defaultDataAccess) {
    for (const d of unique) {
      if (!defaultDataAccess.includes(d)) {
        throw new Error(`exclusiveDomains entry ${d} must appear in defaultDataAccess`);
      }
    }
  }
  return unique;
}

function cleanLaneContract(value) {
  if (value == null) return undefined;
  if (!isObj(value)) throw new Error('laneContract must be an object');
  const keys = Object.keys(LANE_CONTRACT_BOUNDS);
  const extra = Object.keys(value).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`laneContract has unknown field(s): ${extra.join(', ')}`);
  const out = {};
  for (const [k, max] of Object.entries(LANE_CONTRACT_BOUNDS)) {
    const text = shortText(value[k], `laneContract.${k}`, max);
    if (!text) throw new Error(`laneContract.${k} is required`);
    out[k] = text;
  }
  return out;
}

/** Validate template.json (already parsed) and return the compact entry, without digests. */
export function compactTemplate(role, doc) {
  if (!isObj(doc)) throw new Error('template.json must be an object');
  if (doc.role !== role) throw new Error(`template.json role must equal its directory ${role}`);
  if (typeof doc.version !== 'string' || !TEMPLATE_VERSION_RE.test(doc.version))
    throw new Error('version must be MAJOR.MINOR.PATCH');
  const body = isObj(doc.body) ? doc.body : null;
  if (!body) throw new Error('body is required');
  const modelTier = body.modelTier == null ? 'plan' : body.modelTier;
  if (!LANES.includes(modelTier)) throw new Error('body.modelTier must be a model-matrix lane');
  const canSpawn = body.canSpawn == null ? [] : body.canSpawn;
  if (
    !Array.isArray(canSpawn) ||
    canSpawn.length > 20 ||
    !canSpawn.every((s) => typeof s === 'string' && SEAT_RE.test(s))
  ) {
    throw new Error('body.canSpawn must be a list of seat ids');
  }
  // Top-level `canSpawnRule: "roster"` marks the written ids as the triad seats (templates/README.md,
  // check-specialist-templates.py). Emitted on the compact entry under `body.canSpawnRule` to preserve
  // the existing telemetry wire contract with Control API. Absent stays off the entry (literal
  // compare). Misplaced `body.canSpawnRule` or any value other than "roster" fails closed.
  if (body.canSpawnRule !== undefined) {
    throw new Error('canSpawnRule must be top-level on template.json, not under body');
  }
  const canSpawnRule = doc.canSpawnRule == null ? null : doc.canSpawnRule;
  if (canSpawnRule !== null && canSpawnRule !== 'roster')
    throw new Error('canSpawnRule must be "roster"');
  if (body.extraTools != null && (!Array.isArray(body.extraTools) || body.extraTools.length)) {
    throw new Error('a template cannot grant extraTools');
  }
  if (body.crons != null && (!Array.isArray(body.crons) || body.crons.length)) {
    throw new Error('a template cannot carry crons');
  }
  // Top-level doc.crons are standing jobs the seat must keep. Compact catalog keeps only the
  // digest so messages stay out of the 12 KiB telemetry share. Absent → digest of [].
  const cronsDigest = cronsDigestOf(doc.crons);
  const documentSkills = {};
  if (doc.documentSkills != null) {
    if (!isObj(doc.documentSkills)) throw new Error('documentSkills must be an object');
    for (const [k, v] of Object.entries(doc.documentSkills)) {
      if (!DATA_SOURCES.includes(k))
        throw new Error(`documentSkills.${k} is not a document source`);
      documentSkills[k] = skillList(v, `documentSkills.${k}`);
    }
  }
  const defaultDataAccess = cleanDefaultDataAccess(doc.defaultDataAccess);
  const exclusiveDomains = cleanExclusiveDomains(doc.exclusiveDomains, defaultDataAccess);
  const laneContract = cleanLaneContract(doc.laneContract);
  const defaults = isObj(doc.defaults) ? doc.defaults : {};
  const defaultId = defaults.id == null ? role : defaults.id;
  if (typeof defaultId !== 'string' || !SEAT_RE.test(defaultId))
    throw new Error('defaults.id must be a seat id');
  return {
    role,
    version: doc.version,
    defaults: { id: defaultId, name: shortText(defaults.name, 'defaults.name', 80) },
    body: {
      description: shortText(body.description, 'body.description', 500),
      delegate: shortText(body.delegate, 'body.delegate', 400),
      modelTier,
      skills: skillList(body.skills, 'body.skills'),
      canSpawn: [...new Set(canSpawn)].sort(),
      ...(canSpawnRule ? { canSpawnRule } : {}),
    },
    documentSkills,
    cronsDigest,
    ...(defaultDataAccess ? { defaultDataAccess } : {}),
    ...(exclusiveDomains ? { exclusiveDomains } : {}),
    ...(laneContract ? { laneContract } : {}),
  };
}

/** Read a regular file (not a symlink) under maxBytes. */
async function readBounded(path, maxBytes) {
  const st = await fs.lstat(path);
  if (st.isSymbolicLink()) throw new Error(`${path} is a symlink`);
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  if (st.size > maxBytes) throw new Error(`${path} is over ${maxBytes} bytes`);
  const text = await fs.readFile(path, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > maxBytes)
    throw new Error(`${path} is over ${maxBytes} bytes`);
  return text;
}

async function readTemplate(dir, role) {
  const raw = await readBounded(join(dir, 'template.json'), MAX_TEMPLATE_JSON_BYTES);
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error('template.json is not JSON');
  }
  const entry = compactTemplate(role, doc);
  const agents = await readBounded(join(dir, 'AGENTS.md'), MAX_TEMPLATE_DOC_BYTES);
  const soul = await readBounded(join(dir, 'SOUL.md'), MAX_TEMPLATE_DOC_BYTES);
  entry.instructionsDigest = instructionsDigest(agents, soul);
  // Stable digest of what the template ships: the three files, in a fixed order.
  entry.digest = sha256(
    `template.json\n${sha256(raw)}\nAGENTS.md\n${sha256(agents)}\nSOUL.md\n${sha256(soul)}\n`,
  );
  return entry;
}

/**
 * Scan `<skillsDir>/runtime-specialists/templates`. Never throws.
 * status: ok | absent (the pack ships no templates) | invalid (one template or the tree is bad;
 * nothing from it is trusted) | oversize (the compact catalog does not fit its telemetry share).
 */
export async function scanTemplates(skillsDir) {
  // skillsDir is the configured, trusted mount and may itself be a symlink. Every directory below
  // it (runtime-specialists, templates, each role) must be a plain directory, not a symlink.
  const parent = join(String(skillsDir || ''), 'runtime-specialists');
  const root = join(String(skillsDir || ''), TEMPLATES_SUBDIR);
  let entries;
  try {
    const top = await fs.lstat(parent);
    if (top.isSymbolicLink() || !top.isDirectory())
      return {
        status: 'invalid',
        error: 'runtime-specialists is not a plain directory',
        templates: {},
      };
    const st = await fs.lstat(root);
    if (st.isSymbolicLink() || !st.isDirectory())
      return { status: 'invalid', error: 'templates path is not a plain directory', templates: {} };
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'absent', templates: {} };
    return { status: 'invalid', error: 'templates directory is not readable', templates: {} };
  }
  const dirs = entries
    .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => e)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  if (dirs.length > MAX_TEMPLATES)
    return { status: 'invalid', error: `more than ${MAX_TEMPLATES} templates`, templates: {} };
  const templates = {};
  for (const e of dirs) {
    if (e.isSymbolicLink())
      return { status: 'invalid', error: `template ${e.name} is a symlink`, templates: {} };
    if (!TEMPLATE_ROLE_RE.test(e.name))
      return {
        status: 'invalid',
        error: 'a template directory name is not a role slug',
        templates: {},
      };
    try {
      templates[e.name] = await readTemplate(join(root, e.name), e.name);
    } catch (err) {
      return {
        status: 'invalid',
        error: `template ${e.name}: ${String(err.message).replace(root, '<templates>')}`.slice(
          0,
          300,
        ),
        templates: {},
      };
    }
  }
  const out = { status: 'ok', templates };
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_CATALOG_BYTES) {
    return {
      status: 'oversize',
      error: `catalog is over ${MAX_CATALOG_BYTES} bytes`,
      templates: {},
    };
  }
  return out;
}

export async function websiteModuleInstructions(skillsDir) {
  const catalog = await scanTemplates(skillsDir);
  if (catalog.status !== 'ok' || !catalog.templates.website)
    throw new Error('website module requires the shipped website template');
  const dir = join(skillsDir, TEMPLATES_SUBDIR, 'website');
  const agents = await readBounded(join(dir, 'AGENTS.md'), MAX_TEMPLATE_DOC_BYTES);
  const soul = await readBounded(join(dir, 'SOUL.md'), MAX_TEMPLATE_DOC_BYTES);
  return normalizeInstructions(`${agents}\n\n${soul}`);
}
