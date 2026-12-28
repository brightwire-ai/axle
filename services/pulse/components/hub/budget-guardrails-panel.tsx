'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type {
  BudgetDuration,
  BudgetPolicyResult,
  BudgetReconcileResult,
  BudgetTargetKind,
  ExhaustionMode,
} from '@/lib/hub/budgets-control';
import { BUDGET_DURATIONS, EXHAUSTION_MODES, formatUsd } from '@/lib/hub/model-usage-analytics';
import type { FleetSpend } from '@/lib/hub/spend';
import { cn } from '@/lib/utils';
import { StateBadge } from './hub-ui';

const TARGET_KIND_META: readonly {
  id: BudgetTargetKind;
  label: string;
  icon: string;
  hint: string;
  principalLabel?: string;
  principalPlaceholder?: string;
}[] = [
  {
    id: 'spoke',
    label: 'Spoke',
    icon: 'domain',
    hint: 'Monthly team cap enforced across all virtual keys of a spoke workspace.',
  },
  {
    id: 'hub',
    label: 'Hub',
    icon: 'hub',
    hint: 'Monthly team cap covering the hub workspace and shared hub-agents gateway.',
  },
  {
    id: 'agent',
    label: 'Agent / Persona',
    icon: 'smart_toy',
    hint: 'Per-agent circuit breaker via persona virtual key or agent:<id> tag budget.',
    principalLabel: 'Agent / Persona ID',
    principalPlaceholder: 'e.g. main, reliability, research',
  },
  {
    id: 'job',
    label: 'Scheduled Job',
    icon: 'schedule',
    hint: 'Daily or monthly cap on automated cron/background workflows (job:<key>).',
    principalLabel: 'Scheduled Job Key',
    principalPlaceholder: 'e.g. hub.fleet-health, acme.daily',
  },
  {
    id: 'user',
    label: 'Human End-User',
    icon: 'person',
    hint: 'Per-user allowance enforced on end-user identity (kc:sub, mm:id, email:...).',
    principalLabel: 'Human User ID',
    principalPlaceholder: 'e.g. kc:user-id or email:name@example.com',
  },
];

const EXHAUSTION_LABELS: Record<ExhaustionMode, { label: string; desc: string }> = {
  block: { label: 'Hard stop (block)', desc: 'Refuse metered calls once cap is reached' },
  'warn-only': { label: 'Warn only', desc: 'Alert on threshold & 100%, never block calls' },
  throttle: { label: 'Throttle', desc: 'Rate-limit TPM/RPM when cap is reached' },
};

export interface GuardrailInventoryItem {
  id: string;
  targetKind: BudgetTargetKind;
  slug: string;
  principalId: string | null;
  limitUsd: number;
  budgetDuration: BudgetDuration;
  alertPercent: number;
  onExhaustion: ExhaustionMode;
  periodSpendUsd: number | null;
  source: string;
}

