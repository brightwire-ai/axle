import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import {
  type BuildAcceptanceLine,
  decideBuildAcceptanceViewer,
  isValidBuildId,
  isValidCommitSha,
} from '@/lib/build-acceptance';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { humanAccessFor } from '@/lib/human/token';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ buildId: string }> };

function acceptanceFailure(e: unknown): NextResponse {
  if (e instanceof ControlApiError) {
    if (e.status === 0) {
      return NextResponse.json(
        { error: 'Control API not configured for this Pulse', pending: true },
        { status: 503 },
      );
    }
    if (e.status === 400 || e.status === 403 || e.status === 404 || e.status === 409) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    const status = e.status === 401 ? 502 : e.status >= 500 ? 502 : e.status;
    return NextResponse.json({ error: `Control API: ${e.message}` }, { status });
  }
  return NextResponse.json(
    { error: e instanceof Error ? e.message : 'Control API call failed' },
    { status: 502 },
  );
}

/**
 * GET /api/builds/:buildId/acceptance (L309 / PL Q5(c)):
 * Reads the current commit-bound acceptance status from Control API and computes whether the
 * signed-in Pulse user may accept this build.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { buildId } = await context.params;
  if (!isValidBuildId(buildId)) {
    return NextResponse.json({ error: 'Invalid buildId' }, { status: 400 });
  }

  const currentCommitSha =
    req.nextUrl.searchParams.get('currentCommitSha') ??
    req.nextUrl.searchParams.get('headSha') ??
    null;
  if (currentCommitSha && !isValidCommitSha(currentCommitSha)) {
    return NextResponse.json({ error: 'Invalid currentCommitSha' }, { status: 400 });
  }
  const requesterParam = req.nextUrl.searchParams.get('requester');

  try {
    const acceptance = await controlApi().getBuildAcceptance(buildId, { currentCommitSha });
    const effectiveRequester = acceptance.requester ?? requesterParam ?? null;
    const viewer = decideBuildAcceptanceViewer(user, effectiveRequester);
    return NextResponse.json({ acceptance, viewer });
  } catch (e) {
    return acceptanceFailure(e);
  }
}

/**
 * POST /api/builds/:buildId/acceptance (L309 / PL Q5(c)):
 * Submits a verified user acceptance bound to the exact commit SHA to Control API's L303 endpoint.
 * User identity always comes from the server-side Auth.js session (never from client body fields).
 */
export async function POST(req: NextRequest, context: RouteContext) {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  if (user.operator === true) {
    return NextResponse.json(
      { error: 'Forbidden: hub admin operator sessions are read-only' },
      { status: 403 },
    );
  }

  const { buildId } = await context.params;
  if (!isValidBuildId(buildId)) {
    return NextResponse.json({ error: 'Invalid buildId' }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const commitSha = typeof body.commitSha === 'string' ? body.commitSha.trim() : '';
  if (!isValidCommitSha(commitSha)) {
    return NextResponse.json(
      { error: 'commitSha must be a 7-40 character hexadecimal git commit SHA' },
      { status: 400 },
    );
  }

  const requester = typeof body.requester === 'string' ? body.requester.trim() : '';
  if (!requester) {
    return NextResponse.json({ error: 'requester is required' }, { status: 400 });
  }

  const viewer = decideBuildAcceptanceViewer(user, requester);
  if (!viewer.canAccept) {
    return NextResponse.json(
      { error: 'Only the build requester or an authorized tenant approver may accept this build' },
      { status: 403 },
    );
  }

  const target = typeof body.target === 'string' ? body.target.trim() : undefined;
  const acceptanceLines = Array.isArray(body.acceptanceLines)
    ? (body.acceptanceLines as BuildAcceptanceLine[])
    : undefined;

  // Attach the refreshed Keycloak access token when available (spoke-admin sessions);
  // requester sessions without a stored access token verify via the server-side Pulse session.
  const humanAccess = await humanAccessFor('spoke').catch(() => ({
    token: null,
    state: 'none' as const,
  }));

  try {
    const acceptance = await controlApi().acceptBuild(buildId, {
      commitSha: commitSha.toLowerCase(),
      requester,
      ...(target ? { target } : {}),
      ...(acceptanceLines ? { acceptanceLines } : {}),
      actor: {
        email: user.email ?? null,
        sub: user.id ?? null,
        roles: user.roles ?? [],
        verifiedVia: 'pulse_session',
      },
      ...(humanAccess.token ? { accessToken: humanAccess.token } : {}),
    });
    return NextResponse.json({ acceptance, viewer });
  } catch (e) {
    return acceptanceFailure(e);
  }
}
