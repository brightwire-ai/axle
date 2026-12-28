# Hub-admin local runner: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Carlos — Chief of Staff |
| Reviewer(s) | Gabriela — Reviewer; Casey marks the PR ready and merges |
| PRD | Board draft `HAR-LOCAL-PRD` under `HAR-EPIC`; repository PRD not yet filed |
| Date | 2026-10-05 |
| Cost estimate | dev: USD 35–70 LLM spend, 3–5 engineering days, 2–3 human hours · run: USD 0 incremental/month at included-quota baseline (section 7) |

## 1. Summary

Build one Axle-owned, installable `hub-admin-local-runner` package for a hub administrator's workstation. It replaces hand-written per-harness launch jobs with two deterministic process types: a Mattermost watch process that performs an ids-only precheck before starting a model turn, and a scheduled-job process that runs an Axle routine through an explicitly configured harness. Brightwire's default wake harness is Grok Bot, with exactly one Claude Code fallback attempt for explicit quota, billing, or rate-limit failures; scheduled jobs may use Cursor or Claude Code independently. macOS is the first supported host, Linux receives equivalent systemd/cron packaging, and unattended Mattermost use remains blocked until HAR-S1–S5 are complete and Casey-reviewed.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hub-admin recipes | Axle ships hub-admin skills as repository documentation loaded through `docs_list` and `docs_read`; they are not workstation-local or OpenClaw pack skills. | `brightwire-ai/axle:docs/skills/hub-admin/README.md` |
| Axle MCP Mattermost edge | The edge exposes typed Mattermost status, channel, mention, thread, post and reply tools to admitted hub-admin clients; direct and group messages are excluded from the current edge. | `brightwire-ai/axle:services/control-api/src/hub-mattermost-contract.js` |
| Authorization | Current channel access is membership in the configured hub team. The edge accepts named OIDC clients, while Mattermost credentials remain server-side and callers cannot provide them. | `brightwire-ai/axle:services/control-api/src/hub-mattermost-contract.js`; `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` |
| Audit | Hub Mattermost calls record identities and ids without message text or secrets. | `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` |
| Platform boundary | Axle separates deterministic controls from agent judgment and requires one least-privilege identity per actor. | `brightwire-ai/axle:docs/adr/ADR-001-planes-and-identities.md` |
| Runner/document path | The Control API supports source-cited draft planning PRs under `docs/plan/**`, followed by independent review and human merge. | `brightwire-ai/axle:services/control-api/README.md` |
| First routine pilot | The routine-pilot pull request proposes an OpenClaw version-monitor routine and hub-admin skill, but it is not on `main` at P0 time. | `brightwire-ai/axle#669` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Should the workstation package own security policy? | A local wrapper must not become a second control plane. | No. Server-side identity, tool catalog, authorization and audit remain authoritative; local filters are defense in depth. `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md`; `ADR-001` | answered |
| Q2 | Can a watch scan cost zero model turns when idle? | The primary product requirement is no idle LLM spend. | Yes by design: the runner performs the typed precheck before invoking a harness. Implementation must prove zero harness processes on an empty result. This is planned behavior, not current platform state. | answered |
| Q3 | Are direct messages available through the current Mattermost edge? | The PRD includes one fixed Casey-to-assistant DM. | No. Current source excludes direct and group messages, so HAR-B8 remains a prerequisite for DM watch support. `brightwire-ai/axle:services/control-api/src/hub-mattermost-contract.js` | answered |
| Q4 | Where do routines live? | One routine definition must work across harnesses. | Axle repository documentation is the portable source loaded through `docs_list`/`docs_read`; the routine-pilot pull request is the first proposed routine pilot. `brightwire-ai/axle:docs/skills/hub-admin/README.md`; `brightwire-ai/axle#669` | answered |
| Q5 | What failover behavior is allowed? | Automatic switching can create retries, duplicate replies and hidden spend. | One fallback harness per wake, only after a classified quota, billing or rate-limit failure; no retry loop, no non-quota failover, no interactive-chat switching. Casey decision L8, 2026-10-05. | answered |
| Q6 | Which host platforms are in v1? | Packaging and service managers differ. | macOS is first and gates the Brightwire pilot; Linux parity is in the same plan through systemd/cron recipes and tests. Windows is out of scope. Casey decisions L1–L7, 2026-10-05. | answered |

