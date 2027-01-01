import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { GITHUB_ORG_RE, GITHUB_REPO_RE } from '@/lib/deployment-github-app';
import { discoverHubDeploymentGithubAppInstallation } from '@/lib/hub/deployment-github-app';
import { getHumanAccess } from '@/lib/hub/human-token';
import { resolveConfiguredHubOrigin } from '@/lib/hub/publish-runner-manifest';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { isRequestBodyTooLarge, readRequestTextLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 4096;
const ALLOWED_KEYS = new Set(['org', 'expectedRepos']);

function bad(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

/** Discover and contract-verify the deployment GitHub App installation (#1875). */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });

  let configuredOrigin: string;
  try {
    const cfg = getConfig();
    configuredOrigin = resolveConfiguredHubOrigin(cfg.tenant.publicUrl, process.env.AUTH_URL);
  } catch (err) {
    return bad(
      503,
      err instanceof Error ? err.message : 'Hub Pulse public origin is not configured.',
    );
  }

  const csrf = sameOriginJson(req, configuredOrigin);
  if (csrf) return bad(403, `Forbidden: ${csrf}`);

  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const access = await getHumanAccess();
  if (!access.token) {
    return bad(access.state === 'retry' ? 503 : 401, 'Human hub-admin sign-in is required.');
  }

  let text = '';
  try {
    text = await readRequestTextLimited(req, MAX_BODY_BYTES);
  } catch (e) {
    if (isRequestBodyTooLarge(e))
      return NextResponse.json(
        { error: 'Request body too large' },
        { status: 413, headers: NO_STORE },
      );
    text = '';
  }
  if (text.length > MAX_BODY_BYTES) return bad(413, 'Request body is too large.');

  let body: Record<string, unknown> = {};
  if (text.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return bad(400, 'Request body must be valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return bad(400, 'Request body must be a JSON object.');
    }
    body = parsed as Record<string, unknown>;
    for (const k of Object.keys(body)) {
      if (!ALLOWED_KEYS.has(k)) return bad(400, `Unexpected field "${k}".`);
    }
  }

  const input: { org?: string; expectedRepos?: string[] } = {};
  if (body.org !== undefined && body.org !== '') {
    if (typeof body.org !== 'string' || !GITHUB_ORG_RE.test(body.org.trim())) {
      return bad(400, 'Enter a valid GitHub organization name.');
    }
    input.org = body.org.trim();
  }
  if (body.expectedRepos !== undefined) {
    if (
      !Array.isArray(body.expectedRepos) ||
      !body.expectedRepos.every((r) => typeof r === 'string' && GITHUB_REPO_RE.test(r.trim()))
    ) {
      return bad(400, 'expectedRepos must be an array of <org>/<repo>.');
    }
    input.expectedRepos = body.expectedRepos.map((r) => (r as string).trim());
  }

  const result = await discoverHubDeploymentGithubAppInstallation(
    { humanToken: access.token },
    input,
  );
  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.error || result.notice,
        ...(result.details ? result.details : {}),
      },
      { status: result.status, headers: NO_STORE },
    );
  }
  return NextResponse.json(result.data, { status: 200, headers: NO_STORE });
}
