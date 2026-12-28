// Governed same-tenant read and preview-build path for pulse.dataset.v1 manifests (#2418).
//
// Spoke personas (e.g. `main`) need a governed way to inspect their own tenant's `pulse.dataset.v1`
// manifests and preview/validate candidate changes (such as PL Q8 `audience` group updates) without
// human SSO, without holding GitHub credentials, and without ever merging to `main` or publishing to
// production.
//
// Invariants (fail closed):
//   1. Strict tenant isolation: routes use `requireTenantScope` (own tenant token or hub token only).
//   2. Content repository comes exclusively from `RUNNER_TENANT_REPOS[slug][0]`; callers cannot name
//      another repo.
//   3. Read-only / preview-only: never creates branches, pushes commits, merges to `main`, or
//      triggers production dataset/site publishing.
//   4. Manifest validation enforces `schemas/pulse-dataset.v1.json` and PL Q8 audience rules
//      (including refusing `publicSafe: true` with restricted `audience: { scope: "groups", ... }`).

import { HttpError } from './http.js';
import { log } from './log.js';
import { looksLikeText, redactSecrets } from './redact.js';
import { validateFilePath } from './repos.js';
import { isSecretSourcePath } from './source.js';

export const DATASET_SCHEMA = 'pulse.dataset.v1';
const SOURCE_REF = 'main';
const MAX_LIST_DATASETS = 100;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COLUMN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control-character rejection is intentional
const GROUP_ENTRY_RE = /^[^\u0000-\u001f\u007f]*[^\s/\u0000-\u001f\u007f][^\u0000-\u001f\u007f]*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control-character rejection is intentional
const ROLE_ENTRY_RE = /^[^\u0000-\u001f\u007f]*[^\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]*$/;

const FORMATS = new Set(['parquet', 'csv', 'json']);
const COLUMN_TYPES = new Set([
  'varchar',
  'double',
  'bigint',
  'integer',
  'boolean',
  'timestamp',
  'date',
]);
const TOP_LEVEL_KEYS = new Set([
  'schema',
  'name',
  'title',
  'source',
  'format',
  'latestVersion',
  'columns',
  'rowCount',
  'refresh',
  'publicSafe',
  'audience',
  'createdAt',
  'updatedAt',
]);
const COLUMN_KEYS = new Set(['name', 'type', 'description']);
const REFRESH_KEYS = new Set(['cadence', 'lastUpdated']);
const PREVIEW_BODY_KEYS = new Set(['name', 'path', 'manifest', 'audience', 'publicSafe']);
const FORBIDDEN_PREVIEW_KEYS = new Set(['merge', 'publish', 'promote', 'repo', 'branch', 'ref']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function validateAudience(audience, publicSafe, errors) {
  if (audience === undefined) return;
  if (!isPlainObject(audience)) {
    errors.push('audience must be an object when present');
    return;
  }
  const { scope } = audience;
  if (scope === 'all_signed_in') {
    const extraKeys = Object.keys(audience).filter((k) => k !== 'scope');
    if (extraKeys.length > 0) {
      errors.push(
        `audience with scope "all_signed_in" must not include extra fields (${extraKeys.join(', ')})`,
      );
    }
    return;
  }
  if (scope !== 'groups') {
    errors.push('audience.scope must be "all_signed_in" or "groups"');
    return;
  }

  const extraKeys = Object.keys(audience).filter(
    (k) => k !== 'scope' && k !== 'groups' && k !== 'roles',
  );
  if (extraKeys.length > 0) {
    errors.push(`audience with scope "groups" has unknown fields (${extraKeys.join(', ')})`);
  }

  const hasGroups = audience.groups !== undefined;
  const hasRoles = audience.roles !== undefined;
  if (!hasGroups && !hasRoles) {
    errors.push('audience with scope "groups" must specify at least one of groups or roles');
  }

  if (hasGroups) {
    if (!Array.isArray(audience.groups) || audience.groups.length === 0) {
      errors.push('audience.groups must be a non-empty array when present');
    } else if (audience.groups.length > 100) {
      errors.push('audience.groups must contain at most 100 entries');
    } else {
      audience.groups.forEach((entry, i) => {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > 128 ||
          !GROUP_ENTRY_RE.test(entry)
        ) {
          errors.push(`audience.groups[${i}] must be a non-empty group name`);
        }
      });
    }
  }

  if (hasRoles) {
    if (!Array.isArray(audience.roles) || audience.roles.length === 0) {
      errors.push('audience.roles must be a non-empty array when present');
    } else if (audience.roles.length > 50) {
      errors.push('audience.roles must contain at most 50 entries');
    } else {
      audience.roles.forEach((entry, i) => {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > 128 ||
          !ROLE_ENTRY_RE.test(entry)
        ) {
          errors.push(`audience.roles[${i}] must be a non-empty role name`);
        }
      });
    }
  }

  if (publicSafe === true) {
    errors.push('publicSafe cannot be true when audience is restricted');
  }
}

