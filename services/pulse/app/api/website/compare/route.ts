import { type NextRequest, NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { controlApiFailure, websiteGate } from '../_guard';

export const dynamic = 'force-dynamic';

const SHA = /^[0-9a-f]{7,40}$/i;

/** Changed routes between two content commits (?a=<sha>&b=<sha>). */
export async function GET(req: NextRequest) {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  const a = req.nextUrl.searchParams.get('a') ?? '';
  const b = req.nextUrl.searchParams.get('b') ?? '';
  if (!SHA.test(a) || !SHA.test(b))
    return NextResponse.json({ error: 'a and b must be commit SHAs (7-40 hex)' }, { status: 400 });
  try {
    return NextResponse.json({ compare: await controlApi().compareSiteReview(a, b) });
  } catch (e) {
    return controlApiFailure(e);
  }
}
