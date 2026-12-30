import { notFound, redirect } from 'next/navigation';
import { GithubGovernanceView } from '@/components/github/github-governance-view';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { controlApi } from '@/lib/control-api';
import type { GithubGovernanceDashboard } from '@/lib/github-governance';
import { loadHubGithubGovernance } from '@/lib/hub/github-governance';
import { hubCaller } from '@/lib/hub/human-token';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'GitHub · Pulse' };

/**
 * Shared GitHub Governance page (`/github`, #2325).
 * Default off on spokes unless `FEATURE_GITHUB_GOVERNANCE=true` (`404` via notFound / middleware).
 * On spokes this page is strictly read-only (`canMutatePolicy: false`); policy mutations stay on Hub Pulse.
 */
export default async function GithubGovernancePage() {
  if (!isFeatureEnabled('githubGovernance')) notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fgithub');

  if (pulseMode() === 'hub') {
    if (!isAdmin(user)) notFound();
    const caller = await hubCaller();
    const res = await loadHubGithubGovernance(
      caller.humanToken ? { humanToken: caller.humanToken } : {},
    );
    return (
      <div className="space-y-6 py-6">
        <header className="space-y-1">
          <h1 className="text-3xl font-bold text-brand-purple">GitHub governance</h1>
          <p className="text-sm text-brand-ink-soft">
            Tracked repository status, velocity metrics, and owner-gated auto-merge policy PRs.
          </p>
        </header>
        <GithubGovernanceView
          dashboard={res.ok ? res.data : null}
          errorNotice={res.ok ? null : res.notice}
          proposeUrl="/api/hub/github/governance/propose-pr"
        />
      </div>
    );
  }

  let dashboard: GithubGovernanceDashboard | null = null;
  let errorNotice: string | null = null;
  try {
    dashboard = await controlApi().getGithubGovernance();
  } catch (err) {
    errorNotice = err instanceof Error ? err.message : 'GitHub governance is unavailable.';
  }

  return (
    <div className="space-y-6 py-6">
      <header className="space-y-1">
        <h1 className="text-3xl font-bold text-brand-purple">GitHub governance</h1>
        <p className="text-sm text-brand-ink-soft">
          Read-only repository status, merge velocity, and active policy summary. Policy edits
          require owner authentication on Hub Pulse.
        </p>
      </header>
      <GithubGovernanceView
        dashboard={dashboard ? { ...dashboard, canMutatePolicy: false } : null}
        errorNotice={errorNotice}
        proposeUrl="/api/github/governance/propose-pr"
        spoke
      />
    </div>
  );
}
