import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReadinessView } from '@/app/website/readiness';
import { TimelineView } from '@/app/website/timeline';
import { normalizeSiteReviewHistory, normalizeSiteReviewStatus } from '../control-api-types';
import { approveGate } from '../website/publish-status';
import { readiness, readinessBlock } from '../website/readiness';
import { annotateTimeline, filterTimeline } from '../website/timeline';
import { STATUS_FIXTURE } from './fixtures/site-review';

const A = 'aaaaaaa1111111111111111111111111111111aa';
const B = 'bbbbbbb2222222222222222222222222222222bb';
const C = 'ccccccc3333333333333333333333333333333cc';

const HISTORY = normalizeSiteReviewHistory({
  entries: [
    {
      id: 'e1',
      at: '2026-09-20T08:00:00Z',
      event: 'site.published',
      env: 'prod',
      sha: A,
      tag: 'site-vaaaaaaa1-r1',
      approver: { identity: 'casey@example.test', channel: 'msteams' },
      changedRoutes: ['/'],
    },
    {
      id: 'e2',
      at: '2026-09-25T08:00:00Z',
      event: 'site.published',
      data: {
        sha: B,
        tag: 'site-vbbbbbbb2-r2',
        approver: { identity: 'casey@example.test', channel: 'pulse' },
        changedRoutes: ['/blog/hello/'],
      },
    },
    {
      id: 'e3',
      at: '2026-09-26T08:00:00Z',
      event: 'site.published',
      env: 'prod',
      sha: A,
      tag: 'site-vaaaaaaa1-r3',
      approver: { kind: 'tenant-user', identity: 'casey@example.test', channel: 'pulse' },
      changedRoutes: ['/blog/hello/'],
    },
    {
      id: 'd1',
      at: '2026-09-27T08:00:00Z',
      event: 'site.dev-built',
      sha: B,
      sourceHash: 'h1',
      changedRoutes: ['/blog/hello/'],
    },
    {
      id: 'd2',
      at: '2026-09-29T10:00:00Z',
      event: 'site.dev-built',
      data: { source: { sha: C }, sourceHash: 'h2', changedRoutes: ['/about/'] },
    },
  ],
});
const status = normalizeSiteReviewStatus({
  ...STATUS_FIXTURE,
  dev: { ...STATUS_FIXTURE.dev, manifest: { ...STATUS_FIXTURE.dev.manifest, source: { sha: C } } },
  prod: {
    url: STATUS_FIXTURE.prod.url,
    manifest: { source: { sha: A }, release: { tag: 'site-vaaaaaaa1-r3', sha: A } },
  },
  live: { sha: A, tag: 'site-vaaaaaaa1-r3' },
});

