// Spoke build lane built-artefact register & model-free scheduled checks
// (PRD docs/prd/spoke-build-lane-prd.md F13, N4, Section 10 Q10).
//
// Invariants:
// 1. N4: All mutable state lives in the existing Control API PostgreSQL `built_artefacts` table.
// 2. Zero LLM calls: scheduled and on-demand checks run purely deterministic machine checks
//    (dashboard v2 schema + declared dataset column checks, SSRF-safe HTTP availability checks
//    for Q10, or injected deterministic checker callbacks).
// 3. Single-card deduplication (F13): a persistent failure opens at most one card on the tenant's
//    board while `open_card_id` remains open; repeated checks update `last_checked_at` and
//    `last_check_summary` without opening duplicate cards. Recovery clears `open_card_id` and
//    `open_failure_key` so a later regression can open a fresh card.
// 4. Strict tenant isolation: every read, write, delete, and check is scoped by `tenant_slug`.

import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { parse as parseYaml } from 'yaml';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';
import { isSecretSourcePath } from './source.js';

export const ARTEFACT_REGISTERED_EVENT = 'build.artefact.registered';
export const ARTEFACT_DELETED_EVENT = 'build.artefact.deleted';
export const ARTEFACT_CHECK_PASSED_EVENT = 'build.artefact.check-passed';
export const ARTEFACT_CHECK_FAILED_EVENT = 'build.artefact.check-failed';
export const ARTEFACT_CARD_OPENED_EVENT = 'build.artefact.card-opened';

export const BUILT_ARTEFACT_TARGETS = Object.freeze([
  'dashboard',
  'site-page',
  'site',
  'kiosk-bundle',
  'app-bundle',
  'scheduled-job',
  'automation',
  'wiki',
]);

export const ARTEFACT_CHECK_STATUSES = Object.freeze(['pending', 'ok', 'failed']);

const ARTEFACT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const OWNER_RE = /^[A-Za-z0-9._:@+/ -]{1,254}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const V2_BLOCK_TYPES = new Set([
  'section',
  'text',
  'kpis',
  'chart',
  'vega',
  'table',
  'columns',
  'embed',
  'callout',
]);
const V2_VISIBILITIES = new Set(['shared', 'private', 'public']);
const CLOSED_LIST_RE = /\b(?:done|closed|archived|complete|completed)\b/i;
const PLANKA_ID_RE = /^\d{1,32}$/;

const DEFAULT_AVAILABILITY_TIMEOUT_MS = 5_000;
const MIN_AVAILABILITY_TIMEOUT_MS = 250;
const MAX_AVAILABILITY_TIMEOUT_MS = 30_000;
const MAX_ERRORS_STORED = 25;
const MAX_WARNINGS_STORED = 25;
const MAX_V2_BLOCKS = 200;
const MAX_V2_DEPTH = 4;

const EXTRA_SECRET_PATTERNS = Object.freeze([
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9\-._~+/=]{6,}/gi },
  { id: 'basic-auth', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi },
  { id: 'github-short', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{8,}\b/g },
  { id: 'axle-short', re: /\b(?:axh|axt|axr|axm)_[A-Za-z0-9_-]{6,}\b/g },
]);

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function scrubText(input, maxLen = 400) {
  let text = redactSecrets(String(input ?? '')).text;
  for (const rule of EXTRA_SECRET_PATTERNS) {
    text = text.replace(rule.re, `[redacted:${rule.id}]`);
  }
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

function looksLikeSecret(input) {
  const raw = String(input ?? '');
  if (redactSecrets(raw).total > 0) return true;
  for (const rule of EXTRA_SECRET_PATTERNS) {
    rule.re.lastIndex = 0;
    if (rule.re.test(raw)) return true;
  }
  return false;
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.includes('::ffff:')) return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith('ff')) return true;
  return false;
}

function normalizeAllowedHosts(allowedHosts) {
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return null;
  const set = new Set();
  for (const h of allowedHosts) {
    if (typeof h !== 'string') continue;
    const trimmed = h.trim().toLowerCase().replace(/\.$/, '');
    if (trimmed) set.add(trimmed);
  }
  return set.size > 0 ? set : null;
}

/**
 * Validate an availability probe URL with SSRF fail-closed rules (Q10).
 * Rejects non-http(s), credentials, private/loopback/link-local/metadata IPs & hosts,
 * and hosts outside the tenant's configured `allowedHosts` when provided.
 */
export function validateAvailabilityUrl(rawUrl, { allowedHosts = null, allowHttp = true } = {}) {
  if (typeof rawUrl !== 'string') {
    throw new HttpError(400, 'url must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || hasControlChars(trimmed) || /\s/.test(trimmed)) {
    throw new HttpError(400, 'url is invalid');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'url must be a valid http(s) URL');
  }
  const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new HttpError(400, 'url must use http or https scheme');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'url must not include embedded credentials');
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host =
    rawHost.startsWith('[') && rawHost.endsWith(']')
      ? rawHost.slice(1, -1)
      : rawHost.replace(/\.$/, '');

  if (!host) throw new HttpError(400, 'url hostname is required');

  const ipFamily = isIP(host);
  if (ipFamily === 4) {
    if (isPrivateOrReservedIpv4(host)) {
      throw new HttpError(400, 'url must not target private, loopback, or metadata IP addresses');
    }
  } else if (ipFamily === 6) {
    if (isPrivateOrReservedIpv6(host)) {
      throw new HttpError(
        400,
        'url must not target private, loopback, or link-local IPv6 addresses',
      );
    }
  } else {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.home.arpa') ||
      host === 'metadata' ||
      !host.includes('.')
    ) {
      throw new HttpError(400, 'url hostname is not permitted for availability checks');
    }
  }

  const hostSet = normalizeAllowedHosts(allowedHosts);
  if (hostSet && !hostSet.has(host)) {
    throw new HttpError(400, `url host "${host}" is outside the tenant's allowed hosts`);
  }

  return parsed.toString();
}

export function isSafeAvailabilityUrl(rawUrl, opts = {}) {
  try {
    validateAvailabilityUrl(rawUrl, opts);
    return true;
  } catch {
    return false;
  }
}

export function normalizeArtefactKey(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'artefactKey is required');
  const trimmed = value.trim();
  if (
    !trimmed ||
    !ARTEFACT_KEY_RE.test(trimmed) ||
    trimmed.includes('..') ||
    hasControlChars(trimmed) ||
    looksLikeSecret(trimmed)
  ) {
    throw new HttpError(400, 'artefactKey must be 1-160 safe identifier characters');
  }
  return trimmed;
}

export function normalizeArtefactTarget(value, { required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, 'target is required');
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, 'target must be a string');
  const norm = value.trim().toLowerCase();
  if (!BUILT_ARTEFACT_TARGETS.includes(norm)) {
    throw new HttpError(400, `target must be one of ${BUILT_ARTEFACT_TARGETS.join(', ')}`);
  }
  return norm;
}

