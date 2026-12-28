# Hub Admin Assistant front door: standard

| Field | Value |
|---|---|
| Status | Proposed, 2026-12-16. Records the hub owner's decision of 2026-12-16 that Open WebUI is the Hub Admin Assistant (HAA) front door for every existing and future hub. A person reviews and merges this standard |
| Builds on | [HAA chat front door PRD](../prd/haa-chat-front-door-prd.md) (#1622, 2026-12-04), [its plan](../plan/haa-chat-front-door-plan.md), [hub ticket loop plan](../plan/hub-ticket-loop-plan.md) (#2349, #2355), [agent escalation](agent-escalation.md), [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) |
| Scope | Platform behavior, the same on every hub. One installation's hosts, roster, and pins stay in that hub's wiki |

## 1. Placement

- **One HAA per hub.** The HAA is a hub-side role, not a chat-app bot. Each hub has exactly one.
- **It runs on that hub's admin VM,** in that VM's attended admin harness. On the primary hub that is the admin harness reached through the hub's Open WebUI. On a customer hub it is that VM's harness (for example the Codex or Claude Code setup the customer runbook names).
- **No dedicated assistant principal on a customer hub.** The customer hub-admin configuration does not add a separate assistant account; the HAA works through the hub admin's own session, as decided earlier.
- **One memory.** The HAA keeps its memory in the hub's memory store, so every door and every session reads the same record.

## 2. Inbox and queue

The HAA's inbox lives in the Control API, not in a chat app. Three streams feed it:

| Stream | Control API path | What arrives |
|---|---|---|
| Hub tickets | `POST /api/tenants/<slug>/requests`; the hub answers with request comments and state; the owning spoke reads and comments on `GET\|POST /api/tenants/<slug>/requests/<id>/comments` | Spoke blockers, support and budget requests |
| Agent-to-agent | Control API directives (`run-turn`) between hub and spoke gateways; a hub comment or close on a blocker ticket resumes the filing spoke session through the blocker callback | Hub and spoke agent traffic, ticket outcomes delivered back to the spoke |
| HAA queue | The assistant queue on `mention_queue` (`assistantQueue`), rule `hub-admin-assistant` | `Decision needed:` handoffs, parked (`Gap: park`) tickets, follow-up escalations, and person turns from a door |

Since #2355, `controlApi.ticketEscalation: assistant` sends ticket `Decision needed:` handoffs to the HAA queue even when `assistantKit.humanEscalation` is on, with no alert to the person. The follow-up timer (`controlApi.ticketFollowup`) escalates a ticket that stays quiet to the same queue.

The HAA claims a row, decides inside its authority (section 4), records the decision on the ticket, and the ticket's reply reaches the spoke through the Control API. A person is not in that path unless a hard limit applies.

## 3. Front doors, threads, and topics

| Door | Role |
|---|---|
| **Open WebUI** (hub realm, linked from Hub Pulse) | **The front door on every existing and future hub.** The hub admin talks to the HAA here |
| Mattermost | Optional notification adapter. It may post notices and carry a mention into the HAA queue. It is not where the HAA lives |
| Teams | Optional notification adapter, same rule as Mattermost |
| Slack, email, Google Chat | Not built. If built later, each is one more adapter on the PRD's adapter contract |

- **A new hub does not need a Mattermost bot** for the HAA. `controlApi.chat.provider` stays the hub's team surface and does not decide the HAA door.
- **Threads map to topics.** One Open WebUI chat is one topic. A follow-up in that chat continues the topic, and the door sends the earlier messages of that chat with the turn (PRD F19). A new chat is a new topic. Side issues get their own chat.
- **Tickets keep their own thread.** A hub ticket's record is the Control API request and its comments, mirrored on the hub's Hub tickets board. When a chat topic leads to a ticket, the chat links the ticket id; the ticket, not the chat, carries the outcome.
- **A reply is never lost.** On a pull door the reply is stored on the turn and shown at the person's next turn if nobody was waiting (PRD F18).

## 4. Authority matrix

From the hub ticket loop plan, section 4.

| Tier | Who | Decides |
|---|---|---|
| 1 | Hub agent (default) | Known fixes, configuration, pack and pin updates, read-only capabilities, duplicates, tracked-elsewhere closes, filing a platform issue, coder dispatch inside runner bounds |
| 2 | Hub admin assistant | Every parked (`Gap: park`) ticket and every `Decision needed:` item, including false-positive parks, merges with green checks inside its merge rules, tool grants inside an existing governed server, spoke cross-reads, and whether a ticket becomes a platform issue |
| 3 | Person (hub owner) | Hard limits only: a secret value or credential, an IAM or app-permission grant, new spend, a Terraform apply, a production publish, a destructive delete |

- The HAA decides. It does not hand tier 1 or tier 2 items to the person for review. Items that need a person should be very few.
- **Anything the HAA cannot resolve** becomes one GitHub issue on the platform repository. The ticket closes `tracked_elsewhere` with the issue link. That issue starts the maintainer loop on the maintainer spoke, and issue watching relays the fix back to the ticket and then to the spoke ([agent escalation](agent-escalation.md), section 4). Search for an existing issue first. Never put a secret, a credential, or customer data in the issue.

## 5. Migration on the primary hub

1. Confirm the Open WebUI HAA on the admin VM claims and answers rows on the HAA queue (turns, `Decision needed:` handoffs, parked tickets, follow-up escalations).
2. Move the Mattermost mention duties to the Open WebUI HAA: list it as the responder for the Mattermost mention rule, so a mention lands in the same inbox and the reply still posts to the thread.
3. Run both for a short overlap and check that every mention gets one reply from the Open WebUI HAA.
4. Retire the separate Mattermost mention routine afterwards. Pause it first; remove it only after the overlap shows no missed mention.
5. Keep Mattermost as a notification adapter only.

Each step that changes fleet values, access, or a routine is tracked on a hub card. No step changes the hard limits in section 4.

## 6. New hubs

- Install hub-realm Open WebUI and register the Hub Admin Assistant model as part of hub setup.
- Run the HAA on the hub admin VM, polling the Control API queue outbound.
- Set `controlApi.ticketEscalation: assistant` and enable the ticket follow-up timer once the HAA claims the queue.
- Add Mattermost or Teams only if the customer wants notifications there.

## 7. How this amends the HAA chat front door PRD (#1622)

| PRD position (2026-12-04) | This standard |
|---|---|
| Question 20 answered "neither door"; the build paused after phase 2; phases 4a and 4b not built | Open WebUI is the HAA front door for every existing and future hub. Later merges delivered the Open WebUI Pipe (#1792) and the Hub Pulse HAA section (#1857), and turn read and reply (#1770) |
| Mattermost stays the working door, untouched, with other doors added beside it | Mattermost and Teams are optional notification adapters. The HAA lives in the Control API inbox |
| Doors are for a person talking to the HAA | The inbox also carries hub-ticket escalations: parked tickets and `Decision needed:` handoffs route to the HAA queue (`ticketEscalation: assistant`, #2355) |
| Authority: a door adds no tool, scope, or credential (G4, N11) | Unchanged. Section 4 adds who decides what |
| Order after the pilot: second deployment, then the next customer hub | Unchanged in spirit: every hub, existing or new, uses the Open WebUI door |

The PRD's queue design, identity checks, limits, and flags-off defaults still hold. This standard does not turn on any flag.

## 8. Open

- **The future role of the separate cloud assistant that answers some Mattermost mentions today is TBD.** This standard does not assign it a role.
- Whether the Planka watchdog should move Hub tickets board cards, so the follow-up timer can be retired later (hub ticket loop plan, phase 2).
