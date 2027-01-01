# Hub follow-through: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised 2026-10-23: the Planka card is the record) |
| Author | Cursor cloud agent, for Casey (asked 2026-10-23 in ghost-website thread `kq8unf4sti8x7rjh9x6zsso6se`) |
| Reviewer(s) | Gabriela — Reviewer (routine `docs/**`); Casey marks the PR ready |
| PRD | none: extends ADR-011 and the project sweep. No new PRD |
| Date | 2026-10-23 |
| Cost estimate | dev: USD 50–90 LLM, about 10–14 engineering hours, 1 human hour · run: no new always-on model (section 7) |

## 1. Summary

A Hub project Casey asks for in Mattermost stalls when the reply says it will follow up and nothing stores that promise. The mention harness is stateless. The project sweep watches Planka cards and posts on the card. It does not watch the thread, a draft pull request, or a pull request sitting behind main, and it treats a merged pull request as the thing that clears a stall.

Planka is the system of record for the promise. Each commitment is a card: one owner, the acceptance (live) check, the linked pull requests and runners, and a next-check time. Those values live in a `commitment.v1` block in the card description, which is what Planka 2.1.1 and Axle MCP can round-trip today. Mattermost threads and cards link both ways. Every mention wake for a thread includes that thread's open cards, read through the Axle MCP. A reply that promises a later post creates or updates the card on the server, so a harness needs no local code.

The Control API keeps a derived timer index of card id, next check, and escalation state. The index drives nudges and the single escalation to the hub admin, inside 5 AM–7 PM CT. The card is authoritative. The index is rebuildable from Planka. A separate commitments table is rejected, because that copy would drift from the cards. A card moves to Done only after the live check is posted in the thread. Runner, review, and merge events post one line back to that thread. The chart ships the behavior. A tenant does not install a workstation script.

This does not redo card-first dispatch or the runner write-back (`brightwire-ai/axle#999`, `#1008`, `#1014`, `#1015`, and the still-open `#1009`, `#1016`, `#1017`). Those make the card and the runner agree. This makes the thread promise survive on that card until the live check.

