# Spoke creation runbook

This is the single authoritative runbook for creating a new Axle spoke from initial request to **"a person mentions the bot and gets a reply"** (and receives a reply to a direct message).

Companion artifacts that follow this same 6-stage gate contract:

- Operator quick-reference checklist: [Spoke onboarding checklist](spoke-onboarding-checklist.md)
- Hub agent skill: [`packs/hub/skills/spoke-onboarding/SKILL.md`](../../packs/hub/skills/spoke-onboarding/SKILL.md) (Brightwire hub) and [`packs/hub-customer/skills/spoke-onboarding/SKILL.md`](../../packs/hub-customer/skills/spoke-onboarding/SKILL.md) (customer hub)
- Gated Planka board template: [`deploy/templates/spoke-deployment.yaml`](../../deploy/templates/spoke-deployment.yaml) (packaged copy: [`services/mcp/planka/templates/spoke-deployment.yaml`](../../services/mcp/planka/templates/spoke-deployment.yaml))

> **Scope note:** This runbook defines the end-to-end procedure, day-1 configuration invariants, Planka board gates, and strict Definition of Done. Out-of-the-box chart/pack default changes and remaining Terraform/IdP automation (such as the central login realm and default platform IdP wiring) are tracked separately; until every default ships automatically, this runbook verifies every invariant explicitly before declaring a spoke ready.

---

## 1. Strict Definition of Done (blocking gate)

A new spoke is **"ready"** (and **commissioned**) **only** when every item below is recorded with verifiable evidence on the spoke's Planka `spoke-deployment` board and in the Control API M10 commissioning record, using a **dedicated non-bot test user** (a real user account in the tenant IdP and group `spoke-users` or `spoke-admins`, never a bot token or CLI bypass):

1. **Inbound channel `@mention` reply:** The dedicated non-bot test user posts a real `@mention` of the spoke bot in a bound team channel (e.g. `town-square` on Mattermost or the installed Teams channel) and the spoke bot posts a non-empty reply back in that same thread/conversation.
2. **Inbound DM reply (with DM channels included in post inventory):** The dedicated non-bot test user sends a real direct message (DM) to the spoke bot and receives a non-empty reply — never `"access not configured"` and never a pairing code. Any post inventory used to verify human traffic **must include DM channels** (`direct`) alongside team/public channels so direct messages are never missed.
3. **Completed SSO sign-in:** End-to-end sign-in through the identity provider completes into usable Chat, Pulse, and Threads/Mattermost (or Teams) sessions — landing inside the populated spoke team with standard channels and bots present (never an empty team list).
4. **Standing Planka board readback by `main`:** The spoke's `main` seat lists the standing Planka project and board via its Planka MCP tool (non-empty tool readback recorded, never prose alone).
5. **Core-seat handoff:** Agent-to-agent handoff (`sessions_send`) between the core seats (`main`, `engineering`, `reviewer`) succeeds via `POST /api/tenants/<slug>/verify-turns` (request body `{ persona, surface, onBehalfOf, expectTool: "sessions_send", message }` using `surface: "hub"` before Stage 5 inbound traffic, or `surface: "mattermost"` / `"msteams"` plus `channel` once an external channel session exists) with `GET /api/tenants/<slug>/directives/<directiveId>` `data.result` confirming matching `toolPolicySource`, non-empty `toolCalls`, `expectToolPresent: true`, `expectToolCalled: true`, `channelPostAttempted: false`, `passed: true`, and the expected string in `expectToolReply`.
6. **Primary-model answer on every core seat:** Every core seat (`main`, `engineering`, `reviewer`, plus any declared roster seat) passes a verification turn (`POST /api/tenants/<slug>/verify-turns` with `surface: "hub"` and an explicit read-only `expectTool` so backplane seats without external channel sessions run cleanly with non-empty `toolCalls`), paired with clean primary-model serving evidence from `GET /api/tenants/<slug>/model-auth`, gateway logs, or LiteLLM spend/routing logs confirming zero error-then-fallback, parameter rejection, or missing upstream provider failure (note: `verify-turn` and `run-turn` do not return served model, provider, or fallback count in `data.result`).
7. **Spoke test suite (`test-spoke.sh`) + explicit DM/group policy check:** [`tools/migrate/test-spoke.sh`](../../tools/migrate/test-spoke.sh) has run against `<slug>`, including its `mattermost route bindings` and `policy: exec denied` checks, with every PASS, FAIL, and SKIP row recorded visibly, **and** effective `dmPolicy`, `groupPolicy`, `allowFrom`, and `groupAllowFrom` values are verified and recorded explicitly from `accounts.local.json5` / live gateway config alongside the `test-spoke.sh` report (automated DM/group policy assertion inside `test-spoke.sh` is tracked with child defaults work).

