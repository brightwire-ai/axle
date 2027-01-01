import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { hubClient, hubWrite } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const CNF_RE = /^cnf_[0-9a-f]{32}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const SUPPORT_EFFECT =
  'Resolves the support ticket by marking it applied. The admin note is recorded as the decision.';
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was decided; try again in a moment.';

export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as {
    id?: unknown;
    step?: unknown;
    confirmationId?: unknown;
    payloadHash?: unknown;
    updatedAt?: unknown;
    note?: unknown;
    surface?: unknown;
    channel?: unknown;
  } | null;
  const id = typeof body?.id === 'string' ? body.id : '';
  if (!ID_RE.test(id))
    return NextResponse.json({ error: 'unknown request id' }, { status: 400, headers: NO_STORE });
  if (body?.surface != null && String(body.surface).trim() !== '') {
    return NextResponse.json(
      { error: 'approval surface is derived server-side' },
      { status: 403, headers: NO_STORE },
    );
  }
  if (body?.channel != null && String(body.channel).trim() !== '') {
    return NextResponse.json(
      { error: 'approval channel is derived server-side' },
      { status: 403, headers: NO_STORE },
    );
  }

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  if (!access.token) {
    return NextResponse.json(
      { error: 'Sign in again as a hub admin.', reauth: true },
      { status: 401, headers: NO_STORE },
    );
  }
  const opts = { humanToken: access.token };
  const step = typeof body?.step === 'string' ? body.step : 'approve';

  if (step === 'preview') {
    const read = await hubClient(opts).read<{
      id?: string;
      slug?: string;
      kind?: string;
      status?: string;
    }>(`/api/requests/${encodeURIComponent(id)}`);
    if (!read.ok) {
      return NextResponse.json({ error: read.notice }, { status: read.status, headers: NO_STORE });
    }
    if (read.data.kind !== 'support') {
      return NextResponse.json(
        { error: 'Support resolution is only for support tickets' },
        { status: 403, headers: NO_STORE },
      );
    }
    if (read.data.status !== 'needs-human' && read.data.status !== 'needs-admin') {
      return NextResponse.json(
        { error: 'Support resolution is only for Needs Admin tickets' },
        { status: 409, headers: NO_STORE },
      );
    }
    const minted = await hubWrite<{ id?: unknown }>(opts, '/api/confirmations', {
      action: 'request.applied',
      requestId: id,
    });
    if (!minted.ok) {
      return NextResponse.json(
        { error: minted.notice },
        { status: minted.status, headers: NO_STORE },
      );
    }
    const confirmationId = typeof minted.data.id === 'string' ? minted.data.id : '';
    if (!CNF_RE.test(confirmationId)) {
      return NextResponse.json(
        { error: 'The Control API answered without a confirmation id.' },
        { status: 502, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      {
        confirmationId,
        preview: {
          requestId: id,
          action: 'applied',
          slug: read.data.slug,
          kind: 'support',
          effect: SUPPORT_EFFECT,
          auditEvent: 'request.applied',
          auditStream: read.data.slug,
          confirmationId,
        },
      },
      { headers: NO_STORE },
    );
  }

  const payloadHash = typeof body?.payloadHash === 'string' ? body.payloadHash : '';
  const updatedAt = typeof body?.updatedAt === 'string' ? body.updatedAt : '';
  const note = typeof body?.note === 'string' ? body.note.trim() : '';
  if (!HASH_RE.test(payloadHash) || !updatedAt) {
    return NextResponse.json(
      { error: 'payloadHash and updatedAt from the overview row are required' },
      { status: 400, headers: NO_STORE },
    );
  }
  if (note.length < 3) {
    return NextResponse.json(
      { error: 'a note describing the completed work is required' },
      { status: 400, headers: NO_STORE },
    );
  }

  if (step === 'confirm') {
    const confirmationId = typeof body?.confirmationId === 'string' ? body.confirmationId : '';
    if (!CNF_RE.test(confirmationId)) {
      return NextResponse.json(
        { error: 'confirmation is missing or malformed' },
        { status: 400, headers: NO_STORE },
      );
    }
    const accepted = await hubWrite(opts, `/api/confirmations/${confirmationId}/accept`, {});
    if (!accepted.ok) {
      return NextResponse.json(
        { error: accepted.notice },
        { status: accepted.status, headers: NO_STORE },
      );
    }
    const decided = await hubWrite(
      opts,
      `/api/hub/support/requests/${encodeURIComponent(id)}/approve`,
      { confirmationId, payloadHash, updatedAt, note },
    );
    if (!decided.ok) {
      return NextResponse.json(
        { error: decided.notice },
        { status: decided.status, headers: NO_STORE },
      );
    }
    return NextResponse.json(decided.data, { headers: NO_STORE });
  }

  const approved = await hubWrite(
    opts,
    `/api/hub/support/requests/${encodeURIComponent(id)}/approve`,
    { payloadHash, updatedAt, note },
  );
  if (!approved.ok) {
    return NextResponse.json(
      { error: approved.notice },
      { status: approved.status, headers: NO_STORE },
    );
  }
  return NextResponse.json(approved.data, { headers: NO_STORE });
}
