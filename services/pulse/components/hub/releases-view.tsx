import type { ReactNode } from 'react';
import { ageHours, formatAge } from '@/lib/hub/control-api';
import { safeHref } from '@/lib/hub/queue';
import type { HubReleasesModel, VersionDelta } from '@/lib/hub/releases';
import { cell, ExtLink, HubNotice, HubTable, rowCls, StateBadge, toneOf } from './hub-ui';
import { ReleaseAdoptPanel } from './release-adopt-panel';
import { ReleaseAutoUpdatePanel } from './release-auto-update-panel';
import { TestbedLeasePanel } from './testbed-lease-panel';

export const DEPLOYED_APPS_COLUMNS = [
  'Application',
  'Namespace',
  'Chart',
  'Deployed',
  'Available',
  'Version status',
  'Sync / Health',
];

export const DEPLOYED_IMAGES_COLUMNS = [
  'Artifact',
  'Kind',
  'Deployed digest',
  'Available digest',
  'Status',
  'Workloads',
];

export const MANIFEST_COLUMNS = [
  'Release',
  'Provenance',
  'Commit',
  'Contents',
  'Recorded',
  'Source run',
];

export const WORKFLOW_RUN_COLUMNS = ['Run', 'Status', 'Conclusion', 'Event', 'Started'];

export const FLEET_PULL_COLUMNS = ['PR', 'Branch', 'Merge class', 'Checks', 'Updated'];

export const HUB_ISSUE_COLUMNS = ['Issue', 'Labels', 'Updated'];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3">
      <h2 className="text-xl font-semibold text-brand-purple">{title}</h2>
      {children}
    </section>
  );
}

function deltaBadge(delta: VersionDelta) {
  switch (delta) {
    case 'up-to-date':
      return <StateBadge label="Up to date" tone="healthy" />;
    case 'update-available':
      return <StateBadge label="Update available" tone="degraded" />;
    case 'ahead':
      return <StateBadge label="Ahead" tone="healthy" />;
    default:
      return <StateBadge label="Unknown" tone="unknown" />;
  }
}

const shortDigest = (d: string | null | undefined) =>
  d?.startsWith('sha256:') ? `sha256:${d.slice(7, 19)}` : (d ?? '—');

const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 8) : '—');

function ageText(iso: string | null | undefined, now: number): string {
  if (!iso) return '—';
  const h = ageHours(iso, now);
  return h === null ? '—' : `${formatAge(h)} ago`;
}

/**
 * Hub Releases & GitHub view (/admin/releases).
 * Every section reads from the server-loaded HubReleasesModel and degrades independently on error.
 */
