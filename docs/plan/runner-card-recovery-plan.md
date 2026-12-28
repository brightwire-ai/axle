# Runner card recovery: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Hub-admin assistant, for Casey (requested 2026-10-23) |
| Reviewer(s) | Gabriela — Reviewer (routine `docs/**`); Casey marks the PR ready |
| PRD | none: extends the shipped spoke-project-workflow cards C60, C63 and C20. No new PRD |
| Date | 2026-10-23 |
| Cost estimate | dev: USD 85–140 LLM, about 13–18 engineering hours, 1 human hour · run: no new always-on model (section 7) |

## 1. Summary

Hub work handed to a coding runner is recorded on the runner row and then dropped on the way back to the Planka card. The Control API already posts a `## REPORT coding-agent` on every state change, and that post is turned on, but on the hub every attempt since 2026-10-21 has failed with Planka `404 Card not found`. The hourly sweep then treats the card as silent. It cannot see the runner, because it joins on `ticket` and the card link lives in `card_id`, and the stall turn it wakes is limited to Planka tools. The turn escalates to the EPIC human. Dropped work lands in Casey's queue.

This plan makes the existing server-side write-back succeed, teaches the sweep to resolve `NO_REPORT`, `OVERDUE` and `CODER_FAILED` from runner and pull-request state, and adds a bounded recovery ladder that retries once from the card plus the runner's recorded state, then hands off to the board owner, and mentions the EPIC human only after that. A report that names another card's runner stops counting as progress. The behavior lives in the Control API and the Planka module, so a tenant that runs those gets it without a pack change.

