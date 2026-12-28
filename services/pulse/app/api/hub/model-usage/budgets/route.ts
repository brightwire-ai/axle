import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadBudgetPlan } from '@/lib/hub/budgets-control';
import { getHumanAccess } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Try again in a moment.';

/** Read live LiteLLM vs GitOps budget plan & drift (hub mode, hub-admin only). */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const res = await loadBudgetPlan({ humanToken: access.token });
  if (res.ok) return NextResponse.json(res.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 409, 503].includes(res.status) ? res.status : 502;
  return NextResponse.json({ error: res.notice }, { status, headers: NO_STORE });
}
