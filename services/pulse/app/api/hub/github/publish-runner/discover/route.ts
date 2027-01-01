import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { discoverHubPublishRunnerInstallation } from '@/lib/hub/publish-runner-app';
import { resolveConfiguredHubOrigin } from '@/lib/hub/publish-runner-manifest';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { GITHUB_ORG_RE } from '@/lib/publish-runner-app';
import {
  BODY_LIMITS,
  isRequestBodyTooLarge,
  readRequestTextLimited,
} from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const NUMERIC_ID_RE = /^[1-9][0-9]{0,19}$/;
const ALLOWED_KEYS = new Set(['org', 'installationId']);

function bad(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

/**
 * Manual trigger for Step 3 installation ID discovery (#2607).
 * Calls Control API to query `GET /app/installations` with the stored App JWT and save
 * `platform--publish-runner--GITHUB-APP-INSTALL-ID`.
 */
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
    text = await readRequestTextLimited(req, BODY_LIMITS.hubMutation);
  } catch (e) {
    if (isRequestBodyTooLarge(e)) return bad(413, 'Request body is too large.');
    text = '';
  }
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
  }
  for (const k of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(k)) {
      return bad(400, `Unexpected field "${k}".`);
    }
  }

  let org: string | undefined;
  if (body.org !== undefined && body.org !== '') {
    if (typeof body.org !== 'string' || !GITHUB_ORG_RE.test(body.org.trim())) {
      return bad(400, 'Invalid GitHub organization name.');
    }
    org = body.org.trim();
  }

  let installationId: string | undefined;
  if (body.installationId !== undefined && body.installationId !== '') {
    const candidate = String(body.installationId).trim();
    if (!NUMERIC_ID_RE.test(candidate)) {
      return bad(400, 'Invalid GitHub App installationId.');
    }
    installationId = candidate;
  }

  const result = await discoverHubPublishRunnerInstallation(
    { humanToken: access.token },
    { ...(org ? { org } : {}), ...(installationId ? { installationId } : {}) },
  );
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