export function extractGuardrailInventory(
  spend: FleetSpend | null,
  hubSlug: string,
): {
  items: GuardrailInventoryItem[];
  slugs: string[];
  knownAgents: string[];
  knownJobs: string[];
  knownUsers: string[];
} {
  const items: GuardrailInventoryItem[] = [];
  const slugSet = new Set<string>([hubSlug]);
  const agents = new Set<string>();
  const jobs = new Set<string>();
  const users = new Set<string>();

  for (const t of spend?.tenants ?? []) {
    if (t.slug === 'unattributed') continue;
    slugSet.add(t.slug);
    for (const a of Object.keys(t.byPersona ?? {})) {
      if (a && a !== 'unattributed') agents.add(a);
    }
    for (const j of Object.keys(t.byJob ?? {})) {
      if (j) jobs.add(j);
    }
    for (const u of Object.keys(t.byUser ?? {})) {
      if (u) users.add(u);
    }
    const b = t.budget;
    const isHub = t.slug === hubSlug;
    const cap = b?.monthlyUsd ?? b?.team?.maxBudget ?? null;
    const rawEx = b?.policy?.onExhaustion;
    const onExhaustion: ExhaustionMode =
      rawEx === 'warn-only' || rawEx === 'throttle' || rawEx === 'block'
        ? rawEx
        : b?.policy?.hardStop === false
          ? 'warn-only'
          : 'block';
    const alertPercent = b?.alertPercent ?? 80;
    if (cap != null && cap > 0) {
      items.push({
        id: `${isHub ? 'hub' : 'spoke'}:${t.slug}`,
        targetKind: isHub ? 'hub' : 'spoke',
        slug: t.slug,
        principalId: null,
        limitUsd: cap,
        budgetDuration: (b?.budgetDuration === '1d' || b?.budgetDuration === '7d'
          ? b.budgetDuration
          : '30d') as BudgetDuration,
        alertPercent,
        onExhaustion,
        periodSpendUsd: b?.team?.spend ?? null,
        source: b?.source ?? 'fleet',
      });
    }
    const principals = b?.policy?.principals;
    if (principals) {
      for (const [agentId, usd] of Object.entries(principals.agents ?? {})) {
        agents.add(agentId);
        items.push({
          id: `agent:${t.slug}:${agentId}`,
          targetKind: 'agent',
          slug: t.slug,
          principalId: agentId,
          limitUsd: usd,
          budgetDuration: '30d',
          alertPercent,
          onExhaustion,
          periodSpendUsd: t.byPersona?.[agentId]?.spendUsd ?? null,
          source: 'policy',
        });
      }
      for (const [jobId, usd] of Object.entries(principals.jobs ?? {})) {
        jobs.add(jobId);
        items.push({
          id: `job:${t.slug}:${jobId}`,
          targetKind: 'job',
          slug: t.slug,
          principalId: jobId,
          limitUsd: usd,
          budgetDuration: '1d',
          alertPercent,
          onExhaustion,
          periodSpendUsd: t.byJob?.[jobId]?.spendUsd ?? null,
          source: 'policy',
        });
      }
      for (const [userId, usd] of Object.entries(principals.humans ?? {})) {
        users.add(userId);
        items.push({
          id: `user:${t.slug}:${userId}`,
          targetKind: 'user',
          slug: t.slug,
          principalId: userId,
          limitUsd: usd,
          budgetDuration: '30d',
          alertPercent,
          onExhaustion,
          periodSpendUsd: t.byUser?.[userId]?.spendUsd ?? null,
          source: 'policy',
        });
      }
    }
  }

  return {
    items,
    slugs: [...slugSet].sort(),
    knownAgents: [...agents].sort(),
    knownJobs: [...jobs].sort(),
    knownUsers: [...users].sort(),
  };
}

