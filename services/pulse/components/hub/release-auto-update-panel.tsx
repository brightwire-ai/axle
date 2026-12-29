'use client';

import { useState } from 'react';
import type {
  AutoUpdateMode,
  AutoUpdatePreview,
  ReleaseAutoUpdatePolicy,
} from '@/lib/hub/release-adopt';

interface ErrorBody {
  error?: string;
  reauth?: boolean;
  signInPath?: string;
}

const MODE_LABELS: Record<AutoUpdateMode, string> = {
  off: 'Off (manual 1-click)',
  tagged: 'Signed releases (v* tags)',
  main: 'Main dev releases (testbed only)',
};

const MODE_DESCRIPTIONS: Record<AutoUpdateMode, string> = {
  off: 'Default. No automatic adoption or merge; use the 1-click Adopt and Merge buttons below.',
  tagged:
    'Automatically dispatches adopt-release.yml for new signed v* tagged releases with verified immutable digests.',
  main: 'Testbed hubs only. Automatically adopts signed main dev builds (0.0.0-dev.*) on this hub.',
};

function safeHttpsHref(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^https:\/\/[^\s]+$/.test(trimmed) ? trimmed : null;
}

function formatUtc(iso: string | null | undefined): string {
  if (!iso) return '—';
  return iso.length >= 19 ? `${iso.replace('T', ' ').slice(0, 19)} UTC` : iso;
}

/**
 * Per-deployment opt-in Auto-update panel for Hub Pulse Admin (/admin/releases, #2435).
 * Defaults to Off. Mutating mode or auto-merge requires an MFA hub-admin session + explicit
 * server-side confirmation (`release.auto-update.set`) and emits an audit event on every change.
 */
