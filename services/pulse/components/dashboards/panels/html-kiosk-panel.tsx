'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePublicShareToken } from '@/components/dashboards/public-share-context';
import type { HtmlKioskPanel } from '@/lib/dashboards/types';
import { BUNDLE_ID_RE, BUNDLE_SHA_RE, kioskSrc } from '@/lib/kiosk-paths';

type KioskRequestMessage = {
  type: 'pulse-kiosk-request';
  requestId: string;
  dataset: string;
  query?: Record<string, unknown>;
};

type KioskBatchRequestMessage = {
  type: 'pulse-kiosk-batch-request';
  requestId: string;
  queries: { dataset: string; query?: Record<string, unknown> }[];
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function publicBatchQuery(
  token: string | null,
  queries: { dataset: string; query: Record<string, unknown> }[],
): Promise<Record<string, { rows: Record<string, unknown>[]; rowCount: number }>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) headers['x-pulse-share-token'] = token;

  // Authed path falls back to sequential single-dataset queries if no public token.
  if (!token) {
    const out: Record<string, { rows: Record<string, unknown>[]; rowCount: number }> = {};
    for (const q of queries) {
      const res = await fetch(`/api/datasets/${encodeURIComponent(q.dataset)}/query`, {
        method: 'POST',
        headers,
        body: JSON.stringify(q.query),
      });
      if (!res.ok) {
        throw new Error(`query failed (HTTP ${res.status})`);
      }
      const body = await res.json();
      out[q.dataset] = {
        rows: (body.rows ?? []) as Record<string, unknown>[],
        rowCount: body.rowCount ?? body.rows?.length ?? 0,
      };
    }
    return out;
  }

  const res = await fetch('/api/public/datasets/batch', {
    method: 'POST',
    headers,
    body: JSON.stringify({ queries }),
  });
  if (!res.ok) {
    let msg = `batch query failed (HTTP ${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  const body = await res.json();
  return (body.results ?? {}) as Record<
    string,
    { rows: Record<string, unknown>[]; rowCount: number }
  >;
}

/**
 * Sandboxed HTML kiosk panel.
 *
 * Parent owns all dataset I/O. Prefer one batch request from the child so we
 * pay WI token + dashboard allowlist cost once. Iframe is height-synced to
 * content so only the page (not nested iframe) scrolls.
 */
export function HtmlKioskPanelView({ panel }: { panel: HtmlKioskPanel }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const publicToken = usePublicShareToken();
  const [error, setError] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState<number>(720);

  const allowed = useMemo(() => new Set(panel.datasets), [panel.datasets]);
  const bundleOk =
    BUNDLE_ID_RE.test(panel.bundleId) &&
    (panel.bundleSha === undefined || BUNDLE_SHA_RE.test(panel.bundleSha));
  const src = bundleOk ? kioskSrc(panel.bundleId, panel.bundleSha) : '';
  const refreshMs =
    typeof panel.refreshMs === 'number' && Number.isFinite(panel.refreshMs)
      ? panel.refreshMs
      : 30_000;

  const postToChild = useCallback((payload: unknown) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(payload, '*');
  }, []);

  const defaultQuery = { select: [{ col: 'as_of' }], limit: 1 };

  // biome-ignore lint/correctness/useExhaustiveDependencies: hook dependency list is existing behavior
  const fulfillOne = useCallback(
    async (msg: KioskRequestMessage) => {
      if (!allowed.has(msg.dataset)) {
        postToChild({
          type: 'pulse-kiosk-response',
          requestId: msg.requestId,
          ok: false,
          error: 'dataset not allowed for this panel',
        });
        return;
      }
      try {
        const results = await publicBatchQuery(publicToken, [
          {
            dataset: msg.dataset,
            query: msg.query && isRecord(msg.query) ? msg.query : defaultQuery,
          },
        ]);
        const hit = results[msg.dataset];
        postToChild({
          type: 'pulse-kiosk-response',
          requestId: msg.requestId,
          ok: true,
          dataset: msg.dataset,
          rows: hit?.rows ?? [],
        });
      } catch (e) {
        postToChild({
          type: 'pulse-kiosk-response',
          requestId: msg.requestId,
          ok: false,
          error: e instanceof Error ? e.message : 'query failed',
        });
      }
    },
    [allowed, postToChild, publicToken],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: hook dependency list is existing behavior
  const fulfillBatch = useCallback(
    async (msg: KioskBatchRequestMessage) => {
      const queries: { dataset: string; query: Record<string, unknown> }[] = [];
      for (const q of msg.queries || []) {
        if (typeof q.dataset !== 'string' || !allowed.has(q.dataset)) {
          postToChild({
            type: 'pulse-kiosk-batch-response',
            requestId: msg.requestId,
            ok: false,
            error: `dataset not allowed: ${String(q.dataset)}`,
          });
          return;
        }
        queries.push({
          dataset: q.dataset,
          query: q.query && isRecord(q.query) ? q.query : defaultQuery,
        });
      }
      try {
        const results = await publicBatchQuery(publicToken, queries);
        postToChild({
          type: 'pulse-kiosk-batch-response',
          requestId: msg.requestId,
          ok: true,
          results,
        });
      } catch (e) {
        postToChild({
          type: 'pulse-kiosk-batch-response',
          requestId: msg.requestId,
          ok: false,
          error: e instanceof Error ? e.message : 'batch query failed',
        });
      }
    },
    [allowed, postToChild, publicToken],
  );

  useEffect(() => {
    if (!bundleOk) {
      setError('Invalid kiosk bundleId');
      return;
    }
    setError(null);

    function onMessage(event: MessageEvent) {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data;
      if (!isRecord(data) || typeof data.type !== 'string') return;

      if (data.type === 'pulse-kiosk-ready') {
        postToChild({
          type: 'pulse-kiosk-init',
          datasets: panel.datasets,
          refreshMs,
          panelId: panel.id,
        });
        return;
      }

      if (data.type === 'pulse-kiosk-height') {
        const h = data.height;
        if (typeof h === 'number' && Number.isFinite(h) && h > 100) {
          // Cap absurd values; allow tall kiosk content to expand the page.
          setFrameHeight(Math.min(Math.max(Math.ceil(h), 400), 12000));
        }
        return;
      }

      if (data.type === 'pulse-kiosk-request') {
        const requestId = data.requestId;
        const dataset = data.dataset;
        if (typeof requestId !== 'string' || typeof dataset !== 'string') return;
        void fulfillOne({
          type: 'pulse-kiosk-request',
          requestId,
          dataset,
          query: isRecord(data.query) ? data.query : undefined,
        });
        return;
      }

      if (data.type === 'pulse-kiosk-batch-request') {
        const requestId = data.requestId;
        if (typeof requestId !== 'string' || !Array.isArray(data.queries)) return;
        void fulfillBatch({
          type: 'pulse-kiosk-batch-request',
          requestId,
          queries: data.queries as {
            dataset: string;
            query?: Record<string, unknown>;
          }[],
        });
      }
    }

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [bundleOk, fulfillBatch, fulfillOne, panel.datasets, panel.id, postToChild, refreshMs]);

  useEffect(() => {
    if (!bundleOk) return;
    const id = window.setInterval(() => {
      postToChild({ type: 'pulse-kiosk-refresh' });
    }, refreshMs);
    return () => window.clearInterval(id);
  }, [bundleOk, postToChild, refreshMs]);

  if (error) {
    return <div className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>;
  }

  return (
    <div className="html-kiosk-frame w-full overflow-hidden">
      <iframe
        ref={iframeRef}
        title={panel.title || 'HTML kiosk'}
        src={src}
        style={{ height: frameHeight }}
        className="block w-full border-0 bg-[var(--bg,#faf8f4)]"
        // Scripts only — no same-origin (opaque origin), no forms/top-nav/popups.
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        scrolling="no"
      />
    </div>
  );
}
