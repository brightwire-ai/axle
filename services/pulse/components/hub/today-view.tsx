import Link from 'next/link';
import type { ReactNode } from 'react';
import { formatAge, formatUsd } from '@/lib/hub/control-api';
import { isTodayModuleEnabled, type Tile, type TodayModel } from '@/lib/hub/today';
import { TenantLink } from './fleet-view';
import { HubNotice, StateBadge } from './hub-ui';

/** "As of 12:00 UTC" for the page stamp. */
export function asOfUtc(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `As of ${hh}:${mm} UTC`;
}

const short = (id: string) => id.slice(0, 8);

function TileCard({
  id,
  title,
  icon,
  href,
  linkLabel,
  children,
}: {
  id: string;
  title: string;
  icon: string;
  href: string;
  linkLabel: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={`tile-${id}`}
      data-tile={id}
      className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)] sm:p-5"
    >
      <h2 id={`tile-${id}`} className="flex items-center gap-2 text-lg font-bold text-brand-purple">
        <span className="material-symbol text-xl" aria-hidden>
          {icon}
        </span>
        {title}
      </h2>
      <div className="flex-1 space-y-3 text-sm">{children}</div>
      <Link
        href={href}
        className="touch-target inline-flex items-center gap-1 text-sm font-medium text-brand-purple hover:text-brand-purple/80"
      >
        {linkLabel}
        <span className="material-symbol text-sm" aria-hidden>
          arrow_forward
        </span>
      </Link>
    </section>
  );
}

function Big({ children }: { children: ReactNode }) {
  return <p className="text-2xl font-extrabold text-brand-purple">{children}</p>;
}

function Line<T>({ tile, render }: { tile: Tile<T>; render: (d: T) => ReactNode }) {
  // biome-ignore lint/complexity/noUselessFragments: fragment is existing markup
  return tile.ok ? <>{render(tile.data)}</> : <HubNotice>{tile.notice}</HubNotice>;
}

function Waiting({ model }: { model: TodayModel }) {
  const { needsHuman, breakglass, tickets } = model.waiting;
  return (
    <TileCard
      id="waiting"
      title="Waiting on you"
      icon="pending_actions"
      href="/queue"
      linkLabel="Open Queue"
    >
      <Line
        tile={needsHuman}
        render={(d) =>
          d.count === 0 ? (
            <Big>Nothing waiting</Big>
          ) : (
            <>
              <Big>{d.count} in Needs Admin</Big>
              <p className="text-brand-ink-soft">Oldest waiting {formatAge(d.oldestHours)}.</p>
              <ul className="space-y-1 break-words" aria-label="Oldest requests in Needs Admin">
                {d.top.map((r) => (
                  <li key={r.id}>
                    <Link href="/queue" className="touch-target text-brand-purple underline">
                      <code>{short(r.id)}</code>
                    </Link>{' '}
                    {r.slug} · {r.kind} · {formatAge(r.ageHours)}
                  </li>
                ))}
              </ul>
            </>
          )
        }
      />
      <Line
        tile={breakglass}
        render={(d) => (
          <p>
            {d.open === 0
              ? 'No break-glass window is open.'
              : `${d.open} break-glass window${d.open === 1 ? '' : 's'} open.`}
          </p>
        )}
      />
      <Line
        tile={tickets}
        render={(d) => (
          <p>
            {d.open === 0
              ? 'No open support tickets.'
              : `${d.open} open support ticket${d.open === 1 ? '' : 's'}, oldest ${formatAge(d.oldestOpenHours)}.`}
          </p>
        )}
      />
    </TileCard>
  );
}

function Fleet({ model }: { model: TodayModel }) {
  return (
    <TileCard
      id="fleet"
      title="Fleet health"
      icon="monitor_heart"
      href="/fleet"
      linkLabel="Open Fleet"
    >
      <Line
        tile={model.fleet}
        render={(d) => (
          <>
            <Big>
              {d.total === 0
                ? 'No tenants registered'
                : d.problems.length === 0 && d.hubProblems.length === 0
                  ? 'All healthy'
                  : `${d.healthy} of ${d.total} healthy`}
            </Big>
            {d.total > 0 && d.problems.length === 0 && d.hubProblems.length === 0 ? (
              <p className="text-brand-ink-soft">
                {d.total} of {d.total} tenants healthy.
              </p>
            ) : null}
            {d.problems.length > 0 && (
              <ul className="space-y-1" aria-label="Tenants needing attention">
                {d.problems.map((p) => (
                  <li key={p.slug}>
                    <span className="font-semibold">
                      <TenantLink slug={p.slug} />
                    </span>
                    : {p.reasons.join(', ')}
                  </li>
                ))}
              </ul>
            )}
            {d.hubProblems.length > 0 && (
              <ul className="space-y-1" aria-label="Hub components needing attention">
                {d.hubProblems.map((h) => (
                  <li key={h.component}>
                    <StateBadge label="Hub" tone="degraded" />{' '}
                    <span className="font-semibold">{h.component}</span>: {h.reasons.join(', ')}
                  </li>
                ))}
              </ul>
            )}
            {d.partial ? <p className="text-xs text-brand-ink-soft">{d.partial}</p> : null}
          </>
        )}
      />
    </TileCard>
  );
}

