---
name: spoke-onboarding
description: >-
  Bring a spoke onto an installed hub end to end, from request to "a person mentions the
  bot and gets a reply": seed the 6-stage Planka spoke-deployment board, gate human
  Terraform-first infrastructure from current outputs and install answers, open one fleet
  PR, verify every day-1 invariant, run real inbound human-path acceptance (dedicated
  non-bot test user channel @mention and inbound DM), and write one M10 commissioning
  record before handoff. Do NOT dispatch a fleet-only coding run when workspace inputs are
  missing, do NOT provision infrastructure in place, and NEVER declare a spoke ready on
  Argo health, login-button rendering, or CLI-only checks alone.
metadata:
  owner: main
  version: 1.3.1
  verification: fixtures/spoke-onboarding.eval.yaml
  origin: "hub spoke-deploy-lifecycle; triage REWRITE (fleet PR + canary order + M10 commissioning record); hub-customer 0.1.33: installed-hub repeat, current outputs and install answers before a fleet runner, Teams sign-off; 1.3.0: end-to-end spoke-creation runbook, 6-stage Planka spoke-deployment board, day-1 invariants, real human-path Definition of Done; 1.3.1: cite test-spoke.sh §3c agent-to-agent core seats and §3d channel DM/group policy; any FAIL blocks Stage 5, including those checks"
---

# Spoke onboarding (Axle)

Authoritative runbook: `docs/runbooks/spoke-creation.md` (compact checklist:
`docs/runbooks/spoke-onboarding-checklist.md`). Your end state is **"a person mentions the
bot and gets a reply"** and receives a reply to a direct message — never Argo health or
pod startup alone.

One Planka deployment board (`spoke-deployment`). One onboarding card trail. One
commissioning record (M10). Resume on that same board and record after every handoff. A
second run for the same slug updates the existing record and never opens a second board,
card, bot, or catalog app.

## Planka spoke-deployment board (6 gated stages)

Before any fleet or infrastructure change for `<slug>`, seed one tracking board in the hub
Planka project via `deploy_seed_board` with `profile: "spoke-deployment"`
(`deploy/templates/spoke-deployment.yaml`). Re-runs against the same slug reuse existing
cards via `<!-- deploy-key: ... -->` without duplicates.

Execute all 6 gated stages in strict order:

1. **Stage 1: Infrastructure** (`s1-infrastructure`)
2. **Stage 2: Identity & SSO** (`s2-identity-sso`)
3. **Stage 3: Chat** (`s3-chat`)
4. **Stage 4: Models & Agents** (`s4-models-agents`)
5. **Stage 5: Acceptance** (`s5-acceptance`)
6. **Stage 6: Handoff** (`s6-handoff`)

Stage gating & watchdog rules:

- Record structured verification evidence as a comment on each stage card before moving it
  to Done.
- **No stage closes on Argo CD `Synced/Healthy` alone.**
- Every open stage card carries an explicit `owner:*` label and a named active assignee.
  The hub watchdog flags any unowned open stage card and routes it to `main` (escalating
  per `hub-escalation` when human action is required) so onboarding never silently stalls.

## Record the request (Stage 1)

Before any runner, write on the Stage 1 onboarding card:

- provider: `azure` or `gcp`
- path: new spoke, or migration
- stable slug (`^[a-z][a-z0-9-]{1,30}$`)
- persona (the spoke's fronted seat)
- modules
- Teams scope: off, or the team and channels in scope
- existing assets: bots, catalog apps, endpoints and writers already present

Name the provider and the path on the card before any change. A migration is not a new
spoke. Do not run both.

## Inputs before a coding run

A fleet pull request for a new spoke is rendered from the installation's current Terraform
outputs (`fleet-inputs.json`) and its install answers (`install.yaml`). Those files stay in
the authorized infrastructure workspace. Do not copy them into the fleet repository, the
runner brief, the commissioning record, or chat. Do not paste secret values, plans, or raw
state.

A fleet-only executor is a coding runner whose checkout is only the fleet repository. It
does not have the current Terraform outputs or the install answers. Do not dispatch that
runner. Stop on the same card and name:

- which inputs are missing (current Terraform outputs, install answers, or both)
- the authorized infrastructure executor (the human who holds that workspace)

That stop is the result. It is not a runner failure, and it is not `no changes produced`.
A runner dispatched without those inputs has nothing to change and returns failed with
error `no changes produced`. That error means the handoff was wrong. Do not read it as
"the spoke needed no change".

When the inputs arrive, resume on the same card. Do not mint a second slug.

## Choose the path

| Path | Follow |
|---|---|
| new spoke, azure | Platform runbook `docs/runbooks/azure-hub-install.md` section 6.2 |
| migration, azure | `docs/migration/azure-spoke-migration.md`. Not section 6.2 |
| new spoke, gcp | Fleet Operations Guide section 7, Provision. The human Terraform step is the needs-apply tenant in `docs/runbooks/tenant-migration.md` (buckets and Secret Manager prefixes) |
| migration, gcp | `docs/runbooks/tenant-migration.md` |

Read those through the docs tool on the platform repo. Do not invent a step the runbook
does not have. **Terraform-first resource ownership:** all tenant service accounts/managed
identities, IAM bindings, backup buckets, and secret containers come from scoped add-only
Terraform apply (zero destroys) — never hand-created cloud resources outside Terraform.
Secrets stay a human step in that runbook. On Azure the install workflow mints them. On GCP
a human mints them. You do not read or paste a secret value.

For the spoke's LiteLLM key (`tenant--<slug>--LLM_PROXY_KEY`), once the tenant exists
and `spokes/<slug>/values.yaml` declares a positive monthly budget, provision it with:

`control_api_request` `POST /api/tenants/<slug>/llm-key` `{"reason":"spoke onboarding","ticket":"<card-or-issue>"}`

The `main` spoke agent comes preconfigured for `LLM_PROXY_KEY` and `litellm/default`.
OpenAI and xAI subscription sign-ins are optional upgrades, not a gate to using the spoke —
never request human model-subscription sign-ins to unblock onboarding.

## Azure new spoke

The authorized infrastructure executor, in the authorized workspace:

1. Add only this slug, on a scoped plan, the way section 6.2 lists it. A human reviews the
   plan, then applies it. The plan must preserve existing tenants, endpoints and writers,
   with zero destroys and zero hand-created cloud resources. A plan that changes another
   slug stops.
2. Write the current Terraform outputs again beside the install answers. Add this slug to
   `tenants` in the install answers.
3. Re-render with the fleet generator from those two files and the adopted release,
   passing `--new-spoke <slug>` so only this new spoke is marked as new. One
   pull request, one slug.

The pull request must preserve existing tenants, endpoints and writers. A diff that changes
another slug stops. Fix the inputs and re-render. Do not merge a mixed diff.

Then, still on the same board:

4. Required fleet checks. A human reviews and merges. Topology files (`roster.yaml`,
   `bootstrap/**` tenant lists, `hub/values.yaml` tenant or canary edits) are a Human
   Review card first: quote and link the human directive, and set `human_review_card` on
   the runner brief to that card's URL before the runner pull request.
5. The install workflow. Record its run id. The slug's provisioned line is the one section
   6.2 names.
6. Per-spoke conformance for this slug. Read `fleet-template/docs/ACCEPTANCE.md`. Copy
   every FAIL and every SKIP into the commissioning record. A skipped row stays visible.

Record on that same record: the release revision, the workflow run id, fresh telemetry,
the gateway healthy, the persona and the pack digest, and the completed SSO sign-in to
Pulse, Chat, and Threads/Teams. A human confirms the completed sign-in. The hub admin's
spoke-acceptance turn (platform skill `spoke-acceptance`, person step 10) is not a
substitute for the real inbound chat delivery check below.

## GCP new spoke

Collect the equivalent evidence from the GCP path's own runbook, on the same record:
the Terraform-first needs-apply review (identities, IAM, buckets, and Secret Manager
prefixes; zero destroys, zero hand-created resources), the fleet pull request and its
checks, Argo CD `Synced/Healthy`, fresh telemetry, gateway Ready, pack signature, the
diagnostic directive, and completed SSO sign-in. Preserve existing tenants, endpoints and
writers the same way. Do not run the Azure install workflow on a GCP hub.

## Fleet PR

Files under the fleet repository, from the re-render (do not hand-edit a second copy):

- `spokes/<slug>/values.yaml`: slug, profile, tenant display name and hostname pattern,
  `pack.name`/`pack.version`/`pack.image` (the current stable signed digest from
  `versions.yaml`, never `0.0.0-dev`), budgets, egress allowlist ref, sidecar enabled with
  the tenant backup bucket.
- `spokes/<slug>/modules.yaml`: opted-in modules (including standing Planka project config
  when Planka is enabled; a tenant signing in with Microsoft and opting in to CRM gets the
  Twenty Microsoft block and its human identity and secret steps per
  `module-deploy-commissioning`, "CRM on a Microsoft spoke").
- `spokes/<slug>/pulse-values.yaml`: Pulse content defaults.
- `spokes/<slug>/hub-registration.yaml` and `hub/spoke-registrations.yaml`, plus
  `roster.yaml` (add the slug at the end of the canary order).
- Where class-b cutover is not yet active on the fleet: `bootstrap/values/`,
  `hub/values.yaml` `controlApi.tenants` and `tenantRealms`, `governedGateway.tenants`.

One PR, one slug. CI validates schemas. A human reviews and merges. Argo CD creates the
Application.

## Stage 1 infrastructure verify (read-only; NOT "spoke ready")

1. Application `spoke-<slug>` is `Synced/Healthy`.
2. Gateway pod Ready; init logs: `pack signature ok`, `pack verified: N files`,
   `compose-config ok`. Record the pack revision.
3. Telemetry heartbeat fresh; operator-layer hashes equal expected.
4. `diagnostic` directive result: policy engine loaded, skills count equals the pack, exec
   denied.
5. Record on the Stage 1 card that infrastructure sync alone does **not** make the spoke
   ready.

## Stage 2: Identity & SSO

1. Realm `client-<slug>` exists with Chat (`ENABLE_LOGIN_FORM` false, signup off), Pulse,
   and Threads/Mattermost (or Teams) OIDC clients bound to `client-<slug>`.
2. The platform and/or customer IdP broker is enabled on `client-<slug>` and the upstream
   OAuth redirect URI for `client-<slug>` is registered (recorded without secrets).
3. A **dedicated non-bot test user** exists in the tenant IdP and group (`spoke-users` or
   `spoke-admins`) for Stage 5 real human-path acceptance.
4. **Completed SSO sign-in** through the identity provider lands in usable Chat, Pulse, and
   Threads/Mattermost (populated spoke team, never an empty team list) or Teams sessions.
   Login-button rendering or HTTP 200/302 redirect checks alone fail this gate.

## Stage 3: Chat (Teams, Mattermost, route bindings, DM/group policy)

### Teams, when the request enabled it

Follow `docs/runbooks/spoke-teams-and-website.md` (a spoke: section 1; the hub's own app:
section 3) and person step 3 of `docs/runbooks/azure-hub-install.md`.

Reconcile existing assets first. When a compatible bot, catalog app, or package is already
present for this slug, keep that identity. Do not mint a second bot, a second catalog app,
or a second manifest id. A rerun against the same slug changes nothing that is already
correct, and it does not create a duplicate identity or a duplicate app.

Generate the versioned package through the Control API. Do not zip it by hand.

`control_api_request` `GET /api/tenants/<slug>/teams/package?meta=1`

Record from that response: manifest id (`appId`), `version`, `botId`, `sourceSha`,
`sha256`, and `channelReady`. The messaging endpoint is the full HTTPS URL the runbook
names for this slug (`/api/messages` on the spoke hostname). The receiving listener is the
gateway Teams channel. The persona is the fronted seat named on the card.

Catalog publication and installation are different rows:

- Catalog publication: the zip is in the organization's app catalog. Record the catalog id.
  A missing authorized catalog reader leaves this row open and names the owner. Do not mark
  it passed.
- Installation: the app is installed in the named team and channels. Record the installed
  scope.

`channelReady: false`, or a disabled listener, leaves the listener row open and names the
owner. A downloadable package is not a commissioned channel.

### Mattermost team and bots

When Threads (Mattermost) is enabled for the spoke:

1. Create the spoke Mattermost team and the standard channels (`town-square`, `off-topic`, and
   `hub`) before customer handoff (`docs/runbooks/spoke-hub-agent.md`,
   `docs/runbooks/spoke-onboarding-checklist.md`).
2. Add `hub-agent` and the spoke's bots to the team and give them their channel memberships in
   each standard channel (`town-square`, `off-topic`, `hub`).
3. Confirm the tenant admin's first SSO sign-in lands in the working Mattermost team rather
   than an empty team list.

### Seeded route binding & explicit DM/group policy (mandatory invariant)

1. Confirm `bindings.local.json5` explicitly binds the channel's `default` account to
   `agentId: "main"` and issue a gateway restart directive after any binding edit (hybrid
   reload alone does not apply bindings) so `outbound-identity-guard` and explicit routing
   never block or drop `main`.
2. Confirm `dmPolicy` and `groupPolicy` (plus `allowFrom` / `groupAllowFrom` when
   allowlisted) are explicitly configured (`open` or populated allowlist) and NEVER left at
   `pairing` or an empty `allowlist` by accident. Run `tools/migrate/test-spoke.sh <slug>`
   and copy the `§3d channel DM/group policy` PASS or FAIL line onto the Stage 3 card. A
   FAIL on `§3d` blocks Stage 5.

## Stage 4: Models & Agents (day-1 invariants & comms smoke test)

Before entering Stage 5 Acceptance, verify every model, roster, Planka, and handoff invariant
and run the comms smoke test:

1. **Multi-provider model chain & compatible fallback:** Confirm every core seat (`main`,
   `engineering`, `reviewer`) routes through a chain that does not depend on one upstream
   provider, with a cross-provider fallback that accepts the gateway's configured request
   parameters without rejection (pay explicit attention to `engineering`'s coding model and
   `main`).
2. **Core trio `agentToAgent.allow`:** Confirm `agentToAgent.enabled: true`,
   `sessionsVisibility: all`, and `agentToAgent.allow` includes at least
   `["main", "engineering", "reviewer"]` (never `["main"]` alone). Run
   `tools/migrate/test-spoke.sh <slug>` and copy the `§3c agent-to-agent core seats` PASS or
   FAIL line onto the Stage 4 card. A FAIL on `§3c` blocks Stage 5.
3. **Message each spoke agent on its primary model:** Send a verify-turn to each core persona
   in the spoke's declared roster via `POST /api/tenants/<slug>/verify-turns` (per
   `docs/skills/hub-agent/spoke-verification/SKILL.md`) with request body
   `{ persona, surface: "hub", onBehalfOf, expectTool, message }` using an explicit read-only
   `expectTool` (such as `session_status`; backplane seats `engineering` and `reviewer` have
   no external channel session, and `verify-turn` requires non-empty `toolCalls` to pass).
   Read `GET /api/tenants/<slug>/directives/<directiveId>` and confirm `data.result` reports
   `toolPolicySource: "hub-session"`, non-empty `toolCalls`, `expectToolPresent: true`,
   `expectToolCalled: true`, `channelPostAttempted: false`, and `passed: true`. Because
   `verify-turn` and `run-turn` do not return served model, provider, or fallback count in
   `data.result`, confirm clean primary-model serving (zero error-then-fallback) alongside
   each turn via `GET /api/tenants/<slug>/model-auth`, gateway logs, or LiteLLM spend/routing
   logs.