The first draft of this file (`brightwire-ai/axle#1019` at `ca933917`) stored the promise in a new `commitments` table and left the card as the brief only. That draft is withdrawn. Section 4.7 records the rejection.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Mention run is stateless | The router wakes a webhook or a queue row. The harness acks, replies, and marks the row handled. The row has no next check, owner, or acceptance field. Status is `pending`, `waking`, `acked`, or `handled`. Handled rows are deleted after `retentionHours` (chart default 168). | `brightwire-ai/axle:services/control-api/src/mention-queue.js`; `schema.sql` `mention_queue`; `mention-queue-contract.js`; `tools/axle-assistant/prompt.md`; `tools/axle-assistant/guides/grok-bot.md` |
| No follow job in this repo | Nothing in the Control API, the chart, mcp-axle, or `tools/axle-assistant` reopens a handled thread or reads the Hub Roadmap board. The Mattermost desk skill tells the harness to remember its own `since` cursor. That cursor dies with the session. | `docs/skills/hub-admin/mattermost-desk/SKILL.md` (Mentions scan); `services/control-api/src` has no commitment store |
| Hub Roadmap is a board | Project Hub operations has a board named Hub Roadmap. The project sweep evaluates a board only when the tenant sweep list includes it, and only with the card rules below. | Hub Planka, project Hub operations, read 2026-10-23; `sweep.js` `evaluateBoard` |
| Sweep watches cards, on a clock | Default interval 3600s (floor 300). Recoverable stalls are `NO_REPORT`, `STOPPED_NO_REPORT`, `OVERDUE`, `CODER_FAILED`, `QUESTION_WAIT`, `QA_WAIT`, `NEAR_DONE`. `HUMAN_WAIT` is 2 business days and only after a comment that already `@`s someone. `LISTS.blockers` is a profile name. No rule fires because a card has been in Blockers. A merged linked pull request clears escalation. An open pull request moves the card to QA. Findings do not reset when someone answers. Act mode posts `## SWEEP` on the card and may `@` the EPIC human there. It does not post to Mattermost. | `services/control-api/src/sweep.js` (`SWEEP_RULES`, `DEFAULT_THRESHOLDS`, `evaluateBoard`, `renderSweepComment`); `config.js` `SWEEP_INTERVAL_SECONDS` |
| Done is the merge | The runner report's success line says the card moves on merge, not on that report. There is no live-check field on the runner or the review. | `services/control-api/src/reporting.js` (`NEXT.succeeded`) |
| Events go to the ops channel | Runner queued and finished, review verdict, and merge skipped or merged call `chat.post`. That notifier writes the hub ops channel (alerts channel only when the target is `alerts`), as the bot token. The runner and review rows have no thread id. | `runners.js`; `reviews.js` `recordMerge`; `hubchat/index.js` |
| Behind main is a skip, not a chase | Auto-merge waits for checks, then merges that sha. A draft, a moved head, or a GitHub refusal is `review.merge-skipped` and an ops-channel post. Nothing calls update-branch. `repos_pull_update_branch` exists and is caller-driven. | `reviews.js` `autoMerge`; `repos.js` update-branch |
| Path check reverts the checkout | A diff outside policy paths or the card OWNS is reverted and the run fails. That is what discarded the first C08 edit. The allowlist widen is fleet `#1094`, already merged. This plan does not change path policy. | `services/runner/src/llm.mjs` `composeBrief`; `runner.mjs` revert path |
| Card-first dispatch is merged | A coding-runner or task sub-agent dispatch is the card URL only. The card holds BRIEF, SCOPE, VERIFY, and BUDGET. A missing card is 400. The runner still has no Planka credential. | `services/control-api/src/card-dispatch.js`; `brightwire-ai/axle#1014` |
| Backplane seats have no Mattermost account | On the hub, persona `main` (`@carlos-admin` on the default hub) is the only persona account. `@engineering` in a channel wakes nobody. Engineering is reached with `hub_conversation` or a card mention. | `docs/skills/hub-admin/mattermost-desk/SKILL.md` |
| Work-continuity is a local habit | The skill asks the assistant to keep a card current. It is not a server record, and a harness that skips it leaves no trace. | `docs/skills/hub-admin/work-continuity/SKILL.md` |
| Description sections are the machine-read store | `card-state.v1` is one fenced JSON block under `## STATE`. `additionalProperties` is false, so runner, pull request, and spend keys are not added there. `parseStateBlock` reads the first `json` fence in the description and does not check `schema`. `planka_board_summary` parses that block and omits the description text. BRIEF, SCOPE, VERIFY, and BUDGET are later headings. The sweep loads a description only when it needs `## OWNS`, through `planka_get_card`. | `services/mcp/planka/src/summary.ts` `parseStateBlock`; `services/control-api/src/card-dispatch.js` `sectionMap`; `sweep.js` description fetch; `docs/plan/runner-card-recovery-plan.md` |
| Custom fields are not on the card the MCP reads | Planka 2.1.1 has per-board custom field groups. `GET /projects` returns `customFields` and `baseCustomFieldGroups`. `projectsView` drops them. A card read does not include the values without a further call. Axle MCP exposes no custom-field tool. The module stays on 2.1.x because Community 2.2 removed OIDC. | `services/mcp/planka/src/summary.ts` `projectsView`; `services/mcp/planka/README.md` (not exposed); `docs/plan/spoke-project-workflow-plan.md` finding (c); `docs/plan/spoke-project-workflow-plan.md` Planka 2.1.1 pin |
| Planka webhooks are a receiver with no sender | `POST /api/tenants/:slug/hooks/planka` accepts a Planka 2.x delivery, checks a shared secret, and re-reads the card. The Planka module does not create a webhook. Planka 2.1 has a Webhook model in the admin UI. The chart leaves `controlApi.plankaWebhook.enabled` false. Planka pods are not allowed to reach control-api. | `services/control-api/src/hooks/planka.js`; `docs/runbooks/project-fast-path.md` section 4; `charts/axle-hub/values.yaml` `plankaWebhook` |
| Due date is the OVERDUE signal | `OVERDUE` fires when the card's due date has passed and the list is not Done. A next-check time written into `dueDate` would page the project sweep. | `sweep.js` (`c.overdue`, `c.dueDate`) |
| C08, 20–23 Oct 2026 | Casey asked in ghost-website thread `kq8unf4sti8x7rjh9x6zsso6se` for the dev site to be public. Card C08 (`9000000000000001063`) records `origin` `thread:kq8unf4sti8x7rjh9x6zsso6se`. Runner `a2908372` wrote `modules/site/**` and the path check reverted it (failed 2026-10-20 21:13Z, about USD 8). The next thread post about that failure was Casey's "is this complete?" the next morning. Sweep comments that day `@casey` on the card (`HUMAN_NO_MENTION`, `OVERDUE`), including after fleet `#1094` had merged. Later replies in the thread said "I'll post here when the PR lands" and "I'll post here when each one is live." Axle `#997` opened as a draft at 2026-10-23 17:00Z and was still a draft at 19:31Z; it was marked ready at 19:33Z. `#1009` was mergeable and `BEHIND` at 19:35Z with auto-merge waiting on a branch update. The acceptance checklist on C08 was still unticked. | Card and comments, read 2026-10-23; thread posts including `4cw5unisrbna38e8g8dxtjd4pw`, `kmtosamm6bdybfkj4jzmet669c`, `7toei8xpq7gg88pku56huhex5a`; `brightwire-ai/axle#997`, `#1009` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Are promises already a row? | A second store should not duplicate one. | No. `mention_queue` is the delivery receipt. `conversations` is one `hub_conversation` assignment, not an open loop. | answered |
| Q2 | Does the sweep already age Blockers, drafts, and pull requests behind main? | Those were the stalls. | No. Blockers has no age rule. Drafts are skipped by auto-merge. Behind-main is a one-shot merge skip to the ops channel. | answered |
| Q3 | Where does the promise live? | Casey asked, in the same thread, whether Planka should coordinate this. | On the Planka card. The agreed shape is one owner, the live check, the linked pull requests and runners, and a next-check time, with the thread linked both ways. A Control API commitments table is rejected (section 4.7). The timer index is a cache of card id, next check, and escalation state. | answered, from `iz514f93yfymuy8rnpq1ms3sto` and `szq7pfgc8t8e9yctiefi7d1z4h` |
| Q4 | Can the server see a promise without a harness change? | The Grok routine is not in this repo. A 400 on reply would break it. | Yes. `mattermost_reply` is a Control API call, so the text is in the handler. The server creates or updates the card after the reply is accepted. The harness may edit the card later with the Planka tools it already has. A refusing gate stays off. | answered |
| Q5 | How does a wake reach both owners? | Elena has no Mattermost account. The assistant is a webhook. | Reuse `deliverWebhook` and the queue row (`mention-router.js`). Wake engineering with `hub_conversation`. The escalation post is the bot, which the router already ignores, so the nudge does not start another mention. | answered |
| Q6 | Does card recovery cover this? | `#1015` is merged and `#1009` `#1016` `#1017` are open. | They bind the runner to the card and stop a false `NO_REPORT`. They do not store a thread promise, post to the thread, or move to Done on a live check. This plan does not edit those units. | answered |
| Q7 | Can Planka store the commitment fields today? | Custom fields and webhooks are the gaps Casey asked to close. | Store them in the description (section 4.1). Custom fields need a per-board group and a second read, and Axle MCP drops them. The webhook receiver exists and the module does not send. The tick polls, and the webhook is a later card that only shortens the lag (section 4.2). | answered |

