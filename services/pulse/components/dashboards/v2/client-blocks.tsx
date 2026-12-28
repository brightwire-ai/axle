'use client';

import dynamic from 'next/dynamic';
import type { EmbedBlock, VegaBlock } from '@/lib/dashboards/v2/types';

/**
 * The two legacy client renderers a document may still need. Both load only
 * in the browser (Vega pulls a canvas shim that cannot run on the server), so
 * the rest of the document stays pure server HTML.
 */
const VegaPanelView = dynamic(
  () => import('@/components/dashboards/panels/vega-panel').then((m) => m.VegaPanelView),
  {
    ssr: false,
    loading: () => <p className="dv2-empty">Loading chart…</p>,
  },
);
const HtmlKioskPanelView = dynamic(
  () => import('@/components/dashboards/panels/html-kiosk-panel').then((m) => m.HtmlKioskPanelView),
  {
    ssr: false,
    loading: () => <p className="dv2-empty">Loading kiosk…</p>,
  },
);

/** Vega escape hatch: the legacy client renderer, unchanged. */
export function VegaBlockView({ block }: { block: VegaBlock }) {
  return (
    <VegaPanelView
      panel={{
        id: block.id,
        type: 'vega-lite',
        grid: { x: 0, y: 0, w: 12, h: 4 },
        spec: block.spec,
        dataSource: block.dataSource,
      }}
    />
  );
}

/** Sandboxed tenant kiosk bundle (legacy html-kiosk), same iframe bridge. */
export function EmbedBlockView({ block }: { block: EmbedBlock }) {
  return (
    <HtmlKioskPanelView
      panel={{
        id: block.id,
        type: 'html-kiosk',
        grid: { x: 0, y: 0, w: 12, h: 12 },
        bundleId: block.bundleId,
        bundleSha: block.bundleSha,
        datasets: block.datasets,
        refreshMs: block.refreshMs,
      }}
    />
  );
}
