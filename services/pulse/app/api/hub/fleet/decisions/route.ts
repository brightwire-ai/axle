import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { hubClient, hubWrite } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { isSpokeLifecycleDecisionsEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

function featureOff() {
  return pulseMode() !== 'hub' || !isSpokeLifecycleDecisionsEnabled();
}

export async function GET() {
  if (featureOff()) return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token) {
    return NextResponse.json(
      { error: 'Sign in again as a hub admin.' },
      { status: 401, headers: NO_STORE },
    );
  }
  const read = await hubClient({ humanToken: access.token }).read(
    '/api/hub/spoke-lifecycle/decisions?history=1',
  );
  if (!read.ok) {
    return NextResponse.json(
      { error: read.notice },
      { status: read.status || 502, headers: NO_STORE },
    );
  }
  return NextResponse.json(read.data, { headers: NO_STORE });
}

export async function POST(req: Request) {
  if (featureOff()) return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token) {
    return NextResponse.json(
      { error: 'Sign in again as a hub admin.' },
      { status: 401, headers: NO_STORE },
    );
  }
  const body = (await req.json().catch(() => null)) as {
    id?: unknown;
    decision?: unknown;
    planHash?: unknown;
    reason?: unknown;
    idempotencyKey?: unknown;
  } | null;
  const id = typeof body?.id === 'string' ? body.id : '';
  const decision = typeof body?.decision === 'string' ? body.decision : '';
  const planHash = typeof body?.planHash === 'string' ? body.planHash : '';
  const idempotencyKey = typeof body?.idempotencyKey === 'string' ? body.idempotencyKey : '';
  if (!ID_RE.test(id) || !HASH_RE.test(planHash) || !idempotencyKey) {
    return NextResponse.json(
      { error: 'invalid decision request' },
      { status: 400, headers: NO_STORE },
    );
  }
  const decided = await hubWrite(
    optsToken(access.token),
    `/api/hub/spoke-lifecycle/decisions/${id}/decide`,
    {
      decision,
      planHash,
      reason: typeof body?.reason === 'string' ? body.reason : '',
      idempotencyKey,
    },
  );
  if (!decided.ok) {
    return NextResponse.json(
      { error: decided.notice },
      { status: decided.status || 502, headers: NO_STORE },
    );
  }
  return NextResponse.json(decided.data, { headers: NO_STORE });
}

function optsToken(humanToken: string) {
  return { humanToken };
}
