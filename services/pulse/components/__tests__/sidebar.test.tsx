import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let pathname = '/dashboards';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
vi.mock('@/components/user-menu', () => ({ UserMenu: () => null }));
// Keep dropdown content mounted so SSR assertions can inspect the links inside Other.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Children = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    DropdownMenu: Children,
    DropdownMenuTrigger: Children,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => (
      <div data-test-dropdown>{children}</div>
    ),
    DropdownMenuItem: Children,
    DropdownMenuSeparator: () => <hr />,
  };
});

const { Sidebar } = await import('@/components/sidebar');

const SPOKE = {
  mode: 'spoke' as const,
  clientName: 'Sample',
  brandLogo: '',
  brandSlug: 'sample',
  features: { dashboards: true, publicDashboards: false, pageforge: false, websiteReview: true },
  modules: [],
  serviceUrls: {
    boards: 'https://boards.example',
    crm: 'https://crm.example',
    books: 'https://books.example',
    site: 'https://www.example',
    teams: 'https://teams.microsoft.com/',
  },
};

/** The opening tag of the first element carrying `attr`. */
function tagWith(html: string, attr: string): string {
  const at = html.indexOf(attr);
  if (at < 0) throw new Error(`no element with ${attr}`);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

/** data-nav-item values inside the element whose opening tag carries `attr`. */
function navItemsIn(html: string, attr: string): string[] {
  const start = html.indexOf(attr);
  const end = html.indexOf('</nav>', start);
  return [
    ...html
      .slice(start, end)
      .split('data-test-dropdown')[0]
      .matchAll(/data-nav-item="([^"]+)"/g),
  ].map((m) => m[1]);
}

describe('Pulse top bar', () => {
  const html = renderToStaticMarkup(<Sidebar initialState={SPOKE} />);

  it('shows the bar from lg; narrower screens get the menu button', () => {
    expect(tagWith(html, 'aria-label="Primary"')).toContain(
      'hidden min-w-0 items-center gap-1 lg:flex',
    );
    expect(tagWith(html, 'aria-label="Toggle navigation"')).toContain('lg:hidden');
  });

  it('keeps Dashboards, Teams and Boards inline and everything else behind Other', () => {
    expect(navItemsIn(html, 'aria-label="Primary"')).toEqual([
      'dashboards',
      'teams',
      'boards',
      'other',
    ]);
  });

  it('renders no disabled entries and no Chat or Threads for a workspace without them', () => {
    expect(html).not.toContain('not enabled');
    expect(html).not.toContain('data-nav-item="chat"');
    expect(html).not.toContain('data-nav-item="threads"');
    expect(html).not.toContain('Public site');
  });

  it('links Teams in a new tab', () => {
    const teams = tagWith(html, 'data-nav-item="teams"');
    expect(teams).toContain('href="https://teams.microsoft.com/"');
    expect(teams).toContain('target="_blank"');
  });

  it('highlights Other only when the current page sits inside it', () => {
    const highlighted = (tag: string) =>
      /class="[^"]*(?<![:\w-])text-brand-purple(?![\w/-])/.test(tag);
    expect(highlighted(tagWith(html, 'data-nav-item="other"'))).toBe(false);
    pathname = '/admin';
    const onAdmin = renderToStaticMarkup(<Sidebar initialState={SPOKE} />);
    pathname = '/dashboards';
    expect(highlighted(tagWith(onAdmin, 'data-nav-item="other"'))).toBe(true);
  });
});

describe('built-in Wiki in the menu', () => {
  it('keeps Wiki behind Other (an in-app console page) and highlights Other on /wiki pages', () => {
    const highlighted = (tag: string) =>
      /class="[^"]*(?<![:\w-])text-brand-purple(?![\w/-])/.test(tag);
    const state = {
      ...SPOKE,
      features: { ...SPOKE.features, wiki: true },
      serviceUrls: { ...SPOKE.serviceUrls, wiki: 'https://wiki.example' },
    };
    pathname = '/wiki/customers';
    const html = renderToStaticMarkup(<Sidebar initialState={state} />);
    pathname = '/dashboards';
    expect(navItemsIn(html, 'aria-label="Primary"')).toEqual([
      'dashboards',
      'teams',
      'boards',
      'other',
    ]);
    expect(highlighted(tagWith(html, 'data-nav-item="other"'))).toBe(true);
    // The built-in page replaces the serviceUrls.wiki link-out.
    expect(html).not.toContain('https://wiki.example');
  });
  it('no Wiki entry without the docs bucket', () => {
    const html = renderToStaticMarkup(<Sidebar initialState={SPOKE} />);
    expect(html).not.toContain('data-nav-item="wiki"');
  });
});

