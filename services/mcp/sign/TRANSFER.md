Exact PDF source transfer
=========================

Use `driveFileId` for Drive sources. Sign forwards the verified gateway identity
server to server to `GET /internal/pdf/<id>` on mcp-gdrive; Drive still enforces
its tenant credential and folder allowlist. PDF data never enters the model
context. Responses contain hashes and metadata only. An inline local PDF must
include its original `sourceSha256`, calculated before base64 encoding.

Documenso normally normalizes PDFs. The opt-in tenant-local `draft-pdf` sidecar
uses Documenso's existing database (BYTES_64) or S3 storage and schema to persist the exact confirmed
source. It verifies signed gateway identity, tenant binding, API-token access to
the specific document, DRAFT state under a row lock, one envelope item, and that
replacement leaves all existing fields valid. It uploads a fresh immutable key,
GETs it and compares SHA-256 before committing the source pointer and audit row.
In database mode it persists base64 without text decoding and re-reads both data columns before commit. It retains the prior DocumentData row and records its id in the audit for recovery. In S3 mode the prior storage object is retained; no recipient, field, title, or status is
changed. No distribution operation exists in this endpoint. It supports legacy
version-1 documents such as an existing draft created through the v2 document API.

`sign_create_document` creates once and then uses this endpoint to restore and
verify the exact source. If the source endpoint fails after create, the error
identifies the draft: inspect and repair that id, never blindly create again.
`sign_replace_pdf` repairs an existing draft with the same checks. The endpoint
commits only on a real source/upload hash match. Storage corruption rolls back
the database update. There is no automatic retry of either write.

Deployment: publish mcp-sign and mcp-gdrive images plus axle-hub and
module-documenso charts. Set `agentTools.draftPdf.enabled`, pin `image` to the
published mcp-sign digest, and set `gatewayPublicKeyPem` to the gateway's public
verification key. No private signing key is copied. The endpoint is reachable
only from the Sign pod on port 8081, with no edge route. Extend platform Sign
egress to 8081 and to mcp-gdrive:8080, and deploy the hub chart allowing that
specific ingress peer. `GDRIVE_TRANSFER_URL` and `SIGN_REPAIR_URL_TEMPLATE` allow
operator-supplied service addresses; they are never model arguments.
