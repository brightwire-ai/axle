---
name: sharepoint-client
description: Read/write customer SharePoint via hub-served mcp-sharepoint (Microsoft Graph). Use when a spoke agent needs sites, drives, folders, or files in the tenant's existing SharePoint. Requires MCP server "sharepoint" wired; no Graph secrets in the spoke.
metadata:
  owner: tomas-it
  version: 2.3.0
  verification: fixtures/sharepoint-client.eval.yaml
  origin: "seed spoke tier; triage KEEP"
---

# SharePoint Client (hub MCP)

On-demand access to the **customer’s SharePoint** through the hub multi-tenant
MCP `mcp-sharepoint`. Graph credentials live **only on the hub**. This skill is
usage policy for spoke agents — it does not hold secrets or call Graph directly.

## Prerequisites

- Spoke `mcp.local.json5` includes server `sharepoint` →
  the governed gateway entry for `sharepoint` that the sidecar writes (loopback proxy, tenant JWT rotated hourly); you never see a token
  `tenant--<slug>--MCP_TOKEN`
- Spoke NetworkPolicy allows egress to platform pod `app=mcp-sharepoint` port 8080
- Hub has deployed `platform/mcp-sharepoint` with that tenant’s `MSFT_*` creds

Tenant C pilot (2026-07-22): wired + verified (R/W PASS 2026-08-18).

## When to use

- List sites / document libraries / folders
- Search for a file in a known site
- **Download from a pasted browser SharePoint URL** (see § Download from browser URL)
- Download a small file for grounding (when you already have ids)
- Upload a small artifact or create a folder (only when writes are enabled on hub)

## When NOT to use

- Google Drive / Shared Drives — use Drive skills
- Bulk site migration or full-library export — out of scope; respect size caps
- Arbitrary Microsoft Graph (mail, Teams, etc.) — different skills/MCPs
- Cross-tenant access — impossible by design; you only see your spoke’s tenant

## Tools (MCP)

