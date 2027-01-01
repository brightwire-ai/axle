import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { isAdmin, isViewer, type PulseUser } from '@/lib/auth-types';
import { ControlApiError } from '@/lib/control-api';

/** Session + role gate for /api/admin/*. Viewer for reads, admin for writes. */
export async function requireRole(
  level: 'viewer' | 'admin',
): Promise<{ user: PulseUser } | { response: NextResponse }> {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) return { response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  // Operator sessions (MS11) are read-only: refused on every admin-level route before any role check.
  if (level === 'admin' && user.operator === true)
    return {
      response: NextResponse.json(
        { error: 'Forbidden: hub admin operator sessions are read-only' },
        { status: 403 },
      ),
    };
  const ok = level === 'admin' ? isAdmin(user) : isViewer(user) || isAdmin(user);
  if (!ok)
    return {
      response: NextResponse.json(
        { error: `Forbidden: pulse-${level} role required` },
        { status: 403 },
      ),
    };
  return { user };
}

/** Map Control API failures to a JSON response without leaking the token or upstream body. */
export function controlApiFailure(e: unknown): NextResponse {
  if (e instanceof ControlApiError) {
    if (e.status === 0)
      return NextResponse.json(
        { error: 'Control API not configured for this Pulse', pending: true },
        { status: 503 },
      );
    const status = e.status === 401 || e.status === 403 ? 502 : e.status >= 500 ? 502 : e.status;
    console.error(`Control API failure status=${e.status}: ${e.message}`);
    return NextResponse.json({ error: 'Control API request failed' }, { status });
  }
  const detail = e instanceof Error ? e.message : 'Control API call failed';
  console.error(`Control API call failed: ${detail}`);
  return NextResponse.json({ error: 'Control API request failed' }, { status: 502 });
}
