// @vitest-environment jsdom
/**
 * Issue #2296 repro tests for /website:
 * - Never stays stuck on endless "Loading website status…" when /api/website/status
 *   returns an empty payload or 403 (e.g. restricted viewer ticket).
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebsiteReview } from '../website-review';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const PROPS = {
  tenant: { slug: 'acme', displayName: 'Acme Corp' },
  pulseUrl: 'https://acme-pulse.example.test',
  pageGroups: [],
  controlApiConfigured: true,
};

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

describe('WebsiteReview non-endless loading and 403 handling (#2296)', () => {
  it('shows a plain notice instead of endless Loading… when /api/website/status returns no status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );

    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();

    expect(container.textContent).not.toContain('Loading website status…');
    expect(container.textContent).toMatch(/unavailable/i);
  });

  it('shows a plain notice when /api/website/status answers non-JSON 403', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Forbidden</html>', { status: 403 })),
    );

    await act(async () => {
      root.render(createElement(WebsiteReview, PROPS));
    });
    await flush();

    expect(container.textContent).not.toContain('Loading website status…');
    expect(container.textContent).not.toContain('Unexpected response');
    expect(container.textContent).toMatch(/permission|forbidden/i);
  });
});
