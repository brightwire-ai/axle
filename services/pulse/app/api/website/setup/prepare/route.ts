import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { STEPUP_TTL_MS } from '@/lib/website/stepup';
import { websiteSetupGate } from '../../_guard';
import { stepupSecret, writeStepup } from '../../_stepup';

export const dynamic = 'force-dynamic';

/**
 * Website setup step 1 (WR17, PRD S1): seal a site-setup step-up cookie with a
 * Pulse-generated nonce and send the browser to the same step-up sign-in the
 * publisher approval uses (WR09). The fresh ID token it returns is the
 * requester evidence of the module-optin site request (siteprovision.js).
 */
export async function POST() {
  const gate = await websiteSetupGate();
  if ('response' in gate) return gate.response;
  if (!stepupSecret())
    return NextResponse.json({ error: 'Pulse session secret is not configured' }, { status: 503 });
  const id = `setup-${randomBytes(12).toString('base64url')}`;
  const res = NextResponse.json({ next: `/api/website/stepup/start?c=${encodeURIComponent(id)}` });
  return writeStepup(res, {
    v: 1,
    purpose: 'site-setup',
    confirmationId: id,
    requestId: '',
    nonce: randomBytes(24).toString('base64url'),
    action: 'approve',
    note: null,
    userId: gate.user.id,
    summary: { host: null, sha: null, builtAt: null, changedRoutes: [], changedRoutesTotal: 0 },
    exp: Date.now() + STEPUP_TTL_MS,
  });
}
