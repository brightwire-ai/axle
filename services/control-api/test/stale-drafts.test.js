// Stale-draft PR sweeper (PRC2): the rule table (warn at 7 days, close at 14, keep-open / human-gate /
// hold labels exempt, the sweeper's own comment is not activity), the warn/close writes (comment +
// `stale` label, close while the branch is kept), the linked card's ## REPORT comment (PR body card
// URL or card branch), the no-op/error shapes, and the digest's per-run warned/closed summary line.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Digest, renderDigest, renderStaleDraftsLines } from '../src/digest.js';
import {
  draftLastActivityAt,
  evaluateDraft,
  isExempt,
  linkedCard,
  renderStaleCardReport,
  renderStaleCloseComment,
  renderStaleWarnComment,
  StaleDraftSweeper,
} from '../src/stale-drafts.js';
import { MemPool } from './fakes.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-10-23T09:00:00Z');
const iso = (t) => new Date(t).toISOString();

const HEAD_SHA = 'a'.repeat(40);

function pr(over = {}) {
  const repo = over.repo || 'org/axle';
  return {
    number: 1,
    repo,
    title: 'stale draft',
    body: '',
    author: 'axle-runner[bot]',
    state: 'open',
    draft: true,
    draftKnown: true,
    merged: false,
    labels: [],
    labelsKnown: true,
    headRef: 'card/9000000000000001068-stale-draft-pr-sweeper',
    headRepo: repo,
    headSha: HEAD_SHA,
    baseRef: 'main',
    baseRepo: repo,
    createdAt: iso(T0 - 20 * DAY),
    url: `https://github.com/${repo}/pull/1`,
    ...over,
  };
}

/** GitHub stand-in: PR pages per repo, comments/reviews/commits per PR, and the write calls recorded. */
class FakeGitHub {
  constructor({ now = () => T0 } = {}) {
    this.now = now;
    this.prs = [];
    this.comments = {}; // `${repo}#${n}`: [{ body, author, createdAt }]
    this.reviewComments = {}; // `${repo}#${n}`: [{ body, author, createdAt }]
    this.reviews = {}; // `${repo}#${n}`: [{ state, body, submittedAt }]
    this.commits = {}; // `${repo}#${n}`: [{ sha, date }]
    this.deletedBranches = [];
    this.calls = [];
    this.failListWith = null;
    this.permissions = { pull_requests: 'write', issues: 'write' };
  }
  add(repo, p) {
    const full = { ...p, repo };
    this.prs.push(full);
    const key = `${repo}#${full.number}`;
    if (!this.commits[key] && full.headSha) {
      this.commits[key] = [{ sha: full.headSha, date: full.createdAt }];
    }
    return this;
  }
  async installationPermissions() {
    return { ...this.permissions };
  }
  async listPullRequests(repo, { perPage = 100, page = 1 } = {}) {
    if (this.failListWith) throw this.failListWith;
    const all = this.prs
      .filter((p) => p.repo === repo && p.state === 'open')
      .map((p) => ({ ...p, labels: [...(p.labels || [])] }));
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage);
  }
  async pullRequest(repo, n) {
    const p = this.prs.find((x) => x.repo === repo && x.number === n);
    if (!p) throw Object.assign(new Error('not found'), { status: 404 });
    return { ...p, labels: [...(p.labels || [])] };
  }
  async listIssueComments(repo, n, { perPage = 100, page = 1 } = {}) {
    const all = this.comments[`${repo}#${n}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((c) => ({ ...c }));
  }
  async listReviewComments(repo, n, { perPage = 100, page = 1 } = {}) {
    const all = this.reviewComments[`${repo}#${n}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((c) => ({ ...c }));
  }
  async listPullRequestReviews(repo, n, { perPage = 100, page = 1 } = {}) {
    const all = this.reviews[`${repo}#${n}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((r) => ({ ...r }));
  }
  async listPullRequestCommits(repo, n, { perPage = 100, page = 1 } = {}) {
    const all = this.commits[`${repo}#${n}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((c) => ({ ...c }));
  }
  async getCommit(repo, sha) {
    for (const list of Object.values(this.commits)) {
      const hit = list.find((c) => c.sha === sha);
      if (hit) return { ...hit };
    }
    throw Object.assign(new Error(`commit ${sha} not found in ${repo}`), { status: 404 });
  }
  async createIssueComment(repo, n, body) {
    this.calls.push(['comment', repo, n, body]);
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.comments[`${repo}#${n}`] ||= []).push({
      body,
      author: 'your-org-agent[bot]',
      createdAt: iso(this.now()),
    });
    return { id: 1, url: `https://github.com/${repo}/pull/${n}#comment` };
  }
  async addIssueLabels(repo, n, labels) {
    this.calls.push(['label', repo, n, [...labels]]);
    const p = this.prs.find((x) => x.repo === repo && x.number === n);
    p.labels = [...new Set([...(p.labels || []), ...labels])];
    return p.labels;
  }
  async updatePullRequest(repo, n, patch) {
    this.calls.push(['update', repo, n, { ...patch }]);
    const p = this.prs.find((x) => x.repo === repo && x.number === n);
    Object.assign(p, patch);
    return { ...p };
  }
  async removeIssueLabel(repo, n, name) {
    this.calls.push(['unlabel', repo, n, name]);
    const p = this.prs.find((x) => x.repo === repo && x.number === n);
    p.labels = (p.labels || []).filter((l) => l !== name);
  }
  async deleteBranch(repo, branch) {
    this.calls.push(['delete-branch', repo, branch]);
    this.deletedBranches.push(`${repo}:${branch}`);
    return { deleted: true };
  }
}

