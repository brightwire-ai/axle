// Neutral public issue labels (`src:hub`) backed by private `issue_caller_links` mappings.
// Covers non-hub/spoke/hub filing, delegated legacy/new edges, neutralized `affects`,
// coordination comments, closed-issue reads, lazy migration seeding, migration lockout,
// list/discovery merging, store-write fallback, store-read fail-closed behavior, spoke
// label mutation refusal, and PgIssueCallerLinkStore against schema.sql via PGlite.

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { buildRouter } from '../src/app.js';
import { MemIssueCallerLinkStore, PgIssueCallerLinkStore } from '../src/issue-caller-links.js';
import { IssueWatcher, MemIssueWatchStore } from '../src/issue-watch.js';
import { PlatformHubClient } from '../src/platform-repos.js';
import { NEUTRAL_CALLER_LABEL, Repos } from '../src/repos.js';
import { SpokeIssueFiling } from '../src/spoke-issue.js';
import { spokeIssuesTool } from '../src/spoke-issue-contract.js';
import { FakeAudit } from './fakes.js';

const REPO = 'brightwire-ai/axle';
const AUDIT = { audit: 'Hub agent (main)', for: 'hub-agent:main' };

function makeGitHub(initialIssues = {}) {
  const issues = new Map();
  let nextNumber = 100;
  for (const [k, v] of Object.entries(initialIssues)) {
    issues.set(Number(k), {
      number: Number(k),
      title: `issue ${k}`,
      body: 'body',
      state: 'open',
      pullRequest: false,
      labels: [],
      author: 'bot',
      url: `https://github.com/${REPO}/issues/${k}`,
      ...v,
    });
  }
  const calls = [];
  return {
    calls,
    issues,
    async ensureIssueLabel(repo, label, meta) {
      calls.push({ name: 'ensureIssueLabel', repo, label, ...(meta || {}) });
    },
    async createIssue(repo, input) {
      const number = nextNumber++;
      const row = {
        number,
        title: input.title,
        body: input.body,
        state: 'open',
        pullRequest: false,
        labels: [...(input.labels || [])],
        author: 'bot',
        url: `https://github.com/${repo}/issues/${number}`,
      };
      issues.set(number, row);
      calls.push({ name: 'createIssue', repo, ...input, number });
      return { number, url: row.url, state: row.state, labels: [...row.labels] };
    },
    async addIssueLabels(repo, number, labels) {
      calls.push({ name: 'addIssueLabels', repo, number: Number(number), labels: [...labels] });
      const row = issues.get(Number(number));
      if (row) {
        const merged = new Set(row.labels);
        for (const l of labels) merged.add(l);
        row.labels = [...merged];
        return [...row.labels];
      }
      return [...labels];
    },
    async getIssue(repo, number) {
      calls.push({ name: 'getIssue', repo, number: Number(number) });
      const row = issues.get(Number(number));
      if (!row) {
        const err = new Error('not found');
        err.status = 404;
        throw err;
      }
      return { ...row, labels: [...row.labels] };
    },
    async listIssues(repo, query = {}) {
      calls.push({ name: 'listIssues', repo, ...query });
      const wantState = query.state || 'open';
      const wantLabels = Array.isArray(query.labels) ? query.labels : [];
      const rows = [...issues.values()]
        .filter((r) => wantState === 'all' || r.state === wantState)
        .filter((r) => wantLabels.every((lbl) => r.labels.includes(lbl)))
        .sort((a, b) => b.number - a.number);
      const page = Number(query.page) || 1;
      const perPage = Number(query.perPage) || 30;
      const start = (page - 1) * perPage;
      return rows.slice(start, start + perPage).map((r) => ({ ...r, labels: [...r.labels] }));
    },
    async listIssueComments(repo, number) {
      calls.push({ name: 'listIssueComments', repo, number: Number(number) });
      return [{ id: 1, body: 'hello', author: 'maintainer' }];
    },
    async listIssueEvents(repo, number) {
      calls.push({ name: 'listIssueEvents', repo, number: Number(number) });
      return [{ id: 1, event: 'labeled' }];
    },
    async createIssueComment(repo, number, body) {
      calls.push({ name: 'createIssueComment', repo, number: Number(number), body });
      return { id: 500, url: `https://github.com/${repo}/issues/${number}#issuecomment-500` };
    },
    async getRepoLabel(repo, name) {
      calls.push({ name: 'getRepoLabel', repo, label: name });
      const known = ['bug', 'docs', NEUTRAL_CALLER_LABEL, 'from:acme', 'affects:alpha'];
      const hit = known.find((l) => l.toLowerCase() === String(name).toLowerCase());
      return hit ? { name: hit } : null;
    },
  };
}

function makeRepos({
  github = makeGitHub(),
  links = new MemIssueCallerLinkStore(),
  audit = new FakeAudit(),
  config = {},
} = {}) {
  const repos = new Repos({
    github,
    audit,
    issueCallerLinks: links,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: [REPO],
      issueFrom: 'hub',
      hubSlug: 'hub',
      platformCallers: { 101: 'acme', 102: 'alpha', 103: 'beta' },
      issueCommentCallers: ['hub', 'acme', 'alpha', 'beta'],
      ...config,
    },
  });
  return { repos, github, links, audit };
}

test('non-hub local filing and spoke filing apply src:hub and record private links; hub filing keeps from:hub', async () => {
  // Non-hub local filing.
  const nonHub = makeRepos({ config: { issueFrom: 'acme' } });
  const filed = await nonHub.repos.createIssue({
    repo: 'axle',
    title: 'non-hub issue',
    body: 'details',
    labels: ['bug'],
    actor: 'hub-agent:main',
    audit: AUDIT,
  });
  assert.deepEqual(filed.labels, ['bug', NEUTRAL_CALLER_LABEL]);
  assert.equal(
    nonHub.github.calls.some((c) => c.name === 'ensureIssueLabel' && c.label === 'from:acme'),
    false,
  );
  assert.deepEqual(await nonHub.links.callersForIssue(REPO, filed.number, { relation: 'from' }), [
    'acme',
  ]);
  assert.equal(await nonHub.links.isMigrated(REPO, filed.number), true);

  // Spoke filing.
  const hub = makeRepos();
  const spokeFiled = await hub.repos.createIssue({
    repo: 'axle',
    title: 'spoke issue',
    body: 'details',
    actor: 'tenant:alpha/main',
    audit: { audit: 'spoke alpha', for: 'alpha' },
    spoke: { slug: 'alpha', persona: 'main' },
  });
  assert.deepEqual(spokeFiled.labels, [NEUTRAL_CALLER_LABEL]);
  assert.equal(
    hub.github.calls.some((c) => c.name === 'ensureIssueLabel' && c.label === 'from:alpha'),
    false,
  );
  assert.deepEqual(await hub.links.callersForIssue(REPO, spokeFiled.number, { relation: 'from' }), [
    'alpha',
  ]);
  assert.equal(await hub.links.isMigrated(REPO, spokeFiled.number), true);

  // Hub filing keeps from:hub (and affects:hub when affects is hub).
  const hubFiled = await hub.repos.createIssue({
    repo: 'axle',
    title: 'hub issue',
    body: 'details',
    labels: ['bug'],
    affects: 'hub',
    actor: 'hub-agent:main',
    audit: AUDIT,
  });
  assert.deepEqual(hubFiled.labels, ['bug', 'from:hub', 'affects:hub']);
  assert.deepEqual(await hub.links.linksForIssue(REPO, hubFiled.number), []);
  assert.equal(await hub.links.isMigrated(REPO, hubFiled.number), false);
});

