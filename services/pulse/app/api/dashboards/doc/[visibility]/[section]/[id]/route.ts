import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { getDefaultHubDashboard } from '@/lib/dashboards/defaults';
import { deleteDashboard, getDashboard, putDashboard } from '@/lib/dashboards/store';
import type { DashboardSpec } from '@/lib/dashboards/types';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';
import { signedInRouteFailure } from '@/lib/route-errors';

export const dynamic = 'force-dynamic';

type Params = { visibility: string; section: string; id: string };

function gate() {
  return process.env.FEATURE_DASHBOARDS === 'true';
}

async function requireUser() {
  const session = await auth();
  return session?.user as PulseUser | undefined;
}

/** Read one dashboard. Shared → any signed-in user; private → owner only. */
export async function GET(_req: NextRequest, { params }: { params: Promise<Params> }) {
  if (!gate()) return NextResponse.json({ error: 'Not enabled' }, { status: 404 });
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { visibility, section, id } = await params;
  if (visibility !== 'shared' && visibility !== 'private') {
    return NextResponse.json({ error: 'bad visibility' }, { status: 400 });
  }
  try {
    const spec = await getDashboard(visibility, section, id, user.id);
    if (!spec) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (spec.visibility === 'private' && spec.owner !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    return NextResponse.json({ dashboard: spec });
  } catch (e) {
    return signedInRouteFailure(e, {
      status: 500,
      error: 'Read failed',
      logLabel: 'dashboard read failed',
    });
  }
}

/**
 * Create/update a dashboard. Author policy (Phase 1): admins may write shared;
 * any signed-in user may write their OWN private dashboards.
 * Body = the full DashboardSpec; path params must match the body.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<Params> }) {
  if (!gate()) return NextResponse.json({ error: 'Not enabled' }, { status: 404 });
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { visibility, section, id } = await params;
  let body: DashboardSpec;
  try {
    body = (await readJsonLimited(req, BODY_LIMITS.dashboardPut)) as DashboardSpec;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  // Public visibility is mint-only — never via this authed write path.
  if (visibility === 'public' || (body as { visibility?: string }).visibility === 'public') {
    return NextResponse.json(
      {
        error: 'public dashboards must be created via POST /api/dashboards/public/mint',
      },
      { status: 403 },
    );
  }

  if (visibility !== 'shared' && visibility !== 'private') {
    return NextResponse.json({ error: 'bad visibility' }, { status: 400 });
  }

  if (body.visibility !== visibility || body.section !== section || body.id !== id) {
    return NextResponse.json(
      { error: 'path params must match dashboard id/section/visibility' },
      { status: 400 },
    );
  }

  // Authorization
  if (visibility === 'shared' && !isAdmin(user)) {
    return NextResponse.json(
      { error: 'only pulse-admin can write shared dashboards' },
      { status: 403 },
    );
  }
  if (visibility === 'private') {
    // force ownership to the caller; cannot write someone else's private doc
    body.owner = user.id;
  }

  try {
    const saved = await putDashboard(body, user.id);
    return NextResponse.json({ dashboard: saved });
  } catch (e) {
    const conflict = (e as { conflict?: boolean }).conflict === true;
    if (conflict) {
      console.error(
        `dashboard write conflict: ${e instanceof Error ? e.message : 'version conflict'}`,
      );
      return NextResponse.json({ error: 'Dashboard was updated concurrently' }, { status: 409 });
    }
    const validation = (e as { validation?: string[] }).validation;
    if (validation) {
      return NextResponse.json({ error: 'Invalid dashboard', validation }, { status: 422 });
    }
    return signedInRouteFailure(e, {
      status: 500,
      error: 'Write failed',
      logLabel: 'dashboard write failed',
    });
  }
}

/** Delete. Admins may delete shared; owners may delete their own private. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<Params> }) {
  if (!gate()) return NextResponse.json({ error: 'Not enabled' }, { status: 404 });
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { visibility, section, id } = await params;
  if (visibility !== 'shared' && visibility !== 'private') {
    return NextResponse.json({ error: 'bad visibility' }, { status: 400 });
  }
  if (visibility === 'shared' && !isAdmin(user)) {
    return NextResponse.json(
      { error: 'only pulse-admin can delete shared dashboards' },
      { status: 403 },
    );
  }
  try {
    const ok = await deleteDashboard(visibility, section, id, user.id);
    if (!ok) {
      if (visibility === 'shared' && getDefaultHubDashboard(section, id)) {
        return NextResponse.json(
          {
            error:
              'Built-in default dashboards cannot be deleted; save a custom version to override.',
          },
          { status: 405 },
        );
      }
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return signedInRouteFailure(e, {
      status: 500,
      error: 'Delete failed',
      logLabel: 'dashboard delete failed',
    });
  }
}
