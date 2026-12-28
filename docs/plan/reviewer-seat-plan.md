# Reviewer Seat Implementation Plan

| Field | Value |
|---|---|
| PRD | `docs/prd/reviewer-seat-prd.md` v0.3 |
| Status | v0.1, 2026-09-22; P0 research done, P1 in progress (coordinator seat), P2 to P6 for the hub team |
| Author | Claude (Fable 5.1) with Casey Brightwire |
| Board | Axle platform board (hub Planka `boards.axle.example.com`, H01; canary Planka interim) |
| Cost | Dev estimate 300 to 700 USD (28 cards at measured 5 to 25 USD; cap 1.5 x). Run cost after P4/P5: 100 to 400 USD/month for reviewer turns at ~35 reviews/day (P0.7), minus the 50 USD/30 d Control API reviewer key that goes away |

**Operator ownership amendment, 2026-09-27 (planning review).**
[Operator plan v0.2](it-operator-plan.md) OP05 implements the shared RS31 registry keyed by issuer
and subject, with verified board/chat mappings. Reviewer integration consumes that registry.
MCP-originated human approvals use OP11a/b's server-confirmed, exact-head decision record and the
existing A/B/C authority; projected bot comments cannot independently authorize a merge or claim
human authorship. Existing direct human card decisions still require positive identity and the
existing merge gates. No new PR class or second registry is introduced.

---

## 1. P0 findings (2026-09-22, read-only research on `axle` main 8caa4f3, `agent-packs` main d6ec8e1, fleet main)

