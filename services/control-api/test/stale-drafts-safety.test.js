// Repro and safety regression tests for brightwire-ai/axle#2579:
// explicit mutation scope, policy intersection, preserved human holds, full pagination,
// fork-safe commit activity, fail-closed unknown state/permissions, and pre-write TOCTOU re-read.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';
import { GitHubClient, parseHasNextLink, parseLinkHeader } from '../src/github.js';
import {
  evaluateDraft,
  isExempt,
  MANDATORY_HOLD_LABELS,
  parseRepoSlug,
  StaleDraftSweeper,
  validateDraftIdentity,
} from '../src/stale-drafts.js';
import { MemPool } from './fakes.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-10-23T09:00:00Z');
const iso = (t) => new Date(t).toISOString();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_FORK = 'f'.repeat(40);

const BASE_ENV = {
  HUB_TOKEN: 't'.repeat(40),
  DB_HOST: '10.0.0.1',
  DB_PASSWORD: 'pw',
  AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  FLEET_REPO: 'org/fleet',
  DIGEST_REPOS: 'org/a,org/b,org/c',
  RUNNER_ALLOWED_REPOS: 'org/a,org/b,org/c,org/d',
};

function makePr(over = {}) {
  const repo = over.repo || 'org/a';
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
    headRef: 'card/123-work',
    headRepo: repo,
    headSha: SHA_A,
    baseRef: 'main',
    baseRepo: repo,
    createdAt: iso(T0 - 20 * DAY),
    updatedAt: iso(T0 - 20 * DAY),
    url: `https://github.com/${repo}/pull/1`,
    ...over,
  };
}

function makeCommit(sha, dateIso) {
  return {
    sha,
    message: 'commit',
    author: 'axle-runner[bot]',
    authoredAt: dateIso,
    committedAt: dateIso,
    date: dateIso,
  };
}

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

class PaginatedFakeGitHub {
  constructor({ now = () => T0, permissions = { pull_requests: 'write', issues: 'write' } } = {}) {
    this.now = now;
    this.permissions = permissions;
    this.permissionsError = null;
    this.prs = [];
    this.issueComments = {};
    this.reviewComments = {};
    this.reviews = {};
    this.prCommits = {};
    this.commitsBySha = {};
    this.baseBranchCommits = {};
    this.calls = [];
    this.onBeforePullRequestRead = null;
    this.onBeforeUpdatePullRequest = null;
  }

  addPr(p, { commits = null } = {}) {
    const full = makePr(p);
    this.prs.push(full);
    const key = `${full.repo}#${full.number}`;
    const list = commits ?? [makeCommit(full.headSha, full.createdAt)];
    this.prCommits[key] = list;
    for (const c of list) {
      if (c?.sha) this.commitsBySha[`${full.repo}@${c.sha}`] = c;
    }
    return full;
  }

  async installationPermissions() {
    if (this.permissionsError) throw this.permissionsError;
    return this.permissions;
  }

  async listPullRequests(repo, { perPage = 100, page = 1 } = {}) {
    this.calls.push(['listPullRequests', repo, page, perPage]);
    const matching = this.prs
      .filter((p) => p.repo === repo && p.state === 'open')
      .map((p) => ({ ...p, labels: Array.isArray(p.labels) ? [...p.labels] : p.labels }));
    const start = (page - 1) * perPage;
    return matching.slice(start, start + perPage);
  }

  async pullRequest(repo, number) {
    this.calls.push(['pullRequest', repo, number]);
    if (this.onBeforePullRequestRead) {
      await this.onBeforePullRequestRead(repo, number, this);
    }
    const found = this.prs.find((p) => p.repo === repo && p.number === number);
    if (!found) {
      const err = new Error('not found');
      err.status = 404;
      throw err;
    }
    return { ...found, labels: Array.isArray(found.labels) ? [...found.labels] : found.labels };
  }

