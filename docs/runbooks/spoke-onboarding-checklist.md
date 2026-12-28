# Spoke onboarding checklist

The single authoritative end-to-end runbook and strict Definition of Done for creating a new spoke — from initial request through **"a person mentions the bot and gets a reply"** — is [Spoke creation runbook](spoke-creation.md). The hub agent executes skill `spoke-onboarding` (`packs/hub/skills/spoke-onboarding/SKILL.md` on the Brightwire hub; `packs/hub-customer/skills/spoke-onboarding/SKILL.md` on a customer hub) and tracks all 6 gated stages on a Planka board seeded from [`deploy/templates/spoke-deployment.yaml`](../../deploy/templates/spoke-deployment.yaml). This page is the compact operator checklist and blocking gate summary in front of customer handoff.

Provisioning is a fleet pull request plus the human Terraform and secrets steps ([ADR-005](../adr/ADR-005-repo-layout-and-gitops.md), [ADR-006](../adr/ADR-006-operating-model.md) stage 2). All tenant cloud resources (service accounts / managed identities, IAM, backup buckets, secret containers) are created Terraform-first — never hand-created outside Terraform. The checklist gives agents no infrastructure permission ([ADR-001](../adr/ADR-001-planes-and-identities.md), [ADR-002](../adr/ADR-002-spoke-permission-model.md)).

Identity is group membership on the tenant realm ([ADR-010](../adr/ADR-010-it-operator-principal.md), [identity and roles](../architecture/identity-and-roles.md)). The role is `spoke-admins` or `spoke-users` on realm `client-<slug>`. Hand-made admin accounts per spoke are not part of onboarding.

## Hub agent flow

After the one-time migration in [spoke-onboard-class-b](../plan/spoke-onboard-class-b.md), the hub agent creates an allowlisted spoke end to end. No per-spoke pull request touches a core path. The one-time migration itself is human, and it is not repeated.

The agent writes, in class `b` pull requests it merges when checks are green:

| Path | What |
|---|---|
| `roster.yaml` `order` | the new slug, last |
| `spokes/<slug>/` | `values.yaml`, `modules.yaml`, and the other spoke files the guide lists |
| `spokes/<slug>/hub-registration.yaml` | slug, display name, `policySet: default`, allowlisted MCP servers, realm clients, content repos |
| `hub/spoke-registrations.yaml` | the same registration under `hubRegistration.documents.<slug>` |
| packs `tenants/<slug>/pack.yaml` | `extends: spoke-base`. Class `b` because the path is unlisted |

Then:

1. Cloud Build on the packs repository signs that pack and prints `PACK_DIGEST`. Do not invent a digest. `packs.spoke-base` at `0.0.0-dev` is not a signed pin.
2. A fleet pull request that changes only `pack.version` and `pack.image` in `spokes/<slug>/values.yaml` is class `a` (`spoke-pack-pin`). The image is the digest from the build.
3. The spoke ApplicationSet and, after the cutover, the tenant-project ApplicationSet pick up `spokes/<slug>/values.yaml` with no bootstrap edit.
4. With `roster_file` set, Terraform `for_each` plans the tenant GSA and backup bucket from `roster.yaml` `order`. A plan that destroys a live tenant stops.

`hub/values.yaml`, `policies/**`, `bootstrap/**`, a custom tool-policy file, a business MCP server (`gmail`, `gdrive`, `outlook`, `sharepoint`, `ms-teams`, `mail`, `akaunting`, `sign`, and the others named in the plan), `tenantPolicy`, and `sitePublish` stay core. The default spoke does not edit them. Allowlisted Keycloak clients and redirect URIs are the `realm` block of the registration. The hub chart's realm bootstrap creates them. There is no separate Keycloak pull request for those clients.

### One-time, human

The fleet migration in the plan (move qualifying spokes, merge-classes lines, ApplicationSet cutover, guard job) and the first Terraform apply that sets `roster_file`. Rollback is in that plan. Until the migration is on the fleet default branch, step 1 below is still core.

### Per-spoke human touches that remain

