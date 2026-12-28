import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { authSecret } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  convertHubDeploymentGithubAppManifest,
  DEPLOYMENT_APP_STATE_COOKIE,
  serializeDeploymentAppStateCookie,
  verifyAndConsumeDeploymentAppState,
} from '@/lib/hub/deployment-github-app';
import { getHumanAccess } from '@/lib/hub/human-token';
import { extractCookieValue, resolveConfiguredHubOrigin } from '@/lib/hub/publish-runner-manifest';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const CODE_RE = /^[A-Za-z0-9._-]{8,256}$/;

function clearCookie(res: NextResponse): NextResponse {
  res.headers.set('Set-Cookie', serializeDeploymentAppStateCookie('', 0));
  return res;
}

function redirectToGithubAdmin(origin: string, params: Record<string, string>): NextResponse {
  const dest = new URL('/admin/github', origin);
  for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
  const res = NextResponse.redirect(dest.toString(), 302);
  res.headers.set('Cache-Control', 'no-store');
  return clearCookie(res);
}

/** Step 2 callback: verifies single-use CSRF state and converts manifest code server-side (#1875). */
export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });

  let configuredOrigin: string;
  try {
    const cfg = getConfig();
    configuredOrigin = resolveConfiguredHubOrigin(cfg.tenant.publicUrl, process.env.AUTH_URL);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Hub Pulse public origin is not configured.' },
      { status: 503, headers: NO_STORE },
    );
  }

  const gate = await requireRole('admin');
  if ('response' in gate) return clearCookie(gate.response);

  const actorKey = String(gate.user.id || gate.user.email || '').trim();
  const reqUrl = new URL(req.url);
  const state = reqUrl.searchParams.get('state');
  const cookieDigest = extractCookieValue(req.headers.get('cookie'), DEPLOYMENT_APP_STATE_COOKIE);

  const verified = verifyAndConsumeDeploymentAppState({
    state,
    cookieDigest,
    secret: authSecret(),
    actorKey,
  });
  if (!verified.ok) {
    return clearCookie(
      NextResponse.json(
        { error: `Forbidden: ${verified.reason}` },
        { status: 403, headers: NO_STORE },
      ),
    );
  }

  const code = (reqUrl.searchParams.get('code') ?? '').trim();
  if (!CODE_RE.test(code)) {
    return clearCookie(
      NextResponse.json(
        { error: 'Invalid or missing GitHub App manifest conversion code.' },
        { status: 400, headers: NO_STORE },
      ),
    );
  }

  const access = await getHumanAccess();
  if (!access.token) {
    return redirectToGithubAdmin(configuredOrigin, {
      deployment_app_error: 'session_required',
    });
  }

  const result = await convertHubDeploymentGithubAppManifest(
    { humanToken: access.token },
    { code, org: verified.payload.org },
  );
  if (!result.ok) {
    return redirectToGithubAdmin(configuredOrigin, {
      deployment_app_error: 'convert_failed',
    });
  }

  return redirectToGithubAdmin(configuredOrigin, {
    deployment_app: 'app_created',
    app_slug: result.data.appSlug,
  });
}