Casey, 2026-10-23, after the first draft of this plan: the Planka card is the single source of truth for the brief. Dispatch becomes card-first for both coding runners and gateway sub-agents. The brief, scope, verify steps and budget live on the card. The dispatch passes only the card reference. The Control API builds the run from the card. The run posts start, PR, failure or timeout, and spend back to that same card. A dispatch with no card is refused. It is not auto-created. Section 4.4 is that requirement. It replaces the earlier answer that cardless ops creates stay valid.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Write-back exists | `RunnerReporter` posts `## REPORT coding-agent` on `queued`, `running`, `succeeded` (PR url and sha), `failed` (error and log tail) and `timed-out`. No card: the call returns and writes no audit. A gateway or Planka error is audited as `runner.report-failed` and does not fail the runner. | `brightwire-ai/axle:services/control-api/src/reporting.js` |
| Write-back is on | `RUNNER_CARD_REPORTS` defaults to true. The reporter is constructed whenever the tenant JWT signer exists. The hub chart leaves `runners.cardReports.enabled` at that default, persona `coding-agent`. Fleet hub values keep the chart default. | `brightwire-ai/axle:services/control-api/src/config.js`; `brightwire-ai/axle:services/control-api/src/server.js`; `brightwire-ai/axle:charts/axle-hub/values.yaml`; `your-org-fleet:hub/values.yaml` |
| Gateway admits the persona | Hub `governedGateway.tenants.hub.personas` includes `coding-agent`. Tool policy is per tenant, not per persona; `planka_create_comment` is tier `write`. | `your-org-fleet:hub/values.yaml`; `brightwire-ai/axle:services/governed-gateway/src/policy.ts`; `brightwire-ai/axle:charts/axle-hub/files/mcp/planka/tools.yaml` |
| The persona cannot see hub cards | The identities hook creates a `coding-agent` user. Standing hub projects name `main`, `engineering`, `reviewer`, `diego-deployment`, `mateo-reliability`, `miguel-model-ops` and `sonya-support` as managers. `coding-agent` is not among them. In Planka 2.1 only a board member can edit a card, and a user without a seat gets HTTP 404 on a shared board. New boards add `main`, `engineering` and `reviewer` only. | `brightwire-ai/axle:modules/planka/chart/scripts/identities.sh`; `brightwire-ai/axle:modules/planka/chart/scripts/projects.sh`; `your-org-fleet:bootstrap/values/hub-boards.yaml`; `brightwire-ai/axle:services/mcp/planka/src/server.ts` (`DEFAULT_BOARD_EDITORS`) |
| Live posts fail closed | From 2026-10-21 through this audit, `runner.reported` on slug `hub` is empty. `runner.report-failed` is the whole history, actor `coding-agent`, error `Planka HTTP 404` / `Card not found`, with the runner's own `cardId`. Examples: `e57f3c6f` `succeeded` on card `1890824331882137425` (CN03); `35e34479` `timed-out` on `1891541822233118199` (ST02); `db02d581` `succeeded` on `1890265520163259501` (C08). | Hub audit `GET /api/tenants/hub/audit`, events `runner.reported` and `runner.report-failed`, from 2026-10-21, read 2026-10-23 |
| Cards show seat prose only | C08, CN03 and ST02 have `## DISPATCH` and `## REPORT` from `casey`, `carlos` and `engineering`. None start with `## REPORT coding-agent`. CN03's 06:13Z sweep said it could not see runner or PR status and moved the card to Human Review after `e57f3c6f` had already opened agent-packs PR 281 at 00:28Z. ST02's 06:14Z turn posted `## DECISION NEEDED` at Casey for `35e34479`, which had timed out at 00:13Z with `no result within timeout`. | Planka comments on those three card ids, read 2026-10-23 |
| Sweep join ignores `card_id` | `runnersFor` selects `id, status, ticket, title, completed_at` for terminal rows. `linkedRunners` matches `ticket` to the card id or the `card-state` card number. Hub creates store the link in `card` / `card_id` and leave `ticket` empty unless the caller set it. CN03 fired `NO_REPORT`, not `STOPPED_NO_REPORT`, after those runners had ended. | `brightwire-ai/axle:services/control-api/src/sweep.js` (`linkedRunners`, `runnersFor`, `evaluateBoard`); `brightwire-ai/axle:services/control-api/src/runners.js` (`validateCardFields`, insert) |
| Stall turn is Planka-only | Act mode on the hub is live. A fresh recoverable finding creates one `run-turn` whose tool list is `planka_get_card`, `planka_list_comments`, `planka_board_summary`, `planka_create_comment`, `planka_move_card`, `planka_update_card`, `planka_create_card`. The message tells that turn to re-dispatch. The third finding on a card (`maxFindingsPerCard` 2) moves it to Human Review and writes `@<epic human> this needs you`. A card already in Human Review, or with `owner_type: human`, gets action `stop` and no turn. | `brightwire-ai/axle:services/control-api/src/sweep.js` (`TURN_DEFAULTS`, `renderTurnMessage`, `renderSweepComment`, `isHumanGate`); `your-org-fleet:hub/values.yaml` (`sweep.tenants.hub.mode: act`) |
| Escalation does not clear | Findings count for 30 days. Cost warnings are excluded. A human answer, an in-flight runner, or a merged blocker PR does not reset the count. `OVERDUE` fires on any non-Done list. `HUMAN_NO_MENTION` looks at the latest comment, so a reply that does not `@` someone makes the next tick fresh again and, past the third finding, mentions the EPIC human. C08 was pinged that way after an earlier change had merged and again while runner `7b554d1c` was inside its wall clock. The `stalled` label is text in the comment. Act mode does not call `planka_add_label`. | `brightwire-ai/axle:services/control-api/src/sweep.js` (`priorFindings`, act-mode write loop); C08 comments from 2026-10-21 18:26Z through 2026-10-22 12:14Z |
| Card is a label, brief is inline | `runners_create` requires `repo`, `title`, `body`, `reason` and `task` (`ops` or `llm` with `brief` and optional `verify`). `card` is optional. `budget_usd`, `timeout_seconds`, `tier` and `owns` travel on the same request. The runner row stores those fields. The claim returns them. The runner image never calls Planka. `composeBrief` labels verify and OWNS "from the card" but copies `claim.task.brief`, `claim.task.verify` and `claim.paths.owns`. The only card read at create is the C72 Human Review check for hub topology owns. | `brightwire-ai/axle:services/control-api/src/hub-runners-contract.js`; `brightwire-ai/axle:services/control-api/src/runners.js` (`validateCardFields`, `claim`, `refuseHubTopologyOwns`); `brightwire-ai/axle:services/runner/src/runner.mjs`; `brightwire-ai/axle:services/runner/src/llm.mjs` (`composeBrief`) |
| Gateway sub-agents take an inline task | A persona starts a child with `sessions_spawn` and a task string. A bounded `run-turn` cannot name `sessions_spawn` or `sessions_send`. `run-turn` already requires `cardId`, and it also requires a caller-supplied `message`. Sub-agent spend is tagged `job:subagent` and is not posted to a card. | `brightwire-ai/axle:services/control-api/src/directives.js` (`PEER_TOOL_RE`, `validateRunTurnParams`); `brightwire-ai/axle:services/control-api/src/spend.js`; `brightwire-ai/axle:docs/prd/reviewer-seat-prd.md` |
| Cardless ops creates exist | `card` parses when present and is otherwise null. Hub runner creates pass `card` through only when the caller set it. Ops runners with no card are normal today (fleet pin edits in the same hub-admin list). Section 4.4 refuses them. | `brightwire-ai/axle:services/control-api/src/runners.js` (`validateCardFields`); `brightwire-ai/axle:services/control-api/src/hub-runners-contract.js` |
| Timeout row drops the card columns | The timeout update's `RETURNING` list has no `card` or `card_id`. The reporter then sees only `body`. A body without the card URL skips the post and writes no audit. The ST02 timeout still attempted a post (the body contained the URL) and 404'd. | `brightwire-ai/axle:services/control-api/src/runners.js` (`Runners.sweep`); `brightwire-ai/axle:services/control-api/src/reporting.js` (`extractCardRef`) |
| Spend is not on the report | The comment records `budget_usd`. `complete` fires the reporter before `settleLlmKey` stores `keySpendUsd`. | `brightwire-ai/axle:services/control-api/src/reporting.js`; `brightwire-ai/axle:services/control-api/src/runners.js` (`complete`, `settleLlmKey`) |
| Card-state has no runner fields | `card-state.v1` is `additionalProperties: false` and has no runner, PR or spend field. `status` must be one of the list names. The schema text says the sweep flags a status/list mismatch. `evaluateBoard` does not. The reporter does not call `patchStateBlock`. | `your-org/packs-repo:schemas/card-state.v1.json`; `brightwire-ai/axle:services/control-api/src/sweep.js` (`patchStateBlock` is used for EPIC `window_spend_usd` only) |
| Any `## REPORT` resets the clock | Shape detection is the heading `## REPORT`. Kind is the next word, so a seat's `## REPORT progress` counts. A report about another runner on this card also counts. C08 comment `1890800778885465782` (engineering, runner `85a19ead`, subscription cooldown) is that case. | `brightwire-ai/axle:services/mcp/planka/src/summary.ts` (`commentShape`); C08 comments |
| Runner endings | Of the newest 20 hub-admin runners, 9 ended `failed` or `timed-out` with no PR. Errors seen: `coder timed out after 1710 s`, `no result within timeout`, `Reached max turns (120)`. CN03 and ST02 were each re-dispatched on the same branch and brief; CN03's later narrower brief (`e57f3c6f`) succeeded. There is no cloud-agent client in the Control API. | Hub-admin `runners_list` (requester prefix `human:`), newest 20, read 2026-10-23; `brightwire-ai/axle:services/control-api/src` has no cloud-agent call |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does a runner-to-card write-back already exist? | A plan that builds a second writer will race the first. | Yes. C63 `RunnerReporter` runs on create, claim, complete and timeout. It is enabled on the hub. It does not land: every hub attempt in the audit window is `runner.report-failed` with Planka 404. | answered |
| Q2 | Why 404 if the card exists for Casey and Carlos? | The fix is membership or a wrong id, and those are different changes. | The audit `cardId` matches the card that `planka_get_card` returns for the hub-admin session. `coding-agent` is not a manager or board editor on standing hub projects. The module documents that a user without a seat gets HTTP 404 on a shared board. | answered |
| Q3 | Can the sweep already see runners? | "Give the sweep an API token" may be the wrong fix. | The sweep reads the `runners` table in-process. It selects `ticket` and not `card_id`, so card-linked hub runners look absent. The model turn is the part with no runner or PR tool. | answered |
| Q4 | Does `card-state.v1` have a place for runner, PR and spend? | Writing those keys makes the block invalid. | No. `additionalProperties` is false. Status may change only to a value that matches the list the card is moved to. Runner, PR, sha, error and spend belong in the `## REPORT` comment. | answered |
| Q5 | Is there a server primitive for a Cursor cloud agent? | The recovery ladder should not invent a vendor client inside this plan. | No call site in `services/control-api/src`. Rung 2 is a deterministic handoff comment the board owner can give to a cloud agent. Whether the server should call Cursor itself is the open question in section 8. | answered |
| Q6 | Must every runner carry a card? | Fleet pin runners in the same list have `card: null` and are legitimate today. | The first draft said no, except card-scoped creates. Casey's later requirement closes that: every coding-runner dispatch and every gateway task sub-agent dispatch carries a card, and the card holds the brief. Section 4.4. | answered |
| Q7 | What happens to a dispatch with no card, and where does a gateway sub-agent get its task? | Auto-creating a card still needs the brief on the request. An inline `sessions_spawn` task is a second copy of the brief. | Refuse. Do not auto-create. The caller writes the card first, then dispatches the card reference only. The Control API reads the card and builds both the coding-runner claim and the gateway sub-agent task. A missing card is 400. | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/control-api/src/reporting.js` — report body, skip-without-audit when no card, fire-and-forget on Planka errors.
- `brightwire-ai/axle:services/control-api/src/runners.js` — card parsing, reporter calls, timeout `RETURNING`, spend settlement after the report, claim payload.
- `brightwire-ai/axle:services/control-api/src/hub-runners-contract.js` — `runners_create` takes the brief inline and an optional `card`.
- `brightwire-ai/axle:services/runner/src/runner.mjs`, `llm.mjs` — the runner claims the inline brief and does not read or write Planka.
- `brightwire-ai/axle:services/control-api/src/directives.js` — `run-turn` requires `cardId` and a caller `message`; `sessions_spawn` is not a bounded-turn tool.
- `brightwire-ai/axle:services/control-api/src/spend.js` — sub-agent spend is `job:subagent`, not a card post.
- `brightwire-ai/axle:services/control-api/src/sweep.js` — rule table, runner join, turn tools, escalation copy, finding counter.
- `brightwire-ai/axle:services/control-api/src/server.js`, `config.js` — reporter wiring and the default-on flag.
- `brightwire-ai/axle:services/mcp/planka/src/summary.ts`, `server.ts` — comment shapes; default board editors.
- `brightwire-ai/axle:modules/planka/chart/scripts/identities.sh`, `projects.sh` — `coding-agent` user versus board membership.
- `brightwire-ai/axle:charts/axle-hub/values.yaml`, `files/mcp/planka/tools.yaml` — card reports on; comment tool tier.
- `brightwire-ai/axle:services/governed-gateway/src/policy.ts` — persona allow-list is not a per-tool deny for this persona.
- `your-org-fleet:hub/values.yaml`, `bootstrap/values/hub-boards.yaml` — hub sweep mode `act`; `coding-agent` on the gateway roster; project managers omit `coding-agent`.
- `your-org/packs-repo:schemas/card-state.v1.json` — closed schema, no runner fields.
- Hub audit and the three cards named in section 2, read 2026-10-23.

### 3.3 Findings that change the plan

- Section 4.1 is a membership and completeness fix for C63, not a new comment writer. A second writer would still 404 until `coding-agent` is a board editor.
- Section 4.2 reads `card_id` and pull-request state inside the sweep process. It does not add `GET /api/runners` to the model turn. Waking that turn is what asks Casey a question the database already answers.
- Section 4.3 does not resubmit a copy of the brief from the runner row. The live same-brief re-dispatches timed out again. The one retry is built from the card plus the runner's recorded state. A second identical card hash does not start another run.
- Section 4.4 is Casey's card-first requirement. It supersedes the first draft's rule that cardless ops creates stay valid. The brief stops traveling on `runners_create` and on gateway sub-agent spawn.
- Section 4.5 patches `status` only together with a list move. Stuffing runner fields into the JSON block would fail the schema.
- The hypothesis that runners never write is the observable result. It is not the code path. The path runs, audits the failure, and the sweep never reads `runner.report-failed`.

### 3.4 Exit

plan_ok. Q1–Q5 are answered from code, fleet values and the hub audit. Q6 and Q7 are answered by Casey's card-first requirement in section 4.4. The cloud-agent vendor call stays an open question and does not block the ladder.

## 4. Target design

```mermaid
flowchart TD
  endNode[Runner reaches a terminal state] --> report[Post REPORT as coding-agent and mirror status to the list]
  report --> known{Sweep can see card_id and PR}
  known -->|succeeded with open PR| qa[Move to QA, status qa, no human ping]
  known -->|in flight| quiet[No NO_REPORT turn and no @human]
  known -->|recoverable failure, no prior retry| once[One retry built from the card plus the runner state]
  known -->|policy or path rejection| owner[Handoff comment to the board owner, no @human]
  once -->|second no-PR ending| owner
  owner -->|owner silent past the human-wait threshold| human[Mention the EPIC human]
