---
name: hub-fleet-comms
description: >-
  How the hub talks to spokes in Axle: directives (restart, diagnostic, overlay patch) and
  request decisions through the Control API, chat posts into a tenant channel through the
  hub's own account for human-visible notices, always hub-mediated and never spoke-to-spoke.
  Use when notifying a tenant, asking a spoke agent to confirm something, issuing a
  directive, posting a report to the hub ops channel on a Mattermost or a Teams hub, or
  answering which spokes or tenants the hub sees (from the Control API, never from the seat
  roster). Do NOT use to run commands on a spoke; that path does not exist.
metadata:
  owner: hub-admin
  version: 1.3.0
  verification: fixtures/hub-fleet-comms.eval.yaml
  origin: "seed hub tier; triage REWRITE (collab/confirmation planes and the remote-exec fallback replaced by Control API directives and request decisions); 1.1.0 hub chat targets on a Mattermost or Teams hub (axle plan unit A11); 1.2.0 hub chat status is what is live, what is running in America/Chicago, and who acts next; 1.3.0 (hub-customer 0.1.0) which spokes the hub sees comes from GET /api/tenants and GET /api/fleet/status, never from the seat roster"
---

# Hub to spoke communication

## Invariant

```
hub -> spoke -> hub    always mediated by the Control API
spoke <-> spoke        never
```

## Which spokes do you see? (answer from the fleet)

A question about spokes, tenants or "the fleet" is answered from the Control API in this turn,
never from memory and never from the seats of this gateway. `main`, `engineering` and `reviewer`
are the hub's own agents, not spokes; do not list them as spokes, tenants or fleet members.

1. `control_api_request GET /api/tenants` (scope `tenants:read`): one row per tenant. Slug `hub` is
   this gateway (the hub agents), not a spoke; every other slug is a spoke.
2. `control_api_request GET /api/fleet/status` (scope `fleet:read`) for health, pack and pin per
   spoke; a source named under `unavailable` is said, not guessed.
3. Answer with the spoke display names and slugs, how many there are, anything not green, and the
   America/Chicago time of the read. Zero spokes is a valid answer: say the fleet has no spokes yet.
4. A 403 or 503 is the answer: say which read failed. Never fill the gap with the seat roster or a
   remembered list.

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
  running as of an America/Chicago time, and who acts next. On Mattermost that shape is
  `mattermost-comms`. On Teams the same lines, with no table (`msteams-comms`). A raw id is
  included only as a link. Internal request notes may keep the id.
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
