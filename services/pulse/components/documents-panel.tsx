import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import { StatusBadge } from '@/components/status-badge';
import type { RagDocuments, RagSourceStatus } from '@/lib/control-api-types';

/**
 * Tenant document memory (RAG) from the latest telemetry `documents` block: what is indexed per
 * collection, how each source last synced, the search configuration and the nightly retrieval eval
 * (docs/plan/rag-platform-plan.md RG11). Pure presentation: the admin panel fetches the data.
 */
export function DocumentsPanel({ documents }: { documents: RagDocuments | null }) {
  if (!documents) {
    return (
      <Section title="Documents">
        <Notice>
          No document status reported yet. The spoke sidecar adds it to telemetry once the RAG
          module is enabled and reachable.
        </Notice>
      </Section>
    );
  }
  const collections = Object.entries(documents.collections).filter(
    ([, c]) => typeof c?.truncated !== 'number',
  );
  const sources = Object.entries(documents.sources).filter(([k]) => k !== 'truncated');
  const runs = documents.eval.last_runs;
  const search = documents.search ?? {};
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <Stat
          label="Searchable documents"
          value={documents.totals?.documents ?? sum(collections.map(([, c]) => c.documents))}
        />
        <Stat
          label="Embedded chunks"
          value={
            documents.totals?.embedded_chunks ?? sum(collections.map(([, c]) => c.embedded_chunks))
          }
        />
        <Stat
          label="Legacy (not searchable)"
          value={
            documents.totals?.unembedded_documents ??
            sum(collections.map(([, c]) => c.unembedded_documents))
          }
        />
      </div>

      <Section title="Collections">
        {collections.length ? (
          <StackTable
            caption="Collections"
            captionSrOnly
            columns={['Collection', 'Documents', 'Chunks', 'Legacy', 'To re-embed', 'Last updated']}
            count={collections.length}
            empty="Nothing indexed yet."
          >
            {collections.map(([name, c]) => (
              <tr key={name} className={rowCls}>
                <th scope="row" className={`${cell} font-mono font-normal`}>
                  {name}
                </th>
                <td className={`${cell} md:text-right`}>{num(c.documents)}</td>
                <td className={`${cell} md:text-right`}>{num(c.embedded_chunks)}</td>
                <td className={`${cell} md:text-right`}>{num(c.unembedded_documents)}</td>
                <td className={`${cell} md:text-right`}>{num(c.stale_profile_documents)}</td>
                <td className={`${cell} font-mono text-xs text-brand-muted`}>
                  {when(c.last_updated)}
                </td>
              </tr>
            ))}
          </StackTable>
        ) : (
          <Notice>Nothing indexed yet.</Notice>
        )}
      </Section>

      <Section title="Sources">
        {sources.length ? (
          <ul className="divide-y divide-brand-border text-sm">
            {sources.map(([name, s]) => (
              <li key={name} className="flex flex-col gap-1 py-2">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-mono font-semibold text-brand-purple">{name}</span>
                  <StatusBadge
                    status={sourceHealth(s)}
                    label={s.error ? 'error' : s.last_ok_at ? 'ok' : 'never ok'}
                  />
                  <span className="text-xs text-brand-muted">
                    last run {when(s.last_run_at)}, last ok {when(s.last_ok_at)}
                  </span>
                </div>
                <div className="text-xs text-brand-ink-soft">{countsLine(s.counts)}</div>
                {s.error && <Notice role="alert" tone="error" notice={s.error} />}
              </li>
            ))}
          </ul>
        ) : (
          <Notice>No source has reported a sync yet.</Notice>
        )}
      </Section>

      <Section title="Search">
        <dl className="grid gap-1 text-sm sm:grid-cols-2">
          <Row k="Default mode" v={search.default_mode ?? '?'} />
          <Row
            k="Rerank"
            v={
              search.rerank_provider && search.rerank_provider !== 'none'
                ? `${search.rerank_provider}${search.rerank_model ? ` (${search.rerank_model})` : ''}`
                : 'off'
            }
          />
          <Row
            k="Embedding"
            v={documents.embedding?.profile ?? documents.embedding?.model ?? '?'}
          />
          <Row k="Eval questions" v={String(documents.eval.questions ?? 0)} />
        </dl>
      </Section>

      <Section title="Retrieval eval (latest per configuration)">
        {runs.length ? (
          <StackTable
            caption="Retrieval eval (latest per configuration)"
            captionSrOnly
            columns={[
              'Mode',
              'Rerank',
              'Questions',
              'Recall@5',
              'Recall@10',
              'MRR',
              'p95 ms',
              'Ran',
            ]}
            count={runs.length}
            empty="No eval run yet."
          >
            {runs.map((r, i) => (
              <tr
                key={`${r.mode}-${r.rerank}-${r.origin ?? ''}-${
                  // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                  i
                }`}
                className={rowCls}
              >
                <th scope="row" className={`${cell} font-mono font-normal`}>
                  {r.mode}
                </th>
                <td className={cell}>{r.rerank ? 'yes' : 'no'}</td>
                <td className={`${cell} md:text-right`}>{num(r.n)}</td>
                <td className={`${cell} md:text-right`}>{frac(r.recall_at_5)}</td>
                <td className={`${cell} md:text-right`}>{frac(r.recall_at_10)}</td>
                <td className={`${cell} md:text-right`}>{frac(r.mrr)}</td>
                <td className={`${cell} md:text-right`}>{num(r.p95_ms)}</td>
                <td className={`${cell} font-mono text-xs text-brand-muted`}>{when(r.ran_at)}</td>
              </tr>
            ))}
          </StackTable>
        ) : (
          <Notice>
            No eval run yet (the nightly rag-eval job seeds a question set on its first run).
          </Notice>
        )}
      </Section>
      {documents.reportedAt && (
        <p className="text-xs text-brand-muted">
          Reported {when(documents.reportedAt)} by the spoke sidecar.
        </p>
      )}
    </div>
  );
}

