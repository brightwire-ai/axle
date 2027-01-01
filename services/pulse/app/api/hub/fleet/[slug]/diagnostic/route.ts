import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { SLUG_RE } from '@/lib/hub/control-api';
import {
  type DiagnosticResult,
  previewDiagnostic,
  readDiagnostic,
  sendDiagnostic,
} from '@/lib/hub/diagnostic';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was sent; try again in a moment.';

function respond<T>(r: DiagnosticResult<T>, slug: string): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 409].includes(r.status) ? r.status : 502;
  return NextResponse.json(
    {
      error: r.notice,
      ...(r.detail ? { detail: r.detail } : {}),
      ...(r.reauth
        ? {
            reauth: true,
            signInPath: `/auth/signin?callbackUrl=${encodeURIComponent(`/fleet/${slug}`)}`,
          }
        : {}),
    },
    { status, headers: NO_STORE },
  );
}

/**
 * Run diagnostic as the signed-in hub admin (HP18). POST JSON, three steps:
 *   {step: "preview"}                 -> what the probe does (the tenant is read as the admin; nothing is sent)
 *   {step: "send", reason, ticket?}   -> sends the run-diagnostic directive; returns its id and status
 *   {step: "status", id}              -> the directive's status and, when finished, the safe summary (polled)
 * Hub mode only, same-origin JSON only (CSRF), Pulse admin role only, as the decision route; the Control API call
 * carries the admin's own token and the Control API checks the hub-admin role and the directive type again.
 */
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await params;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug))
    return NextResponse.json({ error: 'Unknown tenant.' }, { status: 404, headers: NO_STORE });
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as {
    step?: unknown;
    reason?: unknown;
    ticket?: unknown;
    id?: unknown;
  } | null;
  const step = body?.step;
  if (step !== 'preview' && step !== 'send' && step !== 'status') {
    return NextResponse.json(
      { error: 'step must be preview, send or status' },
      { status: 400, headers: NO_STORE },
    );
  }
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  const opts = { humanToken: access.token };
  if (step === 'preview') return respond(await previewDiagnostic(opts, slug), slug);
  if (step === 'send')
    return respond(
      await sendDiagnostic(opts, slug, { reason: body?.reason, ticket: body?.ticket }),
      slug,
    );
  return respond(
    await readDiagnostic(opts, slug, typeof body?.id === 'string' ? body.id : ''),
    slug,
  );
}
