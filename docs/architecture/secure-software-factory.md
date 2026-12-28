# Secure software factory

How a coding run goes from a card to a draft pull request, and the practices that keep that run inside the factory. The product requirements are [Secure software factory](../prd/secure-software-factory-prd.md). This page is the path as the code implements it, plus the practices a second deployment can follow. A heading **Planned, not built** marks a practice the code does not enforce yet.

Hub-admin assistants that dispatch from an operator session are a different edge. Their procedure is [Hub runners on Axle MCP](../runbooks/axle-mcp-hub-runners.md). Once a card is admitted, they use the same job this page describes.

## The path

A spoke agent dispatches with `POST /api/tenants/<slug>/runners`. A hub agent dispatches with `POST /api/runners`. The body is a card reference. The card description holds four sections: BRIEF, SCOPE, VERIFY, and BUDGET. The Control API reads them and starts the work. It does not create the card.

```mermaid
flowchart LR
  card["Card: BRIEF, SCOPE, VERIFY, BUDGET"] --> api["Control API"]
  api --> job["Runner job"]
  api --> child["Sub-agent directive"]
  job --> draft["Draft pull request"]
  child --> seat["Gateway seat"]
```

`runner: coding` is the default. It creates a batch job in the runners namespace. `runner: subagent` creates a `run-subagent` directive and no job. The child is one gateway turn of the seat named in `SCOPE.agent`.

Source: `services/control-api/src/card-dispatch.js`, `services/control-api/src/runners.js` (`dispatchCard`, `startSubagent`), `services/control-api/src/app.js`.

## What the job is allowed to do

The job is one container. It runs as a non-root user, with a read-only root filesystem, no Kubernetes API token, and two empty directories for the checkout and for temporary files. The image, the service account, and the resource limits come from the job template. The dispatch request cannot change them. On a deployment whose cloud provider is Azure, the pod label asks the platform identity webhook to project a token. That projection is part of the template, not of the card.

| Boundary | What holds today |
|---|---|
| Scope | The repo must be on the runner allowlist. A policy that binds the caller limits paths and ops. Card OWNS outside that policy are refused before a job exists. After the coder exits, files outside OWNS or the policy are left out of the commit |
| GitHub token | A short-lived installation token with `contents: write`, `pull_requests: write`, and `metadata: read`. `workflows: write` is added only when the binding policy lists a workflow glob and the task may edit those files. A catch-all `**` does not grant it |
| Output | The job opens a pull request. On the hub-admin route the pull request is stored as a draft and completion keeps it a draft. The job does not merge and does not build an image. A coding retry pushes on top of its checkpoint. `pullRequest: false` is only a push to `site-preview/<slug>` on that tenant's content repository |
| Time | A coding card that omits `timeout_seconds` runs for one hour, or for a shorter ceiling the deployment set. A named timeout is an integer from 60 seconds up to that ceiling. In-scope work is checkpointed about every three minutes. The next dispatch of the card resumes the branch |
| Model key | The Control API mints one virtual key per run, revokes it when the run ends, and sets a soft budget at the card's `budget_usd`. The soft budget alerts and keeps serving. The deadline is what stops the job |
| Network | The namespace is default-deny, with no ingress. Egress allows DNS, the Control API, the model proxy, and TCP 443 to the chart's public range, minus private, link-local, and CGNAT addresses. The chart default public range is the whole IPv4 internet. The live hub overlay does not set `runners.network.internetCidrs` (fleet `hub/values.yaml` lines 1395–1397, `24f5ab05`, read 2026-12-01), so production is that same range, not a name allowlist. Naming allowed hosts through an egress proxy is the follow-up the template already names |
| Verify | The job runs VERIFY lines that are `npm ci` or `npm test`, optionally after one `cd` into the checkout. It runs them after the coder exits. A non-zero exit does not open the pull request. Other command-shaped VERIFY lines are refused at dispatch. Prose lines are not executed |
| Record | Each admission, claim, key, and result is an audit event. The runner report rolls the recent rows into `successRate`, `timeoutRate`, and `checkpointed` |