describe('Sign in the menu', () => {
  it.each(['sign', 'documenso'])('keeps %s behind Other and opens it in a new tab', (key) => {
    const html = renderToStaticMarkup(
      <Sidebar
        initialState={{
          ...SPOKE,
          serviceUrls: { ...SPOKE.serviceUrls, [key]: 'https://sign.example' },
        }}
      />,
    );
    expect(navItemsIn(html, 'aria-label="Primary"')).toEqual([
      'dashboards',
      'teams',
      'boards',
      'other',
    ]);
    const dropdown = html.slice(html.indexOf('data-test-dropdown'));
    expect([...dropdown.matchAll(/data-nav-item="([^"]+)"/g)].map((m) => m[1]).slice(0, 3)).toEqual(
      ['crm', 'books', 'sign'],
    );
    const sign = tagWith(html, 'data-nav-item="sign"');
    expect(sign).toContain('href="https://sign.example"');
    expect(sign).toContain('target="_blank"');
    expect(sign).toContain('rel="noopener noreferrer"');
  });
  it('hides Sign without a configured URL', () => {
    expect(renderToStaticMarkup(<Sidebar initialState={SPOKE} />)).not.toContain(
      'data-nav-item="sign"',
    );
  });
});

describe('Header nav overflow protection at 1280px and 375px (#2296 R2)', () => {
  it('keeps spoke nav pills single-line and wrapping-safe when Chat, Teams, Dashboards and Boards are all enabled', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        initialState={{
          ...SPOKE,
          serviceUrls: {
            ...SPOKE.serviceUrls,
            chat: 'https://chat.example.test',
          },
        }}
      />,
    );
    const navTag = tagWith(html, 'aria-label="Primary"');
    expect(navTag).toContain('flex-wrap');
    expect(tagWith(html, 'data-nav-item="chat"')).toContain('whitespace-nowrap');
    expect(tagWith(html, 'data-nav-item="teams"')).toContain('whitespace-nowrap');
    expect(tagWith(html, 'data-nav-item="dashboards"')).toContain('whitespace-nowrap');
    expect(html).toContain('truncate');
  });

  it('uses compact pills and wrapping-safe layout on a full hub nav so 1280px does not overflow, and gates Support strictly on hubAdmin', () => {
    const baseHubState = {
      mode: 'hub' as const,
      clientName: 'Acme Hub',
      brandLogo: '',
      brandSlug: 'acme-hub',
      features: { dashboards: true, publicDashboards: false, pageforge: false },
      modules: ['fleet', 'spend', 'queue', 'projects', 'hub-admin'],
      serviceUrls: {
        chat: 'https://chat.example.test',
        argo: 'https://argocd.example.test',
      },
    };
    const viewerHtml = renderToStaticMarkup(<Sidebar initialState={baseHubState} />);
    expect(viewerHtml).not.toContain('data-nav-item="support"');
    expect(viewerHtml).not.toContain('href="/support"');

    const html = renderToStaticMarkup(
      <Sidebar
        initialState={{
          ...baseHubState,
          hubAdmin: true,
        }}
      />,
    );
    const navTag = tagWith(html, 'aria-label="Primary"');
    expect(navTag).toContain('flex-wrap');
    const assistant = tagWith(html, 'data-nav-item="hub admin assistant"');
    expect(assistant).toContain('whitespace-nowrap');
    expect(assistant).toContain('px-2.5');
    const support = tagWith(html, 'data-nav-item="support"');
    expect(support).toContain('href="/support"');
    expect(support).toContain('whitespace-nowrap');
    expect(support).toContain('px-2.5');
  });

  it('hides Identity admin from hub Other dropdown unless identityAdminAccess is true (#2380)', () => {
    const baseHub = {
      mode: 'hub' as const,
      clientName: 'Acme Hub',
      brandLogo: '',
      brandSlug: 'acme-hub',
      features: { dashboards: true, publicDashboards: false, pageforge: false },
      modules: ['fleet', 'hub-admin'],
      serviceUrls: {
        identity: 'https://auth.example.test/admin/hub/console/',
        argo: 'https://argocd.example.test',
      },
    };
    const withoutAccess = renderToStaticMarkup(<Sidebar initialState={baseHub} />);
    expect(withoutAccess).not.toContain('data-nav-item="identity admin"');
    expect(withoutAccess).not.toContain('https://auth.example.test/admin/hub/console/');
    expect(withoutAccess).toContain('data-nav-item="argo cd"');

    const withAccess = renderToStaticMarkup(
      <Sidebar initialState={{ ...baseHub, identityAdminAccess: true }} />,
    );
    const link = tagWith(withAccess, 'data-nav-item="identity admin"');
    expect(link).toContain('href="https://auth.example.test/admin/hub/console/"');
    expect(link).toContain('target="_blank"');
    expect(link).toContain('rel="noopener noreferrer"');
  });
});
