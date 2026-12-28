// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Chunkers.
//
// chunkText (v1): byte-safe, multibyte-safe fixed windows. Replaced the bash substring chunking
// that corrupted binary content on spokes; kept for the files source and as the v1 contract.
//
// chunkDocument (v2, docs/plan/rag-platform-plan.md 2.2, RG03): structure-aware. Splits on
// markdown headings, then blocks (paragraphs, lists, tables, fenced code); tables and code stay
// whole up to a hard cap; blocks of one section are merged up to maxTokens; a long section
// carries its last sentence into the next chunk; tiny sections are merged into the next one
// under their common parent. Every chunk text starts with a context header
// "<title> > <section path>" so the embedding and the reranker see where it came from.
//
// Callers MUST pass already-decoded text (binaries are extracted-or-skipped upstream).

const MIN_CONTENT = 50; // skip trivially short docs (matches hub behavior)
const CHUNKER_VERSION = 'v2';

function chunkText(content, { size = 2000, overlap = 200 } = {}) {
  if (typeof content !== 'string') content = String(content == null ? '' : content);
  const len = content.length;
  if (len < MIN_CONTENT) return [];
  if (size <= 0) throw new Error('chunk size must be > 0');
  if (overlap < 0 || overlap >= size) throw new Error('overlap must be >=0 and < size');

  const step = size - overlap;
  const chunks = [];
  let pos = 0;
  while (pos < len) {
    chunks.push(content.slice(pos, pos + size));
    if (pos + size >= len) break;
    pos += step;
  }
  return chunks;
}

// ~4 characters per token for Latin text; deliberately simple (no tokenizer dependency).
function estimateTokens(s) {
  return Math.ceil(String(s).length / 4);
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const TABLE_ROW = /^\s*\|/;

// Text -> blocks [{kind: heading|para|table|code, text, level?, page?}].
function toBlocks(text, page) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let buf = [];
  let kind = null;
  const flush = () => {
    if (buf.length) {
      const t = buf.join('\n').trim();
      if (t) blocks.push({ kind, text: t, page });
    }
    buf = [];
    kind = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      flush();
      const fence = line.trim().slice(0, 3);
      const code = [line];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) code.push(lines[i++]);
      if (i < lines.length) code.push(lines[i]);
      blocks.push({ kind: 'code', text: code.join('\n'), page });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: 'heading', level: h[1].length, text: h[2].trim(), page });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const k = TABLE_ROW.test(line) ? 'table' : 'para';
    if (kind && kind !== k) flush();
    kind = k;
    buf.push(line);
  }
  flush();
  return blocks;
}

function splitSentences(text) {
  const parts = String(text).match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g);
  return parts ? parts.map((s) => s) : [String(text)];
}

// Prose over maxTokens is split by sentences (by characters as a last resort); tables and code
// stay whole up to hardMax and are then split by rows (header repeated) or lines.
function splitOversized(block, hardMax, maxTokens = hardMax) {
  const limit = block.kind === 'para' ? maxTokens : hardMax;
  if (estimateTokens(block.text) <= limit) return [block];
  const maxChars = limit * 4;
  const out = [];
  // Greedy packing of units (rows, lines, sentences) into pieces of at most maxChars;
  // `prefix` (a table header) starts every piece.
  const pack = (units, prefix = '', joiner = '\n') => {
    let cur = [];
    let len = prefix.length;
    const push = () => {
      if (cur.length)
        out.push({ ...block, text: (prefix ? prefix + joiner : '') + cur.join(joiner) });
    };
    for (const u of units) {
      if (cur.length && len + joiner.length + u.length > maxChars) {
        push();
        cur = [];
        len = prefix.length;
      }
      cur.push(u);
      len += joiner.length + u.length;
    }
    push();
  };
  if (block.kind === 'table') {
    const rows = block.text.split('\n');
    const header =
      rows.length > 2 && /^\s*\|[\s:|-]+\|?\s*$/.test(rows[1]) ? rows.slice(0, 2).join('\n') : '';
    pack(header ? rows.slice(2) : rows, header);
  } else if (block.kind === 'code') {
    pack(block.text.split('\n'));
  } else {
    const sentences = splitSentences(block.text).flatMap((s) =>
      s.length > maxChars ? chunkText(s.padEnd(MIN_CONTENT), { size: maxChars, overlap: 0 }) : [s],
    );
    pack(sentences.map((s) => s.trim()).filter(Boolean), '', ' ');
  }
  return out.length ? out : [block];
}

function commonPrefix(a, b) {
  const out = [];
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) out.push(a[i]);
  return out;
}

function header(title, path) {
  const parts = [title, ...path].filter(Boolean);
  return parts.join(' > ');
}

/**
 * chunkDocument(input, opts) -> [{text, sectionPath, page, tokenCount}]
 *   input: string, or {text?, pages?: [{page, text}]}
 *   opts:  {title, maxTokens=450, minTokens=60, hardMaxTokens=maxTokens*2.5, minChars=50}
 */