Sources: `charts/axle-hub/templates/_helpers.tpl` (`axle-hub.runnerJob`), `charts/axle-hub/templates/runners/networkpolicies.yaml`, `charts/axle-hub/values.yaml` (`runners`), `your-org/fleet-repo` `hub/values.yaml` lines 1395–1397 at `24f5ab05`, `services/control-api/src/runners.js` (`runnerGithubPermissions`, `enforceRepoPolicy`), `services/runner/src/runner.mjs`, `services/runner/src/verify-commands.mjs`, `services/control-api/src/runnerllm.js`, `services/control-api/src/runner-metrics.js`, `services/control-api/src/audit.js`.

## Factory stages

The reference architecture (Agent Baseline, "The Secure Software Factory", version 1) splits a coding factory into inputs, design, assembly, build, and verification. An outer loop reviews the result. Axle maps onto that shape as follows.

| Stage | On this platform |
|---|---|
| Inputs | The card. BRIEF is the task. SCOPE is the repository and the paths. BUDGET is the spend and the clock |
| Design | The path policy and the job template, set before the run. The agent does not edit them |
| Assembly | The claim: repo, OWNS, token, model key, and the brief. A sub-agent card assembles a gateway turn instead of a job |
| Build | The runner container. It clones the base, edits under OWNS, and checkpoints |
| Verification | Command VERIFY inside the same job, then a draft pull request. Required CI on this repository is skipped while the pull request is a draft. A platform review is requested when the job succeeds. A board sweep can start a reviewer sub-agent while the card waits in QA. That sub-agent does not mark the pull request ready |
| Review | A person marks a draft ready, or the briefing persona does when every file is under the policy's `readyPaths`. Marking ready is what starts CI. Auto-merge, where configured, skips drafts and waits for checks on a non-draft pull request |

The paper's rule for this shape: the more of the loop the agent runs, the less the agent's own judgment is the control. Two rows do not meet it yet. In the design row, a caller no policy binds has no path limit. In the verification row, the coding job checks its own command VERIFY lines.

## Practices

These are the practices for the coding path. Each one says whether the platform enforces it today.

