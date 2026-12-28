import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { siteReleaseDecision } from '@/lib/website/publish-status';
import { controlApiFailure, websiteGate } from '../_guard';

export const dynamic = 'force-dynamic';

const SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * Same-origin non-blocking promote-current-dev trigger for the Pulse Website page.
 * Starts or continues an exact-SHA promotion PR onto `main`; never approves production.
 */
export async function POST(req: NextRequest) {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  const originError = sameOriginJson(req, getConfig().tenant.publicUrl);
  if (originError)
    return NextResponse.json(
      { error: 'This action has to be sent from this Pulse site.' },
      { status: 403 },
    );

  let body: { action?: unknown; sha?: unknown; pr?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const action = body.action === 'start' ? 'start' : body.action === 'continue' ? 'continue' : null;
  if (!action) {
    return NextResponse.json({ error: 'action must be start or continue' }, { status: 400 });
  }

  let sha: string | undefined;
  if (body.sha !== undefined && body.sha !== null && body.sha !== '') {
    if (typeof body.sha !== 'string' || !SHA_RE.test(body.sha)) {
      return NextResponse.json({ error: 'sha must be 7-40 hex characters' }, { status: 400 });
    }
    sha = body.sha;
  }

  let pr: number | undefined;
  if (body.pr !== undefined && body.pr !== null && body.pr !== '') {
    const n = Number(body.pr);
    if (!Number.isInteger(n) || n <= 0) {
      return NextResponse.json({ error: 'pr must be a positive integer' }, { status: 400 });
    }
    pr = n;
  }

  try {
    const api = controlApi();
    const status = await api.getSiteReviewStatus();
    const decision = siteReleaseDecision(gate.user.roles, gate.user.email, status.publishers);
    if (decision === 'none') {
      return NextResponse.json(
        { error: 'A spoke-user or spoke-admin can promote a dev build.' },
        { status: 403 },
      );
    }
    const promote = await api.promoteSite({ action, sha, pr });
    return NextResponse.json({ promote });
  } catch (e) {
    return controlApiFailure(e);
  }
}
