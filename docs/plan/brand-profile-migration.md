# Brand profile migration

## Scope and source findings

Migrate the legacy brand-extraction/onboarding workflow into the Axle shared pack and
Office/Google Docs writers. Legacy prose parsers and the marketing template had different
headings; merely mounting the old skill did not make branding work. The first Office tool
release also omitted writer brand/logo flags. Google Docs had markdown but no brand styling.

Tenant D's content repository explicitly calls its current colors and logos neutral
Axle placeholders. They are not approved firm branding. Create a sourced DRAFT; never copy
Tenant C's approved identity into this tenant. Keep private matter data out of BRAND.md.

## Contract

Canonical file: main workspace BRAND.md, one fenced axle-brand-v1 JSON block. Fields:
schemaVersion 1, company, positive revision, DRAFT/LOCKED status, colors (primary heading,
secondary body text, accent, muted), fonts (heading/body), nullable logo (SHA-256 of fixed
brand-logo.png, optional already-public HTTPS URL), optional footerText, nullable approval
(by, ISO timestamp, evidence). Strict validation rejects unknown fields. Prose records
source evidence, unresolved choices, voice, claims and history. Approval is a maintained
workflow record, not a cryptographic attestation. Changes return to DRAFT and clear approval.

Office applies only LOCKED profiles by default. Missing/draft profiles explicitly report
standard styling. Explicit previews require DRAFT- filenames. Private PNGs stay private and
are embedded in Office. Google Docs consumes the same profile, creates named styles and
optional header logo/footer; its image API requires a public URL and reports private-logo
omission. Append inherits existing named styles and does not restyle old text or recreate
headers. Brand API failures return the created document link with incomplete status.

brand_profile_get is read-only and separately rostered. brand_logo_import is limited to the
maintaining assistant, stages a bounded PNG at one fixed path, and refuses LOCKED profiles.
No shell access or caller-specified local paths are added. Uploads retain governed tenant
identity, allowlists, write gates, no-overwrite behavior and anonymous-link prohibition.

## Implementation and rollout

1. Shared pack: profile validation/reader, logo staging, branded Office render, separate
   heading/body fonts, onboarding skill, Google Docs instructions and regression tests.
2. Hub gdrive: optional profile parameter with strict schema; preserve unbranded clients;
   style requests, footer/header, clear partial-result handling and regression tests.
3. Signed builds; publish and pin exact digests through fleet review. Enable readers for
   EC main, engineering and reviewer; writing remains main-only. Carry only changed tool
   and skill entries into persisted overlay, with backup. Seed BRAND.md only if absent.
4. Verify rollout, actual agent tools, synthetic DOCX/PPTX upload/download structure and
   preview/fallback behavior. Verify Google requests with fake API tests, and live on a
   configured Google Workspace tenant when available; EC's document destination is SharePoint.
5. Show owner a concrete sourced profile for approval. Until approval exists, EC remains
   DRAFT; platform implementation must not manufacture a brand decision.

## Rollback

Revert fleet digest/config to the preceding release. Preserve BRAND.md and brand-logo.png:
they are tenant-owned data, not generated pack files. Restore the targeted overlay backup if
needed, without reverting unrelated changes. Existing documents are not rewritten or deleted.
