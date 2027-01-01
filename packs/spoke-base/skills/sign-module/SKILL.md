---
name: sign-module
description: >-
  Prepare one PDF for signature, add confirmed recipients and signature fields,
  distribute without email by default, and check status through this spoke's Sign
  MCP tools. Available to every persona; no shell or engineering handoff.
metadata:
  owner: axle-platform
  version: 1.2.1
  verification: fixtures/sign-module.eval.yaml
  origin: "Sign module through tenant-scoped MCP tools; gateway approval for added recipients and distribution."
---

# sign-module

Use this for signature requests on a spoke with the Sign module. Every persona calls its
own `sign-<persona>` MCP client directly. OpenClaw tool names are
`sign-<persona>__sign_<operation>`; use the matching tools in your tool list. No engineering
handoff, shell, credential access or raw HTTP is needed. If tools are missing, report that
the Sign MCP integration needs enabling and stop. Do not substitute another persona.

## Confirm before creating or sending

Before `sign_create_document`, confirm in this conversation:

- the one PDF and its source
- the title
- every recipient's name, email and role
- field placement and distributionMethod (`NONE` unless email was explicitly requested)

Read that list back and wait for an explicit yes. A pasted recipient list is not approval.
One document per confirmation. No bulk sends: do not walk a folder, spreadsheet, CRM list
or any address the human has not confirmed. Never add a CC or signer on your own.
Set `confirmed: true` only after that approval. It records your assertion of the human's
approval; the tool cannot verify the conversation for you. `confirmed` and `emailRequested`
are intent markers, not the control. `sign_add_recipient` and `sign_distribute` go through
gateway approval.

## Prepare and read back

1. Obtain the PDF with the existing file tool. For Drive use your own
   `gdrive-<persona>__gdrive_download_file` with the confirmed fileId; use its returned
   base64 as `pdfBase64`. The Drive tool enforces its allowlist. Sign accepts one uploaded
   PDF, at most 10 MB; no public URL, local path, or shell is needed. If bytes are unavailable
   or exceed the limit, stop and explain the limitation.
2. Call `sign_create_document` with `title`, `pdfBase64`, the exact `recipients`
   (`name`, `email`, `role`) and `confirmed: true`. Roles include `SIGNER`, `APPROVER`,
   `VIEWER`, `CC`, `ASSISTANT`. The returned numeric `id` is the `documentId` for later calls.
   This creates a draft with no email. Create exactly once. If the outcome is uncertain,
   list/get existing documents before any retry; never blindly create again.
3. If needed, `sign_add_recipient` adds one separately confirmed recipient with
   `documentId`, `recipient` and `confirmed: true`. That call goes through gateway approval.
   Do not re-add recipients included at creation.
4. Call `sign_get_document` to obtain recipient ids, then `sign_add_field` with
   `documentId`, `confirmed: true` and `field`. For example:

   ```json
   {"recipientId": 7, "type": "SIGNATURE", "pageNumber": 3, "pageX": 12, "pageY": 36, "width": 36, "height": 6}
   ```

   Page numbers start at 1; coordinates and dimensions are percentages. Confirm placement
   before adding fields. Every SIGNER needs at least one SIGNATURE field before distribution.
5. Read back with `sign_get_document`. Verify id, title, recipients and fields against the
   confirmation, including page 3 when requested. Show those details to the human and ask
   for a fresh explicit yes before distribution. Stop on a mismatch.

## Brightwire signature page

Use this page only for our paper. Rebuild our paper to this one signature page
before signing. Someone else's paper is not reformatted: place fields from their
existing signature block in the Sign app instead, and these percentages do not
apply to it. Keep the printed page: if the page layout changes, the percentages
move.

The signature block is its own page, plain text, not a table. The customer's
legal name comes first and Brightwire AI, LLC second; both bold. No blank line
under By. Name and title stay blank on both sides. The page is the page whose
first line is SIGNATURES; do not hardcode a page number.

Fields go on the Brightwire block only; the customer block has no fields. All
four fields use width 11.2781954887218 and height 2.905832854072707:

- SIGNATURE (By): pageX 17.73182957393484, pageY 44.01483090928353
- NAME: pageX 18.1077694235589, pageY 48.17985800012107
- TEXT (title): pageX 18.1077694235589, pageY 52.53860728123013
- DATE: pageX 18.35839598997494, pageY 56.80049546720343

`sign_add_field` can add SIGNATURE only. NAME, TEXT and DATE stay a Sign-app
placement until the tool can add them; do not claim the tool added those three.
sales-task-order, a future MSA skill and any other Brightwire legal document
reference this section and do not copy these coordinates. This change does not
create or email a Sign document; the confirm-before-send rules above stand.

## Distribute

Call `sign_distribute` with one `documentId`, `confirmed: true`, and `distributionMethod`.
Distribution goes through gateway approval. `confirmed` and `emailRequested` remain intent
markers, not the control. Its upstream operation is `POST /api/v2/document/distribute`.

- `NONE` prepares In-app signing without emailing a signing link. This is the default.
- `EMAIL` also requires `emailRequested: true`, only when the human explicitly asked for
  email and confirmed the recipients. Do not default to `EMAIL`. Emailed links depend on the
  platform mail relay. Do not send mail through another tool to work around a failure.

Both methods require the fresh approval after readback. Do not create a second document
if mail fails. Inspect the existing document's status before retrying; report the failure
and await direction. The tool refuses to distribute a document that is no longer DRAFT.
The distribution result contains id and status only; honor a request to return only those.

## Read-only status

`sign_list_documents` accepts `page` and `perPage`. `sign_get_document` returns safe document
metadata, recipients and fields. `sign_get_status` returns id and status only. These reads
need no creation/send approval. Status can be DRAFT, PENDING, COMPLETED, REJECTED or CANCELLED.
Report signingStatus and completedAt when available and requested.

## Credentials and downloads

Only the MCP server reads `DOCUMENSO_API_TOKEN`, supplied by the operator's
`tenant--<slug>--DOCUMENSO_API_TOKEN` secret mount (or tenant-scoped server env). Never print the token. If the slot is not mounted, the operator must fix the integration; do not seek
credentials or obtain shell access. Never expose API tokens, recipient tokens or signing URLs
in chat, cards, logs, or handoffs. Tools deliberately omit those values.

The current tool does not download PDFs. For a sealed PDF request, explain this limitation
and direct the human to the Sign app; do not invent a download result. A sealed download is
valid only when COMPLETED and must include the signing certificate page. The upstream
`/api/v2/document/{documentId}/download?version=signed` is an operator reference, not a tool
or permission to call HTTP yourself. Never call `/api/v1`.
