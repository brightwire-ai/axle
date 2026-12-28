import type { ValueFormat } from './types';

/**
 * Number and date formatting for the document renderer. Compact figures for
 * tiles (1,284 / 12.9K / $4.2M), tabular precision for tables and axes.
 */

const EM_DASH = '—';

export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function formatCompact(
  n: number,
  opts: { prefix?: string; digits?: number; from?: number } = {},
): string {
  const prefix = opts.prefix ?? '';
  const sign = n < 0 ? '−' : '';
  const abs = Math.abs(n);
  const digits = opts.digits ?? 1;
  const from = opts.from ?? 1e4;
  const unit = (v: number, suffix: string) => {
    const s = v >= 100 ? v.toFixed(0) : v.toFixed(digits).replace(/\.0+$/, '');
    return `${sign}${prefix}${s}${suffix}`;
  };
  if (abs >= 1e9) return unit(abs / 1e9, 'B');
  if (abs >= 1e6) return unit(abs / 1e6, 'M');
  if (abs >= from && abs >= 1e3) return unit(abs / 1e3, 'K');
  if (Number.isInteger(abs)) return `${sign}${prefix}${abs.toLocaleString('en-US')}`;
  return `${sign}${prefix}${abs.toLocaleString('en-US', { maximumFractionDigits: abs >= 100 ? 0 : 1 })}`;
}

export function formatNumber(n: number, maxFraction = 1): string {
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  return n.toLocaleString('en-US', {
    maximumFractionDigits: maxFraction,
    minimumFractionDigits: 0,
  });
}

export function formatDate(v: unknown, withTime: boolean): string {
  if (v === null || v === undefined || v === '') return EM_DASH;
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  const date = d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  if (!withTime) return date;
  const time = d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  return `${date}, ${time} UTC`;
}

/** Format any cell/tile value for display. Text falls through untouched. */
export function formatValue(v: unknown, format: ValueFormat | undefined, unit?: string): string {
  if (v === null || v === undefined || v === '') return EM_DASH;
  const f = format ?? 'number';
  if (f === 'text') return String(v);
  if (f === 'date') return formatDate(v, false);
  if (f === 'datetime') return formatDate(v, true);
  const n = toNumber(v);
  if (n === null) return String(v);
  let out: string;
  switch (f) {
    case 'integer':
      out = Math.round(n).toLocaleString('en-US');
      break;
    case 'compact':
      out = formatCompact(n);
      break;
    case 'usd': {
      const abs = Math.abs(n);
      if (abs >= 1e6) out = formatCompact(n, { prefix: '$' });
      else
        out = `${n < 0 ? '−' : ''}$${abs.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
      break;
    }
    case 'percent':
      out = `${formatNumber(n, 1)}%`;
      break;
    case 'ratio':
      out = `${formatNumber(n * 100, 1)}%`;
      break;
    default:
      out = formatNumber(n, Math.abs(n) >= 1000 ? 0 : Math.abs(n) >= 10 ? 1 : 2);
  }
  return unit && f !== 'usd' && f !== 'percent' && f !== 'ratio' ? `${out} ${unit}` : out;
}

/** Axis tick label: short, thousands-comma'd, unit-aware. */
export function formatTick(n: number, format: ValueFormat | undefined): string {
  if (format === 'usd') return formatCompact(n, { prefix: '$', digits: 1, from: 1000 });
  if (format === 'percent') return `${formatNumber(n, 0)}%`;
  if (format === 'ratio') return `${formatNumber(n * 100, 0)}%`;
  return formatCompact(n, { digits: 1, from: 1000 });
}

/** Signed delta like "▲ 12.5%" — arrow is decoration; the tone class carries meaning with the label. */
export function formatDelta(delta: number): string {
  const abs = Math.abs(delta);
  const body = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
  const arrow = delta > 0 ? '▲' : delta < 0 ? '▼' : '•';
  return `${arrow} ${body}%`;
}

/** Humanize a column name: `lz_houston` -> "Lz Houston", `renewables_pct` -> "Renewables Pct". */
export function humanize(field: string): string {
  return field
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
