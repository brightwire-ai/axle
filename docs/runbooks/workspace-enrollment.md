# Workspace pilot enrollment and reset

Applies to Tenant F (Google) and Tenant C (Microsoft), then to other spokes using the
same enrollment contract. Implements the foundation of the [plan](../plan/workspace-agent-capabilities-plan.md).
No customer content, human account or unrelated integration is part of a reset.

## State and prerequisites

Enrollment progresses through planned, credentials provisioned, native permissions verified,
Axle authorization verified, then capability-specific ready. A synchronized Secret or successful token
exchange is not readiness. The current planner outputs only planned; the gateway's v1 Workspace gate
allows only `connection.inspect` diagnostics. All content/action operations remain denied for opted-in
tenants until resource-aware adapters and restricted-memory authorization are implemented.

Record the provider tenant/customer ID, verified domains, approved roots, employee selection/exclusions,
retention and controlled test identities in fleet configuration. Keep credentials in Secret Manager.
Generate the exact manifest with [enroll.py](../../tools/workspace/enroll.py). Store the fingerprint next
to permission-probe evidence. Do not add scopes for future milestones.

## Recoverable inventory

1. Inventory Axle app/service-account IDs, DWD OAuth client IDs, grants, Shared Drive memberships,
   site assignments, Exchange role/scope assignments, credential secret version IDs and active consumers.
   Store identifiers and grant metadata, never secret values or business content.
2. Identify shared dependencies. Tenant C's existing Graph app is also used by Teams; replacing
   Outlook/SharePoint must not revoke that app or its secret wholesale. The live organization endpoint
   identifies tenant `3aaae888-bfdf-4d67-8336-67db0e27d1c3` as Tenant C; historical notes calling it
   Brightwire's tenant are stale. Native broad grants were confirmed on 2026-09-28.
3. Contain access through the gateway while replacing identities. Record the previous configuration and
   a known-safe rollback. Rollback must not silently restore unrestricted private-data access.
4. Create replacement identities and test them before retiring exact old grants. Revoke only inventoried
   grants with no remaining consumers. Preserve customer mail/documents; delete only named disposable
   test resources created for this enrollment, after their evidence has been captured.

## Google bootstrap

Use Axle-hosted keyless service accounts. Create one identity per generated role; grant the runtime
service-account impersonation only for that exact identity. Do not export private keys. Record each
OAuth client ID and enabled API. A Workspace super-admin authorizes only the generated DWD scopes for
directory/mail/calendar identities. DWD scopes constrain APIs, not the set of impersonated people, so
the credential broker must enforce the approved subject roster before every token exchange.

The document reader needs no employee mailbox and no DWD: add it, or a managed group containing it,
as reader to each approved Shared Drive root. One inherited container grant replaces manual per-folder
sharing. Verify the customer's sharing policy permits the chosen service identity/group. If it does not,
leave setup incomplete and use a separately designed delegated-reader enrollment; do not silently grant
domain-wide Drive authority. Existing My Drive trees need a separately approved migration to Shared
Drives or an explicit provider-specific enrollment extension.
That `reader` grant is this isolated reader. A spoke whose agents write files follows the separate
baseline: the Drive service account is `writer` on each enrolled Shared Drive or folder, and
domain-wide delegation is limited to the Gmail scopes the manifest turns on
([ADR-014](../adr/ADR-014-google-workspace-spoke-baseline.md),
[runbook](google-workspace-spoke-baseline.md)). The enrolled targets for that baseline
are the Secret Manager value `int--workspace-grant--<slug>--CONFIG`, not a fleet file.
The reader command refuses delegation, so it stays pointed at the reader account.