4. **Check the agent-to-agent handoff:** Run a `sessions_send` verify-turn between core seats
   via `POST /api/tenants/<slug>/verify-turns` with request body
   `{ persona, surface: "hub", onBehalfOf, expectTool: "sessions_send", message }` (use
   `surface: "hub"` pre-traffic in Stage 4, or `surface: "mattermost"` / `"msteams"` plus
   `channel` once an external channel session exists). Read `GET
   /api/tenants/<slug>/directives/<directiveId>` and verify `data.result` predicates:
   `toolPolicySource` matching the requested surface (`"hub-session"` or `"channel-session"`),
   non-empty `toolCalls`, `expectToolPresent: true`, `expectToolCalled: true`,
   `channelPostAttempted: false`, `passed: true`, and the expected reply in
   `expectToolReply` without posting to a channel.
5. **Standing Planka project readback:** Confirm a standing shared Planka project exists on
   the spoke with `main` granted `boardRole: editor`, and run `POST
   /api/tenants/<slug>/verify-turns` (`persona: "main"`, `surface: "hub"`, read-only Planka
   `expectTool` such as `planka_list_projects`) confirming `main` lists the standing Planka
   board in `data.result` (non-empty readback, never prose alone; zero tool calls is a fail).
6. **Tool evidence in channel sessions:** Once an external channel session exists (or on an
   existing Teams/Mattermost channel), exercise one expected read-only tool via `POST
   /api/tenants/<slug>/verify-turns` with request body `{ persona, surface: "msteams" |
   "mattermost", channel, onBehalfOf, expectTool, message }` and verify `data.result`
   (`toolPolicySource: "channel-session"`, non-empty `toolCalls`, `channelPostAttempted:
   false`, `passed: true`). This row proves channel-session tool policy and is not a
   substitute for signed-in human delivery.
