# Mail on Exchange Online (Azure installations)

Exchange Online as the mail provider of an Axle installation on Azure: the enterprise case of the
[tenant-mail PRD](../prd/tenant-mail-prd.md) (D-A, D-B: a spoke with a Microsoft directory sends and receives through
it; G3: an enterprise deployment has no relay vendor). The Brightwire cloud's Mailgun relay is
[platform mail](platform-mail.md); this page is what replaces it on a customer's tenant.

Status on 2026-10-24, in one table, because most of the mail path is decided but not built:

| Piece | State |
|---|---|
| Entra mail app per spoke (`<slug>/mail`), credentials in the tenant vault | built (A14, Terraform `modules/entra`) |
| Exchange Application RBAC on the listed mailboxes | built (`tools/azure/m365-post-consent.ps1`, human step 5) |
| Hub mail service with the Microsoft provider (Graph `sendMail`), first client the site form receiver | decided (PRD F1-F3, `docs/plan/site-form-receiver-plan.md` v0.2), not built |
| SMTP bridge for the self-hosted modules (Keycloak, Planka, Twenty, Books) | decided (PRD D-C, plan 2), not built |
| Inbound: a spoke-owned mailbox read by Graph change notifications | Spoke Pulse guided setup & verification control plane available (section 7); runtime activation remains gated on sidecar/mail-service qualification (`docs/plan/email-channel-outlook-contribution.md`) |
| SPF, DKIM, DMARC for a sending domain | not in Terraform; the sending domain is the customer's own (below) |
| Mail-to-CRM ingest from Outlook | built (spoke chart `mailCrmIngest`) |

## 1. The site-forms mail app

Per spoke with `entra_tenants.<slug>.mail = true`, Terraform creates the app `Axle site forms mail (<slug>)`:
single tenant, application permission `Mail.Send` declared but never admin-consented org-wide, no redirect URIs. Its
client secret, client id and tenant id land in the spoke's vault as `int--mail--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}`
(in-vault `int--mail--TENANT-ID`, and so on; `terraform output -json entra_key_vault_secrets` lists them). It is a
separate app from the Graph agent app (`<slug>/graph`), which reads and drafts mail but never sends: the PRD forbids
`Mail.Send` on the read app (F3). `Mail.ReadWrite` and `Calendars.ReadWrite` on that Graph app are declared and
are not tenant-wide grants. Exchange RBAC for Applications binds `Application Mail.ReadWrite` and
`Application Calendars.ReadWrite` to `graph_mailboxes`. The same post-consent script applies that scope. Do not
admin-consent those two roles for the organization.

```hcl
entra_tenants = {
  "example-tenant" = {
    hostname       = "example-tenant.axle.example.com"
    mail           = true
    mail_mailboxes = ["contact@example.com"]   # shared mailboxes the app may send as
  }
}
```

Use a shared mailbox named for the function (`contact@`, `intake@`, `billing@`) on the spoke's own domain, never a
person's mailbox and never a `no-reply` name (PRD section 6, "Sender for a workload").

Note: `int--mail--<slug>--*` is also the namespace of the hub's `mcp-mail` server (`FROM_ADDRESS`, `FROM_NAME`, the
Mailgun alias of `services/mcp/mail/README.md`). The keys differ, so they do not collide; `mcp-mail` is a Mailgun path
and has no place on an enterprise installation.

## 2. Exchange Application RBAC

`Mail.Send` without a scope would let the app send as any mailbox in the organisation. Instead, human step 5
(`m365-post-consent.ps1`, [Azure hub install](azure-hub-install.md) section 2) makes, per spoke:

- an Exchange service principal pointer for the mail app (`New-ServicePrincipal`);
- a management scope `axle-mail-<slug>` whose filter is `PrimarySmtpAddress -eq '<mailbox>'` for each listed mailbox;
- a role assignment `axle-mail-<slug>-send` of `Application Mail.Send` to the app on that scope.

No legacy Application Access Policy is used (it is app-wide; PRD section 7). Check it, in an Exchange Online
PowerShell session:

```powershell
Get-ManagementRoleAssignment -Identity axle-mail-<slug>-send | Format-List Role,App,CustomResourceScope
Test-ServicePrincipalAuthorization -Identity <service principal object id> -Resource contact@example.com
Test-ServicePrincipalAuthorization -Identity <service principal object id> -Resource someone.else@example.com
```

The first mailbox reports `Application Mail.Send` in scope, the second does not. The planned tenant diagnostic
`mail-send-probe` (site form receiver plan, SF13) will do the same check from Axle MCP. Adding a mailbox is a
Terraform change (`mail_mailboxes`), an apply, and a re-run of the script.

## 3. Graph send versus `platform--mail--SMTP_*`