The reusable [Google enrollment command](../../tools/workspace/README.md#google-document-reader-provisioning)
preflights approved roots and reconciles reader membership without notifications.
The connector’s `shared-drive-reader` authentication profile enforces keyless, non-delegated,
read-only OAuth tokens. Customer sharing restrictions are never relaxed automatically.

Using dedicated test accounts/resources, prove one allowed root/subject succeeds and one outside the
selection is denied by Axle. Prove the credential has no write/send authority, revoke a grant and measure
loss of access. For DWD, record that subject restriction is enforced by Axle, not natively by Google.
Mailbox licenses and agent email provisioning are later capabilities; Phase 1 does not require them.

References: [DWD authorization](https://developers.google.com/identity/protocols/oauth2/service-account),
[Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes),
[Drive membership](https://developers.google.com/workspace/drive/api/guides/manage-sharing).

## Microsoft bootstrap

Create dedicated Entra applications/service principals for the generated roles in the verified customer
tenant. Prefer certificate/federated credentials supported by the runtime adapter; do not put client
secrets in generated manifests. An Entra administrator must authorize application setup and consent;
Exchange administrative access is separately required for scoped mailbox grants.

The SharePoint adapter supports keyless Google-to-Entra federation through
`FEDERATED_GSA_EMAIL` (mutually exclusive with `CLIENT_SECRET`). Use the repeatable
[document enrollment command](../../tools/workspace/README.md#microsoft-document-reader-provisioning)
for native setup; federation binds the numeric service-account ID, not its email.

For documents, consent `Sites.Selected` and assign `read` to the reader on each approved site. Consent
alone gives no selected-site access. Keep the bootstrap permission used to manage assignments out of
the runtime reader identity. Use separate sites for work and reference scopes when writes are introduced.
That `read` grant is this isolated reader. A spoke whose agents save Excel or Word follows the separate
baseline: one application, `Sites.Selected`, and `write` on each enrolled site
([ADR-013](../adr/ADR-013-microsoft-spoke-entra-baseline.md),
[runbook](microsoft-365-entra-baseline.md)). The enrolled-site list for that baseline
is the Secret Manager value `int--m365-grant--<slug>--CONFIG`, not a fleet file.
The reader command refuses a `write` role, so it stays pointed at the reader application.

For mail/calendar, register the Entra enterprise service principal in Exchange with `New-ServicePrincipal`
using its service-principal object ID, not its app-registration object ID. Define a resource scope or
administrative unit for the selected eligible mailboxes. Assign only the manifest's
`Application Mail.Read` / `Application Calendars.Read` roles. Test with
`Test-ServicePrincipalAuthorization -Identity <app-id> -Resource <controlled-mailbox>` for included and
excluded mailboxes, then make real Graph probes using disposable data. Inspect Entra grants separately:
Exchange's test does not account for additive unscoped Entra permissions. Allow for propagation and
verify actual denial before marking the connection ready.

The current shared Tenant C credential has broad mail, calendar, directory, site and file grants;
do not reuse it as the standardized reader. It does not carry app-registration administration permission.
Preserve Teams while migrating the document/mail/calendar consumers to their new identities.

References: [Exchange Application RBAC](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac),
[selected site permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview).

## Diagnostic gate and evidence

Set hub `governedGateway.workspaceCapabilities: [connection.inspect]` and each pilot's `workspace`
policy (version 1, enabled, unique revision, connections and actors). A connection records provider,
immutable provider tenant ID and setup/ready/disabled state. An actor records kind, connection IDs,
`diagnostics` purpose and `connection.inspect` capability. Both hub and actor grants must allow the call.
An empty actor map or `enabled: false` stops all Workspace access, including legacy tenant tokens.

Only a hub credential may POST the exact context to `/api/tenants/<slug>/workspace-token`:

```json
{"version":1,"actor":"enrollment","kind":"workload","connection":"provider","purpose":"diagnostics","revision":"r1"}
```

Tokens use a separate `axle-workspace-gateway` audience so older gateways reject them during rollout.
They last at most five minutes and bind one tenant/actor/connection/purpose/revision. The gateway
checks current grants for each request. Bootstrap minting does not validate native readiness or activate
an actor: gateway policy remains authoritative. Tenant tokens cannot request Workspace authority.
Human/workload self-service exchange is not implemented by this bootstrap endpoint.

Use a stateless POST to `/mcp/<server>` with one `tools/call`, an ID, exact diagnostic name and empty
arguments. Supported diagnostics: `gmail_status`, `gdrive_status`, `outlook_whoami`, `sharepoint_status`.
Batch/protocol/session requests, path/query variants and all content/write operations fail closed.
Diagnostic tokens cannot call unrelated servers. Existing tool policy and persona roster checks still
apply. Status reports configuration; it does not prove native permissions.

For each pilot record successful diagnostics plus denied legacy-token, wrong-connection, wrong-actor,
stale-revision, disabled-connection and content-call probes. Record request IDs and audit decisions,
not tokens or message bodies. Invalid tenant Workspace policy denies that tenant's managed servers.
Unreadable whole-policy files make the gateway unavailable rather than retaining stale authority;
file checks run each second, plus Kubernetes ConfigMap propagation time. Measure that end-to-end
delay before claiming the PRD revocation SLO. No live revocation SLO has yet been established here.
