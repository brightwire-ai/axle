import { describe, expect, it } from 'vitest';
import { isFeatureEnabled, isGatedPath } from '../../modules';
import { loadHubGithubGovernance, proposeGithubGovernancePr } from '../github-governance';
import { json } from './fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-owner.sig';

describe('Pulse GitHub governance gating and Hub BFF (#2325)', () => {
  it('defaults off on spokes unless FEATURE_GITHUB_GOVERNANCE=true', () => {
    expect(isFeatureEnabled('githubGovernance', {})).toBe(false);
    expect(isFeatureEnabled('githubGovernance', { FEATURE_GITHUB_GOVERNANCE: 'false' })).toBe(
      false,
    );
    expect(isFeatureEnabled('githubGovernance', { FEATURE_GITHUB_GOVERNANCE: 'true' })).toBe(true);
    expect(isGatedPath('/github', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/api/github/governance', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/github', { PULSE_MODE: 'spoke', FEATURE_GITHUB_GOVERNANCE: 'true' })).toBe(
      false,
    );
    expect(isGatedPath('/admin/github', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/admin/github', { PULSE_MODE: 'hub' })).toBe(false);
  });

  it('loads GET /api/hub/github/governance with human token and refuses writes without human token', async () => {
    const calls: { url: string; auth: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: String((init?.headers as Record<string, string> | undefined)?.authorization || ''),
      });
      return json({
        enabled: true,
        trackedRepos: ['example-org/example-platform'],
        canMutatePolicy: true,
        repos: [],
        rollup: {
          repoCount: 0,
          openIssues: { total: 0, byLabel: {} },
          openPulls: { total: 0, byLabel: {} },
          ciHealth: { failingCheckPrs: 0, stalledAgentClaims: 0, blockedOnOwnerReview: 0 },
          velocity: {
            prsMerged24h: 0,
            prsMerged7d: 0,
            prsMergedPerDay: 0,
            medianTimeToMergeHours: null,
            issuesOpened7d: 0,
            issuesClosed7d: 0,
            mergeQueueThroughput7d: 0,
          },
          recentMerges: [],
        },
        policy: {
          path: '.github/maintainer-policy.yml',
          repo: 'example-org/example-platform',
          tiers: { green: 'auto_when_green', yellow: 'maintainer_four_locks', red: 'owner_only' },
          lanes: {
            maintenanceSpoke: 'delegated',
            hubAdminBot: 'disabled',
            codingAgents: 'draft_only',
          },
          mergePacingMinutes: 6,
          ownerOnlyMerges: ['a change to a maintainer policy file'],
          locked: { redTier: true, codingAgents: true, ownerOnlyPaths: true },
        },
      });
    }) as unknown as typeof fetch;

    const loaded = await loadHubGithubGovernance({
      baseUrl: 'https://control.example.test',
      humanToken: HUMAN,
      fetchImpl,
    });
    expect(loaded.ok).toBe(true);
    expect(calls[0]?.url).toBe('https://control.example.test/api/hub/github/governance');
    expect(calls[0]?.auth).toBe(`Bearer ${HUMAN}`);

    const noTokenWrite = await proposeGithubGovernancePr(
      { baseUrl: 'https://control.example.test', humanToken: null },
      { preset: 'strict' },
    );
    expect(noTokenWrite.ok).toBe(false);
    if (!noTokenWrite.ok) expect(noTokenWrite.status).toBe(401);
  });
});
