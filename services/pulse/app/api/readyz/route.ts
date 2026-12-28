import { NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { hasTenantIdentity, identityMode } from '@/lib/objects';

export const dynamic = 'force-dynamic';

/**
 * Readiness: the runtime config must validate against schemas/pulse-config.json
 * and the session secret must be present. No network calls (the pod must be
 * able to become Ready before the Control API or buckets are reachable).
 * Never returns config values, only names of what is missing and the tenant
 * identity mode (metadata | credential-file | adc | none), never a principal or token.
 */
export function GET() {
  const problems: string[] = [];
  try {
    const cfg = getConfig();
    if (!cfg.controlApi.tokenPresent) problems.push('CONTROL_API_TOKEN absent (console read-only)');
    if (!hasTenantIdentity())
      problems.push('tenant identity not configured (bucket-backed features unavailable)');
  } catch (e) {
    return NextResponse.json(
      { ready: false, error: e instanceof Error ? e.message : 'config invalid' },
      { status: 503 },
    );
  }
  if (!(process.env.PULSE_AUTH_SECRET || process.env.AUTH_SECRET)) {
    return NextResponse.json({ ready: false, error: 'PULSE_AUTH_SECRET absent' }, { status: 503 });
  }
  if (!process.env.PULSE_OIDC_CLIENT_SECRET) {
    return NextResponse.json(
      { ready: false, error: 'PULSE_OIDC_CLIENT_SECRET absent' },
      { status: 503 },
    );
  }
  return NextResponse.json({ ready: true, identity: identityMode(), warnings: problems });
}