### 3.2 What was read

- `services/control-api/src/mention-router.js`, `mention-queue.js`, `mention-queue-contract.js`, `mention-responders.js`, `schema.sql` — wake, ack, row shape.
- `services/control-api/src/sweep.js`, `reporting.js`, `reviews.js`, `runners.js`, `repos.js`, `card-dispatch.js`, `hubchat/index.js`, `config.js`, `scopes.js` — stall rules, merge-as-done, ops-channel posts, update-branch, card-only dispatch, who may call mention tools.
- `services/control-api/src/hooks/planka.js`, `charts/axle-hub/values.yaml` `plankaWebhook` — receiver present, sender absent.
- `services/mcp/planka/src/summary.ts`, `services/mcp/planka/README.md`, `services/control-api/src/hub-planka-contract.js` — what a card read returns, and the tools a harness can call.
- `services/runner/src/llm.mjs`, `runner.mjs` — revert outside the allowlist.
- `docs/adr/ADR-011-mattermost-mention-router.md`, `docs/guides/mention-responder-escalation.md`, `docs/runbooks/project-fast-path.md`, `docs/skills/hub-admin/mattermost-desk/SKILL.md`, `planka-desk/SKILL.md`, `work-continuity/SKILL.md`, `tools/axle-assistant/prompt.md`, `guides/grok-bot.md`.
- `docs/plan/runner-card-recovery-plan.md` (`brightwire-ai/axle#999`), `docs/plan/spoke-project-workflow-plan.md` finding (c), and `docs/plan/remove-claude-code-plan.md` (`#1004`).
- Card C08, ghost-website thread `kq8unf4sti8x7rjh9x6zsso6se` through `szq7pfgc8t8e9yctiefi7d1z4h`, and axle `#997` `#1008`–`#1017`, read 2026-10-23.

### 3.3 Findings that change the plan

- Section 4 stores the promise on the card. The first draft's `commitments` table is rejected in section 4.7.
- Section 4.1 uses a description section. It does not wait on custom fields, and it does not add keys to `card-state.v1`.
- Section 4.2 leaves the webhook unwired. The idle bound is the tick.
- Section 4.3 opens the card from the reply the server is already posting. A 400 promise gate would depend on harness code this repo does not own.
- Section 4.5 posts the single escalation itself. The nudge wakes the owner so the work resumes. The hub admin is mentioned on that one post.
- Section 4.6 reuses runner and review events plus the GitHub client the sweep already uses. It does not add a GitHub webhook.
- The path-allowlist hole that reverted C08 is closed (fleet `#1094`). It is context, not a unit of work.

### 3.4 Exit

plan_ok. Q1–Q7 are answered from this repo and from the thread, the card, and the pull requests read on 2026-10-23. No decision is blocking. The fallback board name is a fleet string (section 4.3), not a product question.

## 4. Target design