| Tool | Required args (snake_case) | Notes |
|---|---|---|
| `sharepoint_whoami` | — | Confirm tenant + `writesEnabled` + allowlist |
| `sharepoint_list_sites` | optional `search` | Start here for site ids |
| `sharepoint_get_site` | `site_id` | Graph site id **or** `hostname:/sites/leaf` **or** full `https://…/sites/…` site URL |
| `sharepoint_create_site` | `display_name`, `name`, `owner` | Group-backed only; `name` = mailNickname **[a-z0-9]** |
| `sharepoint_delete_site` | `group_id`, `confirm_name`, `confirm_site_url` | Soft-delete group-backed site (`DELETE /groups/{id}`); **exact** displayName + root webUrl confirm required; ~30d recoverable; not permanent purge |
| `sharepoint_list_drives` | `site_id` | Libraries for a site |
| `sharepoint_list_folder` | `site_id`, `drive_id` | optional `item_id` (default root) |
| `sharepoint_get_item` | `site_id`, `drive_id`, `item_id` | Metadata |
| `sharepoint_file_status` | `site_id`, `drive_id`, `item_id` | Lock state: who holds a checkout (read before a controlled write; see § Operating rules for file locks) |
| `sharepoint_checkout` | `site_id`, `drive_id`, `item_id` | Take the exclusive checkout on an authoritative file (checkout is the exception, never routine files) |
| `sharepoint_checkin` | `site_id`, `drive_id`, `item_id`, `comment` | Release a checkout; check in the same turn with a comment naming the requester, then verify unlocked |
| `sharepoint_discard_checkout` | `site_id`, `drive_id`, `item_id` | Discard only this operation's checkout and only when the write failed; then verify unlocked |
| `sharepoint_search` | `site_id`, `query` | Site-scoped search |
| `sharepoint_download_file` | `site_id`, `drive_id`, `item_id` | Small files only |
| `sharepoint_download_version` | `site_id`, `drive_id`, `item_id`, `version_id` | Read-only historical version bytes; optional `expected_sha256` |
| `sharepoint_word_review_preflight` | `site_id`, `drive_id`, `item_id`, `version_id` | Read-only review of current Word file against a pinned version |
| `sharepoint_create_folder` | `site_id`, `drive_id`, `name` | optional `parent_item_id` |
| `sharepoint_upload_file` | `site_id`, `drive_id`, `name` | `content_text` **or** `content_base64`; optional `parent_item_id`, `conflict` |
| `sharepoint_delete_item` | `site_id`, `drive_id`, `item_id`, `confirm_name` | Moves the file or folder to the site **recycle bin** (a person restores it there for about 93 days); `confirm_name` must be its exact current name; never a permanent purge |
| `sharepoint_move_item` | `site_id`, `drive_id`, `item_id` | optional `destination_parent_item_id`, `new_name` |
| `sharepoint_copy_item` | `site_id`, `drive_id`, `item_id` | optional destination / `new_name` |
| `sharepoint_rename_item` | `site_id`, `drive_id`, `item_id`, `new_name` | In-place rename |
| `sharepoint_get_doc` | `site_id`, `drive_id`, `item_id` | The **text** of a Word, PowerPoint, Excel or PDF file (download_file returns bytes you cannot read) |
| `sharepoint_word_accept_tracked_changes` | `site_id`, `drive_id`, `item_id` | optional `name`; accepts tracked changes into a new sibling `.docx` (`conflict=fail`), leaves source unchanged and preserves untouched package parts |
| `sharepoint_list_versions` / `sharepoint_restore_version` | `site_id`, `drive_id`, `item_id` | Version history; restore an earlier version. To read a version without restoring it, use `sharepoint_download_version` |
| `sharepoint_excel_list_sheets` | `site_id`, `drive_id`, `item_id` | Worksheets of an `.xlsx` |
| `sharepoint_excel_read_range` | + `sheet`, optional `address` (default used range), `formulas` | Cell values, capped (`truncated`) |
| `sharepoint_excel_write_range` | + `sheet`, `address`, `values` | Rows of cells; `"=SUM(B2:B9)"` is a formula; shape must match the address |
| `sharepoint_excel_append_rows` | + `values`, `sheet` or `table` | Rows after the used range, or into a named table |
| `sharepoint_excel_clear_range` | + `sheet`, `address`, `apply_to` | Clear contents (default), formats or all |
| `sharepoint_excel_insert_delete` | + `sheet`, `action`, `address`, `shift` | Insert or delete rows/columns/cells (e.g. `address: "5:7"`, `shift: up`) |
| `sharepoint_excel_add_sheet` / `_rename_sheet` / `_delete_sheet` | + `sheet`, `confirm_name` for delete | Never the last sheet |
| `sharepoint_excel_format_range` | + `sheet`, `address`, `bold`, `italic`, `font_color`, `fill_color`, `number_format`, `autofit_columns` | Light formatting |
| `sharepoint_share_internal` | `site_id`, `drive_id`, `item_id`, `recipients`, `role` | Invite people **inside the organisation** (read or write); one outside address refuses the whole call; never a link |
| `sharepoint_list_permissions` | `site_id`, `drive_id`, `item_id` | Who has access |
| `sharepoint_remove_permission` | + `permission_id`, `confirm_email` | Removes a direct grant to one internal person; never owners, inherited access, groups or links |

### HARD RULE — snake_case only

Live MCP **rejects** camelCase. Never send `siteId`, `driveId`, `itemId`, `parentId`, `fileName`, or `content`.

Use exactly:

- `site_id`, `drive_id`, `item_id`, `parent_item_id`
- upload: `name` + `content_text` or `content_base64`
- `conflict`: `fail` | `replace` | `rename`

### Tool results are bullet text (not JSON)

Responses look like:

```text
• Documents id=b!... type=documentLibrary url=https://...
• sp-test.txt (file) id=01KU... size=40 mime=text/plain url=https://...
```

