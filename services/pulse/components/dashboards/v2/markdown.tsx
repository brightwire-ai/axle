import type { ReactNode } from 'react';

/**
 * Server-safe markdown subset for document blocks: #..#### headings,
 * paragraphs, -/* bullets, 1. lists, GFM pipe tables, **bold**, _em_, `code`,
 * [label](href). Never emits raw HTML; every string is a React text node.
 */

export function sanitizeSource(content: string): string {
  return typeof content === 'string' ? content.replace(/<\/?[a-zA-Z][^>]*>/g, '') : '';
}

export function isSafeHref(href: string): boolean {
  const h = (href || '').trim();
  if (!h) return false;
  if (h.startsWith('/')) return !(h.startsWith('//') || h.includes('://') || h.includes('\\'));
  try {
    const u = new URL(h);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const INLINE_RE = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|_[^_\n]+_)/g;

export function renderInline(text: string, keyPrefix = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  const src = sanitizeSource(text);
  let last = 0;
  let i = 0;
  for (const m of src.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(src.slice(last, idx));
    const tok = m[0];
    const k = `${keyPrefix}-${i++}`;
    if (tok.startsWith('`')) out.push(<code key={k}>{tok.slice(1, -1)}</code>);
    else if (tok.startsWith('**')) out.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith('_')) out.push(<em key={k}>{tok.slice(1, -1)}</em>);
    else {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (lm && isSafeHref(lm[2])) {
        const external = /^https?:/i.test(lm[2].trim());
        out.push(
          <a
            key={k}
            href={lm[2].trim()}
            {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          >
            {lm[1]}
          </a>,
        );
      } else out.push(lm ? lm[1] : tok);
    }
    last = idx + tok.length;
  }
  if (last < src.length) out.push(src.slice(last));
  return out;
}

type Blk =
  | { kind: 'h'; level: number; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'table'; header: string[]; rows: string[][] };

function parseBlocks(src: string): Blk[] {
  const lines = sanitizeSource(src).replace(/\r\n?/g, '\n').split('\n');
  const blocks: Blk[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) {
      blocks.push({ kind: 'p', text: para.join(' ') });
      para = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) {
      flush();
      continue;
    }
    const h = /^(#{1,4})\s+(.+)$/.exec(t);
    if (h) {
      flush();
      blocks.push({ kind: 'h', level: h[1].length, text: h[2] });
      continue;
    }
    if (/^[-*]\s+/.test(t)) {
      flush();
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim()))
        // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
        items.push(lines[i].trim().replace(/^[-*]\s+/, '')), i++;
      i--;
      blocks.push({ kind: 'ul', items });
      continue;
    }
    if (/^\d+[.)]\s+/.test(t)) {
      flush();
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim()))
        // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
        items.push(lines[i].trim().replace(/^\d+[.)]\s+/, '')), i++;
      i--;
      blocks.push({ kind: 'ol', items });
      continue;
    }
    if (t.startsWith('|') && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1].trim())) {
      flush();
      const cells = (l: string) =>
        l
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim());
      const header = cells(t);
      const rows: string[][] = [];
      i += 2;
      // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(cells(lines[i])), i++;
      i--;
      blocks.push({ kind: 'table', header, rows });
      continue;
    }
    para.push(t);
  }
  flush();
  return blocks;
}

export function Markdown({ source, className }: { source: string; className?: string }) {
  const blocks = parseBlocks(source);
  return (
    <div className={className}>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'h': {
            const Tag = `h${Math.min(6, b.level + 2)}` as 'h3' | 'h4' | 'h5' | 'h6';
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            return <Tag key={i}>{renderInline(b.text, `h${i}`)}</Tag>;
          }
          case 'ul':
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              <ul key={i}>
                {b.items.map((it, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                  <li key={j}>{renderInline(it, `u${i}-${j}`)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              <ol key={i}>
                {b.items.map((it, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                  <li key={j}>{renderInline(it, `o${i}-${j}`)}</li>
                ))}
              </ol>
            );
          case 'table':
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              <table key={i} className="dv2-table">
                <thead>
                  <tr>
                    {b.header.map((h, j) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                      <th key={j}>{renderInline(h, `th${i}-${j}`)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((r, ri) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                    <tr key={ri}>
                      {r.map((c, j) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                        <td key={j}>{renderInline(c, `td${i}-${ri}-${j}`)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            );
          default:
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            return <p key={i}>{renderInline(b.text, `p${i}`)}</p>;
        }
      })}
    </div>
  );
}
