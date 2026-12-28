# Coding runner parity: benchmark, gaps, and the phase 2 plan

| Field | Value |
|---|---|
| Status | draft, phase 1 (benchmark, gap analysis, one small harness change) |
| Date | 2026-11-10 |
| Card | HUB-RUNNER-PARITY |
| Related | HUB-RUNNER-CAPABILITY (reliability: checkpoint, resume, card budgets, keep in-scope edits, progress comments). An earlier draft (fail closed when VERIFY cannot be run). This plan does not take either of those over |
| Benchmark | `tools/runner-eval` |

## 1. Summary

Parity with Claude Code, Codex, and Cursor's agent is achievable for routine one-repo edits, and it is not what the current Job does on a hard card. The Job already has the boundary those tools do not: a repo-scoped token the coder never sees, an OWNS check, a shrink guard, and a draft pull request opened by the runner rather than the model. The misses are in the loop around the model. On the three cards this effort started from, the loop ended with no branch to resume.

The cheap benchmark is three replay tasks. One harness is capped at **USD 3.50** and **2100 seconds**. A comparison against one baseline is capped at **USD 7.00**. Nothing in this pull request spends that budget.

### Top five gaps

1. **A failed run pushes nothing, and an out-of-scope or shrunken file reverts the whole checkout.** `runLlmTask` calls `revertAll` and the failure path posts `failed` with no commit. That is the reliability card's work. This plan stays out of it.
2. **The coder is not required to reach a green check, and lint is easy to skip.** On current `main` the runner never re-runs VERIFY. The Claude hook allows `node --test` and frozen test scripts. It did not allow frozen lint scripts. OpenClaw does not consult that hook. An open fail-closed VERIFY change runs `npm test` / `npm ci` after the coder exits and reverts the checkout if they fail.
3. **No repo map and no index.** Before the model starts, the only walk of the tree is `discoverTestCommands`. There is no file listing, no code search, and no injected `AGENTS.md`.
4. **One process, no plan step, no read subagents, no compaction settings.** `runCoder` is a single `spawnSync`. The OpenClaw config sets `tools.profile: 'coding'` and does not set compaction or a subagent. Claude has a turn cap. OpenClaw's bound in this image is the process timeout.
5. **`tier: budget` and `tier: premium` do not select a model.** They are stored on the runner row. The harness model changes only when the card's `model_tier` is one `harnessClaim` maps, which today is `review` and the opt-in `max`. `coding` and `plan` leave the chart alias in place.

### What this pull request changes in code

Declared `lint` / `lint:*` / `lint-*` package scripts join the frozen test allow-list. The brief tells the coder it may run them. That is the smallest slice of gap 2 that does not edit `runner.mjs`, the VERIFY grammar in #1398, or the checkpoint path.

## 2. Current state (verified on this tree)

Read from `services/runner` and `services/control-api` on `main` at the time of this plan. The fleet values file is not in this checkout. An October 2026 plan recorded a fleet `coderCommand` of `claude -p` with `--max-turns 120`. Treat that as history, not as a live pin.

