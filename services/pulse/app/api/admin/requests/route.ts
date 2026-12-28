import { type NextRequest, NextResponse } from 'next/server';
import { controlApi, REQUEST_KINDS, type RequestKind } from '@/lib/control-api';
import { controlApiFailure, requireRole } from '../_guard';

export const dynamic = 'force-dynamic';

/** Tenant change requests (PRD 12.1 `requests`). */
export async function GET() {
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  try {
    const requests = await controlApi().listRequests();
    return NextResponse.json({ requests });
  } catch (e) {
    return controlApiFailure(e);
  }
}

export async function POST(req: NextRequest) {
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  let body: { kind?: string; summary?: string; payload?: Record<string, unknown> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  if (!body.kind || !REQUEST_KINDS.includes(body.kind as RequestKind)) {
    return NextResponse.json(
      { error: `kind must be one of ${REQUEST_KINDS.join(', ')}` },
      { status: 400 },
    );
  }
  if (typeof body.summary !== 'string' || !body.summary.trim()) {
    return NextResponse.json({ error: 'summary is required' }, { status: 400 });
  }
  const payload =
    body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
      ? body.payload
      : {};
  try {
    const request = await controlApi().createRequest({
      kind: body.kind as RequestKind,
      summary: body.summary,
      payload: { ...payload, requestedBy: gate.user.email ?? gate.user.id, via: 'pulse' },
    });
    return NextResponse.json({ request }, { status: 201 });
  } catch (e) {
    return controlApiFailure(e);
  }
}