1. **Start from a card.** Put the task in BRIEF, the repository and the paths in SCOPE, the checks in VERIFY, and `budget_usd` in BUDGET. Dispatch the card id. Do not send a brief, a budget, or an owns list on the request. Enforced: the dispatch body is the card, and any other field is refused.
2. **The policy is the authority, and SCOPE narrows it.** The brief may discuss files. The globs that admit a commit are the policy paths that bind the caller, narrowed by the card's OWNS. Enforced at the end of the run, and before the job when OWNS leave a binding policy. When `runners.policyFailClosed` is on, a coding dispatch with no binding policy is refused before a row or a job, and `paths: null` is not stored on that llm task. The flag defaults off (`RUNNER_POLICY_FAIL_CLOSED`). Until a person turns it on, a repository with no policy, or a policy that does not list the caller's principal kind, still leaves the whole repo in reach. Add a policy that names each principal kind that dispatches, at the paths those runs already use, before turning the flag on. The flag does not widen a policy or a token.
3. **Workflow files are an explicit grant.** A runner token gains `workflows: write` only from a policy glob that names `.github/workflows`, and only when the task may edit those files. Enforced.
4. **The job opens a draft and stops there.** Merge, deploy, and image build are outside the job. A person, or a configured auto-merge of a non-draft pull request, lands the change. Enforced when the binding repo policy sets `draft: true`, and always on the hub-admin route, which also converts the pull request to a draft at completion. Without `draft: true` the pull request opens ready for review; a draft on every coding run is planned. A coding retry pushes on top of its checkpoint and does not force-push.
5. **Bound the clock and keep the branch.** One hour is the coding default. Checkpoint in-scope work so a timeout can be resumed. Enforced.
6. **Give the model a per-run key.** Mint it for the run, tag it with the runner and the card, and revoke it when the run ends. Enforced. The key warns at `budget_usd` and keeps serving, which is deliberate: a project is not halted for passing its estimate. When `runners.spendCeiling` is on (`RUNNER_SPEND_CEILING`), the key also hard-stops at twice `budget_usd`, capped by `RUNNER_MAX_BUDGET_USD`. Reaching that ceiling checkpoints in-scope work and ends the job. The flag defaults off. While it is off, the key has no `max_budget`. A stop is `ceilingStopped` on the runner report. Rollback is the flag off.
7. **Keep the network default-deny.** Allow the Control API, the model proxy, the source host, DNS, and the package mirrors the run is supposed to use. Enforced as default-deny plus a wide TCP 443 range while `runners.egressAllowlist` is off. The live overlay leaves `internetCidrs` unset, so production matches that range until a person turns the flag on (verified 2026-12-01). When `runners.egressAllowlist` is on (`RUNNER_EGRESS_ALLOWLIST`), runner pods do not receive `internetCidrs`. The egress proxy allows the source host and the configured package mirrors by name. The runner pod drops the unused Azure workload identity label. The flag defaults off. An unlisted connection is `egressDenied` on the runner report. Rollback is the flag off.
8. **Verify outside the coding session, and gate the merge.** CI that ran on the head sha, a reviewer from a different model family in a read-only checkout of that sha, and the approval of record the governance policy names, gate merge through the Control API and auto-merge. Enforced when `controlApi.reviewer.requireIndependentVerification` is on (`REVIEW_REQUIRE_VERIFIED`), default off. Flag off, a skipped or neutral check run still counts as passed and an approval is not pinned to the head sha. Flag on, the gate covers runner work on auto-merge and on the person's merge route: a pull request the fleet App opened, and one that carries a runner commit. A merge from the base that GitHub made and verified is not a runner commit. Such a pull request merges only when, on one head sha, every required context of the base branch is present and concluded `success`, no other check failed, was cancelled, or is pending, and the reviewer approved that sha. The Control API reads the required contexts from the base branch's protection at merge time. A branch with none keeps the strict rule: every check on the head sha must conclude `success`. A refusal is `unverifiedMergeRefused` on the runner report. While the flag is on, the reviewer App posts the commit status `axle/independent-review` on the sha it reviewed: `pending` when the review of a runner pull request is created, `success` when it posts an approving review, and `failure` when it requests changes. A pull request that is not runner work gets `success` at creation. Branch protection can then require that context. `markReady` still only checks `readyPaths`. Branch protection is not changed by the flag. A person applies the contexts in `docs/runbooks/hub-agents.md` (section Independent verification (F1)), which also gives the exact refusal reasons. If those checks are not adopted, a merge in the GitHub UI or with gh, including hub-admin `auto_when_green`, can still skip the gate, and that bypass is an accepted risk. The job's own `npm test` stays a pre-push check. CI is skipped on a draft, and marking a pull request ready is what starts the suite.
9. **A child gets less than its parent.** When `runners.childScope` is on (`RUNNER_CHILD_SCOPE`), a sub-agent card dispatched by a caller working a card gets a parent from that caller, a budget no higher than the parent's remainder on the child's own model key, and no runner dispatch. A child of a child and a runner dispatch from a child turn are refused before a job or a directive. OWNS on a sub-agent card is not a boundary on the gateway turn. A repository write goes through the child's own coding card. The coder config sets depth 1 on the job's model. Non-coding seats stay at the chart default depth. The flag defaults off. While it is off, a sub-agent card receives the parsed card and the seat's tools, and the gateway default spawn depth is 3. A refusal is `childScopeRefused` on the runner report.
10. **Treat the brief as data.** Text in BRIEF does not add a repository, a budget, or an owns glob. When `runners.briefIsData` is on (`RUNNER_BRIEF_IS_DATA`), a second `## SCOPE`, `## VERIFY`, `## BUDGET`, or `## OWNS` heading refuses the dispatch with a 400 that names the heading. `## OWNS` is one section. A heading inside a fenced code block is text. The run stores provenance `chat`, `issue`, `web`, or `unattributed`, plus a source id when the dispatcher has one. The dispatcher sets both from the channel that created the brief. A line in the brief cannot set them, and provenance does not make the text trusted. A card with no channel label stores `unattributed` and still runs. The flag defaults off. While it is off, the first section heading wins, a second copy is ignored, a fence does not hide a heading, and a `## OWNS` heading anywhere is merged into the owns list. A refusal is `briefRefused` on the runner report. Rollback is the flag off.
11. **Admit the toolchain.** Pin the runner image and its base by digest. Install through a mirror. Run dependency review in CI once the pull request leaves draft. The chart refuses a runner image that is not a digest, and the runner Dockerfile base is a digest. When `runners.packageMirrorOnly` and `runners.egressAllowlist` are both on (`RUNNER_PACKAGE_MIRROR_ONLY`, default off), the runner Job points npm, yarn, and pip at `runners.network.packageMirrors`. Either flag alone leaves those clients on today's registries. A package host that is not one of those mirrors is `mirrorBypassDenied` on the runner report. Dependency review is the check context `dependency review` in `.github/workflows/ci.yml`. It runs on `pull_request`, including `ready_for_review`, and on `merge_group`, and skips drafts. `fail-on-severity` is `high`. The platform image SBOM stays on the image build. Rollback of the registry pin is the flag off. Branch protection is not changed here.
12. **Write the run down where the agent cannot edit it.** One record per run: card, runner, token scopes, the policy and image the run used, shas, pull request. When `runners.auditRecord` is on (`RUNNER_AUDIT_RECORD`, default off), the control plane writes that record before the Job starts. The object write is `ifNoneMatch`. A failed write starts no Job. `audit_events` rejects UPDATE and DELETE. The coding agent has no API that updates the record. The record stores scopes, the image digest, and the policy digest. It does not store the GitHub token, the model key, or the brief. The pull request body names the run id. `auditRecorded` on the runner report counts opening records. Rollback is the flag off.
13. **Keep the factory's own controls out of agent-approved merges.** Workflow files, runner and policy code, runner chart templates, the deployment's runner policies and auto-merge lists, and the skills and tool lists agents load need a person's approval. Enforced only as far as the merge classes and auto-merge path lists a deployment configures; an auto-merge list that covers a whole repository of skills does not meet it. A rule that auto-merge skips these paths is planned.
14. **Read the runner report.** `successRate`, `timeoutRate`, `checkpointed`, `forcedDraft`, `policyRefused`, `coreMergeSkipped`, `unverifiedMergeRefused`, `ciMergeRefused`, `reviewMergeRefused`, `childScopeRefused`, `briefRefused`, `egressDenied`, `ceilingStopped`, `mirrorBypassDenied`, and `auditRecorded` are the numbers for this path. Enforced on `GET /api/runners/report` and `GET /api/tenants/<slug>/runners/report`. `?run=<id>` on those routes returns the append-only record for that run. `policyRefused` counts coding dispatches the fail-closed flag refused because no policy bound the caller. `unverifiedMergeRefused` counts merges the independent-verification flag refused. `ciMergeRefused` and `reviewMergeRefused` split that count by check failure and by review. `childScopeRefused` counts child-scope refusals. `briefRefused` counts duplicate control headings the brief-is-data flag refused. `egressDenied` sums unlisted connections a run refused. `ceilingStopped` counts runs that reached the spend ceiling. `mirrorBypassDenied` sums package hosts a run refused because they were not a configured mirror. `auditRecorded` counts opening audit records.