export function BudgetGuardrailsPanel({
  spend,
  hubSlug,
  isAdmin,
  budgetPlan,
  planNotice,
  initialTarget,
  initialKind,
  initialPrincipal,
}: {
  spend: FleetSpend | null;
  hubSlug: string;
  isAdmin: boolean;
  budgetPlan: BudgetReconcileResult | null;
  planNotice: string | null;
  initialTarget?: string | null;
  initialKind?: BudgetTargetKind | null;
  initialPrincipal?: string | null;
}) {
  const router = useRouter();
  const { items, slugs, knownAgents, knownJobs, knownUsers } = extractGuardrailInventory(
    spend,
    hubSlug,
  );

  const defaultSlug =
    initialTarget && slugs.includes(initialTarget)
      ? initialTarget
      : (slugs.find((s) => s !== hubSlug) ?? hubSlug);
  const defaultKind: BudgetTargetKind = initialKind ?? (defaultSlug === hubSlug ? 'hub' : 'spoke');

  const [targetKind, setTargetKind] = useState<BudgetTargetKind>(defaultKind);
  const [slug, setSlug] = useState<string>(defaultSlug);
  const [principalId, setPrincipalId] = useState<string>(initialPrincipal ?? '');
  const [monthlyUsd, setMonthlyUsd] = useState<string>('500');
  const [budgetDuration, setBudgetDuration] = useState<BudgetDuration>(
    defaultKind === 'job' ? '1d' : '30d',
  );
  const [alertPercent, setAlertPercent] = useState<number>(80);
  const [onExhaustion, setOnExhaustion] = useState<ExhaustionMode>('block');
  const [enforceNow, setEnforceNow] = useState<boolean>(true);
  const [syncGitOps, setSyncGitOps] = useState<boolean>(true);
  const [reason, setReason] = useState<string>('');

  const [submitting, setSubmitting] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyResult, setPolicyResult] = useState<BudgetPolicyResult | null>(null);

  const [reconciling, setReconciling] = useState(false);
  const [reconcileError, setReconcileError] = useState<string | null>(null);
  const [reconcileOutcome, setReconcileOutcome] = useState<BudgetReconcileResult | null>(
    budgetPlan,
  );

  const activeMeta = TARGET_KIND_META.find((m) => m.id === targetKind) ?? TARGET_KIND_META[0];

  const loadItemIntoForm = (item: GuardrailInventoryItem) => {
    setTargetKind(item.targetKind);
    setSlug(item.slug);
    setPrincipalId(item.principalId ?? '');
    setMonthlyUsd(String(item.limitUsd));
    setBudgetDuration(item.budgetDuration);
    setAlertPercent(item.alertPercent);
    setOnExhaustion(item.onExhaustion);
    setPolicyError(null);
    setPolicyResult(null);
  };

  const handleKindChange = (kind: BudgetTargetKind) => {
    setTargetKind(kind);
    if (kind === 'hub') setSlug(hubSlug);
    if (kind === 'job') setBudgetDuration('1d');
    else if (budgetDuration === '1d') setBudgetDuration('30d');
    if (kind === 'spoke' || kind === 'hub') setPrincipalId('');
    setPolicyError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPolicyError(null);
    setPolicyResult(null);
    const amount = Number(monthlyUsd);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
      setPolicyError('Enter a positive budget limit up to $1,000,000.');
      return;
    }
    if (
      (targetKind === 'agent' || targetKind === 'job' || targetKind === 'user') &&
      !principalId.trim()
    ) {
      setPolicyError(`Specify a ${activeMeta.principalLabel ?? 'principal ID'}.`);
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/hub/model-usage/budgets/policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind,
          slug: targetKind === 'hub' ? hubSlug : slug,
          principalId: targetKind === 'spoke' || targetKind === 'hub' ? null : principalId.trim(),
          monthlyUsd: amount,
          budgetDuration,
          alertPercent,
          hardStop: onExhaustion !== 'warn-only',
          onExhaustion,
          enforceNow,
          syncGitOps,
          reason: reason.trim() || undefined,
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | (BudgetPolicyResult & { error?: string })
        | null;
      if (!res.ok || !json?.ok) {
        setPolicyError(json?.error ?? `Budget update failed (${res.status}).`);
        return;
      }
      setPolicyResult(json);
      setReason('');
      router.refresh();
    } catch {
      setPolicyError('Network error while saving budget guardrail. No changes confirmed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReconcile = async () => {
    setReconciling(true);
    setReconcileError(null);
    try {
      const res = await fetch('/api/hub/model-usage/budgets/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false }),
      });
      const json = (await res.json().catch(() => null)) as
        | (BudgetReconcileResult & { error?: string })
        | null;
      if (!res.ok || !json) {
        setReconcileError(json?.error ?? `Reconcile failed (${res.status}).`);
        return;
      }
      setReconcileOutcome(json);
      router.refresh();
    } catch {
      setReconcileError('Network error while running fleet budget reconciliation.');
    } finally {
      setReconciling(false);
    }
  };

  const datalistId = `budget-principal-suggestions-${targetKind}`;
  const suggestions =
    targetKind === 'agent'
      ? knownAgents
      : targetKind === 'job'
        ? knownJobs
        : targetKind === 'user'
          ? knownUsers
          : [];

  return (
    <section aria-labelledby="guardrails-control-heading" className="space-y-6">
      {/* Header & Role Gate */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="guardrails-control-heading" className="text-xl font-bold text-brand-purple">
            Fine-grained budget guardrails
          </h2>
          <p className="text-sm text-brand-ink-soft">
            Set spending caps, soft-alert lines, and exhaustion policies by spoke, hub, autonomous
            agent, scheduled job, or human end-user — enforced live on the gateway and synced to
            GitOps.
          </p>
        </div>
        {!isAdmin ? (
          <StateBadge label="Read-only viewer" tone="unknown" />
        ) : (
          <StateBadge label="Hub admin controls active" tone="healthy" />
        )}
      </div>

      {/* Interactive Guardrail Editor (Hub Admin only) */}
      {isAdmin ? (
        <form
          onSubmit={handleSubmit}
          className="space-y-5 rounded-2xl border border-brand-border bg-white p-5 shadow-brand-sm"
        >
          <fieldset>
            <legend className="text-xs font-bold uppercase tracking-wide text-brand-ink-soft">
              1. Select guardrail scope
            </legend>
            <div className="mt-2 flex flex-wrap gap-2">
              {TARGET_KIND_META.map((m) => {
                const active = m.id === targetKind;
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleKindChange(m.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-sm font-semibold transition-colors',
                      active
                        ? 'border-brand-purple bg-brand-purple text-white shadow-brand-sm'
                        : 'border-brand-border bg-brand-surface-low text-brand-ink hover:border-brand-purple-mid',
                    )}
                  >
                    <span className="material-symbol text-base" aria-hidden>
                      {m.icon}
                    </span>
                    {m.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-2 text-xs text-brand-ink-soft">{activeMeta.hint}</p>
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className="block text-xs font-semibold text-brand-ink-soft">
              Workspace
              <select
                value={targetKind === 'hub' ? hubSlug : slug}
                disabled={targetKind === 'hub'}
                onChange={(e) => setSlug(e.target.value)}
                className="mt-1 w-full rounded-xl border border-brand-border bg-brand-surface-low px-3 py-2 text-sm font-medium text-brand-ink disabled:opacity-65"
              >
                {slugs.map((s) => (
                  <option key={s} value={s}>
                    {s}
                    {s === hubSlug ? ' (Hub)' : ''}
                  </option>
                ))}
              </select>
            </label>

            {activeMeta.principalLabel ? (
              <label className="block text-xs font-semibold text-brand-ink-soft">
                {activeMeta.principalLabel}
                <input
                  type="text"
                  list={datalistId}
                  value={principalId}
                  onChange={(e) => setPrincipalId(e.target.value)}
                  placeholder={activeMeta.principalPlaceholder}
                  required
                  className="mt-1 w-full rounded-xl border border-brand-border bg-brand-surface-low px-3 py-2 text-sm text-brand-ink placeholder:text-brand-muted"
                />
                {suggestions.length > 0 ? (
                  <datalist id={datalistId}>
                    {suggestions.map((s) => (
                      <option key={s} value={s} />
                    ))}
                  </datalist>
                ) : null}
              </label>
            ) : null}

            <label className="block text-xs font-semibold text-brand-ink-soft">
              Budget limit (USD)
              <input
                type="number"
                min="1"
                max="1000000"
                step="any"
                value={monthlyUsd}
                onChange={(e) => setMonthlyUsd(e.target.value)}
                required
                className="mt-1 w-full rounded-xl border border-brand-border bg-brand-surface-low px-3 py-2 text-sm font-semibold text-brand-ink tabular-nums"
              />
            </label>

            <label className="block text-xs font-semibold text-brand-ink-soft">
              Reset window
              <select
                value={budgetDuration}
                onChange={(e) => setBudgetDuration(e.target.value as BudgetDuration)}
                className="mt-1 w-full rounded-xl border border-brand-border bg-brand-surface-low px-3 py-2 text-sm font-medium text-brand-ink"
              >
                {BUDGET_DURATIONS.map((d) => (
                  <option key={d} value={d}>
                    {d === '1d' ? 'Daily (1d)' : d === '7d' ? 'Weekly (7d)' : 'Monthly (30d)'}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <label className="block text-xs font-semibold text-brand-ink-soft">
              Soft alert threshold ({alertPercent}%)
              <div className="mt-1.5 flex items-center gap-3">
                <input
                  type="range"
                  min={10}
                  max={95}
                  step={5}
                  value={alertPercent}
                  onChange={(e) => setAlertPercent(Number(e.target.value))}
                  className="flex-1 accent-brand-purple"
                />
                <span className="w-12 text-right text-sm font-bold text-brand-purple tabular-nums">
                  {alertPercent}%
                </span>
              </div>
            </label>

            <label className="block text-xs font-semibold text-brand-ink-soft">
              On budget exhaustion
              <select
                value={onExhaustion}
                onChange={(e) => setOnExhaustion(e.target.value as ExhaustionMode)}
                className="mt-1 w-full rounded-xl border border-brand-border bg-brand-surface-low px-3 py-2 text-sm font-medium text-brand-ink"
              >
                {EXHAUSTION_MODES.map((m) => (
                  <option key={m} value={m}>
                    {EXHAUSTION_LABELS[m].label} — {EXHAUSTION_LABELS[m].desc}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs font-semibold text-brand-ink-soft">
              Governance note (audit &amp; PR)
              <input
                type="text"
                maxLength={300}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Q4 pilot increase approved by FinOps"
                className="mt-1 w-full rounded-xl border border-brand-border bg-brand-surface-low px-3 py-2 text-sm text-brand-ink placeholder:text-brand-muted"
              />
            </label>
          </div>

          {/* Hybrid Enforcement Toggles */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-t border-brand-border pt-4">
            <div className="flex flex-wrap items-center gap-5 text-xs text-brand-ink">
              <label className="inline-flex cursor-pointer items-center gap-2 font-semibold">
                <input
                  type="checkbox"
                  checked={enforceNow}
                  onChange={(e) => setEnforceNow(e.target.checked)}
                  className="h-4 w-4 accent-brand-purple"
                />
                Enforce immediately on model gateway
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 font-semibold">
                <input
                  type="checkbox"
                  checked={syncGitOps}
                  onChange={(e) => setSyncGitOps(e.target.checked)}
                  className="h-4 w-4 accent-brand-purple"
                />
                Open audited GitOps PR in fleet repo
              </label>
            </div>

            <button
              type="submit"
              disabled={submitting || (!enforceNow && !syncGitOps)}
              className="touch-target inline-flex items-center gap-1.5 rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-white shadow-brand-sm hover:bg-brand-purple-mid disabled:opacity-50"
            >
              <span className="material-symbol text-base" aria-hidden>
                shield
              </span>
              {submitting ? 'Applying guardrail…' : 'Apply guardrail'}
            </button>
          </div>

          {policyError ? (
            <div
              role="alert"
              className="rounded-xl border border-[var(--color-status-down-fg)]/40 bg-[var(--color-status-down-bg)]/50 p-3 text-sm text-[var(--color-status-down-fg)]"
            >
              {policyError}
            </div>
          ) : null}

          {policyResult ? (
            <div
              role="status"
              className="space-y-1.5 rounded-xl border border-[var(--color-status-healthy)]/30 bg-[var(--color-status-healthy-bg)]/55 p-3.5 text-sm text-[var(--color-status-healthy)]"
            >
              <p className="font-bold">
                Guardrail applied for{' '}
                {policyResult.target.principalId
                  ? `${policyResult.target.targetKind} ${policyResult.target.principalId} (${policyResult.target.slug})`
                  : `${policyResult.target.targetKind} ${policyResult.target.slug}`}
                : {formatUsd(policyResult.policy.monthlyUsd)} / {policyResult.policy.budgetDuration}{' '}
                ({policyResult.policy.onExhaustion})
              </p>
              <p className="text-xs">
                <strong>Gateway enforcement:</strong>{' '}
                {policyResult.enforcement.applied
                  ? `Active immediately on ${policyResult.enforcement.entity} via ${policyResult.enforcement.method}`
                  : 'Deferred (GitOps PR only)'}
              </p>
              <p className="text-xs">
                <strong>GitOps sync:</strong>{' '}
                {policyResult.gitops.status === 'pr_opened' ? (
                  <>
                    Opened{' '}
                    {policyResult.gitops.prUrl ? (
                      <a
                        href={policyResult.gitops.prUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="font-semibold underline"
                      >
                        PR #{policyResult.gitops.prNumber ?? 'open'}
                      </a>
                    ) : (
                      `PR #${policyResult.gitops.prNumber ?? ''}`
                    )}{' '}
                    updating <code>{policyResult.gitops.path}</code>
                  </>
                ) : (
                  (policyResult.gitops.reason ?? policyResult.gitops.status)
                )}
              </p>
            </div>
          ) : null}
        </form>
      ) : (
        <p
          role="status"
          className="rounded-xl border border-brand-border bg-brand-surface-low p-3.5 text-sm text-brand-ink-soft"
        >
          Hub administrators can create and adjust live spoke, hub, agent, job, and end-user
          guardrails here. Your current role has read-only visibility.
        </p>
      )}

      {/* Configured Guardrails Inventory */}
      <div className="overflow-x-auto rounded-2xl border border-brand-border bg-white shadow-brand-sm">
        <table className="w-full text-left text-sm">
          <caption className="border-b border-brand-border bg-brand-surface-low px-4 py-3 text-left font-bold text-brand-purple">
            Active budget guardrails ({items.length})
          </caption>
          <thead className="bg-brand-surface-low/60 text-xs uppercase tracking-wide text-brand-ink-soft">
            <tr>
              <th scope="col" className="px-4 py-3">
                Scope
              </th>
              <th scope="col" className="px-4 py-3">
                Workspace
              </th>
              <th scope="col" className="px-4 py-3">
                Principal
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Limit
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Soft Alert
              </th>
              <th scope="col" className="px-4 py-3">
                Exhaustion
              </th>
              {isAdmin ? (
                <th scope="col" className="px-4 py-3 text-right">
                  Action
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr className="border-t border-brand-border">
                <td colSpan={7} className="px-4 py-6 text-center text-sm text-brand-ink-soft">
                  No budget policies configured yet.
                </td>
              </tr>
            ) : (
              items.map((item) => (
                <tr
                  key={item.id}
                  className="border-t border-brand-border hover:bg-brand-surface-low/40"
                >
                  <td className="px-4 py-3">
                    <span className="rounded-full border border-brand-border bg-brand-surface-low px-2.5 py-0.5 text-xs font-semibold capitalize text-brand-purple">
                      {item.targetKind}
                    </span>
                  </td>
                  <th scope="row" className="px-4 py-3 font-semibold text-brand-ink">
                    {item.slug}
                  </th>
                  <td className="px-4 py-3 text-brand-ink-soft">
                    {item.principalId ?? 'All workspace traffic'}
                  </td>
                  <td className="px-4 py-3 text-right font-semibold tabular-nums text-brand-purple">
                    {formatUsd(item.limitUsd)} / {item.budgetDuration}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-brand-ink-soft">
                    {item.alertPercent}%
                  </td>
                  <td className="px-4 py-3 text-xs font-semibold text-brand-ink">
                    {EXHAUSTION_LABELS[item.onExhaustion]?.label ?? item.onExhaustion}
                  </td>
                  {isAdmin ? (
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => loadItemIntoForm(item)}
                        className="rounded-full border border-brand-border bg-white px-3 py-1 text-xs font-semibold text-brand-purple hover:border-brand-purple hover:bg-brand-purple hover:text-white"
                      >
                        Edit
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* GitOps Drift & Fleet Reconciler Card (Hub Admin only) */}
      {isAdmin ? (
        <div className="rounded-2xl border border-brand-border bg-white p-5 shadow-brand-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-brand-purple">
                GitOps policy sync &amp; drift status
              </h3>
              <p className="text-xs text-brand-ink-soft">
                Compares fleet repository <code>budgets:</code> policy against live LiteLLM teams
                and virtual keys.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {reconcileOutcome ? (
                <StateBadge
                  label={`Sync mode: ${reconcileOutcome.syncMode}`}
                  tone={reconcileOutcome.syncMode === 'off' ? 'unknown' : 'healthy'}
                />
              ) : null}
              <button
                type="button"
                onClick={handleReconcile}
                disabled={reconciling || reconcileOutcome?.syncMode === 'off'}
                className="touch-target inline-flex items-center gap-1.5 rounded-full border border-brand-purple bg-white px-4 py-1.5 text-xs font-semibold text-brand-purple hover:bg-brand-purple hover:text-white disabled:opacity-50"
              >
                <span className="material-symbol text-sm" aria-hidden>
                  sync
                </span>
                {reconciling ? 'Reconciling…' : 'Reconcile fleet budgets'}
              </button>
            </div>
          </div>

          {planNotice && !reconcileOutcome ? (
            <p className="mt-3 text-xs text-brand-ink-soft">{planNotice}</p>
          ) : null}
          {reconcileError ? (
            <p
              role="alert"
              className="mt-3 text-xs font-semibold text-[var(--color-status-down-fg)]"
            >
              {reconcileError}
            </p>
          ) : null}

          {reconcileOutcome ? (
            <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-brand-ink-soft">
              <span>
                Checked: <strong className="text-brand-ink">{reconcileOutcome.checked}</strong>
              </span>
              <span>
                Pending drift:{' '}
                <strong className="text-brand-ink">{reconcileOutcome.changed}</strong>
              </span>
              <span>
                Errors: <strong className="text-brand-ink">{reconcileOutcome.failed}</strong>
              </span>
              {reconcileOutcome.skipped.length > 0 ? (
                <span>
                  Unbudgeted spokes:{' '}
                  <strong className="text-brand-ink">
                    {reconcileOutcome.skipped.map((s) => s.slug).join(', ')}
                  </strong>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
