// SF Phase 1 (unit S121, PRD decision 46): Date range (`from` and `to`) on
// audit counts, Runners.list/metrics, GET /api/runners/report, and
// GET /api/tenants/:slug/runners/report. Without `from`/`to`, every answer
// equals today's; invalid timestamps or `to < from` answer 400.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, reportTimeRange } from '../src/app.js';
import { AuditStream } from '../src/audit.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { HttpError } from '../src/http.js';
import { EVIDENCE_MISSING_EVENT, EVIDENCE_RECORDED_EVENT } from '../src/run-evidence.js';
import { AUDIT_RECORD_EVENT } from '../src/runner-audit.js';
import { parseReportRange, Runners } from '../src/runners.js';
import { MemPool } from './fakes.js';

const HUB = 'H'.repeat(48);

/**
 * Extend MemPool so AuditStream.countEvents's subquery runs against the real
 * in-memory `audit_events` table, exercising the real AuditStream SQL end-to-end.
 */
class RangePool extends MemPool {
  async query(sql, args = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '');
    const m =
      /^SELECT count\(\*\)::int AS n FROM \( SELECT id FROM audit_events WHERE (.+?) ORDER BY ts DESC LIMIT \$(\d+) \) recent$/.exec(
        normalized,
      );
    if (!m) return super.query(sql, args);
    this.log.push(normalized);
    const where = m[1];
    const cap = Number(args[Number(m[2]) - 1]);
    let rows = [...(this.tables.audit_events || [])];
    for (const rawClause of where.split(' AND ')) {
      const c = rawClause.trim();
      const ev = /^event = \$(\d+)$/.exec(c);
      const sl = /^slug = \$(\d+)$/.exec(c);
      const kd = /^data->>'kind' = ANY\(\$(\d+)::text\[\]\)$/.exec(c);
      const ge = /^ts >= \$(\d+)$/.exec(c);
      const le = /^ts <= \$(\d+)$/.exec(c);
      if (ev) {
        rows = rows.filter((r) => r.event === args[Number(ev[1]) - 1]);
      } else if (sl) {
        rows = rows.filter((r) => r.slug === args[Number(sl[1]) - 1]);
      } else if (c === `data->>'core' = 'true'`) {
        rows = rows.filter((r) => r.data?.core === true);
      } else if (c === `data->>'unverified' = 'true'`) {
        rows = rows.filter((r) => r.data?.unverified === true);
      } else if (kd) {
        const kinds = args[Number(kd[1]) - 1];
        rows = rows.filter((r) => kinds.includes(r.data?.kind));
      } else if (ge) {
        const from = args[Number(ge[1]) - 1];
        rows = rows.filter((r) => new Date(r.ts).getTime() >= new Date(from).getTime());
      } else if (le) {
        const to = args[Number(le[1]) - 1];
        rows = rows.filter((r) => new Date(r.ts).getTime() <= new Date(to).getTime());
      } else {
        throw new Error(`RangePool: unsupported countEvents clause "${c}"`);
      }
    }
    rows.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
    return { rows: [{ n: Math.min(rows.length, cap) }], rowCount: 1 };
  }
}