function chunkDocument(
  input,
  { title = '', maxTokens = 450, minTokens = 60, hardMaxTokens, minChars = MIN_CONTENT } = {},
) {
  const hardMax = hardMaxTokens || Math.round(maxTokens * 2.5);
  const pages =
    typeof input === 'string' || input == null
      ? [{ page: null, text: input == null ? '' : String(input) }]
      : Array.isArray(input.pages) && input.pages.length
        ? input.pages
        : [{ page: null, text: input.text || '' }];
  const total = pages.reduce((n, p) => n + String(p.text || '').trim().length, 0);
  if (total < minChars) return [];

  // 1. blocks with their heading path
  const stack = [];
  const items = []; // {path: [..], block}
  for (const p of pages) {
    for (const b of toBlocks(p.text || '', p.page == null ? null : Number(p.page))) {
      if (b.kind === 'heading') {
        while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
        stack.push({ level: b.level, text: b.text });
        continue;
      }
      for (const piece of splitOversized(b, hardMax, maxTokens))
        items.push({ path: stack.map((s) => s.text), block: piece });
    }
  }
  // Drop a leading H1 equal to the title from paths (the header already carries the title).
  const t = String(title || '')
    .trim()
    .toLowerCase();
  if (t)
    for (const it of items)
      if (it.path.length && it.path[0].trim().toLowerCase() === t) it.path = it.path.slice(1);

  // 2. group consecutive items of the same path into sections
  const sections = [];
  for (const it of items) {
    const last = sections[sections.length - 1];
    if (last && last.path.join('\u0000') === it.path.join('\u0000')) last.blocks.push(it.block);
    else sections.push({ path: it.path, blocks: [it.block] });
  }

  // 3. pack sections into chunks
  const chunks = [];
  let pending = null; // a tiny section waiting to be merged into the next one
  for (const sec of sections) {
    let path = sec.path;
    let blocks = sec.blocks;
    if (pending) {
      const inline =
        pending.path.length > commonPrefix(pending.path, path).length
          ? pending.path[pending.path.length - 1]
          : null;
      const carried = pending.blocks.map((b) => ({ ...b }));
      if (inline)
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        carried.unshift({ kind: 'para', text: inline, page: carried[0] && carried[0].page });
      path = commonPrefix(pending.path, path);
      const ownHeading =
        sec.path.length > path.length
          ? [
              {
                kind: 'para',
                text: sec.path[sec.path.length - 1],
                // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
                page: blocks[0] && blocks[0].page,
              },
            ]
          : [];
      blocks = [...carried, ...ownHeading, ...blocks];
      pending = null;
    }
    const secTokens = blocks.reduce((n, b) => n + estimateTokens(b.text), 0);
    if (secTokens < minTokens && sec !== sections[sections.length - 1]) {
      pending = { path, blocks };
      continue;
    }
    let cur = [];
    let curTokens = 0;
    const emit = () => {
      if (!cur.length) return;
      const body = cur.map((b) => b.text).join('\n\n');
      const head = header(title, path);
      const text = head ? `${head}\n\n${body}` : body;
      const page = cur.find((b) => b.page != null);
      chunks.push({
        text,
        sectionPath: path.join(' > ') || null,
        page: page ? page.page : null,
        tokenCount: estimateTokens(text),
      });
    };
    for (const b of blocks) {
      const bt = estimateTokens(b.text);
      if (cur.length && curTokens + bt > maxTokens) {
        const prev = cur[cur.length - 1];
        emit();
        cur = [];
        curTokens = 0;
        // one-sentence overlap for prose continuing in the same section
        if (prev.kind === 'para' && b.kind === 'para') {
          const sents = splitSentences(prev.text)
            .map((s) => s.trim())
            .filter(Boolean);
          const tail = sents[sents.length - 1];
          if (tail && estimateTokens(tail) < maxTokens / 4) {
            cur.push({ kind: 'para', text: tail, page: prev.page });
            curTokens += estimateTokens(tail);
          }
        }
      }
      cur.push(b);
      curTokens += bt;
    }
    emit();
  }
  if (pending) {
    const body = pending.blocks.map((b) => b.text).join('\n\n');
    const head = header(title, pending.path);
    const text = head ? `${head}\n\n${body}` : body;
    const page = pending.blocks.find((b) => b.page != null);
    chunks.push({
      text,
      sectionPath: pending.path.join(' > ') || null,
      page: page ? page.page : null,
      tokenCount: estimateTokens(text),
    });
  }
  return chunks.filter((c) => c.text.trim().length > 0);
}

module.exports = {
  chunkText,
  chunkDocument,
  estimateTokens,
  toBlocks,
  splitOversized,
  MIN_CONTENT,
  CHUNKER_VERSION,
};
