import type { ControlApiAuditEvent, ControlApiRequest } from '@/lib/control-api-types';

/**
 * Shared CSV export helpers for Hub and Spoke Pulse tables (#2299, promoted from lib/hub/csv.ts).
 *
 * RFC 4180: CRLF line ends, a field holding a comma, quote, CR or LF is quoted and its quotes doubled.
 * CSV formula-injection guard: any text cell starting with =, +, -, @, tab or CR (including after
 * leading whitespace) gets a leading `'` so spreadsheets do not execute it as a formula. Numbers
 * stay numbers (a negative amount stays a number).
 */

export type CsvValue = string | number | boolean | null | undefined;

const FORMULA_START = /^\s*[=+\-@\t\r]/;

export function csvCell(v: CsvValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const guarded = FORMULA_START.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

export function toCsv(header: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** `<name>-<YYYY-MM-DD>.csv`, a safe file name. */
export function csvFileName(name: string, now = Date.now()): string {
  return `${
    name
      .replace(/[^a-z0-9-]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'export'
  }-${new Date(now).toISOString().slice(0, 10)}.csv`;
}

/** A CSV download response (no-store; attachment; nosniff). */
export function csvResponse(body: string, fileName: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export const SPOKE_AUDIT_CSV_HEADER = ['time', 'event', 'actor', 'subject'] as const;

/** Spoke Admin Audit table as CSV: visible metadata columns only (never raw audit `data`). */
export function spokeAuditCsv(events: readonly ControlApiAuditEvent[]): string {
  return toCsv(
    SPOKE_AUDIT_CSV_HEADER,
    events.map((e) => [String(e.at ?? e.ts ?? ''), e.event ?? '', e.actor ?? '', e.subject ?? '']),
  );
}

export const SPOKE_REQUESTS_CSV_HEADER = ['id', 'kind', 'summary', 'status', 'created_at'] as const;

/** Spoke Admin Requests table as CSV: visible fields only (never request `payload`). */
export function spokeRequestsCsv(requests: readonly ControlApiRequest[]): string {
  return toCsv(
    SPOKE_REQUESTS_CSV_HEADER,
    requests.map((r) => [r.id, r.kind, r.summary, r.status, r.createdAt ?? null]),
  );
}
