// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// HTML -> markdown-ish text that keeps what the chunker needs: headings (#), list items (-),
// tables (| rows) and paragraph breaks. Not a general converter: scripts, styles, nav and
// footer chrome are dropped, inline markup is flattened.

const ENTITIES = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

function decode(s) {
  return String(s)
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] || m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function inline(s) {
  return decode(
    String(s)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function tableToRows(tableHtml) {
  const rows = [];
  const trs = tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  for (const tr of trs) {
    const cells = (tr.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || []).map((c) =>
      inline(c).replace(/\|/g, '\\|'),
    );
    if (cells.length) rows.push(`| ${cells.join(' | ')} |`);
  }
  if (rows.length > 1) {
    const n = (rows[0].match(/ \| /g) || []).length + 1;
    rows.splice(1, 0, `|${' --- |'.repeat(n)}`);
  }
  return rows.join('\n');
}

function htmlToMarkdown(html) {
  let s = String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|footer|head)\b[\s\S]*?<\/\1>/gi, ' ');
  const tables = [];
  s = s.replace(/<table[\s\S]*?<\/table>/gi, (t) => {
    tables.push(tableToRows(t));
    return `\n\n\u0000T${tables.length - 1}\u0000\n\n`;
  });
  s = s.replace(
    /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${inline(inner)}\n\n`,
  );
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${inline(inner)}`);
  s = s.replace(
    /<pre[^>]*>([\s\S]*?)<\/pre>/gi,
    (_, inner) => `\n\n\`\`\`\n${decode(inner.replace(/<[^>]+>/g, ''))}\n\`\`\`\n\n`,
  );
  s = s
    .replace(/<\/(p|div|section|article|blockquote|ul|ol|dl|dd|dt|main|header)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decode(s)
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    .replace(/\u0000T(\d+)\u0000/g, (_, i) => tables[Number(i)])
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function htmlTitle(html) {
  const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html));
  if (t && inline(t[1])) return inline(t[1]);
  const h = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(String(html));
  return h ? inline(h[1]) : null;
}

module.exports = { htmlToMarkdown, htmlTitle, decode };