| Area | What the code does | Where |
|---|---|---|
| Who starts a hub-admin run | `runners_create` reads a Planka card and posts a runner. The card supplies BRIEF, SCOPE, VERIFY, BUDGET, and OWNS | `docs/runbooks/axle-mcp-hub-runners.md`; `services/control-api/src/card-dispatch.js` `sectionMap`, `parseScope`, `parseBudget`, `parseVerify` |
| What the Job runs | One claim, one checkout, one coder process, then the runner commits and opens the pull request | `services/runner/src/runner.mjs` |
| Default engine | `claude` when `RUNNER_CODER_ENGINE` and `RUNNER_CODER_COMMAND` are unset. The chart leaves `coderCommand` empty and sets `model: coder`, `timeoutSeconds: 1800`, `llm.enabled: false` | `services/runner/src/llm.mjs` `resolveCoderEngine`, `CLAUDE_CODER_COMMAND`; `charts/axle-hub/values.yaml` `runners.llm` |
| OpenClaw engine | `openclaw agent exec` with a per-run config: LiteLLM OpenAI-compatible provider, `tools.profile: 'coding'`, `fs.workspaceOnly: true`, Codex plugin denied. Git commit, git push, and `gh` are wrappers on `PATH` | `services/runner/src/llm.mjs` `OPENCLAW_CODER_COMMAND`, `openclawRunConfig`, `writeDeniedBins` |
| Claude tool gate | `--permission-mode acceptEdits` plus a Bash `PreToolUse` hook. Allowed: `git fetch origin` for this repo, `node --test`, frozen test scripts, `make test`. Push, commit, and `gh` are denied. OpenClaw does not read that hook | `services/runner/src/coder-policy.mjs`; `services/runner/src/llm.mjs` `runCoder` |
| After the coder exits | Path check, shrink check, spend lookup. No test run and no lint run. Empty diff, timeout, non-zero exit, a path outside OWNS, or a shrunken file all fail with no push. The path and shrink failures call `revertAll` first | `services/runner/src/runner.mjs` `runLlmTask`; `services/runner/src/llm.mjs` `revertAll` |
| Turn cap | Claude: `max(120, ceil(timeoutSeconds / 2))`, at most 4000. A 3600s job gets 1800 turns. A 1800s job still kills the coder at 1710s because of the 90s margin | `services/runner/src/llm.mjs` `coderMaxTurns`; `services/runner/src/runner.mjs` `CODER_TIMEOUT_MARGIN_MS` |
| Model | Claim model is `runners.llm.model` unless `task.modelTier` resolves through `harnessClaim`. `coding` and `plan` have `harnessModel: null`, so they keep the chart alias. `max` is the opt-in premium chain. BUDGET `tier` (`budget` or `premium`) is validated and inserted, and the claim block does not read it | `services/control-api/src/runners.js` claim around the `harnessClaim` call and `parseBudgetFields`; `services/control-api/src/model-tiers.js` `MODEL_TIERS`, `harnessClaim` |
| Prompt | `composeBrief` is the task, the paths, the VERIFY lines, and a fixed rule list. No plan step and no second review pass. `.axle/report.md` is optional and is stripped before the commit | `services/runner/src/llm.mjs` `composeBrief`, `takeRunReport` |
| Report back | The Control API can post `## REPORT coding-agent`. That is separate from a progress comment during the run | `charts/axle-hub/values.yaml` `runners.cardReports` |

Hunch, not a measurement: a fleet pin that still sets `RUNNER_CODER_COMMAND` to `claude` would keep the Claude hook in force, so the lint change in this pull request matters there. If the fleet pin is already `openclaw`, the hook does not apply and the lint change is unused until the OpenClaw exec policy grows an allow-list. This checkout cannot see that pin.

## 3. The runs that produced no branch

| Task | What this repo can show | What it cannot show |
|---|---|---|
| CC1, an earlier change | Squash `9f790bb` on parent `90bb8be` adds the billing report, the route, and a large October fixture. The replay task is `extended-cc1` | The parity card says the runner attempts pushed nothing. Those runner ids are not in this repository. A later commit did land |
| ST02 | Unit 2 of `docs/plan/hub-admin-server-tools-plan.md`: `terraform_pr_close`, 409 unless the latest plan summary is all zeros. `docs/plan/runner-card-recovery-plan.md` records runner `35e34479` timed out with `no result within timeout` and no pull request | The tool is not on `main`. There is no gold diff to grade. `extended-st02` is the recovered brief plus a scope check |
| TENANT_A-GKE-RETIRE.1 | Planka card `1902602265693259517`: update fleet pull request 1272's existing branch `agent/tenant-a-gke-retire-spoke`. The card records runner `abbf1412` at 1200s, `9b01614c` at 2700s, and `d19d674c` at 3600s after USD 1.17, none of them pushing. It later records the branch moving to `2bca91a5` by another path | This checkout is axle, so the harness cannot prepare that worktree. `extended-tenant-a-gke-retire` keeps the brief and the owns list. The channel name on the card is not copied here |
| The 1710s / USD 3.81 run | The open fail-closed VERIFY change records the previous attempt: runner `c1663ab8`, `coder timed out after 1710 s (spend so far 3.8139)`, no pull request. 1710 is 1800 minus the 90s margin | That run was the fail-closed VERIFY change, not one of the three cards above |

## 4. Gap analysis

