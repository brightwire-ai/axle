// @vitest-environment jsdom
/**
 * Unit tests for the refactored WebsiteReview states (#2508):
 * - in-sync banner
 * - off-main dev changes -> Prepare & Publish button
 * - pending approval banner with Approve / Request changes / Cancel actions
 * - activePublish persists PublishTracker without ?request=
 * - Releases & Rollback tab renders release history with Roll back to this version
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_FIXTURE } from '@/lib/__tests__/fixtures/site-review';
import { normalizeSiteReviewStatus } from '@/lib/control-api-types';
import { WebsiteReview } from '../website-review';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const PROD = '0000111122223333444455556666777788889999';
const DEV = 'abc1234def5678abc1234def5678abc1234def56';
const OLDER = '1111222233334444555566667777888899990000';

const PROPS = {
  tenant: { slug: 'sample', displayName: 'Sample Corp' },
  pulseUrl: 'https://pulse.example.test',
  pageGroups: [],
  controlApiConfigured: true,
};

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

function statusPayload(
  over: Record<string, unknown> = {},
  viewerOver: Record<string, unknown> = {},
) {
  const base = normalizeSiteReviewStatus(STATUS_FIXTURE);
  return {
    status: {
      ...base,
      live: { ...base.live, sha: PROD, tag: 'site-v00001111-r2' },
      prod: {
        ...base.prod,
        release: { sha: PROD, tag: 'site-v00001111-r2' },
        manifest: {
          ...base.prod.manifest,
          source: { sha: PROD, ref: 'main' },
          builtAt: '2026-09-20T08:00:00Z',
        },
        verify: { status: 'pass', reason: null, sha: PROD },
      },
      dev: {
        ...base.dev,
        manifest: {
          ...base.dev.manifest,
          source: { sha: PROD, ref: 'main' },
          builtAt: '2026-09-20T08:00:00Z',
          failed: null,
        },
      },
      candidate: {
        ...base.candidate,
        sha: PROD,
        onMain: true,
        changedRoutes: [],
        changedRoutesKnown: true,
        compare: { status: 'identical', aheadBy: 0, behindBy: 0 },
      },
      pending: null,
      activePublish: null,
      ...over,
    },
    viewer: {
      email: 'admin@example.test',
      isPublisher: true,
      canRequest: true,
      canCancel: true,
      ...viewerOver,
    },
  };
}

function mockFetch(payload: unknown, historyEntries: unknown[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/website/status')) {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/website/history')) {
        return new Response(
          JSON.stringify({
            history: { entries: historyEntries, hasMore: false, truncated: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/website/publish/status')) {
        return new Response(
          JSON.stringify({
            request: {
              id: 'req-active-1',
              slug: 'sample',
              kind: 'site-publish',
              summary: 'Publish update',
              status: 'approved',
              payload: { sha: DEV },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('WebsiteReview refactored UX (#2508)', () => {
  it('shows Live and Dev are in sync when commits match and nothing is pending', async () => {
    mockFetch(statusPayload());
    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();
    expect(container.textContent).toContain('Live and Dev are in sync');
  });

  it('offers Prepare & Publish when dev has off-main changes', async () => {
    const base = statusPayload();
    mockFetch(
      statusPayload({
        dev: {
          ...base.status.dev,
          manifest: {
            ...base.status.dev.manifest,
            source: { sha: DEV, ref: 'site-preview/sample' },
          },
        },
        candidate: {
          ...base.status.candidate,
          sha: DEV,
          onMain: false,
          changedRoutes: [{ route: '/about/', path: 'site/pages/about.mdx', kind: 'page' }],
          changedRoutesKnown: true,
        },
      }),
    );
    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();
    expect(container.textContent).toContain('Prepare & Publish');
    expect(container.textContent).toContain('/about/');
  });

  it('shows Approve & Go Live, Request changes, and Cancel request when a matching publish is pending', async () => {
    const base = statusPayload();
    mockFetch(
      statusPayload({
        dev: {
          ...base.status.dev,
          manifest: { ...base.status.dev.manifest, source: { sha: DEV, ref: 'main' } },
        },
        candidate: {
          ...base.status.candidate,
          sha: DEV,
          onMain: true,
          changedRoutes: [{ route: '/pricing/', path: 'site/pages/pricing.mdx', kind: 'page' }],
          changedRoutesKnown: true,
        },
        pending: {
          id: 'req-pend-1',
          slug: 'sample',
          kind: 'site-publish',
          summary: 'Publish pricing',
          status: 'open',
          payload: { sha: DEV },
        },
      }),
    );
    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();
    expect(container.textContent).toContain('Ready for approval');
    expect(container.textContent).toContain('Approve & Go Live');
    expect(container.textContent).toContain('Request changes');
    expect(container.textContent).toContain('Cancel request');
    expect(container.textContent).not.toContain('Why cancel this request?');
  });

  it('persists PublishTracker via server-side activePublish without ?request=', async () => {
    mockFetch(
      statusPayload({
        activePublish: { id: 'req-active-1', status: 'approved', sha: DEV },
      }),
    );
    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();
    expect(container.textContent).toContain('Publish status');
    expect(container.textContent).toContain('req-acti');
  });

  it('renders Releases & Rollback tab with Roll back to this version for prior releases', async () => {
    mockFetch(statusPayload(), [
      {
        id: 'h-live',
        env: 'prod',
        event: 'site.published',
        sha: PROD,
        at: '2026-09-20T08:00:00Z',
        tag: 'site-v00001111-r2',
        sourceHash: null,
        approver: { identity: 'admin@example.test', channel: 'pulse' },
        prs: [{ number: 12, title: 'Live update', url: null, author: null, mergedAt: null }],
        changedRoutes: [{ route: '/', path: 'site/pages/home.mdx', kind: 'page' }],
        requestId: 'req-live',
        status: 'applied',
        note: null,
        build: 'ok',
        verify: null,
        ref: 'main',
        publishedAt: null,
        served: true,
      },
      {
        id: 'h-old',
        env: 'prod',
        event: 'site.published',
        sha: OLDER,
        at: '2026-09-10T08:00:00Z',
        tag: 'site-v11112222-r1',
        sourceHash: null,
        approver: { identity: 'admin@example.test', channel: 'pulse' },
        prs: [{ number: 8, title: 'Previous release', url: null, author: null, mergedAt: null }],
        changedRoutes: [{ route: '/about/', path: 'site/pages/about.mdx', kind: 'page' }],
        requestId: 'req-old',
        status: 'applied',
        note: null,
        build: 'ok',
        verify: null,
        ref: 'main',
        publishedAt: null,
        served: false,
      },
    ]);
    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    const releasesTab = tabs.find((el) => el.textContent?.includes('Releases & Rollback'));
    expect(releasesTab).toBeTruthy();
    await act(async () => {
      releasesTab?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      releasesTab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain('Previous release');
    expect(container.textContent).toContain('Roll back to this version');
  });
});
