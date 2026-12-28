// Tenant auto-merge for routine project paths (spoke project workflow, plan C61; PRD C5, O4/O6; ADR-006 (4)).
//
// The spoke-wiki auto-merge (docs/runbooks/spoke-wiki.md: a tenant reviewer's `approve` on a tenant
// runner PR whose files are all under wiki/** merges after CI) is generalised, not forked: the
// tenant routine paths are the project paths below, `REVIEW_TENANT_AUTO_MERGE` defaults its `paths`
// to them, and the merge itself stays `Reviews.autoMerge` (head sha pinned, checks green, audited).
// Anything outside these paths, or a mix, is never merged by the Control API: the approval is
// downgraded to a comment that says so and a human merges (`~/bin/axle-merge`).
import { matchesAny } from './globs.js';

/** Routine project paths of a tenant content repository: read-only content, never configuration or code. */
export const TENANT_ROUTINE_PATHS = Object.freeze([
  'wiki/**',
  'datasets/**',
  'dashboards/**',
  'content/**',
]);
export const MERGE_METHODS = Object.freeze(['squash', 'merge', 'rebase']);
export const DASHBOARD_V2_SCHEMA = 'pulse.dashboard.v2';
export const DASHBOARD_V1_SCHEMA = 'pulse.dashboard.v1';

const KIOSK_PATH_RE = /^(?:\.\/)*kiosk(?:\/|$)/i;
const DASHBOARD_PATH_RE = /^(?:\.\/)*dashboards\//i;
const DASHBOARD_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DASHBOARD_BLOCK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DASHBOARD_SELECT_COL_RE = /^([A-Za-z_][A-Za-z0-9_]*|\*)$/;
const DASHBOARD_MAX_BLOCKS = 200;
const DASHBOARD_MAX_DEPTH = 16;

const V2_TOP_LEVEL_KEYS = new Set([
  'schema',
  'id',
  'section',
  'title',
  'visibility',
  'owner',
  'shareToken',
  'publicMeta',
  'createdAt',
  'updatedAt',
  'eyebrow',
  'summary',
  'asOf',
  'theme',
  'blocks',
  'footer',
  'migratedFrom',
]);

const V2_BLOCK_ALLOWED_KEYS = {
  section: new Set(['id', 'type', 'title', 'subtitle', 'note', 'blocks']),
  text: new Set(['id', 'type', 'title', 'subtitle', 'note', 'markdown', 'tone']),
  kpis: new Set(['id', 'type', 'title', 'subtitle', 'note', 'tiles']),
  chart: new Set([
    'id',
    'type',
    'title',
    'subtitle',
    'note',
    'chart',
    'dataSource',
    'transform',
    'height',
  ]),
  vega: new Set(['id', 'type', 'title', 'subtitle', 'note', 'spec', 'dataSource']),
  table: new Set([
    'id',
    'type',
    'title',
    'subtitle',
    'note',
    'columns',
    'dataSource',
    'emptyMessage',
  ]),
  columns: new Set(['id', 'type', 'title', 'subtitle', 'note', 'ratio', 'blocks']),
  callout: new Set(['id', 'type', 'title', 'subtitle', 'note', 'tone', 'markdown']),
};

