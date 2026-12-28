import { describe, expect, it } from 'vitest';
import { kioskContentType, kioskObjectKey, kioskSrc, parseKioskPath } from '../kiosk-paths';

describe('kiosk bundle paths (tenant content in the dashboards bucket)', () => {
  it('parses pinned and unpinned references', () => {
    expect(parseKioskPath(['finance', 'index.html'])).toEqual({
      bundleId: 'finance',
      sha: undefined,
      file: 'index.html',
    });
    expect(parseKioskPath(['finance', ''])).toEqual({
      bundleId: 'finance',
      sha: undefined,
      file: 'index.html',
    });
    expect(parseKioskPath(['finance@0123abc'])).toEqual({
      bundleId: 'finance',
      sha: '0123abc',
      file: 'index.html',
    });
    expect(parseKioskPath(['finance@0123abc', 'fonts', 'a.woff2'])).toEqual({
      bundleId: 'finance',
      sha: '0123abc',
      file: 'fonts/a.woff2',
    });
  });
  it('rejects traversal, bad ids and bad shas', () => {
    expect(parseKioskPath([])).toBeNull();
    expect(parseKioskPath(['Finance'])).toBeNull();
    expect(parseKioskPath(['finance@ZZZ'])).toBeNull();
    expect(parseKioskPath(['finance', '..'])).toBeNull();
    expect(parseKioskPath(['finance', '..%2fx'])).toBeNull();
    expect(parseKioskPath(['finance', '', 'x'])).toBeNull();
  });
  it('builds bucket keys and iframe sources', () => {
    expect(kioskObjectKey({ bundleId: 'finance', sha: '0123abc', file: 'app.js' })).toBe(
      'kiosk/finance@0123abc/app.js',
    );
    expect(kioskSrc('finance')).toBe('/kiosk/finance/index.html');
    expect(kioskSrc('finance', '0123abc')).toBe('/kiosk/finance@0123abc/index.html');
  });
  it('only serves an allow-list of content types', () => {
    expect(kioskContentType('index.html')).toMatch(/text\/html/);
    expect(kioskContentType('x.wasm')).toBeNull();
    expect(kioskContentType('x.exe')).toBeNull();
  });
});
