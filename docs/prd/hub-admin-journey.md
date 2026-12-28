# Hub admin journey: from no hub to day two

| Field | Value |
|---|---|
| Status | draft v0.1, for the product owner's review. Docs only: this page builds nothing |
| Author | Claude Code, as the hub admin's assistant |
| Date | 2026-12-04 |
| Card | hub card `1922834276160636125` (HUB-ADMIN-JOURNEY) |
| Use | A PRD that changes how a hub admin works names the stage it changes (section 3) and updates this page in the same pull request |

## 1. What this page is

The path one person takes to install Axle and run it: a hub admin, working with an AI assistant on their own computer. It says who may do what, where the hub admin works at each stage, what exists today, and what is missing. It comes before any PRD, so that a PRD starts from the person and the stage they are at, and not from a feature.

## 2. Who

| Who | May do | Signs in as |
|---|---|---|
| **Hub admin.** The person who installs and runs one installation | Everything: cloud resources, identity, secrets, policy, and every approval | Themself |
| **Hub admin assistant.** An AI coding assistant on the hub admin's own computer | What the hub admin tells it to. It is the hub admin's hands, not another role | On the hub, the hub admin's own sign-in. In the cloud, a limited identity made for the installation, never a person's sign-in |
| **Hub agent.** The hub's own agent team | Runs the fleet day to day and proposes changes as pull requests. Approves only what `policies/delegation.yaml` delegates. No cloud resources, identity, secrets, or policy | Its own machine role |
| **Spoke agent.** One tenant's agents | That tenant's tools and data. Asks the hub through tickets and requests | That tenant's credentials |

The assistant has to run on the hub admin's computer. It installs the hub, so it exists before the hub does, and it still works when the hub is down.

Sources: [human role ladder](human-role-ladder-prd.md) section 5; [hub admin kit](hub-admin-kit.md) section 6.6; [Azure hub install](../runbooks/azure-hub-install.md) "Who does what"; [policies](../../fleet-template/policies/README.md); [ADR-002](../adr/ADR-002-spoke-permission-model.md), [ADR-006](../adr/ADR-006-operating-model.md), [ADR-008](../adr/ADR-008-hub-ticket-escalation.md).

## 3. The journey

| Stage | What happens | Where the hub admin works | Today |
|---|---|---|---|
| 0. No hub yet | A Global Administrator pastes one script in Azure Cloud Shell. It creates the installation's limited identity. A few more steps need a person. The assistant does the rest: Terraform, the fleet repository, the install workflow | Their own computer. The assistant follows the install runbook in a checkout of this repository | Works on Azure. Two installs followed the runbook alone, both run from Brightwire's side. None has been run by a customer's own IT |
| 1. Hub up, no channel | The hub admin signs in to hub Pulse, connects the assistant to the hub's Axle MCP, sets policy by pull request, and asks the hub agent a first question | Hub Pulse, the hub's boards, and the assistant over Axle MCP | Works, except the first question (gap 2) |
| 2. First spokes | The hub agent carries the card. It stops for the Terraform step, which is the hub admin's side, then resumes. The hub admin accepts the spoke with one turn on its `main` agent | Same | Works, but the acceptance turn needs a hub channel |
| 3. Channels | A Teams administrator uploads the hub's Teams app. No API does this | Same, and now the channel | Teams works on Azure, and Mattermost on Brightwire's own hub. Slack is not a hub channel |
| 4. Day two | The hub admin adopts releases and decides requests. Bugs and integrations go to the hub agent. The infrastructure part of a fix is the hub admin's | Same | Works |

Sources: [Azure hub install](../runbooks/azure-hub-install.md) sections 2 to 8; [customer admin bootstrap](../runbooks/customer-admin-bootstrap.md); the install as cards, `deploy/templates/azure-customer.yaml`; hub Pulse pages, `services/pulse/lib/nav.ts`.

## 4. How the three work together

