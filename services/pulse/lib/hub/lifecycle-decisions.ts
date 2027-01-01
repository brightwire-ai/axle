import { hubClient } from './control-api';

export interface LifecycleDecision {
  id: string;
  hubSlug: string;
  spokeSlug: string;
  spokeId: string;
  direction: 'commission' | 'decommission';
  source: 'fleet' | 'api';
  requester: string;
  reason: string;
  planRevision: number;
  planHash: string;
  expectedCosts: Record<string, unknown>;
  affectedResources: unknown[];
  checks: Record<string, string>;
  evidence: { review?: string; pullRequest?: string; execution?: string };
  status: string;
  decisionActor: string;
  decisionAt: string | null;
  decisionReason: string;
  decisionPlanHash: string;
}

export interface RetiredSpoke {
  slug: string;
  status: string;
  updatedAt?: string | null;
  decisionIds?: string[];
}

export interface LifecycleDecisionsModel {
  decisions: LifecycleDecision[];
  retired: RetiredSpoke[];
  notice?: string;
}

export async function loadLifecycleDecisions(opts: {
  humanToken?: string | null;
  history?: boolean;
}): Promise<LifecycleDecisionsModel> {
  const path = opts.history
    ? '/api/hub/spoke-lifecycle/decisions?history=1'
    : '/api/hub/spoke-lifecycle/decisions';
  const read = await hubClient({ humanToken: opts.humanToken }).read<{
    decisions?: LifecycleDecision[];
    retired?: RetiredSpoke[];
  }>(path);
  if (!read.ok) return { decisions: [], retired: [], notice: read.notice };
  return {
    decisions: Array.isArray(read.data.decisions) ? read.data.decisions : [],
    retired: Array.isArray(read.data.retired) ? read.data.retired : [],
  };
}

export function decisionsByStatus(decisions: LifecycleDecision[]) {
  const groups = {
    pending: [] as LifecycleDecision[],
    approved: [] as LifecycleDecision[],
    executing: [] as LifecycleDecision[],
    blocked: [] as LifecycleDecision[],
    verified: [] as LifecycleDecision[],
    other: [] as LifecycleDecision[],
  };
  for (const row of decisions) {
    if (row.status === 'pending' || row.status === 'changes-requested') groups.pending.push(row);
    else if (row.status === 'approved') groups.approved.push(row);
    else if (row.status === 'executing') groups.executing.push(row);
    else if (row.status === 'blocked') groups.blocked.push(row);
    else if (row.status === 'verified') groups.verified.push(row);
    else groups.other.push(row);
  }
  return groups;
}