const CALLOUT_TONES = new Set(['info', 'good', 'warning', 'critical']);
const ENTRY_AUTOMERGE_KEYS = new Set(['enabled', 'paths', 'method', 'waitSeconds']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** True when `path` is under `kiosk/**` (executable bundle surface; never auto-merged, PL F10 / Q4b). */
export function isKioskPath(path) {
  return typeof path === 'string' && KIOSK_PATH_RE.test(path.trim());
}

/** True when `path` is under `dashboards/**` (subject to v2 non-embed validation, PL 7 / Q4a). */
export function isDashboardPath(path) {
  return typeof path === 'string' && DASHBOARD_PATH_RE.test(path.trim());
}

/**
 * REVIEW_TENANT_AUTO_MERGE: `off` / empty disables (null); else JSON `{ paths?, method?, waitSeconds? }`.
 * `paths` defaults to the routine project paths (or the caller's `paths`, the configured routine list);
 * the spoke-wiki shape `{"paths":["wiki/**"],...}` still parses and then merges wiki pages only.
 */
export function parseTenantAutoMerge(raw, { paths = TENANT_ROUTINE_PATHS } = {}) {
  if (raw == null) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text || text === 'off') return null;
    try {
      obj = JSON.parse(text);
    } catch {
      throw new Error('REVIEW_TENANT_AUTO_MERGE must be a JSON object or off');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('REVIEW_TENANT_AUTO_MERGE must be a JSON object or off');
  const list =
    obj.paths === undefined
      ? [...paths]
      : Array.isArray(obj.paths)
        ? obj.paths
            .map(String)
            .map((p) => p.trim())
            .filter(Boolean)
        : [];
  if (!list.length) throw new Error('REVIEW_TENANT_AUTO_MERGE needs at least one path glob');
  const method = MERGE_METHODS.includes(obj.method) ? obj.method : 'squash';
  const waitSeconds = Math.min(Math.max(Number(obj.waitSeconds) || 600, 0), 3600);
  return { paths: list, method, waitSeconds };
}

/**
 * Per-tenant `autoMerge` entry in `RUNNER_TENANT_REPOS` (lane Q13):
 * - `undefined`: not set (caller falls back to fleet-wide `REVIEW_TENANT_AUTO_MERGE`);
 * - `"off"` or `{ enabled: false }`: explicitly disabled for this tenant repo (`null`);
 * - `string[]` (non-empty): path globs; inherits `method` / `waitSeconds` from the fleet-wide policy;
 * - `{ enabled?: true, paths: string[], method?, waitSeconds? }`: explicit per-tenant policy.
 */
export function parseTenantEntryAutoMerge(raw, { where = 'autoMerge' } = {}) {
  if (raw === undefined) return undefined;
  if (raw === 'off') return null;
  if (Array.isArray(raw)) {
    const paths = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error(`${where}: autoMerge path globs must be non-empty strings`);
      }
      paths.push(item.trim());
    }
    if (!paths.length) throw new Error(`${where}: autoMerge needs at least one path glob`);
    return { paths };
  }
  if (!isPlainObject(raw)) {
    throw new Error(
      `${where}: autoMerge must be "off", a non-empty list of path globs, or { paths, method?, waitSeconds? }`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ENTRY_AUTOMERGE_KEYS.has(key)) {
      throw new Error(`${where}: autoMerge has unknown property "${key}"`);
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new Error(`${where}: autoMerge.enabled must be true or false`);
  }
  if (raw.enabled === false) return null;
  if (!Array.isArray(raw.paths)) {
    throw new Error(`${where}: autoMerge needs at least one path glob`);
  }
  const paths = [];
  for (const item of raw.paths) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`${where}: autoMerge path globs must be non-empty strings`);
    }
    paths.push(item.trim());
  }
  if (!paths.length) throw new Error(`${where}: autoMerge needs at least one path glob`);
  const out = { paths };
  if (raw.method !== undefined) {
    if (typeof raw.method !== 'string' || !MERGE_METHODS.includes(raw.method)) {
      throw new Error(`${where}: autoMerge.method must be one of ${MERGE_METHODS.join(', ')}`);
    }
    out.method = raw.method;
  }
  if (raw.waitSeconds !== undefined) {
    if (
      typeof raw.waitSeconds !== 'number' ||
      !Number.isInteger(raw.waitSeconds) ||
      raw.waitSeconds < 0 ||
      raw.waitSeconds > 3600
    ) {
      throw new Error(`${where}: autoMerge.waitSeconds must be an integer from 0 to 3600`);
    }
    out.waitSeconds = raw.waitSeconds;
  }
  return out;
}

/**
 * Resolve the effective tenant auto-merge policy for `(slug, repo)` (lane Q13).
 * When `overrides` has an entry for `"slug repo"`, it takes precedence over `fallback`:
 * `null` disables auto-merge for that repo; an object/array overrides `paths` (and any set
 * `method` / `waitSeconds`, inheriting unset values from `fallback` or `squash` / `600`).
 * When absent, returns `fallback` unchanged.
 */
