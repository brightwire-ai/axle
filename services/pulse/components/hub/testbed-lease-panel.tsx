'use client';

import { useCallback, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { TestbedLeaseStatus } from '@/lib/hub/testbed-leases';
import { formatUtc } from '@/lib/model-auth';
import { cell, HubNotice, HubTable, rowCls, StateBadge } from './hub-ui';

export const TESTBED_LEASE_COLUMNS = [
  'Mode',
  'Holder',
  'Reason',
  'Acquired',
  'Expires',
  'Remaining',
  'Actions',
];

function formatRemaining(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const min = Math.floor(s / 60);
  const rem = s % 60;
  if (min >= 60) {
    const hr = Math.floor(min / 60);
    return `${hr}h ${min % 60}m`;
  }
  return min > 0 ? `${min}m ${rem}s` : `${rem}s`;
}

/**
 * Operator visibility and force-release controls for fail-closed testbed verification leases (#2529).
 * Rendered on /admin/releases ONLY when the hub is a testbed with observerTokens.testbedLeaseEnabled=true.
 */
export function TestbedLeasePanel({ initialStatus }: { initialStatus: TestbedLeaseStatus }) {
  const [status, setStatus] = useState<TestbedLeaseStatus>(initialStatus);
  const [refreshing, setRefreshing] = useState(false);
  const [releasingId, setReleasingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch('/api/hub/testbed-leases', { cache: 'no-store' });
      const body = (await res.json().catch(() => null)) as
        | (TestbedLeaseStatus & { error?: string })
        | null;
      if (!res.ok) {
        setError(body?.error || `Could not load testbed leases (HTTP ${res.status}).`);
        return;
      }
      if (body && typeof body === 'object' && Array.isArray(body.leases)) {
        setStatus(body);
      }
    } catch {
      setError('Pulse did not answer while loading testbed leases.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  const forceRelease = useCallback(
    async (id: string) => {
      setReleasingId(id);
      setError(null);
      try {
        const res = await fetch(`/api/hub/testbed-leases/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'Hub Pulse admin force-release' }),
        });
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) {
          setError(body?.error || `Could not release lease (HTTP ${res.status}).`);
          return;
        }
        await refresh();
      } catch {
        setError('Pulse did not answer while releasing the lease.');
      } finally {
        setReleasingId(null);
      }
    },
    [refresh],
  );

  if (!status.enabled || status.deploymentTier !== 'testbed') {
    return null;
  }

  const badgeLabel = !status.active
    ? 'Unlocked'
    : status.mode === 'exclusive'
      ? 'Exclusive lease active'
      : 'Shared verification active';
  const badgeTone = !status.active
    ? 'healthy'
    : status.mode === 'exclusive'
      ? 'degraded'
      : 'unknown';

  return (
    <section aria-label="Testbed verification leases" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-xl font-semibold text-brand-purple">Testbed verification leases</h2>
          <StateBadge label={badgeLabel} tone={badgeTone} />
        </div>
        <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={refreshing}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {error ? <HubNotice what="Testbed leases" notice={error} /> : null}
      <HubTable
        caption="Active testbed verification leases enforced on observer workflow dispatch and pull merges"
        columns={TESTBED_LEASE_COLUMNS}
        count={status.leases.length}
        empty="No active testbed verification leases."
      >
        {status.leases.map((lease) => (
          <tr key={lease.id} className={rowCls}>
            <td className={cell}>
              <StateBadge
                label={lease.mode === 'exclusive' ? 'Exclusive' : 'Shared'}
                tone={lease.mode === 'exclusive' ? 'degraded' : 'unknown'}
              />
            </td>
            <td className={cell}>
              <div className="font-semibold">{lease.holderLabel || lease.holderId}</div>
              <div className="text-xs text-brand-ink-soft">
                <code>{lease.holderId}</code>
              </div>
            </td>
            <td className={cell}>{lease.reason}</td>
            <td className={cell}>{lease.acquiredAt ? formatUtc(lease.acquiredAt) : '—'}</td>
            <td className={cell}>{lease.expiresAt ? formatUtc(lease.expiresAt) : '—'}</td>
            <td className={cell}>{formatRemaining(lease.remainingSeconds)}</td>
            <td className={cell}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => forceRelease(lease.id)}
                disabled={releasingId === lease.id}
              >
                {releasingId === lease.id ? 'Releasing…' : 'Force release'}
              </Button>
            </td>
          </tr>
        ))}
      </HubTable>
    </section>
  );
}
