import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadHubDeploymentGithubAppStatus } from '@/lib/hub/deployment-github-app';
import { getHumanAccess } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Read-only status & drift view for the deployment GitHub App (#1875). */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token) {
    return NextResponse.json(
      { error: 'Human hub-admin sign-in is required.' },
      { status: access.state === 'retry' ? 503 : 401, headers: NO_STORE },
    );
  }
  const res = await loadHubDeploymentGithubAppStatus({ humanToken: access.token });
  if (!res.ok) {
    return NextResponse.json({ error: res.notice }, { status: res.status, headers: NO_STORE });
  }
  return NextResponse.json(res.data, { status: 200, headers: NO_STORE });
}
