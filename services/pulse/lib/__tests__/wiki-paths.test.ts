import { describe, expect, it } from 'vitest';
import {
  pathFromObjectKey,
  pathFromSegments,
  resolveWikiLink,
  validateWikiPath,
  wikiHref,
  wikiObjectKey,
} from '../wiki/paths';

describe('wiki page path validation', () => {
  it('accepts .md pages at the root and in folders', () => {
    expect(validateWikiPath('index.md')).toBe('index.md');
    expect(validateWikiPath('go-to-market.md')).toBe('go-to-market.md');
    expect(validateWikiPath('sales/pricing_v2.md')).toBe('sales/pricing_v2.md');
  });
  it('rejects traversal, absolute paths, other extensions and odd characters', () => {
    for (const bad of [
      '',
      '../secrets.md',
      'a/../../b.md',
      'a/./b.md',
      '/index.md',
      '//host/index.md',
      'a//b.md',
      'a\\b.md',
      'index.html',
      'index.md.bak',
      '_category_.json',
      '.hidden.md',
      'a/.git/x.md',
      'gs://bucket/documents/wiki/index.md',
      'a b.md',
      'index.md\0',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      'x'.repeat(600) + '.md',
      42,
      null,
    ]) {
      expect(validateWikiPath(bad), String(bad)).toBeNull();
    }
  });
  it('maps object keys under documents/wiki/ only', () => {
    expect(wikiObjectKey('people.md')).toBe('documents/wiki/people.md');
    expect(() => wikiObjectKey('../x.md')).toThrow();
    expect(pathFromObjectKey('documents/wiki/sales/pricing.md')).toBe('sales/pricing.md');
    expect(pathFromObjectKey('documents/wiki/_category_.json')).toBeNull();
    expect(pathFromObjectKey('documents/other/index.md')).toBeNull();
    expect(pathFromObjectKey('documents/wiki/')).toBeNull();
  });
  it('turns URL segments into page paths', () => {
    expect(pathFromSegments(undefined)).toBe('index.md');
    expect(pathFromSegments([])).toBe('index.md');
    expect(pathFromSegments(['customers'])).toBe('customers.md');
    expect(pathFromSegments(['sales', 'pricing'])).toBe('sales/pricing.md');
    expect(pathFromSegments(['people.md'])).toBe('people.md');
    expect(pathFromSegments(['..'])).toBeNull();
    expect(pathFromSegments(['%2E%2E', 'x'])).toBeNull();
    expect(pathFromSegments(['a%2F..%2F..%2Fb'])).toBeNull();
    expect(pathFromSegments(['%E0%A4%A'])).toBeNull();
  });
  it('builds /wiki hrefs', () => {
    expect(wikiHref('index.md')).toBe('/wiki');
    expect(wikiHref('go-to-market.md')).toBe('/wiki/go-to-market');
    expect(wikiHref('sales/pricing.md', 'tiers')).toBe('/wiki/sales/pricing#tiers');
  });
});

describe('relative wiki links', () => {
  it('resolves .md links against the current page', () => {
    expect(resolveWikiLink('index.md', 'customers.md')).toBe('/wiki/customers');
    expect(resolveWikiLink('index.md', './people.md#owners')).toBe('/wiki/people#owners');
    expect(resolveWikiLink('sales/pricing.md', '../index.md')).toBe('/wiki');
    expect(resolveWikiLink('sales/pricing.md', 'tiers.md')).toBe('/wiki/sales/tiers');
    expect(resolveWikiLink('index.md', 'sales/pricing.md')).toBe('/wiki/sales/pricing');
  });
  it('refuses links that leave the wiki or are not pages', () => {
    expect(resolveWikiLink('index.md', '../docs/x.md')).toBeNull();
    expect(resolveWikiLink('index.md', '/etc/passwd.md')).toBeNull();
    expect(resolveWikiLink('index.md', 'https://example.test/a.md')).toBeNull();
    expect(resolveWikiLink('index.md', 'javascript:alert(1)//.md')).toBeNull();
    expect(resolveWikiLink('index.md', '//evil.test/a.md')).toBeNull();
    expect(resolveWikiLink('index.md', 'README')).toBeNull();
    expect(resolveWikiLink('index.md', 'image.png')).toBeNull();
  });
});
