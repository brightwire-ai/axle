import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import {
  type BuildAcceptanceLine,
  type BuildAcceptanceRecord,
  decideBuildAcceptanceViewer,
  isValidBuildId,
  isValidCommitSha,
} from '@/lib/build-acceptance';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { humanAccessFor } from '@/lib/human/token';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ buildId: string }> };

const SAFE_ACCEPTANCE_REASONS = new Set([
  'only the build requester or an authorized tenant approver may accept this build',
  'build requester is unknown',
  'a service account cannot accept a build',
  'read-only operator sessions cannot accept a build',
  'verified user identity is required to accept a build',
  'build acceptance already recorded for this commit',
]);

function safeAcceptanceReason(message: string): string | null {
  const reason = message.trim();
  if (!reason || reason.length > 200) return null;
  if (SAFE_ACCEPTANCE_REASONS.has(reason)) return reason;
  if (/already accepted/i.test(reason) && !/[\\/]/.test(reason)) return reason;
  return null;
}

function acceptanceFailure(e: unknown): NextResponse {
  if (e instanceof ControlApiError) {
    if (e.status === 0) {
      return NextResponse.json(
        { error: 'Control API not configured for this Pulse', pending: true },
        { status: 503 },
      );
    }
    console.error(`build acceptance Control API failure status=${e.status}: ${e.message}`);
    if (e.status === 400 || e.status === 403 || e.status === 404 || e.status === 409) {
      const safe = safeAcceptanceReason(e.message);
      return NextResponse.json(
        { error: safe ?? 'Request could not be completed' },
        { status: e.status },
      );
    }
    const status = e.status === 401 ? 502 : e.status >= 500 ? 502 : e.status;
    return NextResponse.json({ error: 'Control API request failed' }, { status });
  }
  const detail = e instanceof Error ? e.message : 'Control API call failed';
  console.error(`build acceptance failure: ${detail}`);
  return NextResponse.json({ error: 'Control API request failed' }, { status: 502 });
}

/**
 * GET /api/builds/:buildId/acceptance (L309 / PL Q5(c)):
 * Reads the current commit-bound acceptance status from Control API and computes whether the
 * signed-in Pulse user may accept this build. The requester comes from the stored acceptance
 * record or the server-side build/runner record, never from the query string.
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

  try {
    const acceptance = await controlApi().getBuildAcceptance(buildId, { currentCommitSha });
    const viewer = decideBuildAcceptanceViewer(user, acceptance.requester);
    return NextResponse.json({ acceptance, viewer });
  } catch (e) {
    return acceptanceFailure(e);
  }
}

/**
 * POST /api/builds/:buildId/acceptance (L309 / PL Q5(c)):
 * Submits a verified user acceptance bound to the exact commit SHA to Control API's L303 endpoint.
 * User identity always comes from the server-side Auth.js session (never from client body fields).
 * canAccept is decided from the stored acceptance requester or the server-side build/runner
 * record. A body requester is ignored and is not forwarded.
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
    const parsed = await readJsonLimited(req, BODY_LIMITS.hubMutation);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const commitSha = typeof body.commitSha === 'string' ? body.commitSha.trim() : '';
  if (!isValidCommitSha(commitSha)) {
    return NextResponse.json(
      { error: 'commitSha must be a 7-40 character hexadecimal git commit SHA' },
      { status: 400 },
    );
  }

  let acceptance: BuildAcceptanceRecord;
  try {
    acceptance = await controlApi().getBuildAcceptance(buildId, {
      currentCommitSha: commitSha.toLowerCase(),
    });
  } catch (e) {
    return acceptanceFailure(e);
  }

  const viewer = decideBuildAcceptanceViewer(user, acceptance.requester);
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
    const saved = await controlApi().acceptBuild(buildId, {
      commitSha: commitSha.toLowerCase(),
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
    return NextResponse.json({ acceptance: saved, viewer });
  } catch (e) {
    return acceptanceFailure(e);
  }
}