function normalizeOwner(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'owner is required');
  const trimmed = value.trim();
  if (!trimmed || !OWNER_RE.test(trimmed) || hasControlChars(trimmed) || looksLikeSecret(trimmed)) {
    throw new HttpError(400, 'owner must be 1-254 safe characters');
  }
  return trimmed;
}

function normalizeRepo(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new HttpError(400, 'repo must be a string');
  const trimmed = value.trim();
  if (!REPO_RE.test(trimmed)) throw new HttpError(400, 'repo must be in owner/name format');
  return trimmed;
}

function normalizeRepoPath(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new HttpError(400, 'path must be a string');
  const trimmed = value.trim();
  if (
    trimmed.length > 300 ||
    hasControlChars(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('//') ||
    trimmed.split('/').some((seg) => seg === '' || seg === '.' || seg === '..') ||
    isSecretSourcePath(trimmed) ||
    looksLikeSecret(trimmed)
  ) {
    throw new HttpError(400, 'path must be a safe relative repository path');
  }
  return trimmed;
}

function normalizeCommitSha(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new HttpError(400, 'commitSha must be a string');
  const trimmed = value.trim();
  if (!COMMIT_SHA_RE.test(trimmed)) {
    throw new HttpError(400, 'commitSha must be a 7-40 character hexadecimal git SHA');
  }
  return trimmed.toLowerCase();
}

function normalizeStatusFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  const norm = String(value).trim().toLowerCase();
  if (!ARTEFACT_CHECK_STATUSES.includes(norm)) {
    throw new HttpError(400, `status must be one of ${ARTEFACT_CHECK_STATUSES.join(', ')}`);
  }
  return norm;
}

/**
 * Compute a deterministic failure signature so identical failures produce the same key
 * across scheduled runs.
 */
export function computeFailureKey(tenantSlug, artefactKey, checkKind = 'check', errors = []) {
  const normalizedErrors = (Array.isArray(errors) ? errors : [String(errors ?? '')])
    .map((e) => scrubText(e, 240))
    .filter(Boolean)
    .sort();
  const payload = JSON.stringify({
    tenantSlug: String(tenantSlug || ''),
    artefactKey: String(artefactKey || ''),
    checkKind: String(checkKind || 'check'),
    errors: normalizedErrors,
  });
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
  return `fail:${digest}`;
}

function datasetManifestOf(parsed) {
  if (!isPlainObject(parsed)) return null;
  const wrapped = isPlainObject(parsed.manifest) ? parsed.manifest : null;
  const doc =
    wrapped && (typeof wrapped.name === 'string' || Array.isArray(wrapped.columns))
      ? wrapped
      : parsed;
  if (typeof doc.name !== 'string' || !Array.isArray(doc.columns)) return null;
  return { name: doc.name, columns: doc.columns };
}

/** `datasets/<name>.json`, `datasets/<name>.yaml`, and `datasets/<name>.yml` only. */
function isDatasetManifestPath(filePath) {
  return typeof filePath === 'string' && /^datasets\/[^/]+\.(json|ya?ml)$/.test(filePath);
}

function normalizeDatasetsMap(rawDatasets) {
  const map = new Map();
  if (!rawDatasets) return map;

  const extractColumns = (val) => {
    const set = new Set();
    const list =
      val instanceof Set
        ? [...val]
        : Array.isArray(val)
          ? val
          : isPlainObject(val) && Array.isArray(val.columns)
            ? val.columns
            : isPlainObject(val) && val.columns instanceof Set
              ? [...val.columns]
              : [];
    for (const c of list) {
      if (typeof c === 'string' && IDENT_RE.test(c)) set.add(c);
      else if (isPlainObject(c) && typeof c.name === 'string' && IDENT_RE.test(c.name)) {
        set.add(c.name);
      }
    }
    return set;
  };

  if (rawDatasets instanceof Map) {
    for (const [k, v] of rawDatasets.entries()) {
      if (typeof k === 'string' && SLUG_RE.test(k)) map.set(k, extractColumns(v));
    }
    return map;
  }
  if (Array.isArray(rawDatasets)) {
    for (const entry of rawDatasets) {
      if (isPlainObject(entry) && typeof entry.name === 'string' && SLUG_RE.test(entry.name)) {
        map.set(entry.name, extractColumns(entry));
      }
    }
    return map;
  }
  if (isPlainObject(rawDatasets)) {
    for (const [k, v] of Object.entries(rawDatasets)) {
      if (SLUG_RE.test(k)) map.set(k, extractColumns(v));
    }
  }
  return map;
}

function collectDataSourceColumns(ds, blockTag, errors) {
  const cols = new Set();
  if (!isPlainObject(ds)) {
    errors.push(`${blockTag}.dataSource must be an object`);
    return { ref: null, cols };
  }
  const ref = typeof ds.ref === 'string' ? ds.ref.trim() : '';
  if (!SLUG_RE.test(ref)) {
    errors.push(`${blockTag}.dataSource.ref must be a valid dataset slug`);
    return { ref: null, cols };
  }
  const q = ds.query;
  if (!isPlainObject(q)) {
    errors.push(`${blockTag}.dataSource.query must be an object`);
    return { ref, cols };
  }
  if (!Array.isArray(q.select) || q.select.length === 0) {
    errors.push(`${blockTag}.dataSource.query.select must be a non-empty array`);
  } else {
    for (let i = 0; i < q.select.length; i += 1) {
      const item = q.select[i];
      if (!isPlainObject(item) || typeof item.col !== 'string') {
        errors.push(`${blockTag}.dataSource.query.select[${i}].col is required`);
        continue;
      }
      if (item.col !== '*') {
        if (!IDENT_RE.test(item.col)) {
          errors.push(`${blockTag}.dataSource.query.select[${i}].col "${item.col}" is invalid`);
        } else {
          cols.add(item.col);
        }
      }
    }
  }
  if (Array.isArray(q.where)) {
    for (let i = 0; i < q.where.length; i += 1) {
      const w = q.where[i];
      if (isPlainObject(w) && typeof w.col === 'string') {
        if (!IDENT_RE.test(w.col)) {
          errors.push(`${blockTag}.dataSource.query.where[${i}].col "${w.col}" is invalid`);
        } else {
          cols.add(w.col);
        }
      }
    }
  }
  if (Array.isArray(q.groupBy)) {
    for (const g of q.groupBy) {
      if (typeof g === 'string' && IDENT_RE.test(g)) cols.add(g);
    }
  }
  if (Array.isArray(q.orderBy)) {
    for (const o of q.orderBy) {
      if (isPlainObject(o) && typeof o.col === 'string' && IDENT_RE.test(o.col)) {
        cols.add(o.col);
      }
    }
  }
  return { ref, cols };
}

/**
 * Deterministic model-free check for `pulse.dashboard.v2` (and basic v1) documents
 * against declared dataset schemas (PRD F6, F13).
 */