function Spend({ model }: { model: TodayModel }) {
  return (
    <TileCard
      id="spend"
      title="Spend"
      icon="payments"
      href="/model-usage/budgets"
      linkLabel="Open LLM spend"
    >
      <Line
        tile={model.spend}
        render={(d) => (
          <>
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <dt className="text-brand-ink-soft">Last 24 h</dt>
                <dd className="text-2xl font-extrabold text-brand-purple">
                  {formatUsd(d.spend24h)}
                </dd>
              </div>
              {d.spend7d != null && (
                <div>
                  <dt className="text-brand-ink-soft">Last 7 d</dt>
                  <dd className="text-2xl font-extrabold text-brand-purple">
                    {formatUsd(d.spend7d)}
                  </dd>
                </div>
              )}
              {d.mtd != null && (
                <div data-mtd>
                  <dt className="text-brand-ink-soft">Month to date (UTC)</dt>
                  <dd className="text-2xl font-extrabold text-brand-purple">{formatUsd(d.mtd)}</dd>
                </div>
              )}
              {d.mtd != null && (
                <div data-projected>
                  <dt className="text-brand-ink-soft">Projected month end</dt>
                  <dd className="text-2xl font-extrabold text-brand-purple">
                    {formatUsd(d.projectedMonthEnd)}
                  </dd>
                </div>
              )}
            </dl>
            {d.mtd != null && (
              <p className="text-xs text-brand-ink-soft">
                Projection: month to date plus the last 7 days&apos; average per day for the rest of
                the month.{' '}
                <Link
                  href="/model-usage/trends"
                  className="touch-target text-brand-purple underline"
                >
                  Trends
                </Link>{' '}
                ·{' '}
                <Link href="/spend" className="touch-target text-brand-purple underline">
                  Cloud spend
                </Link>
              </p>
            )}
            {d.monthNote ? <p className="text-xs text-brand-ink-soft">{d.monthNote}</p> : null}
            {d.hardStop.length === 0 && d.softAlert.length === 0 && d.unknown.length === 0 ? (
              <p>All tenants within budget.</p>
            ) : (
              <ul className="space-y-1" aria-label="Tenants over a budget line">
                {d.hardStop.length > 0 && (
                  <li>
                    <StateBadge label="Hard stop" tone="down" /> {d.hardStop.join(', ')}
                  </li>
                )}
                {d.softAlert.length > 0 && (
                  <li>
                    <StateBadge label="Soft alert" tone="degraded" /> {d.softAlert.join(', ')}
                  </li>
                )}
                {d.unknown.length > 0 && (
                  <li>
                    <StateBadge label="Budget unknown" tone="unknown" /> {d.unknown.join(', ')}
                  </li>
                )}
              </ul>
            )}
            {d.partial ? <p className="text-xs text-brand-ink-soft">{d.partial}</p> : null}
          </>
        )}
      />
    </TileCard>
  );
}

function Projects({ model }: { model: TodayModel }) {
  return (
    <TileCard
      id="projects"
      title="Projects"
      icon="view_kanban"
      href="/projects/fleet"
      linkLabel="Open Projects"
    >
      <Line
        tile={model.projects}
        render={(d) =>
          d.stalled === 0 && d.waitingOnHuman === 0 && d.overCap === 0 ? (
            <>
              <Big>Nothing waiting</Big>
              <p className="text-brand-ink-soft">
                {d.boards} board{d.boards === 1 ? '' : 's'}: none stalled, none waiting on a human,
                none over cap.
              </p>
            </>
          ) : (
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div>
                <dt className="text-brand-ink-soft">Stalled</dt>
                <dd className="text-2xl font-extrabold text-brand-purple">{d.stalled}</dd>
              </div>
              <div>
                <dt className="text-brand-ink-soft">Waiting on a human</dt>
                <dd className="text-2xl font-extrabold text-brand-purple">{d.waitingOnHuman}</dd>
              </div>
              <div>
                <dt className="text-brand-ink-soft">Boards over cap</dt>
                <dd className="text-2xl font-extrabold text-brand-purple">{d.overCap}</dd>
              </div>
            </dl>
          )
        }
      />
      {model.projects.ok && model.projects.data.tenantsUnavailable > 0 ? (
        <p className="text-xs text-brand-ink-soft">
          {model.projects.data.tenantsUnavailable} tenant
          {model.projects.data.tenantsUnavailable === 1 ? ' is' : 's are'} not swept yet.
        </p>
      ) : null}
    </TileCard>
  );
}

/** The hub Today home body: enabled module tiles, each degrading on its own. */
export function TodayView({
  model,
  enabledModules,
}: {
  model: TodayModel;
  enabledModules?: readonly string[];
}) {
  const mods = enabledModules ?? model.enabledModules;
  const showWaiting = isTodayModuleEnabled('queue', mods);
  const showFleet = isTodayModuleEnabled('fleet', mods);
  const showSpend = isTodayModuleEnabled('spend', mods);
  const showProjects = isTodayModuleEnabled('projects', mods);
  return (
    // One stacked column of cards below lg (each tile is a card; no wide tables on Today).
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {showWaiting ? <Waiting model={model} /> : null}
      {showFleet ? <Fleet model={model} /> : null}
      {showSpend ? <Spend model={model} /> : null}
      {showProjects ? <Projects model={model} /> : null}
    </div>
  );
}
