import Link from 'next/link';
import type { ReactNode } from 'react';
import { Notice, requestStatusLabel, StateBadge, toneOf } from '@/components/shared/pulse-ui';
import { TileCard, TodayBig } from '@/components/shared/today-ui';
import { formatAge, formatUsd } from '@/lib/shared/format';
import type { SpokeTile, SpokeTodayModel } from '@/lib/spoke/today';

export interface SpokeWorkspaceCard {
  title: string;
  description: string;
  icon: string;
  href: string;
  action: string;
  external?: boolean;
  disabled?: boolean;
}

const short = (id: string) => id.slice(0, 8);

function TileLine<T>({ tile, render }: { tile: SpokeTile<T>; render: (d: T) => ReactNode }) {
  if (tile.ok) return <>{render(tile.data)}</>;
  return <Notice detail={tile.detail ?? null}>{tile.notice}</Notice>;
}

function WaitingTile({ model }: { model: SpokeTodayModel }) {
  const { requests, specialists } = model.waiting;
  return (
    <TileCard
      id="waiting"
      title="Waiting on you"
      icon="pending_actions"
      href="/admin?tab=requests"
      linkLabel="Open Requests"
    >
      <TileLine
        tile={requests}
        render={(d) =>
          d.open === 0 ? (
            <TodayBig>Nothing waiting</TodayBig>
          ) : (
            <>
              <TodayBig>
                {d.open} open request{d.open === 1 ? '' : 's'}
              </TodayBig>
              <p className="text-brand-ink-soft">
                {d.needsAdmin > 0 ? `${d.needsAdmin} in Needs Admin · ` : ''}
                Oldest waiting {formatAge(d.oldestHours)}.
              </p>
              <ul className="space-y-1 break-words" aria-label="Oldest open requests">
                {d.top.map((r) => (
                  <li key={r.id}>
                    <Link
                      href="/admin?tab=requests"
                      className="touch-target text-brand-purple underline"
                    >
                      <code>{short(r.id)}</code>
                    </Link>{' '}
                    {r.kind} · {requestStatusLabel(r.status)} · {formatAge(r.ageHours)}
                  </li>
                ))}
              </ul>
            </>
          )
        }
      />
      <TileLine
        tile={specialists}
        render={(d) =>
          d.pendingProposals === 0 ? (
            <p className="text-brand-ink-soft">No specialist proposals waiting.</p>
          ) : (
            <p>
              <Link
                href="/specialists"
                className="touch-target font-semibold text-brand-purple underline"
              >
                {d.pendingProposals} specialist proposal{d.pendingProposals === 1 ? '' : 's'}{' '}
                waiting
              </Link>
              .
            </p>
          )
        }
      />
    </TileCard>
  );
}

function WorkspaceTile({ model }: { model: SpokeTodayModel }) {
  return (
    <TileCard
      id="workspace"
      title="Workspace status"
      icon="monitor_heart"
      href="/admin"
      linkLabel="Open Admin"
    >
      <TileLine
        tile={model.workspace}
        render={(d) => (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StateBadge label={d.status} tone={toneOf(d.status)} />
              <span className="text-brand-ink-soft">
                Profile <code className="font-mono">{d.profile}</code>
              </span>
            </div>
            <p className="text-brand-ink-soft">
              {d.moduleCount} module{d.moduleCount === 1 ? '' : 's'} enabled
              {d.packVersion ? (
                <>
                  {' '}
                  · pack <code className="font-mono">{d.packVersion}</code>
                </>
              ) : null}
              .
            </p>
          </>
        )}
      />
    </TileCard>
  );
}

function ModelUsageTile({ model }: { model: SpokeTodayModel }) {
  const { spend, subscriptions } = model.modelUsage;
  return (
    <TileCard
      id="model-usage"
      title="Model usage"
      icon="data_usage"
      href="/model-usage"
      linkLabel="Open Model usage"
    >
      <TileLine
        tile={spend}
        render={(d) => (
          <div className="space-y-1">
            <p className="text-brand-ink-soft">Last 24 h metered spend</p>
            <TodayBig>{formatUsd(d.spend24h)}</TodayBig>
            {d.requests !== null ? (
              <p className="text-xs text-brand-ink-soft">
                {d.requests} metered request{d.requests === 1 ? '' : 's'}
                {d.truncated ? ' (lower bound; log truncated)' : ''}.
              </p>
            ) : d.truncated ? (
              <p className="text-xs text-brand-ink-soft">
                Lower bound: the spend log walk was truncated.
              </p>
            ) : null}
          </div>
        )}
      />
      <TileLine
        tile={subscriptions}
        render={(d) => (
          <div className="space-y-2">
            {d.providers.length === 0 ? (
              <p className="text-brand-ink-soft">No linked subscription accounts reported yet.</p>
            ) : (
              <ul className="space-y-1" aria-label="Subscription providers">
                {d.providers.map((p) => (
                  <li key={p.key} className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-brand-ink">{p.label}</span>
                    <StateBadge
                      label={
                        p.state === 'exhausted'
                          ? 'exhausted'
                          : p.state === 'warning'
                            ? 'quota high'
                            : 'active'
                      }
                      tone={
                        p.state === 'exhausted'
                          ? 'down'
                          : p.state === 'warning'
                            ? 'degraded'
                            : 'healthy'
                      }
                    />
                  </li>
                ))}
              </ul>
            )}
            {d.warnings.map((w) => (
              <Notice key={w} tone="warn">
                {w}
              </Notice>
            ))}
            {d.stale ? (
              <Notice tone="warn">
                The last subscription report is stale. Current quota percentages may have changed.
              </Notice>
            ) : null}
          </div>
        )}
      />
    </TileCard>
  );
}