```mermaid
flowchart TD
  ask[Casey asks in a thread] --> reply[Assistant replies]
  reply --> card[Server creates or updates the Planka card]
  card --> wake[Next mention on that thread loads the open cards through Axle MCP]
  card --> index[Timer index copies card id, next check, escalation]
  index --> tick[Tick inside 5 AM to 7 PM CT]
  tick --> reread[Tick re-reads the card before it acts]
  reread --> idle{Idle, draft, behind main, or Blockers past 2h}
  idle -->|yes, first time| nudge[Wake owner and assistant]
  idle -->|still idle after another 2h| human[Bot posts one mention of the hub admin in the thread]
  idle -->|progress| card
  card --> live[Move to Done only after the live check is posted in the thread]
```

One commitment card per ask. A thread may hold more than one. A new ask in the same thread opens another card. It does not reset the others.

### 4.1 What the card stores

Planka 2.1.1 already stores a name, a description, one list, assignees, a due date, labels, a checklist, and comments. Axle MCP reads and writes those (`hub-planka-contract.js`). It does not read custom-field values. The commitment therefore lives in the description, in the same heading style as BRIEF and SCOPE (`card-dispatch.js` `sectionMap`).

`## STATE` stays the first fenced `json` block, and it stays `card-state.v1`. `parseStateBlock` takes that first fence and would treat a `commitment.v1` fence in that position as card state. This plan adds no keys to `card-state.v1`. The existing `origin` value remains `thread:<rootId>`, which is how C08 is already marked and how `planka_search_cards` finds the card.

`## COMMITMENT` is a later section. The follow-through parser reads the fence under that heading, not the first fence in the description. The server replaces that section and the `origin` value, and leaves BRIEF, SCOPE, VERIFY, BUDGET, and the rest of the description in place.

```json
{
  "schema": "commitment.v1",
  "owner": "hub-admin-assistant",
  "acceptance": "anonymous 200 and noindex on Brightwire site-dev, posted in the thread",
  "next_check": "2026-10-23T22:00:00.000Z",
  "escalation": "open",
  "thread": { "channelId": "cfi83ktbdty59jr14houb9nwwh", "rootId": "kq8unf4sti8x7rjh9x6zsso6se" },
  "links": { "pulls": ["brightwire-ai/axle#997"], "runners": ["a2908372"] },
  "verified_post": "",
  "resume_list": "In Progress"
}
```

| Field | Where it lives | Rule |
|---|---|---|
| Owner | `owner`, one string | Also the only assignee when that username exists in Planka. The server removes every other assignee on its write. A Mattermost-only account with no Planka user stays in `owner` and the assignee list stays empty. The server does not assign a different person to fill the gap. |
| Acceptance | `acceptance` | The live check, in words. The same text is one item on the Acceptance checklist so a person can see it. Ticking the item does not move the card. |
| Next check | `next_check`, ISO-8601 | Not `dueDate`. `dueDate` is what fires `OVERDUE` on the project sweep. |
| Escalation | `escalation`: `open`, `nudged`, `escalated` | The timer index copies this. The card wins when they differ. |
| Thread | `thread.channelId`, `thread.rootId`, plus the plain line `thread:<rootId>` inside the section | Search matches that line. The section also carries the thread permalink. |
| Pull requests and runners | `links.pulls` as `owner/repo#n`, `links.runners` as runner ids | The current set. A `## REPORT` comment is history. The block is the list the tick reads. |
| Live check | `verified_post`, a Mattermost post id, empty until then | Done requires this. Section 4.6. |
| List to restore | `resume_list` | The list the server last moved the card from. A card found in Done with an empty `verified_post` returns here. Default `In Progress` when the block has no value. |

`planka_board_summary` omits descriptions, so it cannot see this block. The tick and the mention wake call `planka_get_card`, which returns the description. That is the same read the sweep already uses for `## OWNS`.

### 4.2 Planka gaps, and how they close

**Structured fields.** Planka 2.1.1 custom fields are real, and they are the wrong store for this plan. They are created per board as a group. `GET /projects` includes them, and `projectsView` drops them so the project list stays small. The card payload the sweep and `planka_get_card` use does not carry the values; a second call would. Axle MCP has no custom-field tool (`services/mcp/planka/README.md`). Community 2.2 is out of reach because it removed OIDC.

This plan closes that gap by writing `commitment.v1` into the description. `planka_update_card` and `planka_get_card` already replace and return that text. `planka_search_cards` matches `thread:<rootId>` in it. No Planka upgrade, and no new MCP tool. A later mirror into custom fields, so the Planka UI shows columns, is a separate card. That mirror still writes the description, because search and this tick read the description.

**Webhooks.** The Control API already accepts Planka 2.x deliveries at `POST /api/tenants/:slug/hooks/planka` and then re-reads the card. The Planka module does not create the webhook. The admin UI has the Webhook model (name, URL, access token, events). The network policy does not let Planka pods call control-api, and the chart flag is off (`docs/runbooks/project-fast-path.md` section 4).

This plan closes that gap by polling. The follow-through tick does not wait for a push. Wiring the module webhook, the secret, and the network allow is a later card. When it lands, the receiver pokes this same tick with the card id so a description edit or a list change refreshes the index before the next interval. Until then the bound is the tick (900 seconds) plus the idle window. The idle bound does not depend on the webhook.

