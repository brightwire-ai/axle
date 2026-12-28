#!/usr/bin/env python3
"""Teams bot text gets header/value bullets instead of Markdown pipe tables.

Text-only Teams messages do not render pipe tables, and the formatter's table
modes "code" (default) and "off" both deliver pipe syntax. Before
formatMSTeamsMarkdown converts tables, rewrite each ordinary pipe table
outside code into header/value bullets, whatever the table mode. See README.md.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

args = parse_args("msteams table bullets")

MARK = "/* axle msteams-table-bullets */"
INPUT_MARK = "/* axle msteams-table-bullets: input */"
SIGNATURE = "function formatMSTeamsMarkdown(markdown, tableMode) {"

messenger = find_one(args.dist, "extensions/msteams/dist/.setup/*.cjs", SIGNATURE)

# Raw string: the JavaScript source is written exactly as it appears here.
HELPER = r"""function axleMSTeamsTableBullets(markdown) {
	/* axle msteams-table-bullets */
	if (typeof markdown !== "string" || !markdown.includes("|")) return markdown;
	const indentWidth = (indent) => {
		let col = 0;
		for (const ch of indent) col += ch === "\t" ? 4 - col % 4 : 1;
		return col;
	};
	const lines = [];
	const lineRe = /([^\n]*?)(\r?\n|$)/y;
	while (lineRe.lastIndex < markdown.length) {
		const m = lineRe.exec(markdown);
		const parts = /^((?: {0,3}>[ \t]?)*)([ \t]*)([^]*)$/.exec(m[1]);
		const cols = indentWidth(parts[2]);
		lines.push({
			raw: m[0],
			eol: m[2],
			quote: parts[1],
			indent: parts[2],
			body: parts[3],
			depth: parts[1].split(">").length - 1,
			cols,
			code: cols >= 4
		});
	}
	const fenceOpen = (line) => {
		if (line.code) return null;
		let base = line.cols;
		let rest = line.body;
		let listIndent = 0;
		while (true) {
			const lm = /^((?:[-*+]|\d{1,9}[.)]))([ \t]+)(.*)$/.exec(rest);
			if (!lm) break;
			const markerWidth = lm[1].length;
			let wsCol = base + markerWidth;
			for (const ch of lm[2]) wsCol += ch === "\t" ? 4 - wsCol % 4 : 1;
			if (wsCol - (base + markerWidth) > 4) return null;
			base = wsCol;
			listIndent = base;
			rest = lm[3];
		}
		const m = /^(`{3,}|~{3,})([^]*)$/.exec(rest);
		if (!m || m[1][0] === "`" && m[2].includes("`")) return null;
		return {
			char: m[1][0],
			size: m[1].length,
			depth: line.depth,
			listIndent
		};
	};
	const fenceClose = (line, open) => {
		if (line.depth !== open.depth) return false;
		if (open.listIndent === 0 ? line.code : line.cols < open.listIndent || line.cols - open.listIndent >= 4) return false;
		const m = /^(`{3,}|~{3,})[ \t]*$/.exec(line.body);
		return m !== null && m[1][0] === open.char && m[1].length >= open.size;
	};
	const cellsOf = (body) => {
		if (!body.startsWith("|")) return null;
		const cells = [];
		let cell = "";
		let pipes = 0;
		let codePipe = false;
		for (let i = 0; i < body.length; i++) {
			const ch = body[i];
			if (ch === "\\" && i + 1 < body.length) {
				cell += ch + body[++i];
				continue;
			}
			if (ch === "`") {
				let openEnd = i;
				while (openEnd < body.length && body[openEnd] === "`") openEnd++;
				const ticks = openEnd - i;
				let closeEnd = -1;
				let innerPipe = false;
				for (let j = openEnd; j < body.length; j++) {
					if (body[j] === "\\" && j + 1 < body.length && (body[j + 1] === "\\" || body[j + 1] === "|")) {
						j++;
						continue;
					}
					if (body[j] === "|") {
						innerPipe = true;
						continue;
					}
					if (body[j] === "`") {
						let runEnd = j;
						while (runEnd < body.length && body[runEnd] === "`") runEnd++;
						if (runEnd - j === ticks) {
							closeEnd = runEnd;
							break;
						}
						j = runEnd - 1;
					}
				}
				if (closeEnd !== -1) {
					cell += body.slice(i, closeEnd);
					if (innerPipe) codePipe = true;
					i = closeEnd - 1;
					continue;
				}
				cell += body.slice(i, openEnd);
				i = openEnd - 1;
				continue;
			}
			if (ch === "|") {
				pipes += 1;
				cells.push(cell.trim());
				cell = "";
				continue;
			}
			cell += ch;
		}
		if (pipes < 2 || !/^[ \t]*$/.test(cell)) return null;
		cells.shift();
		return cells.length > 0 ? { cells, codePipe } : null;
	};
	const isMarkupOnly = (text) => /^[*_\- \t]+$/.test(text);
	const hasOddTrailingBackslashes = (text) => /(?:^|[^\\])(?:\\\\)*\\$/.test(text);
	const bold = (text) => {
		if (isMarkupOnly(text)) return null;
		if (text.length > 4 && text.startsWith("**") && text.endsWith("**")) {
			const inner = text.slice(2, -2);
			if (inner.startsWith("*") || inner.endsWith("*") || hasOddTrailingBackslashes(inner)) return null;
			return text;
		}
		if (text.startsWith("*") || text.endsWith("*") || hasOddTrailingBackslashes(text)) return null;
		return `**${text}**`;
	};
	const isUnsafeBullet = (text) => isMarkupOnly(text) || /^(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|#{1,6}(?:[ \t]|$)|>|\[[ xX]\](?:[ \t]|$)|\[[^\]]+\]:[ \t]*\S|`{3,}[^`]*$|~{3,})/.test(text);
	const tableAt = (start) => {
		const head = lines[start];
		const next = lines[start + 1];
		if (!next || head.code || next.code || next.depth !== head.depth) return null;
		const headParsed = cellsOf(head.body);
		const delimParsed = cellsOf(next.body);
		if (!headParsed || !delimParsed || !delimParsed.cells.every((cell) => /^:?-+:?$/.test(cell))) return null;
		const headers = headParsed.cells;
		let malformed = headParsed.codePipe || delimParsed.codePipe || delimParsed.cells.length !== headers.length;
		const candidates = [];
		let end = start + 2;
		for (; end < lines.length; end++) {
			const row = lines[end];
			if (row.code || row.depth !== head.depth || !row.body.startsWith("|")) break;
			const parsed = cellsOf(row.body);
			if (!parsed) {
				malformed = true;
				break;
			}
			candidates.push(parsed);
		}
		for (const parsed of candidates) {
			if (parsed.codePipe || parsed.cells.length > headers.length) malformed = true;
		}
		if (malformed || headers.every((cell) => cell === "")) return {
			end,
			text: null
		};
		const blocks = [];
		for (const { cells } of candidates) {
			const block = [];
			if (headers.length > 1) {
				let promoted = false;
				for (let column = 0; column < cells.length; column++) {
					if (!cells[column]) continue;
					if (!promoted) {
						const label = bold(cells[column]);
						if (label === null) return {
							end,
							text: null
						};
						block.push(label);
						promoted = true;
					} else {
						const header = bold(headers[column] || `Column ${column + 1}`);
						if (header === null) return {
							end,
							text: null
						};
						block.push(`- ${header} — ${cells[column]}`);
					}
				}
			} else if (cells[0]) {
				if (isUnsafeBullet(cells[0])) return {
					end,
					text: null
				};
				block.push(`- ${cells[0]}`);
			}
			if (block.length > 0) blocks.push(block);
		}
		if (candidates.length === 0) {
			const follow = lines[end];
			if (follow && follow.depth === head.depth && follow.body !== "") return {
				end,
				text: null
			};
			const items = headers.filter((cell) => cell !== "");
			if (items.some(isUnsafeBullet)) return {
				end,
				text: null
			};
			blocks.push(items.map((cell) => `- ${cell}`));
		} else if (blocks.length === 0) return {
			end,
			text: null
		};
		const prefix = head.quote + head.indent;
		const eol = head.eol;
		return {
			end,
			text: blocks.map((block) => block.map((entry) => prefix + entry).join(eol)).join(eol + prefix.trimEnd() + eol) + lines[end - 1].eol
		};
	};
	let fence = null;
	let count = 0;
	let out = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (fence !== null && (line.depth < fence.depth || fence.listIndent > 0 && line.depth === fence.depth && line.body !== "" && line.cols < fence.listIndent)) fence = null;
		if (fence !== null) {
			if (fenceClose(line, fence)) fence = null;
			out += line.raw;
			continue;
		}
		const opened = fenceOpen(line);
		if (opened !== null) {
			fence = opened;
			out += line.raw;
			continue;
		}
		const table = line.body.startsWith("|") ? tableAt(i) : null;
		if (!table) {
			out += line.raw;
			continue;
		}
		if (table.text === null) for (let j = i; j < table.end; j++) out += lines[j].raw;
		else {
			out += table.text;
			count += 1;
		}
		i = table.end - 1;
	}
	if (count === 0) return markdown;
	console.log(`[msteams] axle table rewrite count=${count}`);
	return out;
}
"""

replace_once(messenger, SIGNATURE, HELPER + SIGNATURE, MARK, args.mode)

replace_once(
    messenger,
    '\tif (markdown === "") return markdown;',
    '\tif (markdown === "") return markdown;\n\tmarkdown = axleMSTeamsTableBullets(markdown); '
    + INPUT_MARK,
    INPUT_MARK,
    args.mode,
)
