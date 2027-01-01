import { cell, ExtLink, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import type { GithubGovernanceDashboard } from '@/lib/github-governance';
import { GithubPolicyControls } from './github-policy-controls';

function safeHttps(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function MetricCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail?: string;
}) {
  return (
    <div className="rounded-xl border border-brand-border p-4">
      <p className="text-xs text-brand-ink-soft">{label}</p>
      <p className="mt-1 text-2xl font-bold text-brand-purple">{value}</p>
      {detail ? <p className="mt-1 text-xs text-brand-ink-soft">{detail}</p> : null}
    </div>
  );
}

/**
 * Shared Pulse GitHub Governance dashboard (#2325), usable on Hub Pulse (`/admin/github`)
 * and opt-in Spoke Pulse (`/github`, read-only).
 */
export function GithubGovernanceView({
  dashboard,
  errorNotice = null,
  proposeUrl = '/api/hub/github/governance/propose-pr',
  spoke = false,
}: {
  dashboard: GithubGovernanceDashboard | null;
  errorNotice?: string | null;
  proposeUrl?: string;
  /** Spoke pages opt into shared plain notices and mobile stacking card tables without changing hub output. */
  spoke?: boolean;
}) {
  if (errorNotice) {
    return spoke ? (
      <Notice role="alert" tone="error" notice={errorNotice} />
    ) : (
      <div
        role="alert"
        className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-900"
      >
        {errorNotice}
      </div>
    );
  }
  if (!dashboard) {
    return spoke ? (
      <Notice>GitHub governance data is unavailable.</Notice>
    ) : (
      <div className="rounded-xl border border-brand-border p-4 text-sm text-brand-ink-soft">
        GitHub governance data is unavailable.
      </div>
    );
  }
  if (!dashboard.enabled) {
    return spoke ? (
      <Notice detail="GITHUB_GOVERNANCE_ENABLED=true">
        GitHub governance is disabled. Ask the hub admin to enable GitHub governance and configure
        tracked repositories to activate this dashboard.
      </Notice>
    ) : (
      <div className="rounded-xl border border-brand-border p-4 text-sm text-brand-ink-soft">
        GitHub governance is disabled. Enable{' '}
        <code className="font-mono">GITHUB_GOVERNANCE_ENABLED=true</code> and configure tracked
        repositories on the Control API to activate this dashboard.
      </div>
    );
  }

  const { rollup, repos, policy, presets = [], unavailable = {} } = dashboard;
  const unavailableEntries = Object.entries(unavailable);

  return (
    <div className="space-y-8">
      {unavailableEntries.length > 0 ? (
        spoke ? (
          <Notice tone="warn" detail={unavailableEntries.map(([k, v]) => `${k}: ${v}`).join('; ')}>
            Some GitHub governance data is temporarily unavailable.
          </Notice>
        ) : (
          <div
            role="status"
            className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
          >
            Partly available: {unavailableEntries.map(([k, v]) => `${k}: ${v}`).join('; ')}
          </div>
        )
      ) : null}

      <section aria-label="Velocity summary" className="space-y-3">
        <h2 className="text-lg font-semibold text-brand-purple">Rolled-up status &amp; velocity</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="Open issues"
            value={rollup.openIssues.total}
            detail={`needs-triage ${rollup.openIssues.byLabel['needs-triage'] ?? 0} · accepted ${rollup.openIssues.byLabel.accepted ?? 0} · agent:running ${rollup.openIssues.byLabel['agent:running'] ?? 0}`}
          />
          <MetricCard
            label="Open pull requests"
            value={rollup.openPulls.total}
            detail={`green ${rollup.openPulls.byLabel['tier:green'] ?? 0} · yellow ${rollup.openPulls.byLabel['tier:yellow'] ?? 0} · red ${rollup.openPulls.byLabel['tier:red'] ?? 0}`}
          />
          <MetricCard
            label="PR velocity (7d)"
            value={`${rollup.velocity.prsMerged7d} merged`}
            detail={`${rollup.velocity.prsMergedPerDay}/day · 24h: ${rollup.velocity.prsMerged24h} · median TTM: ${rollup.velocity.medianTimeToMergeHours != null ? `${rollup.velocity.medianTimeToMergeHours}h` : '—'}`}
          />
          <MetricCard
            label="CI &amp; review attention"
            value={
              rollup.ciHealth.failingCheckPrs +
              rollup.ciHealth.stalledAgentClaims +
              rollup.ciHealth.blockedOnOwnerReview
            }
            detail={`failing CI ${rollup.ciHealth.failingCheckPrs} · stalled claims ${rollup.ciHealth.stalledAgentClaims} · owner-held ${rollup.ciHealth.blockedOnOwnerReview}`}
          />
        </div>
      </section>

      <section aria-label="Tracked repositories" className="space-y-3">
        <h2 className="text-lg font-semibold text-brand-purple">Tracked repositories</h2>
        {spoke ? (
          <StackTable
            caption="Tracked repositories"
            captionSrOnly
            columns={[
              'Repository',
              'Issues (triage / accepted / running / awaiting)',
              'PRs (green / yellow / red)',
              'CI health',
              'Velocity (7d)',
            ]}
            count={repos.length}
            empty={<Notice>No tracked repositories configured.</Notice>}
          >
            {repos.map((r) => (
              <tr key={r.repo} className={rowCls}>
                <th scope="row" className={`${cell} font-mono text-xs font-semibold`}>
                  {r.repo}
                </th>
                <td className={`${cell} text-xs`}>
                  {r.openIssues.total} ({r.openIssues.byLabel['needs-triage'] ?? 0} /{' '}
                  {r.openIssues.byLabel.accepted ?? 0} /{' '}
                  {r.openIssues.byLabel['agent:running'] ?? 0} /{' '}
                  {r.openIssues.byLabel['awaiting:maintainer'] ?? 0})
                </td>
                <td className={`${cell} text-xs`}>
                  {r.openPulls.total} ({r.openPulls.byLabel['tier:green'] ?? 0} /{' '}
                  {r.openPulls.byLabel['tier:yellow'] ?? 0} / {r.openPulls.byLabel['tier:red'] ?? 0}
                  )
                </td>
                <td className={`${cell} text-xs`}>
                  branch {r.ciHealth.defaultBranch} · failing {r.ciHealth.failingCheckPrs} · stalled{' '}
                  {r.ciHealth.stalledAgentClaims} · blocked {r.ciHealth.blockedOnOwnerReview}
                </td>
                <td className={`${cell} text-xs`}>
                  {r.velocity.prsMerged7d} PRs ({r.velocity.prsMergedPerDay}/d), issues +
                  {r.velocity.issuesOpened7d}/-{r.velocity.issuesClosed7d}
                </td>
              </tr>
            ))}
          </StackTable>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-brand-border">
            <table className="w-full text-left text-xs">
              <thead className="bg-brand-surface-soft">
                <tr>
                  <th className="p-3">Repository</th>
                  <th className="p-3">Issues (triage / accepted / running / awaiting)</th>
                  <th className="p-3">PRs (green / yellow / red)</th>
                  <th className="p-3">CI health</th>
                  <th className="p-3">Velocity (7d)</th>
                </tr>
              </thead>
              <tbody>
                {repos.length === 0 ? (
                  <tr className="border-t border-brand-border">
                    <td colSpan={5} className="p-3 text-brand-ink-soft">
                      No tracked repositories configured.
                    </td>
                  </tr>
                ) : (
                  repos.map((r) => (
                    <tr key={r.repo} className="border-t border-brand-border">
                      <td className="p-3 font-mono font-semibold">{r.repo}</td>
                      <td className="p-3">
                        {r.openIssues.total} ({r.openIssues.byLabel['needs-triage'] ?? 0} /{' '}
                        {r.openIssues.byLabel.accepted ?? 0} /{' '}
                        {r.openIssues.byLabel['agent:running'] ?? 0} /{' '}
                        {r.openIssues.byLabel['awaiting:maintainer'] ?? 0})
                      </td>
                      <td className="p-3">
                        {r.openPulls.total} ({r.openPulls.byLabel['tier:green'] ?? 0} /{' '}
                        {r.openPulls.byLabel['tier:yellow'] ?? 0} /{' '}
                        {r.openPulls.byLabel['tier:red'] ?? 0})
                      </td>
                      <td className="p-3">
                        branch {r.ciHealth.defaultBranch} · failing {r.ciHealth.failingCheckPrs} ·
                        stalled {r.ciHealth.stalledAgentClaims} · blocked{' '}
                        {r.ciHealth.blockedOnOwnerReview}
                      </td>
                      <td className="p-3">
                        {r.velocity.prsMerged7d} PRs ({r.velocity.prsMergedPerDay}/d), issues +
                        {r.velocity.issuesOpened7d}/-{r.velocity.issuesClosed7d}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-label="Recent bot merges" className="space-y-3">
        <h2 className="text-lg font-semibold text-brand-purple">
          Recent merges &amp; actor attribution
        </h2>
        {spoke ? (
          <StackTable
            caption="Recent merges & actor attribution"
            captionSrOnly
            columns={['PR', 'Source', 'Author', 'Merged']}
            count={rollup.recentMerges.length}
            empty={<Notice>No recent merges recorded.</Notice>}
          >
            {rollup.recentMerges.map((m) => {
              const href = safeHttps(m.url);
              return (
                <tr key={`${m.repo}#${m.number}`} className={rowCls}>
                  <th scope="row" className={`${cell} text-xs font-normal`}>
                    {href ? (
                      <ExtLink href={href}>
                        <span className="font-semibold">
                          {m.repo}#{m.number}
                        </span>
                      </ExtLink>
                    ) : (
                      <span className="font-semibold">
                        {m.repo}#{m.number}
                      </span>
                    )}{' '}
                    <span>{m.title}</span>
                  </th>
                  <td className={`${cell} font-mono text-xs`}>{m.sourceLabel}</td>
                  <td className={`${cell} text-xs`}>{m.author ?? '—'}</td>
                  <td className={`${cell} text-xs`}>{m.mergedAt ?? '—'}</td>
                </tr>
              );
            })}
          </StackTable>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-brand-border">
            <table className="w-full text-left text-xs">
              <thead className="bg-brand-surface-soft">
                <tr>
                  <th className="p-3">PR</th>
                  <th className="p-3">Source</th>
                  <th className="p-3">Author</th>
                  <th className="p-3">Merged</th>
                </tr>
              </thead>
              <tbody>
                {rollup.recentMerges.length === 0 ? (
                  <tr className="border-t border-brand-border">
                    <td colSpan={4} className="p-3 text-brand-ink-soft">
                      No recent merges recorded.
                    </td>
                  </tr>
                ) : (
                  rollup.recentMerges.map((m) => {
                    const href = safeHttps(m.url);
                    return (
                      <tr key={`${m.repo}#${m.number}`} className="border-t border-brand-border">
                        <td className="p-3">
                          {href ? (
                            <a
                              href={href}
                              target="_blank"
                              rel="noreferrer"
                              className="font-semibold text-brand-purple underline"
                            >
                              {m.repo}#{m.number}
                            </a>
                          ) : (
                            <span className="font-semibold">
                              {m.repo}#{m.number}
                            </span>
                          )}{' '}
                          <span>{m.title}</span>
                        </td>
                        <td className="p-3 font-mono">{m.sourceLabel}</td>
                        <td className="p-3">{m.author ?? '—'}</td>
                        <td className="p-3">{m.mergedAt ?? '—'}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {policy ? (
        <GithubPolicyControls
          policy={policy}
          presets={presets}
          canMutatePolicy={dashboard.canMutatePolicy}
          proposeUrl={proposeUrl}
        />
      ) : (
        <section
          aria-label="Hub policy controls"
          className="rounded-xl border border-brand-border p-4 text-xs text-brand-ink-soft"
        >
          Hub auto-merge policy settings are scoped to Hub Pulse and are not exposed on spoke
          dashboards.
        </section>
      )}
    </div>
  );
}
