// Server-side audit filters on GET /api/tenants/:slug/audit: actor (contains by default, `prefix*`, `=exact`), q (subject contains,
// case-insensitive, LIKE-escaped), from/to (ISO-8601, inclusive, at most 366 days), before (id or time cursor),
// the limit cap, 400s with a reason, and unchanged auth. The route runs over the real AuditStream on MemPool, so
// the SQL (bind parameters, LIKE escapes, ORDER BY ts DESC, id DESC) is what is exercised.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { auditListFilter, buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { AuditStream, escapeLike } from '../src/audit.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { scopesForRole } from '../src/scopes.js';
import { MemPool } from './fakes.js';

const HUB = 'H'.repeat(48);
const T = (iso) => new Date(iso);

// id order is the tie-break for equal times (a1x/a1y share a millisecond).
const EVENTS = [
  {
    id: 'a1x',
    ts: T('2026-10-01T09:00:00Z'),
    event: 'token.minted',
    actor: 'hub',
    subject: 'tok-1',
  },
  {
    id: 'a1y',
    ts: T('2026-10-01T09:00:00Z'),
    event: 'request.created',
    actor: 'tenant:acme',
    subject: 'req 100%',
  },
  {
    id: 'a2',
    ts: T('2026-10-03T12:00:00Z'),
    event: 'request.approved',
    actor: 'human:casey@brightwire.ai via pulse',
    subject: 'Req_Alpha',
  },
  {
    id: 'a3',
    ts: T('2026-10-05T08:30:00Z'),
    event: 'budget.spend',
    actor: 'llm-proxy',
    subject: 'reqXalpha',
  },
  {
    id: 'a4',
    ts: T('2026-10-06T23:59:59Z'),
    event: 'request.applied',
    actor: 'hub-agent:mateo-reliability',
    subject: 'path\\to',
  },
  {
    id: 'a5',
    ts: T('2026-10-07T00:00:00Z'),
    event: 'request.rejected',
    actor: 'human:casey@brightwire.ai via mcp',
    subject: 'REQ 100% done',
  },
  {
    id: 'b1',
    ts: T('2026-10-07T01:00:00Z'),
    event: 'token.minted',
    actor: 'hub',
    subject: 'other tenant',
    slug: 'other',
  },
];

function rig() {
  const pool = new MemPool();
  pool.tables.audit_events = EVENTS.map((e, i) => ({
    slug: 'acme',
    data: {},
    object_uri: null,
    ...e,
    _seq: i,
  }));
  const audit = new AuditStream({ pool, gcp: null, bucketTemplate: '' });
  return { pool, audit };
}