export function resolveTenantAutoMerge({ slug, repo, overrides = null, fallback = null } = {}) {
  const key = slug && repo ? `${slug} ${repo}` : '';
  const hasOverride =
    Boolean(key) &&
    (overrides instanceof Map
      ? overrides.has(key)
      : isPlainObject(overrides) && Object.hasOwn(overrides, key));
  if (!hasOverride) return fallback || null;
  const raw = overrides instanceof Map ? overrides.get(key) : overrides[key];
  if (raw == null) return null;
  const parsed =
    typeof raw === 'string' || Array.isArray(raw) ? parseTenantEntryAutoMerge(raw) : raw;
  if (parsed == null) return null;
  if (!Array.isArray(parsed.paths) || !parsed.paths.length) return null;
  const method = MERGE_METHODS.includes(parsed.method)
    ? parsed.method
    : MERGE_METHODS.includes(fallback?.method)
      ? fallback.method
      : 'squash';
  const waitSeconds =
    parsed.waitSeconds !== undefined
      ? Math.min(Math.max(Number(parsed.waitSeconds) || 0, 0), 3600)
      : fallback?.waitSeconds !== undefined
        ? fallback.waitSeconds
        : 600;
  return {
    paths: [...parsed.paths],
    method,
    waitSeconds,
  };
}

function findDisallowedDashboardFeature(value, depth = 0, state = { nodes: 0 }) {
  if (depth > DASHBOARD_MAX_DEPTH || state.nodes > 2000) return 'exceeded maximum nesting depth';
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findDisallowedDashboardFeature(item, depth + 1, state);
      if (hit) return hit;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  state.nodes += 1;
  if (value.type === 'embed') return 'contains an embed block';
  if (value.type === 'html-kiosk') return 'contains an html-kiosk panel';
  if (Object.hasOwn(value, 'embed') && value.embed != null) return 'contains an embed block';
  for (const key of ['blocks', 'panels', 'widgets', 'sections', 'items', 'children']) {
    if (value[key] !== undefined) {
      const hit = findDisallowedDashboardFeature(value[key], depth + 1, state);
      if (hit) return hit;
    }
  }
  return null;
}

function isValidDashboardDataSource(ds) {
  if (!isPlainObject(ds)) return false;
  if (typeof ds.ref !== 'string' || !DASHBOARD_SLUG_RE.test(ds.ref)) return false;
  if (!isPlainObject(ds.query)) return false;
  if (!Array.isArray(ds.query.select) || ds.query.select.length < 1) return false;
  for (const s of ds.query.select) {
    if (!isPlainObject(s)) return false;
    if (typeof s.col !== 'string' || !DASHBOARD_SELECT_COL_RE.test(s.col)) return false;
  }
  return true;
}

