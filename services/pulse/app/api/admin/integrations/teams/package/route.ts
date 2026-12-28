import { type NextRequest, NextResponse } from 'next/server';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { isFeatureEnabled } from '@/lib/modules';
import { controlApiFailure, requireRole } from '../../../_guard';

export const dynamic = 'force-dynamic';

/**
 * Microsoft Teams app package for this tenant (docs/plan/pulse-teams-package-plan.md 2.3, TP04).
 *
 * GET ?meta=1  -> status JSON (pulse-viewer): configured or not, version, fleet commit.
 * GET          -> the zip as an attachment (pulse-admin); the signed-in user's
 *                 email goes to the Control API as x-axle-on-behalf-of (audit actor).
 *
 * Off (404) unless FEATURE_INTEGRATIONS=true; the middleware gates the prefix too.
 */
export async function GET(req: NextRequest) {
  if (!isFeatureEnabled('integrations')) return new NextResponse(null, { status: 404 });
  const meta = req.nextUrl.searchParams.get('meta') === '1';

  const gate = await requireRole(meta ? 'viewer' : 'admin');
  if ('response' in gate) return gate.response;

  try {
    if (meta) {
      return NextResponse.json(
        { package: await controlApi().getTeamsPackageMeta() },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const pkg = await controlApi().getTeamsPackage({ onBehalfOf: gate.user.email });
    if (!pkg.configured) {
      return NextResponse.json(
        {
          error: 'not_configured',
          reason: pkg.reason,
          message: 'Microsoft Teams is not set up for this workspace yet.',
        },
        { status: 404 },
      );
    }
    const bytes = Buffer.from(pkg.zipBase64 ?? '', 'base64');
    // PK\x03\x04: refuse to hand the browser something that is not a zip.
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
        { status: 502 },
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
    return teamsFailure(e, meta);
  }
}

function teamsFailure(e: unknown, meta: boolean): NextResponse {
  if (e instanceof ControlApiError) {
    const code = typeof e.body?.error === 'string' ? e.body.error : e.message;
    if (e.status === 409) {
      return NextResponse.json(
        {
          error: 'version_bump_required',
          message:
            'The Teams app changed but its version number did not. The hub team has to raise the version before this package can be downloaded.',
        },
        { status: 409 },
      );
    }
    if (e.status === 422) {
      const errors = (Array.isArray(e.body?.errors) ? e.body.errors : [])
        .slice(0, 20)
        .map((x) => (typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 300));
      return NextResponse.json(
        {
          error: 'invalid_manifest',
          message:
            'The Teams app settings for this workspace are not valid. The hub team has to fix them.',
          errors,
        },
        { status: 422 },
      );
    }
    if (e.status === 503) {
      return NextResponse.json(
        {
          error: 'hub_not_configured',
          message: 'The hub cannot build Teams packages right now. Try again later.',
        },
        { status: 503 },
      );
    }
    // The plan's first draft answered "not configured" with 404 teams_not_configured; treat it as a status.
    if (e.status === 404 && code === 'teams_not_configured') {
      if (meta)
        return NextResponse.json(
          { package: { configured: false, reason: null } },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      return NextResponse.json(
        {
          error: 'not_configured',
          reason: null,
          message: 'Microsoft Teams is not set up for this workspace yet.',
        },
        { status: 404 },
      );
    }
  }
  return controlApiFailure(e);
}
