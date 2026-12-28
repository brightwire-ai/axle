/**
 * Issue #2299 Phase 1 repro tests: shared CSV and plain-language notice helpers promoted from Hub Pulse
 * (lib/shared/csv.ts, lib/shared/notices.ts) with 100%-compatible re-exports in lib/hub/*.
 */

import { describe, expect, it } from 'vitest';
import type { ControlApiAuditEvent, ControlApiRequest } from '@/lib/control-api-types';
import * as hubCsv from '@/lib/hub/csv';
import * as hubNotices from '@/lib/hub/notices';
import {
  csvCell,
  csvFileName,
  csvResponse,
  SPOKE_AUDIT_CSV_HEADER,
  SPOKE_REQUESTS_CSV_HEADER,
  spokeAuditCsv,
  spokeRequestsCsv,
  toCsv,
} from '@/lib/shared/csv';
import {
  plainNotice,
  SCOPE_WORDS,
  SPOKE_PLAIN,
  scopeWords,
  sectionNotice,
} from '@/lib/shared/notices';

const TECH =
  /`|[a-z-]+:(?:read|write|approve)\b|CONTROL_API|HUB_ROUTES|\/api\/|\b(?:401|403|404|5\d\d)\b/;

describe('shared CSV helpers (lib/shared/csv.ts) and hub re-exports (#2299)', () => {
  it('re-exports the shared CSV primitives from lib/hub/csv.ts without breaking hub callers', () => {
    expect(hubCsv.csvCell).toBe(csvCell);
    expect(hubCsv.toCsv).toBe(toCsv);
    expect(hubCsv.csvFileName).toBe(csvFileName);
    expect(hubCsv.csvResponse).toBe(csvResponse);
  });

  it('neutralizes formula prefixes (= + - @ tab CR) including after leading whitespace and quotes per RFC 4180', () => {
    expect(csvCell('=HYPERLINK("https://example.test")')).toBe(
      `"'=HYPERLINK(""https://example.test"")"`,
    );
    expect(csvCell('+cmd')).toBe("'+cmd");
    expect(csvCell('-1+2')).toBe("'-1+2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tformula')).toBe("'\tformula");
    expect(csvCell('\rformula')).toBe(`"'\rformula"`);
    // Leading whitespace before formula trigger characters must still be neutralized (#2299)
    expect(csvCell(" =CMD('calc')")).toBe("' =CMD('calc')");
    expect(csvCell('  +1')).toBe("'  +1");
    expect(csvCell(' -1')).toBe("' -1");
    expect(csvCell(' @SUM(A1)')).toBe("' @SUM(A1)");
    expect(csvCell("\n=CMD('calc')")).toBe(`"'\n=CMD('calc')"`);
    expect(csvCell('   plain text')).toBe('   plain text');
    expect(csvCell(-42.5)).toBe('-42.5');
    expect(csvCell('plain, "quoted"')).toBe('"plain, ""quoted"""');
    expect(csvCell(null)).toBe('');
  });

  it('builds RFC 4180 CSV for spoke audit rows, neutralizes formulas, and omits raw data', () => {
    const events: ControlApiAuditEvent[] = [
      {
        id: 'evt-1',
        at: '2026-10-08T12:00:00Z',
        event: 'request.created',
        actor: '=admin@example.test',
        subject: 'req-1, "urgent"',
        data: { secretPayload: 'MUST_NOT_APPEAR' },
      },
      {
        id: 'evt-2',
        ts: '2026-10-08T11:00:00Z',
        event: '+policy.updated',
        actor: '@bot',
        subject: ' -item',
      },
    ];
    const csv = spokeAuditCsv(events);
    expect(csv).not.toContain('MUST_NOT_APPEAR');
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(SPOKE_AUDIT_CSV_HEADER.join(','));
    expect(lines[1]).toBe(
      `2026-10-08T12:00:00Z,request.created,'=admin@example.test,"req-1, ""urgent"""`,
    );
    expect(lines[2]).toBe("2026-10-08T11:00:00Z,'+policy.updated,'@bot,' -item");
  });

  it('builds RFC 4180 CSV for spoke request rows, neutralizes formulas, and omits payload', () => {
    const requests: ControlApiRequest[] = [
      {
        id: 'req-1',
        slug: 'acme',
        kind: 'support',
        summary: '=CMD("calc"), check budget',
        status: 'open',
        createdAt: '2026-10-08T10:00:00Z',
        payload: { internalToken: 'DO_NOT_EXPORT' },
      },
      {
        id: 'req-2',
        slug: 'acme',
        kind: 'integration',
        summary: ' =SUM(A1:A2)',
        status: 'applied',
      },
    ];
    const csv = spokeRequestsCsv(requests);
    expect(csv).not.toContain('DO_NOT_EXPORT');
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(SPOKE_REQUESTS_CSV_HEADER.join(','));
    expect(lines[1]).toBe(
      `req-1,support,"'=CMD(""calc""), check budget",open,2026-10-08T10:00:00Z`,
    );
    expect(lines[2]).toBe("req-2,integration,' =SUM(A1:A2),applied,");
  });

  it('returns attachment headers with no-store and nosniff', async () => {
    const res = csvResponse(
      'a,b\r\n1,2\r\n',
      csvFileName('audit', Date.parse('2026-10-08T00:00:00Z')),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="audit-2026-10-08.csv"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('a,b\r\n1,2\r\n');
  });
});

describe('shared plain-language notices (lib/shared/notices.ts) and hub re-exports (#2299)', () => {
  it('re-exports the shared notice helpers from lib/hub/notices.ts identically', () => {
    expect(hubNotices.plainNotice).toBe(plainNotice);
    expect(hubNotices.sectionNotice).toBe(sectionNotice);
    expect(hubNotices.scopeWords).toBe(scopeWords);
    expect(hubNotices.SCOPE_WORDS).toBe(SCOPE_WORDS);
  });

  it('hides technical spoke errors in detail while keeping user-facing text plain', () => {
    const cases = [
      'Control API not configured for this Pulse',
      'Unexpected response (HTTP 502)',
      'HTTP 503',
      'Could not load dashboards (HTTP 500).',
      'Control API: scope audit:read required',
      'Pulse returned HTTP 502',
    ];
    for (const raw of cases) {
      const p = plainNotice(raw);
      expect(p.text, raw).not.toMatch(TECH);
      expect(p.text.length, raw).toBeGreaterThan(10);
      expect(p.detail, raw).toBe(raw);
    }
  });

  it('preserves plain permission messages without obscuring them', () => {
    expect(plainNotice('Forbidden: pulse-viewer role required')).toEqual({
      text: 'Forbidden: pulse-viewer role required',
      detail: null,
    });
    expect(plainNotice('Session expired: sign in again')).toEqual({
      text: 'Session expired: sign in again',
      detail: null,
    });
  });

  it('keeps SPOKE_PLAIN fixed notices free of env var names in visible text', () => {
    expect(SPOKE_PLAIN.controlApiNotConfigured.text).not.toMatch(TECH);
    expect(SPOKE_PLAIN.controlApiNotConfigured.detail).toContain('CONTROL_API_TOKEN');
  });
});
