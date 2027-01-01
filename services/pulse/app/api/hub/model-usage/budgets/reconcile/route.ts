import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { reconcileBudgets } from '@/lib/hub/budgets-control';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Reconcile was not started; try again in a moment.';

/**
 * Trigger live LiteLLM fleet budget reconciliation from GitOps values.
 * Hub mode only, same-origin JSON (CSRF), hub-admin role only, human token only.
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
  const raw = (
    parsedBody.ok && parsedBody.value && typeof parsedBody.value === 'object'
      ? parsedBody.value
      : {}
  ) as {
    dryRun?: unknown;
    slugs?: unknown;
  } | null;
  const dryRun = raw?.dryRun === true;
  const slugs = Array.isArray(raw?.slugs)
    ? raw.slugs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : undefined;

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }

  const result = await reconcileBudgets(
    { humanToken: access.token },
    { dryRun, ...(slugs?.length ? { slugs } : {}) },
  );
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