function sourceHealth(s: RagSourceStatus): 'healthy' | 'degraded' | 'down' | 'unknown' {
  if (s.error) return s.last_ok_at ? 'degraded' : 'down';
  return s.last_ok_at ? 'healthy' : 'unknown';
}

/** "indexed 5, unchanged 27, skipped 2 (ocr_empty 1, too_short 1)" from a sync_state counts object. */
export function countsLine(counts: Record<string, unknown> | undefined): string {
  if (!counts || typeof counts !== 'object') return '';
  const parts: string[] = [];
  for (const k of ['indexed', 'unchanged', 'skipped', 'reconciled', 'excluded', 'total']) {
    if (typeof counts[k] === 'number') parts.push(`${k} ${counts[k]}`);
  }
  const reasons = counts.skip_reasons as Record<string, unknown> | undefined;
  if (reasons && typeof reasons === 'object') {
    const r = Object.entries(reasons)
      .filter(([, v]) => typeof v === 'number')
      .map(([k, v]) => `${k} ${v}`);
    if (r.length) parts.push(`skip reasons: ${r.join(', ')}`);
  }
  return parts.join(', ');
}

function sum(xs: (number | undefined)[]): number {
  return xs.reduce<number>((a, b) => a + (typeof b === 'number' ? b : 0), 0);
}
function num(v: number | null | undefined): string {
  return typeof v === 'number' ? String(Math.round(v * 10) / 10) : '–';
}
function frac(v: number | null | undefined): string {
  return typeof v === 'number' ? v.toFixed(2) : '–';
}
function when(v: string | null | undefined): string {
  return v
    ? v
        .replace('T', ' ')
        .replace(/\.\d+Z?$|Z$/, '')
        .slice(0, 16)
    : 'never';
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)]">
      <p className="text-xs font-bold uppercase tracking-wide text-brand-muted">{label}</p>
      <p className="mt-1 text-2xl font-extrabold text-brand-purple">{value}</p>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-brand-muted">{k}</dt>
      <dd className="font-mono text-right">{v}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]">
      <h2 className="mb-3 text-xs font-bold uppercase tracking-wide text-brand-muted">{title}</h2>
      {children}
    </section>
  );
}