### Explicitly forbidden verification shortcuts

**NEVER** declare a spoke "live", "ready", or "commissioned" based on any of the following alone:

| Forbidden shortcut | Why it is invalid | What is required instead |
|---|---|---|
| **Argo CD `Synced/Healthy` alone** | Proves pod startup and GitOps convergence only; misses routing, IdP, model errors, and chat access policy | Complete all 6 gated stages through real human-path acceptance |
| **CLI-only agent turns** (`openclaw agent ...` / direct gateway RPC alone) | Bypasses chat ingress, channel routing, bindings, outbound identity guard, and DM/group policy | Real inbound `@mention` and DM from the dedicated non-bot test user |
| **CLI `--deliver` outbound posts** | Outbound delivery only; never exercises inbound webhooks/WebSocket ingress, route bindings, or access policy | Real inbound `@mention` and DM posted by the non-bot test user |
| **Login-button-only / HTTP 200 or 302 checks** | Proves the login page rendered, not that the IdP broker, redirect URI, group mapping, or team landing works | Completed interactive SSO sign-in into working Chat, Pulse, and Threads/Teams |
| **Team-channel-only post inventories** | Misses direct messages (`direct` channels) and causes false `"no human has posted"` claims | Include DM channels alongside team/public channels in every post inventory |
| **Model prose alone or zero tool calls (`toolCalls: []`)** | Models can hallucinate counts or delegations without calling a tool ([spoke-verification](../skills/hub-agent/spoke-verification/SKILL.md)) | Real `toolCalls` and non-empty readback evidence in directive/audit results |
| **Asking a human for OpenAI/xAI subscription sign-ins to unblock onboarding** | `POST /api/tenants/<slug>/llm-key` and `litellm/default` are sufficient on day 1; subscription sign-ins are optional upgrades | Provision `tenant--<slug>--LLM_PROXY_KEY` via Control API and verify `litellm/default` |

---

## 2. Day-1 configuration invariants checklist

Every invariant below caused real launch-path failures on spokes previously reported "live". Verify every row before entering Stage 5 Acceptance:

| # | Invariant | Required state | Common failure mode to catch |
|---|---|---|---|
| 1 | **Multi-provider model chain & compatible fallback** | Every core seat (`main`, `engineering`, `reviewer`) routes through a chain that does not depend on one upstream provider, with a fallback on a **different provider** that accepts the gateway's configured request parameters. `tenant--<slug>--LLM_PROXY_KEY` is provisioned via `POST /api/tenants/<slug>/llm-key` so `main` works on `litellm/default` without subscription sign-in. | `engineering` pinned to a single-provider coding model whose provider is down and whose fallback rejects request parameters; `main` sharing the same single-provider dependency; asking a human to sign in to OpenAI/xAI subscriptions unnecessarily. |
| 2 | **`agentToAgent.allow` core trio** | `gateway.agents.agentToAgent.enabled: true`, `gateway.agents.sessionsVisibility: all`, and `gateway.agents.agentToAgent.allow` includes at least `["main", "engineering", "reviewer"]` (plus any opted-in seats). Checked by test-spoke.sh §3c. | Left at `["main"]` alone or `enabled: false`, denying handoffs between core seats. |
| 3 | **Seeded chat route binding (`default -> main`)** | `bindings.local.json5` (or operator channel bindings) explicitly binds the chat `default` account to `agentId: "main"` (`{ type: "route", agentId: "main", match: { channel: "mattermost", accountId: "default" } }`, or Teams equivalent), followed by a gateway restart directive so bindings load at runtime ([channels runbook](channels.md)). | Unbound `default` account causes `AgentSelectionRequiredError` on inbound messages and `outbound-identity-guard` blocks `main`'s outbound posts. |
| 4 | **Explicit DM & group policy** | `dmPolicy` and `groupPolicy` are explicitly configured (`open` with `allowFrom: ["*"]`, or an explicitly populated `allowFrom` / `groupAllowFrom` allowlist). A brand-new Teams spoke is generated with the open defaults when the creation path passes `--new-spokes`, or when adding that spoke to an existing fleet passes `--new-spoke <slug>`. `*` on a SingleTenant bot admits every user in that bot's Entra directory, not just one spoke's users, matching the hub policy. Re-rendering an existing spoke does not add those defaults. Tighten with `msteams.accounts.default` in overlay `accounts.local.json5` (`allowlist` plus the allowed Entra object ids). Checked by test-spoke.sh §3d. | Left at `dmPolicy: "pairing"` (no operator approval path; DMs return `"access not configured"` and a pairing code) or `groupPolicy: "allowlist"` with an empty sender list. |
| 5 | **Standing Planka project** | When Planka is enabled, at least one standing shared project exists (`modules/planka` `projects.enabled: true`, `projects.items` with `main` as manager and `boardRole: editor`) and `main` can list its board via Planka MCP. | No standing project provisioned, or `main` left as `boardUser` with 404 on project/board operations. |
| 6 | **Platform IdP & OAuth redirect URI** | Realm `client-<slug>` exists with the platform/customer identity provider broker enabled, the upstream OAuth redirect URI for `client-<slug>` is registered, and Chat/Pulse/Threads OIDC clients use `client-<slug>` with local login form and signup off. | Realm ships without the platform IdP enabled, or the upstream Google/Entra redirect URI was skipped. |
| 7 | **Terraform-first cloud resource ownership** | Tenant service accounts / managed identities, IAM bindings, backup buckets, and secret containers are created exclusively via scoped add-only Terraform apply (`roster.yaml` / `install.yaml`), stopping on any destroy. | Hand-created cloud resources outside Terraform later requiring drift cleanup or import. |

