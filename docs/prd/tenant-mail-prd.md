# Tenant mail: product requirements

| Field | Value |
|---|---|
| Status | v0.1, decisions D-A to D-E accepted by Casey on 2026-10-19 (hub-admin seat conversation reviewing an earlier change). First implementation plan: [site-form-receiver-plan.md](../plan/site-form-receiver-plan.md). Later plans cover the SMTP bridge and the inbound adapters |
| Author | Hub-admin assistant (premium seat), from Casey's 2026-10-19 direction: one standard for the managed service and for enterprise deployments; a spoke's mail carries the spoke's domain and lives in the spoke's directory; an enterprise deployment configures no third-party mail vendor |
| Critic | reviewer persona on `docs/**` |
| Plan | `docs/plan/site-form-receiver-plan.md` (first client); SMTP bridge and inbound adapters are later plans (section 8) |
| Date | 2026-10-19 |
| Cost estimate | dev: the site-form plan plus two later plans, no new vendor · run: one hub Deployment at the `mail-inbound` request size per deployment (section 9) |

Mail is handled at the hub and sent under the spoke's identity. One hub mail service, the same code on the Brightwire managed service and in an enterprise deployment, with a provider chosen per spoke. A spoke that owns a Microsoft or Google directory sends and receives through that directory. A relay is configured only for the hub's own mail and for a spoke with no directory.

## 1. Problem and goals

Axle has two deployment shapes. The managed service on the Brightwire cloud serves small businesses that need one spoke each. An enterprise deployment is a hub plus several spokes inside the customer's cloud. Today mail is decided per feature: one Mailgun relay sends platform mail from a Brightwire address for every spoke, the spoke email channel is a Mailgun receiving route on a Brightwire subdomain, the Outlook and Gmail servers read and draft but never send, and the first contact-form plan was about to add a fourth sending path. None of that works for an enterprise that will not add a third-party mail vendor, and none of it gives a spoke mail on its own domain.

