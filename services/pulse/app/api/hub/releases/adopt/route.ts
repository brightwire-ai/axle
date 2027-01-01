import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  confirmReleaseAdopt,
  previewReleaseAdopt,
  type ReleaseActionResult,
} from '@/lib/hub/release-adopt';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now. No workflow was dispatched; try again in a moment.';

function respond<T>(r: ReleaseActionResult<T>): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 409, 503].includes(r.status) ? r.status : 502;
  return NextResponse.json(
    {
      error: r.notice,
      ...(r.reauth
        ? { reauth: true, signInPath: '/auth/signin?callbackUrl=%2Fadmin%2Freleases' }
        : {}),
    },
    { status, headers: NO_STORE },
  );
}

/**
 * Two-step server-confirmed release adoption dispatch (hub mode only, same-origin JSON, admin role,
 * human MFA OIDC token only):
 *   { step: "preview", repo?, version, digest?, downgrade? }
 *   { step: "confirm", confirmationId, repo?, version, digest?, downgrade? }
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { error: 'Invalid request body.' },
      { status: 400, headers: NO_STORE },
    );
  }

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const opts = { humanToken: access.token };
  const repo = typeof body.repo === 'string' ? body.repo : undefined;
  const version = typeof body.version === 'string' ? body.version : '';
  const digest = typeof body.digest === 'string' ? body.digest : undefined;
  const downgrade = body.downgrade === true;

  if (body.step === 'preview') {
    return respond(await previewReleaseAdopt(opts, { repo, version, digest, downgrade }));
  }
  if (body.step === 'confirm') {
    const confirmationId = typeof body.confirmationId === 'string' ? body.confirmationId : '';
    return respond(
      await confirmReleaseAdopt(opts, { confirmationId, repo, version, digest, downgrade }),
    );
  }
  return NextResponse.json(
    { error: 'step must be preview or confirm' },
    { status: 400, headers: NO_STORE },
  );
}

export async function GET() {
  return NextResponse.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { ...NO_STORE, Allow: 'POST' } },
  );
}
