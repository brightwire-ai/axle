import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import type { StructuredQuery } from '@/lib/datasets/duck';
import { runNamedDatasetQuery } from '@/lib/datasets/run-structured-query';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';
import { signedInRouteFailure } from '@/lib/route-errors';

export const dynamic = 'force-dynamic';

/**
 * Query a dataset with a STRUCTURED query (no raw client SQL). Resolves the
 * dataset manifest, mints a signed URL for its latest data object, and runs the
 * query in embedded DuckDB. Returns aggregated rows.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  if (process.env.FEATURE_DASHBOARDS !== 'true') {
    return NextResponse.json({ error: 'Not enabled' }, { status: 404 });
  }
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { name } = await params;

  let query: StructuredQuery;
  try {
    query = (await readJsonLimited(req, BODY_LIMITS.datasetQuery)) as StructuredQuery;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  if (!query || !Array.isArray(query.select) || query.select.length === 0) {
    return NextResponse.json({ error: 'select must be a non-empty array' }, { status: 400 });
  }

  try {
    const result = await runNamedDatasetQuery(name, query, { user });
    if (!result.ok) {
      if ('forbidden' in result && result.forbidden) {
        return NextResponse.json(
          {
            error: 'Forbidden: you do not have access to this dataset',
            code: result.code,
          },
          { status: 403 },
        );
      }
      return NextResponse.json({ error: 'Dataset not found' }, { status: 404 });
    }
    return NextResponse.json({
      name: result.name,
      rows: result.rows,
      rowCount: result.rowCount,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Query failed';
    // bad identifiers / invalid query shape -> 400; everything else 500
    const is400 = /invalid identifier|invalid agg|invalid op|select must/.test(msg);
    return signedInRouteFailure(e, {
      status: is400 ? 400 : 500,
      error: is400 ? 'Invalid query' : 'Query failed',
      logLabel: 'dataset query failed',
    });
  }
}
