---
name: outlook
description: "Read Outlook messages and save email file attachments directly to SharePoint in the same tenant without loading attachment bytes into model context. Use when inspecting mail attachments or transferring binary or large attachments to SharePoint."
---

# Outlook mail and attachment transfers

Load this at run time with `docs_read`, repo `platform`, path `docs/skills/spoke/outlook/SKILL.md`.

The governed gateway and MCP servers enforce all permissions and tenant boundaries. A skill describes how to call the tools and does not grant access.

## Reading attachments

1. Call `outlook_list_attachments` with `user` and `message_id` to inspect attachment metadata (`id`, `name`, `contentType`, `size`, `kind`).
2. Choose the tool by purpose and size:
   - **Small inline reads (`outlook_get_attachment`):** Returns UTF-8 text up to `OUTLOOK_MAX_ATTACHMENT_BYTES` (default 256 KiB, body capped at `OUTLOOK_MAX_BODY_CHARS`) or base64 for binary/non-UTF-8 files up to `OUTLOOK_MAX_ATTACHMENT_BASE64_BYTES` (default 32 KiB). Larger files return metadata only.
   - **Saving attachments to SharePoint (`outlook_save_attachment_to_sharepoint`):** Transfers any provider-supported file attachment directly from Outlook to SharePoint server-side with bounded memory and no connector-defined size ceiling below provider limits. Never pull attachment bytes into model context to upload them manually.

## Selecting the SharePoint destination

Always resolve the destination explicitly in the **same tenant** before calling `outlook_save_attachment_to_sharepoint`:

1. Call `sharepoint_list_sites` (or `sharepoint_get_site`) to choose `site_id`.
2. Call `sharepoint_list_drives` with `site_id` to choose `drive_id`.
3. Optionally call `sharepoint_list_folder` with `site_id` and `drive_id` to choose `parent_item_id` (omit `parent_item_id` to write to the drive root).
4. Call `outlook_save_attachment_to_sharepoint` with:
   - `user`, `message_id`, `attachment_id`
   - `site_id`, `drive_id`, optional `parent_item_id`
   - optional `name` (single filename segment; defaults to the attachment's `name`)
   - optional `conflict` (`"fail"` | `"replace"` | `"rename"`; defaults to `"fail"`)
   - optional `idempotency_key` for explicit caller retries

## Supported attachment types and limits

- **Supported types:** `file` attachments (`fileAttachment`) only. `item` attachments (embedded messages/events), `reference` attachments (cloud links), and `unknown` attachment types are refused before download.
- **Provider limits:**
  - **Exchange / Microsoft Graph:** Supports standard Outlook file attachments up to Graph/Exchange limits (~150 MiB).
  - **SharePoint / OneDrive:** Files `<= 4 MiB` (4,194,304 bytes) upload via simple `PUT`; files `> 4 MiB` automatically stream through a Microsoft Graph resumable upload session with 320 KiB-aligned chunks (up to SharePoint's 250 GB file limit, subject to site storage quota and SharePoint filename/path character rules).
- **Permissions and controls:**
  - Outlook mail-read controls apply (`OUTLOOK_MAIL_READ_ENABLED`, tenant `mailRead`, `mailReadMailboxes`, optional `personScope`, and `MailFolderGuard` excluding Conversation History, hidden, and recoverable folders). When `personScope` is `enforce`, a verified human reads only their own mailbox plus mailboxes mapped to that actor; an allowlisted ingest identity keeps tenant-wide read; a persona turn with no verified human actor is refused.
  - SharePoint write controls apply (`SHAREPOINT_WRITES_ENABLED`, `SITE_ALLOWLIST`, drive-to-site binding, `actorAcl`, and `hubAgent` scopes). Both servers must be enabled for the tenant and tool policy must allow `outlook_save_attachment_to_sharepoint`, `outlook_get_attachment`, and `sharepoint_upload_file`.
  - Cross-tenant transfers are refused: tenant identity is derived solely from the caller's gateway credential.

## Conflicts, retries, and receipts

- **Default fail on conflict:** `conflict` defaults to `"fail"`, returning a clear error if the target file already exists.
- **Idempotent retries:** Retries of the same transfer (or with the same `idempotency_key`) avoid creating duplicate files after transient interruptions or ambiguous final-chunk completion.
- **Concise receipt:** On success, only metadata is returned (`name`, `size`, `id`, `driveId`, `parentItemId`, `url`, `mode`, and `deduplicated` when replayed). Attachment bytes, base64 payloads, tokens, and SharePoint upload session URLs never appear in tool responses, prompts, or logs.
