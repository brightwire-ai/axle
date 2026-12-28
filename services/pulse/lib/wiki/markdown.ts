/**
 * Spoke wiki markdown -> sanitized HTML.
 *
 * markdown-it with `html: false`: raw HTML in a page (script, img onerror,
 * iframes, inline handlers) is escaped as text, never emitted as markup. On top
 * of markdown-it's own link check, links and images are restricted to an
 * allowlist of protocols:
 *   links   http, https, mailto, in-page `#anchors` and relative `.md` links
 *           (rewritten to `/wiki/...`); external links open in a new tab with
 *           rel="noopener noreferrer"
 *   images  https only (the wiki has no asset route); anything else renders
 *           as its alt text
 * Every other link renders as plain text.
 */
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it';
import { resolveWikiLink } from './paths';

export interface FrontMatter {
  title?: string;
  sidebarPosition?: number;
}

/** Split Docusaurus-style front matter (`---` ... `---`) from the body. Only `title` and `sidebar_position` are read. */
export function splitFrontMatter(source: string): { frontMatter: FrontMatter; body: string } {
  const text = source.replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { frontMatter: {}, body: text };
  const fm: FrontMatter = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const value = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    if (kv[1] === 'title' && value) fm.title = value;
    if (kv[1] === 'sidebar_position' && /^-?\d+(\.\d+)?$/.test(value))
      fm.sidebarPosition = Number(value);
  }
  return { frontMatter: fm, body: text.slice(m[0].length) };
}

/** First `# ` heading of the body (front matter removed), without inline markup characters. */
export function firstHeading(body: string): string | null {
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) return m[1].replace(/[*_`]/g, '').trim() || null;
  }
  return null;
}

/** Title from a file name: `go-to-market.md` -> "Go to market". */
export function titleFromPath(path: string): string {
  const base = (path.split('/').pop() ?? path).replace(/\.md$/, '').replace(/[-_]+/g, ' ').trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : path;
}

/** Page title: front matter `title`, then the first `# ` heading, then the file name. */
export function wikiTitle(path: string, source: string): string {
  const { frontMatter, body } = splitFrontMatter(source);
  return frontMatter.title || firstHeading(body) || titleFromPath(path);
}

const LINK_PROTOCOLS = /^(https?:|mailto:)/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function createRenderer(): MarkdownItInstance {
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
  const base = md.validateLink.bind(md);
  md.validateLink = (url: string) => {
    const u = url.trim();
    if (SCHEME.test(u) && !LINK_PROTOCOLS.test(u)) return false;
    return base(u);
  };
  return md;
}

const md = createRenderer();

/**
 * Render a wiki page to sanitized HTML. `page` is the page path
 * (`index.md`, `sales/pricing.md`) used to resolve relative links.
 */
export function renderWikiMarkdown(source: string, page: string): string {
  const { body } = splitFrontMatter(source);
  const tokens = md.parse(body, {});
  for (const block of tokens) {
    if (block.type !== 'inline' || !block.children) continue;
    const out: typeof block.children = [];
    let dropLink = 0;
    for (const t of block.children) {
      if (t.type === 'link_open') {
        const href = String(t.attrGet('href') ?? '').trim();
        if (href.startsWith('#')) {
          // in-page anchor: kept as is
        } else if (LINK_PROTOCOLS.test(href) || href.startsWith('//')) {
          t.attrSet('target', '_blank');
          t.attrSet('rel', 'noopener noreferrer');
        } else {
          const internal = resolveWikiLink(page, href);
          if (!internal) {
            // Not a wiki page and not a safe external URL: keep the text only.
            dropLink++;
            continue;
          }
          t.attrSet('href', internal);
        }
      } else if (t.type === 'link_close' && dropLink > 0) {
        dropLink--;
        continue;
      } else if (t.type === 'image') {
        const src = String(t.attrGet('src') ?? '').trim();
        if (!/^https:\/\//i.test(src)) {
          // Becomes a text token: the renderer escapes its content (the alt text).
          t.type = 'text';
          t.tag = '';
          t.attrs = null;
          t.children = null;
          out.push(t);
          continue;
        }
        t.attrSet('loading', 'lazy');
        t.attrSet('referrerpolicy', 'no-referrer');
      }
      out.push(t);
    }
    block.children = out;
  }
  return md.renderer.render(tokens, md.options, {});
}
