# mcp-gmail (MCP server package)

Gmail read (search, message, thread, profile), Gmail **drafts** (tenant opt-in),
and strictly opt-in persona- and exact-recipient-allowlisted Gmail **send** for a
tenant's Google Workspace mailboxes through **keyless domain-wide delegation**:
no service account key exists anywhere. Package contract: `tools.yaml` (tier
`read`, except draft create/update and opt-in `gmail_send` at tier `write`, and
opt-in `gmail_delete_draft` at tier `destructive`; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (and optional `X-Axle-Persona` with
  an Ed25519 v2 `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is
  mounted). The slug selects the tenant's `{ dwdGsaEmail, mailboxes }`
  (`credsFor()`); a tenant missing either key fails closed with an `isError`
  result naming the missing Secret Manager entry
  (`int--gmail--<slug>--{DWD_GSA_EMAIL,MAILBOXES}`).
- Credentials: synced by the per-server SecretStore (KSA `mcp-gmail`, IAM prefix
  `int--gmail--`) into `/etc/mcp/tenants/<slug>__<KEY>` as optional projected
  Secrets, read at request time. `DWD_GSA_EMAIL` is the tenant's
  domain-wide-delegation service account (e.g.
  `alpha-gmail@example-project.iam.gserviceaccount.com`); `MAILBOXES` is the CSV
  of mailbox addresses that tenant allows impersonating. A `mailbox` argument
  not on the list is refused before any Google call (fail closed).
- Auth chain per (tenant, mailbox), cached until `exp-60s` (`google-auth.ts`):
  1. `GET $GCE_METADATA_URL` (`Metadata-Flavor: Google`) -> the pod's Workload
     Identity access token (`mcp-gmail` GSA);
  2. `POST iamcredentials …/serviceAccounts/<DWD_GSA_EMAIL>:signJwt` with claims
     `{iss: DWD_GSA_EMAIL, sub: <mailbox>, scope, aud: token URL, iat, exp: +3600}`;
  3. `POST oauth2.googleapis.com/token` (`jwt-bearer`) -> Gmail access token;
  4. Gmail REST v1 `users/me/...`.
  A 401/403 from steps 2-3 is answered with the hint that the platform identity
  lacks `iam.serviceAccounts.signJwt` on the tenant's DWD service account, or
  that domain-wide delegation is not authorized for its client id
  (scope `gmail.readonly`). Tokens are never returned or logged (`scrubText`,
  `redactSecrets`).
- Read token: `GMAIL_SCOPES` (default
  `https://www.googleapis.com/auth/gmail.readonly`) may only contain
  `gmail.readonly` / `gmail.metadata`; the server refuses to start otherwise.
  The legacy `send`/`modify` commands are not ported.
- Drafts (hub request 5af2bd62) and opt-in scoped send:
  `gmail_create_draft` (`POST users/me/drafts`, `users.drafts.create`),
  `gmail_update_draft` (`PUT users/me/drafts/{id}`, `users.drafts.update`),
  opt-in `gmail_delete_draft` (`DELETE users/me/drafts/{id}`, requires
  `mailDrafts: true` AND `mailDraftDeletes: true`), and strictly opt-in
  `gmail_send` (`POST users/me/messages/send`, `users.messages.send`). They use
  a **separate** delegated token with `GMAIL_DRAFT_SCOPES` (default and only
  accepted value `https://www.googleapis.com/auth/gmail.compose`), so a tenant
  without the compose grant keeps every read tool. `gmail.compose` is the
  narrowest Google scope that permits both drafting and `users.messages.send`;
  **no broader OAuth scope** (`gmail.send`, `gmail.modify`, or
  `https://mail.google.com/`) is requested or accepted by this server. Nothing
  calls `users.drafts.send`, `messages.import`/`insert`, `modify`, `trash`, or
  labels (`src/test/draft-only.test.ts` scans every source file and the Google
  calls).
  Addresses must be plain (no display names or lists), the subject one line;
  caps `GMAIL_MAX_DRAFT_RECIPIENTS` (20), `GMAIL_MAX_DRAFT_SUBJECT_CHARS` (500),
  `GMAIL_MAX_DRAFT_BODY_CHARS` (50000).
- Opt-in scoped send (`gmail_send`): **OFF by default** for every
  tenant and every persona. Sending is enabled ONLY when the tenant's policy
  file sets `mailSend` as an object naming all three required fields:
  - `persona`: exactly one lowercase `X-Axle-Persona` id (verified via Ed25519
    v2 gateway signature when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). Every
    other persona (and requests without a persona) stays strictly draft-only:
    `gmail_send` is hidden from `tools/list` and rejected fail-closed on
    `tools/call` before any Google call.
  - `mailbox`: exactly one plain from-mailbox address (must ALSO be listed in
    `int--gmail--<slug>--MAILBOXES`; narrows `MAILBOXES`, never widens it).
  - `allowedRecipients`: non-empty list of exact plain ASCII email addresses
    (case-insensitive exact match; no wildcards, no domain-wide entries, no
    display names, no comma/semicolon lists, no CR/LF, no `%`/`!` routing).
    `to` must be non-empty, and EVERY address across `to`, `cc`, and `bcc` must
    exactly match an entry in `allowedRecipients` before any token or Google
    call is made.
  Every `gmail_send` attempt (allowed or denied) emits a structured JSON audit
  log (`type: "mcp.gmail.send"`) recording `decision`, `tenant`, `persona`,
  `mailbox`, recipient counts, allowlisted `recipients`/`messageId`/`threadId`
  (on allow), or scrubbed `reason` (on deny) — never message bodies, subjects,
  or tokens.
- Reply drafts (support request e43aa2da): pass `source_thread_id` and
  `source_message_id` (both or neither; ids from `gmail_search`,
  `gmail_get_message` or `gmail_get_thread`) to save the draft inside that
  existing conversation. The source message is fetched on the **read-only**
  token (`users.messages.get`, metadata only: Message-Id and References); its
  `threadId` must match `source_thread_id` and its Message-Id must be a
  well-formed RFC 5322 msg-id, otherwise the call fails before any draft
  write. The raw draft gains `In-Reply-To: <source Message-Id>` and a
  deduplicated `References` chain (the source's References followed by its own
  Message-Id, at most 50 ids), and `users.drafts.create` / `users.drafts.update`
  carry `message.threadId`, so Gmail files the unsent draft in the thread. Every
  derived header value is validated server-side (printable ASCII, no
  whitespace, no injection); callers cannot supply raw threading headers.
  Calls without the source pair keep the legacy payload and behavior, and the
  result reports the resulting `threadId`. Still no send, reply-send, modify,
  label, delete, import or insert endpoint or tool.
- Draft content: supply `body` for plain text, `bodyHtml` for HTML, or both for
  an explicit plain-text fallback. HTML drafts use `multipart/alternative` with
  UTF-8 base64 text first, HTML second. With only `bodyHtml`, readable text is
  derived (blocks, entities and links; scripts/styles omitted). Existing `body`
  callers and legacy `body_content_type: "html"` remain supported; the latter
  also gets a derived alternative. Do not combine that legacy flag with `bodyHtml`.
- Signatures: both draft tools default `includeSignature` to true. They read
  [`users.settings.sendAs.list`](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.settings.sendAs/list)
  with a separate DWD token requesting only
  `https://www.googleapis.com/auth/gmail.settings.basic`. The signature for the
  message's From address (the mailbox) wins; if that identity is absent, the
  `isDefault` identity is used. An empty signature remains empty. HTML formatting
  is preserved and readable signature text is appended to the text alternative;
  a plain body gets an escaped HTML alternative when a signature is added.
  `includeSignature: false` skips lookup and insertion (it does not remove a
  signature already in caller content). Updates replace the entire draft; they
  check the replacement for the signature HTML or trailing signature text to
  avoid appending it again. Body caps apply to each alternative after signing.
  If settings lookup or authorization fails, the draft still saves with a
  `signatureNote` explaining the missing automatic signature and settings grant.
  Read and compose tokens retain their original scopes.

  Example tool arguments (same content fields on update, plus `draft_id`):
  ```json
  {"mailbox":"owner@example.test","subject":"Follow-up","bodyHtml":"<p>Hello,</p><p>Thanks for meeting today.</p>"}
  ```
- Per-tenant policy (`tenant-policy.ts`): the hub chart renders
  `mcp.servers.gmail.tenantPolicy.<slug>` into ConfigMap
  `mcp-gmail-tenant-policy`, mounted at `MCP_TENANT_POLICY_DIR`
  (`<slug>.json`), read per request. Keys: `mailDrafts` (the draft tools; default
  off), `draftMailboxes` (optional: the only mailboxes a draft may be saved in;
  narrows `MAILBOXES`, never widens it), `mailDraftDeletes` (opt-in draft-only
  delete; default off, also requires `mailDrafts: true`),
  `allowedDraftRecipientDomains` (optional exact lowercase hostnames restricting
  draft recipients), and `mailSend` (opt-in object `{ persona, mailbox,
  allowedRecipients }`; default off, never a boolean). No file, an invalid file,
  or an unknown key fails closed without any Google call. The read tools never
  read this file.
- Workspace admin, drafts & opt-in send: add
  `https://www.googleapis.com/auth/gmail.compose` to the domain-wide delegation
  entry of the tenant's `gmail-<slug>@` client id, keeping `gmail.readonly` (and
  `calendar.readonly`) in the same comma-separated list. `gmail_send` reuses
  that same `gmail.compose` scope (no `gmail.send` or `gmail.modify` scope is
  added or accepted). Until `gmail.compose` is authorized, draft and send tools
  fail with the delegation hint naming `gmail.compose`. For automatic
  signatures, also add `https://www.googleapis.com/auth/gmail.settings.basic` to
  the Workspace DWD client in Google Admin console → Security → Access and data
  control → API controls → Manage Domain Wide Delegation, retaining existing
  scopes. Until authorized, drafts and sent messages proceed with
  `signatureNote`; no settings are changed by this service. This is a hub
  composing requirement, separate from the spoke baseline.
- Calendar read (plan GW09): `GCAL_SCOPES` (default
  `https://www.googleapis.com/auth/calendar.readonly`; `calendar.events.readonly`
  also accepted, nothing else) is requested in a **separate** delegated token,
  cached per (tenant, mailbox, scopes). A tenant whose Workspace admin granted
  only `gmail.readonly` keeps Gmail; the calendar tools then fail with the hint
  naming `calendar.readonly`. Only the mailbox's own `primary` calendar is read
  (no calendar id argument); no event is created, changed or deleted.
- Egress: `metadata.google.internal` (in-cluster), `iamcredentials.googleapis.com`,
  `oauth2.googleapis.com`, `gmail.googleapis.com`, `www.googleapis.com` (Calendar v3)
  (platform `internet:443` baseline).
- Env: `GMAIL_SCOPES`, `GMAIL_MAX_RESULTS` (50), `GMAIL_MAX_BODY_CHARS` (20000),
  `GCAL_SCOPES`, `GCAL_MAX_RESULTS` (50), `GCAL_API_BASE` (tests),
  `GMAIL_DRAFT_SCOPES`, `GMAIL_MAX_DRAFT_RECIPIENTS`, `GMAIL_MAX_DRAFT_SUBJECT_CHARS`,
  `GMAIL_MAX_DRAFT_BODY_CHARS`, `MCP_TENANT_POLICY_DIR`,
  `GCE_METADATA_URL`, `GOOGLE_IAMCREDENTIALS_BASE`, `GOOGLE_OAUTH_TOKEN_URL`,
  `GMAIL_API_BASE` (endpoint overrides for tests), `MCP_TENANT_CREDS_DIR`,
  `AXLE_TENANT_PUBLIC_KEY_FILE`, `PORT`. Local runs/tests may use
  `GMAIL__<SLUG>__DWD_GSA_EMAIL` / `GMAIL__<SLUG>__MAILBOXES` instead of the dir.
- Tools: `gmail_status` (no upstream call; canary smoke tool),
  `gmail_list_mailboxes`, `gmail_search`, `gmail_get_message` (text/plain
  preferred, html stripped, capped with `textTruncated`; attachment metadata
  only), `gmail_get_thread` (500-char snippets), `gmail_get_profile`;
  `gcal_list_events` (window default now..+7 days, at most 366; recurring events
  expanded, cancelled dropped, rooms not listed as attendees, 300-char
  descriptions) and `gcal_get_event` (description capped at
  `GMAIL_MAX_BODY_CHARS`).

Ported from the legacy spoke `gmail.py` (read-only subset): `GMAIL_GSA` env
replaced by the per-tenant `DWD_GSA_EMAIL` secret, the `--user` mailbox gated
by the per-tenant `MAILBOXES` allowlist, the egress proxy replaced by the
platform baseline.

Which of those scopes a spoke's delegation client is allowed to hold is
[ADR-014](../../../docs/adr/ADR-014-google-workspace-spoke-baseline.md):
`gmail.compose` when the capability flag drafts, and `gmail.readonly` /
`calendar.readonly` only when that flag turns them on. The grant record is
`int--workspace-grant--<slug>--CONFIG` (one JSON value). It is not mounted here.
`MAILBOXES` stays the runtime allowlist on `int--gmail--`.

```bash
npm ci && npm run build && npm test
```