function validateV2Blocks(blocks, path, depth, state) {
  if (depth > DASHBOARD_MAX_DEPTH) {
    return `dashboard ${path} exceeded maximum block nesting depth`;
  }
  if (!Array.isArray(blocks)) return `dashboard ${path} blocks must be an array`;
  for (const b of blocks) {
    state.count += 1;
    if (state.count > DASHBOARD_MAX_BLOCKS) {
      return `dashboard ${path} exceeds ${DASHBOARD_MAX_BLOCKS} blocks`;
    }
    if (!isPlainObject(b)) return `dashboard ${path} contains a non-object block`;
    if (typeof b.id !== 'string' || !DASHBOARD_BLOCK_ID_RE.test(b.id)) {
      return `dashboard ${path} has a block with an invalid id`;
    }
    if (b.type === 'embed') {
      return `dashboard ${path} contains an embed block and requires human merge`;
    }
    if (b.type === 'html-kiosk') {
      return `dashboard ${path} contains an html-kiosk panel and requires human merge`;
    }
    const allowed = typeof b.type === 'string' ? V2_BLOCK_ALLOWED_KEYS[b.type] : null;
    if (!allowed) {
      return `dashboard ${path} has unsupported block type "${String(b.type)}"`;
    }
    for (const key of Object.keys(b)) {
      if (!allowed.has(key)) {
        return `dashboard ${path} block "${b.id}" has disallowed property "${key}"`;
      }
    }
    switch (b.type) {
      case 'section': {
        if (typeof b.title !== 'string') {
          return `dashboard ${path} section "${b.id}" requires a title`;
        }
        if (!Array.isArray(b.blocks) || b.blocks.length > 100) {
          return `dashboard ${path} section "${b.id}" requires a blocks array`;
        }
        const err = validateV2Blocks(b.blocks, path, depth + 1, state);
        if (err) return err;
        break;
      }
      case 'columns': {
        if (!Array.isArray(b.blocks) || b.blocks.length < 1 || b.blocks.length > 6) {
          return `dashboard ${path} columns "${b.id}" requires 1-6 child blocks`;
        }
        const err = validateV2Blocks(b.blocks, path, depth + 1, state);
        if (err) return err;
        break;
      }
      case 'text':
        if (typeof b.markdown !== 'string') {
          return `dashboard ${path} text "${b.id}" requires markdown`;
        }
        break;
      case 'callout':
        if (typeof b.markdown !== 'string' || !CALLOUT_TONES.has(b.tone)) {
          return `dashboard ${path} callout "${b.id}" requires valid tone and markdown`;
        }
        break;
      case 'kpis':
        if (!Array.isArray(b.tiles) || b.tiles.length < 1 || b.tiles.length > 12) {
          return `dashboard ${path} kpis "${b.id}" requires 1-12 tiles`;
        }
        for (const tile of b.tiles) {
          if (
            !isPlainObject(tile) ||
            typeof tile.id !== 'string' ||
            !tile.id ||
            typeof tile.label !== 'string' ||
            !tile.label
          ) {
            return `dashboard ${path} kpis "${b.id}" has an invalid tile`;
          }
          if (tile.dataSource !== undefined && !isValidDashboardDataSource(tile.dataSource)) {
            return `dashboard ${path} kpis "${b.id}" tile "${tile.id}" has an invalid dataSource`;
          }
        }
        break;
      case 'chart':
        if (!isPlainObject(b.chart) || typeof b.chart.kind !== 'string') {
          return `dashboard ${path} chart "${b.id}" requires a chart definition`;
        }
        if (!isValidDashboardDataSource(b.dataSource)) {
          return `dashboard ${path} chart "${b.id}" requires a valid dataSource`;
        }
        break;
      case 'vega':
        if (!isPlainObject(b.spec) || Object.hasOwn(b.spec, 'data')) {
          return `dashboard ${path} vega "${b.id}" requires a data-free Vega-Lite spec`;
        }
        if (!isValidDashboardDataSource(b.dataSource)) {
          return `dashboard ${path} vega "${b.id}" requires a valid dataSource`;
        }
        break;
      case 'table':
        if (!Array.isArray(b.columns) || b.columns.length < 1 || b.columns.length > 24) {
          return `dashboard ${path} table "${b.id}" requires 1-24 columns`;
        }
        if (!isValidDashboardDataSource(b.dataSource)) {
          return `dashboard ${path} table "${b.id}" requires a valid dataSource`;
        }
        break;
    }
  }
  return null;
}

/**
 * Lane L206 (PL 7, Q4a): validate a touched dashboard document for auto-merge.
 * Auto-merge is allowed ONLY when the document is a valid `pulse.dashboard.v2` document
 * (schemas/pulse-dashboard.v2.json) with NO `embed` block, NO `html-kiosk` panel, and not
 * `visibility: "public"`. Any v1 document, embed block, html-kiosk panel, malformed JSON,
 * or schema violation fails closed with `{ ok: false, reason }`.
 */
