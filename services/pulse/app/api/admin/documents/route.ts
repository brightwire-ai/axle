import { NextResponse } from 'next/server';
import { controlApi, documentsFromTelemetry } from '@/lib/control-api';
import { controlApiFailure, requireRole } from '../_guard';

export const dynamic = 'force-dynamic';

/** Tenant document memory from the latest telemetry `documents` block (RAG plan RG11). */
export async function GET() {
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  try {
    const telemetry = await controlApi().getTelemetry(1);
    return NextResponse.json({ documents: documentsFromTelemetry(telemetry) });
  } catch (e) {
    return controlApiFailure(e);
  }
}
