import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { discoverHubPublishRunnerInstallation } from '@/lib/hub/publish-runner-app';
import { resolveConfiguredHubOrigin } from '@/lib/hub/publish-runner-manifest';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const NUMERIC_ID_RE = /^[1-9][0-9]{0,19}$/;

function redirectToGithubAdmin(origin: string, params: Record<string, string>): NextResponse {
  const dest = new URL('/admin/github', origin);
  for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
  const res = NextResponse.redirect(dest.toString(), 302);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

/**
 * Step 3 installation setup callback (#2607).
 * GitHub redirects here after the org owner installs the App. Control API authoritatively
 * verifies the installation via `GET /app/installations` with the App JWT and writes
 * `platform--publish-runner--GITHUB-APP-INSTALL-ID`.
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
  if ('response' in gate) return gate.response;

  const access = await getHumanAccess();
  if (!access.token) {
    return redirectToGithubAdmin(configuredOrigin, {
      publish_runner_error: 'session_required',
    });
  }

  const reqUrl = new URL(req.url);
  const rawInstallId = (reqUrl.searchParams.get('installation_id') ?? '').trim();
  const installationId = NUMERIC_ID_RE.test(rawInstallId) ? rawInstallId : undefined;

  const result = await discoverHubPublishRunnerInstallation(
    { humanToken: access.token },
    installationId ? { installationId } : {},
  );
  if (!result.ok) {
    return redirectToGithubAdmin(configuredOrigin, {
      publish_runner_error: 'install_discovery_failed',
    });
  }

  return redirectToGithubAdmin(configuredOrigin, {
    publish_runner: 'installed',
    installation_id: result.data.installationId,
  });
}