export function validateDashboardForAutoMerge(raw, path = 'dashboard') {
  let doc;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ok: false, reason: `dashboard ${path} is empty` };
    try {
      doc = JSON.parse(raw);
    } catch {
      return { ok: false, reason: `dashboard ${path} is malformed JSON` };
    }
  } else if (isPlainObject(raw)) {
    doc = raw;
  } else {
    return { ok: false, reason: `dashboard ${path} must be a JSON object` };
  }
  if (!isPlainObject(doc)) {
    return { ok: false, reason: `dashboard ${path} must be a JSON object` };
  }
  const disallowed = findDisallowedDashboardFeature(doc);
  if (disallowed) {
    return { ok: false, reason: `dashboard ${path} ${disallowed} and requires human merge` };
  }
  if (doc.schema === DASHBOARD_V1_SCHEMA) {
    return {
      ok: false,
      reason: `v1 dashboard ${path} requires human merge (only ${DASHBOARD_V2_SCHEMA} without embed may auto-merge)`,
    };
  }
  if (doc.schema !== DASHBOARD_V2_SCHEMA) {
    return {
      ok: false,
      reason: `dashboard ${path} must declare schema "${DASHBOARD_V2_SCHEMA}"`,
    };
  }
  for (const key of Object.keys(doc)) {
    if (!V2_TOP_LEVEL_KEYS.has(key)) {
      return { ok: false, reason: `dashboard ${path} has unknown top-level property "${key}"` };
    }
  }
  if (typeof doc.id !== 'string' || !DASHBOARD_SLUG_RE.test(doc.id)) {
    return { ok: false, reason: `dashboard ${path} requires a valid slug id` };
  }
  if (typeof doc.section !== 'string' || !DASHBOARD_SLUG_RE.test(doc.section)) {
    return { ok: false, reason: `dashboard ${path} requires a valid slug section` };
  }
  if (typeof doc.title !== 'string' || doc.title.length < 1 || doc.title.length > 200) {
    return { ok: false, reason: `dashboard ${path} requires a title (1-200 chars)` };
  }
  if (doc.visibility === 'public') {
    return { ok: false, reason: `public dashboard ${path} requires human merge` };
  }
  if (doc.visibility !== 'shared' && doc.visibility !== 'private') {
    return { ok: false, reason: `dashboard ${path} requires visibility shared or private` };
  }
  if (
    !Array.isArray(doc.blocks) ||
    doc.blocks.length < 1 ||
    doc.blocks.length > DASHBOARD_MAX_BLOCKS
  ) {
    return { ok: false, reason: `dashboard ${path} requires 1-${DASHBOARD_MAX_BLOCKS} blocks` };
  }
  const blockErr = validateV2Blocks(doc.blocks, path, 0, { count: 0 });
  if (blockErr) return { ok: false, reason: blockErr };
  return { ok: true };
}

/** Split a PR's changed files into routine and other; `allRoutine` is false for an empty or unknown list. */
export function classifyTenantFiles(files, routinePaths = TENANT_ROUTINE_PATHS) {
  const list = Array.isArray(files) ? files : [];
  const routine = [];
  const other = [];
  for (const f of list) (!isKioskPath(f) && matchesAny(f, routinePaths) ? routine : other).push(f);
  return { routine, other, allRoutine: list.length > 0 && other.length === 0 };
}

/**
 * What a tenant reviewer's verdict does (O4/O6): an `approve` on a routine PR counts and merges when the
 * auto-merge policy covers every changed file; an `approve` on anything else is downgraded to a comment
 * naming the offending paths, so a human merges; other verdicts pass through. `routine` (the flag recorded
 * at request time) overrides the file classification when given, so a flaky file lookup never demotes
 * (except for `kiosk/**`, which is never routine or auto-merged).
 */
export function tenantDecision({
  verdict,
  files,
  routinePaths = TENANT_ROUTINE_PATHS,
  policy = null,
  routine,
}) {
  const cls = classifyTenantFiles(files, routinePaths);
  const hasKiosk = Array.isArray(files) && files.some((f) => isKioskPath(f));
  const isRoutine = hasKiosk ? false : typeof routine === 'boolean' ? routine : cls.allRoutine;
  if (verdict !== 'approve') return { verdict, merge: false, downgraded: false, findings: [] };
  if (!isRoutine) {
    const named =
      cls.other.slice(0, 10).join(', ') ||
      (Array.isArray(files) && files.length ? '' : '(changed files unavailable)');
    return {
      verdict: 'comment',
      merge: false,
      downgraded: true,
      findings: [
        `Approval downgraded to comment: the change touches paths outside the tenant routine paths (${routinePaths.join(', ')})${named ? `: ${named}` : ''}. A human merges this PR (ADR-006 (4)).`,
      ],
    };
  }
  const merge =
    Boolean(policy) &&
    Array.isArray(files) &&
    files.length > 0 &&
    !hasKiosk &&
    files.every((f) => matchesAny(f, policy.paths));
  return { verdict: 'approve', merge, downgraded: false, findings: [] };
}