export function validateDashboardArtefact({
  dashboard,
  datasets = null,
  requireDeclaredDatasets = false,
} = {}) {
  const errors = [];
  const warnings = [];
  const datasetMap = normalizeDatasetsMap(datasets);

  let doc = dashboard;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch (err) {
      return {
        ok: false,
        checkKind: 'dashboard',
        errors: [`invalid dashboard JSON: ${scrubText(err.message, 200)}`],
        warnings: [],
        summary: 'dashboard document is not valid JSON',
      };
    }
  }
  if (!isPlainObject(doc)) {
    return {
      ok: false,
      checkKind: 'dashboard',
      errors: ['dashboard document must be a JSON object'],
      warnings: [],
      summary: 'dashboard document must be a JSON object',
    };
  }

  if (doc.schema !== 'pulse.dashboard.v2') {
    errors.push(
      `unsupported dashboard schema "${scrubText(doc.schema, 64)}" (expected pulse.dashboard.v2)`,
    );
  }
  if (typeof doc.id !== 'string' || !SLUG_RE.test(doc.id)) {
    errors.push('dashboard id must be a valid slug');
  }
  if (typeof doc.section !== 'string' || !SLUG_RE.test(doc.section)) {
    errors.push('dashboard section must be a valid slug');
  }
  if (typeof doc.title !== 'string' || !doc.title.trim()) {
    errors.push('dashboard title is required');
  }
  if (typeof doc.visibility !== 'string' || !V2_VISIBILITIES.has(doc.visibility)) {
    errors.push('dashboard visibility must be shared, private, or public');
  }
  if (!Array.isArray(doc.blocks)) {
    errors.push('dashboard blocks must be an array');
  }

  const dataBindings = [];
  let blockCount = 0;

  const walkBlocks = (blocks, depth) => {
    if (!Array.isArray(blocks)) return;
    if (depth > MAX_V2_DEPTH) {
      errors.push(`dashboard block nesting exceeds max depth ${MAX_V2_DEPTH}`);
      return;
    }
    for (let i = 0; i < blocks.length; i += 1) {
      blockCount += 1;
      if (blockCount > MAX_V2_BLOCKS) {
        errors.push(`dashboard exceeds maximum block count (${MAX_V2_BLOCKS})`);
        return;
      }
      const block = blocks[i];
      const tag = `blocks[${i}]`;
      if (!isPlainObject(block)) {
        errors.push(`${tag} must be an object`);
        continue;
      }
      const blockId = typeof block.id === 'string' && BLOCK_ID_RE.test(block.id) ? block.id : tag;
      if (typeof block.id !== 'string' || !BLOCK_ID_RE.test(block.id)) {
        errors.push(`${tag}.id must be a valid block identifier`);
      }
      if (typeof block.type !== 'string' || !V2_BLOCK_TYPES.has(block.type)) {
        errors.push(`block "${blockId}" has unsupported type "${scrubText(block.type, 40)}"`);
        continue;
      }

      if (block.type === 'section') {
        if (!Array.isArray(block.blocks)) {
          errors.push(`section "${blockId}".blocks must be an array`);
        } else {
          walkBlocks(block.blocks, depth + 1);
        }
      } else if (block.type === 'columns') {
        // pulse.dashboard.v2 columns blocks hold child blocks in `blocks`, not `columns`.
        // `columns` is the table-block field list and is not a nested block tree.
        if (!Array.isArray(block.blocks) || block.blocks.length < 1 || block.blocks.length > 6) {
          errors.push(`columns "${blockId}".blocks must be an array of 1-6 blocks`);
        } else {
          walkBlocks(block.blocks, depth + 1);
        }
      } else if (block.type === 'kpis') {
        if (!Array.isArray(block.tiles) || block.tiles.length === 0) {
          errors.push(`kpis block "${blockId}" must have a non-empty tiles array`);
        } else {
          for (const tile of block.tiles) {
            if (isPlainObject(tile) && tile.dataSource) {
              const binding = collectDataSourceColumns(
                tile.dataSource,
                `block "${blockId}" tile "${scrubText(tile.id || '?', 40)}"`,
                errors,
              );
              dataBindings.push({ blockId, ...binding });
            }
          }
        }
      } else if (block.type === 'chart' || block.type === 'vega' || block.type === 'table') {
        if (block.dataSource) {
          const binding = collectDataSourceColumns(block.dataSource, `block "${blockId}"`, errors);
          if (isPlainObject(block.transform)) {
            if (
              isPlainObject(block.transform.filterIn) &&
              typeof block.transform.filterIn.col === 'string' &&
              IDENT_RE.test(block.transform.filterIn.col)
            ) {
              binding.cols.add(block.transform.filterIn.col);
            }
            if (
              isPlainObject(block.transform.fold) &&
              Array.isArray(block.transform.fold.columns)
            ) {
              for (const fc of block.transform.fold.columns) {
                if (typeof fc === 'string' && IDENT_RE.test(fc)) binding.cols.add(fc);
              }
            }
          }
          dataBindings.push({ blockId, ...binding });
        }
      }
    }
  };

  if (Array.isArray(doc.blocks)) walkBlocks(doc.blocks, 0);

  // Check dataset column bindings against declared datasets.
  for (const binding of dataBindings) {
    if (!binding.ref) continue;
    const declaredCols = datasetMap.get(binding.ref);
    if (!declaredCols) {
      const msg = `dataset "${binding.ref}" referenced by block "${binding.blockId}" is not declared`;
      if (requireDeclaredDatasets) errors.push(msg);
      else warnings.push(msg);
      continue;
    }
    for (const col of binding.cols) {
      if (!declaredCols.has(col)) {
        errors.push(
          `dataset "${binding.ref}" is missing column "${col}" (block "${binding.blockId}")`,
        );
      }
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    checkKind: 'dashboard',
    errors: errors.slice(0, MAX_ERRORS_STORED),
    warnings: warnings.slice(0, MAX_WARNINGS_STORED),
    summary: ok
      ? `dashboard "${doc.id}" passed schema and dataset column checks (${dataBindings.length} data source(s))`
      : scrubText(errors[0], 300),
  };
}

/**
 * Deterministic bounded HTTP availability check (Q10).
 * Fail-closed on SSRF violation, non-2xx status, timeout, or network error.
 */
