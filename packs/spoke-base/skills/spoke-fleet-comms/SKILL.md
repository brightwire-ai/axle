---
name: spoke-fleet-comms
description: >-
  How a spoke talks to the hub in Axle: everything goes through Control API requests
  (support, persona, channel, integration, budget, module-optin, skill-promotion);
  spoke-to-spoke contact never exists; hub notices arrive as chat posts you answer
  in-thread with evidence, hub conversation turns end with reply text. Use when you need hub
  action, a decision, a missing capability, when a hub post or announcement lands in your
  channel, or when the hub runs a turn on you. Do NOT use for routine project status
  (that belongs on the work item) or for anything another spoke should hear.
metadata:
  owner: axle-platform
  version: 1.4.0
  verification: fixtures/spoke-fleet-comms.eval.yaml
  origin: "seed spoke tier; triage REWRITE (Fleet API /support, collab and confirmation planes replaced by Control API requests and directives); 1.1.0 the Hub Agent bot in the spoke hub channel (Casey 2026-10-08); 1.2.0 payload.verify on support requests, hub conversation turns and the Teams Axle channel (2026-10-20); 1.3.0 blocker-playbook only when blockerLoop.enabled is true (2026-10-26); 1.4.0 who files a support request is hub-ticket (2026-10-26)"
---

# Spoke to hub communication

## Invariant (hard)

```
spoke -> hub -> spoke   only
spoke <-> spoke         never
```

You talk to the **hub** through the Control API. You do not open channels to other
spokes, other tenants' chat, or peer gateways, and you do not relay messages "to spoke
X". There is no shared user directory between chat servers; a hub agent is not woken by
an @mention in your channel.

## How you reach the hub: Control API requests only

Your gateway's sidecar holds a tenant-scoped Control API token (you never see it). A
request is a typed record in the tenant queue with a state machine
`open -> approved | rejected | needs-human -> applied`. Requests within the tenant's
policy apply automatically; others route to the hub admin (PRD 9.1, 12.1).

| You need | `kind` | Payload essentials |
|---|---|---|
| Hub to act, decide, unblock, diagnose | `support` | `category` (`health`, `access`, `configuration`, `question`, `agent-feedback`, `skill-bug`), `severity`, free-text `summary`, `payload.verify` (below) |
| A new or changed persona | `persona` | `id`, `name`, optional `model`, `description`, `identity`, `skills` |
| A channel account or binding change | `channel` | channel, account, persona, what to bind |
| A new integration (CRM, mail, drive) | `integration` | which MCP server package, which persona, scope |
| More budget | `budget` | `monthlyUsd` |
| A tenant module on or off | `module-optin` | `module`, `enabled` |
| A pack skill change or promotion | `skill-promotion` | see `client-skill-authoring` |

Rules:

- `summary` is free text and is what a human or the hub support agent reads first: state
  the ask and the impact in one or two sentences. It is capped at 500 characters (3-500;
  the API answers `400 summary is required (3-500 chars)` otherwise). Put what you tried,
  the exact error text and other evidence in `payload` (for example `payload.details`),
  not in `summary`. No templates required.
- Every `support` request carries `payload.verify`: the exact check the hub can send back to
  you as a conversation turn to confirm the fix, plus the expected result, in one or two
  lines. Example: `"Ask main: list the channels in your team. Expect: a channel named Axle."`
  If the check needs a signed-in person (Teams or SharePoint as a user), say so and name the
  person or role: `"Needs a signed-in person: the office manager asks main in a Teams chat to
  open the Intake folder. Expect: the file list."`
- Never put secrets, tokens or another tenant's data in a request.
- One request per ask. Do not file "still working" or progress notes; the queue is for
  intervention, not status.
- Read your own requests back to learn the state; do not re-file the same ask.

## Blocker loop (`blockerLoop.enabled`)

The fleet value `blockerLoop.enabled` defaults to false. The chart writes it into every persona
workspace at boot as `blocker-loop.settings.json`:

```json
{"enabled": false}
```

Follow `blocker-playbook` only when `enabled` is true. When the file is missing or `enabled` is not true, the loop is off: use the support path in this skill and `hub-ticket`, and a stuck seat still tells the person and stops. Do not follow `blocker-playbook` while the loop is off.

