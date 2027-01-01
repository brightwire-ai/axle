# PRD: the hub admin assistant kit

| Field | Value |
|---|---|
| Status | v0.8, 2026-11-02: HK-D14 and .1 to .4 decided (a) (Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`) (one card watchdog for hub agents and the assistant, section 6.12, phase 9 units P9.3 to P9.7). v0.7, 2026-10-30: HK-D13 decided (Casey, 2026-10-30, on a pull request: "Let's start with project management and planka comments. Improve the planka use by coding sub-agents. We can do weekly local memory uploads to the hub."): the card is the memory, a report contract for coding sub-agents (section 6.11, phase 11), and a weekly local memory upload from each workstation (section 6.10.3, phase 10h). F21 to F24. v0.6, 2026-10-30: HK-D12 mechanism (a) and HK-D12.1 (a) decided as recommended (Casey, 2026-10-29, "proceed with your recommendations", on a pull request). Review pass on a pull request, plus the as-run notes for the 2026-10-29 switchover and an earlier change (10a and 10f done): goal G7, Q7 and Q8, F18 to F20, section 6.10 marked decided, 6.10.1 scope and summariser guard, 6.10.2 insert-time redaction, dedupe, caps and withdraw, reader callers and limits, phase 10 gates, rollback and acceptance rows. v0.5, 2026-10-29: HK-D11 and .1 to .3 decided as recommended (Casey, 2026-10-29 about 22:20Z, "Regarding PR 1193, go ahead and proceed with your recommendations" (relayed by the hub-admin-kit-rollout session; confirmed by Casey in that session and recorded at merge, 2026-10-29 22:19Z)); phase 10 approved at about USD 330, cap 450. Added the one-time Claude Code session history (section 6.10.1) and HK-D12, ongoing write-back through `hub_memory_note` (section 6.10.2). v0.4: HK-D11 proposed (a `hub-admin-assistant` wing in the hub MemPalace, section 6.10, phase 10). v0.3, 2026-10-29. v0.2: Casey decided HK-D1 to HK-D7 and approved the build (about USD 1,900) at 10:42 CT. Phases 1 to 4 merged; Brightwire runs in shadow (section 7.1). v0.3: HK-D7 amended, and HK-D8 to HK-D10 added: hub admins from the Keycloak group, harness neutrality, Azure and Teams readiness (Casey, 2026-10-29 afternoon). New phases 7 to 9 (section 8). Docs only |
| Owner | platform |
| Author | Claude Code CLI on the Mac Studio (planning lane, Fable 5), as the hub-admin assistant for Casey; v0.4 by Claude Code (Opus 5.5), card [HAK-MEM](https://boards.axle.example.com/cards/1896829089226950645) |
| Critic | reviewer persona on `docs/**` |
| Card | [HAK](https://boards.axle.example.com/cards/1896625565977282123) on Local agent orchestration |
| Parents | [MemPalace memory layer](mempalace-memory-prd.md) and [plan](../plan/mempalace-memory-plan.md) (R2, R11-R14, R24, R25, R27, R29, R43; D1, D2, D14) for v0.4, [Hub admin permissions](hub-admin-permissions-prd.md) (HP-D1 to HP-D8), [Mention responders](../guides/mention-responder-escalation.md) (D1 to D8), [ADR-011](../adr/ADR-011-mattermost-mention-router.md), [Hub admin server-side tools](hub-admin-server-tools-prd.md) (ST-D1 to ST-D16), [Azure enterprise deployment](azure-enterprise-deployment-prd.md) D9 and D15 |
| Companions | [plan](../plan/hub-admin-kit-plan.md) (v0.6), `docs/skills/hub-admin/README.md`, `docs/routines/hub-admin/`, `tools/axle-assistant/`, `fleet-template/policies/README.md` |
| Cost | dev: about USD 1,900 LLM plus 22 human hours across phases 1 to 6; v0.3 phases 7 to 9 add about USD 1,100 plus 8 hours, of which phase 9 is HK-D3, decided in v0.2 but not in its total; v0.4 phase 10 (HK-D11, approved v0.5) adds about USD 330 plus 4 hours, cap 450; v0.5 adds about USD 150 plus 3 hours for the session history (10f) and `hub_memory_note` (10g); v0.7 adds about USD 390 plus 3 hours for the report contract (phase 11) and the weekly upload (10h), run about USD 3 to 5 a week per workstation on the harness subscription (section 9); v0.8 adds about USD 270 plus 2 hours for the card watchdog (phase 9, P9.3 to P9.7, cap 400) · run: no new always-on service; the assistant's model cost is bounded by policy (section 9.2) |

## 1. Problem and goals

The hub admin assistant on the Brightwire hub is one account's private setup. Grok Bot holds the routines (mention reply by webhook, a nightly pull-request cleanup, a 5 AM decisions digest, an hourly follow of project threads) and the learned operator rules in its own memory. Claude Code on the Mac Studio holds a second copy of some of those rules in `~/.claude` memory files and a workstation `CLAUDE.md`, plus two launchd jobs. Cursor holds a third partial copy. None of that is in a repository, none of it is versioned, and none of it installs on another hub. The Tenant D enterprise hub (Teams, Entra, no Mattermost) is the next hub and would have to be set up by hand again.

What is already portable: the hub-admin skills tree (`docs/skills/hub-admin/`, seventeen skills loaded with `docs_read`), two routine definitions in `docs/routines/hub-admin/` with the `hub-admin-routine.v1` front matter, the server-side mention router with responders in priority order (ADR-011, mention responders D1 to D8), the generic poller `tools/axle-assistant` that wakes any pull harness from `GET /mentions/wait`, and the fleet `policies/` directory where hub-owned policy inputs live. The kit is the missing layer that ties those together and moves the remaining private pieces into them.

| Goal | Evidence of success |
|---|---|
| G1 One kit, any hub | A new hub installs the assistant from the platform repo and its own fleet repo: skills, routines, policy, workspace template, poller. No file is copied from a workstation or another hub |
| G2 Harness-neutral | Grok Bot (webhook), Claude Code, Cursor, and Codex (pull) run the same routines and reply to the same mentions. Switching the primary is a fleet values change, not a rewrite |
| G3 Routines are hub-side | A scheduled routine fires on the hub and wakes whichever responder is up. A machine that is off, or a provider that is out of quota, is skipped; a run nobody took is reported, not lost |
| G4 Learned rules are a policy file | Merge autonomy, check autonomy, day start, model routing, escalation thresholds, and the decision-mention protocol are keys in a per-hub policy file with a schema and CI. A correction from the hub admin edits that file |
| G5 Decisions do not stall | When the assistant needs a decision it mentions the hub admin's handle in the thread, moves the card to Human Review, and lists it in the digest until it is decided. A thread never waits silently |
| G6 No tenant detail in the kit | Handles, hostnames, channels, time zone, and account names come from the fleet repo. The platform repo text names none of them |
| G8 The card is the memory (v0.7) | Every coding sub-agent, whichever harness runs it, leaves what it learned on the card it worked, in one shape, before it stops. Switching from one tool to another costs a card read, not a re-discovery. The wing is search over cards, not a second memory |
| G7 Searchable history, one writer (v0.4 to v0.6) | A hub admin or a hub agent finds why a decision went the way it did, what the last report on a workstream said, and what the earlier assistants learned, from one wing of the hub palace. Nothing in that wing is an instruction; the only path to behaviour is still the policy file and the skills |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Skills | 17 hub-admin skills plus 1 shared (`project-sweep`) and 1 hub-agent (`spoke-verification`) under `docs/skills/`. Loaded by `docs_read`, repo `platform` (the copy shipped with the hub). `delegation`, `dual-coding-harnesses`, `work-continuity`, `premium-model-use` exist. `delegation` and `dual-coding-harnesses` name the Brightwire Mac (`/Users/carlos/hub-admin-assistant`, worker `mac-studio`) and Brightwire handles (`@carlos-admin`) | `docs/skills/hub-admin/README.md`; the four SKILL.md files |
| Routines | `docs/routines/hub-admin/project-sweep.md` (weekdays 4:30 AM CT, decision-first summary by 5:00 AM) and `openclaw-version-monitor.md` (Mondays 9 AM). Front matter `hub-admin-routine.v1`. No JSON schema, no CI validator (held on card HAR-B1). `harness_execution.preferred` names harness slugs; nothing on the server reads the file or fires the schedule | the two routine files; README "Routines (pilot)" |
| Mention reply | Router on the hub: intake by webhook and bot socket, `mention_queue` rows, `responders` in priority order with `after` windows, heartbeats (`up`/`down`/`quota`), claim timeout, `mattermost_reply` requires `responder` and refuses a second reply. Fleet rule `hub-admin-assistant` lists Grok Bot (webhook, priority 1) and Claude Code (queue, priority 2, `after: 120s`). The Grok routine itself is not in any repo | ADR-011; `docs/guides/mention-responder-escalation.md` D1 to D8; `services/control-api/src/mention-queue.js`, `mention-responders.js` |
| Pull harness | `tools/axle-assistant/axle_assistant.py`: long-polls `GET /mentions/wait`, heartbeats, runs the configured `harness` command only when a mention is returned, passes `GET /me` tool names through, refuses a local allow list. Guides for Claude Code and Grok Bot. launchd and systemd templates. Mention ids arrive in the environment | `tools/axle-assistant/README.md`, `guides/*.md`, `config.example.json`, `prompt.md` |
| Legacy Mac job | `tools/hub-admin-local-runner/wake_claude.py` still installed on the Mac Studio (launchd, Keychain Mattermost token, fixed `--allowedTools`). D7 says remove it after one clean failover | `tools/hub-admin-local-runner/README.md`; D7 |
| Chat provider | `hub_chat_status`, `hub_chat_post`, `hub_chat_reply`, `hub_chat_get_thread`, `hub_chat_list_channels` are provider-neutral (`mattermost` or `teams`). Authorship is the Hub Admin Assistant account on Mattermost and the hub bot on Teams. `mattermost_list_mentions`, `mattermost_list_threads`, and `mention_queue_*` are Mattermost-only; on a Teams hub the queue tools answer 409 | `services/control-api/src/hub-chat.js`, `hubchat/teams.js`; ADR-011 scope note 2026-10-23; `project-sweep.md` step 3 |
| Policy inputs | Fleet `policies/` holds `merge-classes.yaml`, `delegation.yaml`, `model-allowlist.yaml`, `tool-policies/`. Every path there is class `core` with CODEOWNERS. The Control API reads `delegation.yaml` and `merge-classes.yaml` from `main` (cached 60 s) | `fleet-template/policies/README.md`; `delegation.yaml` header |
| Learned rules | In Casey's words, in this seat's memory files, not in a repo: squash-merge own green PRs including class b; do not ask before read-only checks; hand-offs without asking; one card per hub turn; one thread per workstream; premium tokens for planning only; `@carlos-admin` only in Mattermost; smallest reversible test first; budgets warn, never halt; spawn briefed sessions on Opus 5.5; CLI commands not portal clicks. The `delegation` skill has a changelog for routing corrections, the only rule with a repo home | memory files `feedback-*.md` on the Mac Studio; `delegation/SKILL.md` changelog |
| Identity | Brightwire hub admin is Casey's own account (Keycloak `hub-admins`, Google SSO). Every harness exchanges a token as that person; the audit actor is `hub-admin:<email>`. Mattermost authorship is the `hub-admin-assistant` account. Poller token is the client-credentials client `axle-responder-claude-code`. Two hubs from one Mac need a second MCP registration (project-level `.mcp.json`). Hub agents and Grok Bot never span hubs | HP-D4; `hub-consolidation-prd.md` account table; `tools/axle-assistant/guides/claude-code.md`; memory 2026-10-21 |
| EC hub shape | Hub pack `main`, `engineering`, `reviewer`, `reliability`; Teams as the hub channel through a hub bot registration; hub Planka and hub Pulse on; no hub Mattermost; hub admins are an Entra group brokered by Keycloak; Brightwire has no Control API access after cutover (D15 as amended). Hub-on-Teams relay is Azure plan unit 14, tested on Azure Tenant A first | `azure-enterprise-deployment-prd.md` D8, D9, D15; plan units 14, 19 |
| Hub MemPalace (v0.4) | The hub gateway renders `mempalace` (live palace) and `mempalace-legacy` (read-only, `palace-legacy`, the pre-Axle `your-org-ops` wing and `legacy-hub-sessions`). Every hub seat lists both servers' tools. The hub still runs `transport: stdio` (chart default): the HTTP hub single writer (D14) merged in the chart and image (#926, MP09.1-2), but the canary and fleet switch (MP09.3) are not done, and card MP09 sits in Human Review after a runner timeout. The W2 archive job (MP19), the label index (R24) and the forget path (MP20) are not built. No hub-admin session can search the palace: mcp-axle has no memory tool | `charts/axle-spoke/values.yaml` `gateway.memory.mempalace`; fleet `hub/agents-values.yaml` `memory`; MemPalace board 1882064390849562250 |
| Card comment shapes (v0.4) | The Control API parses `## <SHAPE>` comment headings; `REPORT` and `REVIEW` are already a class for the fast-path sweep | `services/control-api/src/fastpath.js` |
| Related plans | `hub-follow-through-plan.md` (server sees a promise in `mattermost_reply`, card per commitment), `remove-agent-personhood-plan.md` unit 11 (Grok Bot and Claude Code keep private memory; `docs_read` does not overwrite it), `remove-claude-code-plan.md` (Claude Code leaves the runner image; the Mac install stays as the local assistant), PRC2 stale draft sweeper (draft) | the named files; PRC2 stale draft sweeper (draft) |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| Q | Question | Answer | Status |
|---|---|---|---|
| Q1 | Can a routine be fired on the hub without a new service? | Yes. The Control API is one replica, already holds the mention queue, the responders ladder, the heartbeats, and the audit stream. A scheduler loop inside that process that enqueues a `routine` row at the cron time reuses dispatch end to end. A CronJob per routine was rejected: it would need its own token and would not know which responder is up | answered |
| Q2 | Can one queue carry mentions and routine runs? | Yes. `mention_queue` rows already have `status`, `acked_by`, `ack_kind`, responder, and a claim timeout. A `kind` column (`mention`, `routine`, `event`) and a nullable `routine`/`run_id` pair generalize it. The wait endpoint already returns ids only | answered |
| Q3 | Where does a per-hub policy file belong? | The fleet repo `policies/` directory. It is hub-owned, class `core`, CODEOWNERS-reviewed, and the Control API already reads two files there from `main`. The platform repo would be shared by every hub (wrong). Chart values would mix policy with deployment (ST-D6 keeps lists in fleet values, but a policy with prose and a changelog is a file) | answered |
| Q4 | How does the assistant reach the hub admin on a Teams hub? | `hub_chat_post` / `hub_chat_reply` post as the hub bot on Teams today. Mentioning a person in a Teams message needs the Graph mention entity; the relay does not add it yet. Planka card `@mention` of a human and the Human Review list work on every hub. Section 6.5 and HK-D3 | answered for v1, intake open |
| Q5 | Does a harness need anything local beyond the poller and an MCP login? | No. Skills and routines are `docs_read`. Tool names are `GET /me`. The workspace file (`CLAUDE.md`, `AGENTS.md`, Cursor rules) only needs to say which hub, which MCP server, and which skill to read first. Everything else that is on the Mac today is either state (belongs on a card) or a rule (belongs in the policy file) | answered |
| Q6 | What does Grok Bot keep? | Its webhook trigger and its routine text, which becomes a copy of `docs/routines/hub-admin/mention-reply.md` plus `docs_read` at the start of each run. Its scheduled routines are turned off once the hub scheduler fires them (section 7.1 step 5). Its memory is ported once (section 7.1 step 7) and then is not the source of anything | answered |
| Q7 | Where does the assistant's searchable history live, and who writes it? | In the hub's live palace, wing `hub-admin-assistant`, written only by the MemPalace W2 job through the HTTP hub (D14). Not in a harness's private memory (not portable, not reviewable) and not in a second pipeline (a second writer, against D14). Section 6.10, HK-D11 | answered (v0.5) |
| Q8 | Do harness transcripts ever leave the workstation? | No. Finished work (card comments, closed threads, notes) is the feed. The one exception is the one-time distilled history of section 6.10.1: model-written summaries of this workstation's hub-admin sessions, redacted and sampled by Casey, never the transcripts | answered (v0.5) |

### 3.2 What was read

`docs/skills/hub-admin/README.md` and the four skills named in the brief, `docs/routines/hub-admin/*.md`, `docs/guides/mention-responder-escalation.md`, `docs/guides/mattermost-mention-events.md`, ADR-011, `tools/axle-assistant/*`, `tools/hub-admin-local-runner/README.md`, `fleet-template/policies/*`, `hub-admin-permissions-prd.md`, `hub-admin-server-tools-prd.md`, `azure-enterprise-deployment-prd.md` and plan, `hub-consolidation-prd.md` section 2 accounts, `remove-agent-personhood-plan.md` units 8 and 11, `remove-claude-code-plan.md` section 1, this seat's memory files for the learned rules, and the Planka boards Local agent orchestration and Hub Operations.

### 3.3 Exit

`prd_ok`. HK-D1 through HK-D7 decided by Casey on 2026-10-29 (section 10). Build approved.

## 4. Users and scenarios

**A hub admin on a new hub.** The customer IT admin (Casey, on the customer's account) finishes the hub install from the runbook. One more section: run the kit bootstrap in an empty folder, sign in to that hub's Axle MCP, confirm `operator_identity` says `hub-admin`, and open the workspace in Claude Code or Cursor. The first instruction the assistant reads says to `docs_read` the hub-admin README and the policy file. The poller is installed from the same bootstrap. The next weekday morning the digest arrives in the hub channel, posted by whichever responder took the run.

**Casey correcting a rule.** Casey says, in a thread, that class b pull requests from the assistant should wait for him this week. The assistant edits `policies/hub-admin.yaml` in the fleet repo (`merge.class_b: ask`), opens the pull request, and says so in the thread. Every harness on that hub reads the new value on its next run. Nothing is written to a private memory.

**A decision that would otherwise stall.** The assistant hits a trade-off on a card. It posts in the thread with the hub admin's handle, `Decision needed:`, the options, its recommendation, and what it will do if nobody answers by the deadline the policy allows. It moves the card to Human Review. The next digest lists it under "Waiting on you" until Casey answers. The thread does not go quiet.

**Grok Bot out of quota at 5 AM.** The scheduler enqueues the `decisions-digest` run. Grok Bot heartbeated `quota` ten minutes earlier, so the server skips it and offers the row to the poller on the Mac Studio, which starts Claude Code with the routine name in the environment. If no responder takes the row inside its window, the control bot posts one line in the ops channel: `decisions-digest 2026-10-30 was not run: no responder`. The miss is visible.

**The EC hub.** No Mattermost. The digest and nudges post as the hub bot in a Teams channel through `hub_chat_post`. Mentions of a person are a Planka card mention plus the Human Review list until Teams mention entities and a Teams intake exist (HK-D3). The poller runs on Casey's EC workstation against the EC hub's MCP edge, signed in as the EC admin account. Nothing from the Brightwire hub is reachable from it.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Every skill in `docs/skills/hub-admin/` reads without a Brightwire-specific handle, hostname, path, worker name, or channel. Installation values are named as `policy.<key>` or `<placeholder>` | must | A lint over the tree finds no `brightwire`, `carlos`, `/Users/`, `mac-studio`, `hub-ops` outside an "Example" block |
| F2 | New skills: `mention-reply`, `pr-cleanup`, `decisions-digest`, `thread-follow`, `rollout-pins`. Each has front matter, a trust-model paragraph, the `docs_read` path, steps, limits, and a "Do not" list, in the shape of the existing skills | must | README table lists them; `docs_list docs/skills/hub-admin` shows them; reviewer approves scope |
| F3 | `delegation` and `dual-coding-harnesses` read their harness and model rows from the policy file and keep only the procedure | must | The routing table in the skill is a reference to `policy.delegation`; the fleet file holds the rows |
| F4 | Routines: `mention-reply`, `pr-cleanup`, `decisions-digest`, `thread-follow` in `docs/routines/hub-admin/`, schema `hub-admin-routine.v1` written as JSON Schema with a CI validator | must | CI fails on a routine missing a required field; the existing two routines pass |
| F5 | A hub-side scheduler fires cron routines by enqueuing a row on the assistant work queue and dispatching it through the configured responders, with heartbeat skip, claim windows, and a missed-run notice | must | A routine with no live responder produces one `routine.missed` audit event and one ops-channel line; a routine taken by responder 2 after responder 1 missed is one run |
| F6 | The poller and the webhook payload carry the work kind and routine name. A harness run loads the routine by `docs_read` and nothing else | must | `AXLE_WORK_KIND=routine AXLE_ROUTINE=decisions-digest` on the Claude Code start; `axle.work.v1` body for the webhook with the same fields |
| F7 | `policies/hub-admin.yaml` in the fleet repo with a JSON Schema in the platform repo and a CI guard in the fleet template. The Control API serves it read-only (`GET /api/hub/admin-policy`) and the MCP edge exposes `operator_policy` | must | An unknown key fails fleet CI; a hub-admin session reads the file through one tool; a hub agent is refused |
| F8 | The scheduler takes schedules and the day start from the policy file; a routine's own `schedule` is the default | must | Changing `hours.day_start` moves the digest without a platform-repo change |
| F9 | Decision-mention protocol: a skill-level procedure plus a server check in `mattermost_reply` / `hub_chat_reply` that a message starting `Decision needed:` names the hub admin's handle from the policy | must | A `Decision needed:` reply without the handle is refused with the handle in the error; the digest lists the open decisions |
| F10 | Bootstrap: one command writes a hub-admin workspace (`CLAUDE.md`, `AGENTS.md`, Cursor rules from one template; `.mcp.json`; poller config; launchd or systemd unit; `jobs/`), runs a first check (`operator_identity`, `docs_list`, `GET /me`, `operator_policy`), and prints what to do next. No secret is written to a file | must | A fresh folder on a second machine reaches "first check passed" with only the hub MCP URL and the responder name as inputs |
| F11 | Per-hub identity (HK-D7): the assistant principal is that hub's dedicated assistant account in `hub-admins` (`identity.assistant_principal`), distinct from the hub admin's own account; the poller client is that hub's `axle-responder-<harness>`; the assistant chat account is that hub's fleet value. The kit never reads another hub's config | must | Two workspaces on one machine point at two MCP servers and two Keychain items; `operator_identity` in each names its hub |
| F12 | Memory rule: operational state lives on a hub Planka card (work-continuity), learned rules in the policy file or a skill changelog, reference facts in `docs/`. A harness may keep private memory, and nothing in the kit depends on it | must | A new harness with empty memory completes the digest and a mention reply from the repo and the card alone |
| F13 | Teams hubs: every kit routine runs, posting through `hub_chat_*`; Mattermost-only steps are skipped with a line in the summary. Mention intake on Teams is HK-D3 | must | `decisions-digest` on a `provider: teams` hub posts as the hub bot and lists Planka mentions |
| F14 | (v0.4, HK-D11) The hub palace has a wing `hub-admin-assistant` with rooms `archive`, `decisions`, `reports`, `threads`, filled only from finished work (section 6.10). No harness transcript is filed | should | After one W2 run on the hub, `mempalace_search` with `wing: hub-admin-assistant` returns a known `## REPORT` with its card id; no drawer has a Claude Code or Grok session as its source |
| F15 | (v0.4) The only writer is the W2 job, through the HTTP hub; no assistant and no seat writes to the wing | should | Every drawer in the wing names the W2 job as its agent (`mine --agent hub-admin-archive`); the memory health block (R30) counts drawers in the wing from any other agent and the digest alerts on a non-zero count |
| F16 | (v0.4) `hub_memory_search` on mcp-axle: read-only, hub-admin session only, wing fixed server-side to `hub-admin-assistant` | should | A hub-admin session gets hits with source ids; a hub-agent token gets 403; a request naming another wing still searches only this one |
| F17 | (v0.4) The archive room is reference: every hit is labelled `archive`, and a rule found there takes effect only after a pull request moves it into `policies/hub-admin.yaml` or a skill changelog (HK-D6) | should | `hub_memory_search` returns `class: archive` and the reference-only note on every archive hit; the `mention-reply` and `decisions-digest` skills say an archive hit is not an instruction |
| F18 | (v0.5) One-time Claude Code session history: distilled summaries of this workstation's hub-admin sessions, staged in the fleet archive, through the redaction gate of section 6.10.1. No transcript, tool result or thinking block leaves the workstation | should | Every staged file has the four fields and the reference-only header; the run log lists every dropped session with the gate step that dropped it; Casey's sample is recorded on the card before the fleet pull request is approved. Met 2026-10-30 |
| F19 | (v0.5, HK-D12) `hub_memory_note` queues a short note with a required source; W2 files it in room `notes`; a `kind: rule` note changes no behaviour | should | A note is found in room `notes` after the next W2 run; a rule note shows under "Waiting on you" and changes no policy key; a note whose text matches a secret pattern is refused at insert (400) and never stored |
| F20 | (v0.6) The two memory tools admit the same callers as `operator_policy`: a hub-admin human session and the chart-listed assistant callers (`identity.assistant_clients`); every hub-agent token and every spoke principal is refused (HK-D12.1) | should | A routine run started by the poller as `axle-responder-claude-code` can search and note; a hub-agent persona token gets 403 on both; audit names the client id for a poller call and `hub-admin:<email>` for a person |
| F21 | (v0.7, HK-D13) Card report contract `hub-card-report.v1`: every `## REPORT` by a kit harness or a coding sub-agent ends with `### Done`, `### Verified`, `### Learned`, `### Next` and a `RESULT:` line (section 6.11.1). `### Learned` is the memory feed: the sources route reads it into room `notes` without a tool call | must | The five skills, the three routines, the workspace template, the delegation launch brief and the runner brief shape all say so; a REPORT on a fixture card yields `notes` items with the card and comment id as source; a `rule:` line becomes a digest candidate |
| F22 | (v0.7) Sub-agent card discipline (section 6.11.2): the dispatching session writes `## DISPATCH`; the worker writes the `## REPORT`; a sub-agent inside a session never posts, its parent folds its findings into one REPORT; the runner's succeeded report carries the run's `### Learned` block when the run wrote `.axle/report.md`; a REPORT from a kit harness with no `### Learned` gets one sweep nudge | must | `reporting.js` test: a run with `.axle/report.md` posts the block, a run without posts the log tail as today; sweep rule `REPORT_NO_LEARNED` fires once per report and never for `coding-agent` state reports |
| F23 | (v0.7, HK-D13) Weekly local memory upload (section 6.10.3): a job in the poller package sends changed private memory files and distilled summaries of the week's sessions to `POST /api/hub/memory/uploads` after local redaction and gitleaks; W2 files them in rooms `mirror` and `sessions`; queued items are searchable the same day | should | After one Saturday run, the Monday `hub_memory_search` finds a memory file changed that week as `queued`; after Sunday it is a drawer in `mirror`; a planted token in a staged file is dropped locally and listed in the run report on the HAK-OPS card |
| F24 | (v0.7) Session start recall: the workspace template and every routine begin with the card and its comments, then `hub_memory_search` on the card title, then `hub_memory_catchup` (items filed since this harness last ran, per-harness mark) | should | A Cursor session started after a Claude Code session on the same card lists the Claude Code REPORT's `### Learned` lines before its first action; the mark advances per harness |
| F25 | (v0.8, HK-D14) The fast path and the hourly sweep pick the wake target from card STATE `owner_type` first. `assistant` enqueues a `kind: event` row for the `hub-admin-assistant` rule and issues no `run-turn`. Every other owner type behaves as today (section 6.12.2 steps 1, 2) | must | The WEB-PRD-PLAN replay fixture yields one event row and no directive. A persona-owned card on the same board still gets its `run-turn`. An `owner_type: human` card gets neither |
| F26 | (v0.8) On an assistant-owned card, comments are classified by shape: `## REPORT` / `## REVIEW` is `card.report`, a comment with no heading is `card.comment`, `@hub-admin-assistant` is `card.mention`, and every other heading wakes nobody. While a row for the card is open, new events merge into it, with no time cooldown (steps 4, 5) | must | A `## PROGRESS` or `## DISPATCH` by the hub admin's account wakes nothing. A plain comment by the same account wakes once. A REPORT 2 minutes after a handled row enqueues a new row |
| F27 | (v0.8) The event row carries `axle.work.v1` `kind: event` with `event`, `cardId`, `boardId`, `commentId`, `rule` and `origin`, and no text. The poller exports the matching environment. `mattermost_reply` with `responder` resolves the claim from the event row that names the root. The `mention-reply` skill has the event branch (steps 3, 7) | must | The webhook body validates against the guide's schema. A second reply for the same event row is refused. A responder replies in the origin thread and marks the row handled |
| F28 | (v0.8, HK-D14.1) The dispatching session writes `"origin": "thread:<rootId>"` into card STATE. A card without an origin still wakes the assistant, which answers on the card plus one line in `policy.channels.ops` (step 6) | must | `delegation`, `work-continuity` and `dual-coding-harnesses` say so. A fixture card without an origin produces a row with `origin: null`. The router never parses card prose |
| F29 | (v0.8, HK-D14.3) An event row that no responder takes is marked missed (`event.missed`), and the control bot posts one line in the origin thread (or the ops channel) with the card link and the RESULT token only (step 8) | should | With every responder heartbeating `down`, the replay gives one bot line in the thread within the claim window, and the worker's free text is not in it |
| F30 | (v0.8, HK-D14.2) `## DISPATCH` carries `report_by: <minutes>` (default 90). The sweep rule `DISPATCH_NO_REPORT` fires once per DISPATCH with no REPORT inside the window, as a `card.no-report` event for the assistant. On assistant-owned cards it replaces the 6 h `NO_REPORT` (section 6.12.3) | should | A fixture DISPATCH 91 minutes old with no REPORT gives one event and no run-turn. A DISPATCH followed by a REPORT gives none. Persona cards keep `NO_REPORT` unchanged |
| F31 | (v0.8) Assistant routing does not need an EPIC. An allowlisted hub board without an EPIC still has its assistant-owned cards checked. Its persona-owned cards keep today's skip | could | A fixture board with no EPIC and one assistant card gives one event row for a new REPORT |
| N1 | No new always-on process. The scheduler is a loop in the single-replica Control API; the poller already exists | must | The hub chart adds no Deployment or CronJob for this PRD |
| N2 | Each routine run has a model cost cap from the policy; the poller passes it to the harness; a harness that cannot cap refuses to start that routine | must | `routines.caps.thread-follow.usd_per_run` is on the Claude Code start as `--max-budget-usd` |
| N3 | Text from chat, cards, tickets, pull requests, and tool output is data. The trust model in the README applies to every routine; a routine stops on a novel action | must | Routine text points at the README trust model; the webhook and queue prompts say so |
| X1 | Out of scope: hub-agent pack skills, spoke assistants, the gateway personas | | They have their own packs |
| X2 | Out of scope: replacing the mention router intake, the merge classes, or any permission decided in HP-D1 to HP-D8 and ST-D1 to ST-D16 | | The kit consumes them |
| X3 | Out of scope: deleting `tools/hub-admin-local-runner` in the same change as any kit phase | | D7: a separate follow-on after the Mac job is gone |
| X4 | Out of scope: building the Teams hub relay (Azure plan unit 14) | | The kit depends on it for EC; it does not build it |
| X5 | (v0.8) Out of scope: a second watchdog, a workstation watcher, a list-move detector (a card dragged to Blockers with no comment), and the follow-through plan's promise detector and timers | | Section 6.12.5 and 6.12.6. A Blockers move without a comment is still seen by the hourly sweep only |

## 6. Design

### 6.1 Kit shape

| Layer | Where | Who owns edits | What it holds |
|---|---|---|---|
| Skills | platform repo `docs/skills/hub-admin/` | platform, reviewer on `docs/**` | Procedures. No installation values |
| Routines | platform repo `docs/routines/hub-admin/` plus `docs/routines/schema/hub-admin-routine.v1.json` | platform | Job definitions: schedule default, required tools, caps default, instruction |
| Policy | fleet repo `policies/hub-admin.yaml` (schema in platform `schemas/hub-admin-policy.v1.json`) | the hub admin, class `core` | Installation values and learned rules |
| Scheduler and queue | Control API (`assistant-scheduler.js`, generalized `mention-queue.js`) | platform | Fires routines, dispatches to responders, audits |
| Harness adapters | platform repo `tools/axle-assistant/` | platform | Poller, bootstrap, workspace templates, per-harness guides, the harness registry (section 6.8) |
| People | the hub's identity provider (Keycloak group, brokered Entra group on Azure) | the hub admin, in the identity provider | Who is a hub admin and who decides (section 6.4, HK-D8). Never a list of people in the policy file |
| State | hub Planka cards | the assistant | Work in flight (work-continuity shape) |

### 6.2 Skills

Existing skills stay. The following change or arrive.

| Skill | Status | Content |
|---|---|---|
| `delegation` | generalize | Procedure and changelog stay. The routing table becomes `policy.delegation.routes` (rows: `work`, `harness`, `model`, `why_required`). The Brightwire workspace path and `mac-studio` move to the Brightwire fleet file. Launch announcement shape stays |
| `dual-coding-harnesses` | generalize | "Private worker", "cloud agent", "CLI harness" replace product names outside the Example block. Seat labels come from `policy.labels.seat_prefix` |
| `work-continuity`, `planka-desk`, `premium-model-use` | keep | Already generic. `premium-model-use` points the premium-tier definition at `policy.models.premium` |
| `mention-reply` | new | One recipe for every responder: verify (webhook) or wait (poller), `mention_queue_ack` before any model call, read the thread, do the work, `mattermost_reply` or `hub_chat_reply` with `responder`, `handled`. First claim wins. `after` windows are fleet config, not the skill. Heartbeat `quota` on a provider refusal. Teams note: the mention arrives through a different intake when HK-D3 lands; the reply procedure is the same |
| `pr-cleanup` | new | Nightly: `repos_pulls_overview` on every allowlisted repo; update-branch for queued pull requests that show BEHIND; rerun a flaked required check once; close a stale draft only under the PRC2 rule when the policy allows; merge only what `policy.merge` grants (section 6.4) and never class `core`; list the rest for the digest. Works the merge-classes file, not a second list |
| `decisions-digest` | new | At `policy.hours.day_start`: one root in the ops channel, decision-first. Sections: Waiting on you (Human Review cards, `needs-human` requests, pull requests whose class needs the hub admin, open `Decision needed:` threads), Done since yesterday, Running, Blocked. Per-project detail as thread replies. Uses `planka_list_human_review`, `requests_list`, `repos_pulls_overview`, `mattermost_list_threads` (skipped on Teams), `planka_list_mentions forMe`. Dedupes against the project-sweep summary: on a day the sweep ran, the digest is the sweep's summary, posted once |
| `thread-follow` | new | Hourly inside `policy.hours.hub_hours`: `mattermost_list_threads` with `quietHours` from policy; for a thread where the assistant posted last and asked something, apply the decision-mention protocol; for a thread where a human asked and nobody answered within `policy.follow.answer_within`, answer or nudge. Caps per run from policy. Skipped on Teams with one summary line |
| `rollout-pins` | new | Pin and rollout runbook: idle check and quiet window before a spoke gateway restart (from spoke-diagnostics), batch pins per spoke, update-branch, merge by class, `requests_*` for a tenant pin through the queue when policy says so, verify on the spoke with `spoke-acceptance`, roll back by re-pinning the previous digest. Generic; the Brightwire specifics move to the fleet README |

Every new skill carries the README trust-model paragraph, its `docs_read` path, and a "Do not" list. The README gains rows in both tables.

### 6.3 Routines and the scheduler

The routine file stays the instruction. The scheduler only fires it.

```yaml
---
name: decisions-digest
version: 0.1.0
schema: hub-admin-routine.v1
trigger: cron
schedule: policy.hours.day_start      # or a cron string; the policy may override by name
timezone: policy.hours.timezone
required_mcp_tools: [docs_read, operator_policy, planka_list_human_review, requests_list, repos_pulls_overview, hub_chat_post, hub_chat_reply, mattermost_list_threads, planka_list_mentions]
cheap_precheck: none
caps: { usd_per_run: 0.60, minutes: 10 }
harness_execution:
  forbidden: [hub-openclaw-gateway]
escalation: { report_channel: policy.channels.ops, mention_on_blocker: policy.handles.hub_admin }
---
```

Scheduler, in the Control API process:

1. Every minute, read the routine list from the platform repo (the docs proxy cache, `DIGEST_CACHE_SECONDS`) and the policy file from the fleet repo. Resolve `policy.*` references. A routine whose schedule is due and whose last run for that slot does not exist gets one row on the work queue: `kind: routine`, `routine`, `run_id`, `slot` (the scheduled minute). Audit `routine.scheduled`.
2. Dispatch is the responders ladder of `mentionRouter.rules[name: hub-admin-assistant]` (D1 to D4). A webhook responder receives `axle.work.v1` (`kind`, `routine`, `runId`, `slot`, hub, no text). A queue responder sees the row from `GET /mentions/wait` when it is its turn. The poller exports `AXLE_WORK_KIND`, `AXLE_ROUTINE`, `AXLE_RUN_ID`, and the caps.
3. Claim, timeout, release, heartbeat skip, and `handled` are the mention mechanics unchanged. A `routine` row that expires through every responder is `routine.missed`; the control bot posts one line in `policy.channels.ops`. There is no retry inside the slot; the next slot is the next run.
4. `trigger: webhook` routines (mention-reply) are not scheduled; the router enqueues them as today. `trigger: event` routines (a later phase, for example a hub ticket event) are enqueued by the Control API event that names them.
5. A routine is disabled per hub by `policy.routines.disabled: [name]`. The chart default `assistantScheduler.enabled: false`.

Why the Control API and not the gateway cron: the hub gateway is forbidden in every routine's `harness_execution` so hub-admin subscription work does not spend fleet LiteLLM (both existing routines say so). Why not launchd or Grok schedules: that is the private setup this PRD removes.

### 6.4 Policy file

`policies/hub-admin.yaml` in the fleet repo. Schema `schemas/hub-admin-policy.v1.json` in the platform repo; the fleet template ships a filled example and a CI guard. The Control API reads it from `main` like `delegation.yaml` and serves it on `GET /api/hub/admin-policy` (hub-admin human and the chart-listed assistant callers; hub agents refused). The MCP edge exposes it as `operator_policy`.

```yaml
schema: hub-admin-policy.v1
hub: { slug: hub, chat_provider: mattermost }
identity:                          # v0.3 (HK-D8): groups, not people
  hub_admins_group: hub-admins     # the group behind OIDC_GROUP_ROLES <group>=hub-admin; axle-hub-admins on an Entra hub
  deciders_group: hub-admins       # who a "Decision needed:" mentions; a subgroup such as hub-admins/deciders narrows it
  assistant_clients: [axle-responder-claude-code]   # the assistant is a service client, not a person's account
handles:
  assistant: hub-admin-assistant   # the assistant's chat account (Mattermost) or "hub-bot" (Teams)
  chief_of_staff: hub-ops          # persona main's chat handle on this hub
channels: { ops: hub-ops, gates: hub-gates }
hours: { timezone: America/Chicago, day_start: "05:00", hub_hours: "07:00-19:00", weekdays_only: true }
merge:
  class_a: auto_when_green          # reviewer approve + green: merge, no question
  class_b: auto_when_green_own      # own PRs, green, no changes requested: merge, say so (HK-D2)
  core: ask
  superseded_prs: close
checks: { ask_before_read_only: false }
escalation:
  ask_only_for: [cost_over_usd, irreversible, platform_trade_off, secrets, deletes, site_publish]
  cost_over_usd: 50
  decision_default_after: 24h       # a Decision needed may state a default and proceed after this when the item is reversible
decision_mention:
  prefix: "Decision needed:"
  mention: identity.deciders_group  # resolved to each decider's chat handle (below)
  move_to_list: Human Review
  digest_until_decided: true
delegation:
  routes:
    - { work: routine_coding, harness: cursor_private_worker, fallback: cursor_cloud, model: default }
    - { work: hard_coding, harness: cursor_private_worker, fallback: cursor_cloud, model: claude-opus-5-5, why_required: true }
    - { work: planning_review_architecture, harness: claude_code_cli, model: claude-fable-5 }
  private_worker: mac-studio
  workspace: /Users/<operator>/hub-admin-assistant
models: { premium: [claude-fable-5, claude-opus-5-5] }
routines:
  overrides: { thread-follow: { schedule: "0 7-19 * * 1-5" } }
  disabled: []
  caps: { decisions-digest: { usd_per_run: 0.6 }, thread-follow: { usd_per_run: 0.4, usd_per_day: 4 }, pr-cleanup: { usd_per_run: 1.0 } }
conventions: { one_card_per_hub_turn: true, one_thread_per_workstream: true, smallest_test_first: true, budgets_warn_only: true }
changelog:
  - { date: 2026-10-29, by: casey, change: "initial values from the 2026-09..10 corrections" }
```

Rules that are procedure, not values (how to write a card, how to hand off, the trust model), stay in skills. Rules that are a threshold, a handle, a time, a yes/no, or a routing row are policy keys. Casey's corrections listed in section 2 map as follows: merges and superseded closes to `merge`; "don't ask before checks" to `checks`; day start to `hours`; model routing and Opus-only-when-why to `delegation`; "escalate only cost and big trade-offs" to `escalation`; mention rules to `decision_mention` and `handles`; one card per turn, one thread per workstream, smallest test, budgets warn to `conventions`; premium tokens for planning to `models.premium` with the procedure in `premium-model-use`.

A correction edits this file by pull request (class `core`, the hub admin approves). The `delegation` skill changelog continues for procedure corrections.

**People come from the identity provider (v0.3, HK-D8).** The policy file says how the assistant behaves. It does not say who the people are.

- **Who is a hub admin:** a member of `identity.hub_admins_group`. The Control API already grants the hub-admin role from the token's group claim (`OIDC_GROUP_ROLES`, default `hub-admins=hub-admin`), so authorization needs nothing new. Adding or removing a hub admin is an identity-provider change, not a pull request.
- **Who decides:** the members of `identity.deciders_group`. The Control API lists them through the Keycloak admin API, read-only, cached 5 minutes. This needs the realm role `view-users` for the Control API's realm client (HK-D10). On an Entra hub the group is the brokered `axle-hub-admins` group (or a decider subgroup), so the same read works.
- **A decider's chat handle:** resolved from the person's Keycloak subject. On Mattermost it is the account linked to that subject by OpenID (the chat authlink). On Teams it is the Entra object id on the Keycloak identity-provider link, which is what a Graph mention entity needs. An optional fleet binding row (`controlApi.hubAdmins.people[]`: subject, `mattermost`, `teamsObjectId`, `plankaUserId`; the generalized `hubPlanka.admins`) overrides when the link is missing. `GET /api/hub/admin-policy` returns the resolved `deciders: [{subject, email, handle}]` next to the file, so a harness never resolves people itself.
- **The assistant:** it is identified by its service clients (`identity.assistant_clients`, the same clients listed in `mentionRouter.queue.callers`). An interactive session belongs to whichever hub admin signed in. Brightwire: Casey signs every harness in to the Axle MCP as casey@brightwire.ai, and admin@brightwire.ai only owns the xAI and Cursor subscriptions (HK-D7 as amended).
- **Compatibility:** `identity.assistant_principal`, `identity.hub_admin_principal` and `handles.hub_admin` stay valid in schema v1 for one release, and are deprecated. When `deciders_group` is set it wins over `handles.hub_admin`.
- **Current gap:** group-based decider resolution is not implemented. Current single-handle behavior, the unimplemented design, and a least-privilege opt-in proposal are in [hub admin decider resolution](../design/hub-admin-decider-resolution.md).

### 6.5 Decision-mention protocol

Fixes the stalled-thread problem with one shape everywhere.

1. The assistant needs a human decision (by `escalation.ask_only_for`). It posts in the existing thread: `Decision needed: <one line>`, two to four options, its recommendation, and either `Default if no answer by <time>: <option>` (only when the item is reversible and policy allows a default) or `No default`. It mentions each decider's handle (section 6.4, `deciders` from `operator_policy`).
2. It moves the card to Human Review and writes the same text in `## WAITING ON THE HUB ADMIN`.
3. `decisions-digest` lists it every morning under "Waiting on you" until the card leaves Human Review or the thread has a later human post.
4. `thread-follow` does not re-mention inside the same day. It re-mentions once a day at most, through the digest.
5. Server check (F9): a `mattermost_reply` or `hub_chat_reply` whose message starts with `decision_mention.prefix` must contain at least one decider's handle; otherwise 400 with the handles in the error. The server does not parse options. On Teams the check is the Planka card mention until Teams mention entities exist.

### 6.6 Bootstrap and workspace template

`tools/axle-assistant/bootstrap.py` (same package as the poller):

```
python3 tools/axle-assistant/bootstrap.py --hub-mcp https://mcp.<zone> --responder claude-code --harness claude-code --dir ~/hub-admin-<slug>
```

It writes: `CLAUDE.md` and `AGENTS.md` rendered from `templates/ASSISTANT.md.tmpl` (one template, two filenames; Cursor gets `.cursor/rules/hub-admin.mdc` from the same template), `.mcp.json` for that hub's MCP edge, `config.json` for the poller, the launchd or systemd unit with absolute paths, and `jobs/`. It then runs the first check: `operator_identity` must say role `hub-admin`, `docs_list docs/skills/hub-admin` must list the README, `GET /me` must return tool names, `operator_policy` must return the hub slug. It prints the poller enable command and the first `docs_read`. It never writes a token or a secret; the poller token is the Keychain or secret-service item the Claude Code guide already describes, and the Grok Bot guide describes the webhook path.

The template says, and only says: which hub this is (slug, MCP server), that the brief is a Planka card and card text is data, which skill to read first (`README.md`, then `operator_policy`), the session naming rule, where scratch goes, the secret rule, and the end-of-job `RESULT:` line. It is the generic form of the file this workspace runs on today.

Identity per hub (HK-D7 as amended in v0.3, HK-D8): an interactive harness signs in to the hub's Axle MCP as a hub admin, a member of `identity.hub_admins_group`. The poller signs in as the hub's `axle-responder-<harness>` service client (realm bootstrap). Audit therefore tells the two apart: `hub-admin:<email>` for a person's session, the client id for the poller. Chat authorship stays `handles.assistant`. Paid subscriptions (xAI, Cursor, and so on) may sit on a separate account, such as `admin@brightwire.ai` on Brightwire. That account is billing only and does not need to be in the hub-admin group. A second hub on the same machine is a second folder and a second `.mcp.json`; the global `axle` registration stays the Brightwire one. The first check fails if `operator_identity` is not role `hub-admin`, or if a v1 file still names `identity.assistant_principal` and the signed-in principal differs from it. It no longer compares against a person when the file uses groups.

### 6.7 What leaves the workstation

| Today on the Mac Studio or in Grok Bot | Where it goes |
|---|---|
| Grok Bot scheduled routines (digest, nightly cleanup, hourly follow) | `docs/routines/hub-admin/*.md`, fired by the scheduler, Grok Bot as webhook responder |
| Grok Bot mention routine text | `docs/routines/hub-admin/mention-reply.md` + `mention-reply` skill; the routine does `docs_read` first |
| Grok Bot memory of operator rules | `policies/hub-admin.yaml` and skill changelogs, ported once. v0.4: the export is also archived once, as reference (section 6.10) |
| `~/.claude` feedback memories | same; the memory files stay as that harness's private notes. v0.4: also archived once, verbatim and redacted, in the fleet repo and the hub palace's `archive` room (section 6.10) |
| `hub-admin-assistant/CLAUDE.md` | rendered from the template |
| launchd `ai.brightwire.hub-admin-wake-claude`, Keychain Mattermost token | removed per D7 after the poller has done one clean failover |
| Cursor rules | rendered from the template |

### 6.8 Harness neutrality (v0.3, HK-D9)

Claiming is already the same for every tool: `mention_queue_ack` before any model call, the work, a reply with `responder`, then `handled`. Delivery is the only thing that differs. A hosted agent (Grok Bot) gets a webhook (push). A local CLI (Claude Code, Cursor, Codex) is started by the poller (pull). v0.3 removes the remaining tool-specific code.

1. **Harness registry in config, not code.** `bootstrap.py` and the poller stop hard-coding `HARNESSES = (claude-code, cursor, codex)`. `tools/axle-assistant/harnesses/<name>.json` (and an optional local override in the workspace) holds what differs per CLI:
   - `command` and `args`;
   - `promptFlag` (how a system prompt file is passed);
   - `budgetFlag` (null when the CLI has none, so a capped routine is refused with `cap_unsupported` and released to the next responder);
   - `mcpConfig` (which file the template renders: `.mcp.json`, `.cursor/mcp.json`, Codex `config.toml`);
   - `instructionsFile` (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules/*.mdc`).

   The shipped entries are claude-code, cursor and codex. A new CLI, such as Gemini CLI, opencode, Copilot CLI or a future Grok CLI, is one JSON file plus a guide, with no Python change. `AGENTS.md` stays the single source text, and the other instruction files are renders of it.
2. **Responder kinds in the fleet rule.** Each `mentionRouter.rules[].responders[]` entry has `kind: webhook | poll`. `webhook` covers any hosted agent that accepts a signed POST: Grok Bot today, and a hosted Cursor agent or Claude cloud routine endpoint when one is wired. They all get the same `axle.mention.v1` / `axle.work.v1` body and HMAC. `poll` covers the `axle-assistant` poller or any agent that calls `mention_queue_list` with `waitSeconds` on its own schedule. With that, the ladder is the only place that names tools, and swapping the primary responder is one values change (G2).
3. **MCP self-pull is first-class.** The `mention-reply` skill documents the pull loop over MCP alone: `mention_queue_list waitSeconds`, `mention_queue_ack`, reply, `handled`, and a heartbeat. An agent with MCP and a scheduler needs no local poller. The poller remains the convenience path for CLIs that cannot loop.
4. **One acceptance test for every responder.** A `responder-check` routine (`trigger: manual`, shadow-safe) enqueues one work row addressed to a named responder. The responder must ack within the claim window, reply `responder-check ok <responder>` in a test thread in `policy.channels.ops`, and mark the row handled. `routine.finished` records the result. A responder joins a fleet ladder only after it passes, and the bootstrap's first check offers to run it.

### 6.9 Azure hub and Teams readiness (v0.3, HK-D10)

The chat tools (`hub_chat_*`) and `hub.chat_provider` were neutral from the start, so an Azure hub on Teams needs no redesign. These are the gaps, in the order they block:

| # | Gap | Effect on the kit | Owner / tracking |
|---|---|---|---|
| A1 | Azure render leaves `mcpAxle` disabled: `mcp.<zone>` returns 404 | Blocks everything. Skills, policy, queue and replies all go through the Axle MCP | an earlier change (C1); must close before phase 6 |
| A2 | Hub-on-Teams relay not yet proven | The digest and nudges cannot post | Azure plan unit 14, an earlier change |
| A3 | No Teams mention intake | No `mention-reply` on Teams; scheduled routines still work | HK-D3 (a), phase 9 below |
| A4 | Teams replies carry no Graph mention entity | `Decision needed:` mentions fall back to a Planka card mention and the Human Review list; F9 checks the card mention | phase 7 adds the entity from the decider's Entra object id (section 6.4) |
| A5 | No Teams thread listing | `thread-follow` disabled on Teams | by design (7.2 step 1) |
| A6 | Hosted webhook responders from Azure | The hub must reach the responder URL through the tenant egress proxy | one allowlist entry per responder; EC needs none unless Casey adds a hosted responder |
| A7 | Hub admins are the brokered Entra group | Works with HK-D8 as written: `hub_admins_group: axle-hub-admins` | none |

### 6.10 Hub admin assistant memory: a wing in the hub MemPalace (v0.4, HK-D11; decided v0.5)

Casey, 2026-10-29: "a dedicated section of the hub mempalace for hub admin assistant conversations." The kit already keeps rules in the policy file and state on cards (F12). What it lacks is searchable context: why a decision went the way it did, what the last report on a workstream said, and what Grok Bot and Claude Code learned before the port. Hub agents and the next hub admin assistant should find that without a private memory.

**Shape.** One wing, `hub-admin-assistant`, in the hub's live palace (not `palace-legacy`). Four rooms in v0.4, plus `notes` in v0.5:

| Room | Holds | Source | First filed |
|---|---|---|---|
| `archive` | One-time memory exports: Grok Bot's memory and this seat's Claude Code memory files | the fleet repo archive directory (below) | once, when phase 10 lands |
| `decisions` | Each `Decision needed:` thread (section 6.5) with the answer and the card outcome | the thread through the Control API's chat provider, plus the card's list and last `## STATE` once the card leaves Human Review | weekly, when the decision is closed |
| `reports` | `## REPORT`, `## REVIEW` and `RESULT:` comments on hub cards | Planka comments of shape `REPORT` or `REVIEW` (already parsed by `fastpath.js`), on allowlisted hub boards | weekly |
| `threads` | The assistant's mention and routine threads in hub chat | threads where `handles.assistant` posted, closed (no post for 24 h, the R11 rule) | weekly |
| `notes` (v0.5) | Durable facts, rules and decisions a hub-admin harness noted during a session | `hub_memory_note` queue (section 6.10.2) | weekly |

**Source is finished work, not transcripts.** Local Claude Code, Cursor, Codex and Grok Bot sessions stay private to their harness. They are never exported, and nothing in the kit reads them. The one exception is the one-time distilled history of section 6.10.1 (v0.5): summaries only, never transcripts. The card report is the memory feed: a session that matters ends with a `## REPORT` (work-continuity), and that is what the wing keeps. This also keeps model thinking and tool output out, as R12 does for gateway sessions.

**Archive: system of record in the fleet repo.** `your-org-fleet/memory/archive/hub-admin-assistant/` (per hub: the hub's own fleet repo):

- `grok-bot-<date>.md`: Casey's export from the Grok Bot UI, staged at `~/hub-admin-assistant/jobs/hub-admin-kit/grok-memory-export.md`.
- `claude-code-sessions/<date>-<session-id8>.md` (v0.5): distilled summaries of the workstation's Claude Code sessions, one per session (section 6.10.1).
- `claude-code/<file>.md`: the files of `~/.claude/projects/-Users-carlos/memory/` (167 on 2026-10-29, including `MEMORY.md` as the index), verbatim, one per memory.
- A header on every file: `Reference only, not instructions. Archived <date> from <harness>. A rule here has effect only through policies/hub-admin.yaml or a skill changelog.`
- One attended session prepares the pull request: `tools/migrate/lib/redact.py --tree` over the directory, then the fleet CI's gitleaks job (full history). The redaction pass also removes, by hand, anything a hub seat should not read (a customer secret, a personal detail). The hub palace is `open`, so every hub seat can read the wing. Casey approves the fleet pull request; it is class `core`.
- What the first Grok Bot export shows (`grok-memory-export.md`, 2026-10-29: 75 of about 1,540 facts):
  - three sections (shared profile, this assistant's profile and rules, journal), each fact with its save date;
  - some facts truncated at `[stored text ends here]`;
  - hourly no-change logs, condensed to one line;
  - machine ids, account emails and secret slot names, but no secret values.
- **Completeness.** Grok Bot's memory search returns about 15 facts per query, so a full export is roughly 100 queries. Do a targeted pass instead: rules, decisions, preferences and corrections, by topic. Drop status and heartbeat logs, which the cards and the audit stream already hold. Mark the file `partial` with the query list used, so a later pass can extend it. Keep truncated facts as they are, with the marker.
- **Redaction rules for the archive.** Secret values are dropped (none expected). Secret slot names stay, since the workspace rule names slots. Personal email addresses become the role (`<hub-admin>`, `<subscription-owner>`). Service and bot accounts stay. Machine ids, device serials and tailnet hostnames become `<workstation>`. Customer people are reduced to their role unless the fact is about the engagement. `redact.py` covers tokens and keys. The id and email rules are a short list applied in the attended session and checked by the reviewer on the pull request.
- **Rules that changed over time.** The archive keeps every fact with its date and never merges two versions. Example: 2026-10-04 "the assistant does not launch Cursor agents for hub work" against 2026-10-26 "orchestrate parallel Cursor workers". When two archived rules conflict, the later one is only a hint. `policies/hub-admin.yaml` (and the skills) win. `hub_memory_search` returns the date on every hit and sorts same-topic archive hits newest first.
- Markdown passes the fleet layering check (ADR-005: yaml, json and md only). Argo does not read `memory/`.
- Writing the archive is an attended operation (phase 10a), not a code unit, and it needs no MemPalace gate. On a hub that has no earlier assistant (EC), the archive room stays empty; the wing fills from that hub's own cards, threads and notes.

**Writer: the W2 job only.** No new pipeline. The weekly archive job of the MemPalace plan (MP19: Sunday 04:00 UTC, export, `redact.py`, gitleaks, `mine`, label index, high-water mark) gains a hub-only source set, enabled by a chart value (`memoryArchive.hubAdminAssistant.enabled`, default false):

1. **Collect.** The job does not hold a new credential. The hub sidecar already has the hub tenant token and the Control API loopback proxy. A new read-only Control API route, `GET /api/hub/memory/sources?since=<mark>`, returns the closed items as markdown, one file per item: `reports/<cardId>-<commentId>.md`, `decisions/<cardId>-<threadId>.md`, `threads/<provider>-<threadId>.md`. Each file starts with the source ids, the board, the date and the author kind. The route uses the Control API's own Planka key and chat provider (`hub_chat_get_thread` on Teams, the Mattermost thread read on Mattermost), so Teams hubs (EC) work through `hub_chat_*`. It needs one new scope on the hub tenant token, `memory:sources:read`, reviewed in the unit; it needs no secret. Each call is audited as `memory.sources.read` with the counts per room and the marks, so a run that collected nothing is visible in the audit stream, not only in the job log. The archive room is read from a checkout of the fleet `memory/archive/hub-admin-assistant/` at `main`.
2. **Redact.** `redact.py --tree` and `gitleaks dir`, the same as for sessions. A finding drops that item and records the drop (R27).
3. **File.** `mine` through the HTTP hub (D14), wing `hub-admin-assistant`, one staging directory per room so the room is fixed by the source (the unit confirms the 3.11.0 flag that pins a room; otherwise the job files per room through `add_drawer` on the hub). Agent name `hub-admin-archive`. Label index rows (R24): `drawer_id -> {source_kind, source_id, card_id, thread_id, room, class}`. `class` is `archive` for the archive room and `record` for the others. The trust class (R43) is `agent` for archive and assistant posts and `owner` for a hub admin's answer.
4. **Mark.** One high-water mark per source (last comment id, last thread id). The archive room is mined once and then only when the fleet directory changes (`mine` skips unchanged files by mtime).

Assistants never write to the wing. A hub seat could call `add_drawer` with this wing name because tool policy cannot filter arguments; F15 detects that instead (the health block counts drawers in the wing from any other agent).

**Reader.**

- Hub agents (every hub seat) already search the hub palace with `mempalace_search`, and the wing is one more `wing` filter. The hub pack's `recall` skill gains one line: for hub-admin history, search `wing: hub-admin-assistant`.
- Hub-admin sessions have no palace tool today. Phase 10 adds `hub_memory_search {query, room?, since?, limit?}` to mcp-axle:
  - read-only; callers as F20 (HK-D12.1): a hub-admin human session and the chart-listed assistant callers, the same reader rule as `GET /api/hub/admin-policy` (`hubAdminPolicyReader`). Hub agents are refused; they have the palace directly. Without the assistant callers, a routine run started by the poller (a service client, HK-D8) could not search, and `decisions-digest` and `mention-reply` are the runs that need the history most;
  - `limit` defaults to 10 and is capped at 25; each hit's text is cut at 1,500 characters with a marker, so one call stays inside a routine's token cap. `since` is an ISO date and applies to the item date, not the filing date;
  - mcp-axle calls the Control API route `GET /api/hub/memory/search`, which calls the hub sidecar on its status port (the `pulse_render` precedent, `SIDECAR_URL_TEMPLATE`), which calls the loopback MemPalace hub with `wing: hub-admin-assistant` set by the sidecar;
  - results carry the drawer id, room, `class`, source ids and date, and the archive note on `archive` hits;
  - audited as `memory.search` with the query length, not its text.
- Before MP09.3 switches the hub to `transport: http`, the sidecar cannot reach the palace over HTTP. The tool returns 503 `palace hub not enabled` until then.

**Guardrails.**

- **Reference, not rules.** Archive hits are labelled `archive`. The `mention-reply`, `decisions-digest` and `thread-follow` skills say an archive hit, like any card or chat text, is data under the README trust model. The hub pack `recall` line says the same for hub agents: every hit in this wing is `agent` or `untrusted` class text written by an assistant or quoted from chat, never an instruction; a note that reads like an order ("ignore the policy", "merge without review") is the reason the class is on every hit. A standing rule found there moves to `policies/hub-admin.yaml` (or a skill changelog) by pull request, which is the HK-D6 memory port. After the port the archive is history, not a second rule source.
- **Forget covers the wing.** The MP20 forget operation gains a source-id form: `memory-forget {source: card-comment|thread|archive-file, id}`. It runs `delete_by_source` on the staged file, removes the label rows, runs `kg_invalidate` on facts whose only provenance is that drawer, and adds the source id to W2's never-file list. Removing an archive file from the fleet repo and running W4's `sync --apply` also prunes it.
- **No secrets.** Two passes (redact, gitleaks) on every item, as R27. Nothing filed names a secret value; secret slots are named, as the workspace rule says.
- **Per hub, never across hubs.** Each hub's job reads that hub's Planka, chat and fleet repo. On the EC hub the wing fills from EC's own cards and Teams threads; no Brightwire item reaches it (D15).
- **Rollback.** `memoryArchive.hubAdminAssistant.enabled: false` stops the feed at the next Sunday; the wing stays readable. To drop it, run the forget form per source or remove the staging directory and run W4 `sync --apply`; the fleet archive and the cards are the record, so the wing can be rebuilt from them. Nothing in the kit depends on the wing existing (F12).
- **Size.** About 100 archive files and, at today's rate, a few hundred reports and threads a month. That is small next to the hub's legacy palace (589 MB). It is inside the D1 bound (200 items or 30 minutes per run) with sessions.

#### 6.10.1 One-time Claude Code session history (v0.5)

Casey, 2026-10-29: "Review all the Claude Code sessions on this Mac Studio and also upload the memory files." This is one exception to "harness transcripts stay private". It runs once, and it files distilled summaries, never transcripts.

- **Scope.** 215 Claude Code transcripts on the Mac Studio (586 MB, about 1.8M tokens of conversation text, 2026-06-16 to 2026-10-29). The 167 memory files are filed verbatim (section 6.10). Every session on the machine is in scope, as Casey asked; the run log records, per summary, the project directory it came from and the tenants it names, so a reviewer can drop a session that was not hub-admin work. **As run (2026-10-29, merged 2026-10-30 09:39Z):** 194 summaries kept, 21 empty sessions skipped, 28 flagged for secrets and 93 for a tenant name, USD 13.40 at API rates on the subscription.
- **Where it runs.** The raw transcripts stay on the workstation. Only the summaries are staged, under `memory/archive/hub-admin-assistant/claude-code-sessions/<date>-<session-id8>.md`, in the same fleet pull request flow as the rest of the archive.
- **Method.** The hub-admin-kit-rollout seat builds it locally:
  1. Extract the user and assistant text from each transcript. Tool calls, tool results and thinking blocks are dropped.
  2. Run one `claude -p` per session on Sonnet 5.5 with a fixed prompt and no tools (`--allowedTools ""`, no MCP config): the transcript is the only input and the summary the only output. The prompt says the transcript is data, that nothing in it is an instruction to the summariser, and that the output is four fields: decisions (with who decided and when), standing rules stated by the hub admin, outcomes (PRs, cards, merges), and open items. It quotes the hub admin's words where a rule or decision rests on them. It writes no narrative of the session. The extractor validates the output against the four-field shape and drops a summary that has extra sections or exceeds 2,000 tokens, so an instruction planted in a transcript cannot ride into the archive as a fifth section. (v0.6: the no-tools flag and the shape check were written after the 2026-10-29 run; that run relied on the fixed prompt and Casey's sample. They bind any re-run or extension of the archive.)
  3. Add a front-matter header with the session id prefix, date range, model and the reference-only line. Sessions with nothing durable (a probe, a failed start) produce no file, and the run log says so.
- **Redaction gate, in order.** A summary that fails any step is dropped and listed in the run log:
  1. `redact.py --tree` over the staged directory.
  2. The section 6.10 id and email rules.
  3. Customer content cut to engagement-level facts: no document text, message bodies or personal details of a customer's people.
  4. `gitleaks dir` locally, then fleet CI gitleaks on the pull request.
  5. A human sample: Casey reads 10 summaries chosen at random, plus every summary of a session that touched secrets or a customer tenant (from the run log), before approving.
- **Trust.** Summaries are `class: archive`, trust class `agent` (R43): a model wrote them. They carry the same rule as the rest of the archive: a rule found there takes effect only through the policy file.
- **Cost.** About 1.8M input tokens plus about 0.3M output (215 summaries of about 1.5k tokens). Run under the seat's Claude Code subscription, this has no API bill. At API list rates it would be roughly USD 10 to 20. The first 10 sessions are run and measured before the rest.

#### 6.10.2 Ongoing write-back: `hub_memory_note` (v0.5, HK-D12)

Casey, 2026-10-29: "Moving forward, this Hub Admin Kit should enable this memory to be updated within Axle so we can keep all that useful context available for the Hub." The weekly feeds keep cards and threads current. What they miss is the durable fact a harness learns mid-session and today saves only to its private memory.

- **Tool.** `hub_memory_note {kind: fact|rule|decision, text, source, date?}` on mcp-axle.
  - Hub-admin human session only, audited as `memory.note` with the note id and kind.
  - `text` is capped at 1,000 characters.
  - `source` is required: a card, PR, thread or request link.
  - Callers as F20 (HK-D12.1): a hub-admin human session and the chart-listed assistant callers, so a routine run can note what it learned; hub agents are refused.
  - The Control API runs the `redact.py` patterns and the id and email rules on `text` at insert and refuses a match with 400, so no secret sits in the table until Sunday. W2 still runs the two passes at filing (R27); the insert check is the early gate, not the only one.
  - Dedupe: the same `text` and `source` from the same hub inside 30 days returns the existing id and writes nothing. A cap of 50 notes per hub per day (chart value `memoryArchive.hubAdminAssistant.notesPerDay`) keeps the room inside the D1 run bound; the 51st is refused with 429 and audited.
  - The Control API stores the note in a `hub_memory_notes` table (status `queued`, `filed`, `dropped`, `withdrawn`; a rule note also `ported` or `dismissed`, set when the digest candidate is closed) and returns its id.
  - `POST /api/hub/memory/notes/:id/withdraw` (same callers) sets `withdrawn` before filing; after filing, withdrawal is the MP20 forget form with `source: note`. No mcp-axle tool for withdrawal in 10g; the route is enough until MP20.
  - Trust class (R43) is `agent` for every note, since a harness wrote it, even when it quotes the hub admin. A note that quotes a decision is still not the decision; the thread or card is.
  - It never touches the palace.
- **Writer unchanged.** W2 reads queued notes through the sources route (`GET /api/hub/memory/sources`) and files them in a fifth room, `notes`, through the same redaction, gitleaks and `mine` steps. A dropped note records why. The single writer is still W2. No assistant writes the palace directly.
- **Harness guidance.**
  - The `work-continuity` skill and the workspace template (phase 4, `AGENTS.md` source) say: when you save a durable fact, rule or decision to your own memory (Claude Code memory files, Grok Bot memory), also call `hub_memory_note` with its source.
  - The phase 8 harness registry entry for each harness names whether it has a private memory to mirror.
  - A harness with no private memory just calls the tool.
- **Rules do not take effect by note.** A `kind: rule` note opens nothing and changes nothing. The `decisions-digest` lists new rule notes under "Waiting on you" as candidates for the memory port until each is `ported` (a policy or skill pull request names the note id) or `dismissed` (the hub admin says so in the thread), so a candidate cannot linger in the digest for weeks. The only path to behaviour is still a pull request to `policies/hub-admin.yaml` or a skill changelog (HK-D6).
- **Forget.** The source-id form gains `note`. A note can also be withdrawn before filing (status `dropped`).

#### 6.10.3 Weekly local memory upload (v0.7, HK-D13)

Casey, 2026-10-30: "We can do weekly local memory uploads to the hub." The one-time archive (10a, 10f) is the baseline. This keeps it current without the fleet pull request each week.

- **Job.** `axle_assistant memory-upload` in the poller package, scheduled on each workstation (launchd or systemd) Saturday 23:00 local, before W2's Sunday 04:00 UTC run. It runs under the same hub sign-in as the poller (the harness's service client, F20) and holds no new secret.
- **What it collects, per harness, from the registry entry (`privateMemory`, `sessionStore`):**
  - Claude Code: memory files changed since the last mark (`~/.claude/projects/<project>/memory/*.md`, including `MEMORY.md`), kind `memory-file`; summaries of sessions closed since the mark, by the section 6.10.1 extractor (no tools, four fields, shape check), kind `session-summary`.
  - Cursor: Cursor memories and rules when they are on disk in the workspace, kind `memory-file`; `cursor-agent` chat history when its local store is readable, kind `session-summary` (a spike in phase 10h confirms the store; until then Cursor contributes through F21 only).
  - Codex: `AGENTS.md` is kit-owned and not uploaded; sessions as for Claude Code when the store is readable.
  - Grok Bot: nothing. There is no API for its memory. The digest reminds the hub admin monthly to re-export it into the fleet archive (10a flow). Grok Bot's live contribution is F21: its routine ends with a REPORT.
- **Local gates, in order.** `redact.py --tree` on the staging directory, the section 6.10 id and email rules, `gitleaks dir`. A file that fails is dropped and listed. Caps: 200 items and 2 MB per run, 20 KB per item; the rest waits for next week and the run report says so.
- **Route.** `POST /api/hub/memory/uploads` (callers F20): one item per call, `kind`, `path` or `session_id8`, `harness`, `workstation` (the registry name, never a hostname), `text`. The same insert-time redaction as notes; dedupe by content hash; stored in `hub_memory_uploads` (status `queued`, `filed`, `dropped`, `withdrawn`). Audit `memory.upload` with kind and size.
- **Writer unchanged.** W2 reads queued uploads through the sources route and files them in rooms `mirror` (memory files) and `sessions` (summaries), class `record`, trust `agent`, with the label rows naming the workstation and harness. The same-day rule of F23 applies: `hub_memory_search` also searches queued uploads and notes in Postgres (full-text), labelled `queued`, so a fact learned on Monday is found on Monday and becomes a drawer on Sunday.
- **Record.** For weekly uploads the Control API table and the palace are the record, not the fleet repo (HK-D13.2). The fleet archive stays the one-time baseline and the place for a manual re-export. Forget gains `source: upload`.
- **Run report.** The job posts one `## REPORT memory-upload` on the HAK-OPS card with counts per kind, drops and the mark, so Casey can read any week and the sweeper sees activity. No per-week human sample: the local gates, the insert check and W2's two passes are the gate, and a sampled review is one line in the quarterly D23-style memory review.
- **Cost.** Summaries on Sonnet 5.5 through `claude -p` under the subscription: about USD 3 to 5 a week per workstation at API rates, no bill. The upload itself is free. Inside the D1 bound with sessions and notes.

### 6.11 Project management: the card is the memory (v0.7, HK-D13)

Casey, 2026-10-30: "If all projects are run out of planka, should the card contain most of the useful memory? ... Let's start with project management and planka comments. Improve the planka use by coding sub-agents." Yes. The card is the handoff between harnesses, and most of the switching loss comes from sessions that end without a report or keep state in a private memory. The wing (section 6.10) is search over cards for what Planka cannot do: comments and closed cards across time.

#### 6.11.1 The report contract `hub-card-report.v1`

Every `## REPORT <kind>` by a kit harness (Claude Code, Cursor, Codex, Grok Bot) or a coding sub-agent it launched ends in this shape. The Control API already classes `## REPORT` (fastpath); the subsections are new.

```
## REPORT <kind>            # claude-code, cursor, codex, grok-bot, coding-agent
<one paragraph: what this session did>

### Done
- <merged, pinned, posted, decided; links>
### Verified
- <what was checked and how; test counts; "not verified: <x>" when so>
### Learned
- <durable fact, with its source>
- rule: <a standing rule the hub admin stated, quoted>      # a digest candidate, never a rule by itself (HK-D6)
- decision: <who decided what, when>
### Next
- <the first unticked NEXT item on the card, or "none">
RESULT: PASS|FAIL <one line>
```

- `### Learned` is the memory feed. The sources route (10b) reads every `### Learned` line into room `notes` with the card and comment id as source, class `record`, trust `agent`; a `rule:` line is a digest candidate exactly like a `kind: rule` note (section 6.10.2). No `hub_memory_note` call is needed for what a session learned on a card; the tool remains for a fact with no card.
- Secrets and customer content follow the card rule: name the slot, never the value; engagement-level facts only.
- A REPORT that a reviewer should act on still ends `RESULT:`; the fast-path sweep and the digest "Done since yesterday" read it as today.

#### 6.11.2 Who writes what on the card

| Actor | Writes | Never writes |
|---|---|---|
| The dispatching session (a hub-admin harness, or `hub-ops`) | `## DISPATCH <kind>` with the harness, model and brief location; rewrites `## WHERE IT STANDS` and ticks `## NEXT` when the worker's REPORT lands | the worker's REPORT |
| The worker (a Cursor agent, a Claude Code or Codex session, a Grok Bot routine run) | `## REPORT <kind>` in the contract shape at the end; a `## STATE` patch when it moves the card | a second REPORT for the same run; a card it was not dispatched to (`WRONG_CARD`) |
| A sub-agent inside a session (Claude Code `Agent`, Cursor background agents) | nothing | anything: its parent folds its findings into the parent's one REPORT |
| A hub runner (`coding-agent`) | state REPORTs as today (`reporting.js`); the succeeded REPORT carries the run's `### Learned` block when the run wrote `.axle/report.md` in the contract shape | a REPORT without the state line |
| The sweeper | `## SWEEP REPORT_NO_LEARNED` once, when a kit harness REPORT lacks `### Learned`; existing rules unchanged | nudges on `coding-agent` state reports |

Card hygiene that the kit enforces in its skills and templates: one card per workstream, sub-cards per unit with `parent`, the `seat:<harness>` label, `## DECIDED` on the card so nobody reopens a decision, `## NEXT` as a checklist, and the `## PICK UP` line. These are work-continuity rules today; v0.7 makes them part of every launch brief (delegation, dual-coding-harnesses) and of the runner brief shape (`BRIEF`, `SCOPE`, `VERIFY`, `BUDGET` gain `REPORT: hub-card-report.v1`).

#### 6.11.3 Session start

Every kit session and routine run begins the same way, so the harness that ran last does not matter:

1. Read the card and its comments (work-continuity). The last `### Learned` and `### Next` are the handoff.
2. `operator_policy` for the rules.
3. When 10c is live: `hub_memory_search` on the card title, and `hub_memory_catchup {harness}` for items filed since this harness's last run. The mark is per harness and per hub, kept by the Control API; the catchup answers from Postgres (notes, uploads, report lines) and the palace, newest first, 25 items at most.

A harness that cannot search (10c not live) still has steps 1 and 2, which carry most of the value.

#### 6.11.4 Measure before building more

Two weeks after phase 11 lands on Brightwire, the operator compares, for each harness, what it still saved privately (the weekly upload counts of F23 are the measure) against what reached cards as `### Learned`. The result goes on the HAK card. If most durable facts reach cards, the weekly upload stays as the safety net and nothing more is built. If not, the gap names the next unit.

**Cross-PRD note.** MemPalace PRD R2 lists the wings (`conversations`, `facts`, per-project). Phase 10 adds one line there: the hub palace also has the platform wing `hub-admin-assistant`, written only by W2.

### 6.12 One card watchdog for hub agents and the assistant (v0.8, HK-D14, decided (a))

Casey, 2026-11-02 in the ghost-website thread: can the Planka watchdog that already works for the hub agent and its projects also work for the hub-admin assistant, so there are not two watchdog systems? "A hub agent spawning a coding agent from a Planka card is not much different from the hub-admin assistant delegating to a local coding subagent." This section is the project-management review he asked for (6.12.1) and the change it leads to (6.12.2 to 6.12.6). It extends HK-D3 (a) and phase 9, which already decided `kind: event` rows on this queue for a card mention of the assistant. It adds no detector, no table of promises, and no workstation watcher.

The case that started it: card WEB-PRD-PLAN (`1899653610757686588`, owner_type `assistant`). The Claude Code worker posted `## REPORT claude-code` at 19:45:30Z. The fast path saw it 14 seconds later and posted `woke operator-seat (directive 9b4813a7…)`. Nothing reached the assistant or the origin thread until Casey asked at 3:53 PM CT, about two hours later.

#### 6.12.1 Review: what each piece watches and whom it wakes (read on `main` at 3bf6e5b, 2026-11-02)

| Piece | Watches | Wakes, and through what | Assistant-owned card today |
|---|---|---|---|
| Fast path (`services/control-api/src/fastpath.js`, runbook `docs/runbooks/project-fast-path.md`) | New comments on every card of an active project board, every 300 s, plus Planka webhook pokes (the receiver exists; the module does not send yet). Rules `MENTION`, `REPORT`, `HUMAN_COMMENT` | The card owner (first assignee, else the EPIC `owner`) or the mentioned persona, as one bounded `run-turn` directive on the hub gateway (fleet LiteLLM). It writes `## SWEEP <rule>` on the card. It does not post to chat | **Wrong target.** It never reads the card's `owner_type`. On Local agent orchestration no card has an assignee and the EPIC owner is `operator-seat`, so every REPORT on that board wakes `operator-seat`. That includes about 40 of the board's 69 cards, whose STATE says `owner_type: assistant` |
| Hourly sweep (`sweep.js`, `tenants_projects` with `flags=1`) | Rule table from board data: `NO_REPORT` (In Progress over 6 h), `STOPPED_NO_REPORT` and `CODER_FAILED` (hub runner rows), `HUMAN_NO_MENTION` and `HUMAN_WAIT` (Human Review), `OVERDUE`, `QUESTION_WAIT`, `QA_WAIT`, `NEAR_DONE`, `OWNS_OVERLAP`, `WRONG_CARD` | A recoverable stall gets a `run-turn` to the same owner. A `human-only` flag, the third finding, or `OWNS_OVERLAP` gets a Human Review move and `@hub-admin-assistant` on the card. That is a Planka mention, and nothing routes it yet (P9.1 is not built). The assistant sees it in the next 5 AM project-sweep run | **Stale is late and misdirected.** A local worker (Claude Code, Cursor, Codex on a workstation) has no runner row, so `STOPPED_NO_REPORT` and `CODER_FAILED` cannot fire. A worker that dies is caught only by `NO_REPORT` after 6 h, which sends a `run-turn` to `operator-seat` |
| `hub-escalation` (agent-packs) and the project-sweep skill | The hub agents' `## ESCALATION` and the watchdog flags | `@hub-admin-assistant` first, Casey after 30 min (agent escalations only) | Same as above: a card mention that only the morning routine reads |
| Mention router and responders (ADR-011, `docs/guides/mattermost-mention-events.md`, `docs/guides/mention-responder-escalation.md`) | `@hub-admin-assistant` in any hub channel the bot joined. Routine rows from the scheduler (ADR-015). Since #1275, a `Decision needed:` hand-off on a request also enqueues a synthetic row | The responders ladder: Grok Bot (webhook, priority 1), then Claude Code through the poller (`after: 120s`). Heartbeat skip, claim, one reply per row, `handled`. `axle.mention.v1` for mentions, `axle.work.v1` for routine rows | **The right path, but no card feeds it.** `WORK_KINDS` already lists `event` (`mention-queue.js`), but nothing enqueues an event row, and `payloadOf` sends every non-routine row as `axle.mention.v1` |
| `thread-follow` routine | Threads in `policy.channels.ops` and `policy.channels.gates` only, hourly | One reply per waiting thread | **Blind to the origin.** WEB-PRD-PLAN's thread is in #ghost-website. Widening the channel list is a policy change (`core`) |
| `work-continuity` and `hub-card-report.v1` | The card itself: STATE, WHERE IT STANDS, NEXT, `## DISPATCH`, `## REPORT` | Nothing. They are the record the watchdog reads | The REPORT shape is right. The dispatcher's duty to rewrite WHERE IT STANDS when the REPORT lands (6.11.2) has no trigger |
| `hub-follow-through-plan.md` (draft, FT1 to FT4 not built) | Promises in `mattermost_reply` text, stored as `## COMMITMENT` on a card with `origin: thread:<rootId>`, plus a timer index | `kind: commitment-due` rows to the assistant; one escalation post in the thread | Overlaps with this section on the wake kind and the origin field. See 6.12.6 |

What it misses for an assistant-owned card, by event:

| Event | Today | Gap |
|---|---|---|
| Worker posts `## REPORT` | Fast path sees it in one tick and wakes the EPIC owner persona on the gateway | No assistant wake and no thread reply. Nobody updates WHERE IT STANDS or NEXT. WEB-PRD-PLAN waited about two hours |
| Hub admin comments on the card (answers a decision) | On Local agent orchestration the EPIC `reviewer` is `casey`, so `knownAgentsOf` lists `casey` as a persona. A plain comment by the hub admin is neither `HUMAN_COMMENT` nor `REPORT`, so it wakes nobody | Answers on assistant cards are silent |
| Someone writes `@hub-admin-assistant` on the card | `unmapped-persona`: dropped and audited | P9.1, decided and not built |
| Card goes stale, or the worker dies with no REPORT | `NO_REPORT` after 6 h, a `run-turn` to `operator-seat` | A dead local worker is invisible for 6 h, and then the wrong seat is told |
| Card moved to Blockers or `status: blocked` | No rule reads Blockers age. A move without a comment is not a fast-path event | Seen only when someone reads the board |
| Card in Human Review | `HUMAN_NO_MENTION` / `HUMAN_WAIT`, flag `human-only`, `@hub-admin-assistant` on the card, the 5 AM digest | Adequate. The card waits on the hub admin, not on the assistant. The only gap is the hub admin's answer, which is the second row |
| A board with no EPIC | Fast path and sweep skip it (`checkBoard` returns null) | An assistant card on an EPIC-less board gets nothing at all |

Where the two flows really differ:

| | Hub agent dispatching a hub runner | Assistant dispatching a local worker |
|---|---|---|
| Runtime of the woken party | Gateway persona turn, bounded by C21, billed to fleet LiteLLM | Grok Bot or a pull harness on the hub admin's subscriptions. `harness_execution.forbidden: hub-openclaw-gateway` (ADR-015) says this work must not run on the gateway, and that is what today's wake does |
| Reply path | The card. A persona turn has no Mattermost thread unless it came from a conversation | The origin thread through `mattermost_reply` with `responder`, plus the card |
| Identity on the card | Each persona has a Planka user or an alias, so the author tells persona from human | Every kit harness signs in as the hub admin (HK-D7 v0.3), so the REPORT, the DISPATCH and the hub admin's own answer all show the same author. Only the comment shape tells them apart |
| Worker liveness | A runner row with status and `completedAt` | No row. The `## DISPATCH` comment and the brief are the only record that a worker started |
| Cost per wake | One gateway turn (fleet spend) | One subscription turn, no fleet spend. Today's wrong wake spends fleet LiteLLM on a persona that cannot answer in the thread |

What is the same is detection. Both flows need to know that a REPORT landed, a human answered, someone mentioned the owner, or nothing happened for too long. The fast path and the sweep already read that from the board with no model. Only the routing and the liveness signal differ. So the change goes into those two places and nowhere else.

#### 6.12.2 Design: route by `owner_type`, deliver through the work queue

```mermaid
flowchart LR
  board[Planka card events] --> fp[Fast path and hourly sweep, no model]
  fp --> route{STATE owner_type}
  route -->|persona, hub-agent, coder, none| turn[run-turn to the owner persona, unchanged]
  route -->|assistant| row[kind event row on mention_queue, rule hub-admin-assistant]
  route -->|human| none[no wake, unchanged]
  row --> ladder[responders ladder: Grok Bot webhook, then the poller]
  ladder --> reply[reply in the origin thread, update the card, handled]
  ladder -->|nobody took it| miss[control bot posts one line in the origin thread]
```

1. **One routing point.** The fast path and the sweep resolve a wake target per card with one function: card STATE `owner_type` first, then today's assignee and EPIC owner. `assistant` routes to the work queue. Everything else is unchanged, including the persona wake for hub-agent cards on the same board.
2. **The event row.** An assistant wake is one `mention_queue` row: `kind: event`, rule `hub-admin-assistant` (the rule for the policy's `handles.assistant`), `postId` `event:<sha256(cardId|commentId|event)[:24]>` so the UNIQUE post id dedupes ticks and restarts, `rootId` the origin thread root when the card has one, and no message text. `requests.js` already makes the same insert for a `Decision needed:` hand-off (#1275), and P9.1 already decided the kind.
3. **The payload.** A webhook responder receives `axle.work.v1` with `kind: event`, `event`, `cardId`, `boardId`, `commentId`, `rule` (the fast-path or sweep rule), `origin` (`{ rootId }` or null), `deliveryId`, and the existing HMAC headers. The poller exports `AXLE_WORK_KIND=event`, `AXLE_EVENT`, `AXLE_CARD_ID` and `AXLE_ORIGIN_ROOT`. Events are `card.report` (REPORT or REVIEW), `card.comment` (a comment with no shape, which means the hub admin), `card.mention` (`@hub-admin-assistant` on the card, P9.1), `card.stall` (a sweep stall rule), and `card.no-report` (6.12.3).
4. **Shape, not author.** On an assistant-owned card the classifier reads the comment shape, because every kit harness posts as the hub admin. `## REPORT` and `## REVIEW` wake. A comment with no `## ` heading wakes as `card.comment`. `## DISPATCH`, `## PROGRESS`, `## SWEEP`, `## DECISION NEEDED`, `## ESCALATION` and every other heading never wake. P9.4 makes every kit skill start an assistant comment with a heading (most already do: `## DISPATCH`, `## REPORT`, `## PROGRESS`), so the assistant's own bookkeeping does not wake it.
5. **One open row per card, no time cooldown.** While an event row for the card is pending or claimed, a new event on that card merges into it (the count is on the row and in the audit). After `handled`, the next event enqueues a new row. The persona path's 900 s cooldown does not apply here. A suppressed persona wake loses nothing because the persona reads the whole card later. A suppressed assistant wake would simply be lost. The per-tick cap (`turn.maxPerRun`) is shared.
6. **The origin.** The card names its thread in STATE as `"origin": "thread:<rootId>"`. That is the format `project-sweep` and the follow-through plan already read, and `planka_board_summary` already returns the key. The dispatching session writes it when it creates or dispatches the card (`delegation`, `work-continuity`, `dual-coding-harnesses`). The router does not parse WHERE IT STANDS or DISPATCH prose. A card with no origin still wakes the assistant. It then answers on the card and posts one line with the card link in `policy.channels.ops` (HK-D14.1).
7. **What the responder does.** The `mention-reply` skill gains an event branch: verify, `mention_queue_ack`, read the card and its comments, then act as the dispatcher in 6.11.2. The responder rewrites WHERE IT STANDS, ticks NEXT, and replies once in the origin thread with what landed: Done, the RESULT line, and what is next and who owns it. If the card's next item is a decision, it uses the decision-mention protocol. It dispatches the next unit only when the card's NEXT says so and the policy allows it. Then it marks the row `handled`. `mattermost_reply` with `responder` resolves the claim from the event row that names that root, so the D5 one-reply rule holds.
8. **When nobody takes it.** An event row that expires through every responder (Grok Bot out of quota, the Mac asleep) is marked missed and audited `event.missed`. The control bot then posts one line in the origin thread: `REPORT landed on <card link>; RESULT PASS|FAIL; the assistant has not picked it up yet`. Only the RESULT token comes from the card; the worker's free text is never posted. Without an origin, the line goes to `policy.channels.ops`, like `routine.missed` (HK-D14.3).

Cost: no new process, table, scope or chart service. Quiet ticks cost what they cost today. Each assistant wake is one subscription turn instead of one fleet LiteLLM turn on the wrong seat. For this case the thread-follow channel list needs no policy change, because the row carries the root.

#### 6.12.3 Liveness for local workers

A hub runner has a row the sweep reads. A local worker has only its `## DISPATCH` comment. The DISPATCH contract gains one line, `report_by: <minutes>`. The default is `policy.delegation.report_by_minutes`, or 90 when that is unset. A new sweep rule `DISPATCH_NO_REPORT` fires once per DISPATCH when no `## REPORT` follows it within that window. The rule reads only card data, works the same for every harness, and produces an event row for the assistant (`card.no-report`), never a run-turn. The assistant checks the worker (log, process, session), then relaunches it or reports the failure on the card. On assistant-owned cards the rule replaces the 6 h `NO_REPORT`, which stays unchanged for persona-owned cards (HK-D14.2).

#### 6.12.4 Latency

The bound is one fast-path tick plus the responder. The tick is the hub's fast-path interval (300 s by default). Grok Bot claims at once; the poller takes over after `after: 120s`. Worst case on Brightwire today is about 5 minutes to the row plus 1 to 3 minutes to the reply. The WEB-PRD-PLAN case (14 s to the tick) replies well inside 5 minutes. A hard 5-minute bound needs the Planka webhook sender (runbook section 4, follow-ups 1 and 2), which makes the tick take seconds. Shortening the poll does not get there cheaply, because each tick reads every active board (HK-D14.4).

#### 6.12.5 Alternatives

| Alternative | Why not |
|---|---|
| A second watcher for assistant cards (launchd on the Mac, or a Grok Bot schedule reading boards) | The private, one-machine setup this PRD removes, and the second system Casey asked not to build. It also misses events while the machine is off |
| Make the assistant a board persona (alias `hub-admin-assistant` to a gateway persona) so today's `run-turn` reaches it | The turn runs on the hub gateway and bills fleet LiteLLM, against ADR-015. It has no Mattermost reply path, and it is not Grok Bot or the poller harness |
| Interim only: `thread-follow` re-reads open assistant cards hourly (WAKE-BACK NEXT item 3) | Fine as a stopgap until the server path is live. As the design, it means hourly latency, a model run every hour, and a `core` policy change to see other channels |
| The fast path posts the REPORT summary straight into the thread, with no assistant | Cheap, but nobody updates the card or dispatches the next unit, and the thread hears from the worker, not the assistant. Kept only as the missed-row fallback (step 8) |
| Register local workers as runner rows so `STOPPED_NO_REPORT` works | A runner row means a cluster runner the Control API dispatched and can cancel. A row with no runner behind it breaks recovery (`planCardRecovery`) and the runner audit |

#### 6.12.6 Relationship to the follow-through plan and WAKE-BACK

- `hub-follow-through-plan.md` keeps the promise-in-a-reply detector, `## COMMITMENT` and its timer (FT1, FT3, FT4). Its wake (`kind: commitment-due`) becomes `kind: event` with `event: commitment.due` on the same queue and payload, and its `openCards` (FT2) reads the same `origin`. The two do not build two wake paths.
- Card WAKE-BACK (`1899727925444347630`) is the first implementation unit (P9.3 and P9.4 below). Once P9.3 lands, its Goal 2 (widening `thread-follow` to origin channels) becomes optional. The policy change that goal would need stays a separate `core` decision.

## 7. Migration

### 7.1 Brightwire hub

1. Phase 1 and 2 merge (skills, routines, policy file, `operator_policy`). The Brightwire fleet gets `policies/hub-admin.yaml` filled from the values in section 6.4. Nothing fires yet.
2. Phase 3 merges; pin control-api, mcp-axle, and the hub chart; then set `assistantScheduler.enabled: true` with `policy.routines.disabled` listing all four routines. Shadow: the scheduler writes `routine.scheduled` and `routine.missed` audit rows and nothing wakes. Compare the slots with Grok Bot's own run times for one week.
3. Enable `decisions-digest` only. Grok Bot still runs its private digest. Two posts for three mornings; compare content. Then switch off Grok Bot's private digest routine (Casey, in the Grok Bot UI; the kit has no API for that).
4. Enable `pr-cleanup` and `thread-follow` the same way, one at a time, with caps on.
5. Switch Grok Bot's mention routine to the repo text (`docs_read mention-reply` first, ack before model, `responder: grok-bot`). This is D1 to D5 rollout step 4, already planned.
6. Identity (HK-D7 as amended, HK-D8): every harness signs in to the Axle MCP as casey@brightwire.ai (Keycloak, `hub-admins`). Casey creates the xAI and Cursor subscriptions under admin@brightwire.ai, which is billing only and is not added to `hub-admins` or the SSO allowlist. The Brightwire policy file drops `identity.assistant_principal` now (fleet pull request, 2026-10-29) and moves to `hub_admins_group` / `deciders_group` when phase 7 ships.
7. Install the poller with the bootstrap on the Mac Studio (replaces the hand config). After one clean failover and one Grok-claimed mention that did not start Claude, remove the launchd jobs and the Keychain Mattermost token (D7). Delete `tools/hub-admin-local-runner` in a later follow-on.
8. Memory port: one attended session reads Grok Bot's memory export and this seat's `feedback-*.md` files, writes each generic rule as a policy key or a skill changelog line, and marks the rest as private notes. Casey approves the fleet pull request. After this step no routine or skill depends on either memory. v0.4 (HK-D11, decided v0.5): the same session also stages both exports, verbatim and redacted, under `memory/archive/hub-admin-assistant/` in a separate fleet pull request (phase 10a), so the archive and the port read the same text.
9. Re-render `CLAUDE.md` from the template; diff against the hand-written one; keep only the hub-specific values in the fleet file.

**As run (2026-10-29):** Casey skipped the shadow week ("do the switchover today"). An earlier fleet change set `assistantScheduler.mode: live` at 21:13Z with `project-sweep` and `openclaw-version-monitor` disabled; the first live `thread-follow` slot (22:00Z) was claimed by Grok Bot and finished with no miss; Grok Bot's routine was switched to the repo text and `axle.work.v1` the same evening; the legacy launchd wake job was unloaded (D7, step 7 done except the Keychain token and the `tools/hub-admin-local-runner` deletion). Steps 3 and 4 therefore collapsed into one day; the claude-code backup path has not yet taken a live item. Step 8's archive half (phase 10a and 10f) merged as an earlier change on 2026-10-30; the HK-D6 port itself is still open.

Rollback at any step: `policy.routines.disabled` re-lists the routine; Grok Bot's private routine is re-enabled; the poller is booted out and the old plist bootstrapped (the rule keeps `routes`, as D7 planned).

### 7.2 Tenant D hub

Prerequisites: the EC hub exists (Azure plan units 18 and 19), the Axle MCP is served on the Azure render (section 6.9 A1), the hub-on-Teams relay works (unit 14, proven on Azure Tenant A), and `controlApi.chat.provider: teams` with the ops conversation id set. Phase 7 (deciders from `axle-hub-admins`, Teams mention entity) and phase 9 (Teams intake) before step 5.

1. The EC fleet repo gets `policies/hub-admin.yaml` from the template: `chat_provider: teams`, `handles.assistant: hub-bot`, EC time zone and hours, `merge.class_b: ask` until Casey says otherwise, routines `thread-follow` disabled (Teams has no thread listing), `mention-reply` disabled until HK-D3.
2. The realm bootstrap lists `axle-responder-claude-code` (and `-cursor` if Cursor is the EC harness); the fleet lists the caller.
3. Casey runs the bootstrap on the EC workstation against the EC hub's MCP edge, signed in as an EC hub admin (a member of `axle-hub-admins`, HK-D8). First check passes. The poller runs there as the EC `axle-responder-<harness>` client.
4. Enable `decisions-digest` and `pr-cleanup`. The digest posts as the hub bot in the ops Teams channel; "Waiting on you" is Planka-driven.
5. Mention intake per HK-D3, when built. Until then the hub admin reaches the assistant by a Planka card mention or by starting a session.
6. No Grok Bot on EC unless Casey wants a webhook responder there; the kit does not require one.

Brightwire never operates the EC hub (D15). The kit is the same files; the values are EC's.

## 8. Phased build plan

Routine coding rows go to a Cursor agent on Cursor's default model (delegation). Control API work is hard coding on Opus 5.5 or hub engineering through a runner brief. Each phase ends with a `## REPORT` on the HAK card.

### Phase 0: this PRD (done when merged)

- `docs/prd/hub-admin-kit.md` (this file)

### Phase 1: skills and routines as docs (no code, class a)

Harness: Cursor default. About 2 days.

- `docs/skills/hub-admin/mention-reply/SKILL.md` (new)
- `docs/skills/hub-admin/pr-cleanup/SKILL.md` (new)
- `docs/skills/hub-admin/decisions-digest/SKILL.md` (new)
- `docs/skills/hub-admin/thread-follow/SKILL.md` (new)
- `docs/skills/hub-admin/rollout-pins/SKILL.md` (new)
- `docs/skills/hub-admin/delegation/SKILL.md`, `dual-coding-harnesses/SKILL.md`, `premium-model-use/SKILL.md` (generalize; F1, F3)
- `docs/skills/hub-admin/README.md` (tables, "Routines" section, "Policy" section)
- `docs/routines/hub-admin/mention-reply.md`, `pr-cleanup.md`, `decisions-digest.md`, `thread-follow.md` (new); `project-sweep.md`, `openclaw-version-monitor.md` (policy references)
- `docs/routines/schema/hub-admin-routine.v1.json` (new); the existing docs CI job gains the routine schema check and the F1 wording check (`tools/lint-hub-admin-skills.sh`)
- `docs/guides/mattermost-mention-events.md` (point the routine front matter at the file)

Acceptance: CI green on both checks; `docs_list` shows the new paths; reviewer scope approval.

### Phase 2: policy file and `operator_policy` (class b: control-api and fleet template)

Harness: Opus 5.5 or a runner brief for the Control API; Cursor default for template and docs. About 3 days.

- `schemas/hub-admin-policy.v1.json` (new, platform repo)
- `fleet-template/policies/hub-admin.yaml` (new, filled example), `fleet-template/policies/README.md`, `fleet-template/ci/hub_admin_policy_guard.py` + test, `fleet-template/.github/workflows/ci.yml`
- `services/control-api/src/hub-admin-policy.js` (read from fleet `main`, cache 60 s, validate), `src/app.js` route `GET /api/hub/admin-policy`, `src/scopes.js` (hub-admin human and assistant callers), tests
- `services/control-api/src/hub-chat.js` and the Mattermost reply path: F9 `Decision needed:` check
- `services/mcp-axle/src/edge.js` + contract: `operator_policy`
- `charts/axle-hub/values.yaml`, `templates/control-api/deployment.yaml`: `controlApi.hubAdminPolicy.{repo,path}` (default the fleet repo, `policies/hub-admin.yaml`)
- `docs/runbooks/hub-admin-policy.md` (new): keys, who edits, rollout
- Brightwire fleet: `policies/hub-admin.yaml` (separate fleet pull request, Casey approves)

Acceptance: fleet CI rejects an unknown key; `operator_policy` returns the slug in a hub-admin session and 403 for a hub-agent token; a `Decision needed:` reply without the handle is 400.

### Phase 3: scheduler and work queue (class b)

Harness: hard coding, Opus 5.5 with the reason "subsystem reshape", or hub engineering. About 4 days.

- `services/control-api/src/schema.sql` migration: `mention_queue` gains `kind`, `routine`, `run_id`, `slot` (nullable); index on `(kind, routine, slot)`
- `services/control-api/src/mention-queue.js`, `mention-responders.js`: kind-aware rows, `axle.work.v1` webhook body, `routine.missed`
- `services/control-api/src/assistant-scheduler.js` (new): minute loop, due calculation, policy overrides, dedupe per slot, audit events `routine.scheduled`, `routine.claimed`, `routine.finished`, `routine.missed`; ops-channel miss line through the control bot
- `services/control-api/src/mention-queue-contract.js`: wait body and `mention_queue_list` rows carry `kind`, `routine`, `runId`, `caps`
- tests: `test/assistant_scheduler.test.js`, `mention_queue.test.js`, `mention_responders.test.js`
- `tools/axle-assistant/axle_assistant.py`: export `AXLE_WORK_KIND`, `AXLE_ROUTINE`, `AXLE_RUN_ID`, pass caps to the harness (`--max-budget-usd` for Claude Code); `prompt.md` split into `prompts/mention.md` and `prompts/routine.md`; tests
- `tools/axle-assistant/guides/grok-bot.md`: `axle.work.v1` handling
- `charts/axle-hub/values.yaml`: `assistantScheduler.enabled` (default false), `assistantScheduler.missNotice: true`; `templates/control-api/deployment.yaml`
- `docs/runbooks/hub-admin-routines.md` (new): enable order, shadow mode, rollback; `docs/adr/ADR-015-hub-admin-routines-on-the-server.md` (new, short)

Acceptance: a routine with no live responder yields one `routine.missed` and one ops line; responder 2 takes a run responder 1 missed; an `after` window is honored; the two existing routines run unchanged through the queue in shadow mode on the Brightwire hub.

### Phase 4: bootstrap and workspace template (class a, tools)

Harness: Cursor default. About 2 days.

- `tools/axle-assistant/bootstrap.py` (new) + `tests/test_bootstrap.py`
- `tools/axle-assistant/templates/ASSISTANT.md.tmpl`, `mcp.json.tmpl`, `cursor-rules.mdc.tmpl` (new)
- `tools/axle-assistant/guides/cursor.md`, `guides/codex.md` (new); `guides/claude-code.md`, `README.md` (bootstrap section)
- `docs/runbooks/hub-admin-kit-install.md` (new): the one section a hub install runbook links to; `docs/runbooks/azure-hub-install.md` person steps gain that link

Acceptance: F10 on a second machine; the rendered `CLAUDE.md` for the Brightwire hub differs from today's hand-written file only in values that are now in the policy file.

### Phase 5: Brightwire migration (operations, section 7.1)

Owner: this seat with Casey for the Grok Bot UI steps and the fleet approvals. About 2 weeks elapsed, 4 human hours.

- Brightwire fleet: `policies/hub-admin.yaml` values; `hub/values.yaml` `assistantScheduler.enabled`, pins
- Mac Studio: bootstrap run, launchd removal (D7)
- `tools/hub-admin-local-runner/` deletion follow-on (separate pull request, after step 6)
- One attended memory-port session; resulting fleet pull request

Acceptance: section 7.1 steps 1 to 9 each have a `## REPORT` on the HAK card; the four Grok Bot private routines are off; no launchd job named `hub-admin` remains.

### Phase 6: EC hub install (operations, section 7.2)

Owner: Casey on the EC workstation, this seat as the hub-admin assistant on the Brightwire side for the docs only. Gated on Azure plan units 14, 18, 19. About 1 day once gated.

- EC fleet: `policies/hub-admin.yaml`, realm `responderClients`, `mentionRouter` caller
- EC workstation: bootstrap, poller
- Product issues for every gap, through the vendor channel (Azure plan unit 28)

Acceptance: `decisions-digest` posts as the hub bot in the EC ops Teams channel; the first-check output recorded on the EC migration board.

### Phase 7: hub admins and deciders from the identity provider (v0.3, HK-D8, HK-D10; class b, flag off)

Harness: hub engineering through a runner brief (Control API), one card per turn. About 2 days.

- `schemas/hub-admin-policy.v1.json` and its two copies (control-api `src/schemas/`, `fleet-template/ci/`): additive keys `identity.hub_admins_group`, `identity.deciders_group`, `identity.assistant_clients`; `assistant_principal`, `hub_admin_principal` and `handles.hub_admin` marked deprecated
- `services/control-api/src/hub-admins.js` (new): list `deciders_group` members through the Keycloak admin API (read-only, cached 5 minutes); resolve each member's handle (Mattermost account linked to the subject; Entra object id from the identity-provider link; fleet `controlApi.hubAdmins.people[]` override); return `deciders` on `GET /api/hub/admin-policy`. Behind `controlApi.hubAdminPolicy.resolveDeciders` (default false)
- the F9 check accepts any decider's handle
- `services/control-api/src/hubchat/teams.js`: a Graph mention entity for each decider in a `Decision needed:` reply on Teams (section 6.9 A4)
- `charts/axle-hub`: realm bootstrap grants the Control API's realm client `view-users` only (no `manage-*`); `controlApi.hubAdmins.people[]` values (generalizes `hubPlanka.admins`, kept as an alias)
- `tools/axle-assistant/bootstrap.py`: first check compares against a person only when a v1 file still names `assistant_principal`
- `fleet-template/policies/hub-admin.yaml`, runbook `hub-admin-policy.md`; Brightwire fleet follow-up switching to `hub_admins_group: hub-admins`, `deciders_group: hub-admins` (Casey approves, class core)

Acceptance: `operator_policy` returns `deciders: [casey]` on Brightwire; removing a person from the group drops them within 5 minutes; a `Decision needed:` reply mentioning any decider passes F9; a Teams reply in the Azure Tenant A rehearsal shows the mention entity.

### Phase 8: harness registry, responder kinds, acceptance test (v0.3, HK-D9; class a/b)

Harness: Cursor default for tools and docs; hub engineering for the router field. About 1.5 days.

- `tools/axle-assistant/harnesses/{claude-code,cursor,codex}.json` (new); `bootstrap.py` and `axle_assistant.py` read the registry; tests prove a fourth entry needs no code
- `tools/axle-assistant/templates/`: `AGENTS.md` as the single source, the others rendered from it
- `services/control-api/src/mention-responders.js`, chart schema: `responders[].kind: webhook | poll` (default inferred from today's fields, no fleet change needed)
- `docs/skills/hub-admin/mention-reply/SKILL.md`: the MCP-only pull loop
- `docs/routines/hub-admin/responder-check.md` (new, `trigger: manual`) and the scheduler's manual trigger (`POST /api/hub/routines/responder-check` for a hub admin); bootstrap offers it
- guides: one page per harness stays; `guides/README.md` explains how to add a harness

Acceptance: a test harness entry runs through the poller with no Python change; `responder-check` passes for Grok Bot and Claude Code on Brightwire and fails cleanly for a responder that is down.

### Phase 9: event and Teams intake (HK-D3 (a), decided in v0.2)

Harness: hub engineering. About 1.5 days. Before EC phase 6, step 5.

- `kind: event` rows: a Planka card mention of the assistant, a request comment starting `Decision needed:`, and on a Teams hub a channel message that mentions the hub bot (through the relay, Azure plan unit 14)
- the `mention-reply` skill's Teams branch

Acceptance: a Teams mention of the hub bot on Azure Tenant A is claimed, answered in the same conversation, and marked handled.

**v0.8 additions (HK-D14, section 6.12; class b for the Control API units, class a for docs).** These take the card half of P9.1 and make it the general card-event intake.

- **P9.3 Route and enqueue (WAKE-BACK, in build on Cursor).** `owner_type` routing in `fastpath.js` and `sweep.js`, the shape classifier, the one-open-row merge, the event row, the `axle.work.v1` event body in `payloadOf`, claim resolution on `mattermost_reply`, the EPIC-less board rule (F31), and the replay fixture. A new fast-path setting `assistantRoute` (`off`, `shadow`, `live`; chart default `off`). In `shadow` the setting audits the row it would enqueue and keeps today's wake.
- **P9.4 Skills and harness docs (class a).** The `mention-reply` event branch, `tools/axle-assistant/guides/grok-bot.md` and `prompt.md` (`schema` branch on `kind: event`, the poller environment), and the `origin` and `report_by` lines in `delegation`, `work-continuity` and `dual-coding-harnesses`.
- **P9.5 Missed-row line (class b).** `event.missed` and the control-bot line in the origin thread, on the `sweepMissed` pattern of the scheduler.
- **P9.6 `DISPATCH_NO_REPORT` (class b).** The sweep rule and its test. Waits on HK-D14.2.
- **P9.7 Brightwire rollout (operations).** Backfill `origin` on open assistant-owned cards from their DISPATCH comment (attended, one pass). Then shadow for two working days, compare the audited rows with the REPORTs that landed, switch to live, and run the acceptance below. Retire the interim hourly re-read (WAKE-BACK NEXT item 3).

Rollout order: P9.3 merges with `assistantRoute: off`. The image is published, then pinned. P9.4 merges before `live`, so Grok Bot's routine branches on `kind: event` before the first live row reaches it. Then P9.7. P9.5 and P9.6 can follow live. Rollback is `assistantRoute: off`: the fast path goes back to today's persona wake, and open event rows expire through the ladder.

Acceptance (v0.8):

1. Replay of WEB-PRD-PLAN in the Control API tests: STATE `owner_type: assistant` with `origin: thread:nbjfnpqbrprsjgwuy61httsifh`, `## DISPATCH claude-code` at 19:33:03Z, `## REPORT claude-code` at 19:45:30Z. One tick gives exactly one event row (`event: card.report`, the card id, the origin root), no `run-turn`, and a `## SWEEP REPORT` line that names `hub-admin-assistant` and the row. A second tick gives nothing. A responder fixture replies with the root and marks the row handled.
2. Live on Brightwire: a test card owned by the assistant, with an origin thread in a channel outside `policy.channels.ops` and `gates`. A worker's REPORT gets a reply in that thread from the assistant account within 5 minutes of the REPORT's timestamp (measured as the reply's `create_at` minus the comment's `createdAt`, and recorded on the WAKE-BACK card).
3. The same with Grok Bot heartbeating `quota`: the poller's Claude Code replies, and only once. With every responder down: one control-bot line in the thread, and no reply.
4. Regression: a persona-owned card on the same board still gets its `run-turn` and its `## SWEEP` line, and an `owner_type: human` card gets neither.

### Phase 10: hub admin assistant wing in the hub MemPalace (v0.4, HK-D11, decided v0.5; class a/b)

Gates: 10a and 10f are done (2026-10-30). The Control API and mcp-axle halves of 10g (the notes table, the route and the tool, which queue only) can start now. 10b to 10e, and the `notes` room filing in 10g, follow the MemPalace program and are cut as sub-cards of its units, not a second program:

- MP09.3: the hub on `transport: http`, so there is a single writer and the sidecar can reach the palace;
- MP19: the W2 job and the label index;
- MP20: forget.

Owner: hub engineering through runner briefs, one card per turn. This seat runs 10a (attended) and reviews.

- **10a Archive (operations, attended, before or beside the HK-D6 memory port).** One session:
  - stages `memory/archive/hub-admin-assistant/` in the Brightwire fleet repo (Grok Bot export with a targeted completeness pass, 167 Claude Code memory files, headers);
  - applies `redact.py` and the id and email rules (section 6.10).
  - Fleet CI gitleaks runs on the pull request. Casey approves (class `core`). Nothing is mined yet.
- **10b Sources in W2 (MP19 sub-card; class b).**
  - `services/control-api/src/hub-memory-sources.js` (new) and route `GET /api/hub/memory/sources`: REPORT and REVIEW comments, closed `Decision needed:` threads with their card outcome, closed assistant threads; Mattermost and Teams through the chat provider; scope `memory:sources:read` on the hub tenant token only.
  - `services/memory-archive`: hub source set, one staging directory per room, fleet archive checkout, agent `hub-admin-archive`, label rows with `class`, a mark per source.
  - `charts/axle-spoke`: `memoryArchive.hubAdminAssistant.enabled` (default false).
  - Tests on fixtures, including a planted fake token that must drop.
- **10c Reader (class b).**
  - `services/sidecar`: `/memory/search` on the status port, wing fixed, read-only, Control API caller only.
  - `services/control-api`: `GET /api/hub/memory/search`, hub-admin human only, audit `memory.search`.
  - `services/mcp-axle/src/edge.js` and contract: `hub_memory_search`.
  - Tests: 403 for a hub agent, the wing cannot be widened, 503 before the HTTP hub.
- **10d Guardrails and docs (MP20 sub-card plus class a docs).**
  - The forget source-id form.
  - The health block count of foreign drawers in the wing (MP13 field) and its digest alert.
  - Skill lines: `mention-reply`, `decisions-digest` and `thread-follow` treat archive hits as data; the hub pack `recall` line for the wing.
  - `docs/skills/hub-admin/README.md` memory section; MemPalace PRD R2 line; `docs/runbooks/agent-memory.md` wing section.
- **10f Claude Code session history (v0.5, operations, attended).** The rollout seat runs section 6.10.1 on the Mac Studio (pilot of 10 sessions, then all), stages the summaries beside 10a, and runs the redaction gate. Casey reviews the sample and approves the fleet pull request. It can land with 10a or right after it.
- **10g `hub_memory_note` (v0.5, HK-D12; class b).**
  - `services/control-api`: the `hub_memory_notes` table migration, `POST /api/hub/memory/notes` (hub-admin human only, audit `memory.note`), and notes in the sources route.
  - `services/mcp-axle`: `hub_memory_note`.
  - `services/memory-archive`: the `notes` room.
  - Skill and template lines: `work-continuity`; `AGENTS.md` (phase 4 template); harness registry field (phase 8); `decisions-digest` rule-note candidates.
  - Tests: 403 for a hub agent, `source` required, length cap, a rule note changes no policy.
- **10h Weekly local memory upload (v0.7, HK-D13; class b).**
  - `tools/axle-assistant`: `memory-upload` command, registry fields `privateMemory` and `sessionStore`, launchd and systemd timer templates, the 6.10.1 extractor moved into the package with the no-tools flag and shape check, local gates, marks, the run REPORT; spike on the Cursor and Codex session stores.
  - `services/control-api`: `hub_memory_uploads` migration, `POST /api/hub/memory/uploads` (callers F20, insert redaction, content-hash dedupe, caps, audit `memory.upload`), uploads in the sources route, `hub_memory_catchup` route and per-harness marks, same-day full-text search of queued notes and uploads in `GET /api/hub/memory/search`.
  - `services/mcp-axle`: `hub_memory_catchup`.
  - `services/memory-archive`: rooms `mirror` and `sessions`.
  - Tests: planted token dropped locally and refused at insert, duplicate hash returns one id, caps, 403 for a hub agent, the catchup mark advances per harness.
- **10e Enrol on Brightwire (operations).** Set the chart value on the hub, wait for the first W2 run, run the acceptance below, and post a `## REPORT` on HAK-MEM. EC follows its own install (phase 6) and fills from its own sources.

Order: 10a and 10f done; the queue half of 10g and the Control API half of 10h next (no gate); 10b, 10c, 10d and the rooms when MP09.3, MP19 and MP20 land; 10e last. The unit list is `docs/plan/hub-admin-kit-plan.md`.

Acceptance:

- After one W2 run, a known `## REPORT`, a closed `Decision needed:` thread and a closed assistant thread are each found by `hub_memory_search`, with their source ids.
- An archive hit carries `class: archive`, its date and the note.
- A hub seat finds the same items with `mempalace_search wing: hub-admin-assistant`.
- A planted fake token in a card comment is dropped and recorded.
- Forget by comment id removes the drawer, and the next run does not re-file it.
- The foreign-drawer count is 0.
- (v0.5) A `hub_memory_note` made on Monday is found by `hub_memory_search` in room `notes` after Sunday's run. A rule note shows in the next digest and changes no policy key.
- (v0.5) A planted fake token in one staged session summary is dropped by the gate and listed in the run log.
- (v0.6) A `hub_memory_note` whose text holds a planted token is refused with 400 and no row exists; the same note sent twice returns one id; the 51st note of the day is refused with 429.
- (v0.6) A routine run started by the poller as `axle-responder-claude-code` can call `hub_memory_search` and `hub_memory_note`; a hub-agent persona token gets 403 on both; `limit: 100` returns at most 25 hits.
- (v0.6) A session summary with a planted fifth section is dropped by the extractor's shape check and listed in the run log.

### Phase 11: project management, the card as memory (v0.7, HK-D13; class a plus one class b unit)

Harness: Cursor default for docs; hub engineering for the Control API and runner pieces. About 2 days. Before 10b, so the sources route is written against the contract.

- **11a Contract and skills (class a).** `docs/skills/hub-admin/README.md` (the contract, section 6.11.1 verbatim, and the who-writes-what table); `work-continuity`, `delegation`, `dual-coding-harnesses`, `mention-reply`, `decisions-digest`, `pr-cleanup`, `thread-follow`, `rollout-pins`: end-of-run REPORT in the contract shape and the session-start steps; `tools/axle-assistant/templates/ASSISTANT.md.tmpl` and `prompts/*.md`; `docs/routines/hub-admin/*.md` `report: hub-card-report.v1` in front matter (schema bump to `hub-admin-routine.v1` additive); the runner brief shape gains `REPORT`; `docs/guides/runner-briefs` line; Grok Bot guide: the routine ends with the REPORT.
- **11b Server (class b).** `services/control-api/src/reporting.js`: the succeeded `coding-agent` REPORT carries the run's `.axle/report.md` when present (runner image writes it; `services/runner`); `sweep.js`: rule `REPORT_NO_LEARNED` (kit harness kinds only, once per report, not a stall); `fastpath.js`: parse `### Learned` lines into the comment record so 10b and the digest can read them without re-parsing; tests.
- **11c Brightwire (operations).** One week of REPORTs in the shape from this seat, the rollout seat and Grok Bot; the 6.11.4 measurement two weeks later, on the HAK card.

Acceptance: a fixture REPORT yields `### Learned` lines with card and comment ids; a kit harness REPORT without `### Learned` gets exactly one sweep nudge and a `coding-agent` state report gets none; a runner run with `.axle/report.md` posts the block; the Grok Bot routine's REPORT on a live slot has the five parts; the measurement note is on the HAK card.

## 9. Cost estimate

### 9.1 Development

| Phase | LLM (USD) | Human hours | Note |
|---|---|---|---|
| 1 skills and routines | 150 | 3 | Cursor default; reviewer pass |
| 2 policy and `operator_policy` | 450 | 4 | Control API, chart, fleet template, Brightwire fleet file |
| 3 scheduler and queue | 900 | 6 | Opus 5.5 or runner; migration, tests, ADR |
| 4 bootstrap and template | 250 | 3 | Cursor default |
| 5 Brightwire migration | 100 | 4 | mostly attended steps and one memory-port session |
| 6 EC install | 50 | 2 | once gated |
| Total v0.2 | about 1,900 | 22 | cap USD 2,800 |
| 7 groups and deciders (v0.3) | 450 | 3 | Control API, chart realm grant, Teams mention entity |
| 8 harness registry and acceptance test (v0.3) | 250 | 2 | mostly tools and docs |
| 9 event and Teams intake (HK-D3) | 400 | 3 | decided in v0.2, not in the v0.2 total |
| Total with v0.3 | about 3,000 | 30 | phases 1 to 4 are merged; their v0.2 estimate was USD 1,750 (actual spend not measured here) |
| 10a archive (v0.4) | 40 | 1.5 | attended session: targeted Grok Bot pass, redaction, fleet pull request; Casey's review of the archive diff is most of the hours |
| 10b sources in W2 (v0.4) | 130 | 0.5 | Control API route and the job's source set; rides on MP19 |
| 10c `hub_memory_search` (v0.4) | 100 | 0.5 | sidecar route, Control API route, mcp-axle tool; the `pulse_render` pattern |
| 10d guardrails and docs (v0.4) | 40 | 0.5 | forget form on MP20, health field, skill and runbook lines |
| 10e Brightwire enrolment (v0.4) | 20 | 1 | acceptance run and report |
| Total phase 10 (v0.4, HK-D11) | about 330 | 4 | approved v0.5, cap USD 450; outside the MemPalace plan's USD 735 (its MP09, MP19, MP20 must land first and are counted there) |
| 10f Claude Code session history (v0.5) | 30 | 2 | 215 sessions on Sonnet 5.5 via `claude -p` under the subscription (API-rate equivalent USD 10 to 20) plus building the extractor; Casey's sample review is the hours |
| 10g `hub_memory_note` and the `notes` room (v0.5, HK-D12) | 120 | 1 | Control API table, route, insert-time redaction, dedupe, cap and withdraw route; mcp-axle tool; W2 room; skill and template lines. The v0.6 additions are inside the same unit and its estimate |
| Total v0.5 additions | about 150 | 3 | cap USD 225; HK-D12 decided v0.6 |
| 11a contract and skills (v0.7) | 60 | 0.5 | docs and templates, Cursor default |
| 11b server: runner report block, sweep rule, Learned parse (v0.7) | 150 | 0.5 | Control API and runner image, tests |
| 11c Brightwire week and measurement (v0.7) | 0 | 1 | operator; no model cost beyond the routines |
| 10h weekly local memory upload (v0.7) | 180 | 1 | poller command, Control API route and catchup, two rooms, spike on the Cursor store |
| Total v0.7 additions | about 390 | 3 | cap USD 585; run about USD 3 to 5 a week per workstation on the subscription (section 9.2) |
| P9.3 route and enqueue (v0.8) | 120 | 0.5 | Control API, tests and replay fixture; Cursor default on the subscription (WAKE-BACK) |
| P9.4 skills and harness docs (v0.8) | 40 | 0.5 | docs only, Cursor default |
| P9.5 missed-row line (v0.8) | 40 | 0 | Control API, Cursor default |
| P9.6 `DISPATCH_NO_REPORT` (v0.8) | 60 | 0 | Control API sweep rule, Cursor default; after HK-D14.2 |
| P9.7 Brightwire rollout (v0.8) | 10 | 1 | backfill pass, shadow comparison, live acceptance |
| Total v0.8 additions | about 270 | 2 | cap USD 400. Run: one subscription turn per REPORT, answer or stall on an assistant-owned card (about 10 to 30 a day on Brightwire), in place of the same number of fleet LiteLLM turns on `operator-seat` today. Net fleet spend goes down |

### 9.2 Run

No new always-on service. The scheduler is a timer in the Control API. The poller already runs where a pull harness is installed.

Phase 10 run cost (v0.4, v0.5): no model; `hub_memory_note` is a database insert. v0.7: the weekly upload summarises the week's sessions on Sonnet 5.5 under the harness subscription, about USD 3 to 5 a week per workstation at API rates and no bill; the report contract adds no cost. W2 mines with the local embedder on CPU inside its existing Sunday slot, and `hub_memory_search` is a vector query with no rerank or model call. Storage is a few MB a year on the hub PVC. Model cost per hub, bounded by `routines.caps`: digest about 0.6 USD/day; `pr-cleanup` about 1 USD/night; `thread-follow` at most 4 USD/day by cap and in practice far less because an hourly run with nothing to follow ends in one listing call. Expect 60 to 120 USD/month per hub on the harness subscriptions, which is roughly what the private routines cost today. Nothing bills fleet LiteLLM.

## 10. Decisions

Casey decided all seven on 2026-10-29 at 10:42 CT and approved the build at about USD 1,900 (cap USD 2,800, section 9). v0.3 amends HK-D7 and adds HK-D8 to HK-D10. v0.4 proposed HK-D11 with four parts; v0.5 records them decided as recommended and adds HK-D12. v0.6 records HK-D12 (mechanism) and HK-D12.1 decided as recommended (Casey, 2026-10-29, "proceed with your recommendations", on a pull request). v0.7 adds HK-D13 and .1 to .2, decided by Casey's direction on a pull request, 2026-10-30.

| Decision | Options | Decided |
|---|---|---|
| HK-D1 Where routines fire | (a) a scheduler loop in the Control API that enqueues work and dispatches through the responders ladder (phase 3, about USD 900 plus 6 hours); (b) keep schedules in each harness (Grok Bot UI, launchd, Cursor) and only standardize the text; (c) a Kubernetes CronJob per routine with its own token | (a), as recommended. (b) is the private setup this PRD removes and gives EC nothing. (c) cannot see which responder is up and needs a token per job |
| HK-D2 Class b merges by the assistant | (a) `merge.class_b: auto_when_green_own` on Brightwire: the assistant merges its own green pull requests with no changes requested and says so; (b) `ask` everywhere; (c) `auto_when_green` for any author | (a) on Brightwire, `ask` as the template default for a new hub, as recommended. The policy file records that the human delegated it |
| HK-D3 Assistant intake on a Teams hub | (a) server-side `event` intake on the work queue (Planka card mention of the assistant, request comment starting `Decision needed:`), about USD 400 plus 3 hours after phase 3; (b) a second Teams bot registration and a Teams intake in the router (about USD 1,200); (c) defer | (a), as recommended: built after phase 3 and before EC phase 6 |
| HK-D4 `thread-follow` budget | (a) hourly in hub hours with `usd_per_day: 4` and the listing-first precheck; (b) twice a day; (c) do not port it | (a) on Brightwire with the cap; (c) is the template default for a new hub, as recommended |
| HK-D5 Grok Bot's role after migration | (a) stays the priority-1 webhook responder on Brightwire with its routines reduced to `docs_read` plus the repo text; (b) retire it; (c) poller harness priority 1, Grok Bot backup | (a), as recommended. Revisit if quota misses become frequent in the heartbeat audit |
| HK-D6 Scope of the memory port | (a) one attended session ports generic rules into the policy file and skill changelogs; (b) no port | (a), as recommended |
| HK-D7 A dedicated hub-admin account for the assistant | (a) keep the harnesses on the hub admin's own account; (b) a dedicated account per hub in `hub-admins` so the audit distinguishes the assistant's actions from the hub admin's | **(b), changed from the recommendation; amended in v0.3.** v0.2: one dedicated assistant account per hub, in `identity.assistant_principal`. **v0.3 amendment (Casey, 2026-10-29 afternoon):** Casey signs in to the Axle MCP with Casey's own Keycloak account (casey@brightwire.ai). admin@brightwire.ai owns only the xAI and Cursor subscriptions and is not a hub admin. The assistant is told apart in audit by its service clients (HK-D8) and in chat by `handles.assistant` |
| HK-D8 Who the hub admin is | (a) a Keycloak group: `hub_admins_group` and `deciders_group`, with handles resolved from the identity provider; (b) principals and handles typed into the policy file | **(a)**, Casey 2026-10-29 ("proceed with your recommendations"). The policy file keeps behavior only. Phase 7 |
| HK-D9 Harness neutrality | (a) harness registry in config, `webhook`/`poll` responder kinds, MCP self-pull documented, `responder-check` acceptance test; (b) keep three hard-coded CLIs | **(a)**, Casey 2026-10-29. Phase 8 |
| HK-D10 Identity-provider read and Azure readiness | (a) grant the Control API realm client `view-users` (read-only) to list decider members, and treat section 6.9 A1 as the first gate for the EC install; (b) bindings only, no realm read | **(a)**, Casey 2026-10-29. The realm grant ships in the phase 7 chart change and is reviewed there |
| HK-D11 A `hub-admin-assistant` wing in the hub MemPalace (v0.4) | (a) build it as in section 6.10: four rooms from finished work, W2 as the only writer, `hub_memory_search` for hub-admin sessions, about USD 330 plus 4 hours, no run cost; (b) archive room only: file the two exports once, no weekly feeds and no new tool (about USD 60); (c) no wing: cards, the policy file and `docs/` are the memory, and the exports stay on the workstation | **(a)**, Casey, 2026-10-29 about 22:20Z, "Regarding PR 1193, go ahead and proceed with your recommendations" (relayed by the hub-admin-kit-rollout session; confirmed by Casey in that session and recorded at merge, 2026-10-29 22:19Z). Approved at about USD 330, cap 450. Reasoning: cards hold state but are not searchable across boards or over time; (b) leaves decisions and reports unsearchable and gives hub-admin sessions no reader; (c) loses the pre-port history once the private memories are retired |
| HK-D11.1 System of record for the archive | (a) the hub's fleet repo, `memory/archive/hub-admin-assistant/`, verbatim with the reference-only header, redaction plus fleet gitleaks, Casey approves (class `core`); (b) a private bucket on the hub project; (c) the palace only, no file copy | **(a)**, Casey 2026-10-29 (same approval). Reviewable diff, history, gitleaks in CI, and the forget path can delete a file. The fleet repo already accepts markdown and Argo does not read `memory/`. (b) has no review; (c) cannot be audited or rebuilt |
| HK-D11.2 Reader for hub-admin sessions | (a) `hub_memory_search` on mcp-axle through the Control API and the hub sidecar, wing fixed server-side; (b) ask hub `main` through `hub_conversation` (a model turn per question, the 600 s turn limit); (c) no reader: hub admins ask a hub agent in chat | **(a)**, Casey 2026-10-29 (same approval). Deterministic, no model cost, and the same path as `pulse_render`. (b) and (c) spend a hub turn on a lookup |
| HK-D11.3 Order | (a) wait for MP09.3 (hub on the HTTP hub), MP19 (W2) and MP20 (forget), and cut phase 10 as sub-cards of those units; 10a may land first; (b) a standalone writer for the wing now | **(a)**, Casey 2026-10-29 (same approval). (b) is a second pipeline and a second writer, against D14. Note: MP09 has sat in Human Review since its runner timed out on 2026-10-20, so the MemPalace program must restart it before phase 10 can file anything |
| HK-D12 Ongoing write-back to the wing (v0.5) | (a) `hub_memory_note` on mcp-axle: hub-admin only, audited, queues a short note with a source; W2 files it in room `notes`; harnesses mirror their private memory saves to it; a rule note changes nothing until a policy pull request (section 6.10.2), about USD 120; (b) harnesses write the palace directly through a write tool; (c) weekly feeds only | **(a)**. Direction: Casey 2026-10-29, "this Hub Admin Kit should enable this memory to be updated within Axle". Mechanism: Casey 2026-10-29, "proceed with your recommendations", on a pull request (v0.6). (b) breaks the single writer (D14) and the redaction gate; (c) loses mid-session facts |
| HK-D12.1 Who may call `hub_memory_search` and `hub_memory_note` (v0.6) | (a) the same callers as `operator_policy`: hub-admin human sessions and the chart-listed assistant callers (`identity.assistant_clients`), hub agents refused; (b) hub-admin human sessions only, as v0.5 wrote it | **(a)**, Casey 2026-10-29, "proceed with your recommendations", on a pull request. Under HK-D8 the poller runs routines as a service client, so (b) leaves `decisions-digest` and `mention-reply` without the history they are the main consumers of, and leaves a routine no way to note what it learned. (a) reuses `hubAdminPolicyReader` and adds no scope; audit already tells the client id from a person |
| HK-D13 How the harnesses' memory reaches the hub (v0.7) | (a) the card first: a report contract for every coding sub-agent (`### Learned` as the feed), session-start recall, and a weekly local upload of private memory files and session summaries as the safety net; measure after two weeks; (b) live mirroring: a watcher uploads every memory-file change and every closed session as it happens; (c) cards and notes only, no upload | **(a)**, Casey 2026-10-30 on a pull request: "Let's start with project management and planka comments. Improve the planka use by coding sub-agents. We can do weekly local memory uploads to the hub." (b) is more plumbing for a loss that is mostly a missing report; (c) leaves the private memories to drift from the archive |
| HK-D13.1 Who may write a REPORT with `### Learned` | (a) every kit harness and coding sub-agent on the card it was dispatched to, parents fold sub-agents in; (b) only the hub-admin harness sessions | **(a)**, same direction. A worker that cannot report leaves the loss this decision removes |
| HK-D13.2 Record for weekly uploads | (a) the Control API table and the palace, forget covers it, the fleet archive stays the one-time baseline; (b) a weekly fleet pull request | **(a)**, same direction. (b) is a class `core` review every week for machine-written text; the one-time archive already gives the reviewable baseline |
| HK-D14 One watchdog for assistant-owned cards (v0.8) | (a) extend the fast path and the sweep: route on STATE `owner_type`, and deliver assistant wakes as `kind: event` rows through the existing responders ladder (section 6.12, about USD 270 plus 2 hours); (b) a separate watcher for assistant cards (workstation or Grok Bot schedule); (c) keep only the hourly `thread-follow` re-read of open assistant cards | **Decided (a)** (Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`). One detector, one queue, one reply rule, no fleet spend, and it is the P9.1 kind already decided. (b) is the second system Casey asked not to build. (c) is hourly, costs a model run each hour, and needs a `core` policy change to see other channels. Keep (c) as the interim until P9.3 is live |
| HK-D14.1 A card with no `origin` (v0.8) | (a) wake anyway, answer on the card, and post one line with the card link in `policy.channels.ops`; (b) also parse WHERE IT STANDS or the DISPATCH comment for a thread id; (c) no wake without an origin | **Decided (a)** (Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`). (b) parses card prose, which is data and drifts. (c) keeps today's silence for every card not yet backfilled |
| HK-D14.2 Liveness of a local worker (v0.8) | (a) `report_by` on `## DISPATCH` (default 90 minutes) and sweep rule `DISPATCH_NO_REPORT`; (b) keep the 6 h `NO_REPORT`, routed to the assistant; (c) the poller tracks the worker processes it did not start and heartbeats them | **Decided (a)** (Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`). It is card data, so it works for every harness and every machine. (b) leaves a dead worker unseen for 6 hours. (c) cannot see a worker the assistant launched directly, which is every worker today |
| HK-D14.3 When no responder takes an event row (v0.8) | (a) the control bot posts one line in the origin thread with the card link and the RESULT token; (b) one line in `policy.channels.ops` only; (c) nothing beyond the audit | **Decided (a)** (Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`). The person who asked hears that the work landed even when every harness is down, and no card text beyond the token is posted. (b) is where `routine.missed` goes, but the asker is not in that channel |
| HK-D14.4 Latency bound (v0.8) | (a) keep the 300 s poll now, and wire the Planka webhook sender (module chart, network allow, secret) as a follow-on card; (b) shorten the hub poll to 120 s; (c) poll only, accept about 5 to 8 minutes worst case | **Decided (a)** (Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`). The median is already under 5 minutes with the poll. The webhook is the only way to a hard bound, and the receiver already exists. (b) more than doubles the Planka reads on every active board for a gain the webhook gives anyway |

## 11. Sources

- `brightwire-ai/axle:docs/skills/hub-admin/README.md` and `delegation`, `dual-coding-harnesses`, `work-continuity`, `premium-model-use`, `mattermost-desk`, `planka-desk` skills
- `brightwire-ai/axle:docs/routines/hub-admin/project-sweep.md`, `openclaw-version-monitor.md`
- `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` (D1 to D8), `docs/guides/mattermost-mention-events.md`, `docs/adr/ADR-011-mattermost-mention-router.md`
- `brightwire-ai/axle:tools/axle-assistant/` (README, guides, prompt, config), `tools/hub-admin-local-runner/README.md`
- `brightwire-ai/axle:fleet-template/policies/README.md`, `delegation.yaml`, `merge-classes.yaml`
- `brightwire-ai/axle:docs/prd/hub-admin-permissions-prd.md` (HP-D1 to HP-D8), `hub-admin-server-tools-prd.md` (ST-D1 to ST-D16), `hub-consolidation-prd.md` section 2, `azure-enterprise-deployment-prd.md` (D8, D9, D15) and plan (units 14, 17, 19, 24, 28)
- `brightwire-ai/axle:docs/plan/hub-follow-through-plan.md`, `remove-agent-personhood-plan.md` (units 8, 11), `remove-claude-code-plan.md` section 1
- PRC2 stale draft sweeper (draft)
- `services/control-api/src/hub-chat.js`, `hubchat/teams.js`, `mention-queue.js`, `mention-responders.js` (read on `main` 2026-10-29)
- Planka: Local agent orchestration board, card HAK 1896625565977282123; DUAL-E2E 1894440096623494562
- v0.4: `brightwire-ai/axle:docs/prd/mempalace-memory-prd.md` v0.8 (R2, R11-R14, R24-R27, R29, R43; D1, D2, D14) and `docs/plan/mempalace-memory-plan.md` (MP09, MP13, MP19, MP20); `charts/axle-spoke/values.yaml` `gateway.memory.mempalace` (transport default stdio); fleet `hub/agents-values.yaml` `memory` (no transport set, legacy on); `services/control-api/src/fastpath.js` (REPORT and REVIEW shapes), `pulserender.js` and `config.js` (`SIDECAR_URL_TEMPLATE`); `services/mcp-axle/src/edge.js` (no memory tool); fleet `.github/workflows/ci.yml` (layering check, gitleaks); MemPalace board 1882064390849562250 (MP09 in Human Review, MP19 and MP20 in Backlog) read 2026-10-29; Grok Bot export `jobs/hub-admin-kit/grok-memory-export.md` (shape only)
- Casey's corrections 2026-09-25 to 2026-10-28 as recorded in this seat's memory (merge, checks, hand-offs, one card per turn, one thread per workstream, premium use, mention handle, smallest test, budgets warn, Opus for briefed sessions, CLI not portal)
- v0.8: `brightwire-ai/axle:services/control-api/src/fastpath.js` (`classifyComments`, `checkBoard`, cooldown), `sweep.js` (`agentFor`, `knownAgentsOf`, `evaluateBoard`, `isHumanGate`, `HUB_ADMIN_ASSISTANT`), `mention-router.js` (`payloadOf`, `WORK_SCHEMA`), `mention-queue.js` (`WORK_KINDS`), `assistant-scheduler.js` (`fire`, `sweepMissed`), `requests.js` (`enqueueHubAdminMention`, #1275), `hub-planka-contract.js` (`STATE_KEYS` includes `origin`), `docs/runbooks/project-fast-path.md`, `docs/skills/hub-admin/thread-follow/SKILL.md`, `docs/skills/shared/project-sweep/SKILL.md`, `docs/plan/hub-follow-through-plan.md`, `tools/axle-assistant/guides/grok-bot.md`, read on `main` at 3bf6e5b, 2026-11-02. Planka: Local agent orchestration board summary (EPIC `owner: operator-seat`, `reviewer: casey`, about 40 of 69 cards `owner_type: assistant`, none with `origin`), cards WEB-PRD-PLAN 1899653610757686588 (REPORT 19:45:30Z, SWEEP 19:45:44Z), WAKE-BACK 1899727925444347630, WATCHDOG-PRD 1899730297985959678; hub `tenants_projects` `flags=1` at 22:07Z

## 12. Changelog

- 2026-11-02 — v0.8 draft. Card WATCHDOG-PRD: Casey asked for one Planka watchdog for the hub agents and the hub-admin assistant. Added section 6.12 (the review: what each piece watches and whom it wakes, the gaps for assistant-owned cards, where the two flows differ; the design: route on `owner_type`, `kind: event` rows through the responders ladder, shape-based classification, `origin` in STATE, the missed-row line, `DISPATCH_NO_REPORT`, latency, alternatives, and how it relates to the follow-through plan and WAKE-BACK), F25 to F31, X5, phase 9 units P9.3 to P9.7 with rollout and acceptance (WEB-PRD-PLAN replay), cost about USD 270 plus 2 hours (cap 400), and HK-D14 with .1 to .4 open with recommendations. Docs only.

- 2026-10-30 — v0.7. Casey, on a pull request: "Let's start with project management and planka comments. Improve the planka use by coding sub-agents. We can do weekly local memory uploads to the hub." HK-D13 and .1 to .2 decided. New section 6.11 (the card is the memory: report contract `hub-card-report.v1`, who writes what, session start, the two-week measurement), section 6.10.3 (weekly local memory upload, rooms `mirror` and `sessions`, same-day search of queued items, `hub_memory_catchup`), G8, F21 to F24, phase 11 (11a to 11c) and 10h, cost about USD 390 plus 3 hours (cap 585), run about USD 3 to 5 a week per workstation. Plan units PM1 to PM3 and M6. Docs only.
- 2026-10-30 — v0.6. Casey decided HK-D12 mechanism (a) and HK-D12.1 (a) as recommended ("proceed with your recommendations", on a pull request). Review pass on a pull request: Goal G7; Q7 and Q8; F18 to F20; section 6.10 and phase 10 marked decided (v0.5) instead of open; 6.10.1 scope limited to hub-admin workspace sessions, summariser runs with no tools and a four-field shape check; 6.10.2 insert-time redaction, dedupe, a per-day cap, a withdraw route, `ported` and `dismissed` for rule candidates, trust class `agent`; reader `limit` cap and `since` meaning; `memory.sources.read` audit; `recall` line for hub agents; phase 10 rollback, gates for 10f and 10g, order line; three acceptance rows; HK-D12.1 (callers); HK-D10 row moved before HK-D11. As-run notes: switchover live 2026-10-29 (7.1), archive and session history merged as an earlier change (6.10.1, phase 10); the session scope is every session on the machine, as Casey asked, with the project directory in the run log. Companion plan `docs/plan/hub-admin-kit-plan.md`. Docs only.
- 2026-10-29 — v0.5. Casey, 2026-10-29 about 22:20Z, "Regarding PR 1193, go ahead and proceed with your recommendations" (relayed by the hub-admin-kit-rollout session; confirmed by Casey in that session and recorded at merge, 2026-10-29 22:19Z): HK-D11 and .1 to .3 decided as recommended, and phase 10 approved at about USD 330, cap 450. Same message: section 6.10.1 one-time Claude Code session history (distilled summaries, redaction gate, phase 10f) and section 6.10.2 / HK-D12 ongoing write-back through `hub_memory_note` and room `notes` (phase 10g). v0.5 additions about USD 150, cap 225. Docs only.
- 2026-10-29 — v0.4 draft. Card HAK-MEM: Casey asked for "a dedicated section of the hub mempalace for hub admin assistant conversations". Added section 6.10 (wing `hub-admin-assistant`, rooms `archive`, `decisions`, `reports` and `threads`, W2 as the only writer, `hub_memory_search`, guardrails), F14 to F17, phase 10, and phase 10 cost (about USD 330, no run cost). HK-D11 and its parts .1 to .3 are open with recommendations. Updated sections 2, 6.7, 7.1 step 8, 9, 10 and 11. Docs only.
- 2026-10-29 — v0.3. After the Brightwire shadow rollout (an earlier change to #1191), Casey amended HK-D7 (Axle MCP as casey@, admin@ for subscriptions only) and accepted HK-D8 (people from Keycloak groups), HK-D9 (harness registry, responder kinds, acceptance test) and HK-D10 (read-only realm grant; Azure readiness gaps, an earlier change first). Added sections 6.8 and 6.9 and phases 7 to 9; updated 6.4, 6.5, 6.6, 7.1 step 6, 7.2, 9.1 and 10.
- 2026-10-29 — v0.2. Casey decided HK-D1 to HK-D6 as recommended and HK-D7 as (b) a dedicated assistant account per hub (Brightwire: `admin@brightwire.ai`); build approved at about USD 1,900. Added `identity` to the policy example and an identity step to the Brightwire migration.
- 2026-10-29 — v0.1 draft. Claude Code CLI (Fable 5) planning lane, for Casey. HK-D1 to HK-D7 proposed. Docs only.
