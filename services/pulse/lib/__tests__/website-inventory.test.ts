import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InventoryView } from '@/app/website/inventory';
import {
  normalizeSiteReviewInventory,
  normalizeSiteReviewStatus,
  type SiteInventoryRow,
} from '../control-api-types';
import {
  globMatch,
  inventoryTabs,
  NOT_IN_DEV_BUILD,
  notInDevBuild,
  primaryState,
  rowLinks,
  rowsForTab,
  scheduleNote,
} from '../website/inventory';
import { STATUS_FIXTURE } from './fixtures/site-review';

const status = normalizeSiteReviewStatus(STATUS_FIXTURE);
const row = (
  over: Partial<SiteInventoryRow> & { states: SiteInventoryRow['states'] },
): SiteInventoryRow => ({
  collection: 'blog',
  groups: [],
  route: '/blog/a/',
  title: 'A',
  titleSource: 'front-matter',
  type: 'post',
  path: 'site/blog/a.mdx',
  author: null,
  pr: null,
  pubDate: null,
  building: false,
  prs: [],
  ...over,
});

describe('inventory state precedence: live > dev > pending-pr > draft > scheduled', () => {
  it('picks the highest state a row carries', () => {
    expect(primaryState(['scheduled', 'draft', 'pending-pr', 'dev', 'live'])).toBe('live');
    expect(primaryState(['pending-pr', 'dev'])).toBe('dev');
    expect(primaryState(['draft', 'pending-pr'])).toBe('pending-pr');
    expect(primaryState(['scheduled', 'draft'])).toBe('draft');
    expect(primaryState(['scheduled'])).toBe('scheduled');
  });
  it('build-failed shows only when nothing else is known; no state is unknown', () => {
    expect(primaryState(['build-failed'])).toBe('build-failed');
    expect(primaryState(['build-failed', 'live'])).toBe('live');
    expect(primaryState([])).toBeNull();
  });
});

describe('links only where a URL exists', () => {
  it('live links production and the dev build (live content is on dev too), dev links the dev build', () => {
    expect(rowLinks(row({ states: ['live'] }), status)).toEqual({
      prod: 'https://www.sample.example.test/blog/a/',
      dev: 'https://site-dev.sample.example.test/blog/a/',
      pr: null,
    });
    expect(rowLinks(row({ states: ['dev'] }), status)).toEqual({
      prod: null,
      dev: 'https://site-dev.sample.example.test/blog/a/',
      pr: null,
    });
    expect(rowLinks(row({ states: ['live', 'dev'] }), status).dev).toBe(
      'https://site-dev.sample.example.test/blog/a/',
    );
  });
  it('pending PR, draft and scheduled rows get no preview link (only the PR when known)', () => {
    const pr = {
      number: 7,
      title: 'Draft post',
      url: 'https://github.com/o/sample-content/pull/7',
      author: 'eng',
      mergedAt: null,
    };
    expect(rowLinks(row({ states: ['pending-pr'], pr }), status)).toEqual({
      prod: null,
      dev: null,
      pr: 'https://github.com/o/sample-content/pull/7',
    });
    expect(rowLinks(row({ states: ['draft'] }), status)).toEqual({
      prod: null,
      dev: null,
      pr: null,
    });
    expect(rowLinks(row({ states: ['scheduled'] }), status)).toEqual({
      prod: null,
      dev: null,
      pr: null,
    });
  });
  it('builds URLs from the status hosts (the read model sends none), none while building, without a route or a known host', () => {
    expect(rowLinks(row({ states: ['dev'], building: true }), status).dev).toBeNull();
    expect(rowLinks(row({ states: ['live'], route: null }), status).prod).toBeNull();
    expect(rowLinks(row({ states: ['dev'] }), normalizeSiteReviewStatus({})).dev).toBeNull();
  });
});

describe('not in the current dev build', () => {
  it('labels draft, pending and scheduled rows that are not on dev or live', () => {
    expect(NOT_IN_DEV_BUILD).toBe('not in the current dev build');
    expect(notInDevBuild(row({ states: ['draft'] }))).toBe(true);
    expect(notInDevBuild(row({ states: ['pending-pr'] }))).toBe(true);
    expect(notInDevBuild(row({ states: ['scheduled'] }))).toBe(true);
    expect(notInDevBuild(row({ states: ['dev', 'pending-pr'] }))).toBe(false);
    expect(notInDevBuild(row({ states: ['live'] }))).toBe(false);
  });
  it('a scheduled post says it requires a rebuild unless the builder reports its next scheduled rebuild', () => {
    const r = row({ states: ['scheduled'], pubDate: '2026-10-01T09:00:00Z' });
    expect(scheduleNote(r, normalizeSiteReviewStatus({}))).toBe(
      'scheduled for 2026-10-01 09:00 UTC; requires a rebuild',
    );
    const withNext = normalizeSiteReviewStatus({
      dev: { manifest: { nextScheduledAt: '2026-10-01T09:00:00Z' } },
    });
    expect(scheduleNote(r, withNext)).toBe(
      'scheduled for 2026-10-01 09:00 UTC; the dev build rebuilds at 2026-10-01 09:00 UTC',
    );
    expect(scheduleNote(row({ states: ['live'] }), withNext)).toBeNull();
  });
});

