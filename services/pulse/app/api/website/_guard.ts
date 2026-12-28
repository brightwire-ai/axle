import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { isFeatureEnabled, websiteMode } from '@/lib/modules';

export { controlApiFailure } from '../admin/_guard';

/**
 * Gate for /api/website/* (plan 2.4): 404 unless FEATURE_WEBSITE_REVIEW and the
 * site module are on (same answer as a missing route; the middleware already
 * does this, this is the server-side check the PRD F1 asks for), then a
 * signed-in tenant user. No Pulse role is required: tenant realms do not grant
 * pulse-viewer / pulse-admin (charts/axle-hub README), and the dev site itself
 * admits any user of the tenant realm. Publisher rights are the Control API's
 * decision (SITE_PUBLISH publishers, verified ID token), never Pulse's.
 */
async function requireSignedIn(): Promise<{ user: PulseUser } | { response: NextResponse }> {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) return { response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  return { user };
}

export async function websiteGate(): Promise<{ user: PulseUser } | { response: NextResponse }> {
  if (!isFeatureEnabled('websiteReview'))
    return { response: new NextResponse(null, { status: 404 }) };
  return requireSignedIn();
}

/** Step-up routes serve both publisher decisions (review) and website setup (setup): the flag and a signed-in user. */
export async function websiteFlagGate(): Promise<{ user: PulseUser } | { response: NextResponse }> {
  if (websiteMode() === 'off') return { response: new NextResponse(null, { status: 404 }) };
  return requireSignedIn();
}

/**
 * Website setup (WR17): flag on, no site module yet, a signed-in tenant user. 404 in review mode. The Control API
 * verifies the user's fresh ID token on the module-optin request and records them as the first publisher.
 */
export async function websiteSetupGate(): Promise<
  { user: PulseUser } | { response: NextResponse }
> {
  if (websiteMode() !== 'setup') return { response: new NextResponse(null, { status: 404 }) };
  return requireSignedIn();
}
