import Link from 'next/link';
import type { ReactNode } from 'react';
import { TelemetryOptInCard } from '@/components/telemetry-opt-in-card';
import { ageHours, formatAge, formatUsd } from '@/lib/hub/control-api';
import { spendState } from '@/lib/hub/spend';
import { argoAppHref, type TenantDetailModel } from '@/lib/hub/tenant-detail';
import {
  resolveSpokePulseUrl,
  type TenantLinkKey,
  type TenantLinkTemplates,
  tenantBoardHref,
  tenantLinks,
} from '@/lib/hub/tenant-links';
import {
  cell,
  ExtLink,
  Flag,
  HubNotice,
  HubTable,
  requestStatusLabel,
  rowCls,
  StateBadge,
  toneOf,
} from './hub-ui';

export const TD_ARGO_COLUMNS = ['Application', 'Sync', 'Health', 'Revision', 'Last error'];
export const TD_REQUEST_COLUMNS = ['Request', 'Kind', 'Status', 'Age', 'Links'];
export const TD_AUDIT_COLUMNS = ['Time', 'Event', 'Actor', 'Subject', 'Details'];
export const TD_BOARD_COLUMNS = [
  'Board',
  'Phase',
  'Status',
  'Cards',
  'Waiting on a human',
  'Stalled',
  'Over cap',
];
export const TD_POD_COLUMNS = ['Pod', 'Phase', 'Ready', 'Restarts', 'Age'];
export const TD_EVENT_COLUMNS = ['Last seen', 'Reason', 'Object', 'Count', 'Message'];

/** Why a tenant link is missing: its template (hub `pulse.config.tenantLinks`, HP16.1) is not set. Pulse never guesses a hostname. */
export const PULSE_LINK_SKIPPED =
  'Tenant Pulse: no link. The tenant Pulse address is not set up yet (ask the hub admin).';
export const BOARDS_LINK_SKIPPED =
  'Planka boards: no links. The tenant boards address is not set up yet (ask the hub admin).';
export const THREADS_LINK_SKIPPED =
  'Threads: no link. The tenant threads address is not set up yet (ask the hub admin).';

const LINK_ITEMS: { key: TenantLinkKey; label: string; skipped: string }[] = [
  { key: 'pulse', label: 'Open tenant Pulse', skipped: PULSE_LINK_SKIPPED },
  { key: 'boards', label: 'Boards', skipped: BOARDS_LINK_SKIPPED },
  { key: 'threads', label: 'Threads', skipped: THREADS_LINK_SKIPPED },
];

const short = (id: string) => id.slice(0, 8);
const when = (iso: string | null | undefined) =>
  iso ? <time dateTime={iso}>{iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC')}</time> : '—';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3">
      <h2 className="text-xl font-semibold text-brand-purple">{title}</h2>
      {children}
    </section>
  );
}

function Header({ model }: { model: TenantDetailModel }) {
  const h = model.header;
  if (!h.ok)
    return (
      <Section title="Tenant">
        <HubNotice what="Tenant" notice={h.notice} />
      </Section>
    );
  const d = h.data;
  const tel = d.telemetry;
  const items: [string, ReactNode][] = [
    ['Display name', d.displayName ?? '—'],
    ['Profile', d.profile ?? '—'],
    // biome-ignore lint/correctness/useJsxKeyInIterable: list render identity is existing
    ['Status', d.status ? <StateBadge label={d.status} tone={toneOf(d.status)} /> : '—'],
    [
      'Pack',
      <>
        {d.pack.name ? `${d.pack.name} ` : ''}
        {d.pack.version ?? '—'}{' '}
        <span className="text-brand-ink-soft">/ pin {d.pack.pin ?? '—'}</span>
        {d.pack.drift ? (
          <span className="block font-semibold text-[var(--color-status-down-fg)]">
            Differs from pin
          </span>
        ) : null}
      </>,
    ],
    [
      'Chart',
      d.chart ? (
        <>
          {d.chart.version ?? '—'}{' '}
          <span className="text-brand-ink-soft">/ pin {d.chart.pin ?? '—'}</span>
          {d.chart.drift ? (
            <span className="block font-semibold text-[var(--color-status-down-fg)]">
              Differs from pin
            </span>
          ) : null}
        </>
      ) : (
        'Unavailable'
      ),
    ],
    [
      'Telemetry age',
      tel ? (tel.ageHours !== null ? formatAge(tel.ageHours) : 'Never reported') : 'Unavailable',
    ],
    ['Health', <StateBadge key="h" label={tel?.health ?? 'Unknown'} tone={toneOf(tel?.health)} />],
    [
      'Drift',
      <Flag
        key="d"
        on={tel ? tel.drift : null}
        yes={`Detected${tel?.driftLayers.length ? ` (${tel.driftLayers.join(', ')})` : ''}`}
        no="Clear"
      />,
    ],
  ];
  return (
    <Section title="Tenant">
      <dl className="grid gap-3 rounded-xl border border-brand-border p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        {items.map(([k, v]) => (
          <div key={k}>
            <dt className="text-brand-ink-soft">{k}</dt>
            <dd className="font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      {d.partial ? <HubNotice detail={d.partialDetail}>{d.partial}</HubNotice> : null}
    </Section>
  );
}

