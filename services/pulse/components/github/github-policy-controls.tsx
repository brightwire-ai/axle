'use client';

import { useState } from 'react';
import {
  GITHUB_GREEN_MODES,
  GITHUB_HUB_BOT_LANES,
  GITHUB_SPOKE_LANES,
  GITHUB_YELLOW_MODES,
  type GithubGovernancePolicy,
  type GithubGovernancePreset,
  type GithubGovernancePresetId,
  type GithubGreenMode,
  type GithubHubBotLaneMode,
  type GithubSpokeLaneMode,
  type GithubYellowMode,
  type ProposeGithubGovernanceResult,
} from '@/lib/github-governance';

const GREEN_LABELS: Record<GithubGreenMode, string> = {
  auto_when_green: 'auto_when_green — Maintainer merges when required checks pass',
  owner_only: 'owner_only — Owner merges directly',
};

const YELLOW_LABELS: Record<GithubYellowMode, string> = {
  maintainer_four_locks: 'maintainer_four_locks — Software Factory 4-lock gate',
  owner_only: 'owner_only — Owner merges directly',
};

const SPOKE_LANE_LABELS: Record<GithubSpokeLaneMode, string> = {
  delegated: 'delegated — Primary triage, dispatch, and delegated tier merges',
  triage_only: 'triage_only — Triage & draft PRs only (no merges)',
  disabled: 'disabled — Maintenance spoke lane paused',
};

const HUB_BOT_LANE_LABELS: Record<GithubHubBotLaneMode, string> = {
  disabled: 'disabled — Hub admin bots never merge main',
  green_only: 'green_only — Hub admin bots may merge green tier only',
  green_yellow: 'green_yellow — Hub admin bots may merge green and yellow tiers',
};

