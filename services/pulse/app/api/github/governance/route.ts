import { NextResponse } from 'next/server';
import { controlApiFailure, requireRole } from '@/app/api/admin/_guard';
import { controlApi } from '@/lib/control-api';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Opt-in read-only GitHub governance dashboard BFF (`/api/github/governance`, #2325).
 * Returns 404 unless FEATURE_GITHUB_GOVERNANCE=true.
 */
export async function GET(req: Request) {
  if (!isFeatureEnabled('githubGovernance')) return new NextResponse(null, { status: 404 });
  if (pulseMode() === 'hub') {
    return NextResponse.json({ error: 'Use /admin/github in hub mode' }, { status: 404 });
  }
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;

  const url = new URL(req.url);
  const repos = url.searchParams.get('repos') || undefined;
  try {
    const dashboard = await controlApi().getGithubGovernance(repos);
    return NextResponse.json(
      { ...dashboard, canMutatePolicy: false },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    return controlApiFailure(err);
  }
}
