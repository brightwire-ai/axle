import type { PulseUser } from '@/lib/auth-types';
import type { StructuredQuery } from '@/lib/datasets/duck';
import { runNamedDatasetQuery } from '@/lib/datasets/run-structured-query';
import { dataSourceKey } from './resolve-key';
import type { DashboardDocV2, DataSourceRef } from './types';
import { walkBlocks } from './types';

/**
 * Server-side data resolution for a v2 document: every dataSource in the
 * document is run once (deduplicated by ref+query) through the unchanged
 * dataset contract (manifest -> audience check -> managed gs:// object -> embedded DuckDB) and
 * handed to the renderer as rows. Errors are per source and never fail the
 * page: the block renders an inline "data unavailable" note instead.
 */

export type Rows = Record<string, unknown>[];
export type Resolved = { rows: Rows } | { error: string };
export type DataMap = Map<string, Resolved>;

export { dataSourceKey } from './resolve-key';

export function collectDataSources(doc: DashboardDocV2): DataSourceRef[] {
  const out = new Map<string, DataSourceRef>();
  const add = (ds?: DataSourceRef) => {
    if (ds) out.set(dataSourceKey(ds), ds);
  };
  add(doc.asOf?.dataSource);
  for (const b of walkBlocks(doc.blocks)) {
    if (b.type === 'chart' || b.type === 'vega' || b.type === 'table') add(b.dataSource);
    if (b.type === 'kpis') for (const t of b.tiles) add(t.dataSource);
  }
  return [...out.values()];
}

export interface ResolveOptions {
  concurrency?: number;
  /** Signed-in caller whose groups/roles are enforced against per-dataset audience policies (PL Q8). */
  user?: PulseUser;
  /** Test seam / public path: supply the query runner. */
  runner?: (
    name: string,
    query: StructuredQuery,
  ) => Promise<
    | { ok: true; rows: Rows }
    | { ok: false; notFound: true }
    | { ok: false; forbidden: true; code?: string }
  >;
}

export async function resolveDocumentData(
  doc: DashboardDocV2,
  opts: ResolveOptions = {},
): Promise<DataMap> {
  const sources = collectDataSources(doc);
  const run =
    opts.runner ??
    ((name: string, query: StructuredQuery) =>
      runNamedDatasetQuery(name, query, { user: opts.user }));
  const limit = Math.max(1, opts.concurrency ?? 4);
  const out: DataMap = new Map();
  let i = 0;
  const worker = async () => {
    while (i < sources.length) {
      const ds = sources[i++];
      const key = dataSourceKey(ds);
      try {
        const r = await run(ds.ref, ds.query as unknown as StructuredQuery);
        if (r.ok) {
          out.set(key, { rows: r.rows });
        } else if ('forbidden' in r && r.forbidden) {
          out.set(key, { error: 'access restricted for this dataset' });
        } else {
          out.set(key, { error: `dataset "${ds.ref}" not found` });
        }
      } catch (e) {
        out.set(key, { error: e instanceof Error ? e.message : 'query failed' });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, sources.length) }, worker));
  return out;
}

/** Plain-object form for passing to client components / tests. */
export function dataMapToObject(map: DataMap): Record<string, Resolved> {
  return Object.fromEntries(map.entries());
}