/**
 * Validate a candidate `pulse.dataset.v1` manifest against `schemas/pulse-dataset.v1.json`
 * and PL Q8 audience invariants. Returns an array of error messages (empty when valid).
 */
export function validateDatasetManifest(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return ['manifest must be a JSON object'];
  }

  const unknownTop = Object.keys(input).filter((k) => !TOP_LEVEL_KEYS.has(k));
  if (unknownTop.length > 0) {
    errors.push(`manifest has unknown properties (${unknownTop.join(', ')})`);
  }

  if (input.schema !== DATASET_SCHEMA) {
    errors.push(`schema must be "${DATASET_SCHEMA}"`);
  }
  if (typeof input.name !== 'string' || !SLUG_RE.test(input.name)) {
    errors.push('name must be a slug (lowercase letters, digits, hyphens)');
  }
  if (typeof input.title !== 'string' || input.title.length === 0 || input.title.length > 200) {
    errors.push('title must be a non-empty string (max 200 chars)');
  }
  if (
    input.source !== undefined &&
    (typeof input.source !== 'string' || input.source.length > 500)
  ) {
    errors.push('source must be a string (max 500 chars) when present');
  }
  if (typeof input.format !== 'string' || !FORMATS.has(input.format)) {
    errors.push(`format must be one of ${[...FORMATS].join(', ')}`);
  }
  if (typeof input.latestVersion !== 'string' || !VERSION_RE.test(input.latestVersion)) {
    errors.push('latestVersion must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}');
  }

  if (!Array.isArray(input.columns) || input.columns.length === 0 || input.columns.length > 500) {
    errors.push('columns must be a non-empty array (max 500 entries)');
  } else {
    const seenCols = new Set();
    input.columns.forEach((col, i) => {
      if (!isPlainObject(col)) {
        errors.push(`columns[${i}] must be an object`);
        return;
      }
      const extraColKeys = Object.keys(col).filter((k) => !COLUMN_KEYS.has(k));
      if (extraColKeys.length > 0) {
        errors.push(`columns[${i}] has unknown properties (${extraColKeys.join(', ')})`);
      }
      if (typeof col.name !== 'string' || !COLUMN_NAME_RE.test(col.name)) {
        errors.push(`columns[${i}].name must be a valid identifier`);
      } else if (seenCols.has(col.name)) {
        errors.push(`columns[${i}].name "${col.name}" is duplicated`);
      } else {
        seenCols.add(col.name);
      }
      if (typeof col.type !== 'string' || !COLUMN_TYPES.has(col.type)) {
        errors.push(`columns[${i}].type must be one of ${[...COLUMN_TYPES].join(', ')}`);
      }
      if (
        col.description !== undefined &&
        (typeof col.description !== 'string' || col.description.length > 500)
      ) {
        errors.push(`columns[${i}].description must be a string (max 500 chars)`);
      }
    });
  }

  if (
    input.rowCount !== undefined &&
    (typeof input.rowCount !== 'number' || !Number.isInteger(input.rowCount) || input.rowCount < 0)
  ) {
    errors.push('rowCount must be a non-negative integer when present');
  }

  if (input.refresh !== undefined) {
    if (!isPlainObject(input.refresh)) {
      errors.push('refresh must be an object when present');
    } else {
      const extraRefresh = Object.keys(input.refresh).filter((k) => !REFRESH_KEYS.has(k));
      if (extraRefresh.length > 0) {
        errors.push(`refresh has unknown properties (${extraRefresh.join(', ')})`);
      }
      if (
        input.refresh.cadence !== undefined &&
        (typeof input.refresh.cadence !== 'string' || input.refresh.cadence.length > 64)
      ) {
        errors.push('refresh.cadence must be a string (max 64 chars)');
      }
      if (
        input.refresh.lastUpdated !== undefined &&
        typeof input.refresh.lastUpdated !== 'string'
      ) {
        errors.push('refresh.lastUpdated must be a string');
      }
    }
  }

  if (input.publicSafe !== undefined && typeof input.publicSafe !== 'boolean') {
    errors.push('publicSafe must be a boolean when present');
  }

  validateAudience(input.audience, input.publicSafe, errors);

  if (input.createdAt !== undefined && typeof input.createdAt !== 'string') {
    errors.push('createdAt must be a string when present');
  }
  if (input.updatedAt !== undefined && typeof input.updatedAt !== 'string') {
    errors.push('updatedAt must be a string when present');
  }

  return errors;
}

