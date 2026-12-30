import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { decideApproval } from '@/lib/hub/approvals';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as {
    decision?: unknown;
    payloadHash?: unknown;
    confirmationId?: unknown;
    note?: unknown;
  } | null;
  const decision =
    body?.decision === 'reject' ? 'reject' : body?.decision === 'approve' ? 'approve' : null;
  if (!decision) {
    return NextResponse.json(
      { error: 'decision must be approve or reject' },
      { status: 400, headers: NO_STORE },
    );
  }
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json(
      { error: 'Your hub sign-in could not be refreshed just now.' },
      { status: 503, headers: NO_STORE },
    );
  }
  const result = await decideApproval(
    id,
    decision,
    {
      payloadHash: typeof body?.payloadHash === 'string' ? body.payloadHash : '',
      confirmationId: typeof body?.confirmationId === 'string' ? body.confirmationId : '',
      note: typeof body?.note === 'string' ? body.note : '',
    },
    { humanToken: access.token },
  );
  if (!result.ok) {
    const status = [400, 401, 403, 404, 409, 410].includes(result.status) ? result.status : 502;
    const confirmationId =
      result.details && typeof result.details.confirmationId === 'string'
        ? result.details.confirmationId
        : '';
    return NextResponse.json(
      {
        error: result.notice,
        ...(confirmationId
          ? {
              confirmationId,
              confirmationUrl:
                typeof result.details?.confirmationUrl === 'string'
                  ? result.details.confirmationUrl
                  : '',
            }
          : {}),
      },
      { status, headers: NO_STORE },
    );
  }
  return NextResponse.json(result.data, { headers: NO_STORE });
}
