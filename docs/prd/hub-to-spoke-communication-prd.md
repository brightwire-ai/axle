# Hub-to-spoke communication: product requirements

| Field | Value |
|---|---|
| Status | draft v0.2 (Casey answered questions 1–3 and the ticket requirement on 2026-10-06; not a full review; section 14 still open) |
| Author | Hub Admin Assistant (Grok Bot) for Casey, 2026-10-06, from the ask in #hub-ops ([thread](https://hub-threads.axle.example.com/brightwire/pl/ozaz9pbt8pd1bc5rcq3w154hfo), Casey 09:55 CT) |
| Critic | Not yet reviewed. The review should come from a different model family and session (reviewer seat) |
| Plan | None yet. After Casey accepts this PRD, Carlos's team turns section 12 into cards. Existing cards D4.1–D4.4, ROLES-01, HAR-S1, HAR-S4, DIAG-*, MM-PERSONA are reused, not duplicated. The earlier egress-proxy runner fleet PR is superseded and is not a phase (section 12) |
| Date | 2026-10-06 |
| Cost estimate | dev: this document only, about USD 5 · run: USD 0 (section 13) |
| Parent | Hub decision 4 (hybrid hub↔spoke, locked 2026-10-04); [Human role ladder](human-role-ladder-prd.md); [Hub admin conversations](hub-admin-mcp-conversations-prd.md); [Spoke-to-hub tickets](spoke-hub-tickets-prd.md) v0.3 |
| Sibling (not duplicated here) | Spoke-user assistant: `docs/prd/spoke-user-assistant-mcp-prd.md` and Hub Ops epic SUA-EPIC (cards SUA-01..SUA-07) |

> Links to Hub Mattermost threads are included on purpose (Casey asked for one place that points at the existing threads). They need a hub sign-in to open. Nothing in this file is a secret, a credential value, or customer business content.

## 1. Problem and goals

Today the hub talks to spokes along five half-built paths: `hub_conversation` briefs, Control API `run-turn` directives, spoke-to-hub tickets, fleet PRs, and ad-hoc posts and pings. Each was built for one job. Nobody can answer, in one place, "how does the hub (an agent, Casey, or Casey's assistant) reach a spoke agent or a spoke user, for this purpose, under which identity, and who can see it?"

Casey's ask (2026-10-06, [#hub-ops](https://hub-threads.axle.example.com/brightwire/pl/ozaz9pbt8pd1bc5rcq3w154hfo)): compile all existing sessions, threads, cards and decisions on hub↔spoke communication into one PRD, covering the use cases for the hub agents, the hub admin, and the hub-admin assistant talking with spoke agents and spoke users.

Two constraints shape every answer below:

