import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { assistantChatSsoUrl, resolveAssistantChatUrl } from '@/lib/hub/assistant-model';
import { hubCaller } from '@/lib/hub/human-token';
import { getServiceUrls, pulseMode } from '@/lib/modules';
import { clearPulseSessionCookies } from '@/lib/session-policy';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const LAUNCH_CALLBACK = '/api/hub/assistant/launch';

function signInRedirect(req: Request): NextResponse {
  const url = new URL(req.url);
  const base = (process.env.PULSE_PUBLIC_URL || process.env.AUTH_URL || url.origin).replace(
    /\/+$/,
    '',
  );
  const target = new URL(`${base}/auth/signin`);
  target.searchParams.set('callbackUrl', LAUNCH_CALLBACK);
  const res = NextResponse.redirect(target, 302);
  res.headers.set('Cache-Control', 'no-store');
  clearPulseSessionCookies(res, { cookieHeader: req.headers.get('cookie') });
  return res;
}

/**
 * Hub Admin Assistant SSO launch redirect (axle #96).
 * Verifies an active hub-admin session in Pulse, then sends the browser directly
 * to Hub Open WebUI's `/oauth/oidc/login` endpoint so the active Keycloak SSO
 * session completes transparently with no second sign-in prompt and no tokens in URLs.
 */
export async function GET(req: Request) {
  if (pulseMode() !== 'hub') {
    return new NextResponse(null, { status: 404, headers: NO_STORE });
  }
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    return signInRedirect(req);
  }
  if (user.operator === true || !isAdmin(user)) {
    return NextResponse.json(
      { error: 'Forbidden: hub-admins role required' },
      { status: 403, headers: NO_STORE },
    );
  }
  const caller = await hubCaller();
  if (caller.humanState === 'retry') {
    return NextResponse.json(
      { error: 'Hub sign-in could not be refreshed just now; try again' },
      { status: 503, headers: NO_STORE },
    );
  }
  if (caller.humanState !== 'active' || !caller.humanToken) {
    return signInRedirect(req);
  }
  const target = assistantChatSsoUrl(resolveAssistantChatUrl(getServiceUrls()));
  if (!target) {
    return NextResponse.json(
      { error: 'Hub Admin Assistant chat is not configured' },
      { status: 404, headers: NO_STORE },
    );
  }
  const location = target.startsWith('/') ? new URL(target, req.url).toString() : target;
  const res = NextResponse.redirect(location, 302);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}