function seedData(pool) {
  // Three timestamps: day 1 (Oct 1), day 5 (Oct 5), day 10 (Oct 10).
  const t1 = new Date('2026-10-01T10:00:00Z');
  const t5 = new Date('2026-10-05T12:00:00Z');
  const t10 = new Date('2026-10-10T18:00:00Z');

  pool.tables.runners = [
    {
      id: 'run-hub-1',
      slug: 'hub',
      requester: 'hub-agent:engineering',
      repo: 'example-org/axle',
      base: 'main',
      branch: 'card/1',
      title: 'hub day 1',
      body: '',
      task: { kind: 'llm' },
      reason: 'c1',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-1',
      pr: { number: 1, url: 'https://github.com/example-org/axle/pull/1' },
      result: {},
      created_at: t1,
      _seq: 1,
    },
    {
      id: 'run-hub-5',
      slug: 'hub',
      requester: 'hub-agent:engineering',
      repo: 'example-org/axle',
      base: 'main',
      branch: 'card/5',
      title: 'hub day 5',
      body: '',
      task: { kind: 'llm' },
      reason: 'c5',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'failed',
      job_name: 'runner-5',
      pr: null,
      result: { error: 'boom' },
      created_at: t5,
      _seq: 2,
    },
    {
      id: 'run-hub-10',
      slug: 'hub',
      requester: 'hub-agent:engineering',
      repo: 'example-org/axle',
      base: 'main',
      branch: 'card/10',
      title: 'hub day 10',
      body: '',
      task: { kind: 'llm' },
      reason: 'c10',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'timed-out',
      job_name: 'runner-10',
      pr: null,
      result: { error: 'no result within timeout' },
      created_at: t10,
      _seq: 3,
    },
    {
      id: 'run-canary-1',
      slug: 'canary',
      requester: 'tenant:canary',
      repo: 'example-org/canary-content',
      base: 'main',
      branch: 'card/c1',
      title: 'canary day 1',
      body: '',
      task: { kind: 'llm' },
      reason: 't1',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-c1',
      pr: { number: 11, url: 'https://github.com/example-org/canary-content/pull/11' },
      result: {},
      created_at: t1,
      _seq: 4,
    },
    {
      id: 'run-canary-5',
      slug: 'canary',
      requester: 'tenant:canary',
      repo: 'example-org/canary-content',
      base: 'main',
      branch: 'card/c5',
      title: 'canary day 5',
      body: '',
      task: { kind: 'llm' },
      reason: 't5',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-c5',
      pr: { number: 12, url: 'https://github.com/example-org/canary-content/pull/12' },
      result: {},
      created_at: t5,
      _seq: 5,
    },
    {
      id: 'run-other-5',
      slug: 'other',
      requester: 'tenant:other',
      repo: 'example-org/other-content',
      base: 'main',
      branch: 'card/o5',
      title: 'other day 5',
      body: '',
      task: { kind: 'llm' },
      reason: 'o5',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'failed',
      job_name: 'runner-o5',
      pr: null,
      result: { error: 'other fail' },
      created_at: t5,
      _seq: 6,
    },
  ];

  pool.tables.audit_events = [
    { id: 'ev-1', slug: 'hub', ts: t1, event: AUDIT_RECORD_EVENT, data: { runId: 'r1' } },
    { id: 'ev-2', slug: 'hub', ts: t1, event: EVIDENCE_RECORDED_EVENT, data: {} },
    { id: 'ev-3', slug: 'hub', ts: t1, event: 'runner.policy-refused', data: {} },
    { id: 'ev-4', slug: 'hub', ts: t5, event: AUDIT_RECORD_EVENT, data: { runId: 'r5' } },
    { id: 'ev-5', slug: 'hub', ts: t5, event: EVIDENCE_MISSING_EVENT, data: {} },
    { id: 'ev-6', slug: 'hub', ts: t5, event: 'runner.cap-refused', data: {} },
    {
      id: 'ev-7',
      slug: 'hub',
      ts: t5,
      event: 'review.merge-skipped',
      data: { unverified: true, kind: 'failed' },
    },
    { id: 'ev-8', slug: 'hub', ts: t10, event: 'runner.brief-refused', data: {} },
    { id: 'ev-9', slug: 'hub', ts: t10, event: EVIDENCE_RECORDED_EVENT, data: {} },
    { id: 'ev-10', slug: 'canary', ts: t1, event: EVIDENCE_RECORDED_EVENT, data: {} },
    { id: 'ev-11', slug: 'canary', ts: t5, event: EVIDENCE_RECORDED_EVENT, data: {} },
    { id: 'ev-12', slug: 'canary', ts: t5, event: 'runner.cap-refused', data: {} },
    { id: 'ev-13', slug: 'canary', ts: t10, event: EVIDENCE_MISSING_EVENT, data: {} },
    { id: 'ev-14', slug: 'other', ts: t5, event: EVIDENCE_RECORDED_EVENT, data: {} },
  ];
}

