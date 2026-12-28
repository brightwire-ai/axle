---
name: brand-profile
description: Maintain the firm's BRAND.md during onboarding or a brand change, reuse approved colors, fonts, logo and voice in documents, and compose brand image assets (covers, banners, thumbnails) with the browser.
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/brand-profile.eval.yaml
  origin: legacy brand-extraction workflow migrated to canonical versioned profile and governed document tools
---

# Brand profile

The maintaining assistant keeps `BRAND.md` in its main workspace. Other agents use
`brand_profile_get` to read that same profile; do not maintain conflicting copies.
The file contains one `axle-brand-v1` JSON block plus human-readable source evidence,
voice, approved claims, prohibited claims and approval history. Start from
[the template](references/BRAND.template.md). This is firm-wide data: no client,
matter or private conversation information belongs here.

During owner onboarding, finish the person's request first. For the brand topic:

1. Read the existing profile and the firm's own supplied brand kit or website.
   Record source URLs/file ids and the observation date beside each proposed choice.
   Extract actual colors and font names; distinguish evidence from a proposed fallback.
   A theme default, platform logo or another tenant's kit is not this firm's approved brand.
2. Create `DRAFT` with `approval: null`. Keep unknown choices explicitly noted outside
   the JSON block; template values are provisional. Import legacy prose by preserving
   its source file and translating its tokens into a draft. Never infer approval from
   the word "locked" in an imported document.
3. For a logo, download the owner-supplied PNG with governed document tools, then call
   `brand_logo_import` with its base64 bytes. Copy the returned SHA-256 into `logo`.
   The tool stages `brand-logo.png`; it does not approve or publish anything. Use
   `logo: null` if the logo is unknown. SVG needs conversion by the technical team.
   `publicUrl` is optional and only for an already-public approved image. Never make
   a private logo public just to make Google Docs work.
4. Show the exact palette, heading/body fonts, logo and footer in a review draft.
   Word/PowerPoint: `office_document_save` with `brand_mode: preview`, filename
   beginning `DRAFT-`. Google Docs: pass the profile as `brand`, `brandPreview: true`,
   and a title beginning `DRAFT-`. Explain unresolved choices in ordinary language.
5. Ask the verified owner named in USER.md to approve the specific revision after
   showing it. Record their account/name, timestamp and exact approval or message
   reference in `approval`, then set `status: LOCKED`. A request to migrate the
   platform is not approval of a palette. Someone else's suggestion remains a draft.
6. For later changes, preserve the old revision in approval history, increment
   `revision`, clear `approval`, and return to `DRAFT` before replacing assets.
   Keep existing approved outputs; do not silently restyle them.

For ordinary documents, `office_document_save` applies LOCKED branding automatically.
Read and report its branding notice if it uses standard styles. Google Docs creation
uses the exact profile returned by `brand_profile_get` as `brand`; leave preview off.
Appending inherits the document's named styles and does not replace its logo or footer.
A private-only logo is omitted from Google Docs with a warning; Word/PowerPoint embed it.
The recorded approval is an audit record maintained by the assistant, not a digital signature.

Keep onboarding partial while brand approval is pending, without blocking other work.
Website/Pulse brand.json remains a separate consumer: ask engineering to synchronize an
approved revision when requested. This workflow never publishes the firm's profile to a wiki.

## Image assets (covers, banners, thumbnails, social tiles)

Requests for a LinkedIn cover, a page banner, a thumbnail or a similar bitmap follow
[references/image-assets.md](references/image-assets.md): compose the design as HTML or inline
SVG from the LOCKED profile, render it in the browser at the exact pixel size (`about:blank`,
resize, evaluate, screenshot), check the returned image, and attach each file to the final reply
with a standalone `MEDIA:` line. Screenshots do not survive a gateway restart and cannot be
uploaded to SharePoint from the spoke, so deliver in the same turn and keep the markup in the
workspace for regeneration. State the platform's current size limits from the reference, not from
memory.