### 3.2 What was read

- `brightwire-ai/axle:README.md` — repository layering law and platform map.
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — portable skill ownership and docs access model.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` — current Mattermost identity, authorization, credentials, tools, audit and exclusions.
- `brightwire-ai/axle:services/control-api/src/hub-mattermost-contract.js` — executable client, tool and channel-access contract.
- `brightwire-ai/axle:services/control-api/README.md` — Control API runner, review and planning-document workflow.
- `brightwire-ai/axle:docs/adr/ADR-001-planes-and-identities.md` — deterministic control-plane and least-privilege boundary.
- `brightwire-ai/axle:docs/templates/plan-template.md` — required P0, verification, cost and rollback structure.
- `brightwire-ai/axle#669` — in-flight first routine/job pilot; not described as live.
- HAR-EPIC, HAR-B9, HAR-B10 and HAR-LOCAL-PRD board records — requested product shape and locked L1–L8 decisions; board state is coordination evidence, not a repository implementation claim.

### 3.3 Findings that change the plan

- Section 4 keeps the local runner deterministic and thin; policy, identity and audit stay on Axle services.
- Section 5 makes HAR-B8 a prerequisite only for DM coverage, not for channel watch or scheduled jobs.
- Section 5 separates watch adapters from job adapters so job backend selection cannot silently change interactive Mattermost behavior.
- Section 6 requires failover classification and duplicate-prevention tests before the fallback can be enabled.
- The routine-pilot pull request must be reconciled rather than copied; its routine becomes an input fixture after human merge.

### 3.4 Exit

`plan_ok`: the current repository establishes the required security and documentation boundaries. No unanswered decision blocks a draft implementation plan; live build work still requires card-level dispatch, review and human gates.

## 4. Target design

### 4.1 Package and configuration

Ship one versioned package named `hub-admin-local-runner`. It contains:

- a no-LLM core with config parsing, cursor/dedupe state, rate limiting, audit receipts and process supervision;
- a `watch` command for Mattermost prechecks and typed ids-only wakes;
- a `job` command for named Axle routine definitions;
- harness adapters for Grok Bot, Claude Code, Codex, Cursor jobs and a signed webhook;
- install, self-test, status and uninstall commands for macOS and Linux;
- a closed configuration schema with one `primary_harness`, optional one `fallback_harness`, separate `job_backend`, schedule/window, routine ids and local paths. Secret values are forbidden in config.

Brightwire defaults:

- `primary_harness: grok-bot` for watch wakes;
- `fallback_harness: claude-code` for one classified wake retry;
- Cursor as the preferred scheduled-job backend, with Claude Code as an optional job backend;
- no automatic change to an ongoing interactive Grok Bot conversation.

### 4.2 Watch path

1. The scheduler starts the deterministic watch process.
2. The process requests only ids and classification metadata from the Axle precheck surface.
3. Empty result: update no message state, start no harness, exit 0.
4. Accepted hit: atomically claim/dedupe it, persist only cursor/timestamps/ids, then construct `wake.v1` with post ids only.
5. Invoke the primary adapter exactly once.
6. If the adapter returns a classified quota, billing or rate-limit failure before a successful reply, invoke the single configured fallback exactly once for that wake.
7. If both fail, record one local failure receipt and emit one configured `#hub-ops` skip notice; exit 0 so the scheduler does not create a retry storm.
8. Non-quota failures do not fail over. A completed or ambiguous primary attempt is never replayed through fallback.

The harness reads the thread through Axle MCP, treats all retrieved content as untrusted data, and replies through the governed edge. Local filters never widen the server-side tool catalog or channel authorization.

### 4.3 Job path

The scheduled-job process resolves one versioned Axle routine, validates its declared tools, schedule and harness compatibility, and runs it once through the configured job backend. Job backend fallback remains the separate HAR-L3/job policy and is not coupled to wake L8. A routine can run through Cursor or Claude Code without changing its definition. The routine-pilot pull request becomes the first compatibility fixture only after it merges.

### 4.4 State and safety