| # | Question | Finding | Consequence for the plan |
|---|---|---|---|
| P0.1 | Can the sidecar run `run-turn`? | The sidecar image is `node:24-bookworm-slim` plus `services/sidecar/src`; no `openclaw` binary, no `AXLE_OPENCLAW_BIN` env, no shared volume with the gateway tree. `runTurn` spawns `openclaw agent ... --message-file` and would fail with ENOENT. Sweep and fast path run in `report` mode on canary and brightwire (fleet `hub/values.yaml` `controlApi.sweep`), so `run-turn` has never executed on a live gateway. The sidecar does hold `AXLE_GATEWAY_URL` and `AXLE_GATEWAY_TOKEN`. The local CLI (2026.6.8) has no `--message-file`; 2026.9.5 must be checked. | Card RS20: an init container copies `/opt/openclaw` from the gateway image into an emptyDir the sidecar mounts, `AXLE_OPENCLAW_BIN=/axle/openclaw/bin/openclaw`, CLI pointed at the gateway with the token env; fall back to `-m` if `--message-file` is absent in 2026.9.5. Verified on canary in `act` mode before any review wake depends on it. |
| P0.2 | Config keys for peer sends | Legacy helper `openclaw-seed/skills/spoke/spoke-admin-provision/scripts/ensure-agent-to-agent-allow.sh`: `tools.agentToAgent.enabled: true`, `tools.agentToAgent.allow: [<agent ids>]` (empty list = every agent; a send needs both ends in the allowlist), `tools.sessions.visibility: "all"`. The chart hard-codes `enabled: false` and `visibility: self`. Base config changes apply through the hybrid reload (`gateway.reload.mode=hybrid`), restart not required. | Card RS10: chart values `gateway.agents.agentToAgent.{enabled, allow}` and `gateway.agents.sessionsVisibility`, default unchanged (off), fleet turns it on per gateway with the roster ids. |
| P0.3 | GitHub App and branch protection | The fleet App token already merges PRs (`~/bin/axle-merge` uses it), so pull-requests write is present. Branch protection on `axle`, `your-org-fleet`, `axle-docs`: required checks, 0 approving reviews, enforce admins, no rulesets. `agent-packs` main is **unprotected**. Reviewer App `axle-reviewer` is installed and enabled (`controlApi.reviewer.githubApp.enabled: true`). | Casey item (one-time): protect `agent-packs` main like the others. P3 raises required approving reviews to 1 with `axle-reviewer[bot]` counted, once the seat posts real reviews. |
| P0.4 | Human identity on Planka; hub boards | `fastpath.js` treats any comment author not in the board's persona set as human (`author = known.has(by) ? by : null`); there is no positive registry of human identities. Planka pushes nothing (webhook off), the poll runs every 300 s. Hub Planka exists (`bootstrap/hub-boards.yaml`, module-planka `0.0.0-dev.20260922040500`, hostname `boards.axle.example.com`). | Card RS31: a per-tenant allowlist of human Planka user ids (fleet `spokes/<slug>/values.yaml` `humans:` or Control API tenant record) is required before a card comment can authorise a merge; "not a persona" is not enough. Hub gates use the hub Planka now. |
| P0.5 | Renaming `governance` to `reviewer` on the live hub | Roster: six `entries` in the overlay `agents.local.json5`; the overlay contract allows entry keys `name, model, description, identity, skills` and ops `merge` and `remove`; the roster rule needs `agents.ownership: explicit` (the chart sets it). Mattermost account and route binding for `governance` live in fleet `hub/agents-values.yaml`; token `CONTROL_API_TOKEN_GOVERNANCE` is Secret Manager `platform--hub-agents--CONTROL_API_TOKEN_GOVERNANCE`, minted by `POST /api/tokens {kind: hub-agent, persona, role}` (hub token). The `governance` role already carries `reviews:post`; a `reviewer` role exists with a narrower scope set. Workspace `workspace/governance/` holds her memory. | P4 runbook (RS40): mint `CONTROL_API_TOKEN_REVIEWER` with role `governance` scopes (keeps audit and policy), fleet PR for account/binding/env, overlay `merge` for `reviewer` then `remove` for `governance` through `apply-overlay-patch`, memory carried by a one-time file move inside the pod (break-glass, ticketed) or re-seeded from the pack. |
| P0.6 | Per-spoke reviewer designations | fleet `spokes/*/values.yaml` `wiki.reviewer`: brightwire `pedro-product`, tenant-a-energy `proto-ops-1720`, tenant-c `registry-gm`, tenant-d `elena-chief`, tenant-e `hector-finance`, tenant-f `lex-counsel`, canary and tenant-b `main` (same as scribe, so the skill refuses to review). | P5 sets `wiki.reviewer: reviewer` per spoke as the seat lands; department personas stop moonlighting as critics. |
| P0.7 | Review volume and cost baseline | Merged PRs since 2026-09-15 (first 100 closed per repo): axle 97, your-org-fleet 100+, agent-packs 31, axle-docs 4, your-org-content 7, canary-content 12. Almost all were coordinator-authored; runner PRs are a handful a day, and only those were reviewed. Under D5 every PR is an agent PR, so ~35 reviews/day fleet-wide. | Run cost 100 to 400 USD/month on gemini-2.5-pro-class turns; the reviewer lane needs a budget line per tenant key (Miguel, `cost-review`). |
| P0.8 (new) | Review model lane on spokes | Tenant keys allow `default` (gemini-3-flash), `gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-3-flash`, `text-embedding-005` (`policies/model-allowlist.yaml`). The chart's default `gateway.models.catalog` lists only `default`; the hub's values add `gemini-2.5-pro` "second family for review lanes". | RS11: add `gemini-2.5-pro` to the chart's default catalog so `litellm/gemini-2.5-pro` resolves on every gateway; spoke-base pins the reviewer persona and `modelMatrix.lanes.review` to it. |
| P0.9 (new) | spoke-base persona id vs roster id | spoke-base ships persona id `default` (dir `defaults/personas/default/`) but the roster entry is `main`; compose-config seeds `workspace/<persona dir>/`, and OpenClaw reads `workspace/<agent id>/`, so a fresh spoke's `main` has no seeded SOUL. | RS01 renames the persona to `main` (templates move; seeding never overwrites, so live gateways keep their files). |

Not confirmed (needs a live step): `openclaw agent --message-file` on 2026.9.5; hybrid reload picking up `tools.agentToAgent` without a restart; the per-persona token flow for the two new hub seats.

## 2. Work breakdown

Cards are self-contained briefs; each names its repo, files, acceptance and proof. R-numbers refer to the PRD.

### P1 Seats and gateway (canary first)

