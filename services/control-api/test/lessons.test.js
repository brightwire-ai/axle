// Lessons (fleet self-improvement PRD F1, F2, F3c, F8, F9): validation, server-side redaction forcing
// tenant scope, recurrence by dedupe key, the per-persona daily cap (mirrors exempt), decisions and
// their transitions, expiry of once-seen lessons, the scoreboard and its digest line, the support
// request mirror, and the route scopes.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { renderDigest } from '../src/digest.js';
import {
  DAILY_CAP_PER_PERSONA,
  EXPIRE_AFTER_DAYS,
  fingerprint,
  Lessons,
  redactLesson,
  renderLessonsLine,
  validateLessonInput,
} from '../src/lessons.js';
import { Requests } from '../src/requests.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, FakeDirectives, FakeGitHub, FakeReqPool } from './fakes.js';

/** Table-backed fake understanding only the SQL shapes lessons.js issues. `now` is controllable. */
class FakeLessonPool {
  constructor() {
    this.rows = [];
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const pick = (r) => ({ ...r });
    if (s.startsWith('INSERT INTO lessons')) {
      const [
        id,
        slug,
        source,
        persona,
        symptom,
        target,
        proposedChange,
        evidence,
        scope,
        dedupeKey,
        spokesSeen,
        labels,
        redacted,
        nowIso,
      ] = args;
      this.rows.push({
        id,
        slug,
        source,
        persona,
        symptom,
        target,
        proposedChange,
        evidence: JSON.parse(evidence),
        scope,
        dedupeKey,
        status: 'new',
        recurrence: 1,
        spokesSeen: JSON.parse(spokesSeen),
        labels: JSON.parse(labels),
        redacted,
        proposalPr: null,
        decidedBy: null,
        decisionReason: null,
        createdAt: new Date(nowIso),
        lastSeenAt: new Date(nowIso),
        updatedAt: new Date(nowIso),
      });
      return { rows: [], rowCount: 1 };
    }
    if (
      s.startsWith(
        'SELECT count(*)::int AS n FROM lessons WHERE slug = $1 AND persona = $2 AND created_at >= $3',
      )
    ) {
      return {
        rows: [
          {
            n: this.rows.filter(
              (r) =>
                r.slug === args[0] && r.persona === args[1] && r.createdAt >= new Date(args[2]),
            ).length,
          },
        ],
      };
    }
    if (
      s.includes(
        "FROM lessons WHERE dedupe_key = $1 AND status IN ('new', 'clustered', 'proposed')",
      )
    ) {
      const out = this.rows
        .filter(
          (r) => r.dedupeKey === args[0] && ['new', 'clustered', 'proposed'].includes(r.status),
        )
        .sort((a, b) => b.createdAt - a.createdAt);
      return { rows: out.slice(0, 1).map(pick) };
    }
    if (s.includes('FROM lessons WHERE id = $1'))
      return { rows: this.rows.filter((r) => r.id === args[0]).map(pick) };
    if (s.includes('FROM lessons WHERE updated_at >= $1'))
      return { rows: this.rows.filter((r) => r.updatedAt >= new Date(args[0])).map(pick) };
    if (s.includes('FROM lessons') && s.includes('ORDER BY last_seen_at DESC LIMIT')) {
      let out = this.rows;
      const m = /WHERE (.*) ORDER BY/.exec(s);
      if (m) {
        for (const cond of m[1].split(' AND ')) {
          const [col, ref] = cond.split(' = ');
          const key = { dedupe_key: 'dedupeKey' }[col] || col;
          out = out.filter((r) => r[key] === args[Number(ref.slice(1)) - 1]);
        }
      }
      return {
        rows: [...out]
          .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
          .slice(0, args[args.length - 1])
          .map(pick),
      };
    }
    if (s.startsWith('UPDATE lessons SET recurrence = recurrence + 1')) {
      const r = this.rows.find((x) => x.id === args[0]);
      Object.assign(r, {
        recurrence: r.recurrence + 1,
        spokesSeen: JSON.parse(args[1]),
        evidence: JSON.parse(args[2]),
        status: args[3],
        lastSeenAt: new Date(args[4]),
        updatedAt: new Date(args[4]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE lessons SET status = $2, proposal_pr = $3')) {
      const r = this.rows.find((x) => x.id === args[0]);
      Object.assign(r, {
        status: args[1],
        proposalPr: args[2],
        decidedBy: args[3],
        decisionReason: args[4],
        labels: JSON.parse(args[5]),
        updatedAt: new Date(args[6]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE lessons SET labels = $2')) {
      const r = this.rows.find((x) => x.id === args[0]);
      Object.assign(r, { labels: JSON.parse(args[1]), updatedAt: new Date(args[2]) });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE lessons SET status = 'expired'")) {
      const due = this.rows.filter(
        (r) =>
          ['new', 'clustered'].includes(r.status) &&
          r.recurrence === 1 &&
          r.lastSeenAt < new Date(args[0]),
      );
      for (const r of due) Object.assign(r, { status: 'expired', updatedAt: new Date(args[1]) });
      return {
        rows: due.map((r) => ({ id: r.id, slug: r.slug, dedupeKey: r.dedupeKey })),
        rowCount: due.length,
      };
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('FakeLessonPool: unhandled ' + s.slice(0, 90));
  }
}

const T0 = Date.parse('2026-10-08T12:00:00Z');
const tenant = { kind: 'tenant', slug: 'canary' };
const other = { kind: 'tenant', slug: 'brightwire' };
const hub = { kind: 'hub', slug: null };
const support = {
  kind: 'hub-agent',
  persona: 'sonya-support',
  scopes: ['requests:triage', 'requests:read'],
};
const hubAdmin = {
  kind: 'human',
  binding: 'hub',
  role: 'hub-admin',
  email: 'casey@example.test',
  subject: 'casey',
  scopes: ['requests:read'],
};

function build() {
  const audit = new FakeAudit();
  const pool = new FakeLessonPool();
  let now = T0;
  const lessons = new Lessons({ pool, audit, now: () => now });
  return {
    audit,
    pool,
    lessons,
    tick: (ms) => {
      now += ms;
    },
  };
}
const input = (over = {}) =>
  validateLessonInput({
    source: 'skill_bug',
    symptom: 'The skill tells the agent to call the list tool with the wrong argument name',
    target: 'spoke-base/skills/x/SKILL.md',
    scope: 'fleet',
    ...over,
  });

test('validation: source enum, symptom bounds, target shape, evidence shapes, labels', () => {
  assert.throws(
    () => validateLessonInput({ source: 'vibes', symptom: 'long enough symptom here' }),
    /source must be one of/,
  );
  assert.throws(
    () => validateLessonInput({ source: 'sweep', symptom: 'short' }),
    /symptom is required/,
  );
  assert.throws(
    () =>
      validateLessonInput({
        source: 'sweep',
        symptom: 'long enough symptom here',
        target: 'has a space',
      }),
    /target must be/,
  );
  assert.throws(
    () =>
      validateLessonInput({ source: 'sweep', symptom: 'long enough symptom here', evidence: [42] }),
    /each evidence item/,
  );
  assert.throws(
    () =>
      validateLessonInput({
        source: 'sweep',
        symptom: 'long enough symptom here',
        labels: ['Bad Label'],
      }),
    /labels must be/,
  );
  const ok = validateLessonInput({
    source: 'sweep',
    symptom: '  spaced   out  symptom text  ',
    evidence: ['card:1', { kind: 'request', ref: 'r1' }],
    labels: ['promote', 'promote'],
  });
  assert.equal(ok.symptom, 'spaced out symptom text');
  assert.equal(ok.scope, 'tenant');
  assert.deepEqual(ok.evidence, [
    { kind: 'ref', ref: 'card:1' },
    { kind: 'request', ref: 'r1' },
  ]);
  assert.deepEqual(ok.labels, ['promote']);
});

test('redaction replaces e-mail addresses, query strings, long ids and secrets; fingerprint ignores order and stopwords', () => {
  const r = redactLesson(
    'Garrett (garrett@example.test) could not open https://docs.example.test/d/abc?usp=sharing in folder 0AJ1tMZJ1kQGDUk9PVA with key ' +
      ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('_'),
  );
  assert.equal(
    r.text,
    'Garrett ([email]) could not open https://docs.example.test/d/abc in folder [id] with key [redacted:github-token]',
  );
  assert.equal(r.hits, 4);
  assert.equal(redactLesson('a plain symptom about a skill').hits, 0);
  assert.equal(
    fingerprint('The runner opened a ready PR instead of a draft'),
    fingerprint('instead of a draft, the runner opened a ready PR!'),
  );
  assert.notEqual(fingerprint('runner opened ready PR'), fingerprint('reviewer approved stale PR'));
});

test('file: a second occurrence of the same key touches the row (recurrence, spokes, evidence) and the audit says so', async () => {
  const { lessons, audit, tick } = build();
  const a = await lessons.file('canary', input({ evidence: ['request:1'] }), tenant);
  assert.equal(a.status, 'new');
  assert.equal(a.scope, 'fleet');
  assert.equal(a.redacted, false);
  assert.equal(a.dedupeKey, `skill_bug:spoke-base/skills/x/SKILL.md:${fingerprint(a.symptom)}`);
  tick(3600 * 1000);
  const b = await lessons.file('brightwire', input({ evidence: ['request:2'] }), other);
  assert.equal(b.id, a.id);
  assert.equal(b.recurrence, 2);
  assert.equal(b.status, 'clustered');
  assert.deepEqual(b.spokesSeen, ['canary', 'brightwire']);
  assert.deepEqual(
    b.evidence.map((e) => e.ref),
    ['request:1', 'request:2'],
  );
  assert.ok(Date.parse(b.lastSeenAt) > Date.parse(b.createdAt));
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['lesson.filed', 'lesson.touched'],
  );
  assert.equal(audit.events[1].data.recurrence, 2);
  // An explicit key from a deterministic source wins over the fingerprint.
  const c = await lessons.file(
    'canary',
    input({
      source: 'sweep',
      dedupeKey: 'sweep:STALLED:project',
      symptom: 'Card stalled for three days on a workflow board',
    }),
    hub,
  );
  assert.equal(c.dedupeKey, 'sweep:STALLED:project');
  assert.equal(c.persona, 'hub');
});

test('file: redaction forces scope tenant and marks the row', async () => {
  const { lessons } = build();
  const l = await lessons.file(
    'canary',
    input({ symptom: 'Memo link 404s for teammate alice@example.test after upload' }),
    tenant,
  );
  assert.equal(l.scope, 'tenant');
  assert.equal(l.redacted, true);
  assert.match(l.symptom, /\[email\]/);
  assert.doesNotMatch(l.symptom, /alice@/);
});

test('file: a tenant persona hits the daily cap; distinct keys only; mirrors and hub personas are exempt', async () => {
  const { lessons, tick } = build();
  for (let i = 0; i < DAILY_CAP_PER_PERSONA; i += 1)
    await lessons.file(
      'canary',
      input({
        symptom: [
          'The upload tool rejected a docx that the person had just saved',
          'The calendar invite went to the wrong attendee list after a rename',
          'The board card was archived while its checklist still had open items',
        ][i],
      }),
      tenant,
    );
  await assert.rejects(
    lessons.file(
      'canary',
      input({ symptom: 'One more distinct symptom past the cap for today' }),
      tenant,
    ),
    /lesson cap reached/,
  );
  await lessons.file(
    'canary',
    input({ symptom: 'Mirrored from a support request so exempt from cap' }),
    tenant,
    { mirror: true },
  );
  await lessons.file(
    'canary',
    input({ symptom: 'Filed by a hub persona so exempt from the tenant cap' }),
    support,
  );
  tick(24 * 3600 * 1000);
  await lessons.file(
    'canary',
    input({ symptom: 'Tomorrow the same persona may file again, cap reset' }),
    tenant,
  );
  assert.equal((await lessons.list({ slug: 'canary' })).items.length, DAILY_CAP_PER_PERSONA + 3);
});

test('decide: transitions, proposalPr shape, labels, 409 on unreachable states; label() alone', async () => {
  const { lessons, audit } = build();
  const l = await lessons.file('canary', input(), tenant);
  await assert.rejects(lessons.decide(l.id, { status: 'merged' }, support), /not reachable/);
  await assert.rejects(
    lessons.decide(l.id, { status: 'proposed' }, support),
    /proposalPr as owner\/repo#N/,
  );
  await assert.rejects(lessons.decide(l.id, { status: 'done' }, support), /status must be one of/);
  const p = await lessons.decide(
    l.id,
    { status: 'proposed', proposalPr: 'org/agent-packs#208', labels: ['promote'] },
    support,
  );
  assert.equal(p.status, 'proposed');
  assert.equal(p.proposalPr, 'org/agent-packs#208');
  assert.deepEqual(p.labels, ['promote']);
  // Touching a proposed lesson keeps it proposed.
  const t = await lessons.file('brightwire', input(), other);
  assert.equal(t.id, l.id);
  assert.equal(t.status, 'proposed');
  const m = await lessons.decide(
    l.id,
    { status: 'merged', reason: 'pin live on the canary' },
    hubAdmin,
  );
  assert.equal(m.status, 'merged');
  assert.match(m.decidedBy, /^human:casey@example\.test/);
  await assert.rejects(lessons.decide(l.id, { status: 'rejected' }, support), /not reachable/);
  const r = await lessons.decide(l.id, { status: 'retired', reason: 'skill removed' }, hubAdmin);
  assert.equal(r.status, 'retired');
  const l2 = await lessons.file(
    'canary',
    input({ symptom: 'Another distinct symptom that will be rejected' }),
    tenant,
  );
  const lab = await lessons.label(l2.id, ['promote'], hubAdmin);
  assert.deepEqual(lab.labels, ['promote']);
  const rej = await lessons.decide(
    l2.id,
    { status: 'rejected', reason: 'not confirmed by the file' },
    support,
  );
  assert.equal(rej.status, 'rejected');
  assert.deepEqual(
    audit.events
      .filter((e) => e.event === 'lesson.decided')
      .map((e) => `${e.data.from}>${e.data.to}`),
    ['new>proposed', 'proposed>merged', 'merged>retired', 'new>rejected'],
  );
  assert.equal(await lessons.get('nope'), null);
  await assert.rejects(lessons.decide('nope', { status: 'rejected' }, support), /unknown lesson/);
});

test('expire: once-seen lessons untouched for the window expire; touched or proposed ones stay', async () => {
  const { lessons, audit, tick } = build();
  const old = await lessons.file(
    'canary',
    input({ symptom: 'An old once-seen symptom nobody touched again' }),
    tenant,
  );
  const twice = await lessons.file(
    'canary',
    input({ symptom: 'A symptom seen twice so it is clustered' }),
    tenant,
  );
  await lessons.file(
    'brightwire',
    input({ symptom: 'A symptom seen twice so it is clustered' }),
    other,
  );
  const prop = await lessons.file(
    'canary',
    input({ symptom: 'A proposed symptom with a PR already open' }),
    tenant,
  );
  await lessons.decide(prop.id, { status: 'proposed', proposalPr: 'org/packs#1' }, support);
  tick((EXPIRE_AFTER_DAYS + 1) * 86400 * 1000);
  const fresh = await lessons.file(
    'canary',
    input({ symptom: 'A fresh symptom filed today after the window' }),
    tenant,
  );
  assert.deepEqual(await lessons.expire(), { expired: 1 });
  assert.equal((await lessons.get(old.id)).status, 'expired');
  assert.equal((await lessons.get(twice.id)).status, 'clustered');
  assert.equal((await lessons.get(prop.id)).status, 'proposed');
  assert.equal((await lessons.get(fresh.id)).status, 'new');
  assert.equal(audit.events.filter((e) => e.event === 'lesson.expired').length, 1);
  assert.deepEqual(await lessons.expire(), { expired: 0 });
});

test('stats: filed by source and tenant, recurrences, open, decisions, median days, repeat rate; digest line', async () => {
  const { lessons, tick } = build();
  const day = 86400 * 1000;
  const a = await lessons.file(
    'canary',
    input({ symptom: 'Symptom A filed on day zero and merged later' }),
    tenant,
  );
  await lessons.decide(a.id, { status: 'proposed', proposalPr: 'org/packs#1' }, support);
  tick(2 * day);
  await lessons.decide(a.id, { status: 'merged' }, hubAdmin);
  tick(1 * day);
  // The same key again after the merge: a repeat.
  await lessons.file(
    'canary',
    input({ symptom: 'Symptom A filed on day zero and merged later' }),
    tenant,
  );
  const b = await lessons.file(
    'brightwire',
    input({
      source: 'sweep',
      dedupeKey: 'sweep:STALLED:project',
      symptom: 'Symptom B from the sweep on another tenant',
    }),
    hub,
  );
  await lessons.file(
    'canary',
    input({
      source: 'sweep',
      dedupeKey: 'sweep:STALLED:project',
      symptom: 'Symptom B from the sweep on another tenant',
    }),
    hub,
  );
  const c = await lessons.file(
    'brightwire',
    input({ symptom: 'Symptom C rejected as not confirmed' }),
    other,
  );
  await lessons.decide(c.id, { status: 'rejected', reason: 'no' }, support);
  const s = await lessons.stats({ days: 7 });
  assert.equal(s.filed.total, 4);
  assert.deepEqual(s.filed.bySource, { skill_bug: 3, sweep: 1 });
  assert.deepEqual(s.filed.bySlug, { canary: 2, brightwire: 2 });
  assert.equal(s.filed.recurrences, 1);
  assert.deepEqual(s.open, { new: 1, clustered: 1, proposed: 0 });
  assert.deepEqual(s.decided, { merged: 1, rejected: 1, retired: 0, expired: 0 });
  assert.equal(s.medianDaysToMerge, 2);
  assert.deepEqual(s.repeat, { merged: 1, repeated: 1, rate: 1 });
  assert.equal(s.humanApprovalsPerMerge, null);
  assert.ok(b.id);
  const line = renderLessonsLine(s);
  assert.equal(
    line,
    'Lessons 7d: filed 4 (skill_bug 3, sweep 1), recurrences 1; open 2 (proposed 0); merged 1, rejected 1, retired 0, expired 0; repeat 1/1',
  );
  assert.equal(renderLessonsLine(null), 'Lessons: not configured');
  // The digest prints the line only when lessons are wired.
  const base = {
    since: '2026-10-07T12:00:00.000Z',
    until: '2026-10-08T12:00:00.000Z',
    repos: ['o/axle'],
    pullRequests: [],
    practiceChanges: [],
    events: { byResource: {} },
    truncated: false,
  };
  assert.match(renderDigest({ ...base, lessons: s }), /\nLessons 7d: filed 4/);
  assert.doesNotMatch(renderDigest({ ...base, lessons: null }), /Lessons/);
});

test('support requests with a mirrored category file a lesson; others do not; a lesson failure never blocks the request', async () => {
  const audit = new FakeAudit();
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit,
    github: new FakeGitHub({}),
    fleet: { repo: 'org/fleet', base: 'main' },
    directives: new FakeDirectives(),
  });
  const lessons = new Lessons({ pool: new FakeLessonPool(), audit, now: () => T0 });
  requests.lessons = lessons;
  const r = await requests.create(
    'canary',
    {
      kind: 'support',
      summary: 'fireflies skill names the wrong argument for the list call',
      payload: {
        category: 'skill-bug',
        target: 'departments/sales/skills/fireflies-meeting-analysis/SKILL.md',
        request: 'rename the argument in the example',
      },
    },
    tenant,
  );
  const { items } = await lessons.list({ slug: 'canary' });
  assert.equal(items.length, 1);
  assert.equal(items[0].source, 'skill_bug');
  assert.equal(items[0].scope, 'fleet');
  assert.equal(items[0].target, 'departments/sales/skills/fireflies-meeting-analysis/SKILL.md');
  assert.equal(items[0].proposedChange, 'rename the argument in the example');
  assert.deepEqual(items[0].evidence, [{ kind: 'request', ref: r.id }]);
  await requests.create(
    'canary',
    {
      kind: 'support',
      summary: 'persona cannot reach the boards server since the restart',
      payload: { category: 'health' },
    },
    tenant,
  );
  await requests.create(
    'canary',
    {
      kind: 'support',
      summary: 'the agent keeps answering in the wrong language for this team',
      payload: { category: 'agent-feedback' },
    },
    tenant,
  );
  const all = await lessons.list({ slug: 'canary' });
  assert.deepEqual(all.items.map((l) => l.source).sort(), ['agent_feedback', 'skill_bug']);
  assert.equal(all.items.find((l) => l.source === 'agent_feedback').scope, 'tenant');
  // Mirror failure is logged, not raised.
  requests.lessons = {
    file: async () => {
      throw new Error('db down');
    },
  };
  const ok = await requests.create(
    'canary',
    {
      kind: 'support',
      summary: 'another skill bug while the lessons table is unavailable',
      payload: { category: 'skill-bug' },
    },
    tenant,
  );
  assert.equal(ok.status, 'open');
  assert.equal(audit.events.filter((e) => e.event === 'request.created').length, 4);
});

test('routes: tenant files for its own slug only; reads need requests:read; decide needs triage/approve or a hub-admin; stats accepts digest:read', async () => {
  const audit = new FakeAudit();
  const lessons = new Lessons({ pool: new FakeLessonPool(), audit, now: () => T0 });
  const HUB = 'H'.repeat(48);
  const minted = mintTenantToken('canary');
  const tenantTok = minted.token;
  const tokens = {
    support: mintHubAgentToken('sonya-support'),
    reviewer: mintHubAgentToken('reviewer'),
    engineering: mintHubAgentToken('engineering'),
  };
  const rows = {
    [minted.hash]: { id: 't', slug: 'canary' },
    [tokens.support.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'sonya-support',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [tokens.reviewer.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reviewer',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
    [tokens.engineering.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'engineering',
      role: 'deployment',
      scopes: scopesForRole('deployment'),
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => {
      if (!['canary', 'brightwire'].includes(slug)) throw new Error('unknown tenant');
    },
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        lessons,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
  });
  const body = JSON.stringify({
    source: 'skill_bug',
    symptom: 'The skill names the wrong argument for the list call',
    target: 'x/SKILL.md',
    scope: 'fleet',
  });
  try {
    let res = await fetch(`${base}/api/tenants/canary/lessons`, {
      method: 'POST',
      body,
      ...as(tenantTok),
    });
    assert.equal(res.status, 201);
    const filed = await res.json();
    assert.equal(filed.status, 'new');
    assert.equal(
      (
        await fetch(`${base}/api/tenants/example/lessons`, {
          method: 'POST',
          body,
          ...as(tenantTok),
        })
      ).status,
      403,
      'other slug',
    );
    assert.equal(
      (
        await fetch(`${base}/api/tenants/canary/lessons`, {
          method: 'POST',
          body: '{"source":"sweep"}',
          ...as(HUB),
        })
      ).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/api/tenants/canary/lessons`, as(tenantTok))).status,
      200,
      'tenant reads its own',
    );
    assert.equal(
      (await fetch(`${base}/api/lessons`, as(tenantTok))).status,
      403,
      'tenant cannot read all',
    );
    res = await fetch(`${base}/api/lessons?status=new`, as(tokens.support.token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).items.length, 1);
    assert.equal((await fetch(`${base}/api/lessons/${filed.id}`, as(tenantTok))).status, 200);
    assert.equal((await fetch(`${base}/api/lessons/nope`, as(HUB))).status, 404);
    assert.equal(
      (await fetch(`${base}/api/lessons/stats`, as(tokens.reviewer.token))).status,
      200,
      'digest:read reads stats',
    );
    assert.equal((await fetch(`${base}/api/lessons/stats?days=7`, as(tenantTok))).status, 403);
    res = await fetch(`${base}/api/lessons/${filed.id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ status: 'proposed', proposalPr: 'org/packs#1' }),
      ...as(tokens.engineering.token),
    });
    assert.equal(res.status, 200, 'requests:create may propose');
    assert.equal(
      (
        await fetch(`${base}/api/lessons/${filed.id}/decide`, {
          method: 'POST',
          body: JSON.stringify({ status: 'merged' }),
          ...as(tokens.engineering.token),
        })
      ).status,
      403,
      'but not merge',
    );
    assert.equal(
      (
        await fetch(`${base}/api/lessons/${filed.id}/decide`, {
          method: 'POST',
          body: JSON.stringify({ status: 'merged' }),
          ...as(tenantTok),
        })
      ).status,
      403,
    );
    res = await fetch(`${base}/api/lessons/${filed.id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ status: 'merged', reason: 'live' }),
      ...as(tokens.support.token),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'merged');
  } finally {
    server.close();
  }
});