```

### 4.1 Make the existing write-back land

`coding-agent` becomes a board editor, not a project manager, on every board the Planka projects hook converges, by the same "always include coding-agent" pattern the identities hook already uses for the user. `DEFAULT_BOARD_EDITORS` gains `coding-agent`, so a board created from the template or `planka_create_board` gets the seat without a fleet edit. Spokes pick this up on the next module sync. Hub standing projects pick it up because they already run that hook.

After the seat exists, `RunnerReporter` stays the only terminal-state writer. Changes in `reporting.js` and `runners.js`:

- The timeout `RETURNING` clause includes `card`, `card_id`, `ticket` and `pr`. A skip because no card is audited as `runner.report-skipped`.
- Settle the LiteLLM key, or read the spend the runner already returned, before the terminal comment. The comment carries `spend_usd` (actual) and `budget_usd` (cap), the error class, and on success `pr.url`, `pr.number` and `pr.sha`.
- The comment's first line stays `## REPORT coding-agent`, then `runner: <full id>` and `card: <card id>`, so a later check can bind the comment to one row.
- On `succeeded` with a PR, move the card to QA and patch `status` to `qa` when the card is still in Backlog, Ready or In Progress. On a recoverable failure, leave the list at In Progress and do not set `blocked` yet (section 4.3). On a non-recoverable failure, move to Blockers and set `status` to `blocked`.
- Do not add keys the schema rejects. `patchStateBlock` is the writer, and it replaces the first fenced JSON object in place.

