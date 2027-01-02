# MSP access: what Brightwire can reach on a customer installation

How Brightwire, as the vendor and managed-service provider, works with a customer's own Axle installation (plan
section 4, "Cross-installation coordination"; plan unit 28 / A18; PRD F15). The customer decides every grant on this
page and can revoke each one without Brightwire's help.

The rule: one installation is one hub ([ADR-001](../adr/ADR-001-planes-and-identities.md),
[ADR-003](../adr/ADR-003-hub-spoke-contract.md)). Hubs never talk to each other through agent chat. The vendor
relationship runs through GitHub (code, releases, issues), an opt-in outbound installation status, and, only if the
customer grants it, a time-boxed hub-admin account. Brightwire has no Control API access to a customer hub.

## What never leaves the tenant

Without any grant on this page, Brightwire sees nothing of the installation. In particular these never leave the
customer's subscription and Microsoft 365 tenant:

- Tenant data: messages, documents, CRM and boards records, mailboxes, SharePoint content, RAG corpora and embeddings,
  agent memory, transcripts, backups.
- Prompts and completions: LiteLLM runs in the cluster and calls the customer's own Foundry resource; with the
  modified-abuse-monitoring exemption Azure stores no prompt content either.
- Credentials: every Key Vault (platform, admin, tenant vaults), the hub token, Entra client secrets, the GitHub App
  key Argo CD uses.
- Audit records and spend logs. The opt-in installation status (section 2) carries release and conformance results
  only.

What does flow, by design, is inbound: signed releases. The customer's `adopt-release` workflow pulls a release
manifest from the distribution registry, verifies it with Brightwire's public key and imports it by digest into the
customer's ACR ([Azure hub install](azure-hub-install.md) section 7). Nothing is pushed into the installation.

## 1. Issues: the vendor support channel (A18, planned)

Product problems go to the vendor as GitHub issues on `axle` (platform and generic packs under `packs/`), never as chat
between hubs.

Planned (plan unit A18, not built on 2026-10-24):

- A GitHub App with `issues: write` only, on those two repositories, installed per customer hub. It can open and
  comment on issues there and nothing else: no code, no pull requests, no access to the customer's repositories.
- Issue templates `customer-bug` and `customer-request` carrying the installation id, the release version, the
  component and an excerpt of the conformance report. Tenant data is forbidden in an issue and redacted by the tool.
- A governed `vendor_issue` tool (and `vendor_issue_status`) in the hub pack for the `main` and reliability personas;
  human hub admins file the same way through their hub's Axle MCP.
- On Brightwire's hub the support persona turns each new customer issue into a card on the product board and replies
  with the card reference. The release that fixes it names the issue in its notes; the customer hub adopts the
  release and closes the issue.

Until A18 ships, a customer hub admin files a deployment defect by hand. Diagnosis stays read-only, tenant data stays
out, and the fields are [How to report a deployment issue](hub-admin-kit-install.md#how-to-report-a-deployment-issue).

## 2. Installation status: outbound only (planned with A18)

Brightwire gets no Control API access to a customer hub: no role, no token, no inbound path (decided by Casey on
2026-10-24, card A18b; amends PRD D15, which had planned a token with `releases:read` and `telemetry:read`). Two facts
drove it. `telemetry:read` also opens the directive reads, whose text and results can quote tenant content, so even a
"telemetry only" token would reach more than health. And any inbound path means something in the customer's tenant
accepts Brightwire's traffic, so "what never leaves the tenant" would rest on configuration instead of code.

What Brightwire needs to know (which installations run which release, and whether it is healthy) comes the other way,
sent by the customer hub, if the customer turns it on. Planned design (A18; not built on 2026-10-24):

- Off by default; one fleet switch turns it on, and turning it off stops it. Uninstalling the A18 App also ends it.
- After each conformance run (each release adoption and the weekly run), the hub's reliability persona posts one
  comment to that installation's issue in a private Brightwire repository, through the same issues-only App as
  section 1. The installation is named by a random installation id, never by its hostnames or company name.
- The comment is one JSON block, `installation-status.v1`: installation id, template version, adopted release,
  profile, provider, the conformance result per check (name and PASS, FAIL or SKIP; no evidence text), Argo CD
  Applications total, Synced and Healthy counts, the time of the run.
- Never in it: hostnames, tenant slugs or names, people, e-mail addresses, spend, logs, evidence, directive or message
  text. The tool builds the payload from fixed fields only (an allowlist, not a redaction pass).
- Before sending, the exact payload is written to the hub's audit, so a hub admin can read everything that left.
- On Brightwire's hub, the support persona folds the comments into the product board: the release each installation
  runs and any FAIL, linked to the matching product issue.

Until it is built, nothing is sent: the issue channel (section 1) and the release notes are the whole vendor path.

## 3. Time-boxed hub-admin access

When an issue needs someone at Brightwire to look inside, the customer grants a person a hub-admin seat for a fixed
window and takes it back afterwards. A hub admin can read diagnostics and secret metadata, enter secret values and
decide requests ([identity and roles](../architecture/identity-and-roles.md)); grant it only for the time the work
needs.

Grant, by the customer's hub admin:

1. Invite the Brightwire person as a guest user in the customer's Entra tenant (Entra admin center → Users → Invite
   external user). Require MFA for guests through Conditional Access.
2. Add the guest to `axle-hub-admins` for the window. Terraform owns that group's members (`hub_admin_members`), so
   add the guest's object id there and apply, or use Entra's access reviews / Privileged Identity Management for
   groups with an end date if the customer licenses them. A member added in the portal is removed again by the next
   apply.
3. Record the grant (who, why, until when) on the issue.

On the guest's next sign-in, Keycloak's hub realm puts them in `hub-admins` from the Entra group claim; they reach
Argo CD, hub Pulse and the hub's Axle MCP with their own identity, and every action is audited under it.

Revoke, at the end of the window:

1. Remove the object id from `hub_admin_members` and apply (or let the PIM assignment expire).
2. The next sign-in drops `hub-admins`. Sessions already open end within the realm's limits (access token 5 minutes,
   SSO session 12 hours idle); to end them at once, sign the user out in Keycloak (hub realm → Users → the user →
   Sessions → Sign out) or delete the Keycloak user.
3. Remove the guest from the Entra tenant when no further work is planned.

The guest never gets Azure roles on the subscription, a Key Vault role or a member of `axle-aks-admins`; cluster work,
if any, is done by the customer's own admin while screen-sharing.

## 4. Who does what

| Action | Customer | Brightwire |
|---|---|---|
| Install, apply Terraform, run the workflows | yes | no |
| Adopt a release | yes (`adopt-release`) | publishes and signs it |
| File a product issue | yes (A18 tool or by hand) | triages, fixes, references it in the release |
| Turn the installation status on or off | yes | reads it when on |
| Grant a hub-admin seat | yes | asks for it on the issue |
| Read tenant data | the customer's own people | never |