| Touch | Why it is still human | Gap |
|---|---|---|
| Terraform apply | The plan is automatic from `order`. Apply is still a person. A destroy stops the procedure | A CI plan-and-apply on a `roster.yaml` change, under the existing cost rule, that refuses any destroy |
| Secret values | Gateway token, MCP token, module database passwords. They stay out of git, tickets, and chat | `POST /api/tenants/<slug>/llm-key` provisions `tenant--<slug>--LLM_PROXY_KEY` so `main` runs on `litellm/default` without a human step; OpenAI and xAI subscription sign-ins are optional upgrades, not a gate to using the spoke. Other tenant secrets stay with a person |
| Pack build submit | [Pack authoring](pack-authoring.md) section 6 is a `gcloud builds submit` from a clean `main`. A merge of `tenants/<slug>/pack.yaml` does not by itself print `PACK_DIGEST` | A Cloud Build trigger on the packs repository so a merged tenant pack signs and publishes the digest with no submit |
| Customer identity provider and the SSO sign-in | The customer's IdP and one `spoke-admins` sign-in are the gate below | None. The customer signs in |
| Business MCP, custom policy set, site publish | Those paths stay core | None for the default spoke. A spoke that needs them is a core pull request on purpose |
| Retiring a class-b spoke | `docs/skills/hub-admin/tenant-lifecycle/SKILL.md` still says to remove the slug from `hub/values.yaml` `controlApi.tenants` | Change that skill so a spoke that was never inline is removed by deleting the registration, the aggregate key, and the roster entry (class `b`) |

The ordered skill the hub agent runs is `spoke-onboarding` (`packs/hub/skills/spoke-onboarding/SKILL.md` and `packs/hub-customer/skills/spoke-onboarding/SKILL.md` in this repository). It executes all 6 gated stages on the Planka `spoke-deployment` board (`deploy/templates/spoke-deployment.yaml`) and records every stage's verification evidence before handoff.

## Day-1 invariants (verify before acceptance)