Two kinds of senders, two paths:

| Sender | Protocol | Path on Exchange Online |
|---|---|---|
| Axle's own components (site form receiver, later agent and workflow mail through the governed tool) | Graph `POST /users/{mailbox}/sendMail` with the mail app's token | the mail app above, scoped by Application RBAC. Lands in the mailbox's Sent Items |
| Self-hosted modules: Keycloak, Planka, Twenty, Books (Akaunting) | SMTP only (`platform--mail--SMTP_HOST`, `_PORT`, `_USERNAME`, `_PASSWORD`, `_FROM`) | none yet: Exchange Online has retired basic-auth SMTP submission and the modules do not implement OAuth SMTP (PRD Q2) |

Note (2026-10-24, not decided): until the SMTP bridge (PRD D-C) exists, the modules have no Exchange Online path. The
install workflow reports `platform--mail--SMTP_*` as customer-supplied and never invents them
(`tools/migrate/mint-platform-secrets.sh`), and the charts leave mail off (`mail.enabled: false`). The PRD's options
are the bridge, which routes by sender domain to the spoke's provider, and Azure Communication Services Email
(D-D, the optional volume provider). Pointing the modules at an Exchange Online connector by IP address is not
evaluated in the PRD and not tested; do not configure it without a decision.

## 4. Module notification mail

What each module sends when mail is on, and where its settings come from: [platform mail](platform-mail.md),
"What sends mail, through what". On Azure the same `platform--mail--*` names live in the platform vault
(in-vault `platform--mail--SMTP-HOST` and so on, tag `axle-name` = the logical name) and reach the modules through
the same hand-off copies:

| Module | Sends | Reads |
|---|---|---|
| Keycloak (hub realm, every tenant realm) | password reset, invitations, required actions | hub `mail.*`; the realm bootstrap sets `smtpServer` on every realm |
| Boards (Planka) | notification e-mails for mentions, comments, moves | module `mail.*`; the hub's own boards read `platform--mail--*` directly (`mail.platformPrefix`) |
| CRM (Twenty) | invitations, password reset, verification | module `mail.*` |
| Books (Akaunting) | invoices, reminders, invitations | module `mail.*` |

With mail off, Keycloak keeps its realms' `smtpServer` untouched (no reset mails), Planka creates notifications in
the UI only, Twenty logs instead of sending and Akaunting writes mail to its log. Sign-in on an Azure installation is
Entra (`sso-only`), so Keycloak's own mails are rarely needed.

## 5. DNS for the sending domain

The delegated zone (`zone_name`, for example `axle.example.com`) carries the installation's hostnames only. The
Terraform `dns` module writes the edge records there and nothing for mail: no MX, SPF, DKIM or DMARC, and no
`_acme-challenge` either (cert-manager writes and removes those itself).

Mail is sent from shared mailboxes on the spoke's own domain, whose DNS the customer already runs for Exchange
Online (the `spf.protection.outlook.com` include, the two DKIM selector CNAMEs, DMARC). Nothing changes there for
Axle. If a customer wants to send from an address in the delegated zone, that zone needs those records too.

Note (2026-10-24, not decided): mail from the delegated zone is not designed; there are no `dns` module variables for
mail records. Raise it as a product issue ([MSP access](msp-access.md) section 1) if a customer needs it.

## 6. Tenant-side Outlook ingestion

Reading the firm's mail is separate from sending and already documented:

- Mail-to-CRM ingest: `charts/axle-spoke/README.md` "Mail -> CRM ingest (`mailCrmIngest`)" (provider `outlook`,
  nightly, ignore lists).
- The Outlook MCP server (read and drafts, sends only when `mailWrites` is on, which enterprise policy leaves off):
  `services/mcp/outlook/README.md`. Direct server-side attachment transfers to SharePoint (`outlook_save_attachment_to_sharepoint`) stream `file` attachments within the same tenant without passing bytes or upload URLs through model context (`docs/skills/spoke/outlook/SKILL.md`, `services/mcp/sharepoint/README.md`).
- Inbound agent addresses on the spoke's domain: `docs/prd/spoke-email-channel.md` and
  `docs/plan/email-channel-outlook-plan.md` (planned).

## 7. Spoke Pulse guided setup & verification

Spoke Pulse provides a guided per-spoke control plane for configuring and verifying the Outlook agent mailbox
described in [spoke-email-channel.md](../prd/spoke-email-channel.md) and
[email-channel-outlook-plan.md](../plan/email-channel-outlook-plan.md). Runtime activation remains gated on the
sidecar and mail-service qualification steps in
[email-channel-outlook-contribution.md](../plan/email-channel-outlook-contribution.md).

### Entry point and capability separation