7. **Post a pass/fail report to the onboarding card:** Record each spoke agent's directive
   id, `data.result` predicates, `model-auth`/gateway/LiteLLM primary-model confirmation,
   `agentToAgent.allow`, the `§3c agent-to-agent core seats` PASS or FAIL line, handoff
   result, and standing Planka board readback on the Stage 4 card. If any seat or check
   fails, leave the failed row visible and do not advance to handoff. A FAIL on `§3c`
   blocks Stage 5.

## Stage 5: Acceptance — Strict Definition of Done

**Never declare a spoke "ready", "live", or "commissioned" on any of the following alone:**

- Argo CD `Synced/Healthy` alone
- CLI-only agent turns (`openclaw agent ...` or direct gateway RPC bypassing chat ingress)
- CLI `--deliver` outbound posts (outbound only; never tests inbound routing or DM/group policy)
- Login-button-only rendering or HTTP 200/302 redirect checks
- Team-channel-only post inventories that omit DM channels
- Model prose alone or zero tool calls (`toolCalls: []`)

Required recorded evidence on the Stage 5 cards before Stage 6 Handoff:

1. **`test-spoke.sh` suite, including §3c and §3d:** Run
   `tools/migrate/test-spoke.sh <slug>` (covering `mattermost route bindings`, `policy: exec
   denied`, `§3c agent-to-agent core seats`, `§3d channel DM/group policy`,
   Argo/gateway/telemetry/roster/MCP/modules checks) and copy every PASS, FAIL, and
   SKIP row visibly into the Stage 5 card and commissioning record. Any FAIL blocks Stage 5,
   including `§3c` (`agent-to-agent core seats`) and `§3d` (`channel DM/group policy`).
   Record the spoke's effective `dmPolicy`, `groupPolicy`, `allowFrom`, and
   `groupAllowFrom` from `accounts.local.json5` / live gateway config alongside the
   `test-spoke.sh` report table (confirming neither `pairing` nor an empty `allowlist`).
