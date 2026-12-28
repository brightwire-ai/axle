import { type NextRequest, NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { controlApiFailure, websiteGate } from '../_guard';

export const dynamic = 'force-dynamic';

/** Dev builds and production releases, newest first (?env=dev|prod&route=/path/). */
export async function GET(req: NextRequest) {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  const envParam = req.nextUrl.searchParams.get('env');
  const route = req.nextUrl.searchParams.get('route') ?? undefined;
  if (envParam && envParam !== 'dev' && envParam !== 'prod')
    return NextResponse.json({ error: 'env must be dev or prod' }, { status: 400 });
  if (route !== undefined && !/^\/[A-Za-z0-9._~\-/]{0,300}$/.test(route))
    return NextResponse.json(
      { error: 'route must be a site path such as /blog/hello/' },
      { status: 400 },
    );
  try {
    return NextResponse.json({
      history: await controlApi().getSiteReviewHistory({
        env: (envParam as 'dev' | 'prod' | null) ?? undefined,
        route,
      }),
    });
  } catch (e) {
    return controlApiFailure(e);
  }
}
