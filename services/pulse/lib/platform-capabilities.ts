/**
 * Shared client-safe types, validators, and diff helpers for the HubPulse
 * Platform capabilities & opt-ins card (/admin/github, #2506).
 * Server/token modules are never imported here so client components stay clean.
 */

export type AntigravityTransport = 'webhook' | 'queue';

export const ANTIGRAVITY_TRANSPORTS: readonly AntigravityTransport[] = ['webhook', 'queue'];

export const CAPABILITY_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const CAPABILITY_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const CAPABILITY_RUNNER_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const CAPABILITY_K8S_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const DEFAULT_PUBLISH_RUNNER_LABEL = 'axle-publish-runner';
export const DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE = 'arc-systems';
export const DEFAULT_PUBLISH_RUNNER_NAMESPACE = 'arc-runners';

export interface PlatformCapabilitiesState {
  partnerTelemetry: {
    enabled: boolean;
  };
  reviewAllSources: {
    enabled: boolean;
    requireIndependentVerification: boolean;
  };
  githubPlatformExtensions: {
    enabled: boolean;
    subIssuesLinkEnabled: boolean;
  };
  antigravityDispatch: {
    enabled: boolean;
    allowedRepos: string[];
    transport: AntigravityTransport;
    webhookConfigured: boolean;
  };
  agentProfiles: {
    enabled: boolean;
    gitPushEnabled: boolean;
    allowedRepos: string[];
    clientCount: number;
  };
  spokeHandoffs: {
    enabled: boolean;
    routeCount: number;
  };
  githubGovernance: {
    enabled: boolean;
    trackedRepos: string[];
    policyRepo: string;
    policyPath: string;
    ownerEmails: string[];
    stalledHours: number;
  };
  publishRunner?: {
    enabled: boolean;
    runnerLabel: string;
    systemNamespace: string;
    runnerNamespace?: string;
    cloudProvider?: string;
  };
}

export interface PlatformCapabilitiesResponse {
  fleetConfigured: boolean;
  fleetRepo: string;
  valuesPath: string;
  capabilities: PlatformCapabilitiesState;
}

export interface CapabilitiesProposalPatch {
  partnerTelemetry?: { enabled?: boolean };
  reviewAllSources?: { enabled?: boolean };
  githubPlatformExtensions?: { enabled?: boolean; subIssuesLinkEnabled?: boolean };
  antigravityDispatch?: {
    enabled?: boolean;
    allowedRepos?: string[];
    transport?: AntigravityTransport;
  };
  agentProfiles?: { enabled?: boolean };
  spokeHandoffs?: { enabled?: boolean };
  githubGovernance?: {
    enabled?: boolean;
    trackedRepos?: string[];
    policyRepo?: string;
    ownerEmails?: string[];
  };
  publishRunner?: {
    enabled?: boolean;
    runnerLabel?: string;
    systemNamespace?: string;
    runnerNamespace?: string;
  };
}

export interface ProposePlatformCapabilitiesInput {
  capabilities: CapabilitiesProposalPatch;
  reason?: string;
}

export interface ProposePlatformCapabilitiesResult {
  pr: {
    number: number;
    url: string;
    branch: string;
    draft: boolean;
    reused: boolean;
  };
  repo: string;
  path: string;
  changes: string[];
  before: Record<string, unknown>;
  pending: Record<string, unknown>;
}

export interface CapabilityDraft {
  partnerTelemetryEnabled: boolean;
  reviewAllSourcesEnabled: boolean;
  githubPlatformExtensionsEnabled: boolean;
  subIssuesLinkEnabled: boolean;
  antigravityDispatchEnabled: boolean;
  antigravityAllowedReposText: string;
  antigravityTransport: AntigravityTransport;
  agentProfilesEnabled: boolean;
  spokeHandoffsEnabled: boolean;
  githubGovernanceEnabled: boolean;
  governanceTrackedReposText: string;
  governancePolicyRepo: string;
  governanceOwnerEmailsText: string;
  publishRunnerEnabled: boolean;
  publishRunnerLabel: string;
  publishRunnerSystemNamespace: string;
}