describe('timeline (PRD F11)', () => {
  it('sorts newest first and infers the environment from the event', () => {
    const t = annotateTimeline(HISTORY.entries, status);
    expect(t.map((e) => e.id)).toEqual(['d2', 'd1', 'e3', 'e2', 'e1']);
    expect(t.find((e) => e.id === 'e2')?.env).toBe('prod');
    expect(t.find((e) => e.id === 'd2')?.env).toBe('dev');
    expect(t.find((e) => e.id === 'd2')?.sha).toBe(C);
  });
  it('marks exactly one currently served entry per target: the newest entry at the served SHA', () => {
    const t = annotateTimeline(HISTORY.entries, status);
    expect(
      t
        .filter((e) => e.currentlyServed)
        .map((e) => e.id)
        .sort(),
    ).toEqual(['d2', 'e3']);
    expect(t.find((e) => e.id === 'e1')?.currentlyServed).toBe(false);
  });
  it('a rollback is a new entry of its own, labelled with the release it returns to', () => {
    const t = annotateTimeline(HISTORY.entries, status);
    expect(t.filter((e) => e.sha === A && e.env === 'prod')).toHaveLength(2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const e3 = t.find((e) => e.id === 'e3')!;
    expect(e3.rollbackOf).toBe('site-vaaaaaaa1-r1');
    expect(t.find((e) => e.id === 'e1')?.rollbackOf).toBeNull();
    expect(t.find((e) => e.id === 'e2')?.rollbackOf).toBeNull();
  });
  it('unknown served SHA marks nothing (never reconstructed)', () => {
    const t = annotateTimeline(HISTORY.entries, normalizeSiteReviewStatus({}));
    expect(t.some((e) => e.currentlyServed)).toBe(false);
  });
  it('filters by environment and by route', () => {
    const t = annotateTimeline(HISTORY.entries, status);
    expect(filterTimeline(t, { env: 'dev' }).map((e) => e.id)).toEqual(['d2', 'd1']);
    expect(filterTimeline(t, { env: 'prod', route: '/blog/hello/' }).map((e) => e.id)).toEqual([
      'e3',
      'e2',
    ]);
    expect(filterTimeline(t, { route: '/about/' }).map((e) => e.id)).toEqual(['d2']);
    expect(filterTimeline(t, {}).length).toBe(5);
  });
  it('renders the served marker, the rollback label, approver and channel', () => {
    const html = renderToStaticMarkup(
      createElement(TimelineView, {
        entries: annotateTimeline(HISTORY.entries, status),
        selected: [],
        onSelect: () => {},
        compare: null,
      }),
    );
    expect(html).toContain('currently served');
    expect(html).toContain('rollback to site-vaaaaaaa1-r1');
    expect(html).toContain('casey@example.test');
    expect(html).toContain('pulse');
    expect(html).toContain('site-vbbbbbbb2-r2');
  });
  it('compare lists the changed routes between two selected entries', () => {
    const html = renderToStaticMarkup(
      createElement(TimelineView, {
        entries: annotateTimeline(HISTORY.entries, status),
        selected: ['e2', 'e3'],
        onSelect: () => {},
        compare: {
          a: B,
          b: A,
          changedRoutes: [{ route: '/blog/hello/', path: 'site/blog/hello.mdx', kind: 'blog' }],
        },
      }),
    );
    expect(html).toContain('Changed between bbbbbbb2 and aaaaaaa1');
    expect(html).toContain('/blog/hello/');
  });
});

describe('readiness (PRD F12)', () => {
  const withChecks = (checks: unknown, extra: Record<string, unknown> = {}) =>
    normalizeSiteReviewStatus({
      ...STATUS_FIXTURE,
      dev: {
        ...STATUS_FIXTURE.dev,
        manifest: { ...STATUS_FIXTURE.dev.manifest, checks, ...extra },
      },
    });

  it('all clear when the builder reports no problems', () => {
    const r = readiness(
      normalizeSiteReviewStatus({
        ...STATUS_FIXTURE,
        prod: { ...STATUS_FIXTURE.prod, verify: { result: 'pass' } },
      }),
    );
    expect(r.filter((i) => !i.ok)).toEqual([]);
    expect(readinessBlock(r)).toBeNull();
  });
  it('a failed build and a broken link on a changed route are hard failures that block approval', () => {
    const failed = readiness(withChecks(STATUS_FIXTURE.dev.manifest.checks, { build: 'failed' }));
    expect(failed.find((i) => i.id === 'build')).toMatchObject({ ok: false, severity: 'hard' });
    expect(readinessBlock(failed)).toMatch(/dev build failed/i);
    const broken = readiness(
      withChecks({
        internalLinks: { broken: [{ route: '/blog/hello/', href: '/blog/missing/' }] },
      }),
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const item = broken.find((i) => i.id === 'links-changed')!;
    expect(item).toMatchObject({ ok: false, severity: 'hard' });
    expect(item.problems[0]).toMatchObject({ route: '/blog/hello/', detail: '/blog/missing/' });
    expect(readinessBlock(broken)).toMatch(/broken internal link/i);
  });
  it('problems outside the changed routes, robots and canonical rules are advisory and do not block', () => {
    const r = readiness(
      withChecks({
        internalLinks: { broken: [{ route: '/old/', href: '/gone/' }] },
        robots: { noindexRoutes: ['/blog/hello/'] },
        canonical: { mismatches: [{ route: '/about/', href: 'https://other.test/about/' }] },
      }),
    );
    for (const id of ['links-other', 'robots', 'canonical'])
      expect(r.find((i) => i.id === id)).toMatchObject({ ok: false, severity: 'advisory' });
    expect(readinessBlock(r)).toBeNull();
  });
  it('missing checks are advisory unknowns, never a pass', () => {
    const r = readiness(withChecks(undefined));
    expect(r.find((i) => i.id === 'checks')).toMatchObject({ ok: false, severity: 'advisory' });
  });
  it('a missing asset on a changed route blocks; the last prod verify failure is advisory', () => {
    const r = readiness(
      normalizeSiteReviewStatus({
        ...STATUS_FIXTURE,
        dev: {
          ...STATUS_FIXTURE.dev,
          manifest: {
            ...STATUS_FIXTURE.dev.manifest,
            checks: { assets: { missing: [{ route: '/about/', href: '/media/x.png' }] } },
          },
        },
        prod: { ...STATUS_FIXTURE.prod, verify: { result: 'fail', detail: 'robots' } },
      }),
    );
    expect(r.find((i) => i.id === 'assets-changed')).toMatchObject({ ok: false, severity: 'hard' });
    expect(r.find((i) => i.id === 'prod-verify')).toMatchObject({
      ok: false,
      severity: 'advisory',
    });
  });
  it('a hard failure disables approve with its reason', () => {
    const s = withChecks(STATUS_FIXTURE.dev.manifest.checks, { build: 'failed' });
    const withPending = {
      ...s,
      pending: {
        id: 'req-1',
        slug: 'sample',
        kind: 'site-publish' as const,
        summary: 'x',
        status: 'open' as const,
        payload: { sha: STATUS_FIXTURE.dev.manifest.source.sha },
      },
    };
    const g = approveGate(withPending, 'casey@example.test', {
      readinessBlock: readinessBlock(readiness(withPending)),
    });
    expect(g.enabled).toBe(false);
    expect(g.reason).toMatch(/dev build failed/i);
  });
  it('renders advisory items labelled advisory and hard ones labelled blocking, with route links on dev', () => {
    const r = readiness(
      withChecks({
        internalLinks: { broken: [{ route: '/blog/hello/', href: '/x/' }] },
        robots: { noindexRoutes: ['/blog/hello/'] },
      }),
    );
    const html = renderToStaticMarkup(
      createElement(ReadinessView, { items: r, devUrl: STATUS_FIXTURE.dev.url }),
    );
    expect(html).toContain('blocks approval');
    expect(html).toContain('advisory');
    expect(html).toContain('href="https://site-dev.sample.example.test/blog/hello/"');
  });
});