---

## 3. Planka spoke-deployment board & watchdog rule

Before making any fleet or infrastructure change for `<slug>`, seed one tracking board in the hub Planka project using `deploy_seed_board` with `profile: "spoke-deployment"` (canonical manifest: [`deploy/templates/spoke-deployment.yaml`](../../deploy/templates/spoke-deployment.yaml)):

- **Idempotent re-entry:** One board and one M10 commissioning record per `<slug>`. A re-run against the same slug resumes existing cards via `<!-- deploy-key: ... -->` without creating duplicate cards, bots, or catalog apps.
- **Strict stage gating:** The board has 6 ordered stages:
  1. `Stage 1: Infrastructure` (`s1-infrastructure`)
  2. `Stage 2: Identity & SSO` (`s2-identity-sso`)
  3. `Stage 3: Chat` (`s3-chat`)
  4. `Stage 4: Models & Agents` (`s4-models-agents`)
  5. `Stage 5: Acceptance` (`s5-acceptance`)
  6. `Stage 6: Handoff` (`s6-handoff`)
  Each stage after Stage 1 depends on the prior stage's gate card(s) and requires recorded `verify` evidence before moving to Done.
- **Watchdog / unowned-stage rule:** Every stage card carries an explicit `owner:*` label (`owner:hub-agent`, `owner:haa`, `owner:coding-agent`, or `owner:human-gate`) and a named active assignee. Any open stage card without a named owner or stalled past its gate window is flagged by the hub watchdog and routed to `main` (and escalated per `hub-escalation` when human action is required) so onboarding cards cannot silently stall.

---

## 4. End-to-end 6-stage procedure

### Stage 1: Infrastructure (`s1-infrastructure`)

**Owners:** `hub-agent` (intake, fleet PR, pack pin, sync telemetry), `human-gate` (Terraform apply, out-of-band secrets).

1. **Record request & validate workspace inputs (`s1-intake`):**
   - Record provider (`azure` or `gcp`), path (`new spoke` vs `migration`), slug (`^[a-z][a-z0-9-]{1,30}$`), display name, profile (`lite`, `standard`, `regulated`), monthly budget, fronted persona, opted-in modules, and chat channel scope (Mattermost/Threads or Teams).
   - On an installed hub, verify current Terraform outputs (`fleet-inputs.json`) and install answers (`install.yaml`) exist in the authorized infrastructure workspace. Never dispatch a fleet-only coding runner without them (stop on the card and name the authorized infrastructure executor instead).
   - Verify every stage card on the `spoke-deployment` board carries an `owner:*` label and named assignee.
2. **Terraform-first tenant cloud resources (`s1-terraform`, `human-gate`):**
   - Add only `<slug>` to `roster.yaml` / `tenant_slugs` / `install.yaml` and run a scoped add-only Terraform plan.
   - Verify the plan preserves every existing tenant, endpoint, and writer and contains **zero destroys** (any destroy stops the run).
   - Human operator reviews and applies Terraform so tenant service accounts/identities, IAM, backup bucket, and secret containers are Terraform-owned from day 1. Never hand-create cloud resources outside Terraform.