### 4.2 The sweep resolves runner and PR state before it wakes anyone

`runnersFor` selects `card_id`, `status`, `pr`, `completed_at` and a short error class, including `queued` and `running`. `linkedRunners` matches `card_id` to the Planka card id, and keeps the current `ticket` match for older rows.

For a linked `succeeded` row with a PR, the sweep asks the GitHub App (the client `Reviews` and `Runners` already use) whether that pull is open, merged or closed. No model call.

Rule changes in `evaluateBoard`:

| Situation | Rule behavior |
|---|---|
| Linked runner `queued` or `running` | `NO_REPORT` does not fire. `OVERDUE` may comment and does not mention the human. |
| Linked terminal row and a `## REPORT coding-agent` for that runner id newer than `completed_at` | `STOPPED_NO_REPORT` does not fire. |
| Linked `succeeded` PR open, card still In Progress or Human Review | Server moves the card to QA and patches `status`. No turn. |
| Linked `succeeded` PR merged | Do not escalate. The card's escalation count is cleared (section 4.3). |
| `runner.report-failed` newer than the last successful report | The finding detail says the write-back failed. It does not ask a human whether the runner exists. |

The Planka-only turn is not given runner tools. Once the table above is in the sweep, that turn is not dispatched for these cases. `OWNS_OVERLAP` and a real unanswered human gate still mention the EPIC human.

