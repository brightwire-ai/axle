/**
 * Spoke wiki paths (docs/runbooks/spoke-wiki.md, "Distribution").
 *
 * The content repo's publish workflow copies `wiki/**` to the tenant docs
 * bucket under `documents/wiki/`. Pulse reads only `.md` objects under that
 * prefix. A page path is the object key relative to the prefix
 * (`index.md`, `go-to-market.md`, `sales/pricing.md`); the URL form drops
 * the `.md` (`/wiki`, `/wiki/go-to-market`, `/wiki/sales/pricing`).
 *
 * Pure functions only: the middleware, server components, the API route and
 * the tests share them.
 */

export const WIKI_PREFIX = 'documents/wiki/';
export const WIKI_INDEX = 'index.md';
/** The style guide copied with the template; it is not a page of the wiki. */
export const WIKI_HIDDEN = new Set(['README.md']);

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PATH = 512;

/**
 * Validate a page path (`index.md`, `sales/pricing.md`). Returns the path or
 * null: no absolute paths, no `.`/`..` or empty segments, no backslashes or
 * control characters, `.md` only, conservative characters per segment.
 */
export function validateWikiPath(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const p = input.trim();
  if (!p || p.length > MAX_PATH) return null;
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return null;
  if (!p.endsWith('.md')) return null;
  const segments = p.split('/');
  for (const s of segments) {
    if (s === '.' || s === '..' || !SEGMENT.test(s)) return null;
  }
  return p;
}

/** Object key in the docs bucket for a validated page path. */
export function wikiObjectKey(path: string): string {
  const valid = validateWikiPath(path);
  if (!valid) throw new Error('invalid wiki page path');
  return WIKI_PREFIX + valid;
}

/** Page path for an object key under the prefix, or null (not a wiki page). */
export function pathFromObjectKey(key: string): string | null {
  if (!key.startsWith(WIKI_PREFIX)) return null;
  return validateWikiPath(key.slice(WIKI_PREFIX.length));
}

/** `/wiki/[...page]` segments -> page path. No segments = the index. */
export function pathFromSegments(segments: string[] | undefined): string | null {
  if (!segments || segments.length === 0) return WIKI_INDEX;
  let decoded: string[];
  try {
    decoded = segments.map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  const joined = decoded.join('/');
  return validateWikiPath(joined.endsWith('.md') ? joined : `${joined}.md`);
}

/** In-app URL of a page (`index.md` -> `/wiki`). */
export function wikiHref(path: string, hash = ''): string {
  const frag = hash ? `#${encodeURIComponent(hash.replace(/^#/, ''))}` : '';
  if (path === WIKI_INDEX) return `/wiki${frag}`;
  const bare = path.replace(/\.md$/, '');
  return `/wiki/${bare.split('/').map(encodeURIComponent).join('/')}${frag}`;
}

/** Folder of a page path ("" at the root). */
export function wikiFolder(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/**
 * Resolve a relative markdown link (`customers.md`, `../people.md#owners`,
 * `./sales/pricing.md`) written on page `from` to an in-app `/wiki` URL.
 * Null when the link is not a relative `.md` link inside the wiki.
 */
export function resolveWikiLink(from: string, href: string): string | null {
  if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('/'))
    return null;
  const hashAt = href.indexOf('#');
  const target = hashAt < 0 ? href : href.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : href.slice(hashAt + 1);
  if (!target.endsWith('.md') || target.includes('?')) return null;
  let decodedTarget: string;
  try {
    decodedTarget = decodeURIComponent(target);
  } catch {
    return null;
  }
  const parts = wikiFolder(from) ? wikiFolder(from).split('/') : [];
  for (const seg of decodedTarget.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null; // escapes documents/wiki/
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  const resolved = validateWikiPath(parts.join('/'));
  return resolved ? wikiHref(resolved, hash) : null;
}
