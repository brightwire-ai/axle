// Chart shape for a hub content-repo runner policy (HP-D1, HP-D2, HP-D8).
// charts/axle-hub/values.yaml runners.hubPolicyDefaults must match HUB_POLICY_DEFAULTS.
// No owner/repo key (ADR-005). No readyPaths. Fleet values name the repos.
// Site provision copies this object onto runners.allowedRepos and runners.repoPolicies
// when a content repo is registered. A missing principal kind is unrestricted, so the
// shape names human, hub-agent, and hub.

export const HUB_POLICY_DEFAULTS = Object.freeze({
  paths: Object.freeze(['**', '.github/workflows/**']),
  ops: Object.freeze(['write', 'replace', 'append-line']),
  principals: Object.freeze(['human', 'hub-agent', 'hub']),
  draft: true,
  requireSources: true,
});

/** A mutable copy for a RUNNER_REPO_POLICIES entry. Never includes readyPaths. */
export function hubPolicyEntry() {
  return {
    paths: [...HUB_POLICY_DEFAULTS.paths],
    ops: [...HUB_POLICY_DEFAULTS.ops],
    principals: [...HUB_POLICY_DEFAULTS.principals],
    draft: HUB_POLICY_DEFAULTS.draft,
    requireSources: HUB_POLICY_DEFAULTS.requireSources,
  };
}
