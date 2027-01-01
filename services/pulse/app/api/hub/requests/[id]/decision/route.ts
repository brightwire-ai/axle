import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import {
  confirmDecision,
  type DecisionAction,
  type DecisionResult,
  previewDecision,
} from '@/lib/hub/decision';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const ACTIONS: readonly DecisionAction[] = ['approve', 'reject'];
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was decided; try again in a moment.';

function respond<T>(r: DecisionResult<T>): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  // Upstream 401/403/404/409 keep their meaning for the UI; anything else is a bad gateway.
  const status = [400, 401, 403, 404, 409].includes(r.status) ? r.status : 502;
  return NextResponse.json(
    {
      error: r.notice,
      ...(r.reauth ? { reauth: true, signInPath: '/auth/signin?callbackUrl=%2Fqueue' } : {}),
    },
    { status, headers: NO_STORE },
  );
}

/**
 * Queue decision as the signed-in hub admin (HP02). Two steps, both POST JSON:
 *   {step: "preview", action}                          -> what happens, the audit event, the PR, a confirmationId
 *   {step: "confirm", action, confirmationId, note?}   -> accepts the confirmation, decides, returns the audit id
 * Hub mode only, same-origin JSON only (CSRF), Pulse admin role only; the Control API call carries the admin's own
 * token and the Control API enforces the group, scope and confirmation again.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { id } = await params;
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as {
    step?: unknown;
    action?: unknown;
    confirmationId?: unknown;
    note?: unknown;
  } | null;
  const action = ACTIONS.find((a) => a === body?.action);
  if (!action)
    return NextResponse.json(
      { error: 'action must be approve or reject' },
      { status: 400, headers: NO_STORE },
    );
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    // Keycloak did not answer the token refresh just now; the session keeps the refresh token (human-session.ts).
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const opts = { humanToken: access.token };
  if (body?.step === 'preview') return respond(await previewDecision(opts, id, action));
  if (body?.step === 'confirm') {
    const note = typeof body.note === 'string' ? body.note : '';
    return respond(
      await confirmDecision(
        opts,
        id,
        action,
        typeof body.confirmationId === 'string' ? body.confirmationId : '',
        note,
      ),
    );
  }
  return NextResponse.json(
    { error: 'step must be preview or confirm' },
    { status: 400, headers: NO_STORE },
  );
}
