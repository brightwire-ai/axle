'use client';

import { useState } from 'react';
import type {
  AssistantClassAMode,
  AssistantClassBMode,
  ProposeMergePermissionsResult,
} from '@/lib/hub/merge-permissions';

const CLASS_A_OPTIONS: readonly { value: AssistantClassAMode; label: string }[] = [
  { value: 'never', label: 'never — Human merges directly' },
  { value: 'plan', label: 'plan — Plan + human approve (merge-pr at head SHA)' },
  { value: 'auto_when_green', label: 'auto_when_green — Auto when green (routine authority)' },
];

const CLASS_B_OPTIONS: readonly { value: AssistantClassBMode; label: string }[] = [
  { value: 'never', label: 'never — Human merges directly' },
  { value: 'plan_own', label: 'plan_own — Plan + human approve on assistant-opened PRs only' },
  { value: 'plan', label: 'plan — Plan + human approve on Class B PRs' },
];

/**
 * Interactive AX13 v2 selector (PRD hub-admin-assistant-kit 9.15).
 * Opens a DRAFT fleet PR on `policies/hub-admin.yaml` — never a live toggle.
 * Security-floor cells (`core`, `protected_set`) are locked and cannot be edited here.
 */
export function MergePermissionsSelector({
  initialClassA,
  initialClassB,
  stale,
}: {
  initialClassA: AssistantClassAMode;
  initialClassB: AssistantClassBMode;
  stale: boolean;
}) {
  const [classA, setClassA] = useState<AssistantClassAMode>(initialClassA);
  const [classB, setClassB] = useState<AssistantClassBMode>(initialClassB);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<ProposeMergePermissionsResult | null>(null);

  const unchanged = classA === initialClassA && classB === initialClassB;

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/hub/merge-permissions/propose-pr', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          class_a: classA,
          class_b: classB,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | ProposeMergePermissionsResult
        | { error?: string }
        | null;
      if (!res.ok) {
        setError(
          (data && 'error' in data && typeof data.error === 'string' && data.error) ||
            `Failed to open draft policy PR (HTTP ${res.status}).`,
        );
        return;
      }
      setProposal(data as ProposeMergePermissionsResult);
    } catch {
      setError('Network error while proposing policy PR. Nothing was changed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section
      aria-label="Propose assistant merge policy PR"
      className="rounded-lg border border-slate-200 p-4"
    >
      <h2 className="text-sm font-semibold text-slate-900">
        Propose unattended assistant merge policy change (draft PR)
      </h2>
      <p className="mt-1 text-xs text-slate-600">
        Changes never apply live. Saving opens a draft pull request against{' '}
        <code className="font-mono">policies/hub-admin.yaml</code> requiring human{' '}
        <code className="font-mono">/policies/</code> CODEOWNERS approval and merge. Security-floor
        cells (<code className="font-mono">core</code> and{' '}
        <code className="font-mono">protected_set</code>) are permanently locked.
      </p>

      <form onSubmit={handleSubmit} className="mt-4 space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="font-semibold text-slate-700">assistant_merge.class_a</span>
            <select
              value={classA}
              disabled={stale || submitting}
              onChange={(e) => setClassA(e.target.value as AssistantClassAMode)}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {CLASS_A_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="font-semibold text-slate-700">assistant_merge.class_b</span>
            <select
              value={classB}
              disabled={stale || submitting}
              onChange={(e) => setClassB(e.target.value as AssistantClassBMode)}
              className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            >
              {CLASS_B_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="block text-xs">
          <span className="font-semibold text-slate-700">Change reason (optional)</span>
          <input
            type="text"
            value={reason}
            disabled={stale || submitting}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Why this merge policy change is needed"
            className="mt-1 block w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
          />
        </label>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={stale || submitting || unchanged}
            className="rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Opening draft PR…' : 'Open draft policy PR'}
          </button>
          {unchanged ? (
            <span className="text-xs text-slate-500">
              Select a different value to propose a change.
            </span>
          ) : null}
        </div>
      </form>

      {error ? (
        <div
          role="alert"
          className="mt-3 rounded border border-red-300 bg-red-50 p-3 text-xs text-red-900"
        >
          {error}
        </div>
      ) : null}

      {proposal ? (
        <div
          role="status"
          className="mt-3 rounded border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950"
        >
          <p className="font-semibold">
            Draft policy PR #{proposal.pr.number} opened (pending human merge)
          </p>
          <p className="mt-1">
            Pending values: <code className="font-mono">class_a={proposal.pending.class_a}</code>,{' '}
            <code className="font-mono">class_b={proposal.pending.class_b}</code>
          </p>
          <p className="mt-1">
            <a
              href={proposal.pr.url}
              target="_blank"
              rel="noreferrer"
              className="font-semibold underline"
            >
              Review draft PR #{proposal.pr.number} on GitHub
            </a>
          </p>
        </div>
      ) : null}
    </section>
  );
}
