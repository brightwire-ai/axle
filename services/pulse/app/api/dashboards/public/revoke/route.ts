import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import {
  deletePublicDashboard,
  getPublicDashboard,
  isValidShareToken,
} from '@/lib/dashboards/store';

export const dynamic = 'force-dynamic';

function gate() {
  return process.env.FEATURE_DASHBOARDS === 'true';
}

/**
 * POST /api/dashboards/public/revoke — admin-only.
 * Body: { token }. Deletes dashboards/public/<token>.json.
 */
export async function POST(req: NextRequest) {
  if (!gate()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAdmin(user)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!isValidShareToken(token)) {
    return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
  }

  // Load for audit fields (best-effort).
  let section: string | undefined;
  let id: string | undefined;
  try {
    const existing = await getPublicDashboard(token);
    section = existing?.section;
    id = existing?.id;
  } catch {
    // proceed to delete attempt
  }

  const ok = await deletePublicDashboard(token);
  if (!ok) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const ts = new Date().toISOString();
  console.log(
    JSON.stringify({
      evt: 'public_dashboard_revoke',
      actor: user.id || user.email || 'unknown',
      token,
      section: section ?? null,
      id: id ?? null,
      ts,
    }),
  );

  return NextResponse.json({ ok: true });
}
