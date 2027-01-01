import type { DecommissionPreview, DecommissionPreviewItem } from '@/lib/hub/decommission-preview';
import { cell, HubNotice, HubTable, rowCls } from './hub-ui';

const ITEM_COLUMNS = ['Name', 'Kind', 'Namespace'];

function ItemTable({
  caption,
  rows,
  empty,
}: {
  caption: string;
  rows: DecommissionPreviewItem[];
  empty: string;
}) {
  return (
    <HubTable caption={caption} columns={ITEM_COLUMNS} count={rows.length} empty={empty}>
      {rows.map((row) => (
        <tr key={row.id} className={rowCls}>
          <td className={cell}>{row.name}</td>
          <td className={cell}>{row.kind || '—'}</td>
          <td className={cell}>{row.namespace || '—'}</td>
        </tr>
      ))}
    </HubTable>
  );
}

/** Read-only decommission dry run. No execute control. */
export function DecommissionPreviewView({ preview }: { preview: DecommissionPreview }) {
  return (
    <div className="space-y-8">
      <HubNotice>
        Dry run only. This preview does not delete, retire, or change discovery. Cleanup stays
        unavailable.
      </HubNotice>
      <section aria-label="Spoke" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Spoke</h2>
        <p className="text-sm">
          {preview.spoke.slug} on {preview.sourceHub}
          {preview.spoke.status ? ` · ${preview.spoke.status}` : ''}
          {preview.spoke.namespace ? ` · ${preview.spoke.namespace}` : ''}
        </p>
        {preview.destinationHub ? (
          <p className="text-sm">Destination hub {preview.destinationHub.slug} is protected.</p>
        ) : null}
      </section>
      <section aria-label="Workloads" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Workloads</h2>
        <ItemTable
          caption="Dedicated workloads"
          rows={preview.inventory.workloads}
          empty="No dedicated workloads listed."
        />
      </section>
      <section aria-label="Schedules" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Schedules</h2>
        <ItemTable
          caption="Dedicated schedules"
          rows={preview.inventory.schedules}
          empty="No dedicated schedules listed."
        />
      </section>
      <section aria-label="Reconcilers" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Reconcilers</h2>
        <ItemTable
          caption="Dedicated reconcilers"
          rows={preview.inventory.reconcilers}
          empty="No dedicated reconcilers listed."
        />
      </section>
      <section aria-label="Storage" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Storage</h2>
        <ItemTable
          caption="Dedicated storage"
          rows={preview.inventory.storage}
          empty="No dedicated storage listed."
        />
      </section>
      <section aria-label="Dedicated cloud resources" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Dedicated cloud resources</h2>
        <ItemTable
          caption="Dedicated cloud resources"
          rows={preview.inventory.dedicatedCloud}
          empty="No dedicated cloud resources listed."
        />
      </section>
      <section aria-label="Protected" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Protected</h2>
        <ItemTable
          caption="Protected shared infrastructure and destination hub"
          rows={preview.protected}
          empty="No shared infrastructure or destination hub rows."
        />
      </section>
      <section aria-label="Backup choices" className="space-y-2">
        <h2 className="text-xl font-semibold text-brand-purple">Backup scope and retention</h2>
        <p className="text-sm">
          Scope choices: {preview.backup.scopes.map((s) => s.label).join(', ')}. Retention choices:{' '}
          {preview.backup.retentionDays.join(', ')} days. Selected: {preview.backup.selectedScope},{' '}
          {preview.backup.selectedRetentionDays} days. Estimated retention cost:{' '}
          {preview.backup.estimatedRetentionCostUsd}. Recoverability:{' '}
          {preview.backup.recoverability}.
        </p>
      </section>
      {preview.unobserved.length ? (
        <p className="text-sm text-brand-ink-soft">
          Not observed in this preview: {preview.unobserved.join(', ')}.
        </p>
      ) : null}
    </div>
  );
}