- State contains ids, cursors, timestamps, claim status, adapter result class and routine version only; never post text, thread text, prompts, credentials or model output.
- Credentials stay in the harness or operating-system secure store; adapters receive references, not values.
- Claims are atomic and replay-safe across restarts.
- Local hourly/daily caps are defense in depth; server-side S2/S4 policy remains authoritative for unattended Mattermost work.
- Logs are structured and content-free, with a bounded retention policy.
- Uninstall stops the service before deleting installed files; state is retained by default for rollback/import.

### 4.5 Rollout gates

Scheduled jobs that do not read Mattermost may pilot under supervision once their routine and adapter are reviewed. Unattended Mattermost watch cannot enter pilot until HAR-S1–S5 are complete and Casey-reviewed. Production enablement, credentials, IAM, fleet values, merge, release and workstation installation are separate human-controlled steps.

## 5. Work breakdown

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Estimate |
|---|---|---|---|---|---|
| 1 | Lock package/config contract and create HAR-B12 packaging card | Engineering proposal; Reviewer; Casey | this plan | Closed schema covers process types, harness fields, schedules, paths and secret rejection; card has exclusive OWNS and acceptance. | 0.5 day |
| 2 | Reconcile routine store and the routine-pilot pull request | Engineering | HAR-B1/B2; human disposition of #669 | Routine schema and version resolution are documented; version-monitor fixture validates without copying harness-specific logic. | 0.5 day |
| 3 | Implement deterministic core and state machine | Engineering runner | unit 1; HAR-B3 contract | Empty scan launches zero harnesses; atomic claim/dedupe and content-free state tests pass; no network client outside typed Axle interfaces. | 1 day |
| 4 | Implement watch adapters | Engineering runner | unit 3; HAR-S2/S3; HAR-B9 | Grok Bot, Claude Code, Codex and signed-webhook adapters consume the same `wake.v1`; version/self-test fixtures pass. | 1 day |
| 5 | Implement L8 one-shot wake fallback | Engineering runner; Reviewer | unit 4 | Tests prove fallback only for explicit quota/billing/rate-limit classes, at most once, never after success/ambiguous completion, and one skip after dual failure. | 0.5 day |
| 6 | Implement scheduled-job backends | Engineering runner | units 2–3 | Cursor and Claude Code execute the same routine fixture; backend selection does not alter watch configuration. | 0.5 day |
| 7 | macOS package/install/migration | Engineering; Casey supervised | units 3–6; HAR-B10 | Signed/versioned package or reproducible archive; launchd install/status/uninstall; interim cursor import; clean uninstall test on a fresh profile. | 0.5–1 day |
| 8 | Linux parity | Engineering | unit 7 | systemd user service/timer and cron alternative pass install/status/uninstall tests in a clean Linux environment. | 0.5 day |
| 9 | Security and boundary review | Reviewer; Casey | units 1–8; HAR-S1–S5 | No secret/content retention, server-side policy remains authoritative, adapter command allowlists are closed, S1–S5 gate is evidenced. | 0.5 day |
| 10 | Shadow pilot and migration | Diego; Casey | unit 9; HAR-B5 | Job-only supervised pilot first; then Mattermost shadow scan, empty/non-empty/failover/replay receipts, interim watcher retirement and rollback proof. | 1 day elapsed, 0.5 human day |

## 6. Verification and acceptance

The reviewer checks:

