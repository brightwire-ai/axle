---
name: spoke-onboarding
description: >-
  Bring a new spoke into the Axle fleet end to end, from request to "a person mentions
  the bot and gets a reply": seed the 6-stage Planka spoke-deployment board, gate human
  Terraform-first cloud resources and secrets, open one fleet PR and signed pack pin,
  verify every day-1 configuration invariant, collect real inbound human-path acceptance
  evidence (dedicated non-bot test user channel @mention and inbound DM), and write the
  M10 commissioning record before handoff. Never declare a spoke ready on Argo health,
  login-button rendering, or CLI-only checks alone.
metadata:
  owner: diego-deployment
  version: 1.2.2
  verification: fixtures/spoke-onboarding.eval.yaml
  origin: "hub spoke-deploy-lifecycle; triage REWRITE (fleet PR + canary order + M10 commissioning record); 1.2.0: end-to-end spoke-creation runbook, 6-stage Planka spoke-deployment board, day-1 invariants, real human-path Definition of Done; 1.2.1: cite test-spoke.sh §3c agent-to-agent core seats and §3d channel DM/group policy; any FAIL blocks Stage 5, including those checks; 1.2.2: pass --new-spoke when rendering a new spoke"
---

# Spoke onboarding (Axle)

Authoritative runbook: `docs/runbooks/spoke-creation.md` (compact operator checklist:
`docs/runbooks/spoke-onboarding-checklist.md`). Read through `repo_read` / `GET /api/docs`.
Your end state is **"a person mentions the bot and gets a reply"** and receives a reply to
a direct message — never pod startup or Argo sync alone.

## Planka spoke-deployment board (6 gated stages)

Before making any fleet or infrastructure change for `<slug>`, seed one tracking board in
the hub Planka project using `deploy_seed_board` with `profile: "spoke-deployment"`
(`deploy/templates/spoke-deployment.yaml`). Re-runs against the same slug reuse the same
board via `<!-- deploy-key: ... -->` and never open duplicate cards.

Track progress across all 6 gated stages in strict order:

1. **Stage 1: Infrastructure** (`s1-infrastructure`)
2. **Stage 2: Identity & SSO** (`s2-identity-sso`)
3. **Stage 3: Chat** (`s3-chat`)
4. **Stage 4: Models & Agents** (`s4-models-agents`)
5. **Stage 5: Acceptance** (`s5-acceptance`)
6. **Stage 6: Handoff** (`s6-handoff`)

Stage gating & watchdog rules:

- Record structured stage evidence as a comment on each stage card before moving it to Done.
- **No stage closes on Argo CD `Synced/Healthy` alone.**
- Every open stage card must keep an explicit `owner:*` label and a named active assignee.
  The hub watchdog flags any unowned open stage card and routes it to `main` (and escalates
  per `hub-escalation` when human action is required) so onboarding cards never silently stall.

## Stage 1: Infrastructure (Terraform-first, fleet PR, secrets, LiteLLM key)

1. **Request intake:** Record business approval, slug (`^[a-z][a-z0-9-]{1,30}$`), display
   name, profile (`lite`, `standard`, `regulated`), monthly budget, modules, and chat channel.
2. **Terraform-first resource ownership (human gate):** Add only `<slug>` to `tenant_slugs` /
   `roster.yaml` and run a scoped add-only Terraform plan and human-approved apply for tenant
   namespace labels, service accounts with Workload Identity, IAM, backup buckets, and Secret
   Manager prefixes. Stop immediately on any destroy or change to another tenant. **A human
   runs Terraform.** Never create tenant cloud resources by hand outside Terraform.
3. **Secrets:** Provision via `POST /api/tenants/<slug>/secrets` with
   `name: "int--<server>--<slug>--<KEY>"` and `kind: "placeholder"` (for human paste) or
   `kind: "generate"` (random). The `integration` request kind's apply path (P1.1) is not yet
   built, so the admit PR on `hub/values.yaml` is still a runner PR.
4. **LiteLLM key (`tenant--<slug>--LLM_PROXY_KEY`):** Once the tenant exists and
   `spokes/<slug>/values.yaml` declares a positive monthly budget, provision it with:

   `control_api_request` `POST /api/tenants/<slug>/llm-key` `{"reason":"spoke onboarding","ticket":"<card-or-issue>"}`

   The `main` spoke agent comes preconfigured for `LLM_PROXY_KEY` and `litellm/default`.
   OpenAI and xAI subscription sign-ins are optional upgrades, not a gate to using the spoke —
   never ask a human to sign in to a model subscription to unblock onboarding.
