import { NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { controlApiFailure, websiteGate } from '../_guard';

export const dynamic = 'force-dynamic';

/** Content inventory per collection and configured page group (pulse.config.website.pageGroups). */
export async function GET() {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  try {
    const pageGroups = getConfig().website.pageGroups;
    return NextResponse.json({
      inventory: await controlApi().getSiteReviewInventory(pageGroups),
      pageGroups,
    });
  } catch (e) {
    return controlApiFailure(e);
  }
}
