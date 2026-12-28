import { type NextRequest, NextResponse } from 'next/server';
import { getConfig, issuerUrl } from '@/lib/config';
import { sessionIdentityProvider } from '@/lib/human/token';
import {
  buildAuthorizeUrl,
  discover,
  newPkce,
  pkceChallenge,
  STEPUP_CALLBACK_PATH,
} from '@/lib/website/stepup';
import { websiteFlagGate } from '../../_guard';
import { pulseOrigin, readStepup, stepupReturnUrl, writeStepup } from '../../_stepup';

export const dynamic = 'force-dynamic';

/**
 * Step 2: top-level redirect to the tenant realm for a fresh sign-in bound to the confirmation nonce.
 * An identity-provider-brokered session (the `idp` claim on the sign-in ID token) is refused with a
 * readable error instead: prompt=login / max_age=0 makes Keycloak ask for a re-authentication the brokered
 * provider never performs, so the flow would loop on Keycloak's login page and never reach the callback.
 */
export async function GET(req: NextRequest) {
  const gate = await websiteFlagGate();
  if ('response' in gate) return gate.response;
  const c = readStepup(req, gate.user);
  const id = req.nextUrl.searchParams.get('c') ?? '';
  if (!c || c.confirmationId !== id)
    return NextResponse.redirect(`${pulseOrigin()}/website?stepup=expired`, 303);
  const idp = await sessionIdentityProvider();
  if (idp) {
    console.info(
      `[website-stepup] c=${id} refused: identity-provider-brokered session (idp=${idp}) cannot complete the step-up`,
    );
    return NextResponse.redirect(stepupReturnUrl(c, 'brokered'), 303);
  }
  try {
    const cfg = getConfig();
    const as = await discover(issuerUrl(cfg));
    if (!as.authorization_endpoint) throw new Error('realm has no authorization endpoint');
    const { state, codeVerifier } = newPkce();
    const url = buildAuthorizeUrl(as.authorization_endpoint, {
      clientId: cfg.auth.clientId,
      redirectUri: `${pulseOrigin()}${STEPUP_CALLBACK_PATH}`,
      nonce: c.nonce,
      state,
      codeChallenge: await pkceChallenge(codeVerifier),
    });
    return writeStepup(NextResponse.redirect(url, 303), {
      ...c,
      state,
      codeVerifier,
      idToken: undefined,
    });
  } catch {
    return NextResponse.redirect(stepupReturnUrl(c, 'discovery'), 303);
  }
}
