import { type NextRequest, NextResponse } from 'next/server';
import { getConfig, issuerUrl } from '@/lib/config';
import { discover, exchangeStepupCode, STEPUP_CALLBACK_PATH } from '@/lib/website/stepup';
import { websiteFlagGate } from '../../_guard';
import { clearStepup, pulseOrigin, readStepup, stepupReturnUrl, writeStepup } from '../../_stepup';

export const dynamic = 'force-dynamic';

/**
 * Step 3: the realm returns here. State is checked before anything else; the
 * code is exchanged with the client secret and PKCE verifier; the ID token must
 * carry the confirmation nonce and a fresh auth_time. It is kept only in the
 * sealed cookie for the one approve or reject call.
 */
export async function GET(req: NextRequest) {
  const gate = await websiteFlagGate();
  if ('response' in gate) return gate.response;
  const c = readStepup(req, gate.user);
  if (!c) return NextResponse.redirect(`${pulseOrigin()}/website?stepup=expired`, 303);
  const params = req.nextUrl.searchParams;
  const fail = (error: string) =>
    writeStepup(NextResponse.redirect(stepupReturnUrl(c, error), 303), {
      ...c,
      state: undefined,
      codeVerifier: undefined,
      idToken: undefined,
    });
  if (!c.state || !c.codeVerifier || params.get('state') !== c.state) return fail('state');
  if (params.get('error'))
    return fail(params.get('error') === 'login_required' ? 'login' : 'denied');
  try {
    const cfg = getConfig();
    const as = await discover(issuerUrl(cfg));
    const idToken = await exchangeStepupCode({
      as,
      clientId: cfg.auth.clientId,
      clientSecret: process.env.PULSE_OIDC_CLIENT_SECRET ?? '',
      callbackUrl: new URL(`${pulseOrigin()}${STEPUP_CALLBACK_PATH}?${params}`),
      redirectUri: `${pulseOrigin()}${STEPUP_CALLBACK_PATH}`,
      expectedState: c.state,
      codeVerifier: c.codeVerifier,
      expectedNonce: c.nonce,
    });
    return writeStepup(NextResponse.redirect(stepupReturnUrl(c), 303), {
      ...c,
      state: undefined,
      codeVerifier: undefined,
      idToken,
    });
  } catch {
    return clearStepup(NextResponse.redirect(stepupReturnUrl(c, 'token'), 303));
  }
}
