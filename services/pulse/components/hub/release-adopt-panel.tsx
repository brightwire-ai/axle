'use client';

import { useCallback, useEffect, useState } from 'react';
import type {
  AdoptOutcome,
  AdoptPreview,
  MergeOutcome,
  MergePreview,
} from '@/lib/hub/release-adopt';
import type {
  AdoptWorkflowContext,
  DeployedAppComparison,
  FleetPullRow,
  ReleaseManifestRow,
  WorkflowRunRow,
} from '@/lib/hub/releases';

interface LiveStatusPayload {
  checkedAt: string;
  reauth?: boolean;
  updatesAvailableCount: number;
  adoptRuns: WorkflowRunRow[];
  adoptPulls: FleetPullRow[];
  deployedApps: Pick<
    DeployedAppComparison,
    | 'name'
    | 'chart'
    | 'deployedVersion'
    | 'availableVersion'
    | 'delta'
    | 'syncStatus'
    | 'healthStatus'
  >[];
}

interface ErrorBody {
  error?: string;
  reauth?: boolean;
  signInPath?: string;
}

const shortDigest = (d: string | null | undefined) =>
  d?.startsWith('sha256:') ? `sha256:${d.slice(7, 19)}` : (d ?? '—');

/**
 * Interactive 1-click Adopt & Merge controls for Hub Pulse Admin (/admin/releases).
 * Lets a hub admin dispatch `adopt-release.yml`, watch workflow & CI check progress,
 * and merge the resulting `release/*` pins PR directly inside Pulse without opening GitHub.
 */