| Goal | Evidence of success |
|---|---|
| G1 One mail path | Every platform component that sends mail calls the hub mail service or its SMTP bridge. No module, receiver, or agent tool holds a provider credential of its own |
| G2 Spoke identity | Every message a spoke sends carries a sender on the spoke's domain and, for the Microsoft and Google providers, lands in the spoke's Sent Items. Every message a spoke receives arrives in a mailbox the spoke owns |
| G3 No vendor in the enterprise | An enterprise deployment renders with `mail.providers.relay` absent and every spoke on `microsoft` or `google`. The chart test proves no relay secret is referenced |
| G4 Same chart both shapes | The managed service and an enterprise deployment run the same hub chart and the same service image; only values differ |
| G5 Governed sending | Agent and employee sending happens only through the service's governed tool under the workspace capability grants, never by a direct provider call |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Platform relay | One Mailgun SMTP account sends for Keycloak, Twenty, Books, and Planka from a Brightwire default address. A per-tenant From override exists but needs a verified Mailgun domain per customer domain. No tenant has one | `docs/runbooks/platform-mail.md` "From addresses" |
| Spoke email channel | `mail-inbound` is a hub Deployment. A Mailgun receiving route for `agents@<slug>.<mail suffix>` posts each message to it; it guards, normalizes, and forwards to the spoke gateway hooks endpoint | `services/mail-inbound/README.md` |
| Mailbox read and drafts | One Entra app per Microsoft spoke in `mcp-outlook`, draft-only unless `mailWrites`; `outlook_send_mail` is Graph `POST /users/{from}/sendMail` with `Mail.Send`. `mcp-gmail` has read and compose scopes and no send call | `services/mcp/outlook/README.md`; `services/mcp/gmail/README.md` |
| EC send policy | `mailWrites: false`, `mailDrafts: true`, `outlook_send_mail` denied by name, with the reason recorded in the values comment | `your-org/fleet-repo:hub/values.yaml` `mcp.servers.outlook.tenantPolicy.tenant-d` |
| Mail to CRM | `mailCrmIngest` is a spoke chart cron; `apply` on Tenant D (Outlook, all firm inboxes, nightly) and Brightwire (Gmail); ignore list by sender | `charts/axle-spoke/values.yaml` `mailCrmIngest`; `your-org/fleet-repo:spokes/tenant-d/values.yaml` |
| Capability grants | `agent.mail.send`, `employee.mail.send`, `workflow.mail.send` with Google and Microsoft mappings; Exchange Application RBAC for per-mailbox scope, the legacy Application Access Policy is app-wide | `docs/prd/workspace-agent-capabilities-prd.md` §4.2, §8.2, §8.3 |
| Secrets | Integration values are platform MCP secrets (`int--<server>--<slug>--*`) mounted in the hub namespace. A tenant namespace cannot reference them | `docs/prd/axle-platform-prd.md` (Control API secret paragraph); `docs/runbooks/platform-mail.md` admission note |
| Enterprise target | Enterprise deployments are API-based, inside the customer's cloud; subscription sign-ins belong to the managed service only | `docs/prd/model-matrix-prd.md` §2 (Casey 2026-10-08) |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can a Microsoft spoke send application mail through its own directory without a relay? | Yes for the volume a small business produces: Graph `sendMail` from a shared mailbox with application `Mail.Send` scoped by Exchange Application RBAC (`docs/prd/workspace-agent-capabilities-prd.md` §8.3; `services/mcp/outlook/src/graph.ts` `sendMail`). Exchange Online per-mailbox sending limits apply; the plan that first exceeds them adds the `acs` provider | answered |
| Q2 | Can the self-hosted modules (Books, Twenty, Planka, Keycloak) send through Graph? | Not directly: they speak SMTP only (`docs/runbooks/platform-mail.md`). Basic-auth SMTP submission to Exchange Online is retired; the modules do not implement OAuth SMTP. An in-cluster SMTP bridge that routes by sender domain to the spoke's provider is the way to keep them on the one path (D-C) | answered |
| Q3 | Is there a Microsoft-native transactional service for high volume? | Azure Communication Services Email: one resource in the spoke's subscription, custom domain verified by DNS, SMTP endpoint authenticated by an Entra service principal. It is Microsoft's relay, not the firm's Exchange. Optional provider `acs` (D-D) | answered |
| Q4 | Can inbound mail to the agent avoid the Mailgun route? | Yes: a shared mailbox on the spoke's domain read by Graph change notifications (Microsoft) or Gmail watch (Google), feeding the existing `mail-inbound` normalization and gateway hooks contract. Planned, section 8 | answered |
| Q5 | Does Google have a first-party transactional service? | No equivalent to ACS. Gmail API send from a service account with domain-wide delegation, as a dedicated sending user, covers small-business volume. The `relay` provider remains for a Google spoke that exceeds it | answered |
| Q6 | Verify at build time | Current Exchange Online sending limits per mailbox; current ACS Email default quotas and the increase path; the Mailgun plan's custom-domain allowance for the managed service | open, build-time |

### 3.2 What was read

`docs/runbooks/platform-mail.md`; `services/mail-inbound/README.md`, `src/guards.ts`; `services/mcp/outlook/README.md`; `services/mcp/gmail/README.md`; `docs/prd/workspace-agent-capabilities-prd.md` §4.2, §8; `charts/axle-spoke/values.yaml` (`mailCrmIngest`); `your-org/fleet-repo:hub/values.yaml` (Outlook tenant policy) and `spokes/tenant-d/values.yaml` (`mailCrmIngest`, site module); `docs/prd/model-matrix-prd.md` §2; an earlier change (the first form-receiver plan).

### 3.3 Exit

`plan_ok`. The first plan (site form receiver) is revised against this PRD. The SMTP bridge and the inbound adapters are planned separately.

## 4. Users and scenarios