**Search is a substring, and a project search stops at 20 boards.** `planka_search_cards` matches name or description text and requires a board id or a project id. The project form covers the first 20 boards. Discovery for the timer rebuild lists every board with `planka_list_boards` and searches each board for `commitment.v1`. The mention wake searches each allowlisted project board for `thread:<rootId>`. Both stay inside the hub allowlist (Axle platform and Hub operations, unless fleet changes it).

**Planka will let a person drag a card to Done.** The server cannot make that gesture fail. Section 4.6 moves the card back on the next tick when `verified_post` is empty.

### 4.3 How a card appears

Three ways, all server-side. The reply is posted first. A Planka failure is audited and retried on the next tick. It does not turn the reply into a 400. The phrase list is the whole detector. A flag that would refuse the reply stays off.

1. A `mattermost_reply` whose text matches a closed phrase list (`I'll post`, `I will post`, `when it's live`, `when it is live`, `when the PR lands`, `nothing needed from you until`). The server searches for `thread:<rootId>`. An open card (a readable `commitment.v1` block, empty `verified_post`, list not Done) is updated: empty `acceptance` is filled with "post the live check in this thread", and pull-request or runner ids named in the reply are added to `links`. A repeated promise does not move `next_check` and does not open a second card. A card that has the thread token and no block yet, which is C08's shape, gets the block. Zero open cards creates one. Two or more open cards: update the one whose acceptance is still that placeholder; when every open card already has its own acceptance, create another card.
2. A runner whose card `origin` is `thread:<rootId>`, or a pull request that runner opens. The server adds the card id, the runner id, and the pull request to `links`, and writes the block if the card does not have one. Acceptance is the card's `## ACCEPTANCE` or `## VERIFY` when those sections exist. C08 already has both, and `origin`. This is a read of sections `card-dispatch.js` already splits, plus ACCEPTANCE. It does not change the dispatch body.
3. A person editing the card in Planka. The next tick rebuilds the index from the block. The server does not require a harness to call a new tool. There is no `commitments_open`.

A created card goes to list `Backlog` on the board named by chart `controlApi.followThrough.board`, in an allowlisted project. The board is one that already exists and uses the standard list profile. This plan does not create a board and does not add a column to Hub Roadmap. An empty chart value audits `commitment.board-unset` and retries on the next tick. The C08 path does not need the chart value, because the card is already there. The card name is the first line of the promise, redacted with the same redaction the runner report uses, and cut to the existing name length. The audit stores the card id, not the reply text.

`next_check` on a new block is two workday hours from the write (section 4.5). `escalation` starts at `open`. `owner` starts as `hub-admin-assistant`.

Progress is a linked runner status change, a linked pull-request state change, the card leaving its list, or a human reply in the thread. The server sets `escalation` back to `open` and moves `next_check` forward by two workday hours. A `## SWEEP` comment is not progress. A reply that only repeats the promise is not progress. Writing the block is not progress.

### 4.4 Both ways, and the mention wake

The card points at the thread through `thread.rootId`, the line `thread:<rootId>`, and the permalink of the root post. The thread points at the card because the reply that creates or updates the card includes the card URL (`https://<boards host>/cards/<id>`), and because every later nudge line includes that URL.

`mention_queue_list` and the mention webhook body gain `openCards` for that root id. The server fills it at wake time through the Axle MCP Planka reads: `planka_search_cards` for `thread:<rootId>` on each allowlisted board, then `planka_get_card` for each hit. A card in Done with a non-empty `verified_post` is left out. Each entry is the card id, URL, name, list, owner, acceptance, next check, escalation, and links. The timer index is not the source. It has no thread id, so it cannot answer "which cards belong to this thread."

A Planka miss still delivers the mention. `openCards` is then `unavailable`, with the reason, and not an empty list. An empty list means the thread has no open commitment card.

`prompt.md`, `guides/grok-bot.md`, and `docs/guides/mattermost-mention-events.md` each gain a short paragraph: the payload already lists the open cards; read them before replying; edit the card with the existing Planka tools when the acceptance should change. No new local process, allowlist, launchd job, or MCP scope. `commitments:read` and `commitments:write` are not added. An old image does not meet a new scope on this plan.

### 4.5 Timer index, nudges, one escalation

New table `commitment_timers` in the Control API. Three columns: `card_id` (primary key), `next_check`, `escalation` (`open`, `nudged`, `escalated`). No owner, no acceptance, no thread id, no pull request, no runner id, no reply text. Hub-scoped, one Planka instance.

Rebuild replaces the table from Planka. List every board on the allowlisted projects, search each for `commitment.v1`, `planka_get_card`, parse the block. A card with a non-empty `verified_post` is omitted. A card in Done with an empty `verified_post` is included so the tick can move it back. A dropped table is the same procedure. If Planka cannot be read, the tick does not nudge and does not delete the index. It audits the miss and retries.

