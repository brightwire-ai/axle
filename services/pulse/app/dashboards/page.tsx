import { redirect } from 'next/navigation';
import { DashboardManager } from '@/components/dashboards/manager';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { type DashboardListItem, listDashboards } from '@/lib/dashboards/store';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Dashboards — Pulse',
  description: 'Agent-authored data dashboards.',
};

/**
 * Dashboards management screen. Server-gated on FEATURE_DASHBOARDS (non-public)
 * so we avoid baking a NEXT_PUBLIC flag into the bundle. Lists shared + the
 * caller's private dashboards by section on the server so the first render
 * already shows the dashboard list, empty state, or a plain notice.
 */
export default async function DashboardsPage() {
  if (process.env.FEATURE_DASHBOARDS !== 'true') {
    redirect('/');
  }
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) {
    redirect('/auth/signin');
  }

  let initialData: { items: DashboardListItem[]; sections: string[] } | undefined;
  let initialError: string | null = null;
  try {
    initialData = await listDashboards(user.id);
  } catch (e) {
    initialError = e instanceof Error && e.message ? e.message : 'Could not load dashboards.';
  }

  return (
    <DashboardManager
      isAdmin={isAdmin(user)}
      initialData={initialData}
      initialError={initialError}
    />
  );
}