### 4.3 Recovery ladder

State on the runner row, or a small `runner_recovery` record keyed by `(slug, card_id, card_hash)`: attempt count and error class. `card_hash` is the normalized `BRIEF`, `SCOPE`, `VERIFY` and `BUDGET` sections. Classes:

- Recoverable: `no result within timeout`, `coder timed out`, `Reached max turns`.
- Not recoverable: path-policy revert, workflow-permission rejection, placeholder refusal, any 4xx from create.

Ladder, enforced in the Control API for every tenant:

1. Post the report (section 4.1) on the same card the run was built from.
2. Recoverable, and this card has no recovery attempt yet: the sweep re-dispatches once. The call passes the card reference and the runner's recorded state (id, status, error class, spend, attempt, PR url and number when present). It does not pass a brief. The Control API rebuilds the run from the card (section 4.4) and appends a "Previous run" block from that state so the child sees the error. The budget cap is the minimum of the card's budget and a cap strictly below the failed run. If the card's brief hash equals the failed run's hash, this one retry is still allowed, because the runner state is the new context. A further create with that same hash returns 409. If the rebuild fails, or the new run ends with no PR, go to rung 3. The sweep does not wake a model turn to write a replacement brief.
3. Second no-PR ending, a missed recovery turn, or a non-recoverable class: one deterministic handoff comment on the card for the board owner (EPIC `owner`, which on the hub is `main`). The comment contains the runner id, error class, spend, PR if any, and the line `edit the card before dispatching again`. It does not `@` the EPIC human. The owner may edit the card and dispatch the card reference, or hand the comment to a Cursor cloud agent. This plan does not add a Cursor client. A create whose card hash is still the failed hash returns 409.
4. The EPIC human is mentioned only when the handoff has had no owner comment for `humanWaitBusinessDays`, or the failure is a red-class merge or a policy change that only that human can approve.

Escalation count (`priorFindings`) resets when any of these happen: a linked runner is `queued` or `running`, a linked PR merges, or a human comment is newer than the last `@human` sweep comment. `HUMAN_NO_MENTION` does not treat the sweep's own ping, or a reply to a ping that the human already answered, as a new stall.

### 4.4 Card-first dispatch

The card is the single source of truth for the brief. This applies to coding runners (`POST /api/runners`, `POST /api/tenants/:slug/runners`, `POST /api/hub/runners` / `runners_create`) and to gateway task sub-agents. A channel-post spawn (`sessions_spawn` with `channelPost: true` and no task brief) is not a briefed run and stays as it is.

**No card: refuse.** A dispatch with no card returns 400 `dispatch requires a card`. The handler does not create a card. Auto-create is the wrong default: filling a new card would require the brief, scope, verify steps and budget on the request, so the request would still be the source of truth. The caller writes the card first with the existing Planka tools (`planka_create_card`, then the description), then dispatches. Fleet-pin ops that today omit `card` are refused until they have a card. That is an intentional break with the current optional field.

