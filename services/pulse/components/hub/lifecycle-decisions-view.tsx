'use client';

import { useState } from 'react';
import { HubNotice, HubTable, StateBadge, toneOf } from '@/components/hub/hub-ui';
import type { LifecycleDecision, RetiredSpoke } from '@/lib/hub/lifecycle-decisions';
import { decisionsByStatus } from '@/lib/hub/lifecycle-decisions';

function CheckList({ checks }: { checks: Record<string, string> }) {
  return (
    <ul className="list-disc pl-5 text-sm">
      {Object.entries(checks).map(([key, value]) => (
        <li key={key}>
          {key}: {value}
        </li>
      ))}
    </ul>
  );
}

function DecisionCard({
  row,
  canDecide,
  onDecide,
}: {
  row: LifecycleDecision;
  canDecide: boolean;
  onDecide: (id: string, decision: string, planHash: string, reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = row.status === 'pending' || row.status === 'changes-requested';
  return (
    <article className="space-y-2 rounded border border-brand-line p-4">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{row.spokeSlug}</strong>
        <StateBadge label={row.status} tone={toneOf(row.status)} />
        <span className="text-sm">{row.direction}</span>
        <span className="text-sm">source {row.source}</span>
      </div>
      <p className="text-sm">
        Hub {row.hubSlug}; immutable id {row.spokeId}; requester {row.requester}; plan revision{' '}
        {row.planRevision}
      </p>
      <p className="text-sm">Reason: {row.reason}</p>
      <p className="text-sm">Plan hash: {row.planHash}</p>
      <p className="text-sm">Expected costs: {JSON.stringify(row.expectedCosts)}</p>
      <p className="text-sm">Affected resources: {JSON.stringify(row.affectedResources)}</p>
      <CheckList checks={row.checks} />
      {row.decisionActor ? (
        <p className="text-sm">
          Decided by {row.decisionActor}
          {row.decisionAt ? ` at ${row.decisionAt}` : ''}
          {row.decisionReason ? `: ${row.decisionReason}` : ''}
        </p>
      ) : null}
      {canDecide && pending ? (
        <div className="space-y-2">
          <label className="block text-sm">
            Decision reason
            <input
              className="mt-1 w-full rounded border px-2 py-1"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            {(['approve', 'decline', 'request-changes'] as const).map((decision) => (
              <button
                key={decision}
                type="button"
                disabled={busy}
                className="rounded border px-3 py-1 text-sm"
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onDecide(row.id, decision, row.planHash, reason);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {decision}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </article>
  );
}

export function LifecycleDecisionsView({
  decisions,
  retired,
  notice,
  canDecide,
}: {
  decisions: LifecycleDecision[];
  retired: RetiredSpoke[];
  notice?: string;
  canDecide: boolean;
}) {
  const groups = decisionsByStatus(decisions);
  const [error, setError] = useState('');
  async function onDecide(id: string, decision: string, planHash: string, reason: string) {
    setError('');
    const res = await fetch('/api/hub/fleet/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id,
        decision,
        planHash,
        reason,
        idempotencyKey: `${id}:${decision}:${planHash}`,
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      setError(body?.error || 'Decision failed');
      return;
    }
    window.location.reload();
  }
  return (
    <div className="space-y-6">
      {notice ? <HubNotice>{notice}</HubNotice> : null}
      {error ? (
        <p role="alert" className="text-sm">
          {error}
        </p>
      ) : null}
      {(
        [
          ['Pending', groups.pending],
          ['Approved', groups.approved],
          ['Executing', groups.executing],
          ['Blocked', groups.blocked],
          ['Verified', groups.verified],
        ] as const
      ).map(([title, rows]) => (
        <section key={title} className="space-y-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          {rows.length === 0 ? <p className="text-sm">None</p> : null}
          {rows.map((row) => (
            <DecisionCard key={row.id} row={row} canDecide={canDecide} onDecide={onDecide} />
          ))}
        </section>
      ))}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Retired spokes</h2>
        {retired.length === 0 ? (
          <p className="text-sm">None</p>
        ) : (
          <HubTable
            caption="Retired spokes"
            columns={['Slug', 'Status', 'Updated', 'Decisions']}
            count={retired.length}
            empty="None"
          >
            {retired.map((row) => (
              <tr key={row.slug}>
                <th scope="row">{row.slug}</th>
                <td>{row.status}</td>
                <td>{row.updatedAt || ''}</td>
                <td>{(row.decisionIds || []).join(', ')}</td>
              </tr>
            ))}
          </HubTable>
        )}
      </section>
    </div>
  );
}
