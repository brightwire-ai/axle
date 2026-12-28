import type { DataSourceRef } from './types';

export interface FetchDataSourceOptions {
  /** When set, query via the public token-gated API instead of the authed path. */
  publicToken?: string;
}

/**
 * Resolve a panel's dataSource ref by querying the dataset query API.
 * Returns the aggregated rows DuckDB produced server-side. Client-safe (uses
 * fetch); the heavy lifting (SQL, GCS read) stays on the server.
 *
 * Authed path: POST /api/datasets/<ref>/query
 * Public path: POST /api/public/datasets/<ref>/query + x-pulse-share-token
 */
export async function fetchDataSourceRows(
  ds: DataSourceRef,
  opts?: FetchDataSourceOptions,
): Promise<Record<string, unknown>[]> {
  const publicToken = opts?.publicToken;
  const url = publicToken
    ? `/api/public/datasets/${encodeURIComponent(ds.ref)}/query`
    : `/api/datasets/${encodeURIComponent(ds.ref)}/query`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (publicToken) {
    headers['x-pulse-share-token'] = publicToken;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(ds.query),
  });
  if (!res.ok) {
    let msg = `query failed (HTTP ${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  const body = await res.json();
  return (body.rows ?? []) as Record<string, unknown>[];
}
