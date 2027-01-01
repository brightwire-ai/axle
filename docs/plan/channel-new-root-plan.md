# Channel new-root (Mattermost + MS Teams): implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research); refreshed 2026-10-03 after rebase onto main. OpenClaw 2026.9.5 is still the current gateway version (`services/gateway-image/cloudbuild.yaml` `_OPENCLAW_VERSION`). Scope unchanged vs CH01. |
| Author | Carlos (hub main), 2026-09-26 |
| Reviewer(s) | Gabriela (routine docs/**); Casey marks ready and merges |
| PRD | none: single capability gap; related `docs/plan/msteams-bots-plan.md`, `docs/runbooks/channels.md` |
| Date | 2026-10-03 |
| Cost estimate | dev: ~40 USD / ~1–2 coder days · run: 0 USD/month (section 7) |

## 1. Summary

Hub and spoke agents must be able to **intentionally start a new conversation root** on Mattermost and Microsoft Teams from a session that is already bound to another thread. Today, a thread-bound Mattermost session forces proactive `message(action=send)` posts in the **same channel** onto the current root via `sourceReplyRoute=current-source`, even when `replyTo` and `threadId` are omitted. Isolated subagents often lack the `message` tool entirely. Cross-channel send is only a partial workaround. Spoke agents on MS Teams need the same explicit new-root contract for multi-workstream operations (status threads, residual handoffs, tenant cutovers). This plan defines the product contract, verification, and work units — not a skill-only documentation fix.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| MM skill doctrine | Proactive send with neither `replyTo` nor `threadId` is documented as a new root; also states a thread-bound session always threads | pack skill `mattermost-comms` (fleet-wide); live contradiction 2026-09-26 |
| Live hub MM | Session on Hand-offs root `tntkrm46…`; same-channel send receipt always `replyToId=tntkrm46…`, `sourceReplyRoute=current-source` (probe ids `4erpedou…`, others) | hub ops 2026-09-26 |
| Cross-channel workaround | Send to a different channel (`#tenant-c`) yields empty `replyToId` true roots | hub ops 2026-09-26 (`nzp4hga7…`, roots `39y7u9…`, `c6iutkhs…`) |
| Subagent | Isolated subagent tasked to post a root had **no** `message` tool | hub subagent run `3feb1c9e…` 2026-09-26 |
| Gateway version | OpenClaw **2026.9.5** is still the current gateway pin (rechecked 2026-10-03; not a newer release) | `services/gateway-image/cloudbuild.yaml` `_OPENCLAW_VERSION` |
| Legacy mm-rootid | Patch guaranteed root_id is a root (not a leaf) to stop orphan roots / Invalid RootId; **not enabled** on openclaw 2026.9.5; fail-fast stub | `brightwire-ai/axle:services/gateway-image/patches/mm-rootid/README.md`, `…/patch.py` |
| Teams bots | Single-account `@openclaw/msteams`; persona fan-out by bindings; no documented agent API for “start new conversation/topic from thread-bound session” | `brightwire-ai/axle:docs/plan/msteams-bots-plan.md`, `docs/runbooks/channels.md` |
| replyToMode | Hub/spokes use `channels.mattermost.replyToMode=all` for normal auto-threading of session replies | `docs/runbooks/channels.md`; mattermost-comms |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is omit-reply-fields sufficient for a new root from a thread-bound session? | Skill claims yes | **No** on live hub same-channel: receipt still sets `replyToId` to session root | answered |
| Q2 | Does mm-rootid solve forced new-root? | Avoid wrong fix | **No** — it prevents leaf-as-root / orphans; opposite class; not enabled | answered |
| Q3 | Is cross-channel the product answer? | Workaround vs fix | **No** — only works when another channel exists; fails for same-channel workstream split | answered |
| Q4 | Where does the inject live (core message-action-runner vs channel plugin)? | Patch target | Partially known: mm-rootid notes `message-action-runner` + `replyToMode` inject; Mattermost plugin is `@openclaw/mattermost` outside image dist | open (code read in implement unit) |
| Q5 | What is the Teams parity primitive? | Design | open: new 1:1 chat vs new topic in team channel vs explicit conversation id clear | blocked-human / design |
| Q6 | Should subagents always get `message`? | Tool policy | Prefer task-scoped grant when objective is channel post; not blanket | answered (preference) |

### 3.2 What was read

- `brightwire-ai/axle:services/gateway-image/patches/mm-rootid/README.md` — legacy three-layer root_id fix; not ported; verify upstream first.
- `brightwire-ai/axle:services/gateway-image/patches/mm-rootid/patch.py` — fail-fast stub on 2026.9.5.
- `brightwire-ai/axle:docs/plan/msteams-bots-plan.md` — Teams wiring standard; no new-root agent contract.
- `brightwire-ai/axle:docs/runbooks/channels.md` — channel plugin trust, bindings, Teams webhook health.
- Live hub Mattermost tool receipts 2026-09-26 (this session).

### 3.3 Findings that change the plan

- Skill-only edits are insufficient; gateway/session reply routing must offer an explicit opt-out.
- mm-rootid must not be re-enabled as the “fix” without a separate new-root feature.
- Teams must be in scope from day one so spoke agents do not inherit a Mattermost-only escape hatch.

### 3.4 Exit

plan_ok for Mattermost forced new-root + tool policy; Teams shape has one human design question (Q5).

## 4. Target design

### 4.1 Contract (channel-agnostic)

Agents need one explicit send mode:

- **Reply in current thread** (default when session is thread-bound): today’s behavior under `replyToMode=all`.
- **New root in target channel/conversation**: must **not** inherit session `topic_id` / `currentThreadTs` / Teams conversation reply chain.

Proposed tool shape (name TBD in implementation):

```text
message(action=send, channel=mattermost|msteams, target=…, newRoot=true, message=…)
```

Rules:
1. `newRoot=true` (or equivalent) clears session reply injection for that send only.
2. Receipt must include empty parent/root fields for MM (`replyToId` empty / `root_id=""`) or the Teams equivalent; `ok:true` alone is insufficient (mattermost-comms already requires post-send verify).
3. Default remains thread-safe: omitting `newRoot` must not create orphans (mm-rootid class of bugs stays fixed).
4. Subagent tool profiles that include “post to channel” objectives must expose `message`.

### 4.2 Mattermost

- Implement in gateway message path and/or `@openclaw/mattermost` so thread-bound sessions can same-channel new roots.
- Do not globally set `replyToMode=off` (breaks normal chat).
- Update `mattermost-comms`: remove the false “omit fields always works from thread-bound session” claim; document `newRoot` + receipt verify.

### 4.3 MS Teams

- Same agent-visible contract on `@openclaw/msteams`.
- Define parity primitive (Q5): preferred default — **new topic / new thread under the team channel** when the session is already in a team conversation; document 1:1 DM new chat as a separate mode if required.
- Fixture on a Teams-enabled spoke (tenant-c or tenant-d) after teams-verify green.

### 4.4 Out of scope

- Human paste-a-root as primary product path.
- Control API free-form Mattermost post route (unless implementation chooses it as a deliberate secondary path).
- Changing Bot Framework JWT / egress (separate Teams E2E track).

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| 1 | Code-locate inject path on openclaw 2026.9.5 (message-action-runner + mattermost plugin) | coder / coordinator | — | File paths + one-paragraph RCA on card CH01 | 2 h |
| 2 | Gateway/tool: `newRoot` (or equiv) for Mattermost same-channel | coder | 1 | Unit/integration test: thread-bound session send with newRoot → empty root_id | 1 d |
| 3 | Subagent/tool policy: message available for channel-post tasks | coder / packs | 2 | Subagent fixture can post a root | 0.5 d |
| 4 | MS Teams parity send mode + docs | coder | 1, Q5 | Documented + test on one Teams spoke | 1 d |
| 5 | Skills: mattermost-comms + msteams-comms match live contract | packs runner | 2, 4 | eval fixtures green; no contradicting sentences | 0.5 d |
| 6 | Hub soak: from EC thread, same-channel #handoffs new root for a disposable topic | main + Casey | 2 | Receipt empty replyToId; human confirms in UI | 0.5 h |

## 6. Verification and acceptance

- Automated: send with `newRoot` from a synthetic thread-bound session → parent empty; send without `newRoot` still threads.
- Live hub: from this EC Hand-offs session, create a disposable root in `#handoffs` without leaving the channel.
- Live Teams spoke: agent starts a new topic/conversation from an existing thread-bound Teams session (definition per Q5).
- Skills and CH01 acceptance checkboxes ticked with PR links.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | ~40 USD LLM + ~1–2 coder days + 1 h human design (Q5) | CH01 card; similar gateway channel fixes | 1.5 x |
| Run cost | 0 | no new services | — |
| Cost avoided | Failed multi-workstream ops; human paste-root tax; wrong-thread status | 2026-09-26 CI/EC incident | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| newRoot mis-used → orphan noise in busy channels | medium / medium | Explicit opt-in only; skills ban newRoot for acks/status in existing threads |
| Patch in wrong layer (core vs plugin) | medium / high | Unit 1 RCA before code |
| Teams API cannot start topic the way MM can | medium / high | Q5 early; document least-capability parity |
| Re-enabling mm-rootid without newRoot confuses failure modes | low / medium | Keep features separate in code and docs |

Open questions for a human:
1. Q5 Teams primitive (new topic vs new chat).
2. Prefer upstream OpenClaw PR vs axle gateway-image patch vs both.

## 9. Sources

- `brightwire-ai/axle:services/gateway-image/cloudbuild.yaml` — `_OPENCLAW_VERSION` still `2026.9.5` (rechecked 2026-10-03)
- `brightwire-ai/axle:services/gateway-image/patches/mm-rootid/README.md` — legacy root_id handling; not a new-root feature; not enabled on 2026.9.5
- `brightwire-ai/axle:services/gateway-image/patches/mm-rootid/patch.py` — fail-fast stub
- `brightwire-ai/axle:docs/plan/msteams-bots-plan.md` — Teams bot standard; no agent new-root contract
- `brightwire-ai/axle:docs/runbooks/channels.md` — channel plugins, reply/bindings context
- `brightwire-ai/axle:docs/templates/plan-template.md` — plan shape
- Live hub Mattermost receipts 2026-09-26 — same-channel inherit vs cross-channel true root
- Planka CH01 https://boards.axle.example.com/cards/9000000000000001036

## Implementation status

- 2026-09-26 — plan drafted (P0 research from live hub incident + mm-rootid read); card CH01 opened
- 2026-10-03 — rebased onto current main; date and status refreshed. OpenClaw 2026.9.5 remains the pinned gateway. Product scope unchanged vs CH01 (https://boards.axle.example.com/cards/9000000000000001036): explicit same-channel new root, receipt proof, subagent `message` for channel-post tasks, MS Teams parity, pack skill update after code. Out of scope stays global `replyToMode=off` and human paste-a-root as the primary path.