describe('tabs: Pages, Blog, Newsletter, Docs if present, then page groups', () => {
  const groups = [{ id: 'learn', label: 'Learning Hub', glob: 'site/pages/learn/**' }];
  it('renders Docs only when the collection exists', () => {
    expect(
      inventoryTabs(normalizeSiteReviewInventory({ rows: [] }), groups).map((t) => t.label),
    ).toEqual(['Pages', 'Blog', 'Newsletter', 'Learning Hub']);
    const withDocs = normalizeSiteReviewInventory({
      rows: [{ collection: 'docs', path: 'site/docs/a.mdx', state: 'dev' }],
    });
    expect(inventoryTabs(withDocs, groups).map((t) => t.label)).toEqual([
      'Pages',
      'Blog',
      'Newsletter',
      'Docs',
      'Learning Hub',
    ]);
    expect(
      inventoryTabs(normalizeSiteReviewInventory({ rows: [], collections: ['docs'] }), []).map(
        (t) => t.id,
      ),
    ).toContain('docs');
  });
  it('a page group holds rows the read model tagged, or rows whose path matches its glob', () => {
    const inv = normalizeSiteReviewInventory({
      rows: [
        {
          collection: 'pages',
          path: 'site/pages/learn/intro.astro',
          route: '/learn/intro/',
          state: 'live',
        },
        { collection: 'pages', path: 'site/pages/about.astro', route: '/about/', state: 'live' },
        { collection: 'pages', path: 'site/pages/x.astro', groups: ['learn'], state: 'dev' },
      ],
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const tab = inventoryTabs(inv, groups).find((t) => t.id === 'group:learn')!;
    expect(rowsForTab(inv, tab).map((r) => r.path)).toEqual([
      'site/pages/learn/intro.astro',
      'site/pages/x.astro',
    ]);
    expect(rowsForTab(inv, inventoryTabs(inv, groups)[0]).map((r) => r.path)).toHaveLength(3);
  });
  it('glob: ** crosses folders, * stays inside one', () => {
    expect(globMatch('site/pages/learn/**', 'site/pages/learn/a/b.astro')).toBe(true);
    expect(globMatch('site/pages/learn/*', 'site/pages/learn/a/b.astro')).toBe(false);
    expect(globMatch('site/pages/learn/*.astro', 'site/pages/learn/a.astro')).toBe(true);
    expect(globMatch('site/pages/learn/**', 'site/pages/learning.astro')).toBe(false);
  });
});

describe('InventoryView rendering', () => {
  const inv = normalizeSiteReviewInventory({
    rows: [
      {
        collection: 'blog',
        path: 'site/blog/live.mdx',
        route: '/blog/live/',
        title: 'Live post',
        state: 'live',
      },
      {
        collection: 'blog',
        path: 'site/blog/draft.mdx',
        route: '/blog/draft/',
        title: 'Draft post',
        states: ['draft', 'pending-pr'],
        pr: { number: 7, url: 'https://github.com/o/sample-content/pull/7' },
      },
      {
        collection: 'pages',
        path: 'site/pages/learn/intro.astro',
        route: '/learn/intro/',
        title: 'Intro',
        titleSource: 'heuristic',
        state: 'dev',
      },
    ],
  });
  it('shows state as text, links only where a URL exists and labels rows missing from dev', () => {
    const html = renderToStaticMarkup(
      createElement(InventoryView, { inventory: inv, status, pageGroups: [], initialTab: 'blog' }),
    );
    expect(html).toContain('Live post');
    expect(html).toContain('href="https://www.sample.example.test/blog/live/"');
    expect(html).toContain('Draft post');
    expect(html).toContain('pending PR');
    expect(html).toContain('not in the current dev build');
    expect(html).not.toContain('href="https://site-dev.sample.example.test/blog/draft/"');
    expect(html).toContain('href="https://github.com/o/sample-content/pull/7"');
  });
  it('labels a heuristic title', () => {
    const html = renderToStaticMarkup(
      createElement(InventoryView, { inventory: inv, status, pageGroups: [], initialTab: 'pages' }),
    );
    expect(html).toContain('Intro');
    expect(html).toContain('title inferred');
  });
});

describe('inventory panel failure state', () => {
  it('names a slow Control API answer and offers Retry', async () => {
    const { InventoryPanel, inventoryLoadError } = await import('@/app/website/inventory');
    expect(inventoryLoadError(new Error('Control API: 502'))).toMatch(/took too long/i);
    expect(
      inventoryLoadError(new Error('Control API: tenant acme has no content repository')),
    ).toMatch(/no content repository/);
    const status = normalizeSiteReviewStatus({ dev: {}, prod: {}, candidate: {}, publishers: [] });
    const html = renderToStaticMarkup(
      createElement(InventoryPanel, {
        status,
        pageGroups: [],
        initialError: 'The content list took too long to load.',
      }),
    );
    expect(html).toContain('took too long');
    expect(html).toMatch(/<button[^>]*>[^<]*Retry/);
  });
});
