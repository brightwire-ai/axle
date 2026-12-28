import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { countsLine, DocumentsPanel } from '@/components/documents-panel';
import { documentsFromTelemetry, REQUEST_KINDS } from '@/lib/control-api-types';

const TELEMETRY = {
  latest: {
    reportedAt: '2026-09-27T05:00:00.000Z',
    health: 'healthy',
    body: {
      health: 'healthy',
      documents: {
        version: '0.4.1',
        collections: {
          docs: {
            documents: 28,
            unembedded_documents: 0,
            embedded_chunks: 137,
            stale_profile_documents: 0,
            last_updated: '2026-09-27T04:42:30.000Z',
          },
          drive: {
            documents: 0,
            unembedded_documents: 29,
            embedded_chunks: 0,
            stale_profile_documents: 0,
            last_updated: null,
          },
        },
        totals: { documents: 28, unembedded_documents: 29, embedded_chunks: 137 },
        sources: {
          gcs: {
            last_run_at: '2026-09-27T04:42:30Z',
            last_ok_at: '2026-09-27T04:42:30Z',
            counts: {
              indexed: 5,
              unchanged: 27,
              skipped: 5,
              skip_reasons: { ocr_empty: 2, too_short: 2, empty: 1 },
            },
            error: null,
          },
          fireflies: {
            last_run_at: '2026-09-27T07:40:00Z',
            last_ok_at: null,
            counts: {},
            error: 'fireflies: tool not allowed for tenant',
          },
        },
        eval: {
          questions: 25,
          last_runs: [
            {
              mode: 'vector',
              rerank: false,
              n: 25,
              recall_at_5: 0.92,
              recall_at_10: 0.96,
              mrr: 0.7511,
              p95_ms: 331.5,
              ran_at: '2026-09-27T04:50:00Z',
            },
            {
              mode: 'hybrid',
              rerank: true,
              n: 25,
              recall_at_5: 0.88,
              recall_at_10: 0.96,
              mrr: 0.7518,
              p95_ms: 459.1,
              ran_at: '2026-09-27T04:50:00Z',
            },
          ],
        },
        search: {
          default_mode: 'hybrid',
          rerank_provider: 'litellm',
          rerank_model: 'semantic-ranker',
        },
        embedding: { profile: 'text-embedding-005/768/default' },
      },
    },
  },
};

describe('documents tab', () => {
  it('extracts body.documents from the telemetry read model', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const d = documentsFromTelemetry(TELEMETRY)!;
    expect(d.collections.docs.documents).toBe(28);
    expect(d.eval.last_runs).toHaveLength(2);
    expect(d.reportedAt).toBe('2026-09-27T05:00:00.000Z');
    expect(documentsFromTelemetry({ latest: { body: { health: 'ok' } } })).toBeNull();
    expect(documentsFromTelemetry({ latest: null })).toBeNull();
    expect(documentsFromTelemetry(null)).toBeNull();
  });

  it('renders collections, sources with skip reasons, search config and eval runs', () => {
    const html = renderToStaticMarkup(
      <DocumentsPanel documents={documentsFromTelemetry(TELEMETRY)} />,
    );
    for (const s of [
      'Collections',
      'docs',
      'drive',
      '137',
      'Sources',
      'gcs',
      'skip reasons: ocr_empty 2, too_short 2, empty 1',
      'fireflies: tool not allowed for tenant',
      'last ok never',
      'litellm (semantic-ranker)',
      'text-embedding-005/768/default',
      'Retrieval eval',
      '0.92',
      '0.75',
      '331.5',
      'hybrid',
    ]) {
      expect(html).toContain(s);
    }
  });

  it('empty state when the spoke reports no documents', () => {
    expect(renderToStaticMarkup(<DocumentsPanel documents={null} />)).toContain(
      'No document status reported yet',
    );
  });

  it('counts line and the rag-source kind', () => {
    expect(countsLine({ indexed: 1, total: 3, skip_reasons: { excluded: 2 } })).toBe(
      'indexed 1, total 3, skip reasons: excluded 2',
    );
    expect(countsLine(undefined)).toBe('');
    expect(REQUEST_KINDS).toContain('rag-source');
  });
});