**What the dispatch carries.** The body is the card reference only: `card` as an `https://<boards host>/cards/<id>` URL. `title`, `body`, `reason`, `task`, `budget_usd`, `timeout_seconds`, `tier` and `owns` on the request are 400. A card URL that appears only in prose, with no `card` field, is 400. The audit reason is `dispatched from card <id>`.

**What the card holds.** These are description sections, not new `card-state.v1` keys (`additionalProperties` is false; section 2). The Control API reads the card with the same Planka client the C72 check uses, and rejects the dispatch with 400 if a required section is missing or unreadable.

```
## BRIEF
<the task the run carries out>

## SCOPE
repo: owner/name
base: main
owns:
- path/**
agent: engineering

## VERIFY
- <one check per line>

## BUDGET
budget_usd: 8
timeout_seconds: 900
tier: budget
runner: coding
```

`BRIEF` is required. `SCOPE.repo` is required when `runner` is `coding` or omitted. `owns` is optional; an empty list means the repository policy paths only, as today. `VERIFY` is optional. `BUDGET.budget_usd` is required for an llm coding run and for a sub-agent. `timeout_seconds` and `tier` stay optional inside today's bounds. `runner` is `coding` (default) or `subagent`. `agent` is the persona that owns a sub-agent; a coding run uses the existing requester. The PR title is the first non-empty line of `BRIEF`, trimmed to the existing 120-character title cap.

**Coding runners.** The Control API builds the runner row and the claim from those sections: `task.brief`, `task.verify`, `owns`, `budget_usd`, `timeout_seconds`, `tier`, `repo`, `base` and `title`. The runner image still does not receive a Planka credential. The claim no longer depends on an inline brief. Start (`queued` and `running`), PR (`succeeded` with url, number and sha), failure, timeout and spend are the `## REPORT coding-agent` comments in section 4.1, posted to this card.

**Gateway sub-agents.** The same dispatch with `runner: subagent` does not create a runner Job. The Control API builds the child task from `BRIEF`, `SCOPE`, `VERIFY` and `BUDGET`, plus the "Previous run" block when section 4.3 is retrying, and starts the child through a sidecar directive. The caller does not supply a task string. `sessions_spawn` and `sessions_send` stay forbidden on a bounded `run-turn`. A persona that spawns a task sub-agent directly, with an inline task and no card, is refused at the gateway tool policy in the same change. The child posts through the same reporter path: start, PR when the child opened one, failure, timeout and spend, on this card. The report heading is `## REPORT <persona>`, with `runner: subagent:<id>` and `card: <card id>`. Spend is the child's recorded cost, not only the `job:subagent` tag.

The recovery ladder in section 4.3 is this dispatch. It never copies `task.brief` off the failed row.

### 4.5 Wrong-card guard

`commentShape` gains an optional runner id parsed from a `runner:` line or a backticked 8-character id. In `evaluateBoard`, a `## REPORT` whose runner id resolves to a different `card_id` does not reset `NO_REPORT` or satisfy `STOPPED_NO_REPORT`. The sweep posts one `## SWEEP WRONG_CARD` naming the runner id and the card id that owns it. No model, no `@human`. The server reporter never posts to a card other than the row's `card_id` (already true once the post succeeds).

### 4.6 What this plan does not do

