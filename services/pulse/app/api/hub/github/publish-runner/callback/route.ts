import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { authSecret } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { convertHubPublishRunnerManifest } from '@/lib/hub/publish-runner-app';
import {
  extractCookieValue,
  PUBLISH_RUNNER_STATE_COOKIE,
  resolveConfiguredHubOrigin,
  serializeStateCookie,
  verifyAndConsumeManifestState,
} from '@/lib/hub/publish-runner-manifest';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const CODE_RE = /^[A-Za-z0-9._-]{8,256}$/;

function clearCookie(res: NextResponse): NextResponse {
  res.headers.set('Set-Cookie', serializeStateCookie('', 0));
  return res;
}

function redirectToGithubAdmin(origin: string, params: Record<string, string>): NextResponse {
  const dest = new URL('/admin/github', origin);
  for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
  const res = NextResponse.redirect(dest.toString(), 302);
  res.headers.set('Cache-Control', 'no-store');
  return clearCookie(res);
}

/**
 * Step 2 callback for the Azure publish-runner GitHub App Manifest wizard (#2607).
 * Verifies the signed single-use CSRF `state` bound to the authenticated `hub-admin` session and
 * HttpOnly cookie, then forwards `code` to Control API server-side. The PEM private key never
 * enters Pulse, browser responses, redirects, or logs.
 */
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
  const cookieDigest = extractCookieValue(req.headers.get('cookie'), PUBLISH_RUNNER_STATE_COOKIE);

  const verified = verifyAndConsumeManifestState({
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
      publish_runner_error: 'session_required',
    });
  }

  const result = await convertHubPublishRunnerManifest(
    { humanToken: access.token },
    { code, org: verified.payload.org, scope: verified.payload.scope },
  );
  if (!result.ok) {
    return redirectToGithubAdmin(configuredOrigin, {
      publish_runner_error: 'convert_failed',
    });
  }

  return redirectToGithubAdmin(configuredOrigin, {
    publish_runner: 'app_created',
    app_id: result.data.appId,
    app_slug: result.data.appSlug,
  });
}