  async listIssueComments(repo, number, { perPage = 100, page = 1 } = {}) {
    this.calls.push(['listIssueComments', repo, number, page, perPage]);
    const all = this.issueComments[`${repo}#${number}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((c) => ({ ...c }));
  }

  async listReviewComments(repo, number, { perPage = 100, page = 1 } = {}) {
    this.calls.push(['listReviewComments', repo, number, page, perPage]);
    const all = this.reviewComments[`${repo}#${number}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((c) => ({ ...c }));
  }

  async listPullRequestReviews(repo, number, { perPage = 100, page = 1 } = {}) {
    this.calls.push(['listPullRequestReviews', repo, number, page, perPage]);
    const all = this.reviews[`${repo}#${number}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((r) => ({ ...r }));
  }

  async listPullRequestCommits(repo, number, { perPage = 100, page = 1 } = {}) {
    this.calls.push(['listPullRequestCommits', repo, number, page, perPage]);
    const all = this.prCommits[`${repo}#${number}`] || [];
    const start = (page - 1) * perPage;
    return all.slice(start, start + perPage).map((c) => ({ ...c }));
  }

  async getCommit(repo, sha) {
    this.calls.push(['getCommit', repo, sha]);
    const found = this.commitsBySha[`${repo}@${sha}`];
    if (!found) {
      const err = new Error('commit not found');
      err.status = 404;
      throw err;
    }
    return { ...found };
  }

  async listCommits(repo, { sha } = {}) {
    this.calls.push(['listCommits', repo, sha]);
    if (this.baseBranchCommits[`${repo}@${sha}`]) {
      return this.baseBranchCommits[`${repo}@${sha}`].map((c) => ({ ...c }));
    }
    const err = new Error(`branch ${sha} not found on ${repo}`);
    err.status = 404;
    throw err;
  }

  async createIssueComment(repo, number, body) {
    this.calls.push(['comment', repo, number, body]);
    const key = `${repo}#${number}`;
    if (!this.issueComments[key]) this.issueComments[key] = [];
    this.issueComments[key].push({
      body,
      author: 'axle-bot[bot]',
      createdAt: iso(this.now()),
    });
    return {
      id: this.issueComments[key].length,
      url: `https://github.com/${repo}/pull/${number}#c`,
    };
  }

  async addIssueLabels(repo, number, labels) {
    this.calls.push(['label', repo, number, [...labels]]);
    const found = this.prs.find((p) => p.repo === repo && p.number === number);
    found.labels = [...new Set([...(found.labels || []), ...labels])];
    return found.labels;
  }

  async removeIssueLabel(repo, number, label) {
    this.calls.push(['unlabel', repo, number, label]);
    const found = this.prs.find((p) => p.repo === repo && p.number === number);
    found.labels = (found.labels || []).filter((l) => l !== label);
  }

  async updatePullRequest(repo, number, patch) {
    if (this.onBeforeUpdatePullRequest) {
      await this.onBeforeUpdatePullRequest(repo, number, this);
    }
    this.calls.push(['update', repo, number, { ...patch }]);
    const found = this.prs.find((p) => p.repo === repo && p.number === number);
    Object.assign(found, patch);
    return { ...found };
  }
}

function makePolicy(prCleanup, { disabled = [], valid = true, stale = false, error = '' } = {}) {
  const resolved = {
    schema: 'hub-admin-policy.v1',
    pr_cleanup: prCleanup,
    routines: { disabled },
  };
  return {
    enabled: true,
    async resolveForPlans() {
      if (!valid || stale) {
        return {
          valid: false,
          stale,
          error: error || 'policy invalid',
          errors: [error || 'policy invalid'],
        };
      }
      return { valid: true, stale: false, policy: resolved, resolved };
    },
  };
}

function writeCallsOf(gh) {
  return gh.calls.filter(([k]) => ['comment', 'label', 'unlabel', 'update'].includes(k));
}

test('config: unset STALE_DRAFT_REPOS never falls back to DIGEST_REPOS, RUNNER_ALLOWED_REPOS, or FLEET_REPO', () => {
  const cfg = loadConfig({ ...BASE_ENV, STALE_DRAFT_ENABLED: 'true' }).staleDrafts;
  assert.deepEqual(cfg.repos, []);
  assert.throws(
    () => loadConfig({ ...BASE_ENV, STALE_DRAFT_REPOS: 'org/*' }),
    ConfigError,
    'wildcards are rejected',
  );
  assert.throws(
    () => loadConfig({ ...BASE_ENV, STALE_DRAFT_REPOS: 'bare-repo' }),
    ConfigError,
    'bare repo names without owner are rejected',
  );
});

test('config & holds: default exemptLabels includes human-review and custom overrides preserve mandatory holds', () => {
  const dflt = loadConfig(BASE_ENV).staleDrafts;
  assert.ok(dflt.exemptLabels.includes('admin-review'));
  assert.ok(dflt.exemptLabels.includes('needs-admin'));
  assert.ok(dflt.exemptLabels.includes('human-review'));
  assert.ok(dflt.exemptLabels.includes('needs-human'));
  assert.ok(dflt.exemptLabels.includes('do-not-close'));

  const custom = loadConfig({ ...BASE_ENV, STALE_DRAFT_EXEMPT_LABELS: 'custom-hold' }).staleDrafts;
  assert.ok(custom.exemptLabels.includes('custom-hold'));
  for (const hold of MANDATORY_HOLD_LABELS) {
    assert.ok(custom.exemptLabels.includes(hold), `mandatory hold ${hold} must be preserved`);
  }

  const emptied = loadConfig({ ...BASE_ENV, STALE_DRAFT_EXEMPT_LABELS: '' }).staleDrafts;
  for (const hold of MANDATORY_HOLD_LABELS) {
    assert.ok(emptied.exemptLabels.includes(hold), `empty override cannot drop ${hold}`);
  }

  assert.equal(isExempt(makePr({ labels: ['Admin-Review'] }), ['custom-only']), true);
  assert.equal(isExempt(makePr({ labels: ['Needs-Admin'] }), ['custom-only']), true);
  assert.equal(isExempt(makePr({ labels: ['Human-Review'] }), ['custom-only']), true);
  assert.equal(isExempt(makePr({ labels: ['Needs-Human'] }), ['custom-only']), true);
});

test('boundaries: exact 7-day warn and 14-day close thresholds', () => {
  const quiet = { comments: [], commits: [makeCommit(SHA_A, iso(T0 - 20 * DAY))] };

  // 1 ms before 7 days: no warn
  assert.equal(
    evaluateDraft(makePr({ createdAt: iso(T0 - 7 * DAY + 1) }), {
      comments: [],
      commits: [makeCommit(SHA_A, iso(T0 - 7 * DAY + 1))],
      now: T0,
    }).action,
    null,
  );
  // Exact 7 days: warn
  assert.equal(
    evaluateDraft(makePr({ createdAt: iso(T0 - 7 * DAY) }), {
      comments: [],
      commits: [makeCommit(SHA_A, iso(T0 - 7 * DAY))],
      now: T0,
    }).action,
    'warn',
  );
  // 1 ms before 14 days (unwarned): warn, NOT close
  assert.equal(
    evaluateDraft(makePr({ createdAt: iso(T0 - 14 * DAY + 1) }), {
      comments: [],
      commits: [makeCommit(SHA_A, iso(T0 - 14 * DAY + 1))],
      now: T0,
    }).action,
    'warn',
  );
  // 1 ms before 14 days (already labeled stale): no action yet, NOT close
  assert.equal(
    evaluateDraft(makePr({ createdAt: iso(T0 - 14 * DAY + 1), labels: ['stale'] }), {
      comments: [],
      commits: [makeCommit(SHA_A, iso(T0 - 14 * DAY + 1))],
      now: T0,
    }).action,
    null,
  );
  // Exact 14 days: close
  assert.equal(
    evaluateDraft(makePr({ createdAt: iso(T0 - 14 * DAY) }), {
      ...quiet,
      commits: [makeCommit(SHA_A, iso(T0 - 14 * DAY))],
      now: T0,
    }).action,
    'close',
  );
});

test('scope & policy intersection: out-of-policy repo refused, policy holds respected, pause blocks writes', async () => {
  const pool = new MemPool();
  const audit = new PoolAudit(pool);
  const github = new PaginatedFakeGitHub();
  github.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 15 * DAY) });
  github.addPr({
    repo: 'org/a',
    number: 2,
    createdAt: iso(T0 - 15 * DAY),
    labels: ['policy-hold'],
  });
  github.addPr({ repo: 'org/rogue', number: 9, createdAt: iso(T0 - 15 * DAY) });