- It does not add a second report format. Seats may still write `## REPORT progress`. Only `## REPORT coding-agent` or a sub-agent `## REPORT <persona>` plus a matching runner id satisfies the stall rules.
- It does not auto-merge, move a card to Done, or widen runner path policy.
- It does not change spoke pack skill text in this repository. `coder-dispatch` and any skill that still sends an inline brief will receive 400 until a follow-on agent-packs change sends only the card reference. The server no longer depends on the seat to mirror terminal state.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | `coding-agent` board editor in the projects hook and `DEFAULT_BOARD_EDITORS`, with a chart test that a converged board membership includes that user and not a project-manager grant | coder | — | Chart test asserts the editor and refuses a project-manager post for `coding-agent`. A hub card read as that persona returns the card, not 404 | none: module hook and chart test; hub proof is unit 2 | USD 15, 2 h |
| 2 | Reporter completeness: timeout columns, skip audit, spend before the terminal comment, QA move on success, Blockers move on non-recoverable failure, `status` patched to the list | coder | 1 | `reporting` and `runners` tests cover each terminal state, the skip audit, and a 404 that still audits `runner.report-failed`. Live: one hub runner's card shows `## REPORT coding-agent` with PR or error and `spend_usd`, and `runner.reported` has a row | human: Casey — open the card after one hub runner ends and confirm the comment author is `coding-agent` | USD 20, 3 h |
| 3 | Sweep joins `card_id`, reads PR state, and applies the section 4.2 table. No new tool on `TURN_DEFAULTS` | coder | 2 | `sweep.test.js`: a `card_id` match fires `STOPPED_NO_REPORT` only when the coding-agent report is absent; an in-flight runner suppresses `NO_REPORT` and the `@human` line; a succeeded PR moves QA without a directive | none: Control API unit tests; the hub sweep is the same process | USD 20, 3 h |
| 4 | Recovery record, one card-only retry that includes the runner's state, 409 on a further create with the same card hash, owner handoff, escalation reset | coder | 3, 6 | Tests: the retry body has no brief and the built task contains the card sections plus the previous error; a third create with the same card hash is 409; a changed card hash is accepted; the second no-PR ending writes the owner handoff and does not mention the EPIC human; a human comment newer than the ping suppresses the next `@human` | none: same sweep process on every swept tenant | USD 25, 3 h |
| 5 | Wrong-card parse and `WRONG_CARD` finding that does not reset stall clocks | coder | 3 | A fixture comment naming another card's runner does not clear `NO_REPORT` and produces one `## SWEEP WRONG_CARD` | none: unit test | USD 8, 1 h |
| 6 | Card-first dispatch for coding runners and gateway sub-agents: card reference only, build from `BRIEF` / `SCOPE` / `VERIFY` / `BUDGET`, 400 with no card and no auto-create, sub-agent directive and the same start / PR / failure / timeout / spend posts | coder | 1 | Tests: an inline `task.brief` or a missing `card` is 400 and creates no row and no card; a card with those four sections builds a coding-runner claim whose brief equals the card; `runner: subagent` builds a child task and posts start and a terminal report, including spend, on that card id; a failed card read does not create a run | none: Control API tests. A hub proof is one coding runner and one sub-agent whose card text is the only brief | USD 35, 5 h |

## 6. Verification and acceptance

- Unit tests in `services/control-api/test/reporting.test.js`, `runners.test.js` and `sweep.test.js`, plus the Planka chart test from unit 1. `npm test` in `services/control-api`.
- Card-first: a create with `task.brief` and no `card` is 400, creates no runner row, and creates no Planka card. A create whose body is only `card` builds `task.brief`, verify, owns and budget from the card sections. A `runner: subagent` card starts no runner Job and posts start and a terminal report on that card.
- Audit query, slug of the tenant, over the day after deploy: every `runner.succeeded`, `runner.failed` and `runner.timed-out` whose row has a `card_id` has a later `runner.reported` for that id and state, and the terminal comment includes `spend_usd`. `runner.report-failed` with `Card not found` is zero. The same query for a gateway sub-agent dispatch shows start and a terminal report on its card.
- Time to recover: for a recoverable no-PR ending, the next run on that card is built from the card plus the failed runner's state, or the owner handoff comment exists, before the following hourly sweep. Casey is not the addressee of that first comment. The retry request does not contain a brief.
- Wrong card: a `## REPORT` whose runner id belongs to another `card_id` is paired with `## SWEEP WRONG_CARD` and the stall clock does not move.
- Stale ping: a card with a linked `queued` or `running` runner, or a human comment newer than the last `@human` sweep, gets no new `@<epic human> this needs you` line.
- Reviewer opens this plan, the test names above, and one hub card that finished after unit 2.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 85–140 LLM, 13–18 engineering hours, about 1 human hour to sync the hub Planka module and mark this plan ready | Units 1–6. C63 was estimated at USD 25 for the writer that already shipped. Unit 6 adds the card read and the sub-agent dispatch on top of the sweep join and one recovery path | 1.5 × |
| Run cost | USD 0 for the sweep (still no model). One retry per recoverable failure, built from the card, budget below the failed run, at most one per card hash before the owner edits the card | Replaces repeated Planka-only stall turns and the human time those turns pull in | One retry; no second identical card hash |
| Cost avoided | The repeated no-PR runs in the newest 20 hub-admin runners (9 endings, several same-brief re-dispatches at USD 8–12 each) and the human queue those cards entered | Section 2 runner list | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| `coding-agent` as editor can comment on every converged board | Medium / low | Editor, not project manager, and not a manager of the project. The reporter posts a fixed shape. Rollback: remove `coding-agent` from the editor list and from `DEFAULT_BOARD_EDITORS` |
| QA move on success surprises a card that was in Human Review for a policy reason | Medium / medium | Move to QA only when the linked row `succeeded` and the PR is open, and the list is Backlog, Ready, In Progress or Human Review. A Blockers card waiting on a policy change is not moved |
| The sweep's own retry fails closed (card unreadable, policy rejection) | Medium / medium | The failure is audited and rung 3 still writes the owner handoff. The retry does not depend on a persona holding `runners:create`. Rollback of unit 4 leaves the report and the sweep join in place and stops automatic re-dispatch |
| Brief-hash normalization rejects a legitimate retry that only fixes a typo | Low / low | The one automatic retry is allowed on an unchanged card because the runner state is new context. After that, the owner edits the card. A real edit changes the hash. The 409 body names the previous runner id |
| Callers that omit `card` today, including fleet-pin ops, start failing at 400 | High / medium | Intended. The error tells them to write the card first. Rollback of unit 6 restores the optional `card` field and the inline brief. Units 1–3 and 5 still stand |
| A sub-agent directive can run a child the pack did not allow to spawn | Medium / medium | The directive is server-built from the card, on the card's `agent`, with the card's budget and timeout. It is not a caller-supplied task. Rollback: accept only `runner: coding` |
| Schema drift if a later change writes runner keys into `card-state.v1` | Low / medium | This plan forbids that write. A schema addition is a separate agent-packs change |

