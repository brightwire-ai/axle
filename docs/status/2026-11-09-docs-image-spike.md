# Docs image transport spike (P3-1): no result (2026-11-09)

Attempt at [fleet-rendering-plan](../plan/fleet-rendering-plan.md) unit P3-1 (Q3): a tenant-Drive PNG plus a live
`InsertInlineImage` on a test Doc, to settle which permission mode works and whether the inserted image survives
revocation (C10, D-F). Run on 2026-11-09. **Outcome: no spike result.** This note replaces the note the failed run
tried to leave.

## What happened

The spike was attempted by runner `df7ea696-1d10-4579-beb6-9589d241b7ea`. The run failed path policy: its write fell
outside the allowed paths, the checkout was reverted and the run failed, so the status note it drafted was reverted
with the checkout. Nothing from that run survives in this repository.

## Drive and tenant state: unchanged

- No test Doc was created on the canary's Drive.
- No synthetic diagram PNG was uploaded.
- No Drive permission (domain-restricted, per-file grant, or anyone-with-link) was created, so none needed
  revoking.
- The live insert was not run: `InsertInlineImageRequest` was never invoked against any Doc.

The existing mcp-gdrive surface (`gdrive_list_permissions`, `gdrive_unshare` in
`services/mcp/gdrive/src/server.ts`) was not exercised either; no live Drive or Docs call of any kind was made.

## What is not claimed

Because nothing was observed, no technical finding is recorded:

- **No claim that a Drive URI failed.** `InsertInlineImageRequest`'s URI fetch was never tried, so there is no
  evidence for or against any permission mode, and no evidence on whether an inserted image survives revocation.
  Q3 stays fully open.
- **No signed URL is requested.** D-F's ladder still governs the retry: domain-restricted or per-file grant first;
  anyone-with-link for under 60 s only with Casey's explicit yes. A signed-URL workaround is not proposed.

## Plan effect

- P3-1 (Q3) remains open and is the gate it already was: P3-2 onward waits on it.
- **FR-P3-2 is not started.** Per the plan's sequencing rule, `gdrive_doc_insert_image` is not written until the
  spike settles the permission mode; no mcp-gdrive tool code exists from this card and none should until the retry
  lands its result.

## Next

Re-run P3-1 as a fresh card whose OWNS covers the `docs/status/` note it must leave, with the same scope: test Doc
on the canary's Drive, a synthetic diagram (no tenant content), working mode, revocation result and evidence in a
status note.