  const policy = makePolicy({
    repos: ['org/a', 'org/b', 'org/c'],
    stale_drafts: {
      adopted: true,
      idle_days: 14,
      warn_days: 7,
      exempt_labels: ['policy-exempt'],
      hold_labels: ['policy-hold'],
    },
  });

  const sweeper = new StaleDraftSweeper({
    github,
    pool,
    audit,
    policy,
    config: { enabled: true, repos: ['org/a', 'org/rogue'] },
    now: () => T0,
  });

  const out = await sweeper.run();
  assert.equal(out.repos, 1, 'only in-policy repo scanned');
  assert.equal(out.closed, 1, 'in-policy unheld PR closed');
  assert.equal(out.exempt, 1, 'policy-hold PR skipped');
  assert.deepEqual(out.skippedRepos, [{ repo: 'org/rogue', reason: 'out_of_policy' }]);
  assert.equal(
    github.calls.some(([, repo]) => repo === 'org/rogue'),
    false,
    'out-of-policy repo is never even queried or written',
  );

  // Policy pauses pr-cleanup routine: write mode performs zero writes, dry-run still lists candidates
  const pausedPolicy = makePolicy(
    { repos: ['org/a'], stale_drafts: { adopted: true, idle_days: 14, warn_days: 7 } },
    { disabled: ['pr-cleanup'] },
  );
  const gh2 = new PaginatedFakeGitHub();
  gh2.addPr({ repo: 'org/a', number: 10, createdAt: iso(T0 - 20 * DAY) });
  const pausedLive = new StaleDraftSweeper({
    github: gh2,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: pausedPolicy,
    config: { enabled: true, dryRun: false, repos: ['org/a'] },
    now: () => T0,
  });
  const outPaused = await pausedLive.run();
  assert.equal(outPaused.pausedByPolicy, true);
  assert.equal(outPaused.closed, 0);
  assert.deepEqual(writeCallsOf(gh2), []);

  const pausedDry = new StaleDraftSweeper({
    github: gh2,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: pausedPolicy,
    config: { enabled: true, dryRun: true, repos: ['org/a'] },
    now: () => T0,
  });
  const outPausedDry = await pausedDry.run();
  assert.equal(outPausedDry.pausedByPolicy, true);
  assert.equal(outPausedDry.candidates.length, 1);
  assert.deepEqual(writeCallsOf(gh2), []);
});

