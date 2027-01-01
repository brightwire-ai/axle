import type { NextRequest } from 'next/server';
import { isDatasetAllowed } from '@/lib/dashboards/public-allowlist';
import { getPublicDashboard, isValidShareToken } from '@/lib/dashboards/store';
import { isDatasetPubliclyReadable } from '@/lib/datasets/audience';
import { runStructuredQuery, type StructuredQuery } from '@/lib/datasets/duck';
import type { DatasetFormat } from '@/lib/datasets/manifest';
import { getDatasetManifest, getDatasetSource } from '@/lib/datasets/resolve';
import { takeToken } from '@/lib/public-rate-limit';
import { enforceResultByteCap, publicError, publicJson, withTimeout } from '@/lib/public-response';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const DATASET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BATCH_TIMEOUT_MS = 45_000;
const MAX_BATCH = 8;

function clientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]?.trim() || 'unknown';
  return req.headers.get('x-real-ip') || 'unknown';
}

type BatchItem = {
  dataset: string;
  query: StructuredQuery;
};

/**
 * Public multi-dataset query — one token check, one dashboard load, one WI
 * access token, then N DuckDB structured queries.
 *
 * Bottleneck on the kiosk path was 5× (GCS manifest + WI token + cold DuckDB
 * httpfs) sequential round-trips. Batch collapses auth/setup overhead.
 */
export async function POST(req: NextRequest) {
  if (process.env.FEATURE_PUBLIC_DASHBOARDS !== 'true') {
    return publicError(404, 'Not found');
  }

  let body: Record<string, unknown>;
  try {
    body = (await readJsonLimited(req, BODY_LIMITS.datasetBatch)) as Record<string, unknown>;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return publicError(413, 'Invalid request');
    }
    return publicError(400, 'Invalid request');
  }

  const headerToken = req.headers.get('x-pulse-share-token');
  const bodyToken = typeof body.token === 'string' ? (body.token as string) : undefined;
  const token = (headerToken || bodyToken || '').trim();
  if (!token || !isValidShareToken(token)) {
    return publicError(404, 'Not found');
  }

  const rl = takeToken(`pubqb:${token}:${clientIp(req)}`, {
    capacity: 10,
    refillPerMs: 10 / 60_000,
  });
  if (!rl.allowed) {
    return publicError(429, 'Too many requests');
  }

  const rawItems = body.queries;
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_BATCH) {
    return publicError(400, 'Invalid request');
  }

  const items: BatchItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') {
      return publicError(400, 'Invalid request');
    }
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

  // biome-ignore lint/suspicious/noImplicitAnyLet: inferred any is existing; annotating changes types
  let dashboard;
  try {
    dashboard = await getPublicDashboard(token);
  } catch {
    return publicError(500, 'Query failed');
  }
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!dashboard || dashboard.visibility !== 'public') {
    return publicError(404, 'Not found');
  }

  // All datasets must be on the dashboard allowlist + publicSafe + unrestricted audience.
  for (const item of items) {
    if (!isDatasetAllowed(dashboard, item.dataset)) {
      return publicError(403, 'Forbidden');
    }
  }

  try {
    const result = await withTimeout(
      (async () => {
        // Resolve manifests + sources once per unique dataset name.
        const unique = [...new Set(items.map((i) => i.dataset))];
        const sources = new Map<
          string,
          { format: DatasetFormat; sourceUrl: string; accessToken: string }
        >();

        // Single WI token for the whole batch (getDatasetSource fetches token
        // each call — share the first token across all sources).
        let sharedToken = '';
        for (const name of unique) {
          const manifest = await getDatasetManifest(name);
          if (!manifest || !isDatasetPubliclyReadable(manifest)) {
            throw Object.assign(new Error('forbidden'), { code: 'FORBIDDEN' });
          }
          const src = await getDatasetSource(manifest);
          if (!sharedToken) sharedToken = src.accessToken;
          sources.set(name, {
            format: manifest.format as DatasetFormat,
            sourceUrl: src.sourceUrl,
            accessToken: sharedToken || src.accessToken,
          });
        }

        // Sequential DuckDB opens. Parallel 5× httpfs on a 500m CPU / 1Gi
        // spoke pod pegged CPU and tripped the 30s LB timeout. Shared setup
        // (dashboard + WI token + manifests) still removes the old 5× tax.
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
      BATCH_TIMEOUT_MS,
      'public batch query',
    );

    const payload = { results: result };
    const capped = enforceResultByteCap(payload);
    if (!capped.ok) {
      return publicError(500, 'Query failed');
    }
    return publicJson(capped.body);
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') {
      return publicError(504, 'Timeout');
    }
    if (e && typeof e === 'object' && (e as { code?: string }).code === 'FORBIDDEN') {
      return publicError(403, 'Forbidden');
    }
    return publicError(500, 'Query failed');
  }
}