function DashboardsTile({
  tile,
}: {
  tile: SpokeTile<SpokeTodayModel['dashboards'] extends SpokeTile<infer T> | null ? T : never>;
}) {
  return (
    <TileCard
      id="dashboards"
      title="Dashboards"
      icon="monitoring"
      href="/dashboards"
      linkLabel="Open Dashboards"
    >
      <TileLine
        tile={tile}
        render={(d) =>
          d.shared === 0 && d.privateCount === 0 ? (
            <>
              <TodayBig>No dashboards yet</TodayBig>
              <p className="text-brand-ink-soft">
                Ask your assistant to create a shared or private dashboard.
              </p>
            </>
          ) : (
            <>
              <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <dt className="text-brand-ink-soft">Shared</dt>
                  <dd className="text-2xl font-extrabold text-brand-purple">{d.shared}</dd>
                </div>
                <div>
                  <dt className="text-brand-ink-soft">Private drafts</dt>
                  <dd className="text-2xl font-extrabold text-brand-purple">{d.privateCount}</dd>
                </div>
              </dl>
              {d.recent.length > 0 ? (
                <ul className="space-y-1 break-words" aria-label="Recent dashboards">
                  {d.recent.map((item) => (
                    <li key={`${item.visibility}/${item.section}/${item.id}`}>
                      <Link
                        href={`/dashboards/${item.section}/${item.id}?v=${item.visibility}`}
                        className="touch-target text-brand-purple underline"
                      >
                        {item.title}
                      </Link>{' '}
                      <span className="text-xs text-brand-ink-soft">({item.visibility})</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )
        }
      />
    </TileCard>
  );
}

function WebsiteTile({
  tile,
}: {
  tile: SpokeTile<SpokeTodayModel['website'] extends SpokeTile<infer T> | null ? T : never>;
}) {
  return (
    <TileCard id="website" title="Website" icon="web" href="/website" linkLabel="Open Website">
      <TileLine
        tile={tile}
        render={(d) => {
          const pending = d.pendingStatus === 'open' || d.pendingStatus === 'needs-human';
          if (pending) {
            return (
              <>
                <TodayBig>Publish request waiting</TodayBig>
                <p className="text-brand-ink-soft">
                  Review and decide the pending website publish request.
                </p>
              </>
            );
          }
          if (d.hasActivePublish) {
            return (
              <>
                <TodayBig>Publish in progress</TodayBig>
                <p className="text-brand-ink-soft">
                  An approved website release is currently rolling out.
                </p>
              </>
            );
          }
          if (d.changedCount > 0) {
            return (
              <>
                <TodayBig>
                  {d.changedCount} change{d.changedCount === 1 ? '' : 's'} ready to review
                </TodayBig>
                <p className="text-brand-ink-soft">
                  Compare the dev preview against production before publishing.
                </p>
              </>
            );
          }
          return (
            <>
              <TodayBig>Up to date</TodayBig>
              <p className="text-brand-ink-soft">No unpublished changes waiting on review.</p>
            </>
          );
        }}
      />
    </TileCard>
  );
}

function WorkspaceCard({
  title,
  description,
  icon,
  href,
  action,
  external,
  disabled,
}: SpokeWorkspaceCard) {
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
        <span className="material-symbol text-xl" aria-hidden>
          {icon}
        </span>
      </div>
      <h3 className="mt-4 text-base font-semibold text-brand-purple">{title}</h3>
      <p className="mt-1 text-sm text-brand-ink-soft">{description}</p>
      {disabled ? (
        <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-brand-ink-soft/70">
          <span className="material-symbol text-sm" aria-hidden>
            block
          </span>
          {action}
        </span>
      ) : external ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
          {action}
          <span className="material-symbol text-sm" aria-hidden>
            open_in_new
          </span>
        </a>
      ) : (
        <Link href={href} className={className}>
          {action}
          <span
            className="material-symbol text-sm transition-transform group-hover:translate-x-0.5"
            aria-hidden
          >
            arrow_forward
          </span>
        </Link>
      )}
    </div>
  );
}

/**
 * Spoke Today home body: one column of summary cards below lg (no wide tables),
 * followed by enabled workspace launch cards and the console boundary note.
 */
export function SpokeTodayView({
  model,
  cards,
}: {
  model: SpokeTodayModel;
  cards: readonly SpokeWorkspaceCard[];
}) {
  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <WaitingTile model={model} />
        <WorkspaceTile model={model} />
        <ModelUsageTile model={model} />
        {model.dashboards !== null ? <DashboardsTile tile={model.dashboards} /> : null}
        {model.website !== null ? <WebsiteTile tile={model.website} /> : null}
      </div>

      {cards.length > 0 ? (
        <section aria-labelledby="spoke-workspace-heading" className="space-y-4">
          <h2 id="spoke-workspace-heading" className="text-lg font-bold text-brand-purple">
            Workspace
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {cards.map((c) => (
              <WorkspaceCard key={c.title} {...c} />
            ))}
          </div>
        </section>
      ) : null}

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
