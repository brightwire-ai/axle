/** The Wiki page body: list + page, empty state, error state, not found. */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WikiView } from '@/app/wiki/wiki-view';

const pages = [
  { path: 'index.md', title: 'Overview', folder: '', href: '/wiki' },
  { path: 'sales/pricing.md', title: 'Pricing', folder: 'sales', href: '/wiki/sales/pricing' },
];

describe('WikiView', () => {
  it('lists the pages and renders the selected one', () => {
    const html = renderToStaticMarkup(
      <WikiView
        state={{
          status: 'ok',
          pages,
          page: { ...pages[1], html: '<h1>Pricing</h1>', updated: '2026-10-07T10:00:00Z' },
        }}
      />,
    );
    expect(html).toContain('data-wiki-link="index.md"');
    expect(html).toContain('href="/wiki/sales/pricing"');
    expect(html).toMatch(/aria-current="page"[^>]*>Pricing</);
    expect(html).toContain('>sales<');
    expect(html).toContain('<h1>Pricing</h1>');
    expect(html).toContain('Published 2026-10-07');
  });
  it('shows the empty state with how the wiki gets published', () => {
    const html = renderToStaticMarkup(<WikiView state={{ status: 'empty', pages: [] }} />);
    expect(html).toContain('data-wiki-state="empty"');
    expect(html).toContain('No wiki published yet');
    expect(html).toContain('<code>wiki/</code> folder of your content repository');
    expect(html).not.toContain('aria-label="Wiki pages"');
  });
  it('shows the error state', () => {
    const html = renderToStaticMarkup(
      <WikiView state={{ status: 'error', message: '403 Forbidden' }} />,
    );
    expect(html).toContain('data-wiki-state="error"');
    expect(html).toContain('The wiki could not be read');
    expect(html).toContain('403 Forbidden');
  });
  it('shows page not found with the list still available', () => {
    const html = renderToStaticMarkup(
      <WikiView state={{ status: 'not-found', pages, path: 'missing.md' }} />,
    );
    expect(html).toContain('Page not found');
    expect(html).toContain('data-wiki-link="sales/pricing.md"');
  });
});