Full detail and failure modes are in [Spoke creation runbook section 2](spoke-creation.md#2-day-1-configuration-invariants-checklist):

- **Multi-provider model chain & compatible fallback:** Every core seat (`main`, `engineering`, `reviewer`) has a cross-provider fallback that accepts the configured request parameters; `POST /api/tenants/<slug>/llm-key` provisions `tenant--<slug>--LLM_PROXY_KEY` so `main` runs on `litellm/default` without requesting human OpenAI/xAI subscription sign-ins.
- **`agentToAgent.allow` core trio:** `gateway.agents.agentToAgent.enabled: true`, `sessionsVisibility: all`, and `agentToAgent.allow` includes at least `["main", "engineering", "reviewer"]` (never `["main"]` alone).
- **Seeded chat route binding (`default -> main`):** `bindings.local.json5` binds the channel's `default` account to `agentId: "main"` with a gateway restart directive applied so `outbound-identity-guard` and explicit routing never drop or block `main`.
- **Explicit DM & group policy:** `dmPolicy` and `groupPolicy` explicitly configured (`open` or populated allowlist) — never left at `pairing` or empty `allowlist` by accident.
- **Standing Planka project:** Created shared on the spoke with `main` granted `boardRole: editor` and verified via Planka MCP tool readback.
- **Platform IdP & OAuth redirect URI:** Realm `client-<slug>` ships with the platform/customer IdP enabled and the upstream OAuth redirect URI registered.
- **Terraform-first ownership:** Tenant service accounts/identities, IAM, buckets, and secret containers created via scoped add-only Terraform apply (zero destroys, zero hand-created cloud resources).

## Checklist (6 gated stages)

Each stage corresponds to a gated list on the Planka `spoke-deployment` board (`deploy/templates/spoke-deployment.yaml`). Every stage carries an explicit `owner:*` label and named assignee (the hub watchdog flags any unowned open stage to `main`). **No stage closes on Argo CD `Synced/Healthy`, login-button rendering, CLI-only turns, or CLI `--deliver` outbound posts alone.**

| Stage | Who | Done when |
|---|---|---|
| 1. Infrastructure | Hub agent (`s1-intake`, `s1-fleet-sync`) + human gate (`s1-terraform`) | Inputs verified; scoped add-only Terraform applied (zero destroys, zero hand-created resources); class `b` fleet PR + signed pack digest class `a` pin merged ([Guide section 7](../operations/fleet-operations-guide.md) GCP, [Azure hub install section 6.2](azure-hub-install.md#62-adding-a-spoke) Azure); secrets + `POST /api/tenants/<slug>/llm-key` provisioned; Argo `Synced/Healthy`, gateway `Ready` (`pack signature ok`, `compose-config ok`), telemetry `health: ok` with zero drift. **Does NOT mark the spoke ready.** |
| 2. Identity & SSO | Human gate (`s2-realm-idp`) + HAA (`s2-sso-signin`) | Realm `client-<slug>` has the platform/customer IdP broker enabled, OAuth redirect URI registered, dedicated non-bot test user provisioned, and **completed** SSO sign-in into working Chat, Pulse, and Threads/Teams (every line of [SSO gate](#sso-gate) passes; login-button-only is forbidden). |
| 3. Chat | Hub agent (`s3-chat-team`, `s3-chat-policy`) | Mattermost spoke team, standard channels (`town-square`, `off-topic`, `hub`), and `hub-agent` + spoke bot memberships provisioned (or Teams package published, installed, and `channelReady: true`); `default -> main` route binding seeded and applied on restart; `dmPolicy` and `groupPolicy` explicitly set (never `pairing` or empty `allowlist`). |
| 4. Models & Agents | Hub agent (`s4-models`, `s4-agents-planka`) | Multi-provider model chain & compatible fallback verified for `main`, `engineering`, `reviewer`; every core seat passes `POST /api/tenants/<slug>/verify-turns` (`surface: "hub"`, explicit read-only `expectTool`; directive `data.result` confirms `passed: true` and non-empty `toolCalls`) paired with `GET /api/tenants/<slug>/model-auth` / gateway / LiteLLM log confirmation of clean primary-model serving (zero error-then-fallback); `agentToAgent.allow` includes `["main", "engineering", "reviewer"]`; `sessions_send` verify-turn passes; `main` lists the standing Planka board via MCP readback. |
| 5. Acceptance (Definition of Done) | HAA (`s5-test-spoke`) + Hub agent (`s5-human-path`) | `tools/migrate/test-spoke.sh <slug>` runs with `mattermost route bindings` PASS (all FAIL/SKIP rows visible) **and** effective `dmPolicy`/`groupPolicy`/`allowFrom`/`groupAllowFrom` are explicitly verified from `accounts.local.json5` / live gateway config alongside the report (automated `test-spoke.sh` row tracked separately); **dedicated non-bot test user** posts a real inbound channel `@mention` and a real inbound DM and receives real replies from the spoke bot; post inventory explicitly includes DM channels; zero CLI-only turns or `--deliver` outbound substitutions. See [Spoke creation runbook section 1](spoke-creation.md#1-strict-definition-of-done-blocking-gate). |
| 6. Handoff | Human gate (`s6-commission`), only after Stage 5 closes | Control API M10 commissioning record written with all stage evidence and non-bot test user mention + DM proofs; watchdog confirms zero unowned open cards; customer admin in `spoke-admins` signs in with their own IdP identity and opens Chat, Pulse, and Threads/Teams; handoff posted once via `hub-fleet-comms`. |

## SSO gate

This gate is blocking. Customer handoff waits until every line passes.

- Realm `client-<slug>` exists.
- Chat signs in with native OIDC against that realm. The Chat module leaves the login form off (`ENABLE_LOGIN_FORM` false) and signup off ([`modules/open-webui`](../../modules/open-webui/chart/templates/deployment.yaml)). The realm defaults to `client-<slug>` ([`modules/open-webui/chart/values.yaml`](../../modules/open-webui/chart/values.yaml) `sso.realm`).
- Pulse signs in with Keycloak OIDC against the same realm (`pulse.config.realm`, default `client-<slug>`, client `pulse`).
- Threads signs in through the same realm's SSO client. Onboarding provisions the spoke Mattermost team, standard channels (`town-square`, `off-topic`, `hub`), and bot memberships (`docs/runbooks/spoke-hub-agent.md`) before the first human sign-in.
- The platform and/or customer identity provider broker on that realm is enabled, and its upstream OAuth redirect URI for `client-<slug>` is registered. Chat, Pulse, and Threads sign in through it.
- A dedicated non-bot test user (Stage 2 / Stage 5) and a person in group `spoke-admins` (Stage 6) complete interactive sign-in — never a login-button-only or HTTP redirect check.
- The sign-in lands somewhere usable. Chat opens a session. Pulse opens. Threads opens on the spoke Mattermost team with its standard channels and bots present. A sign-in that stops on an empty team list fails the gate: Threads has no team for that admin to open. Fix the team, then run the sign-in again.

Conformance `keycloak-brokering` checks discovery and that the fleet's identity brokers are present. With `--login` it signs in the declared test user. A passing broker check is evidence for the realm. The human sign-in in the last two lines is still required before handoff.

## Credentials

Each person signs in with their own identity-provider account. Group membership is the role.

A one-time credential, used only when a break-glass local account is required, is minted for that one person and delivered once, outside the ticket. It is a single-person secret. It is left out of tickets, chat, and git. The fleet repository does not hold a shared temporary password, and onboarding does not invent one.

## What stays with the skill

`spoke-onboarding` (in pack `hub`, owner `diego-deployment`, and pack `hub-customer`, owner `main`) executes the ordered 6-stage procedure from [Spoke creation runbook](spoke-creation.md): the Planka `spoke-deployment` board tracking, fleet pull request, day-1 invariant verification, real inbound human-path acceptance (non-bot test user `@mention` and DM replies with DM channels included in post inventory), and the M10 commissioning record. A runner whose checkout lacks the current Terraform outputs and the install answers stops before a coding run. That stop is the result. Raw state, plans, and secrets stay in the human's workspace ([Azure hub install section 6.3](azure-hub-install.md#63-hub-agent-entry-and-how-an-existing-hub-adopts-it)).