Compared with a Claude Code, Codex, or Cursor session on the same brief. Each row says what this tree does. "Hunch" means the other tool's behavior is the usual product behavior and was not re-measured in this session.

| Mechanism | Hub runner today | Gap |
|---|---|---|
| Agent loop | One child process. Claude loops inside its own CLI until `--max-turns` or the kill. OpenClaw is one `agent exec` until `--timeout` | The runner has no outer loop. It cannot plan, edit, test, and review as separate passes it controls. Hunch: the other tools do |
| Tool set | Claude: edits plus a short Bash allow-list. OpenClaw: the `coding` profile, workspace-only filesystem, and git/gh wrappers. No cluster API and no GitHub token in the child | The allow-list is the right containment. It is also why `npm run lint` was refused on the Claude path (passthrough, and a non-interactive Claude run then denies it). Package installs stay refused. That is deliberate |
| Edit reliability | The CLI edits the worktree. Afterwards `checkShrunkFiles` rejects a placeholder or a large shrink, and `checkChangedPaths` rejects anything outside OWNS or policy. Either one reverts every file | A single bad file destroys the good ones. Cursor and Claude Code leave the rest of the edit. Keeping the in-scope files is the reliability card, not this one |
| Repo map / search | None. The model sees the checkout and the brief | On CC1 (a new module plus a 12k-line fixture) and on a fleet conflict, the model spends the budget finding files. Hunch: Claude Code and Cursor search or index before the first edit. There is no such step in `prepareCoder` |
| Plan then act | No planner call. The brief is the card text plus the standing rules | Hard cards (ST02's new route, the fleet conflict) need a short plan before edits. A prompt line would help and is not sufficient |
| Tests and lint | The coder may run `node --test` and frozen test scripts. This pull request adds frozen lint scripts on the Claude hook. The runner does not run them itself. #1398, if merged, runs only `npm ci` and `npm test`, then reverts the whole tree on failure | `node --test path` is how the cheap tasks are graded, and #1398's grammar would refuse that line if it were a VERIFY command. The cheap cards therefore keep the command in the BRIEF and use prose VERIFY, so dispatch stays valid either way. The external grader is what decides pass or fail |
| Self-review | The model may write `.axle/report.md`. Nothing re-reads the diff before the push | A second pass over the diff, still inside OWNS, is how the other tools avoid the placeholder shrink that fails the run. Not built |
| Context | Claude turn formula above. No compaction config in `openclawRunConfig`. Gateway compaction (`docs/runbooks/session-compaction.md`) is a gateway setting, not a runner setting | A 1710s run can fill the window and keep editing. Hunch: the other tools compact. This image does not configure it |
| Parallel reads | Not in the runner. A card with `runner: subagent` is a different path (`sessions_spawn` from the gateway) and is not the coding Job | Hunch: Cursor and Claude Code fan out read-only searches. Adding that inside the Job needs a containment story, because a child must not inherit a way to push |
| Model routing | See the table in section 2. Premium is `model_tier: max` on the card state, not `tier: premium` in BUDGET | The failed cards that set `tier: budget` did not move to a stronger coder. Whether a stronger alias would have finished them is unmeasured. The benchmark is how to measure it. Do not change the mapping in this pull request |
| Prompt | `composeBrief` is short and specific: paths, no commit, no secrets, no placeholder rewrites | It does not say to search first, plan in a few lines, run the allowed checks, and re-read the diff. Those lines belong in a follow-up that lands after #1398, which edits the same function |
| Failure handling | Timeout, non-zero exit, empty diff, bad path, and shrink all end in `postResult(failed)` and no branch, except the success-path retry that rebuilds a branch this same job already pushed | That matches the three cards. Checkpoint and resume are the reliability card |

## 5. Phase 2, by impact against effort

Effort is the size of the code change, not a calendar. "Stay out" means the reliability card or #1398 already owns the files.

| Order | Change | Impact | Effort | Note |
|---|---|---|---|---|
| 1 | Checkpoint the in-scope diff, resume that branch, and stop reverting good files when one file is bad | Highest. It is why CC1, ST02, and the fleet conflict left nothing to continue | Medium | Stay out. HUB-RUNNER-CAPABILITY |
| 2 | After #1398 merges, let the runner execute the same commands the cheap grader uses (`node --test` on a relative path, frozen `npm run lint`), still fail-closed, still no install beyond a lockfile `npm ci` | High. The model can iterate, and the Job refuses a pull request when the check is red | Small once #1398's grammar exists. Do not fork `verify-commands.mjs` in parallel | Blocked on #1398 |
| 3 | A capped repo map in the brief: top-level tree plus the files under OWNS, a few hundred lines, built before `runCoder` | High on CC1 and any card that names a plan section instead of a file | Small | Safe after the brief text in #1398 settles. Do it in `composeBrief`'s caller so the map is data, not a new tool |
| 4 | Standing rules: search, plan in a few lines, run the allowed checks, re-read the diff against OWNS. No second model call yet | Medium | Small prompt | Same timing as 3. A second model call is a later, separate change |
| 5 | OpenClaw compaction and an exec allow-list equivalent to the Claude hook, including the lint scripts from this pull request | High if the fleet engine is OpenClaw. Unused if it is still Claude | Medium, and the OpenClaw flags need a spike against the pinned `openclaw@2026.9.5` | Hunch until that spike prints the flags |
| 6 | Read-only subagents inside the Job | Medium on wide searches | Medium, and easy to get wrong | Only after 5. Children get no token, no push, and the parent's OWNS |
| 7 | Map BUDGET `tier: premium` to a harness model when `budget_usd` can pay for it | Medium, and only if the cheap suite shows the default alias losing | Small code, a product choice | Do not do it on a hunch. `model_tier: max` already exists for an explicit ask |
| 8 | Run this benchmark on the hub runner and on one baseline, cheap suite only | The decision. Without it, "parity" stays a story | One dispatch per task per harness, inside the USD 3.50 cap | After 1 is on main, otherwise the hub side still dies without a branch |

## 6. What landed in phase 1

- `tools/runner-eval` and the six fixtures. `check` and the unit tests grade a synthetic worktree. `prove` checks the three cheap oracles against git history and does not call a model.
- This document.
- Frozen lint scripts on the Claude hook, and one sentence in the brief. `runner.mjs` is untouched, so a checkpoint change can land beside it. `composeBrief`'s rule list is untouched apart from the sentence `testRule` already owned, which sits above the hunk in #1398.

Containment is unchanged. The lint script body and its `pre`/`post` hooks are frozen at discovery, the same way test scripts are. A script the coder adds or edits is not allowed. Push, commit, `gh`, and package installs stay refused. Hub dispatch is still card-only, draft pull request, no merge.

## 7. Cost of a real run

| Run | Card budget cap | Wall cap | When it spends money |
|---|---|---|---|
| Cheap suite, one harness | USD 3.50 (1.00 + 1.00 + 1.50) | 600 + 600 + 900 seconds | Only `baseline --run` or a real `runners_create` of those cards |
| Cheap suite, hub plus one baseline | USD 7.00 | Twice the wall, unless the two harnesses run together | Same |
| `extended-cc1` | USD 3.00, plus a local `npm ci` | 1200 seconds | Opt-in. The original unit was estimated far above this cap. The cap is the point |
| `extended-st02`, `extended-tenant-a-gke-retire` | USD 2.00 each in the fixture | 900 seconds each | Not a fair behavioral score. Scope only |

`python3 -m runner_eval check` and the unit tests spend nothing. `prove` spends nothing but needs Node and the git objects for the three gold commits.

## 8. Is parity achievable?

Yes, for the cheap suite's shape: one to three files, a unit test with no install, a checkout the model can hold. The Job's containment is an advantage, not a tax, once a timed-out run leaves its branch and the coder can run the test that is already failing. That is orders 1 and 2. This pull request does not demonstrate it. It makes the demonstration cheap enough to run.

No, not from prompt edits alone, for CC1, ST02, or the fleet conflict. Those need a map, a run that survives a timeout, and a check the runner itself executes. The fleet task also needs the other repository and a conflict update of an existing branch, which the runner can already check out when SCOPE names `branch` and `pr`, and which still died on the clock. Model choice is unmeasured. Order 7 waits on the cheap suite's numbers.

Hunch: the default alias will lose some cheap tasks to a frontier baseline and win some, and the gap will be smaller than the gap on CC1. That is the reason the cheap suite exists.
