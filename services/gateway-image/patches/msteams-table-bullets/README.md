# msteams-table-bullets

**What:** before `formatMSTeamsMarkdown` (`@openclaw/msteams` `dist/.setup/*.cjs`) converts tables,
the helper `axleMSTeamsTableBullets` rewrites each ordinary Markdown pipe table into header/value
bullets. A table with more than one column becomes, per body row, the first non-empty cell in bold
on its own line and one `- **<header>** — <value>` line for each remaining non-empty cell. A
one-column table becomes one `- <value>` line per row. A blank line separates body rows. The rewrite
does not depend on the table mode: it runs for `code` (the default), `off` and `bullets`.

```text
| Name | Role     | Team |        **Ada**
|------|----------|------|        - **Role** — Engineer
| Ada  | Engineer | Core |   ->   - **Team** — Core
| Lin  | Designer | Web  |
                                  **Lin**
                                  - **Role** — Designer
                                  - **Team** — Web
```

**Why:** text-only Teams messages do not render pipe tables. The msteams plugin sets no default
table mode, so the mode is `code` and the formatter wraps the table in a code fence. Mode `off`
keeps the raw table. Either way the reader gets pipe syntax. `msteams-line-breaks` keeps table rows
on real newlines, so it preserves that syntax. Prose guidance in a skill is advice. This patch is
deterministic.

**Rules:**

- A table is a header row bounded by outer pipes (`| ... |`), then a delimiter row bounded by outer
  pipes whose cells match `^:?-+:?$`, then zero or more body rows bounded by outer pipes. Optional
  spaces or tabs may follow a closing pipe. Alignment markers are accepted and ignored. `\|` stays
  inside its cell and is delivered as written.
- Tables without outer pipes (such as `Name | Role\n--- | ---\nAda | Engineer`) stay unchanged
  because without outer pipes an immediately following prose line containing `|` (such as
  `Use a | b`) is syntactically indistinguishable from a body row. They fail closed and fall through
  to the upstream table mode.
- After an outer-pipe table, any line that does not start with `|` ends the table and stays byte for
  byte unchanged (including prose lines with pipes such as `Use a | b` or
  ``Then run `ls | wc -l`.``). A following line that starts with `|` without a closing unescaped `|`
  outside inline code (such as `| a | b` or `|`) marks the table malformed and leaves the whole
  table unchanged.
- An empty header cell is labelled `Column <n>`, where `<n>` is the column number counted from 1.
  An empty body cell is skipped. A table with no accepted body rows lists its non-empty header cells
  as bullets only when no non-blank line at the same blockquote depth follows (for example, at end of
  message, before a blank line, or when a blockquote ends). When a non-blank line at the same depth
  follows and no body row was accepted (for example, `| A | B |\n|---|---|\n1 | 2` or
  `| Name | Role |\n|---|---|\nAfter`), or when all headers are empty, the table stays unchanged. A
  table whose body rows contain only empty cells produces no bullets and stays unchanged.
