import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getHumanAccess } from '@/lib/hub/human-token';
import { readConnectPreflight } from '@/lib/hub/model-auth';
import { MODEL_AUTH_RETRY_NOTICE, respondModelAuth } from '@/lib/hub/model-auth-http';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * The Connect preflight for one gateway and subscription family: `GET ?family=openai | xai`. What a
 * hub admin sees before asking the subscription owner to authorize: whether the gateway serves the family, the
 * spoke's live network access to the provider hosts, what its fleet allowlist lacks, and the seats that take the
 * default. Hub mode, pulse-admin role, the admin's own token (no service-token fallback).
 */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await params;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  return respondModelAuth(
    await readConnectPreflight(
      { humanToken: access.token },
      typeof slug === 'string' ? slug : '',
      new URL(req.url).searchParams.get('family'),
    ),
  );
}
