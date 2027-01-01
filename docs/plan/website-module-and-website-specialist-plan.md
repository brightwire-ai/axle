# Website module and website specialist: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0), 2026-11-02 |
| Author | Hub-admin assistant (Claude Code seat, Opus 5.5), hub card WEB-PRD-PLAN `9000000000000001095` (parent web-prd `9000000000000001089`) |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey marks ready |
| PRD | `docs/prd/website-module-and-website-specialist-prd.md` v0.3 on the draft PRD PR (not on main until that PR merges) (branch `docs/website-module-marketing-agent-prd`; this plan's review fixes are commit `3a18e9c` there) |
| Date | 2026-11-02 |
| Cost estimate | dev: about 95 to 170 USD LLM, about 13 Cursor runner hours, about 3 Casey hours (approvals, merges of class b and core) · run: no new service (section 8) |

## 1. PRD review (critic)

The PRD is sound on intent and on the decided items (D2, D11, D12, website specialist, board in the spoke's Planka, publish stays with the spoke admin). The findings below are about facts, gaps and order. Facts marked **fixed** were corrected on the PRD PR branch in `3a18e9c` with no decision changed; the rest feed the units in section 5.

### 1.1 Wrong or stale facts (fixed on the PRD PR)

| # | PRD said | Source says | Fix |
|---|---|---|---|
| F1 | the failed-builds and push-pre-check PRs open (3.1, P1, P2, R0) | both merged 2026-11-02 (`f9acb680`, `6347d000`); the site-promote and delete-op PRs open with merge conflicts against main | fixed |
| F2 | Template at `spoke-base/specialists/website/` with `template.json5` (S1, C5, R1) | built at `spoke-base/skills/runtime-specialists/templates/website/template.json` (the R1 packs PR): `build-pack.sh` ships only `skills groups plugins defaults templates`, the gateway mounts only `skills/` and `plugins/`; SOUL is sent inside `instructions` because the Control API has no SOUL field | fixed |
| F3 | "spoke-base pins are not yet rolled to EC" (3.1) | EC tenant pack 0.2.82 is composed on spoke-base 0.4.73, which contains the earlier workflow-text packs PRs; Brightwire's 0.1.74 is on 0.4.70 | fixed |
| F4 | `fleet-canary` is the canary (section 7, P10, R4, R7, D12 e) | `roster.yaml` `canary: tenant-a-energy`; ADR-012 switches to `fleet-canary` only when its role-switch PR merges | fixed (now "the roster canary") |
| F5 | P10 grant "minted by the control-api plugin" | the identity-passthrough PR: minted by the `litellm-end-user` gateway plugin, signed `a3` by the governed gateway, 30-minute cap, `rag-mcp` forwards the binding | fixed |
| F6 | P7 roster listed as a dependency to enable | `governedGateway.specialistRoster.enabled: true` already in fleet `hub/values.yaml` | fixed (state noted) |
| F7 | R3 "Brightwire, Tenant C, the canary spoke" | fleet `modules.yaml` has `site` on tenant-a-energy, brightwire, tenant-c, tenant-d | fixed |
| F8 | Brief listed D12 as open | PRD `86bef89e` and Casey's comment on web-prd record D12 **decided yes**; P10 built as the draft identity-passthrough PR / the P10 packs PR | this plan treats D12 as decided |

### 1.2 Gaps and sequencing risks (not text fixes)

| # | Finding | Severity | Where it lands |
|---|---|---|---|
| G1 | **The bound-channel PR before the identity-passthrough PR widens access.** The identity-passthrough PR found that once the bound-channel PR binds a specialist to a Teams channel, the existing hook stamps that specialist's DM sender **ungated**. R0 says "review and merge the bound-channel PR in the same window where possible"; it must be a hard rule: no bound-channel pin on an actor-ACL tenant (EC) unless the gateway from the identity-passthrough PR is pinned first or in the same rollout | high | Order (section 5.2), U10, R0 note |
| G2 | **The roster canary has no live gateway.** fleet `spokes/tenant-a-energy/values.yaml` sets `gateway.replicas: 0` (U17b cutover to Azure, 2026-11-02), and EC is the only tenant with `actorAcl: true`. Every "canary first" step (R4 dry round, R7 passthrough) has nowhere to run until `fleet-canary` exists (ADR-012) | high | open question Q1 (section 9) |
| G3 | **D12 condition (e) is half built.** The identity-passthrough PR writes the audit lines and the switch; "Pulse and the weekly digest show per-specialist actor reads" is listed as not in the PR. Turning `actorPassthrough` on for EC before that view exists breaks a stated condition | medium | U3 before U10 |
| G4 | **Merge classes are higher than the PRD's cost line implies.** The R1 packs PR and the identity-passthrough PR both touch `.github/workflows/ci.yml`, which is `core` in `policies/merge-classes.yaml` for both repos; the site-promote, delete-op, and bound-channel PRs are `b` (control-api); agent-packs `pack.yaml` bumps are `b` (release shape lifted). Casey's merge is needed on all of them | medium | section 5 merge class column |
| G5 | **Conflict hot spot.** The site-promote, delete-op, and bound-channel PRs are `DIRTY`; the site-promote and delete-op PRs both edit `docs/runbooks/site-module.md`; the delete-op PR and the merged push-pre-check PR both edit `runners.js` and `card_dispatch.test.js`. Rebase the delete-op PR first, then the site-promote PR | medium | order step 1 |
| G6 | **`website-module` is at the lint cap.** After the R1 packs PR the skill is 65,100 bytes against a 64 KiB lint cap, about 400 bytes of headroom; agent-packs main CI has been red on that skill since the earlier workflow-text packs PR. Any further text (D3/D4/D5 answers, bound-channel follow-ups) needs a split into `references/` first | medium | U4 |
| G7 | **EC does not get the R1 packs PR's main routing line.** EC's tenant pack replaces main's `AGENTS.md`, so the "website work goes straight to the website seat" line in spoke-base never reaches EC (stated in the R1 packs PR's "Not in this PR") | medium | U5 |
| G8 | **The board as "the only shared record" needs a writable seat.** B4 says that after S9 the card is the only place main and the spoke admin see state, but S4 (the seat moves its own cards) is "should" and depends on the shared tenant Planka client or per-seat identity (runtime-specialists D13, P8), which nobody has carded | medium | U13; recommend S4 → must when S9 is on for a spoke |
| G9 | **RAG is a document path the PRD does not name.** C1 gives every seat `rag-search`; S6 and D11 talk only about SharePoint and Drive. The identity-passthrough PR already gates `rag-mcp`'s `sharepoint_access_scope` per turn, so the build is covered; the PRD text and the verify turn (S10, R4) should name it | low | U8 (verify), PRD text at next revision |
| G10 | **Rename while a proposal is pending is untested.** S7 assumes main can self-service update `name`/`description` on `marketing` while the nine-skill update waits; whether the registry accepts a second update on a row with a pending one is not in the plan or tests | low | U6 step check |
| G11 | **"Round" is undefined for the metrics.** Section 8 groups `site.dev-built` events "by the Teams round"; no rule says what a round is in the data | low | U12 |
| G12 | The version-overlap packs PR and the R1 packs PR both bump hub 0.3.54 / hub-customer 0.1.4; whichever merges second re-runs `tools/regen-changed-packs.sh` | low | order note |
| G13 | **The R1 packs PR draft still carries a promote path that failed on EC** (2026-11-03 Tenant D promote failures; checked against website-module 1.4.2 on agent-packs main, website-module 1.5.0 on branch `claude/website-specialist-r1`, `tenants/tenant-d/defaults/personas/main/AGENTS.md`, `tenants/tenant-d/skills/website-module/references/ownership.md`). Three parts. **Who:** EC main sends the lasting source to `marketing` and publish or rollback to `engineering`, but ownership.md says marketing opens the promote pull request while the skill table says engineering does the change; D4 says only main or engineering calls `site-promote` and a runtime specialist is 403, so U5 as written ("site work goes straight to the website seat") would keep marketing on the promote. **How:** live section 2 says a promote is `POST /runners` with review true, but the API refuses a bare body (dispatch requires a card) and a card whose description has no `## BRIEF` (missing BRIEF), and comments are not read; marketing then dispatched kind `llm` runners that timed out and opened no pull request on 2026-11-03 (`eca38674`, `2dcffe81`, `f538214b`); the R1 packs PR Promote section says `POST /site-promote` with a sha, but step 2 of that same draft still says that when a person asks to promote, set review true and `POST /runners` — delete that sentence; a promote is not a card brief and not an llm runner; a 404 means the route is not pinned, so do not fall back to a hand-written runner. **Publish:** section 5 of both 1.4.2 and the R1 packs PR draft still says the fleet gate is open and that filing `site-publish` can apply immediately — but Tenant D is tenant-user, and the next bullet says the opposite; delete the open-gate bullet; a publisher withdraw is terminal for that sha: do not file it again and do not keep a runner going. An earlier change (Pulse Request publish plan) leaves the new spoke-agent phrase out of scope, so it does not fix these | high | the R1 packs PR before merge; U5 |
| G14 | **Publish or rollback approval depends on chat phrasing, not a principal.** 2026-11-03: Tenant D refused a rollback approval posted in a Teams channel and demanded a DM containing the exact phrase "publish the rollback" (C04 residual, card `9000000000000001037`, https://boards.axle.example.com/cards/9000000000000001037). Approval of a site publish or rollback turns on channel-vs-DM and an exact chat phrase (C02 option B), not on an authenticated principal, so an approval a person has actually given can be refused and re-asked. The Pulse Request publish plan PR does not cover approving from a spoke-provided link | high | U14; brief [pulse-sso-approve-link-plan.md](pulse-sso-approve-link-plan.md); tracking card `9000000000000001037` |

### 1.3 What each open decision blocks

| Decision (PRD recommendation used in this plan) | Blocks | If Casey picks differently |
|---|---|---|
| D1 runtime specialist by default, pack persona where a pack has one | U7 (R3 seat per spoke); the R1 packs PR template text already assumes yes | U7 becomes pack PRs per spoke (class b each) |
| D3 batch ends with the person's "that's it" or the pending dev link | U5 (EC routing text); the R1 packs PR website-module text | one skill edit, after U4 frees headroom |
| D4 main or engineering calls `site-promote` | the site-promote PR (route refuses a specialist persona), the R1 packs PR promote section, U9 runbook section 4 | the site-promote PR must allow the specialist persona: a control-api change, class b |
| D5 self-review enough for tweaks; reviewer spawn for new page or redesign | the R1 packs PR template `AGENTS.md` | template edit (class a) |
| D6 approve the pending EC update as is | U6 (R2) entirely | trimmed body, then a second approval and restart |
| D7 neither media option, since D12 is yes | close card `9000000000000001088` as superseded | n/a unless D12 is reversed |
| D8 `Cross-department` holds the board when no department owns the site | U7 for spokes without a marketing project | a per-spoke project provision step |
| D9 one business day for site tickets | no unit (Sonya rule exists, W9) | none |
| D10 board, overlay and seat in the enable checklist | U9 (runbook), U7 | U9 drops the B5 steps |

## 2. Summary

Most of the PRD is already built or in draft: the workflow text (earlier workflow-text packs PRs, merged and on EC), the failure signal and push pre-check (earlier axle PRs, merged, not pinned), the promote path and delete op (the site-promote and delete-op PRs, open), the bound channel (the bound-channel PR, open), the template, 1.2.0 skill and website-module 1.5.0 (the R1 packs PR, draft) and the identity passthrough (earlier axle PR + the P10 packs PR, drafts). This plan does not redo any of that. G13 (2026-11-03) is a correction the R1 packs PR draft must absorb before it merges. It is not a second promote implementation. The Pulse Request publish plan PR does not cover it. It adds the 14 units nobody has carded (pins, the Pulse failed-build view, the D12 audit view, the skill split, EC's own routing text, the EC and per-spoke rollouts, the verify check, the runbook, the passthrough switch, the server-side template field, metrics, per-seat Planka identity, the Pulse SSO approve page) and fixes the order so the security-sensitive pieces cannot land in the wrong sequence.

## 3. Current state (verified 2026-11-02)

| Area | Today | Source |
|---|---|---|
| Workflow skill | website-module 1.4.1, runtime-specialists 1.1.0, workflow-board 1.2.0, board-conventions 1.5.0; spoke-base 0.4.73 | `your-org/packs-repo:spoke-base/pack.yaml`, skill front matter |
| EC pack | tenant pack 0.2.82 on spoke-base 0.4.73 (contains the earlier workflow-text packs PRs) | `your-org/fleet-repo:spokes/tenant-d/values.yaml` |
| Platform fixes | failed-builds PR merged `f9acb680`, push-pre-check PR merged `6347d000` (not yet in a pinned image); site-promote and delete-op PRs open, `DIRTY` | earlier axle PRs (failed builds, push pre-check, site-promote, delete op) |
| Bound channel | open, `DIRTY`, class b | earlier axle PR (bound channel) |
| R1 | R1 packs PR draft (spoke-base 0.4.74), CI green per its body, touches `.github/workflows/ci.yml` (core) | earlier packs PR (R1) |
| P10 | identity-passthrough PR draft (core: `.github/workflows/ci.yml`), P10 packs PR draft stacked on the R1 packs PR; switch `governedGateway.tenants.<slug>.actorPassthrough` default off | earlier axle PR (identity passthrough), earlier packs PR (P10) |
| Roster | `governedGateway.specialistRoster.enabled: true` on the hub | `your-org/fleet-repo:hub/values.yaml` |
| Actor ACL | `actorAcl: true` on tenant-d only | same file, mcp-sharepoint tenant policy |
| Canary | `roster.yaml` `canary: tenant-a-energy`; its GKE gateway `replicas: 0` since the U17b cutover | `your-org/fleet-repo:roster.yaml`, `spokes/tenant-a-energy/values.yaml`, ADR-012 |
| Site spokes | tenant-a-energy, brightwire, tenant-c, tenant-d | `your-org/fleet-repo:spokes/*/modules.yaml` |
| Verify | `POST /api/tenants/:slug/verify-turns` exists; hub-agent skill `spoke-verification` | `brightwire-ai/axle:services/control-api/src/app.js`, `docs/skills/hub-agent/spoke-verification/SKILL.md` |
| Merge classes | axle: control-api, governed-gateway, charts/axle-hub b; `.github/**` core; docs, sidecar, runner, mcp, site-builder a. agent-packs: skills a, `pack.yaml` b, `.github/**` core. fleet: hub/** and customer spokes b, tenant-a-energy a | `your-org/fleet-repo:policies/merge-classes.yaml` |

## 4. P0 preliminary research

### 4.1 Questions the plan depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Where do canary-first steps run while the tenant-a-energy GKE gateway is at 0 and `fleet-canary` is not provisioned? | No live roster canary on GKE; EC is the only actor-ACL tenant | blocked-human (section 9) |
| Q2 | Does the bound-channel PR widen access without the identity-passthrough PR? | Yes, per the identity-passthrough PR "Found while building" | answered → order rule |
| Q3 | Is R1 built? | Yes, draft R1 packs PR | answered |
| Q4 | Where are `specialist-passthrough.audit` lines queryable for a Pulse view? | Connector stdout today; the store for Pulse is not chosen | open, U3 P0 |
| Q5 | Can a specialist row take a self-service update while another update is pending? | Not found in plan or tests | open, U6 check |

### 4.2 What was read

- `brightwire-ai/axle:docs/prd/website-module-and-website-specialist-prd.md` at `86bef89e`: the requirements.
- earlier axle PRs — failed builds, push pre-check, site-promote, delete op, bound channel, accounting specialist template PRD, per-turn identity passthrough: state, files, conflicts.
- earlier packs PRs — R1, P10 skill text, version overlap; `spoke-base/pack.yaml`, skill versions on main.
- `your-org/fleet-repo:roster.yaml`, `hub/values.yaml`, `spokes/*/modules.yaml`, `spokes/*/values.yaml`, `policies/merge-classes.yaml`, `policies/hub-admin.yaml` (delegation routes).
- `brightwire-ai/axle:docs/adr/ADR-012-generic-canary-tenant.md`, `docs/templates/plan-template.md`, `services/control-api/src/app.js`.
- Hub cards web-prd, WEB-PRD-PLAN, R1, P10, the four EC website speed cards, the bound-channel card.

### 4.3 Exit

`plan_ok` with one `blocked-human` question (Q1) that gates only U10 and the canary half of U8.

## 5. Work breakdown

Harness and model follow `policies/hub-admin.yaml` delegation: routine coding = Cursor private worker on its default model (fallback Cursor cloud); hard coding = the same harness on `claude-opus-5-5`, reason stated. Human steps are Casey's.

### 5.1 Already carded (reused, not duplicated)

| Unit | Repo | Card | Merge class | Waits on |
|---|---|---|---|---|
| failed builds visible | axle | `9000000000000001084` | merged | pin (U1) |
| push pre-check | axle | `9000000000000001085` | merged | pin (U1) |
| site-promote {sha} | axle | `9000000000000001086` | b | rebase after the delete-op PR; D4 |
| delete op | axle | `9000000000000001087` | b | rebase on main |
| bound channel (P9) | axle | `9000000000000001090` | b | G1 rule; reviewer comments |
| R1 template, 1.2.0, 1.5.0 | R1 packs PR | `9000000000000001093` | core | D1, D3, D4, D5 answers fold in; G13 before merge. Do not merge the R1 packs PR while the draft still says a promote is `POST /runners` with review true, or that the fleet gate is open. Eval: preview edits stay on `site_preview_push`; only main or engineering calls `site-promote`; a specialist does not open an llm runner or a card brief; section 5 has no open-gate sentence; a publisher withdraw stops that round |
| P10 passthrough | an earlier change, P10 packs PR | `9000000000000001094` | core | R1 packs PR merged first (stack) |
| Accounting template (C5) | an earlier change | none found on Local agent orchestration | a (docs) | its own PRD |
| D7 fallback media grant | none | `9000000000000001088` | none | close as superseded (D12 yes) |

### 5.2 New units

| # | Unit | Repo | Scope | Tests | Merge class | Harness / model | Order | Waits on |
|---|---|---|---|---|---|---|---|---|
| U1 | Pin the site fixes | your-org-fleet | Pin control-api, site-builder, sidecar and runner images carrying the failed-builds and push-pre-check fixes on the hub and the four site spokes; repeat for the site-promote and delete-op PRs when merged | `site-review` on EC returns `dev.status`; a known-bad push returns 400; spoke-verification directive green | b (hub, customer spokes) | Cursor, default model | 1 | Q1 for the canary step; site-promote and delete-op merge for the second pin |
| U2 | Pulse failed-build view (P6) | axle | Pulse Website page shows `dev.status`, attempted sha, served sha and the redacted error tail from site-review | Pulse unit tests on the manifest fields; a fixture with `failed` renders the tail | b (`services/pulse` unlisted) | Cursor, default model | 2 (parallel with U1) | none (failed-builds PR merged) |
| U3 | D12 (e) audit view | axle | Pulse page and weekly digest line of per-specialist actor reads from `passthrough` / `specialist-passthrough.audit` records (persona, actor, turn, source message; never content) | fixture audit lines render; no content field present; digest line count | b | Cursor, default model (P0: Q4, where the lines are stored) | 5 | identity-passthrough PR merged |
| U4 | Split website-module | agent-packs | Move one large section of `website-module/SKILL.md` to `references/` to restore at least 4 KiB headroom; keep every eval marker | `lint-skill`, `eval-skill`, size check | a | Cursor, default model | 3 (right after R1 packs PR) | R1 packs PR merged |
| U5 | EC routing and overlay (G13 split) | agent-packs | EC tenant `defaults/personas/main/AGENTS.md` and `skills/website-module/references/ownership.md` match the D4 split: the website seat (`marketing` until renamed Website) does preview edits only and does not promote; main or engineering calls `site-promote`; engineering files `site-publish` and rollback and never approves; one batch per round (D3 text) | tenant pack `validate-pack`, `eval-skill`; regex fixture that fails if either file tells `marketing` to open the promote pull request, to `POST /runners` for a promote, or to file `site-publish` | b (`pack.yaml` release shape) | Cursor, default model | 4 | R1 packs PR; D3; G13 |
| U6 | EC rollout (R2) | your-org-fleet + human | Casey approves the pending `marketing` update; pin EC tenant pack on spoke-base 0.4.74+ in a quiet window; main renames the seat Website and runs the verify turn; result on the EC Website board Cadence card | `GET .../specialists` matches the template; verify report names the skills, push tool, SharePoint read result; Q5 checked first | b | Cursor, default model (fleet PR); Casey approves | 6 | D6; U4, U5; U1 |
| U7 | Other site spokes (R3) | agent-packs + spoke turns | Ownership overlays for brightwire (`sophia-marketing`), tenant-c, tenant-a-energy; Website board and seat-from-template created by each spoke's main on a person's ask | overlay present per tenant; board and seat checked by U8 | a (skills) + b (pack bump) | Cursor, default model | 8 | D1, D8, D10; U8 |
| U8 | Website-seat verify check (R4) | axle | `docs/skills/hub-agent/spoke-verification/SKILL.md`: website-seat check (skills vs `template.json` verify spec, `site_preview_push` listed, site-review readable, one SharePoint/Drive/RAG read, drift) | `ci/doc_lint.py`; one verify-turns run on EC after U6 | a | Cursor, default model | 5 | R1 packs PR merged; Q1 for the dry round |
| U9 | Runbook and plan amendments (R5) | axle | `docs/runbooks/site-module.md` section 2 enable steps (board, overlay, seat from template), section 4 `site-promote {sha}`; `docs/plan/runtime-specialists-plan.md` D5 amended to D11 with P10 | `ci/doc_lint.py` | a | Cursor, default model | 7 | D10; site-promote PR merged |
| U10 | Turn on the passthrough (R7) | your-org-fleet | `governedGateway.tenants.<slug>.actorPassthrough: true`, canary first, then EC; re-run the verify turn with a library read Cynthia can reach and one she cannot | allowed read with actor in audit; refused read; cron-turn read refused | b (hub values) | Cursor, default model; Casey flips | 9 | identity-passthrough PR + P10 packs PR pinned; U3; G1 rule; Q1 |
| U11 | Registry `template` field (P11, could) | axle | Control API `template` on create and update: validate against the pack template, record name and version, server-side drift | control-api tests: valid, invalid, drift | b | Cursor on `claude-opus-5-5`: crosses the pack/control-api boundary without core learning tenant names, plus a schema migration | 11 (backlog) | U8 experience |
| U12 | Website metrics (R6) | axle | `tools/` script: rounds (defined as dev-link message to the next dev-link message), pushes per round, failed builds fixed on the next push, promote lead time, from site events and the board; weekly line on the hub card | script unit tests on fixture events | a | Cursor, default model | 10 | U6 live for two weeks |
| U13 | Per-seat Planka identity (S4, P8) | axle + your-org-fleet | A Planka user per runtime specialist (runtime-specialists D13): Control API provisions it, chart syncs the key, gateway `personas` gains the seat id; the seat moves its own cards | control-api and chart tests; a card move by the seat in board history | b | Cursor on `claude-opus-5-5`: identity and credential provisioning across Control API, chart secrets and gateway persona lists | 9 | bound-channel PR merged; recommend S4 → must when S9 is on |
| U14 | Pulse SSO approve page (C04 residual, option A) | axle | A one-click approve page in Pulse under tenant SSO for `site-publish` (publish and rollback): the principal is a tenant Keycloak JWT; the spoke agent replies with the Pulse URL to start or approve the publish, the same from a channel or a DM; approval depends on the authenticated principal, not on channel-vs-DM or an exact chat phrase. The C02 option B DM and exact-phrase verify path stays unchanged until this unit replaces it; this unit does not loosen it. Tracking card `9000000000000001037` (https://boards.axle.example.com/cards/9000000000000001037). Implementation units are A1–A3 in [pulse-sso-approve-link-plan.md](pulse-sso-approve-link-plan.md); the C02 option B cut-over stays a later step in that brief | Pulse and control-api tests: an approve with a valid tenant Keycloak JWT records the principal and approves; without a valid tenant JWT the approve is refused; the URL handed out by the spoke works identically from a channel and a DM | b (`services/pulse`, `services/control-api`) | Cursor on `claude-opus-5-5` for A2 (the open-gate filing branch and the rollback dev-sha exception); A1 and A3 on the default model. Detail in the brief | 12 (backlog) | brief [pulse-sso-approve-link-plan.md](pulse-sso-approve-link-plan.md); G14 |

Cards (Local agent orchestration, Backlog, `seat:cursor`, parent WEB-PRD-PLAN `9000000000000001095`): U1 `9000000000000001096`, U2 `9000000000000001097`, U3 `9000000000000001098`, U4 `9000000000000001099`, U5 `9000000000000001100`, U6 `9000000000000001101`, U7 `9000000000000001102`, U8 `9000000000000001103`, U9 `9000000000000001104`, U10 `9000000000000001105`, U11 `9000000000000001106`, U12 `9000000000000001107`, U13 `9000000000000001108`. U14 has no new card: it is tracked on the C04 residual card `9000000000000001037` (https://boards.axle.example.com/cards/9000000000000001037). Its engineering brief is [pulse-sso-approve-link-plan.md](pulse-sso-approve-link-plan.md).

### 5.3 Order

1. Rebase the delete-op PR, then the site-promote PR (G5); review the bound-channel PR but do not pin it on EC yet (G1). U1 first pin (failed-builds and push-pre-check fixes) and U2 in parallel.
2. Casey answers D1, D3 to D10 on web-prd (recommendations above), then the R1 packs PR takes the answers and merges (core); whichever of the version-overlap or R1 packs PRs merges second re-runs the pack regen (G12). U4 straight after.
3. U5, then U6 (EC rollout) once D6 is approved.
4. The identity-passthrough PR + P10 packs PR merge and pin together with the bound-channel PR on EC, never the bound-channel PR alone (G1). U3 and U8 in that window.
5. U9, then U7 spoke by spoke, then U10 (switch on) once U3 is live and Q1 has an answer, then U13, U12 after two weeks, U11 last; U14 (backlog) follows [pulse-sso-approve-link-plan.md](pulse-sso-approve-link-plan.md): A2, then A1, then A3. The C02 option B cut-over is a later step in that brief, not part of A1–A3.

## 6. Verification and acceptance

- Each unit's tests in section 5.2 pass in its PR; doc units pass `ci/doc_lint.py`.
- EC: after U6 one feedback round produces one push, one verified build, one dev link; the verify report is on the Website board Cadence card.
- After U10: the connector audit shows a specialist read with Cynthia as actor and the website seat as persona; the same read on a cron turn is refused; the U3 view shows both.
- PRD-level checks are the PRD's own (section 7 there).

## 7. Decision map

See section 1.3. D2, D11 and D12 are decided; the plan uses the PRD's recommendation for D1 and D3 to D10 and names what changes if Casey decides otherwise.

## 8. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | about 95 to 170 USD LLM (11 Cursor default units at about 3 to 8 USD, U11, U13 and U14 on Opus at about 15 to 30 USD each); about 13 runner hours; about 3 Casey hours | sizes of comparable units (the EC website speed fixes, R1 packs PR, Pulse Request publish plan PR) | 1.5 x |
| Run cost | none new; website seat on the `plan` lane under the existing specialist spend cap | PRD cost line | n/a |
| Cost avoided | EC rounds of about 10 pushes falling to 1 or 2; hub tickets for agent-fixable faults | PRD section 8 | n/a |

## 9. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The bound-channel PR pinned on EC before the identity-passthrough PR stamps a specialist with a person's actor ungated (G1) | medium / high | order rule 4; U10 checklist refuses it; rollback = unpin the bound-channel change |
| No live canary for the passthrough (G2) | high / medium | Q1 below |
| `website-module` over the lint cap blocks the next skill edit (G6) | high / low | U4 straight after the R1 packs PR |
| EC restart mid-turn on the pin | low / medium | idle check and quiet window (rollout-pins) |
| Board out of date once the channel is bound (G8) | medium / medium | U13; until then the seat moves cards through the shared client and R4 checks card history |

Open questions for Casey (decision-blocking only):

- **Q1 (platform trade-off):** with the tenant-a-energy GKE gateway at 0 and `fleet-canary` not yet provisioned, where do the canary-first steps for U8's dry round and U10 run? Options: (a) wait for ADR-012's `fleet-canary`, (b) turn the switch on EC directly with the audit view (U3) live and a one-day watch, (c) bring the GKE tenant-a gateway back for the test. Recommendation: (b), because EC is the only actor-ACL tenant, so the canary would not exercise the same path anyway.
- D1, D3 to D10 as in PRD section 9.

## 10. Sources

- `brightwire-ai/axle:docs/prd/website-module-and-website-specialist-prd.md` — the PRD (v0.3, D12 decided)
- earlier axle PRs — EC website speed fixes (failed builds, push pre-check, site-promote, delete op)
- earlier axle PR — bound specialist channel
- earlier axle PR — accounting specialist template PRD
- earlier axle PR — per-turn identity passthrough (P10)
- earlier packs PRs — R1, P10 skill text, and version overlap
- `your-org/fleet-repo:roster.yaml` — canary and order
- `your-org/fleet-repo:hub/values.yaml` — specialist roster, actor ACL tenants
- `your-org/fleet-repo:spokes/tenant-a-energy/values.yaml` — GKE gateway at 0
- `your-org/fleet-repo:spokes/tenant-d/values.yaml` — EC pack pin
- `your-org/fleet-repo:policies/merge-classes.yaml` — merge classes
- `your-org/fleet-repo:policies/hub-admin.yaml` — delegation routes
- `ADR-012` — generic canary tenant

## Implementation status

- 2026-11-02 — plan drafted after P0; PRD facts fixed on the PRD PR branch (`3a18e9c`); draft plan PR opened; 13 unit cards created
- 2026-11-03 — G13 added (merge gate on the R1 packs PR and on U5); the Pulse Request publish plan PR unchanged
- 2026-11-03 — G14 added (Tenant D rollback approval refused in a channel, demanded a DM with "publish the rollback"; approval hangs on channel-vs-DM and an exact phrase, not a principal) with U14, the Pulse SSO approve page for site-publish under a tenant Keycloak JWT principal (option A); the C02 option B path stays unchanged until A replaces it; tracking card `9000000000000001037`, next step an engineering brief; the Pulse Request publish plan PR unchanged
- 2026-11-10 — U14 engineering brief written at [pulse-sso-approve-link-plan.md](pulse-sso-approve-link-plan.md) (A1 Pulse link page, A2 `pulse-link` plus rollback binding plus `approveLinks`, A3 spoke URL reply). C02 option B stays in place until the later cut-over in that brief. The Pulse Request publish plan PR unchanged.