5. **Fleet PR (runner brief) & signed pack pin:** One PR, one slug under the fleet repository.
   When the fleet generator renders this new spoke, pass `--new-spoke <slug>` so a brand-new
   Teams spoke receives the open DM and group defaults:
   - `spokes/<slug>/values.yaml`: slug, profile, display name, hostname pattern, signed
     `pack.name`/`pack.version`/`pack.image` digest from `versions.yaml` (never `0.0.0-dev`),
     budgets, egress allowlist ref, sidecar enabled with the tenant backup bucket.
   - `spokes/<slug>/modules.yaml`: opted-in modules (including standing Planka project config
     when Planka is enabled, and the Twenty Microsoft block when Microsoft CRM is opted in per
     `module-deploy-commissioning`).
   - `spokes/<slug>/pulse-values.yaml`: Pulse content defaults.
   - `spokes/<slug>/hub-registration.yaml` and `hub/spoke-registrations.yaml`, plus
     `roster.yaml` (add the slug at the end of the canary order).
   - Where class-b cutover is not yet active on the fleet: `bootstrap/values/`,
     `hub/values.yaml` `controlApi.tenants` and `tenantRealms`, `governedGateway.tenants`.

   `roster.yaml`, `bootstrap/**` tenant-list, and `hub/values.yaml` tenant or canary edits are
   a fleet-topology change: open an Admin Review card first with the human directive quoted and
   linked, and set `human_review_card` on the runner brief to that card's URL.
6. **Infrastructure convergence (read-only):** Confirm Application `spoke-<slug>` is
   `Synced/Healthy`, gateway pod Ready with init logs `pack signature ok`,
   `pack verified: N files`, `compose-config ok`, fresh telemetry heartbeat with zero drift,
   and `diagnostic` directive confirming policy engine loaded and `exec` denied. Record on the
   Stage 1 card that infrastructure sync alone does **not** make the spoke ready.

## Day-1 configuration invariants (Stages 2–4)

Verify and record every invariant below on the corresponding Planka stage card before Stage 5:

### Stage 2: Identity & SSO
- Realm `client-<slug>` exists with Chat (`ENABLE_LOGIN_FORM` false, signup off), Pulse, and
  Threads/Mattermost (or Teams) OIDC clients configured.
- Platform and/or customer IdP broker is enabled on `client-<slug>` and the upstream OAuth
  redirect URI for `client-<slug>` is registered (recorded without secrets).
- A **dedicated non-bot test user** exists in the tenant IdP and group (`spoke-users` or
  `spoke-admins`) for Stage 5 real human-path acceptance.
- **Completed SSO sign-in** through the identity provider into working Chat, Pulse, and
  Threads/Mattermost (landing in the populated spoke team, never an empty team list) or Teams.
  Seeing a login-button render or an HTTP redirect is NOT a pass.

### Stage 3: Chat
- **Mattermost (Threads):** Spoke team, standard channels (`town-square`, `off-topic`, `hub`),
  `hub-agent`, and spoke persona bot channel memberships are provisioned before human sign-in
  (`docs/runbooks/spoke-hub-agent.md`).
- **Teams:** Reconcile existing bot/catalog assets without duplicates, generate package via
  `GET /api/tenants/<slug>/teams/package?meta=1`, confirm catalog publication, team/channel
  installation, and `channelReady: true`.
- **Seeded chat route binding (`default -> main`):** Verify `bindings.local.json5` explicitly
  binds the `default` account to `agentId: "main"` and that a gateway restart directive applied
  the binding so `outbound-identity-guard` and explicit ownership never block or drop `main`.
- **Explicit DM & group policy:** Verify `dmPolicy` and `groupPolicy` (and `allowFrom` /
  `groupAllowFrom` when allowlisted) are explicitly set (e.g. `open` or populated allowlist)
  and NEVER left at `pairing` or an empty `allowlist` by accident. Run
  `tools/migrate/test-spoke.sh <slug>` and copy the `§3d channel DM/group policy` PASS or
  FAIL line onto the Stage 3 card. A FAIL on `§3d` blocks Stage 5.

### Stage 4: Models & Agents
- **Multi-provider model chain & compatible fallback:** Verify every core seat (`main`,
  `engineering`, `reviewer`) routes through a chain that does not depend on a single upstream
  provider, with a cross-provider fallback that accepts the gateway's configured request
  parameters (pay explicit attention to `engineering`'s coding model and `main`).
- **Primary-model verification:** Send a verify-turn to every core seat (`main`,
  `engineering`, `reviewer`) via `POST /api/tenants/<slug>/verify-turns` (per
  `docs/skills/hub-agent/spoke-verification/SKILL.md`) with request body
  `{ persona, surface: "hub", onBehalfOf, expectTool, message }` using an explicit read-only
  `expectTool` (such as `session_status`; backplane seats `engineering` and `reviewer` have
  no external channel session, and `verify-turn` requires non-empty `toolCalls` to pass).
  Check `GET /api/tenants/<slug>/directives/<directiveId>` `data.result` predicates:
  `toolPolicySource: "hub-session"`, non-empty `toolCalls`, `expectToolPresent: true`,
  `expectToolCalled: true`, `channelPostAttempted: false`, `passed: true`. Because
  `verify-turn` and `run-turn` do not return served model, provider, or fallback count in
  `data.result`, confirm clean serving on each seat's **primary model** (zero
  error-then-fallback) alongside each turn via `GET /api/tenants/<slug>/model-auth`,
  gateway logs, or LiteLLM spend/routing logs.