## Three levels

The paper's maturity model is how much of the factory an agent runs, not a second set of boundaries. The boundaries stay. What grows is who starts the work and who grants access.

| Level | Who starts the work | Coding path today |
|---|---|---|
| 1. Human-orchestrated | A person starts each run and reviews the output | The job is already stricter than a desktop agent: a fresh container, a scoped token, a draft pull request |
| 2. Workflow-orchestrated | A workflow starts a fresh sandbox per task and review feeds the next run | This is the level the card-and-job path is built for. Verification, egress names, package admission, and the per-run record are the gaps inside it. The egress gap is confirmed: production uses the chart's public CIDR, not a name allowlist |
| 3. Agent-orchestrated | An agent splits work. Each child has its own scope, and the child's plan is not a grant | Sub-agent dispatch exists. Narrowing at the hop does not |

A deployment can stay at level 2. Level 3 is the sub-agent row, and it uses the same job boundaries plus practice 9.

## Planned, not built

Owned by the PRD, one pull request per control:

- Fail-closed coding dispatch and a draft on every coding run ship dark: `runners.policyFailClosed` and `runners.forceDraft`, both default off. Turning fail-closed on waits until a person adds the hub-agent policy entries in the deployment repository.
- Auto-merge skips the paths that govern the factory; a person approves them.
- The Control API merge gate for independent verification ships dark (`REVIEW_REQUIRE_VERIFIED`, default off). Branch protection that requires dependency review, the unit tests, and `axle/independent-review` is a follow-up a person applies. If those checks are not required, a GitHub UI or gh merge can still skip the gate, and that bypass is an accepted risk.
- A child has a recorded parent, a share of the budget on its own key, depth at most 1, and no runner dispatch.
- Brief-is-data ships dark: `runners.briefIsData` (`RUNNER_BRIEF_IS_DATA`), default off. Turning it on refuses a duplicate control heading, treats a fenced heading as text, and stores provenance. Rollback is the flag off.
- Egress names and the spend ceiling ship dark: `runners.egressAllowlist` (`RUNNER_EGRESS_ALLOWLIST`) and `runners.spendCeiling` (`RUNNER_SPEND_CEILING`), both default off. Turning egress on drops `internetCidrs` from runner pods and allows the source host and package mirrors by name through the egress proxy. Turning the ceiling on warns at `budget_usd` and hard-stops at twice that, capped by `RUNNER_MAX_BUDGET_USD`. Rollback of either is the flag off. The GitHub token stays in the coder container; moving it outside that container is a later phase and an accepted risk.
- Toolchain admission ships with the runner base pinned by digest. Package registries follow `runners.packageMirrorOnly` (`RUNNER_PACKAGE_MIRROR_ONLY`), default off, and only when the egress allowlist is also on. Dependency review is the check context `dependency review` and runs once a pull request leaves draft. The image SBOM stays on the image build.
- The per-run audit record ships dark: `runners.auditRecord` (`RUNNER_AUDIT_RECORD`), default off. Turning it on writes one append-only record before the Job starts, names the run id on the pull request, and refuses the Job when that write fails. `audit_events` rejects updates and deletes either way. Rollback is the flag off. Drift in the required checks or in runner egress that reopens `0.0.0.0/0` is a scheduled check, not a pull-request check. It skips until a person adds the fleet Actions secret `AXLE_ADMINISTRATION_READ`.
- Optional after those: a per-repo image with a warm dependency cache, still digest-pinned and free of credentials.

## Read next

- [Secure software factory PRD](../prd/secure-software-factory-prd.md)
- [Hub runners on Axle MCP](../runbooks/axle-mcp-hub-runners.md)
- [Agent runtime](agent-runtime.md)
- [Control API](control-api.md)
- [Agent runner work topology PRD](../prd/agent-runner-work-topology-prd.md), for the reviewer's checkout and cancel
- [Governance policy PRD](../prd/governance-policy-prd.md), for who approves a merge
