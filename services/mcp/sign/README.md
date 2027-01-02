# Sign MCP server

Tenant-scoped Documenso v2 document tools, reached through the governed gateway and the
spoke's `sign-<persona>` clients. No engineering persona or shell is needed.

`sign_list_documents`, `sign_get_document`, `sign_get_status` are read tier;
`sign_create_document`, `sign_replace_pdf`, and `sign_add_field` are write tier;
`sign_add_recipient` and `sign_distribute` are identity tier and go through gateway approval.
Only one PDF per create, up to 10 MB. Prefer server-side `driveFileId`; inline `pdfBase64` requires the original `sourceSha256`. See [exact source transfer and draft repair](TRANSFER.md). Existing `gdrive_download_file`
returns allowlisted PDF bytes, so no new Drive identity or URL fetching is needed.

Writes require `confirmed: true`. `sign_distribute` with `EMAIL` also requires `emailRequested: true`.
Those fields are the calling persona's intent markers, not the control: gateway approval is what
gates adding a recipient and distributing. The sign-module skill still requires conversation
confirmation before creation and a fresh approval after readback before distribution. `NONE` is
the distribution default. All signers need signature fields and the document must be DRAFT before
distribute. There are no bulk, delete, automatic retry or signing-link tools.

Responses use positive projections; raw response/error bodies, recipient tokens, signing URLs
and API tokens never pass through MCP. Distribution/status return only id and status. No
upstream URLs are caller-configurable. Upstream redirects are refused. Body and timeout
errors are generic, so operators inspect service health/configuration without exposing payloads.

## Configuration

- `MCP_TENANT_CREDS_DIR`: mount files `<slug>__DOCUMENSO_API_TOKEN`, read per request.
- Local env fallback: `SIGN__<SLUG>__DOCUMENSO_API_TOKEN` (hyphens become underscores).
- `DOCUMENSO_URL_TEMPLATE`: defaults to `http://documenso.spoke-{slug}.svc.cluster.local:3000`.
- `AXLE_TENANT_PUBLIC_KEY_FILE` / `AXLE_TENANT_PUBLIC_KEY`: verify the gateway's tenant/persona
  signatures. Without a key, identity relies on the standard MCP NetworkPolicy, as other servers do.

The hub chart uses the existing `tenant--<slug>--DOCUMENSO_API_TOKEN` slot for Sign instead
of creating a duplicate `int--sign--...` credential. Terraform's `mcp_servers` entry `sign`
creates the standard mcp-sign identity and a secretAccessor condition restricted to
`tenant--*--DOCUMENSO_API_TOKEN`. No secret values are committed or provisioned here.
Only this MCP server mounts the token; spoke personas do not receive it.

The governed gateway allows 15 MB request bodies on `/mcp/sign` for base64 + JSON framing;
other integrations retain their existing limit. Release **both** images together.

## Verification and release

`npm ci && npm run build && npm test` exercises the pending Drive-bytes -> one PDF -> signer
-> page-3 signature field -> readback -> NONE flow against mocked upstream calls only.
The actual Documenso instance is never contacted in tests. These document endpoints are still
in the upstream v2 OpenAPI, although newer upstream docs recommend envelopes. Do not silently
migrate numeric document IDs to envelope IDs. Source contracts:
[create](https://github.com/documenso/documenso/blob/main/packages/trpc/server/document-router/create-document.types.ts),
[recipient](https://github.com/documenso/documenso/blob/main/packages/trpc/server/recipient-router/schema.ts),
[field](https://github.com/documenso/documenso/blob/main/packages/trpc/server/field-router/schema.ts),
[distribute](https://github.com/documenso/documenso/blob/main/packages/trpc/server/document-router/distribute-document.types.ts).

After human merge (ADR-006), build/sign published images using the repository release process.
In a follow-up fleet PR, pin the released `mcp-sign` and governed-gateway digests, enable
`mcp.servers.sign`, and pin the rebuilt tenant-example pack (spoke-base 0.4.75,
tenant-example 0.1.79). The axle-hub and module-documenso chart pins must include this change (module ingress admits mcp-sign). The platform egress rule in fleet must also sync. Apply the reviewed Terraform
identity change with `sign` in mcp_servers; no secret-value changes are needed. Sync the reviewed
fleet changes, restart the Brightwire gateway to refresh pack policy/client discovery, then
verify all 15 personas list `sign-<id>__sign_*` tools and each can call `sign_list_documents`.
Do not use a write as the deployment smoke test.
