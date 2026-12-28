import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { isWikiEnabled } from '@/lib/modules';
import { pathFromSegments, wikiHref } from '@/lib/wiki/paths';
import { loadWiki, type WikiResult } from '@/lib/wiki/store';
import { WikiView } from '../wiki-view';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Wiki · Pulse',
  description:
    'The workspace wiki: the current state of the company, published from the content repository.',
};

/**
 * Built-in Wiki (spoke only). Server page: feature gate (404 without a docs
 * bucket or in hub mode, as the middleware does), session check as the other
 * console pages, then one read-only pass over `documents/wiki/` in the tenant
 * docs bucket (lib/wiki/store.ts). `/wiki` is the index, `/wiki/<path>` a page.
 */
export default async function WikiPage({ params }: { params: Promise<{ page?: string[] }> }) {
  if (!isWikiEnabled()) notFound();
  const { page: segments } = await params;
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const requested = segments && segments.length ? pathFromSegments(segments) : undefined;
  if (!user) {
    const back = requested ? wikiHref(requested) : '/wiki';
    redirect(`/auth/signin?callbackUrl=${encodeURIComponent(back)}`);
  }
  if (requested === null) {
    // Invalid path (traversal, absolute, not .md...): the not-found state with the page list.
    return <WikiView state={await safeLoad(undefined, true)} />;
  }
  return <WikiView state={await safeLoad(requested)} />;
}

type ViewState = WikiResult | { status: 'error'; message: string };

async function safeLoad(requested: string | undefined, invalid = false): Promise<ViewState> {
  try {
    const result = await loadWiki(requested);
    if (invalid && result.status !== 'empty')
      return { status: 'not-found', pages: result.pages, path: '' };
    return result;
  } catch (error) {
    console.error('Failed to read the wiki:', error);
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Failed to read the wiki',
    };
  }
}
