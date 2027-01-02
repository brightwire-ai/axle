import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubCaller } from '@/lib/hub/human-token';
import { loadTodayPageModel } from '@/lib/hub/today-page';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Today page model as JSON for timer refresh and the manual Refresh button. */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    return NextResponse.json(
      {
        error: 'Unauthorized: sign in required',
        code: 'SESSION_EXPIRED',
        signInPath: '/auth/signin',
      },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const { model } = await loadTodayPageModel(caller);
  return NextResponse.json(model, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
