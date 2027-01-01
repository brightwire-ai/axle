# mcp-gdrive (MCP server package)

Google Drive, Docs, Sheets and Slides for a tenant's Google Workspace spoke, **inside an
allowlisted folder**: everything a person does with a file there, within the Workspace
governance policy (spoke document capabilities, Casey 2026-10-08). Agents read (Google files
and Word, Excel, PowerPoint and PDF files stored in Drive), create, edit in place, format,
rename, move, copy, upload, export, comment, list versions, delete to Trash and share
internally. Package contract: `tools.yaml` (tiers `read` and `write`; no destructive tool, PRD 14):

- **Delete is Drive Trash.** `gdrive_trash` needs the item's exact name (`confirmName`), never
  trashes an allowlisted root, and is restorable for 30 days (`gdrive_restore`, or any person
  with access). Nothing purges Trash or deletes permanently (Workspace PRD F23). Deleting text,
  rows, tabs or slides inside a file is an edit (version history restores it), and the last tab
  or slide is never removed.
- **Sharing is internal-only.** `gdrive_share` grants reader, commenter or writer to people,
  groups or a whole domain inside `mcp.servers.gdrive.tenantPolicy.<slug>.internalDomains`
  (exact domain or a subdomain; `src/tenant-policy.ts`). One external recipient refuses the whole
  call before any Drive write; no tenant policy or an empty list refuses every share. Never
  "anyone with the link", never owner or organizer. `gdrive_unshare` never removes the owner, an
  organizer, an inherited grant or the agents' own access. The tool declares
  `effects.principals: [recipients]`, so the governed gateway's org-domain guards see it too.
- **Optional default domain share.** `DEFAULT_SHARE_DOMAIN` (hostname, not an email or URL) makes
  `gdrive_create_doc`, `gdrive_sheet_create`, `gdrive_slides_create` and `gdrive_create_folder`
  call Drive `permissions.create` after the file exists (`type=domain`, `allowFileDiscovery=false`,
  `sendNotificationEmail=false`). `DEFAULT_SHARE_ROLE` is `reader`, `commenter` or `writer`
  (default `writer`). The domain must be one of that tenant's `internalDomains` (or a subdomain);
  a missing policy, an external domain, a malformed domain or a role without a domain fails the
  tenant closed before any Google call. Unset means no extra Drive call. A failed share is a
  warning and the create still returns the file. `GDRIVE_DEFAULT_SHARE_DOMAIN` /
  `GDRIVE_DEFAULT_SHARE_ROLE` are an optional server-wide fallback used only when the tenant
  domain key is unset; a malformed value refuses process start. The domain and role are not
  secrets: the create result and the mutation log include them.
