/**
 * Repro and contract tests for crm_query_records (issue #2486):
 * - depth forwarding (depth=0 sent upstream; omitting depth still defaults to 1; clamped 0..2)
 * - search filtering (mismatched search never returns unrelated records; filter syntax works)
 * - compact opportunity audit projection & explicit fields projection (no relation graphs)
 * - cursor pagination (cursor / startingAfter / endingBefore) & explicit incomplete/clipped metadata
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatQueryResponse,
  MAX_QUERY_RESPONSE_CHARS,
  projectCompactOpportunity,
  projectRecords,
} from '../query.js';
import { buildMcpServer, createApp } from '../server.js';
import { EnvCredSource, type TenantCreds, TenantResolver } from '../tenants.js';
import { listObjects, normalizeDepth, recordMatchesSearch } from '../twenty.js';
import { WriteModePolicy } from '../writemode.js';

interface RecordedRequest {
  url: URL;
  method: string;
}

async function withMockCrm(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  run: (
    callTool: (args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>,
    requests: RecordedRequest[],
  ) => Promise<void>,
) {
  const origFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const { app } = createApp({
    CRM__ALPHA__API_KEY: 'test-key-alpha',
    CRM_URL_TEMPLATE: 'http://twenty-api.spoke-{slug}.svc:3000',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (rawUrl.startsWith(`http://127.0.0.1:${port}`)) return origFetch(input, init);
    const rec: RecordedRequest = { url: new URL(rawUrl), method: init?.method ?? 'GET' };
    requests.push(rec);
    return await handler(rec);
  }) as typeof fetch;

  const callTool = async (args: Record<string, unknown>) => {
    const res = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crm_query_records', arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    const dataLine = raw
      .split('\n')
      .find((l) => l.startsWith('data: '))
      ?.slice('data: '.length);
    const envelope = JSON.parse(dataLine ?? raw) as {
      result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
      error?: { message: string };
    };
    if (envelope.error) {
      return { text: envelope.error.message, isError: true };
    }
    return {
      text: envelope.result?.content?.[0]?.text ?? '',
      isError: Boolean(envelope.result?.isError),
    };
  };

  try {
    await run(callTool, requests);
  } finally {
    globalThis.fetch = origFetch;
    srv.close();
  }
}

test('normalizeDepth defaults to 1 and clamps 0..2', () => {
  assert.equal(normalizeDepth(undefined), 1);
  assert.equal(normalizeDepth(Number.NaN), 1);
  assert.equal(normalizeDepth(0), 0);
  assert.equal(normalizeDepth(1), 1);
  assert.equal(normalizeDepth(2), 2);
  assert.equal(normalizeDepth(-3), 0);
  assert.equal(normalizeDepth(9), 2);
  assert.equal(normalizeDepth(1.9), 1);
});

test('listObjects forwards depth=0, defaults omitted depth to 1, and clamps out-of-range values', async () => {
  const origFetch = globalThis.fetch;
  const seen: URL[] = [];
  const creds: TenantCreds = {
    slug: 'alpha',
    apiUrl: 'http://twenty-api.spoke-alpha.svc:3000',
    apiKey: 'test-key-alpha',
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push(new URL(rawUrl));
    return new Response(JSON.stringify({ data: { opportunities: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await listObjects(creds, 'opportunities', { depth: 0 });
    await listObjects(creds, 'opportunities');
    await listObjects(creds, 'opportunities', { depth: 2 });
    await listObjects(creds, 'opportunities', { depth: -1 });
    await listObjects(creds, 'opportunities', { depth: 5 });
    assert.deepEqual(
      seen.map((u) => u.searchParams.get('depth')),
      ['0', '1', '2', '0', '2'],
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('crm_query_records forwards depth=0 upstream and still defaults omitted depth to 1', async () => {
  await withMockCrm(
    () =>
      new Response(
        JSON.stringify({
          data: {
            opportunities: [{ id: 'opp-1', name: 'Northwind Renewal', stage: 'PROPOSAL' }],
          },
          pageInfo: {
            hasNextPage: false,
            hasPreviousPage: false,
            startCursor: 'c1',
            endCursor: 'c1',
          },
          totalCount: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    async (callTool, requests) => {
      const r0 = await callTool({ object: 'opportunities', depth: 0 });
      assert.equal(r0.isError, false, r0.text);
      assert.equal(
        requests[0]?.url.searchParams.get('depth'),
        '0',
        'depth=0 must be sent upstream',
      );
      const p0 = JSON.parse(r0.text);
      assert.equal(p0.depth, 0);

      const rDefault = await callTool({ object: 'opportunities' });
      assert.equal(rDefault.isError, false, rDefault.text);
      assert.equal(
        requests[1]?.url.searchParams.get('depth'),
        '1',
        'omitting depth must default to 1',
      );
      const pDefault = JSON.parse(rDefault.text);
      assert.equal(pDefault.depth, 1);

      const r2 = await callTool({ object: 'opportunities', depth: 2 });
      assert.equal(r2.isError, false, r2.text);
      assert.equal(
        requests[2]?.url.searchParams.get('depth'),
        '2',
        'depth=2 must be sent upstream',
      );
    },
  );
});

test('crm_query_records search filters records, ignores keys/booleans, never sends ignored ?search=, and never returns unrelated records on a miss', async () => {
  const allOpportunities = [
    {
      id: 'opp-1',
      name: 'Northwind Annual License',
      stage: 'PROPOSAL',
      isActive: true,
      nextStep: 'Review redlines',
    },
    {
      id: 'opp-2',
      name: 'Contoso Expansion',
      stage: 'DISCOVERY',
      isActive: false,
      nextStep: 'Schedule architecture call',
    },
  ];
  await withMockCrm(
    // Simulate real Twenty REST behavior: ignores unknown query params and returns the collection.
    () =>
      new Response(
        JSON.stringify({
          data: { opportunities: allOpportunities },
          pageInfo: {
            hasNextPage: false,
            hasPreviousPage: false,
            startCursor: 'c1',
            endCursor: 'c2',
          },
          totalCount: 2,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    async (callTool, requests) => {
      const hit1 = await callTool({ object: 'opportunities', search: 'Contoso' });
      assert.equal(hit1.isError, false, hit1.text);
      const p1 = JSON.parse(hit1.text);
      assert.equal(p1.records.length, 1);
      assert.equal(p1.records[0].id, 'opp-2');
      assert.equal(p1.totalReturned, 1);
      assert.equal(p1.incomplete, false);
      assert.equal(requests[0]?.url.searchParams.has('search'), false);

      const hit2 = await callTool({ object: 'opportunities', search: 'northwind redlines' });
      assert.equal(hit2.isError, false, hit2.text);
      const p2 = JSON.parse(hit2.text);
      assert.equal(p2.records.length, 1);
      assert.equal(p2.records[0].id, 'opp-1');

      const miss = await callTool({ object: 'opportunities', search: 'Nonexistent Deal 999' });
      assert.equal(miss.isError, false, miss.text);
      const pMiss = JSON.parse(miss.text);
      assert.equal(pMiss.records.length, 0);
      assert.equal(pMiss.totalReturned, 0);
      assert.equal(pMiss.hasMore, false);
      assert.equal(pMiss.incomplete, false);

      // Searching a JSON key name or boolean value must not match unrelated records.
      const keyMiss = await callTool({ object: 'opportunities', search: 'nextStep' });
      assert.equal(JSON.parse(keyMiss.text).records.length, 0);
      const boolMiss = await callTool({ object: 'opportunities', search: 'true' });
      assert.equal(JSON.parse(boolMiss.text).records.length, 0);
    },
  );
});

test('crm_query_records forwards Twenty REST filter expressions verbatim and composes with search', async () => {
  await withMockCrm(
    (req) => {
      const filter = req.url.searchParams.get('filter') ?? '';
      const records =
        filter === 'stage[eq]:PROPOSAL,closeDate[gte]:"2026-01-01T00:00:00Z"'
          ? [
              {
                id: 'opp-10',
                name: 'Fabrikam Platform',
                stage: 'PROPOSAL',
                closeDate: '2026-06-30T00:00:00Z',
              },
              {
                id: 'opp-11',
                name: 'Tailspin Renewal',
                stage: 'PROPOSAL',
                closeDate: '2026-07-15T00:00:00Z',
              },
            ]
          : [];
      return new Response(
        JSON.stringify({
          data: { opportunities: records },
          pageInfo: {
            hasNextPage: false,
            hasPreviousPage: false,
            startCursor: 'c10',
            endCursor: 'c11',
          },
          totalCount: records.length,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    async (callTool, requests) => {
      const expr = 'stage[eq]:PROPOSAL,closeDate[gte]:"2026-01-01T00:00:00Z"';
      const res = await callTool({
        object: 'opportunities',
        filter: expr,
        search: 'Tailspin',
        depth: 0,
      });
      assert.equal(res.isError, false, res.text);
      assert.equal(requests[0]?.url.searchParams.get('filter'), expr);
      assert.equal(requests[0]?.url.searchParams.get('depth'), '0');
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.records.length, 1);
      assert.equal(parsed.records[0].id, 'opp-11');
    },
  );
});

test('search walks multiple upstream pages and flags incomplete with nextCursor when scan cap is hit', async () => {
  const pages: Record<
    string,
    { records: Array<Record<string, unknown>>; endCursor: string | null; hasNextPage: boolean }
  > = {
    '': {
      records: [{ id: 'opp-1', name: 'Page 1 Alpha' }],
      endCursor: 'cur-1',
      hasNextPage: true,
    },
    'cur-1': {
      records: [{ id: 'opp-2', name: 'Page 2 Target Match' }],
      endCursor: 'cur-2',
      hasNextPage: false,
    },
  };

  await withMockCrm(
    (req) => {
      const cursor = req.url.searchParams.get('starting_after') ?? '';
      const p = pages[cursor] ?? { records: [], endCursor: null, hasNextPage: false };
      return new Response(
        JSON.stringify({
          data: { opportunities: p.records },
          pageInfo: {
            hasNextPage: p.hasNextPage,
            hasPreviousPage: Boolean(cursor),
            startCursor: p.records[0]?.id ?? null,
            endCursor: p.endCursor,
          },
          totalCount: 2,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    async (callTool, requests) => {
      const res = await callTool({ object: 'opportunities', search: 'Target Match', limit: 5 });
      assert.equal(res.isError, false, res.text);
      assert.equal(requests.length, 2);
      assert.equal(requests[1]?.url.searchParams.get('starting_after'), 'cur-1');
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.records.length, 1);
      assert.equal(parsed.records[0].id, 'opp-2');
      assert.equal(parsed.incomplete, false);
      assert.equal(parsed.hasMore, false);
    },
  );

  // Now simulate >5 pages where match is never reached before scan cap.
  let pageNum = 0;
  await withMockCrm(
    () => {
      pageNum++;
      return new Response(
        JSON.stringify({
          data: { opportunities: [{ id: `opp-${pageNum}`, name: `Unrelated ${pageNum}` }] },
          pageInfo: {
            hasNextPage: true,
            hasPreviousPage: pageNum > 1,
            startCursor: `s-${pageNum}`,
            endCursor: `cur-${pageNum}`,
          },
          totalCount: 1000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    async (callTool) => {
      const res = await callTool({
        object: 'opportunities',
        search: 'Missing Everywhere',
        limit: 5,
      });
      assert.equal(res.isError, false, res.text);
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.records.length, 0);
      assert.equal(parsed.hasMore, true);
      assert.equal(parsed.incomplete, true);
      assert.equal(parsed.nextCursor, 'cur-5');
      assert.match(parsed.hint ?? '', /scan page cap/i);
    },
  );
});

test('search exceeding limit within a single page marks incomplete and omits misleading nextCursor', async () => {
  await withMockCrm(
    () =>
      new Response(
        JSON.stringify({
          data: {
            opportunities: [
              { id: 'opp-1', name: 'Acme Deal 1' },
              { id: 'opp-2', name: 'Acme Deal 2' },
              { id: 'opp-3', name: 'Acme Deal 3' },
            ],
          },
          pageInfo: {
            hasNextPage: true,
            hasPreviousPage: false,
            startCursor: 'c1',
            endCursor: 'c3',
          },
          totalCount: 10,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    async (callTool) => {
      const res = await callTool({ object: 'opportunities', search: 'Acme', limit: 2 });
      assert.equal(res.isError, false, res.text);
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.records.length, 2);
      assert.equal(parsed.hasMore, true);
      assert.equal(parsed.incomplete, true);
      assert.equal(parsed.nextCursor, null);
      assert.match(parsed.hint ?? '', /More search matches/i);
    },
  );
});

test('compact opportunity read defaults depth=0, returns audit fields without relation graphs, and reports incomplete page', async () => {
  const relationHeavyOpportunity = {
    id: 'opp-42',
    name: 'Northwind Multi-Year',
    stage: 'NEGOTIATION',
    amount: { amountMicros: 120000000000, currencyCode: 'USD' },
    closeDate: '2026-12-15T00:00:00.000Z',
    companyId: 'comp-7',
    pointOfContactId: 'person-9',
    ownerId: 'member-3',
    assignedTo: 'Alex Rivera',
    nextStep: 'Finalize security questionnaire',
    nextStepDate: '2026-11-05',
    followUpAt: '2026-11-07T15:00:00Z',
    createdBy: {
      source: 'MANUAL',
      workspaceMemberId: 'member-3',
      name: 'Alex Rivera',
      context: { nested: 'drop' },
    },
    updatedAt: '2026-10-20T12:00:00.000Z',
    searchVector: "'northwind':1 'multi':2 'year':3",
    position: 4,
    // Relation graphs that must NOT appear in compact output:
    company: {
      id: 'comp-7',
      name: 'Northwind Corp',
      people: [{ id: 'person-9', name: { firstName: 'Sam', lastName: 'Lee' } }],
    },
    pointOfContact: {
      id: 'person-9',
      name: { firstName: 'Sam', lastName: 'Lee' },
      emails: { primaryEmail: 'sam@example.com' },
      company: { id: 'comp-7', name: 'Northwind Corp' },
      notes: [{ id: 'note-1', title: 'Huge note graph' }],
    },
    owner: {
      id: 'member-3',
      name: { firstName: 'Alex', lastName: 'Rivera' },
      userEmail: 'alex@example.com',
      tasks: [{ id: 'task-1', title: 'Nested task graph' }],
    },
    notes: [{ id: 'note-1', title: 'Call summary' }],
    noteTargets: [{ id: 'nt-1', noteId: 'note-1' }],
    tasks: [{ id: 'task-1', title: 'Send MSA' }],
    taskTargets: [{ id: 'tt-1', taskId: 'task-1' }],
    attachments: [{ id: 'att-1', fullPath: '/files/msa.pdf' }],
    timelineActivities: [{ id: 'ta-1', name: 'updated' }],
  };

  await withMockCrm(
    () =>
      new Response(
        JSON.stringify({
          data: { opportunities: [relationHeavyOpportunity] },
          pageInfo: {
            hasNextPage: true,
            hasPreviousPage: false,
            startCursor: 'cur-start',
            endCursor: 'cur-page-1',
          },
          totalCount: 47,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    async (callTool, requests) => {
      const res = await callTool({ object: 'opportunities', compact: true, limit: 25 });
      assert.equal(res.isError, false, res.text);
      assert.equal(
        requests[0]?.url.searchParams.get('depth'),
        '0',
        'compact=true without depth must default upstream depth to 0',
      );
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.compact, true);
      assert.equal(parsed.depth, 0);
      assert.equal(parsed.totalReturned, 1);
      assert.equal(parsed.totalCount, 47);
      assert.equal(parsed.hasMore, true);
      assert.equal(parsed.incomplete, true);
      assert.equal(parsed.clipped, false);
      assert.equal(parsed.nextCursor, 'cur-page-1');

      const rec = parsed.records[0];
      assert.equal(rec.id, 'opp-42');
      assert.equal(rec.name, 'Northwind Multi-Year');
      assert.equal(rec.stage, 'NEGOTIATION');
      assert.deepEqual(rec.amount, { amountMicros: 120000000000, currencyCode: 'USD' });
      assert.equal(rec.closeDate, '2026-12-15T00:00:00.000Z');
      assert.equal(rec.companyId, 'comp-7');
      assert.equal(rec.ownerId, 'member-3');
      assert.equal(rec.pointOfContactId, 'person-9');
      assert.equal(rec.assignedTo, 'Alex Rivera');
      assert.equal(rec.nextStep, 'Finalize security questionnaire');
      assert.equal(rec.nextStepDate, '2026-11-05');
      assert.equal(rec.followUpAt, '2026-11-07T15:00:00Z');
      assert.deepEqual(rec.createdBy, {
        source: 'MANUAL',
        workspaceMemberId: 'member-3',
        name: 'Alex Rivera',
      });
      // Expanded owner/pointOfContact (if present) are flattened to scalar refs without nested graphs.
      assert.deepEqual(rec.owner, {
        id: 'member-3',
        name: 'Alex Rivera',
        email: 'alex@example.com',
      });
      assert.deepEqual(rec.pointOfContact, {
        id: 'person-9',
        name: 'Sam Lee',
        email: 'sam@example.com',
      });
      // Relation graphs and noisy fields are absent.
      for (const excluded of [
        'company',
        'notes',
        'noteTargets',
        'tasks',
        'taskTargets',
        'attachments',
        'timelineActivities',
        'searchVector',
        'position',
      ]) {
        assert.equal(excluded in rec, false, `${excluded} must be omitted from compact output`);
      }
    },
  );
});

test('explicit fields projection and cursor pagination walk pages cleanly to completion', async () => {
  await withMockCrm(
    (req) => {
      const after = req.url.searchParams.get('starting_after');
      const before = req.url.searchParams.get('ending_before');
      if (before === 'cur-start-2') {
        return new Response(
          JSON.stringify({
            data: {
              opportunities: [{ id: 'opp-1', name: 'Deal One', stage: 'NEW', extra: 'drop' }],
            },
            pageInfo: {
              hasNextPage: true,
              hasPreviousPage: false,
              startCursor: 'cur-start-1',
              endCursor: 'cur-end-1',
            },
            totalCount: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (!after) {
        return new Response(
          JSON.stringify({
            data: {
              opportunities: [{ id: 'opp-1', name: 'Deal One', stage: 'NEW', extra: 'drop' }],
            },
            pageInfo: {
              hasNextPage: true,
              hasPreviousPage: false,
              startCursor: 'cur-start-1',
              endCursor: 'cur-end-1',
            },
            totalCount: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            opportunities: [{ id: 'opp-2', name: 'Deal Two', stage: 'WON', extra: 'drop' }],
          },
          pageInfo: {
            hasNextPage: false,
            hasPreviousPage: true,
            startCursor: 'cur-start-2',
            endCursor: 'cur-end-2',
          },
          totalCount: 2,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    async (callTool, requests) => {
      const p1Res = await callTool({
        object: 'opportunities',
        fields: ['id', 'name', 'stage'],
        depth: 0,
        limit: 1,
      });
      assert.equal(p1Res.isError, false, p1Res.text);
      const p1 = JSON.parse(p1Res.text);
      assert.deepEqual(p1.records, [{ id: 'opp-1', name: 'Deal One', stage: 'NEW' }]);
      assert.equal(p1.incomplete, true);
      assert.equal(p1.hasMore, true);
      assert.equal(p1.nextCursor, 'cur-end-1');

      const p2Res = await callTool({
        object: 'opportunities',
        fields: ['id', 'name', 'stage'],
        depth: 0,
        limit: 1,
        cursor: p1.nextCursor,
      });
      assert.equal(p2Res.isError, false, p2Res.text);
      assert.equal(requests[1]?.url.searchParams.get('starting_after'), 'cur-end-1');
      const p2 = JSON.parse(p2Res.text);
      assert.deepEqual(p2.records, [{ id: 'opp-2', name: 'Deal Two', stage: 'WON' }]);
      assert.equal(p2.incomplete, false);
      assert.equal(p2.hasMore, false);
      assert.equal(p2.nextCursor, null);
      assert.equal(p2.pageInfo.hasPreviousPage, true);

      // Backward cursor via endingBefore forwards ending_before.
      const prevRes = await callTool({
        object: 'opportunities',
        depth: 0,
        limit: 1,
        endingBefore: 'cur-start-2',
      });
      assert.equal(prevRes.isError, false, prevRes.text);
      assert.equal(requests[2]?.url.searchParams.get('ending_before'), 'cur-start-2');

      // Conflicting pagination cursors fail closed with an error.
      const bad1 = await callTool({
        object: 'opportunities',
        cursor: 'cur-1',
        endingBefore: 'cur-2',
      });
      assert.equal(bad1.isError, true);
      assert.match(bad1.text, /not both/i);

      const bad2 = await callTool({
        object: 'opportunities',
        cursor: 'cur-1',
        startingAfter: 'cur-2',
      });
      assert.equal(bad2.isError, true);
      assert.match(bad2.text, /different values/i);
    },
  );
});

test('oversized query responses stay valid JSON and set clipped=true, incomplete=true, droppedByClip, and nextCursor=null', () => {
  const hugeRecords = Array.from({ length: 30 }, (_, i) => ({
    id: `opp-${i}`,
    name: `Opportunity ${i}`,
    notes: 'x'.repeat(800),
  }));

  const serialized = formatQueryResponse({
    records: hugeRecords,
    pageInfo: {
      hasNextPage: false,
      hasPreviousPage: false,
      startCursor: 's0',
      endCursor: 'e29',
    },
    totalCount: 30,
    limit: 30,
    depth: 1,
    compact: false,
    maxChars: MAX_QUERY_RESPONSE_CHARS,
  });

  assert.ok(serialized.length <= MAX_QUERY_RESPONSE_CHARS, `length=${serialized.length}`);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.clipped, true);
  assert.equal(parsed.incomplete, true);
  assert.equal(parsed.hasMore, true);
  assert.equal(parsed.nextCursor, null);
  assert.ok(parsed.totalReturned > 0 && parsed.totalReturned < 30);
  assert.equal(parsed.droppedByClip, 30 - parsed.totalReturned);
  assert.match(parsed.hint, /clipped/i);
  assert.match(parsed.hint, /depth=0/);

  // Even when a single record alone exceeds maxChars, output is still valid JSON with clipped=true.
  const singleHuge = formatQueryResponse({
    records: [{ id: 'opp-giant', payload: 'y'.repeat(20000) }],
    pageInfo: null,
    totalCount: 1,
    limit: 20,
    depth: 2,
    compact: false,
    maxChars: MAX_QUERY_RESPONSE_CHARS,
  });
  assert.ok(singleHuge.length <= MAX_QUERY_RESPONSE_CHARS);
  const parsedSingle = JSON.parse(singleHuge);
  assert.equal(parsedSingle.clipped, true);
  assert.equal(parsedSingle.incomplete, true);
  assert.equal(parsedSingle.totalReturned, 0);
  assert.equal(parsedSingle.droppedByClip, 1);
});

test('missing pageInfo at limit boundary fails closed with incomplete=true', () => {
  const twoRecords = [{ id: 'a' }, { id: 'b' }];
  const parsed = JSON.parse(
    formatQueryResponse({
      records: twoRecords,
      pageInfo: null,
      totalCount: null,
      limit: 2,
      depth: 0,
      compact: true,
    }),
  );
  assert.equal(parsed.hasMore, true);
  assert.equal(parsed.incomplete, true);
  assert.equal(parsed.nextCursor, null);
  assert.match(parsed.hint ?? '', /incomplete/i);
});

test('compact generic projection strips relation graphs on non-opportunity objects and preserves null audit fields on opportunities', () => {
  const oppWithNulls = projectCompactOpportunity({
    id: 'opp-null',
    name: 'Unassigned Deal',
    stage: 'NEW',
    amount: null,
    closeDate: null,
    ownerId: null,
    nextStep: null,
    nextStepDate: null,
    notes: [{ id: 'n1' }],
  });
  assert.deepEqual(oppWithNulls, {
    id: 'opp-null',
    name: 'Unassigned Deal',
    stage: 'NEW',
    amount: null,
    closeDate: null,
    ownerId: null,
    nextStep: null,
    nextStepDate: null,
  });

  const compactPeople = projectRecords(
    [
      {
        id: 'p-1',
        name: { firstName: 'Jordan', lastName: 'Taylor' },
        emails: { primaryEmail: 'jordan@example.com' },
        companyId: 'co-1',
        company: { id: 'co-1', name: 'Northwind' },
        opportunities: [{ id: 'opp-1', name: 'Deal' }],
        searchVector: "'jordan':1",
      },
    ],
    'people',
    { compact: true },
  );
  assert.deepEqual(compactPeople, [
    {
      id: 'p-1',
      name: { firstName: 'Jordan', lastName: 'Taylor' },
      emails: { primaryEmail: 'jordan@example.com' },
      companyId: 'co-1',
    },
  ]);
});

test('recordMatchesSearch handles nested objects, numbers, cycles, and empty queries safely', () => {
  const cyclic: Record<string, unknown> = {
    id: 'r1',
    name: { firstName: 'Casey', lastName: 'North' },
    amount: { amountMicros: 42000, currencyCode: 'USD' },
  };
  cyclic.self = cyclic;
  assert.equal(recordMatchesSearch(cyclic, 'casey usd'), true);
  assert.equal(recordMatchesSearch(cyclic, '42000'), true);
  assert.equal(recordMatchesSearch(cyclic, 'missing-token'), false);
  assert.equal(recordMatchesSearch(cyclic, '   '), true);
});

test('crm_query_records tool schema documents filter syntax, compact, fields, and cursor options', () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({}), undefined),
    new WriteModePolicy({}),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  const tool = mcp._registeredTools['crm_query_records'];
  assert.match(tool.description, /stage\[eq\]:NEW/);
  assert.match(tool.description, /ilike/);
  assert.match(tool.description, /compact/);
  assert.match(tool.description, /incomplete/);
  const shape = tool.inputSchema.shape;
  assert.ok(shape.compact.safeParse(true).success);
  assert.ok(shape.fields.safeParse(['id', 'name', 'stage']).success);
  assert.equal(shape.fields.safeParse(['bad field!']).success, false);
  assert.ok(shape.cursor.safeParse('eyJpZCI6IjEifQ==').success);
  assert.ok(shape.startingAfter.safeParse('eyJpZCI6IjEifQ==').success);
  assert.ok(shape.endingBefore.safeParse('eyJpZCI6IjEifQ==').success);
});