/** The governed-gateway card client stand-in: records planka_create_comment calls. */
class FakeCards {
  constructor() {
    this.posts = [];
    this.failWith = null;
  }
  async call(slug, tool, args) {
    if (this.failWith) throw this.failWith;
    if (tool !== 'planka_create_comment') throw new Error(`unexpected tool ${tool}`);
    this.posts.push({ slug, ...args });
    return { ok: true };
  }
}

/** Audit stand-in that mirrors AuditStream into the pool's audit_events (what the digest reads). */
class PoolAudit {
  constructor(pool) {
    this.pool = pool;
    this.events = [];
  }
  async append(e) {
    const rec = {
      id: randomUUID(),
      ts: new Date(),
      slug: '',
      actor: '',
      subject: '',
      data: {},
      ...e,
    };
    this.events.push(rec);
    await this.pool.query(
      `INSERT INTO audit_events (id, slug, ts, event, actor, subject, data) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [rec.id, rec.slug, rec.ts, rec.event, rec.actor, rec.subject, JSON.stringify(rec.data)],
    );
    return rec;
  }
}

test('evaluateDraft: warn at 7 days of no commits and no comments, close at 14 even without a prior warn', () => {
  const quiet = { comments: [], commits: [] };
  assert.equal(
    evaluateDraft(pr({ createdAt: iso(T0 - 6 * DAY) }), { ...quiet, now: T0 }).action,
    null,
    'under the warn threshold: quiet',
  );
  const warn = evaluateDraft(pr({ createdAt: iso(T0 - 8 * DAY) }), { ...quiet, now: T0 });
  assert.equal(warn.action, 'warn');
  assert.equal(
    Math.floor(warn.days),
    8,
    'inactivity counts from creation when there is nothing newer',
  );
  // Past closeDays on the first sweep: close. The warn is only the window before the threshold.
  const close = evaluateDraft(pr({ createdAt: iso(T0 - 14 * DAY) }), { ...quiet, now: T0 });
  assert.equal(close.action, 'close', 'idle at the close threshold closes');
  assert.ok(
    close.at.startsWith(iso(T0 - 14 * DAY).slice(0, 10)),
    'the last-activity stamp is creation',
  );
});

test('evaluateDraft: a commit or a comment resets the clock; the sweeper own comment does not', () => {
  const p = pr();
  const at = T0 - 3 * DAY;
  assert.equal(
    evaluateDraft(p, { now: T0, comments: [{ body: 'fyi', createdAt: iso(at) }], commits: [] })
      .action,
    null,
  );
  assert.equal(
    evaluateDraft(p, { now: T0, comments: [], commits: [{ date: iso(at) }] }).action,
    null,
  );
  // The warn comment the sweeper itself left is not activity: a draft already past closeDays
  // still closes, including when that comment is only a few days old.
  const own = (whenMs) => ({
    body: renderStaleWarnComment(p, { days: 8, at: iso(whenMs) }),
    createdAt: iso(whenMs),
  });
  const labelled = pr({ labels: ['stale'] });
  assert.equal(
    evaluateDraft(labelled, { now: T0, comments: [own(T0 - 8 * DAY)], commits: [] }).action,
    'close',
  );
  assert.equal(
    evaluateDraft(labelled, { now: T0, comments: [own(T0 - 3 * DAY)], commits: [] }).action,
    'close',
  );
  // Already labelled stale between warn and close: nothing new.
  assert.equal(
    evaluateDraft(pr({ labels: ['stale'], createdAt: iso(T0 - 10 * DAY) }), {
      now: T0,
      comments: [],
      commits: [],
    }).action,
    null,
  );
  // Activity brought the draft back under the warn threshold while the label lingers: take it off.
  assert.equal(
    evaluateDraft(pr({ labels: ['stale'] }), {
      now: T0,
      comments: [{ body: 'resumed', createdAt: iso(T0 - DAY) }],
      commits: [],
    }).action,
    'unstale',
  );
  assert.equal(
    evaluateDraft(pr({ labels: ['stale'] }), { now: T0 + 14 * DAY, comments: [], commits: [] })
      .action,
    'close',
    'the close still lands after the warn',
  );
});

test('evaluateDraft: exempt labels, non-drafts and closed PRs are never acted on', () => {
  assert.equal(isExempt(pr({ labels: ['Keep-Open'] })), true);
  assert.equal(isExempt(pr({ labels: ['human-review'] })), true);
  assert.equal(isExempt(pr({ labels: ['do-not-close'] })), true);
  assert.equal(isExempt(pr({ labels: ['needs-casey'] })), true);
  assert.equal(isExempt(pr({ labels: ['hold'] })), true);
  assert.equal(isExempt(pr({ labels: ['on-hold'] })), true);
  assert.equal(isExempt(pr({ labels: ['human-gated'] })), true);
  assert.equal(isExempt(pr({ labels: ['needs-human'] })), true);
  assert.equal(isExempt(pr({ labels: ['stale'] })), false);
  assert.equal(
    evaluateDraft(pr({ labels: ['keep-open'] }), { now: T0 + 30 * DAY, comments: [], commits: [] })
      .action,
    null,
  );
  assert.equal(
    evaluateDraft(pr({ labels: ['hold'] }), { now: T0 + 30 * DAY, comments: [], commits: [] })
      .action,
    null,
  );
  assert.equal(
    evaluateDraft(pr({ labels: ['human-gated'] }), {
      now: T0 + 30 * DAY,
      comments: [],
      commits: [],
    }).action,
    null,
  );
  assert.equal(
    evaluateDraft(pr({ draft: false }), { now: T0 + 30 * DAY, comments: [], commits: [] }).action,
    null,
  );
  assert.equal(
    evaluateDraft(pr({ state: 'closed' }), { now: T0 + 30 * DAY, comments: [], commits: [] })
      .action,
    null,
  );
});

test('draftLastActivityAt: the newest of creation, commits and foreign comments', () => {
  const base = T0 - 10 * DAY;
  assert.equal(draftLastActivityAt(pr({ createdAt: iso(base) }), [], []), base);
  assert.equal(
    draftLastActivityAt(
      pr({ createdAt: iso(base) }),
      [{ body: 'x', createdAt: iso(base + DAY) }],
      [{ date: iso(base + 2 * DAY) }],
    ),
    base + 2 * DAY,
  );
  assert.equal(
    draftLastActivityAt(pr({ createdAt: '' }), [], []),
    null,
    'no timestamp: never a finding',
  );
});

test('linkedCard: the PR body card URL, the card-<id> ticket form, or the card branch, else null', () => {
  const url = 'https://boards.example.test/cards/9000000000000001068';
  assert.deepEqual(linkedCard(pr({ body: `Card: ${url}\n` })), {
    card: url,
    cardId: '9000000000000001068',
  });
  assert.deepEqual(
    linkedCard(pr({ body: 'Ticket: card-9000000000000001068 (sweeper)', headRef: 'feature/x' })),
    { card: null, cardId: '9000000000000001068' },
  );
  assert.deepEqual(
    linkedCard(pr({ body: '', headRef: 'card/9000000000000001068-stale-draft-pr-sweeper' })),
    { card: null, cardId: '9000000000000001068' },
  );
  assert.deepEqual(linkedCard(pr({ body: '', headRef: 'feature/x' })), null);
  assert.deepEqual(
    linkedCard(pr({ body: 'wildcard-123 discard-9', headRef: 'feature/x' })),
    null,
    'card- needs a word boundary',
  );
});

function build({
  prs = [pr()],
  now = () => T0,
  repos = ['org/axle'],
  cards = new FakeCards(),
  cfg = {},
} = {}) {
  const pool = new MemPool();
  const github = new FakeGitHub({ now });
  for (const p of prs) github.add('org/axle', p);
  const audit = new PoolAudit(pool);
  const sweeper = new StaleDraftSweeper({
    github,
    pool,
    audit,
    cards,
    config: { enabled: true, repos, ...cfg },
    now,
  });
  return { pool, github, audit, cards, sweeper };
}

test('run: warns a quiet draft (comment + stale label + card report) and is idle on the repeat', async () => {
  const { github, cards, audit, sweeper } = build({
    now: () => T0 + 7 * DAY,
    prs: [pr({ createdAt: iso(T0 - DAY) })],
  });
  let out = await sweeper.run();
  assert.deepEqual(
    { warned: out.warned, closed: out.closed, exempt: out.exempt, errors: out.errors },
    { warned: 1, closed: 0, exempt: 0, errors: 0 },
  );
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  assert.ok(github.calls.some(([k, r, n, b]) => k === 'comment' && b.startsWith('## STALE DRAFT')));
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  assert.ok(github.calls.some(([k, r, n, labels]) => k === 'label' && labels.join() === 'stale'));
  assert.equal(github.prs[0].labels.join(), 'stale');
  // The card the branch names got the ## REPORT comment.
  assert.equal(cards.posts.length, 1);
  assert.equal(cards.posts[0].cardId, '9000000000000001068');
  assert.ok(cards.posts[0].text.startsWith('## REPORT stale-draft-sweeper'));
  assert.ok(cards.posts[0].text.includes('warned (stale)'));
  assert.ok(audit.events.some((e) => e.event === 'draft.warned' && e.subject === 'org/axle#1'));
  assert.ok(audit.events.some((e) => e.event === 'draft.swept'));
  // Same clock again: the label is on, the sweeper's own comment is not activity, nothing new.
  out = await sweeper.run();
  assert.deepEqual(
    { warned: out.warned, closed: out.closed, errors: out.errors },
    { warned: 0, closed: 0, errors: 0 },
  );
  assert.equal(cards.posts.length, 1);
});

test('run: closes a draft idle past the threshold, keeps the branch, and says how to reopen', async () => {
  const { github, cards, audit, sweeper } = build({
    now: () => T0,
    prs: [pr({ createdAt: iso(T0 - 15 * DAY) })],
  });
  const out = await sweeper.run();
  assert.deepEqual(
    { warned: out.warned, closed: out.closed, errors: out.errors },
    { warned: 0, closed: 1, errors: 0 },
  );
  assert.equal(github.prs[0].state, 'closed');
  assert.deepEqual(github.deletedBranches, [], 'the head branch is kept');
  assert.equal(
    github.calls.some(([k]) => k === 'delete-branch'),
    false,
  );
  const comment = github.calls.find(([k]) => k === 'comment')[3];
  assert.match(comment, /kept/);
  assert.match(comment, /Reopen this pull request/);
  assert.ok(github.calls.some(([k, , , b]) => k === 'update' && b.state === 'closed'));
  assert.equal(cards.posts.length, 1);
  assert.ok(cards.posts[0].text.includes('closed as stale'));
  assert.ok(
    cards.posts[0].text.includes('branch: `card/9000000000000001068-stale-draft-pr-sweeper` kept'),
  );
  assert.match(cards.posts[0].text, /reopen this pull request/i);
  assert.ok(
    cards.posts[0].text.includes('https://github.com/org/axle/pull/1'),
    'the card report carries the PR URL',
  );
  const closed = audit.events.find((e) => e.event === 'draft.closed');
  assert.equal(closed.subject, 'org/axle#1');
  assert.equal(closed.data.branchKept, true);
});

test('run: activity after the warn cancels the close and takes the stale label off', async () => {
  let t = T0 + 7 * DAY;
  const { github, audit, sweeper } = build({
    now: () => t,
    prs: [pr({ createdAt: iso(T0 - DAY) })],
  });
  let out = await sweeper.run();
  assert.equal(out.warned, 1);
  assert.ok(github.prs[0].labels.includes('stale'));
  // The author answers the warn: a fresh comment after it.
  t += 2 * DAY;
  github.comments['org/axle#1'].push({ body: 'back on it', createdAt: iso(t - DAY) });
  out = await sweeper.run();
  assert.deepEqual(
    { warned: out.warned, closed: out.closed, unstaled: out.unstaled, errors: out.errors },
    { warned: 0, closed: 0, unstaled: 1, errors: 0 },
  );
  assert.equal(github.prs[0].state, 'open', 'the close never happens');
  assert.equal(
    github.prs[0].labels.includes('stale'),
    false,
    'the stale label is removed on resume',
  );
  assert.deepEqual(github.deletedBranches, []);
  assert.ok(audit.events.some((e) => e.event === 'draft.unstaled' && e.subject === 'org/axle#1'));
  // Quiet again much later: the cycle restarts with a fresh warn, not a straight close.
  t += 10 * DAY;
  out = await sweeper.run();
  assert.deepEqual({ warned: out.warned, closed: out.closed }, { warned: 1, closed: 0 });
});

test('run: dry-run lists the candidates and writes nothing', async () => {
  const prs = [
    pr({ number: 1, createdAt: iso(T0 + 6 * DAY) }), // 8 days quiet: a warn candidate
    pr({ number: 2, createdAt: iso(T0 - 6 * DAY), url: 'https://github.com/org/axle/pull/2' }), // 20 days, never warned: a close candidate
    pr({ number: 3, createdAt: iso(T0 + 13 * DAY) }), // one day old: quiet
    pr({ number: 4, labels: ['keep-open'] }),
    pr({ number: 5, labels: ['hold'] }),
    pr({ number: 6, labels: ['human-gated'] }),
  ];
  const { github, cards, audit, sweeper } = build({
    prs,
    now: () => T0 + 14 * DAY,
    cfg: { dryRun: true },
  });
  const out = await sweeper.run();
  assert.equal(out.dryRun, true);
  assert.deepEqual(
    out.candidates.map((c) => [c.pr, c.action]),
    [
      [1, 'warn'],
      [2, 'close'],
    ],
  );
  assert.deepEqual(
    { warned: out.warned, closed: out.closed, exempt: out.exempt },
    { warned: 0, closed: 0, exempt: 3 },
  );
  assert.deepEqual(github.calls, [], 'no comment, no label, no close');
  assert.equal(cards.posts.length, 0, 'no card post');
  assert.ok(github.prs.every((p) => p.state === 'open'));
  const swept = audit.events.find((e) => e.event === 'draft.swept');
  assert.equal(swept.data.dryRun, true);
  assert.deepEqual(
    swept.data.candidates.map((c) => c.action),
    ['warn', 'close'],
  );
  assert.ok(
    !audit.events.some((e) => e.event === 'draft.warned' || e.event === 'draft.closed'),
    'no per-PR audit writes in a dry run',
  );
});

test('run: the sweep is an explicit opt-in — default enabled: false is a no-op even with GitHub and repos', async () => {
  const pool = new MemPool();
  const github = new FakeGitHub({ now: () => T0 + 30 * DAY });
  github.add('org/axle', pr());
  const sweeper = new StaleDraftSweeper({
    github,
    pool,
    audit: new PoolAudit(pool),
    config: { repos: ['org/axle'] },
    now: () => T0 + 30 * DAY,
  });
  assert.equal(sweeper.enabled, false);
  const out = await sweeper.run();
  assert.deepEqual(
    { repos: out.repos, drafts: out.drafts, warned: out.warned, closed: out.closed },
    { repos: 0, drafts: 0, warned: 0, closed: 0 },
  );
  assert.deepEqual(github.calls, []);
});

test('run: exempt, non-draft and active drafts are untouched; a card link is not required', async () => {
  const now = () => T0 + 30 * DAY;
  const active = pr({
    number: 2,
    body: 'https://boards.example.test/cards/42',
    headRef: 'feature/active',
  });
  const { github, cards, sweeper } = build({
    now,
    prs: [
      pr({ number: 3, labels: ['needs-casey'] }),
      pr({ number: 5, labels: ['on-hold'] }),
      pr({ number: 6, labels: ['needs-human'] }),
      pr({ number: 4, draft: false }),
      active,
    ],
  });
  // Draft 2 is active: its last comment is one day old against the sweep clock.
  github.comments['org/axle#2'] = [{ body: 'still on it', createdAt: iso(T0 + 29 * DAY) }];
  const out = await sweeper.run();
  assert.deepEqual(
    { warned: out.warned, closed: out.closed, exempt: out.exempt, drafts: out.drafts },
    { warned: 0, closed: 0, exempt: 3, drafts: 4 },
  );
  assert.equal(cards.posts.length, 0);
  assert.deepEqual(github.calls, []);
});

test('run: a listing failure is one error, a card-report failure never fails the sweep; disabled is a no-op', async () => {
  const failCards = new FakeCards();
  failCards.failWith = new Error('gateway 503');
  // Already warned (stale label) and no recent warn comment: this sweep closes.
  const failing = build({
    now: () => T0 + 14 * DAY,
    cards: failCards,
    prs: [pr({ labels: ['stale'] })],
  });
  const out = await failing.sweeper.run();
  assert.deepEqual(
    {
      closed: out.closed,
      reportErrors: out.reportErrors,
      reports: out.reports,
      errors: out.errors,
    },
    { closed: 1, reportErrors: 1, reports: 0, errors: 0 },
  );
  assert.deepEqual(failing.github.deletedBranches, []);
  assert.ok(failing.audit.events.some((e) => e.event === 'draft.report-failed'));
  const listing = build({ now: () => T0 + 14 * DAY });
  listing.github.failListWith = new Error('rate limited');
  const out2 = await listing.sweeper.run();
  assert.equal(out2.errors, 1);
  const off = new StaleDraftSweeper({
    github: null,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/axle'] },
    now: () => T0,
  });
  assert.equal(off.enabled, false);
  const outOff = await off.run();
  assert.deepEqual(
    {
      repos: outOff.repos,
      drafts: outOff.drafts,
      warned: outOff.warned,
      closed: outOff.closed,
      errors: outOff.errors,
    },
    { repos: 0, drafts: 0, warned: 0, closed: 0, errors: 0 },
  );
});

test('the digest renders one warned/closed line per sweeper run in the window, and none without a run', async () => {
  const first = build({ now: () => T0 + 7 * DAY, prs: [pr({ createdAt: iso(T0 - DAY) })] });
  await first.sweeper.run();
  // Second run, past the close threshold, closes the warned draft: two runs, one line each,
  // on the same audit stream. The sweeper's own warn comment is not activity.
  const s2 = new StaleDraftSweeper({
    github: first.github,
    pool: first.pool,
    audit: first.audit,
    cards: new FakeCards(),
    config: { enabled: true, repos: ['org/axle'] },
    now: () => T0 + 14 * DAY,
  });
  await s2.run();
  const digest = new Digest({
    github: { listMergedPullRequests: async () => [], pullRequestFileDetails: async () => [] },
    pool: first.pool,
    audit: first.audit,
    config: { repos: ['org/axle'] },
    staleDrafts: s2,
  });
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  // A window edge in the future: the audit rows were inserted "now", and `ts < until` is exclusive,
  // so a same-millisecond edge would flake the rows out of the window.
  const until = new Date(Date.now() + 60_000).toISOString();
  const d = await digest.build({ since, until });
  assert.equal(d.staleDrafts.runs.length, 2, 'one run record per sweeper run');
  assert.deepEqual(
    d.staleDrafts.runs.map((r) => [r.warned, r.closed]),
    [
      [1, 0],
      [0, 1],
    ],
  );
  const text = renderDigest(d);
  const lines = text.split('\n').filter((l) => l.startsWith('Stale-draft sweeper'));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /warned 1, closed 0/);
  assert.match(lines[1], /warned 0, closed 1/);
  // A window with no run: the stats answer null and the line is absent.
  const empty = await s2.stats({
    since: iso(Date.parse('2020-01-01T00:00:00Z')),
    until: iso(Date.parse('2020-01-02T00:00:00Z')),
  });
  assert.equal(empty, null);
  assert.deepEqual(renderStaleDraftsLines(empty), []);
});

test('render helpers: the warn comment carries the rule and the card report the state', () => {
  const p = pr();
  const warn = renderStaleWarnComment(
    p,
    { days: 9.4, at: iso(T0) },
    { runId: 'r1', warnDays: 7, closeDays: 14 },
  );
  assert.match(warn, /^## STALE DRAFT/);
  assert.match(warn, /no commits and no comments for 9 day/);
  assert.match(warn, /keep-open/);
  const close = renderStaleCloseComment(
    p,
    { days: 21, at: iso(T0) },
    { runId: 'r1', closeDays: 14 },
  );
  assert.match(close, /closed: no commits and no comments for 21 day/);
  assert.match(close, /is kept/);
  assert.match(close, /Reopen this pull request/);
  const report = renderStaleCardReport(
    { ...p, repo: 'org/axle' },
    'warn',
    { days: 9, at: iso(T0) },
    { runId: 'r1', now: () => T0 },
  );
  assert.match(report, /^## REPORT stale-draft-sweeper/);
  assert.match(report, /draft PR: org\/axle#1/);
  assert.ok(
    report.includes('https://github.com/org/axle/pull/1'),
    'the card report carries the PR URL',
  );
  assert.match(report, /no model was called/);
});
