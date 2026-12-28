'use client';

import { useEffect, useState } from 'react';
import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import type { SpecialistAuditEvent } from '@/lib/specialist-audit';

export function SpecialistActorAudit() {
  const [events, setEvents] = useState<SpecialistAuditEvent[] | null>(null);
  const [error, setError] = useState(false);
  const [ingestConfigured, setIngestConfigured] = useState<boolean | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch('/api/admin/specialist-audit', { cache: 'no-store', signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const body = await res.json();
        if (!Array.isArray(body.events) || typeof body.ingestConfigured !== 'boolean')
          throw new Error();
        setIngestConfigured(body.ingestConfigured);
        setEvents(body.events);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setError(true);
      });
    return () => ctrl.abort();
  }, []);
  return (
    <section aria-label="Specialist actor audit" className="space-y-3">
      <h2 className="text-lg font-semibold">Specialist actor reads</h2>
      <p className="text-sm text-brand-ink-soft">
        Latest 100 received gateway records. Identifiers and decisions only. Collection is opt-in;
        delivery gaps are possible. A passed actor records an attempted read, not confirmed document
        access.
      </p>
      {!error && ingestConfigured !== null ? (
        <p className="text-sm">
          {ingestConfigured
            ? 'Gateway audit ingest is configured. Collector delivery must be verified before enabling actor passthrough.'
            : 'Gateway audit ingest is not configured. Current actor-read coverage is unavailable; any rows below are historical received records.'}
        </p>
      ) : null}
      {error ? (
        <Notice role="alert" tone="error">
          Specialist audit could not be loaded. Try reloading this page.
        </Notice>
      ) : events === null ? (
        <p role="status">Loading specialist audit…</p>
      ) : events.length === 0 ? (
        <Notice>
          No trusted specialist audit records received. This does not establish that no reads
          occurred.
        </Notice>
      ) : (
        <StackTable
          caption="Specialist actor reads"
          captionSrOnly
          columns={[
            'Time',
            'Persona / specialist',
            'Actor',
            'Via',
            'Turn',
            'Source message',
            'Actor state / reason',
            'Status / decision',
            'Read attempts',
          ]}
          count={events.length}
          empty="No trusted specialist audit records received."
        >
          {events.map((row) => (
            <tr key={row.id} className={rowCls}>
              <th scope="row" className={`${cell} font-mono text-xs font-normal`}>
                {row.ts}
              </th>
              <td className={cell}>
                {row.persona || '—'} / {row.specialist}
              </td>
              <td className={cell}>{row.actor || '—'}</td>
              <td className={cell}>{row.via || '—'}</td>
              <td className={cell}>{row.turn || '—'}</td>
              <td className={cell}>{row.sourceMessage || '—'}</td>
              <td className={cell}>
                {row.actorState}
                {row.reason ? ` / ${row.reason}` : ''}
              </td>
              <td className={cell}>
                {row.status} / {row.decision}
              </td>
              <td className={cell}>{row.sourceReadAttempts}</td>
            </tr>
          ))}
        </StackTable>
      )}
    </section>
  );
}
