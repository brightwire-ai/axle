import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { listPublicDashboards } from '@/lib/dashboards/store';
import { signedInRouteFailure } from '@/lib/route-errors';

export const dynamic = 'force-dynamic';

function gate() {
  return process.env.FEATURE_DASHBOARDS === 'true';
}

/**
 * GET /api/dashboards/public/list — admin-only audit of public share links
 * for THIS spoke. Not under /api/public (requires session).
 */
export async function GET() {
  if (!gate()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAdmin(user)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const items = await listPublicDashboards();
    return NextResponse.json({ items });
  } catch (e) {
    return signedInRouteFailure(e, {
      status: 500,
      error: 'List failed',
      logLabel: 'public dashboard list failed',
    });
  }
}