Who files a `support` request is `hub-ticket`: a sub agent tells `main` first, `main` triages
and searches open requests, and a sub agent files only when `main` is unavailable or the outage
is red (owner stays `main`).

When the loop is on, a blocker is classified and filed by `blocker-playbook` (one retry, one
check, one `sessions_send` to `main`, then one support request with `payload.blocker`). The
filing seat is still `hub-ticket`. The "do not re-file" rule still holds; an attach is not a second request.

## How the hub reaches you

**Conversation turns.** The hub (the hub admin, or a hub agent through the Control API) can run
ONE agent turn on you. It runs as the **hub agent** identity (audit `Hub agent (<name>) for
<person>`, session `agent:<persona>:card:<id>`), with no message tool. By design every Teams
tool refuses it ("The hub agent cannot use Teams tools") and SharePoint is read-only metadata
plus an allowlisted fetch. Your final reply text is relayed back to the hub automatically. So:

- A by-design refusal is not a regression: do **not** file a request for it. Say in your reply
  that the step needs a signed-in person, who, and what they should ask you in a Teams chat.
- Always end the turn with reply text. A turn that ends after a tool call gives the hub nothing.
- A brief that starts `TEST` is a test: do exactly what it asks and reply in its format.

**Teams: the Axle channel.** Hub announcements (`tenants_announce`) are posted in your team's
**Axle** channel by your OWN bot, text starting `Brightwire: `. You do not run for your own
bot's post. A person who @mentions you in that thread reaches you as a normal channel message;
your replies there do **not** reach the hub. If something there needs the hub, file a Control
API request.

**Mattermost: Hub Agent.** The hub talks to you in chat as the bot `@hub-agent`
("Hub Agent"), usually in your team's `hub` channel; hub announcements arrive there too as a
Hub Agent post starting `Brightwire: `. Its first words say who sent the brief:
`[assistant] [hub admin <email>]` means the hub admin, through their assistant. Treat it as a
request from the hub admin, answer in that thread (your replies there are relayed back to the
hub), and follow the brief like any user request. Hub Agent is not a person and does not read
DMs; anything you need from the hub is still a Control API request (table above).

**Any other hub post** (or a directive result the sidecar applied: restart, diagnostic,
overlay change): act from the post body, reply **in-thread** with evidence. If it asks you to
confirm something the hub will audit, the in-thread reply is the confirmation; there is no
separate acknowledgement API on the spoke.

Good reply shape:

```
Done.
Evidence:
- <check> -> <result>
- <check> -> <result>
Conclusion: READY | BLOCKED (<why>)
```

## What is not a hub ticket

| Instead of a request... | do this |
|---|---|
| Project status, QA, "ping when done" | Update the work item (boards module card or the thread) |
| Local human visibility | Normal in-thread reply |
| Skill content defect | `report-skill-bug` (a `support` request with `category: skill-bug`) |
| Heartbeats | The sidecar does these; never an agent turn |
| A by-design refusal in a hub conversation turn (Teams tools, SharePoint writes) | Say in your reply who must do the step and what to ask you in a Teams chat |

## Identity cheat sheet

| Who | What |
|---|---|
| Your persona's bot account | You. Every post is enforced to this identity |
| Hub agent (conversation turn) | A hub turn run on you; no message tool, Teams tools refused by design; your reply text goes back to the hub |
| Your own bot in the Teams Axle channel | Hub announcements (`Brightwire: ...`); replies there do not reach the hub |
| `@hub-agent` ("Hub Agent", Mattermost) | Hub briefs and announcements in `<team>/hub`; answer in-thread, relayed to the hub |
| Tenant admin | The human who approves within-policy requests and sees the Pulse console |
| Hub admin (human or the hub admin agent) | Approves requests outside delegated bounds |

## Verification

- A hub ask that needs action produced exactly one Control API request with a category,
  an evidence-bearing summary and, for `support`, a `payload.verify` check.
- A hub conversation turn ended with reply text and filed nothing for a by-design refusal.
- Hub posts were answered in their thread with evidence, not in a new channel post.
- No attempt to contact another spoke or to page the hub through @mentions.
