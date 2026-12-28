/**
 * KPI v2 pure helpers — scalar extraction, delta sense, formatting.
 *
 * **dataSource aggregate contract (row[0]):**
 * Structured query returns rows; the KPI scalar is taken from the first row:
 * 1. Prefer a finite numeric field named `value`
 * 2. Else the first finite numeric field on that row (object key order)
 * Empty rows / non-numeric → null (render as "—").
 */

import type { KpiDeltaSense, KpiMetric, WeatherDemoData } from './types';

export type KpiDeltaTone = 'good' | 'bad' | 'neutral';

/**
 * Extract a single number from dataset query rows (row[0] contract).
 */
export function extractKpiScalar(
  rows: Record<string, unknown>[] | null | undefined,
): number | null {
  if (!rows || rows.length === 0) return null;
  const row = rows[0];
  if (!row || typeof row !== 'object') return null;

  const prefer = row.value;
  if (typeof prefer === 'number' && Number.isFinite(prefer)) return prefer;
  if (typeof prefer === 'string' && prefer.trim() !== '') {
    const n = Number(prefer);
    if (Number.isFinite(n)) return n;
  }

  for (const v of Object.values(row)) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * Resolve display value for a metric.
 * Priority: dataSource resolved scalar → static `value` (if key present) →
 * legacy demo payload `data.kpis[key]`.
 */
export function resolveKpiValue(
  metric: KpiMetric,
  opts: {
    /** Result of dataSource fetch when metric.dataSource is set */
    dsValue?: number | null;
    data?: WeatherDemoData | null;
  } = {},
): number | null {
  if (metric.dataSource) {
    if (opts.dsValue !== undefined) return opts.dsValue;
    // Still loading or no fetch yet — don't fall through to demo key.
    return null;
  }
  if ('value' in metric && metric.value !== undefined) {
    const v = metric.value;
    if (v === null) return null;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  if (opts.data?.kpis) {
    const raw = (opts.data.kpis as Record<string, number | null | undefined>)[metric.key];
    if (raw === null || raw === undefined) return null;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  }
  return null;
}

/**
 * Map delta + sense → semantic tone (status tokens, not brand colors).
 * Zero / non-finite → neutral.
 */
export function kpiDeltaTone(
  delta: number | undefined | null,
  sense: KpiDeltaSense | undefined,
): KpiDeltaTone {
  if (delta === undefined || delta === null || !Number.isFinite(delta)) {
    return 'neutral';
  }
  if (delta === 0) return 'neutral';
  const s = sense === 'up-bad' ? 'up-bad' : 'up-good';
  const up = delta > 0;
  if (s === 'up-good') return up ? 'good' : 'bad';
  return up ? 'bad' : 'good';
}

/** Tailwind/CSS classes for delta tone using existing status CSS vars. */
export function kpiDeltaToneClass(tone: KpiDeltaTone): string {
  if (tone === 'good') return 'text-[var(--color-status-healthy)]';
  if (tone === 'bad') return 'text-[var(--color-status-down-fg)]';
  return 'text-brand-muted';
}

export function formatKpiNumber(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  // Keep integers clean; modest precision for floats.
  if (Number.isInteger(v)) return String(v);
  const abs = Math.abs(v);
  if (abs >= 100) return v.toFixed(1);
  if (abs >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export function formatKpiDeltaPercent(delta: number): string {
  const abs = Math.abs(delta);
  const body = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
  const arrow = delta > 0 ? '▲' : delta < 0 ? '▼' : '•';
  return `${arrow} ${body}%`;
}

/**
 * Progress 0..1 for value toward target. Clamped.
 * Non-finite / non-positive target → null (hide bar).
 */
export function kpiTargetProgress(value: number | null, target: number | undefined): number | null {
  if (
    value === null ||
    target === undefined ||
    !Number.isFinite(value) ||
    !Number.isFinite(target) ||
    target <= 0
  ) {
    return null;
  }
  return Math.max(0, Math.min(1, value / target));
}

/** Whether a metric needs a dataSource fetch. */
export function metricNeedsDataSource(m: KpiMetric): boolean {
  return !!m.dataSource?.ref;
}
