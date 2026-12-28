// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SpecialistActorAudit } from '../actor-audit';

let root: Root;
let container: HTMLDivElement;
const row = {
  id: 'event-1',
  ts: '2026-11-03T12:00:00Z',
  tenant: 'sample',
  persona: 'website',
  specialist: 'website',
  actor: '00000000-0000-0000-0000-0000000000a1',
  actorState: 'passed',
  via: 'delegated',
  turn: 'turn-1',
  sourceMessage: 'message-1',
  decision: 'allow',
  status: 200,
  sourceReadAttempts: 1,
  content: 'PRIVATE CONTENT',
  arguments: { token: 'PRIVATE TOKEN' },
};
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it('shows loading until the protected fetch finishes, then metadata rows without content', async () => {
  let resolve!: (res: Response) => void;
  const fetchMock = vi.fn(
    (_url: RequestInfo | URL) =>
      new Promise<Response>((r) => {
        resolve = r;
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => root.render(<SpecialistActorAudit />));
  expect(container.textContent).toContain('Loading specialist audit');
  expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/admin/specialist-audit');
  await act(async () =>
    resolve(
      new Response(
        JSON.stringify({
          ingestConfigured: true,
          events: [
            row,
            { ...row, id: 'event-2', actorState: 'dropped', reason: 'passthrough-off' },
          ],
        }),
      ),
    ),
  );
  for (const text of [
    'website',
    row.actor,
    'delegated',
    'turn-1',
    'message-1',
    '200 / allow',
    'passthrough-off',
  ])
    expect(container.textContent).toContain(text);
  expect(container.textContent).not.toContain('PRIVATE');
  expect(container.innerHTML).not.toContain('PRIVATE');
});
it('explains empty collection honestly', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ingestConfigured: true, events: [] }))),
  );
  await act(async () => root.render(<SpecialistActorAudit />));
  expect(container.textContent).toContain('Gateway audit ingest is configured');
  expect(container.textContent).toContain('does not establish that no reads occurred');
});
it('distinguishes disabled ingest from a configured but empty collection', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ingestConfigured: false, events: [] }))),
  );
  await act(async () => root.render(<SpecialistActorAudit />));
  expect(container.textContent).toContain('ingest is not configured');
  expect(container.textContent).toContain('coverage is unavailable');
  expect(container.textContent).not.toContain('ingest is configured');
});
it.each([401, 403, 502])(
  'shows an error for status %s without rendering upstream content',
  async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('PRIVATE CONTENT', { status })),
    );
    await act(async () => root.render(<SpecialistActorAudit />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded');
    expect(container.textContent).not.toContain('PRIVATE');
    expect(container.textContent).not.toContain('No trusted specialist');
  },
);