export async function checkUrlAvailability(
  url,
  {
    tenantSlug = '',
    fetchFn = globalThis.fetch,
    timeoutMs = DEFAULT_AVAILABILITY_TIMEOUT_MS,
    allowedHosts = null,
    allowHttp = true,
  } = {},
) {
  let safeUrl;
  try {
    safeUrl = validateAvailabilityUrl(url, { allowedHosts, allowHttp });
  } catch (err) {
    const msg = scrubText(err.message || 'availability URL rejected', 240);
    return {
      ok: false,
      checkKind: 'http-availability',
      statusCode: null,
      latencyMs: 0,
      errors: [msg],
      warnings: [],
      summary: msg,
    };
  }

  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      checkKind: 'http-availability',
      statusCode: null,
      latencyMs: 0,
      errors: ['availability fetch client is not configured'],
      warnings: [],
      summary: 'availability fetch client is not configured',
    };
  }

  const boundedTimeout = Math.min(
    Math.max(Number(timeoutMs) || DEFAULT_AVAILABILITY_TIMEOUT_MS, MIN_AVAILABILITY_TIMEOUT_MS),
    MAX_AVAILABILITY_TIMEOUT_MS,
  );
  const started = Date.now();
  try {
    const res = await fetchFn(safeUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(boundedTimeout),
      headers: {
        'user-agent': 'axle-built-artefact-check/1',
        ...(tenantSlug ? { 'x-axle-check-tenant': tenantSlug } : {}),
      },
    });
    const latencyMs = Math.max(0, Date.now() - started);
    const statusCode = Number(res?.status) || 0;
    const ok = statusCode >= 200 && statusCode < 300;
    if (ok) {
      return {
        ok: true,
        checkKind: 'http-availability',
        statusCode,
        latencyMs,
        errors: [],
        warnings: [],
        summary: `HTTP ${statusCode} OK (${latencyMs}ms)`,
      };
    }
    const errMsg = `availability check failed with HTTP ${statusCode}`;
    return {
      ok: false,
      checkKind: 'http-availability',
      statusCode,
      latencyMs,
      errors: [errMsg],
      warnings: [],
      summary: errMsg,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - started);
    const errMsg = `availability check error: ${scrubText(err?.message || String(err), 200)}`;
    return {
      ok: false,
      checkKind: 'http-availability',
      statusCode: null,
      latencyMs,
      errors: [errMsg],
      warnings: [],
      summary: errMsg,
    };
  }
}

/**
 * A Planka id as a decimal string. A JS number past 2^53 is already rounded, and posting
 * that rounded value is what makes Planka answer 404 List not found.
 */
function exactPlankaId(raw) {
  if (typeof raw === 'string' && PLANKA_ID_RE.test(raw.trim())) return raw.trim();
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return '';
}

function asToolObject(result, tool) {
  if (isPlainObject(result)) return result;
  if (typeof result === 'string') {
    try {
      const doc = JSON.parse(result.trim());
      if (isPlainObject(doc)) return doc;
    } catch {
      // A text confirmation is not a document.
    }
  }
  throw new Error(`${tool} did not return a JSON object`);
}

/**
 * mcp-planka `planka_create_card` returns a text line `Created card (id: <id>) in list <id>.`
 * followed by a JSON clip of the card. Older callers returned `{ item: { id } }`.
 */
function cardIdFromPlankaCreate(created) {
  if (typeof created === 'string') {
    const line = /^Created card \(id: ([^)\s]+)\)/.exec(created.trim());
    if (line && line[1] !== '?') return line[1];
    const nl = created.indexOf('\n');
    if (nl >= 0) {
      try {
        const doc = JSON.parse(created.slice(nl + 1));
        const id = String(doc?.item?.id ?? doc?.id ?? doc?.cardId ?? '').trim();
        if (id && id !== '?') return id;
      } catch {
        // The trailing body was not JSON.
      }
    }
    throw new Error('planka_create_card returned no card id');
  }
  const cardId = String(created?.item?.id ?? created?.id ?? created?.cardId ?? '').trim();
  if (!cardId || cardId === '?') throw new Error('planka_create_card returned no card id');
  return cardId;
}

/**
 * Adapter over the governed gateway Planka MCP client for opening one failure card on the
 * tenant's Builds board and verifying whether a previously opened card is still open.
 * `persona` is the board-editor principal (the runner report persona). The tenant key can
 * read a board it is not a member of; Planka then answers 404 List not found on create.
 */
export function createPlankaBoardAdapter({
  client = null,
  boardName = 'Builds',
  listName = 'Backlog',
  persona = '',
} = {}) {
  if (!client || typeof client.call !== 'function') return null;
  const who = String(persona || '')
    .trim()
    .toLowerCase();

  const call = (tenantSlug, tool, args) =>
    who
      ? client.call(tenantSlug, tool, args, { persona: who })
      : client.call(tenantSlug, tool, args);

  async function findTargetListId(tenantSlug) {
    const projectsDoc = asToolObject(
      await call(tenantSlug, 'planka_list_projects', {}),
      'planka_list_projects',
    );
    const boards = [];
    if (Array.isArray(projectsDoc?.included?.boards)) {
      boards.push(...projectsDoc.included.boards);
    } else if (Array.isArray(projectsDoc?.items)) {
      for (const proj of projectsDoc.items) {
        const projectId = exactPlankaId(proj?.id);
        if (!projectId) continue;
        const lb = asToolObject(
          await call(tenantSlug, 'planka_list_boards', { projectId }),
          'planka_list_boards',
        );
        if (Array.isArray(lb?.boards)) boards.push(...lb.boards);
        else if (Array.isArray(lb?.items)) boards.push(...lb.items);
      }
    }
    const targetBoard = boards.find(
      (b) => String(b?.name || '').toLowerCase() === boardName.toLowerCase(),
    );
    const boardId = exactPlankaId(targetBoard?.id);
    if (!boardId) throw new Error(`no ${boardName} board found for tenant ${tenantSlug}`);

    const listsDoc = asToolObject(
      await call(tenantSlug, 'planka_list_lists', { boardId }),
      'planka_list_lists',
    );
    const lists = Array.isArray(listsDoc?.lists) ? listsDoc.lists : [];
    const active = lists.filter(
      (l) => String(l?.type || 'active').toLowerCase() === 'active' && exactPlankaId(l?.id),
    );
    const named =
      active.find((l) => String(l?.name || '').toLowerCase() === listName.toLowerCase()) ||
      active.slice().sort((a, b) => (Number(a?.position) || 0) - (Number(b?.position) || 0))[0];
    const listId = exactPlankaId(named?.id);
    if (!listId) {
      const seen = lists
        .map((l) => `${String(l?.name || '?')}:${String(l?.type || 'active')}`)
        .join(', ');
      throw new Error(
        `no active list on board ${boardId}${seen ? ` (saw ${seen})` : ''}; refusing to create a card`,
      );
    }
    return { boardId, listId };
  }

  return {
    async openCardFn({ tenantSlug, title, description }) {
      const { listId } = await findTargetListId(tenantSlug);
      const created = await call(tenantSlug, 'planka_create_card', {
        listId,
        name: title,
        description,
      });
      return { cardId: cardIdFromPlankaCreate(created) };
    },
    async isCardOpenFn({ tenantSlug, cardId }) {
      try {
        const doc = asToolObject(
          await call(tenantSlug, 'planka_get_card', { cardId: String(cardId) }),
          'planka_get_card',
        );
        if (!doc || doc.notFound) return false;
        const card = doc.item || doc.card || doc;
        if (!card?.id) return false;
        const list =
          (Array.isArray(doc.included?.lists)
            ? doc.included.lists.find((l) => String(l.id) === String(card.listId))
            : null) || doc.list;
        if (list?.name && CLOSED_LIST_RE.test(String(list.name))) return false;
        return true;
      } catch (err) {
        if (Number(err?.status) === 404 || /not found/i.test(String(err?.message || ''))) {
          return false;
        }
        // Fail safe against duplicate card spam on transient board read errors.
        return true;
      }
    },
  };
}

