/**
 * Standalone kiosk host page + dataset bridge.
 *
 * An html-kiosk bundle gets its data through a postMessage bridge answered by
 * the host page (components/dashboards/panels/html-kiosk-panel.tsx). On a
 * public host wired with edge.rewrites the bundle is the top-level page and
 * there is no host, so init never arrives and the bundle parks on its
 * "waiting for the data bridge" fallback. The middleware sends the
 * trailing-slash bundle root (the edge.rewrites shape) here: this module
 * serves a minimal host page that embeds the bundle in the same sandboxed
 * iframe and answers its bridge messages itself, and answers the dataset
 * batch POST the host page relays.
 *
 * Data boundary: the bridge answers only datasets whose manifest carries
 * publicSafe: true (the same opt-in the token-gated public batch route
 * enforces), sequentially, rate-limited, byte-capped. It holds no dashboard,
 * token, or session state, and the bundle id never interpolates into the
 * host page's script.
 */
import { createHash } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { isDatasetPubliclyReadable } from './datasets/audience';
import { runStructuredQuery, type StructuredQuery } from './datasets/duck';
import type { DatasetFormat } from './datasets/manifest';
import { getDatasetManifest, getDatasetSource } from './datasets/resolve';
import { BUNDLE_ID_RE, readKioskFile } from './kiosk';
import { isDashboardsEnabled } from './modules';
import { takeToken } from './public-rate-limit';
import { enforceResultByteCap, publicError, publicJson, withTimeout } from './public-response';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from './request-body-limit';

const BRIDGE_TIMEOUT_MS = 45_000;
const BRIDGE_MAX_BATCH = 8;
const DATASET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Exact text embedded between <script> and </script> on the host page.
 * Hashed once at module load so the CSP sha256 source cannot drift from the HTML.
 */
const HOST_PAGE_SCRIPT = `
(function () {
  var frame = document.getElementById('k');
  var REFRESH_MS = 30000;
  function post(msg) {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage(msg, '*');
  }
  window.addEventListener('message', function (event) {
    if (!frame || event.source !== frame.contentWindow) return;
    var d = event.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'pulse-kiosk-ready') {
      post({ type: 'pulse-kiosk-init', datasets: [], refreshMs: REFRESH_MS, panelId: 'standalone' });
      return;
    }
    if (d.type === 'pulse-kiosk-height') {
      var h = d.height;
      if (typeof h === 'number' && isFinite(h) && h > 100) {
        frame.style.height = Math.min(Math.max(Math.ceil(h), 400), 12000) + 'px';
      }
      return;
    }
    if (d.type === 'pulse-kiosk-batch-request') {
      if (typeof d.requestId !== 'string' || !Array.isArray(d.queries)) return;
      fetch('api/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: d.queries }),
      })
        .then(function (res) {
          return res.json().then(function (body) { return { status: res.status, body: body }; });
        })
        .then(function (r) {
          if (r.status === 200 && r.body && r.body.results) {
            post({ type: 'pulse-kiosk-batch-response', requestId: d.requestId, ok: true, results: r.body.results });
          } else {
            post({ type: 'pulse-kiosk-batch-response', requestId: d.requestId, ok: false, error: (r.body && r.body.error) || ('HTTP ' + r.status) });
          }
        })
        .catch(function (e) {
          post({ type: 'pulse-kiosk-batch-response', requestId: d.requestId, ok: false, error: String(e) });
        });
    }
  });
  setInterval(function () { post({ type: 'pulse-kiosk-refresh' }); }, REFRESH_MS);
})();
`;

const HOST_PAGE_SCRIPT_SHA256 = createHash('sha256').update(HOST_PAGE_SCRIPT).digest('base64');
const HOST_PAGE_CSP = `default-src 'none'; script-src 'sha256-${HOST_PAGE_SCRIPT_SHA256}'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'`;

