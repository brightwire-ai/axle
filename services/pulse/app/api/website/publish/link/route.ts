import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import {
  describeApproveLink,
  planApproveLinkPost,
  releasesFromHistory,
} from '@/lib/website/approve-link';
import { controlApiFailure, websiteGate } from '../../_guard';

export const dynamic = 'force-dynamic';

/**
 * One click on the approve link (plan 4.1). Same-origin POST.
 * A spoke-admin or hub-admin files channel pulse-link when nothing for that commit is waiting,
 * then approves with the session access token. A spoke-user files and stops.
 * The handler creates the confirmation and consumes it before returning. The nonce stays here.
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
  let body: { intent?: unknown; sha?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  const intent =
    typeof body.intent === 'string' ? body.intent : req.nextUrl.searchParams.get('intent');
  const shaQuery = typeof body.sha === 'string' ? body.sha : req.nextUrl.searchParams.get('sha');
  try {
    const api = controlApi();
    const status = await api.getSiteReviewStatus();
    const releases =
      intent === 'rollback'
        ? releasesFromHistory(await api.getSiteReviewHistory({ env: 'prod' }))
        : [];
    const access = await humanAccessFor('spoke');
    const view = describeApproveLink({
      intent,
      shaQuery,
      status,
      releases,
      roles: gate.user.roles,
      email: gate.user.email,
      hasAccessToken: Boolean(access.token),
    });
    const plan = planApproveLinkPost(view);
    if (!plan.ok || !plan.sha) {
      return NextResponse.json(
        {
          error: plan.error || 'This publish cannot be filed.',
          ...(plan.requestId ? { request: { id: plan.requestId } } : {}),
        },
        { status: plan.status },
      );
    }
    if (plan.approve && !access.token) {
      return NextResponse.json(
        { error: 'Sign in again to approve. You come back to this page.' },
        { status: 409 },
      );
    }
    let requestId = plan.requestId;
    let created: { id: string; status?: string | null } | null = null;
    if (!requestId) {
      let hostnames: string[] | undefined;
      try {
        hostnames = status.prod.url ? [new URL(status.prod.url).hostname] : undefined;
      } catch {
        hostnames = undefined;
      }
      created = await api.createSitePublishLinkRequest({
        sha: plan.sha,
        rollback: plan.rollback,
        hostnames,
        requestedBy: gate.user.email ?? gate.user.id,
      });
      requestId = created.id;
    }
    if (!plan.approve)
      return NextResponse.json({ request: created ?? { id: requestId } }, { status: 201 });
    const confirmation = await api.preparePublisherConfirmation(requestId);
    const request = await api.publisherApprove(requestId, {
      confirmationId: confirmation.confirmationId,
      nonce: confirmation.nonce,
      accessToken: access.token ?? '',
      link: true,
    });
    return NextResponse.json({ request });
  } catch (e) {
    return controlApiFailure(e);
  }
}
