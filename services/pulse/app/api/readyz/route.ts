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
    const detail = e instanceof Error ? e.message : 'config invalid';
    console.error(`readyz config invalid: ${detail}`);
    return NextResponse.json({ ready: false }, { status: 503 });
  }
  if (!(process.env.PULSE_AUTH_SECRET || process.env.AUTH_SECRET)) {
    console.error('readyz: PULSE_AUTH_SECRET absent');
    return NextResponse.json({ ready: false }, { status: 503 });
  }
  if (!process.env.PULSE_OIDC_CLIENT_SECRET) {
    console.error('readyz: PULSE_OIDC_CLIENT_SECRET absent');
    return NextResponse.json({ ready: false }, { status: 503 });
  }
  return NextResponse.json({ ready: true, identity: identityMode(), warnings: problems });
}