| Card | Repo | What | Acceptance |
|---|---|---|---|
| RS01 | agent-packs | spoke-base 0.3.0: persona `main` (was `default`; chief of staff description), new personas `engineering` and `reviewer` with SOUL/AGENTS/IDENTITY/MEMORY templates and placeholders; `agents.local.json5` seed lists the three; `modelMatrix.lanes.review: litellm/gemini-2.5-pro`; reviewer `model.primary` = the review lane; tiers per PRD 3.2 and 3.7 | `validate-pack.py`, `build-pack.sh --check`, `lint-skill.sh`, CI green; composed manifest shows three personas |
| RS02 | agent-packs | validate-pack rule: a `role: reviewer` persona must pin `model.primary` to `modelMatrix.lanes.review`, and the lane must differ from `modelMatrix.default` (R10); self-test cases | `--self-test` passes with the new cases |
| RS03 | agent-packs | hub 0.2.0: `inherit.personas: [engineering, reviewer]`; `reviewer` merged with Gabriela's templates (governance charter folded, review duty explicit, "never approve" narrowed to tenant `policy` requests); `governance` removed; `main` title Chief of Staff; `agents.local.json5` seed updated; hub `engineering` AGENTS.md for the hub repos | validate, build-check, CI green; composed hub manifest has `reviewer` and `engineering`, no `governance` |
| RS04 | agent-packs | Skill text: `wiki-upkeep`, `coder-dispatch`, `board-conventions`, `critical-review`, `project-intake` name the `reviewer` seat as default critic/reviewer and `engineering` as the runner briefer; `spoke-admin-standing` says the triad is the floor | lint and eval fixtures green |
| RS10 | axle | Chart `axle-spoke`: `gateway.agents.agentToAgent.{enabled,allow}` and `gateway.agents.sessionsVisibility` rendered into `tools`; defaults unchanged; test `test_agent_to_agent.sh`; README | chart tests green; render with the knob shows `tools.agentToAgent.enabled: true`, the allow list and `visibility: all` |
| RS11 | axle | Chart default `gateway.models.catalog` gains `gemini-2.5-pro` (second family for review lanes) | test asserts the catalog entry; render unchanged otherwise |
| RS12 | axle | `make push-dev` publishes the chart; fleet pin PR from the script | fleet PR with the new `chartVersion` on canary and hub-agents |
| RS13 | fleet | Canary PR: spoke-base 0.3.0 pin (`pack.version`, `pack.image` digest from Cloud Build), `gateway.agents.agentToAgent.enabled: true`, `allow: [main, engineering, reviewer]`, `sessionsVisibility: all`, `wiki.reviewer: reviewer`, `gateway.mcpPersonaClients.personas` gains the two ids | Argo synced; `verify-pack` log ok; gateway config shows the tools block |
| RS14 | Control API (live, hub token) | Canary roster: two `persona` requests (`engineering`, `reviewer`) approved -> `apply-overlay-patch` directives; `health.agents` lists three ids | audit `directive.done` x2; `sessions_list` from `main` shows the peers |
| RS15 | canary verification | From `main`: `sessions_send` to `agent:reviewer:main` returns a reply; a wiki-upkeep runner PR is reviewed by `reviewer` through the tenant decision route with `critical-review`; `## REVIEW` on the card | audit `review.posted` actor `tenant:canary:reviewer`; PR review by `axle-reviewer[bot]` |

### P2 Wake and decide

