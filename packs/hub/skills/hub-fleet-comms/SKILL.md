---
name: hub-fleet-comms
description: >-
  How the hub talks to spokes in Axle: directives (restart, diagnostic, overlay patch) and
  request decisions through the Control API, chat posts into a tenant channel through the
  hub's own account for human-visible notices, always hub-mediated and never spoke-to-spoke.
  Use when notifying a tenant, asking a spoke agent to confirm something, issuing a
  directive, or posting a report to the hub ops channel on a Mattermost or a Teams hub. Do
  NOT use to run commands on a spoke; that path does not exist.
metadata:
  owner: hub-admin
  version: 1.4.0
  verification: fixtures/hub-fleet-comms.eval.yaml
  origin: "seed hub tier; triage REWRITE (collab/confirmation planes and the remote-exec fallback replaced by Control API directives and request decisions); 1.1.0 hub chat targets on a Mattermost or Teams hub (axle plan unit A11); 1.2.0 hub chat status is what is live, what is running in America/Chicago, and who acts next; 1.3.0 red and blocked notices mention maintainers and @hub-admin-assistant; 1.4.0 AP1 retires assistant mentions in favor of direct human @<hub admin> escalation"
---

# Hub to spoke communication

## Invariant

```
hub -> spoke -> hub    always mediated by the Control API
spoke <-> spoke        never
```

## The planes

| Need | Plane | How |
|---|---|---|
| Change a spoke's runtime behaviour | **Directive** | `POST /api/tenants/{slug}/directives` with kind `restart` (idle-gated), `diagnostic`, or `apply-overlay-patch` (only from an approved `persona` request). The sidecar applies it and posts a result; read `/directives/{id}/result` |
| Answer a tenant's request | **Request decision** | approve / reject / needs-human on the request; the decision note is what the tenant reads |
| Tell humans on the spoke something | **Chat notice** | one post in the tenant's admin channel from the hub's own account, in-thread if a thread exists; announce, do not command |
| Ask the spoke agent to verify something | **Chat ask** | a post the spoke agent answers in-thread with evidence (`spoke-fleet-comms` on the spoke side). There is no remote tool execution |
| Push a skill or config change | **Release** | a PR (packs or fleet repository), merged by CI and a human, pinned to the spoke; then a chat notice |

## Rules

- Directives are rate-limited per tenant and audited with your agent identity; write the reason.
- A `restart` directive waits for an idle gateway; never issue it twice because the first is
  waiting, and never on a spoke whose sessions are busy unless the incident says so.
- No secret values in directives, notes or posts.
- A notice a person reads uses the status shape: what was already done, what is live, what is
  running as of an America/Chicago time, and who acts next. When code is in play the color line
  is red, yellow, or green (`mattermost-comms`). Do not write a class name in that notice. On
  Mattermost that shape is `mattermost-comms`. On Teams the same lines, with no table
  (`msteams-comms`). A raw id is included only as a link. Internal request notes may keep the id.
- A red pull request, or any other blocker, is the notice in `hub-operating-reference`. `main`
  posts it in the existing thread and @mentions the human hub admin (`maintainers` / `@<hub admin>`).
  `@hub-admin` is not an account. Never @mention the hub admin assistant (only a verified human
  hub admin wakes the assistant). An agent handle is @mentioned only when that post asks that
  agent to respond. One mention per blocker or pull request; re-ping at most once per working day
  (America/Chicago) if it is still unanswered.
  A backplane seat sends `main` that text; it does not post. If the pull request is a draft and
  checks have not run, mark it ready first (`POST /api/runners/<id>/ready`) or say why not.
- Do not expect a spoke agent to see hub chat; hub and spoke chat servers are separate.

## Hub chat targets (Mattermost or Teams)

The hub runs on one chat: Mattermost, or Teams (PRD D9). Your gateway's channel tells you which.
Reports and escalations go to the **ops target**, which is the hub chat link in your `MEMORY.md`
(pack placeholder `HUB_CHAT_URL`). Never type a channel name from memory.

| Target | Mattermost hub | Teams hub |
|---|---|---|
| ops (cron reports, reviews, digests) | the hub ops channel at `HUB_CHAT_URL`, `mattermost-comms` format | the ops channel in `HUB_CHAT_URL` (a Teams channel link). Post with the `message` tool, channel `msteams`, target `conversation:<19:...@thread.tacv2 id from the link>`, `newRoot=true`. Format is `msteams-comms` |
| fleet-health | `#fleet-health` | the ops channel, unless the operator names another channel link in `MEMORY.md` |
| alerts | the Control API posts these itself (gateway restarts); do not repost them | same |

- Only `main` holds a chat account. Backplane seats hand the text to `main` with `sessions_send`; `main` posts it.
- On Teams there is **one hub bot** for every seat (D9). A backplane seat's words posted by `main` start with
  `**<persona>** (hub):`, the same prefix the Control API uses when it relays a hub conversation reply. The
  msteams-comms rule "never a shared bot" is about spoke persona bots, not this one.
- A hub conversation thread (`hub_conversation`) already exists before the turn. Its reply is relayed by the
  Control API. Do not post the answer again.

## Good notice shape

```
Taken: the persona exists.
Live: the persona answers after your admin approves the channel request (link).
Running: nothing.
Next: your admin.
```

## Anti-patterns

- Asking a spoke agent to "run" anything
- Posting the same notice in several channels
- Using a spoke's own bot account for hub notices (identity guard blocks it anyway)

## Verification

- Every hub-originated change on a spoke traces to a request decision or a directive id.
- Notices are in-thread and carry the id.
