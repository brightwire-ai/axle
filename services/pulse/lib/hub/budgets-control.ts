import {
  HUMAN_REQUIRED,
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * HubPulse server-side client for the hybrid budget control plane:
 *   GET  /api/llm-proxy/budgets           dry-run drift plan (fleet GitOps policy vs LiteLLM live teams/keys)
 *   POST /api/llm-proxy/budgets/policy    immediate LiteLLM enforcement + optional audited GitOps PR
 *   POST /api/llm-proxy/budgets/reconcile apply fleet GitOps budgets onto LiteLLM
 *
 * All three routes are hub-realm hub-admin human-only. Viewers never call them.
 */

export const BUDGET_TARGET_KINDS = ['spoke', 'hub', 'agent', 'job', 'user'] as const;
export type BudgetTargetKind = (typeof BUDGET_TARGET_KINDS)[number];

export const BUDGET_DURATIONS = ['1d', '7d', '30d'] as const;
export type BudgetDuration = (typeof BUDGET_DURATIONS)[number];

export const EXHAUSTION_MODES = ['block', 'warn-only', 'throttle'] as const;
export type ExhaustionMode = (typeof EXHAUSTION_MODES)[number];

export interface BudgetPlanTeam {
  teamId: string;
  alias: string;
  slug: string;
  kind?: 'spoke' | 'hub';
  action: 'create' | 'update' | 'none' | 'error';
  changes?: Record<string, { from: unknown; to: unknown }>;
  budgetUsd?: number | null;
  hardStop?: boolean;
  maxBudget?: number | null;
  softBudget?: number | null;
  alertPercent?: number;
  spend?: number | null;
  budgetResetAt?: string | null;
  error?: string;
}

export interface BudgetPlanKey {
  alias: string;
  teamId: string;
  kind?: string;
  action: 'update' | 'none' | 'conflict' | 'blocked';
  changes?: Record<string, { from: unknown; to: unknown }>;
  note?: string;
  error?: string;
}

export interface BudgetReconcileResult {
  dryRun: boolean;
  syncMode: 'off' | 'manual' | 'auto' | string;
  teams: BudgetPlanTeam[];
  keys: BudgetPlanKey[];
  skipped: { slug: string; reason: string }[];
  checked: number;
  changed: number;
  failed: number;
  at: string;
}

export interface BudgetPolicyInput {
  targetKind: BudgetTargetKind;
  slug: string;
  principalId?: string | null;
  monthlyUsd: number;
  budgetDuration?: BudgetDuration;
  alertPercent?: number;
  hardStop?: boolean;
  onExhaustion?: ExhaustionMode;
  enforceNow?: boolean;
  syncGitOps?: boolean;
  reason?: string | null;
}

export interface BudgetPolicyResult {
  ok: true;
  target: {
    targetKind: BudgetTargetKind;
    slug: string;
    principalId: string | null;
  };
  policy: {
    monthlyUsd: number;
    budgetDuration: BudgetDuration;
    alertPercent: number;
    hardStop: boolean;
    onExhaustion: ExhaustionMode;
  };
  enforcement: {
    applied: boolean;
    method: string | null;
    entity: string;
    maxBudget: number | null;
    softBudget: number | null;
    budgetDuration: string;
  };
  gitops: {
    status: 'pr_opened' | 'skipped' | 'failed';
    path: string | null;
    prUrl?: string | null;
    prNumber?: number | null;
    branch?: string | null;
    reused?: boolean;
    reason?: string;
  };
  at: string;
}

export async function loadBudgetPlan(
  opts: HubClientOptions,
): Promise<HubResult<BudgetReconcileResult>> {
  if (!opts.humanToken) {
    return { ok: false, status: 403, notice: HUMAN_REQUIRED };
  }
  return hubClient({ ...opts, timeoutMs: opts.timeoutMs ?? 25_000 }).read<BudgetReconcileResult>(
    '/api/llm-proxy/budgets',
    { scope: 'budgets' },
  );
}

export async function applyBudgetPolicy(
  opts: HubWriteOptions,
  body: BudgetPolicyInput,
): Promise<HubWriteResult<BudgetPolicyResult>> {
  return hubWrite<BudgetPolicyResult>(
    { ...opts, method: 'POST', timeoutMs: opts.timeoutMs ?? 25_000 },
    '/api/llm-proxy/budgets/policy',
    body as unknown as Record<string, unknown>,
  );
}

export async function reconcileBudgets(
  opts: HubWriteOptions,
  body: { dryRun?: boolean; slugs?: string[] } = {},
): Promise<HubWriteResult<BudgetReconcileResult>> {
  return hubWrite<BudgetReconcileResult>(
    { ...opts, method: 'POST', timeoutMs: opts.timeoutMs ?? 30_000 },
    '/api/llm-proxy/budgets/reconcile',
    body as unknown as Record<string, unknown>,
  );
}