function Argo({ model, argoBase }: { model: TenantDetailModel; argoBase: string | null }) {
  const { argo } = model;
  return (
    <Section title="Argo CD applications">
      {!argo.ok ? (
        <HubNotice what="Argo" notice={argo.notice} />
      ) : (
        <HubTable
          caption="Argo CD applications for this tenant"
          columns={TD_ARGO_COLUMNS}
          count={argo.data.length}
          empty="No Argo CD application is mapped to this tenant."
        >
          {argo.data.map((a) => (
            <tr key={a.name} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                <ExtLink href={argoAppHref(argoBase, a.name)}>{a.name}</ExtLink>
              </th>
              <td className={cell}>
                <StateBadge label={a.sync ?? 'Unknown'} tone={toneOf(a.sync)} />
              </td>
              <td className={cell}>
                <StateBadge label={a.health ?? 'Unknown'} tone={toneOf(a.health)} />
              </td>
              <td className={cell}>{a.revision ? <code>{a.revision.slice(0, 12)}</code> : '—'}</td>
              <td className={`${cell} max-w-sm break-words`}>{a.error ?? 'None'}</td>
            </tr>
          ))}
        </HubTable>
      )}
      {argo.ok && !argoBase ? (
        <p className="text-xs text-brand-ink-soft" title="serviceUrls.argo">
          Argo CD links are not set up yet (ask the hub admin).
        </p>
      ) : null}
    </Section>
  );
}

function Requests({ model }: { model: TenantDetailModel }) {
  const { requests } = model;
  return (
    <Section title="Requests">
      {!requests.ok ? (
        <HubNotice what="Requests" notice={requests.notice} />
      ) : (
        <HubTable
          caption="Recent requests, newest first"
          columns={TD_REQUEST_COLUMNS}
          count={requests.data.length}
          empty="No requests from this tenant."
        >
          {requests.data.map((r) => (
            <tr key={r.id} className={rowCls}>
              {/* Support summaries are ticket bodies: the id only (plan amendment G3), as on the Queue. */}
              <th scope="row" className={`${cell} max-w-md font-normal`}>
                <code>{short(r.id)}</code>
                {r.summary ? <span className="block">{r.summary}</span> : null}
              </th>
              <td className={cell}>{r.kind}</td>
              <td className={cell}>
                <StateBadge label={requestStatusLabel(r.status)} tone={toneOf(r.status)} />
              </td>
              <td className={cell}>{formatAge(r.ageHours)}</td>
              <td className={cell}>
                <span className="flex flex-wrap gap-x-3">
                  {r.queue ? (
                    <Link href="/queue" className="touch-target text-brand-purple underline">
                      Queue
                    </Link>
                  ) : null}
                  {r.links.map((l) => (
                    <ExtLink key={l.label} href={l.href}>
                      {l.label}
                    </ExtLink>
                  ))}
                  {!r.queue && r.links.length === 0 ? '—' : null}
                </span>
              </td>
            </tr>
          ))}
        </HubTable>
      )}
    </Section>
  );
}