test('hub filing with non-hub affects hides affects label and records it privately', async () => {
  const { repos, github, links } = makeRepos();
  const filed = await repos.createIssue({
    repo: 'axle',
    title: 'waiting on acme',
    body: 'details',
    labels: ['bug'],
    affects: 'acme',
    actor: 'hub-agent:main',
    audit: AUDIT,
  });
  assert.deepEqual(filed.labels, ['bug', 'from:hub', NEUTRAL_CALLER_LABEL]);
  assert.equal(
    github.calls.some((c) => c.name === 'ensureIssueLabel' && c.label === 'affects:acme'),
    false,
  );
  assert.deepEqual(await links.callersForIssue(REPO, filed.number, { relation: 'affects' }), [
    'acme',
  ]);

  // Both hub (via from:hub) and acme (via src:hub + private affects link) can comment.
  const hubComment = await repos.issueComment({
    repo: 'axle',
    number: filed.number,
    body: 'hub update',
    actor: 'hub-agent:main',
    audit: AUDIT,
  });
  assert.equal(hubComment.id, 500);
  const acmeComment = await repos.acceptDelegatedComment({
    repo: 'axle',
    number: filed.number,
    body: 'acme update',
    caller: 'acme',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.equal(acmeComment.id, 500);
});

test('acceptDelegatedIssue strips legacy labels from older edges and accepts src:hub from newer edges', async () => {
  const { repos, github, links } = makeRepos();

  // Older edge sends legacy from:acme and affects:alpha.
  const legacyEdge = await repos.acceptDelegatedIssue({
    repo: 'axle',
    title: 'from older edge',
    body: 'details',
    labels: ['bug', 'from:acme', 'affects:alpha'],
    caller: 'acme',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.deepEqual(legacyEdge.labels, ['bug', NEUTRAL_CALLER_LABEL]);
  assert.equal(
    github.calls.some(
      (c) =>
        c.name === 'ensureIssueLabel' && (c.label === 'from:acme' || c.label === 'affects:alpha'),
    ),
    false,
  );
  assert.deepEqual(await links.callersForIssue(REPO, legacyEdge.number, { relation: 'from' }), [
    'acme',
  ]);
  assert.deepEqual(await links.callersForIssue(REPO, legacyEdge.number, { relation: 'affects' }), [
    'alpha',
  ]);

  // Newer edge sends src:hub and affects in body.
  const newEdge = await repos.acceptDelegatedIssue({
    repo: 'axle',
    title: 'from newer edge',
    body: 'details',
    labels: ['bug', NEUTRAL_CALLER_LABEL],
    caller: 'acme',
    affects: 'alpha',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.deepEqual(newEdge.labels, ['bug', NEUTRAL_CALLER_LABEL]);
  assert.deepEqual(await links.callersForIssue(REPO, newEdge.number, { relation: 'from' }), [
    'acme',
  ]);
  assert.deepEqual(await links.callersForIssue(REPO, newEdge.number, { relation: 'affects' }), [
    'alpha',
  ]);

  // Newer edge with affects: 'hub' keeps generic affects:hub publicly.
  const affectsHub = await repos.acceptDelegatedIssue({
    repo: 'axle',
    title: 'needs hub',
    body: 'details',
    labels: [NEUTRAL_CALLER_LABEL],
    caller: 'acme',
    affects: 'hub',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.deepEqual(affectsHub.labels, [NEUTRAL_CALLER_LABEL, 'affects:hub']);

  // Conflicting affects field and label is refused.
  await assert.rejects(
    () =>
      repos.acceptDelegatedIssue({
        repo: 'axle',
        title: 'conflict',
        body: 'details',
        labels: [NEUTRAL_CALLER_LABEL, 'affects:alpha'],
        caller: 'acme',
        affects: 'beta',
        actor: 'platform-edge:acme',
        edge: 'acme',
      }),
    (e) => e.status === 400 && /conflicts/.test(e.message),
  );
});

test('comment and closed-issue reads authorize linked callers on src:hub issues and refuse others', async () => {
  const github = makeGitHub({
    10: { state: 'closed', labels: ['bug', NEUTRAL_CALLER_LABEL] },
  });
  const links = new MemIssueCallerLinkStore();
  await links.link({
    repo: REPO,
    issueNumber: 10,
    caller: 'acme',
    relation: 'from',
    source: 'filed',
  });
  await links.link({
    repo: REPO,
    issueNumber: 10,
    caller: 'alpha',
    relation: 'affects',
    source: 'filed',
  });
  await links.markMigrated(REPO, 10);
  const { repos } = makeRepos({ github, links });

  // Comments allowed for from & affects callers, refused for beta.
  const c1 = await repos.acceptDelegatedComment({
    repo: 'axle',
    number: 10,
    body: 'filer note',
    caller: 'acme',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.equal(c1.id, 500);
  const c2 = await repos.acceptDelegatedComment({
    repo: 'axle',
    number: 10,
    body: 'affected note',
    caller: 'alpha',
    actor: 'platform-edge:alpha',
    edge: 'alpha',
  });
  assert.equal(c2.id, 500);
  await assert.rejects(
    () =>
      repos.acceptDelegatedComment({
        repo: 'axle',
        number: 10,
        body: 'nope',
        caller: 'beta',
        actor: 'platform-edge:beta',
        edge: 'beta',
      }),
    (e) => e.status === 403,
  );

  // Closed-issue reads: issue, issueComments, issueEvents, spokeVisibleIssue.
  for (const allowed of ['acme', 'alpha']) {
    const read = await repos.issue({
      repo: 'axle',
      number: 10,
      owner: allowed,
      actor: `platform-edge:${allowed}`,
      forcePlatform: true,
    });
    assert.equal(read.number, 10);
    const comments = await repos.issueComments({
      repo: 'axle',
      number: 10,
      owner: allowed,
      actor: `platform-edge:${allowed}`,
      forcePlatform: true,
    });
    assert.equal(comments.count, 1);
    const events = await repos.issueEvents({
      repo: 'axle',
      number: 10,
      owner: allowed,
      actor: `platform-edge:${allowed}`,
      forcePlatform: true,
    });
    assert.equal(events.count, 1);
    const spokeSeen = await repos.spokeVisibleIssue(REPO, 10, allowed);
    assert.equal(spokeSeen.number, 10);
  }

  for (const run of [
    () =>
      repos.issue({
        repo: 'axle',
        number: 10,
        owner: 'beta',
        actor: 'platform-edge:beta',
        forcePlatform: true,
      }),
    () =>
      repos.issueComments({
        repo: 'axle',
        number: 10,
        owner: 'beta',
        actor: 'platform-edge:beta',
        forcePlatform: true,
      }),
    () =>
      repos.issueEvents({
        repo: 'axle',
        number: 10,
        owner: 'beta',
        actor: 'platform-edge:beta',
        forcePlatform: true,
      }),
    () => repos.spokeVisibleIssue(REPO, 10, 'beta'),
  ]) {
    await assert.rejects(run, (e) => e.status === 403);
  }
});

test('legacy issue lazily seeds links and enforces migration lockout once legacy label is removed', async () => {
  const github = makeGitHub({
    20: { state: 'closed', labels: ['bug', 'from:acme', 'from:hub'] },
  });
  const { repos, links } = makeRepos({ github });

  // Legacy-labeled issue authorizes acme and lazily seeds source='legacy'.
  const read1 = await repos.issue({
    repo: 'axle',
    number: 20,
    owner: 'acme',
    actor: 'platform-edge:acme',
    forcePlatform: true,
  });
  assert.equal(read1.number, 20);
  const seeded = await links.linksForIssue(REPO, 20);
  assert.deepEqual(
    seeded.map((l) => ({ caller: l.caller, relation: l.relation, source: l.source })),
    [{ caller: 'acme', relation: 'from', source: 'legacy' }],
  );
  assert.equal(await links.isMigrated(REPO, 20), false);

  // Removing legacy label WITHOUT src:hub does NOT mark migrated (conservative).
  github.issues.get(20).labels = ['bug', 'from:hub'];
  await assert.rejects(
    () =>
      repos.issue({
        repo: 'axle',
        number: 20,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );
  assert.equal(await links.isMigrated(REPO, 20), false);

  // Adding src:hub while legacy label is STILL present does NOT mark migrated.
  github.issues.get(20).labels = ['bug', 'from:acme', 'from:hub', NEUTRAL_CALLER_LABEL];
  await repos.issue({
    repo: 'axle',
    number: 20,
    owner: 'acme',
    actor: 'platform-edge:acme',
    forcePlatform: true,
  });
  assert.equal(await links.isMigrated(REPO, 20), false);

  // Removing legacy label while src:hub IS present keeps acme authorized AND marks migrated.
  github.issues.get(20).labels = ['bug', 'from:hub', NEUTRAL_CALLER_LABEL];
  const afterMigrate = await repos.issue({
    repo: 'axle',
    number: 20,
    owner: 'acme',
    actor: 'platform-edge:acme',
    forcePlatform: true,
  });
  assert.equal(afterMigrate.number, 20);
  assert.equal(await links.isMigrated(REPO, 20), true);

  // Generic from:hub still authorizes hub after migration.
  const hubRead = await repos.issue({
    repo: 'axle',
    number: 20,
    owner: 'hub',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.equal(hubRead.number, 20);

  // Re-adding a legacy label for beta alongside src:hub does NOT grant beta access or seed beta.
  github.issues.get(20).labels = ['bug', 'from:hub', NEUTRAL_CALLER_LABEL, 'from:beta'];
  await assert.rejects(
    () =>
      repos.issue({
        repo: 'axle',
        number: 20,
        owner: 'beta',
        actor: 'platform-edge:beta',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );
  assert.deepEqual(await links.callersForIssue(REPO, 20), ['acme']);

  // Removing src:hub and re-adding from:acme after migration does NOT grant access via legacy label.
  github.issues.get(20).labels = ['bug', 'from:acme'];
  await assert.rejects(
    () =>
      repos.issue({
        repo: 'axle',
        number: 20,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );
});

test('list filters and issueWatcher.discover merge legacy and neutral linked issues with dedupe and lockout', async () => {
  const github = makeGitHub({
    31: { state: 'open', labels: ['from:acme'] },
    32: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
    33: { state: 'open', labels: [NEUTRAL_CALLER_LABEL, 'from:acme'] }, // migrated conflict: linked to beta only
    34: { state: 'open', labels: ['from:acme', NEUTRAL_CALLER_LABEL] }, // unmigrated + linked affects:alpha
    35: { state: 'open', labels: ['from:hub'] },
    36: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] }, // linked from:hub
    37: { state: 'open', labels: ['from:beta'] },
  });
  const links = new MemIssueCallerLinkStore();
  await links.link({
    repo: REPO,
    issueNumber: 32,
    caller: 'acme',
    relation: 'from',
    source: 'filed',
  });
  await links.markMigrated(REPO, 32);
  await links.link({
    repo: REPO,
    issueNumber: 33,
    caller: 'beta',
    relation: 'from',
    source: 'filed',
  });
  await links.markMigrated(REPO, 33);
  await links.link({
    repo: REPO,
    issueNumber: 34,
    caller: 'alpha',
    relation: 'affects',
    source: 'filed',
  });
  await links.link({
    repo: REPO,
    issueNumber: 36,
    caller: 'hub',
    relation: 'from',
    source: 'filed',
  });

  const { repos } = makeRepos({ github, links });

  // from=acme returns legacy #31, neutral #32, and dual #34 (excludes migrated #33!).
  const acmeList = await repos.issues({
    repo: 'axle',
    from: 'acme',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    acmeList.issues.map((i) => i.number),
    [34, 32, 31],
  );
  // Legacy #31 was lazily seeded while listed.
  assert.deepEqual(await links.callersForIssue(REPO, 31, { relation: 'from' }), ['acme']);

  // Combined from=acme & affects=alpha finds #34 even though affects:alpha is only a private link.
  const combined = await repos.issues({
    repo: 'axle',
    from: 'acme',
    affects: 'alpha',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    combined.issues.map((i) => i.number),
    [34],
  );

  // from=hub returns both legacy from:hub (#35) and linked src:hub (#36).
  const hubList = await repos.issues({
    repo: 'axle',
    from: 'hub',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    hubList.issues.map((i) => i.number),
    [36, 35],
  );

  // Pagination over merged results.
  const page2 = await repos.issues({
    repo: 'axle',
    from: 'acme',
    page: 2,
    perPage: 2,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    page2.issues.map((i) => i.number),
    [31],
  );
  assert.equal(page2.hasNext, false);

  // IssueWatcher.discover() picks up both neutral linked and legacy issues for acme.
  const edgeView = makeRepos({ github, links, config: { issueFrom: 'acme' } }).repos;
  const watchStore = new MemIssueWatchStore();
  const watcher = new IssueWatcher({ store: watchStore, repos: edgeView });
  const discovered = await watcher.discover();
  assert.equal(discovered, 3);
  const watchedNums = (await watchStore.list({ includeClosed: true }))
    .map((w) => w.issueNumber)
    .sort((a, b) => a - b);
  assert.deepEqual(watchedNums, [31, 32, 34]);
});

test('link write failure falls back to legacy labels; store read failure fails closed for non-hub access', async () => {
  const failingWriteStore = {
    async link() {
      throw new Error('db write down');
    },
    async markMigrated() {
      throw new Error('db write down');
    },
  };

  // createIssue fallback.
  const local = makeRepos({ links: failingWriteStore, config: { issueFrom: 'acme' } });
  const created = await local.repos.createIssue({
    repo: 'axle',
    title: 'fallback local',
    body: 'details',
    labels: ['bug'],
    affects: 'alpha',
    actor: 'hub-agent:main',
    audit: AUDIT,
  });
  assert.equal(created.labels.includes(NEUTRAL_CALLER_LABEL), true);
  assert.equal(created.labels.includes('from:acme'), true);
  assert.equal(created.labels.includes('affects:alpha'), true);

  // acceptDelegatedIssue fallback.
  const hub = makeRepos({ links: failingWriteStore });
  const delegated = await hub.repos.acceptDelegatedIssue({
    repo: 'axle',
    title: 'fallback delegated',
    body: 'details',
    labels: ['bug', NEUTRAL_CALLER_LABEL],
    caller: 'acme',
    affects: 'alpha',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.equal(delegated.labels.includes(NEUTRAL_CALLER_LABEL), true);
  assert.equal(delegated.labels.includes('from:acme'), true);
  assert.equal(delegated.labels.includes('affects:alpha'), true);

  // Store read failure during auth fails closed for both legacy non-hub and src:hub,
  // while generic from:hub / affects:hub remain authorized.
  const failingReadStore = {
    async isMigrated() {
      throw new Error('db read down');
    },
    async linksForIssue() {
      throw new Error('db read down');
    },
  };
  const gh = makeGitHub({
    40: { state: 'closed', labels: ['from:acme'] },
    41: { state: 'closed', labels: [NEUTRAL_CALLER_LABEL] },
    42: { state: 'closed', labels: ['from:hub', 'affects:hub', 'from:acme'] },
  });
  const readTest = makeRepos({ github: gh, links: failingReadStore });
  for (const num of [40, 41, 42]) {
    await assert.rejects(
      () =>
        readTest.repos.issue({
          repo: 'axle',
          number: num,
          owner: 'acme',
          actor: 'platform-edge:acme',
          forcePlatform: true,
        }),
      (e) => e.status === 403,
    );
  }
  const hubRead = await readTest.repos.issue({
    repo: 'axle',
    number: 42,
    owner: 'hub',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.equal(hubRead.number, 42);
});

test('spokes cannot add or remove src:hub and callers cannot pass src:hub at filing', async () => {
  const { repos } = makeRepos();
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: [NEUTRAL_CALLER_LABEL],
        actor: 'hub-agent:main',
        audit: AUDIT,
      }),
    (e) => e.status === 400 && /applied by the platform/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.spokeSetLabels({
        slug: 'acme',
        number: 1,
        add: [NEUTRAL_CALLER_LABEL],
        actor: 'tenant:acme',
        audit: { audit: 'spoke acme', for: 'acme' },
      }),
    (e) => e.status === 403 && /src:hub/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.spokeSetLabels({
        slug: 'acme',
        number: 1,
        remove: [NEUTRAL_CALLER_LABEL],
        actor: 'tenant:acme',
        audit: { audit: 'spoke acme', for: 'acme' },
      }),
    (e) => e.status === 403 && /src:hub/.test(e.message),
  );
});

test('PgIssueCallerLinkStore works against schema.sql via PGlite', async () => {
  const db = new PGlite();
  try {
    const ddl = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
    await db.exec(ddl);
    await db.exec(ddl); // idempotent re-run

    const store = new PgIssueCallerLinkStore(db);
    await store.link({
      repo: 'Brightwire-AI/Axle',
      issueNumber: 77,
      caller: 'Acme',
      relation: 'from',
      source: 'filed',
    });
    // Legacy upsert must not downgrade source='filed'.
    const kept = await store.link({
      repo: REPO,
      issueNumber: 77,
      caller: 'acme',
      relation: 'from',
      source: 'legacy',
    });
    assert.equal(kept.source, 'filed');

    await store.link({
      repo: REPO,
      issueNumber: 77,
      caller: 'alpha',
      relation: 'affects',
      source: 'legacy',
    });
    await store.link({
      repo: REPO,
      issueNumber: 88,
      caller: 'acme',
      relation: 'from',
      source: 'legacy',
    });

    assert.deepEqual(await store.callersForIssue(REPO, 77, { relation: 'from' }), ['acme']);
    assert.deepEqual(await store.callersForIssue(REPO, 77, { relation: 'affects' }), ['alpha']);
    assert.deepEqual(await store.issuesForCaller(REPO, 'acme', { relation: 'from' }), [88, 77]);

    assert.equal(await store.isMigrated(REPO, 77), false);
    await store.markMigrated(REPO, 77);
    await store.markMigrated(REPO, 77); // idempotent
    assert.equal(await store.isMigrated(REPO, 77), true);
    assert.deepEqual(await store.migratedIssues(REPO, [77, 88]), new Set([77]));
    assert.deepEqual(await store.migratedIssues(REPO, []), new Set());
  } finally {
    await db.close();
  }
});

test('fail closed: migrated issue with re-added legacy label, lazy-seed failure, unmigrated affirmative allow, no-store semantics, and filtered 503', async () => {
  // 1. Migrated issue with re-added legacy label during store read failure denies all closed reads and comments.
  const gh = makeGitHub({
    201: { state: 'closed', labels: ['bug', NEUTRAL_CALLER_LABEL, 'from:acme', 'from:hub'] },
    202: { state: 'closed', labels: ['bug', 'from:acme'] },
    203: { state: 'closed', labels: ['bug', NEUTRAL_CALLER_LABEL] },
  });
  const mem = new MemIssueCallerLinkStore();
  await mem.link({
    repo: REPO,
    issueNumber: 201,
    caller: 'beta',
    relation: 'from',
    source: 'filed',
  });
  await mem.markMigrated(REPO, 201);

  let down = true;
  const flakyStore = {
    async isMigrated(repo, num) {
      if (down) throw new Error('db down');
      return mem.isMigrated(repo, num);
    },
    async linksForIssue(repo, num, opts) {
      if (down) throw new Error('db down');
      return mem.linksForIssue(repo, num, opts);
    },
    async link(input) {
      if (down) throw new Error('db down');
      return mem.link(input);
    },
    async markMigrated(repo, num) {
      if (down) throw new Error('db down');
      return mem.markMigrated(repo, num);
    },
    async issuesForCaller(repo, caller, opts) {
      if (down) throw new Error('db down');
      return mem.issuesForCaller(repo, caller, opts);
    },
  };
  const { repos } = makeRepos({ github: gh, links: flakyStore });

  for (const fn of [
    () =>
      repos.issue({
        repo: 'axle',
        number: 201,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    () =>
      repos.issueComments({
        repo: 'axle',
        number: 201,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    () =>
      repos.issueEvents({
        repo: 'axle',
        number: 201,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    () => repos.spokeVisibleIssue(REPO, 201, 'acme'),
    () =>
      repos.acceptDelegatedComment({
        repo: 'axle',
        number: 201,
        body: 'attempt',
        caller: 'acme',
        actor: 'platform-edge:acme',
        edge: 'acme',
      }),
  ]) {
    await assert.rejects(fn, (e) => e.status === 403);
  }
  // Generic from:hub still succeeds on #201 while store is down.
  assert.equal(
    (
      await repos.issue({
        repo: 'axle',
        number: 201,
        owner: 'hub',
        actor: 'hub-agent:main',
        forcePlatform: true,
      })
    ).number,
    201,
  );

  // Store recovers: #202 is affirmatively unmigrated -> legacy label grants access; #201 remains locked out for acme.
  down = false;
  assert.equal(
    (
      await repos.issue({
        repo: 'axle',
        number: 202,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      })
    ).number,
    202,
  );
  await assert.rejects(
    () =>
      repos.issue({
        repo: 'axle',
        number: 201,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );

  // 2. Lazy-seeding write failure denies non-hub access even when reads succeed.
  const writeFailStore = {
    async isMigrated() {
      return false;
    },
    async linksForIssue() {
      return [];
    },
    async link() {
      throw new Error('readonly replica');
    },
    async markMigrated() {
      throw new Error('readonly replica');
    },
  };
  const writeFail = makeRepos({ github: gh, links: writeFailStore });
  await assert.rejects(
    () =>
      writeFail.repos.issue({
        repo: 'axle',
        number: 202,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );

  // 3. No store wired: legacy without src:hub allowed; src:hub alone or with legacy denied for non-hub; hub allowed.
  const noStoreGh = makeGitHub({
    301: { state: 'closed', labels: ['from:acme'] },
    302: { state: 'closed', labels: [NEUTRAL_CALLER_LABEL] },
    303: { state: 'closed', labels: [NEUTRAL_CALLER_LABEL, 'from:acme', 'from:hub'] },
    304: { state: 'open', labels: ['from:acme'] },
    305: { state: 'open', labels: [NEUTRAL_CALLER_LABEL, 'from:acme'] },
  });
  const noStoreRepos = new Repos({
    github: noStoreGh,
    audit: new FakeAudit(),
    issueCallerLinks: null,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: [REPO],
      issueFrom: 'hub',
      hubSlug: 'hub',
      platformCallers: { 101: 'acme' },
      issueCommentCallers: ['hub', 'acme'],
    },
  });
  assert.equal(
    (
      await noStoreRepos.issue({
        repo: 'axle',
        number: 301,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      })
    ).number,
    301,
  );
  for (const num of [302, 303]) {
    await assert.rejects(
      () =>
        noStoreRepos.issue({
          repo: 'axle',
          number: num,
          owner: 'acme',
          actor: 'platform-edge:acme',
          forcePlatform: true,
        }),
      (e) => e.status === 403,
    );
  }
  assert.equal(
    (
      await noStoreRepos.issue({
        repo: 'axle',
        number: 303,
        owner: 'hub',
        actor: 'hub-agent:main',
        forcePlatform: true,
      })
    ).number,
    303,
  );
  const noStoreFiltered = await noStoreRepos.issues({
    repo: 'axle',
    from: 'acme',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    noStoreFiltered.issues.map((i) => i.number),
    [304],
  );

  // 4. Filtered repos.issues() fails closed with 503 when issuesForCaller fails OR mid-scan callerRelations fails; unfiltered succeeds.
  const listGh = makeGitHub({
    401: { state: 'open', labels: ['from:acme'] },
    402: { state: 'open', labels: ['bug'] },
  });
  const listDown = makeRepos({
    github: listGh,
    links: {
      async issuesForCaller() {
        throw new Error('db down');
      },
      async isMigrated() {
        throw new Error('db down');
      },
      async linksForIssue() {
        throw new Error('db down');
      },
    },
  });
  await assert.rejects(
    () =>
      listDown.repos.issues({
        repo: 'axle',
        from: 'acme',
        actor: 'hub-agent:main',
        forcePlatform: true,
      }),
    (e) => e.status === 503,
  );
  const unfiltered = await listDown.repos.issues({
    repo: 'axle',
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    unfiltered.issues.map((i) => i.number),
    [402, 401],
  );

  const midScanFail = makeRepos({
    github: listGh,
    links: {
      async issuesForCaller() {
        return [];
      },
      async isMigrated() {
        throw new Error('connection reset mid-scan');
      },
      async linksForIssue() {
        throw new Error('connection reset mid-scan');
      },
    },
  });
  await assert.rejects(
    () =>
      midScanFail.repos.issues({
        repo: 'axle',
        from: 'acme',
        actor: 'hub-agent:main',
        forcePlatform: true,
      }),
    (e) => e.status === 503,
  );
});

test('cursor pagination retrieves >500 matching and sparse issues exactly once without rescanning pages', async () => {
  // 1. 560 matching issues mixing neutral, legacy, and dual-labeled issues with non-aligned perPage=37.
  const issues = {};
  const links = new MemIssueCallerLinkStore();
  const expected = [];
  for (let n = 1; n <= 560; n++) {
    expected.push(n);
    if (n % 3 === 0) {
      issues[n] = { state: 'open', labels: [NEUTRAL_CALLER_LABEL] };
      await links.link({
        repo: REPO,
        issueNumber: n,
        caller: 'acme',
        relation: 'from',
        source: 'filed',
      });
      await links.markMigrated(REPO, n);
    } else if (n % 3 === 1) {
      issues[n] = { state: 'open', labels: ['from:acme'] };
    } else {
      issues[n] = { state: 'open', labels: [NEUTRAL_CALLER_LABEL, 'from:acme'] };
    }
  }
  expected.sort((a, b) => b - a);
  const gh = makeGitHub(issues);
  const { repos } = makeRepos({ github: gh, links });

  const collected = [];
  let cursor = null;
  let pages = 0;
  let last = null;
  while (true) {
    const res = await repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: 37,
      ...(cursor ? { cursor } : { page: 1 }),
      actor: 'hub-agent:main',
      forcePlatform: true,
    });
    pages += 1;
    last = res;
    collected.push(...res.issues.map((i) => i.number));
    if (!res.hasNext) break;
    assert.ok(typeof res.nextCursor === 'string' && res.nextCursor.length > 0);
    cursor = res.nextCursor;
    assert.ok(pages < 40, 'pagination must terminate cleanly');
  }
  assert.equal(last.hasNext, false);
  assert.equal(last.nextCursor, null);
  assert.equal(last.truncated, false);
  assert.deepEqual(collected, expected);
  assert.equal(new Set(collected).size, 560);

  // Verify cursor advances monotonically across pages and never restarts from an earlier page.
  const neutralPages = gh.calls
    .filter((c) => c.name === 'listIssues' && c.labels?.includes(NEUTRAL_CALLER_LABEL))
    .map((c) => c.page);
  assert.ok(Math.max(...neutralPages) >= 4);
  for (let i = 1; i < neutralPages.length; i++) {
    assert.ok(
      neutralPages[i] >= neutralPages[i - 1],
      `neutral page went backwards: ${neutralPages.join(',')}`,
    );
  }

  // 2. Sparse >500 non-matching src:hub issues before a match on GitHub page 7.
  const sparse = {};
  const sparseLinks = new MemIssueCallerLinkStore();
  for (let n = 1; n <= 650; n++) {
    sparse[n] = { state: 'open', labels: [NEUTRAL_CALLER_LABEL] };
    await sparseLinks.link({
      repo: REPO,
      issueNumber: n,
      caller: n === 10 ? 'acme' : 'beta',
      relation: 'from',
      source: 'filed',
    });
    await sparseLinks.markMigrated(REPO, n);
  }
  const sparseGh = makeGitHub(sparse);
  const sparseRepos = makeRepos({ github: sparseGh, links: sparseLinks }).repos;
  const first = await sparseRepos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  // The initial page-number request fills its page, so a later numeric page cannot skip matches.
  assert.deepEqual(
    first.issues.map((i) => i.number),
    [10],
  );
  assert.equal(first.hasNext, false);
  assert.equal(first.nextCursor, null);
  const firstNeutralPages = sparseGh.calls
    .filter((c) => c.name === 'listIssues' && c.labels?.includes(NEUTRAL_CALLER_LABEL))
    .map((c) => c.page);
  assert.deepEqual(firstNeutralPages, [1, 2, 3, 4, 5, 6, 7]);

  sparseGh.calls.length = 0;
  // Cursor continuations remain bounded: start after an early match and cross a long
  // stretch of non-matching issues.
  sparse[650] = { state: 'open', labels: [NEUTRAL_CALLER_LABEL] };
  await sparseLinks.link({
    repo: REPO,
    issueNumber: 650,
    caller: 'acme',
    relation: 'from',
    source: 'filed',
  });
  const freshGh = makeGitHub(sparse);
  const fresh = makeRepos({ github: freshGh, links: sparseLinks }).repos;
  const head = await fresh.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 1,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    head.issues.map((i) => i.number),
    [650],
  );
  assert.ok(head.nextCursor);
  freshGh.calls.length = 0;
  const second = await fresh.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    cursor: head.nextCursor,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(second.issues, []);
  assert.equal(second.hasNext, true);
  assert.ok(second.nextCursor);
  const secondNeutralPages = freshGh.calls
    .filter((c) => c.name === 'listIssues' && c.labels?.includes(NEUTRAL_CALLER_LABEL))
    .map((c) => c.page);
  assert.deepEqual(secondNeutralPages, [2, 3, 4, 5, 6]);
  freshGh.calls.length = 0;
  const third = await fresh.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    cursor: second.nextCursor,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    third.issues.map((i) => i.number),
    [10],
  );
  assert.equal(third.hasNext, false);
  assert.equal(third.nextCursor, null);
  assert.equal(third.truncated, false);
  const thirdNeutralPages = freshGh.calls
    .filter((c) => c.name === 'listIssues' && c.labels?.includes(NEUTRAL_CALLER_LABEL))
    .map((c) => c.page);
  assert.deepEqual(thirdNeutralPages, [7]);
});

test('cursor stops explicitly at GitHub 100-page cap without repeating page 100', async () => {
  const seenPages = [];
  const gh = {
    calls: [],
    async listIssues(_repo, query = {}) {
      const p = Number(query.page) || 1;
      const per = Number(query.perPage) || 100;
      seenPages.push(p);
      assert.ok(p <= 100, `must not request page > 100 (got ${p})`);
      if (Array.isArray(query.labels) && query.labels.includes('from:acme')) {
        return Array.from({ length: per }, (_, i) => ({
          number: 20_000 - (p - 1) * per - i,
          title: 't',
          body: 'b',
          state: 'open',
          pullRequest: false,
          labels: ['from:acme'],
        }));
      }
      return [];
    },
  };
  const links = new MemIssueCallerLinkStore();
  const { repos } = makeRepos({ github: gh, links });

  // Jump near page 96 using a valid filter-bound cursor to exercise the 100-page boundary cleanly.
  const filterHash = createHash('sha256')
    .update(
      JSON.stringify({
        repo: REPO,
        state: 'open',
        restricted: true,
        from: 'acme',
        affects: '',
        label: '',
      }),
    )
    .digest('hex')
    .slice(0, 24);
  let cursor = Buffer.from(
    JSON.stringify({
      v: 1,
      f: filterHash,
      lp: 96,
      lo: 0,
      ld: 0,
      lc: 0,
      np: 0,
      no: 0,
      nd: 1,
      nc: 0,
    }),
    'utf8',
  ).toString('base64url');

  const res = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 100,
    cursor,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.equal(res.count, 100);
  assert.equal(res.hasNext, true);
  assert.ok(res.nextCursor);

  let last = res;
  for (let i = 0; i < 6 && last.hasNext; i++) {
    cursor = last.nextCursor;
    last = await repos.issues({
      repo: 'axle',
      from: 'acme',
      perPage: 100,
      cursor,
      actor: 'hub-agent:main',
      forcePlatform: true,
    });
  }
  assert.equal(last.hasNext, false);
  assert.equal(last.nextCursor, null);
  assert.equal(last.truncated, true);
  assert.equal(seenPages.filter((p) => p === 100).length, 1);
  assert.equal(seenPages.includes(101), false);
});

test('invalid cursors are rejected with 400 and cursors never grant access after revocation', async () => {
  const gh = makeGitHub({
    501: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
    502: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
    503: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
  });
  const links = new MemIssueCallerLinkStore();
  for (const n of [501, 502, 503]) {
    await links.link({
      repo: REPO,
      issueNumber: n,
      caller: 'acme',
      relation: 'from',
      source: 'filed',
    });
    await links.markMigrated(REPO, n);
  }
  const { repos } = makeRepos({ github: gh, links });
  const first = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 1,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.equal(first.hasNext, true);
  const validCursor = first.nextCursor;

  const filterHash = createHash('sha256')
    .update(
      JSON.stringify({
        repo: REPO,
        state: 'open',
        restricted: true,
        from: 'acme',
        affects: '',
        label: '',
      }),
    )
    .digest('hex')
    .slice(0, 24);
  const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const badCursors = [
    'not-valid-base64!',
    'a'.repeat(513),
    enc({ v: 1, f: filterHash, lp: 101, lo: 0, ld: 0, lc: 0, np: 0, no: 0, nd: 1, nc: 0 }),
    enc({ v: 1, f: filterHash, lp: 0, lo: 0, ld: 0, lc: 0, np: 0, no: 0, nd: 1, nc: 0 }),
    enc({ v: 1, f: filterHash, lp: 1, lo: -1, ld: 0, lc: 0, np: 0, no: 0, nd: 1, nc: 0 }),
    enc({ v: 1, f: filterHash, lp: 1, lo: 100, ld: 0, lc: 0, np: 0, no: 0, nd: 1, nc: 0 }),
    enc({ v: 1, f: filterHash, lp: 0, lo: 0, ld: 1, lc: 0, np: 0, no: 0, nd: 1, nc: 0 }),
    enc({ v: 1, f: filterHash, lp: 1, lo: 0, ld: 0, lc: 0, np: 0, no: 0, nd: 1, nc: 0, extra: 1 }),
    enc({ v: 2, f: filterHash, lp: 1, lo: 0, ld: 0, lc: 0, np: 0, no: 0, nd: 1, nc: 0 }),
    `${validCursor}=`,
  ];
  for (const bad of badCursors) {
    await assert.rejects(
      () =>
        repos.issues({
          repo: 'axle',
          from: 'acme',
          cursor: bad,
          actor: 'hub-agent:main',
          forcePlatform: true,
        }),
      (e) => e.status === 400,
    );
  }
  // Filter mismatch.
  await assert.rejects(
    () =>
      repos.issues({
        repo: 'axle',
        from: 'beta',
        cursor: validCursor,
        actor: 'hub-agent:main',
        forcePlatform: true,
      }),
    (e) => e.status === 400,
  );
  // Combining cursor with page > 1.
  await assert.rejects(
    () =>
      repos.issues({
        repo: 'axle',
        from: 'acme',
        page: 2,
        cursor: validCursor,
        actor: 'hub-agent:main',
        forcePlatform: true,
      }),
    (e) => e.status === 400,
  );
  // Unfiltered list rejects cursor.
  await assert.rejects(
    () =>
      repos.issues({
        repo: 'axle',
        cursor: validCursor,
        actor: 'hub-agent:main',
        forcePlatform: true,
      }),
    (e) => e.status === 400,
  );

  // Revoke link / replace with another caller after cursor was issued: cursor must not grant access.
  links._links.delete(`${REPO.toLowerCase()}#502:from:acme`);
  gh.issues.get(502).labels = [NEUTRAL_CALLER_LABEL, 'from:acme']; // migrated lockout also applies
  const next = await repos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 10,
    cursor: validCursor,
    actor: 'hub-agent:main',
    forcePlatform: true,
  });
  assert.deepEqual(
    next.issues.map((i) => i.number),
    [501],
  );
});

test('delegated cursor forwarding across HTTP routes, PlatformHubClient, and spoke route preserves 400/503', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const gh = makeGitHub({
    601: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
    602: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
    603: { state: 'open', labels: [NEUTRAL_CALLER_LABEL] },
  });
  const links = new MemIssueCallerLinkStore();
  for (const n of [601, 602, 603]) {
    await links.link({
      repo: REPO,
      issueNumber: n,
      caller: 'acme',
      relation: 'from',
      source: 'filed',
    });
    await links.markMigrated(REPO, n);
  }
  const hub = makeRepos({ github: gh, links });
  const spokeIssues = new SpokeIssueFiling({
    repos: hub.repos,
    requests: {},
    tenants: { async mustExist() {} },
    config: { enabled: true, repo: REPO },
  });
  const router = buildRouter({
    repos: hub.repos,
    spokeIssue: spokeIssues,
    tokens: { async authenticate() {} },
    config: {},
  });
  const edgePrincipal = { kind: 'platform-edge', caller: 'acme' };
  const hubAdmin = { kind: 'hub-agent', slug: 'hub', persona: 'main', scopes: ['repos:read'] };
  const tenant = { kind: 'tenant', slug: 'acme', persona: 'main', scopes: ['repos:read'] };
  const invoke = async (method, rawUrl, principal) => {
    const u = new URL(rawUrl);
    const hit = router.match(method, u.pathname);
    assert.ok(hit?.route, `route not found: ${method} ${u.pathname}`);
    try {
      let body = null;
      for (const fn of hit.route.handlers) {
        body = await fn({ principal, params: hit.params, query: u.searchParams });
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: err.status || 500,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
  const platformHub = new PlatformHubClient({
    baseUrl: 'https://hub.example.test/api',
    appId: '101',
    privateKeyPem,
    fetchImpl: (url, init) => invoke(init?.method || 'GET', url, edgePrincipal),
  });
  const edgeRepos = new Repos({
    github: { appId: '101', privateKeyPem },
    audit: new FakeAudit(),
    platformHub,
    config: {
      org: 'edge-org',
      allowlist: [],
      issueAllowlist: [REPO],
      issueFrom: 'acme',
      hubSlug: 'acme',
    },
  });

  const p1 = await edgeRepos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 2,
    actor: 'hub-agent:main',
  });
  assert.deepEqual(
    p1.issues.map((i) => i.number),
    [603, 602],
  );
  assert.equal(p1.hasNext, true);
  assert.ok(p1.nextCursor);

  const p2 = await edgeRepos.issues({
    repo: 'axle',
    from: 'acme',
    perPage: 2,
    cursor: p1.nextCursor,
    actor: 'hub-agent:main',
  });
  assert.deepEqual(
    p2.issues.map((i) => i.number),
    [601],
  );
  assert.equal(p2.hasNext, false);
  assert.equal(p2.nextCursor, null);

  // /api/repos/:repo/issues forwards cursor & rejects invalid cursor with 400.
  const badRes = await invoke(
    'GET',
    `https://hub.example.test/api/repos/axle/issues?from=acme&cursor=bad!`,
    hubAdmin,
  );
  assert.equal(badRes.status, 400);

  // Delegated invalid cursor preserves 400 through PlatformHubClient.
  await assert.rejects(
    () =>
      edgeRepos.issues({
        repo: 'axle',
        from: 'acme',
        cursor: 'bad!',
        actor: 'hub-agent:main',
      }),
    (e) => e.status === 400,
  );

  // Spoke route rejects unsupported cursor on unfiltered list with 400.
  const spokeBad = await invoke(
    'GET',
    `https://hub.example.test/api/tenants/acme/hub-repo/issues?cursor=${encodeURIComponent(p1.nextCursor)}`,
    tenant,
  );
  assert.equal(spokeBad.status, 400);

  // Spoke listings use page-based pagination on both the direct and forwarded routes.
  const spokeTool = JSON.stringify(spokeIssuesTool());
  assert.equal(spokeTool.includes('cursor'), false);
  assert.equal(spokeTool.includes('nextCursor'), false);
  const spokeOpenApi = (await readFile(new URL('../openapi.yaml', import.meta.url), 'utf8')).split(
    '\n',
  );
  for (const path of [
    '  /api/tenants/{slug}/hub-repo/issues:',
    '  /api/platform-repos/spoke-reads/issues:',
  ]) {
    const start = spokeOpenApi.indexOf(path);
    assert.ok(start >= 0, path);
    let end = start + 1;
    while (end < spokeOpenApi.length && !/^ {2}\/api\//.test(spokeOpenApi[end])) end += 1;
    const section = spokeOpenApi.slice(start, end).join('\n');
    assert.equal(section.includes('name: cursor'), false, path);
    assert.equal(section.includes('nextCursor'), false, path);
  }
  for (const [path, principal] of [
    ['/api/tenants/acme/hub-repo/issues?', tenant],
    [`/api/platform-repos/spoke-reads/issues?repo=${encodeURIComponent(REPO)}&`, edgePrincipal],
  ]) {
    const first = await invoke(
      'GET',
      `https://hub.example.test${path}per_page=2&page=1`,
      principal,
    );
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.hasNext, true, path);
    assert.equal(Object.hasOwn(firstBody, 'nextCursor'), false, path);
    assert.equal(Object.hasOwn(firstBody, 'truncated'), false, path);
    const second = await invoke(
      'GET',
      `https://hub.example.test${path}per_page=2&page=2`,
      principal,
    );
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.count, 1, path);
    assert.equal(secondBody.hasNext, false, path);
    assert.equal(Object.hasOwn(secondBody, 'nextCursor'), false, path);
    const refused = await invoke(
      'GET',
      `https://hub.example.test${path}cursor=${encodeURIComponent(p1.nextCursor)}`,
      principal,
    );
    assert.equal(refused.status, 400, path);
  }

  // Delegated store failure preserves 503 through PlatformHubClient.
  hub.repos.issueCallerLinks = {
    async issuesForCaller() {
      throw new Error('pg down');
    },
  };
  await assert.rejects(
    () =>
      edgeRepos.issues({
        repo: 'axle',
        from: 'acme',
        actor: 'hub-agent:main',
      }),
    (e) => e.status === 503,
  );
});

test('IssueWatcher.discover follows nextCursor past 500 candidates and stops on missing/repeated cursors', async () => {
  const issues = {};
  const links = new MemIssueCallerLinkStore();
  for (let n = 1; n <= 560; n++) {
    issues[n] = { state: 'open', labels: [NEUTRAL_CALLER_LABEL] };
    await links.link({
      repo: REPO,
      issueNumber: n,
      caller: n === 5 ? 'acme' : 'beta',
      relation: 'from',
      source: 'filed',
    });
    await links.markMigrated(REPO, n);
  }
  const gh = makeGitHub(issues);
  const { repos } = makeRepos({ github: gh, links, config: { issueFrom: 'acme' } });
  const watchStore = new MemIssueWatchStore();
  const watcher = new IssueWatcher({
    store: watchStore,
    repos,
    config: { discoveryMaxPages: 10 },
  });
  const count = await watcher.discover();
  assert.equal(count, 1);
  assert.equal((await watchStore.getByIssue(REPO, 5))?.issueNumber, 5);

  // Older hub returning hasNext=true with no cursor stops cleanly after 1 call per filter.
  let noCursorCalls = 0;
  const oldHubWatcher = new IssueWatcher({
    store: new MemIssueWatchStore(),
    repos: {
      cfg: { issueAllowlist: [REPO], issueFrom: 'acme' },
      async issues() {
        noCursorCalls += 1;
        return { issues: [], hasNext: true };
      },
    },
  });
  assert.equal(await oldHubWatcher.discover(), 0);
  assert.equal(noCursorCalls, 2);

  // Repeated cursor stops cleanly without infinite loop.
  let repeatCalls = 0;
  const repeatWatcher = new IssueWatcher({
    store: new MemIssueWatchStore(),
    repos: {
      cfg: { issueAllowlist: [REPO], issueFrom: 'acme' },
      async issues() {
        repeatCalls += 1;
        return { issues: [], hasNext: true, nextCursor: 'same-cursor' };
      },
    },
  });
  assert.equal(await repeatWatcher.discover(), 0);
  assert.equal(repeatCalls, 4); // 2 calls per filter (from, affects)
});
