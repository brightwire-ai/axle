import { cookies } from 'next/headers';
import { getToken } from 'next-auth/jwt';
import { authSecret } from '@/lib/auth';
import { getConfig, issuerUrl } from '@/lib/config';

export const dynamic = 'force-dynamic';

/** Clear the Auth.js session and end the Keycloak SSO session (RP-initiated logout). */
export async function GET() {
  const cfg = getConfig();
  const cookieStore = await cookies();
  const token = await getToken({
    req: {
      cookies: Object.fromEntries(cookieStore.getAll().map((c) => [c.name, c.value])),
    } as unknown as Parameters<typeof getToken>[0]['req'],
    secret: authSecret(),
  });
  const idToken = token?.idToken as string | undefined;

  for (const name of ['__Secure-authjs.session-token', 'authjs.session-token']) {
    cookieStore.set(name, '', {
      expires: new Date(0),
      path: '/',
      secure: name.startsWith('__Secure-'),
      httpOnly: true,
      sameSite: 'lax',
    });
  }
  for (const name of ['__Host-authjs.csrf-token', 'authjs.csrf-token']) {
    cookieStore.set(name, '', {
      expires: new Date(0),
      path: '/',
      secure: name.startsWith('__Host-'),
      httpOnly: true,
      sameSite: 'lax',
    });
  }

  const publicUrl = cfg.tenant.publicUrl ?? process.env.AUTH_URL ?? '';
  const logout = new URL(`${issuerUrl(cfg)}/protocol/openid-connect/logout`);
  if (idToken) logout.searchParams.set('id_token_hint', idToken);
  logout.searchParams.set('post_logout_redirect_uri', `${publicUrl}/auth/signin`);
  logout.searchParams.set('client_id', cfg.auth.clientId);
  return Response.redirect(logout.toString(), 302);
}
