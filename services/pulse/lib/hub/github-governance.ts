import type {
  GithubGovernanceDashboard,
  ProposeGithubGovernanceInput,
  ProposeGithubGovernanceResult,
} from '@/lib/github-governance';
import {
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse GitHub Governance loader & owner-gated draft-PR helper (#2325).
 * Reads `GET /api/hub/github/governance` and proposes draft policy PRs via
 * `POST /api/hub/github/governance/propose-pr` as the signed-in owner (`human-only`).
 */
export async function loadHubGithubGovernance(
  opts: HubClientOptions & { repos?: string } = {},
): Promise<HubResult<GithubGovernanceDashboard>> {
  const client = hubClient(opts);
  const q = new URLSearchParams();
  if (opts.repos?.trim()) q.set('repos', opts.repos.trim());
  const qs = q.toString();
  const res = await client.read<GithubGovernanceDashboard>(
    `/api/hub/github/governance${qs ? `?${qs}` : ''}`,
  );
  if (!res.ok) return res;
  const raw = res.data;
  if (!raw || typeof raw.enabled !== 'boolean' || !raw.policy || !raw.rollup) {
    return { ok: false, status: 502, notice: 'GitHub governance response was malformed.' };
  }
  return { ok: true, data: raw };
}

export async function proposeGithubGovernancePr(
  opts: HubWriteOptions,
  input: ProposeGithubGovernanceInput,
): Promise<HubWriteResult<ProposeGithubGovernanceResult>> {
  const payload: Record<string, unknown> = {};
  if (input.preset) payload.preset = input.preset;
  if (input.tiers) payload.tiers = input.tiers;
  if (input.lanes) payload.lanes = input.lanes;
  if (input.mergePacingMinutes !== undefined) {
    payload.mergePacingMinutes = input.mergePacingMinutes;
  }
  if (typeof input.reason === 'string' && input.reason.trim()) {
    payload.reason = input.reason.trim();
  }
  return hubWrite<ProposeGithubGovernanceResult>(
    opts,
    '/api/hub/github/governance/propose-pr',
    payload,
  );
}