In Spoke Pulse **Admin → Integrations**, each spoke displays an **Outlook agent email** card alongside **Microsoft
permissions**. Both are gated behind the `integrations` feature flag; hub mode does not expose these routes.

The card tracks agent email channel availability **separately** from calendar access, Inbox read access, and draft
access. Configuring, verifying, or disabling the agent mailbox does not alter those separate Outlook/Graph read
grants, and having calendar, Inbox read, or draft access does not make the agent email channel ready.

### Per-spoke identity, scoping, and multi-spoke isolation

To support multiple spokes in the same Microsoft organization without collisions, the guided setup scopes every
resource by spoke slug (for example `acme`):

| Resource | Naming / scope |
|---|---|
| Entra app identity | Dedicated per-spoke app `Axle Outlook agent email (<slug>)` (distinct from `<slug>/mail` and `<slug>/graph`) |
| Mailbox marker | `CustomAttribute1` set to `axle-email-channel-<slug>` on the shared mailbox (e.g., `agent@example.com`) |
| Exchange management scope | `axle-email-<slug>` restricted strictly to `PrimarySmtpAddress -eq '<mailbox>'` |
| Exchange RBAC role assignments | `axle-email-<slug>-readwrite` (`Application Mail.ReadWrite`) and `axle-email-<slug>-send` (`Application Mail.Send`) |
| Internal-only transport rules | `axle-agent-no-external-in-<slug>` and `axle-agent-no-external-out-<slug>` |

Before saving a binding, Pulse runs collision detection against other spokes and existing directory bindings
(enforced by a unique partial database index over active mailbox addresses). Adding, updating, or disabling a second
spoke in the same Microsoft organization never replaces or disables the first spoke's binding.

### Exchange Online PowerShell admin handoff (`1.0.0`)

The card generates a reviewable, versioned Exchange Online PowerShell script (`ScriptVersion: 1.0.0`) plus
equivalent manual instructions grouped into tenant-level prerequisites and per-spoke steps:

- **No admin credentials in Pulse:** The script uses Microsoft's interactive sign-in
  (`Connect-ExchangeOnline -Organization $ExpectedTenantId -ShowBanner:$false`). Pulse rejects credential-like
  fields (`clientSecret`, `password`, `token`, `bearer`, `cookie`, `accessToken`, `refreshToken`) and requires
  **Exchange Administrator** (plus **Privileged Role Administrator** or **Global Administrator** for Entra app
  verification) to run the handoff directly.
- **Tenant verification:** On startup the script checks that the signed-in Microsoft organization matches
  `$ExpectedTenantId` and aborts on mismatch.
- **Preview and confirmation:** The script declares `[CmdletBinding(SupportsShouldProcess = $true)]` so admins
  can preview every change with `-WhatIf` before applying, and prompts for explicit confirmation
  (`Type APPLY to continue`) unless `-AutoApprove` is passed.
- **Idempotent reruns and resume:** Safely re-runnable after partial execution. Depending on mode, it creates a
  new shared mailbox (`New-Mailbox -Shared`) or verifies an existing `SharedMailbox`, reminds the administrator to
  block Entra sign-in (`accountEnabled = false`), enables `MessageCopyForSentAsEnabled $true`, sets
  `CustomAttribute1` to `axle-email-channel-<slug>`, ensures the Exchange service principal pointer exists, creates
  or updates only `axle-email-<slug>` if its filter differs, creates the two role assignments if absent (and fails
  loudly if an existing assignment drifted), creates or updates the two transport rules, and runs positive (allowed
  agent mailbox) and negative (canary denied mailbox) `Test-ServicePrincipalAuthorization` checks.
- **Manual fallback:** Administrators who prefer not to execute the script can follow the ordered manual steps
  displayed in the same handoff panel, with each step tagged by scope and responsible actor.

### Read-only verification (`Verify setup`)

The **Verify setup** action performs read-only checks across five domains without modifying Microsoft 365 state:

| Check domain | What it verifies |
|---|---|
| `mailbox_identity` | Configured SMTP address, cross-spoke collisions, and (via Graph) object ID, `mail`, `accountEnabled`, and `userType`. |
| `access_boundaries` | Dedicated per-spoke app/service principal (no collision with another spoke or general `graph`/`outlook` app), absence of additive org-wide `Mail.*` Graph app role grants (`Mail.Read`, `Mail.ReadWrite`, `Mail.Send`, `Mail.ReadBasic`, `Mail.ReadBasic.All`), and allowed-mailbox positive vs. canary denied-mailbox negative probes. |
| `mail_flow_rules` | Presence and active state of `axle-agent-no-external-in-<slug>` and `axle-agent-no-external-out-<slug>`. |
| `inbound_subscription` | Active Graph change-notification subscription and delta sweep posture for the mailbox. |
| `governed_reply_path` | Governed reply binding and runtime consumer configuration (`EMAIL_TURN_BINDINGS`, `EMAIL_TURN_CONSUMER=sidecar`). |

