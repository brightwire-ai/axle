/**
 * Read-only access to the published spoke wiki in the tenant docs bucket
 * (`documents/wiki/**.md`, docs/runbooks/spoke-wiki.md "Distribution").
 *
 * Same bucket, identity and retry path as PageForge (lib/objects getBucket,
 * withObjectRetry). Nothing here writes. The wiki is small (about ten pages), so
 * one listing downloads every page once: titles need the text anyway, and the
 * selected page is served from the same read.
 */
import { getBucket, withObjectRetry } from '@/lib/objects';
import { renderWikiMarkdown, splitFrontMatter, wikiTitle } from './markdown';
import {
  pathFromObjectKey,
  validateWikiPath,
  WIKI_HIDDEN,
  WIKI_INDEX,
  WIKI_PREFIX,
  wikiFolder,
  wikiHref,
} from './paths';

/** Pages larger than this are listed but not rendered (a wiki page is a few KB). */
export const MAX_PAGE_BYTES = 512 * 1024;
/** Upper bound on pages read per request. */
export const MAX_PAGES = 200;

export interface WikiPageSummary {
  path: string;
  title: string;
  folder: string;
  href: string;
  updated?: string;
}

export interface WikiPage extends WikiPageSummary {
  html: string;
}

interface LoadedPage extends WikiPageSummary {
  position: number;
  source: string | null;
}

/** Minimal bucket surface used here (lets tests pass a fake). */
export interface WikiBucket {
  getFiles(opts: { prefix: string }): Promise<[WikiFile[], ...unknown[]]>;
}
export interface WikiFile {
  name: string;
  metadata?: { size?: string | number; updated?: string };
  download(): Promise<[Buffer, ...unknown[]]>;
}

/** Order: index first, then folder (root first), then sidebar_position, then title. */
export function compareWikiPages(
  a: { path: string; folder: string; position: number; title: string },
  b: { path: string; folder: string; position: number; title: string },
): number {
  if (a.path === WIKI_INDEX) return -1;
  if (b.path === WIKI_INDEX) return 1;
  if (a.folder !== b.folder) {
    if (!a.folder) return -1;
    if (!b.folder) return 1;
    return a.folder.localeCompare(b.folder);
  }
  if (a.position !== b.position) return a.position - b.position;
  return a.title.localeCompare(b.title);
}

async function loadPages(bucket: WikiBucket): Promise<LoadedPage[]> {
  const [files] = await withObjectRetry(() => bucket.getFiles({ prefix: WIKI_PREFIX }));
  const pages = files
    .map((file) => ({ file, path: pathFromObjectKey(file.name) }))
    .filter(
      (x): x is { file: WikiFile; path: string } =>
        Boolean(x.path) && !WIKI_HIDDEN.has(x.path as string),
    )
    .slice(0, MAX_PAGES);
  const loaded = await Promise.all(
    pages.map(async ({ file, path }): Promise<LoadedPage> => {
      const size = Number(file.metadata?.size ?? 0);
      let source: string | null = null;
      if (!(size > MAX_PAGE_BYTES)) {
        const [buf] = await withObjectRetry(() => file.download());
        source = buf.length > MAX_PAGE_BYTES ? null : buf.toString('utf-8');
      }
      const position = source ? splitFrontMatter(source).frontMatter.sidebarPosition : undefined;
      const summary: LoadedPage = {
        path,
        title: source ? wikiTitle(path, source) : wikiTitle(path, ''),
        folder: wikiFolder(path),
        href: wikiHref(path),
        position: position ?? Number.MAX_SAFE_INTEGER,
        source,
      };
      if (file.metadata?.updated) summary.updated = file.metadata.updated;
      return summary;
    }),
  );
  return loaded.sort(compareWikiPages);
}

function summary(p: LoadedPage): WikiPageSummary {
  const s: WikiPageSummary = { path: p.path, title: p.title, folder: p.folder, href: p.href };
  if (p.updated) s.updated = p.updated;
  return s;
}

export type WikiResult =
  | { status: 'ok'; pages: WikiPageSummary[]; page: WikiPage }
  | { status: 'empty'; pages: [] }
  | { status: 'not-found'; pages: WikiPageSummary[]; path: string }
  | { status: 'too-large'; pages: WikiPageSummary[]; path: string };

/**
 * List the wiki and render one page (default: the index, else the first page).
 * `requested` is a validated page path or undefined for the default view.
 * Throws on bucket errors (the caller renders the error state).
 */
export async function loadWiki(
  requested?: string,
  bucket: WikiBucket = getBucket() as unknown as WikiBucket,
): Promise<WikiResult> {
  const all = await loadPages(bucket);
  if (all.length === 0) return { status: 'empty', pages: [] };
  const pages = all.map(summary);
  let target: LoadedPage | undefined;
  if (requested === undefined) {
    target = all.find((p) => p.path === WIKI_INDEX) ?? all[0];
  } else {
    const path = validateWikiPath(requested);
    target = path ? all.find((p) => p.path === path) : undefined;
    if (!target) return { status: 'not-found', pages, path: requested };
  }
  if (target.source === null) return { status: 'too-large', pages, path: target.path };
  return {
    status: 'ok',
    pages,
    page: { ...summary(target), html: renderWikiMarkdown(target.source, target.path) },
  };
}