- Fenced code and lines indented by four spaces or a tab are never rewritten. Fences follow the
  CommonMark rules:
  - A fence opens on a line that is not indented code and has, after any blockquote prefix, at
    most three spaces and then three or more backticks or tildes. It may also open directly on a
    list-item marker line (such as ``- ``` `` or ``1. ```md``) when the whitespace after the marker
    is at most four columns. The info string of a backtick fence holds no backtick, so a line that
    starts with an inline span such as `` ```x``` `` opens nothing.
  - A fence closes on a line that is not indented code (or, for a list-item fence, is indented
    between the list item's content column and three spaces past it), has the same blockquote
    depth, and holds a run of the same character at least as long as the opening run, followed only
    by spaces or tabs. A line such as `` ```text `` or `~~~ x` inside the block does not close it.
  - A fence opened inside a blockquote also ends at the first line with a smaller blockquote
    depth, and a list-item fence ends at the first non-blank line indented less than the list
    item's content column. That line is then handled as ordinary text.
  - A fence that never closes runs to the end of the message.
- A quoted table keeps its blockquote prefix on every emitted line.
- The input line ending (`\n` or `\r\n`) is kept. Text outside a rewritten table is byte for byte
  the input. A message with no table returns the same string.
- A malformed table stays unchanged: the delimiter row has a different column count from the
  header, or a body row has more cells than the header. That includes a cell with an unescaped pipe
  inside inline code. The upstream table mode then applies to it.
- A table also stays unchanged when any cell or header emitted as bold or as a bare bullet would lose
  content or change meaning as Markdown: cells made only of `*`, `_`, `-`, and spaces or tabs;
  bold-wrapped cells starting or ending with `*` or an odd number of trailing backslashes; or bare
  bullet cells starting with a Markdown block marker (list marker, ATX heading, blockquote, fenced
  code marker, task-list checkbox, or link reference definition). The upstream table mode then
  delivers the table intact.
- Each call that rewrites a table logs one line, `[msteams] axle table rewrite count=<n>`. The line
  holds the count only, never message text.

**Anchor:** the file under `extensions/msteams/dist/.setup/` that contains
`function formatMSTeamsMarkdown(markdown, tableMode) {`. The helper is inserted before that
signature. The first statement of the body, `if (markdown === "") return markdown;`, gains the call
`markdown = axleMSTeamsTableBullets(markdown);` on the next line. Check mode fails when either
anchor is missing or not unique. The patch targets the current pin `openclaw@2026.10.35`
(`OPENCLAW_VERSION` in the Dockerfile). A later pin move follows the separate patch-strategy work.

**Order:** the msteams plugin tree is copied into the image after `apply.sh` runs, so this patch is
not in `enabled.txt`. The Dockerfile applies it explicitly, directly after `msteams-line-breaks`.
Both patches insert a helper before the same signature. Each leaves the signature unique, so either
order applies and checks cleanly. At run time this helper works on the input and
`axleMSTeamsLineBreaks` works on the output, so bullet lines get `<br>` like any other list.

**Scope:** every Teams text path that calls `formatMSTeamsMarkdown`: reply payloads, proactive
sends, edits and finalized streaming replies. Adaptive Cards and attachments are not text passed
through that function and are unchanged. Other channels are unchanged because only the msteams
plugin is patched. Table mode resolution, routing, recipients and authorization are unchanged.

**Streaming previews:** with `streaming: partial`, the preview chunks are emitted from the raw
reply text and do not pass through `formatMSTeamsMarkdown`. `progress` status text does not pass
through it either. A table can show as pipe text while the reply streams. The finalized reply
replaces the preview and is rewritten. This patch does not add a second site for previews.

**Verify:** `table-bullets.test.mjs` (Cloud Build `check-patches` runs it against the patched
plugin, after `msteams-line-breaks` is applied):

```sh
python3 services/gateway-image/patches/msteams-table-bullets/patch.py \
  --dist <pkg>/dist --root <pkg> --mode check
OPENCLAW_DIST=<patched pkg>/dist node --test \
  services/gateway-image/patches/msteams-table-bullets/table-bullets.test.mjs
```

The two tests that run the real formatter need the `entities` package next to the dist directory
(`<pkg>/node_modules/entities`, at the version in the openclaw `package.json`). The openclaw tarball
does not bundle it. Cloud Build unpacks it before the test and sets `AXLE_REQUIRE_FORMATTER=1`, so
a formatter that fails to load fails the build. Without that variable a standalone run skips those
two tests when the formatter does not load, and the helper tests still run. Live: an agent reply in Teams that contains a table shows one bold
label and its bullets per row, and no pipe characters.

**Remove when:** Teams text messages render Markdown tables, or the deployment deliberately sets
`channels.msteams.markdown.tables: bullets` and accepts the upstream bullet shape. Then delete this
directory, its `COPY` and apply lines in the Dockerfile, and its check, apply and test lines in
`cloudbuild.yaml`.