Each check returns one of five distinct statuses:

| Status | Meaning | Next action & responsible actor |
|---|---|---|
| `passed` | Requirement verified. | No action needed (`none`). |
| `pending_propagation` | Exchange RBAC or transport-rule update has not propagated to Graph yet (allow up to 2 hours). | Wait and re-run **Verify setup** (`spoke_admin` or `microsoft_admin`). |
| `missing_privileges` | Read-only probe received HTTP 401/403 or lacks the required Graph/Exchange read permission. | Grant the read permission or verify directly in Microsoft 365 (`microsoft_admin`). |
| `unavailable` | Probe backend, Graph, Exchange, or runtime dependency is unconfigured or unreachable. | Check hub configuration and connectivity, then retry (`hub_admin`). |
| `action_required` | Misconfiguration, collision, additive org-wide `Mail.*` grant, missing rule, or failed positive/negative probe. | Follow the check's `nextAction` to fix the issue, then re-run **Verify setup** (`spoke_admin`, `microsoft_admin`, or `hub_admin`). |

All stored and displayed check outcomes are sanitized: no email subjects, message bodies, tokens, passwords, or
credentials are included.

### Activation, disable, and `Ready` gating

- **Explicit lifecycle actions:** Production activation and per-spoke disable are explicit `spoke-admin` actions.
  Disabling a spoke affects only that spoke's binding; changing the mailbox address or app identity resets prior
  verification and live round-trip state.
- **Strict `Ready` gate:** The card shows `Ready` **only** when the spoke has no collision, all verification checks
  pass, `activationState` is `enabled`, and a **server-verified** live synthetic round-trip acceptance check has
  passed. Microsoft sign-in, copying the PowerShell script, or saving a draft is never sufficient, and `Ready`
  cannot be self-attested from Pulse (client-supplied booleans are rejected with `400`).
- **Hub probe configuration (optional, fail-closed):** Control API wires live probes through HTTPS-only URLs
  (`OUTLOOK_EXCHANGE_PROBE_URL`, `OUTLOOK_SUBSCRIPTION_PROBE_URL`, `OUTLOOK_MAIL_SERVICE_URL`,
  `OUTLOOK_ROUND_TRIP_VERIFIER_URL`) with an optional rotating bearer token file (`OUTLOOK_PROBE_BEARER_FILE`).
  Until a probe is configured, its domain reports `unavailable`; until `OUTLOOK_ROUND_TRIP_VERIFIER_URL` is
  configured, `POST .../round-trip` returns `503`. Negative boundary verification and activation require a
  distinct `canaryDeniedMailbox` address, and all remote probe endpoints and the round-trip verifier must echo
  `{ slug, tenantId, appId, servicePrincipalObjectId }` plus their bound mailbox/rule identifiers:
  `OUTLOOK_EXCHANGE_PROBE_URL` echoes probed mailbox `target` (or `resource`/`mailbox`) alongside `inScope` and
  `mailboxAddress`/`inboundRuleName`/`outboundRuleName` for mail-flow rules; `OUTLOOK_SUBSCRIPTION_PROBE_URL`
  and `OUTLOOK_MAIL_SERVICE_URL` echo `mailboxObjectId`; `OUTLOOK_ROUND_TRIP_VERIFIER_URL` echoes
  `mailboxAddress` and `mailboxObjectId`. Remote probe and verifier free-text fields and
  error bodies are discarded rather than stored or displayed. Pre-existing unmanaged `EMAIL_TURN_BINDINGS`
  without an `outlook_agent_mailboxes` row remain compatible unless `OUTLOOK_AGENT_MAILBOX_REQUIRE_ACTIVATION=true`
  or per-binding `"requireActivation": true` is set; managed rows always enforce activation and all 5 passing checks.
- **Required live synthetic round-trip evidence (server-verified):**
  1. Single inbound turn admitted on the intended spoke (`inboundTurnOnIntendedSpoke`).
  2. Specialist delegation executes under the forwarder's authority (`specialistUnderForwarderAuthority`).
  3. Reviewer approves before reply submission (`reviewerApproved`).
  4. Exactly one threaded reply appears in the original thread and in Sent Items (`singleReplyInOriginalThreadAndSentItems`).
  5. Blocked review yields no reply (`blockedReviewYieldedNoReply`).
  6. Duplicate Graph notification is suppressed (`duplicateNotificationSuppressed`).
  7. Second-spoke isolation is verified (`crossSpokeIsolationVerified`).
