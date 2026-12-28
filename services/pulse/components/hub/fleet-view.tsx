import Link from 'next/link';
import type { ReactNode } from 'react';
import { formatAge, SLUG_RE } from '@/lib/hub/control-api';
import type { DiagnosticGate } from '@/lib/hub/diagnostic-gate';
import type { FleetModel, FleetRow, FleetStatus } from '@/lib/hub/fleet';
import { resolveSpokePulseUrl, type TenantLinkTemplates } from '@/lib/hub/tenant-links';
import { DiagnosticControl } from './diagnostic-control';
import { cell, ExtLink, Flag, HubNotice, HubTable, rowCls, StateBadge, toneOf } from './hub-ui';

export const FLEET_COLUMNS = [
  'Tenant',
  'Profile',
  'Pack (version vs pin)',
  'Chart (version vs pin)',
  'Telemetry age',
  'Health',
  'Drift',
  'Argo sync',
  'Argo health',
  'Last error',
];
export const HUB_COLUMNS = ['Component', 'Argo sync', 'Argo health', 'Probe'];
const BASIC_COLUMNS = ['Tenant', 'Profile', 'Pack', 'Health', 'Drift', 'Last report'];

/** A tenant slug linking to its detail page; a slug the Control API would refuse stays plain text. */
export function TenantLink({ slug, children }: { slug: string; children?: ReactNode }) {
  if (!SLUG_RE.test(slug)) return <>{children ?? slug}</>;
  return (
    <Link href={`/fleet/${slug}`} className="touch-target text-brand-purple underline">
      {children ?? slug}
    </Link>
  );
}

/**
 * A Fleet row that gets the "Run diagnostic" action (HP18): telemetry health is not healthy (including never
 * reported), or Argo reports the tenant degraded or down.
 */
export function isUnhealthy(t: {
  telemetry?: { health?: string | null } | null;
  argo?: { health?: string | null } | null;
}): boolean {
  if (toneOf(t.telemetry?.health) !== 'healthy') return true;
  const argo = t.argo ? toneOf(t.argo.health) : 'unknown';
  return argo === 'down' || argo === 'degraded';
}

function RowDiagnostic({ slug, gate }: { slug: string; gate?: DiagnosticGate }) {
  if (!gate || gate.actions === 'none' || !SLUG_RE.test(slug)) return null;
  return (
    <span className="mt-2 block font-normal">
      <DiagnosticControl slug={slug} gate={gate} compact />
    </span>
  );
}

function RowPulseLink({
  slug,
  profile,
  pulseUrl,
  pulseEnabled,
  showPulseLinks,
  tenantLinks,
}: {
  slug: string;
  profile?: string | null;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  showPulseLinks?: boolean;
  tenantLinks?: TenantLinkTemplates | null;
}) {
  if (!showPulseLinks) return null;
  const href = resolveSpokePulseUrl({ slug, profile, pulseUrl, pulseEnabled, tenantLinks });
  if (!href) return null;
  return (
    <span className="mt-1 block text-xs font-normal">
      <ExtLink href={href}>Open Pulse</ExtLink>
    </span>
  );
}

function Versioned({
  v,
}: {
  v?: { version?: string | null; pin?: string | null; drift?: boolean | null };
}) {
  return (
    <>
      {v?.version ?? '—'} <span className="text-brand-ink-soft">/ pin {v?.pin ?? '—'}</span>
      {v?.drift ? (
        <span className="block font-semibold text-[var(--color-status-down-fg)]">
          Differs from pin
        </span>
      ) : null}
    </>
  );
}

function HubStrip({ hub }: { hub: FleetStatus['hub'] }) {
  return (
    <HubTable
      caption="Hub components"
      columns={HUB_COLUMNS}
      count={hub.length}
      empty="No hub components reported."
    >
      {hub.map((h) => {
        const probe = h.probe ? (h.probe.ok ? 'OK' : 'Failing') : 'No probe';
        return (
          <tr key={h.component} className={rowCls}>
            <th scope="row" className={`${cell} font-semibold`}>
              {h.component}
            </th>
            <td className={cell}>
              <StateBadge label={h.argo?.sync ?? 'Unknown'} tone={toneOf(h.argo?.sync)} />
            </td>
            <td className={cell}>
              <StateBadge label={h.argo?.health ?? 'Unknown'} tone={toneOf(h.argo?.health)} />
            </td>
            <td className={cell}>
              {h.probe ? (
                <StateBadge label={probe} tone={h.probe.ok ? 'healthy' : 'down'} />
              ) : (
                probe
              )}
              {h.probe?.version ? (
                <span className="block text-brand-ink-soft">{h.probe.version}</span>
              ) : null}
            </td>
          </tr>
        );
      })}
    </HubTable>
  );
}

