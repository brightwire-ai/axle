import { type NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { isAdmin } from '@/lib/auth-types';
import { ControlApiError, normalizeTeamsPackage } from '@/lib/control-api-types';
import { hubSlug, type TenantRecord } from '@/lib/hub/admin';
import { type HubResult, hubClient, SLUG_RE } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function teamsFailureResponse(
  read: Extract<HubResult<unknown>, { ok: false }>,
  ctx: { meta: boolean; fleetFile: string; notConfiguredMessage: string },
): NextResponse {
  if (read.status === 409) {
    const rawVersion = read.details?.version;
    const version =
      typeof rawVersion === 'string' && SEMVER_RE.test(rawVersion.trim())
        ? rawVersion.trim()
        : null;
    const message = version
      ? `The Teams app changed since version ${version} was built. Raise the version in fleet (${ctx.fleetFile}) before downloading this package.`
      : `The Teams app changed but its version number did not. Raise the version in fleet (${ctx.fleetFile}) before downloading this package.`;
    return NextResponse.json(
      {
        error: 'version_bump_required',
        ...(version ? { version } : {}),
        fleetPath: ctx.fleetFile,
        message,
      },
      { status: 409, headers: NO_STORE },
    );
  }
  if (read.status === 422) {
    const errors = (Array.isArray(read.details?.errors) ? read.details.errors : [])
      .slice(0, 20)
      .map((x) => (typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 300));
    return NextResponse.json(
      {
        error: 'invalid_manifest',
        fleetPath: ctx.fleetFile,
        message: `The Teams app settings in fleet (${ctx.fleetFile}) are not valid.`,
        errors,
      },
      { status: 422, headers: NO_STORE },
    );
  }
  if (read.status === 503) {
    return NextResponse.json(
      {
        error: 'hub_not_configured',
        message: 'The hub cannot build Teams packages right now. Try again later.',
      },
      { status: 503, headers: NO_STORE },
    );
  }
  if (read.status === 404 && read.error === 'teams_not_configured') {
    if (ctx.meta) {
      return NextResponse.json(
        { package: { configured: false, reason: null } },
        { headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { error: 'not_configured', reason: null, message: ctx.notConfiguredMessage },
      { status: 404, headers: NO_STORE },
    );
  }
  if (read.status === 404) {
    return NextResponse.json(
      { error: 'unknown_tenant', message: 'Tenant is not on this hub roster.' },
      { status: 404, headers: NO_STORE },
    );
  }
  const status = read.status >= 400 && read.status < 600 ? read.status : 502;
  return NextResponse.json(
    { error: 'hub_package', message: read.notice },
    { status, headers: NO_STORE },
  );
}

/**
 * Hub & spoke Teams app packages (#1188, #2505). Hub mode 404s /api/admin/*, so the spoke Integrations route
 * cannot serve packages here. This path is under /api/hub and calls GET /api/tenants/:slug/teams/package as the
 * signed-in hub admin (on HUMAN_ROUTES, audited as `teams.package.built` with the hub admin as actor and the
 * target slug). Defaults to the hub's own slug; an optional `?slug=<spoke>` is validated against the hub's live
 * roster (`GET /api/tenants`) before calling the package builder. Viewers may read `?meta=1` (via the Pulse
 * service token) and are refused downloads (403).
 */
export async function GET(req: NextRequest) {
  if (pulseMode() !== 'hub' || !isFeatureEnabled('integrations'))
    return new NextResponse(null, { status: 404 });
  const meta = req.nextUrl.searchParams.get('meta') === '1';
  const gate = await requireRole(meta ? 'viewer' : 'admin');
  if ('response' in gate) return gate.response;

  // Control API refuses viewer tokens on HUMAN_ROUTES: only non-operator hub admins send a human token.
  const humanToken =
    isAdmin(gate.user) && gate.user.operator !== true ? (await getHumanAccess()).token : null;
  if (!meta && !humanToken) {
    return NextResponse.json(
      { error: 'sign_in', message: 'Sign in again to download the Teams package.' },
      { status: 401, headers: NO_STORE },
    );
  }

  const defaultSlug = hubSlug();
  const rawSlug = req.nextUrl.searchParams.get('slug');
  const slug = rawSlug === null || rawSlug === '' ? defaultSlug : rawSlug.trim();
  if (!SLUG_RE.test(slug)) {
    return NextResponse.json(
      { error: 'unknown_tenant', message: 'Tenant is not on this hub roster.' },
      { status: 404, headers: NO_STORE },
    );
  }

  const client = hubClient({ humanToken, timeoutMs: 30_000 });
  const isHub = slug === defaultSlug;
  if (!isHub) {
    const roster = await client.read<TenantRecord[]>('/api/tenants', { scope: 'tenants:read' });
    if (!roster.ok) {
      const status = roster.status >= 400 && roster.status < 600 ? roster.status : 502;
      return NextResponse.json(
        { error: 'hub_roster', message: roster.notice },
        { status, headers: NO_STORE },
      );
    }
    if (!Array.isArray(roster.data)) {
      return NextResponse.json(
        { error: 'hub_roster', message: 'Not available: the tenants answer was malformed.' },
        { status: 502, headers: NO_STORE },
      );
    }
    const onRoster = roster.data.some(
      (t) => t && typeof t.slug === 'string' && t.slug === slug && t.status !== 'decommissioned',
    );
    if (!onRoster) {
      return NextResponse.json(
        { error: 'unknown_tenant', message: 'Tenant is not on this hub roster.' },
        { status: 404, headers: NO_STORE },
      );
    }
  }

  const fleetFile = isHub ? 'hub/teams-app.yaml' : `spokes/${slug}/teams-app.yaml`;
  const notConfiguredMessage = isHub
    ? 'Microsoft Teams is not set up for this hub yet.'
    : `Microsoft Teams is not set up for ${slug} yet.`;
  const path = `/api/tenants/${encodeURIComponent(slug)}/teams/package${meta ? '?meta=1' : ''}`;
  const read = await client.read<unknown>(path, {
    scope: 'requests:read',
    includeErrorDetails: true,
  });
  if (!read.ok) {
    return teamsFailureResponse(read, { meta, fleetFile, notConfiguredMessage });
  }

  try {
    const pkg = normalizeTeamsPackage(read.data, path, !meta);
    if (meta) {
      delete pkg.zipBase64;
      return NextResponse.json({ package: pkg }, { headers: NO_STORE });
    }
    if (!pkg.configured || !pkg.zipBase64) {
      return NextResponse.json(
        {
          error: 'not_configured',
          reason: pkg.configured ? null : pkg.reason,
          message: notConfiguredMessage,
        },
        { status: 404, headers: NO_STORE },
      );
    }
    const bytes = Buffer.from(pkg.zipBase64, 'base64');
    if (
      bytes.length < 4 ||
      bytes[0] !== 0x50 ||
      bytes[1] !== 0x4b ||
      bytes[2] !== 0x03 ||
      bytes[3] !== 0x04
    ) {
      return NextResponse.json(
        {
          error: 'bad_package',
          message: 'The package from the hub is not a valid zip. Try again later.',
        },
        { status: 502, headers: NO_STORE },
      );
    }
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${pkg.filename}"`,
        'Content-Length': String(bytes.length),
        'Cache-Control': 'no-store',
        'X-Teams-Package-Version': pkg.version,
        'X-Teams-Package-Sha256': pkg.sha256,
      },
    });
  } catch (e) {
    if (e instanceof ControlApiError) {
      return NextResponse.json(
        { error: e.message },
        { status: e.status || 502, headers: NO_STORE },
      );
    }
    throw e;
  }
}
