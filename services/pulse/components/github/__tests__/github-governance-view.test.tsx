import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GithubGovernanceDashboard } from '@/lib/github-governance';
import { GithubGovernanceView } from '../github-governance-view';

const DASHBOARD: GithubGovernanceDashboard = {
  enabled: true,
  trackedRepos: ['example-org/example-platform'],
  canMutatePolicy: true,
  repos: [
    {
      repo: 'example-org/example-platform',
      openIssues: {
        total: 4,
        byLabel: { 'needs-triage': 1, accepted: 2, 'agent:running': 1, 'awaiting:maintainer': 0 },
      },
      openPulls: {
        total: 3,
        byLabel: { 'tier:green': 1, 'tier:yellow': 1, 'tier:red': 1 },
      },
      ciHealth: {
        defaultBranch: 'passing',
        failingCheckPrs: 0,
        stalledAgentClaims: 1,
        blockedOnOwnerReview: 1,
      },
      velocity: {
        prsMerged24h: 2,
        prsMerged7d: 7,
        prsMergedPerDay: 1,
        medianTimeToMergeHours: 3.5,
        issuesOpened7d: 5,
        issuesClosed7d: 4,
        mergeQueueThroughput7d: 7,
      },
      recentMerges: [
        {
          repo: 'example-org/example-platform',
          number: 101,
          title: 'fix: trim token prefix',
          url: 'https://github.com/example-org/example-platform/pull/101',
          author: 'factory-bot[bot]',
          sourceLabel: 'src:factory',
          mergedAt: '2026-12-18T10:00:00Z',
        },
      ],
    },
  ],
  rollup: {
    repoCount: 1,
    openIssues: {
      total: 4,
      byLabel: { 'needs-triage': 1, accepted: 2, 'agent:running': 1, 'awaiting:maintainer': 0 },
    },
    openPulls: {
      total: 3,
      byLabel: { 'tier:green': 1, 'tier:yellow': 1, 'tier:red': 1 },
    },
    ciHealth: { failingCheckPrs: 0, stalledAgentClaims: 1, blockedOnOwnerReview: 1 },
    velocity: {
      prsMerged24h: 2,
      prsMerged7d: 7,
      prsMergedPerDay: 1,
      medianTimeToMergeHours: 3.5,
      issuesOpened7d: 5,
      issuesClosed7d: 4,
      mergeQueueThroughput7d: 7,
    },
    recentMerges: [
      {
        repo: 'example-org/example-platform',
        number: 101,
        title: 'fix: trim token prefix',
        url: 'https://github.com/example-org/example-platform/pull/101',
        author: 'factory-bot[bot]',
        sourceLabel: 'src:factory',
        mergedAt: '2026-12-18T10:00:00Z',
      },
    ],
  },
  policy: {
    repo: 'example-org/example-platform',
    path: '.github/maintainer-policy.yml',
    tiers: { green: 'auto_when_green', yellow: 'maintainer_four_locks', red: 'owner_only' },
    lanes: { maintenanceSpoke: 'delegated', hubAdminBot: 'disabled', codingAgents: 'draft_only' },
    mergePacingMinutes: 6,
    ownerOnlyMerges: ['a change to a maintainer policy file'],
    locked: { redTier: true, codingAgents: true, ownerOnlyPaths: true },
  },
  presets: [
    {
      id: 'strict',
      label: 'Strict (Owner-only)',
      description: 'Owner merges all tiers.',
      tiers: { green: 'owner_only', yellow: 'owner_only', red: 'owner_only' },
      lanes: {
        maintenanceSpoke: 'triage_only',
        hubAdminBot: 'disabled',
        codingAgents: 'draft_only',
      },
      mergePacingMinutes: 6,
    },
  ],
};

describe('GithubGovernanceView (#2325)', () => {
  it('renders repo status, velocity metrics, recent bot merges, and owner-gated controls', () => {
    const html = renderToStaticMarkup(<GithubGovernanceView dashboard={DASHBOARD} />);
    expect(html).toContain('example-org/example-platform');
    expect(html).toContain('7 merged');
    expect(html).toContain('median TTM: 3.5h');
    expect(html).toContain('src:factory');
    expect(html).toContain('Propose draft policy PR');
    expect(html).toContain('owner_only — Locked');
  });

  it('shows read-only notice and hides submit button when canMutatePolicy is false', () => {
    const html = renderToStaticMarkup(
      <GithubGovernanceView dashboard={{ ...DASHBOARD, canMutatePolicy: false }} />,
    );
    expect(html).toContain('Read-only view');
    expect(html).not.toContain('Propose draft policy PR');
  });

  it('shows disabled state cleanly when opt-in is off', () => {
    const html = renderToStaticMarkup(
      <GithubGovernanceView dashboard={{ ...DASHBOARD, enabled: false }} />,
    );
    expect(html).toContain('GitHub governance is disabled');
  });
});