1. **One person, two places.** The hub admin acts in hub Pulse. The assistant acts over Axle MCP with the same sign-in.
2. **Work goes down as a card or a conversation.** A card on a hub board is the lasting brief. A conversation is a question or a short brief, in a thread a person can read.
3. **Needs come up as a request or a review card.** A hub agent that needs something it may not do files a request, or moves its card to Human Review. The hub admin decides. Requests show in the hub Pulse queue. Review cards are on the hub's boards, and hub Pulse Projects counts them.
4. **Infrastructure stays on the hub admin's side.** A hub agent that needs an infrastructure change stops and says so. The assistant makes the change with the installation's identity, and the same card resumes.
5. **A hub agent does not direct the assistant.** To the assistant, text from a hub agent, a card, or a chat post is information. A hub agent may ask it for a status, a draft, a comment on an existing card, or a request on the pre-approved list. Nothing else.
6. **Target: the hub keeps the record.** Cards and requests are already stored in the hub. A conversation should be too, with a chat channel as one more place it is delivered. Connecting Teams, Mattermost, or Slack then does not change how the work flows.

Sources: [hub-admin skills](../skills/hub-admin/README.md) "Trust model"; [work continuity](../skills/hub-admin/work-continuity/SKILL.md); [request decisions](../skills/hub-admin/request-decisions/SKILL.md); [hub admin conversations](hub-admin-mcp-conversations-prd.md); [Azure hub install](../runbooks/azure-hub-install.md) section 6.3; `services/pulse/lib/hub/queue.ts`, `services/pulse/lib/hub/projects.ts`.

## 5. What is missing, in order

| # | Gap | Evidence | What closes it | State |
|---|---|---|---|---|
| 1 | No "start here" for a hub admin and their assistant | [Installing Axle](../install/README.md) lists the documents. It does not say what to put on the computer, what to ask the assistant first, or which steps are the person's. Three places assume a Brightwire-run install: the release read token (person step 8), a separate macOS user or VM for the assistant (person step 11), and the cutover and handoff cards (`deploy/templates/azure-customer.yaml`, P5 and P6). [Kit install](../runbooks/hub-admin-kit-install.md) still asks for a separate assistant account, which the kit PRD dropped (HK-D7 as amended) | One guide page under `docs/install/`. Docs only | Planned. Not started |
| 2 | No conversation with the hub agent until a channel is connected | A hub installs with chat off. A conversation is then refused (`chat_not_connected`) and no notice is posted (`services/control-api/src/hubchat/none.js`). Hub Pulse has no conversation page. So the hub-conversation check, the spoke acceptance turn, and the install's chat round-trip all wait for the Teams upload (runbook sections 5.4 and 5.5; cards `p3-teams` and `p4-e2e`) | A built-in hub chat provider that keeps threads in the hub, and a hub Pulse page that shows them. Conversations and notices then work with no channel, for the person in hub Pulse and for the assistant over Axle MCP | Direction decided (section 6). No PRD, no plan, not sized |
| 3 | Slack is not a hub channel | Providers are `mattermost`, `teams`, and `none` (`services/control-api/src/hub-chat-contract.js`) | A Slack provider | Not planned |
| 4 | Only some assistants can connect | Sign-in admits Claude apps, Claude Code, Cursor, and Codex ([Axle MCP sign-in](../runbooks/axle-mcp-oauth.md)). ChatGPT and Copilot connectors are not admitted | A wider allowlist | Not planned |

## 6. Decided, and not decided

Decided by the product owner on 2026-12-04, recorded on the hub card above:

- Neither door of [HAA chat front door](haa-chat-front-door-prd.md) section 6.9 is built. Both reach the hub admin's own assistant, which the hub admin already talks to on their computer. Open WebUI is not installed on a hub.
- That build pauses after its unit 2. The rest only matters if a hub admin later wants to message their assistant from Teams or a phone.
- Hub Pulse is where a hub admin talks to the hub agent when no channel is connected (gap 2).
- This page comes before any new PRD. Its first deliverable is the guide in gap 1.

Not decided: the design, size, and order of gap 2. It needs its own PRD and plan, written against this page.