async function withRoutes(fn) {
  const { pool, audit } = rig();
  const tokens = {
    reliability: mintHubAgentToken('mateo'),
    support: mintHubAgentToken('sonya'),
    acme: mintTenantToken('acme'),
    other: mintTenantToken('other'),
  };
  const rows = {
    [tokens.reliability.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'mateo',
      role: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [tokens.support.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'sonya',
      role: 'support',
      scopes: [],
    },
    [tokens.acme.hash]: { id: 'c', slug: 'acme', kind: 'tenant' },
    [tokens.other.hash]: { id: 'd', slug: 'other', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = { mustExist: async (s) => ({ slug: s }) };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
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
  const ids = async (qs) => {
    const res = await get(`/api/tenants/acme/audit?${qs}`);
    assert.equal(res.status, 200, `${qs}: ${JSON.stringify(res.body)}`);
    return res.body.map((e) => e.id);
  };
  try {
    await fn({ get, ids, pool, tokens });
  } finally {
    server.close();
  }
}

const qs = (o) => new URLSearchParams(o).toString();

test('audit filters: no filter is unchanged, newest first with the id tie-break', async () => {
  await withRoutes(async ({ ids }) => {
    assert.deepEqual(await ids(''), ['a5', 'a4', 'a3', 'a2', 'a1y', 'a1x']);
  });
});

test('audit filters: actor default is a case-insensitive substring', async () => {
  await withRoutes(async ({ ids, pool }) => {
    assert.deepEqual(await ids(qs({ actor: 'casey' })), ['a5', 'a2']);
    assert.deepEqual(await ids(qs({ actor: 'CASEY' })), ['a5', 'a2']);
    assert.deepEqual(await ids(qs({ actor: 'hub' })), ['a4', 'a1x'], 'hub and hub-agent:...');
    assert.deepEqual(await ids(qs({ actor: 'Via Pulse' })), ['a2']);
    assert.deepEqual(await ids(qs({ actor: 'llm-proxy' })), ['a3']);
    assert.match(
      pool.log.findLast((s) => s.startsWith('SELECT id')),
      /actor ILIKE \$3 /,
    );
  });
});

test('audit filters: actor with a trailing * is a case-sensitive prefix', async () => {
  await withRoutes(async ({ ids }) => {
    assert.deepEqual(await ids(qs({ actor: 'human:casey@brightwire.ai*' })), ['a5', 'a2']);
    assert.deepEqual(await ids(qs({ actor: 'hub*' })), ['a4', 'a1x']);
    assert.deepEqual(await ids(qs({ actor: 'casey*' })), [], 'a prefix, not a substring');
    assert.deepEqual(await ids(qs({ actor: 'HUB*' })), [], 'case-sensitive');
  });
});

test('audit filters: actor with a leading = is an exact match', async () => {
  await withRoutes(async ({ ids, pool }) => {
    assert.deepEqual(await ids(qs({ actor: '=hub' })), ['a1x'], 'hub-agent:... is not hub');
    assert.deepEqual(await ids(qs({ actor: '=human:casey@brightwire.ai via pulse' })), ['a2']);
    assert.deepEqual(await ids(qs({ actor: '=casey' })), []);
    assert.deepEqual(await ids(qs({ actor: '=HUB' })), [], 'case-sensitive');
    assert.match(
      pool.log.findLast((s) => s.startsWith('SELECT id')),
      /actor = \$3 /,
    );
  });
});

test('audit filters: q is a case-insensitive subject substring', async () => {
  await withRoutes(async ({ ids }) => {
    assert.deepEqual(await ids(qs({ q: 'REQ' })), ['a5', 'a3', 'a2', 'a1y']);
    assert.deepEqual(await ids(qs({ q: 'tok-' })), ['a1x']);
  });
});

test('audit filters: LIKE metacharacters in q and an actor prefix match literally', async () => {
  await withRoutes(async ({ ids, pool }) => {
    assert.deepEqual(await ids(qs({ q: '100%' })), ['a5', 'a1y'], '% is literal');
    assert.deepEqual(
      await ids(qs({ q: '%' })),
      ['a5', 'a1y'],
      'a lone % does not match everything',
    );
    assert.deepEqual(await ids(qs({ q: 'q_a' })), ['a2'], '_ is literal: reqXalpha does not match');
    assert.deepEqual(await ids(qs({ q: 'h\\t' })), ['a4'], 'backslash is literal');
    assert.deepEqual(await ids(qs({ q: '\\' })), ['a4']);
    assert.deepEqual(await ids(qs({ actor: 'hub_*' })), [], '_ in an actor prefix is literal');
    assert.deepEqual(
      await ids(qs({ actor: 'hub_agent' })),
      [],
      '_ in an actor substring is literal',
    );
    const sql = pool.log.findLast((s) => s.startsWith('SELECT id'));
    assert.match(sql, /actor ILIKE \$3 ORDER BY ts DESC, id DESC LIMIT \$2$/);
  });
  assert.equal(escapeLike('a%b_c\\d'), 'a\\%b\\_c\\\\d');
});

test('audit filters: from/to are inclusive ISO-8601 bounds; a bare date is midnight UTC', async () => {
  await withRoutes(async ({ ids }) => {
    assert.deepEqual(await ids(qs({ from: '2026-10-03T12:00:00Z' })), ['a5', 'a4', 'a3', 'a2']);
    assert.deepEqual(await ids(qs({ to: '2026-10-03T12:00:00Z' })), ['a2', 'a1y', 'a1x']);
    assert.deepEqual(
      await ids(qs({ from: '2026-10-06T00:00:00Z', to: '2026-10-06T23:59:59.999Z' })),
      ['a4'],
    );
    assert.deepEqual(await ids(qs({ from: '2026-10-07' })), ['a5']);
    assert.deepEqual(
      await ids(qs({ from: '2026-10-05T10:30:00+02:00', to: '2026-10-05T10:30:00+02:00' })),
      ['a3'],
      'offsets',
    );
  });
});

test('audit filters: combined with each other and with prefix and event', async () => {
  await withRoutes(async ({ ids }) => {
    assert.deepEqual(
      await ids(
        qs({
          prefix: 'request.',
          actor: 'human:*',
          q: 'req',
          from: '2026-10-01',
          to: '2026-10-06T23:59:59Z',
        }),
      ),
      ['a2'],
    );
    assert.deepEqual(await ids(qs({ event: 'token.minted', actor: '=hub' })), ['a1x']);
    assert.deepEqual(await ids(qs({ prefix: 'request.', actor: 'CASEY' })), ['a5', 'a2']);
    assert.deepEqual(await ids(qs({ prefix: 'request.', q: '100%', limit: '1' })), ['a5']);
    assert.deepEqual(
      await ids(qs({ actor: 'hub', from: '2026-10-07' })),
      [],
      'other slugs never leak in',
    );
  });
});

test('audit filters: before pages older events by id or by time', async () => {
  await withRoutes(async ({ ids, get }) => {
    assert.deepEqual(await ids(qs({ limit: '2' })), ['a5', 'a4']);
    assert.deepEqual(await ids(qs({ limit: '2', before: 'a4' })), ['a3', 'a2']);
    assert.deepEqual(
      await ids(qs({ limit: '2', before: 'a1y' })),
      ['a1x'],
      'same-millisecond events page by id',
    );
    assert.deepEqual(
      await ids(qs({ before: '2026-10-03T12:00:00Z' })),
      ['a1y', 'a1x'],
      'a time cursor is exclusive',
    );
    assert.deepEqual(await ids(qs({ before: 'a2', q: 'req' })), ['a1y'], 'composes with filters');
    const miss = await get(`/api/tenants/acme/audit?${qs({ before: 'b1' })}`);
    assert.equal(miss.status, 400, 'an id on another stream is refused');
    assert.match(miss.body.error, /before/);
  });
});

test('audit filters: limit keeps the hard cap of 1000', async () => {
  const { audit } = rig();
  assert.equal((await audit.list('acme', { limit: 50_000, actor: 'hub*' })).length, 2);
  assert.equal((await audit.list('acme', { limit: -3 })).length, 1, 'below 1 reads 1');
  const seen = [];
  const spy = new AuditStream({
    pool: {
      // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
      query: async (sql, args) => {
        seen.push(args);
        return { rows: [] };
      },
    },
    gcp: null,
    bucketTemplate: '',
  });
  await spy.list('acme', { limit: 50_000, q: 'x' });
  await spy.list('acme', { limit: 0 });
  assert.deepEqual(
    seen.map((a) => a[1]),
    [1000, 100],
  );
  assert.equal(
    auditListFilter(new URLSearchParams('limit=5000')).limit,
    5000,
    'the route passes it on; list() caps it',
  );
});

test('audit filters: invalid params are 400 with a reason', async () => {
  await withRoutes(async ({ get }) => {
    const bad = {
      actor: [
        '',
        'a'.repeat(121),
        '*',
        '=',
        '=*',
        '=hub*',
        ' ',
        'hub**',
        'hub*x',
        'hub%',
        "o'brien",
        'line\nbreak',
      ],
      q: ['x'.repeat(81), 'tab\there', 'nul\u0000'],
      from: [
        'yesterday',
        '2026-02-30',
        '2026-10-08T10:00:00',
        '2026-10-08T25:00:00Z',
        '1696752000',
      ],
      to: ['2026-13-01'],
      before: ['../x', '2026-10-08T10:00', 'x'.repeat(65)],
    };
    for (const [k, vals] of Object.entries(bad)) {
      for (const v of vals) {
        if (v === '') continue;
        const res = await get(`/api/tenants/acme/audit?${qs({ [k]: v })}`);
        assert.equal(res.status, 400, `${k}=${JSON.stringify(v)}`);
        assert.match(res.body.error, new RegExp(k), `${k}: the reason names the param`);
      }
    }
    const order = await get(
      `/api/tenants/acme/audit?${qs({ from: '2026-10-08', to: '2026-10-07T23:59:59Z' })}`,
    );
    assert.equal(order.status, 400);
    assert.match(order.body.error, /before from/);
    const span = await get(
      `/api/tenants/acme/audit?${qs({ from: '2025-01-01', to: '2026-01-02T00:00:01Z' })}`,
    );
    assert.equal(span.status, 400);
    assert.match(span.body.error, /366 days/);
    assert.equal(
      (await get(`/api/tenants/acme/audit?${qs({ from: '2025-01-01', to: '2026-01-02' })}`)).status,
      200,
      '366 days exactly is allowed',
    );
    assert.equal(
      (await get(`/api/tenants/acme/audit?${qs({ actor: '', q: '' })}`)).status,
      200,
      'empty values mean no filter',
    );
  });
});

test('audit filters: auth is unchanged (same scope, same HUMAN_ROUTES binding)', async () => {
  assert.equal(HUMAN_ROUTES['GET /api/tenants/:slug/audit'], 'tenant');
  await withRoutes(async ({ get, tokens }) => {
    const q = `?${qs({ actor: 'hub', q: 'tok' })}`;
    assert.equal(
      (await get(`/api/tenants/acme/audit${q}`, tokens.acme.token)).status,
      200,
      'own tenant',
    );
    assert.equal(
      (await get(`/api/tenants/acme/audit${q}`, tokens.other.token)).status,
      403,
      'another tenant',
    );
    assert.equal(
      (await get(`/api/tenants/acme/audit${q}`, tokens.reliability.token)).status,
      200,
      'audit:read persona',
    );
    assert.equal(
      (await get(`/api/tenants/acme/audit${q}`, tokens.support.token)).status,
      403,
      'scope-less persona',
    );
    assert.equal(
      (await get(`/api/tenants/acme/audit?actor=${encodeURIComponent('bad%')}`, tokens.other.token))
        .status,
      403,
      'auth before validation',
    );
  });
});

function countEventsPool(rows) {
  const queries = [];
  return {
    queries,
    async query(sql, args) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, args: [...args] });
      const m =
        /^SELECT count\(\*\)::int AS n FROM \( SELECT id FROM audit_events WHERE (.+?) ORDER BY ts DESC LIMIT \$(\d+) \) recent$/.exec(
          normalized,
        );
      assert.ok(m, `unexpected countEvents SQL: ${normalized}`);
      const where = m[1];
      const cap = Number(args[Number(m[2]) - 1]);
      let filtered = [...rows];
      for (const clause of where.split(' AND ')) {
        const c = clause.trim();
        const ev = /^event = \$(\d+)$/.exec(c);
        const sl = /^slug = \$(\d+)$/.exec(c);
        const kd = /^data->>'kind' = ANY\(\$(\d+)::text\[\]\)$/.exec(c);
        const ge = /^ts >= \$(\d+)$/.exec(c);
        const le = /^ts <= \$(\d+)$/.exec(c);
        if (ev) {
          filtered = filtered.filter((r) => r.event === args[Number(ev[1]) - 1]);
        } else if (sl) {
          filtered = filtered.filter((r) => r.slug === args[Number(sl[1]) - 1]);
        } else if (c === `data->>'core' = 'true'`) {
          filtered = filtered.filter((r) => r.data?.core === true);
        } else if (c === `data->>'unverified' = 'true'`) {
          filtered = filtered.filter((r) => r.data?.unverified === true);
        } else if (kd) {
          const kinds = args[Number(kd[1]) - 1];
          filtered = filtered.filter((r) => kinds.includes(r.data?.kind));
        } else if (ge) {
          const from = args[Number(ge[1]) - 1];
          assert.ok(from instanceof Date, 'from bind parameter must be Date');
          filtered = filtered.filter((r) => new Date(r.ts).getTime() >= from.getTime());
        } else if (le) {
          const to = args[Number(le[1]) - 1];
          assert.ok(to instanceof Date, 'to bind parameter must be Date');
          filtered = filtered.filter((r) => new Date(r.ts).getTime() <= to.getTime());
        } else {
          assert.fail(`unhandled WHERE clause in countEvents: ${c}`);
        }
      }
      filtered.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
      return { rows: [{ n: Math.min(filtered.length, cap) }] };
    },
  };
}

