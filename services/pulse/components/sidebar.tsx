'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { UserMenu } from '@/components/user-menu';
import { buildNavItems, type NavItem } from '@/lib/nav';
import { cn } from '@/lib/utils';

export { buildNavItems, PRIMARY_SERVICES, SERVICE_LABELS } from '@/lib/nav';

export interface PulseClientState {
  mode?: 'spoke' | 'hub';
  clientName: string;
  brandLogo: string;
  brandSlug: string;
  features: {
    dashboards: boolean;
    publicDashboards: boolean;
    pageforge: boolean;
    websiteReview?: boolean;
    githubGovernance?: boolean;
    wiki?: boolean;
  };
  modules: string[];
  serviceUrls: Record<string, string>;
  /** Hub mode: true only when the signed-in human hub admin holds Keycloak console access. */
  identityAdminAccess?: boolean;
  admin?: boolean;
  /** Hub mode: false hides Hub Admin Assistant link for non-admin viewers. */
  hubAdminAccess?: boolean;
}

export function readClientState(): PulseClientState | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __PULSE?: PulseClientState };
  return w.__PULSE ?? null;
}

const pill =
  'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-semibold transition-colors';
const pillDense =
  'flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[13px] font-semibold transition-colors';
const row =
  'flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors';

function isActive(item: NavItem, pathname: string): boolean {
  return (
    !item.external &&
    (pathname === item.href || (item.href !== '/' && pathname.startsWith(item.href)))
  );
}

/** One nav entry: external link-out or in-app route. */
function NavEntry({
  item,
  pathname,
  mobile,
  dense,
  viewerOnly,
  onNavigate,
}: {
  item: NavItem;
  pathname: string;
  mobile?: boolean;
  dense?: boolean;
  viewerOnly?: boolean;
  onNavigate?: () => void;
}) {
  const base = mobile ? row : dense ? pillDense : pill;
  const iconCls = dense && !mobile ? 'material-symbol text-base' : 'material-symbol text-lg';
  if (item.external) {
    return (
      <a
        href={item.href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onNavigate}
        data-nav-item={item.label.toLowerCase()}
        className={cn(
          base,
          'text-brand-ink-soft hover:bg-brand-surface-mid hover:text-brand-purple',
        )}
      >
        <span className={cn(iconCls, 'text-brand-purple')}>{item.icon}</span>
        <span>{item.label}</span>
        <span className={cn('material-symbol text-xs text-brand-ink-soft', mobile && 'ml-auto')}>
          open_in_new
        </span>
      </a>
    );
  }
  const active = isActive(item, pathname);
  return (
    <Link
      href={item.href}
      prefetch={viewerOnly ? false : undefined}
      onClick={onNavigate}
      data-nav-item={item.label.toLowerCase()}
      className={cn(
        base,
        active
          ? mobile
            ? 'bg-brand-purple text-brand-surface'
            : 'bg-brand-purple text-brand-surface shadow-[var(--shadow-brand-sm)]'
          : 'text-brand-ink-soft hover:bg-brand-surface-mid hover:text-brand-purple',
      )}
    >
      <span className={cn(iconCls, active ? 'text-brand-gold' : 'text-brand-purple')}>
        {item.icon}
      </span>
      <span>{item.label}</span>
    </Link>
  );
}

/**
 * The layout (server component) passes the runtime state so the server render
 * already shows which of the four surfaces are enabled; window.__PULSE is the
 * fallback for client-only mounts and keeps the markup identical on hydration.
 */