export function ReleasesView({
  model,
  reauth = false,
}: {
  model: HubReleasesModel;
  reauth?: boolean;
}) {
  const {
    now,
    hubContext,
    manifests,
    argo,
    deployedApps,
    deployedImages,
    updatesAvailableCount,
    fleetPulls,
    hubIssues,
    adoptRuns,
    autoUpdate,
    testbedLeases,
  } = model;
  const ctx = hubContext.ok ? hubContext.data : null;
  const fleetHref = safeHref(ctx?.fleetUrl);
  const platformHref = safeHref(ctx?.platformUrl);
  const actionsHref =
    ctx?.adoptWorkflow.repo && ctx.adoptWorkflow.workflow
      ? safeHref(
          `https://github.com/${ctx.adoptWorkflow.repo}/actions/workflows/${ctx.adoptWorkflow.workflow}`,
        )
      : null;

  return (
    <div className="space-y-8">
      {reauth ? (
        <HubNotice>
          Your hub sign-in has expired, so some reads fell back to the Pulse service token and
          workflow runs are unavailable.{' '}
          <a
            className="touch-target text-brand-purple underline"
            href="/auth/signin?callbackUrl=%2Fadmin%2Freleases"
          >
            Sign in again
          </a>
        </HubNotice>
      ) : null}

      <Section title="Hub overview & GitHub links">
        {!hubContext.ok ? (
          <HubNotice what="GitHub context" notice={hubContext.notice} />
        ) : (
          <div className="grid gap-4 rounded-xl border border-brand-border bg-brand-surface-soft p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs font-semibold text-brand-ink-soft">Version status</div>
              <div className="mt-1">
                {updatesAvailableCount > 0 ? (
                  <StateBadge
                    label={`${updatesAvailableCount} update${updatesAvailableCount === 1 ? '' : 's'} available`}
                    tone="degraded"
                  />
                ) : (
                  <StateBadge label="Up to date" tone="healthy" />
                )}
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold text-brand-ink-soft">Fleet repository</div>
              <div className="mt-1">
                {fleetHref && ctx?.fleetRepo ? (
                  <ExtLink href={fleetHref}>{ctx.fleetRepo}</ExtLink>
                ) : (
                  <span className="text-brand-ink-soft">Not configured</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold text-brand-ink-soft">Platform repository</div>
              <div className="mt-1">
                {platformHref && ctx?.platformRepo ? (
                  <ExtLink href={platformHref}>{ctx.platformRepo}</ExtLink>
                ) : (
                  <span className="text-brand-ink-soft">Not configured</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold text-brand-ink-soft">
                Adopt workflow &amp; filer id
              </div>
              <div className="mt-1 space-y-1">
                <div>
                  {ctx?.adoptWorkflow.configured ? (
                    actionsHref ? (
                      <ExtLink href={actionsHref}>{ctx.adoptWorkflow.workflow}</ExtLink>
                    ) : (
                      <code>{ctx.adoptWorkflow.workflow}</code>
                    )
                  ) : (
                    <span className="text-brand-ink-soft">adopt-release dispatch unavailable</span>
                  )}
                </div>
                <div className="text-xs text-brand-ink-soft">
                  Issues label: <code>from:{ctx?.issueFrom ?? 'hub'}</code>
                </div>
              </div>
            </div>
          </div>
        )}
      </Section>

      {autoUpdate ? (
        autoUpdate.ok ? (
          <ReleaseAutoUpdatePanel
            initialPolicy={autoUpdate.data}
            workflowConfigured={Boolean(ctx?.adoptWorkflow.configured)}
          />
        ) : (
          <Section title="Auto-update (opt-in automatic adoption)">
            <HubNotice what="Auto-update policy" notice={autoUpdate.notice} />
          </Section>
        )
      ) : null}

      {testbedLeases?.ok &&
      testbedLeases.data.enabled &&
      testbedLeases.data.deploymentTier === 'testbed' ? (
        <TestbedLeasePanel initialStatus={testbedLeases.data} />
      ) : null}

      {ctx ? (
        <ReleaseAdoptPanel
          adoptWorkflow={ctx.adoptWorkflow}
          manifests={manifests.ok ? manifests.data : []}
          initialRuns={adoptRuns?.ok ? adoptRuns.data : []}
          initialAdoptPulls={fleetPulls?.ok ? fleetPulls.data.filter((p) => p.isAdoptPr) : []}
          initialApps={deployedApps}
        />
      ) : null}

      <Section title="Deployed vs. available chart pins">
        {!argo.ok ? (
          <HubNotice what="Argo CD applications" notice={argo.notice} />
        ) : (
          <HubTable
            caption="Argo CD applications compared against the newest signed chart version in the hub catalog"
            columns={DEPLOYED_APPS_COLUMNS}
            count={deployedApps.length}
            empty="No Argo CD applications found."
          >
            {deployedApps.map((app) => (
              <tr key={app.name} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold`}>
                  {app.name}
                  {app.isHubWorkload ? (
                    <span className="ml-2 rounded bg-brand-surface-soft px-1.5 py-0.5 text-xs font-normal text-brand-ink-soft">
                      hub
                    </span>
                  ) : null}
                </th>
                <td className={cell}>{app.namespace}</td>
                <td className={cell}>{app.chart ? <code>{app.chart}</code> : '—'}</td>
                <td className={cell}>
                  {app.deployedVersion ? <code>{app.deployedVersion}</code> : '—'}
                </td>
                <td className={cell}>
                  {app.availableVersion ? <code>{app.availableVersion}</code> : '—'}
                </td>
                <td className={cell}>{deltaBadge(app.delta)}</td>
                <td className={cell}>
                  <div className="flex flex-wrap gap-1.5">
                    <StateBadge label={app.syncStatus} tone={toneOf(app.syncStatus)} />
                    <StateBadge label={app.healthStatus} tone={toneOf(app.healthStatus)} />
                  </div>
                </td>
              </tr>
            ))}
          </HubTable>
        )}
      </Section>

      {deployedImages.length > 0 ? (
        <Section title="Deployed image & pack digests">
          <HubTable
            caption="Tracked container image and pack digests compared against the latest recorded release"
            columns={DEPLOYED_IMAGES_COLUMNS}
            count={deployedImages.length}
            empty="No tracked digests."
          >
            {deployedImages.map((img) => (
              <tr key={`${img.kind}:${img.name}@${img.deployedDigest}`} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold`}>
                  <code>{img.name}</code>
                </th>
                <td className={cell}>{img.kind}</td>
                <td className={cell}>
                  <code title={img.deployedDigest}>{shortDigest(img.deployedDigest)}</code>
                </td>
                <td className={cell}>
                  <code title={img.availableDigest}>{shortDigest(img.availableDigest)}</code>
                  {img.availableVersion ? (
                    <span className="block text-xs text-brand-ink-soft">
                      {img.availableVersion}
                    </span>
                  ) : null}
                </td>
                <td className={cell}>{deltaBadge(img.delta)}</td>
                <td className={`${cell} text-xs text-brand-ink-soft`}>{img.apps.join(', ')}</td>
              </tr>
            ))}
          </HubTable>
        </Section>
      ) : null}

      <Section title="Available signed releases">
        {!manifests.ok ? (
          <HubNotice what="Signed releases" notice={manifests.notice} />
        ) : (
          <HubTable
            caption="Signed release manifests recorded in this hub's release catalog"
            columns={MANIFEST_COLUMNS}
            count={manifests.data.length}
            empty="No signed release manifests recorded yet. Enable GitHub Actions intake or import a release."
          >
            {manifests.data.map((m) => {
              const runHref = safeHref(m.runUrl);
              return (
                <tr key={m.id} className={rowCls}>
                  <th scope="row" className={`${cell} font-semibold`}>
                    <code>{m.version}</code>
                    {m.manifestDigest ? (
                      <span
                        className="block text-xs font-normal text-brand-ink-soft"
                        title={m.manifestDigest}
                      >
                        {shortDigest(m.manifestDigest)}
                      </span>
                    ) : null}
                  </th>
                  <td className={cell}>{m.provenance}</td>
                  <td className={cell}>
                    <code>{shortSha(m.commit)}</code>
                  </td>
                  <td className={`${cell} text-xs text-brand-ink-soft`}>
                    {m.chartsCount} charts · {m.imagesCount} images · {m.packsCount} packs
                  </td>
                  <td className={cell}>{ageText(m.createdAt, now)}</td>
                  <td className={cell}>
                    {runHref ? <ExtLink href={runHref}>Run #{m.runId}</ExtLink> : m.runId || '—'}
                  </td>
                </tr>
              );
            })}
          </HubTable>
        )}
      </Section>

      {adoptRuns ? (
        <Section title="Recent adopt-release workflow runs">
          {!adoptRuns.ok ? (
            <HubNotice what="Workflow runs" notice={adoptRuns.notice} />
          ) : (
            <HubTable
              caption="Recent GitHub Actions runs of adopt-release.yml on the fleet repository"
              columns={WORKFLOW_RUN_COLUMNS}
              count={adoptRuns.data.length}
              empty="No recent adopt-release workflow runs."
            >
              {adoptRuns.data.map((r, idx) => {
                const href = safeHref(r.url);
                const label = r.runNumber
                  ? `#${r.runNumber}`
                  : r.id
                    ? String(r.id)
                    : `Run ${idx + 1}`;
                return (
                  <tr key={String(r.id ?? idx)} className={rowCls}>
                    <th scope="row" className={`${cell} font-semibold`}>
                      {href ? <ExtLink href={href}>{label}</ExtLink> : label}
                    </th>
                    <td className={cell}>
                      <StateBadge label={r.status ?? 'unknown'} tone={toneOf(r.status)} />
                    </td>
                    <td className={cell}>
                      {r.conclusion ? (
                        <StateBadge label={r.conclusion} tone={toneOf(r.conclusion)} />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className={cell}>{r.event ?? '—'}</td>
                    <td className={cell}>{ageText(r.createdAt, now)}</td>
                  </tr>
                );
              })}
            </HubTable>
          )}
        </Section>
      ) : null}

      <Section title="Open fleet & adopt pull requests">
        {!fleetPulls ? (
          <HubNotice>
            Fleet repository is not configured on this Control API (<code>FLEET_REPO</code>).
          </HubNotice>
        ) : !fleetPulls.ok ? (
          <HubNotice what="Fleet pull requests" notice={fleetPulls.notice} />
        ) : (
          <HubTable
            caption="Open pull requests on the fleet repository (release adoption PRs listed first)"
            columns={FLEET_PULL_COLUMNS}
            count={fleetPulls.data.length}
            empty="No open pull requests on the fleet repository."
          >
            {fleetPulls.data.map((pr) => {
              const href = safeHref(pr.url);
              return (
                <tr key={`${pr.repo}#${pr.number}`} className={rowCls}>
                  <th scope="row" className={`${cell} font-semibold`}>
                    {href ? (
                      <ExtLink href={href}>
                        #{pr.number} {pr.title}
                      </ExtLink>
                    ) : (
                      `#${pr.number} ${pr.title}`
                    )}
                    <div className="mt-1 flex flex-wrap gap-1.5 text-xs font-normal">
                      {pr.isAdoptPr ? (
                        <span className="rounded bg-purple-100 px-1.5 py-0.5 font-semibold text-purple-900">
                          Release adopt
                        </span>
                      ) : null}
                      {pr.draft ? (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                          Draft
                        </span>
                      ) : null}
                      {pr.stale ? (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-900">
                          Stale
                        </span>
                      ) : null}
                    </div>
                  </th>
                  <td className={cell}>
                    <code>{pr.headRef || '—'}</code>
                  </td>
                  <td className={cell}>{pr.mergeClass ?? '—'}</td>
                  <td className={cell}>
                    {pr.checksState ? (
                      <StateBadge label={pr.checksState} tone={toneOf(pr.checksState)} />
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className={cell}>{ageText(pr.updatedAt, now)}</td>
                </tr>
              );
            })}
          </HubTable>
        )}
      </Section>

      <Section title={`Platform issues filed by this hub (from:${ctx?.issueFrom ?? 'hub'})`}>
        {!hubIssues ? (
          <HubNotice>
            Platform repository is not configured on this Control API (
            <code>REPOS_ISSUE_ALLOWLIST</code>).
          </HubNotice>
        ) : !hubIssues.ok ? (
          <HubNotice what="Hub platform issues" notice={hubIssues.notice} />
        ) : (
          <HubTable
            caption={`Open issues on ${ctx?.platformRepo ?? 'the platform repository'} labeled from:${ctx?.issueFrom ?? 'hub'}`}
            columns={HUB_ISSUE_COLUMNS}
            count={hubIssues.data.length}
            empty={`No open platform issues labeled from:${ctx?.issueFrom ?? 'hub'}.`}
          >
            {hubIssues.data.map((issue) => {
              const href = safeHref(issue.url);
              return (
                <tr key={issue.number} className={rowCls}>
                  <th scope="row" className={`${cell} font-semibold`}>
                    {href ? (
                      <ExtLink href={href}>
                        #{issue.number} {issue.title}
                      </ExtLink>
                    ) : (
                      `#${issue.number} ${issue.title}`
                    )}
                  </th>
                  <td className={cell}>
                    <div className="flex flex-wrap gap-1">
                      {issue.labels.length
                        ? issue.labels.map((l) => (
                            <span
                              key={l}
                              className="rounded bg-brand-surface-soft px-1.5 py-0.5 text-xs"
                            >
                              {l}
                            </span>
                          ))
                        : '—'}
                    </div>
                  </td>
                  <td className={cell}>{ageText(issue.updatedAt, now)}</td>
                </tr>
              );
            })}
          </HubTable>
        )}
      </Section>
    </div>
  );
}
