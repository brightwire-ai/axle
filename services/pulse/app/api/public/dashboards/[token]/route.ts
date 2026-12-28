import { getPublicDashboard, isValidShareToken } from '@/lib/dashboards/store';
import { publicError, publicJson } from '@/lib/public-response';

export const dynamic = 'force-dynamic';

/**
 * Public dashboard read API — no session.
 * Flag-gated; returns the full pulse.dashboard.v1 doc for a share token.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  if (process.env.FEATURE_PUBLIC_DASHBOARDS !== 'true') {
    return publicError(404, 'Not found');
  }

  const { token } = await params;
  if (!isValidShareToken(token)) {
    return publicError(404, 'Not found');
  }

  try {
    const dashboard = await getPublicDashboard(token);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!dashboard || dashboard.visibility !== 'public') {
      return publicError(404, 'Not found');
    }
    return publicJson({ dashboard });
  } catch {
    return publicError(500, 'Query failed');
  }
}