/** Validate a dataset slug (`^[a-z0-9][a-z0-9-]{0,63}$`). */
export function validateDatasetSlug(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!SLUG_RE.test(name)) {
    throw new HttpError(400, 'dataset name must be a slug (lowercase letters, digits, hyphens)');
  }
  return name;
}

/**
 * Validate a repo-relative dataset manifest path:
 * ONLY `datasets/<slug>/manifest.json` or `datasets/<slug>.json`.
 */
export function validateDatasetManifestPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'path is required (expected datasets/<name>/manifest.json)');
  }
  const trimmed = raw.trim();
  if (
    trimmed.length > 512 ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control-character rejection is intentional
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new HttpError(400, 'path must be a normalized repo-relative datasets/ manifest path');
  }
  const file = validateFilePath(trimmed);
  if (isSecretSourcePath(file)) {
    throw new HttpError(403, `${file} is not a readable dataset manifest path`);
  }
  if (!file.startsWith('datasets/')) {
    throw new HttpError(403, 'dataset manifest path must be under datasets/');
  }
  const dirMatch = /^datasets\/([a-z0-9][a-z0-9-]{0,63})\/manifest\.json$/.exec(file);
  if (dirMatch) return { path: file, slug: dirMatch[1] };
  const flatMatch = /^datasets\/([a-z0-9][a-z0-9-]{0,63})\.json$/.exec(file);
  if (flatMatch) return { path: file, slug: flatMatch[1] };
  throw new HttpError(
    400,
    'dataset manifest path must be datasets/<name>/manifest.json or datasets/<name>.json',
  );
}

