import { NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { canCancelPublishRole } from '@/lib/website/publish-roles';
import { siteReleaseDecision } from '@/lib/website/publish-status';
import { controlApiFailure, websiteGate } from '../_guard';

export const dynamic = 'force-dynamic';

/** Dev and prod build identity, pending request, changed routes (Control API site-review read model), plus who is viewing. */
export async function GET() {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  try {
    const status = await controlApi().getSiteReviewStatus();
    // Controls only. The Control API verifies the step-up token before anything is published or cancelled.
    const decision = siteReleaseDecision(gate.user.roles, gate.user.email, status.publishers);
    const viewer = {
      email: gate.user.email ?? null,
      roles: gate.user.roles ?? [],
      isPublisher: decision === 'approve',
      canRequest: decision === 'approve' || decision === 'request',
      canCancel: canCancelPublishRole(gate.user.roles),
    };
    return NextResponse.json({ status, viewer });
  } catch (e) {
    return controlApiFailure(e);
  }
}
