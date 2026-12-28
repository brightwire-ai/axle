import Link from 'next/link';
import type { WikiPageSummary, WikiResult } from '@/lib/wiki/store';
import './wiki.css';

export type WikiViewState = WikiResult | { status: 'error'; message: string };

/**
 * Wiki page body: the page list (a sidebar on wide screens, a collapsible list
 * on narrow ones) and the selected page. Pure markup, no client hooks; the
 * page HTML comes from lib/wiki/markdown.ts (raw HTML escaped, links allowlisted).
 */
export function WikiView({ state }: { state: WikiViewState }) {
  const pages = 'pages' in state ? state.pages : [];
  const current = state.status === 'ok' ? state.page.path : null;
  return (
    <div className="space-y-6 pb-8">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
          Workspace
        </p>
        <h1 className="mt-1 flex items-center gap-2 text-3xl font-extrabold text-brand-purple">
          <span className="material-symbol text-3xl" aria-hidden="true">
            menu_book
          </span>
          Wiki
        </h1>
        <p className="mt-2 max-w-xl text-sm text-brand-ink-soft">
          The current state of the company, kept up to date by your workspace assistants.
        </p>
      </div>

      {state.status === 'error' ? (
        <Notice icon="error" title="The wiki could not be read" tone="error">
          Pulse could not read the published wiki from the workspace documents bucket. Try again in
          a minute; if it keeps failing, ask your administrator to check the documents bucket
          access.
          <span className="mt-2 block font-mono text-xs text-brand-muted" data-wiki-error>
            {state.message}
          </span>
        </Notice>
      ) : state.status === 'empty' ? (
        <Notice icon="menu_book" title="No wiki published yet">
          The wiki is published from the <code>wiki/</code> folder of your content repository each
          time a change to it is merged.
        </Notice>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <PageList pages={pages} current={current} />
          <div className="min-w-0">
            {state.status === 'ok' ? (
              <article className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)] sm:p-8">
                <div
                  className="wiki-content"
                  data-wiki-page={state.page.path}
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: html injection is existing behavior
                  dangerouslySetInnerHTML={{ __html: state.page.html }}
                />
                <p className="mt-8 border-t border-brand-border pt-3 text-xs text-brand-muted">
                  {publishedOn(state.page.updated)}
                  <span className="font-mono">{state.page.path}</span>
                </p>
              </article>
            ) : state.status === 'too-large' ? (
              <Notice icon="warning" title="This page is too large to show">
                <span className="font-mono">{state.path}</span> is over the size Pulse renders. Open
                it in the content repository instead.
              </Notice>
            ) : (
              <Notice icon="search_off" title="Page not found">
                That page is not in the published wiki.{' '}
                <Link
                  href="/wiki"
                  className="font-semibold text-brand-purple underline-offset-2 hover:underline"
                >
                  Back to the overview
                </Link>
              </Notice>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function publishedOn(updated?: string): string {
  const d = updated ? new Date(updated) : null;
  return d && !Number.isNaN(d.getTime()) ? `Published ${d.toISOString().slice(0, 10)} · ` : '';
}

function PageList({ pages, current }: { pages: WikiPageSummary[]; current: string | null }) {
  const groups: { folder: string; pages: WikiPageSummary[] }[] = [];
  for (const p of pages) {
    const last = groups[groups.length - 1];
    if (last && last.folder === p.folder) last.pages.push(p);
    else groups.push({ folder: p.folder, pages: [p] });
  }
  const list = (
    <nav aria-label="Wiki pages" className="space-y-4">
      {groups.map((g) => (
        <div key={g.folder || '/'}>
          {g.folder ? (
            <p className="mb-1 px-3 text-xs font-bold uppercase tracking-wide text-brand-muted">
              {g.folder}
            </p>
          ) : null}
          <ul className="space-y-0.5">
            {g.pages.map((p) => {
              const active = p.path === current;
              return (
                <li key={p.path}>
                  <Link
                    href={p.href}
                    data-wiki-link={p.path}
                    aria-current={active ? 'page' : undefined}
                    className={
                      'block rounded-xl px-3 py-2 text-sm font-semibold transition-colors ' +
                      (active
                        ? 'bg-brand-purple text-brand-surface'
                        : 'text-brand-ink-soft hover:bg-brand-surface-mid hover:text-brand-purple')
                    }
                  >
                    {p.title}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
  const currentTitle = pages.find((p) => p.path === current)?.title;
  return (
    <aside className="min-w-0">
      <details className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-3 lg:hidden">
        <summary className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-brand-purple">
          <span className="material-symbol text-lg" aria-hidden="true">
            list
          </span>
          {currentTitle ? `Pages · ${currentTitle}` : 'Pages'}
        </summary>
        <div className="mt-3">{list}</div>
      </details>
      <div className="hidden rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-3 shadow-[var(--shadow-brand-sm)] lg:sticky lg:top-4 lg:block">
        {list}
      </div>
    </aside>
  );
}

function Notice({
  icon,
  title,
  children,
  tone,
}: {
  icon: string;
  title: string;
  children: React.ReactNode;
  tone?: 'error';
}) {
  return (
    <section
      role={tone === 'error' ? 'alert' : 'status'}
      data-wiki-state={
        tone === 'error' ? 'error' : title === 'No wiki published yet' ? 'empty' : 'notice'
      }
      className="max-w-2xl rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-6 shadow-[var(--shadow-brand-sm)]"
    >
      <h2 className="flex items-center gap-2 text-lg font-bold text-brand-purple">
        <span
          className={
            'material-symbol text-xl ' +
            (tone === 'error' ? 'text-red-700' : 'text-brand-gold-deep')
          }
          aria-hidden="true"
        >
          {icon}
        </span>
        {title}
      </h2>
      <p className="mt-2 text-sm text-brand-ink-soft">{children}</p>
    </section>
  );
}