function decodeManifestEntry(entry, path, maxFileBytes) {
  if (!entry) return null;
  if (Array.isArray(entry)) throw new HttpError(400, `${path} is a directory`);
  if (entry.type === 'submodule' || entry.type === 'symlink') {
    throw new HttpError(415, `${path} is a ${entry.type}, not a file`);
  }
  const declared = Number(entry.size) || 0;
  if (declared > maxFileBytes) {
    throw new HttpError(413, `${path} is ${declared} bytes; the cap is ${maxFileBytes}`);
  }
  if (entry.truncated) {
    throw new HttpError(413, `${path} was truncated by GitHub; the cap is ${maxFileBytes}`);
  }
  if (entry.encoding !== 'base64' || typeof entry.content !== 'string') {
    throw new HttpError(502, 'GitHub returned no inline content for the manifest');
  }
  const buf = Buffer.from(entry.content, 'base64');
  if (buf.length > maxFileBytes) {
    throw new HttpError(413, `${path} is ${buf.length} bytes; the cap is ${maxFileBytes}`);
  }
  if (!looksLikeText(buf)) {
    throw new HttpError(415, `${path} is not a text file`);
  }
  const red = redactSecrets(buf.toString('utf8'));
  const sha = String(entry.sha || '').toLowerCase();
  return {
    text: red.text,
    size: buf.length,
    blob: SHA_RE.test(sha) ? sha : '',
    redactions: red.total,
  };
}

function parseManifestText(text, expectedSlug) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { manifest: null, valid: false, errors: ['manifest is not valid JSON'] };
  }
  const errors = validateDatasetManifest(parsed);
  if (
    expectedSlug &&
    isPlainObject(parsed) &&
    typeof parsed.name === 'string' &&
    parsed.name !== expectedSlug
  ) {
    errors.push(`manifest name "${parsed.name}" does not match dataset path "${expectedSlug}"`);
  }
  return { manifest: parsed, valid: errors.length === 0, errors };
}

function normalizeAudience(manifest) {
  if (!isPlainObject(manifest) || manifest.audience === undefined) {
    return { scope: 'all_signed_in' };
  }
  return manifest.audience;
}

function diffManifests(previous, candidate) {
  if (!isPlainObject(previous)) {
    return {
      existsOnMain: false,
      audienceChanged: true,
      previousAudience: null,
      candidateAudience: normalizeAudience(candidate),
      publicSafeChanged: true,
      previousPublicSafe: null,
      candidatePublicSafe: Boolean(candidate.publicSafe),
      addedColumns: Array.isArray(candidate.columns) ? candidate.columns.map((c) => c.name) : [],
      removedColumns: [],
      changedColumns: [],
    };
  }
  const prevAudience = normalizeAudience(previous);
  const nextAudience = normalizeAudience(candidate);
  const prevPublic = Boolean(previous.publicSafe);
  const nextPublic = Boolean(candidate.publicSafe);

  const prevCols = new Map(
    (Array.isArray(previous.columns) ? previous.columns : [])
      .filter((c) => isPlainObject(c) && typeof c.name === 'string')
      .map((c) => [c.name, c.type]),
  );
  const nextCols = new Map(
    (Array.isArray(candidate.columns) ? candidate.columns : [])
      .filter((c) => isPlainObject(c) && typeof c.name === 'string')
      .map((c) => [c.name, c.type]),
  );
  const addedColumns = [];
  const removedColumns = [];
  const changedColumns = [];
  for (const [col, type] of nextCols) {
    if (!prevCols.has(col)) addedColumns.push(col);
    else if (prevCols.get(col) !== type) changedColumns.push(col);
  }
  for (const col of prevCols.keys()) {
    if (!nextCols.has(col)) removedColumns.push(col);
  }

  return {
    existsOnMain: true,
    audienceChanged: JSON.stringify(prevAudience) !== JSON.stringify(nextAudience),
    previousAudience: prevAudience,
    candidateAudience: nextAudience,
    publicSafeChanged: prevPublic !== nextPublic,
    previousPublicSafe: prevPublic,
    candidatePublicSafe: nextPublic,
    addedColumns,
    removedColumns,
    changedColumns,
  };
}

export class TenantDatasets {
  /**
   * @param {object} o
   * @param {object|null} o.github GitHubClient (fleet App)
   * @param {object} o.audit AuditStream
   * @param {object} o.config {tenantPolicies, maxFileBytes}
   */
  constructor({ github = null, audit = null, config = {} } = {}) {
    this.github = github;
    this.audit = audit;
    this.cfg = { tenantPolicies: {}, maxFileBytes: DEFAULT_MAX_FILE_BYTES, ...config };
  }

