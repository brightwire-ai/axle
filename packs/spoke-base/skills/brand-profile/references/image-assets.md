# Brand image assets: covers, banners, thumbnails, social tiles

The spoke has no image generator. Brand-consistent bitmap assets are composed as HTML or inline
SVG, rendered in the pod's headless browser at the exact pixel size, screenshotted, and delivered as
an attachment in the reply. Everything below was verified on OpenClaw 2026.9.5 (2026-09-30).

## What works and what does not

| Step | Works | Refused or missing |
|---|---|---|
| Load the design | `browser` navigate to `about:blank`, then `act` kind `evaluate` writing the markup into the page | navigate to `file:` or `data:` URLs (blocked: only http/https and about:blank) |
| Exact size | `act` kind `resize` with the target width and height, then `screenshot` (viewport, not full page) | resizing after the screenshot; `fullPage` on a design that is taller than the viewport |
| Check the result | read the screenshot the tool returns in the same call | `view_image` on the screenshot path (workspace-only seats cannot read the runtime media folder) |
| Deliver | a standalone `MEDIA:<path>` line in the final reply; Teams shows images inline in direct chats and channels | `sharepoint_upload_file` (needs the file bytes as base64, which nothing on the spoke can produce from a screenshot); saving the PNG into the workspace |
| Keep it | the HTML/SVG source in the workspace under `assets/` so the asset can be regenerated | the PNG itself: screenshots live in the gateway's runtime folder and vanish when the gateway restarts, so deliver in the same turn |

Fonts: system fonts or Google Fonts (fonts.googleapis.com / fonts.gstatic.com are on the tenant egress
allowlist). Wait for `document.fonts.ready` inside the evaluate before screenshotting. Bitmap logos
cannot be embedded (no way to read the PNG bytes into the page); recreate simple marks as SVG from the
approved palette, or say plainly that the photographic logo needs the technical team.

## Recipe

1. Read the LOCKED profile (`brand_profile_get` or BRAND.md): colours, fonts, mark, approved claims.
   Draft assets from a DRAFT profile are labelled as drafts in the reply.
2. Write the markup to `assets/<name>.html` in the workspace (body margin 0, background set, the
   design sized to the target in CSS pixels). Inline SVG for marks and patterns.
3. `browser` action `navigate`, url `about:blank`.
4. `browser` action `act`, kind `resize`, width and height = the target pixels.
5. `browser` action `act`, kind `evaluate`, fn: `document.open(); document.write(<the markup as a JS
   string>); document.close(); return document.fonts.ready.then(() => document.title || 'ok')`.
6. `browser` action `screenshot` (default viewport capture; no `fullPage`). Inspect the image the tool
   returns: crispness, centring, safe margins, contrast. Iterate on the markup if needed.
7. Repeat 3-6 per asset. Then answer in one final reply: what each file is, the size, and one
   standalone line per file:

   ```text
   MEDIA:/home/node/.openclaw/runtime/media/outbound/<file>.png
   ```

   The line must stand alone in plain text: not inside a code fence, not bold, not after prose on the
   same line, or it is sent as text instead of a file. Use the exact path the screenshot returned.
8. If the browser reports "profile openclaw is not running" or a tool is suddenly unreachable, the
   gateway is being replaced (a platform rollout). Say so, keep the markup in the workspace, and offer
   to regenerate on the next turn; do not report a lost turn as a permanent failure.

## LinkedIn Company Page (verified 2026-09-30, LinkedIn help article a563309)

| Asset | Recommended | Minimum | Format |
|---|---|---|---|
| Logo | 400 x 400 | 268 x 268 | PNG or JPEG, under 3 MB; shown on light and dark backgrounds, a transparent logo lands on white |
| Cover | 1512 x 256 | 1512 x 256 | PNG or JPEG, under 3 MB; LinkedIn may trim it horizontally or vertically per device |

Keep anything that matters (a wordmark, a single hero mark) inside the central 60% of the cover and
away from the bottom-left corner, where the page's logo tile and name overlap the cover on desktop.
A cover without text cannot be broken by the crop; offer both variants when text is requested.