test('pagination: >100 open PRs scans page 2; truncated PR list fails closed for whole repo', async () => {
  const pool = new MemPool();
  const audit = new PoolAudit(pool);
  const github = new PaginatedFakeGitHub();
  for (let i = 1; i <= 105; i++) {
    github.addPr({
      repo: 'org/a',
      number: i,
      draft: i === 105,
      createdAt: iso(T0 - 15 * DAY),
    });
  }
  const sweeper = new StaleDraftSweeper({
    github,
    pool,
    audit,
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.drafts, 1);
  assert.equal(out.closed, 1);
  assert.equal(github.prs.find((p) => p.number === 105).state, 'closed');

  // Truncated pagination (maxPages: 1 with 105 open PRs -> full page 1 hits cap) fails closed
  const ghTrunc = new PaginatedFakeGitHub();
  for (let i = 1; i <= 105; i++) {
    ghTrunc.addPr({ repo: 'org/a', number: i, draft: true, createdAt: iso(T0 - 15 * DAY) });
  }
  const truncSweeper = new StaleDraftSweeper({
    github: ghTrunc,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'], maxPages: 1 },
    now: () => T0,
  });
  const outTrunc = await truncSweeper.run();
  assert.equal(outTrunc.closed, 0);
  assert.equal(outTrunc.warned, 0);
  assert.ok(outTrunc.errors >= 1);
  assert.deepEqual(writeCallsOf(ghTrunc), []);
});

test('pagination: recent activity on page 2 of comments, review comments, reviews, or commits prevents warn/close', async () => {
  const github = new PaginatedFakeGitHub();
  // PR 1: 100 old issue comments + 1 recent comment on page 2
  github.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  github.issueComments['org/a#1'] = [
    ...Array.from({ length: 100 }, (_, i) => ({
      body: `old ${i}`,
      createdAt: iso(T0 - 19 * DAY),
    })),
    { body: 'recent page-2 comment', createdAt: iso(T0 - 2 * DAY) },
  ];

  // PR 2: 100 old review comments + 1 recent review comment on page 2
  github.addPr({ repo: 'org/a', number: 2, createdAt: iso(T0 - 20 * DAY) });
  github.reviewComments['org/a#2'] = [
    ...Array.from({ length: 100 }, (_, i) => ({
      body: `old inline ${i}`,
      createdAt: iso(T0 - 19 * DAY),
    })),
    { body: 'recent inline review comment', createdAt: iso(T0 - 2 * DAY) },
  ];

  // PR 3: 100 old reviews + 1 recent review on page 2
  github.addPr({ repo: 'org/a', number: 3, createdAt: iso(T0 - 20 * DAY) });
  github.reviews['org/a#3'] = [
    ...Array.from({ length: 100 }, () => ({
      state: 'COMMENTED',
      body: 'old review',
      submittedAt: iso(T0 - 19 * DAY),
    })),
    { state: 'COMMENTED', body: 'recent review', submittedAt: iso(T0 - 1 * DAY) },
  ];

  // PR 4: 100 old commits on page 1 + recent head commit on page 2
  const commitsPage = [
    ...Array.from({ length: 100 }, (_, i) =>
      makeCommit(String(i + 1).padStart(40, '0'), iso(T0 - 19 * DAY)),
    ),
    makeCommit(SHA_A, iso(T0 - 1 * DAY)),
  ];
  github.addPr(
    { repo: 'org/a', number: 4, headSha: SHA_A, createdAt: iso(T0 - 20 * DAY) },
    { commits: commitsPage },
  );

  const sweeper = new StaleDraftSweeper({
    github,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.drafts, 4);
  assert.equal(out.warned, 0);
  assert.equal(out.closed, 0);
  assert.equal(out.errors, 0);
  assert.deepEqual(writeCallsOf(github), []);
});

test('fork heads: inspects PR commits by PR/headSha, never base repo branch name', async () => {
  const github = new PaginatedFakeGitHub();
  // Base repo's `main` branch is OLD (25 days ago) — old buggy code queried base repo `main`!
  github.baseBranchCommits['org/a@main'] = [makeCommit(SHA_B, iso(T0 - 25 * DAY))];

  // Fork PR #1: headRef is `main` on fork `external/a`, actual fork head commit is 2 days old!
  github.addPr(
    {
      repo: 'org/a',
      number: 1,
      headRepo: 'external/a',
      headRef: 'main',
      headSha: SHA_FORK,
      baseRef: 'main',
      baseRepo: 'org/a',
      createdAt: iso(T0 - 20 * DAY),
    },
    { commits: [makeCommit(SHA_FORK, iso(T0 - 2 * DAY))] },
  );

  // Fork PR #2: headRef `fork-only` does not exist on `org/a`; commits genuinely 16 days old -> closes cleanly
  github.addPr(
    {
      repo: 'org/a',
      number: 2,
      headRepo: 'external/a',
      headRef: 'fork-only',
      headSha: SHA_A,
      baseRef: 'main',
      baseRepo: 'org/a',
      createdAt: iso(T0 - 16 * DAY),
    },
    { commits: [makeCommit(SHA_A, iso(T0 - 16 * DAY))] },
  );

  // Fork PR #3: deleted fork (`headRepo: null`) -> unknown head repo, fails closed (zero writes)
  github.addPr({
    repo: 'org/a',
    number: 3,
    headRepo: null,
    headRef: 'deleted-fork',
    headSha: SHA_B,
    createdAt: iso(T0 - 20 * DAY),
  });

  const sweeper = new StaleDraftSweeper({
    github,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.closed, 1, 'only genuinely stale intact fork PR closes');
  assert.equal(github.prs.find((p) => p.number === 1).state, 'open', 'active fork PR stays open');
  assert.equal(github.prs.find((p) => p.number === 2).state, 'closed', 'stale fork PR closes');
  assert.equal(github.prs.find((p) => p.number === 3).state, 'open', 'deleted fork fails closed');
  assert.equal(
    github.calls.some(([k]) => k === 'listCommits'),
    false,
    'must never query base repo commits by branch name',
  );
});

test('concurrent update (TOCTOU): head SHA change, human-review label, draft->ready, or new comment aborts write', async () => {
  const cases = [
    [
      'head SHA moved',
      (gh) => {
        gh.prs[0].headSha = SHA_B;
        gh.prCommits['org/a#1'] = [makeCommit(SHA_B, iso(T0))];
      },
    ],
    [
      'human-review label added',
      (gh) => {
        gh.prs[0].labels = ['human-review'];
      },
    ],
    [
      'marked ready for review',
      (gh) => {
        gh.prs[0].draft = false;
      },
    ],
    [
      'closed concurrently',
      (gh) => {
        gh.prs[0].state = 'closed';
      },
    ],
    [
      'new comment arrived',
      (gh) => {
        gh.issueComments['org/a#1'] = [{ body: 'still working on this', createdAt: iso(T0) }];
      },
    ],
  ];

  for (const [name, mutate] of cases) {
    const github = new PaginatedFakeGitHub();
    github.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
    let mutated = false;
    github.onBeforePullRequestRead = () => {
      if (!mutated) {
        mutated = true;
        mutate(github);
      }
    };
    const pool = new MemPool();
    const audit = new PoolAudit(pool);
    const sweeper = new StaleDraftSweeper({
      github,
      pool,
      audit,
      config: { enabled: true, repos: ['org/a'] },
      now: () => T0,
    });
    const out = await sweeper.run();
    assert.equal(out.closed, 0, `${name}: must not close`);
    assert.equal(out.warned, 0, `${name}: must not warn`);
    assert.equal(out.aborted, 1, `${name}: recorded as aborted`);
    assert.deepEqual(writeCallsOf(github), [], `${name}: zero GitHub writes`);
    assert.ok(
      audit.events.some((e) => e.event === 'draft.write-aborted'),
      `${name}: audits draft.write-aborted`,
    );
  }
});

test('fail-closed on unknown permissions, ownership, draft state, labels, or commit cap', async () => {
  // Unknown / read-only permissions in write mode -> zero writes
  for (const perms of [{}, null, { pull_requests: 'read' }]) {
    const github = new PaginatedFakeGitHub({ permissions: perms });
    github.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
    const sweeper = new StaleDraftSweeper({
      github,
      pool: new MemPool(),
      audit: new PoolAudit(new MemPool()),
      config: { enabled: true, repos: ['org/a'] },
      now: () => T0,
    });
    const out = await sweeper.run();
    assert.equal(out.closed, 0);
    assert.deepEqual(writeCallsOf(github), []);
  }

  // Read-only permissions in dry-run -> still lists candidate, zero writes
  const ghDry = new PaginatedFakeGitHub({ permissions: { pull_requests: 'read' } });
  ghDry.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  const drySweeper = new StaleDraftSweeper({
    github: ghDry,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, dryRun: true, repos: ['org/a'] },
    now: () => T0,
  });
  const outDry = await drySweeper.run();
  assert.equal(outDry.candidates.length, 1);
  assert.deepEqual(writeCallsOf(ghDry), []);

  // Unknown ownership / labels / draftKnown / headSha / 250-commit cap -> zero writes
  const ghUnknown = new PaginatedFakeGitHub();
  ghUnknown.addPr({ repo: 'org/a', number: 1, author: null, createdAt: iso(T0 - 20 * DAY) });
  ghUnknown.addPr({ repo: 'org/a', number: 2, labelsKnown: false, createdAt: iso(T0 - 20 * DAY) });
  ghUnknown.addPr({ repo: 'org/a', number: 3, headSha: null, createdAt: iso(T0 - 20 * DAY) });
  ghUnknown.addPr(
    { repo: 'org/a', number: 4, headSha: SHA_A, createdAt: iso(T0 - 20 * DAY) },
    {
      commits: Array.from({ length: 250 }, (_, i) =>
        makeCommit(i === 249 ? SHA_A : String(i).padStart(40, '1'), iso(T0 - 20 * DAY)),
      ),
    },
  );
  const unkSweeper = new StaleDraftSweeper({
    github: ghUnknown,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const outUnk = await unkSweeper.run();
  assert.equal(outUnk.closed, 0);
  assert.equal(outUnk.warned, 0);
  assert.deepEqual(writeCallsOf(ghUnknown), []);
});

test('GitHubClient: full pagination with Link headers and fail-closed truncation cap', async () => {
  const now = 1_700_000_000_000;
  const makeResponse = (body, headers = {}) => ({
    ok: true,
    status: 200,
    headers: {
      get: (k) => headers[String(k).toLowerCase()] ?? null,
    },
    text: async () => JSON.stringify(body),
  });

  const requested = [];
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl: async (url) => {
      requested.push(String(url));
      if (new URL(url).searchParams.get('page') === '1') {
        return makeResponse(
          Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            body: `old-${i}`,
            created_at: iso(T0 - 20 * DAY),
            user: { login: 'u' },
          })),
          {
            link: '<https://api.github.com/repos/org/a/issues/7/comments?per_page=100&page=2>; rel="next"',
          },
        );
      }
      return makeResponse([
        { id: 101, body: 'page-2-recent', created_at: iso(T0 - DAY), user: { login: 'u' } },
      ]);
    },
  });
  client.installation = {
    token: 'ghs_test',
    exp: now + 120_000,
    permissions: { pull_requests: 'write' },
  };

  const full = await client.listIssueCommentsAll('org/a', 7);
  assert.equal(full.complete, true);
  assert.equal(full.items.length, 101);
  assert.equal(full.items[100].body, 'page-2-recent');

  const truncated = await client.listIssueCommentsAll('org/a', 7, { maxPages: 1 });
  assert.equal(truncated.complete, false);
  assert.equal(truncated.reason, 'page_cap_reached');
});