  contentEntry(slug) {
    const list = this.cfg.tenantPolicies?.[slug];
    if (!Array.isArray(list) || !list.length) return null;
    return list[0];
  }

  async gh(promise, { allow404 = false } = {}) {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const status = Number(err?.status) || 0;
      if (status === 404 && allow404) return null;
      if (status === 404) throw new HttpError(404, 'content repository or ref is not readable');
      if (status === 401 || status === 403) {
        throw new HttpError(
          502,
          `GitHub refused the dataset manifest read (${status}). The GitHub App installation is missing contents read on this repository.`,
        );
      }
      throw new HttpError(
        status >= 400 && status < 500 ? status : 502,
        String(err?.message || 'GitHub request failed').slice(0, 300),
      );
    }
  }

  async #readManifestBySlug(repo, slug, ref) {
    for (const candidatePath of [`datasets/${slug}/manifest.json`, `datasets/${slug}.json`]) {
      const raw = await this.gh(this.github.contentsEntry(repo, candidatePath, ref), {
        allow404: true,
      });
      if (!raw || Array.isArray(raw)) continue;
      const decoded = decodeManifestEntry(raw, candidatePath, this.cfg.maxFileBytes);
      if (decoded) return { path: candidatePath, ...decoded };
    }
    return null;
  }

  async #audit(slug, event, actor, subject, data) {
    if (!this.audit) return;
    try {
      await this.audit.append({ slug, event, actor: actor || `tenant:${slug}`, subject, data });
    } catch (err) {
      log.warn(`${event} audit failed`, { slug, subject, error: err?.message || String(err) });
    }
  }

  /**
   * List all `pulse.dataset.v1` manifests declared in the tenant's content repository on `main`.
   * Read-only: never writes, branches, merges, or publishes.
   */
  async list({ slug, actor } = {}) {
    if (!this.github)
      throw new HttpError(503, 'dataset manifest reads are not configured (GitHub App)');
    const entry = this.contentEntry(slug);
    if (!entry?.repo) {
      throw new HttpError(403, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    }
    const repo = entry.repo;
    const sha = String((await this.gh(this.github.headSha(repo, SOURCE_REF))) || '').toLowerCase();
    if (!SHA_RE.test(sha)) throw new HttpError(502, 'GitHub returned no commit sha for main');

    const dirEntries = await this.gh(this.github.contentsEntry(repo, 'datasets', SOURCE_REF), {
      allow404: true,
    });
    const byName = new Map();
    if (Array.isArray(dirEntries)) {
      // Pass 1: canonical `datasets/<slug>/manifest.json` directories.
      for (const item of dirEntries) {
        if (byName.size >= MAX_LIST_DATASETS) break;
        if (item?.type !== 'dir') continue;
        const dirSlug = String(item.name || item.path?.split('/').pop() || '').trim();
        if (!SLUG_RE.test(dirSlug)) continue;
        const manifestPath = `datasets/${dirSlug}/manifest.json`;
        if (isSecretSourcePath(manifestPath)) continue;
        const raw = await this.gh(this.github.contentsEntry(repo, manifestPath, SOURCE_REF), {
          allow404: true,
        });
        if (!raw || Array.isArray(raw)) continue;
        try {
          const decoded = decodeManifestEntry(raw, manifestPath, this.cfg.maxFileBytes);
          if (!decoded) continue;
          const parsed = parseManifestText(decoded.text, dirSlug);
          byName.set(dirSlug, {
            name: dirSlug,
            path: manifestPath,
            blob: decoded.blob,
            size: decoded.size,
            redactions: decoded.redactions,
            valid: parsed.valid,
            errors: parsed.errors,
            manifest: parsed.manifest,
          });
        } catch (err) {
          byName.set(dirSlug, {
            name: dirSlug,
            path: manifestPath,
            blob: '',
            size: 0,
            redactions: 0,
            valid: false,
            errors: [String(err?.message || 'unreadable manifest')],
            manifest: null,
          });
        }
      }

      // Pass 2: flat `datasets/<slug>.json` manifests (excluding `*.producer.json`).
      for (const item of dirEntries) {
        if (byName.size >= MAX_LIST_DATASETS) break;
        if (item?.type !== 'file' || typeof item.path !== 'string') continue;
        const flatMatch = /^datasets\/([a-z0-9][a-z0-9-]{0,63})\.json$/.exec(item.path);
        if (!flatMatch) continue;
        const dsSlug = flatMatch[1];
        if (byName.has(dsSlug) || isSecretSourcePath(item.path)) continue;
        const raw = await this.gh(this.github.contentsEntry(repo, item.path, SOURCE_REF), {
          allow404: true,
        });
        if (!raw || Array.isArray(raw)) continue;
        try {
          const decoded = decodeManifestEntry(raw, item.path, this.cfg.maxFileBytes);
          if (!decoded) continue;
          const parsed = parseManifestText(decoded.text, dsSlug);
          byName.set(dsSlug, {
            name: dsSlug,
            path: item.path,
            blob: decoded.blob,
            size: decoded.size,
            redactions: decoded.redactions,
            valid: parsed.valid,
            errors: parsed.errors,
            manifest: parsed.manifest,
          });
        } catch (err) {
          byName.set(dsSlug, {
            name: dsSlug,
            path: item.path,
            blob: '',
            size: 0,
            redactions: 0,
            valid: false,
            errors: [String(err?.message || 'unreadable manifest')],
            manifest: null,
          });
        }
      }
    }

    const datasets = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    await this.#audit(slug, 'datasets.list', actor, 'datasets', {
      repo,
      ref: SOURCE_REF,
      sha,
      count: datasets.length,
    });
    return {
      slug,
      repo,
      ref: SOURCE_REF,
      sha,
      count: datasets.length,
      datasets,
    };
  }

  /**
   * Read one `pulse.dataset.v1` manifest from the tenant's content repository on `main`.
   */
  async get({ slug, name, actor } = {}) {
    if (!this.github)
      throw new HttpError(503, 'dataset manifest reads are not configured (GitHub App)');
    const entry = this.contentEntry(slug);
    if (!entry?.repo) {
      throw new HttpError(403, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    }
    const dsSlug = validateDatasetSlug(name);
    const repo = entry.repo;
    const sha = String((await this.gh(this.github.headSha(repo, SOURCE_REF))) || '').toLowerCase();
    if (!SHA_RE.test(sha)) throw new HttpError(502, 'GitHub returned no commit sha for main');

    const found = await this.#readManifestBySlug(repo, dsSlug, SOURCE_REF);
    if (!found) {
      throw new HttpError(404, `dataset manifest "${dsSlug}" not found on main`);
    }
    const parsed = parseManifestText(found.text, dsSlug);
    await this.#audit(slug, 'datasets.read', actor, found.path, {
      repo,
      ref: SOURCE_REF,
      sha,
      name: dsSlug,
      valid: parsed.valid,
      redactions: found.redactions,
    });
    return {
      slug,
      repo,
      ref: SOURCE_REF,
      sha,
      name: dsSlug,
      path: found.path,
      blob: found.blob,
      size: found.size,
      redactions: found.redactions,
      valid: parsed.valid,
      errors: parsed.errors,
      manifest: parsed.manifest,
    };
  }

  /**
   * Preview a candidate `pulse.dataset.v1` manifest from a PR head SHA or explicit commit SHA
   * without merging to `main` or publishing to production (`GET /api/tenants/:slug/datasets/preview`).
   */
  async previewFromRef({ slug, name, path, pr, sha, actor } = {}) {
    if (!this.github) throw new HttpError(503, 'dataset PR preview is not configured (GitHub App)');
    const entry = this.contentEntry(slug);
    if (!entry?.repo) {
      throw new HttpError(403, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    }
    const repo = entry.repo;

    let prNumber = null;
    if (pr !== undefined && pr !== null && pr !== '') {
      const n = Number(pr);
      if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000) {
        throw new HttpError(400, 'pr must be a positive integer');
      }
      prNumber = n;
    }
    let headSha = null;
    if (sha !== undefined && sha !== null && sha !== '') {
      const s = String(sha).trim().toLowerCase();
      if (!SHA_RE.test(s)) {
        throw new HttpError(400, 'sha must be a 40-character hex commit SHA');
      }
      headSha = s;
    }
    if (prNumber === null && headSha === null) {
      throw new HttpError(400, 'pr or sha is required for dataset preview');
    }

    if (prNumber !== null) {
      const pull = await this.gh(this.github.pullRequest(repo, prNumber));
      const prHead = String(pull?.headSha || pull?.head?.sha || '').toLowerCase();
      if (!SHA_RE.test(prHead)) {
        throw new HttpError(502, `pull request #${prNumber} has no valid head commit SHA`);
      }
      if (headSha && headSha !== prHead) {
        throw new HttpError(
          409,
          `requested sha ${headSha.slice(0, 8)} does not match PR #${prNumber} head ${prHead.slice(0, 8)}`,
        );
      }
      headSha = prHead;
    }

    let resolvedPath = null;
    let dsSlug = null;
    let candidate = null;
    if (path) {
      const checked = validateDatasetManifestPath(path);
      resolvedPath = checked.path;
      dsSlug = checked.slug;
      const raw = await this.gh(this.github.contentsEntry(repo, resolvedPath, headSha), {
        allow404: true,
      });
      if (!raw) throw new HttpError(404, `no such dataset manifest at ref: ${resolvedPath}`);
      candidate = {
        path: resolvedPath,
        ...decodeManifestEntry(raw, resolvedPath, this.cfg.maxFileBytes),
      };
    } else if (name) {
      dsSlug = validateDatasetSlug(name);
      candidate = await this.#readManifestBySlug(repo, dsSlug, headSha);
      if (!candidate) {
        throw new HttpError(
          404,
          `dataset manifest "${dsSlug}" not found at ref ${headSha.slice(0, 8)}`,
        );
      }
      resolvedPath = candidate.path;
    } else {
      throw new HttpError(400, 'name or path is required for dataset preview');
    }

    const parsed = parseManifestText(candidate.text, dsSlug);
    if (!parsed.valid) {
      throw new HttpError(422, `dataset preview refused: ${parsed.errors[0]}`, {
        errors: parsed.errors,
        path: resolvedPath,
        sha: headSha,
      });
    }

    const mainExisting = await this.#readManifestBySlug(repo, dsSlug, SOURCE_REF);
    const prevManifest = mainExisting
      ? parseManifestText(mainExisting.text, dsSlug).manifest
      : null;
    const diff = diffManifests(prevManifest, parsed.manifest);

    await this.#audit(slug, 'datasets.preview', actor, resolvedPath, {
      repo,
      path: resolvedPath,
      sha: headSha,
      pr: prNumber,
      name: dsSlug,
      audienceScope: normalizeAudience(parsed.manifest).scope,
      previewOnly: true,
    });

    return {
      slug,
      repo,
      path: resolvedPath,
      sha: headSha,
      pr: prNumber,
      name: dsSlug,
      previewOnly: true,
      merged: false,
      published: false,
      valid: true,
      errors: [],
      manifest: parsed.manifest,
      diff,
    };
  }

  /**
   * Dry-run preview-build validation for a candidate `pulse.dataset.v1` manifest (`POST /api/tenants/:slug/datasets/preview`).
   * Accepts either `{ manifest }` or `{ name, audience?, publicSafe? }` (overlaid in memory onto the
   * tenant's current `main` manifest). Strictly read-only: never writes, merges to `main`, or publishes.
   */
  async previewCandidate({ slug, body, actor } = {}) {
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    for (const key of Object.keys(body)) {
      if (FORBIDDEN_PREVIEW_KEYS.has(key)) {
        throw new HttpError(
          400,
          `field "${key}" is forbidden: dataset preview is read-only and never merges to main or publishes to production`,
        );
      }
      if (!PREVIEW_BODY_KEYS.has(key)) {
        throw new HttpError(400, `unknown preview field "${key}"`);
      }
    }

    const entry = this.contentEntry(slug);
    const repo = entry?.repo || null;

    let expectedPath = null;
    let expectedSlug = null;
    if (body.path !== undefined) {
      const checked = validateDatasetManifestPath(body.path);
      expectedPath = checked.path;
      expectedSlug = checked.slug;
    }
    if (body.name !== undefined) {
      const validated = validateDatasetSlug(body.name);
      if (expectedSlug && expectedSlug !== validated) {
        throw new HttpError(400, `name "${validated}" does not match path slug "${expectedSlug}"`);
      }
      expectedSlug = validated;
    }

    let previous = null;
    let existingPath = null;
    if (body.manifest !== undefined) {
      if (!isPlainObject(body.manifest)) {
        throw new HttpError(400, 'manifest must be a JSON object');
      }
      if (
        !expectedSlug &&
        typeof body.manifest.name === 'string' &&
        SLUG_RE.test(body.manifest.name)
      ) {
        expectedSlug = body.manifest.name;
      }
    }

    if (expectedSlug && this.github && repo) {
      const found = await this.#readManifestBySlug(repo, expectedSlug, SOURCE_REF);
      if (found) {
        existingPath = found.path;
        const parsed = parseManifestText(found.text, expectedSlug);
        if (parsed.manifest && isPlainObject(parsed.manifest)) {
          previous = parsed.manifest;
        }
      }
    }

    let candidate;
    if (body.manifest !== undefined) {
      candidate = { ...body.manifest };
      if (body.audience !== undefined) candidate.audience = body.audience;
      if (body.publicSafe !== undefined) candidate.publicSafe = body.publicSafe;
    } else {
      if (!expectedSlug) {
        throw new HttpError(400, 'manifest or name is required for dataset preview');
      }
      if (!this.github) {
        throw new HttpError(503, 'dataset manifest reads are not configured (GitHub App)');
      }
      if (!repo) {
        throw new HttpError(403, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
      }
      if (!previous) {
        throw new HttpError(404, `dataset manifest "${expectedSlug}" not found on main`);
      }
      candidate = { ...previous };
      if (body.audience !== undefined) candidate.audience = body.audience;
      if (body.publicSafe !== undefined) candidate.publicSafe = body.publicSafe;
    }

    const errors = validateDatasetManifest(candidate);
    if (expectedSlug && typeof candidate.name === 'string' && candidate.name !== expectedSlug) {
      errors.push(
        `manifest name "${candidate.name}" does not match requested dataset "${expectedSlug}"`,
      );
    }
    if (errors.length > 0) {
      throw new HttpError(422, `dataset preview refused: ${errors[0]}`, {
        errors,
        name: expectedSlug || candidate.name || null,
      });
    }

    const resolvedName = candidate.name;
    const resolvedPath = expectedPath || existingPath || `datasets/${resolvedName}/manifest.json`;
    const diff = diffManifests(previous, candidate);

    await this.#audit(slug, 'datasets.preview-build', actor, resolvedPath, {
      repo,
      path: resolvedPath,
      name: resolvedName,
      audienceScope: normalizeAudience(candidate).scope,
      previewOnly: true,
    });

    return {
      slug,
      repo,
      path: resolvedPath,
      name: resolvedName,
      previewOnly: true,
      merged: false,
      published: false,
      valid: true,
      errors: [],
      manifest: candidate,
      diff,
    };
  }
}
