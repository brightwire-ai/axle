# mcp-sharepoint (MCP server package)

SharePoint (sites, drives, folders, files, Excel workbooks, internal sharing,
sharing links, site create/delete) through Microsoft Graph for spoke agents via the governed gateway, one Entra
application per tenant. Package contract: `tools.yaml` (tools with risk tiers;
PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's Entra app and site allowlist (`credsFor()`); a
  tenant missing any required key fails closed with an `isError` result naming
  the missing Secret Manager entry
  (`int--sharepoint--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}`).
- Credentials: synced by the per-server SecretStore (KSA `mcp-sharepoint`, IAM
  prefix `int--sharepoint--`) into `/etc/mcp/tenants/<slug>__<KEY>` as optional
  projected Secrets, read at request time. Optional
  `int--sharepoint--<slug>--SITE_ALLOWLIST` (CSV of site ids or
  `hostname:/sites/path`) restricts the sites the tenant's agents may touch. A
  composite site id as `sharepoint_list_sites` prints it
  (`hostname,siteCollectionId,webId`) is read as one entry despite its commas.
- Site allowlist enforcement: a path entry matches whole path segments
  (`hostname:/sites/pilot` covers that site and its subsites, never
  `/sites/pilot2`); `site_id` must be on the list, and every
  drive/item tool also resolves the drive's owning site
  (`GET /drives/{d}?$select=sharePointIds`, cached for the one tool call) and
  refuses a drive that belongs to any other site, so an allowed `site_id` cannot
  unlock a foreign `drive_id`. OneDrive (personal) drives are refused unless an
  entry names that personal site (`<host>-my.sharepoint.com:/personal/<user>`).
  `sharepoint_delete_site` refuses a group whose root site is not listed.
  Without `SITE_ALLOWLIST`, every site the app's Graph permissions reach is
  allowed (OneDrive included) and no drive lookup is made.
- Team membership (`mcp.servers.sharepoint.tenantPolicy.<slug>.actorAcl`): when
  true, a drive or site is returned only if it is the root site of a team the
  signed Teams user belongs to, or the files site of a private or shared channel
  they are on. Admins (`adminObjectIds`, or members of `adminTeamIds`) may read
  every site. OneDrive stays with its owner, or an admin. The same signed
  `X-Axle-Actor` header as mcp-ms-teams. The SharePoint app needs
  `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMember.Read.All` and
  `Group.Read.All` for that lookup; if Graph refuses it, non-admins are closed
  and admins still pass. No policy file leaves this check off.
- Runtime specialist passthrough (axle PRD website-module P10, D12): a runtime
  specialist's call carries the person only when the governed gateway kept it
  (tenant `actorPassthrough` on, a valid per-turn binding; see the gateway
  README). Such a call is signed `a3` over the actor, the specialist, how the
  turn got the person (`channel` or `delegated`), the turn id and the source
  message id; any swapped or missing field is no actor. Membership checks are
  exactly main's. Each tool call under it logs one
  `specialist-passthrough.audit` line (tenant, tool, persona, actor, via, turn,
  source message; never arguments or content).
- Anonymous sharing links (`sharepoint_create_link scope=anonymous`): both
  switches must allow. Global `SHAREPOINT_ANONYMOUS_LINKS_ENABLED` (unset =
  `true`, the pre-existing behaviour; any other value is a hub-wide kill switch)
  AND the optional per-tenant `int--sharepoint--<slug>--ANONYMOUS_LINKS_ENABLED`
  (`false` refuses them for that tenant; unset follows the global; a tenant
  `true` cannot re-enable a global `false`; any value but `true` counts as
  `false`). Refused before any Graph call; `scope=organization` is unaffected.
  `sharepoint_status` (`anonymousLinks`) and `sharepoint_whoami` show the
  effective setting.
- Tiers: reads (`sharepoint_whoami`, `_list_*`, `_get_*`, `_search`,
  `_download_file`, `_get_doc`, `_file_status`, `_list_archive`, `_read_archive_file`,
  `_excel_list_sheets`, `_excel_read_range`, `_list_permissions`); writes
  (`_create_site`, `_create_folder`, `_upload_file`, `_replace_file`, `_word_accept_tracked_changes`, `_extract_archive`,
  `_move_item`, `_copy_item`, `_rename_item`, `_create_link`, `_delete_item`, the
  `_excel_*` edits, `_share_internal`, `_remove_permission`); destructive
  (`_delete_site` only; the gateway requires an approval, and has no approval store
  yet, so it is refused). File writes are gated by `SHAREPOINT_WRITES_ENABLED=true`.
  Site creation is a separate switch, `SHAREPOINT_SITE_CREATE_ENABLED` (default off),
  plus the tenant policy below. `MAX_UPLOAD_BYTES` / `MAX_DOWNLOAD_BYTES` cap payloads.
- Delete (`sharepoint_delete_item`, tier `write` since 0.10.0): Graph DELETE puts the
  file or folder in the site recycle bin, where a person can restore it; there is
  no purge tool. `confirm_name` is required and must equal the item's current name
  (read first), so a wrong or stale id deletes nothing.
- Excel (`src/workbook.ts`, `.xlsx` only, other files refused before any workbook
  call): `_excel_list_sheets`, `_excel_read_range` (A1 address or the used range;
  values and optionally formulas as JSON), `_excel_write_range` (values must match
  the address; `=` strings are formulas, `null` leaves a cell), `_excel_append_rows`
  (under the used range, or a named table's `rows/add`), `_excel_clear_range`
  (contents | formats | all), `_excel_insert_delete` (rows, columns or a block, with
  shift), `_excel_add_sheet`, `_excel_rename_sheet`, `_excel_delete_sheet`
  (`confirm_name` = sheet name; never the last or last visible sheet; the file's
  version history brings a sheet back) and `_excel_format_range` (bold, italic,
  font/fill `#RRGGBB`, number format, column autofit). `_excel_create_workbook`
  (0.12.0) builds a new `.xlsx` (sheets, values, formulas, an optional Excel table,
  header fill, number formats) and uploads it with `uploadSmallFile`, the same PUT
  as `sharepoint_upload_file` (site allowlist, drive binding, `conflict=fail`,
  `MAX_UPLOAD_BYTES`). It does not overwrite. `_excel_append_created` and
  `_excel_update_created` then add or replace rows only when the file carries the
  `AxleCreated` defined name that the create tool wrote, and only in a library on
  `excelLibraries`. They do not delete the file, a sheet, or a row. All three stay
  off unless `mcp.servers.sharepoint.tenantPolicy.<slug>.excelCreate` is true and
  `excelLibraries` lists the library (a Graph drive id, or
  `hostname:/sites/<site>/<library>`, `/teams/`, or `/personal/` for OneDrive).
  A bad value turns only this feature off. The library list does not widen
  `SITE_ALLOWLIST`. No new Graph permission, egress host, or secret: create uses
  the existing file-content write, and append/update use the existing workbook
  range and table-row calls. Every other Excel tool runs the same item
  gate as the file tools (site allowlist, drive binding, team membership); edits
  also need the kill switch. `SHAREPOINT_MAX_EXCEL_CELLS` (default 20 000) caps one
  read or write: a read fetches only the top-left block within the cap and says
  `truncated`. Calls are sessionless (Graph persists each change as it lands): a
  persistent workbook session would add a create and a close to every one- to
  three-call tool and leave a session open whenever a call fails in between.
- Internal sharing (`src/sharing.ts`): `sharepoint_share_internal` invites named
  people (driveItem `invite`, `requireSignIn=true`, `send_invitation` default false,
  role read | write) and never creates a link. Every recipient must be at a domain
  in the hub tenant policy `mcp.servers.sharepoint.tenantPolicy.<slug>.internalDomains`
  (fleet values, reviewed in Git; the same key as mcp-gdrive; a list of domains,
  lower-cased). A bad value (not a list, or an entry that is not a domain name)
  only turns internal sharing off for that tenant: share and remove are refused
  naming the bad entry and the key, and the rest of the policy (reads, `actorAcl`,
  `openSites`, `indexAllSites`) loads as if the key were absent. Unknown keys and bad
  values of the other keys still fail the file closed. A recipient matches the exact domain or a subdomain;
  ASCII addresses only, so lookalikes never match; one outside address refuses the
  whole call before any Graph request. No policy file or an empty list = every share
  refused (fail closed; there is no Graph fallback, because `Organization.Read.All` is
  not part of this app's documented consent). Adding `internalDomains` to a tenant's
  policy does not turn on `actorAcl` or change `openSites` / `indexAllSites`.
  `sharepoint_whoami` and `sharepoint_status` show the domains. `sharepoint_list_permissions` lists who
  has access; `sharepoint_remove_permission` removes only a direct (not inherited)
  grant to one person at an internal domain, never an owner, a group, an app or a
  link, and needs `confirm_email`. The share tool declares `effects.principals:
  [recipients]` so the gateway's internal-principals guard sees it too.
- Graph permissions for the 0.10.0 tools are not live-verified. Workbook calls
  read and write the file (`Files.ReadWrite.All` / `Sites.ReadWrite.All`, or a
  `Sites.Selected` write grant on the site). The spoke baseline in
  [ADR-013](../../../docs/adr/ADR-013-microsoft-spoke-entra-baseline.md) is the
  `Sites.Selected` write grant on each enrolled site. The grant record is
  `int--m365-grant--<slug>--CONFIG` (one JSON value). It is not mounted here.
  `SITE_ALLOWLIST` stays the runtime allowlist on `int--sharepoint--`.
  `invite` / item `permissions`
  need write access to the item; several workbook endpoints have been documented
  as delegated-only, so prove app-only access on the demo spoke before relying on
  the Excel tools elsewhere (a refusal surfaces as the Graph HTTP 401/403 text).
- Documents (`src/document.ts`): `_get_doc` returns a file's text with its
  metadata: Word through mammoth, PDF text layer through pdf-parse (both as in
  services/rag-indexer), PowerPoint (one section per slide, plus notes) and
  Excel (one section per sheet, tab-separated) through the package ZIP reader
  and a small OOXML text walk, plain-text files as-is. Runs in-process on the
  downloaded bytes (must fit `MAX_DOWNLOAD_BYTES`); text is cut at
  `SHAREPOINT_MAX_DOC_CHARS` (default 100 000) with `truncated=true`.
  A PDF without a text layer comes back as page images (MCP image content, first
  `SHAREPOINT_MAX_DOC_IMAGE_PAGES` pages, default 4, rendered at 1200 px through
  pdf-parse and @napi-rs/canvas) so the model reads the picture itself.
  `_download_file` stays the raw-bytes path (base64 for Office/PDF).
  `_word_accept_tracked_changes` (`src/word-accept.ts`, tier `write`) accepts
  WordprocessingML insertions, deletions, and deleted/inserted paragraph marks
  in memory and uploads a separate clean `.docx` beside the source item
  (`conflict=fail`, never modifying or overwriting the source). Untouched
  package parts stay byte-for-byte identical, and encrypted, macro-enabled,
  protected, digitally signed, malformed, or unsupported revision documents
  fail closed before any upload.
- ZIP archives (`src/archive.ts`): `_list_archive` and `_read_archive_file`
  fetch only the central directory and the one member (HTTP Range), so an
  archive up to `MAX_ARCHIVE_BYTES` (default 250 MiB) can be browsed while a
  member must fit `MAX_DOWNLOAD_BYTES` uncompressed. `_extract_archive` writes
  members as normal drive items (sub-folders kept, existing folders reused;
  at most 200 files / 200 MiB per call, each within `MAX_UPLOAD_BYTES`), skips
  macOS metadata and any member with an unsafe path (absolute, `..`, `\`).
  Stored and deflate only; encrypted members refused; inflate is capped and
  CRC-checked (zip bombs, corrupt files).
- Site provisioning (`sharepoint_create_site`, 0.11.0) creates one site and never
  deletes one. It runs only when `SHAREPOINT_WRITES_ENABLED=true` and
  `SHAREPOINT_SITE_CREATE_ENABLED=true` (default off, so turning on file writes does
  not provision sites) and `mcp.servers.sharepoint.tenantPolicy.<slug>.siteCreate`
  is true. The same policy file sets:
  - `siteNamePrefix` (required): the URL leaf must already start with it. The server
    does not rewrite the name.
  - `siteTemplates`: `group` / `team` / `team-group` (Microsoft 365 group team site,
    the previous path), `communication` / `sitepagepublishing`, and `sts` (team site
    without a group). Omitted means `group` only. The hub env
    `SHAREPOINT_SITE_TEMPLATES` (default `group`) is a ceiling.
  - `siteOwners` / `siteMembers`: UPNs or Entra object ids. Anyone not on the list
    is refused before Graph. An empty member list refuses every member. The primary
    owner of a communication or sts site must be a UPN.
  - `sharePointHost`: hostname only (`contoso.sharepoint.com`), required for
    communication and sts. It is sent in the Graph JSON body. If create answers
    202 (or a redirect) with a provisioning status URL, that URL is followed only
    when every hop is https on port 443 with no userinfo and no `.` or `..`
    segment, and the host is `graph.microsoft.com`, this exact host, or
    `{label}-admin.sharepoint.com`. Graph paths must be an operation
    (`getOperationStatus` or `/operations/`). SharePoint paths must start with
    `/_api/` and name an operation (or `SPSiteManager/status`), so a site page
    is never fetched. Another tenant, a suffix host, and `*-my.sharepoint.com`
    are refused. Redirects are manual and re-checked. The Graph token is sent
    only to Graph; a SharePoint host gets its own client-credentials token
    (`https://{host}/.default`, same Entra app). If that token is rejected, the
    server polls Graph for the site URL it requested. Nothing on this path
    deletes the site.
  The caller must pass `confirm: true`, and only after a person has agreed. There is
  no site-deletion flag and no delete call on this path. Communication and sts sites
  are `POST https://graph.microsoft.com/beta/sites` (`template` `sitepagepublishing`
  or `sts`, `shareByEmailEnabled` false). That needs application permission
  **Sites.Create.All** (least privilege; not Sites.FullControl.All) plus
  **Sites.Selected** so the app's automatic FullControl grant on the new site can
  stick. Sites.Selected alone cannot create a site. The group template still uses
  `POST /groups` and needs **Group.ReadWrite.All** (and a directory read such as
  User.Read.All to resolve a UPN). A member grant that fails is reported; the site
  is left in place.
- Site create never widens the allowlist: when the tenant's `SITE_ALLOWLIST`
  does not already cover the new site (a host or parent-path entry does),
  `sharepoint_create_site` adds a note naming what to add, and the operator adds
  the site. The former `SHAREPOINT_SITE_CREATE_AUTO_ALLOW` only changed the one
  call's copy of the allowlist (it is re-read on every call), so it never had an
  effect; it is now ignored with a startup warning.
- List tools (`_list_sites`, `_list_drives`, `_list_folder`, `_search`) follow
  Graph's `@odata.nextLink` paging up to 500 items (`MAX_LIST_ITEMS`) and end
  with a `truncated:` line when Graph has more, so a long folder is never read
  as complete. `_list_sites` applies the allowlist after reading every page.
- `sharepoint_status` (read) answers without an upstream call; the canary uses
  it as the smoke tool.
- Server-side streaming upload (`src/stream-upload.ts`, `POST /internal/uploads/preflight`
  and `POST /internal/uploads/stream`): used by `governed-gateway` for
  `outlook_save_attachment_to_sharepoint`. Enforces the exact same
  `TenantHeader`, `SHAREPOINT_WRITES_ENABLED`, `SITE_ALLOWLIST`, drive-to-site
  binding, `actorAcl`, `hubAgent`, and destination folder checks as
  `sharepoint_upload_file`, with no connector-defined size ceiling below
  provider limits:
  - `<= 4 MiB` (4,194,304 bytes): simple `PUT .../content`.
  - `> 4 MiB`: Graph `createUploadSession` with 320 KiB-aligned bounded chunks
    (`DEFAULT_UPLOAD_CHUNK_BYTES = 10 * 320 KiB`), `nextExpectedRanges` resume
    on transient errors, ambiguous final-chunk reconciliation, and session
    cancellation on abort.
  - Pre-authenticated `uploadUrl` values are SSRF-validated against trusted
    Microsoft/SharePoint hosts, never sent `Authorization` headers, and
    redacted from all responses, errors, and logs.
  - Default conflict behavior is `fail`; `TransferLedger` makes retries
    idempotent without duplicate files.

Ported from the legacy hub mcp-sharepoint 0.1.0: bearer/`SPOKE_TOKENS`
resolution replaced by the gateway header, `MSFT__<SLUG>__*` env replaced by the
mounted tenant credentials; tools, Graph client, upload handling, site policy
and their tests unchanged.

```bash
npm ci && npm run build && npm test
```
