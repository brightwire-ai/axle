import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { extractDatasetRefs } from '@/lib/dashboards/public-allowlist';
import { mintShareToken } from '@/lib/dashboards/share-token';
import { getDashboard, putPublicDashboard } from '@/lib/dashboards/store';
import type { DashboardSpec } from '@/lib/dashboards/types';
import { normalizeDashboardInput, validateDashboard } from '@/lib/dashboards/validate';
import { isDatasetPubliclyReadable } from '@/lib/datasets/audience';
import { getDatasetManifest } from '@/lib/datasets/resolve';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';
import { signedInRouteFailure } from '@/lib/route-errors';

export const dynamic = 'force-dynamic';

function gate() {
  // Minting a public share requires the public-dashboards feature to be enabled
  // on this spoke — otherwise the resulting /public/d/<token> route would 404.
  return (
    process.env.FEATURE_DASHBOARDS === 'true' && process.env.FEATURE_PUBLIC_DASHBOARDS === 'true'
  );
}

async function requireAdmin(): Promise<{ user: PulseUser } | { error: NextResponse }> {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    return {
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    };
  }
  if (!isAdmin(user)) {
    return {
      error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    };
  }
  return { user };
}

/**
 * POST /api/dashboards/public/mint — admin-only.
 * Body: { section, id } (load existing shared/private) OR { spec }.
 * Requires every bound dataset publicSafe===true and unrestricted audience.
 */
export async function POST(req: NextRequest) {
  if (!gate()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const authz = await requireAdmin();
  if ('error' in authz) return authz.error;
  const { user } = authz;

  let body: Record<string, unknown>;
  try {
    body = (await readJsonLimited(req, BODY_LIMITS.dashboardPut)) as Record<string, unknown>;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  let base: DashboardSpec | null = null;

  if (body.spec && typeof body.spec === 'object') {
    base = normalizeDashboardInput(
      body.spec as DashboardSpec & Record<string, unknown>,
    ) as DashboardSpec;
  } else if (
    typeof body.section === 'string' &&
    typeof body.id === 'string' &&
    body.section &&
    body.id
  ) {
    // Prefer shared, then caller's private.
    const shared = await getDashboard('shared', body.section, body.id, user.id);
    const priv = shared ? null : await getDashboard('private', body.section, body.id, user.id);
    const found = shared || priv;
    if (!found) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    if (found.schema === 'pulse.dashboard.v2') {
      // Public documents wait for server-side publicSafe resolution (Phase 2).
      return NextResponse.json(
        { error: 'pulse.dashboard.v2 documents cannot be minted public yet' },
        { status: 422 },
      );
    }
    base = found;
  } else {
    return NextResponse.json(
      { error: 'body must include {section,id} or {spec}' },
      { status: 400 },
    );
  }

  // Every bound dataset must be explicitly publicSafe and must not have a restricted audience.
  const refs = [...extractDatasetRefs(base)];
  const offending: string[] = [];
  for (const name of refs) {
    const manifest = await getDatasetManifest(name);
    if (!isDatasetPubliclyReadable(manifest)) {
      offending.push(name);
    }
  }
  if (offending.length) {
    return NextResponse.json(
      {
        error: 'one or more datasets are not publicSafe',
        offending,
      },
      { status: 422 },
    );
  }

  const token = mintShareToken();
  const now = new Date().toISOString();
  const publicSpec: DashboardSpec = {
    ...base,
    visibility: 'public',
    shareToken: token,
    publicMeta: {
      mintedBy: user.id || user.email || 'admin',
      mintedAt: now,
    },
  };
  // Owner is not used for public access control.
  delete (publicSpec as { owner?: string }).owner;

  const errors = validateDashboard(publicSpec);
  if (errors.length) {
    return NextResponse.json({ error: 'Invalid dashboard', validation: errors }, { status: 422 });
  }

  try {
    await putPublicDashboard(publicSpec);
  } catch (e) {
    const validation = (e as { validation?: string[] }).validation;
    if (validation) {
      return NextResponse.json({ error: 'Invalid dashboard', validation }, { status: 422 });
    }
    return signedInRouteFailure(e, {
      status: 500,
      error: 'Mint failed',
      logLabel: 'dashboard mint failed',
    });
  }

  console.log(
    JSON.stringify({
      evt: 'public_dashboard_mint',
      actor: user.id || user.email || 'unknown',
      token,
      section: publicSpec.section,
      id: publicSpec.id,
      ts: now,
    }),
  );

  return NextResponse.json({
    token,
    url: `/public/d/${token}`,
  });
}
