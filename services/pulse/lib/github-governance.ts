/**
 * Shared client-safe types and policy presets for the Pulse GitHub Governance page (#2325).
 * Server/token modules are never imported here so client components stay clean.
 */

export type GithubGreenMode = 'auto_when_green' | 'owner_only';
export type GithubYellowMode = 'maintainer_four_locks' | 'owner_only';
export type GithubRedMode = 'owner_only';
export type GithubSpokeLaneMode = 'delegated' | 'triage_only' | 'disabled';
export type GithubHubBotLaneMode = 'disabled' | 'green_only' | 'green_yellow';
export type GithubGovernancePresetId = 'strict' | 'standard';

export const GITHUB_GREEN_MODES: readonly GithubGreenMode[] = ['auto_when_green', 'owner_only'];
export const GITHUB_YELLOW_MODES: readonly GithubYellowMode[] = [
  'maintainer_four_locks',
  'owner_only',
];
export const GITHUB_SPOKE_LANES: readonly GithubSpokeLaneMode[] = [
  'delegated',
  'triage_only',
  'disabled',
];
export const GITHUB_HUB_BOT_LANES: readonly GithubHubBotLaneMode[] = [
  'disabled',
  'green_only',
  'green_yellow',
];
export const GITHUB_PRESET_IDS: readonly GithubGovernancePresetId[] = ['strict', 'standard'];

export interface GithubGovernancePreset {
  id: GithubGovernancePresetId;
  label: string;
  description: string;
  tiers: { green: GithubGreenMode; yellow: GithubYellowMode; red: GithubRedMode };
  lanes: {
    maintenanceSpoke: GithubSpokeLaneMode;
    hubAdminBot: GithubHubBotLaneMode;
    codingAgents: 'draft_only';
  };
  mergePacingMinutes: number;
}

export interface GithubRecentMerge {
  repo: string;
  number: number;
  title: string;
  url: string | null;
  author: string | null;
  sourceLabel: string;
  mergedAt: string | null;
}

export interface GithubRepoMetrics {
  repo: string;
  openIssues: { total: number; byLabel: Record<string, number> };
  openPulls: { total: number; byLabel: Record<string, number> };
  ciHealth: {
    defaultBranch: string;
    failingCheckPrs: number;
    stalledAgentClaims: number;
    blockedOnOwnerReview: number;
  };
  velocity: {
    prsMerged24h: number;
    prsMerged7d: number;
    prsMergedPerDay: number;
    medianTimeToMergeHours: number | null;
    issuesOpened7d: number;
    issuesClosed7d: number;
    mergeQueueThroughput7d: number;
  };
  recentMerges: GithubRecentMerge[];
}

export interface GithubGovernancePolicy {
  repo: string;
  path: string;
  tiers: { green: GithubGreenMode; yellow: GithubYellowMode; red: GithubRedMode };
  lanes: {
    maintenanceSpoke: GithubSpokeLaneMode;
    hubAdminBot: GithubHubBotLaneMode;
    codingAgents: 'draft_only';
  };
  mergePacingMinutes: number;
  ownerOnlyMerges: string[];
  locked: {
    redTier: boolean;
    codingAgents: boolean;
    ownerOnlyPaths: boolean;
  };
}

export interface GithubGovernanceDashboard {
  enabled: boolean;
  trackedRepos: string[];
  canMutatePolicy: boolean;
  repos: GithubRepoMetrics[];
  rollup: {
    repoCount: number;
    openIssues: { total: number; byLabel: Record<string, number> };
    openPulls: { total: number; byLabel: Record<string, number> };
    ciHealth: {
      failingCheckPrs: number;
      stalledAgentClaims: number;
      blockedOnOwnerReview: number;
    };
    velocity: {
      prsMerged24h: number;
      prsMerged7d: number;
      prsMergedPerDay: number;
      medianTimeToMergeHours: number | null;
      issuesOpened7d: number;
      issuesClosed7d: number;
      mergeQueueThroughput7d: number;
    };
    recentMerges: GithubRecentMerge[];
  };
  policy: GithubGovernancePolicy | null;
  presets?: GithubGovernancePreset[];
  unavailable?: Record<string, string>;
}

export interface ProposeGithubGovernanceInput {
  preset?: GithubGovernancePresetId;
  tiers?: { green?: GithubGreenMode; yellow?: GithubYellowMode };
  lanes?: { maintenanceSpoke?: GithubSpokeLaneMode; hubAdminBot?: GithubHubBotLaneMode };
  mergePacingMinutes?: number;
  reason?: string;
}

export interface ProposeGithubGovernanceResult {
  pr: {
    number: number;
    url: string;
    branch: string;
    draft: boolean;
    reused: boolean;
  };
  before: {
    tiers: GithubGovernancePolicy['tiers'];
    lanes: GithubGovernancePolicy['lanes'];
    mergePacingMinutes: number;
  };
  pending: {
    tiers: GithubGovernancePolicy['tiers'];
    lanes: GithubGovernancePolicy['lanes'];
    mergePacingMinutes: number;
  };
}