function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function GithubPolicyControls({
  policy,
  presets = [],
  canMutatePolicy,
  proposeUrl = '/api/hub/github/governance/propose-pr',
}: {
  policy: GithubGovernancePolicy;
  presets?: GithubGovernancePreset[];
  canMutatePolicy: boolean;
  proposeUrl?: string;
}) {
  const [green, setGreen] = useState<GithubGreenMode>(policy.tiers.green);
  const [yellow, setYellow] = useState<GithubYellowMode>(policy.tiers.yellow);
  const [maintenanceSpoke, setMaintenanceSpoke] = useState<GithubSpokeLaneMode>(
    policy.lanes.maintenanceSpoke,
  );
  const [hubAdminBot, setHubAdminBot] = useState<GithubHubBotLaneMode>(policy.lanes.hubAdminBot);
  const [mergePacingMinutes, setMergePacingMinutes] = useState<number>(policy.mergePacingMinutes);
  const [selectedPreset, setSelectedPreset] = useState<GithubGovernancePresetId | ''>('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<ProposeGithubGovernanceResult | null>(null);

  const unchanged =
    !selectedPreset &&
    green === policy.tiers.green &&
    yellow === policy.tiers.yellow &&
    maintenanceSpoke === policy.lanes.maintenanceSpoke &&
    hubAdminBot === policy.lanes.hubAdminBot &&
    mergePacingMinutes === policy.mergePacingMinutes;

  function applyPresetValues(preset: GithubGovernancePreset) {
    setSelectedPreset(preset.id);
    setGreen(preset.tiers.green);
    setYellow(preset.tiers.yellow);
    setMaintenanceSpoke(preset.lanes.maintenanceSpoke);
    setHubAdminBot(preset.lanes.hubAdminBot);
    setMergePacingMinutes(preset.mergePacingMinutes);
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canMutatePolicy) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(proposeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(selectedPreset ? { preset: selectedPreset } : {}),
          tiers: { green, yellow },
          lanes: { maintenanceSpoke, hubAdminBot },
          mergePacingMinutes,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | ProposeGithubGovernanceResult
        | { error?: string }
        | null;
      if (!res.ok) {
        setError(
          (data && 'error' in data && typeof data.error === 'string' && data.error) ||
            `Failed to propose policy PR (HTTP ${res.status}).`,
        );
        return;
      }
      setProposal(data as ProposeGithubGovernanceResult);
    } catch {
      setError('Network error while proposing GitHub governance policy PR. Nothing was changed.');
    } finally {
      setSubmitting(false);
    }
  }

  const prUrl = proposal ? safeExternalUrl(proposal.pr.url) : null;

  return (
    <section
      aria-label="Auto-merge and lane policy controls"
      className="space-y-4 rounded-xl border border-brand-border p-4"
    >
      <div>
        <h2 className="text-lg font-semibold text-brand-purple">
          Auto-merge &amp; lane policy controls
        </h2>
        <p className="mt-1 text-xs text-brand-ink-soft">
          Policy changes are owner-gated and never apply live. Submitting opens an audited{' '}
          <strong className="font-semibold">draft pull request</strong> against{' '}
          <code className="font-mono">{policy.path}</code>
          {policy.repo ? ` in ${policy.repo}` : ''}. <code className="font-mono">tier:red</code> and{' '}
          <code className="font-mono">codingAgents</code> remain permanently locked to owner-held
          merges and draft-only execution.
        </p>
      </div>

      {!canMutatePolicy ? (
        <div
          role="note"
          className="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700"
        >
          Read-only view: signed-in repository owner authentication on Hub Pulse is required to
          propose policy changes.
        </div>
      ) : null}

      {presets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-slate-700">Presets:</span>
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              disabled={!canMutatePolicy || submitting}
              onClick={() => applyPresetValues(preset)}
              title={preset.description}
              className="rounded border border-brand-border px-2.5 py-1 text-xs font-medium text-brand-purple hover:bg-brand-surface-mid disabled:cursor-not-allowed disabled:opacity-50"
            >
              {preset.label}
            </button>
          ))}
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block text-xs">
            <span className="font-semibold text-slate-700">tier:green</span>
            <select
              value={green}
              disabled={!canMutatePolicy || submitting}
              onChange={(e) => {
                setSelectedPreset('');
                setGreen(e.target.value as GithubGreenMode);
              }}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {GITHUB_GREEN_MODES.map((m) => (
                <option key={m} value={m}>
                  {GREEN_LABELS[m]}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="font-semibold text-slate-700">tier:yellow</span>
            <select
              value={yellow}
              disabled={!canMutatePolicy || submitting}
              onChange={(e) => {
                setSelectedPreset('');
                setYellow(e.target.value as GithubYellowMode);
              }}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {GITHUB_YELLOW_MODES.map((m) => (
                <option key={m} value={m}>
                  {YELLOW_LABELS[m]}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="font-semibold text-slate-700">tier:red (locked)</span>
            <input
              type="text"
              readOnly
              value="owner_only — Locked (owner-held / TCB)"
              className="mt-1 block w-full rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-600"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block text-xs">
            <span className="font-semibold text-slate-700">Maintenance spoke lane</span>
            <select
              value={maintenanceSpoke}
              disabled={!canMutatePolicy || submitting}
              onChange={(e) => {
                setSelectedPreset('');
                setMaintenanceSpoke(e.target.value as GithubSpokeLaneMode);
              }}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {GITHUB_SPOKE_LANES.map((m) => (
                <option key={m} value={m}>
                  {SPOKE_LANE_LABELS[m]}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="font-semibold text-slate-700">Hub admin bot lane</span>
            <select
              value={hubAdminBot}
              disabled={!canMutatePolicy || submitting}
              onChange={(e) => {
                setSelectedPreset('');
                setHubAdminBot(e.target.value as GithubHubBotLaneMode);
              }}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {GITHUB_HUB_BOT_LANES.map((m) => (
                <option key={m} value={m}>
                  {HUB_BOT_LANE_LABELS[m]}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="font-semibold text-slate-700">Merge pacing (minutes)</span>
            <input
              type="number"
              min={0}
              max={1440}
              value={mergePacingMinutes}
              disabled={!canMutatePolicy || submitting}
              onChange={(e) => {
                setSelectedPreset('');
                setMergePacingMinutes(Math.max(0, Math.min(1440, Number(e.target.value) || 0)));
              }}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            />
          </label>
        </div>

        <label className="block text-xs">
          <span className="font-semibold text-slate-700">Change reason (optional)</span>
          <input
            type="text"
            value={reason}
            disabled={!canMutatePolicy || submitting}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Why this GitHub governance policy change is needed"
            className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          />
        </label>

        {canMutatePolicy ? (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={submitting || unchanged}
              className="rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Opening draft policy PR…' : 'Propose draft policy PR'}
            </button>
            {unchanged ? (
              <span className="text-xs text-brand-ink-soft">
                Change a tier, lane, preset, or pacing setting to propose a draft PR.
              </span>
            ) : null}
          </div>
        ) : null}
      </form>

      {error ? (
        <div
          role="alert"
          className="rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {error}
        </div>
      ) : null}

      {proposal ? (
        <div
          role="status"
          className="rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950"
        >
          <p className="font-semibold">
            Draft policy PR #{proposal.pr.number} opened (pending owner merge)
          </p>
          <p className="mt-1">
            Pending: <code className="font-mono">tier:green={proposal.pending.tiers.green}</code>,{' '}
            <code className="font-mono">tier:yellow={proposal.pending.tiers.yellow}</code>,{' '}
            <code className="font-mono">pacing={proposal.pending.mergePacingMinutes}m</code>
          </p>
          {prUrl ? (
            <p className="mt-1">
              <a href={prUrl} target="_blank" rel="noreferrer" className="font-semibold underline">
                Review draft PR #{proposal.pr.number} on GitHub
              </a>
            </p>
          ) : null}
        </div>
      ) : null}

      <div>
        <h3 className="text-xs font-semibold text-slate-700">Owner-held paths &amp; rules</h3>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-brand-ink-soft">
          {policy.ownerOnlyMerges.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