test('TOCTOU micro-race: hold label or head move between close comment and PATCH aborts closure', async () => {
  const github = new PaginatedFakeGitHub();
  github.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  let reads = 0;
  github.onBeforePullRequestRead = () => {
    reads += 1;
    // First pullRequest read is verifyBeforeWrite (passes); second is confirmImmutableBeforeClose (hold added!)
    if (reads === 2) {
      github.prs[0].labels = ['human-review'];
    }
  };
  const pool = new MemPool();
  const audit = new PoolAudit(pool);
  const sweeper = new StaleDraftSweeper({
    github,
    pool,
    audit,
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.closed, 0, 'close PATCH must be aborted');
  assert.equal(out.aborted, 1);
  assert.equal(github.prs[0].state, 'open', 'PR stays open');
  assert.equal(
    github.calls.some(([k]) => k === 'update'),
    false,
    'updatePullRequest must not be called',
  );
  assert.ok(audit.events.some((e) => e.event === 'draft.write-aborted'));
});

test('policy fail-closed edge cases: adopted=false, stale/invalid policy, missing pr_cleanup, empty repos + allowlist, conservative thresholds', async () => {
  // 1. stale_drafts.adopted: false pauses writes (dry-run still lists candidates)
  const gh1 = new PaginatedFakeGitHub();
  gh1.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  const unadopted = makePolicy({
    repos: ['org/a'],
    stale_drafts: { adopted: false, idle_days: 14, warn_days: 7 },
  });
  const s1 = new StaleDraftSweeper({
    github: gh1,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: unadopted,
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const o1 = await s1.run();
  assert.equal(o1.pausedByPolicy, true);
  assert.equal(o1.abortedReason, 'paused_by_policy');
  assert.equal(o1.closed, 0);
  assert.deepEqual(writeCallsOf(gh1), []);

  // 2. Stale/invalid policy fails closed with zero writes
  const gh2 = new PaginatedFakeGitHub();
  gh2.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  const s2 = new StaleDraftSweeper({
    github: gh2,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: makePolicy(null, { valid: false, stale: true, error: 'github 502' }),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const o2 = await s2.run();
  assert.equal(o2.abortedReason, 'policy_unavailable');
  assert.equal(o2.errors, 1);
  assert.deepEqual(writeCallsOf(gh2), []);

  // 3. Policy without pr_cleanup fails closed
  const gh3 = new PaginatedFakeGitHub();
  gh3.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  const s3 = new StaleDraftSweeper({
    github: gh3,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: makePolicy(undefined),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const o3 = await s3.run();
  assert.equal(o3.abortedReason, 'policy_missing_pr_cleanup');
  assert.equal(o3.errors, 1);
  assert.deepEqual(writeCallsOf(gh3), []);

  // 4. Empty pr_cleanup.repos without repoAllowlist fails closed (0 repos)
  const gh4 = new PaginatedFakeGitHub();
  gh4.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  const s4 = new StaleDraftSweeper({
    github: gh4,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: makePolicy({ repos: [], stale_drafts: { adopted: true, idle_days: 14, warn_days: 7 } }),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const o4 = await s4.run();
  assert.equal(o4.repos, 0);
  assert.deepEqual(o4.skippedRepos, [{ repo: 'org/a', reason: 'out_of_policy' }]);
  assert.deepEqual(writeCallsOf(gh4), []);

  // 5. Empty pr_cleanup.repos WITH repoAllowlist intersects with allowlist
  const gh5 = new PaginatedFakeGitHub();
  gh5.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) });
  gh5.addPr({ repo: 'org/b', number: 2, createdAt: iso(T0 - 20 * DAY) });
  const s5 = new StaleDraftSweeper({
    github: gh5,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: makePolicy({ repos: [], stale_drafts: { adopted: true, idle_days: 14, warn_days: 7 } }),
    repoAllowlist: [{ owner: 'org', re: /^a$/ }],
    config: { enabled: true, repos: ['org/a', 'org/b'] },
    now: () => T0,
  });
  const o5 = await s5.run();
  assert.equal(o5.repos, 1);
  assert.equal(o5.closed, 1);
  assert.deepEqual(o5.skippedRepos, [{ repo: 'org/b', reason: 'out_of_policy' }]);

  // 6. More conservative policy idle_days (21) prevents early close at 15 days (warns instead)
  const gh6 = new PaginatedFakeGitHub();
  gh6.addPr({ repo: 'org/a', number: 1, createdAt: iso(T0 - 15 * DAY) });
  const s6 = new StaleDraftSweeper({
    github: gh6,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    policy: makePolicy({
      repos: ['org/a'],
      stale_drafts: { adopted: true, idle_days: 21, warn_days: 10 },
    }),
    config: { enabled: true, repos: ['org/a'], warnDays: 7, closeDays: 14 },
    now: () => T0,
  });
  const o6 = await s6.run();
  assert.equal(o6.closed, 0, 'policy idle_days=21 prevents close at 15 days');
  assert.equal(o6.warned, 1, 'warns at 15 days (>= policy warn_days=10)');
});

test('activity subtleties: rebased commit, edited comment, quoted heading, zero-commit getCommit, and unparseable timestamps fail closed', async () => {
  const github = new PaginatedFakeGitHub();
  // PR 1: rebased commit (authoredAt 20d ago, committedAt 1d ago) -> active
  github.addPr(
    { repo: 'org/a', number: 1, createdAt: iso(T0 - 20 * DAY) },
    {
      commits: [
        {
          sha: SHA_A,
          authoredAt: iso(T0 - 20 * DAY),
          committedAt: iso(T0 - 1 * DAY),
          date: iso(T0 - 20 * DAY),
        },
      ],
    },
  );
  // PR 2: comment created 20d ago, edited 1d ago -> active
  github.addPr({ repo: 'org/a', number: 2, createdAt: iso(T0 - 20 * DAY) });
  github.issueComments['org/a#2'] = [
    { body: 'updated checklist', createdAt: iso(T0 - 20 * DAY), updatedAt: iso(T0 - 1 * DAY) },
  ];
  // PR 3: human comment quoting `## STALE DRAFT` on line 2 -> counts as human activity, stays open
  github.addPr({ repo: 'org/a', number: 3, createdAt: iso(T0 - 20 * DAY) });
  github.issueComments['org/a#3'] = [
    { body: 'Please keep open:\n## STALE DRAFT\nworking on it', createdAt: iso(T0 - 1 * DAY) },
  ];
  // PR 4: zero commits ahead of base, getCommit(headSha) returns recent commit -> stays open
  const shaZero = 'c'.repeat(40);
  github.addPr(
    { repo: 'org/a', number: 4, headSha: shaZero, createdAt: iso(T0 - 20 * DAY) },
    { commits: [] },
  );
  github.commitsBySha[`org/a@${shaZero}`] = makeCommit(shaZero, iso(T0 - 1 * DAY));
  // PR 5: commit missing timestamp -> fails closed
  github.addPr(
    { repo: 'org/a', number: 5, headSha: SHA_A, createdAt: iso(T0 - 20 * DAY) },
    { commits: [{ sha: SHA_A, authoredAt: null, committedAt: null, date: null }] },
  );
  // PR 6: commits list does not contain headSha -> fails closed
  github.addPr(
    { repo: 'org/a', number: 6, headSha: SHA_A, createdAt: iso(T0 - 20 * DAY) },
    { commits: [makeCommit(SHA_B, iso(T0 - 20 * DAY))] },
  );
  // PR 7: truncated issue comments (maxPages: 1 with 100 comments) -> fails closed
  github.addPr({ repo: 'org/a', number: 7, createdAt: iso(T0 - 20 * DAY) });
  github.issueComments['org/a#7'] = Array.from({ length: 100 }, (_, i) => ({
    body: `c-${i}`,
    createdAt: iso(T0 - 20 * DAY),
  }));

  const sweeper = new StaleDraftSweeper({
    github,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'], maxPages: 1 },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.warned, 0);
  assert.equal(out.closed, 0);
  assert.deepEqual(writeCallsOf(github), []);
});

test('end-to-end GitHubClient + StaleDraftSweeper: real client REST pagination and pre-write re-read', async () => {
  const now = 1_700_000_000_000;
  const makeResp = (body, headers = {}, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  });
  const rawPr = {
    number: 42,
    title: 'Fork draft PR',
    body: '',
    user: { login: 'external-dev' },
    state: 'open',
    draft: true,
    merged_at: null,
    created_at: iso(T0 - 16 * DAY),
    updated_at: iso(T0 - 16 * DAY),
    html_url: 'https://github.com/org/a/pull/42',
    head: { ref: 'main', sha: SHA_FORK, repo: { full_name: 'external-dev/a' } },
    base: { ref: 'main', repo: { full_name: 'org/a' } },
    labels: [],
  };
  const mutations = [];
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl: async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = new URL(url);
      if (method === 'GET' && u.pathname === '/repos/org/a/pulls') {
        return makeResp([rawPr]);
      }
      if (method === 'GET' && u.pathname === '/repos/org/a/pulls/42') {
        return makeResp(rawPr);
      }
      if (method === 'GET' && u.pathname === '/repos/org/a/issues/42/comments') {
        return makeResp([]);
      }
      if (method === 'GET' && u.pathname === '/repos/org/a/pulls/42/comments') {
        return makeResp([]);
      }
      if (method === 'GET' && u.pathname === '/repos/org/a/pulls/42/reviews') {
        return makeResp([]);
      }
      if (method === 'GET' && u.pathname === '/repos/org/a/pulls/42/commits') {
        return makeResp([
          {
            sha: SHA_FORK,
            commit: {
              message: 'fork commit',
              author: { name: 'Dev', date: iso(T0 - 16 * DAY) },
              committer: { name: 'Dev', date: iso(T0 - 16 * DAY) },
            },
          },
        ]);
      }
      if (method === 'POST' && u.pathname === '/repos/org/a/issues/42/comments') {
        mutations.push(['POST', u.pathname, JSON.parse(init.body)]);
        return makeResp({ id: 99, html_url: 'https://github.com/org/a/pull/42#issuecomment-99' });
      }
      if (method === 'PATCH' && u.pathname === '/repos/org/a/pulls/42') {
        mutations.push(['PATCH', u.pathname, JSON.parse(init.body)]);
        return makeResp({ ...rawPr, state: 'closed' });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    },
  });
  client.installation = {
    token: 'ghs_test',
    exp: now + 120_000,
    permissions: { pull_requests: 'write', issues: 'write' },
  };

  const sweeper = new StaleDraftSweeper({
    github: client,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.closed, 1);
  assert.equal(out.errors, 0);
  assert.equal(mutations.length, 2);
  assert.equal(mutations[0][0], 'POST');
  assert.equal(mutations[1][0], 'PATCH');
  assert.deepEqual(mutations[1][2], { state: 'closed' });
});

test('RFC 8288 Link header: multi-rel tokens (prev next) paginate cleanly; cross-origin and malformed headers fail closed', async () => {
  const origin = 'https://api.github.com';
  assert.equal(
    parseHasNextLink(
      '<https://api.github.com/repos/org/a/issues/7/comments?per_page=100&page=2>; rel="prev next"',
      origin,
    ),
    true,
  );
  assert.equal(
    parseHasNextLink(
      '<https://api.github.com/repos/org/a/issues/7/comments?labels=a,b&page=2>; title="a, b; c"; rel="NEXT prev"',
      origin,
    ),
    true,
  );
  assert.equal(
    parseHasNextLink(
      '<https://api.github.com/repos/org/a/issues/7/comments?per_page=100&page=1>; rel="prev first"',
      origin,
    ),
    false,
  );
  assert.deepEqual(parseLinkHeader('<https://evil.example/next>; rel="next"', origin), {
    present: true,
    valid: false,
    hasNext: false,
    reason: 'invalid_link_header',
  });
  assert.deepEqual(parseLinkHeader('<http://api.github.com/next>; rel="next"', origin), {
    present: true,
    valid: false,
    hasNext: false,
    reason: 'invalid_link_header',
  });
  assert.deepEqual(parseLinkHeader('not-a-link-header', origin), {
    present: true,
    valid: false,
    hasNext: false,
    reason: 'invalid_link_header',
  });

  const now = 1_700_000_000_000;
  const makeResp = (body, headers = {}) => ({
    ok: true,
    status: 200,
    headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  });

  // Live pagination with `rel="prev next"` must NOT stop on page 1
  const multiRelClient = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl: async (url) => {
      if (new URL(url).searchParams.get('page') === '1') {
        return makeResp(
          Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            body: `old-${i}`,
            created_at: iso(T0 - 20 * DAY),
            user: { login: 'u' },
          })),
          {
            link: '<https://api.github.com/repos/org/a/issues/7/comments?per_page=100&page=2>; rel="prev next"',
          },
        );
      }
      return makeResp([
        { id: 101, body: 'page-2-comment', created_at: iso(T0 - DAY), user: { login: 'u' } },
      ]);
    },
  });
  multiRelClient.installation = {
    token: 'ghs_test',
    exp: now + 120_000,
    permissions: { pull_requests: 'write' },
  };
  const multiRes = await multiRelClient.listIssueCommentsAll('org/a', 7);
  assert.equal(multiRes.complete, true);
  assert.equal(multiRes.pages, 2);
  assert.equal(multiRes.items.length, 101);
  assert.equal(multiRes.items[100].body, 'page-2-comment');

  // Cross-origin Link header fails closed with invalid_link_header
  const evilClient = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl: async () =>
      makeResp([{ id: 1, body: 'x', created_at: iso(T0 - 20 * DAY), user: { login: 'u' } }], {
        link: '<https://evil.example/next>; rel="next"',
      }),
  });
  evilClient.installation = {
    token: 'ghs_test',
    exp: now + 120_000,
    permissions: { pull_requests: 'write' },
  };
  const evilRes = await evilClient.listIssueCommentsAll('org/a', 7);
  assert.equal(evilRes.complete, false);
  assert.equal(evilRes.reason, 'invalid_link_header');
  assert.deepEqual(evilRes.items, []);
});

