#!/usr/bin/env python3
"""Teams bot text keeps its paragraph breaks and list lines.

Teams' default bot text mode (no textFormat) renders a blank line as a bare
line break and drops single newlines, so paragraphs run together and a
bullet list collapses into one line. Default mode supports <br>. After
formatMSTeamsMarkdown renders, turn each newline outside code fences,
pipe-table rows and blockquote runs into <br>. See README.md.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

args = parse_args("msteams line breaks")

MARK = "/* axle msteams-line-breaks */"

messenger = find_one(
    args.dist,
    "extensions/msteams/dist/.setup/*.cjs",
    "function formatMSTeamsMarkdown(markdown, tableMode) {",
)

# Raw string: the JavaScript source is written exactly as it appears here.
HELPER = r"""function axleMSTeamsLineBreaks(text) {
	/* axle msteams-line-breaks */
	if (typeof text !== "string" || !text.includes("\n")) return text;
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const fenceOf = (line) => {
		const m = /^\s*(`{3,}|~{3,})/.exec(line);
		return m ? m[1] : null;
	};
	const isTableRow = (line) => /^\s*\|/.test(line);
	const isQuote = (line) => /^\s*>/.test(line);
	let fence = null;
	let out = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (i > 0) {
			const prev = lines[i - 1];
			const keep = fence !== null || fenceOf(line) !== null || fenceOf(prev) !== null || isTableRow(prev) && isTableRow(line) || isQuote(prev) && isQuote(line);
			out += keep ? "\n" : "<br>";
		}
		out += line;
		const f = fenceOf(line);
		if (f) {
			if (fence === null) fence = f;
			else if (f[0] === fence[0] && f.length >= fence.length) fence = null;
		}
	}
	return out;
}
function formatMSTeamsMarkdown(markdown, tableMode) {"""

replace_once(
    messenger,
    "function formatMSTeamsMarkdown(markdown, tableMode) {",
    HELPER,
    MARK,
    args.mode,
)

replace_once(
    messenger,
    "\treturn protectedValues.reduce((text, { prefix, values }) => restoreTokens(text, prefix, values), restoreTokens(rendered, `${tokenPrefix}c`, codeRegions));\n}",
    "\treturn axleMSTeamsLineBreaks(protectedValues.reduce((text, { prefix, values }) => restoreTokens(text, prefix, values), restoreTokens(rendered, `${tokenPrefix}c`, codeRegions))); /* axle msteams-line-breaks: return */\n}",
    "/* axle msteams-line-breaks: return */",
    args.mode,
)