export function Sidebar({
  initialState,
  viewerOnly = false,
}: {
  initialState?: PulseClientState | null;
  viewerOnly?: boolean;
} = {}) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const state = initialState ?? readClientState();
  const NAV_ITEMS = buildNavItems(state);
  const primary = NAV_ITEMS.filter((i) => i.group === 'primary');
  const dense = primary.length > 5;
  // Other: link-outs (CRM, Books, Wiki...) first, then the console pages after a divider.
  const other = NAV_ITEMS.filter((i) => i.group !== 'primary');
  const firstPage = other.findIndex((i) => i.group === 'console');
  const clientName = state?.clientName || 'Pulse';
  const brandLogoSrc = state?.brandLogo || '/brand-icon.png';

  return (
    <header className="sticky top-0 z-40 border-b border-brand-border bg-brand-surface-low/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-full items-center justify-between gap-3 px-4 py-3 lg:px-6">
        <Link
          href="/"
          prefetch={viewerOnly ? false : undefined}
          className="flex min-w-0 shrink-0 items-center gap-3"
        >
          <ClientLogo src={brandLogoSrc} alt={clientName} />
          <div className="flex min-w-0 flex-col leading-tight">
            <span className="max-w-[11rem] truncate text-base font-extrabold tracking-tight text-brand-purple sm:max-w-[14rem]">
              {clientName}
            </span>
            <span className="text-[10px] font-semibold uppercase tracking-[0.15em] text-brand-gold-deep">
              Pulse
            </span>
          </div>
        </Link>

        <nav
          aria-label="Primary"
          className="hidden min-w-0 items-center gap-1 lg:flex flex-wrap justify-center"
        >
          {primary.map((item) => (
            <NavEntry
              key={item.label}
              item={item}
              pathname={pathname}
              dense={dense}
              viewerOnly={viewerOnly}
            />
          ))}
          {other.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-nav-item="other"
                  className={cn(
                    dense ? pillDense : pill,
                    other.some((i) => isActive(i, pathname))
                      ? 'text-brand-purple'
                      : 'text-brand-ink-soft',
                    'hover:bg-brand-surface-mid hover:text-brand-purple',
                  )}
                >
                  <span>Other</span>
                  <span
                    className={cn(
                      'material-symbol text-brand-purple',
                      dense ? 'text-base' : 'text-lg',
                    )}
                  >
                    expand_more
                  </span>
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {other.map((item, i) => (
                  <Fragment key={item.label}>
                    {i === firstPage && i > 0 && <DropdownMenuSeparator />}
                    <DropdownMenuItem asChild>
                      {item.external ? (
                        <a
                          href={item.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-nav-item={item.label.toLowerCase()}
                          className="flex items-center gap-2"
                        >
                          <span className="material-symbol text-lg text-brand-purple">
                            {item.icon}
                          </span>
                          <span className="text-brand-ink-soft">{item.label}</span>
                          <span className="material-symbol ml-auto text-xs text-brand-ink-soft">
                            open_in_new
                          </span>
                        </a>
                      ) : (
                        <Link
                          href={item.href}
                          prefetch={viewerOnly ? false : undefined}
                          data-nav-item={item.label.toLowerCase()}
                          className="flex items-center gap-2"
                        >
                          <span className="material-symbol text-lg text-brand-purple">
                            {item.icon}
                          </span>
                          <span
                            className={
                              isActive(item, pathname)
                                ? 'font-semibold text-brand-purple'
                                : 'text-brand-ink-soft'
                            }
                          >
                            {item.label}
                          </span>
                        </Link>
                      )}
                    </DropdownMenuItem>
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </nav>

        <div className="flex shrink-0 items-center gap-3">
          <UserMenu />
          <button
            type="button"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-brand-purple lg:hidden"
            onClick={() => setMobileOpen((v) => !v)}
            aria-label="Toggle navigation"
          >
            <span className="material-symbol text-2xl">{mobileOpen ? 'close' : 'menu'}</span>
          </button>
        </div>
      </div>

      {mobileOpen && (
        <nav
          aria-label="Primary (mobile)"
          className="border-t border-brand-border bg-brand-surface-low px-5 pb-4 pt-2 lg:hidden"
        >
          <div className="flex flex-col gap-1">
            {[...primary, ...other].map((item) => (
              <NavEntry
                key={item.label}
                item={item}
                pathname={pathname}
                mobile
                viewerOnly={viewerOnly}
                onNavigate={() => setMobileOpen(false)}
              />
            ))}
          </div>
        </nav>
      )}
    </header>
  );
}

function ClientLogo({ src = '/brand-icon.png', alt = 'Pulse' }: { src?: string; alt?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    // biome-ignore lint/performance/noImgElement: image element is existing markup
    <img
      src={src || '/brand-icon.png'}
      alt={alt || 'Pulse'}
      width={40}
      height={40}
      className="h-10 w-10 rounded-2xl object-contain align-middle shadow-[var(--shadow-brand-sm)] bg-brand-surface"
    />
  );
}