function mapRow(r) {
  if (!r) return null;
  const toIso = (v) => {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return v.toISOString();
    return String(v);
  };
  let summary = r.last_check_summary ?? r.lastCheckSummary ?? {};
  if (typeof summary === 'string') {
    try {
      summary = JSON.parse(summary);
    } catch {
      summary = { summary };
    }
  }
  if (!isPlainObject(summary)) summary = {};
  return {
    id: String(r.id),
    tenantSlug: String(r.tenant_slug ?? r.tenantSlug),
    artefactKey: String(r.artefact_key ?? r.artefactKey),
    owner: String(r.owner),
    target: String(r.target),
    repo: String(r.repo ?? ''),
    path: String(r.path ?? ''),
    commitSha: String(r.commit_sha ?? r.commitSha ?? ''),
    url: r.url ? String(r.url) : null,
    lastCheckStatus: String(r.last_check_status ?? r.lastCheckStatus ?? 'pending'),
    lastCheckSummary: summary,
    lastCheckedAt: toIso(r.last_checked_at ?? r.lastCheckedAt),
    openFailureKey: r.open_failure_key ?? r.openFailureKey ?? null,
    openCardId: r.open_card_id ?? r.openCardId ?? null,
    createdAt: toIso(r.created_at ?? r.createdAt),
    updatedAt: toIso(r.updated_at ?? r.updatedAt),
  };
}

export class MemoryBuiltArtefactStore {
  constructor() {
    this.byId = new Map();
    this.idByKey = new Map();
  }

  #key(tenantSlug, artefactKey) {
    return `${tenantSlug}\0${artefactKey}`;
  }

  async upsert(entry) {
    const composite = this.#key(entry.tenantSlug, entry.artefactKey);
    const existingId = this.idByKey.get(composite);
    if (existingId && this.byId.has(existingId)) {
      const prev = this.byId.get(existingId);
      const next = mapRow({
        ...prev,
        owner: entry.owner,
        target: entry.target,
        repo: entry.repo,
        path: entry.path,
        commitSha: entry.commitSha,
        url: entry.url,
        updatedAt: entry.nowIso,
      });
      this.byId.set(existingId, next);
      return { created: false, artefact: mapRow(next) };
    }
    const created = mapRow({
      id: entry.id,
      tenantSlug: entry.tenantSlug,
      artefactKey: entry.artefactKey,
      owner: entry.owner,
      target: entry.target,
      repo: entry.repo,
      path: entry.path,
      commitSha: entry.commitSha,
      url: entry.url,
      lastCheckStatus: 'pending',
      lastCheckSummary: {},
      lastCheckedAt: null,
      openFailureKey: null,
      openCardId: null,
      createdAt: entry.nowIso,
      updatedAt: entry.nowIso,
    });
    this.byId.set(created.id, created);
    this.idByKey.set(composite, created.id);
    return { created: true, artefact: mapRow(created) };
  }

  async get(tenantSlug, id) {
    const row = this.byId.get(String(id));
    if (!row || row.tenantSlug !== tenantSlug) return null;
    return mapRow(row);
  }

  async list(tenantSlug, { target = null, status = null, limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const out = [];
    for (const row of this.byId.values()) {
      if (row.tenantSlug !== tenantSlug) continue;
      if (target && row.target !== target) continue;
      if (status && row.lastCheckStatus !== status) continue;
      out.push(mapRow(row));
    }
    return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')).slice(0, cap);
  }

  async delete(tenantSlug, id) {
    const row = this.byId.get(String(id));
    if (!row || row.tenantSlug !== tenantSlug) return false;
    this.byId.delete(row.id);
    this.idByKey.delete(this.#key(row.tenantSlug, row.artefactKey));
    return true;
  }

  async recordCheck(
    tenantSlug,
    id,
    { lastCheckStatus, lastCheckSummary, lastCheckedAt, openFailureKey, openCardId, updatedAt },
  ) {
    const row = this.byId.get(String(id));
    if (!row || row.tenantSlug !== tenantSlug) return null;
    const next = mapRow({
      ...row,
      lastCheckStatus,
      lastCheckSummary,
      lastCheckedAt,
      openFailureKey,
      openCardId,
      updatedAt,
    });
    this.byId.set(row.id, next);
    return mapRow(next);
  }
}

export class PgBuiltArtefactStore {
  constructor(pool) {
    this.pool = pool;
  }

  async upsert(entry) {
    const { rows } = await this.pool.query(
      `INSERT INTO built_artefacts
         (id, tenant_slug, artefact_key, owner, target, repo, path, commit_sha, url,
          last_check_status, last_check_summary, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', '{}'::jsonb, $10, $10)
       ON CONFLICT (tenant_slug, artefact_key) DO UPDATE
          SET owner = EXCLUDED.owner,
              target = EXCLUDED.target,
              repo = EXCLUDED.repo,
              path = EXCLUDED.path,
              commit_sha = EXCLUDED.commit_sha,
              url = EXCLUDED.url,
              updated_at = EXCLUDED.updated_at
       RETURNING id, tenant_slug, artefact_key, owner, target, repo, path, commit_sha, url,
                 last_check_status, last_check_summary, last_checked_at,
                 open_failure_key, open_card_id, created_at, updated_at,
                 (xmax = 0) AS inserted`,
      [
        entry.id,
        entry.tenantSlug,
        entry.artefactKey,
        entry.owner,
        entry.target,
        entry.repo,
        entry.path,
        entry.commitSha,
        entry.url,
        entry.nowIso,
      ],
    );
    const row = rows[0];
    return { created: Boolean(row?.inserted), artefact: mapRow(row) };
  }

  async get(tenantSlug, id) {
    const { rows } = await this.pool.query(
      `SELECT id, tenant_slug, artefact_key, owner, target, repo, path, commit_sha, url,
              last_check_status, last_check_summary, last_checked_at,
              open_failure_key, open_card_id, created_at, updated_at
         FROM built_artefacts
        WHERE tenant_slug = $1 AND id = $2`,
      [tenantSlug, String(id)],
    );
    return mapRow(rows[0]);
  }

  async list(tenantSlug, { target = null, status = null, limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const args = [tenantSlug];
    let where = 'tenant_slug = $1';
    if (target) {
      args.push(target);
      where += ` AND target = $${args.length}`;
    }
    if (status) {
      args.push(status);
      where += ` AND last_check_status = $${args.length}`;
    }
    args.push(cap);
    const { rows } = await this.pool.query(
      `SELECT id, tenant_slug, artefact_key, owner, target, repo, path, commit_sha, url,
              last_check_status, last_check_summary, last_checked_at,
              open_failure_key, open_card_id, created_at, updated_at
         FROM built_artefacts
        WHERE ${where}
        ORDER BY updated_at DESC
        LIMIT $${args.length}`,
      args,
    );
    return rows.map(mapRow);
  }

  async delete(tenantSlug, id) {
    const res = await this.pool.query(
      'DELETE FROM built_artefacts WHERE tenant_slug = $1 AND id = $2',
      [tenantSlug, String(id)],
    );
    return (res.rowCount || 0) > 0;
  }

  async recordCheck(
    tenantSlug,
    id,
    { lastCheckStatus, lastCheckSummary, lastCheckedAt, openFailureKey, openCardId, updatedAt },
  ) {
    const { rows } = await this.pool.query(
      `UPDATE built_artefacts
          SET last_check_status = $3,
              last_check_summary = $4::jsonb,
              last_checked_at = $5,
              open_failure_key = $6,
              open_card_id = $7,
              updated_at = $8
        WHERE tenant_slug = $1 AND id = $2
       RETURNING id, tenant_slug, artefact_key, owner, target, repo, path, commit_sha, url,
                 last_check_status, last_check_summary, last_checked_at,
                 open_failure_key, open_card_id, created_at, updated_at`,
      [
        tenantSlug,
        String(id),
        lastCheckStatus,
        JSON.stringify(lastCheckSummary || {}),
        lastCheckedAt,
        openFailureKey,
        openCardId,
        updatedAt,
      ],
    );
    return mapRow(rows[0]);
  }
}

function buildFailureCardPayload({ tenantSlug, artefact, failureKey, check }) {
  const title = scrubText(`[Build Check] ${artefact.artefactKey} (${artefact.target}) failed`, 180);
  const errorLines = (Array.isArray(check.errors) ? check.errors : [])
    .slice(0, 10)
    .map((e) => `- ${scrubText(e, 240)}`);
  const lines = [
    `Scheduled model-free check failed for built artefact \`${artefact.artefactKey}\`.`,
    '',
    `- **Tenant:** ${tenantSlug}`,
    `- **Owner:** ${artefact.owner}`,
    `- **Target:** ${artefact.target}`,
    ...(artefact.repo ? [`- **Repo:** ${artefact.repo}`] : []),
    ...(artefact.path ? [`- **Path:** ${artefact.path}`] : []),
    ...(artefact.commitSha ? [`- **Commit:** ${artefact.commitSha}`] : []),
    ...(artefact.url ? [`- **URL:** ${artefact.url}`] : []),
    `- **Failure key:** \`${failureKey}\``,
    '',
    '### Errors',
    ...(errorLines.length > 0
      ? errorLines
      : [`- ${scrubText(check.summary || 'check failed', 240)}`]),
    '',
    'Fix or change requests re-enter at F3 acceptance lines.',
  ];
  return { title, description: lines.join('\n') };
}

function normalizeCheckResult(raw, defaultKind = 'custom') {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      checkKind: defaultKind,
      errors: ['checker returned an invalid result'],
      warnings: [],
      summary: 'checker returned an invalid result',
    };
  }
  const ok = raw.ok === true;
  const errors = Array.isArray(raw.errors)
    ? raw.errors
        .map((e) => scrubText(e, 240))
        .filter(Boolean)
        .slice(0, MAX_ERRORS_STORED)
    : [];
  if (!ok && errors.length === 0) {
    errors.push(scrubText(raw.summary || 'check failed', 240));
  }
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings
        .map((w) => scrubText(w, 240))
        .filter(Boolean)
        .slice(0, MAX_WARNINGS_STORED)
    : [];
  const checkKind =
    typeof raw.checkKind === 'string' && raw.checkKind.trim()
      ? scrubText(raw.checkKind, 64)
      : defaultKind;
  const summary = scrubText(
    raw.summary || (ok ? 'check passed' : errors[0] || 'check failed'),
    300,
  );
  const failureKey =
    typeof raw.failureKey === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.failureKey.trim())
      ? raw.failureKey.trim()
      : null;
  return {
    ok,
    checkKind,
    errors,
    warnings,
    summary,
    ...(failureKey ? { failureKey } : {}),
    ...(raw.statusCode !== undefined ? { statusCode: raw.statusCode } : {}),
    ...(raw.latencyMs !== undefined ? { latencyMs: raw.latencyMs } : {}),
  };
}

