/**
 * Shared formatting helpers for Hub and Spoke Pulse pages (promoted from lib/hub/control-api.ts).
 * Client-safe: imports no server-only or token modules.
 */

/** Hours since an ISO timestamp, for "age" columns; null when unknown. */
export function ageHours(iso: string | null | undefined, now = Date.now()): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, (now - t) / 3_600_000) : null;
}

export function formatAge(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return '—';
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} d`;
}

export function formatUsd(n: number | null | undefined): string {
  return typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(2)}` : '—';
}
