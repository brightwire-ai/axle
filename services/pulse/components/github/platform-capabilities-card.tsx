'use client';

import { useState } from 'react';
import {
  ANTIGRAVITY_TRANSPORTS,
  type AntigravityTransport,
  buildCapabilitiesProposal,
  type CapabilityDraft,
  draftFromCapabilities,
  type PlatformCapabilitiesResponse,
  type ProposePlatformCapabilitiesResult,
} from '@/lib/platform-capabilities';

function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function StatusBadge({ active }: { active: boolean }) {
  return (
    <span
      className={
        active
          ? 'inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-900'
          : 'inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700'
      }
    >
      {active ? 'Active' : 'Off'}
    </span>
  );
}

/**
 * HubPulse Platform capabilities & opt-ins easy-button card (/admin/github, #2506).
 * Always rendered for hub-admins even before `githubGovernance.enabled` is turned on so owners
 * can bootstrap governance and platform capabilities via a signed GitOps fleet-repository PR.
 */
export function PlatformCapabilitiesCard({
  data,
  errorNotice = null,
  proposeUrl = '/api/hub/github/capabilities/propose-pr',
}: {
  data: PlatformCapabilitiesResponse | null;
  errorNotice?: string | null;
  proposeUrl?: string;
}) {
  const [draft, setDraft] = useState<CapabilityDraft | null>(() =>
    data ? draftFromCapabilities(data.capabilities) : null,
  );
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<ProposePlatformCapabilitiesResult | null>(null);

  if (errorNotice) {
    return (
      <section
        aria-label="Platform capabilities and opt-ins"
        className="space-y-3 rounded-xl border border-brand-border p-4"
      >
        <h2 className="text-lg font-semibold text-brand-purple">
          Platform capabilities &amp; opt-ins
        </h2>
        <div
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {errorNotice}
        </div>
      </section>
    );
  }

  if (!data || !draft) {
    return (
      <section
        aria-label="Platform capabilities and opt-ins"
        className="space-y-2 rounded-xl border border-brand-border p-4"
      >
        <h2 className="text-lg font-semibold text-brand-purple">
          Platform capabilities &amp; opt-ins
        </h2>
        <p className="text-xs text-brand-ink-soft">Platform capabilities status is unavailable.</p>
      </section>
    );
  }

  const live = data.capabilities;
  const { patch, errors: validationErrors, hasChanges } = buildCapabilitiesProposal(live, draft);
  const canSubmit =
    data.fleetConfigured && hasChanges && validationErrors.length === 0 && !submitting;

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(proposeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          capabilities: patch,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | ProposePlatformCapabilitiesResult
        | { error?: string }
        | null;
      if (!res.ok) {
        setSubmitError(
          (json && 'error' in json && typeof json.error === 'string' && json.error) ||
            `Failed to propose fleet PR (HTTP ${res.status}).`,
        );
        return;
      }
      setProposal(json as ProposePlatformCapabilitiesResult);
    } catch {
      setSubmitError('Network error while proposing fleet PR. No changes were applied.');
    } finally {
      setSubmitting(false);
    }
  }

  const prUrl = proposal ? safeExternalUrl(proposal.pr.url) : null;

  return (
    <section
      aria-label="Platform capabilities and opt-ins"
      className="space-y-4 rounded-xl border border-brand-border p-4"
    >
      <div>
        <h2 className="text-lg font-semibold text-brand-purple">
          Platform capabilities &amp; opt-ins
        </h2>
        <p className="mt-1 text-xs text-brand-ink-soft">
          Live running state for default-off platform capabilities. Proposing changes opens a signed
          GitOps pull request updating <code className="font-mono">{data.valuesPath}</code>
          {data.fleetRepo ? (
            <>
              {' '}
              in <code className="font-mono">{data.fleetRepo}</code>
            </>
          ) : null}{' '}
          without mutating live pods directly.
        </p>
      </div>

      {!data.fleetConfigured ? (
        <div
          role="note"
          className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
        >
          Fleet repository GitHub App integration is not configured on Control API. Toggles below
          are read-only until <code className="font-mono">controlApi.fleet.repo</code> is enabled.
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="divide-y divide-brand-border rounded-lg border border-brand-border">
          {/* 1. Partner telemetry */}
          <div className="flex items-start justify-between gap-4 p-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-slate-900">
                  Partner telemetry isolation
                </span>
                <StatusBadge active={live.partnerTelemetry.enabled} />
                <code className="font-mono text-[11px] text-brand-ink-soft">
                  partnerTelemetry.enabled
                </code>
              </div>
              <p className="text-xs text-brand-ink-soft">
                Opt-in read-only partner telemetry MCP tokens (
                <code className="font-mono">axp_*</code>
                ), strictly isolated from observer tokens.
              </p>
            </div>
            <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                name="partnerTelemetry.enabled"
                aria-label="Enable partner telemetry isolation"
                checked={draft.partnerTelemetryEnabled}
                disabled={!data.fleetConfigured || submitting}
                onChange={(e) => setDraft({ ...draft, partnerTelemetryEnabled: e.target.checked })}
                className="h-4 w-4 rounded border-slate-300"
              />
              Enable
            </label>
          </div>

          {/* 2. Review all PR sources */}
          <div className="flex items-start justify-between gap-4 p-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-slate-900">
                  Universal independent review
                </span>
                <StatusBadge active={live.reviewAllSources.enabled} />
                <code className="font-mono text-[11px] text-brand-ink-soft">
                  controlApi.reviewer.reviewAllSources
                </code>
              </div>
              <p className="text-xs text-brand-ink-soft">
                Apply independent verification (
                <code className="font-mono">axle/independent-review</code>) to all non-tenant PR
                sources alongside <code className="font-mono">requireIndependentVerification</code>
                {live.reviewAllSources.requireIndependentVerification
                  ? ' (currently Active).'
                  : ' (currently Off).'}
              </p>
            </div>
            <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                name="controlApi.reviewer.reviewAllSources"
                aria-label="Enable universal independent review"
                checked={draft.reviewAllSourcesEnabled}
                disabled={!data.fleetConfigured || submitting}
                onChange={(e) => setDraft({ ...draft, reviewAllSourcesEnabled: e.target.checked })}
                className="h-4 w-4 rounded border-slate-300"
              />
              Enable
            </label>
          </div>

          {/* 3. Phase 3 GitHub platform extensions */}
          <div className="space-y-2 p-3">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-900">
                    GitHub platform extensions
                  </span>
                  <StatusBadge active={live.githubPlatformExtensions.enabled} />
                  <code className="font-mono text-[11px] text-brand-ink-soft">
                    githubPlatformExtensions.enabled
                  </code>
                </div>
                <p className="text-xs text-brand-ink-soft">
                  Phase 3 Projects v2, Sub-Issues, Check Runs, Deployments, and Discussions tools on
                  Control API and MCP edge.
                </p>
              </div>
              <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  name="githubPlatformExtensions.enabled"
                  aria-label="Enable GitHub platform extensions"
                  checked={draft.githubPlatformExtensionsEnabled}
                  disabled={!data.fleetConfigured || submitting}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      githubPlatformExtensionsEnabled: e.target.checked,
                      subIssuesLinkEnabled: e.target.checked ? draft.subIssuesLinkEnabled : false,
                    })
                  }
                  className="h-4 w-4 rounded border-slate-300"
                />
                Enable
              </label>
            </div>
            <div className="pl-2">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  name="githubPlatformExtensions.subIssuesLinkEnabled"
                  aria-label="Enable sub-issues linking"
                  checked={draft.githubPlatformExtensionsEnabled && draft.subIssuesLinkEnabled}
                  disabled={
                    !data.fleetConfigured || submitting || !draft.githubPlatformExtensionsEnabled
                  }
                  onChange={(e) => setDraft({ ...draft, subIssuesLinkEnabled: e.target.checked })}
                  className="h-3.5 w-3.5 rounded border-slate-300"
                />
                <span>
                  Allow opt-in sub-issue linking (
                  <code className="font-mono">subIssuesLinkEnabled</code>)
                </span>
                <StatusBadge active={live.githubPlatformExtensions.subIssuesLinkEnabled} />
              </label>
            </div>
          </div>

          {/* 4. Antigravity spoke bridge */}
          <div className="space-y-2 p-3">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-900">
                    Antigravity spoke bridge
                  </span>
                  <StatusBadge active={live.antigravityDispatch.enabled} />
                  <code className="font-mono text-[11px] text-brand-ink-soft">
                    antigravityDispatch.enabled
                  </code>
                </div>
                <p className="text-xs text-brand-ink-soft">
                  Dispatch Software Factory cards from the isolated maintenance spoke to external
                  Antigravity coding workers (transport:{' '}
                  <code className="font-mono">{live.antigravityDispatch.transport}</code>).
                </p>
              </div>
              <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  name="antigravityDispatch.enabled"
                  aria-label="Enable Antigravity spoke bridge"
                  checked={draft.antigravityDispatchEnabled}
                  disabled={!data.fleetConfigured || submitting}
                  onChange={(e) =>
                    setDraft({ ...draft, antigravityDispatchEnabled: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-slate-300"
                />
                Enable
              </label>
            </div>
            {draft.antigravityDispatchEnabled ||
            live.antigravityDispatch.allowedRepos.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 pl-2 sm:grid-cols-3">
                <label className="block text-xs sm:col-span-2">
                  <span className="font-semibold text-slate-700">
                    Allowed repositories (owner/repo, comma-separated)
                  </span>
                  <input
                    type="text"
                    name="antigravityDispatch.allowedRepos"
                    value={draft.antigravityAllowedReposText}
                    disabled={!data.fleetConfigured || submitting}
                    placeholder="example-org/example-platform"
                    onChange={(e) =>
                      setDraft({ ...draft, antigravityAllowedReposText: e.target.value })
                    }
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-semibold text-slate-700">Transport</span>
                  <select
                    name="antigravityDispatch.transport"
                    value={draft.antigravityTransport}
                    disabled={!data.fleetConfigured || submitting}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        antigravityTransport: e.target.value as AntigravityTransport,
                      })
                    }
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  >
                    {ANTIGRAVITY_TRANSPORTS.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
          </div>

          {/* 5. Versioned agent profiles */}
          <div className="flex items-start justify-between gap-4 p-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-slate-900">
                  Versioned agent profiles
                </span>
                <StatusBadge active={live.agentProfiles.enabled} />
                <code className="font-mono text-[11px] text-brand-ink-soft">
                  agentProfiles.enabled
                </code>
              </div>
              <p className="text-xs text-brand-ink-soft">
                Serve versioned coding-agent &amp; auditor runbooks over MCP (
                {live.agentProfiles.clientCount} configured client
                {live.agentProfiles.clientCount === 1 ? '' : 's'}).
              </p>
            </div>
            <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                name="agentProfiles.enabled"
                aria-label="Enable versioned agent profiles"
                checked={draft.agentProfilesEnabled}
                disabled={!data.fleetConfigured || submitting}
                onChange={(e) => setDraft({ ...draft, agentProfilesEnabled: e.target.checked })}
                className="h-4 w-4 rounded border-slate-300"
              />
              Enable
            </label>
          </div>

          {/* 6. Cross-spoke handoffs */}
          <div className="flex items-start justify-between gap-4 p-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-slate-900">Cross-spoke handoffs</span>
                <StatusBadge active={live.spokeHandoffs.enabled} />
                <code className="font-mono text-[11px] text-brand-ink-soft">
                  spokeHandoffs.enabled
                </code>
              </div>
              <p className="text-xs text-brand-ink-soft">
                Hub-mediated async handoff broker across explicitly allowlisted spoke pairs (
                {live.spokeHandoffs.routeCount} configured route
                {live.spokeHandoffs.routeCount === 1 ? '' : 's'}).
              </p>
            </div>
            <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                name="spokeHandoffs.enabled"
                aria-label="Enable cross-spoke handoffs"
                checked={draft.spokeHandoffsEnabled}
                disabled={!data.fleetConfigured || submitting}
                onChange={(e) => setDraft({ ...draft, spokeHandoffsEnabled: e.target.checked })}
                className="h-4 w-4 rounded border-slate-300"
              />
              Enable
            </label>
          </div>

          {/* 7. GitHub governance dashboard */}
          <div className="space-y-2 p-3">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-900">
                    GitHub governance dashboard
                  </span>
                  <StatusBadge active={live.githubGovernance.enabled} />
                  <code className="font-mono text-[11px] text-brand-ink-soft">
                    githubGovernance.enabled
                  </code>
                </div>
                <p className="text-xs text-brand-ink-soft">
                  Enable tracked repository velocity metrics, CI health, and owner-gated auto-merge
                  policy PR controls on <code className="font-mono">/admin/github</code>.
                </p>
              </div>
              <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  name="githubGovernance.enabled"
                  aria-label="Enable GitHub governance dashboard"
                  checked={draft.githubGovernanceEnabled}
                  disabled={!data.fleetConfigured || submitting}
                  onChange={(e) =>
                    setDraft({ ...draft, githubGovernanceEnabled: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-slate-300"
                />
                Enable
              </label>
            </div>
            {draft.githubGovernanceEnabled ||
            live.githubGovernance.trackedRepos.length > 0 ||
            live.githubGovernance.ownerEmails.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 pl-2 sm:grid-cols-3">
                <label className="block text-xs">
                  <span className="font-semibold text-slate-700">
                    Tracked repositories (owner/repo)
                  </span>
                  <input
                    type="text"
                    name="githubGovernance.trackedRepos"
                    value={draft.governanceTrackedReposText}
                    disabled={!data.fleetConfigured || submitting}
                    placeholder="example-org/example-platform"
                    onChange={(e) =>
                      setDraft({ ...draft, governanceTrackedReposText: e.target.value })
                    }
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-semibold text-slate-700">Policy repository (optional)</span>
                  <input
                    type="text"
                    name="githubGovernance.policyRepo"
                    value={draft.governancePolicyRepo}
                    disabled={!data.fleetConfigured || submitting}
                    placeholder="defaults to first tracked repo"
                    onChange={(e) => setDraft({ ...draft, governancePolicyRepo: e.target.value })}
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-semibold text-slate-700">Owner emails</span>
                  <input
                    type="text"
                    name="githubGovernance.ownerEmails"
                    value={draft.governanceOwnerEmailsText}
                    disabled={!data.fleetConfigured || submitting}
                    placeholder="owner@example.com"
                    onChange={(e) =>
                      setDraft({ ...draft, governanceOwnerEmailsText: e.target.value })
                    }
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                </label>
              </div>
            ) : null}
          </div>

          {/* 8. Azure publish runner */}
          <div id="capability-publish-runner" className="space-y-2 p-3">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-900">
                    Azure VNet publish runner
                  </span>
                  <StatusBadge active={live.publishRunner?.enabled ?? false} />
                  <code className="font-mono text-[11px] text-brand-ink-soft">
                    cloud.azure.publishRunner
                  </code>
                </div>
                <p className="text-xs text-brand-ink-soft">
                  Set <code className="font-mono">cloud.azure.publishRunner</code> and include{' '}
                  <code className="font-mono">arc-systems</code> and{' '}
                  <code className="font-mono">arc-runners</code> in{' '}
                  <code className="font-mono">platformSecrets.extraNamespaces</code> so Azure Blob
                  publish jobs run inside the VNet while storage stays default-deny.
                </p>
              </div>
              <label className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-slate-800">
                <input
                  type="checkbox"
                  name="publishRunner.enabled"
                  aria-label="Enable Azure VNet publish runner"
                  checked={draft.publishRunnerEnabled}
                  disabled={!data.fleetConfigured || submitting}
                  onChange={(e) => setDraft({ ...draft, publishRunnerEnabled: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300"
                />
                Enable
              </label>
            </div>
            {draft.publishRunnerEnabled || live.publishRunner?.enabled ? (
              <div className="grid grid-cols-1 gap-2 pl-2 sm:grid-cols-2">
                <label className="block text-xs">
                  <span className="font-semibold text-slate-700">Runner scale set label</span>
                  <input
                    type="text"
                    name="publishRunner.runnerLabel"
                    value={draft.publishRunnerLabel}
                    disabled={!data.fleetConfigured || submitting}
                    placeholder="axle-publish-runner"
                    onChange={(e) => setDraft({ ...draft, publishRunnerLabel: e.target.value })}
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                </label>
                <label className="block text-xs">
                  <span className="font-semibold text-slate-700">ARC system namespace</span>
                  <input
                    type="text"
                    name="publishRunner.systemNamespace"
                    value={draft.publishRunnerSystemNamespace}
                    disabled={!data.fleetConfigured || submitting}
                    placeholder="arc-systems"
                    onChange={(e) =>
                      setDraft({ ...draft, publishRunnerSystemNamespace: e.target.value })
                    }
                    className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                </label>
              </div>
            ) : null}
          </div>
        </div>

        <label className="block text-xs">
          <span className="font-semibold text-slate-700">Change reason (optional)</span>
          <input
            type="text"
            name="reason"
            value={reason}
            disabled={!data.fleetConfigured || submitting}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Why these platform capabilities are being updated"
            className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          />
        </label>

        {validationErrors.length > 0 ? (
          <div
            role="alert"
            className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
          >
            <ul className="list-disc space-y-0.5 pl-4">
              {validationErrors.map((msg) => (
                <li key={msg}>{msg}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Proposing fleet PR…' : 'Propose fleet PR'}
          </button>
          {!hasChanges ? (
            <span className="text-xs text-brand-ink-soft">
              Toggle a capability or update its allowlist to propose a fleet PR.
            </span>
          ) : null}
        </div>
      </form>

      {submitError ? (
        <div
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {submitError}
        </div>
      ) : null}

      {proposal ? (
        <div
          role="status"
          className="rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950"
        >
          <p className="font-semibold">
            Fleet PR #{proposal.pr.number} opened ({proposal.path})
          </p>
          {proposal.changes.length > 0 ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-[11px]">
              {proposal.changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          ) : null}
          {prUrl ? (
            <p className="mt-1">
              <a href={prUrl} target="_blank" rel="noreferrer" className="font-semibold underline">
                Review fleet PR #{proposal.pr.number} on GitHub
              </a>
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
