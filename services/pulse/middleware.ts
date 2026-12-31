import { type NextRequest, NextResponse } from 'next/server';
import { encode, getToken } from 'next-auth/jwt';
import { isBackgroundRefresh } from '@/lib/background-refresh';
import { isGatedPath, pulseMode } from '@/lib/modules';
import { operatorMayRequest } from '@/lib/operator';
import {
  clearPulseSessionCookies,
  evaluateSession,
  hasSessionCookieHeader,
  sessionTimeoutsFromEnv,
  writePulseSessionCookie,
} from '@/lib/session-policy';

/**
 * Route gate + session check for the Pulse framework image.
 *
 * 1. Paths owned by a disabled feature are 404'd before authentication.
 * 2. Public paths (health, auth, public dashboards, kiosk bundle files, PWA
 *    manifests) pass through; the public surface is marked for the layout.
 * 3. Everything else needs an Auth.js session. API routes get JSON 401, pages
 *    a redirect to /auth/signin.
 * 4. A hub-admin operator session (MS11, lib/operator.ts) is read-only: past its 15 minutes it counts as signed
 *    out, and any write (non-GET, except the POST reads) answers 403. The layout reads the session itself for the
 *    "Viewing as Brightwire hub admin" banner.
 */
const PUBLIC_PATHS = [
  '/api/healthz',
  '/api/readyz',
  '/api/auth',
  '/auth/signin',
  '/auth/operator',
  '/public',
  '/api/public',
  // Kiosk bundle files (tenant content served from the dashboards bucket) load
  // inside a sandboxed iframe with an opaque origin; no cookies, no secrets.
  '/kiosk',
  '/site.webmanifest',
  '/manifest.webmanifest',
  '/manifest.json',
];

function isPublicPath(pathname: string): boolean {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'));
}
function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}
function isPublicSurface(pathname: string): boolean {
  return (
    pathname === '/public' ||
    pathname.startsWith('/public/') ||
    pathname === '/api/public' ||
    pathname.startsWith('/api/public/')
  );
}