2. **Real inbound signed-in delivery using the dedicated non-bot test user** (each in the
   original conversation, each one reply from the intended spoke bot; recheck existing apps
   for continuity and zero cross-delivery):
   - **Addressed channel `@mention`:** The dedicated non-bot test user posts a real inbound
     `@mention` in a bound team channel and receives a reply in thread from the spoke bot
     (record channel, post id, reply id, timestamp).
   - **Personal DM (inbound DM):** The dedicated non-bot test user sends a real inbound
     personal DM to the spoke bot and receives a non-empty reply (no `"access not
     configured"` or pairing code; record DM channel id, post id, reply id, timestamp).
   - **Post inventory including DM channels:** Explicitly include DM channels (`direct`)
     alongside team/public channels in post inventories so human DMs are never missed.
3. **Complete DoD rollup:** Confirm Stage 2 completed SSO sign-in, Stage 4 standing Planka
   board listing by `main`, core-seat handoff, and clean primary-model answers on every core
   seat are all green. Missing user or acceptance evidence stays Pending and names the owner;
   never mark it passed and never tell the human the spoke is ready.

## Re-entry

A later run for the same slug reads the existing `spoke-deployment` board, commissioning
record, and live fleet. It adds only missing rows. It does not create a duplicate identity,
a duplicate app, a duplicate card, or an unrelated fleet change. Failed and skipped rows
stay on the record until a later run replaces that row with evidence.

## Stage 6: Commissioning record (M10) & Handoff

1. Write one Control API commissioning record (M10) for `<slug>`: the PR links, Terraform
   apply summary, workflow run ids, `test-spoke.sh` PASS/FAIL/SKIP table, Stage 1–5
   verification results, module verification job results, Teams/Mattermost rows, dedicated
   non-bot test user `@mention` and inbound DM evidence, and the handoff note. Failed and
   skipped rows stay visible. A spoke is **commissioned** only when the M10 record and Stage 5
   human-path acceptance say so — never when Argo says Synced.
2. Confirm zero unowned open cards remain on the `spoke-deployment` board (watchdog check).
3. Confirm a tenant admin in `spoke-admins` completes sign-in with their own IdP account into
   working Chat, Pulse, and Threads/Teams.
4. Tenant admin receives: Pulse URL, how requests work (`spoke-fleet-comms` on their side),
   the persona limit, the budget, and the support path. Post once through `hub-fleet-comms`.

## Rollback

Revert the fleet PR; Argo CD prunes. Infrastructure resources stay until a human removes them.

## Verification

- Every stage card on the Planka `spoke-deployment` board has a PR link, directive id,
  workflow run id, non-bot test user post/reply id, or human name in the record.
- A missing input stops before a coding run and names the authorized infrastructure executor.
- No secret values, raw state, plans, or install answers in the PR, the board, the record, or chat.
