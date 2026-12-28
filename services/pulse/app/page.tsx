import Link from 'next/link';
import { getConfig } from '@/lib/config';
import { buildNavItems, PRIMARY_SERVICES, TEAMS_SERVICE } from '@/lib/nav';
import { HubToday } from './hub-today';

export const dynamic = 'force-dynamic';

/**
 * Landing page. Hub mode: the Today view (app/hub-today.tsx). Spoke: one card
 * per menu entry the workspace has, in menu order (lib/nav.ts); surfaces that
 * are not enabled get no card. Nothing here is tenant-specific beyond the
 * runtime config.
 */
export default function Home() {
  const cfg = getConfig();
  const clientName = cfg.tenant.displayName;

  // Hub: the Today view (app/hub-today.tsx); the spoke landing below is unchanged.
  if (cfg.mode === 'hub') return <HubToday />;

  const descriptions: Record<string, string> = {
    ...Object.fromEntries(PRIMARY_SERVICES.map((svc) => [svc.label, svc.description])),
    [TEAMS_SERVICE.label]: TEAMS_SERVICE.description,
    Dashboards: 'Data dashboards authored by your team and agents, backed by your datasets.',
    Wiki: 'The current state of the company: strategy, customers, product, people and tools.',
    PageForge: 'Structured folders for diagrams, Mermaid visuals, and marketing assets.',
    Website: 'Review the dev website, what changed, and what production serves.',
    'Model usage':
      'Metered gateway spend, subscription quotas and model activity for your workspace.',
    Specialists: 'Review workspace specialists, channel bindings, seat approvals and actor audit.',
    Admin: 'Tenant status, audit stream and change requests through the Control API.',
  };
  const cards = buildNavItems({
    mode: 'spoke',
    features: cfg.features,
    modules: cfg.modules,
    serviceUrls: cfg.serviceUrls,
  }).map((item) => ({
    title: item.label,
    description:
      descriptions[item.label] ??
      (item.external ? `Open ${item.label} in a new tab.` : `Open ${item.label}.`),
    icon: item.icon,
    href: item.href,
    action: `Open ${item.label}`,
    external: item.external,
  }));

  return (
    <div className="space-y-8">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
          {clientName} workspace
        </p>
        <h1 className="mt-1 text-3xl font-extrabold text-brand-purple sm:text-4xl">
          Welcome to Pulse
        </h1>
        <p className="mt-2 max-w-xl text-sm text-brand-ink-soft">
          Your tenant console: dashboards and the services your workspace opted into.
        </p>
      </div>

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {cards.map((c) => (
          <Card key={c.title} {...c} />
        ))}
      </section>

      <aside className="max-w-xl rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]">
        <h3 className="text-sm font-bold text-brand-purple">What this console can and cannot do</h3>
        <p className="mt-3 text-sm text-brand-ink-soft">
          Pulse changes your tenant only through the platform Control API: personas, integrations,
          channels and budget requests are recorded and applied on the hub side. It never edits
          cluster resources, network policy, packs or anything outside your namespace.
        </p>
      </aside>
    </div>
  );
}

function Card({
  title,
  description,
  icon,
  href,
  action,
  external,
  disabled,
}: {
  title: string;
  description: string;
  icon: string;
  href: string;
  action: string;
  external?: boolean;
  disabled?: boolean;
}) {
  const className =
    'touch-target mt-4 inline-flex items-center gap-1 text-sm font-medium text-brand-purple hover:text-brand-purple/80';
  return (
    <div
      data-card={title.toLowerCase()}
      data-card-state={disabled ? 'disabled' : 'enabled'}
      className={
        disabled
          ? 'relative rounded-[var(--radius-card)] border border-dashed border-brand-border bg-brand-surface-low/60 p-6 opacity-70'
          : 'group relative rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-6 shadow-[var(--shadow-brand-sm)] transition-colors hover:border-brand-purple/20 hover:bg-brand-surface-mid/30'
      }
    >
      <div
        className={
          disabled
            ? 'flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-surface-mid text-brand-ink-soft'
            : 'flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-purple text-brand-gold'
        }
      >
        <span className="material-symbol text-xl">{icon}</span>
      </div>
      <h3 className="mt-4 text-base font-semibold text-brand-purple">{title}</h3>
      <p className="mt-1 text-sm text-brand-ink-soft">{description}</p>
      {disabled ? (
        <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-brand-ink-soft/70">
          <span className="material-symbol text-sm">block</span>
          {action}
        </span>
      ) : external ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
          {action}
          <span className="material-symbol text-sm">open_in_new</span>
        </a>
      ) : (
        <Link href={href} className={className}>
          {action}
          <span className="material-symbol text-sm transition-transform group-hover:translate-x-0.5">
            arrow_forward
          </span>
        </Link>
      )}
    </div>
  );
}