export class BuiltArtefactRegister {
  constructor({
    pool = null,
    store = null,
    audit = null,
    github = null,
    tenantPolicies = null,
    contentProvider = null,
    checkFn = null,
    fetchFn = globalThis.fetch,
    availabilityTimeoutMs = DEFAULT_AVAILABILITY_TIMEOUT_MS,
    allowedHostsForTenant = null,
    openCardFn = null,
    isCardOpenFn = null,
    plankaClient = null,
    plankaPersona = '',
    now = Date.now,
  } = {}) {
    this.store = store || (pool ? new PgBuiltArtefactStore(pool) : new MemoryBuiltArtefactStore());
    this.audit = audit;
    this.github = github;
    this.tenantPolicies = tenantPolicies || {};
    this.contentProvider = contentProvider;
    this.checkFn = checkFn;
    this.fetchFn = fetchFn;
    this.availabilityTimeoutMs = availabilityTimeoutMs;
    this.allowedHostsForTenant = allowedHostsForTenant;
    const plankaAdapter =
      !openCardFn && plankaClient
        ? createPlankaBoardAdapter({ client: plankaClient, persona: plankaPersona })
        : null;
    this.openCardFn = openCardFn || plankaAdapter?.openCardFn || null;
    this.isCardOpenFn = isCardOpenFn || plankaAdapter?.isCardOpenFn || null;
    this.now = now;
    this._inFlight = new Map();
  }

