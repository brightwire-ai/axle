import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  MODEL_AUTH_RETRY_NOTICE,
  readModelAuthDirective,
  respondModelAuth,
} from '@/lib/hub/model-auth-http';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Progress of one model-auth directive (MS03 sign-in dialog polls this every 2 s). pulse-admin role and the admin's
 * own token only: the device code is for the person who started the sign-in, never a viewer or the service token.
 * Any directive that is not a model-auth type answers 404.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug, id } = await params;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  return respondModelAuth(await readModelAuthDirective({ humanToken: access.token }, slug, id));
}
