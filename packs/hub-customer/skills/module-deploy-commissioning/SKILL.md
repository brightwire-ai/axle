---
name: module-deploy-commissioning
description: >-
  Commissioning gates G1-G6 for a tenant module (boards, CRM, books, CMS, e-sign, files) on
  an Axle spoke: opt-in PR, Argo sync, backup and migration hooks, verification suite, SSO
  login, agent tool surface reachable through the governed gateway, then the Control API
  commissioning record. Use after a module-optin request is approved or a module version
  moves. Do NOT mark a module live without the verification job result.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/module-deploy-commissioning.eval.yaml
  origin: "seed hub tier; triage REWRITE (Planka cards replaced by the Control API commissioning record; gates aligned to PRD 14.2 M10); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Module commissioning (G1 to G6)

| Gate | Evidence | Read from |
|---|---|---|
| **G1 Opt-in** | `module-optin` request approved; fleet PR adds the module to `spokes/<slug>/modules.yaml` and its Keycloak client to `hub/values.yaml tenantRealms`; merged | Request record, PR |
| **G2 Sync** | `Application/spoke-<slug>-<module>` Synced and Healthy; PreSync backup and migrate Jobs Completed | read-only k8s |
| **G3 Verify** | PostSync `module-<module>-verify` Job Completed; its log lists health, SSO and tool-surface checks passed | `k8s_logs` |
| **G4 SSO** | The tenant admin logs in through the tenant realm; redirect URIs match the hostname convention. CRM on a Microsoft spoke: "Continue with Microsoft" on the Twenty sign-in page works for an assigned user | Human confirmation; hub values |
| **G5 Agent tools** | The module's MCP server is registered for the tenant in `governedGateway.tenants.<slug>.servers`; `tools/list` through the governed gateway shows the module's tools with risk tiers; a read tool works from the spoke persona | Control API, `diagnostic` directive, chat check |
| **G6 Record** | Commissioning record written with the links above; tenant notified | Control API |

## Rules

- A module is never deployed at zero replicas to "reserve" it; opt-in means live.
- A brief that grants `hub/values.yaml` tenant or canary sections (`tenantRealms`,
  `governedGateway.tenants`, `controlApi.tenants`, `mcp.servers.*.tenants`) carries
  `human_review_card` pointing at the Human Review card that quotes and links the human directive.
  Adding or removing a tenant there is a re-designation, proposed as that card before the runner
  pull request. A pin scalar on an existing tenant (`packVersion`) is not this list.
- Upgrades follow `openclaw-gateway-update` (candidate on canary, then stable) and the
  module's data contract: backup before migrate, verify after, automatic rollback on failure.
- Disable retains data per the contract; uninstall is a human decision.
- Write tools stay behind risk tiers; `destructive` and `financial` require approvals recorded
  in the Control API, never in the agent.

## CRM on a Microsoft spoke

A spoke whose realm brokers Microsoft (`tenantRealms[<slug>].identityProviders` with `providerId: microsoft`)
gets Twenty's own "Continue with Microsoft" too (axle `modules/twenty/README.md` "Sign-in methods"):

- The block goes under the **twenty** entry, never another module's `values`: `values.twenty.auth.microsoft`
  (`enabled: true`, `clientIdKey: TWENTY_MICROSOFT_CLIENT_ID`, `clientSecretKey: TWENTY_MICROSOFT_CLIENT_SECRET`)
  plus `values.twenty.extraEnv` `AUTH_MICROSOFT_APIS_CALLBACK_URL` =
  `https://<crm hostname>/auth/microsoft-apis/get-access-token` (Twenty does not boot without it).
- Human first, before the opt-in PR merges: a separate **multi-tenant** Entra app in the customer's tenant
  (Twenty uses the common endpoint; the realm's single-tenant broker app answers AADSTS50194), redirect URIs
  `https://<crm hostname>/auth/microsoft/redirect` and `.../auth/microsoft-apis/get-access-token`,
  assignment required, and `tenant--<slug>--TWENTY_MICROSOFT_CLIENT_ID` / `_SECRET` in Secret Manager. You
  never create the app or the secret; name them in the PR and the Human Review card.
- Evidence at G2/G3: ExternalSecret `module-twenty-auth` `SecretSynced`.

## Failure paths

| Failure | Path |
|---|---|
| Backup or migrate Job failed | Stop; do not re-run; read the log; PR to the module chart or rollback per contract |
| Verify Job failed | Module stays uncommissioned; record the failing check; PR |
| SSO redirect mismatch | Fleet PR on `tenantRealms` |
| CRM shows no Microsoft button, or `module-twenty-auth` missing | Block under the wrong module or missing: fleet PR moving it to `values.twenty.auth.microsoft`; secrets absent: human step above |
| Tools missing from `tools/list` | MCP server not registered for the tenant: fleet PR on `governedGateway.tenants` |

## Verification

- G1 to G6 each have a link or id in the record.
- The tenant notice cites the record id.
