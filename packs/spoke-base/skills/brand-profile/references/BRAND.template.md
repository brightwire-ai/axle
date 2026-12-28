# Firm brand — DRAFT

These are provisional document defaults, not evidence of the firm's brand. Replace the
company name and proposed choices from verified sources before requesting approval.
`secondary` is the readable body-text color, not necessarily the website's secondary button color.
`accent` is reserved for brand accents; current document writers primarily use primary/body colors.

```axle-brand-v1
{
  "schemaVersion": 1,
  "company": "Firm name",
  "revision": 1,
  "status": "DRAFT",
  "colors": {"primary": "#1F3A5F", "secondary": "#333333", "accent": "#F2B134", "muted": "#6B7A90"},
  "fonts": {"heading": "Calibri", "body": "Calibri"},
  "logo": null,
  "approval": null
}
```

## Source evidence and unresolved choices

- Palette: provisional defaults; actual firm palette to confirm.
- Fonts: provisional defaults; installed fonts may substitute in the reader's application.
- Logo: not supplied. Import an approved PNG and record its checksum; publicUrl is optional.
- Footer: absent until wording is approved. Add optional `footerText` only when needed.

## Voice and claims

- Tone: to confirm.
- Approved claims: none recorded.
- Prohibited claims: do not invent experience, credentials, guarantees or client endorsements.

## Approval history

No owner approval recorded. To lock, replace null approval with
`{"by":"owner account/name","at":"2026-09-27T12:00:00Z","evidence":"exact approval or message reference"}`
using the actual evidence and timestamp, and set status to LOCKED.