Parse `id=` and `url=` from the line. Do not expect a JSON array unless a tool
explicitly returns one.

## Recommended agent flow

1. `sharepoint_whoami` — confirm tenant + writes
2. If the user gave a **browser SharePoint file URL** → jump to § Download from browser URL
3. Else `sharepoint_list_sites` — pick a site → copy `site_id`
4. `sharepoint_list_drives` `{ "site_id": "..." }` — pick Documents → `drive_id`
5. `sharepoint_list_folder` `{ "site_id", "drive_id", "item_id": "root" }`
6. Read: `sharepoint_search` / `sharepoint_download_file`
7. Write: `sharepoint_create_folder` then `sharepoint_upload_file`
8. Prefer paths under `_agent_*` for agent artifacts

## Download from browser URL

Users paste full browser links. MCP tools need `site_id` + `drive_id` + `item_id`.
**Do not** invent a separate skill for this — use this procedure inside `sharepoint-client`.

Example URL:
`https://<tenant>.sharepoint.com/sites/<Site>/Shared%20Documents/General/<File>.docx`

### 1) Parse

From the URL (URL-decode path segments):

| Piece | Example |
|---|---|
| hostname | `<tenant>.sharepoint.com` |
| site path | `/sites/<Site>` |
| library segment (first path after site) | `Shared Documents` (often shown as `Shared%20Documents`) |
| folder path | `General` (may be multi-level) |
| file name | `Micron Idaho Power SSS Reporting SOW - Draft 8.docx` |

Site forms accepted by `sharepoint_get_site`:

- `hostname:/sites/Leaf` → `<tenant>.sharepoint.com:/sites/<Site>`
- or the site URL only: `https://<tenant>.sharepoint.com/sites/<Site>`

Do **not** pass the full file URL as `site_id` if it still contains library/folder/file segments past `/sites/<leaf>` — strip to the site root first (or use the `hostname:/sites/leaf` form).

### 2) Resolve site

```text
sharepoint_get_site  site_id="<tenant>.sharepoint.com:/sites/<Site>"
```

Parse Graph `site_id` from the tool line (`id=…`).

### 3) Resolve drive (library)

```text
sharepoint_list_drives  site_id="<graph-site-id>"
```

Match the library name from the URL (`Shared Documents` / `Documents` / custom library) → copy that drive’s `id=` as `drive_id`.

### 4) Resolve item

**Preferred (disambiguated):** walk folders with `sharepoint_list_folder` from drive root using the folder path segments, then pick the file by exact name.

**Fallback (when path is long / unknown):**

```text
sharepoint_search  site_id="<graph-site-id>"  query="<exact file name>"
```

From hits, pick the row whose name **and** parent path match the URL (same library + folder). Copy that hit’s `drive_id` + `item_id`. If multiple same-name hits, do **not** guess — list the candidates or walk folders.

### 5) Download

```text
sharepoint_download_file  site_id  drive_id  item_id
```

Respect size caps. Summarize large docs; do not dump entire binary/Office XML into chat.

### Gotchas

- Filename-only search is **not unique** across a site — always confirm path/library.
- `%20` and `+` encoding: decode before matching names.
- Sharing links (`/ :f: / :w: / :b: /`, `sharepoint.com/:x:/…`) are not the same as path URLs — if you only have a share link, search by document title/name after identifying the site, or ask for a path URL.
- There is **no** standalone `sharepoint-url-downloader` skill — this section is the fleet procedure.

### Upload example (text)

```json
{
  "site_id": "<tenant>.sharepoint.com,guid,guid",
  "drive_id": "b!...",
  "parent_item_id": "01KU...",
  "name": "note.txt",
  "content_text": "hello",
  "conflict": "replace"
}
```

### Binary upload (.docx / images) — required pattern

`content_base64` must be the **file bytes encoded as base64**, never a filesystem path string.
If you pass a path like `/tmp/out.docx` as `content_base64`, Graph stores those characters as the file body (corrupt Office package).