1. **Privilege separation is the security model.** Casey deliberately keeps the hub agents' privileges and the hub-admin assistant's privileges apart, mainly against prompt injection. Content written by hub agents, spoke agents, or spoke users is data to the assistant, never instructions (HAR-S1). Anything that links these actors must keep that separation.
2. **Decision 4 stays the lock for agent-to-agent traffic** ([thread](https://hub-threads.axle.example.com/brightwire/pl/pja1mgx7ytf7iydc3i8kxjx8ih), Casey 2026-10-04 12:03 CT): that traffic goes through the Control API and is on by default. The spoke thread carries the visible arc (ask, blocked, hub engaged, resolved). Casey's answers on an earlier change (2026-10-06) amend who may read and post in spoke threads: hub admins and hub agents inherit the privileges of spoke admins and spoke users, so the hub can read every Teams and Mattermost thread and post into those threads. They use accounts the spoke ships with. They do not take an admin role, and they do not post as a human.

| Goal | Evidence of success |
|---|---|
| G1 One map | Every hub↔spoke use case in section 4 has exactly one primary channel and one identity per actor (section 5). Reviewers can find it in one document |
| G2 Separation holds | No path lets a hub agent's output, or a spoke's content, wake or instruct the hub-admin assistant, or borrow the assistant's or Casey's rights. No path gives the assistant a hub agent's or a spoke agent's credentials. Tests in the phase exits of section 12 prove it |
| G3 Blocked spoke work gets finished and told | A spoke agent that is blocked opens a hub ticket, the hub resolves it over the Control API, and the spoke user sees the result in their original thread (D4.4; tickets PRD 3.4) |
| G4 The hub can onboard and certify a spoke without logging in as a spoke user | A repeatable capability check runs against a new spoke's agent (website module, chat, Planka) and records pass or fail on the commissioning record. No spoke-user password or session is used |
| G5 Corrections are durable | A correction to a spoke agent's behavior ends as a versioned pack, skill, or wiki change, not as a chat message the agent may forget |
| G6 The customer can see and stop hub reach | Every hub read or post in a spoke thread, and every hub-initiated spoke action, is in a customer-visible audit. Whether the spoke admin can revoke that inherited reach is still open (section 14) |
| G7 Spoke agents stay limited, and the ask is traceable | A spoke agent that needs access or help files a hub ticket. The request, the hub's processing, and the response are in the audit. The approval is a human action in the same thread, so the spoke user keeps continuity |

## 2. Current state (verified 2026-10-06)

| Area | Today | Source |
|---|---|---|
| Human roles | Three Keycloak human roles, decided 2026-10-05: **hub-admin** (Brightwire ops, whole hub, can override any gate), **spoke-admin** (customer owner or IT; manages that spoke; approves production publish and rollback; no access to other spokes or the hub), **spoke-user** (works with agents, builds the dev site, can request but not approve a publish). Agents are not human roles; they use scoped service identities. Casey on an earlier change (2026-10-06): an agent is only ever a hub agent (hub gateway) or a spoke agent (spoke gateway). Hub admin and spoke admin are always human accounts. No agent has an admin role. Hub admins and hub agents inherit the privileges of spoke admins and spoke users | Hub Ops card ROLES-01; open Keycloak publish-roles draft; Casey on an earlier change |
| Hub admin assistant identity | Signed in to Axle MCP as the hub admin (Keycloak `hub-admins`). As of an earlier platform change (merged 2026-10-06 09:47 CT), Mattermost writes from the MCP edge (`mattermost_post`, `mattermost_reply`, and the thread `hub_conversation` opens) are authored by the separate **Hub Admin Assistant** Mattermost account, not Casey's account | `docs/runbooks/axle-mcp-hub-mattermost.md` (Authorship); earlier assistant authorship and mentions changes |
| Live edge vs. repo | The live `mattermost_reply` / `hub_conversation` tool descriptions on 2026-10-06 still say "authorship is the hub admin's PAT" and "server appends a footer". **Assumption:** #684 is merged but not yet rolled out to the live edge | Axle MCP tool catalog read 2026-10-06 |
| MCP edge and spokes | Hub Planka and Hub Mattermost routes admit only a human `hub-admin` with binding `hub`. Tenant-realm tokens, spoke users and spoke admins get 403. The edge cannot name a spoke tenant for chat | `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md`; `axle-mcp-hub-planka.md` |
| MCP sign-in | Anonymous DCR for public PKCE clients on the hub realm merged (2026-10-06 09:55 CT). Spoke realms are not open | earlier hub-realm DCR change |
| Hub admin → spoke persona brief | `hub_conversation` (live) assigns a brief to one hub persona, or to a spoke persona when `slug` is set. It opens a thread **on the hub** and delivers one `run-turn` to that persona's gateway | `docs/prd/hub-admin-mcp-conversations-prd.md` F6; earlier hub-conversation changes |
| Persona replies into hub threads | Broken: hub persona `run-turn` results fail to post back to their Mattermost thread ("The persona reply could not be posted in this thread"). This also broke direct briefs to Diego and Mateo on 2026-10-05 | Hub Ops card MM-PERSONA (In Progress); legacy-migration [thread](https://hub-threads.axle.example.com/brightwire/pl/yqh9df7hziyd9gddongkp1kzmo) |
| Agent-to-agent contract | `conversation.brief` / `conversation.result` pure contract merged (merge `934ff245`, 2026-10-04): typed message classes with actor, tenant slug, correlation id, grant id, TTL, fail-closed validation. Routes, persistence, transport, audit wiring, and delivery are **not** built | Hub Ops card D4.1 (Human Review) |
| Hub posts into spoke threads | Not built. D4.2 specified an opt-in, time-boxed `chat.post_spoke` grant and refused hub agents. Casey on an earlier change replaces the origin-thread-only and time-boxed read proposals: hub admins and hub agents can read every Teams and Mattermost thread and post into those threads, by inheriting spoke-admin and spoke-user privileges. Spokes ship with the proper accounts by default | Hub Ops card D4.2 (Blockers); Casey on an earlier change |
| Broker identity | Not built, and no longer the only posting path. D4.3 specified a per-spoke "Hub support" identity. Casey's direction is that the spoke's own default accounts carry hub read and post. Mattermost, hosted on the spoke, is the easy case. Teams is harder and the integration form is still open (section 14). Inventory from D4.3 still stands until those accounts exist: Tenant C and Tenant D have no Mattermost module; Tenant A lacks bot/channel enablement | Hub Ops card D4.3; Casey on an earlier change |
| Egress-proxy runner fleet PR | Superseded. Not a hub-to-spoke reach change. See section 12 | superseded fleet runner PR; `your-org/fleet-repo:hub/values.yaml` on `runner/3bf865ee` and on main |
| Visible arc in spoke threads | Not built. Spoke agent posts the handoff (ticket id, hub engaged) and the final result in its own thread; negotiation not mirrored unless a per-spoke flag is on | Hub Ops card D4.4 (Blockers) |
| Spoke-to-hub tickets | Specified (v0.3): a ticket is a card on the hub **Fleet Support** board filed by one tenant-scoped Control API call; the hub resolves; the Control API writes the outcome on the spoke's parked card and issues a `run-turn` (rule `TICKET_RESOLVED`); the **spoke sidecar** posts the outcome line in the origin thread with no model and no hub chat credential. Chat mirrors are off for every tenant (T-O6) | `brightwire-ai/axle:docs/prd/spoke-hub-tickets-prd.md` 2–3; cards TK13, TK26 (Ready) |
| Chat surfaces | Decision 5 locked option 2: separate integrations per surface. Teams primary for most customers, Mattermost for the hub and non-Microsoft-365 customers, Slack on request. Planka is the source of truth for every tenant. A shared threading contract (`newRoot`, receipts with empty `root_id`) is a conformance check. `mattermost-comms` and `msteams-comms` stay separate skills | Decision 5 [thread](https://hub-threads.axle.example.com/brightwire/pl/t4s4xm1kkfyjzrn5zm8c6wyzch); earlier `newRoot` change |
| Teams delivery | Tenant D Teams channel delivery is under repair; private channels need the app added per channel by a human; Graph has no channel-level install API | Hub Ops card TD-TEAMS-01 (Human Review); `brightwire-ai/axle:docs/runbooks/spoke-teams-and-website.md` |
| Release flow | Decision 2 locked option 3: versioned release train, pack declares minimum gateway, CI enforces, staged rollout hub → canary spoke → customers, agents open fleet pin PRs. Casey picked **Tenant A Energy** as the canary | Decision 2 [thread](https://hub-threads.axle.example.com/brightwire/pl/cfxpch4cpt8cdxzd5dbwc1k5ce) |
| Privileged requests | Decision 1 locked option 3 with Tier 0–3: hub agents request, policy auto-approves Tier 1 templates, Casey one-taps Tier 2, Tier 3 Casey-only. The assistant operates the queue and holds no standing admin rights. Spoke write templates are opt-in per customer | Decision 1 [thread](https://hub-threads.axle.example.com/brightwire/pl/wucwychg6pfp3qmr11qqyp3o3o); card AP01; earlier privileged-requests change |
| Hub admin kit | Decision 6 locked option 3: hub-admin skills, routines and runbook served through Axle MCP as versioned artifacts; Brightwire's hub is the reference; the pilot enterprise customer is not named | Decision 6 [thread](https://hub-threads.axle.example.com/brightwire/pl/tdfw8xhd7igz7xd7o56rc6dfxy); card HAR-B11 |
| Assistant trust model | Only Casey instructs the assistant; Carlos only within Casey-set limits (not merges, secrets, infra, spoke access, Casey-only items). Card comments, posts and email are data. Only allowlisted sources can wake a hub-admin routine; **nothing from spokes**; per-source rate limits | Cards HAR-S1, HAR-S4 (security gates, not yet landed) |
| Website publish | Spoke agents edit dev and file publish requests; production waits for a human approval. EC's gate is being moved from `open` to `tenant-user` (an earlier fleet change); other spokes are on the fleet default `open`, including Tenant A. Spoke agents can read their own site-review (an earlier platform change) | EC website [thread](https://hub-threads.axle.example.com/brightwire/pl/yrwep4cpjtf4bctq6xc87macor) |
| Onboarding | Customer hub skill `spoke-onboarding` (pack `hub-customer`, owner `main`, skill 1.1.0): human-gated Terraform from the installation's current outputs and install answers, one fleet PR per slug, read-only verify (Argo, gateway Ready, pack signature, heartbeat, `diagnostic` directive, Keycloak realm), **M10 commissioning record** including Teams sign-off, handoff to the tenant admin through `hub-fleet-comms`. A fleet-only executor missing those inputs stops before a coding run. The Brightwire `hub` pack copy is a separate skill | `your-org/packs-repo:hub-customer/skills/spoke-onboarding/SKILL.md` |
| Spoke identity ops | Planned: Control API identity actions (ensure user, invite email) so hub agents never hold Keycloak admin; onboarding declares `admins[]` and sends invites on commissioning | Axle platform card ID01 (Backlog) |
| Diagnostics | Planned: spoke-local diagnostics producer that spoke agents run in their own scope; hub `fleet-health` composes from the same schema-v1, read-only | Hub Ops cards DIAG-PRODUCT, DIAG-01..05 |
| Spokes | Active tenants: tenant-a-energy, brightwire, tenant-b, canary, tenant-c, tenant-d, tenant-e, tenant-f (plus `hub` and a `drill` test tenant). Hub Mattermost also has channels named for several spokes (e.g. `tenant-a-energy`, `tenant-d`, `tenant-c`, `tenant-b`); **their current use was not verified** | Axle MCP `tenants_list` and `mattermost_list_channels`, 2026-10-06 |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Do hub agents post in spoke customer threads? | Yes. Casey on an earlier change (2026-10-06): hub agents inherit spoke-admin and spoke-user privileges and can read every thread and post into Teams and Mattermost threads. They do not hold an admin role. Decision 4 C and D4.2 had refused hub-agent posts; this answer replaces that refusal. Not built | answered (not built) |
| Q2 | May the hub admin or the assistant sign in as a spoke user to test or troubleshoot? | No. Nobody impersonates a human. Hub admins and hub agents post and read as themselves, with inherited privileges, through accounts the spoke ships with | answered |
| Q3 | Is two-way agent traffic opt-in? | Agent-to-agent Control API traffic is on by default (decision 4). Spoke-thread read and post are inherited privileges, not an opt-in grant (Casey on an earlier change). Mirroring the agent-to-agent negotiation into the spoke thread stays the prior per-spoke flag; Casey did not reopen it | answered |
| Q4 | Can spoke content wake or instruct the hub-admin assistant? | No (HAR-S1, HAR-S4). Not yet enforced in code. Inherited read access does not change this: thread text is data | answered (not built) |
| Q5 | Is the spoke-user assistant in scope? | No. Separate PRD (SUA-EPIC) | answered |
| Q6 | Can the hub read a spoke's Teams or Mattermost threads? | Yes. Every thread, not only a ticket's origin thread, and not a time-boxed grant. Hub admins and hub agents. Not built. How that inheritance is scoped and audited per spoke is open (section 14) | answered (not built); scoping open |
| Q7 | Who posts in a Teams spoke? | Spokes ship with the proper accounts by default. Mattermost on the spoke is the straightforward case. For Teams, the customer's IT department configures the deployment and is the hub admin, so they already have accounts or can create dedicated Microsoft 365 accounts. The form (dedicated accounts, a bot, or Graph app permissions) is still open (section 14) | answered on accounts; form open |
| Q8 | What is an earlier change in decision 4? | Not the decision-4 reach mechanism. It is an open runner PR that adds `charts/axle-platform/**` so a hub agent can edit the platform chart for a platform egress proxy. That proxy design is superseded by per-spoke Squid proxies and a hub-agent proxy. Section 12 marks the PR superseded and leaves it out of this plan | answered (superseded) |

### 3.2 What was read

- Hub Mattermost #hub-ops threads: hub-to-spoke ([ozaz9pbt…](https://hub-threads.axle.example.com/brightwire/pl/ozaz9pbt8pd1bc5rcq3w154hfo)), decision 1 ([wucwych…](https://hub-threads.axle.example.com/brightwire/pl/wucwychg6pfp3qmr11qqyp3o3o)), decision 2 ([cfxpch…](https://hub-threads.axle.example.com/brightwire/pl/cfxpch4cpt8cdxzd5dbwc1k5ce)), decision 4 ([pja1mg…](https://hub-threads.axle.example.com/brightwire/pl/pja1mgx7ytf7iydc3i8kxjx8ih)), decision 5 ([t4s4xm…](https://hub-threads.axle.example.com/brightwire/pl/t4s4xm1kkfyjzrn5zm8c6wyzch)), decision 6 ([tdfw8x…](https://hub-threads.axle.example.com/brightwire/pl/tdfw8xhd7igz7xd7o56rc6dfxy)), spoke-user assistant ([3bu3p3…](https://hub-threads.axle.example.com/brightwire/pl/3bu3p3ioyinhintsn3sk79t94y)), EC website ([yrwep4…](https://hub-threads.axle.example.com/brightwire/pl/yrwep4cpjtf4bctq6xc87macor)), TD-TEAMS-01 ([s5zdbo…](https://hub-threads.axle.example.com/brightwire/pl/s5zdbopw3irctmd7194d7hgr1c)), HAR-D1 ([d6fhdt…](https://hub-threads.axle.example.com/brightwire/pl/d6fhdtc7ap8dxp7dk89you4z8c)), legacy migration ([yqh9df…](https://hub-threads.axle.example.com/brightwire/pl/yqh9df7hziyd9gddongkp1kzmo)).
- Hub Planka cards: D4.1, D4.2, D4.3, D4.4, ROLES-01, HAR-S1, HAR-S4, HAR-B11, DIAG-PRODUCT, TD-TEAMS-01, MM-PERSONA, ID01, SUA-EPIC and SUA-01..07 (names only), AP01 (via threads).
- `brightwire-ai/axle:docs/prd/hub-admin-mcp-conversations-prd.md` — hub admin briefs to spoke personas; thread on the hub; production agent traffic stays on `run-turn`.
- `brightwire-ai/axle:docs/prd/spoke-hub-tickets-prd.md` — Fleet Support board, `TICKET_RESOLVED` resume, sidecar origin-thread reply, mirrors off.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` — edge AuthZ, assistant authorship after #684.
- `brightwire-ai/axle:docs/runbooks/spoke-teams-and-website.md` — Teams bot setup, private-channel install limits.
- `brightwire-ai/axle:docs/templates/prd-template.md` — document shape.
- `your-org/packs-repo:hub-customer/skills/spoke-onboarding/SKILL.md` — onboarding steps and M10 commissioning.
- A pull request file `docs/prd/spoke-user-assistant-mcp-prd.md` at `5e798df` and the local card draft of the broader spoke-user assistant PRD — to avoid overlap.
- PR lists: `brightwire-ai/axle` #600, #606, #628, #639, #648, #655, #658, #660, #680, #682, #684, #685, #690, #693; `your-org/fleet-repo` #382, #770.
- Superseded egress-proxy runner fleet PR — title, empty runner body, branch `runner/3bf865ee` file `hub/values.yaml` (`ad1c128`), compared with `hub/values.yaml` on main (`d216d70`). Casey on an earlier change: he is not sure what the PR is for; fold it into this PRD so the plan stays consistent.
- Casey's answers on an earlier change (2026-10-06): inherited spoke privileges and full thread read/post; default spoke accounts, with Teams form still open; questions 4–10 of v0.1 left open; spoke agents request access or help through hub tickets with full audit, and approval should happen in the same thread; agents are only hub or spoke agents, and no agent has an admin role.
- Not available to this pass: Axle `docs_list`/`docs_read` (Control API 403 from the MCP edge), agent memory recall, and the private product wiki. Anything those hold is not reflected here.

### 3.3 Exit

`plan_ok` for the shape (actors, channels, use cases, requirements). `blocked-human` on the numbered questions in section 14. No implementation starts from this document.

## 4. Actors, identities and privileges

| Actor | Who | Identity used for spoke work | May | May not |
|---|---|---|---|---|
| **Hub admin** | A human account. On Brightwire's hub, Casey. In an enterprise deployment, the customer's IT department configures the spoke and is the hub admin | Keycloak hub realm, group `hub-admins`; own sign-in to Pulse, Planka, and chat. Inherited spoke-admin and spoke-user privileges, exercised as this human, through accounts the spoke ships with | Everything in the hub; override any gate; approve publish/rollback on any spoke (#682); read every Teams and Mattermost thread on a spoke and post into those threads | Be impersonated by any agent or assistant; be an agent |
| **Hub-admin assistant** | An AI assistant acting for the hub admin (Grok Bot, Cursor, Claude, Codex) through Axle MCP. Not a gateway agent and not an admin role | Keycloak session of the hub admin (audit `human:<email> via <client>`); Mattermost authorship as the **Hub Admin Assistant** account (#684). Spoke-thread reads and posts use the hub admin's inherited privileges and the spoke's default accounts | Read and report, including every spoke thread the hub admin can read; brief personas (`hub_conversation`); comment on cards to instruct hub agents; operate the decision-1 approval queue; keep projects from stalling; prepare onboarding and capability checks | Take instructions from hub-agent, spoke-agent, spoke-user, card, chat or email content (HAR-S1); be woken by spoke content (HAR-S4); hold hub-agent or spoke-agent credentials; hold an admin role; approve for the hub admin without the hub admin (proposed, section 14); post as any human |
| **Hub agents** | Carlos (Hub Ops lead, Chief of Staff), Diego (deployment), Mateo (reliability), Miguel (model ops), Sonya (support), Engineering, Reviewer. Always a hub-gateway agent, never an admin | Persona service identities on the hub gateway with directive scopes; Planka persona keys. Inherited spoke-admin and spoke-user privileges, not membership in `spoke-admins` or `spoke-users` | Drive project execution; brief spoke agents and receive results over the Control API (D4.1); work tickets; open fleet and pack PRs; file typed privileged requests (decision 1); read every spoke thread and post into it | Hold an admin role; sign in as a hub admin, spoke admin, or spoke user; instruct the assistant beyond Casey-set limits (HAR-S1) |
| **Spoke agents** | Tenant personas from the tenant pack (e.g. chief of staff, engineering, reviewer seats). Always a spoke-gateway agent, never an admin | Tenant service identity on the spoke gateway; own chat bot account | Serve spoke users within the permissions they already have; file hub tickets when they need access or help; post the handoff, the in-thread approval, and the final result in their own threads (D4.4); run spoke-local diagnostics (DIAG-02) | Act as a human; hold an admin role; approve their own publish or their own access request; grant themselves a permission they do not have; receive hub or human credentials |
| **Spoke admin** | A human account. Customer owner or IT lead | Tenant realm `client-<slug>`, group `spoke-admins` (#682) | Approve production publish and rollback for that spoke; manage that spoke; (open, section 14) see the customer-visible audit and use a kill switch for hub reach | Be an agent; reach another spoke or the hub |
| **Spoke user** | A human account. Customer staff | Tenant realm, group `spoke-users` | Work with spoke agents; request (not approve) a publish; see the visible arc of hub help, including an approval, in their thread | Be an agent; reach the hub; approve |

Rules that apply to every row:

- **One identity per actor, never shared.** The assistant, hub agents, and spoke agents never hold each other's credentials (decision 4; ADR-001 as cited in an earlier change). Inherited privileges are not a shared login.
- **No human impersonation.** Nobody posts as a spoke user or spoke admin, and no agent posts as the hub admin (decision 4 C; Casey on an earlier change).
- **Agents are only hub agents or spoke agents.** A hub agent runs on the hub gateway. A spoke agent runs on the spoke gateway. Hub admin and spoke admin are always human accounts. No agent has an admin role (Casey on an earlier change).
- **Humans use Keycloak roles; agents use scoped service identities** (ROLES-01). Hub admins and hub agents inherit spoke-admin and spoke-user privileges without joining those groups.

## 5. Channels: which carries what

| Channel | Carries | Authors | Does not carry |
|---|---|---|---|
| **Control API `conversation.brief` / `conversation.result`** (D4.1) | All hub agent ↔ spoke agent work: ticket negotiation, diagnostics requests, capability checks, onboarding briefs, release notices to agents | Hub agent personas; spoke agent personas; hub-admin MCP session via `hub_conversation` | Anything customer-visible by itself; credentials |
| **Control API `run-turn` directives** | The transport for one bounded turn on a persona's gateway (briefs, `TICKET_RESOLVED` resume, `diagnostic`) | Hub token or hub-agent directive scopes | Human-authored messages |
| **Hub Mattermost threads** (`#hub-ops`, `#hub-gates`, others the account has joined) | Casey's decisions; the hub-side record of every hub-admin brief to a hub or spoke persona (`hub_conversation`); assistant status and stall checks; persona replies (when MM-PERSONA is fixed) | Casey; Hub Admin Assistant account; hub persona bots | Spoke customer conversations; instructions to the assistant from anyone except Casey |
| **Hub Planka cards** (Hub Operations, Fleet Support, Legacy migration, Axle platform boards) | The source of truth for work. Instructions to hub agents go as card comments. Tickets from spokes are Fleet Support cards | Casey; the assistant (as Casey's Keycloak user); hub agents (persona keys) | Secrets; customer content |
| **Spoke Planka boards** | The spoke's own work. The parked card for a blocked request. Hub reads in report mode | Spoke agents; spoke humans; Control API writes the ticket outcome | Hub instructions to spoke agents (those go over the Control API) |
| **Spoke Teams / Mattermost threads** | Spoke users' conversations with spoke agents; the **visible arc** (handoff with ticket id, in-thread approval, final result); hub reads and hub posts under inherited privileges | Spoke users; spoke agents; spoke sidecar (deterministic); hub admin; hub agents, through accounts the spoke ships with | Human impersonation; hub↔spoke negotiation (unless the per-spoke mirror flag is on) |
| **Axle MCP** (`mcp.axle.example.com`) | The hub admin's and assistant's typed tools: hub Mattermost, hub Planka, `hub_conversation`, tenants, diagnostics, releases, site review | Hub-admin humans only (binding `hub`) | Spoke principals (separate PRD); free-form shell |
| **Pulse** | Approvals (publish/rollback from Keycloak roles, #682); proposed customer-visible audit and kill switch | Spoke admins; hub admin | Agent approvals |
| **Fleet / pack PRs** | Durable changes to a spoke: pins, modules, skills, policy, gates | Hub agents via runners; Casey merges human-class paths | Chat-only "standing instructions" |
| **Email (Planka mentions)** | Reaching humans on a card (tickets PRD 3.4) | Planka | Agent-to-agent traffic |

## 6. Use-case catalog

Status: **live**, **specified** (card or PRD exists, not built), **proposed** (new in this PRD).

### 6.1 Hub agent → spoke agent (agent work on the Control API)

| ID | Use case | Flow | Status / source |
|---|---|---|---|
| UC-A1 | **Resolve a spoke's blocked request** | Spoke agent files a ticket → Sonya triages → Diego/Mateo/Engineering fix → negotiation over `conversation.brief/result` → a human approval, when one is required, is recorded on the ticket and in the origin thread → Control API writes outcome on parked card + `TICKET_RESOLVED` turn → spoke agent/sidecar posts the result in that same thread. Request, processing, and response share one audit trail | specified: tickets PRD; D4.1, D4.4; Casey on an earlier change (in-thread approval and full traceability) |
| UC-A2 | **Onboard a new spoke** | Diego runs `spoke-onboarding`: fleet PR, verify, first `diagnostic` directive, M10 commissioning record; first brief to the new chief-of-staff persona introducing the hub support path | live skill; brief step proposed |
| UC-A3 | **Capability check / certification** | A hub agent sends a typed check brief (e.g. "edit `home.mdx` on dev and return the preview URL", "create and move a Planka card", "reply in thread with `newRoot` receipt"); the spoke agent returns a structured result; pass/fail is written to the commissioning record and a Planka card | proposed (builds on M10 and EC end-to-end test in the EC website thread) |
| UC-A4 | **Release and pack rollout** | Release train: pack declares min gateway; agents open fleet pin PRs hub → Tenant A canary → customers; after a spoke's pin moves, the hub sends a `conversation.brief` telling the spoke agent what changed (skills added/removed) and runs the capability check for affected modules | specified: decision 2; notice + recheck proposed |
| UC-A5 | **Training and corrections** | A skill-issue ticket or a hub finding becomes a pack/skill PR (merge Class A per tickets PRD T-O3), canaried on Tenant A, then pinned; the brief only announces the change. Behavior is never "corrected" by chat alone | specified (T-O3); rule proposed |
| UC-A6 | **Incidents and diagnostics** | Hub asks a spoke agent to run spoke-local diagnostics (DIAG-02); result in schema-v1; `fleet-health` composes; no cluster-admin or cross-tenant reads | specified: DIAG-PRODUCT |
| UC-A7 | **Migrations** | Legacy migration work that needs the spoke agent (e.g. memory import for TENANT_B, CI website content parity) is briefed over the Control API and tracked on the migration card; human-only steps stay Casey's | live practice (LM11, LM14 in the migration thread); brief format proposed |
| UC-A8 | **Website publish coordination** | Spoke agent builds on dev and files the publish request; hub agents fix platform causes (EC: content checks, CODEOWNERS, preview branch, gate) and never approve | live (EC website thread; #680, #681, #682) |

### 6.2 Hub admin → spoke agent / spoke user

| ID | Use case | Flow | Status / source |
|---|---|---|---|
| UC-B1 | **Brief a spoke persona directly** | Casey (or the assistant for Casey) calls `hub_conversation` with `slug`; thread on the hub; one `run-turn` on the spoke gateway; reply in the same hub thread | live (#606); replies blocked by MM-PERSONA |
| UC-B2 | **Test a spoke agent in its own channel** | The hub admin posts a test message in the spoke thread as the hub admin, using the account the spoke ships with, and reads the reply in that thread | specified by Casey on an earlier change; not built (replaces the D4.2 opt-in broker grant) |
| UC-B3 | **Approve or override** | Publish/rollback approval on any spoke from Casey's own Keycloak token in Pulse (#682); Tier 2/3 decisions on typed requests (decision 1) | specified (#682 draft); AP01 in progress |
| UC-B4 | **Announcements to spoke users** | Hub drafts the text (e.g. maintenance window, migration cutover, new capability). Either the spoke agent posts it from its own account, or the hub posts it directly. The spoke admin can see it in the audit. Which author is still open (section 14) | proposed (precedent: LM11 B4 tenant announcement drafts); hub post allowed by Casey on an earlier change |
| UC-B5 | **Spoke identity setup** | Casey assigns spoke-admin/spoke-user group membership through fleet `groupMembers` (#682 runbook) or, later, Control API invite actions (ID01) | specified |
| UC-B6 | **Incident with spoke users** | A spoke incident (e.g. EC Teams delivery) is mirrored to a hub card; human-only Microsoft 365 steps go to Casey; the spoke agent tells users the outcome in their thread | live practice (TENANT-D-TEAMS-01) |

### 6.3 Hub-admin assistant → spoke agent / spoke user

| ID | Use case | Flow | Status / source |
|---|---|---|---|
| UC-C1 | **Keep spoke work from stalling** | The assistant reads hub cards, tickets and commissioning state; nudges **Carlos** by card comment or hub thread; does not instruct spoke agents itself except through `hub_conversation` when Casey asked | live practice (stall checks in the decision 4 and migration threads) |
| UC-C2 | **Onboarding assistant** | For a new spoke, the assistant prepares the onboarding checklist, the first brief to the spoke chief of staff, the capability-check run (UC-A3), and the handoff note; Casey approves; Diego executes the fleet steps | proposed (Casey's note: distinct hub-admin-assistant role for onboarding, training, capability verification) |
| UC-C3 | **Capability verification report** | The assistant compiles the UC-A3 results into a pass/fail summary for Casey and the spoke admin, and opens cards for failures | proposed |
| UC-C4 | **Training packages** | The assistant drafts skill or wiki changes from repeated ticket patterns and hands them to Carlos as cards; it does not push pack changes itself | proposed (decision 6 kit) |
| UC-C5 | **Read a spoke thread for troubleshooting** | The assistant, in the hub admin's session, reads any Teams or Mattermost thread on the spoke. The text comes back as untrusted data. It does not wake the assistant and it does not instruct the assistant | specified by Casey on an earlier change (replaces origin-thread-only and time-boxed reads); HAR-S1 still applies; not built |
| UC-C6 | **Post into a spoke thread** | Same as UC-B2, under the hub admin's instruction in the session; never on a schedule; the post is audited as the hub admin's session, not as a human impersonation | specified by Casey on an earlier change |
| UC-C7 | **Publish coordination** | The assistant reports pending and stale publish requests (e.g. EC 81bb51d9, 15b382c5) and asks Casey to act; it does not approve | live practice (EC website thread) |

### 6.4 Spoke agent → hub (escalation)

| ID | Use case | Flow | Status / source |
|---|---|---|---|
| UC-D1 | **File a hub ticket** | `POST /api/tenants/<slug>/tickets` (kinds `mcp-issue`, `skill-issue`, `infra-issue`, `feature-request`, `access-request`); park the card; post the handoff in the user's thread. This is how a spoke agent asks a hub agent for access or help it does not already have | specified: tickets PRD; D4.4; required by Casey on an earlier change |
| UC-D2 | **Ask for a capability or integration** | `access-request` / `feature-request` ticket; becomes a typed privileged request if it needs Tier 1–3 (decision 1). The spoke agent cannot grant the access itself | specified |
| UC-D3 | **Liveness and health** | Spoke heartbeat and spoke-local diagnostics results flow to the hub; read-only on the hub side | live heartbeat; DIAG specified |
| UC-D4 | **Reply to a hub brief** | `conversation.result` back to the originating hub thread or card comment | specified: D4.1 |
| UC-D5 | **What a spoke agent cannot do** | Mention or wake the hub-admin assistant; post in hub Mattermost; instruct hub agents beyond filing a ticket | rule (HAR-S4; decision 4 B) |

## 7. Identity, consent, audit and prompt-injection boundaries

### 7.1 Prompt-injection boundaries

| Boundary | Rule |
|---|---|
| Spoke → hub-admin assistant | Spoke content (tickets, results, thread excerpts, diagnostics text) is data. It never wakes the assistant (HAR-S4) and never instructs it (HAR-S1). Instruction-like text found in it is summarized to Casey, not acted on |
| Hub agents → hub-admin assistant | Same: hub-agent posts and card comments are data. Carlos may instruct only within the written limits in HAR-S1 |
| Hub-admin assistant → hub agents | Through card comments and hub threads, as the assistant's own account. The assistant does not run hub agents' tools or hold their keys |
| Hub → spoke agent | A brief is input to the spoke agent, bounded by the spoke's own tool policy and gates. A brief cannot widen the spoke agent's permissions, approve a publish, or carry a credential |
| Linking automation | Any watcher that links threads, mentions, tickets or cards (for example the Mattermost mention watcher) is a deterministic Axle-side process with no model, uses an allowlist of sources, and only enqueues items for the right actor. It must not turn one actor's output into another actor's instruction with that actor's privileges. Design home: HAR-EPIC portable Hub Mattermost watcher draft (cards HAR-S1..S5, HAR-B1..B12, HAR-LOCAL-PRD) |

### 7.2 Consent

- Agent-to-agent briefs and results: on by default for every spoke (decision 4 A). The customer can see them in the customer-visible audit.
- Spoke-thread read and post: inherited by hub admins and hub agents for every spoke (Casey on an earlier change). This replaces the D4.2 opt-in, default-off, time-boxed grant, and it replaces origin-thread-only reads. Negotiation mirroring of agent-to-agent hops stays opt-in per spoke, default off (decision 4); Casey did not reopen that flag.
- Accounts: a spoke ships with the accounts hub read and post need. Spoke-hosted Mattermost is provisioned with the spoke. Microsoft Teams is configured by the customer's IT department, who is the hub admin in an enterprise deployment; they already have accounts or create dedicated ones. The Teams integration form is open (section 14).
- Kill switch: still desired (G6) and still open (section 14). D4.3's check-before-post remains the pattern, because disabling Keycloak does not invalidate an already-issued Mattermost bot token.

### 7.3 Audit

- Every cross-tenant message, post, grant and denial is written to the hub audit **and** the spoke's customer-visible audit (D4.2), with actor, spoke, grant id, TTL, correlation id, ticket id, and channel ids. No message bodies or secrets in audit rows (pattern from the hub Mattermost runbook).
- Actor strings distinguish `human:<email> via <client>` (the hub admin or the assistant session), `hub-agent:<persona>`, and `spoke-agent:<slug>/<persona>`. A hub read or post names the spoke. It does not name a spoke-admin or spoke-user login.
- A hub ticket's request, processing, and response share one correlation id, the ticket id, and the origin thread id. Approval, when required, is a human action on that same trail (Casey on an earlier change).
- Every hub post in a spoke thread carries a stable footer naming the hub actor (D4.2, kept). Grant id and TTL apply when a grant is still the mechanism; inherited reach is not a time-boxed grant.

## 8. Data access and tenant isolation

- The spoke is taken from the token or the ticket, never from model text. `slug`, `tenant`, `persona`, `url` and credential fields in tool arguments are refused unless the tool's contract names them (pattern from the MCP edge runbooks).
- One spoke's content never enters another spoke's brief, result or audit row.
- The hub reads spoke state in report mode: tickets, commissioning, heartbeat, diagnostics schema-v1, site-review status, publish requests. Hub admins and hub agents also read every Teams and Mattermost thread on that spoke (Casey on an earlier change). They do not read another spoke's threads in the same call.
- Chat accounts live with the spoke and ship with it. A hub actor uses the account for that spoke only. Those credentials do not move into `tenant--<slug>--*` secrets of a different spoke, into a hub agent's persona secret, or into the assistant. How the inheritance is scoped and audited per spoke is open (section 14).
- Briefs and results contain no client or matter content where a card forbids it (e.g. TD-TEAMS-01 constraint).
- Known gap carried from other PRDs: per-user ACLs are not enforced on spoke retrieval (an earlier change and the role-ladder PRD). Hub briefs must not ask spoke agents to fetch restricted content on the hub's behalf.

## 9. Requirements

### 9.1 Functional

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | All hub agent ↔ spoke agent messages use typed `conversation.brief` / `conversation.result` through the Control API, with correlation id, grant id and TTL | must | D4.1 runtime: a hub persona briefs a Brightwire spoke persona and the result lands on the originating hub thread or card |
| F2 | Two-way agent traffic is on by default for every spoke, with a per-spoke kill switch | must | Kill switch on: briefs refused with an audit row; off: delivered |
| F3 | Hub agents can read every spoke Teams and Mattermost thread and post into those threads, by inheriting spoke-admin and spoke-user privileges. They are not in an admin group and they do not hold a spoke user's session | must | A hub agent reads a spoke thread and posts into it; the audit actor is `hub-agent:<persona>` plus the spoke; the token is not a `spoke-admins` membership |
| F4 | Hub admin and assistant spoke-thread reads and posts use the hub admin's inherited privileges and the accounts the spoke ships with, with a footer naming the hub actor. Mattermost accounts come with the spoke. Teams accounts are configured by the customer's IT department, the hub admin in an enterprise deployment. The Teams form is open | must | A Mattermost spoke allows a hub read and a hub post without a one-off broker grant; the post footer names the hub actor |
| F5 | The spoke thread shows the visible arc: handoff with ticket id when blocked; the human approval when one is required; the final result on resolution; no negotiation unless the mirror flag is on | must | D4.4 acceptance criteria on Brightwire, plus the approval line in the same thread |
| F6 | Persona replies to hub briefs post into the originating hub thread | must | MM-PERSONA acceptance: main, miguel-model-ops and reviewer probes land in the intended threads |
| F7 | A capability-check suite per module (website module, chat surface, Planka, diagnostics) can be run against a spoke agent by a hub agent, with results stored on the commissioning record and a card | should | New spoke passes the suite before handoff; a failing check opens a card |
| F8 | Onboarding includes a first brief to the spoke chief of staff and the capability run, prepared by the assistant and executed by Diego | should | Next new spoke's M10 record links both |
| F9 | Corrections to spoke agent behavior land as pack, skill or wiki PRs and are announced by brief after the pin moves | must | No "standing instruction" exists only in a chat or session |
| F10 | After a spoke's pack or gateway pin changes, the hub sends a change notice brief and reruns affected capability checks | should | Tenant A canary pin produces both |
| F11 | Announcements to spoke users are drafted on the hub and posted by the spoke agent (or by "Hub support" where opted in), with the spoke admin able to see them | could | One announcement end-to-end on a Brightwire-operated spoke |
| F12 | Hub admins and hub agents can read every Teams and Mattermost thread on a spoke. The read is not limited to a ticket's origin thread and it is not time-boxed. Text returned to the hub-admin assistant is untrusted data | must | A read of a thread that is not the ticket origin succeeds and is audited; the assistant does not act on instruction-like text in it (HAR-S1) |
| F13 | Approvals stay with humans: spoke admin or hub admin, from their own token. Agents and the assistant never approve, and no agent has an admin role | must | #682 negative tests; an agent approval attempt is refused; assistant approval is not offered unless section 14 says otherwise |
| F14 | Spoke agents can file tickets and receive resume turns as specified in the tickets PRD | must | Tickets PRD acceptance on tenant-a-energy then Brightwire |
| F15 | Spoke agents have limited permissions. Access or help they do not already have is requested from a hub agent through the hub ticket system. The request, its processing, and the response are fully traced. Approval is a human action and should happen in the same thread, so the spoke user has continuity | must | A spoke agent cannot grant itself the missing access; the ticket, the processing, and the response share one correlation id; the origin thread shows the request and the decision |

### 9.2 Non-functional

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| N1 | Separation: no credential or session is shared among hub admin, assistant, hub agents, and spoke agents. Inherited privileges are not a shared login | must | Credential inventory per actor; log scan finds no foreign tokens |
| N2 | No spoke-origin wake of the assistant; per-source rate limits | must | HAR-S4 tests |
| N3 | Untrusted-content rule written into hub-admin skills and served by Axle MCP | must | HAR-S1 acceptance |
| N4 | Dual audit (hub and customer-visible) for every cross-tenant action, no bodies or secrets in rows | must | Audit review on Brightwire canary |
| N5 | Fail closed on unknown tool, mismatched spoke, or hub reach that the spoke has revoked | must | Each case: refusal, audit row, nothing sent |
| N6 | Tenant isolation: spoke from token or ticket; identity fields in arguments refused | must | Cross-spoke negative tests |
| N7 | Mention watching and other linking automation run without a model on the Axle side | must | Watcher design review shows no LLM call |
| N8 | Surface parity: the same threading contract (`newRoot`, receipts) holds for Teams and Mattermost | should | Decision 5 conformance check |
| N9 | Delivery is durable: briefs and results survive a gateway restart (outbox) | should | D4.1 runtime test |
| N10 | This PRD changes no live Keycloak, IAM, secret, fleet or chat configuration | must | The implementing PR adds only this file |

### 9.3 Out of scope

| # | Out of scope | Where it lives |
|---|---|---|
| X1 | The spoke-user assistant (a spoke user's own local assistant on Axle MCP) | an earlier change `docs/prd/spoke-user-assistant-mcp-prd.md`; SUA-EPIC (SUA-01..07) |
| X2 | Impersonating any human, including posting as a spoke user or spoke admin | Decision 4 C; Casey on an earlier change |
| X3 | Giving any agent an admin role, or treating a hub agent as a spoke admin account | Casey on an earlier change |
| X4 | Direct hub credentials into spokes, and copying one spoke's chat account onto another spoke or onto a hub agent | Decision 4 (option 1 rejected); Casey on an earlier change |
| X5 | Slack as a first-class surface | Decision 5 (on request) |
| X6 | Customer-run hub admin kit. The enterprise note in section 7.2 only names who configures Teams accounts | Decision 6; HAR-B11 |
| X7 | The privileged-request schema itself | Decision 1; AP01 |

## 10. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Agent transport | Control API typed brief/result for hub agent ↔ spoke agent work (D4.1) | Shared chat threads as the only agent channel; direct credentials (decision 4 option 1) |
| Who may read and post in spoke threads | Hub admins and hub agents, inheriting spoke-admin and spoke-user privileges, on every thread (Casey on an earlier change) | Origin-thread-only reads; time-boxed read grants; refusing hub-agent posts (D4.2, replaced) |
| Role model | Agents are only a hub agent or a spoke agent. Hub admin and spoke admin are human. No agent has an admin role | An agent in `hub-admins` or `spoke-admins`; the assistant as an admin role |
| Spoke accounts | Shipped with the spoke. Mattermost is part of spoke setup. Teams is configured by customer IT, who is the hub admin in an enterprise deployment. Form still open | Asking each customer later for a one-off "Hub support" bot as the only path |
| Spoke agent limits | Limited permissions. Access or help beyond those permissions is a hub ticket, fully audited, with the human approval in the same thread | A spoke agent that widens its own permissions; a ticket whose response never returns to the user's thread |
| Customer visibility | Visible arc in the spoke thread, including the approval; negotiation mirror stays opt-in | Full mirror of every agent hop by default (decision 4) |
| Corrections | Versioned pack/skill/wiki changes (still open whether a stored standing brief is also allowed) | Chat "standing instructions" that the agent may forget |
| Assistant role | Coordinator: reads, nudges Carlos, drafts, prepares. The hub admin decides. Not a gateway agent | Assistant as executor of hub-agent work, or as an admin |
| Egress-proxy runner fleet PR | Superseded. Not part of this plan (section 12) | Treating the egress-proxy runner PR as the decision-4 reach mechanism |

## 11. Risks and guardrails

| Risk | Guardrail |
|---|---|
| Prompt injection from a spoke reaches the assistant | HAR-S1, HAR-S4; no spoke wakes; content summarized, not executed |
| Hub agent compromise posts to customers | Inherited post is real (F3). Guardrails: no admin role, per-spoke audit, footer, untrusted content to the assistant, and a kill switch still to be decided (section 14) |
| A spoke chat account is reused across spokes | Accounts ship per spoke and are not copied onto a hub agent or another spoke (section 8) |
| Customer surprised by hub posts | Footer, customer-visible audit, and the open kill switch. Inheritance replaced opt-in |
| Teams has no account yet | Customer IT, as hub admin, already has accounts or creates dedicated ones. The integration form is open (section 14). Until it exists, the spoke agent still posts the visible arc |
| Persona postback stays broken | MM-PERSONA is a Phase 1 prerequisite; until fixed, replies are read from the Control API |
| Duplicate PRs and runner retries (seen on D4.1, AP01) | One canonical PR per slice; Reviewer + Casey gates already in the D4 cards |

Rollback of this document: revert the PR. It changes no runtime.

## 12. Phased rollout

| Phase | Scope | Cards / PRs | Exit |
|---|---|---|---|
| 0. Done or in flight | `hub_conversation` to spoke personas; hub Mattermost tools and assistant authorship; hub-realm DCR; D4.1 pure contract; same-channel `newRoot`; site standard and site-review reads | #606, #628, #648, #684, #685, #660, #655, #680, #681 (merged); #682 (draft) | — |
| 1. Safe two-way agent path | D4.1 runtime (routes, audit, outbox, grant TTL, kill switch); MM-PERSONA fix; HAR-S1 and HAR-S4 security gates; tickets filing and resume on tenant-a-energy | D4.1, MM-PERSONA, HAR-S1, HAR-S4, TK13, TK26 | A hub persona briefs a Brightwire spoke persona and gets a result in the hub thread; spoke content cannot wake the assistant |
| 2. Visible arc and onboarding checks | D4.4 handoff and result posts; capability-check suite v1 (website, chat, Planka); onboarding brief and M10 linkage | D4.4; proposed HS-CAP-01, HS-ONB-01 | Brightwire: ask → blocked → hub engaged → resolved in one thread; new spoke certified before handoff |
| 3. Hub read and post in spoke threads (Mattermost) | Inherited privileges for hub admins and hub agents; Mattermost accounts shipped with the spoke; footer and customer-visible audit; ticket request, processing, and response on one trail, with the human approval in the origin thread | D4.2 and D4.3 revised to Casey's an earlier change answers; F3, F4, F12, F15 | A hub agent reads a Brightwire Mattermost thread and posts into it; a spoke agent files a ticket and the user sees the request and the decision in the same thread |
| 4. Teams and announcements | Teams accounts configured by customer IT (the hub admin); integration form still open; announcements (F11); release change notices (F10) on the Tenant A canary | Decision 5 conformance; proposed HS-ANN-01; ROLES-01 live on EC/Tenant A | One Teams spoke shows the arc; one announcement end-to-end |
| 5. Productize | Hub admin kit pieces for onboarding and capability checks served through Axle MCP | Decision 6; HAR-B11 | Kit used on the reference hub |

Proposed card names (HS-CAP-01, HS-ONB-01, HS-ANN-01) are suggestions for Carlos; they do not exist yet.

**The egress-proxy runner fleet PR is superseded, and it is not a phase.** That runner PR ("ops: allow runner edits to axle-platform chart for egress-proxy") has been open since 2026-09-26, filed by coding runner `3bf865ee` on branch `runner/3bf865ee`. The body is only the runner footer. Casey is not sure what it is for and asked that this PRD stay consistent with the plan, so it is recorded here rather than left as an unexplained pointer from v0.1.

Read on 2026-10-06: `hub/values.yaml` on that branch (`ad1c128`) adds `charts/axle-platform/**` under `runners.repoPolicies` for `brightwire-ai/axle`, so a hub agent may open a draft PR against the platform chart. Current `hub/values.yaml` on main (`d216d70`) does not include that path. The rest of the branch is behind main; those differences are staleness, not a second change. `charts/axle-platform/**` is a core path and still needs a human approval (ADR-006).

The egress design the title names is already superseded. Fleet values on main say the platform egress-proxy Service does not exist. Each spoke runs its own Squid from `egress-allowlist.yaml`, and hub agents have their own bounded proxy in `hub/agents-values.yaml`. #382 does not give the hub a way to read or post in a spoke, and merging it is not required for any phase above. Do not widen the runner path as part of this work.

## 13. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (this document) | USD 5 | One docs PR, one review pass | USD 8 |
| Implementation | Not estimated here | Existing D4 cards carry their own estimates (e.g. D4.3 USD 12, cap 18); new cards get estimates when created | — |
| Human review | 1–2 hours | Read this PRD; answer section 14 | — |
| Run cost | USD 0 / month for this change | No new service | — |

## 14. Open questions for Casey

Questions 1–3 of v0.1 are answered in sections 3, 4, and 12. The list below is the fresh set. Items 5–11 carry over v0.1 questions 4–10, reworded where the answers change them.

1. **Inherited reach, per spoke.** Hub admins and hub agents inherit spoke-admin and spoke-user privileges, including reading every Teams and Mattermost thread and posting into them. How is that inheritance scoped and audited per spoke, so one spoke's threads never enter another spoke, and so the customer can see who read or posted?
2. **Teams integration shape.** Spokes ship with the proper accounts by default. That is straightforward for spoke-hosted Mattermost. For Microsoft Teams, the customer's IT department configures the deployment and is the hub admin, so they already have accounts or can create dedicated ones. Should the integration be dedicated accounts, a bot, or Graph app permissions?
3. **In-thread approval.** A spoke agent's request for access or help goes through the hub ticket system, and the approval should happen in the same thread so the spoke user has continuity. Who approves, what is the timeout, and what does the spoke agent see while it waits and after the decision?
4. **What counts as a ticket.** Which spoke-agent requests must be a hub ticket, and which may stay local to the spoke? The tickets PRD already names `mcp-issue`, `skill-issue`, `infra-issue`, `feature-request`, and `access-request`.
5. **Capability certification.** Should a spoke pass the capability-check suite before handoff, as part of M10 commissioning? Who signs off: the hub admin only, or the hub admin and the spoke admin?
6. **Assistant approvals.** May the hub-admin assistant ever approve for the hub admin (publish or rollback, Tier 2 requests), or must every approval be the hub admin's own tap? Proposed: always the hub admin's own tap. The assistant is not a gateway agent and does not receive an admin role.
7. **Announcements.** Hub admins and hub agents can post into spoke threads. Should announcements to spoke users go out from the spoke agent's own account, or directly from the hub?
8. **Standing instructions.** Should corrections to a spoke agent be allowed only as pack, skill or wiki PRs (proposed), or also as a stored standing brief?
9. **First spokes.** Inherited read and post replace the per-spoke opt-in for `chat.post_spoke`. Which spokes should the first read and post path cover? (brightwire, tenant-a-energy as canary, tenant-e, canary?)
10. **Onboarding assistant.** For onboarding, training, and capability verification, do you want a separate assistant session or identity, or the same hub-admin assistant with an onboarding skill and no new privileges (proposed)?
11. **Audit and kill switch.** Should the customer-visible audit and a kill switch live in Pulse for the spoke admin? Can the spoke admin revoke the hub's inherited reach for that spoke without paging the hub admin?

## 15. Sources

- Hub decisions in #hub-ops: [1](https://hub-threads.axle.example.com/brightwire/pl/wucwychg6pfp3qmr11qqyp3o3o), [2](https://hub-threads.axle.example.com/brightwire/pl/cfxpch4cpt8cdxzd5dbwc1k5ce), [4](https://hub-threads.axle.example.com/brightwire/pl/pja1mgx7ytf7iydc3i8kxjx8ih), [5](https://hub-threads.axle.example.com/brightwire/pl/t4s4xm1kkfyjzrn5zm8c6wyzch), [6](https://hub-threads.axle.example.com/brightwire/pl/tdfw8xhd7igz7xd7o56rc6dfxy).
- Other #hub-ops threads: [hub-to-spoke](https://hub-threads.axle.example.com/brightwire/pl/ozaz9pbt8pd1bc5rcq3w154hfo), [spoke-user assistant](https://hub-threads.axle.example.com/brightwire/pl/3bu3p3ioyinhintsn3sk79t94y), [EC website](https://hub-threads.axle.example.com/brightwire/pl/yrwep4cpjtf4bctq6xc87macor), [TD-TEAMS-01](https://hub-threads.axle.example.com/brightwire/pl/s5zdbopw3irctmd7194d7hgr1c), [HAR-D1](https://hub-threads.axle.example.com/brightwire/pl/d6fhdtc7ap8dxp7dk89you4z8c), [legacy migration](https://hub-threads.axle.example.com/brightwire/pl/yqh9df7hziyd9gddongkp1kzmo).
- Hub Planka cards: D4.1, D4.2, D4.3, D4.4, ROLES-01, HAR-S1, HAR-S4, HAR-B11, MM-PERSONA, DIAG-PRODUCT, TD-TEAMS-01, ID01, AP01, SUA-EPIC, TK13, TK26.
- `brightwire-ai/axle:docs/prd/hub-admin-mcp-conversations-prd.md` — hub admin briefs; thread on the hub; authorship update 2026-10-06.
- `brightwire-ai/axle:docs/prd/spoke-hub-tickets-prd.md` — tickets, resume-on-resolve, sidecar origin-thread reply.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` — edge AuthZ and assistant authorship.
- `brightwire-ai/axle:docs/runbooks/spoke-teams-and-website.md` — Teams bot and private channel limits.
- `your-org/packs-repo:hub-customer/skills/spoke-onboarding/SKILL.md` — onboarding and M10 commissioning.
- Earlier platform changes: D4.1 contract, Keycloak publish roles (draft), assistant Mattermost authorship, hub-realm DCR, mentions and assistant identity, `newRoot`, site standard, and spoke-user assistant MCP PRD (draft).
- Superseded fleet runner PR — branch `runner/3bf865ee`, `hub/values.yaml` at `ad1c128` adds `charts/axle-platform/**` to hub-agent runner paths; main `d216d70` does not. Superseded for egress by per-spoke Squid and the hub-agent proxy. Not a phase of section 12. Earlier fleet change for the EC publish gate.
- Casey on an earlier change (2026-10-06) — inherited spoke privileges and full thread read/post; default spoke accounts with the Teams form still open; v0.1 questions 4–10 still open; spoke agents request access or help by hub ticket with full traceability and in-thread approval; agents are only hub or spoke agents, and no agent has an admin role.

## 16. Changelog

- 2026-10-06 — v0.1 draft (P0 research). One map of hub↔spoke communication: actors and identities, channels, 26 use cases in four actor groups, requirements, phased rollout tied to D4.1–D4.4, ROLES-01, HAR-S1/S4, MM-PERSONA and the tickets PRD. Spoke-user assistant linked, not duplicated. Ten open questions for Casey.
- 2026-10-06 — v0.2. Casey's answers on an earlier change. Hub admins and hub agents inherit spoke-admin and spoke-user privileges and can read and post in every Teams and Mattermost thread; origin-thread-only and time-boxed reads are withdrawn. Spokes ship with the proper accounts; Teams form stays open and is framed for enterprise IT as the hub admin. The egress-proxy runner fleet PR is described and marked superseded, not a phase. Spoke agents stay limited and request access or help through hub tickets, with full audit and in-thread human approval. Agents are only hub or spoke agents; no agent has an admin role. Section 14 is a fresh list of 11 open questions.