The tick re-reads the card before it posts. When the block's `next_check` or `escalation` differs from the row, the tick rewrites the row from the card and judges the fresh block. A stale row never posts. The card write happens first (new `escalation`, new `next_check`), then the index row. A failed card write leaves the index unchanged so the next tick retries. A failed index write is repaired by the next rebuild.

Same process as the project sweep. No model on the quiet path. A separate pass from `evaluateBoard`: a board with no EPIC is still read here, and this pass does not change the project-sweep rules. The clock counts only minutes inside `05:00`–`19:00` `America/Chicago`. Outside that window the tick may rebuild the index and it posts nothing, including no move to Done and no move back. If the idle time already passed 2 hours when the window opens, the first tick of the window acts.

Chart defaults, on so a new hub has them without a workstation package: workday `05:00`–`19:00` `America/Chicago`, idle `120` minutes inside that window, tick `900` seconds. The escalate mention is a chart username. Empty means the nudge still wakes the owner and the assistant, and the audit says the mention is not configured. Brightwire sets the hub admin's handle in fleet. The code does not contain that name.

At 2 hours of idle, or a linked draft still draft, or a linked pull request behind its base, or the card in Blockers:

- First miss: set the card's `escalation` to `nudged`, move `next_check` forward 2 workday hours, then the index. Wake the owner and wake the assistant. The assistant wake is the existing mention webhook and a queue row, with `kind: commitment-due` and `openCards` in the body. It is not a forged user mention. If the owner is `engineering` or any seat other than `main`, the wake is `hub_conversation`, and the thread text does not `@` that seat. Persona `main` may be mentioned. The prompt line added for the harness says the server already decided this is a nudge, do the next action, and do not ask the hub admin.
- Still no progress after another 2 hours: the bot posts one line in the thread that mentions the chart escalate user, with the acceptance check, the card URL, and the links. The card's `escalation` becomes `escalated`. Then it is quiet until progress or a human reply, which starts a new stretch. This is the bound. The card sweep's repeated `@` on the card stays as it is. This tick does not add another one.

A draft is not marked ready here. Merge class is unchanged.

A pull request that is open, not a draft, auto-merge eligible, and merely behind (not diverged) gets one `update-branch` for that head, through the path `repos.js` already has. If the next tick is still unmerged, the nudge above fires. This tick does not merge.

### 4.6 Done, and the one line back to the thread

The server moves the card to Done only after it has read a qualifying post with the same Mattermost client as `mattermost_get_thread`. The post is in the commitment's thread, written by the assistant or the owner, created after the last `links` change, and it is the live check: the body contains the acceptance text, or a line that starts with `Live check:`. The server writes that post id into `verified_post`, comments the permalink on the card, and then calls `planka_move_card` to Done.

A merged pull request updates `links` and `next_check`. It does not set `verified_post` and it does not move the card to Done. Runner success does not either. A ticked checklist item does not either.

A card found in Done with an empty `verified_post` is moved to `resume_list` on the next tick inside the window. That is the close for a drag Planka itself will not refuse.

When a runner finishes, a review records a verdict, or a review merges, and the card's `links` name that runner or pull request, the server posts one line into the thread as the assistant account (the same writer as `mattermost_reply`). One line per transition. The ops-channel `chat.post` stays. The line includes the card URL. The tick also polls linked pull requests with the GitHub client `annotatePulls` already uses, so a merge the review path missed still posts once. No new GitHub webhook.

### 4.7 The commitments table is rejected

A `commitments` table, the first draft of this plan, is rejected. That draft stored owner, acceptance, status, thread ids, and links in the Control API, and treated the card as the brief. Those fields would be a second copy. The card and the table would drift, which is the failure this plan exists to stop. C08 already showed a card, a thread, and a draft pull request telling three different stories.

`commitment_timers` is not that table. It stores card id, next check, and escalation state, all three of which are copied from `commitment.v1`. It stores nothing a person would read to learn the promise. Deleting it and running the tick rebuilds it from Planka. The mention wake does not read it.

No `commitments_list`, `commitments_open`, `commitments_update`, `commitments_verify`, or `commitments_cancel`. The card is the API. Axle MCP already has the Planka reads and writes.

### 4.8 What this is not