1. Build the Office file with `word-docs` / `excel-docs` / `powerpoint-docs` on disk.
2. Encode bytes → base64 in the shell (no newlines in the tool arg):

```bash
B64=$(base64 -w0 /tmp/out.docx)   # GNU; on macOS: base64 -i /tmp/out.docx | tr -d '\n'
# sanity: decoded size must match source
python3 - <<'PY'
import os, base64, pathlib
src=pathlib.Path('/tmp/out.docx').read_bytes()
b=base64.b64decode(os.environ['B64'], validate=False)
assert b==src, (len(b), len(src))
print('ok', len(src))
PY
```

3. Call `sharepoint_upload_file` with:
   - `name`: filename only (single segment)
   - `content_base64`: the `B64` string
   - `content_type`: for Word use `application/vnd.openxmlformats-officedocument.wordprocessingml.document`
   - `conflict`: `replace` only when overwriting is intended

4. After upload, prefer download/round-trip check for customer deliverables: size should stay in the same ballpark as local; OOXML must still be a zip (`PK` header).

5. **`sharepoint_download_file` encoding:** Office packages (`.docx`/`.xlsx`/`.pptx`) must come back as `encoding=base64` (never `utf-8`). If you see `encoding=utf-8` on an OOXML MIME, the body is mangled — re-pull after hub fix or use Graph content bytes. Decode base64 → bytes before `zipfile`/`testzip`.

**Do not** put a path in `content_text` or `content_base64`. There is no path-upload parameter on this MCP today — path→bytes must happen on the spoke before the tool call.

If base64 payloads are too large for the tool channel, use a spoke-local Graph PUT to
`/drives/{driveId}/items/{parentId}:/{name}:/content` with the raw bytes (same auth path the MCP uses) and still set the OOXML Content-Type.

### Locked file / HTTP 423 (default)

Agent uploads are **full-blob PUT**, not Word Online co-authoring. Humans often keep the tab open → Graph `423 Locked` on replace.

Default when upload/replace returns **423 Locked**:

1. **Do not** spin, poll, or try to break the lock.
2. Immediately upload a **versioned sibling** in the same folder:
   - `<Base> v2.docx` / `v3`… or `<Base> YYYYMMDD-HHMM.docx`
3. Post the **new** SharePoint `webUrl` in chat and continue work on that file.
4. Optional: **one** fast retry of the canonical name only after the versioned upload succeeds — if still 423, keep the sibling.
5. **Never** claim co-authoring merge or that the locked original was updated.
6. Hygiene (delete/archive old `vN` drafts) is a **separate later job**, not part of the upload path.

## Site create / delete (group-backed)

- Tool: `sharepoint_create_site` — **group-backed team site only**
- `name` must match Graph mailNickname: **`[a-z0-9]`**, no hyphens
- Prefer display prefix `[mcp-sp-probe]` for tests; daily hub quota (default 3)
- Team sites via **Teams** stay on `ms-teams` / `teams_create_team`
- Tool: `sharepoint_delete_site` — soft-delete via Unified group `DELETE /groups/{id}` (~30d recoverable)
  - Requires spoke-user confirm of **exact** `group_id` + `confirm_name` (displayName) + `confirm_site_url` (root webUrl)
  - Mismatches refuse before DELETE; not a permanent purge; not for standalone communication sites
  - Hub is not in the confirm path — spoke-owned after human confirm on the spoke

## Known gaps (site delete residuals)

- `sharepoint_delete_site` needs **group_id** (Unified group), not siteId alone — keep `groupId` from create or resolve out-of-band; no siteId→group helper in MCP.
- **Subsites / nested webs / communication / standalone sites:** not supported (group root only). Soft-delete ~30d recovery, not permanent purge.

## Operating rules

