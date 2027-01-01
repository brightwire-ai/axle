import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { authSecret } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { DEPLOYMENT_APP_NAME_RE, GITHUB_ORG_RE } from '@/lib/deployment-github-app';
import {
  buildDeploymentAppManifest,
  buildDeploymentAppRedirectUrl,
  createDeploymentAppManifestState,
  DEPLOYMENT_APP_STATE_MAX_AGE_SECONDS,
  serializeDeploymentAppStateCookie,
} from '@/lib/hub/deployment-github-app';
import { getHumanAccess } from '@/lib/hub/human-token';
import { resolveConfiguredHubOrigin } from '@/lib/hub/publish-runner-manifest';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { isRequestBodyTooLarge, readRequestTextLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 4096;
const ALLOWED_KEYS = new Set(['org', 'appName']);

function bad(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

/** Step 1: Build private contract-matched GitHub App manifest and signed CSRF state cookie (#1875). */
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

  const secret = authSecret();
  if (!secret || secret.length < 16) {
    return bad(503, 'Session signing secret is not configured.');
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

  let rawBody: unknown = null;
  try {
    rawBody = JSON.parse(text);
  } catch {
    return bad(400, 'Request body must be valid JSON.');
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return bad(400, 'Request body must be a JSON object.');
  }
  const body = rawBody as Record<string, unknown>;
  for (const k of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(k)) return bad(400, `Unexpected field "${k}".`);
  }

  const org = typeof body.org === 'string' ? body.org.trim() : '';
  if (!GITHUB_ORG_RE.test(org)) return bad(400, 'Enter a valid GitHub organization name.');

  let appName = '';
  if (body.appName !== undefined && body.appName !== '') {
    if (typeof body.appName !== 'string') return bad(400, 'App name must be a string.');
    appName = body.appName.trim();
    if (appName && !DEPLOYMENT_APP_NAME_RE.test(appName)) {
      return bad(400, 'App name may use letters, numbers, spaces, and hyphens (max 34 chars).');
    }
  }

  const actorKey = String(gate.user.id || gate.user.email || '').trim();
  if (!actorKey) return bad(401, 'Authenticated hub-admin identity is missing.');

  const manifest = buildDeploymentAppManifest({
    org,
    appName: appName || undefined,
    origin: configuredOrigin,
  });
  const redirectUrl = buildDeploymentAppRedirectUrl(configuredOrigin);
  const { state, cookieDigest } = createDeploymentAppManifestState({
    secret,
    actorKey,
    org,
  });
  const actionUrl = `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(state)}`;
  const res = NextResponse.json(
    { actionUrl, manifest: JSON.stringify(manifest), redirectUrl, org },
    { status: 200, headers: NO_STORE },
  );
  res.headers.set(
    'Set-Cookie',
    serializeDeploymentAppStateCookie(cookieDigest, DEPLOYMENT_APP_STATE_MAX_AGE_SECONDS),
  );
  return res;
}