export function ReleaseAutoUpdatePanel({
  initialPolicy,
  workflowConfigured,
}: {
  initialPolicy: ReleaseAutoUpdatePolicy;
  workflowConfigured: boolean;
}) {
  const [policy, setPolicy] = useState<ReleaseAutoUpdatePolicy>(initialPolicy);
  const [selectedMode, setSelectedMode] = useState<AutoUpdateMode>(initialPolicy.mode);
  const [selectedAutoMerge, setSelectedAutoMerge] = useState<boolean>(initialPolicy.autoMerge);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reauthHref, setReauthHref] = useState<string | null>(null);
  const [preview, setPreview] = useState<AutoUpdatePreview | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const isTestbed = policy.deploymentTier === 'testbed';
  const mainAllowed = isTestbed && policy.allowedModes.includes('main');
  const dirty =
    selectedMode !== policy.mode ||
    (selectedMode === 'off' ? false : selectedAutoMerge) !== policy.autoMerge;

  function applyError(data: ErrorBody | null, fallback: string) {
    setError(data?.error || fallback);
    setReauthHref(
      data?.reauth ? (data.signInPath ?? '/auth/signin?callbackUrl=%2Fadmin%2Freleases') : null,
    );
  }

  async function requestPreview(mode: AutoUpdateMode, autoMerge: boolean) {
    setBusy(true);
    setError(null);
    setReauthHref(null);
    setSavedNotice(null);
    try {
      const res = await fetch('/api/hub/releases/auto-update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          step: 'preview',
          mode,
          autoMerge: mode === 'off' ? false : autoMerge,
        }),
      });
      const data = (await res.json().catch(() => null)) as (AutoUpdatePreview & ErrorBody) | null;
      if (!res.ok || !data?.confirmationId) {
        applyError(data, `Could not prepare auto-update change (HTTP ${res.status}).`);
        return;
      }
      setPreview(data);
    } catch {
      setError('Network error while preparing auto-update change.');
    } finally {
      setBusy(false);
    }
  }

  async function confirmChange() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    setReauthHref(null);
    try {
      const res = await fetch('/api/hub/releases/auto-update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          step: 'confirm',
          confirmationId: preview.confirmationId,
          mode: preview.mode,
          autoMerge: preview.autoMerge,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | (ReleaseAutoUpdatePolicy & ErrorBody)
        | null;
      if (!res.ok || !data?.mode) {
        applyError(data, `Failed to update auto-update policy (HTTP ${res.status}).`);
        return;
      }
      setPolicy(data);
      setSelectedMode(data.mode);
      setSelectedAutoMerge(data.autoMerge);
      setPreview(null);
      setSavedNotice(
        data.mode === 'off'
          ? 'Auto-update paused (manual 1-click adoption only).'
          : `Auto-update saved: ${MODE_LABELS[data.mode]}${data.autoMerge ? ' · Auto-merge green CI PRs' : ' · Open PR for manual merge'}.`,
      );
    } catch {
      setError('Network error while saving auto-update policy.');
    } finally {
      setBusy(false);
    }
  }

  const runHref = safeHttpsHref(policy.lastAdoptRunUrl);
  const prHref = safeHttpsHref(policy.lastAdoptPrUrl);

  return (
    <section
      aria-label="Automatic release adoption"
      className="space-y-4 rounded-xl border border-brand-border bg-brand-surface p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-brand-purple">
              Auto-update (opt-in automatic adoption)
            </h2>
            <span
              className={
                policy.mode === 'off'
                  ? 'rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700'
                  : 'rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-900'
              }
            >
              {MODE_LABELS[policy.mode]}
            </span>
            {policy.mode !== 'off' ? (
              <span className="rounded-full bg-purple-100 px-2.5 py-0.5 text-xs font-semibold text-purple-900">
                {policy.autoMerge ? 'Auto-merge green CI' : 'Open PR for 1-click merge'}
              </span>
            ) : null}
            <span className="rounded bg-brand-surface-soft px-2 py-0.5 text-xs text-brand-ink-soft">
              Tier: <code>{policy.deploymentTier}</code>
            </span>
          </div>
          <p className="mt-1 text-xs text-brand-ink-soft">
            Off by default. Signed manifest verification, immutable digests, CI checks, and
            core/owner-merge policy are always enforced. Every toggle change requires MFA
            confirmation and is written to the hub audit log.
          </p>
        </div>

        {policy.mode !== 'off' ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void requestPreview('off', false)}
            className="rounded-lg border border-amber-400 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-50"
          >
            Pause / Disable Auto-update
          </button>
        ) : null}
      </div>

      {!workflowConfigured ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-950">
          Note: release adoption dispatch is unavailable because no fleet repository or GitHub App
          access is configured, or release-adoption dispatch is explicitly disabled. Automated
          sweeps stay idle until that is restored.
        </p>
      ) : null}

      {policy.needsReconfirm ? (
        <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-950">
          <p>
            This auto-update policy was saved before release-adoption dispatch was permitted, or
            without the current dispatch consent. Automated sweeps stay idle until a hub admin
            re-confirms the policy. Re-confirming requires the same MFA session, confirmation, and
            audit as any other auto-update change.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void requestPreview(policy.mode, policy.autoMerge)}
            className="rounded-lg bg-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-surface disabled:opacity-50"
          >
            Re-confirm Auto-update…
          </button>
        </div>
      ) : null}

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

      {savedNotice ? (
        <div
          role="status"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-950"
        >
          {savedNotice}
        </div>
      ) : null}

      {policy.lastError ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
        >
          <span className="font-semibold">Last automated run blocked / failed: </span>
          <span>{policy.lastError}</span>
          {prHref && policy.lastAdoptPrNumber ? (
            <>
              {' '}
              <a href={prHref} target="_blank" rel="noreferrer" className="font-semibold underline">
                Inspect PR #{policy.lastAdoptPrNumber}
              </a>
            </>
          ) : null}
        </div>
      ) : null}

      {preview ? (
        <div
          role="dialog"
          aria-label="Confirm auto-update policy change"
          className="space-y-3 rounded-lg border border-brand-purple bg-brand-surface-soft p-4 text-sm"
        >
          <h3 className="font-semibold text-brand-purple">Confirm Auto-update policy change</h3>
          <p>{preview.effect}</p>
          <dl className="grid gap-2 text-xs sm:grid-cols-2">
            <div>
              <dt className="font-semibold text-brand-ink-soft">Mode</dt>
              <dd className="font-mono">
                {preview.previousMode} → {preview.mode}
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-brand-ink-soft">Green-CI PR merge</dt>
              <dd className="font-mono">
                {preview.autoMerge ? 'Auto-merge (within policy)' : 'Manual 1-click merge'}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void confirmChange()}
              className="rounded-lg bg-brand-purple px-4 py-2 text-xs font-semibold text-brand-surface disabled:opacity-50"
            >
              {busy ? 'Saving…' : 'Confirm & Save Auto-update'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setPreview(null)}
              className="rounded-lg border border-brand-border px-3 py-2 text-xs font-semibold"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <fieldset className="space-y-2">
        <legend className="text-xs font-semibold text-brand-ink-soft">Release channel</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {(['off', 'tagged', 'main'] as const).map((mode) => {
            const disabled = busy || (mode === 'main' && !mainAllowed);
            const checked = selectedMode === mode;
            return (
              <label
                key={mode}
                className={`flex cursor-pointer flex-col gap-1 rounded-lg border p-3 text-xs ${
                  checked
                    ? 'border-brand-purple bg-brand-surface-soft'
                    : 'border-brand-border bg-brand-surface'
                } ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}
              >
                <span className="flex items-center gap-2 font-semibold">
                  <input
                    type="radio"
                    name="auto-update-mode"
                    value={mode}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => {
                      setSelectedMode(mode);
                      if (mode === 'off') setSelectedAutoMerge(false);
                    }}
                  />
                  {MODE_LABELS[mode]}
                </span>
                <span className="text-brand-ink-soft">{MODE_DESCRIPTIONS[mode]}</span>
                {mode === 'main' && !mainAllowed ? (
                  <span className="text-[11px] font-semibold text-amber-900">
                    Disabled on production hubs (requires hub.deploymentTier=testbed).
                  </span>
                ) : null}
              </label>
            );
          })}
        </div>
      </fieldset>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-brand-border pt-3">
        <label
          className={`flex items-center gap-2 text-xs ${
            selectedMode === 'off' ? 'text-brand-ink-soft opacity-60' : 'text-brand-ink'
          }`}
        >
          <input
            type="checkbox"
            checked={selectedMode === 'off' ? false : selectedAutoMerge}
            disabled={busy || selectedMode === 'off'}
            onChange={(e) => setSelectedAutoMerge(e.target.checked)}
          />
          <span>
            Auto-merge green-CI <code>release/*</code> PRs (never bypasses branch protection or core
            owner-approval policy)
          </span>
        </label>

        <button
          type="button"
          disabled={busy || !dirty}
          onClick={() => void requestPreview(selectedMode, selectedAutoMerge)}
          className="rounded-lg bg-brand-purple px-3 py-1.5 text-xs font-semibold text-brand-surface disabled:opacity-50"
        >
          Review &amp; Save Auto-update…
        </button>
      </div>

      <dl className="grid gap-3 border-t border-brand-border pt-3 text-xs sm:grid-cols-3">
        <div>
          <dt className="font-semibold text-brand-ink-soft">Last automated check</dt>
          <dd className="mt-0.5 text-brand-ink-soft">
            {policy.lastCheckedAt ? (
              <>
                {formatUtc(policy.lastCheckedAt)}
                {policy.lastCheckOutcome ? ` · ${policy.lastCheckOutcome}` : ''}
              </>
            ) : (
              'No automated check recorded yet.'
            )}
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-brand-ink-soft">Last automated adoption</dt>
          <dd className="mt-0.5 text-brand-ink-soft">
            {policy.lastAdoptedVersion ? (
              <>
                <code>{policy.lastAdoptedVersion}</code>
                {runHref ? (
                  <>
                    {' '}
                    ·{' '}
                    <a
                      href={runHref}
                      target="_blank"
                      rel="noreferrer"
                      className="text-brand-purple underline"
                    >
                      Run
                    </a>
                  </>
                ) : null}
                {prHref && policy.lastAdoptPrNumber ? (
                  <>
                    {' '}
                    ·{' '}
                    <a
                      href={prHref}
                      target="_blank"
                      rel="noreferrer"
                      className="text-brand-purple underline"
                    >
                      PR #{policy.lastAdoptPrNumber}
                    </a>
                  </>
                ) : null}
              </>
            ) : (
              'None yet.'
            )}
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-brand-ink-soft">Last policy change</dt>
          <dd className="mt-0.5 text-brand-ink-soft">
            {policy.updatedAt ? (
              <>
                {formatUtc(policy.updatedAt)}
                {policy.updatedBy ? ` by ${policy.updatedBy}` : ''}
              </>
            ) : (
              'Default (never changed).'
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}
