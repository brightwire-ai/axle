import { NextResponse } from 'next/server';
import { ControlApiError } from '@/lib/control-api';
import { scrubProbeText } from '@/lib/integrations/mercury';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Control API failures for the Mercury tile. The message is scrubbed; other errors stay generic. */
export function probeFailure(e: unknown): NextResponse {
  if (e instanceof ControlApiError) {
    const status =
      e.status === 0
        ? 503
        : e.status === 401 || e.status === 403
          ? 502
          : e.status >= 500
            ? 502
            : e.status;
    return NextResponse.json(
      { error: scrubProbeText(e.message) || 'The hub did not answer.' },
      { status, headers: NO_STORE },
    );
  }
  return NextResponse.json(
    { error: 'The hub did not answer.' },
    { status: 502, headers: NO_STORE },
  );
}