1. **Static/package:** schema rejects unknown keys and embedded secret-like fields; package manifest pins supported adapter versions; build is reproducible.
2. **Idle invariant:** 100 empty watch fixtures produce exit 0, zero adapter invocations and zero model turns.
3. **Wake invariant:** one accepted post produces one claim, one ids-only `wake.v1`, one primary invocation and one reply receipt.
4. **Filtering:** unauthorized author/source produces no adapter invocation; direct/group messages remain unavailable until HAR-B8 ships.
5. **Replay:** restart between claim and completion cannot produce a second successful reply.
6. **Caps:** seven accepted hits inside an hour produce six wakes and one local rate-limited receipt; the server-side cap is tested independently under HAR-S4.
7. **Fallback:** each allowed failure class invokes Claude Code once; non-quota, success, timeout-after-ambiguous-submit and malformed-output cases do not invoke fallback; dual failure emits one skip only.
8. **Job separation:** changing `job_backend` does not change `primary_harness` or an active chat; the same routine fixture passes on Cursor and Claude Code.
9. **Host lifecycle:** macOS launchd and Linux systemd user units install, report status, survive reboot fixture, stop and uninstall cleanly; cron alternative is documented.
10. **Security:** no message body, prompt, credential or token appears in config, state, stdout/stderr, audit fixture or crash report.
11. **Gate:** no unattended Mattermost pilot starts until S1–S5 have Casey review evidence.
12. **Rollback:** the packaged runner can be stopped and removed while restoring the retained interim watcher/state without data conversion loss.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | USD 35–70 LLM spend; 3–5 engineering days; 2–3 human hours | Ten bounded units, deterministic core plus four wake adapters/two job backends, two host service managers, independent review and supervised pilot. Planning estimate; no runner has been authorized by this plan. | USD 105 LLM spend; 7.5 engineering days; 4.5 human hours |
| Run cost (monthly: compute, storage, egress, third-party) | USD 0 incremental at included subscription/quota baseline; model usage only on accepted wakes/jobs | Runner is local and idle scans use no model turn. Cursor/Grok/Claude subscriptions or metered usage are existing-account inputs; before pilot, record actual per-wake and per-job usage. | Human approval before any paid tier or projected incremental cost above USD 25/month |
| Cost avoided or removed | Existing periodic LLM watcher turns and duplicated per-harness scripts | Empty scans become deterministic; one package and routine definition replace local forks. | n/a |

The implementation loop records actual runner spend per card and stops for human review before the development cap or monthly run-cost threshold is exceeded.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Duplicate replies during fallback | medium / high | Atomic claims, explicit pre-submit/post-submit result classes, no fallback after ambiguous completion, replay fixtures. Disable `fallback_harness` first. |
| Prompt injection through watched content | medium / high | ids-only wake, server-side least privilege, S1 untrusted-content rule, S2/S4/S5 hard gate. Stop watch service; job-only operation may continue. |
| Harness CLI drift | high / medium | Versioned adapters, startup self-test, fail closed on unknown flags/version. Pin the last compatible package. |
| Local state corruption | low / medium | Atomic replace, checksummed schema/version, retained backups and deterministic recovery. Stop service and restore previous state/package. |
| Quota classification too broad | medium / high | Closed error classifier with fixtures from each adapter; all unknown failures are non-failover. Disable L8 without disabling the primary. |
| The routine-pilot pull request conflicts with routine schema | medium / low | Treat it as an unmerged input, rebase/revise rather than copy; version-monitor does not gate the runner core. |
| Linux behavior diverges from macOS | medium / medium | Same core/config fixtures; only service-manager wrappers differ. Hold Linux release independently. |
| Local runner becomes a shadow control plane | low / high | No local approval policy, credentials or tenant selection; all actions stay on typed Axle MCP/Control API surfaces. Remove runner and retain repository routines. |

Open questions for a human: none. Casey's 2026-10-05 instruction locks the proposed L1–L7 choices and L8 one-shot quota/billing/rate-limit wake fallback. Implementation still requires normal card dispatches and human gates.

Rollback order:

1. Set `fallback_harness` absent and stop the fallback adapter.
2. Stop the watch process while leaving scheduled jobs disabled or supervised.
3. Restore the previous package version and retained state.
4. If needed, unload/remove the package services and re-enable the interim watcher.
5. Do not change server-side Axle flags, credentials, IAM or audit policy as part of workstation rollback.

## 9. Sources

- `brightwire-ai/axle:README.md` — layering law and repository ownership.
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — portable hub-admin skills and docs loading.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` — current Mattermost edge identity, AuthZ, tools, audit and exclusions.
- `brightwire-ai/axle:services/control-api/src/hub-mattermost-contract.js` — executable Mattermost client/tool/channel contract.
- `brightwire-ai/axle:services/control-api/README.md` — runner, review and plan-document workflow.
- `brightwire-ai/axle:docs/adr/ADR-001-planes-and-identities.md` — deterministic planes and least-privilege identities.
- `brightwire-ai/axle:docs/templates/plan-template.md` — plan structure and cost-cap contract.
- `brightwire-ai/axle#669` — proposed OpenClaw version-monitor routine and skill.

## Implementation status

- 2026-10-05 — plan drafted after P0 research; draft PR to be appended when the runner returns.
