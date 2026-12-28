'use client';

import type { ReactNode } from 'react';
import type { MarkdownPanel } from '@/lib/dashboards/types';

/**
 * Lightweight markdown for dashboard intro/section panels.
 * Supports: #/##/###/#### headings, paragraphs, -/* bullets, **bold**, `code`,
 * and GFM pipe tables. Not a full MD engine.
 *
 * SECURITY: never uses dangerouslySetInnerHTML. All text is rendered as React
 * text children (auto-escaped). Raw HTML/script in content is inert text.
 */

/**
 * Strip angle-bracket tags from markdown source as defense-in-depth before
 * render. React text nodes already escape HTML; this prevents confusing
 * residual markup in the DOM text and is the unit-test contract surface.
 */
export function sanitizeMarkdownSource(content: string): string {
  if (typeof content !== 'string') return '';
  // Remove HTML tags (including script/style). Keep the inner text.
  return content.replace(/<\/?[a-zA-Z][^>]*>/g, '');
}

/** Allow only http(s) absolute URLs or same-origin absolute paths. */
export function isSafeMarkdownHref(href: string): boolean {
  const h = (href || '').trim();
  if (!h) return false;
  if (h.startsWith('/')) {
    // block protocol-relative and escapes
    if (h.startsWith('//') || h.includes('://') || h.includes('\\')) return false;
    return true;
  }
  try {
    const u = new URL(h);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatInlineSegment(text: string, keyPrefix: string): ReactNode[] {
  // Order: `code` → [label](href) → **bold** → plain
  const out: ReactNode[] = [];
  const codeSplit = text.split(/(`[^`]+`)/g);
  codeSplit.forEach((chunk, i) => {
    if (chunk.startsWith('`') && chunk.endsWith('`') && chunk.length >= 2) {
      out.push(
        <code
          key={`${keyPrefix}-c${
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            i
          }`}
          className="rounded bg-brand-surface-mid px-1 py-0.5 font-mono text-[12px] text-brand-purple"
        >
          {chunk.slice(1, -1)}
        </code>,
      );
      return;
    }
    // links: [label](href) — label may include **bold** later
    const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    let li = 0;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    while ((m = linkRe.exec(chunk)) !== null) {
      if (m.index > last) {
        out.push(...formatBold(chunk.slice(last, m.index), `${keyPrefix}-t${i}-${li}`));
      }
      const label = m[1];
      const href = m[2].trim();
      if (isSafeMarkdownHref(href)) {
        const external = /^https?:/i.test(href);
        out.push(
          <a
            key={`${keyPrefix}-a${
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              i
            }-${li}`}
            href={href}
            className="font-medium text-brand-purple underline decoration-brand-purple/40 underline-offset-2 hover:decoration-brand-purple"
            {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          >
            {formatBold(label, `${keyPrefix}-al${i}-${li}`)}
          </a>,
        );
      } else {
        // unsafe href → inert text (label only)
        out.push(
          <span
            key={`${keyPrefix}-bad${
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              i
            }-${li}`}
          >
            {formatBold(label, `${keyPrefix}-badl${i}-${li}`)}
          </span>,
        );
      }
      last = m.index + m[0].length;
      li += 1;
    }
    if (last < chunk.length) {
      out.push(...formatBold(chunk.slice(last), `${keyPrefix}-t${i}-end`));
    }
  });
  return out;
}

function formatBold(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const boldSplit = text.split(/(\*\*[^*]+\*\*)/g);
  boldSplit.forEach((b, j) => {
    if (b.startsWith('**') && b.endsWith('**') && b.length >= 4) {
      out.push(
        <strong
          key={`${keyPrefix}-b${
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            j
          }`}
          className="font-semibold text-brand-ink"
        >
          {b.slice(2, -2)}
        </strong>,
      );
    } else if (b) {
      out.push(
        <span
          key={`${keyPrefix}-s${
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            j
          }`}
        >
          {b}
        </span>,
      );
    }
  });
  return out;
}

function inlineFormat(text: string): ReactNode[] {
  return formatInlineSegment(text, 'i');
}

/** Shared caption renderer for panel.description (same MD subset, no HTML). */
export function PanelDescriptionView({ content }: { content: string }) {
  const safe = sanitizeMarkdownSource(content ?? '');
  if (!safe.trim()) return null;
  return (
    <div className="dashboard-panel-description mt-2 border-t border-brand-border/70 pt-2 space-y-1">
      {renderBlocks(safe)}
    </div>
  );
}

function isTableSeparator(line: string): boolean {
  // |---|:---| or | --- | --- |
  const t = line.trim();
  if (!t.startsWith('|')) return false;
  const cells = t.split('|').slice(1, -1);
  if (cells.length === 0) return false;
  return cells.every((c) => /^[\s:-]+$/.test(c) && c.includes('-'));
}

function parseTableRow(line: string): string[] {
  const t = line.trim();
  const raw = t.startsWith('|') ? t.slice(1) : t;
  const trimmed = raw.endsWith('|') ? raw.slice(0, -1) : raw;
  return trimmed.split('|').map((c) => c.trim());
}

function renderBlocks(content: string): ReactNode[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const nodes: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // blank
    if (line.trim() === '') {
      nodes.push(<div key={key++} className="h-2" />);
      i += 1;
      continue;
    }

    // GFM table: header + separator + body
    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = parseTableRow(line);
      i += 2; // skip header + separator
      const body: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|') && !isTableSeparator(lines[i])) {
        body.push(parseTableRow(lines[i]));
        i += 1;
      }
      nodes.push(
        <div key={key++} className="my-2 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] font-semibold uppercase tracking-wider text-brand-muted">
                {header.map((h, hi) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                  <th key={hi} className="px-2 py-1.5 whitespace-nowrap">
                    {inlineFormat(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((row, ri) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                <tr key={ri} className="border-t border-brand-border/60 align-top">
                  {header.map((_, ci) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                    <td key={ci} className="px-2 py-1.5 text-brand-ink-soft">
                      {inlineFormat(row[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // headings
    const h4 = line.match(/^####\s+(.*)$/);
    if (h4) {
      nodes.push(
        <h4 key={key++} className="text-xs font-bold uppercase tracking-wide text-brand-gold-deep">
          {inlineFormat(h4[1])}
        </h4>,
      );
      i += 1;
      continue;
    }
    const h3 = line.match(/^###\s+(.*)$/);
    if (h3) {
      nodes.push(
        <h3 key={key++} className="text-sm font-bold text-brand-purple">
          {inlineFormat(h3[1])}
        </h3>,
      );
      i += 1;
      continue;
    }
    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) {
      nodes.push(
        <h2 key={key++} className="text-base font-bold text-brand-purple">
          {inlineFormat(h2[1])}
        </h2>,
      );
      i += 1;
      continue;
    }
    const h1 = line.match(/^#\s+(.*)$/);
    if (h1) {
      nodes.push(
        <h1 key={key++} className="text-lg font-bold text-brand-purple">
          {inlineFormat(h1[1])}
        </h1>,
      );
      i += 1;
      continue;
    }

    // unordered list run
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      nodes.push(
        <ul key={key++} className="ml-4 list-disc space-y-1 text-sm text-brand-ink-soft">
          {items.map((item, ii) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            <li key={ii}>{inlineFormat(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // paragraph
    nodes.push(
      <p key={key++} className="text-sm text-brand-ink-soft">
        {inlineFormat(line)}
      </p>,
    );
    i += 1;
  }

  return nodes;
}

export function MarkdownPanelView({ panel }: { panel: MarkdownPanel }) {
  const safe = sanitizeMarkdownSource(panel.content ?? '');
  return <div className="space-y-1">{renderBlocks(safe)}</div>;
}