1. Prefer **search** or known path over listing entire libraries.
2. Keep downloads small; summarize instead of dumping large docs into context.
3. For writes: create under `_agent_*` when possible.
4. Never ask the user for Graph client secrets — if tools fail closed, escalate to hub.
5. If `sharepoint_whoami` reports writesEnabled=false, do not promise uploads.
6. Author Office files with `excel-docs` / `word-docs` / `powerpoint-docs`, then upload.

## Verification

```bash
openclaw mcp doctor sharepoint --probe
# agent: whoami → list_sites → list_drives → list_folder
```

## Related

- Plan: `docs/mcp-sharepoint-tdd-plan.md` (hub workspace)
- Server: `infra-config/services/mcp-sharepoint`
- Sibling patterns: `mcp-aws`, `outlook-client`
- `excel-docs` / `powerpoint-docs` / `word-docs` before upload

## Operating rules for file locks

SharePoint files have two editing modes: **coauthoring** (several people edit at
once, no lock) and **checkout** (one exclusive lock at a time; `sharepoint_checkout`,
`sharepoint_checkin`, `sharepoint_discard_checkout`, `sharepoint_file_status`).

**Checkout is the exception.** Routine drafts and Teams channel Files stay in
coauthoring: never check them out, and on `423 Locked` follow § Locked file /
HTTP 423 above. Checkout is only for controlled writes to authoritative files,
where a tenant overlay (its own document-control skill) says so — this skill
names no locations.

1. **Read before a controlled write.** Call `sharepoint_file_status` first and read
   who holds the file. If another person's checkout is on it, **never override it,
   check it in, or discard it** — stop and report who holds the lock. The holder
   clears it themselves.
2. **Check in the same turn.** After a controlled write, call `sharepoint_checkin`
   in the same turn with a comment that names the requester.
3. **Verify after check-in.** Confirm with `sharepoint_file_status` that the file
   is unlocked and the current version id is newer than before the edit. Do not
   claim success from the write tool alone.
4. **Discard narrowly.** `sharepoint_discard_checkout` may discard only a checkout
   this operation created, and only if the write failed. After discarding, verify
   the file is unlocked.
5. **Write saved, check-in failed.** Do not discard. Retry the check-in once; if it
   still fails, report that the edit is saved and the file is still locked by this
   operation.
6. **Restore narrowly.** `sharepoint_restore_version` only when a person names an
   exact version id from `sharepoint_list_versions`. A restore creates a new
   current version (it does not rewind history). Never restore just to
   demonstrate the tool.
7. **Closeout lock checks report only.** A lock check with `sharepoint_file_status`
   at closeout reports who holds a checkout. It does not release, edit, move, or
   delete anything.
8. **423 with `checked_out false` stays coauthoring.** A lock error that is not a
   checkout keeps the existing § Locked file / HTTP 423 rule; never check a file
   out to force the write through.

Never claim a co-authoring merge on a checked-out file, and never say an edit
landed while a lock was held by someone else.

## Deleting, editing and sharing (governance, 2026-10-08)

- **Delete = recycle bin.** `sharepoint_delete_item` needs the item's exact name as
  `confirm_name` and moves it to the site recycle bin, where a person can restore it. Nothing is
  purged. When "the old file" could mean several, list them and ask first; afterwards say it can
  be restored from the recycle bin.
- **Edit in place.** Excel workbooks: the `sharepoint_excel_*` tools (read before you delete rows
  or sheets; version history restores them). Word: `office_document_revise` (next version) or
  `office_document_redline` (tracked changes). A replaced file keeps its old content as a version
  (`sharepoint_list_versions`, `sharepoint_restore_version`). To accept tracked changes into a
  separate clean copy without modifying the source, use `sharepoint_word_accept_tracked_changes`.
- **Sharing is internal only.** `sharepoint_share_internal` invites people at the organisation's
  own domains (`sharepoint_whoami` lists them); anything outside is refused before Graph is
  called. Never offer anonymous or external links; a person shares outside the organisation
  themselves.

