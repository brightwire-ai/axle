import { NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { authSecret } from '@/lib/auth';
import { getConfig, issuerUrl } from '@/lib/config';
import { clearPulseSessionCookies } from '@/lib/session-policy';

export const dynamic = 'force-dynamic';

/** Clear the Auth.js session and end the Keycloak SSO session (RP-initiated logout). */
export async function GET(req?: Request) {
  const cfg = getConfig();
  const secret = authSecret();
  const tokenReq = (req ?? { headers: new Headers() }) as unknown as Parameters<
    typeof getToken
  >[0]['req'];
  // Match middleware.ts: behind the edge the pod sees plain HTTP while Auth.js sets the
  // `__Secure-` cookie name for the https public URL, so try the secure name first.
  const token =
    (await getToken({
      req: tokenReq,
      secret,
      secureCookie: true,
      cookieName: '__Secure-authjs.session-token',
    })) ??
    (await getToken({
      req: tokenReq,
      secret,
      secureCookie: false,
      cookieName: 'authjs.session-token',
    }));
  const idToken = typeof token?.idToken === 'string' && token.idToken ? token.idToken : undefined;

  const publicUrl = (cfg.tenant.publicUrl ?? process.env.AUTH_URL ?? '').replace(/\/+$/, '');
  const logout = new URL(`${issuerUrl(cfg)}/protocol/openid-connect/logout`);
  if (idToken) logout.searchParams.set('id_token_hint', idToken);
  logout.searchParams.set('post_logout_redirect_uri', `${publicUrl}/auth/signin`);
  logout.searchParams.set('client_id', cfg.auth.clientId);

  const res = NextResponse.redirect(logout.toString(), 302);
  res.headers.set('Cache-Control', 'no-store');
  clearPulseSessionCookies(res, {
    includeCsrf: true,
    cookieHeader: req?.headers.get('cookie'),
  });
  return res;
}
