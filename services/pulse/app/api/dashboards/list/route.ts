import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { listDashboards } from '@/lib/dashboards/store';
import { TenantIdentityError } from '@/lib/objects';
import { signedInRouteFailure } from '@/lib/route-errors';

export const dynamic = 'force-dynamic';

/** List dashboards visible to the caller: all shared + the caller's own private. */
export async function GET() {
  if (process.env.FEATURE_DASHBOARDS !== 'true') {
    return NextResponse.json({ error: 'Not enabled' }, { status: 404 });
  }
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { items, sections } = await listDashboards(user.id);
    return NextResponse.json({ items, sections });
  } catch (e) {
    const status = e instanceof TenantIdentityError ? 503 : 500;
    const res = signedInRouteFailure(e, {
      status,
      error: 'List failed',
      logLabel: 'dashboard list failed',
    });
    const body = await res.json();
    return NextResponse.json({ ...body, items: [], sections: [] }, { status });
  }
}
