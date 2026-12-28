# Hub admin policy

| Field | Value |
|---|---|
| PRD | [Hub admin assistant kit](../prd/hub-admin-kit.md) F7, F8, F9, section 6.4 |
| File | `policies/hub-admin.yaml` in the hub's fleet repo (class core) |
| Schema | [`schemas/hub-admin-policy.v1.json`](../../schemas/hub-admin-policy.v1.json); copies in `fleet-template/ci/` and `services/control-api/src/schemas/` (a control-api test keeps them identical) |
| Served by | Control API `GET /api/hub/admin-policy`; Axle MCP `operator_policy` |
| Flag | axle-hub `controlApi.hubAdminPolicy.enabled` (default `false`) |

## What it holds

Installation values and the hub admin's standing rules for every hub admin assistant harness on the hub. Skills and routines in `docs/skills/hub-admin/` and `docs/routines/hub-admin/` name these as `policy.<key>`.

| Key | Holds | Who reads it |
|---|---|---|
| `hub` | `slug`, `chat_provider` (`mattermost` or `teams`) | every skill; Teams hubs skip Mattermost-only steps |
| `identity` | `hub_admins_group` (HK-D7 as amended in v0.3: interactive sessions sign in as a hub admin in this group; pollers authenticate as `axle-responder-<harness>`, HK-D8). `assistant_principal` and `hub_admin_principal` are deprecated and optional for legacy hubs that still set them; omitting `assistant_principal` is never a blocker | bootstrap first check; audit reading |
| `handles` | `hub_admin`, `assistant`, `chief_of_staff` | decision-mention protocol, pick-up lines |
| `channels` | `ops`, `gates` | digest, sweep, launch announcements |
| `hours` | `timezone`, `day_start`, `hub_hours`, `weekdays_only` | scheduler (phase 3), thread-follow |
| `merge` | `class_a`, `class_b`, `core` (always `ask`), `superseded_prs` | pr-cleanup, rollout-pins |
| `pr_cleanup` | `repos` (empty: this hub's allowlist), `stale_drafts.adopted`, `idle_days` (default 14), `warn_days`, `exempt_labels`, `hold_labels` | pr-cleanup on every hub, including a customer hub |
| `checks`, `escalation` | when the assistant asks and when it just acts | every skill |
| `decision_mention` | prefix, list to move the card to | the Control API reply check (F9), the digest |
| `delegation` | routing rows, private worker, workspace | delegation, dual-coding-harnesses |
| `models.premium` | premium model ids | premium-model-use |
| `follow`, `labels` | thread-follow thresholds, seat label prefix | thread-follow, dual-coding-harnesses |
| `routines` | `overrides` (schedule), `disabled`, `caps` | scheduler, every routine |
| `conventions`, `changelog` | yes/no house rules and the history of corrections | every skill |

## Who edits

The hub admin, by pull request in the fleet repo. `policies/**` is class core: CODEOWNERS review, and the assistant never merges it. A correction the hub admin gives the assistant in a thread ("class b should wait for me this week") becomes a pull request to this file with a `changelog` line, opened by the assistant and approved by the hub admin. It is never only a note in one harness's private memory.

Fleet CI runs `ci/hub_admin_policy_guard.py`: an unknown key, a wrong type, or `merge.core` other than `ask` fails. Quote clock times and dates.

## Enable on a hub

1. Merge the axle change; publish and pin the control-api and mcp-axle images and the axle-hub chart.
2. Add `policies/hub-admin.yaml` to the fleet repo from the template, with the hub's values (one class core pull request).
3. In the fleet hub values set:

   ```yaml
   controlApi:
     hubAdminPolicy:
       enabled: true
       callers:
         - { kind: service-account, clientId: axle-responder-claude-code }   # the poller, when it reads the policy
   ```

   `controlApi.fleet.enabled` must already be true (the GitHub App reads the file). `repo` defaults to the fleet repo.
4. Check from a hub-admin session: `operator_policy` returns `policy.hub.slug`. A hub-agent session does not list the tool; a direct call with a hub-agent token is 403.
5. Check the F9 guard in a test thread: a `mattermost_reply` that starts with `Decision needed:` and leaves out `@<handles.hub_admin>` is 400 with the handle in the error.

## Failure behavior

| Case | `GET /api/hub/admin-policy` | `Decision needed:` reply check |
|---|---|---|
| flag off | 503 | off |
| file missing or invalid | 422 with up to 20 errors | off (fails open, logged) |
| GitHub read fails | 502 | off (fails open, logged) |

The check fails open on purpose: an unreadable policy must not stop the assistant from answering. Fleet CI keeps the file valid.

## Rollback

Set `controlApi.hubAdminPolicy.enabled: false`. The route answers 503 and the reply check stops. Skills fall back to the platform defaults they name.
