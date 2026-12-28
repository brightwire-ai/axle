import { type NextRequest, NextResponse } from 'next/server';
import { validateWikiPath } from '@/lib/wiki/paths';
import { loadWiki } from '@/lib/wiki/store';

export const dynamic = 'force-dynamic';

/**
 * GET /api/wiki[?page=<path>.md]: the published spoke wiki (read-only).
 * Session and feature gate as PageForge: the middleware 404s it without a docs
 * bucket or in hub mode and answers 401 without a session.
 *   200 { status: "ok", pages, page }   page = { path, title, folder, href, html }
 *   200 { status: "empty", pages: [] }  nothing under documents/wiki/
 *   400 invalid page path; 404 page not published; 500 bucket read failed
 */
export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get('page');
  let requested: string | undefined;
  if (raw !== null) {
    const valid = validateWikiPath(raw);
    if (!valid) return NextResponse.json({ error: 'Invalid wiki page path' }, { status: 400 });
    requested = valid;
  }
  try {
    const result = await loadWiki(requested);
    if (result.status === 'not-found') {
      return NextResponse.json(
        { status: result.status, pages: result.pages, error: 'Wiki page not found' },
        { status: 404 },
      );
    }
    if (result.status === 'too-large') {
      return NextResponse.json(
        { status: result.status, pages: result.pages, error: 'Wiki page too large to render' },
        { status: 413 },
      );
    }
    return NextResponse.json(result);
  } catch (error) {
    console.error('Failed to read the wiki:', error);
    return NextResponse.json(
      { pages: [], error: error instanceof Error ? error.message : 'Failed to read the wiki' },
      { status: 500 },
    );
  }
}
