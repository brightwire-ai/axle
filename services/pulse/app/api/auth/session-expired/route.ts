import { NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { authSecret } from '@/lib/auth';
import { safeSignInPath } from '@/lib/hub/model-auth-gate';
import { pulseMode } from '@/lib/modules';
import {
  clearPulseSessionCookies,
  evaluateSession,
  sessionTimeoutsFromEnv,
} from '@/lib/session-policy';

export const dynamic = 'force-dynamic';

async function readSessionToken(req: Request) {
  const secret = authSecret();
  const tokenReq = req as unknown as Parameters<typeof getToken>[0]['req'];
  return (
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
    }))
  );
}

function sessionIsLive(token: Record<string, unknown> | null): boolean {
  if (!token) return false;
  try {
    const timeouts = sessionTimeoutsFromEnv();
    const check = evaluateSession(token, {
      mode: pulseMode(),
      idleSeconds: timeouts.idleSeconds,
      maxSeconds: timeouts.maxSeconds,
      now: Date.now(),
      requireTimestamps: pulseMode() === 'hub',
    });
    return check.valid;
  } catch {
    return false;
  }
}

/**
 * Clear stale Auth.js session cookies when a server component or gate detects
 * an expired session (where response cookies cannot be mutated directly) and
 * send the user to `/auth/signin` with a validated relative `callbackUrl`.
 * A still-valid session is left unchanged.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const callbackUrl = safeSignInPath(url.searchParams.get('callbackUrl')) ?? '/';
  const base = (process.env.PULSE_PUBLIC_URL || process.env.AUTH_URL || url.origin).replace(
    /\/+$/,
    '',
  );
  const cookieHeader = req.headers.get('cookie');
  const token = (await readSessionToken(req)) as Record<string, unknown> | null;
  if (sessionIsLive(token)) {
    const res = NextResponse.redirect(new URL(`${base}${callbackUrl}`), 302);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
  const target = new URL(`${base}/auth/signin`);
  target.searchParams.set('callbackUrl', callbackUrl);
  const res = NextResponse.redirect(target, 302);
  res.headers.set('Cache-Control', 'no-store');
  clearPulseSessionCookies(res, { cookieHeader });
  return res;
}
