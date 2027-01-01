# Remove Claude Code from the Axle platform: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Hub-admin assistant, for Casey (decision 2026-10-23) |
| Reviewer(s) | Gabriela — Reviewer (routine `docs/**`); Casey marks the PR ready |
| PRD | none: executes Casey's 2026-10-23 removal decision and the 2026-10-19 coding-engine decision already in the model-matrix PRD. No new PRD |
| Date | 2026-10-23 |
| Cost estimate | dev: USD 40 LLM, about 8 engineering hours, 1 human hour · run: no new always-on service (section 7) |

## 1. Summary

Coding runners launched in-cluster by `runners_create` and by hub seats (Carlos on `POST /api/runners`, Elena's engineering seat through `coder-dispatch`) still start the Claude Code CLI as the harness for `task.kind: llm`. That CLI does not accept the LiteLLM alias `default`. The runner maps it to the name `sonnet` and rewrites three tier variables, and the fleet used to pin `claude-opus-5-high` instead. Runs hit Claude Code's 120-turn cap or the 1710 s coder deadline, and nine of the twenty newest hub-admin runners ended with no pull request.

Casey decided on 2026-10-19 that engineering seats and coding sub-agents run on OpenClaw's built-in engine, and on 2026-10-23 that Claude Code leaves the platform. This plan removes the CLI from the runner image, the fleet coder command, and the pack text that still tells a persona to spawn an ACP `claude` harness. The coding work stays on the runner Job, rebuilt so the process inside the checkout is OpenClaw's built-in engine on `litellm/default`. Gateway engineering seats keep dispatching. They do not become the coder.

Claude Code installed on Casey's Mac Studio stays. It is a local assistant (OIDC client `claude-code`, mention poller, operator kit). It is not the platform harness. A concurrent cloud agent (`bc-c461292e`, "Plan: move hub coding runners off Claude Code onto OpenClaw's built-in harness") was still drafting an options note when this plan was written. Removal is decided. This plan supersedes that options question.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Decision | 2026-10-19: one coding alias, `gateway.models.coding` = `litellm/default`, rendered as the engineering seat model and as `agents.defaults.subagents.model`. `models.providers.openai.agentRuntime.id` is `openclaw`. `plugins.deny` includes `codex`. 2026-10-23: remove Claude Code from the platform. The local Mac Studio install is out of scope | `brightwire-ai/axle:docs/prd/model-matrix-prd.md` §8.1–8.2; `brightwire-ai/axle:charts/axle-spoke/values.yaml` (`gateway.models.coding`); `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml` (`agentRuntime`, `plugins.deny`, `acp.enabled: false`); this task |
| Runner image | Node 24 image. Global npm install `CODER_NPM_PACKAGE=@anthropic-ai/claude-code@2.1.278`. Cloud Build substitution matches. Smoke requires `command -v claude` | `brightwire-ai/axle:services/runner/Dockerfile`; `brightwire-ai/axle:services/runner/cloudbuild.yaml` |
| Default argv | `claude -p --permission-mode acceptEdits --max-turns 40 ...`. Fleet overrides to the same argv with `--max-turns 120` | `brightwire-ai/axle:services/runner/src/runner.mjs`; `your-org-fleet:hub/values.yaml` `runners.llm.coderCommand` |
| Alias shim | For model `default` only, `ANTHROPIC_MODEL` is set to `sonnet` and `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, and `ANTHROPIC_DEFAULT_HAIKU_MODEL` are set to `default`. The source comment says those three names still need confirming against the pinned package. Any other model is passed through as `ANTHROPIC_MODEL` | `brightwire-ai/axle:services/runner/src/llm.mjs`; `brightwire-ai/axle:services/runner/test/llm.test.mjs` |
| What the proxy is told | Control API mints a per-run key with `models: [RUNNER_LLM_MODEL]`. Chart default model string is `coder`. Fleet sets `runners.llm.model: default` and notes there is no `coder` alias. An earlier pin was `claude-opus-5-high` | `brightwire-ai/axle:services/control-api/src/runnerllm.js`; `brightwire-ai/axle:services/control-api/src/config.js`; `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml`; `your-org-fleet:hub/values.yaml` `runners.llm` |
| Deadlines | Coder timeout is the claim's `timeoutSeconds` minus 90 s, falling back to 1800 s, which prints `coder timed out after 1710 s`. Fleet git sets `runners.timeoutSeconds` and `runners.job.activeDeadlineSeconds` to 3600. Hub-admin llm rows from 2026-10-21 through 2026-10-23 still stored `timeoutSeconds: 1800` | `brightwire-ai/axle:services/runner/src/runner.mjs`; `your-org-fleet:hub/values.yaml`; hub-admin `runners_list` read 2026-10-23 |
| Recent hub-admin llm runs with no PR | Nine of the twenty newest hub-admin runners: `35e34479`, `20f337a9`, `14e27303`, `ba9f1f13` (`no result within timeout`); `500bc08a`, `2b6d2426`, `5b254218`, `9d4f5976` (`coder timed out after 1710 s`); `dd8f5ad6` (`Reached max turns (120)`). Same count recorded on an earlier change | hub-admin `runners_list` limit 20, read 2026-10-23; the card-first recovery plan |
| Fleet comment on the Opus path | 2026-10-21 note on the same values file: four of those 1710 s runs spent 4.6–9.0 USD, and the spend logs for that window were `claude-opus-5-high` at about 75 tokens/s. 2026-10-22 re-dispatch reasons say later runs timed out on uncapped GLM-5.3 and that `default` then gained `reasoning_effort` medium (an earlier change) | `your-org-fleet:hub/values.yaml` `runners.llm` and `runners.timeoutSeconds` comments; runner reasons on `35e34479` and `20f337a9` |
| Who launches a Job | Hub-admin MCP `runners_create` → `POST /api/hub/runners` (human `hub-admin` only). Hub seats (Carlos `main`, Elena `engineering`) → `POST /api/runners` via `coder-dispatch`. Spoke seats → `POST /api/tenants/<slug>/runners`. Site provision creates `edit` ops runners, not `llm`. The Job template copies `runners.llm.coderCommand` into `RUNNER_CODER_COMMAND`. The image is fixed when the Job is created | `brightwire-ai/axle:services/control-api/src/hub-runners.js`; `brightwire-ai/axle:services/control-api/src/hub-runners-contract.js`; `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md`; `your-org/packs-repo:hub/defaults/personas/engineering/SOUL.md`; `brightwire-ai/axle:services/control-api/src/siteprovision.js`; `brightwire-ai/axle:charts/axle-hub/templates/_helpers.tpl` |
| Engineering seat charter | Backplane. No chat account. "I hold no shell, no git, no GitHub credential, no cluster access." Code lands through a runner brief. Chart sets `acp.enabled: false` | `your-org/packs-repo:spoke-base/defaults/personas/engineering/MEMORY.md`; `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml` |
| OpenClaw binary the gateway already pins | Gateway image installs `openclaw@2026.9.5` from npm under `/opt/openclaw`. Node 24. The runner image is already Node 24 | `brightwire-ai/axle:services/gateway-image/Dockerfile` |
| In-flight C08 | Card `9000000000000001063` ("C08 — Public dev website"), list changed 2026-10-23 16:51Z. Runner `a2908372` wrote the diff and was reverted (path allowlist; later fixed, an earlier change). Runner `7b554d1c` died at 120 turns, no PR, about 10.38 USD. Runner `db02d581` completed 16:50–17:00Z and opened an earlier change. At 17:05Z Carlos queued runner `2bad5035` on the same branch to fix review comments on that PR. A runners-namespace pod list a few minutes later showed two Succeeded pods (`runner-db02d581`, `runner-e3c40d96`) and no Running pod. `2bad5035` was not in that list, so this plan does not claim it had finished | Planka comments on card `9000000000000001063`, read 2026-10-23; `diagnostics_pods` namespace `runners`, read 2026-10-23 |
| Live image vs git pin | Pods above ran an image id that is not the digest named by `runners.image` on fleet `main` (comment there: `dev-568bf56`, "the runner sends the LiteLLM alias default through Claude Code"). Cutover pins a new digest. It does not assume git `main` is what the cluster is running | `your-org-fleet:hub/values.yaml` `runners.image`; runners-namespace pod list, read 2026-10-23 |
| Card write-back | `## REPORT coding-agent` is implemented and turned on. On the hub it 404s because `coding-agent` is not a board editor. Dispatch still sends the brief inline. The draft card-first recovery plan makes the card hold the brief, dispatch pass only the card, and the run post back | card-first recovery plan; `services/control-api/src/reporting.js` (cited by that plan) |
| Packs that still name an ACP Claude harness | `tenants/tenant-b`, `tenants/tenant-e`, and `tenants/tenant-f` `defaults/personas/main/AGENTS.md` tell the persona to use `runtime: "acp"` with `claude`/`codex`/`gemini` and the removed skills `acp-router` and `multi-agent-orchestration`. Spoke-base dropped those skills. Chart ACP is off. `tools/operator-kit` is the local Mac seat, not a gateway | `your-org/packs-repo` code search `acp-router OR runtime acp`, 2026-10-23; `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` dropped-skills table |

### 2.1 Inventory

Read 2026-10-23. Fleet and agent-packs were read through the repo API (`your-org-fleet` ref `main` sha `4ff0827e`, `agent-packs` ref `main` sha `64abdc8e`). Both repos were readable. Classification is the action this plan allows. "Leave" means the string stays because it is not the platform coding harness.

#### Platform coding harness — remove

| Path | What it binds |
|---|---|
| `brightwire-ai/axle:services/runner/Dockerfile` | `ARG CODER_NPM_PACKAGE=@anthropic-ai/claude-code@2.1.278`, `npm install -g` |
| `brightwire-ai/axle:services/runner/cloudbuild.yaml` | `_CODER_NPM_PACKAGE` the same pin; smoke `command -v claude` |
| `brightwire-ai/axle:services/runner/src/runner.mjs` | Default `CODER_COMMAND` is `claude -p ... --max-turns 40` |
| `brightwire-ai/axle:services/runner/src/llm.mjs` | `ALIAS_MODEL` / `ALIAS_CODER_MODEL` shim (`default` → `sonnet` plus the three `ANTHROPIC_DEFAULT_*_MODEL` variables). `coderEnv` also sets `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` |
| `brightwire-ai/axle:services/runner/test/llm.test.mjs` | Tests that lock the shim, including "`default` ships as a model name Claude Code accepts" |
| `brightwire-ai/axle:services/runner/README.md` | Documents `claude -p` as the llm-task CLI and `CODER_NPM_PACKAGE` as the image package |
| `brightwire-ai/axle:charts/axle-hub/templates/_helpers.tpl` | Copies `runners.llm.coderCommand` to `RUNNER_CODER_COMMAND` on the Job |
| `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml` | `RUNNER_LLM_MODEL` from `runners.llm.model` (default string `coder`) |
| `brightwire-ai/axle:charts/axle-hub/values.yaml` | `runners.llm.model: coder`, `coderCommand: ""`, comments that describe the CLI |
| `brightwire-ai/axle:charts/axle-hub/tests/test_runners.sh` | Fixture `runners.llm.coderCommand=claude -p --max-turns 40 {brief-file}` |
| `your-org-fleet:hub/values.yaml` | `runners.llm.enabled: true`, `model: default`, `coderCommand` the 120-turn `claude -p` argv. Comments record the Opus pin and the shim |
| `your-org/packs-repo:tenants/tenant-b/defaults/personas/main/AGENTS.md` | ACP `claude`/`codex`/`gemini` |
| `your-org/packs-repo:tenants/tenant-e/defaults/personas/main/AGENTS.md` | same |
| `your-org/packs-repo:tenants/tenant-f/defaults/personas/main/AGENTS.md` | same |
| `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md` | Living dispatch skill. It does not name the `claude` binary. The follow-up pack PR says the runner engine is OpenClaw, so the next edit does not reintroduce a harness name |
| `your-org/packs-repo:hub/defaults/personas/engineering/SOUL.md` and `spoke-base/defaults/personas/engineering/SOUL.md` | Same: they brief `POST /api/runners`. No CLI name. Leave the contract; do not add a harness |

#### Local assistant — leave (Casey's Mac Studio and the same OIDC client)

These strings are how a person signs in or how a laptop poller wakes. Removing them would lock the local backup harness out of Axle MCP. This plan does not edit them.

| Path | What it is |
|---|---|
| `brightwire-ai/axle:services/control-api/operator-contract.json` and `src/operator-contract.js` | Launch client `claude-code`. A client is not a role |
| `brightwire-ai/axle:services/control-api/src/hub-planka-contract.js` | `HUB_PLANKA_CLIENTS` includes `claude-code`. Hub runners reuse that list |
| `brightwire-ai/axle:charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml` | Comment that existing clients include `claude-code` |
| `brightwire-ai/axle:charts/axle-hub/values.yaml` | Commented examples `axle-responder-claude-code` and mention route `name: claude-code`. Trusted hosts `claude.ai` / `claude.com` are dynamic-client registration for Claude Desktop, not the runner |
| `your-org-fleet:hub/values.yaml` | Live `responderClients` entry `axle-responder-claude-code` (an earlier change) |
| `brightwire-ai/axle:docs/runbooks/axle-mcp-oauth.md`, `axle-mcp-hub-runners.md`, `axle-mcp-hub-planka.md`, `axle-mcp-hub-mattermost.md`, `mattermost-mention-router.md` | Accepted `azp` `claude-code`; poller client `axle-responder-claude-code` |
| `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` | Local poller runs `claude -p` on the Mac |
| `brightwire-ai/axle:tools/axle-assistant/` (`guides/claude-code.md`, `config.example.json`, `README.md`) | Mac poller |
| `brightwire-ai/axle:tools/hub-admin-local-runner/` | Local wake fallback harness `claude-code` |
| `brightwire-ai/axle:docs/skills/hub-admin/premium-model-use/SKILL.md`, `work-continuity/SKILL.md`, `repo-edits/SKILL.md`, `openclaw-version-monitor/SKILL.md` | Instructions for a local assistant. `openclaw-version-monitor` prefers a local headless Claude Code cron and forbids the hub gateway for that cron |
| `brightwire-ai/axle:docs/routines/hub-admin/openclaw-version-monitor.md` | Same local cron |
| `brightwire-ai/axle:docs/plan/hub-admin-local-runner-plan.md`, `hub-admin-server-tools-plan.md`, `hub-admin-permissions-plan.md`, `spoke-user-assistant-plan.md` | Plans for the local client |
| `your-org/packs-repo:tools/operator-kit/` (`README.md`, `chat`, `test.sh`) | Local IT-operator seat. Posts end with `_(via Claude Code)_` |
| Control API tests that use `client: 'claude-code'` or responder `axle-responder-claude-code` | Fixtures for the OIDC client and the poller, not the runner image. They stay. Files include `services/control-api/test/{scopes,oidc,oidc_helpers,operator_contract,mention_queue,mention_responders,mention_router,breakglass,publishcancel,pulserender,requests}.test.js` and `charts/axle-hub/tests/{test_render,test_responder_client,test_control_api,test_realm_dcr}.sh` |

#### Not the CLI — do not delete under this plan

LiteLLM model ids `claude-opus-*` in `your-org-fleet:llm/models.yaml`, `policies/model-allowlist.yaml`, `bootstrap/values/llm-proxy.yaml`, `hub/agents-values.yaml`, and spoke `values.yaml` files are catalog entries. Planning seats and the reviewer lane may still call them through the proxy. Model-matrix D4's `coder` alias (opus chain) is already not what the runner chart names; the chart names `litellm/default`. Deleting Anthropic models from the proxy is a different decision.

Historical status notes, PRDs, and modeleval fixtures that mention Claude Code as a past seat (`docs/status/*`, `docs/prd/spoke-project-workflow-prd.md`, `docs/prd/gateway-templates-prd.md` row X3, `tools/modeleval/fixtures/legacy/**`) stay as history. A doc follow-up updates only the living runner README.

#### Searches that did not find a platform harness

`your-org-fleet` code search `ANTHROPIC_DEFAULT`: no hits. The shim lives only in the axle runner. `your-org-fleet` code search `claude-code`: one hit, the responder client above. No spoke `values.yaml` sets `runners.llm.coderCommand`. Tenant runners use the hub's runner image and command.

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Where should coding run after the CLI is gone? | Two shapes were in the task: gateway engineering sub-agents, or runners rebuilt on the OpenClaw engine | Runners rebuilt on the OpenClaw engine. Section 4 | answered |
| Q2 | Does OpenClaw already speak `litellm/default`? | The CLI is being removed because it does not | Yes. The spoke chart's coding alias is `litellm/default`, and the gateway runtime id is `openclaw`. The runner shim exists only because Claude Code rejects that name | answered |
| Q3 | Can a running Job be retargeted by a fleet pin? | C08 had a queued runner during this research | No. The Job copies the image and `RUNNER_CODER_COMMAND` at create. A new pin affects the next Job only | answered |
| Q4 | Does card-first dispatch (an earlier change) require this harness swap, or the reverse? | Both change how a coding run starts | Neither blocks the other. #999 changes the brief source and the write-back. This plan changes the process inside the Job. Section 4.4 | answered |
| Q5 | Is the exact `openclaw agent` argv already pinned somewhere? | The fleet command is chart-owned today | No runner file contains an `openclaw` argv. The first code PR reads `openclaw agent --help` from `openclaw@2026.9.5` and records the argv. This plan does not invent flags | answered |
| Q6 | Did bc-c461292e already publish a plan? | Avoid two decision docs | That run was still `RUNNING` with no branch when listed 2026-10-23. This plan is the decision record | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/runner/Dockerfile`, `cloudbuild.yaml`, `README.md`, `src/runner.mjs`, `src/llm.mjs`, `test/llm.test.mjs` — the image pin, the argv, the shim, the 90 s margin.
- `brightwire-ai/axle:services/control-api/src/runners.js`, `runnerllm.js`, `config.js`, `hub-runners.js`, `hub-runners-contract.js`, `siteprovision.js` — who may create a Job, how the key is minted, that site provision uses ops.
- `brightwire-ai/axle:charts/axle-hub/values.yaml`, `templates/_helpers.tpl`, `templates/control-api/deployment.yaml`, `tests/test_runners.sh` — chart defaults and the Job env.
- `brightwire-ai/axle:charts/axle-spoke/values.yaml`, `templates/configmaps.yaml` — coding alias, `agentRuntime.id: openclaw`, ACP off, `plugins.deny` includes `codex`.
- `brightwire-ai/axle:services/gateway-image/Dockerfile` — `openclaw@2026.9.5` on Node 24.
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` §8.1–8.2 — the 2026-10-19 and 2026-10-20 amendments.
- `brightwire-ai/axle:docs/runbooks/session-compaction.md` — why the openai route is pinned to the built-in harness and `codex` is denied.
- `your-org-fleet:hub/values.yaml` `runners` and `runners.llm` — live command, model `default`, timeout comments.
- `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md`, engineering `SOUL.md` / `MEMORY.md`, the three tenant `AGENTS.md` ACP lines, `tools/operator-kit/README.md`.
- Hub-admin `runners_list` (limit 20, and `status=running`), Planka card `9000000000000001063` and its comments, runners-namespace pods.
- The card-first recovery plan — card-first dispatch and the failed `coding-agent` write-back.
- Code search `claude-code`, `claude`, `coderCommand`, `ANTHROPIC_DEFAULT`, `acp` across the three repos, as classified in §2.1.

### 3.3 Findings that change the plan

- The shim is not a finished mapping. Its own comment says the tier variable names are unconfirmed, and the 2026-10-21 spend note still shows `claude-opus-5-high` on runs that were supposed to be on the cheap tier. Later runs did reach GLM-5.3 and then lost the clock. Section 4 does not try to repair the shim.
- Fleet git says 3600 s, and the rows that failed say 1800 s / 1710 s. Cutover does not depend on that values change having rolled. The new engine does not copy `--max-turns 120`. The Job deadline stays the stop.
- C08's runner `2bad5035` was queued at 17:05Z and was not a Running pod at the pod read. Treat any `queued` or `running` llm row as in-flight until `runners_get` says otherwise. Section 8.
- The git digest and the digest on the Succeeded pods differ. The fleet cutover PR pins the new image explicitly. It does not "bump whatever main says."
- Gateway sub-agents are the wrong coder. The engineering charter forbids a shell and a GitHub credential on that seat, ACP is already off, and the checkout plus the installation token live only in the Job. Section 4.
- #999 is draft and unmerged. This plan must not require it, and must not take the inline brief away from `runners_create` before #999's card-first path is what callers use. Section 4.4.

### 3.4 Exit

`plan_ok`. The replacement, the cutover order, and the PR split are fixed by the files above. The only measurement left is the `openclaw agent --help` argv and the image size, and that measurement is the first implementation PR, not an open question on this plan.

## 4. Target design

### 4.1 Recommendation

**Rebuild the coding runner on OpenClaw's built-in engine.** Do not move coding into gateway engineering sub-agents.

The gateway path is already the 2026-10-19 shape for seats and for sub-agents they spawn: `litellm/default`, runtime id `openclaw`, ACP off, `codex` denied. That path coordinates. It does not hold the GitHub token, the path allowlist, the shrink guard, or the pull-request open. Those live in the runner Job (`services/runner`, Control API claim). Putting the edit loop on the engineering seat would give a long-lived chat pod a checkout and a credential the seat charter says it does not have, and it would bypass `runners_create`.

The runner Job stays the coder. The process it spawns stops being `claude` and becomes OpenClaw's built-in engine, same package major the gateway image already pins (`openclaw@2026.9.5`), model id `litellm/default`, no ACP, no `@openclaw/codex`. `coderEnv` passes that alias through. It does not rename it to `sonnet` and it does not set `ANTHROPIC_DEFAULT_*_MODEL`.

```mermaid
flowchart LR
  seat["Carlos or Elena"] --> api["runners_create or POST /api/runners"]
  api --> job["Runner Job, scoped GitHub token"]
  job --> oc["openclaw built-in engine on litellm/default"]
  oc --> diff["Checkout diff"]
  diff --> pr["Runner commits and opens the PR"]
  pr --> card["Card report, coding-agent"]
```

Gateway engineering (Elena) and hub main (Carlos) stay on the left of that diagram. They read the repo, dispatch one run, and act on the terminal state. They do not grow a coding shell.

### 4.2 What the Job does after cutover

- `task.kind: edit` is unchanged. It never starts the coder. Site provision stays on this path.
- `task.kind: llm` writes the same brief file (`composeBrief`) and spawns the chart command with `{brief-file}` replaced, no shell. The command is the OpenClaw CLI in the checkout.
- Working directory is the checkout. `HOME` and any OpenClaw state directory are under `/tmp` (the Job's writable emptyDir). Root stays read-only. The child env still strips the bootstrap token, the GitHub token, and vendor keys. The LiteLLM base URL and the per-run key stay. The model string sent to the CLI is `litellm/` plus the claim model when the claim model has no provider prefix, so fleet `default` becomes `litellm/default`.
- Tools that commit, push, or call `gh` stay denied. The runner process still commits and opens the pull request.
- Timeout is still the claim timeout minus 90 s. There is no `--max-turns 120` on the new command. A turn budget, if OpenClaw needs one, is chosen in the canary PR from observed runs, not copied from Claude Code.
- `RUNNER_LLM_MODEL` stays `default`. The per-run key's `models` list stays that alias. No Opus pin is reintroduced to make a CLI accept a name.

The first implementation PR records the argv from `openclaw agent --help` on `openclaw@2026.9.5` and unit-tests the env builder. This plan does not freeze flags that were not read.

### 4.3 `runners_create` and its callers

The tool and the three HTTP creates stay. Their bodies stay (`repo`, `title`, `body`, `reason`, `task`, optional `card`, `budget_usd`, `timeout_seconds`). Callers do not learn a new verb for the harness swap.

| Caller | Create | After this plan |
|---|---|---|
| Hub-admin MCP `runners_create` | `POST /api/hub/runners` | Same tool. An `llm` task runs OpenClaw inside the Job. OIDC client `claude-code` still means "a person signed in from the local CLI," and that client may still call the tool |
| Carlos (`main`) and Elena (`engineering`) | `POST /api/runners` from `coder-dispatch` | Same request. One runner per card. The skill text names the engine in the pack PR and does not change the JSON |
| Spoke engineering | `POST /api/tenants/<slug>/runners` | Same. Tenant path policy is unchanged |
| Site provision | `runners.create` with edit ops | Unchanged. It never starts Claude Code |

A dispatch that is already `queued` or `running` finishes on the image and command it was created with. Callers do not cancel it to force the new engine.

### 4.4 Fit with an earlier change (card-first)

The draft card-first recovery plan (`docs/plan/runner-card-recovery-plan.md` on `cursor/runner-card-recovery-plan-599a`) makes the Planka card the brief. Dispatch passes the card reference. The Control API builds the run from the card. The run posts start, pull request, failure or timeout, and spend back. A missing card is refused. The write-back already exists and 404s on the hub until `coding-agent` is a board editor.

This plan does not implement that. It assumes the claim the runner receives still has `task.brief`, `task.verify`, and `paths`, which is true whether the Control API copied them from the request body (today) or from the card (#999). `composeBrief` already labels those sections "from the card" while copying the claim. The engine swap does not start reading Planka from inside the Job. The Job stays without a Planka credential. Reporting stays in the Control API (`reporting.js`), which is the component #999 fixes.

Order against #999:

1. Harness swap and #999's editor/write-back fixes can merge independently.
2. Do not delete the inline `brief` on `runners_create` in any PR of this plan. #999 is the PR that refuses a cardless dispatch, and only after callers (coder-dispatch, hub-admin skills) send the card reference.
3. After both are live, a recovered run is: card text in, OpenClaw engine in the Job, `## REPORT coding-agent` out. The watchdog in #999 re-dispatches from the card plus the runner row. It does not send a second brief, and it does not care which binary the Job ran.

### 4.5 Out of scope

- Claude Code on Casey's Mac Studio, the public client `claude-code`, the poller client `axle-responder-claude-code`, `tools/axle-assistant`, `tools/hub-admin-local-runner`, the mention-router responder, and `agent-packs/tools/operator-kit`.
- Removing `claude-opus-*` from the LiteLLM catalog or from planning-seat chains.
- Changing `runners_create`'s schema, merge classes, or path policies.
- Rewriting historical status notes.

## 5. Work breakdown

Each unit is one small PR. None of them is this plan. Definition of done is machine-checkable. Spoke check is "none" where a spoke never sees the change; the canary is a hub runner, called out in the row.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Axle: engine switch, default still `claude`. New env builder emits `litellm/default` and does not set `ANTHROPIC_MODEL=sonnet` or `ANTHROPIC_DEFAULT_*_MODEL` when the engine is `openclaw`. Unit tests cover both engines. README records the argv taken from `openclaw@2026.9.5` `openclaw agent --help`, including a state dir under `/tmp` and a denied commit/push/`gh`. No Dockerfile change, no fleet pin | engineering, one runner | this plan | `services/runner` unit tests pass; a grep of the new builder shows no `sonnet` assignment on the openclaw path | none: hub runner only | one PR |
| 2 | Axle: install `openclaw@2026.9.5` beside Claude Code. Cloud Build arg. Smoke asserts `openclaw` and `claude` are both on `PATH`, uid 1000, read-only `/app`, exit 2 without `RUNNER_JOB_ID`. Default command remains the Claude Code argv so pinning this digest does not change behavior. Record the image size delta in the PR | engineering | 1 | Cloud Build smoke log shows both binaries; default `RUNNER_CODER_COMMAND` unset still resolves to `claude` inside the image | none | one PR |
| 3 | Fleet: cutover. Only when no llm runner is `queued` or `running` (section 8). Set `runners.llm.coderCommand` to the argv from unit 1 and `runners.image` to the digest from unit 2. `runners.llm.model` stays `default`. One canary llm runner on a docs path under `docs/plan/**` or `docs/runbooks/**`, budget at most 10 USD, not card C08 and not a second commit on an earlier change. Canary opens a draft PR or the run is reverted with this values PR | human merges the values PR; engineering files the canary | 2, and the in-flight check | The canary's runner row is `succeeded` with a PR url, error text does not contain `claude` or `max turns (120)`, and the minted key's model is `default` | none: hub canary. A spoke llm runner is a later card if a spoke brief is waiting | one fleet PR |
| 4 | Axle: remove the CLI. Drop `CODER_NPM_PACKAGE` and the `claude` smoke check. Default command becomes the OpenClaw argv. Delete the alias shim and the tests that describe it. Update `charts/axle-hub/tests/test_runners.sh` and the runner README. Do this only after unit 3's canary has a PR | engineering | 3 | `rg` of `services/runner` and `charts/axle-hub` finds no `@anthropic-ai/claude-code` and no `claude -p`; unit tests pass | none | one PR |
| 5 | Agent-packs: delete the ACP `claude`/`codex`/`gemini` paragraph from the three tenant `AGENTS.md` files in §2.1. One sentence in `coder-dispatch` that the llm runner's engine is OpenClaw on `litellm/default`. Do not edit `tools/operator-kit` | engineering | 3 (so the sentence is true in the cluster) | Pack validate / skill fixture for `coder-dispatch` passes; `rg` of `tenants/*/defaults` finds no `runtime: "acp"` | none: copy-only persona text. No spoke behavior change until that pack is pinned, which is a separate fleet pin and not required to stop the hub CLI | one pack PR |
| 6 | Axle docs: runner README matches the image from unit 4. A short note on the model-matrix plan or PRD amendment list that the runner no longer maps `default` through Claude Code. Historical `docs/status/**` untouched. Launch-client docs untouched | engineering | 4 | Docs link check; the note cites this plan and unit 3's canary PR | none | one PR |

Unit 3 is the only production behavior change. Units 1, 2, 4, and 6 are axle. Unit 5 is agent-packs. No unit edits `your-org-fleet` except unit 3.

## 6. Verification and acceptance

- This PR is docs-only. Reviewer opens `docs/plan/remove-claude-code-plan.md` and checks the inventory paths against the repos named in §9.
- Unit 1: `npm test` in `services/runner` (the existing `test/llm.test.mjs` plus the new engine cases).
- Unit 2: Cloud Build smoke from `services/runner/cloudbuild.yaml`.
- Unit 3: before the values PR, `runners` namespace has no Running pod and the Control API has no llm row in `queued` or `running`. After the canary, the runner row shows `succeeded`, a pull-request URL, and a model alias `default`. The canary PR's runner report does not mention Claude Code.
- Unit 4: repository search for `@anthropic-ai/claude-code` and `claude -p` under `services/runner` and `charts/axle-hub` is empty. Search for launch client `claude-code` under `services/control-api` is unchanged.
- Unit 5: `coder-dispatch` fixture passes. `tools/operator-kit` diff is empty.
- Rollback drill is the section 8 values revert, not a new image.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 40 LLM, about 8 engineering hours, 1 human hour | Units 1–2 and 4–6 are small code or docs PRs on `litellm/default`. Unit 3's canary is capped at USD 10. Recent failed llm runs spent about USD 5–10 each and often produced no PR; the canary is one run, not a retry loop | 1.5 × (USD 60 LLM) |
| Run cost | USD 0 new always-on. Runner memory request stays 512Mi unless unit 2's image measurement shows the CLI needs more, in which case unit 3's PR says so | Same per-run LiteLLM key and the same `default` alias. The `openclaw` npm install is image size, paid at build, not a new Deployment | no new monthly line |
| Cost avoided | The nine no-PR hub-admin runs in §2, plus C08's `7b554d1c` (about USD 10) and `a2908372` (about USD 8, path policy, not the CLI) | Spend on runs that exit at 120 turns or 1710 s without a PR | — |

## 8. Risks, rollback and open questions

### 8.1 Cutover order

1. Merge this plan. Do not start unit 3 while it is only a draft.
2. Land units 1 and 2. Behavior stays Claude Code even if the new image is built, because the default argv and the fleet command still say `claude`.
3. Wait for in-flight work. A Job already created keeps its image and its `RUNNER_CODER_COMMAND`. Do not delete it, do not shorten `activeDeadlineSeconds`, and do not roll the command out from under it.
   - C08 card `9000000000000001063`: an earlier change is the open PR. Runner `2bad5035` was queued at 2026-10-23 17:05Z to push a review fix onto `site-dev-public-default-3`. If that row is still `queued` or `running`, let it finish. Do not file another C08 runner as the canary. Casey's 16:47Z note on the card already says a further no-PR death goes to a cloud agent, not to a third copy of the same brief.
   - Hub-admin `runners_list` with `status=running` was empty at read time. That list is the hub-admin edge only. Also check hub-agent rows (`POST /api/runners`) and the `runners` namespace for a Running pod.
4. Merge unit 3 (fleet command + digest) in a window with no llm Job `queued` or `running`. Ops-kind Jobs do not exec the coder; they may run through the pin. The next llm Job is the canary in §5 unit 3.
5. After that canary has a pull request, land units 4, 5, and 6. Unit 4 is the point of no return for the image: the next image no longer contains the `claude` binary.

### 8.2 Rollback

- Before unit 4: revert the fleet PR (unit 3). The previous image still has `claude`, and the previous `coderCommand` is the 120-turn argv. In-flight Jobs created after the pin keep the new command until they exit; do not kill a canary that is already committing.
- After unit 4: rollback is a fleet pin back to the last image that still contained both binaries (unit 2's digest) plus the Claude Code `coderCommand`. Do not rebuild `@anthropic-ai/claude-code` ad hoc on a laptop and push it as a pin.
- `runners_create` needs no rollback. The schema does not change.
- The local Mac Studio install is not a rollback path for in-cluster runners. It remains a separate assistant.

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Unit 3 merges while C08's `2bad5035` (or a later Job) is queued | medium / the new command hits a Job that was briefed against Claude Code tool names, or a half-pushed branch | The wait in §8.1. The Job spec is immutable after create, so the check is "no queued and no running," not "no recent pod" |
| `openclaw agent` refuses to run headless in a read-only Job | medium / unit 1 or 2 stops | Stay on the Claude Code image. Unit 3 does not merge. The engine target does not move to the gateway seat to get around a CLI flag |
| Image or memory grows past the Job's 512Mi request | medium / OOM on the canary | Unit 2 records the size. Unit 3 raises the Job request only if the measurement says so, in that same values PR |
| Callers keep pasting `--max-turns` or `ANTHROPIC_MODEL` into briefs | low / wasted run | Briefs are task text. The argv is fleet-owned. `coder-dispatch` does not take a harness flag |
| A later cleanup deletes OIDC client `claude-code` | medium / Casey's local assistant cannot sign in | §2.1 "leave" list. Unit 6's review checks that `operator-contract.json` `launchClients` still contains `claude-code` |
| Two plan PRs (this one and `bc-c461292e`) | low / reviewers read the options note as if removal were still open | This plan is the decision. Close the other plan PR if it opens, without merging it |
| #999 and this plan both edit runner docs | low / a messy docs merge | This plan only adds `docs/plan/remove-claude-code-plan.md`. It does not edit `runner-card-recovery-plan.md` |

Open questions for a human: none. The engine target and the removal are decided. The argv text is unit 1's measurement, not a decision.

## 9. Sources

- `brightwire-ai/axle:services/runner/Dockerfile` — Claude Code npm pin
- `brightwire-ai/axle:services/runner/cloudbuild.yaml` — build arg and smoke `command -v claude`
- `brightwire-ai/axle:services/runner/src/runner.mjs` — default argv, 90 s margin, 1710 s message
- `brightwire-ai/axle:services/runner/src/llm.mjs` — `default` → `sonnet` shim
- `brightwire-ai/axle:services/runner/test/llm.test.mjs` — shim tests
- `brightwire-ai/axle:services/runner/README.md` — documented CLI
- `brightwire-ai/axle:services/control-api/src/runnerllm.js` — per-run key `models`
- `brightwire-ai/axle:services/control-api/src/config.js` — `RUNNER_LLM_MODEL` default `coder`
- `brightwire-ai/axle:services/control-api/src/hub-runners-contract.js` — `runners_create`
- `brightwire-ai/axle:services/control-api/src/hub-runners.js` — `POST /api/hub/runners`
- `brightwire-ai/axle:services/control-api/src/siteprovision.js` — ops runners, not llm
- `brightwire-ai/axle:services/control-api/operator-contract.json` — launch client `claude-code` (leave)
- `brightwire-ai/axle:charts/axle-hub/templates/_helpers.tpl` — Job env `RUNNER_CODER_COMMAND`
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — chart default model `coder`
- `brightwire-ai/axle:charts/axle-hub/tests/test_runners.sh` — claude fixture
- `brightwire-ai/axle:charts/axle-spoke/values.yaml` — `gateway.models.coding: litellm/default`
- `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml` — `agentRuntime.id: openclaw`, `acp.enabled: false`, `plugins.deny` includes `codex`
- `brightwire-ai/axle:services/gateway-image/Dockerfile` — `openclaw@2026.9.5`
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` §8.1–8.2 — 2026-10-19 and 2026-10-20 coding-engine decisions
- `brightwire-ai/axle:docs/runbooks/session-compaction.md` — built-in harness pin, `codex` denied
- The card-first recovery plan — card-first dispatch and `coding-agent` write-back
- `your-org-fleet:hub/values.yaml` — `runners.llm.model: default`, `coderCommand` 120-turn `claude -p`, image pin, timeout comments
- `your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md` — dispatch contract
- `your-org/packs-repo:spoke-base/defaults/personas/engineering/MEMORY.md` — no shell, no GitHub credential
- `your-org/packs-repo:tenants/{tenant-b,tenant-e,tenant-f}/defaults/personas/main/AGENTS.md` — leftover ACP `claude` lines
- `your-org/packs-repo:tools/operator-kit/README.md` — local seat, leave
- Hub-admin `runners_list` and runners-namespace pods, read 2026-10-23
- Planka card `9000000000000001063` comments, read 2026-10-23 — C08 runner history
- Cloud agent `bc-c461292e` — options draft still running; superseded

## Implementation status

- 2026-10-23 — plan drafted (P0 research in the same pass). No product code.