async function withServer(fn) {
  const pool = new RangePool();
  seedData(pool);
  const audit = new AuditStream({ pool, objects: null, bucketTemplate: '' });
  const runners = new Runners({
    pool,
    audit,
    config: { hubSlug: 'hub' },
  });
  const tokens = {
    canary: mintTenantToken('canary'),
    other: mintTenantToken('other'),
  };
  const rows = {
    [tokens.canary.hash]: { id: 't1', slug: 'canary', kind: 'tenant' },
    [tokens.other.hash]: { id: 't2', slug: 'other', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => {
      if (!['hub', 'canary', 'other'].includes(slug)) throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    runners,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, token = HUB) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({ get, pool, audit, runners, tokens });
  } finally {
    server.close();
  }
}

const qs = (o) => new URLSearchParams(o).toString();

test('parseReportRange and reportTimeRange validate ISO-8601 bounds and reject invalid inputs with 400', () => {
  assert.deepEqual(parseReportRange({}), { from: null, to: null });
  const r = parseReportRange({ from: '2026-10-01', to: '2026-10-05T12:00:00Z' });
  assert.equal(r.from.toISOString(), '2026-10-01T00:00:00.000Z');
  assert.equal(r.to.toISOString(), '2026-10-05T12:00:00.000Z');
  assert.deepEqual(reportTimeRange(new URLSearchParams('')), {});

  for (const bad of ['yesterday', '2026-02-30', '2026-10-08T10:00:00', '1696752000']) {
    assert.throws(
      () => parseReportRange({ from: bad }),
      (err) => err.status === 400,
    );
    assert.throws(
      () => parseReportRange({ to: bad }),
      (err) => err.status === 400,
    );
  }
  assert.throws(
    () => parseReportRange({ from: '2026-10-06T00:00:00Z', to: '2026-10-05T00:00:00Z' }),
    (err) => err.status === 400 && /before from/.test(err.message),
  );
});

test('GET /api/runners/report filters runner rows and audit counts inside from/to; omitted matches today', async () => {
  await withServer(async ({ get, runners }) => {
    // Omitted from/to matches unbounded runners.metrics() identically.
    const unbounded = await get('/api/runners/report');
    assert.equal(unbounded.status, 200);
    const direct = await runners.metrics();
    assert.deepEqual(unbounded.body, direct);
    assert.equal(unbounded.body.total, 6);
    assert.equal(unbounded.body.succeeded, 3);
    assert.equal(unbounded.body.failed, 2);
    assert.equal(unbounded.body.timedOut, 1);
    assert.equal(unbounded.body.evidenceRecorded, 5);
    assert.equal(unbounded.body.evidenceMissing, 2);
    assert.equal(unbounded.body.capRefused, 2);
    assert.equal(unbounded.body.policyRefused, 1);
    assert.equal(unbounded.body.briefRefused, 1);
    assert.equal(unbounded.body.ciMergeRefused, 1);

    // Narrow window around day 5 only (inclusive).
    const day5 = await get(
      `/api/runners/report?${qs({ from: '2026-10-05T00:00:00Z', to: '2026-10-05T23:59:59Z' })}`,
    );
    assert.equal(day5.status, 200);
    assert.equal(day5.body.total, 3);
    assert.equal(day5.body.succeeded, 1);
    assert.equal(day5.body.failed, 2);
    assert.equal(day5.body.timedOut, 0);
    assert.equal(day5.body.auditRecorded, 1);
    assert.equal(day5.body.evidenceRecorded, 2);
    assert.equal(day5.body.evidenceMissing, 1);
    assert.equal(day5.body.capRefused, 2);
    assert.equal(day5.body.policyRefused, 0);
    assert.equal(day5.body.briefRefused, 0);
    assert.equal(day5.body.ciMergeRefused, 1);

    // Hub slug + from only (day 5 and day 10).
    const hubFrom5 = await get(
      `/api/runners/report?${qs({ slug: 'hub', from: '2026-10-05T12:00:00Z' })}`,
    );
    assert.equal(hubFrom5.status, 200);
    assert.equal(hubFrom5.body.total, 2);
    assert.equal(hubFrom5.body.failed, 1);
    assert.equal(hubFrom5.body.timedOut, 1);
    assert.equal(hubFrom5.body.evidenceRecorded, 1);
    assert.equal(hubFrom5.body.evidenceMissing, 1);
    assert.equal(hubFrom5.body.briefRefused, 1);
    assert.equal(hubFrom5.body.policyRefused, 0);

    // Hub slug + to only (day 1 only).
    const hubToDay1 = await get(
      `/api/runners/report?${qs({ slug: 'hub', to: '2026-10-01T10:00:00Z' })}`,
    );
    assert.equal(hubToDay1.status, 200);
    assert.equal(hubToDay1.body.total, 1);
    assert.equal(hubToDay1.body.succeeded, 1);
    assert.equal(hubToDay1.body.policyRefused, 1);
    assert.equal(hubToDay1.body.evidenceRecorded, 1);
    assert.equal(hubToDay1.body.capRefused, 0);

    // Empty from/to strings mean no filter.
    const emptyQs = await get(`/api/runners/report?${qs({ from: '', to: '' })}`);
    assert.equal(emptyQs.status, 200);
    assert.deepEqual(emptyQs.body, unbounded.body);

    // Timezone offset support.
    const offset = await get(
      `/api/runners/report?${qs({
        slug: 'hub',
        from: '2026-10-05T14:00:00+02:00',
        to: '2026-10-05T14:00:00+02:00',
      })}`,
    );
    assert.equal(offset.status, 200);
    assert.equal(offset.body.total, 1);
    assert.equal(offset.body.failed, 1);
    assert.equal(offset.body.capRefused, 1);
  });
});

test('GET /api/tenants/:slug/runners/report filters by from/to, enforces tenant scope, and rejects invalid dates with 400', async () => {
  await withServer(async ({ get, runners, tokens }) => {
    const unbounded = await get('/api/tenants/canary/runners/report', tokens.canary.token);
    assert.equal(unbounded.status, 200);
    assert.deepEqual(unbounded.body, await runners.metrics({ slug: 'canary' }));
    assert.equal(unbounded.body.total, 2);
    assert.equal(unbounded.body.succeeded, 2);
    assert.equal(unbounded.body.evidenceRecorded, 2);
    assert.equal(unbounded.body.evidenceMissing, 1);
    assert.equal(unbounded.body.capRefused, 1);

    // Day 5 window on canary excludes day 1, day 10, and other tenants' day 5 rows/events.
    const day5 = await get(
      `/api/tenants/canary/runners/report?${qs({ from: '2026-10-05', to: '2026-10-06' })}`,
      tokens.canary.token,
    );
    assert.equal(day5.status, 200);
    assert.equal(day5.body.total, 1);
    assert.equal(day5.body.succeeded, 1);
    assert.equal(day5.body.failed, 0, 'other tenant day 5 failure does not leak');
    assert.equal(day5.body.evidenceRecorded, 1, 'other tenant day 5 evidence does not leak');
    assert.equal(day5.body.evidenceMissing, 0, 'day 10 evidence-missing outside window');
    assert.equal(day5.body.capRefused, 1);

    // Day 6..12 window on canary: no runner rows, 1 evidence-missing event.
    const late = await get(
      `/api/tenants/canary/runners/report?${qs({ from: '2026-10-06T00:00:00Z', to: '2026-10-12T00:00:00Z' })}`,
      tokens.canary.token,
    );
    assert.equal(late.status, 200);
    assert.equal(late.body.total, 0);
    assert.equal(late.body.evidenceRecorded, 0);
    assert.equal(late.body.evidenceMissing, 1);

    // Invalid dates & reversed range return 400 on both hub and tenant routes.
    for (const path of ['/api/runners/report', '/api/tenants/canary/runners/report']) {
      const badFrom = await get(`${path}?${qs({ from: 'not-a-date' })}`);
      assert.equal(badFrom.status, 400, path);
      assert.match(badFrom.body.error, /from/);

      const badTo = await get(`${path}?${qs({ to: '2026-02-30' })}`);
      assert.equal(badTo.status, 400, path);
      assert.match(badTo.body.error, /to/);

      const reversed = await get(
        `${path}?${qs({ from: '2026-10-10T00:00:00Z', to: '2026-10-01T00:00:00Z' })}`,
      );
      assert.equal(reversed.status, 400, path);
      assert.match(reversed.body.error, /before from/);
    }

    // Auth is checked before range validation.
    const crossTenant = await get(
      `/api/tenants/canary/runners/report?${qs({ from: 'not-a-date' })}`,
      tokens.other.token,
    );
    assert.equal(crossTenant.status, 403);
  });
});

test('Runners.list respects from/to bounds on created_at and leaves SQL identical when omitted', async () => {
  await withServer(async ({ pool, runners }) => {
    const all = await runners.list({ slug: 'hub' });
    assert.equal(all.length, 3);
    assert.doesNotMatch(pool.log.at(-1), /created_at >=|created_at <=/);

    const mid = await runners.list({
      slug: 'hub',
      from: '2026-10-02T00:00:00Z',
      to: '2026-10-09T00:00:00Z',
    });
    assert.deepEqual(
      mid.map((r) => r.id),
      ['run-hub-5'],
    );
    assert.match(pool.log.at(-1), /created_at >= \$3 AND created_at <= \$4/);

    await assert.rejects(
      runners.list({ slug: 'hub', from: 'bad-ts' }),
      (err) => err.status === 400,
    );
  });
});