test('countEvents: without from/to keeps SQL and results identical; with from/to filters ts inclusively', async () => {
  const rows = [
    {
      id: 'e1',
      slug: 'hub',
      ts: T('2026-10-01T00:00:00Z'),
      event: 'runner.evidence-recorded',
      data: {},
    },
    {
      id: 'e2',
      slug: 'hub',
      ts: T('2026-10-05T12:00:00Z'),
      event: 'runner.evidence-recorded',
      data: {},
    },
    {
      id: 'e3',
      slug: 'hub',
      ts: T('2026-10-10T23:59:59Z'),
      event: 'runner.evidence-recorded',
      data: {},
    },
    {
      id: 'e4',
      slug: 'acme',
      ts: T('2026-10-05T12:00:00Z'),
      event: 'runner.evidence-recorded',
      data: {},
    },
    {
      id: 'e5',
      slug: 'hub',
      ts: T('2026-10-06T00:00:00Z'),
      event: 'review.merge-skipped',
      data: { unverified: true, kind: 'failed' },
    },
    {
      id: 'e6',
      slug: 'hub',
      ts: T('2026-10-12T00:00:00Z'),
      event: 'review.merge-skipped',
      data: { unverified: true, kind: 'review' },
    },
  ];
  const pool = countEventsPool(rows);
  const audit = new AuditStream({ pool, objects: null, bucketTemplate: '' });

  // Neither from nor to: SQL has no ts predicates and args are identical to before.
  assert.equal(await audit.countEvents({ event: 'runner.evidence-recorded' }), 4);
  assert.equal(
    pool.queries.at(-1).sql,
    'SELECT count(*)::int AS n FROM ( SELECT id FROM audit_events WHERE event = $1 ORDER BY ts DESC LIMIT $2 ) recent',
  );
  assert.deepEqual(pool.queries.at(-1).args, ['runner.evidence-recorded', 200]);

  // from only (inclusive boundary)
  assert.equal(
    await audit.countEvents({
      event: 'runner.evidence-recorded',
      slug: 'hub',
      from: '2026-10-05T12:00:00Z',
    }),
    2,
  );
  assert.match(pool.queries.at(-1).sql, /WHERE event = \$1 AND slug = \$2 AND ts >= \$3 ORDER BY/);

  // to only (inclusive boundary, Date object)
  assert.equal(
    await audit.countEvents({
      event: 'runner.evidence-recorded',
      slug: 'hub',
      to: new Date('2026-10-05T12:00:00Z'),
    }),
    2,
  );
  assert.match(pool.queries.at(-1).sql, /WHERE event = \$1 AND slug = \$2 AND ts <= \$3 ORDER BY/);

  // Both from and to (inclusive)
  assert.equal(
    await audit.countEvents({
      event: 'runner.evidence-recorded',
      slug: 'hub',
      from: '2026-10-02T00:00:00Z',
      to: '2026-10-09T00:00:00Z',
    }),
    1,
  );
  assert.match(
    pool.queries.at(-1).sql,
    /WHERE event = \$1 AND slug = \$2 AND ts >= \$3 AND ts <= \$4 ORDER BY/,
  );

  // Combined with unverified + kinds + limit
  assert.equal(
    await audit.countEvents({
      event: 'review.merge-skipped',
      slug: 'hub',
      unverified: true,
      kinds: ['failed', 'review'],
      from: '2026-10-01T00:00:00Z',
      to: '2026-10-10T00:00:00Z',
    }),
    1,
  );

  // Invalid timestamp throws RangeError rather than silently dropping the filter.
  await assert.rejects(
    audit.countEvents({ event: 'runner.evidence-recorded', from: 'not-a-date' }),
    RangeError,
  );
  await assert.rejects(
    audit.countEvents({ event: 'runner.evidence-recorded', to: 'not-a-date' }),
    RangeError,
  );
});
