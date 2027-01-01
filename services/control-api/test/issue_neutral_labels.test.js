// Neutral public issue labels (`src:hub`) backed by private `issue_caller_links` mappings.
// Covers non-hub/spoke/hub filing, delegated legacy/new edges, neutralized `affects`,
// coordination comments, closed-issue reads, lazy migration seeding, migration lockout,
// list/discovery merging, store-write fallback, store-read fail-closed behavior, spoke
// label mutation refusal, and PgIssueCallerLinkStore against schema.sql via PGlite.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { MemIssueCallerLinkStore, PgIssueCallerLinkStore } from '../src/issue-caller-links.js';
import { IssueWatcher, MemIssueWatchStore } from '../src/issue-watch.js';
import { NEUTRAL_CALLER_LABEL, Repos } from '../src/repos.js';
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

test('link write failure falls back to legacy labels; store read failure fails closed on src:hub only', async () => {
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

  // Store read failure during auth: legacy still grants, src:hub-only denies fail-closed.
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
  });
  const readTest = makeRepos({ github: gh, links: failingReadStore });
  const legacyRead = await readTest.repos.issue({
    repo: 'axle',
    number: 40,
    owner: 'acme',
    actor: 'platform-edge:acme',
    forcePlatform: true,
  });
  assert.equal(legacyRead.number, 40);
  await assert.rejects(
    () =>
      readTest.repos.issue({
        repo: 'axle',
        number: 41,
        owner: 'acme',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );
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