function Audit({ model }: { model: TenantDetailModel }) {
  const { audit } = model;
  return (
    <Section title="Audit">
      {!audit.ok ? (
        <HubNotice what="Audit" notice={audit.notice} />
      ) : (
        <>
          <p className="text-xs text-brand-ink-soft">
            The newest {audit.data.length} events. Details show known fields only; the full record
            stays in the audit bucket.
          </p>
          <HubTable
            caption="Tenant audit events, newest first"
            columns={TD_AUDIT_COLUMNS}
            count={audit.data.length}
            empty="No audit events yet."
          >
            {audit.data.map((e) => (
              <tr key={e.id} className={rowCls}>
                <th scope="row" className={`${cell} whitespace-nowrap font-normal`}>
                  {when(e.ts)}
                </th>
                <td className={cell}>
                  <code>{e.event}</code>
                </td>
                <td className={`${cell} break-words`}>{e.actor || '—'}</td>
                <td className={`${cell} max-w-xs break-words`}>{e.subject || '—'}</td>
                <td className={`${cell} max-w-sm break-words text-brand-ink-soft`}>
                  {e.summary || '—'}
                </td>
              </tr>
            ))}
          </HubTable>
        </>
      )}
    </Section>
  );
}

const STATE_LABEL: Record<string, string> = {
  'hard-stop': 'Hard stop',
  'soft-alert': 'Soft alert',
  within: 'Within budget',
  'no-budget': 'No budget set',
  unknown: 'Unknown',
};

function Spend({ model }: { model: TenantDetailModel }) {
  const { spend } = model;
  if (!spend.ok)
    return (
      <Section title="Budget and spend">
        <HubNotice what="Spend" notice={spend.notice} />
      </Section>
    );
  if (!spend.data)
    return (
      <Section title="Budget and spend">
        <p className="text-sm">No spend recorded for this tenant in the last 7 days.</p>
      </Section>
    );
  const { windowSpendUsd, requests, budget } = spend.data;
  const state = String(spendState(budget));
  const team = budget?.team;
  return (
    <Section title="Budget and spend">
      <dl className="grid gap-3 rounded-xl border border-brand-border p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-brand-ink-soft">Spend, last 7 d</dt>
          <dd className="font-semibold">
            {formatUsd(windowSpendUsd)}
            {requests !== null ? ` (${requests} requests)` : ''}
          </dd>
        </div>
        <div>
          <dt className="text-brand-ink-soft">Monthly budget</dt>
          <dd className="font-semibold">{formatUsd(budget?.monthlyUsd)}</dd>
        </div>
        <div>
          <dt className="text-brand-ink-soft">LiteLLM team spend</dt>
          <dd className="font-semibold">
            {team ? `${formatUsd(team.spend)} of ${formatUsd(team.maxBudget)}` : '—'}
          </dd>
        </div>
        <div>
          <dt className="text-brand-ink-soft">Budget state</dt>
          <dd className="font-semibold">
            <StateBadge label={STATE_LABEL[state] ?? state} tone={toneOf(state)} />
          </dd>
        </div>
      </dl>
    </Section>
  );
}

function Projects({
  model,
  links,
}: {
  model: TenantDetailModel;
  links: TenantLinkTemplates | null;
}) {
  const { projects } = model;
  return (
    <Section title="Projects">
      {!projects.ok ? (
        <HubNotice what="Projects" notice={projects.notice} />
      ) : !projects.data ? (
        <p className="text-sm">This tenant is not in the projects sweep.</p>
      ) : (
        <>
          {projects.data.unavailable ? (
            <HubNotice what="Projects" notice={projects.data.unavailable} />
          ) : null}
          <HubTable
            caption="Boards (counts only)"
            columns={TD_BOARD_COLUMNS}
            count={projects.data.boards.length}
            empty="No boards swept for this tenant."
          >
            {projects.data.boards.map((b) => (
              <tr key={b.boardId} className={rowCls}>
                <th scope="row" className={`${cell} font-normal`}>
                  <ExtLink href={tenantBoardHref(links, model.slug, b.boardId)}>
                    <code>{b.boardId || '—'}</code>
                  </ExtLink>
                </th>
                <td className={cell}>{b.phase ?? '—'}</td>
                <td className={cell}>{b.status ?? '—'}</td>
                <td className={cell}>{b.cards ?? 0}</td>
                <td className={cell}>
                  {b.waitingOnHuman ?? 0}
                  {b.oldestWaitingHours != null
                    ? ` (oldest ${formatAge(b.oldestWaitingHours)})`
                    : ''}
                </td>
                <td className={cell}>{b.stalled ?? 0}</td>
                <td className={cell}>
                  <Flag on={b.overCap ?? null} yes="Over cap" no="No" />
                </td>
              </tr>
            ))}
          </HubTable>
          {projects.data.sweptAt ? (
            <p className="text-xs text-brand-ink-soft">Swept {when(projects.data.sweptAt)}.</p>
          ) : null}
        </>
      )}
    </Section>
  );
}

