import type { NextRequest } from 'next/server';
import { extractDatasetRefs, isDatasetAllowed } from '@/lib/dashboards/public-allowlist';
import { getPublicDashboard, isValidShareToken } from '@/lib/dashboards/store';
import { isDatasetPubliclyReadable } from '@/lib/datasets/audience';
import type { StructuredQuery } from '@/lib/datasets/duck';
import { getDatasetManifest } from '@/lib/datasets/resolve';
import { runNamedDatasetQuery } from '@/lib/datasets/run-structured-query';
import { takeToken } from '@/lib/public-rate-limit';
import { enforceResultByteCap, publicError, publicJson, withTimeout } from '@/lib/public-response';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

export { extractDatasetRefs, isDatasetAllowed };

/** Dataset name path segment — tight allowlist before any GCS touch. */
export const DATASET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const QUERY_TIMEOUT_MS = 25_000;

function clientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]?.trim() || 'unknown';
  return req.headers.get('x-real-ip') || 'unknown';
}

/**
 * Public dataset query — no session.
 * Requires share token (body.token or x-pulse-share-token) and only allows
 * dataset names referenced by that public dashboard's panels AND publicSafe
 * with unrestricted audience.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  if (process.env.FEATURE_PUBLIC_DASHBOARDS !== 'true') {
    return publicError(404, 'Not found');
  }

  const { name } = await params;
  if (!name || !DATASET_NAME_RE.test(name)) {
    return publicError(400, 'Invalid request');
  }

  let body: Record<string, unknown>;
  try {
    body = (await readJsonLimited(req, BODY_LIMITS.datasetQuery)) as Record<string, unknown>;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return publicError(413, 'Invalid request');
    }
    return publicError(400, 'Invalid request');
  }

  const headerToken = req.headers.get('x-pulse-share-token');
  const bodyToken = typeof body.token === 'string' ? (body.token as string) : undefined;
  const token = (headerToken || bodyToken || '').trim();
  if (!token) {
    return publicError(401, 'Unauthorized');
  }
  if (!isValidShareToken(token)) {
    // Avoid token-shape oracle: treat bad shape like missing/invalid.
    return publicError(404, 'Not found');
  }

  // Soft rate limit per token (+ IP) — best-effort in-process bucket.
  const rl = takeToken(`pubq:${token}:${clientIp(req)}`, {
    capacity: 30,
    refillPerMs: 30 / 60_000,
  });
  if (!rl.allowed) {
    return publicError(429, 'Too many requests');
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
    // 404 not 403 — don't confirm token validity shape differences.
    return publicError(404, 'Not found');
  }

  if (!isDatasetAllowed(dashboard, name)) {
    return publicError(403, 'Forbidden');
  }

  // Defense in depth: re-check publicSafe and unrestricted audience even though mint enforces it.
  try {
    const manifest = await getDatasetManifest(name);
    if (!isDatasetPubliclyReadable(manifest)) {
      return publicError(403, 'Forbidden');
    }
  } catch {
    return publicError(500, 'Query failed');
  }

  // Strip token from the structured query payload before DuckDB.
  const { token: _t, ...queryFields } = body;
  const query = queryFields as unknown as StructuredQuery;
  if (!query || !Array.isArray(query.select) || query.select.length === 0) {
    return publicError(400, 'Invalid request');
  }

  try {
    const result = await withTimeout(
      runNamedDatasetQuery(name, query, { publicAccess: true }),
      QUERY_TIMEOUT_MS,
      'public query',
    );
    if (!result.ok) {
      if ('forbidden' in result && result.forbidden) {
        return publicError(403, 'Forbidden');
      }
      return publicError(404, 'Not found');
    }
    const payload = {
      name: result.name,
      rows: result.rows,
      rowCount: result.rowCount,
    };
    const capped = enforceResultByteCap(payload);
    if (!capped.ok) {
      return publicError(500, 'Query failed');
    }
    return publicJson(capped.body);
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') {
      return publicError(504, 'Timeout');
    }
    // Never echo exception messages (may contain paths / internal detail).
    return publicError(500, 'Query failed');
  }
}
