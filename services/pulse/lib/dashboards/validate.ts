import { type ClampWarning, clampGrid, DEFAULT_COLS, findOverlaps } from './layout';
import type { DashboardSpec, Panel, PanelType } from './types';

/**
 * Dashboard schema validation (pulse.dashboard.v1).
 *
 * Returns a list of human-readable error strings (empty = valid). Used by the
 * store before any write so the agent/UI gets actionable errors and a broken
 * dashboard never persists.
 *
 * Authoring policy: vega-lite | kpi | markdown | table | html-kiosk
 * (echarts / plotly remain in the type union for a future upgrade but are not authored).
 *
 * ## Grid packing policy (A4)
 *
 * **Clamp-with-warnings** for out-of-range geometry; **allow + warn** for overlaps.
 *
 * Hard errors (block persist):
 * - missing grid object
 * - non-number grid fields (type errors — not clampable at author time)
 * - w outside 1..cols after naive checks still report type/range hard fails when
 *   values are non-numeric; numeric overflow is handled via warnings below
 *
 * Soft warnings (do **not** block persist; returned separately via
 * `validateDashboardDetailed().warnings`):
 * - x/y negative → clamp to 0
 * - x+w > cols → clamp x (or w) so panel stays in band
 * - w > cols → clamp w to cols
 * - h < 1 → clamp to 1
 * - overlapping panels after clamp (no auto-reflow; renderer paints both)
 *
 * Rationale: existing tenant dashboards must keep rendering. Rejecting overflow would drop or block legacy specs.
 * Renderer always applies `clampGrid` so paint never trusts raw overflow.
 */

const ALLOWED_PANEL_TYPES: PanelType[] = ['vega-lite', 'kpi', 'markdown', 'table', 'html-kiosk'];
/** Tenant kiosk bundles by id (+ optional pinned sha) — never freeform remote URLs. */
const KIOSK_BUNDLE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KIOSK_SHA_RE = /^[0-9a-f]{7,64}$/;
const DATASET_REF_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export type ValidationResult = {
  errors: string[];
  warnings: string[];
};

/**
 * Normalize authoring input before validate/store.
 * Missing/empty visibility defaults to **private** — never auto-public.
 */
export function normalizeDashboardInput<T extends Record<string, unknown>>(
  spec: T,
): T & { visibility: 'shared' | 'private' | 'public' } {
  const visibility =
    spec.visibility === 'shared' || spec.visibility === 'private' || spec.visibility === 'public'
      ? spec.visibility
      : 'private';
  return { ...spec, visibility };
}

/** Backward-compatible: errors only (warnings discarded for store gate). */
export function validateDashboard(spec: unknown): string[] {
  return validateDashboardDetailed(spec).errors;
}

/**
 * Full validation with layout warnings (clamp / overlap).
 * Store continues to gate on `errors` only so legacy overflow still saves.
 */
export function validateDashboardDetailed(spec: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof spec !== 'object' || spec === null) {
    return { errors: ['dashboard must be an object'], warnings };
  }
  const d = normalizeDashboardInput(
    spec as Partial<DashboardSpec> & Record<string, unknown>,
  ) as Partial<DashboardSpec> & Record<string, unknown>;

  if (d.schema !== 'pulse.dashboard.v1') {
    errors.push('schema must be "pulse.dashboard.v1"');
  }
  for (const f of ['id', 'section', 'title', 'visibility'] as const) {
    if (!d[f] || typeof d[f] !== 'string') errors.push(`${f} is required`);
  }
  if (typeof d.id === 'string' && !SLUG_RE.test(d.id)) {
    errors.push('id must be a slug (lowercase letters, digits, hyphens)');
  }
  if (typeof d.section === 'string' && !SLUG_RE.test(d.section)) {
    errors.push('section must be a slug (lowercase letters, digits, hyphens)');
  }
  if (d.visibility !== 'shared' && d.visibility !== 'private' && d.visibility !== 'public') {
    errors.push('visibility must be "shared", "private", or "public"');
  }
  if (d.visibility === 'private' && !(d as { owner?: string }).owner) {
    errors.push('private dashboards require an owner');
  }
  // Public dashboards are token-gated; owner is not used for access control.
  if (d.visibility === 'public') {
    const token = (d as { shareToken?: unknown }).shareToken;
    if (typeof token !== 'string' || !token) {
      errors.push('public dashboards require a shareToken');
    } else if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) {
      errors.push('shareToken must be 20–64 characters of A–Z, a–z, 0–9, _, -');
    }
  }

  const cols =
    d.layout && typeof d.layout === 'object' && typeof d.layout.cols === 'number'
      ? d.layout.cols
      : DEFAULT_COLS;
  if (!d.layout || typeof d.layout.cols !== 'number') {
    errors.push('layout.cols is required (number)');
  } else if (!Number.isFinite(d.layout.cols) || d.layout.cols < 1) {
    errors.push('layout.cols must be a positive number');
  }

  if (!Array.isArray(d.panels)) {
    errors.push('panels must be an array');
    return { errors, warnings };
  }

  const ids = new Set<string>();
  const clampedForOverlap: { id: string; grid: { x: number; y: number; w: number; h: number } }[] =
    [];

  d.panels.forEach((panel, i) => {
    const result = validatePanel(panel, i, cols, ids);
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    if (result.clamped) {
      clampedForOverlap.push(result.clamped);
    }
  });

  // Overlap policy: warn only (renderer still paints both; no reject).
  const overlaps = findOverlaps(clampedForOverlap);
  for (const { a, b } of overlaps) {
    warnings.push(`panels "${a}" and "${b}" overlap after clamp (allowed; no auto-reflow)`);
  }

  return { errors, warnings };
}