function Workloads({ model }: { model: TenantDetailModel }) {
  const { pods, events, now } = model;
  return (
    <Section title="Workloads">
      {!pods.ok ? (
        <HubNotice what="Pods" notice={pods.notice} />
      ) : (
        <HubTable
          caption="Pods in the tenant namespace"
          columns={TD_POD_COLUMNS}
          count={pods.data.length}
          empty="No pods."
        >
          {pods.data.map((p) => (
            <tr key={p.name} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                {p.name}
              </th>
              <td className={cell}>
                <StateBadge
                  label={p.phase ?? 'Unknown'}
                  tone={
                    p.phase === 'Running' || p.phase === 'Succeeded'
                      ? 'healthy'
                      : p.phase === 'Pending'
                        ? 'degraded'
                        : p.phase === 'Failed'
                          ? 'down'
                          : 'unknown'
                  }
                />
              </td>
              <td className={cell}>{p.ready ?? '—'}</td>
              <td className={cell}>{p.restarts ?? 0}</td>
              <td className={cell}>{formatAge(ageHours(p.startedAt, now))}</td>
            </tr>
          ))}
        </HubTable>
      )}
      {!events.ok ? (
        <HubNotice what="Events" notice={events.notice} />
      ) : (
        <HubTable
          caption="Latest warning events"
          columns={TD_EVENT_COLUMNS}
          count={events.data.length}
          empty="No warning events."
        >
          {events.data.map((e, i) => (
            <tr
              key={`${e.object}-${e.reason}-${
                // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                i
              }`}
              className={rowCls}
            >
              <th scope="row" className={`${cell} whitespace-nowrap font-normal`}>
                {when(e.lastAt)}
              </th>
              <td className={cell}>{e.reason}</td>
              <td className={`${cell} break-words`}>{e.object}</td>
              <td className={cell}>{e.count}</td>
              <td className={`${cell} max-w-md break-words text-brand-ink-soft`}>
                {e.message || '—'}
              </td>
            </tr>
          ))}
        </HubTable>
      )}
    </Section>
  );
}

function Links({
  slug,
  profile,
  pulseUrl,
  pulseEnabled,
  showPulseLinks,
  links,
}: {
  slug: string;
  profile?: string | null;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  showPulseLinks: boolean;
  links: TenantLinkTemplates | null;
}) {
  const hrefs = tenantLinks(links, slug);
  const pulseHref = showPulseLinks
    ? resolveSpokePulseUrl({
        slug,
        profile,
        pulseUrl,
        pulseEnabled,
        tenantLinks: links,
      })
    : null;
  return (
    <Section title="Links">
      <ul className="list-disc space-y-1 pl-6 text-sm">
        {LINK_ITEMS.map(({ key, label, skipped }) => {
          const href = key === 'pulse' ? pulseHref : hrefs[key];
          return (
            <li key={key}>
              {href ? (
                <ExtLink href={href}>{label}</ExtLink>
              ) : (
                <span className="text-brand-ink-soft" title={`tenantLinks.${key}`}>
                  {skipped}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/**
 * The tenant detail body. `argoBase` is the hub's `serviceUrls.argo` (https only; links are skipped otherwise).
 * `tenantLinks` are the hub's tenant URL templates (config `tenantLinks`); each unset one shows why it has no link.
 */
export function TenantDetailView({
  model,
  argoBase,
  tenantLinks: links = null,
  showPulseLinks = true,
}: {
  model: TenantDetailModel;
  argoBase: string | null;
  tenantLinks?: TenantLinkTemplates | null;
  showPulseLinks?: boolean;
}) {
  const headerData = model.header.ok ? model.header.data : null;
  return (
    <>
      <Header model={model} />
      <Argo model={model} argoBase={argoBase} />
      <Requests model={model} />
      <Spend model={model} />
      <Projects model={model} links={links} />
      <Workloads model={model} />
      <Audit model={model} />
      {model.slug !== 'hub' ? (
        <Section title="Platform improvement opt-in">
          <TelemetryOptInCard
            apiUrl={`/api/hub/tenants/${encodeURIComponent(model.slug)}/telemetry-opt-in`}
          />
        </Section>
      ) : null}
      <Links
        slug={model.slug}
        profile={headerData?.profile}
        pulseUrl={headerData?.pulseUrl}
        pulseEnabled={headerData?.pulseEnabled}
        showPulseLinks={showPulseLinks}
        links={links}
      />
    </>
  );
}