export function ReleaseAdoptPanel({
  adoptWorkflow,
  manifests,
  initialRuns,
  initialAdoptPulls,
  initialApps,
}: {
  adoptWorkflow: AdoptWorkflowContext;
  manifests: ReleaseManifestRow[];
  initialRuns: WorkflowRunRow[];
  initialAdoptPulls: FleetPullRow[];
  initialApps: Pick<
    DeployedAppComparison,
    | 'name'
    | 'chart'
    | 'deployedVersion'
    | 'availableVersion'
    | 'delta'
    | 'syncStatus'
    | 'healthStatus'
  >[];
}) {
  const [runs, setRuns] = useState<WorkflowRunRow[]>(initialRuns);
  const [adoptPulls, setAdoptPulls] = useState<FleetPullRow[]>(initialAdoptPulls);
  const [apps, setApps] = useState(initialApps);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reauthHref, setReauthHref] = useState<string | null>(null);

  const [adoptPreview, setAdoptPreview] = useState<AdoptPreview | null>(null);
  const [allowDowngrade, setAllowDowngrade] = useState(false);
  const [adoptResult, setAdoptResult] = useState<AdoptOutcome | null>(null);

  const [mergePreview, setMergePreview] = useState<MergePreview | null>(null);
  const [mergeResult, setMergeResult] = useState<MergeOutcome | null>(null);

  const hasActiveRun = runs.some((r) => r.status === 'queued' || r.status === 'in_progress');
  const hasPendingPr = adoptPulls.some((p) => p.checksState === 'pending' || p.draft);
  const shouldAutoPoll =
    hasActiveRun || hasPendingPr || Boolean(adoptResult) || Boolean(mergeResult);

  const refreshStatus = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch('/api/hub/releases/status', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as LiveStatusPayload | null;
      if (!data) return;
      setRuns(data.adoptRuns ?? []);
      setAdoptPulls(data.adoptPulls ?? []);
      setApps(data.deployedApps ?? []);
      setCheckedAt(data.checkedAt ?? null);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!shouldAutoPoll) return;
    const id = window.setInterval(() => {
      void refreshStatus();
    }, 10_000);
    return () => window.clearInterval(id);
  }, [shouldAutoPoll, refreshStatus]);

  function applyError(data: ErrorBody | null, fallback: string) {
    setError(data?.error || fallback);
    setReauthHref(
      data?.reauth ? (data.signInPath ?? '/auth/signin?callbackUrl=%2Fadmin%2Freleases') : null,
    );
  }

  async function startAdoptPreview(manifest: ReleaseManifestRow, downgrade = false) {
    setBusy(true);
    setError(null);
    setReauthHref(null);
    setMergePreview(null);
    setAdoptResult(null);
    try {
      const res = await fetch('/api/hub/releases/adopt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          step: 'preview',
          repo: adoptWorkflow.repo ?? undefined,
          version: manifest.version,
          digest: manifest.manifestDigest ?? undefined,
          downgrade,
        }),
      });
      const data = (await res.json().catch(() => null)) as (AdoptPreview & ErrorBody) | null;
      if (!res.ok || !data?.confirmationId) {
        applyError(data, `Could not prepare adoption preview (HTTP ${res.status}).`);
        return;
      }
      setAllowDowngrade(downgrade);
      setAdoptPreview(data);
    } catch {
      setError('Network error while preparing adoption preview.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmAdopt() {
    if (!adoptPreview) return;
    setBusy(true);
    setError(null);
    setReauthHref(null);
    try {
      const res = await fetch('/api/hub/releases/adopt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          step: 'confirm',
          confirmationId: adoptPreview.confirmationId,
          repo: adoptPreview.repo,
          version: adoptPreview.version,
          digest: adoptPreview.digest ?? undefined,
          downgrade: adoptPreview.downgrade,
        }),
      });
      const data = (await res.json().catch(() => null)) as (AdoptOutcome & ErrorBody) | null;
      if (!res.ok || !data?.version) {
        applyError(data, `Failed to dispatch release adoption (HTTP ${res.status}).`);
        return;
      }
      setAdoptPreview(null);
      setAdoptResult(data);
      void refreshStatus();
    } catch {
      setError('Network error while dispatching release adoption.');
    } finally {
      setBusy(false);
    }
  }

  async function startMergePreview(pr: FleetPullRow) {
    if (!pr.headSha) {
      setError(`PR #${pr.number} is missing head SHA; refresh before merging.`);
      return;
    }
    setBusy(true);
    setError(null);
    setReauthHref(null);
    setAdoptPreview(null);
    setMergeResult(null);
    try {
      const res = await fetch('/api/hub/releases/merge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          step: 'preview',
          repo: pr.repo || adoptWorkflow.repo || undefined,
          number: pr.number,
          sha: pr.headSha,
        }),
      });
      const data = (await res.json().catch(() => null)) as (MergePreview & ErrorBody) | null;
      if (!res.ok || !data?.confirmationId) {
        applyError(data, `Could not prepare merge preview (HTTP ${res.status}).`);
        return;
      }
      setMergePreview(data);
    } catch {
      setError('Network error while preparing merge preview.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmMerge() {
    if (!mergePreview) return;
    setBusy(true);
    setError(null);
    setReauthHref(null);
    try {
      const res = await fetch('/api/hub/releases/merge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          step: 'confirm',
          confirmationId: mergePreview.confirmationId,
          repo: mergePreview.repo,
          number: mergePreview.number,
          sha: mergePreview.sha,
        }),
      });
      const data = (await res.json().catch(() => null)) as (MergeOutcome & ErrorBody) | null;
      if (!res.ok || !data) {
        applyError(data, `Failed to merge adoption PR (HTTP ${res.status}).`);
        return;
      }
      setMergePreview(null);
      setMergeResult(data);
      void refreshStatus();
    } catch {
      setError('Network error while merging adoption PR.');
    } finally {
      setBusy(false);
    }
  }

  const latestManifest = manifests[0] ?? null;

  return (
    <section
      aria-label="One-click release adoption and rollout"
      className="space-y-4 rounded-xl border border-brand-border bg-brand-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-brand-purple">
            One-click release adoption &amp; rollout
          </h2>
          <p className="text-xs text-brand-ink-soft">
            Dispatch <code>adopt-release.yml</code>, track CI checks, and merge the resulting pins
            PR right from Pulse (MFA session + explicit confirmation required).
          </p>
        </div>
        <div className="flex items-center gap-2">
          {checkedAt ? (
            <span className="text-xs text-brand-ink-soft">
              Updated {checkedAt.replace('T', ' ').slice(0, 19)} UTC
            </span>
          ) : null}
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void refreshStatus()}
            className="rounded-lg border border-brand-border px-3 py-1.5 text-xs font-semibold text-brand-purple hover:bg-brand-surface-soft disabled:opacity-50"
          >
            {refreshing ? 'Refreshing…' : 'Refresh status'}
          </button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900"
        >
          <p>{error}</p>
          {reauthHref ? (
            <p className="mt-1">
              <a href={reauthHref} className="font-semibold underline">
                Sign in again with MFA
              </a>
            </p>
          ) : null}
        </div>
      ) : null}

      {adoptResult ? (
        <div
          role="status"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-950"
        >
          <p className="font-semibold">
            Dispatched adoption for <code>{adoptResult.version}</code> on{' '}
            <code>{adoptResult.repo}</code>.
          </p>
          <p className="mt-1 text-xs">
            {adoptResult.url ? (
              <a
                href={adoptResult.url}
                target="_blank"
                rel="noreferrer"
                className="font-semibold underline"
              >
                View workflow run {adoptResult.runId ? `#${adoptResult.runId}` : ''}
              </a>
            ) : (
              'Workflow queued — live status below will refresh automatically.'
            )}
          </p>
        </div>
      ) : null}

      {mergeResult ? (
        <div
          role="status"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-950"
        >
          <p className="font-semibold">
            {mergeResult.queued
              ? `Enqueued PR #${mergeResult.number} into the merge queue.`
              : `Merged PR #${mergeResult.number} — Argo CD is rolling out the new pins.`}
          </p>
          {mergeResult.url ? (
            <p className="mt-1 text-xs">
              <a
                href={mergeResult.url}
                target="_blank"
                rel="noreferrer"
                className="font-semibold underline"
              >
                View merged PR #{mergeResult.number}
              </a>
            </p>
          ) : null}
        </div>
      ) : null}

      {adoptPreview ? (
        <div
          role="dialog"
          aria-label="Confirm release adoption"
          className="space-y-3 rounded-lg border border-brand-purple bg-brand-surface-soft p-4 text-sm"
        >
          <h3 className="font-semibold text-brand-purple">Confirm release adoption</h3>
          <p>{adoptPreview.effect}</p>
          <dl className="grid gap-2 text-xs sm:grid-cols-2">
            <div>
              <dt className="font-semibold text-brand-ink-soft">Repository / workflow</dt>
              <dd className="font-mono">
                {adoptPreview.repo} · {adoptPreview.workflow}@{adoptPreview.ref}
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-brand-ink-soft">Version &amp; digest</dt>
              <dd className="font-mono">
                {adoptPreview.version}
                {adoptPreview.digest ? ` (${shortDigest(adoptPreview.digest)})` : ''}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void confirmAdopt()}
              className="rounded-lg bg-brand-purple px-4 py-2 text-xs font-semibold text-brand-surface disabled:opacity-50"
            >
              {busy ? 'Dispatching…' : 'Confirm & Adopt'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setAdoptPreview(null)}
              className="rounded-lg border border-brand-border px-3 py-2 text-xs font-semibold"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {mergePreview ? (
        <div
          role="dialog"
          aria-label="Confirm merge and rollout"
          className="space-y-3 rounded-lg border border-brand-purple bg-brand-surface-soft p-4 text-sm"
        >
          <h3 className="font-semibold text-brand-purple">Confirm merge &amp; roll out</h3>
          <p>{mergePreview.effect}</p>
          <dl className="grid gap-2 text-xs sm:grid-cols-2">
            <div>
              <dt className="font-semibold text-brand-ink-soft">Pull request</dt>
              <dd className="font-mono">
                {mergePreview.repo}#{mergePreview.number} ({mergePreview.headRef} →{' '}
                {mergePreview.baseRef})
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-brand-ink-soft">Verified head SHA</dt>
              <dd className="font-mono">{mergePreview.sha.slice(0, 12)}</dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void confirmMerge()}
              className="rounded-lg bg-brand-purple px-4 py-2 text-xs font-semibold text-brand-surface disabled:opacity-50"
            >
              {busy ? 'Merging…' : 'Confirm & Roll Out'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setMergePreview(null)}
              className="rounded-lg border border-brand-border px-3 py-2 text-xs font-semibold"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {!adoptWorkflow.configured ? (
        <p className="text-xs text-brand-ink-soft">
          One-click adoption is off until <code>adopt-release.yml</code> is listed in{' '}
          <code>REPOS_WORKFLOW_ALLOWLIST</code> on this hub&apos;s Control API.
        </p>
      ) : manifests.length === 0 ? (
        <p className="text-xs text-brand-ink-soft">
          No signed release manifests are in the catalog yet. Once a release arrives via intake, an{' '}
          <strong>Adopt</strong> button will appear here.
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-brand-ink-soft">
              Adopt a signed release ({adoptWorkflow.repo})
            </span>
            {adoptWorkflow.allowedInputs.includes('downgrade') ? (
              <label className="flex items-center gap-1.5 text-xs text-brand-ink-soft">
                <input
                  type="checkbox"
                  checked={allowDowngrade}
                  onChange={(e) => setAllowDowngrade(e.target.checked)}
                />
                Allow pack downgrade
              </label>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {manifests.slice(0, 5).map((m) => (
              <button
                key={m.id}
                type="button"
                disabled={busy}
                onClick={() => void startAdoptPreview(m, allowDowngrade)}
                className={
                  latestManifest && m.id === latestManifest.id
                    ? 'rounded-lg bg-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-surface disabled:opacity-50'
                    : 'rounded-lg border border-brand-border px-3 py-1.5 text-xs font-semibold text-brand-purple hover:bg-brand-surface-soft disabled:opacity-50'
                }
              >
                Adopt {m.version}
              </button>
            ))}
          </div>
        </div>
      )}

      {adoptPulls.length > 0 ? (
        <div className="space-y-2 border-t border-brand-border pt-3">
          <h3 className="text-xs font-semibold text-brand-ink-soft">
            Open release adoption PRs (merge right from Pulse)
          </h3>
          <ul className="space-y-2">
            {adoptPulls.map((pr) => (
              <li
                key={`${pr.repo}#${pr.number}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand-border bg-brand-surface-soft px-3 py-2 text-xs"
              >
                <div>
                  <span className="font-semibold">
                    #{pr.number} {pr.title}
                  </span>{' '}
                  <code className="text-brand-ink-soft">{pr.headRef}</code>
                  <span className="ml-2 text-brand-ink-soft">
                    Checks: <strong>{pr.checksState ?? 'unknown'}</strong>
                    {pr.draft ? ' · Draft' : ''}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {pr.url ? (
                    <a
                      href={pr.url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-brand-purple underline"
                    >
                      View PR
                    </a>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy || !pr.headSha}
                    onClick={() => void startMergePreview(pr)}
                    className="rounded-lg bg-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-surface disabled:opacity-50"
                  >
                    Merge &amp; Roll Out…
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {runs.length > 0 || apps.length > 0 ? (
        <div className="grid gap-3 border-t border-brand-border pt-3 text-xs sm:grid-cols-2">
          <div>
            <div className="font-semibold text-brand-ink-soft">Latest workflow run</div>
            {runs[0] ? (
              <div className="mt-1">
                {runs[0].url ? (
                  <a
                    href={runs[0].url}
                    target="_blank"
                    rel="noreferrer"
                    className="font-semibold text-brand-purple underline"
                  >
                    Run #{runs[0].runNumber ?? runs[0].id}
                  </a>
                ) : (
                  <span>Run #{runs[0].runNumber ?? runs[0].id}</span>
                )}{' '}
                — {runs[0].status ?? 'unknown'}
                {runs[0].conclusion ? ` (${runs[0].conclusion})` : ''}
              </div>
            ) : (
              <div className="mt-1 text-brand-ink-soft">No runs recorded yet.</div>
            )}
          </div>
          <div>
            <div className="font-semibold text-brand-ink-soft">Argo CD sync summary</div>
            <div className="mt-1 text-brand-ink-soft">
              {apps.length === 0
                ? 'No Argo CD apps reported.'
                : `${apps.filter((a) => a.syncStatus === 'Synced' && a.healthStatus === 'Healthy').length}/${apps.length} Synced & Healthy`}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