  async #resolveAllowedHosts(tenantSlug) {
    if (typeof this.allowedHostsForTenant === 'function') {
      return await this.allowedHostsForTenant(tenantSlug);
    }
    if (Array.isArray(this.allowedHostsForTenant)) {
      return this.allowedHostsForTenant;
    }
    return null;
  }

  async #loadDashboardFromGithub(tenantSlug, artefact) {
    if (!this.github) return null;
    const repo =
      artefact.repo ||
      (Array.isArray(this.tenantPolicies?.[tenantSlug]) &&
        this.tenantPolicies[tenantSlug][0]?.repo) ||
      '';
    if (!repo || !artefact.path) return null;

    const decodeEntry = (entry) => {
      if (!entry || Array.isArray(entry) || entry.encoding !== 'base64' || !entry.content) {
        return null;
      }
      return Buffer.from(entry.content, 'base64').toString('utf8');
    };

    const rawDoc = await this.github.contentsEntry(repo, artefact.path, 'main');
    const docText = decodeEntry(rawDoc);
    if (docText === null) return null;

    const datasets = new Map();
    try {
      const dsEntries = await this.github.contentsEntry(repo, 'datasets', 'main');
      if (Array.isArray(dsEntries)) {
        for (const item of dsEntries) {
          if (item?.type !== 'file' || !isDatasetManifestPath(item.path)) continue;
          const dsRaw = await this.github.contentsEntry(repo, item.path, 'main');
          const dsText = decodeEntry(dsRaw);
          if (!dsText) continue;
          try {
            const parsed = item.path.endsWith('.json') ? JSON.parse(dsText) : parseYaml(dsText);
            const manifest = datasetManifestOf(parsed);
            if (manifest) datasets.set(manifest.name, manifest.columns);
          } catch {
            // Ignore malformed non-manifest files in datasets/
          }
        }
      }
    } catch {
      // datasets/ directory may not exist yet
    }

    return { dashboard: docText, datasets };
  }

  async #executeMachineCheck(tenantSlug, artefact, opts = {}) {
    const activeCheckFn = opts.checkFn || this.checkFn;
    if (typeof activeCheckFn === 'function') {
      try {
        const res = await activeCheckFn(artefact, { tenantSlug, ...opts });
        return normalizeCheckResult(res, artefact.target);
      } catch (err) {
        const msg = scrubText(err?.message || String(err), 240);
        return {
          ok: false,
          checkKind: artefact.target,
          errors: [msg],
          warnings: [],
          summary: msg,
        };
      }
    }

    const allowedHosts = opts.allowedHosts ?? (await this.#resolveAllowedHosts(tenantSlug));

    if (artefact.target === 'dashboard') {
      let content = null;
      if (opts.dashboard !== undefined) {
        content = { dashboard: opts.dashboard, datasets: opts.datasets ?? null };
      } else if (typeof this.contentProvider === 'function') {
        content = await this.contentProvider(tenantSlug, artefact);
      } else if (this.github) {
        content = await this.#loadDashboardFromGithub(tenantSlug, artefact);
      }
      if (!content || content.dashboard === undefined) {
        return {
          ok: false,
          checkKind: 'dashboard',
          errors: ['dashboard content source is not available'],
          warnings: [],
          summary: 'dashboard content source is not available',
        };
      }
      const dashRes = validateDashboardArtefact({
        dashboard: content.dashboard,
        datasets: content.datasets ?? content.datasetSchemas ?? null,
        requireDeclaredDatasets: opts.requireDeclaredDatasets === true,
      });
      if (dashRes.ok && artefact.url) {
        const availRes = await checkUrlAvailability(artefact.url, {
          tenantSlug,
          fetchFn: opts.fetchFn || this.fetchFn,
          timeoutMs: opts.timeoutMs ?? this.availabilityTimeoutMs,
          allowedHosts,
        });
        if (!availRes.ok) return availRes;
      }
      return dashRes;
    }

    if (artefact.target === 'site-page' || artefact.target === 'site' || artefact.url) {
      if (!artefact.url) {
        return {
          ok: false,
          checkKind: 'http-availability',
          errors: ['availability url is required for site availability check'],
          warnings: [],
          summary: 'availability url is required for site availability check',
        };
      }
      return checkUrlAvailability(artefact.url, {
        tenantSlug,
        fetchFn: opts.fetchFn || this.fetchFn,
        timeoutMs: opts.timeoutMs ?? this.availabilityTimeoutMs,
        allowedHosts,
      });
    }

    if (typeof this.contentProvider === 'function') {
      const content = await this.contentProvider(tenantSlug, artefact);
      if (content) {
        return {
          ok: true,
          checkKind: artefact.target,
          errors: [],
          warnings: [],
          summary: `${artefact.target} content verified`,
        };
      }
    }

    return {
      ok: false,
      checkKind: artefact.target,
      errors: [`no deterministic checker configured for target "${artefact.target}"`],
      warnings: [],
      summary: `no deterministic checker configured for target "${artefact.target}"`,
    };
  }

  async #serialize(lockKey, fn) {
    const prev = this._inFlight.get(lockKey) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this._inFlight.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._inFlight.get(lockKey) === tail) {
        this._inFlight.delete(lockKey);
      }
    }
  }

  async registerBuiltArtefact(tenantSlug, input, { actor = '' } = {}) {
    if (!isPlainObject(input)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    const artefactKey = normalizeArtefactKey(input.artefactKey ?? input.artefact_key);
    const owner = normalizeOwner(input.owner);
    const target = normalizeArtefactTarget(input.target, { required: true });
    const repo = normalizeRepo(input.repo);
    const path = normalizeRepoPath(input.path);
    const commitSha = normalizeCommitSha(input.commitSha ?? input.commit_sha);
    const rawUrl = input.url;
    let url = null;
    if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '') {
      const allowedHosts = await this.#resolveAllowedHosts(tenantSlug);
      url = validateAvailabilityUrl(rawUrl, { allowedHosts });
    }

    const nowIso = new Date(this.now()).toISOString();
    const res = await this.store.upsert({
      id: randomUUID(),
      tenantSlug,
      artefactKey,
      owner,
      target,
      repo,
      path,
      commitSha,
      url,
      nowIso,
    });

    if (this.audit) {
      await this.audit.append({
        slug: tenantSlug,
        event: ARTEFACT_REGISTERED_EVENT,
        actor: actor || `tenant:${tenantSlug}`,
        subject: `artefact:${res.artefact.id}`,
        data: {
          artefactId: res.artefact.id,
          artefactKey: res.artefact.artefactKey,
          target: res.artefact.target,
          owner: res.artefact.owner,
          commitSha: res.artefact.commitSha,
          created: res.created,
        },
      });
    }
    return res;
  }

  async listBuiltArtefacts(tenantSlug, { target = null, status = null, limit = 200 } = {}) {
    const cleanTarget = normalizeArtefactTarget(target, { required: false });
    const cleanStatus = normalizeStatusFilter(status);
    return this.store.list(tenantSlug, {
      target: cleanTarget,
      status: cleanStatus,
      limit,
    });
  }

  async getBuiltArtefact(tenantSlug, id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    return this.store.get(tenantSlug, id.trim());
  }

  async deleteBuiltArtefact(tenantSlug, id, { actor = '' } = {}) {
    if (typeof id !== 'string' || !id.trim()) return false;
    const deleted = await this.store.delete(tenantSlug, id.trim());
    if (deleted && this.audit) {
      await this.audit.append({
        slug: tenantSlug,
        event: ARTEFACT_DELETED_EVENT,
        actor: actor || `tenant:${tenantSlug}`,
        subject: `artefact:${id.trim()}`,
        data: { artefactId: id.trim() },
      });
    }
    return deleted;
  }

  async runBuiltArtefactCheck(tenantSlug, id, opts = {}) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) throw new HttpError(404, 'unknown built artefact');

    return this.#serialize(`${tenantSlug}\0${cleanId}`, async () => {
      const artefact = await this.store.get(tenantSlug, cleanId);
      if (!artefact) throw new HttpError(404, 'unknown built artefact');

      const checkedAt = new Date(this.now()).toISOString();
      const check = await this.#executeMachineCheck(tenantSlug, artefact, opts);
      const actor = opts.actor || `tenant:${tenantSlug}`;

      if (check.ok) {
        const previousOpenCardId = artefact.openCardId || null;
        const recovered = Boolean(previousOpenCardId);
        const summaryRecord = {
          ok: true,
          checkKind: check.checkKind,
          summary: check.summary,
          warnings: check.warnings,
          ...(check.statusCode !== undefined ? { statusCode: check.statusCode } : {}),
          ...(check.latencyMs !== undefined ? { latencyMs: check.latencyMs } : {}),
          checkedAt,
        };
        const updated = await this.store.recordCheck(tenantSlug, artefact.id, {
          lastCheckStatus: 'ok',
          lastCheckSummary: summaryRecord,
          lastCheckedAt: checkedAt,
          openFailureKey: null,
          openCardId: null,
          updatedAt: checkedAt,
        });
        if (this.audit) {
          await this.audit.append({
            slug: tenantSlug,
            event: ARTEFACT_CHECK_PASSED_EVENT,
            actor,
            subject: `artefact:${artefact.id}`,
            data: {
              artefactId: artefact.id,
              artefactKey: artefact.artefactKey,
              target: artefact.target,
              checkKind: check.checkKind,
              recovered,
              ...(previousOpenCardId ? { previousOpenCardId } : {}),
            },
          });
        }
        return {
          artefact: updated,
          check,
          ok: true,
          recovered,
          previousOpenCardId,
          cardOpened: false,
          deduplicated: false,
          cardId: null,
          failureKey: null,
        };
      }

      // Failure path with single-card deduplication (F13).
      const failureKey =
        check.failureKey ||
        computeFailureKey(tenantSlug, artefact.artefactKey, check.checkKind, check.errors);

      const activeIsCardOpenFn = opts.isCardOpenFn || this.isCardOpenFn;
      const activeOpenCardFn = opts.openCardFn || this.openCardFn;

      let existingCardOpen = false;
      if (artefact.openCardId) {
        if (typeof activeIsCardOpenFn === 'function') {
          try {
            existingCardOpen =
              (await activeIsCardOpenFn({
                tenantSlug,
                cardId: artefact.openCardId,
                artefact,
              })) !== false;
          } catch {
            existingCardOpen = true;
          }
        } else {
          existingCardOpen = true;
        }
      }

      let openCardId = existingCardOpen ? artefact.openCardId : null;
      let cardOpened = false;
      let deduplicated = existingCardOpen;
      let cardOpenError = null;

      if (!existingCardOpen && typeof activeOpenCardFn === 'function') {
        const cardPayload = buildFailureCardPayload({
          tenantSlug,
          artefact,
          failureKey,
          check,
        });
        try {
          const opened = await activeOpenCardFn({
            tenantSlug,
            artefact,
            failureKey,
            check,
            ...cardPayload,
          });
          const resolvedId =
            typeof opened === 'string'
              ? opened.trim()
              : String(opened?.cardId ?? opened?.id ?? '').trim();
          if (resolvedId) {
            openCardId = resolvedId;
            cardOpened = true;
            deduplicated = false;
          } else {
            cardOpenError = 'board adapter returned no cardId';
          }
        } catch (err) {
          cardOpenError = scrubText(err?.message || String(err), 200);
        }
      }

      const summaryRecord = {
        ok: false,
        checkKind: check.checkKind,
        failureKey,
        summary: check.summary,
        errors: check.errors,
        warnings: check.warnings,
        ...(check.statusCode !== undefined ? { statusCode: check.statusCode } : {}),
        ...(check.latencyMs !== undefined ? { latencyMs: check.latencyMs } : {}),
        ...(cardOpenError ? { cardOpenError } : {}),
        checkedAt,
      };

      const updated = await this.store.recordCheck(tenantSlug, artefact.id, {
        lastCheckStatus: 'failed',
        lastCheckSummary: summaryRecord,
        lastCheckedAt: checkedAt,
        openFailureKey: failureKey,
        openCardId,
        updatedAt: checkedAt,
      });

      if (this.audit) {
        await this.audit.append({
          slug: tenantSlug,
          event: ARTEFACT_CHECK_FAILED_EVENT,
          actor,
          subject: `artefact:${artefact.id}`,
          data: {
            artefactId: artefact.id,
            artefactKey: artefact.artefactKey,
            target: artefact.target,
            checkKind: check.checkKind,
            failureKey,
            cardId: openCardId,
            cardOpened,
            deduplicated,
          },
        });
        if (cardOpened && openCardId) {
          await this.audit.append({
            slug: tenantSlug,
            event: ARTEFACT_CARD_OPENED_EVENT,
            actor,
            subject: `artefact:${artefact.id}`,
            data: {
              artefactId: artefact.id,
              artefactKey: artefact.artefactKey,
              failureKey,
              cardId: openCardId,
            },
          });
        }
      }

      return {
        artefact: updated,
        check,
        ok: false,
        recovered: false,
        cardOpened,
        deduplicated,
        cardId: openCardId,
        failureKey,
        ...(cardOpenError ? { cardOpenError } : {}),
      };
    });
  }

  async runScheduledArtefactChecks(tenantSlug, opts = {}) {
    const cleanTarget = normalizeArtefactTarget(opts.target, { required: false });
    const artefacts = await this.store.list(tenantSlug, {
      target: cleanTarget,
      limit: opts.limit || 200,
    });
    const checkedAt = new Date(this.now()).toISOString();
    const results = [];
    let passed = 0;
    let failed = 0;
    let recovered = 0;
    let cardsOpened = 0;
    let deduplicated = 0;

    for (const art of artefacts) {
      const res = await this.runBuiltArtefactCheck(tenantSlug, art.id, opts);
      results.push(res);
      if (res.ok) {
        passed += 1;
        if (res.recovered) recovered += 1;
      } else {
        failed += 1;
        if (res.cardOpened) cardsOpened += 1;
        if (res.deduplicated) deduplicated += 1;
      }
    }

    return {
      tenantSlug,
      checkedAt,
      checked: results.length,
      passed,
      failed,
      recovered,
      cardsOpened,
      deduplicated,
      results,
    };
  }
}

export function registerBuiltArtefact(svc, tenantSlug, input, opts) {
  return svc.registerBuiltArtefact(tenantSlug, input, opts);
}

export function listBuiltArtefacts(svc, tenantSlug, opts) {
  return svc.listBuiltArtefacts(tenantSlug, opts);
}

export function getBuiltArtefact(svc, tenantSlug, id) {
  return svc.getBuiltArtefact(tenantSlug, id);
}

export function deleteBuiltArtefact(svc, tenantSlug, id, opts) {
  return svc.deleteBuiltArtefact(tenantSlug, id, opts);
}

export function runBuiltArtefactCheck(svc, tenantSlug, id, opts) {
  return svc.runBuiltArtefactCheck(tenantSlug, id, opts);
}

export function runScheduledArtefactChecks(svc, tenantSlug, opts) {
  return svc.runScheduledArtefactChecks(tenantSlug, opts);
}
