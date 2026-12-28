import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(async () => ({ user: { email: 'spoke@example.test', roles: ['viewer'] } })),
  getGithubGovernance: vi.fn(async () => ({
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
      repo: 'example-org/example-platform',
      path: '.github/maintainer-policy.yml',
      tiers: { green: 'auto_when_green', yellow: 'maintainer_four_locks', red: 'owner_only' },
      lanes: {
        maintenanceSpoke: 'delegated',
        hubAdminBot: 'disabled',
        codingAgents: 'draft_only',
      },
      mergePacingMinutes: 6,
      ownerOnlyMerges: [],
      locked: { redTier: true, codingAgents: true, ownerOnlyPaths: true },
    },
  })),
}));

vi.mock('@/app/api/admin/_guard', () => ({
  requireRole: mocks.requireRole,
  controlApiFailure: (e: unknown) =>
    new Response(JSON.stringify({ error: String(e) }), { status: 502 }),
}));
vi.mock('@/lib/control-api', () => ({
  controlApi: () => ({ getGithubGovernance: mocks.getGithubGovernance }),
}));

import { POST as spokePropose } from '../propose-pr/route';
import { GET } from '../route';

const savedFlag = process.env.FEATURE_GITHUB_GOVERNANCE;
const savedMode = process.env.PULSE_MODE;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.FEATURE_GITHUB_GOVERNANCE;
  process.env.PULSE_MODE = 'spoke';
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env.FEATURE_GITHUB_GOVERNANCE;
  else process.env.FEATURE_GITHUB_GOVERNANCE = savedFlag;
  if (savedMode === undefined) delete process.env.PULSE_MODE;
  else process.env.PULSE_MODE = savedMode;
});

describe('Spoke /api/github/governance (#2325)', () => {
  it('404s by default on spokes when FEATURE_GITHUB_GOVERNANCE is unset/false', async () => {
    const res = await GET(new Request('https://spoke.example.test/api/github/governance'));
    expect(res.status).toBe(404);
    expect((await spokePropose()).status).toBe(404);
  });

  it('serves read-only dashboard with canMutatePolicy=false when opted in, and refuses policy mutations (403)', async () => {
    process.env.FEATURE_GITHUB_GOVERNANCE = 'true';
    const res = await GET(new Request('https://spoke.example.test/api/github/governance'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.canMutatePolicy).toBe(false);

    const mutateRes = await spokePropose();
    expect(mutateRes.status).toBe(403);
  });
});
