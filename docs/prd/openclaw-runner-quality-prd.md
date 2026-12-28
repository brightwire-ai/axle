# OpenClaw coding runners: product requirements

<!--
Template: docs/templates/prd-template.md (hub skill `plan-document`; docs/prd/spoke-project-workflow-prd.md
decisions D4 and D5). A PRD says what and why. The implementation plan is written after this PRD's P0
research. The coding pin is chosen from the evidence in section 6.1. The parity benchmark is deferred.
Every factual claim about the current state
carries a source. Planned things are labelled planned. No secret values, hostnames, addresses, bucket
or project names, digests or tenant business content. Installation channel names stay in the fleet
policy (`policy.channels`); this file does not hard-code them.
-->

| Field | Value |
|---|---|
| Status | approved v0.2 (Casey 2026-11-20, #hub-ops post nejadzaf9tgwb8cs59bqqda6mh; recommended defaults accepted as written: OR-Q1 bars). The 2026-11-10 decisions stand: one `coding` alias on the API proxy, benchmark deferred. Amended 2026-12-04 for the model path on the live hub (Casey), see section 6.2 |
| Author | Cursor cloud agent, for Casey |
| Critic | reviewer persona on `docs/**`, a different session from the author |
| Origin | Casey, 2026-11-10: improve the OpenClaw runners used by the hub and every spoke, at or above Claude Code, Codex and Cursor quality. The same day: runners use the API proxy, one `coding` alias aimed at the most capable open-source coding model the proxy can serve, one fallback for outages, and an opt-in `max` that is never auto-selected. Subscriptions, self-hosted GPUs, and the parity benchmark wait |
| Card | [HUB-RUNNER-PRD](https://boards.axle.example.com/cards/1905383968312657034) |
| Plan | `docs/plan/openclaw-runner-quality-plan.md` (not written; after this PRD is accepted. The parity gap list is deferred with the benchmark) |
| Date | 2026-11-10 |
| Cost estimate | this document: one docs pull request. The build is not estimated until the parity readout (section 9) |

## 1. Problem and goals

Hub and spoke coding work is supposed to land through one in-cluster runner. Casey wants that runner, on the hub gateway and on every spoke gateway, to be as good as a person gets from Claude Code, Codex and Cursor. For this release the Job calls the platform API proxy. One fleet alias, `coding`, names the open-source model. One other model is the fallback when that model is down. A person or a card may name `max` for a rare hard card. The runner never promotes itself to `max`.

Today the Job that opens the pull request is not that product. The image can start OpenClaw, and the gateway already runs OpenClaw with subscription sign-in for planning seats. The live fleet command that the Job actually runs is still the Claude Code CLI, pointed at one LiteLLM alias. A coding harness has no subscription sign-in. A timeout or one file outside the path policy throws the tree away. There is no frozen set of real hub tasks that says whether a change made the runner better.

Three cards already cover pieces of this. This PRD frames them and does not redo their work.

| Card | Owns | State on 2026-11-10 | How this PRD uses it |
|---|---|---|---|
| [HUB-FIRST-POLICY](https://boards.axle.example.com/cards/1905376803023750249) | Where work runs: hub gateway runners for coding, review and planning; the private worker only for infra that needs hub-admin access | Draft `your-org/fleet-repo#1304`. Live `policies/hub-admin.yaml` on `main` still routes `routine_coding` and `hard_coding` to `cursor_private_worker` | Assumed once that pull request merges. This PRD does not edit the policy file |
| [HUB-RUNNER-CAPABILITY](https://boards.axle.example.com/cards/1905376853388952683) | Reliability: checkpoint pushes, resume from the branch, card budgets, keep in-scope files, progress on the card | Open `brightwire-ai/axle#1411` on `cursor/hub-runner-capability-ba8d` (cloud agent `bc-28517b51`). Not on `main` | Prerequisite. Harness-quality work starts from the tree that pull request leaves, and does not restate its diff |
| [HUB-RUNNER-PARITY](https://boards.axle.example.com/cards/1905379037497263233) | A fixed benchmark of real hub tasks, plus a gap list against Claude Code, Codex and Cursor | Open `brightwire-ai/axle#1412` on `cursor/runner-harness-parity-4c57` (cloud agent `bc-bffd0701`). Not on `main`. Adds `tools/runner-eval` and `docs/plan/runner-harness-parity-plan.md`, and allows declared `lint` scripts on the Claude hook. It leaves checkpoint, resume, and draft `#1398` alone | Still owns the task set and the gap list. Deferred on 2026-11-10: the coding pin does not wait for it. This PRD keeps the four numbers and the OR-Q1 bars for when it runs. It does not add a second benchmark |

Adjacent, and out of scope here: the work-topology draft `brightwire-ai/axle#1383` (who dispatches, and one active runner per card). The [model matrix](model-matrix-prd.md) (one alias table; subscription OAuth and self-hosted weights stay its non-goals, and this PRD does not reopen them). The [auto-router](auto-router-prd.md) (per-message chat routing). The [hub admin kit](hub-admin-kit.md) (the assistant on the operator's machine).

| Goal | Evidence of success |
|---|---|
| G1 One harness, hub and spokes | The same runner image and the same OpenClaw coding command run a hub dispatch and a spoke dispatch. A tenant differs by its fleet overlay (repos, paths, models), which a reader can point at. A spoke job does not shell out to a different CLI |
| G2 Quality at or above the three baselines | On the frozen task set from HUB-RUNNER-PARITY, the OpenClaw runner's pass rate is greater than or equal to the best of Claude Code, Codex and Cursor on that same set. Pass means the task's tests pass and the review bar in that benchmark passes |
| G3 Cost and time stay inside a bar Casey sets | Median USD per task and median wall time (dispatch to result) are at or under the multiples in OR-Q1, measured on the same set. The report shows p90 as well as the median |
| G4 Timeouts are visible and rare | The share of dispatches that time out, or that need a second dispatch to finish, is at or under the baseline rate in OR-Q1. A timeout that already pushed a checkpoint still counts as a timeout; the checkpoint is what makes the retry able to finish |
| G5 One coding model | Every coding dispatch requests the fleet alias `coding`. That alias has one primary model and one fallback. A card may set `model_tier: max`. No automatic path selects `max` |
| G6 The pin is a fleet change with a source | Section 6.1 names the primary and the fallback from the evidence read on 2026-11-10. This pull request does not edit fleet values. A later move of the alias cites a packet. The parity benchmark that would write that packet is deferred; the bars in OR-Q1 are the ones it uses when it runs |

## 2. Current state (verified)

Read on 2026-11-10 from `main` of this repository, plus the fleet files named in the source column. In-flight pull requests are not current behaviour.

| Area | Today | Source |
|---|---|---|
| Who dispatches | A hub admin calls `runners_create` with a card URL. The Control API reads BRIEF, SCOPE, VERIFY and BUDGET and creates a runner on tenant `hub`. Hub seats use `POST /api/runners`. Spoke seats use `POST /api/tenants/<slug>/runners`. The Job runs in the hub `runners` namespace. Nothing on the hub-admin edge merges or deploys | `docs/runbooks/axle-mcp-hub-runners.md`; `services/control-api/src/hub-runners.js` |
| Draft and review | A hub-admin dispatch is always `task.draft: true` with review on. The runner opens the pull request; the coder is refused `git commit`, `git push` and `gh`. Audit includes `runner.created`, `runner.claimed`, `runner.pr-drafted`, `runner.llm-key-minted`, `runner.llm-key-revoked`, `runner.timed-out` | `docs/runbooks/axle-mcp-hub-runners.md`; `services/runner/src/llm.mjs` (`writeDeniedBins`); `services/control-api/src/runners.js` |
| Path containment | After the coder exits, any changed file outside the repo policy globs or the card's OWNS reverts the whole checkout and fails the run. A destructive shrink of an existing file fails the same way. One Job, one claim, one pull request | `services/runner/src/runner.mjs` (`runLlmTask`); `services/runner/README.md` |
| What the Job runs | `RUNNER_CODER_ENGINE` is `claude` or `openclaw`. Unset, the command's first token selects the engine, and an unset command stays `claude`. The OpenClaw argv is `openclaw agent exec` with a per-run config: provider `openai-completions`, `tools.profile` `coding`, `fs.workspaceOnly` true, `acp.enabled` false, `plugins.deny` includes `codex`. The image installs `openclaw@2026.9.5` and Claude Code `2.1.278`. The chart default `runners.llm.coderCommand` is empty, so the process default remains Claude | `services/runner/src/llm.mjs` (`CODER_ENGINES`, `OPENCLAW_CODER_COMMAND`, `openclawRunConfig`); `services/runner/README.md`; `charts/axle-hub/values.yaml` `runners.llm` |
| Live fleet command | Fleet `hub/values.yaml` (blob `5347907`) sets `runners.llm.coderCommand` to `claude -p --permission-mode acceptEdits --max-turns 120 …` and `runners.llm.model` to `default`. The removal plan is still a draft. The live Job has not moved to `openclaw agent exec` | `your-org/fleet-repo:hub/values.yaml`; `docs/plan/remove-claude-code-plan.md` |
| Model the claim asks for | The chart default string is `coder`. The live fleet value is `default`. On 2026-11-10 the proxy serves both names as `fireworks_ai/accounts/fireworks/models/glm-5p3` (proxy id `glm-5.3`, USD 1.40 / 4.40 per million input / output tokens). There is no proxy alias named `coding`. `budget_usd` is `soft_budget`: the proxy alerts and keeps serving. The run's wall clock is the bound. `tier` on the card is `budget` or `premium` and is a cost class; it does not select a model | `charts/axle-hub/values.yaml` `runners.llm`; `your-org/fleet-repo:hub/values.yaml` blob `5347907`; `GET /api/llm-proxy/models` 2026-11-10; `services/control-api/src/runnerllm.js`; `services/control-api/src/runners.js` (`RUNNER_TIERS`) |
| Card model tier | `model_tier` in the card STATE block is `plan`, `review`, `coding` or `max`. `plan` and `coding` leave the harness on its default because a coding harness has no ChatGPT sign-in. `review` asks for `gemini-2.5-pro`. `max` is opt-in (`gpt-6-astra-xhigh`, then `claude-fable-5`, then `claude-opus-5-max`) and is refused unless a person or the card named it. `max` bills through the proxy, not through a subscription | `services/control-api/src/model-tiers.js` |
| Gateway subscriptions | When the gateway is signed in, the sidecar puts `xai/grok-4.7` then `openai/gpt-5.6-sol` in front of a planning seat's LiteLLM model, and restores the LiteLLM model on sign-out. The engineering seat stays on `gateway.models.coding` (`litellm/default`) and never takes that chain. The OpenAI provider is pinned to `agentRuntime.id: openclaw`. Compaction and sub-agent limits are gateway defaults. The runner Job does not read this chain, this compaction block, or these sub-agent limits | `charts/axle-spoke/values.yaml` `sidecar.modelAuthChain`, `gateway.models.coding`; `charts/axle-spoke/templates/configmaps.yaml`; `docs/prd/model-matrix-prd.md` §8.1 |
| OAuth refresh | A gateway patch refreshes an expired OAuth access token when the profile has a refresh token, one forced refresh per profile per 10 minutes, and does not retry a revoked refresh token. That patch is on the gateway process. The runner's child environment strips vendor API keys and is given only the per-run proxy key | `services/gateway-image/patches/oauth-expired-refresh/README.md`; `services/runner/src/llm.mjs` (`STRIP_ENV`, `coderEnv`) |
| What the coder is told | The brief names the repo, the allowed paths, the VERIFY lines, and rules: stay in the checkout, do not commit or push, tests may be `node --test` or a command declared in the checkout before the run started, do not install packages, do not replace a file with a stub. It does not require a plan, a self-review, or a loop until VERIFY is green. The Claude path enforces the test allow-list with a hook. The OpenClaw path relies on the coding profile plus the git and `gh` wrappers | `services/runner/src/llm.mjs` (`composeBrief`, `prepareCoder`); `services/runner/src/coder-policy.mjs` |
| Timeout and resume | The coder is killed at `timeoutSeconds` minus 90 seconds. The chart default is 1800, and the Job `activeDeadlineSeconds` is 1800. A timeout is thrown before commit, so that attempt never creates the branch. A later dispatch of the card commits on top only if some earlier push already created the branch. A retry of the same job, when the tip already carries that job's `Runner:` trailer, checks the branch out, rebuilds it from base, and replaces the tip with `--force-with-lease`. It does not keep the previous attempt's commits | `services/runner/src/runner.mjs` (`cloneAndBranch`); `charts/axle-hub/values.yaml` `runners.timeoutSeconds`, `runners.job.activeDeadlineSeconds` |
| Clone | `git clone --depth 50` of the base branch. There is no repo-map index built by the runner. Whether OpenClaw's `coding` profile includes search or a repo map is inside the `openclaw@2026.9.5` package and is not declared in this repository | `services/runner/README.md`; `services/runner/src/llm.mjs` (`openclawRunConfig`) |
| Eval code | `tools/modeleval` loads task sets, redacts inputs, seals a worktree so the solution commit is unreachable, and grades hidden tests. The coding bake-off runner is not in the tree. The model matrix says a `coder` bank is built the first time a discovery trigger fires, and that subscription OAuth and self-hosted weights are out of scope for that PRD | `tools/modeleval/README.md`; `docs/prd/model-matrix-prd.md` §2, §4.7, §7 |
| Delegation on the live hub | `routine_coding` and `hard_coding` go to `cursor_private_worker` with fallback `cursor_cloud`. `planning_review_architecture` goes to `codex_cli` with fallback `claude_code_cli`. `models.premium` lists three ids. `conventions.budgets_warn_only` is true. The template in this repo has the same three routes and does not yet have `default_place` | `your-org/fleet-repo:policies/hub-admin.yaml`; `fleet-template/policies/hub-admin.yaml` |
| Operating rule for this class of document | Plans and PRDs are draft runner pull requests. A human marks one ready and merges it. It is not auto-merged. Hard limits still apply: no IAM, no secret reads, no weakening of the runner allowlist by a persona | `docs/adr/ADR-006-operating-model.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Is OpenClaw already the process inside the runner Job? | The image and the engine switch exist. The fleet command still starts with `claude`. A coding run does not use the gateway's OpenClaw session | `services/runner/src/llm.mjs`; `your-org/fleet-repo:hub/values.yaml`; answered |
| Q2 | Can a runner call a model the gateway is signed into? | No. `plan` on a harness stays on the harness default because the harness has no ChatGPT sign-in. The subscription chain is applied to planning seats and skipped for engineering | `services/control-api/src/model-tiers.js`; `charts/axle-spoke/values.yaml` `sidecar.modelAuthChain`; answered. Amended 2026-12-04, see section 6.2 |
| Q3 | Where would an open-source model be configured today? | Only if the LiteLLM catalog already serves it and the run key allows that alias. The runner config has no second provider block for a tenant endpoint. The model matrix left self-hosting out of scope | `services/runner/src/llm.mjs` (`openclawRunConfig`); `docs/prd/model-matrix-prd.md` §2; answered |
| Q4 | What already measures runner quality? | On `main`, nothing runs a fixed set of hub tasks through the runner and through Claude Code, Codex and Cursor. `tools/modeleval` can seal a tree and grade hidden tests; its coding bake-off runner is not built. `#1412` is the benchmark and the gap list, and it is not merged | `tools/modeleval/README.md`; `brightwire-ai/axle#1412`; answered |
| Q5 | What must this PRD leave alone? | Checkpoint, resume, card budgets and in-scope retention are `brightwire-ai/axle#1411`. The benchmark, the gap list and the lint-hook edit are `brightwire-ai/axle#1412`. Running VERIFY in the runner process and refusing a pull request when it did not pass is draft `brightwire-ai/axle#1398`. Hub-first routes are `your-org/fleet-repo#1304`. Admission and ownership are `brightwire-ai/axle#1383` | those pull requests; answered |
| Q6 | Does a subscription on a gateway list the models it offers, in a way a runner can read? | The pilot doc shows `openclaw models auth list` against a signed-in agent. No Control API route returns that list to a runner claim. This release does not need that list (F10, X9) | `your-org/fleet-repo:docs/pilots/hub-oauth-models.md`; answered for this release |
| Q7 | Which subscription products, and which open-source endpoints, does Casey want in the first release? | None. Runners use the API proxy. Open-source models are the ones that proxy already serves. No new GPU service and no new OpenAI-compatible URL | Casey, 2026-11-10; answered (OR-Q2, OR-Q3, OR-D4). Amended 2026-12-04, see section 6.2 |
| Q8 | What cost and time multiples count as "acceptable"? | G2 is a pass-rate bar with no multiple. The G3 and G4 bars are 1.25× cost, 1.25× median wall time, and a timeout rate no worse than the best baseline. Casey accepted those bars on 2026-11-20. The benchmark that measures them stays deferred, so they do not block the pin in section 6.1 | Casey, 2026-11-20, #hub-ops post `nejadzaf9tgwb8cs59bqqda6mh`; decided (OR-Q1) |

### 3.2 What was read

`docs/templates/prd-template.md` (section order and the source rule). `docs/prd/hub-admin-assistant-kit-prd.md` and `docs/plan/hub-project-loop-plan.md` (the layout of `brightwire-ai/axle#1335` and `#1344`). `docs/prd/model-matrix-prd.md`, `docs/prd/auto-router-prd.md`, `docs/prd/hub-admin-kit.md`, `docs/adr/ADR-006-operating-model.md`. `docs/runbooks/axle-mcp-hub-runners.md`, `services/runner/README.md`, `services/runner/src/llm.mjs`, `services/runner/src/runner.mjs`, `services/runner/src/coder-policy.mjs`, `services/control-api/src/runners.js`, `services/control-api/src/runnerllm.js`, `services/control-api/src/model-tiers.js`. `charts/axle-hub/values.yaml` (`runners`), `charts/axle-spoke/values.yaml` (`gateway.models`, `sidecar.modelAuthChain`), `charts/axle-spoke/templates/configmaps.yaml`. `fleet-template/policies/hub-admin.yaml`. `your-org/fleet-repo:policies/hub-admin.yaml` on `main`. Fleet `hub/values.yaml` via code search (the `coderCommand` fragment). `tools/modeleval/README.md`. `services/gateway-image/patches/oauth-expired-refresh/README.md`. Cards HUB-RUNNER-PRD, HUB-RUNNER-CAPABILITY, HUB-RUNNER-PARITY, HUB-FIRST-POLICY. Open pull requests `brightwire-ai/axle#1411`, `#1412`, `#1398`, `#1383`, and `your-org/fleet-repo#1304`. `ci/doc_lint.py` and `ci/hub_admin_kit_lint.py` (which files they scan). On 2026-11-10, for the pin: `GET /api/llm-proxy/models`; `your-org/fleet-repo:llm/models.yaml` (sha `a8ed39cf`) and `hub/values.yaml` (blob `5347907`); `your-org/gcp-admin-docs:docs/model-evaluations/coding-bench-practices.md`, `model-evaluation-dashboard.md`, and `model-eval-inventory-and-dashboard-ia.md`; Fireworks serverless pricing and the Spec Kitty SWE-bench page named in section 6.1. Open axle pull requests were listed the same day; none edits this file.

### 3.3 Exit

`prd_ok` for the problem, the current state, the sequencing, and the coding pin in section 6.1. OR-D4, OR-Q2 and OR-Q3 are resolved: the runner stays on the proxy, and model-matrix §2 and §7 are not amended. OR-Q1 bars are accepted (Casey 2026-11-20). The parity benchmark that uses them stays deferred. OR-Q4 stays open. No implementation plan in this pull request. No code or fleet config change. The fleet follow-up is in section 10.

## 4. Users and scenarios

**Hub admin (owner).** Decides which credentials a gateway may hold, which new spend is allowed, and which model pin the parity packet supports. Marks this PRD ready. Does not pick a model inside a running Job. Infra that needs hub-admin access stays on the private worker named by the fleet policy, which is the HUB-FIRST-POLICY route and not a runner feature.

**Hub agent.** `main` and `engineering` put a dispatch-ready card on the board and call the existing runner route. The Job requests `coding`. They set `model_tier: max` only when a person or the card has named it. They do not receive a subscription refresh token and they do not widen path policy.

**Spoke gateway / tenant.** The same harness runs the tenant's card against the tenant's repos, on the same proxy alias. Containment stays the tenant's `RUNNER_REPO_POLICIES` entry. A tenant overlay does not add a subscription or a private endpoint in this release.

**Reviewer.** Still reviews the draft pull request the runner opened. A self-review inside the Job is a check the coder runs before it exits. It does not replace the reviewer persona, and it does not approve the pull request.

**A routine coding card on the hub.** The Job requests `coding`. The coder plans, edits, runs the card's VERIFY commands, and fixes failures until they pass or the budget cap says stop. In-scope work is checkpointed by the capability work. The pull request stays a draft. A provider error retries the one fallback, then stops.

**A hard coding card.** The card's class may still be `hard_coding` for routing and budget. The model stays `coding` unless the card sets `model_tier: max`. `max` is never selected because `coding` failed, timed out, or looked expensive.

## 5. Requirements

Priority is must / should / could. Acceptance is what a later change has to show. Items marked planned are not on `main`.

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | The Job's coding engine for hub and spoke dispatches is OpenClaw (`openclaw agent exec` or its successor in the same binary), on the pinned `openclaw` version the gateway image already runs. Claude Code leaves the runner image only after a parity run on the OpenClaw engine is recorded. Planned | must | A hub llm run and a spoke llm run log the same engine. The fleet `coderCommand` first token is `openclaw`. The removal follows `docs/plan/remove-claude-code-plan.md` and does not remove the local assistant |
| F2 | Repo map and code search. Before editing, the coder can list the tree and search it, inside the clone, without a network fetch of another repository. Planned. The `coding` profile's actual tool list is an open input (Q6's neighbour): the plan names the tools the pinned package provides and adds only the ones that are missing | must | A parity task that fails if the coder cannot find a symbol without reading the whole tree passes. Search does not leave `claim.repo` |
| F3 | Plan, then act. The brief gains a required plan step: the files to touch, the VERIFY commands, and what will be left alone. The plan is data in the run report, not a second pull request. Planned | must | The run report contains the plan headings. A run that edits before writing them fails the benchmark's process check |
| F4 | Run tests and lint, and iterate until they are green or the cap is hit. The runner invokes the card's VERIFY commands after the coder exits, and may resume the coder with the failure output, up to a retry cap. The allow-list stays the commands declared in the checkout at start, plus `node --test`. Package installs stay refused. Planned. Depends on checkpoint and resume from `brightwire-ai/axle#1411`. Draft `#1398` is the fail-closed VERIFY runner, and `#1412` adds declared `lint` scripts to the Claude hook. The implementation extends those two; it does not add a third VERIFY path | must | A task whose first edit fails VERIFY is either green at the end or stopped with the last failure in the report. No undeclared script runs |
| F5 | Self-review before push. The coder reviews its own diff against the card and the path policy and writes the result in `.axle/report.md`. The runner still commits and opens the draft. The reviewer persona still reviews. Planned | should | The report has a review section. The GitHub review request is unchanged |
| F6 | Context compaction on long runs. A run that would exceed the model window compacts with an identifier-preserving pass, using the fleet `compactor` alias or the gateway's compaction model, and records that it compacted. The runner's OpenClaw config today sets no compaction block. Planned | must | A long parity task finishes or stops on the budget cap. It does not die on a context error that a compact would have avoided. Compacted text contains no secret |
| F7 | Subagents for parallel reads. The coder may spawn read-only children inside the same checkout, bounded by a child cap and the same path policy. Children do not get the GitHub token, the proxy admin key, or a subscription refresh token. The gateway's sub-agent defaults are the starting numbers to copy, not a second policy. Planned | should | A read-heavy parity task may use children. A child that writes, or that calls a tool the parent may not call, fails the run |
| F8 | Edit reliability. An edit that does not apply, or that shrinks a file into a stub, fails that edit and keeps the rest. Combined with `brightwire-ai/axle#1411`, one out-of-policy file does not discard in-scope files. The shrink guard in `checkShrunkFiles` stays. Planned as a measurement: the parity set counts edit failures separately from test failures | must | The benchmark's edit-failure count is reported. A fixture that shrinks a real file is refused. In-scope files from a mixed diff are still on the branch after `#1411` |
| F9 | The runner claim asks the platform proxy for the alias `coding`, or for the `max` chain when the card names that tier. Provider kinds `oauth` and `openai-compatible` are not built in this release. Planned as the claim the Job already makes through the per-run proxy key. Amended 2026-12-04, see section 6.2 | must | A coding run's minted key allows `coding` and its one fallback. A `max` run allows the models in `MAX_HARNESS_MODELS`. A run that names another id creates no Job |
| F10 | The model list the runner may use is the proxy catalog. Subscription discovery (Q6) is not a runner input in this release. Amended 2026-12-04, see section 6.2 | must | A dispatch does not call a subscription auth list. A missing subscription does not fail the proxy path |
| F11 | The runner receives the per-run proxy key and nothing else. `STRIP_ENV` stays. No refresh token and no second endpoint secret are added | must | A log line, a card comment, an audit row and a pull-request body from a run contain no token and no Authorization header. The child environment still matches `STRIP_ENV` plus the one proxy key |
| F12 | Open-source coding models are proxy ids the catalog already serves through an existing provider (Fireworks, on the primary). This release adds no GPU workload and no new base URL | must | The fleet follow-up names ids that `GET /api/llm-proxy/models` already lists. No new cluster workload |
| F13 | One coding alias in fleet config. `coding` points at proxy id `glm-5.3` (`fireworks_ai/accounts/fireworks/models/glm-5p3`). Its one fallback is proxy id `gemini-3-flash`. `routine_coding` and `hard_coding` both use that alias. Planned as a fleet change, listed in section 10. This pull request does not edit fleet values. Amended 2026-12-04, see section 6.2 | must | After the fleet change, a dispatch with no `max` requests `coding`. The proxy resolves it to `glm-5p3` |
| F14 | The only card override that changes the model is `model_tier: max`. It stays opt-in and is absent from the `coding` fallback. `tier: budget` and `tier: premium` stay cost classes and select no model. Planned | must | A refused override creates no runner row. A `max` run carries `tier:max` as it does today. A `budget` or `premium` card still requests `coding` |
| F15 | One fallback. On a provider error, a quota window, or a context error the compaction could not absorb, the run retries `gemini-3-flash` once, inside the same budget cap, and then stops. It does not call `max`, `oss-max`, or `kimi-k3`. The HUB-FIRST-POLICY harness fallback (another harness after one timeout) stays that card's rule and is not a model fallback. Planned. Amended 2026-12-04, see section 6.2 | must | A forced failure of `glm-5.3` uses `gemini-3-flash` and records both ids. A second failure stops |
| F16 | One USD cap for a coding run, and a separate cap for an explicit `max` run. The cap is a stop for that run: the current `soft_budget` alert remains the proxy behaviour until this ships, and the plan says how a stop is enforced without putting the admin key in the Job. `conventions.budgets_warn_only` in the hub policy is a hub-admin convention and is not silently flipped by this PRD. Planned | must | A run that reaches the cap stops, keeps any checkpoint `#1411` pushed, and says so on the card. A run under the cap is not stopped |
| F17 | The pin in F13 is the decision in section 6.1. The parity benchmark is deferred and does not pick this pin. When that benchmark runs, it reports the four numbers in F20 against the bars kept in OR-Q1. A later change to `coding` cites a `model-eval.v1` packet or a dated decision. A public leaderboard alone does not move the alias | must | This document's pin cites section 6.1. A later fleet pull request that changes `coding` links a packet or a new decision |
| F18 | Same harness on the hub and on every spoke. Spoke differences are the tenant overlay: allowed repos, path globs, and budget caps. The model alias is the same. Draft-only, review-on, path revert, and the audit events stay in force for both. Planned | must | The spoke Job spec and the hub Job spec differ in overlay values and not in the coder binary or the model alias |
| F19 | Rollout order. Hub first, after `#1411` is the tree under test. Then one spoke the owner names. Then the rest. The deferred benchmark is not a gate for the alias in F13. A spoke keeps dispatching on the proxy. Planned. Amended 2026-12-04, see section 6.2 | must | The plan names the spoke. A spoke not in the canary still dispatches |
| F20 | When HUB-RUNNER-PARITY runs, its report includes, for the runner and for each baseline, pass rate, USD per task, wall time, and retry/timeout rate, on one frozen task set, scored against the OR-Q1 bars. `#1412` is that set (`tools/runner-eval`) and its gap list, and it is deferred with this decision: the coding pin does not wait for it. This PRD does not choose the tasks and does not add a second suite. The incidents named on that card stay that card's examples. `#1412` says, as its own claim and not as a result on `main`, that routine one-repo edits are in reach once a timeout keeps its branch and the coder can iterate, and that prompt edits alone do not clear the three hard incidents. Deferred, owned by that pull request | must | When the report exists, it has the four numbers for each runner. A later change does not create a parallel task directory |
| N1 | Containment and audit stay. No requirement in this PRD widens `RUNNER_REPO_POLICIES`, grants `workflows: write` beyond the existing rule, lets the coder push, or turns a draft into a ready pull request | must | The diff of a later implementation shows those checks still failing closed. `runner.pr-drafted` still fires |
| N2 | New credential scopes and new spend are owner-approved. A subscription sign-in, a new OAuth scope, a new endpoint secret, and a GPU or router bill are decisions on the card, not defaults a runner turns on. ADR-006 hard limits still hold | must | The plan's owner table lists each new secret and who accepts it. A build unit does not add the secret |
| N3 | No secret in logs, card comments, hub memory, or the pull-request body. Redaction stays on the runner log tail. Discovery and audit rows carry model ids and provider kinds only | must | A fixture token in a coder transcript does not appear in the result payload |
| N4 | Layering. The platform text names no tenant channel, no workstation path, and no person. Those stay in the fleet policy. Provider endpoints in the platform chart are empty defaults | must | `ci/hub_admin_kit_lint.py` stays green. This PRD cites `policy.channels` rather than a channel name |
| N5 | The runner Job's memory and the 1800-second chart deadline are not raised in the name of quality until a measured run says the current limits are why a parity task failed. `#1411` may raise the coding default inside the existing policy ceiling; this PRD does not pick a new number | must | A limit change cites a parity row. The chart default is unchanged by this document |
| N6 | The reviewer and the merge classes are unchanged. Self-review is not an approving review. Class `core` stays a human merge | must | A runner pull request still requests the reviewer. No new auto-merge path |
| X1 | Out of scope: checkpoint pushes, resume, card-level budgets, and keeping in-scope files. Owned by HUB-RUNNER-CAPABILITY, `brightwire-ai/axle#1411` | | |
| X2 | Out of scope: building the benchmark, writing the gap analysis, and the lint-hook edit. Owned by HUB-RUNNER-PARITY, `brightwire-ai/axle#1412` | | |
| X3 | Out of scope: editing `policies/hub-admin.yaml` delegation. Owned by HUB-FIRST-POLICY, `your-org/fleet-repo#1304` | | |
| X4 | Out of scope: who may dispatch, and one active runner per card. Owned by `brightwire-ai/axle#1383` | | |
| X5 | Out of scope: per-message complexity routing of chat. Owned by the auto-router PRD and model-matrix D9 | | |
| X6 | Out of scope: replacing the reviewer persona, the draft-pull-request rule, or ADR-006 merge rules | | |
| X7 | Out of scope: the local Claude Code, Codex and Cursor installs on the operator's machine. They are the baselines and the private-worker harnesses, not the in-cluster engine | | |
| X8 | Out of scope for this release, and a future item: standing up GPUs or moving model weights into the cluster. A new hosting service is a later decision | | |
| X9 | Out of scope for this release, and a future item: AI subscription OAuth on the runner (any vendor, any gateway). Chat seats stay on the model-matrix rule that production calls go through the proxy. This PRD does not amend `docs/prd/model-matrix-prd.md`. Amended 2026-12-04, see section 6.2 | | |
| X10 | Out of scope for this release, and a future item: an OpenAI-compatible base URL for a self-hosted or third-party router. The open-source models in this release are proxy ids | | |

## 6. Decisions and alternatives

OR-D1 and OR-D2 are the engine decisions from the v0.1 draft. OR-D3, OR-D4 and OR-D8 record Casey's 2026-11-10 decision. The numeric bars under OR-Q1 were accepted on 2026-11-20. They do not pick the alias in section 6.1.

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| OR-D1 Target engine | OpenClaw inside the existing runner Job, the same major version the gateway already pins. The fleet command switches after a recorded parity run, and Claude Code then leaves the image under the existing removal plan | Keep improving the Claude CLI as the platform harness. Casey asked for the OpenClaw runners, and the gateway is already OpenClaw. Two coding engines as a permanent split. Spoke Jobs would drift |
| OR-D2 One harness | Hub and spokes share the image, the command and the brief. Tenants differ by overlay | A different CLI per tenant. That recreates the gap this PRD is closing, once per spoke |
| OR-D3 How a model is chosen | One fleet alias, `coding`, for every coding job. One fallback behind it. `model_tier: max` is the only override, and only when a person or the card names it. The bars in OR-Q1 stay on the page for the deferred benchmark. They do not pick this alias | A budget lane and a premium lane. A different model per task class (`routine_coding` versus `hard_coding`). The coder choosing its own model. Promoting to `max` after a failure. Those climb price without a review |
| OR-D4 Providers | Resolved 2026-11-10. Runner calls use the API proxy. Subscription OAuth and self-hosted weights stay where `docs/prd/model-matrix-prd.md` §2 and §7 left them, and they are future items here (X9, X10). This draft does not edit that PRD. Amended 2026-12-04, see section 6.2 | Three provider kinds on the runner in the first release. That reopens two model-matrix non-goals before a benchmark exists. Putting refresh tokens in the Job |
| OR-D5 Sequencing | Land the in-flight reliability pull request and the hub-first policy, then the fleet alias in section 10, then the harness one gap at a time. The parity benchmark is deferred, so it is not a gate in front of the alias. Subscriptions and self-hosted endpoints stay future (X9, X10). Amended 2026-12-04, see section 6.2 | Freeze the benchmark before naming a model. Casey asked to choose from the evidence already on hand. Build an OAuth provider before that evidence. Fold `#1411` into this PRD. A second agent is already changing those lines |
| OR-D6 Safety floor | Draft pull requests, path scopes, audit, no coder push, and owner approval for new scopes and new spend stay in force while quality work lands | Relax containment so the coder can finish more tasks. The failures on the capability card include work outside the policy; the fix is to keep in-scope files, not to drop the policy |
| OR-D7 `max` and price class | `max` stays opt-in and is never auto-selected. The one automatic fallback is `gemini-3-flash`, a lower price class than `glm-5.3` (model-matrix rule 4.3: a fallback does not climb). The proxy alias `max` stays `openai/gpt-6-astra`. Amended 2026-12-04, see section 6.2 | A failed `coding` run promotes to `max`, to `oss-max` (`kimi-k3-high`), or to a frontier API model. That is an unreviewed spend change |
| OR-D8 Coding pin | Primary proxy id `glm-5.3`. Fallback proxy id `gemini-3-flash`. Evidence and the gaps in it are section 6.1. The fleet edit is a follow-up, not this pull request | Kimi K3 as the primary: higher token price and a lower same-harness resolve count, with no internal pass/fail row against GLM 5.3. DeepSeek V4 Pro as the fallback: the catalog says a serverless fallback of that model fails. DeepSeek V4.1 Flash as the primary: a three-task gap on one public run, and the benchmark's dated route is not the proxy id |

## 6.1 Model-selection rationale

Read 2026-11-10. Prices are USD per million tokens, input / output. No dollar-per-passing-task figure is computed below: the public run does not publish tokens per task, and this fleet has no equal-N coding bake-off of GLM 5.3 against Kimi K3. The choice is the conservative reading of the rows that do exist.

| Role | Proxy id | Why this one | Source |
|---|---|---|---|
| Primary, alias `coding` | `glm-5.3` (`fireworks_ai/accounts/fireworks/models/glm-5p3`) | Already what the proxy serves for `coder` and for `default`. USD 1.40 / 4.40. On the Spec Kitty same-agent SWE-bench Verified run it resolved 394/500 (78.80%, Wilson 75.00–82.16%, 9/500 cut off). Kimi K3 on that same run resolved 363/500 (72.60%, Wilson 68.53–76.33%, 71/500 cut off) at USD 3.00 / 15.00. The higher resolve count is also the lower token price | `GET /api/llm-proxy/models` 2026-11-10; `your-org/fleet-repo:llm/models.yaml` sha `a8ed39cf` (`coder`, `default`); [Fireworks serverless pricing](https://fireworksai.mintlify.app/serverless/pricing) fetched 2026-11-10 (GLM 5.3 USD 1.40 / 0.26 cached / 4.40; Kimi K3 USD 3.00 / 0.30 / 15.00); [Spec Kitty SWE-bench](https://benchmark.spec-kitty.ai/index.html) read 2026-11-10 (their harness, not an official submission; official-leaderboard snapshot on that page retrieved 2026-10-29) |
| Fallback | `gemini-3-flash` (`vertex_ai/gemini-3-flash-preview`) | One other provider, so a Fireworks outage still has a model. USD 0.50 / 3.00, which does not climb the class. It is the live fallback behind `default`. The catalog records a 4/4 tool-call check on a captured gateway request (2026-09-21) | `llm/models.yaml` `default` comment (2026-10-21) and `gemini-3-flash` entry; `GET /api/llm-proxy/models` 2026-11-10 |
| Opt-in `max` | proxy alias `max` → `openai/gpt-6-astra`, then `claude-fable-5`, then `claude-opus-5-max` | Unchanged. `bw_opt_in: true`. USD 10 / 50 per million. A person or the card names it. The `coding` fallback does not | `services/control-api/src/model-tiers.js`; `llm/models.yaml` `max`; `GET /api/llm-proxy/models` 2026-11-10 |

Legacy GCP coding lanes, for the record, are not this pin. `your-org/gcp-admin-docs:docs/model-evaluations/coding-bench-practices.md`: on 2026-07-21 the budget lane was open-source `deepseek-v4-pro` (cost per task about USD 0.00097, L2 ceiling 75) and the premium lane was closed `gpt-5.6-luna` (about USD 0.00267, ceiling 93.7). The 2026-08-16 freeze moved premium to open-source `glm-5.2`, with budget still `deepseek-v4-pro`. `model-eval-inventory-and-dashboard-ia.md` (locked 2026-09-13) still shows the fleet sidecar `codingPremium` on `gpt-oss-120b` after that flip. The flagship AHT wave `coding_flagship_aht_20260910_20260910T150532Z` is HOLD: the dashboard's ceiling figures are about 67 for `kimi-k3-high`, about 50 for `glm-5.2`, and about 12 for `deepseek-v4-pro`. Those rows are GLM 5.2, not GLM 5.3, and the 2026-09-23 audit says the freeze was not equal-N. They are not a pass/fail comparison of Kimi K3 against GLM 5.3.

What was not chosen, and the thin spot. No axle, fleet, or gcp-admin-docs file records a pass/fail and a cost for a Kimi K3 run and a GLM 5.3 run on the same coding tasks. Hub spend of USD 697 on `kimi-k3` in 24 hours on 2026-10-07 (`docs/prd/model-matrix-prd.md`) is a bill, not a pass rate. Spec Kitty's `deepseek-v4.1-flash-1017` resolved 397/500, three tasks ahead of GLM 5.3, inside overlapping Wilson intervals, at Fireworks' USD 0.30 / 1.20. The proxy id `deepseek-v4.1-flash` upstream is `fireworks_ai/accounts/fireworks/models/deepseek-v4-flash`, and the catalog marks it `bw_role: leaf_candidate`. The dated `1017` route is a separate Fireworks row at the same price. That is not enough to move the coding alias onto the leaf. `deepseek-v4-pro` (proxy USD 1.74 / 3.48) is the old budget lane and the second rung in the `coder` comment, and the `default` comment of 2026-10-21 says it is on-demand only, so a serverless fallback of it would fail. `gemini-3.8-flash` is the third rung in that older `coder` comment; the runner's live alias is `default`, whose one fallback is `gemini-3-flash`.

## 6.2 Amendment (Casey 2026-12-04): model path

This subsection is the amendment. The items it amends keep their v0.2 text and point here. It covers the live hub only.

On the live hub, runner calls go through the Control API to the hub gateway's subscription sign-ins (`xai/grok-4.7`, then `openai/gpt-5.6-sol` as the one fallback), not to the API proxy. Casey decided that route on 2026-11-20 (hub card `1912132540232107281`) and confirmed it on 2026-12-04 (hub-admin Claude Code session, "yes to all. proceed"; recorded as decision 23 of the [Software factory module PRD](software-factory-module-prd.md) and under question 3 of the [Spoke build lane PRD](spoke-build-lane-prd.md)). `brightwire-ai/axle#1538` added the route and `your-org/fleet-repo#1370` turned it on. Both merged on 2026-11-20. The fleet runner model is still the alias `coding`, one value for hub and spoke dispatches. The runner does not send that name to the proxy, and the Job is given no subscription credential (`services/runner/src/coding-turn.mjs`; `services/control-api/src/coding-turn.js`; `services/control-api/src/runners.js`; `your-org/fleet-repo:hub/values.yaml` `runners.llm.model`; hub audit stream, event `runner.coding-turn`, read 2026-12-04).

Casey's 2026-12-04 answer also sets two things, both planned. The usage record on that path is requests and tokens, with cost recorded as unknown. The path is repaired and measured first, as phase R of the [Software factory module PRD](software-factory-module-prd.md). Until phase R adds a token read-back, a run's tokens cannot be read: the runner answers the coder with zero usage, and the Control API route returns none (`toAnthropic` and `publicCodingTurn` in the two `coding-turn` files above). A run's completed turns can be counted from its `runner.coding-turn` audit events (`codingTurn` in `services/control-api/src/runners.js`).

A card can still send its own run to a proxy alias with `model_tier` (`services/control-api/src/model-tiers.js`). One control run on such an alias is planned, with its tier named on its card, to give one priced figure (Casey, 2026-12-04). The chart default stays the proxy alias `coder`, with `runners.llm` off (`charts/axle-hub/values.yaml`), and the API proxy stays the path for an installation without subscription sign-ins.

Amended items: OR-D4, OR-D5 and OR-D7 in the table in section 6; OR-D4 and OR-Q2 in section 10.2; Q2 and Q7 in section 3.1; F9, F10, F13, F15, F19 and X9 in section 5; phase 6 in section 8; the run cost row in section 9. Sentences in sections 1, 3.3, 4 and 7 that say the same as an amended item are read with this amendment.

## 7. Risks and guardrails

| Risk | What keeps it bounded |
|---|---|
| A later subscription release copies a token into a pull request or a log | X9. This release puts no subscription token in the Job. F11 and N3 stay. `redact` and `STRIP_ENV` stay |
| A later self-hosted endpoint is an egress hole | X10. This release adds no base URL. Adding a host is a reviewed fleet change, when that future item is opened |
| Quality work discards `#1411` | F4 and F8 depend on it. The plan rebases onto that branch or onto `main` after it merges, and does not edit the checkpoint loop in the same change as a prompt change |
| The deferred benchmark is treated as a reason to skip the pin, or the pin is treated as a finished bake-off | F17 and section 6.1. The pin is a decision from thin internal evidence plus one public same-harness run. When `#1412` runs, F20's four numbers are scored against the OR-Q1 bars, and a miss can move the alias |
| Two agents edit `llm.mjs` | This pull request is docs only. Later code waits until `#1411` has merged or the plan names the files it will not touch |
| `soft_budget` and a hard cap disagree | F16. Until the stop exists, the report says the cap is not enforced. The hub policy `budgets_warn_only` is not changed here |
| Compaction drops an identifier and the coder edits the wrong file | F6 requires the identifier check the model matrix already describes for `compactor`. A failed check skips compaction and stops, rather than editing |
| `coding` is pointed at an id the proxy does not serve | Section 10. The follow-up uses ids from the 2026-11-10 model list. A fleet pull request that names a new id is reviewed before `runners.llm.model` changes |
| `max` is selected because `coding` failed | F14 and F15. The fallback is `gemini-3-flash`. `max` requires an explicit tier |

Rollback of a later code change is the runner image pin. Rollback of the alias is the fleet pull request that set `runners.llm.model`. This document has nothing to roll back.

## 8. Rollout and verification

Phases are ordered. A later phase does not start its build until the earlier phase's proof exists. Dates are not estimates.

| Phase | What lands | Proof | Who approves |
|---|---|---|---|
| 0 | This PRD. OR-D4, OR-Q2, OR-Q3 and OR-Q1 are resolved. The benchmark stays deferred. OR-Q4 stays open | Reviewer on `docs/**` | Casey approved the document on 2026-11-20. ADR-006: a human merges |
| 1 | In flight, not this PRD. Hub-first policy `your-org/fleet-repo#1304`. Reliability `brightwire-ai/axle#1411` | Those pull requests' own checks. A timed-out run on a fixture branch still has a draft and in-scope files | The owners of those cards |
| 2 | Fleet follow-up in section 10: alias `coding` → `glm-5.3`, one fallback `gemini-3-flash`, `runners.llm.model: coding`. Not this pull request | `GET /api/llm-proxy/models` lists `coding`. A probe completion returns from `glm-5p3`. The key's fallback is `gemini-3-flash` | Casey, fleet class `core` |
| 3 | Deferred. HUB-RUNNER-PARITY, `brightwire-ai/axle#1412`, when Casey unshelves it. It freezes the set and publishes the four metrics against the OR-Q1 bars, plus the gap list against F2–F8 | The report is on that card and cites G2–G4 and OR-Q1. It is not a gate for phase 2 | Casey, when the benchmark is resumed |
| 4 | Switch the fleet coder command to OpenClaw. Claude Code stays in the image for that run. The command uses alias `coding` | The run log names the engine and the alias. A pass-rate drop, once a set exists, blocks F2–F8 until the cause is on the card | Casey, because the live command changes |
| 5 | Harness gaps: finish `#1411`, then the green-check loop (F4, on top of `#1398` and the `#1412` lint hook), then repo search (F2), then plan, read subagents and compaction (F3, F7, F6). Self-review (F5) follows those. The model pin is phase 2, not this phase | Each change cites the check it fixed. A change that breaks N1 is reverted | Reviewer for the code; Casey if the change touches credentials or the allowlist |
| 6 | One spoke, then the other spokes. Every spoke uses `coding` on the proxy. Amended 2026-12-04, see section 6.2 | A non-canary spoke still dispatches on `coding` | The spoke's owner for that overlay; Casey for the platform change |

Verification of this pull request is `python3 ci/doc_lint.py` and `python3 ci/hub_admin_kit_lint.py`. Neither script treats a new `docs/prd/*.md` file as an install doc. The kit wording check does not scan `docs/prd/`. Both are run so a later move of a sentence into a skill does not grow the installation-word baseline.

## 9. Cost estimate

The build cost of the harness work is unknown until the deferred benchmark reports USD per task. Putting a build total here would be a guess. The allowance below is a ceiling for the planning work, not an authorisation to spend it.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development of this PRD | one docs pull request; model spend is the authoring session | No code, no new service | 1.5× is not meaningful for a single doc |
| Development of phases 4–6 (not started) | unknown until the deferred benchmark reports USD per task | HUB-RUNNER-PARITY owns the measurement when it runs. `#1411` and `#1304` carry their own budgets | 1.5× the plan's number, once that number exists |
| Run cost | no new always-on service. Per-job spend stays on the per-run proxy key, on `glm-5.3` at USD 1.40 / 4.40 per million tokens, or on `gemini-3-flash` if the fallback runs. An explicit `max` run is USD 10 / 50 per million. No subscription bill and no GPU bill. Amended 2026-12-04, see section 6.2 | `runnerllm.js` already mints one key per run. Proxy prices from `GET /api/llm-proxy/models` 2026-11-10 | The coding cap, after F16. Until then, today's soft budget. `max` is a separate explicit spend |
| Cost avoided | a second CLI per spoke, and Kimi K3 tokens (USD 3.00 / 15.00 per million) on routine cards | The price gap is in section 6.1. A pass-rate saving waits on the deferred benchmark | n/a |

`conventions.budgets_warn_only` and `escalation.cost_over_usd` stay as they are on the live hub policy. A class cap above that escalation number is an owner decision.

## 10. Open questions, resolved decisions, and the fleet follow-up

### 10.1 Still open

| # | Question | Why it is still here |
|---|---|---|
| OR-Q4 | Should a coding budget cap become a hard stop, knowing the live hub policy says budgets warn only? | F16. No recommended default was written. Shipping a stop that the policy forbids would be a second, unstated policy change |

### 10.2 Resolved

| # | Decision |
|---|---|
| OR-Q1 | Accepted 2026-11-20 (Casey, #hub-ops post `nejadzaf9tgwb8cs59bqqda6mh`), the bars as written: pass rate at least the best baseline, median USD per task ≤ 1.25× that baseline, median wall time ≤ 1.25×, timeout rate no higher than that baseline. The benchmark that measures them stays deferred and does not block the pin in section 6.1 |
| OR-Q2 | No subscription in this release. Runners use the API proxy. Which vendor and which gateway is a future item (X9). Amended 2026-12-04, see section 6.2: on the live hub, runner calls go to the hub gateway's subscription sign-ins (Casey, 2026-12-04) |
| OR-Q3 | No new OpenAI-compatible URL and no new GPUs. Open-source models are ids the proxy already serves (F12, X10) |
| OR-D4 | Runner calls stay on the proxy. `docs/prd/model-matrix-prd.md` §2 and §7 are not amended. Subscription OAuth and self-hosting remain that PRD's non-goals and undecided items, and they are future items here. Amended 2026-12-04, see section 6.2 |
| OR-Q5 | Answered from the file. `your-org/fleet-repo:hub/values.yaml` blob `5347907` sets `runners.llm.model: default`. The proxy serves `default` and `coder` as `glm-5p3`. It does not serve an alias named `coding`. Phase 4 points OpenClaw at `coding` only after the follow-up below is live |

### 10.3 Fleet follow-up (not this pull request)

One fleet pull request, class `core`. Do not edit these values in axle.

1. In `your-org/fleet-repo:llm/models.yaml`, add alias `coding` with `litellm_params.model: fireworks_ai/accounts/fireworks/models/glm-5p3` (the id the proxy already serves as `glm-5.3`, `coder`, and `default`). Copy the `glm-5.3` token prices and limits onto that entry.
2. In `your-org/fleet-repo:bootstrap/values/llm-proxy.yaml`, give `coding` exactly one fallback: `gemini-3-flash`. Leave `deepseek-v4-pro` out of that chain. The `default` comment dated 2026-10-21 says Fireworks lists it on-demand only, so a serverless fallback of it fails.
3. In `your-org/fleet-repo:hub/values.yaml`, set `runners.llm.model` from `default` to `coding`. Leave `runners.llm.coderCommand` for the engine switch in phase 4. Leave `default`, `coder`, and `oss-max` on their current upstreams so chat and the explicit Kimi alias do not move with the runner.

## 11. Sources

- `brightwire-ai/axle:docs/templates/prd-template.md` — section order, source rule, cost table
- `brightwire-ai/axle:docs/prd/hub-admin-assistant-kit-prd.md` — header table used by `brightwire-ai/axle#1335`
- `brightwire-ai/axle:docs/plan/hub-project-loop-plan.md` — plan layout used by `brightwire-ai/axle#1344`
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-runners.md` — `runners_create`, draft, review, card fields
- `brightwire-ai/axle:services/runner/src/llm.mjs` — engines, OpenClaw config, brief, secret stripping
- `brightwire-ai/axle:services/runner/src/runner.mjs` — timeout before commit, path revert
- `brightwire-ai/axle:services/runner/README.md` — clone depth, image packages, 90-second margin
- `brightwire-ai/axle:services/control-api/src/model-tiers.js` — `plan`, `review`, `coding`, `max`
- `brightwire-ai/axle:services/control-api/src/runnerllm.js` — `soft_budget`
- `brightwire-ai/axle:services/control-api/src/runners.js` — tiers `budget` and `premium`, audit events
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — `runners.llm`, `runners.timeoutSeconds`
- `brightwire-ai/axle:charts/axle-spoke/values.yaml` — `gateway.models.coding`, `sidecar.modelAuthChain`
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` — alias rules, OAuth and self-host left out
- `brightwire-ai/axle:docs/plan/remove-claude-code-plan.md` — draft; live command was still Claude on 2026-10-23
- `brightwire-ai/axle:tools/modeleval/README.md` — sealed grader present, coding bake-off runner absent
- `brightwire-ai/axle:docs/adr/ADR-006-operating-model.md` — draft PRDs, human merge, hard limits
- `brightwire-ai/axle:fleet-template/policies/hub-admin.yaml` — template delegation routes
- `your-org/fleet-repo:policies/hub-admin.yaml` — live delegation on `main`
- `your-org/fleet-repo:hub/values.yaml` — blob `5347907`, `runners.llm.model: default`, `coderCommand` still `claude`
- `your-org/fleet-repo:llm/models.yaml` — sha `a8ed39cf`; `coder` and `default` are `glm-5p3`; `deepseek-v4-pro` is on-demand; `max` is opt-in
- `GET /api/llm-proxy/models` — 2026-11-10; 73 models; prices in section 6.1
- `your-org/gcp-admin-docs:docs/model-evaluations/coding-bench-practices.md` — 2026-07-21 and 2026-08-16 coding lanes
- `your-org/gcp-admin-docs:docs/model-evaluations/model-evaluation-dashboard.md` — flagship AHT ceiling figures
- `your-org/gcp-admin-docs:docs/model-evaluations/model-eval-inventory-and-dashboard-ia.md` — pins locked 2026-09-13, premium drift
- [Fireworks serverless pricing](https://fireworksai.mintlify.app/serverless/pricing) — fetched 2026-11-10
- [Spec Kitty SWE-bench](https://benchmark.spec-kitty.ai/index.html) — read 2026-11-10; official snapshot on that page 2026-10-29
- `your-org/fleet-repo:docs/pilots/hub-oauth-models.md` — subscription auth list on a gateway agent; not a runner input in this release
- `brightwire-ai/axle#1411` — HUB-RUNNER-CAPABILITY, open, not merged
- `brightwire-ai/axle#1412` — HUB-RUNNER-PARITY benchmark, gap list, and lint-hook edit, open, not merged
- `brightwire-ai/axle#1398` — draft; runner-owned VERIFY, fail closed with no pull request, not merged
- `your-org/fleet-repo#1304` — HUB-FIRST-POLICY, draft
- `brightwire-ai/axle#1383` — work topology, adjacent, draft
- Card `1905383968312657034` — this PRD
- Card `1905376853388952683` — capability
- Card `1905379037497263233` — parity
- Card `1905376803023750249` — hub-first policy

## 12. Changelog

- 2026-11-10 — v0.1 draft (P0 research), `brightwire-ai/axle#1413`. Docs only. Sequences HUB-RUNNER-CAPABILITY (`brightwire-ai/axle#1411`), HUB-RUNNER-PARITY (`brightwire-ai/axle#1412`), the VERIFY draft (`brightwire-ai/axle#1398`), and HUB-FIRST-POLICY (`your-org/fleet-repo#1304`). OR-Q1 through OR-Q5 and OR-D4 are open.
- 2026-11-10 — v0.1.1. Same-job retry rebuilds the branch from base when the tip carries that job's trailer (`services/runner/src/runner.mjs` `cloneAndBranch`). It does not resume the previous commits.
- 2026-11-10 — v0.2. Casey: API proxy only, one `coding` alias, one fallback, opt-in `max`, parity benchmark deferred. OR-Q2, OR-Q3 and OR-D4 resolved. OR-Q1 bars kept. Pin: `glm-5.3`, fallback `gemini-3-flash`. Fleet edit listed in section 10.3 and not made here. No open pull request was editing this file.
- 2026-11-20 — approved v0.2. Casey, `#hub-ops` post `nejadzaf9tgwb8cs59bqqda6mh` ("proceed with your recommendations across all active projects"): recommended defaults accepted as written. OR-Q1 bars decided. OR-Q4 has no recommended default and stays open. The parity benchmark stays deferred.
- 2026-12-04 — amended (section 6.2). Casey, hub-admin Claude Code session ("yes to all. proceed"): on the live hub, runner calls stay on the hub gateway's subscription sign-ins (the 2026-11-20 decision, hub card `1912132540232107281`). Amended items point to section 6.2. OR-Q4 stays open. Docs only.