A new Planka board, a new Hub Roadmap column, and a new tracker beside the card. The work card is the commitment when the thread already has one. A cloud-agent client is out of scope. A pull request a cloud agent opens is linked when its body names a card id that already has a block, or when the runner path in section 4.3 sees it. Unlinked pull requests stay out of this tick. Path policy, merge class, and the card-recovery units still open stay as they are. A typed HTTP probe that runs the acceptance check from the cluster can be a later card. The idle bound needs the posted live check, not that probe.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| FT0 | This plan | human: Casey marks it ready | none | The doc is the only change, and it rejects a commitments table | none: docs | 1 h |
| FT1 | `commitment.v1` parser. Create or update from the phrase list and from a card `origin`. One owner. Thread token both ways. Tests | engineering, card-first | FT0 | A reply matching the phrase list writes the block onto the thread's open card. C08's shape gets a block without a harness call. `schema.sql` has no `commitments` table. A second assignee does not survive the server's write. The first json fence is still `card-state.v1` | none: hub | 4 h |
| FT2 | `openCards` on the mention webhook and on `mention_queue_list`, filled by `planka_search_cards` and `planka_get_card`. Three short harness paragraphs | engineering | FT1 | A wake for a root with an open card includes that card. A Planka miss sets `openCards` unavailable and still delivers the mention. No new scope and no harness package | none: hub | 2 h |
| FT3 | `commitment_timers`. Rebuild from cards. Tick, workday clock, nudge, one escalation post | engineering | FT1 | Dropping the table and running the tick rebuilds the rows from Planka. A fixture idle for 2 workday hours gets one wake and no human mention. Another 2 hours gets one escalate post. A tick at 22:00 `America/Chicago` posts nothing. The card block is written before the index row. Bot posts are not routed as mentions | none: hub. Human: Casey confirms the escalate username in fleet | 4 h |
| FT4 | Done only after the thread post. One thread line on runner finish, review verdict, and merge. One update-branch when only behind | engineering | FT1 | A linked merge posts one line in the thread and in the ops channel, and leaves the card out of Done. A qualifying thread post sets `verified_post` and moves the card to Done. A card in Done with an empty `verified_post` is moved back on the next tick. A behind, auto-merge-eligible pull request is updated once per head. A diverged pull request is not. No merge from this tick | none: hub | 3 h |

Fleet sets `controlApi.followThrough.board` and the escalate username in `your-org-fleet`, not in these pull requests. Chart defaults carry the window so the next hub does not copy a script. The webhook wiring in section 4.2 is a later card and is not one of these units.

## 6. Verification and acceptance

Control API tests (`cd services/control-api && node --test`) cover the fixtures. No new service. The Planka reads use the recorded-client style the sweep tests already use.

- A reply containing "I'll post here when it's live", against a card whose description already contains `thread:<rootId>` and no `## COMMITMENT`, adds the block and does not add a `commitments` table. The next mention payload for that root lists that card. The card URL is in the reply.
- The same reply when a block already exists does not create a second card and does not move `next_check`.
- A thread with no card, and `controlApi.followThrough.board` set, creates one card in `Backlog` with `## STATE` first and `## COMMITMENT` after it. With the chart value empty, the reply still posts and the audit is `commitment.board-unset`.
- Rebuilding `commitment_timers` from those cards yields one row per open card: card id, next check, escalation. The row has no acceptance text.
- A card whose links do not change for 2 hours inside `05:00`–`19:00` `America/Chicago` is nudged on the next tick, after the block is updated. The same idle outside that window is not posted. At the next window open, if the idle already exceeded 2 hours, that first tick nudges.
- A second 2 hours with no progress posts one escalate mention in the thread and does not post another until progress.
- A stale index row whose card says the next check is in the future does not post.
- A linked draft still draft after 2 workday hours nudges. The server does not mark it ready.
- A linked pull request that is only behind gets one update-branch. The tick does not merge it.
- A card in Blockers for 2 workday hours nudges in the thread. The project sweep's card comment is unchanged.
- A merged pull request and a runner success leave the card out of Done. A thread post that contains the acceptance, after the last link change, sets `verified_post` and moves the card to Done.
- A card moved to Done with an empty `verified_post` is moved to `resume_list` on the next tick inside the window.
- C08's shape is the regression fixture: `origin` thread id, a reverted runner, and a draft pull request. The block is written onto that card. The first json fence remains the state block.

Success for the hub: during the workday window, no open commitment card sits more than 2 hours plus one tick (15 minutes) without a nudge or the single escalation. Casey does not have to ask "is this live?" to discover a draft, a Blockers card, or a pull request behind main. The card he opens shows the owner, the live check, the links, and the next check.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 50–90 LLM, 10–14 engineering hours, 1 human hour | Four Control API units, tests, no new runner image, no new MCP scope. One fleet board name and one escalate username | 1.5 × |
| Run | No new always-on model. One harness wake per nudge, capped at two wakes per idle stretch. Quiet ticks are Planka reads the sweep's client already makes, plus the GitHub calls `annotatePulls` already makes for linked pull requests | Same mention path as a human `@` | |
| Cost avoided | Not estimated | The failure mode is silent stalls and repeated "is this live?" mentions, not a line item in the spend log | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Phrase list misses a promise, or matches a quote | medium / a missed card, or an extra card | The list is closed and tested with the C08 sentences. Card `origin` covers the runner path. Cancel is an edit of the card, or a live-check post that finishes it. The 400 gate stays off |
| A person edits the description while the server replaces `## COMMITMENT` | medium / a lost BRIEF, or a broken fence | The server re-reads, replaces only that section and `origin`, and writes back. A broken fence audits `commitment.unreadable` and does not nudge from the stale index |
| Nudge wakes the assistant, which promises again | medium / a loop | The wake kind is `commitment-due` and the payload names the existing card. A repeated phrase does not create a second card and does not move `next_check`. The escalate post is the bot, which the router ignores |
| Index drifts from the card | medium / a nudge the card does not support | The tick re-reads the card and rewrites the row before it posts. Planka unread means no nudge. Dropping the table is the rollback |
| `parseStateBlock` eats the first fence | low / the sweep misreads the card | `## STATE` stays first. Tests cover a description that has both fences |
| Update-branch restarts CI | low / a noisy check run | Only when the pull request is auto-merge eligible, not a draft, and behind rather than diverged. Once per head |
| Webhook stays unwired | low / up to one tick of extra lag | The poll is the bound. The later webhook card pokes the same tick. It is not required to ship FT3 |

