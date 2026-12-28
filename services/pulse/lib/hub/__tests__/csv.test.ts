/** HP18 CSV export: RFC 4180 quoting, CSV-injection guard, and only the page fields. */
import { describe, expect, it } from 'vitest';
import type { ControlApiRequest } from '@/lib/control-api-types';
import {
  csvCell,
  csvFileName,
  PROJECT_HEADER,
  parseSpendTable,
  projectsCsv,
  SPEND_TENANT_HEADER,
  spendCsv,
  TICKET_HEADER,
  ticketsCsv,
  toCsv,
} from '../csv';
import type { FleetProjects } from '../projects';
import { ticketRows } from '../queue';
import type { FleetSpend } from '../spend';
import { FLEET_PROJECTS, FLEET_SPEND, NOW, REQUESTS } from './fixtures';

/** Minimal RFC 4180 parser for round-trip checks. */
function parse(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = '';
  let q = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (q) {
      if (c === '"' && csv[i + 1] === '"') {
        f += '"';
        i++;
      } else if (c === '"') q = false;
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(f);
      f = '';
    } else if (c === '\r' && csv[i + 1] === '\n') {
      row.push(f);
      rows.push(row);
      row = [];
      f = '';
      i++;
    } else f += c;
  }
  return rows;
}

describe('csvCell', () => {
  it('quotes per RFC 4180', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell('cr\rhere')).toBe('"cr\rhere"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(-3)).toBe('-3');
    expect(csvCell(Number.NaN)).toBe('');
    expect(csvCell(true)).toBe('true');
  });

  it('guards formula starts (= + - @ tab CR) with a leading quote', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-1+2')).toBe("'-1+2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    expect(csvCell('\rcmd')).toBe(`"'\rcmd"`);
    expect(csvCell('a=b')).toBe('a=b');
  });

  it('joins rows with CRLF and round-trips', () => {
    const out = toCsv(
      ['a', 'b'],
      [
        ['x,y', 'q"'],
        ['=1', null],
      ],
    );
    expect(out).toBe('a,b\r\n"x,y","q"""\r\n\'=1,\r\n');
    expect(parse(out)).toEqual([
      ['a', 'b'],
      ['x,y', 'q"'],
      ["'=1", ''],
    ]);
  });

  it('names files safely', () => {
    expect(csvFileName('spend-24h-tenants', Date.parse('2026-10-08T12:00:00Z'))).toBe(
      'spend-24h-tenants-2026-10-08.csv',
    );
    expect(csvFileName('../"evil"\r\n', Date.parse('2026-10-08T12:00:00Z'))).toBe(
      'evil-2026-10-08.csv',
    );
  });
});

describe('spendCsv', () => {
  it('per-tenant table: the Spend page fields and the budget state', () => {
    const rows = parse(spendCsv(FLEET_SPEND as unknown as FleetSpend, '24h', 'tenants'));
    expect(rows[0]).toEqual([...SPEND_TENANT_HEADER]);
    expect(rows[1].slice(0, 9)).toEqual([
      'brightwire',
      '24h',
      '41.5',
      '900',
      '1000',
      'fleet',
      '800',
      '80',
      'soft-alert',
    ]);
    expect(rows[2][8]).toBe('hard-stop');
    expect(rows).toHaveLength(3);
  });

  it('breakdowns: model, key and persona, highest spend first', () => {
    const models = parse(spendCsv(FLEET_SPEND as unknown as FleetSpend, '7d', 'models'));
    expect(models[0]).toEqual(['tenant', 'window', 'model', 'spend_usd', 'requests']);
    expect(models.slice(1)).toEqual([
      ['brightwire', '7d', 'kimi-k3', '30', '600'],
      ['brightwire', '7d', 'claude-opus', '11.5', '300'],
    ]);
    expect(parse(spendCsv(FLEET_SPEND as unknown as FleetSpend, '7d', 'keys'))[1][2]).toBe(
      'tenant-example',
    );
    expect(parse(spendCsv(FLEET_SPEND as unknown as FleetSpend, '7d', 'personas'))[1][2]).toBe(
      'unattributed',
    );
  });

  it('guards a hostile model or persona name', () => {
    const spend = {
      tenants: [{ slug: 'x', spendUsd: 1, byModel: { "=cmd|' /C calc'!A0": { spendUsd: 1 } } }],
    } as unknown as FleetSpend;
    expect(spendCsv(spend, '24h', 'models')).toContain("'=cmd|' /C calc'!A0");
  });

  it('parses the table parameter', () => {
    expect(parseSpendTable(null)).toBe('tenants');
    expect(parseSpendTable('keys')).toBe('keys');
    expect(parseSpendTable('tokens')).toBeNull();
  });
});

describe('projectsCsv and ticketsCsv', () => {
  it('projects: board metrics only', () => {
    const rows = parse(projectsCsv(FLEET_PROJECTS as unknown as FleetProjects));
    expect(rows[0]).toEqual([...PROJECT_HEADER]);
    expect(rows[1].slice(0, 9)).toEqual([
      'brightwire',
      '1874',
      'Hub Pulse implementation',
      'P1',
      'active',
      '9',
      '2',
      '30',
      '1',
    ]);
    expect(rows).toHaveLength(2);
  });

  it('tickets: metadata only, never the ticket text', () => {
    const csv = ticketsCsv(ticketRows(REQUESTS as unknown as ControlApiRequest[], NOW).rows);
    expect(csv).not.toContain('SECRET TICKET BODY');
    const rows = parse(csv);
    expect(rows[0]).toEqual([...TICKET_HEADER]);
    expect(rows.map((r) => r[0]).slice(1)).toEqual([
      'tkt-old-0005',
      'tkt-done-0004',
      'tkt-open-0003',
    ]);
    expect(rows[3]).toEqual([
      'tkt-open-0003',
      'tenant-d',
      'access',
      'warning',
      'open',
      '2026-10-03T12:00:00Z',
      '72',
    ]);
  });
});
