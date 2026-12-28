import { formatAge, formatUsd, type HubResult } from '@/lib/hub/control-api';
import type { FleetProjects } from '@/lib/hub/projects';
import { type TenantLinkTemplates, tenantBoardHref } from '@/lib/hub/tenant-links';
import { cell, ExportLink, ExtLink, Flag, HubNotice, HubTable, rowCls } from './hub-ui';

export const BOARD_LINKS_NOT_SET = 'Board links are not set up yet (ask the hub admin).';
export const PROJECT_COLUMNS = [
  'Tenant',
  'Board',
  'Phase',
  'Status',
  'Cards by list',
  'Waiting on human',
  'Oldest waiting',
  'Stalled',
  'Over estimate',
  'Over cap',
  'Runners in flight',
];

/**
 * Tenant x board metrics. Only fields of the metrics-only read model are rendered: never card titles or comments.
 * With the hub's `tenantLinks.boards` template set, each board name links to `<tenant boards>/boards/<boardId>`.
 */
export function ProjectsView({
  model,
  tenantLinks = null,
}: {
  model: HubResult<FleetProjects>;
  tenantLinks?: TenantLinkTemplates | null;
}) {
  if (!model.ok) return <HubNotice notice={model.notice} />;
  const { tenants, unavailable = {} } = model.data;
  const rows = tenants.flatMap((t) => t.boards.map((b) => ({ slug: t.slug, b })));
  const failed = [
    ...Object.entries(unavailable),
    ...tenants.filter((t) => t.unavailable).map((t) => [t.slug, t.unavailable as string]),
  ];
  return (
    <>
      {failed.length > 0 && (
        <HubNotice>Partly available: {failed.map(([k, v]) => `${k}: ${v}`).join('; ')}.</HubNotice>
      )}
      <ExportLink href="/api/hub/export/projects" />
      <HubTable
        caption="Projects by tenant and board"
        columns={PROJECT_COLUMNS}
        count={rows.length}
        empty="No swept boards yet."
      >
        {rows.map(({ slug, b }) => (
          <tr key={`${slug}/${b.boardId}`} className={rowCls}>
            <th scope="row" className={`${cell} font-semibold`}>
              {slug}
            </th>
            <td className={cell}>
              <ExtLink href={tenantBoardHref(tenantLinks, slug, b.boardId)}>
                {b.boardName ?? '—'}
              </ExtLink>{' '}
              <span className="block text-xs text-brand-ink-soft">board {b.boardId}</span>
            </td>
            <td className={cell}>{b.phase ?? '—'}</td>
            <td className={cell}>{b.status ?? '—'}</td>
            <td className={cell}>
              <span className="font-semibold">{b.cards ?? 0} cards</span>
              {Object.entries(b.byList ?? {}).map(([list, n]) => (
                <span key={list} className="block text-xs">
                  {list}: {n}
                </span>
              ))}
            </td>
            <td className={cell}>{b.waitingOnHuman ?? 0}</td>
            <td className={cell}>{formatAge(b.oldestWaitingHours)}</td>
            <td className={cell}>
              {b.stalled ? (
                <span className="font-semibold text-[var(--color-status-down-fg)]">
                  {b.stalled} stalled
                </span>
              ) : (
                'None'
              )}
            </td>
            <td className={cell}>
              <Flag
                on={b.overEstimate}
                yes={`Over (${formatUsd(b.windowSpendUsd)} of ${formatUsd(b.estimateUsd)})`}
                no="No"
              />
            </td>
            <td className={cell}>
              <Flag on={b.overCap} yes={`Over (cap ${formatUsd(b.capUsd)})`} no="No" />
            </td>
            <td className={cell}>{b.runnersInFlight ?? 'Unknown'}</td>
          </tr>
        ))}
      </HubTable>
      {rows.length > 0 && !tenantLinks?.boards ? (
        <p className="text-xs text-brand-ink-soft" title="tenantLinks.boards">
          {BOARD_LINKS_NOT_SET}
        </p>
      ) : null}
    </>
  );
}