export function parseCsvItems(raw: string, { lowercase = false } = {}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(raw || '').split(/[,\n]+/)) {
    const clean = lowercase ? part.trim().toLowerCase() : part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function listEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function draftFromCapabilities(caps: PlatformCapabilitiesState): CapabilityDraft {
  return {
    partnerTelemetryEnabled: caps.partnerTelemetry.enabled,
    reviewAllSourcesEnabled: caps.reviewAllSources.enabled,
    githubPlatformExtensionsEnabled: caps.githubPlatformExtensions.enabled,
    subIssuesLinkEnabled:
      caps.githubPlatformExtensions.enabled && caps.githubPlatformExtensions.subIssuesLinkEnabled,
    antigravityDispatchEnabled: caps.antigravityDispatch.enabled,
    antigravityAllowedReposText: caps.antigravityDispatch.allowedRepos.join(', '),
    antigravityTransport: caps.antigravityDispatch.transport,
    agentProfilesEnabled: caps.agentProfiles.enabled,
    spokeHandoffsEnabled: caps.spokeHandoffs.enabled,
    githubGovernanceEnabled: caps.githubGovernance.enabled,
    governanceTrackedReposText: caps.githubGovernance.trackedRepos.join(', '),
    governancePolicyRepo: caps.githubGovernance.policyRepo,
    governanceOwnerEmailsText: caps.githubGovernance.ownerEmails.join(', '),
    publishRunnerEnabled: caps.publishRunner?.enabled ?? false,
    publishRunnerLabel: caps.publishRunner?.runnerLabel || DEFAULT_PUBLISH_RUNNER_LABEL,
    publishRunnerSystemNamespace:
      caps.publishRunner?.systemNamespace || DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE,
  };
}

/**
 * Compute only changed capability sections between live running state and the user's draft,
 * returning inline validation errors when inputs are malformed or incomplete.
 */
export function buildCapabilitiesProposal(
  live: PlatformCapabilitiesState,
  draft: CapabilityDraft,
): { patch: CapabilitiesProposalPatch; errors: string[]; hasChanges: boolean } {
  const patch: CapabilitiesProposalPatch = {};
  const errors: string[] = [];

  if (draft.partnerTelemetryEnabled !== live.partnerTelemetry.enabled) {
    patch.partnerTelemetry = { enabled: draft.partnerTelemetryEnabled };
  }

  if (draft.reviewAllSourcesEnabled !== live.reviewAllSources.enabled) {
    patch.reviewAllSources = { enabled: draft.reviewAllSourcesEnabled };
  }

  const nextSubIssues = draft.githubPlatformExtensionsEnabled && draft.subIssuesLinkEnabled;
  if (
    draft.githubPlatformExtensionsEnabled !== live.githubPlatformExtensions.enabled ||
    nextSubIssues !== live.githubPlatformExtensions.subIssuesLinkEnabled
  ) {
    patch.githubPlatformExtensions = {
      enabled: draft.githubPlatformExtensionsEnabled,
      subIssuesLinkEnabled: nextSubIssues,
    };
  }

  const agRepos = parseCsvItems(draft.antigravityAllowedReposText);
  const agDirty =
    draft.antigravityDispatchEnabled !== live.antigravityDispatch.enabled ||
    !listEqual(agRepos, live.antigravityDispatch.allowedRepos) ||
    draft.antigravityTransport !== live.antigravityDispatch.transport;
  if (agDirty) {
    for (const repo of agRepos) {
      if (!CAPABILITY_REPO_RE.test(repo)) {
        errors.push(`Antigravity allowed repo "${repo}" must match owner/repo.`);
      }
    }
    if (draft.antigravityDispatchEnabled && agRepos.length === 0) {
      errors.push('Antigravity spoke bridge requires at least one allowed owner/repo.');
    }
    patch.antigravityDispatch = {
      enabled: draft.antigravityDispatchEnabled,
      allowedRepos: agRepos,
      transport: draft.antigravityTransport,
    };
  }

  if (draft.agentProfilesEnabled !== live.agentProfiles.enabled) {
    patch.agentProfiles = { enabled: draft.agentProfilesEnabled };
  }

  if (draft.spokeHandoffsEnabled !== live.spokeHandoffs.enabled) {
    patch.spokeHandoffs = { enabled: draft.spokeHandoffsEnabled };
  }

  const govTracked = parseCsvItems(draft.governanceTrackedReposText);
  const govPolicyRepo = draft.governancePolicyRepo.trim();
  const govOwners = parseCsvItems(draft.governanceOwnerEmailsText, { lowercase: true });
  const govDirty =
    draft.githubGovernanceEnabled !== live.githubGovernance.enabled ||
    !listEqual(govTracked, live.githubGovernance.trackedRepos) ||
    govPolicyRepo !== live.githubGovernance.policyRepo ||
    !listEqual(govOwners, live.githubGovernance.ownerEmails);
  if (govDirty) {
    for (const repo of govTracked) {
      if (!CAPABILITY_REPO_RE.test(repo)) {
        errors.push(`GitHub governance tracked repo "${repo}" must match owner/repo.`);
      }
    }
    if (govPolicyRepo && !CAPABILITY_REPO_RE.test(govPolicyRepo)) {
      errors.push(`GitHub governance policy repo "${govPolicyRepo}" must match owner/repo.`);
    }
    for (const email of govOwners) {
      if (!CAPABILITY_EMAIL_RE.test(email)) {
        errors.push(`GitHub governance owner email "${email}" is invalid.`);
      }
    }
    if (draft.githubGovernanceEnabled && govTracked.length === 0) {
      errors.push('GitHub governance requires at least one tracked owner/repo.');
    }
    if (draft.githubGovernanceEnabled && govOwners.length === 0) {
      errors.push('GitHub governance requires at least one owner email.');
    }
    patch.githubGovernance = {
      enabled: draft.githubGovernanceEnabled,
      trackedRepos: govTracked,
      policyRepo: govPolicyRepo,
      ownerEmails: govOwners,
    };
  }

  const livePr = live.publishRunner ?? {
    enabled: false,
    runnerLabel: '',
    systemNamespace: DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE,
  };
  const draftRunnerLabel = draft.publishRunnerLabel.trim();
  const draftSystemNs =
    draft.publishRunnerSystemNamespace.trim() || DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE;
  const prDirty =
    draft.publishRunnerEnabled !== livePr.enabled ||
    (draft.publishRunnerEnabled && draftRunnerLabel !== livePr.runnerLabel) ||
    draftSystemNs !== livePr.systemNamespace;
  if (prDirty) {
    if (draft.publishRunnerEnabled) {
      const label = draftRunnerLabel || DEFAULT_PUBLISH_RUNNER_LABEL;
      if (!CAPABILITY_RUNNER_LABEL_RE.test(label)) {
        errors.push(`Publish runner label "${label}" is invalid.`);
      }
      if (!CAPABILITY_K8S_NAME_RE.test(draftSystemNs)) {
        errors.push(`Publish runner system namespace "${draftSystemNs}" is invalid.`);
      }
      patch.publishRunner = {
        enabled: true,
        runnerLabel: label,
        systemNamespace: draftSystemNs,
      };
    } else {
      patch.publishRunner = {
        enabled: false,
        systemNamespace: draftSystemNs,
      };
    }
  }

  return {
    patch,
    errors,
    hasChanges: Object.keys(patch).length > 0,
  };
}