/** The host page is static text; the bundle id reaches it only as the title. */
function hostPageHtml(bundleId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${bundleId}</title>
<style>html,body{margin:0;padding:0;background:#faf8f4}#k{display:block;width:100%;border:0;height:100vh}</style>
</head>
<body>
<iframe id="k" src="index.html" sandbox="allow-scripts" referrerpolicy="no-referrer" scrolling="no"></iframe>
<script>${HOST_PAGE_SCRIPT}</script>
</body>
</html>`;
}

/** GET the standalone host page for a bundle (the middleware-rewritten root). */
export async function serveKioskHostPage(bundleId: string): Promise<NextResponse> {
  if (!isDashboardsEnabled()) return new NextResponse(null, { status: 404 });
  if (!BUNDLE_ID_RE.test(bundleId)) return new NextResponse(null, { status: 404 });
  const hit = await readKioskFile({ bundleId, file: 'index.html' });
  if (!hit) return new NextResponse(null, { status: 404 });
  return new NextResponse(hostPageHtml(bundleId), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': HOST_PAGE_CSP,
    },
  });
}

function clientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]?.trim() || 'unknown';
  return req.headers.get('x-real-ip') || 'unknown';
}

type BridgeItem = { dataset: string; query: StructuredQuery };

/**
 * POST the dataset batch the host page relays from the bundle. Mirrors the
 * token-gated public batch route (app/api/public/datasets/batch) minus the
 * share token: the allowlist is each manifest's publicSafe flag.
 */
export async function handleKioskBridgePost(
  req: NextRequest,
  bundleId: string,
): Promise<NextResponse> {
  if (!isDashboardsEnabled()) return publicError(404, 'Not found');
  if (!BUNDLE_ID_RE.test(bundleId)) return publicError(404, 'Not found');

  let body: Record<string, unknown>;
  try {
    body = (await readJsonLimited(req, BODY_LIMITS.kioskBridge)) as Record<string, unknown>;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return publicError(413, 'Invalid request');
    }
    return publicError(400, 'Invalid request');
  }

  const rl = takeToken(`kiosk-bridge:${clientIp(req)}`, {
    capacity: 10,
    refillPerMs: 10 / 60_000,
  });
  if (!rl.allowed) return publicError(429, 'Too many requests');

  const rawItems = body.queries;
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > BRIDGE_MAX_BATCH) {
    return publicError(400, 'Invalid request');
  }

  const items: BridgeItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') return publicError(400, 'Invalid request');
    const dataset = (raw as { dataset?: unknown }).dataset;
    const query = (raw as { query?: unknown }).query;
    if (typeof dataset !== 'string' || !DATASET_NAME_RE.test(dataset)) {
      return publicError(400, 'Invalid request');
    }
    if (
      !query ||
      typeof query !== 'object' ||
      !Array.isArray((query as StructuredQuery).select) ||
      (query as StructuredQuery).select.length === 0
    ) {
      return publicError(400, 'Invalid request');
    }
    items.push({ dataset, query: query as StructuredQuery });
  }

  try {
    const results = await withTimeout(
      (async () => {
        const unique = [...new Set(items.map((i) => i.dataset))];
        const sources = new Map<
          string,
          { format: DatasetFormat; sourceUrl: string; accessToken: string }
        >();
        let sharedToken = '';
        for (const name of unique) {
          const manifest = await getDatasetManifest(name);
          if (!manifest) {
            throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
          }
          if (!isDatasetPubliclyReadable(manifest)) {
            throw Object.assign(new Error('forbidden'), { code: 'FORBIDDEN' });
          }
          const src = await getDatasetSource(manifest);
          if (!sharedToken) sharedToken = src.accessToken;
          sources.set(name, {
            format: manifest.format,
            sourceUrl: src.sourceUrl,
            accessToken: sharedToken || src.accessToken,
          });
        }
        const out: Record<string, { rows: Record<string, unknown>[]; rowCount: number }> = {};
        for (const item of items) {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const src = sources.get(item.dataset)!;
          const rows = await runStructuredQuery(src.sourceUrl, src.format, item.query, {
            accessToken: src.accessToken,
          });
          out[item.dataset] = { rows, rowCount: rows.length };
        }
        return out;
      })(),
      BRIDGE_TIMEOUT_MS,
      'kiosk bridge batch',
    );
    const capped = enforceResultByteCap({ results });
    if (!capped.ok) return publicError(500, 'Query failed');
    return publicJson(capped.body);
  } catch (e) {
    // Safe-by-construction log: event tag, bundle, dataset names and the
    // error's class/code only. Never e.message — DuckDB/httpfs and the GCS
    // client put object paths, query text and token material in messages.
    const errName = e instanceof Error ? e.name : typeof e;
    const errCode = (e as { code?: string } | null)?.code ?? '';
    console.error(
      `kiosk-bridge batch failed bundle=${bundleId} datasets=${items
        .map((i) => i.dataset)
        .join(',')} errorName=${errName} errorCode=${errCode}`,
    );
    if (e instanceof Error && e.name === 'TimeoutError') {
      return publicError(504, 'Timeout');
    }
    const code = (e as { code?: string } | null)?.code ?? errCode;
    if (code === 'FORBIDDEN') return publicError(403, 'Forbidden');
    if (code === 'NOT_FOUND') return publicError(404, 'Not found');
    return publicError(500, 'Query failed');
  }
}
