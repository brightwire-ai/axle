# msteams-line-breaks

**What:** after `formatMSTeamsMarkdown` (`@openclaw/msteams` `dist/.setup/messenger-*.cjs`) renders a
reply, every newline becomes `<br>`: a blank line becomes `<br><br>`, a single newline `<br>`. Code
fences, consecutive pipe-table rows and consecutive blockquote lines keep real newlines. Every Teams
text path goes through that function: replies, `message` sends, edits and finalized streaming
replies.

**Why:** OpenClaw sends Teams bot text with no `textFormat`, so Teams uses its default text mode. That
mode renders a blank line as a bare line break with no paragraph gap and drops single newlines. The
formatter's `- ` → `• ` bullet lines then collapse into one run-on line. Microsoft Learn ("Format
agent messages") lists `<br>` as supported in default mode. Casey's A/B on 2026-10-08 in the
Tenant D DM: the `\n\n` message rendered as a wall with the bullets on one line, and the
`<br><br>` message rendered with paragraph gaps and one bullet per line.

**Upstream (openclaw 2026.9.5, checked against 2026.9.9 and main on 2026-10-08):** no fix, no config
key, and no open issue for this. Microsoft's `textFormat: "extendedmarkdown"` (developer preview) is
the long-term replacement. Drop this patch once OpenClaw sends that and it is generally available
on desktop and mobile.

**Verify:** `line-breaks.test.mjs` (Cloud Build `check-patches` runs it against the patched plugin).
Live: an agent reply in Teams with two paragraphs and a bullet list shows a gap between paragraphs
and one bullet per line.
