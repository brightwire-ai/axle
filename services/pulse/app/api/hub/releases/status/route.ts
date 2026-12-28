import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubCaller } from '@/lib/hub/human-token';
import { loadHubReleases } from '@/lib/hub/releases';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Live status poll for the Hub Releases & GitHub page (/admin/releases).
 * Hub mode + admin role only. Returns current adopt-release runs, open adopt PRs, and Argo CD sync/health.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const caller = await hubCaller();
  const model = await loadHubReleases(caller.humanToken ? { humanToken: caller.humanToken } : {});
  return NextResponse.json(
    {
      checkedAt: new Date(model.now).toISOString(),
      reauth: caller.humanState === 'reauth',
      updatesAvailableCount: model.updatesAvailableCount,
      adoptRuns: model.adoptRuns?.ok ? model.adoptRuns.data : [],
      adoptPulls: model.fleetPulls?.ok ? model.fleetPulls.data.filter((p) => p.isAdoptPr) : [],
      autoUpdate: model.autoUpdate?.ok ? model.autoUpdate.data : null,
      deployedApps: model.deployedApps.map((a) => ({
        name: a.name,
        chart: a.chart,
        deployedVersion: a.deployedVersion,
        availableVersion: a.availableVersion,
        delta: a.delta,
        syncStatus: a.syncStatus,
        healthStatus: a.healthStatus,
      })),
    },
    { headers: NO_STORE },
  );
}
