import { type NextRequest, NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { siteReleaseDecision } from '@/lib/website/publish-status';
import { controlApiFailure, websiteGate } from '../_guard';

export const dynamic = 'force-dynamic';

/** One request for status polling (?id=). Tenant-bound: another tenant's request answers 404. */
export async function GET(req: NextRequest) {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  const id = req.nextUrl.searchParams.get('id') ?? '';
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id))
    return NextResponse.json({ error: 'id is required' }, { status: 400 });
  try {
    const api = controlApi();
    const request = await api.getRequest(id);
    if (!request || request.slug !== api.slug || request.kind !== 'site-publish')
      return NextResponse.json({ error: 'unknown request' }, { status: 404 });
    return NextResponse.json({ request });
  } catch (e) {
    return controlApiFailure(e);
  }
}

/**
 * File a site-publish on the Pulse channel for the commit the dev site serves
 * now (from the read model, never from the browser), so the approval binds to
 * what the publisher reviewed.
 */
export async function POST() {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  try {
    const api = controlApi();
    const status = await api.getSiteReviewStatus();
    const decision = siteReleaseDecision(gate.user.roles, gate.user.email, status.publishers);
    if (decision === 'none')
      return NextResponse.json(
        { error: 'A spoke-user or spoke-admin can request a publish' },
        { status: 403 },
      );
    if (status.pending)
      return NextResponse.json(
        {
          error: `Request ${status.pending.id.slice(0, 8)} is already waiting; approve it, or withdraw it first if the dev site has moved on`,
          request: { id: status.pending.id },
        },
        { status: 409 },
      );
    const sha = status.dev.manifest?.source?.sha;
    if (!sha)
      return NextResponse.json(
        { error: 'The dev build does not report its source commit' },
        { status: 409 },
      );
    const hostnames = status.prod.url ? [new URL(status.prod.url).hostname] : undefined;
    const request = await api.createSitePublishRequest({
      sha,
      hostnames,
      requestedBy: gate.user.email ?? gate.user.id,
    });
    return NextResponse.json({ request }, { status: 201 });
  } catch (e) {
    return controlApiFailure(e);
  }
}