function formatClampWarnings(tag: string, list: ClampWarning[]): string[] {
  return list.map((w) => `${tag}: ${w.message}`);
}

function validatePanel(
  panel: unknown,
  i: number,
  cols: number,
  ids: Set<string>,
): {
  errors: string[];
  warnings: string[];
  clamped?: { id: string; grid: { x: number; y: number; w: number; h: number } };
} {
  const errs: string[] = [];
  const warns: string[] = [];
  const tag = `panel[${i}]`;
  if (typeof panel !== 'object' || panel === null) {
    return { errors: [`${tag} must be an object`], warnings: warns };
  }
  const p = panel as Partial<Panel> & Record<string, unknown>;

  if (!p.id || typeof p.id !== 'string') {
    errs.push(`${tag}.id is required`);
  } else if (ids.has(p.id)) {
    errs.push(`${tag}.id "${p.id}" is duplicated`);
  } else {
    ids.add(p.id);
  }

  if (!p.type || !ALLOWED_PANEL_TYPES.includes(p.type as PanelType)) {
    errs.push(`${tag}.type must be one of ${ALLOWED_PANEL_TYPES.join(', ')} (got "${p.type}")`);
  }

  if ('description' in p && p.description !== undefined && typeof p.description !== 'string') {
    errs.push(`${tag}.description must be a string when set`);
  }

  const g = p.grid as { x?: number; y?: number; w?: number; h?: number } | undefined;
  let clamped: { id: string; grid: { x: number; y: number; w: number; h: number } } | undefined;

  if (!g || typeof g !== 'object') {
    errs.push(`${tag}.grid is required`);
  } else {
    // Hard type errors for non-numbers (authoring bug).
    for (const k of ['x', 'y', 'w', 'h'] as const) {
      if (typeof g[k] !== 'number' || !Number.isFinite(g[k])) {
        errs.push(`${tag}.grid.${k} must be a number`);
      }
    }

    // Numeric geometry: clamp-with-warnings (does not block persist).
    // Still require w in 1..cols as a hard range when fully numeric so
    // obviously broken authoring fails closed — BUT brief says clamp so
    // existing boards don't explode. Policy: only hard-fail missing/NaN;
    // out-of-range numeric → warning + clamp.
    if (
      typeof g.x === 'number' &&
      typeof g.y === 'number' &&
      typeof g.w === 'number' &&
      typeof g.h === 'number' &&
      Number.isFinite(g.x) &&
      Number.isFinite(g.y) &&
      Number.isFinite(g.w) &&
      Number.isFinite(g.h)
    ) {
      const { grid: cg, warnings: cw } = clampGrid(g, cols);
      warns.push(...formatClampWarnings(tag, cw));
      if (typeof p.id === 'string') {
        clamped = { id: p.id, grid: cg };
      }
    }
  }

  // type-specific
  if (p.type === 'vega-lite') {
    if (!p.spec || typeof p.spec !== 'object') {
      errs.push(`${tag}.spec is required for vega-lite`);
    } else {
      // data must NOT be hardcoded — it is injected from dataKey/dataSource
      const spec = p.spec as Record<string, unknown>;
      const data = spec.data as { values?: unknown } | undefined;
      if (data && 'values' in (data as object)) {
        errs.push(`${tag}.spec.data.values must not be hardcoded — bind via dataKey/dataSource`);
      }
    }
  }
  if (p.type === 'kpi') {
    const metrics = (p as { metrics?: unknown }).metrics;
    if (!Array.isArray(metrics)) {
      errs.push(`${tag}.metrics must be an array for kpi`);
    } else {
      metrics.forEach((m, j) => {
        const mt = `${tag}.metrics[${j}]`;
        if (!m || typeof m !== 'object') {
          errs.push(`${mt} must be an object`);
          return;
        }
        const metric = m as Record<string, unknown>;
        if (typeof metric.key !== 'string' || !metric.key) {
          errs.push(`${mt}.key is required`);
        }
        if (typeof metric.label !== 'string' || !metric.label) {
          errs.push(`${mt}.label is required`);
        }
        // v2 value is optional; if supplied it must be a finite scalar/null.
        if (
          'value' in metric &&
          metric.value !== null &&
          (typeof metric.value !== 'number' || !Number.isFinite(metric.value))
        ) {
          errs.push(`${mt}.value must be a finite number or null`);
        }
        if (
          'delta' in metric &&
          (typeof metric.delta !== 'number' || !Number.isFinite(metric.delta))
        ) {
          errs.push(`${mt}.delta must be a finite number`);
        }
        if ('sense' in metric && metric.sense !== 'up-good' && metric.sense !== 'up-bad') {
          errs.push(`${mt}.sense must be "up-good" or "up-bad"`);
        }
        if (
          'target' in metric &&
          (typeof metric.target !== 'number' || !Number.isFinite(metric.target))
        ) {
          errs.push(`${mt}.target must be a finite number`);
        }
        if ('sparkline' in metric) {
          if (
            !Array.isArray(metric.sparkline) ||
            metric.sparkline.some((n) => typeof n !== 'number' || !Number.isFinite(n))
          ) {
            errs.push(`${mt}.sparkline must be an array of finite numbers`);
          }
        }
        if ('dataSource' in metric) {
          const ds = metric.dataSource;
          if (!ds || typeof ds !== 'object') {
            errs.push(`${mt}.dataSource must be an object`);
          } else {
            const ref = (ds as Record<string, unknown>).ref;
            const query = (ds as Record<string, unknown>).query;
            if (typeof ref !== 'string' || !ref) errs.push(`${mt}.dataSource.ref is required`);
            if (!query || typeof query !== 'object' || Array.isArray(query)) {
              errs.push(`${mt}.dataSource.query must be a structured object`);
            }
          }
        }
      });
    }
  }
  if (p.type === 'markdown') {
    if (typeof (p as { content?: unknown }).content !== 'string') {
      errs.push(`${tag}.content must be a string for markdown`);
    }
  }
  if (p.type === 'table') {
    const tcols = (p as { columns?: unknown }).columns;
    if (!Array.isArray(tcols) || tcols.length === 0) {
      errs.push(`${tag}.columns must be a non-empty array for table`);
    } else {
      tcols.forEach((c, j) => {
        if (!c || typeof c !== 'object') {
          errs.push(`${tag}.columns[${j}] must be an object`);
          return;
        }
        const col = c as { field?: unknown; label?: unknown };
        if (typeof col.field !== 'string' || !col.field) {
          errs.push(`${tag}.columns[${j}].field is required`);
        }
        if (typeof col.label !== 'string' || !col.label) {
          errs.push(`${tag}.columns[${j}].label is required`);
        }
      });
    }
    const ds = (p as { dataSource?: unknown }).dataSource;
    if (!ds || typeof ds !== 'object') {
      errs.push(`${tag}.dataSource is required for table`);
    } else {
      const ref = (ds as { ref?: unknown }).ref;
      if (typeof ref !== 'string' || !ref) {
        errs.push(`${tag}.dataSource.ref is required`);
      }
    }
  }
  if (p.type === 'html-kiosk') {
    const bundleId = (p as { bundleId?: unknown }).bundleId;
    if (typeof bundleId !== 'string' || !KIOSK_BUNDLE_RE.test(bundleId)) {
      errs.push(`${tag}.bundleId must be a slug (lowercase letters, digits, hyphens)`);
    }
    if ('bundleSha' in p && p.bundleSha !== undefined) {
      const sha = (p as { bundleSha?: unknown }).bundleSha;
      if (typeof sha !== 'string' || !KIOSK_SHA_RE.test(sha)) {
        errs.push(`${tag}.bundleSha must be a 7-64 char lowercase hex revision`);
      }
    }
    const datasets = (p as { datasets?: unknown }).datasets;
    if (!Array.isArray(datasets) || datasets.length === 0) {
      errs.push(`${tag}.datasets must be a non-empty string array`);
    } else {
      datasets.forEach((name, j) => {
        if (typeof name !== 'string' || !DATASET_REF_RE.test(name)) {
          errs.push(`${tag}.datasets[${j}] must be a dataset slug (got ${JSON.stringify(name)})`);
        }
      });
    }
    if (
      'refreshMs' in p &&
      (typeof (p as { refreshMs?: unknown }).refreshMs !== 'number' ||
        !Number.isFinite((p as { refreshMs: number }).refreshMs) ||
        (p as { refreshMs: number }).refreshMs < 5_000 ||
        (p as { refreshMs: number }).refreshMs > 600_000)
    ) {
      errs.push(`${tag}.refreshMs must be a number between 5000 and 600000`);
    }
    // Reject any attempt to pass remote HTML/script URLs through the panel.
    for (const banned of ['html', 'src', 'srcdoc', 'scriptUrl', 'cdn'] as const) {
      if (banned in p) {
        errs.push(`${tag}.${banned} is not allowed — use a published bundleId (+ bundleSha) only`);
      }
    }
  }

  return { errors: errs, warnings: warns, clamped };
}