- **`agentToAgent.allow` core trio & handoff:** Confirm `agentToAgent.enabled: true`,
  `sessionsVisibility: all`, and `agentToAgent.allow` contains at least
  `["main", "engineering", "reviewer"]` (never `["main"]` alone). Run
  `tools/migrate/test-spoke.sh <slug>` and copy the `§3c agent-to-agent core seats` PASS or
  FAIL line onto the Stage 4 card. A FAIL on `§3c` blocks Stage 5. Run a `sessions_send`
  verify-turn via `POST /api/tenants/<slug>/verify-turns` with request body
  `{ persona, surface: "hub", onBehalfOf, expectTool: "sessions_send", message }` (use
  `surface: "hub"` pre-traffic in Stage 4, or `surface: "mattermost"` / `"msteams"` plus
  `channel` once an external channel session exists) and confirm directive `data.result`
  shows matching `toolPolicySource`, non-empty `toolCalls`, `expectToolPresent: true`,
  `expectToolCalled: true`, `channelPostAttempted: false`, `passed: true`, and the expected
  string in `expectToolReply`.
- **Standing Planka project:** Confirm a standing shared Planka project exists on the spoke
  with `main` granted `boardRole: editor`, and run `POST /api/tenants/<slug>/verify-turns`
  (`persona: "main"`, `surface: "hub"`, read-only Planka `expectTool` such as
  `planka_list_projects`) confirming `main` lists the standing Planka board in `data.result`
  (non-empty readback, never prose alone; zero tool calls is a fail).

## Stage 5: Acceptance — Strict Definition of Done

**Never declare a spoke "ready", "live", or "commissioned" on any of the following alone:**

- Argo CD `Synced/Healthy` alone
- CLI-only agent turns (`openclaw agent ...` or direct RPC bypassing chat ingress)
- CLI `--deliver` outbound posts (outbound only; never tests inbound routing or DM/group policy)
- Login-button-only rendering or HTTP 200/302 redirect checks
- Team-channel-only post inventories that omit DM channels
- Model prose alone or zero tool calls (`toolCalls: []`)

Required recorded evidence on the Stage 5 Planka cards before Stage 6 Handoff:

1. **`test-spoke.sh` suite, including §3c and §3d:** Run
   `tools/migrate/test-spoke.sh <slug>` (covering `mattermost route bindings`, `policy: exec
   denied`, `§3c agent-to-agent core seats`, `§3d channel DM/group policy`,
   Argo/gateway/telemetry/roster/MCP/modules checks) and copy every PASS, FAIL, and
   SKIP row visibly onto the card and commissioning record. Any FAIL blocks Stage 5,
   including `§3c` (`agent-to-agent core seats`) and `§3d` (`channel DM/group policy`).
   Record the spoke's effective `dmPolicy`, `groupPolicy`, `allowFrom`, and
   `groupAllowFrom` from `accounts.local.json5` / live gateway config alongside the
   `test-spoke.sh` report table (confirming neither `pairing` nor an empty `allowlist`).
2. **Real inbound human-path evidence using the dedicated non-bot test user:**
   - **Inbound channel `@mention`:** The dedicated non-bot test user posts a real `@mention`
     of the spoke bot in a bound team channel, and the spoke bot replies in that thread
     (record channel, post id, bot reply id, timestamp).
   - **Inbound DM:** The dedicated non-bot test user sends a real inbound DM to the spoke bot
     and receives a non-empty reply (no `"access not configured"` or pairing code; record DM
     channel id, post id, bot reply id, timestamp).
   - **Post inventory including DM channels:** Explicitly include DM channels (`direct`)
     alongside team/public channels in post inventories so human DMs are never missed.
3. **Complete DoD rollup:** Link Stage 2 completed SSO sign-in, Stage 4 standing Planka board
   listing by `main`, core-seat handoff, and clean primary-model answers on every core seat.
   If any item is missing or fails, leave Stage 5 open, name the owner, and do not tell the
   human the spoke is ready.

## Stage 6: Commissioning record (M10) & Handoff

1. Write the Control API commissioning record (M10) for `<slug>`: PR links, Terraform apply
   summary, every stage's verification evidence, `test-spoke.sh` PASS/FAIL/SKIP table, module
   verification results, non-bot test user `@mention` and inbound DM evidence, and handoff note.
   Failed and skipped rows stay visible. A spoke is **commissioned** only when the M10 record
   and Stage 5 human-path acceptance say so — never when Argo says Synced.
2. Confirm zero open cards on the `spoke-deployment` board lack an owner (watchdog check).
3. Confirm a tenant admin in `spoke-admins` completes first sign-in into working Chat, Pulse,
   and Threads/Teams.
4. Post the handoff once through `hub-fleet-comms`: Pulse URL, how requests work
   (`spoke-fleet-comms` on their side), persona limit, budget, and support path.

## Rollback

Revert the fleet PR; Argo CD prunes. Terraform resources stay until a human removes them.

## Verification

- Every stage card on the Planka `spoke-deployment` board has a PR link, directive id,
  workflow run id, non-bot test user post/reply id, or human name in the record.
- No secret values, tokens, raw Terraform state, or plans in PRs, cards, the M10 record, or chat.