test('GitHubClient: refuses HTTP 307 redirects fail-closed against a live server without forwarding Authorization', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization || null });
    if (req.url?.startsWith('/repos/org/a/pulls')) {
      res.writeHead(307, { location: '/redirected-target' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const now = 1_700_000_000_000;
    const client = new GitHubClient({
      appId: '1',
      installationId: '2',
      privateKeyPem: 'unused',
      apiBase: `http://127.0.0.1:${port}`,
      now: () => now,
    });
    client.installation = {
      token: 'ghs_secret_token',
      exp: now + 120_000,
      permissions: { pull_requests: 'write' },
    };

    await assert.rejects(
      () => client.listPullRequestsAll('org/a'),
      (err) => err.status === 307 && /unexpected redirect refused/i.test(err.message),
    );
    assert.equal(seen.length, 1, 'redirect target must never be requested');
    assert.equal(
      seen.some((r) => r.url === '/redirected-target'),
      false,
      'Authorization header must never be sent to redirected target',
    );

    // End-to-end sweeper fails closed with zero writes when GitHub answers 307
    const sweeper = new StaleDraftSweeper({
      github: client,
      pool: new MemPool(),
      audit: new PoolAudit(new MemPool()),
      config: { enabled: true, repos: ['org/a'] },
      now: () => T0,
    });
    const out = await sweeper.run();
    assert.equal(out.closed, 0);
    assert.equal(out.warned, 0);
    assert.equal(out.errors, 1);
    assert.deepEqual(out.skippedRepos, [{ repo: 'org/a', reason: 'list_pulls_failed' }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fail-closed on missing/null baseRepo and dot/dot-dot repo path segments', async () => {
  // Missing / null / empty baseRepo fails closed
  for (const baseRepo of [null, undefined, '', '   ']) {
    const res = validateDraftIdentity(makePr({ baseRepo }), 'org/a');
    assert.deepEqual(res, { ok: false, reason: 'unknown base repo' });
    assert.equal(evaluateDraft(makePr({ baseRepo }), { now: T0 }).action, null);
  }

  // Sweeper skips draft with baseRepo: null with zero writes
  const github = new PaginatedFakeGitHub();
  github.addPr({ repo: 'org/a', number: 1, baseRepo: null, createdAt: iso(T0 - 20 * DAY) });
  const sweeper = new StaleDraftSweeper({
    github,
    pool: new MemPool(),
    audit: new PoolAudit(new MemPool()),
    config: { enabled: true, repos: ['org/a'] },
    now: () => T0,
  });
  const out = await sweeper.run();
  assert.equal(out.closed, 0);
  assert.equal(out.warned, 0);
  assert.equal(out.skipped, 1);
  assert.deepEqual(writeCallsOf(github), []);

  // Dot and dot-dot path segments rejected in parseRepoSlug, loadConfig, and validateDraftIdentity
  for (const bad of ['../etc', 'org/..', './repo', 'org/.', 'a..b/repo', 'org/a..b']) {
    assert.equal(parseRepoSlug(bad), null, `${bad} must be rejected by parseRepoSlug`);
    assert.throws(
      () => loadConfig({ ...BASE_ENV, STALE_DRAFT_REPOS: bad }),
      ConfigError,
      `${bad} must fail config load`,
    );
    assert.deepEqual(validateDraftIdentity(makePr({ headRepo: bad }), 'org/a'), {
      ok: false,
      reason: 'unknown head repo',
    });
    assert.deepEqual(validateDraftIdentity(makePr({ baseRepo: bad }), 'org/a'), {
      ok: false,
      reason: 'unknown base repo',
    });
  }
});