Open questions for a human: none. The fallback board and the escalate username are fleet values. The custom-field mirror and the Planka webhook sender are later cards, named in section 4.2, and they do not block the idle bound.

## 9. Sources

- `brightwire-ai/axle:services/control-api/src/mention-router.js`, `mention-queue.js`, `mention-queue-contract.js`, `mention-responders.js`, `schema.sql` — stateless mention delivery
- `brightwire-ai/axle:services/control-api/src/sweep.js`, `config.js` — card rules, no Blockers age, hourly tick, `OVERDUE` from `dueDate`, description fetch for `## OWNS`
- `brightwire-ai/axle:services/control-api/src/reporting.js`, `reviews.js`, `runners.js`, `repos.js`, `hubchat/index.js` — merge-as-done, ops-channel posts, update-branch
- `brightwire-ai/axle:services/control-api/src/card-dispatch.js` — card-only dispatch; description sections
- `brightwire-ai/axle:services/control-api/src/hooks/planka.js` — webhook receiver, module does not send
- `brightwire-ai/axle:services/control-api/src/hub-planka-contract.js` — Planka tools on Axle MCP, no custom-field tool
- `brightwire-ai/axle:services/mcp/planka/src/summary.ts`, `services/mcp/planka/README.md` — first-fence state parse; custom fields dropped; webhooks not exposed
- `brightwire-ai/axle:services/control-api/src/scopes.js` — mention scopes on the hub-admin human role only; this plan adds none
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — `plankaWebhook.enabled` false
- `brightwire-ai/axle:services/runner/src/llm.mjs`, `runner.mjs` — revert outside the allowlist
- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — router
- `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` — scope rollout order (not used here; no new scope)
- `brightwire-ai/axle:docs/runbooks/project-fast-path.md` section 4 — webhook not created by the module
- `brightwire-ai/axle:docs/skills/hub-admin/mattermost-desk/SKILL.md` — local mention cursor; backplane seats have no account
- `brightwire-ai/axle:docs/skills/hub-admin/planka-desk/SKILL.md` — card-state.v1 and the write tools
- `brightwire-ai/axle:docs/skills/hub-admin/work-continuity/SKILL.md` — card habit, not a server record
- `brightwire-ai/axle:tools/axle-assistant/prompt.md`, `guides/grok-bot.md` — ack, reply, handled
- `brightwire-ai/axle:docs/plan/spoke-project-workflow-plan.md` finding (c) — custom fields rejected for card state; Planka 2.1.1 pin
- `brightwire-ai/axle:docs/plan/runner-card-recovery-plan.md` — `card-state.v1` closed schema
- `brightwire-ai/axle#999`, `#1004`, `#1008`, `#1014`, `#1015` — merged plans and the card-first units this plan leaves alone
- `brightwire-ai/axle#997`, `#1009`, `#1016`, `#1017` — open on 2026-10-23; `#997` draft from 17:00Z to 19:33Z; `#1009` behind main
- Card `9000000000000001063` and ghost-website thread `kq8unf4sti8x7rjh9x6zsso6se`, including `iz514f93yfymuy8rnpq1ms3sto` and `szq7pfgc8t8e9yctiefi7d1z4h`, read 2026-10-23
- `your-org/fleet-repo#1094` — the path widen, already merged, not a unit here

## Implementation status

- 2026-10-23 — plan drafted (P0 research in this file). The first draft stored a Control API `commitments` table. Draft PR `brightwire-ai/axle#1019` at `ca933917`. No product code.
- 2026-10-23 — revised after Casey asked whether Planka should coordinate this (`iz514f93yfymuy8rnpq1ms3sto`). The card is the record. The commitments table is rejected. The Control API keeps `commitment_timers` only. Docs only.
- 2026-11-02 — the hub admin kit PRD v0.8 (section 6.12, HK-D14, decided (a) by Casey 2026-11-02 in #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`) specifies that this plan's wake (`kind: commitment-due`, FT2 and FT3) be a `kind: event` row with `event: commitment.due` on the same queue and payload as the card watchdog, and that `openCards` read the same STATE `origin`. FT1 and FT4 are unchanged; FT2 and FT3 change only in the wake kind and where the origin is read. Docs only.
