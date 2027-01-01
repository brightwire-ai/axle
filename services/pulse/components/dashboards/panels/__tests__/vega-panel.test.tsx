// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VegaLitePanel } from '@/lib/dashboards/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const embed = vi.hoisted(() => vi.fn());

vi.mock('vega-embed', () => ({
  default: embed,
}));

import { VegaPanelView } from '../vega-panel';

const MARKUP_MESSAGE = '<img src=x onerror=alert(1)>';

const PANEL: VegaLitePanel = {
  id: 'chart-1',
  type: 'vega-lite',
  grid: { x: 0, y: 0, w: 4, h: 4 },
  spec: { mark: 'bar' },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  embed.mockReset();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

async function renderPanel(panel: VegaLitePanel = PANEL) {
  await act(async () => {
    root.render(createElement(VegaPanelView, { panel }));
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('VegaPanelView chart errors', () => {
  it('shows a chart render error message as literal text', async () => {
    embed.mockRejectedValue(new Error(`bad spec ${MARKUP_MESSAGE}`));

    await renderPanel();

    expect(container.textContent).toContain(`Vega error: bad spec ${MARKUP_MESSAGE}`);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
  });

  it('shows a data query error message as literal text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(JSON.stringify({ error: `query failed ${MARKUP_MESSAGE}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    await renderPanel({
      ...PANEL,
      dataSource: { ref: 'metrics', query: { select: [{ col: 'value' }] } },
    });

    expect(container.textContent).toContain(`Data query failed: query failed ${MARKUP_MESSAGE}`);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
  });
});