Open question for a human: should rung 3 stay a handoff comment the board owner can pass to a Cursor cloud agent, or should the Control API call Cursor itself? This plan ships the comment. A server-side Cursor client is a separate decision.

## 9. Sources

- `brightwire-ai/axle:services/control-api/src/reporting.js` — C63 writer, states, budget line, silent skip
- `brightwire-ai/axle:services/control-api/src/runners.js` — card field, reporter fire points, timeout `RETURNING`, spend settlement order
- `brightwire-ai/axle:services/control-api/src/sweep.js` — rules, `ticket` join, turn tools, escalation text, finding window
- `brightwire-ai/axle:services/control-api/src/server.js` — reporter client and persona header
- `brightwire-ai/axle:services/control-api/src/config.js` — `cardReports` default true
- `brightwire-ai/axle:services/control-api/src/hub-runners.js`, `hub-runners-contract.js` — hub create forwards an optional `card` and requires an inline task
- `brightwire-ai/axle:services/runner/src/runner.mjs` — claim and git flow; no Planka client
- `brightwire-ai/axle:services/runner/src/llm.mjs` — `composeBrief` copies the claim, including the line "Verify (from the card)"
- `brightwire-ai/axle:services/control-api/src/directives.js` — `run-turn` requires `cardId` and `message`; `sessions_spawn` is refused on that turn
- `brightwire-ai/axle:services/control-api/src/spend.js` — `job:subagent` is not a card post
- `brightwire-ai/axle:docs/prd/reviewer-seat-prd.md` — gateway sub-agents are `sessions_spawn`
- `brightwire-ai/axle:services/mcp/planka/src/summary.ts` — `## REPORT` shape
- `brightwire-ai/axle:services/mcp/planka/src/server.ts` — default editors `main`, `engineering`, `reviewer`
- `brightwire-ai/axle:services/governed-gateway/src/policy.ts` — persona roster check
- `brightwire-ai/axle:modules/planka/chart/scripts/identities.sh` — always creates `coding-agent`
- `brightwire-ai/axle:modules/planka/chart/scripts/projects.sh` — managers become the only board members
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — `runners.cardReports`
- `brightwire-ai/axle:charts/axle-hub/files/mcp/planka/tools.yaml` — `planka_create_comment` tier write
- `your-org-fleet:hub/values.yaml` — hub sweep mode `act`; `coding-agent` in the hub persona list; card reports left on
- `your-org-fleet:bootstrap/values/hub-boards.yaml` — standing-project managers omit `coding-agent`; 404 without a seat
- `your-org/packs-repo:schemas/card-state.v1.json` — closed schema
- Hub audit events `runner.reported` (none) and `runner.report-failed` (Planka 404), slug `hub`, from 2026-10-21, read 2026-10-23
- Planka comments on card ids `1890265520163259501`, `1890824331882137425`, `1891541822233118199`, read 2026-10-23
- Hub-admin runner list, newest 20, read 2026-10-23
- `brightwire-ai/axle:docs/plan/spoke-project-workflow-plan.md` — cards C60 and C63, the writer this plan finishes
- `brightwire-ai/axle:docs/templates/plan-template.md` — this document's shape

## Implementation status

- 2026-10-23 — plan drafted after P0 (code, fleet values, hub audit, three cards). No product code in this PR.
- 2026-10-23 — Casey: the card is the source of truth for the brief. Dispatch is card-first for coding runners and gateway sub-agents. A dispatch with no card is refused. The watchdog retry is the card plus the runner's state. Docs only.