function StatusTables({
  status,
  diagnostic,
  showPulseLinks,
  tenantLinks,
}: {
  status: FleetStatus;
  diagnostic?: DiagnosticGate;
  showPulseLinks?: boolean;
  tenantLinks?: TenantLinkTemplates | null;
}) {
  const unavailable = Object.entries(status.unavailable ?? {});
  return (
    <>
      {unavailable.length > 0 && (
        <HubNotice>
          Partly available: {unavailable.map(([k, v]) => `${k}: ${v}`).join('; ')}.
        </HubNotice>
      )}
      <HubStrip hub={status.hub} />
      <HubTable
        caption="Tenants"
        columns={FLEET_COLUMNS}
        count={status.tenants.length}
        empty="No tenants are registered yet."
      >
        {status.tenants.map((t) => {
          const tel = t.telemetry;
          const drift = tel ? Boolean(tel.drift || tel.expectedDrift) : null;
          return (
            <tr key={t.slug} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                <TenantLink slug={t.slug} />
                {t.status && t.status !== 'active' ? (
                  <span className="block text-brand-ink-soft">{t.status}</span>
                ) : null}
                <RowPulseLink
                  slug={t.slug}
                  profile={t.profile}
                  pulseUrl={t.pulseUrl}
                  pulseEnabled={t.pulseEnabled}
                  showPulseLinks={showPulseLinks}
                  tenantLinks={tenantLinks}
                />
                {isUnhealthy(t) ? <RowDiagnostic slug={t.slug} gate={diagnostic} /> : null}
              </th>
              <td className={cell}>{t.profile ?? '—'}</td>
              <td className={cell}>
                <Versioned v={t.pack} />
              </td>
              <td className={cell}>
                <Versioned v={t.chart} />
              </td>
              <td className={cell}>
                {tel?.ageSeconds != null ? formatAge(tel.ageSeconds / 3600) : 'Never reported'}
              </td>
              <td className={cell}>
                <StateBadge label={tel?.health ?? 'Unknown'} tone={toneOf(tel?.health)} />
              </td>
              <td className={cell}>
                <Flag
                  on={drift}
                  yes={`Detected${tel?.driftLayers?.length ? ` (${tel.driftLayers.join(', ')})` : ''}`}
                  no="Clear"
                />
              </td>
              <td className={cell}>
                {t.argo ? (
                  <StateBadge label={t.argo.sync ?? 'Unknown'} tone={toneOf(t.argo.sync)} />
                ) : (
                  'Unavailable'
                )}
              </td>
              <td className={cell}>
                {t.argo ? (
                  <StateBadge label={t.argo.health ?? 'Unknown'} tone={toneOf(t.argo.health)} />
                ) : (
                  'Unavailable'
                )}
              </td>
              <td className={`${cell} max-w-xs break-words`}>{t.argo?.error ?? 'None'}</td>
            </tr>
          );
        })}
      </HubTable>
    </>
  );
}

function BasicTable({
  rows,
  diagnostic,
  showPulseLinks,
  tenantLinks,
}: {
  rows: FleetRow[];
  diagnostic?: DiagnosticGate;
  showPulseLinks?: boolean;
  tenantLinks?: TenantLinkTemplates | null;
}) {
  return (
    <HubTable
      caption="Tenants (basic view)"
      columns={BASIC_COLUMNS}
      count={rows.length}
      empty="No tenants are registered yet."
    >
      {rows.map((row) => (
        <tr key={row.slug} className={rowCls}>
          <th scope="row" className={`${cell} font-semibold`}>
            <TenantLink slug={row.slug}>{row.name}</TenantLink>{' '}
            <span className="text-brand-ink-soft">({row.slug})</span>
            <RowPulseLink
              slug={row.slug}
              profile={row.profile}
              pulseUrl={row.pulseUrl}
              pulseEnabled={row.pulseEnabled}
              showPulseLinks={showPulseLinks}
              tenantLinks={tenantLinks}
            />
            {isUnhealthy({ telemetry: { health: row.health } }) ? (
              <RowDiagnostic slug={row.slug} gate={diagnostic} />
            ) : null}
          </th>
          <td className={cell}>{row.profile}</td>
          <td className={cell}>{row.packVersion}</td>
          <td className={cell}>
            {row.telemetryError ?? <StateBadge label={row.health} tone={toneOf(row.health)} />}
          </td>
          <td className={cell}>
            <Flag on={row.drift} yes="Detected" no="Clear" />
          </td>
          <td className={cell}>{row.reportedAt ?? 'Never'}</td>
        </tr>
      ))}
    </HubTable>
  );
}

/** `diagnostic`: the Run diagnostic gate (diagnosticGate); without it, or for viewers, no action is shown. */
export function FleetView({
  model,
  diagnostic,
  showPulseLinks = false,
  tenantLinks = null,
}: {
  model: FleetModel;
  diagnostic?: DiagnosticGate;
  showPulseLinks?: boolean;
  tenantLinks?: TenantLinkTemplates | null;
}) {
  if (model.source === 'none') return <HubNotice notice={model.notice} />;
  if (model.source === 'basic') {
    return (
      <>
        <HubNotice what="Hub components, pins and Argo state" notice={model.notice}>
          Showing tenants and telemetry only.
        </HubNotice>
        <BasicTable
          rows={model.rows}
          diagnostic={diagnostic}
          showPulseLinks={showPulseLinks}
          tenantLinks={tenantLinks}
        />
      </>
    );
  }
  return (
    <StatusTables
      status={model.status}
      diagnostic={diagnostic}
      showPulseLinks={showPulseLinks}
      tenantLinks={tenantLinks}
    />
  );
}