3. **Fleet PR, signed pack pin, secrets, LiteLLM key, and Argo sync (`s1-fleet-sync`):**
   - Open one fleet PR for one slug (`spokes/<slug>/`, `roster.yaml`, `spokes/<slug>/hub-registration.yaml`, `hub/spoke-registrations.yaml`) following [Fleet Operations Guide section 7](../operations/fleet-operations-guide.md) (GCP) or [Azure hub install section 6.2](azure-hub-install.md#62-adding-a-spoke) (Azure), and [spoke-onboard-class-b](../plan/spoke-onboard-class-b.md) where migrated. Any fleet-topology edit (`roster.yaml`, `bootstrap/**`, `hub/values.yaml`) gets a Human Review card first.
   - Build and sign the tenant pack (`packs/tenants/<slug>/pack.yaml` extending `spoke-base`) and pin the exact signed digest (`pack.image`, never `0.0.0-dev`) via class `a` PR ([pack authoring](pack-authoring.md)).
   - Provision non-LLM tenant secrets out of band (never in git, cards, or chat). Once `spokes/<slug>/values.yaml` declares a positive monthly budget, mint the spoke LiteLLM key via Control API:
     ```text
     POST /api/tenants/<slug>/llm-key
     {"reason": "spoke onboarding", "ticket": "<card-or-issue>"}
     ```
     Do not request human OpenAI or xAI subscription sign-ins to unblock onboarding.
   - Confirm Argo CD Application `spoke-<slug>` is `Synced/Healthy`, gateway pod is `Ready` with init logs `pack signature ok` and `compose-config ok`, `GET /api/tenants/<slug>/telemetry` reports `health: ok` with zero drift, and the `diagnostic` directive confirms the policy engine loaded and `exec` is denied.
   - **Gate check:** Post Stage 1 evidence on `s1-fleet-sync` and explicitly record that Argo health completes Stage 1 only — the spoke is **not** ready yet.

---

### Stage 2: Identity & SSO (`s2-identity-sso`)

**Owners:** `human-gate` (realm IdP broker, upstream redirect URI, test user), `haa` (completed interactive SSO verification).

1. **Realm, platform IdP broker, redirect URI, and non-bot test user (`s2-realm-idp`):**
   - Confirm Keycloak realm `client-<slug>` exists and its OIDC clients for Chat (`open-webui`, with `ENABLE_LOGIN_FORM` false and signup off), Pulse (`pulse`), and Threads/Mattermost (`mattermost`) point at `client-<slug>`.
   - Confirm the platform and/or customer IdP broker (Google, Entra, or customer OIDC) is enabled on `client-<slug>`.
   - Confirm the upstream IdP OAuth redirect URI for `client-<slug>` is registered and matches the realm callback URL (recorded without secrets).
   - Confirm a **dedicated non-bot test user** exists in the tenant IdP and group (`spoke-users` or `spoke-admins`) for Stage 5 acceptance.
2. **Completed end-to-end SSO sign-in (`s2-sso-signin`):**
   - Run conformance `keycloak-brokering` as supporting evidence, then complete an interactive SSO sign-in through the identity provider into Chat, Pulse, and Threads/Mattermost (or Teams).
   - Confirm Chat opens a session, Pulse loads, and Threads lands on the populated spoke team (an empty team list fails this gate).
   - **Forbidden:** Marking Stage 2 passed because a login button rendered or an auth endpoint returned HTTP 200/302.
   - **Gate check:** Post timestamped completion evidence (landing state for each app, no secrets) on `s2-sso-signin`.

---

### Stage 3: Chat (`s3-chat`)

**Owners:** `hub-agent`.

1. **Spoke chat team, standard channels, and bot memberships (`s3-chat-team`):**
   - **Mattermost (Threads):** Run [`tools/hub-agent/provision-spoke-hub-agent.sh`](../../tools/hub-agent/provision-spoke-hub-agent.sh) (dry-run then apply; [spoke-hub-agent runbook](spoke-hub-agent.md)) to idempotently create the spoke Mattermost team, standard channels (`town-square`, `off-topic`, `hub`), `hub-agent` bot, and team/channel memberships for `hub-agent` and all spoke persona bots. Confirm gateway logs show the bot connected with no `channel exited` errors.
   - **Teams:** Follow [spoke Teams and website runbook](spoke-teams-and-website.md). Reconcile existing bot/catalog assets without creating duplicates, generate the package via `GET /api/tenants/<slug>/teams/package?meta=1`, record `appId`, `version`, `botId`, `sourceSha`, `sha256`, and `channelReady`, and verify separate rows for catalog publication, team/channel installation, and active listener (`channelReady: true`). A downloadable package or disabled listener does not close Stage 3.
2. **Seeded `default -> main` route binding & explicit DM/group policy (`s3-chat-policy`):**
   - Confirm `bindings.local.json5` binds the channel's `default` account to `agentId: "main"` (e.g. `{ type: "route", agentId: "main", match: { channel: "mattermost", accountId: "default" } }`). If bindings were added or modified, issue a gateway restart directive (hybrid reload does not apply binding changes; [channels runbook](channels.md)).
   - Confirm `dmPolicy` and `groupPolicy` are explicitly configured (`open` with `allowFrom: ["*"]`, or an explicitly populated `allowFrom` / `groupAllowFrom` allowlist). Reject `dmPolicy: "pairing"` and reject `groupPolicy: "allowlist"` with an empty sender list.
   - **Gate check:** Post channel provisioning evidence, route binding verification (and restart directive id if applied), and effective `dmPolicy`/`groupPolicy`/allowlist settings on Stage 3 cards.

---

### Stage 4: Models & Agents (`s4-models-agents`)

**Owners:** `hub-agent`.

1. **Multi-provider model chain & primary-model clean answers (`s4-models`):**
   - Inspect effective model chains for every core seat (`main`, `engineering`, `reviewer`), including `gateway.models.coding` and `gateway.models.catalog`.
   - Confirm no core seat depends solely on one upstream provider and that every configured fallback uses a **different upstream provider** compatible with the gateway's request parameters (no parameter rejection).
   - Send a verification turn to every core seat via `POST /api/tenants/<slug>/verify-turns` (per [spoke-verification](../skills/hub-agent/spoke-verification/SKILL.md) and [spoke-acceptance](../skills/hub-admin/spoke-acceptance/SKILL.md)) using **request body** `{ "persona": "<seat>", "surface": "hub", "onBehalfOf": "<display name>", "expectTool": "<read-only tool>", "message": "<short test brief>" }` (for example `session_status` on backplane seats `engineering` and `reviewer`, which have no external channel session; `verify-turn` requires non-empty `toolCalls` to return `passed: true`).
   - Read the directive result via `GET /api/tenants/<slug>/directives/<directiveId>` (or `directive.done` `data.result`) and verify `toolPolicySource: "hub-session"`, non-empty `toolCalls`, `expectToolPresent: true`, `expectToolCalled: true`, `channelPostAttempted: false`, and `passed: true`.
   - Because `verify-turn` and `run-turn` do **not** return served model, provider, or fallback count in `data.result`, confirm clean primary-model serving (zero error-then-fallback) alongside each turn via `GET /api/tenants/<slug>/model-auth`, gateway logs, or LiteLLM spend/routing logs.
2. **Core trio `agentToAgent.allow`, handoff, and standing Planka project (`s4-agents-planka`):**
   - Confirm the core roster (`main`, `engineering`, `reviewer`) is active, `gateway.agents.agentToAgent.enabled: true`, `sessionsVisibility: all`, and `agentToAgent.allow` includes at least `["main", "engineering", "reviewer"]` (never `["main"]` alone).
   - Run a core-seat `sessions_send` handoff via `POST /api/tenants/<slug>/verify-turns` with request body `{ "persona": "<seat>", "surface": "hub", "onBehalfOf": "<display name>", "expectTool": "sessions_send", "message": "<short handoff brief>" }` (use `surface: "hub"` pre-traffic in Stage 4, or `surface: "mattermost"` / `"msteams"` plus `"channel": "<channel>"` once an external channel session exists). Verify `GET /api/tenants/<slug>/directives/<directiveId>` `data.result` predicates: `toolPolicySource` matching the requested surface (`"hub-session"` or `"channel-session"`), non-empty `toolCalls`, `expectToolPresent: true`, `expectToolCalled: true`, `channelPostAttempted: false`, `passed: true`, and the expected reply string in `expectToolReply`.
   - Confirm the standing Planka project exists on the spoke with `main` granted `boardRole: editor`. Run a tool-backed `POST /api/tenants/<slug>/verify-turns` (`persona: "main"`, `surface: "hub"`, read-only Planka `expectTool` such as `planka_list_projects`) asking `main` to list the standing Planka project and board, and record the non-empty tool readback from `data.result` (never model prose alone; zero tool calls is a FAIL).
   - **Gate check:** Post per-seat directive ids, `data.result` predicates, `model-auth`/gateway/LiteLLM primary-model log confirmation, `agentToAgent.allow`, `sessions_send` evidence, and `main`'s standing Planka board readback on Stage 4 cards.

---

### Stage 5: Acceptance (`s5-acceptance`)

**Owners:** `haa` (`test-spoke.sh` suite + DM/group policy check), `hub-agent` (real human-path acceptance record).

1. **Run `test-spoke.sh` + verify DM/group policy (`s5-test-spoke`):**
   - Run:
     ```bash
     tools/migrate/test-spoke.sh <slug> --provider <gcp|azure>
     ```
   - Confirm `mattermost route bindings` is **PASS** (or Teams binding equivalent is verified) and `policy: exec denied` is **PASS**.
   - Copy every PASS, FAIL, and SKIP row from `test-spoke.sh` visibly into a comment on `s5-test-spoke` and into the M10 commissioning record. Any FAIL blocks Stage 5.
   - Because `tools/migrate/test-spoke.sh` does not yet emit an automated row for `dmPolicy`/`groupPolicy`/`allowFrom`/`groupAllowFrom` (tracked with child defaults work), explicitly inspect and record the spoke's effective `dmPolicy`, `groupPolicy`, `allowFrom`, and `groupAllowFrom` values from `accounts.local.json5` / live gateway config alongside the `test-spoke.sh` report table — confirming neither `dmPolicy: "pairing"` nor `groupPolicy: "allowlist"` with an empty sender list.
2. **Mandatory real human-path acceptance (`s5-human-path`):**
   Using the **dedicated non-bot test user** (never a bot token, never CLI turns, never `--deliver`):
   - **Channel `@mention` test:** Sign in as the non-bot test user, post a real `@mention` of the spoke bot in a bound team channel (e.g. `town-square` or the spoke Teams channel), and verify the spoke bot posts a non-empty reply in that same thread. Record channel, test user post id, bot reply post id, and timestamp.
   - **Direct message (DM) test:** Sign in as the non-bot test user, send a real DM directly to the spoke bot, and verify the spoke bot posts a non-empty reply (no `"access not configured"`, no pairing code). Record DM channel id, test user post id, bot reply post id, and timestamp.
   - **Post inventory including DM channels:** Run/record the post inventory covering **both team/public channels and DM channels (`direct`)** so human DMs are explicitly visible in the audit record.
   - **Cross-check full Definition of Done:** Link Stage 2 completed SSO sign-in, Stage 4 standing Planka board listing by `main`, core-seat handoff, and clean primary-model answers. Explicitly attest that zero CLI-only turns, `--deliver` outbound posts, login-button-only checks, or Argo-only shortcuts were substituted.
   - If any item is missing or fails, leave `s5-human-path` open, name the owner, and **do not** tell the human the spoke is ready.

---

### Stage 6: Handoff (`s6-handoff`)

**Owners:** `human-gate`.

1. **Commissioning record (M10) & watchdog ownership check (`s6-commission`):**
   - Write the Control API M10 commissioning record with: fleet PR & pack pin PR links, Terraform apply summary, workflow run ids, `test-spoke.sh` PASS/FAIL/SKIP table, Stage 2 SSO proof, Stage 3 chat/routing/policy proof, Stage 4 model/handoff/Planka proof, and Stage 5 non-bot test user `@mention` + DM evidence. Failed and skipped rows remain visible.
   - Verify zero open cards on the `spoke-deployment` board lack an explicit `owner:*` label and named assignee.
2. **Customer admin sign-in & handoff notice:**
   - Confirm a customer admin in `spoke-admins` signs in with their own IdP account (no shared temporary passwords; single-person break-glass credentials, if ever required, stay out of tickets, chat, and git) and opens working Chat, Pulse, and Threads/Teams sessions.
   - Post the single handoff notice via `hub-fleet-comms` containing the Pulse URL, how requests work (`spoke-fleet-comms`), the persona limit, the monthly budget, and the support path.
   - Only after `s6-commission` closes is the spoke declared **commissioned and ready**.

---

## 5. Rollback and hygiene

- **Rollback:** Revert the fleet PR so Argo CD prunes the spoke Application. Terraform-managed cloud resources remain in place until a human explicitly removes them.
- **Zero secrets:** Never paste secret values, bot tokens, passwords, private keys, raw Terraform state, Terraform plans, or `install.yaml` / `fleet-inputs.json` contents into git, Planka cards, commissioning records, or chat.