- **Edits are conflict-checked.** Docs and Slides edits send `writeControl.requiredRevisionId`
  (the revision just read, or the caller's), so a concurrent human edit is refused, never
  overwritten (PRD F22).

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's Google identity and folder allowlist (`credsFor()`);
  a tenant missing its identity or its allowlist fails closed with an `isError`
  result naming the missing Secret Manager entry.
- Credentials: `int--gdrive--<slug>--<KEY>`, synced by the per-server
  SecretStore (KSA `mcp-gdrive`, IAM prefix `int--gdrive--`) into
  `/etc/mcp/tenants/<slug>__<KEY>` as optional projected Secrets, read at
  request time and never returned or logged (`scrubText`, `redactSecrets`,
  `describeCreds` is the only shape a tool prints):
  | Key | Meaning |
  |---|---|
  | `SERVICE_ACCOUNT_JSON` | A Google service-account key file. Mode `service-account-key`: the server signs the OAuth assertion locally (RS256, `node:crypto`). |
  | `DWD_GSA_EMAIL` | Keyless alternative (as `mcp-gmail`): the pod's Workload Identity signs the assertion as this service account through IAM Credentials `signJwt`; no key exists anywhere. Mode `keyless-dwd`. When both are set the key wins. |
  | `DWD_SUBJECT` | Optional. The Workspace user the assertion impersonates (domain-wide delegation, `sub` claim). Without it the token is the service account's own, so the folder must be shared with the service account. |
  | `FOLDER_ALLOWLIST` | Required. CSV of Drive folder ids (or folder URLs) whose subtrees the tenant's agents may read and write. A tenant without it is **not configured**. |
  | `DEFAULT_SHARE_DOMAIN` | Optional. A hostname such as `example.com`, and it must be one of the tenant's internal domains. When set, creates call Drive `permissions.create` afterwards. Unset means no extra Drive call. |
  | `DEFAULT_SHARE_ROLE` | Optional. `reader`, `commenter` or `writer`. Default `writer`. A role without a domain fails the tenant closed. |
  | `MEET_ORGANIZERS` | Optional for Drive. CSV of Workspace emails the Meet transcript tools may impersonate. Missing, empty or malformed leaves Drive working and fails those tools closed. |
- Allowlist enforcement (`drive.ts`): every file argument is resolved to metadata
  and walked up its `parents` (breadth-first, `GDRIVE_MAX_DEPTH` hops, default
  16) until an allowlisted folder id is met; otherwise the call is refused
  **before** any content read or Drive write with a message naming
  `int--gdrive--<slug>--FOLDER_ALLOWLIST`. `gdrive_search` runs Drive's
  `fullText contains` for the identity and drops every hit that does not resolve
  to an allowlisted root (Drive's `in parents` matches direct children only).
  Trashed files are out of scope.
  A Shared Drive's id works as an allowlist root (its root folder has the drive's
  id); list and search use `corpora=allDrives` so Shared Drive content is included.
- Auth chain per tenant, cached until `exp-60s` (`google-auth.ts`):
  claims `{iss: service account, sub: DWD_SUBJECT (when set), scope, aud: token URL, iat, exp: +3600}`;
  assertion signed locally (key mode) or by `iamcredentials …:signJwt` with the
  pod's metadata token (keyless); `POST oauth2.googleapis.com/token`
  (`jwt-bearer`). A 401/403 or `unauthorized_client` is answered with the hint
  that the platform identity lacks `iam.serviceAccounts.signJwt`, that
  domain-wide delegation is not authorized for the client id (Drive scope), or
  that the folder is not shared with the service account.
- Scopes: `GDRIVE_SCOPES` (default `https://www.googleapis.com/auth/drive`) may
  only name Drive/Docs/Sheets scopes (`drive`, `drive.file`, `drive.readonly`,
  `documents`, `documents.readonly`, `spreadsheets`, `spreadsheets.readonly`);
  the server refuses to start otherwise. Docs and Sheets API calls accept the
  Drive scope, so the default needs no extra domain-wide delegation grant.
- Writes: `GDRIVE_WRITES_ENABLED` (default `true`) is the kill switch for the
  four write tools (checked before credentials). Text caps:
  `GDRIVE_MAX_WRITE_CHARS` (200000) on input, `GDRIVE_MAX_DOC_CHARS` (100000)
  on `gdrive_get_doc` output (`textTruncated`), `GDRIVE_MAX_RESULTS` (50) page size.
- Egress: `metadata.google.internal` (keyless mode, in-cluster),
  `iamcredentials.googleapis.com`, `oauth2.googleapis.com`,
  `www.googleapis.com` (Drive v3), `docs.googleapis.com` (Docs v1),
  `sheets.googleapis.com` (Sheets v4), `slides.googleapis.com` (Slides v1),
  `meet.googleapis.com` (Meet v2) — the
  platform `internet:443` baseline.
- Env: `GDRIVE_SCOPES`, `GDRIVE_WRITES_ENABLED`, `GDRIVE_MAX_RESULTS`,
  `GDRIVE_MAX_DOC_CHARS`, `GDRIVE_MAX_DOWNLOAD_BYTES` (25 MiB), `GDRIVE_MAX_WRITE_CHARS`, `GDRIVE_MAX_DEPTH`,
  `GCE_METADATA_URL`, `GOOGLE_IAMCREDENTIALS_BASE`, `GOOGLE_OAUTH_TOKEN_URL`,
  `GDRIVE_API_BASE`, `GDOCS_API_BASE`, `GSHEETS_API_BASE`, `GSLIDES_API_BASE`,
  `GDRIVE_UPLOAD_API_BASE`, `GMEET_API_BASE` (endpoint overrides for tests), `GDRIVE_MAX_CELLS`
  (10000: cells per Sheets read or write), `GDRIVE_MAX_UPLOAD_BYTES` (10 MiB:
  `gdrive_upload_file` and `gdrive_export`), `GDRIVE_MAX_OPERATIONS` (50 per
  `gdrive_sheet_update` / `gdrive_slides_update`),
  `GDRIVE_DEFAULT_SHARE_DOMAIN` / `GDRIVE_DEFAULT_SHARE_ROLE` (optional server-wide
  fallback, used only when the tenant domain key is unset; a malformed value refuses
  process start), `MCP_TENANT_POLICY_DIR`
  (chart-mounted `<slug>.json`; local runs use `GDRIVE_TENANT_POLICY__<SLUG>`),
  `MCP_TENANT_CREDS_DIR`, `AXLE_TENANT_PUBLIC_KEY_FILE`, `PORT`. Local
  runs/tests may use `GDRIVE__<SLUG>__<KEY>` instead of the directory.
- Tools: `gdrive_status` (no upstream call; canary smoke tool: identity mode,
  service account, subject, folder ids, writes flag), `gdrive_list_folder`
  (direct children; defaults to the first allowlisted folder; `trashed: true`
  lists its Trash), `gdrive_get_doc` (Google Docs and Slides as text, Sheets as
  CSV of the first tab, Word/Excel/PowerPoint/PDF stored in Drive extracted
  in-process by `office-text.ts`, ported from mcp-sharepoint; scanned PDFs and
  images answer metadata and a note), `gdrive_download_file` (bounded binary
  download; Sheets and Slides export as XLSX/PPTX), `gdrive_search`; `gdrive_create_doc` (Google Doc in an
  allowlisted folder, optional initial body), `gdrive_append_doc` (new
  paragraphs at the end of a Google Doc), `gdrive_create_folder`,
  `gdrive_comment` (unanchored Drive comment), `gdrive_get_file` (metadata of
  any file in scope, no content).
- Files (`files.ts`): `gdrive_trash`, `gdrive_restore`, `gdrive_rename`,
  `gdrive_move` (both ends in the allowlist, never a folder into itself),
  `gdrive_copy` (`convertToGoogle` turns Word/Excel/PowerPoint/CSV into an
  editable Google file), `gdrive_upload_file` (new file from text or base64, or
  `fileId` to replace a stored file's content; the old content stays a
  version), `gdrive_export` (Google file to docx/xlsx/pptx/pdf/csv/txt/md as a
  new file), `gdrive_list_revisions`, `gdrive_share`, `gdrive_list_permissions`,
  `gdrive_unshare`, `gdrive_list_comments`, `gdrive_comment_reply` (reply,
  resolve, reopen).
- Docs in place (`docs-edit.ts`, `brand-profile.ts`): `gdrive_doc_outline` (headings + revisionId),
  `gdrive_doc_section` (replace / delete / append_to / insert_before /
  insert_after a section addressed by its heading text; markdown or plain),
  `gdrive_doc_replace_text` (exact text, `''` deletes, optional
  `expectedCount`), `gdrive_doc_apply_brand` (restyle an existing Doc in
  place: named-style fonts and colors, table header fill and borders, optional
  header logo; the same doc id comes back and body text is not rewritten),
  `gdrive_doc_insert_image` (a PNG, base64 and at most
  2 MiB, inserted directly below a heading; only PNG — anything else is
  refused before any Drive write). The image is uploaded as a stored file in
  the document's folder inside the allowlist, granted a transient link-only
  "anyone with the link" reader permission on the uploaded PNG only — never
  on the document — so Docs' `insertInlineImage` can fetch the Drive URI,
  and that permission is deleted again on every exit path, success or error,
  so no public file is left behind; the inserted image survives the revoke.
  Without `DEFAULT_SHARE_DOMAIN` the tool fails closed before any Drive write.
- Slides (`slides.ts`): `gdrive_slides_create` (slides with layout, title, body,
  speaker notes), `gdrive_slides_read` (slide and element ids, text, notes),
  `gdrive_slides_update` (add, delete, move, duplicate slides; replace text; set
  a text box; set notes; delete an element). The Slides API accepts the default
  Drive scope, so no new delegation grant is needed.
- Sheets (`sheets.ts`, plan GW06): `gdrive_sheet_create` (created through Drive
  in an allowlisted folder, optional tabs with header rows),
  `gdrive_sheet_read` (A1 range, `valueRenderOption`, capped at
  `GDRIVE_MAX_CELLS` with `truncated`; without a range it lists the tabs),
  `gdrive_sheet_write` (overwrite an A1 block), `gdrive_sheet_append` (rows
  after the table), `gdrive_sheet_add` (a new tab), `gdrive_sheet_update` (one
  atomic batch of clear, insert/delete rows and columns, add/rename/delete tab
  with `confirmTitle`, format, find/replace, sort, freeze, auto-resize). Values
  are `USER_ENTERED`, so formulas pass through as strings. Every spreadsheet id
  walks the allowlist before any Sheets call; ranges are validated A1; the
  kill switch stops every write.
- Document bodies (`docs-markdown.ts`, plan GW05): `format: markdown` (the
  default) renders headings (`#` TITLE, `##` HEADING_1, `###` HEADING_2,
  deeper HEADING_3), one paragraph per line, nested bullet and numbered lists,
  bold, italic, strikethrough, inline code, http(s)/mailto links, pipe tables
  (header row bold), `---` rules, `>` quotes and fenced code into Docs
  structure; `format: plain` inserts the text as-is. Images, HTML and brand
  styling are not rendered: the result's `warnings[]` says so and the text
  stays. One `batchUpdate` writes the text and styles, applying the
  index-shifting requests (bullets, tables) highest index first; a body with
  tables then costs one `documents.get` and one fill `batchUpdate`, whose cell
  indices come from Docs. `GDRIVE_MAX_WRITE_CHARS` applies to the input and to
  the rendered text.

Tests run against a fake Google on 127.0.0.1 (`src/test/fake-google.ts`:
metadata, IAM `signJwt`, OAuth exchange verifying real RS256 assertions, Drive
v3 and Docs v1 over the recorded fixture `src/test/fixtures/drive-v3.json`,
with a structural Docs body in `src/test/fake-docs.ts` that applies
`batchUpdate` requests with Docs index semantics and refuses invalid ranges);
`src/test/docs-markdown.test.ts` pins the renderer's exact request lists;
they cover both identity modes, the allowlist (write outside refused before any
write, read outside refused before any export), tenant isolation (alpha never
mints beta's identity nor reads beta's documents), the kill switch and secret
scrubbing. No network.

```bash
npm ci && npm run build && npm test
```

Operator wiring (hub chart `mcp.servers.gdrive`, fleet `hub/values.yaml`,
tenant secrets, Drive folder, DWD): `docs/runbooks/spoke-documents.md`.
The spoke grant baseline is [ADR-014](../../../docs/adr/ADR-014-google-workspace-spoke-baseline.md):
`writer` on the spoke's own Shared Drives or folders, and no domain-wide Drive scope.
The grant record is `int--workspace-grant--<slug>--CONFIG` (one JSON value). It is not mounted here.
`FOLDER_ALLOWLIST` stays the runtime allowlist on `int--gdrive--`.

## Meet transcripts (0.5.3)

Meet saves transcripts in the organizer's My Drive, in `Meet Recordings`, which is
outside `FOLDER_ALLOWLIST`. The tenant Drive token has no user subject, so it cannot
see them. `meet_list_conferences`, `meet_list_transcripts` and `meet_get_transcript`
(all tier `read`) impersonate one organizer from `MEET_ORGANIZERS`. The caller passes
`organizer`; it must match the list exactly, case-insensitive. A missing, empty or
malformed list, or any other address, is refused before any Google call.

The Meet token is not the Drive token. Its scopes are only
`https://www.googleapis.com/auth/meetings.space.readonly` and
`https://www.googleapis.com/auth/drive.meet.readonly`. `accessToken` caches by scope
and subject, so this token is never reused for Drive. Both identity modes sign it:
keyless `DWD_GSA_EMAIL` through IAM `signJwt`, and a service-account key locally.
A 401/403 names those two scopes (Admin console: Security, then API controls, then
Domain-wide delegation). The Drive scope used for documents is unchanged.

`drive.meet.readonly` is the scope Google documents for files Meet created, including
the exported transcript Doc. This server reads that Doc with Drive `files.get` (the
title) and `files.export` (`text/plain`). `drive.readonly` is not requested: it would
include the rest of the organizer's Drive, and the Meet scope already covers this
file. Transcript entries (`conferenceRecords.transcripts.entries`) are kept about 30
days. Older meetings are reached only through the exported Doc (`documentId`).
`meet_list_transcripts` can filter by title (Doc name), date, meeting code, and
attendee (participant display name while the conference record still exists).
The `shared-drive-reader` profile cannot impersonate, so it cannot use these tools.

Tenant policy `mcp.servers.gdrive.tenantPolicy.<slug>.personScope` defaults to `off`, which keeps the organizer-allowlist reach. `enforce` returns only transcripts whose organizer or attendee list contains the verified human actor, and checks membership before transcript entries or the exported Doc are downloaded. `personScopeServiceIdentities` lists ingest or service identities that keep tenant-wide Meet reads. A persona turn with no verified human actor is refused. Drive file tools are unchanged.

## Brand profiles (0.5.5)

`gdrive_create_doc` and `gdrive_doc_apply_brand` accept the strict version-1 profile from canonical BRAND.md as
`brand`. LOCKED requires a recorded approval; a DRAFT uses standard styling with a
warning (`gdrive_doc_apply_brand` does not rename the document). Explicit `brandPreview: true` on create requires a DRAFT- title; on apply it styles a DRAFT in place without renaming. Named styles apply
heading/body colors and fonts. Table chrome follows the legacy docs style config:
header cell fill is `colors.accent` (`table.headerFill`), header text is `colors.primary`
(`table.headerText`), and every cell's border is `colors.primary` (`table.border`).
With no accent, the header fill is primary and the header text is white. The legacy
aliases (`headerBackground`, `headerColor`, `borderColor`) resolve to those same three
tokens; the tool input is the brand profile, not a second style document.
An optional already-public HTTPS logo is placed in a
header and footerText in a footer. An existing default header is reused instead of
creating a second one; `logo: null` does not insert a logo and does not create a header.
`gdrive_doc_apply_brand` returns the same document id and never inserts, deletes or
rewrites body text. Private logos are never published. The profile's
PNG checksum pins Office bytes; Google fetches publicUrl itself, so use a versioned
public asset URL for stable identity. No server-side URL fetch is introduced.

Brand failure after creation returns the existing link and `branding: incomplete`;
inspect that document rather than retrying creation. The same incomplete result from
`gdrive_doc_apply_brand` keeps the original id and says not to make a copy. Append preserves the document's
existing named styles and never replaces headers/footers. Approval metadata is a
workflow record, not cryptographic proof of the owner's identity. See
[the migration plan](../../../docs/plan/brand-profile-migration.md).

### Copy a Gmail attachment without model-visible bytes

Call `gdrive_upload_file` with `folderId`, `name`, and
`gmailAttachment: {mailbox, id, filename}` (or `index`, zero-based, instead of
`filename`). Find the message and attachment metadata with `gmail_get_message`
without its `attachment` option. The governed gateway authenticates and authorizes
the Drive write, then calls its own authenticated `/mcp/gmail` route for
`gmail_get_message` with the selector. That source read independently enforces
Workspace authority, tool policy, guards, rate limits and the Gmail mailbox
allowlist, with its own audit record. The gateway sends the resulting base64 only
to mcp-gdrive; the caller receives the usual file id, link and byte count.

Use exactly one content source. References require a single JSON-RPC call and the
standard MCP route. Transfer is bounded to 8 MiB decoded, one in flight per gateway instance (and by the configured
Gmail attachment and Drive upload caps); malformed or incomplete source results
cause no Drive upload. The normal Drive folder allowlist and writes switch still
apply. No credentials, network policies, tool allowlists or DWD scopes change.
Gmail must accept v2 signed personas, and both the gateway and Drive must support
the reference field. A busy transfer returns an error before a source read or Drive write; retry later. No automatic write retry is performed.