export async function middleware(req: NextRequest) {
  const pathname = req.nextUrl.pathname;

  if (isGatedPath(pathname)) {
    return new NextResponse(null, { status: 404 });
  }

  // Standalone kiosk host: the trailing-slash bundle root is the shape
  // edge.rewrites produces for a public host, so it serves the host page that
  // answers the bundle's data bridge; the bridge POST goes to its own route.
  // Explicit bundle files keep the /kiosk/[...path] catch-all, so the
  // signed-in dashboard embed is unchanged. The rewrite targets are not in
  // PUBLIC_PATHS: only the /kiosk/... forms are public.
  const kioskHost = /^\/kiosk\/([a-z0-9][a-z0-9-]{0,63})\/$/.exec(pathname);
  if (kioskHost) {
    const url = req.nextUrl.clone();
    url.pathname = `/kiosk-host/${kioskHost[1]}`;
    return NextResponse.rewrite(url);
  }
  const kioskBridge = /^\/kiosk\/([a-z0-9][a-z0-9-]{0,63})(?:@[0-9a-f]{7,64})?\/api\/batch$/.exec(
    pathname,
  );
  if (kioskBridge) {
    const url = req.nextUrl.clone();
    url.pathname = `/kiosk-api/${kioskBridge[1]}`;
    return NextResponse.rewrite(url);
  }

  if (isPublicPath(pathname)) {
    if (isPublicSurface(pathname)) {
      const requestHeaders = new Headers(req.headers);
      requestHeaders.set('x-pulse-public', '1');
      const res = NextResponse.next({ request: { headers: requestHeaders } });
      res.headers.set('X-Robots-Tag', 'noindex, nofollow');
      res.headers.set('Cache-Control', 'no-store');
      return res;
    }
    return NextResponse.next();
  }

  // Behind the edge the pod sees plain HTTP; Auth.js names its cookie by the
  // https public URL. Try the secure name first, then the plain one.
  const secret = process.env.PULSE_AUTH_SECRET || process.env.AUTH_SECRET;
  const cookieHeader = req.headers.get('cookie');
  let matchedCookieName: string | null = null;
  let matchedSecure = true;
  let token = await getToken({
    req,
    secret,
    secureCookie: true,
    cookieName: '__Secure-authjs.session-token',
  });
  if (token) {
    matchedCookieName = '__Secure-authjs.session-token';
    matchedSecure = true;
  } else {
    token = await getToken({
      req,
      secret,
      secureCookie: false,
      cookieName: 'authjs.session-token',
    });
    if (token) {
      matchedCookieName = 'authjs.session-token';
      matchedSecure = false;
    }
  }

  const now = Date.now();
  const timeouts = sessionTimeoutsFromEnv();
  const check = token
    ? evaluateSession(token as Record<string, unknown>, {
        mode: pulseMode(),
        idleSeconds: timeouts.idleSeconds,
        maxSeconds: timeouts.maxSeconds,
        now,
        requireTimestamps: true,
      })
    : null;

  const pendingTimestampStamp = Boolean(
    token && check && !check.valid && check.reason === 'missing-timestamps',
  );
  if (!token || !check || (!check.valid && !pendingTimestampStamp)) {
    const shouldClear = Boolean(token) || hasSessionCookieHeader(cookieHeader);
    if (isApiPath(pathname)) {
      const res = NextResponse.json(
        {
          error: 'Unauthorized: sign in required',
          code: 'SESSION_EXPIRED',
          signInPath: '/auth/signin',
        },
        { status: 401 },
      );
      if (shouldClear) clearPulseSessionCookies(res, { cookieHeader });
      return res;
    }
    const signInUrl = req.nextUrl.clone();
    signInUrl.pathname = '/auth/signin';
    signInUrl.search = '';
    signInUrl.searchParams.set('callbackUrl', req.nextUrl.pathname + req.nextUrl.search);
    const res = NextResponse.redirect(signInUrl);
    if (shouldClear) clearPulseSessionCookies(res, { cookieHeader });
    return res;
  }

  if (!check.valid) {
    // Let the jwt callback stamp missing idle/max fields once.
    return NextResponse.next();
  }

  const operator = check.operator;
  if (operator) {
    const viewerOnly = token.viewerOnly === true;
    const allowedPath = typeof token.allowedPath === 'string' ? token.allowedPath : undefined;
    const scope = viewerOnly || allowedPath !== undefined ? { viewerOnly, allowedPath } : undefined;
    if (!operatorMayRequest(req.method, pathname, scope)) {
      return NextResponse.json(
        {
          error: viewerOnly
            ? 'Forbidden: dashboard render session is restricted to its scoped dashboard path'
            : 'Forbidden: hub admin operator sessions are read-only',
        },
        { status: 403 },
      );
    }
  }

  const res = NextResponse.next();
  if (
    !operator &&
    check.needsActivityTouch &&
    secret &&
    matchedCookieName &&
    !isBackgroundRefresh(req.headers)
  ) {
    const remainingSeconds = Math.max(
      1,
      Math.min(timeouts.idleSeconds, Math.ceil((check.maxExpiresAt - now) / 1000)),
    );
    try {
      const encoded = await encode({
        token: { ...token, lastActivityAt: now },
        secret,
        salt: matchedCookieName,
        maxAge: remainingSeconds,
      });
      writePulseSessionCookie(res, {
        cookieName: matchedCookieName,
        value: encoded,
        secure: matchedSecure,
        maxAge: remainingSeconds,
        cookieHeader,
      });
    } catch {
      // Never fail a valid request if sliding the activity timestamp fails.
    }
  }
  return res;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.ico|site\\.webmanifest|manifest\\.webmanifest|manifest\\.json|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