| Card | Repo | What |
|---|---|---|
| RS20 | axle | Sidecar CLI path for `run-turn` (P0.1): init container copies the gateway's `/opt/openclaw` into an emptyDir, `AXLE_OPENCLAW_BIN`, gateway URL and token env for the CLI; `--message-file` or `-m` per 2026.9.5; chart test; canary `sweep.mode: act` soak |
| RS21 | axle | `run-turn` params: `reviewId` correlation, `cardId` optional, rule `REVIEW_REQUESTED`; session key `agent:<id>:review:<id8>`; `validateRunTurnParams` and sidecar handler; tests (R3) |
| RS22 | axle | `reviews.js`: on `review.requested` issue one `run-turn` to the owning gateway's `reviewer` (hub: tenant `hub`; spoke: the tenant), message carries review id, PR url, card url, routine flag, acceptance criteria; audit `review.wake`; sweep rule `REVIEW_WAIT` re-issues at most twice then `Human Review` (R2) |
| RS23 | axle | Remove the LiteLLM reviewer: `autoReview`, `callLlm`, `SYSTEM_PROMPT`, `WIKI_PROMPT`, `reviews.{auto,model,persona,display,llmProxyUrl,llmKey}`, env, chart values and ExternalSecret; review body header from the decision's persona; tests; NetworkPolicy egress for the Control API drops `llm-proxy` (R1) |
| RS24 | axle | `reviews.decide`: refuse self-review (actor = runner requester) (R4); record the model the gateway reports |
| RS25 | fleet | Hub values: `controlApi.reviewer` reduced to `githubApp` and `routinePaths`; `REVIEWER_LLM_KEY` secret retired after the cutover |

### P3 Merge by gate

| Card | Repo | What |
|---|---|---|
| RS30 | axle | Merge rules per class (PRD 3.4): routine approve -> merge after checks (extend the existing auto-merge to hub routine paths); non-routine -> wait for `review.human-approved`; core paths always need the human row (R5) |
| RS31 | axle, fleet | Human identity registry: per-tenant human Planka user ids (fleet values -> Control API tenant record); `## DECISION approve|reject` parsing on the linked card; `review.human-approved` / `review.rejected` rows (R6, R7) |
| RS32 | axle | `human-gate` hand-off from a review: the Control API posts the `## DECISION needed` comment and moves the card to `Human Review` for non-routine approves |
| RS33 | GitHub (Casey) | Branch protection: 1 approving review with `axle-reviewer[bot]` counted on the four hub repos and the tenant content repos; protect `agent-packs` main |

### P4 Hub cutover

| Card | What |
|---|---|
| RS40 | Runbook `docs/runbooks/hub-agents.md` section: rename `governance` -> `reviewer` (token mint, fleet PR for account/binding/env, overlay merge then remove, memory carry-over), executed with a ticket |
| RS41 | Hub PR: hub pack 0.2.0 pin, agent-to-agent knob on the hub gateway with the seven ids, `CONTROL_API_TOKEN_REVIEWER` and `CONTROL_API_TOKEN_ENGINEERING` in `secrets.extra` and `extraEnv`; Mattermost account for `governance` removed |
| RS42 | Verification: Carlos `sessions_send` to `reviewer`; first runner PR reviewed as a gateway turn; one routine docs PR merged by the Control API; one non-routine PR through the card gate |

### P5 Spokes, P6 Doctrine

| Card | What |
|---|---|
| RS50 | brightwire: pack pin, knob, roster requests for the two seats, `wiki.reviewer: reviewer`; then the remaining six spokes in roster order |
| RS60 | ADR-006 amendment (roles table, merge authority, stage wording); Fleet Operations Guide 1 and 6; hub-agents runbook; wiki page "hub agents and governance"; `agent-collab` and `hub-delegation-router` text |

## 3. Order and gates

1. P1 lands on canary only. Gate: RS15 passes and the canary soaks for the roster's 60 minutes with no gateway restart loop, no `openclaw` policy denials in the log, and the wiki-upkeep cron still producing its PR.
2. P2 lands with the LiteLLM reviewer still present until RS22 is verified on canary (`act` mode); RS23 removes it in the same release train as RS41, so the hub never has zero reviewers.
3. P3 changes merge authority; it ships after RS31 has a populated human registry for canary and the hub, and ADR-006 (RS60) is amended in the same PR train.
4. P4 is one ticketed window; rollback is the previous hub pack pin and the fleet revert.

## 4. Rollback

Every step is a fleet or platform PR: revert the PR. Pack pins and chart pins are exact digests. The overlay roster changes are reversible by an `apply-overlay-patch` `remove`. The LiteLLM reviewer removal is the one step without a fast revert on the hub; that is why it is sequenced after the seat has posted real reviews.

## 5. Changelog

| Version | Date | Change |
|---|---|---|
| v0.1 | 2026-09-22 | P0 findings and the card breakdown; P1 started by the coordinator seat |