- **A prospect fills in a spoke website form.** The receiver stores the submission in the spoke's CRM and the hub mail service notifies the firm's intake mailbox from that same mailbox, with Reply-To the prospect. The partner replies from Outlook as usual.
- **Books issues an invoice.** Books sends SMTP to the hub bridge; the bridge sends through the spoke's provider from the spoke's billing mailbox. The customer sees the firm's domain and the firm sees the invoice in Sent Items.
- **A customer emails the agent.** The message arrives in the spoke's `agent@` mailbox on the spoke's domain. The inbound adapter forwards it to the spoke gateway, the same contract the Mailgun route uses today.
- **The agent drafts or, under a grant, sends.** The governed tool calls the hub mail service, which enforces the workspace grants and recipient classes and writes the audit line.
- **An enterprise operator deploys Axle.** Every spoke is `microsoft`. No relay, no Mailgun, no Brightwire address. The hub's own Keycloak mail goes through the bridge too, from the enterprise's hub mailbox.
- **A managed-service spoke with no directory.** Its provider is `relay`: the hub's Mailgun account with that spoke's verified sending subdomain, as the fallback only.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | One hub mail service exposes an outbound send API to platform components; callers name the spoke and a sending identity, never a provider credential | must | The site-form receiver sends through it with no Graph client of its own |
| F2 | Provider per spoke: `microsoft`, `google`, `relay`, later `acs`; chosen in fleet values | must | Chart renders refuse an unknown provider and a spoke with none |
| F3 | Microsoft provider: Graph `sendMail` with a dedicated Entra app per workload, application `Mail.Send`, Exchange Application RBAC to the named mailboxes; never the shared Outlook read app | must | Render test shows the service mounts `int--mail--<slug>--*`, not `int--outlook--<slug>--*`; the Outlook server's `mailWrites` is untouched |
| F4 | Google provider: Gmail API send with scope `gmail.send` only, JWT `sub` set to the named mailbox, same keyless delegation chain as `mcp-gmail` | must | Test reads the requested scope list and finds `gmail.send` only |
| F5 | Every message sets From on the spoke's domain, saves to Sent Items where the provider supports it, and carries an `X-Axle-Mail` header naming the workload | must | Header and Sent Items asserted in provider stubs |
| F6 | Recipient domain allowlist per workload (for example, form notifications only to the spoke's own domain) | must | Out-of-list recipient returns a policy error, nothing sent |
| F7 | SMTP bridge: in-cluster SMTP listener that routes by sender domain to the spoke's provider; modules keep their SMTP settings and point at the bridge | should (plan 2) | Books, Twenty, Planka, Keycloak send through it on a canary spoke; no relay secret on that spoke |
| F8 | Inbound adapters: Graph change notifications and Gmail watch on a spoke-owned mailbox, feeding the existing normalization and gateway hooks contract; the Mailgun route stays as the `relay` fallback | should (plan 3) | A message to `agent@<spoke domain>` reaches the gateway with the same JSON shape as today |
| F9 | Governed agent and employee sending only through the service's tool under the workspace grants | must | No other send path is reachable from a gateway tool policy |
| F10 | Pulse Admin shows, per spoke, the provider, sending mailboxes, consent and DNS state | could | Same pattern as the Teams package page |
| N1 | Audit line per message: workload, spoke, provider, decision, message id; never a body, subject, or address | must | Log fixture test |
| N2 | Layering: the service knows no tenant names; fleet holds providers, mailboxes, and allowlists | must | CI layering check |
| N3 | Workload identity federation on AKS and GKE where available, so the Microsoft and Google providers hold no client secret; Key Vault or Secret Manager through External Secrets for what remains | should | Enterprise chart profile references no `CLIENT_SECRET` key |
| N4 | Secrets stay write-only through the confirmed human route; agents never receive them | must | Unchanged platform rule |
| X1 | out of scope: self-hosting an outbound MTA for the managed service | | |
| X2 | out of scope: marketing or bulk mail, list management, unsubscribe handling | | |
| X3 | out of scope: moving the hub's own Mailgun account; it stays for hub platform mail on the managed service until the bridge exists | | |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D-A Hub mail service with a per-spoke provider slot | Yes (Casey 2026-10-19) | Per-feature sending paths: four already, none enterprise-ready |
| D-B Default provider for a spoke with a directory is that directory; `relay` only where there is none | Yes | Relay per spoke with a verified subdomain: one DNS step, but a vendor in every deployment and no Sent Items |
| D-C SMTP bridge in scope, as the second plan | Yes | Per-module provider settings: works, but leaves module config vendor-shaped and leaves the hub's Keycloak on the relay |
| D-D Azure Communication Services as the optional volume provider for enterprise spokes | Yes, not built until an enterprise needs it | ACS as the default for Microsoft spokes: a per-customer Azure resource and DNS work that small businesses do not need |
| D-E Agent and employee sending only through the governed tool | Yes | Enabling `mailWrites` on the Outlook read app: puts send authority on the read credential and the body in an agent turn |
| Sender for a workload | A shared mailbox on the spoke's domain named for the function (`contact@`, `billing@`, `agent@`), confirmed as a shared mailbox, never a person's account and never a `no-reply` name | Human account: self-sent mail, scope on a partner's mailbox, moves with staff. No-reply: Reply-To the counterpart is wanted |

## 7. Risks and guardrails

| Risk | Guardrail |
|---|---|
| A workload app gains more than its one permission | One Entra app or one DWD client per workload; the runbook forbids `Mail.Send` on the read app and forbids a legacy Application Access Policy on any shared app |
| Leaked sender credential mails customers as the firm | Recipient allowlist per workload (F6); form notifications only to the spoke's own domain; Sent Items copy shows every message |
| Exchange or Gmail per-mailbox limits reached | Audit counts per mailbox per day; the `acs` provider for the spoke that needs it |
| The ingest cron re-ingests platform-sent mail | `X-Axle-Mail` header and a subject tag; `mailCrmIngest` ignore rule keys on them |
| Managed-service spoke keeps a relay dependency | Only when it has no directory; the fleet value says so explicitly |

Rollback for any provider is the fleet value back to the previous provider; stored records and mailboxes are untouched.

## 8. Rollout and verification

1. **Plan 1, site form receiver** ([site-form-receiver-plan.md](../plan/site-form-receiver-plan.md)): the hub mail service with the Microsoft provider, lifted from the Outlook server's Graph code; the receiver is its first client. Tenant D first.
2. **Google provider**: Brightwire's consultation page leaves FormSubmit.
3. **Plan 2, SMTP bridge**: modules repointed one spoke at a time, Tenant A Energy as canary; Mailgun becomes hub-only on the managed service.
4. **Plan 3, inbound adapters**: agent addresses on spoke domains, specified by [spoke-email-channel.md](spoke-email-channel.md) v0.2 with [email-channel-outlook-plan.md](../plan/email-channel-outlook-plan.md) (Microsoft, first) and [email-channel-gmail-plan.md](../plan/email-channel-gmail-plan.md) (Google, second); the Mailgun route stays for `relay` spokes.
5. **Enterprise profile**: chart values example with no relay; render test for G3.

Verification per step is in its plan. The PRD-level check is G3: an enterprise render with no relay reference, and G2: one message per provider seen in the spoke's Sent Items.

## 9. Cost and operational considerations

One hub Deployment at the `mail-inbound` request size. Graph and Gmail calls use the spoke's existing directory. ACS, when used, is billed per message to the spoke's subscription. The managed service keeps its one Mailgun account for the hub and for `relay` spokes.

## 10. Sources

- `docs/runbooks/platform-mail.md`, `services/mail-inbound/README.md`, `services/mcp/outlook/README.md`, `services/mcp/gmail/README.md`
- `docs/prd/workspace-agent-capabilities-prd.md` §4.2, §8.2, §8.3
- `docs/prd/axle-platform-prd.md` (secrets), `docs/prd/model-matrix-prd.md` §2 (enterprise deployments)
- `charts/axle-spoke/values.yaml` (`mailCrmIngest`); `your-org/fleet-repo:hub/values.yaml`, `spokes/tenant-d/values.yaml`
- the first site-form plan, and the hub-admin seat review of it on 2026-10-18 and 2026-10-19

## 11. Changelog

- 2026-10-22: section 8 item 4 points at the spoke email channel PRD v0.2 and its two plans (no requirement change).
- 2026-10-19 v0.1: written from the review of an earlier change; D-A to D-E accepted by Casey the same day.
