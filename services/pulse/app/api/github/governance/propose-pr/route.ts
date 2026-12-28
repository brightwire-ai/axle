import { NextResponse } from 'next/server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Fail-closed policy mutation endpoint on `/api/github/governance/propose-pr` (#2325).
 * Spokes never mutate GitHub auto-merge policy; hub owners use `/api/hub/github/governance/propose-pr`.
 */
export async function POST() {
  if (!isFeatureEnabled('githubGovernance') && pulseMode() !== 'hub') {
    return new NextResponse(null, { status: 404 });
  }
  return NextResponse.json(
    {
      error:
        'Policy mutations are owner-gated on Hub Pulse (/api/hub/github/governance/propose-pr) and refused here.',
    },
    { status: 403, headers: { 'Cache-Control': 'no-store' } },
  );
}
