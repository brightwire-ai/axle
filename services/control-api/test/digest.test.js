// Daily digest and docs proxy (ADR-006, docs/operations/fleet-operations-guide.md): merged PRs
// across repositories from a mocked GitHub App, changed-path summaries, practice-change
// classification, audit-event rollup, the ~15-line rendering, the chat post with its audit
// event, the docs proxy's allowlist and path hygiene, and the route scopes (new scopes plus
// the grandfathered telemetry:read / requests:create).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import {
  changeLogLineKey,
  classifyPracticeChanges,
  DIGEST_DEADLINE_MS,
  Digest,
  EVENT_PREFIXES,
  FILE_FETCH_CONCURRENCY,
  GUIDE_ROLLING_BRANCH,
  MAX_PRS_WITH_FILES,
  MAX_WINDOW_DAYS,
  parseWindow,
  practiceChangeKey,
  renderDigest,
  repoRole,
  summarizeEvents,
  summarizePaths,
} from '../src/digest.js';
import { Docs, validateDirPath, validateDocPath } from '../src/docs.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, MemPool } from './fakes.js';
import {
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const T0 = Date.parse('2026-09-21T13:00:00Z');
const SINCE = '2026-09-20T13:00:00.000Z';
const UNTIL = '2026-09-21T13:00:00.000Z';
const REPOS = ['example-org/axle', 'example-org/example-fleet', 'example-org/agent-packs'];

/** GitHub stand-in: closed PR pages per repo and files per PR, plus getFile for the docs proxy. */
class FakeGitHub {
  constructor() {
    this.calls = [];
    this.pulls = {
      'example-org/axle': [
        {
          number: 141,
          title: 'docs(platform-mail): the relay has four addresses',
          merged_at: '2026-09-21T12:32:13Z',
          updated_at: '2026-09-21T12:32:13Z',
          user: { login: 'app/your-org-agent' },
          html_url: 'https://github.com/example-org/axle/pull/141',
          labels: [{ name: 'docs' }],
          base: { ref: 'main' },
        },
        {
          number: 140,
          title: 'feat(mail): platform SMTP relay',
          merged_at: '2026-09-21T11:18:31Z',
          updated_at: '2026-09-21T11:18:31Z',
          user: { login: 'casey' },
          html_url: 'https://github.com/example-org/axle/pull/140',
          labels: [],
          base: { ref: 'main' },
        },
        {
          number: 130,
          title: 'closed without merge',
          merged_at: null,
          updated_at: '2026-09-21T10:00:00Z',
          user: { login: 'x' },
          html_url: 'https://github.com/example-org/axle/pull/130',
          labels: [],
        },
        {
          number: 120,
          title: 'too old',
          merged_at: '2026-09-19T10:00:00Z',
          updated_at: '2026-09-19T10:00:00Z',
          user: { login: 'x' },
          html_url: 'https://github.com/example-org/axle/pull/120',
          labels: [],
        },
      ],
      'example-org/example-fleet': [
        {
          number: 179,
          title: 'twenty: global pin module-twenty',
          merged_at: '2026-09-21T12:40:12Z',
          updated_at: '2026-09-21T12:40:12Z',
          user: { login: 'app/your-org-agent' },
          html_url: 'https://github.com/example-org/example-fleet/pull/179',
          labels: [],
          base: { ref: 'main' },
        },
      ],
      'example-org/agent-packs': [],
    };
    this.openPulls = {};
    this.files = {
      'example-org/axle#141': [
        {
          filename: 'docs/runbooks/platform-mail.md',
          status: 'modified',
          additions: 4,
          deletions: 1,
        },
      ],
      'example-org/axle#140': [
        {
          filename: 'docs/runbooks/platform-mail.md',
          status: 'added',
          additions: 120,
          deletions: 0,
        },
        {
          filename: 'charts/axle-hub/templates/mail/externalsecrets.yaml',
          status: 'added',
          additions: 30,
          deletions: 0,
        },
        {
          filename: 'charts/axle-hub/values.yaml',
          status: 'modified',
          additions: 10,
          deletions: 0,
        },
        {
          filename: 'modules/twenty/chart/values.yaml',
          status: 'modified',
          additions: 5,
          deletions: 0,
        },
        {
          filename: 'services/control-api/openapi.yaml',
          status: 'modified',
          additions: 5,
          deletions: 0,
        },
      ],
      'example-org/example-fleet#179': [
        { filename: 'versions.yaml', status: 'modified', additions: 1, deletions: 1 },
        { filename: 'spokes/canary/modules.yaml', status: 'modified', additions: 0, deletions: 1 },
      ],
    };
    this.docs = {
      'example-org/axle|main|docs/operations/fleet-operations-guide.md':
        '# Fleet Operations Guide\n\nhello\n',
      'example-org/axle-docs|main|wiki/cost-management.md':
        '---\ntitle: Cost management\n---\n# Cost management\n',
      'example-org/axle-docs|main|README.md': '# axle-docs\n',
    };
    this.dirs = {
      'example-org/axle-docs|main|wiki': [
        { name: 'README.md', path: 'wiki/README.md', type: 'file', size: 10, sha: 's1' },
        {
          name: 'cost-management.md',
          path: 'wiki/cost-management.md',
          type: 'file',
          size: 40,
          sha: 's2',
        },
        { name: 'logo.png', path: 'wiki/logo.png', type: 'file', size: 400, sha: 's3' },
        { name: 'drafts', path: 'wiki/drafts', type: 'dir', size: 0, sha: 's4' },
      ],
      'example-org/axle-docs|main|': [
        { name: 'README.md', path: 'README.md', type: 'file', size: 10, sha: 's5' },
        { name: 'wiki', path: 'wiki', type: 'dir', size: 0, sha: 's6' },
      ],
    };
  }
  async listDirectory(repo, path, ref) {
    this.calls.push(`listDirectory ${repo} ${path} ${ref}`);
    return this.dirs[`${repo}|${ref}|${path}`] || null;
  }
  async api(method, path) {
    this.calls.push(`${method} ${path}`);
    let m;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls\?state=closed.*&page=(\d+)$/.exec(path))) {
      return Number(m[2]) === 1 ? this.pulls[m[1]] || [] : [];
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls\?state=open&/.exec(path))) {
      if (!/[?&]page=1(&|$)/.test(path)) return [];
      const head = /head=([^&]+)/.exec(path);
      const want = head ? decodeURIComponent(head[1]) : null;
      const list = this.openPulls[m[1]] || [];
      return want
        ? list.filter((p) => `${p.head.repo.full_name.split('/')[0]}:${p.head.ref}` === want)
        : list;
    }
    if (
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      (m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files\?per_page=100&page=(\d+)$/.exec(path))
    ) {
      return Number(m[3]) === 1 ? this.files[`${m[1]}#${m[2]}`] || [] : [];
    }
    throw Object.assign(new Error(`unexpected ${method} ${path}`), { status: 500 });
  }
  async getFile(repo, path, ref) {
    this.calls.push(`getFile ${repo} ${path} ${ref}`);
    const text = this.docs[`${repo}|${ref}|${path}`];
    return text == null ? null : { text, sha: 'abc123' };
  }
}

// Borrow the real client's list/file methods over the fake `api`.
import { GitHubClient } from '../src/github.js';

function fakeGithub() {
  const gh = new FakeGitHub();
  gh.listMergedPullRequests = GitHubClient.prototype.listMergedPullRequests;
  gh.pullRequestFileDetails = GitHubClient.prototype.pullRequestFileDetails;
  gh.listPullRequests = GitHubClient.prototype.listPullRequests;
  return gh;
}

function build({
  chat = null,
  now = () => T0,
  extraRepos = ['example-org/axle-docs:wiki/**'],
} = {}) {
  const pool = new MemPool();
  pool.tables.audit_events = [
    {
      id: 'e1',
      ts: new Date('2026-09-21T12:00:00Z'),
      slug: 'hub',
      event: 'runner.succeeded',
      actor: 'control-api',
      subject: 'r1',
      data: {
        requester: 'hub-agent:main',
        repo: 'example-org/example-fleet',
        pr: { url: 'https://github.com/example-org/example-fleet/pull/179', number: 179 },
      },
    },
    {
      id: 'e2',
      ts: new Date('2026-09-21T12:01:00Z'),
      slug: 'hub',
      event: 'review.posted',
      actor: 'hub-agent:governance',
      subject: 'rv1',
      data: {
        verdict: 'approve',
        postedAs: 'review',
        pr: { url: 'https://github.com/example-org/example-fleet/pull/179' },
      },
    },
    {
      id: 'e3',
      ts: new Date('2026-09-21T09:00:00Z'),
      slug: 'hub',
      event: 'token.minted',
      actor: 'hub',
      subject: 't1',
      data: { kind: 'hub-agent', persona: 'main', role: 'admin' },
    },
    {
      id: 'e4',
      ts: new Date('2026-09-21T10:00:00Z'),
      slug: 'canary',
      event: 'directive.created',
      actor: 'hub-agent:mateo-reliability',
      subject: 'd1',
      data: { type: 'restart', requester: 'hub-agent:mateo-reliability' },
    },
    {
      id: 'e5',
      ts: new Date('2026-09-21T10:30:00Z'),
      slug: 'canary',
      event: 'telemetry.reported',
      actor: 'sidecar:canary',
      subject: '',
      data: {},
    },
    {
      id: 'e6',
      ts: new Date('2026-09-19T10:00:00Z'),
      slug: 'hub',
      event: 'runner.failed',
      actor: 'control-api',
      subject: 'r0',
      data: { error: 'old' },
    },
  ];
  const audit = new FakeAudit();
  const github = fakeGithub();
  const digest = new Digest({
    github,
    pool,
    audit,
    config: { repos: REPOS, hubSlug: 'hub' },
    chat,
    now,
  });
  const docs = new Docs({ github, config: { repos: REPOS, extraRepos }, now });
  return { pool, audit, github, digest, docs };
}

test('parseWindow: defaults to the last 24 h, validates order and the maximum window', () => {
  const w = parseWindow(new URLSearchParams(''), T0);
  assert.equal(w.until, UNTIL);
  assert.equal(w.since, SINCE);
  assert.deepEqual(parseWindow(new URLSearchParams(`since=${SINCE}&until=${UNTIL}`), T0), {
    since: SINCE,
    until: UNTIL,
  });
  assert.throws(
    () => parseWindow(new URLSearchParams('since=yesterday'), T0),
    (e) => e.status === 400,
  );
  assert.throws(
    () => parseWindow(new URLSearchParams(`since=${UNTIL}&until=${SINCE}`), T0),
    /before/,
  );
  assert.throws(
    () => parseWindow(new URLSearchParams(`since=2026-09-01T00:00:00Z&until=${UNTIL}`), T0),
    new RegExp(`${MAX_WINDOW_DAYS} days`),
  );
  assert.equal(
    parseWindow({ get: (k) => ({ since: SINCE })[k] }, T0).since,
    SINCE,
    'body-shaped query',
  );
});

test('summarizePaths groups by the first two segments; classifyPracticeChanges is repo-role aware', () => {
  const s = summarizePaths([
    'docs/runbooks/a.md',
    'docs/runbooks/b.md',
    'charts/axle-hub/values.yaml',
    'README.md',
  ]);
  assert.equal(s.count, 4);
  assert.deepEqual(s.groups[0], { prefix: 'docs/runbooks', count: 2 });
  assert.ok(s.groups.some((g) => g.prefix === 'README.md'));
  assert.equal(repoRole('example-org/example-fleet'), 'fleet');
  assert.equal(repoRole('example-org/agent-packs'), 'packs');
  assert.equal(repoRole('example-org/axle'), 'platform');
  const platform = classifyPracticeChanges('example-org/axle', [
    { filename: 'docs/runbooks/x.md', status: 'added' },
    { filename: 'docs/skills/hub-admin/README.md', status: 'added' },
    { filename: 'docs/skills/hub-admin/mattermost-desk/SKILL.md', status: 'added' },
    { filename: 'modules/books/module.yaml', status: 'added' },
    { filename: 'services/control-api/openapi.yaml', status: 'modified' },
    { filename: 'charts/axle-hub/values.yaml', status: 'modified' },
    { filename: 'policies/delegation.yaml', status: 'modified' },
  ]);
  assert.deepEqual(
    platform.map((c) => c.kind),
    ['runbook', 'hub-admin-skill', 'hub-admin-skill', 'module', 'protocol'],
    'chart values are routine; fleet rules do not apply to the platform repo',
  );
  assert.equal(platform[1].section, 'Hub-admin skills (docs/skills/hub-admin)');
  const fleet = classifyPracticeChanges('example-org/example-fleet', [
    'policies/delegation.yaml',
    'roster.yaml',
    'spokes/canary/values.yaml',
    'hub/values.yaml',
  ]);
  assert.deepEqual(
    fleet.map((c) => c.kind),
    ['policy', 'roster', 'hub-config'],
  );
  const packs = classifyPracticeChanges('example-org/agent-packs', [
    'hub/skills/daily-digest/SKILL.md',
    'hub/pack.yaml',
    'spoke-base/skills/recall/SKILL.md',
    'keys/cosign.pub',
  ]);
  assert.deepEqual(
    packs.map((c) => c.kind),
    ['hub-skill', 'hub-pack', 'skill'],
  );
});

test('build: merged PRs in the window across repos, changed paths, practice changes, events; cached per window', async () => {
  const { digest, github } = build();
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.deepEqual(
    d.pullRequests.map((p) => `${p.repo}#${p.number}`),
    ['example-org/example-fleet#179', 'example-org/axle#141', 'example-org/axle#140'],
    'merged in window, newest first; unmerged and old PRs excluded',
  );
  const pr140 = d.pullRequests.find((p) => p.number === 140);
  assert.equal(pr140.author, 'casey');
  assert.deepEqual(d.pullRequests.find((p) => p.number === 141).labels, ['docs']);
  assert.equal(pr140.changedPaths.count, 5);
  assert.deepEqual(pr140.changedPaths.groups[0], { prefix: 'charts/axle-hub', count: 2 });
  assert.deepEqual(
    d.practiceChanges.map((c) => [c.kind, c.number, c.status]),
    [
      ['runbook', 141, 'modified'],
      ['runbook', 140, 'added'],
      ['protocol', 140, 'modified'],
    ],
  );
  assert.equal(d.practiceChanges[1].section, 'Runbook index (section 14)');
  assert.equal(d.events.count, 4, 'telemetry.reported and the out-of-window event are excluded');
  assert.equal(d.events.byResource.runner.total, 1);
  assert.equal(d.events.byResource.review.byEvent.posted, 1);
  assert.equal(d.events.byResource.token.notable[0].note, 'hub-agent main admin');
  assert.equal(
    d.events.byResource.directive.notable[0].note,
    'restart hub-agent:mateo-reliability',
  );
  assert.equal(d.guide.repo, 'example-org/axle');
  assert.equal(d.guideProposal.branch, GUIDE_ROLLING_BRANCH);
  assert.equal(d.guideProposal.mode, 'open', 'no open rolling PR in the default fixture');
  assert.equal(d.guideProposal.pr, null);
  assert.equal(d.guideProposal.ops.length, 3);
  assert.match(
    d.guideProposal.ops[0].line,
    /^- 2026-09-21 axle#141 \(runbook, modified\) .* `docs\/runbooks\/platform-mail.md` → fold into Runbook index/,
  );
  assert.equal(d.guideProposal.ops[0].path, 'docs/operations/fleet-operations-guide.md');
  const lines = d.text.split('\n');
  assert.ok(lines.length <= 16, `digest is short (${lines.length} lines)`);
  assert.match(lines[0], /^\*\*Fleet digest\*\* 2026-09-20 13:00 → 2026-09-21 13:00 UTC/);
  assert.match(lines[1], /^Merged PRs: 3 \(axle 2, example-fleet 1, agent-packs 0\)$/);
  assert.match(d.text, /Practice changes for the Fleet Operations Guide: 3/);
  assert.match(
    d.text,
    /Control API: token 1 \(1 minted\); runner 1 \(1 succeeded\); review 1 \(1 posted\); request 0; directive 1 \(1 created\); breakglass 0; budget 0/,
  );
  const calls = github.calls.length;
  await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(
    github.calls.length,
    calls,
    'second build within the cache window makes no GitHub call',
  );
  assert.equal(
    github.calls.filter((c) => c.includes('/pulls?state=closed')).length,
    3,
    'one listing per repository on a one-page day',
  );
});

test('guideProposal: one rolling PR on guide/rolling-digest; consecutive windows never re-propose a key', async () => {
  const { digest, github } = build();
  const branchKey = `example-org/axle|${GUIDE_ROLLING_BRANCH}|docs/operations/fleet-operations-guide.md`;
  github.openPulls['example-org/axle'] = [
    {
      number: 905,
      title: 'docs(operations): rolling digest change log',
      user: { login: 'app/your-org-agent' },
      state: 'open',
      draft: true,
      merged_at: null,
      updated_at: '2026-09-21T09:00:00Z',
      html_url: 'https://github.com/example-org/axle/pull/905',
      head: { ref: GUIDE_ROLLING_BRANCH, repo: { full_name: 'example-org/axle' }, sha: 's9' },
      base: { ref: 'main' },
      labels: [],
    },
    {
      number: 906,
      title: 'an open PR from another branch is not the rolling PR',
      user: { login: 'x' },
      state: 'open',
      merged_at: null,
      html_url: 'https://github.com/example-org/axle/pull/906',
      head: { ref: 'card/other', repo: { full_name: 'example-org/axle' }, sha: 's10' },
      base: { ref: 'main' },
      labels: [],
    },
  ];
  github.docs[branchKey] =
    '# Fleet Operations Guide\n\n## Change log (digest proposals)\n- 2026-09-21 example-fleet#178 (policy, modified) an older line already on the rolling branch — `policies/x.yaml` → fold into Budgets, model tiers and delegation (section 10)\n';
  const w1 = await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(w1.guideProposal.branch, GUIDE_ROLLING_BRANCH);
  assert.equal(w1.guideProposal.mode, 'append');
  assert.deepEqual(w1.guideProposal.pr, {
    number: 905,
    url: 'https://github.com/example-org/axle/pull/905',
  });
  assert.equal(
    w1.guideProposal.ops.length,
    3,
    'nothing of the window is on main or the rolling branch yet',
  );
  // The runner appends the window's lines to the rolling branch; the next (overlapping) window
  // still contains the same merged PRs and must not propose any of them again.
  github.docs[branchKey] += `${w1.guideProposal.ops.map((o) => o.line).join('\n')}\n`;
  const w2 = await digest.build({
    since: '2026-09-21T10:00:00.000Z',
    until: '2026-09-21T14:00:00.000Z',
  });
  assert.equal(w2.pullRequests.length, 3, 'the second window sees the same merged PRs');
  assert.equal(w2.guideProposal.mode, 'append');
  assert.equal(w2.guideProposal.ops.length, 0, 'every key is already on the rolling PR');
  const keys = [...w1.guideProposal.ops, ...w2.guideProposal.ops].map((o) =>
    changeLogLineKey(o.line),
  );
  assert.equal(
    new Set(keys).size,
    keys.length,
    'no duplicate date + repo#num + kind keys across the two windows',
  );
  const w1Keys = w1.guideProposal.ops.map((o) => changeLogLineKey(o.line));
  assert.deepEqual(
    w1Keys,
    w1.practiceChanges.slice(0, 20).map(practiceChangeKey),
    'op lines and practice changes share the key shape',
  );
});

test('guideProposal: a change whose key is already on main is not re-proposed', async () => {
  const { digest, github } = build();
  github.docs['example-org/axle|main|docs/operations/fleet-operations-guide.md'] =
    '# Fleet Operations Guide\n\n## Change log (digest proposals)\n- 2026-09-21 axle#141 (runbook, modified) docs(platform-mail): the relay has four addresses — `docs/runbooks/platform-mail.md` → fold into Runbook index (section 14)\n';
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(d.guideProposal.mode, 'open', 'no rolling PR open; a new one is proposed');
  assert.equal(d.guideProposal.pr, null);
  assert.equal(
    d.guideProposal.ops.length,
    2,
    'axle#141 runbook is on main; the axle#140 pair remains',
  );
  assert.match(d.guideProposal.ops[0].line, /^- 2026-09-21 axle#140 \(runbook, added\)/);
  assert.match(d.guideProposal.ops[1].line, /^- 2026-09-21 axle#140 \(protocol, modified\)/);
  assert.ok(
    d.guideProposal.ops.every((o) => !o.line.includes('axle#141')),
    'the already-recorded change is gone',
  );
});

test('guideProposal: within one window, practice changes of one PR with the same kind collapse to one op', async () => {
  const { digest, github } = build();
  github.files['example-org/axle#140'] = [
    {
      filename: 'services/control-api/openapi.yaml',
      status: 'modified',
      additions: 5,
      deletions: 0,
    },
    { filename: 'services/control-api/README.md', status: 'modified', additions: 3, deletions: 0 },
    {
      filename: 'services/control-api/src/scopes.js',
      status: 'modified',
      additions: 2,
      deletions: 0,
    },
  ];
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(
    d.practiceChanges.length,
    4,
    'one runbook file of #141 plus three protocol files of #140',
  );
  const protocolOps = d.guideProposal.ops.filter((o) => o.line.includes('(protocol,'));
  assert.equal(protocolOps.length, 1, 'one protocol op for axle#140 however many files carry it');
  assert.equal(
    d.guideProposal.ops.length,
    2,
    'one per distinct date + repo#num + kind: 141 runbook, 140 protocol',
  );
});

test('rollout.snag joins the digest: the event prefix, the resource total and a snag count per spoke', async () => {
  assert.ok(
    EVENT_PREFIXES.includes('rollout.'),
    'rollout. is a digest event prefix (plan card GR01)',
  );
  const pool = new MemPool();
  const snag = (id, ts, slug, pod) => ({
    id,
    ts: new Date(ts),
    slug,
    event: 'rollout.snag',
    actor: 'hub',
    subject: `spoke-${slug}/${pod}/gateway`,
    data: {
      namespace: `spoke-${slug}`,
      pod,
      terminatedAt: '2026-09-21T10:00:00Z',
      hitAt: ts,
      line: `${ts} GatewayDrainingError`,
    },
  });
  pool.tables.audit_events = [
    snag('s1', '2026-09-21T11:00:00Z', 'canary', 'gw-1'),
    snag('s2', '2026-09-21T11:05:00Z', 'canary', 'gw-1'),
    snag('s3', '2026-09-21T11:10:00Z', 'hub', 'hub-gw'),
  ];
  const digest = new Digest({
    github: fakeGithub(),
    pool,
    audit: new FakeAudit(),
    config: { repos: REPOS, hubSlug: 'hub' },
    now: () => T0,
  });
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(d.events.byResource.rollout.total, 3);
  assert.equal(d.events.byResource.rollout.byEvent.snag, 3);
  assert.deepEqual(
    d.events.byResource.rollout.notable.map((n) => n.note),
    ['hub-gw', 'gw-1', 'gw-1'],
    'newest first',
  );
  assert.deepEqual(d.events.snags, { canary: 2, hub: 1 });
  assert.match(d.text, /rollout 3 \(3 snag\)/);
  assert.match(d.text, /Gateway snags \(rollout\.snag\): canary 2, hub 1/);
});

function mergedPull(number, mergedAt, title = `change ${number}`) {
  return {
    repo: 'example-org/axle',
    number,
    title,
    author: 'dev',
    mergedAt,
    url: `https://github.com/example-org/axle/pull/${number}`,
    labels: [],
    baseRef: 'main',
    mergeCommit: null,
  };
}

/** Digest over one repository whose file reads are the stub `fileDetails`. */
function digestOver(prs, fileDetails, { deadlineMs } = {}) {
  let inFlight = 0;
  let peak = 0;
  const github = {
    async listMergedPullRequests() {
      return prs;
    },
    async pullRequestFileDetails(_repo, number) {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await fileDetails(number);
      } finally {
        inFlight -= 1;
      }
    },
  };
  const digest = new Digest({
    github,
    pool: new MemPool(),
    audit: new FakeAudit(),
    config: {
      repos: ['example-org/axle'],
      hubSlug: 'hub',
      ...(deadlineMs == null ? {} : { deadlineMs }),
    },
    now: () => T0,
  });
  return { digest, peak: () => peak };
}

function sleep(ms, { unref = false } = {}) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (unref) timer.unref();
  });
}

test('build: 80 file-detail reads at 500 ms finish within 15 s', { timeout: 20_000 }, async () => {
  const prs = Array.from({ length: 80 }, (_, i) =>
    mergedPull(1000 + i, new Date(Date.parse('2026-09-21T12:00:00Z') - i * 1000).toISOString()),
  );
  const { digest, peak } = digestOver(prs, async () => {
    await sleep(500);
    return [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0 }];
  });
  const started = Date.now();
  const d = await digest.build({ since: SINCE, until: UNTIL });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 15_000, `80 file reads took ${elapsed} ms`);
  assert.ok(peak() > 1 && peak() <= FILE_FETCH_CONCURRENCY, `bounded concurrency (peak ${peak()})`);
  assert.equal(d.truncated, false);
  assert.equal(d.pullRequests.length, 80);
  assert.ok(d.pullRequests.every((p) => p.changedPaths?.count === 1));
  assert.deepEqual(d.omitted, []);
  assert.equal(d.errors.length, 0);
  assert.equal(d.events.count, 0);
});

test('build: a 60 s file-detail read returns a truncated digest by the deadline', {
  timeout: 10_000,
}, async () => {
  const deadlineMs = 400;
  const slow = 4242;
  const prs = [slow, 4243, 4244].map((number, i) =>
    mergedPull(
      number,
      new Date(Date.parse('2026-09-21T12:00:00Z') - i * 1000).toISOString(),
      number === slow ? 'slow read' : 'fast read',
    ),
  );
  const { digest } = digestOver(
    prs,
    async (number) => {
      if (number === slow) {
        await sleep(60_000, { unref: true });
        return [
          {
            filename: 'docs/runbooks/slow.md',
            status: 'modified',
            additions: 1,
            deletions: 0,
          },
        ];
      }
      return [{ filename: 'docs/runbooks/fast.md', status: 'added', additions: 1, deletions: 0 }];
    },
    { deadlineMs },
  );
  // The deadline timer does not keep the process alive. Hold the loop until build returns.
  const keepAlive = setInterval(() => {}, 50);
  try {
    const started = Date.now();
    const d = await digest.build({ since: SINCE, until: UNTIL });
    const elapsed = Date.now() - started;
    assert.ok(DIGEST_DEADLINE_MS < 60_000, 'a 60 s read cannot finish before the deadline');
    assert.ok(elapsed < 60_000, `waited ${elapsed} ms for a 60 s read`);
    assert.ok(
      elapsed < deadlineMs + 2_000,
      `returned in ${elapsed} ms, past the ${deadlineMs} ms deadline`,
    );
    assert.equal(d.truncated, true);
    assert.deepEqual(
      d.omitted.map((p) => p.number),
      [slow],
    );
    assert.ok(
      d.pullRequests.some((p) => p.number === slow),
      'the merged PR is still listed',
    );
    assert.equal(d.pullRequests.find((p) => p.number === slow).changedPaths, undefined);
    assert.ok(
      d.pullRequests.filter((p) => p.number !== slow).every((p) => p.changedPaths?.count === 1),
    );
    assert.deepEqual(
      d.practiceChanges.map((c) => c.number),
      [4243, 4244],
    );
    assert.equal(d.events.count, 0);
    assert.deepEqual(d.errors, []);
    assert.match(d.text, /window truncated: file details hit the digest deadline/);
  } finally {
    clearInterval(keepAlive);
  }
});

test('build: a file-detail failure stays on that PR and does not truncate the digest', async () => {
  const prs = [1, 2].map((number, i) =>
    mergedPull(number, new Date(Date.parse('2026-09-21T12:00:00Z') - i * 1000).toISOString()),
  );
  const { digest } = digestOver(prs, async (number) => {
    if (number === 1) throw new Error('github down');
    return [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0 }];
  });
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(d.truncated, false);
  assert.deepEqual(d.omitted, []);
  assert.equal(d.pullRequests.find((p) => p.number === 1).changedPaths.error, 'github down');
  assert.equal(d.pullRequests.find((p) => p.number === 2).changedPaths.count, 1);
});

test('build: more than 80 merged PRs leaves the rest unread and sets truncated', async () => {
  const prs = Array.from({ length: MAX_PRS_WITH_FILES + 1 }, (_, i) =>
    mergedPull(2000 + i, new Date(Date.parse('2026-09-21T12:00:00Z') - i * 1000).toISOString()),
  );
  let reads = 0;
  const { digest } = digestOver(prs, async () => {
    reads += 1;
    return [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0 }];
  });
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.equal(reads, MAX_PRS_WITH_FILES);
  assert.equal(d.truncated, true);
  assert.equal(d.pullRequests.length, MAX_PRS_WITH_FILES + 1);
  assert.deepEqual(d.omitted, [{ repo: 'example-org/axle', number: 2000 + MAX_PRS_WITH_FILES }]);
  assert.equal(d.pullRequests[MAX_PRS_WITH_FILES].changedPaths, undefined);
  assert.match(d.text, /more PRs than the digest inspects/);
});

test('build: a repository failure is reported, not fatal; renderDigest orders practice-change PRs first', async () => {
  const { digest, github } = build();
  const orig = github.api.bind(github);
  github.api = async (m, p) => {
    if (p.startsWith('/repos/example-org/agent-packs/'))
      throw Object.assign(new Error('github GET -> 502'), { status: 502 });
    return orig(m, p);
  };
  const d = await digest.build({ since: SINCE, until: UNTIL });
  assert.deepEqual(
    d.errors.map((e) => e.repo),
    ['example-org/agent-packs'],
  );
  assert.equal(d.pullRequests.length, 3);
  const text = renderDigest(d, { requestedBy: 'hub-agent:main', maxPrLines: 1 });
  assert.match(text.split('\n')[2], /^- axle#141 /, 'the newest practice-changing PR leads');
  assert.match(text, /requested by hub-agent:main/);
  assert.match(text, /… 2 more/);
});

test('post: renders, posts through hub chat and audits digest.posted; without chat 503', async () => {
  const posts = [];
  const chat = {
    async post(message, props) {
      posts.push({ message, props });
      return { ok: true, postId: 'p1' };
    },
  };
  const { digest, audit } = build({ chat });
  const out = await digest.post({
    since: SINCE,
    until: UNTIL,
    requestedBy: 'hub-agent:main',
    note: 'Carlos: all routine.',
  });
  assert.equal(out.posted, true);
  assert.equal(out.postId, 'p1');
  assert.equal(posts.length, 1);
  assert.match(posts[0].message, /^\*\*Fleet digest\*\*/);
  assert.match(posts[0].message, /Carlos: all routine\.$/);
  assert.equal(posts[0].props.requestedBy, 'hub-agent:main');
  const ev = audit.events.find((e) => e.event === 'digest.posted');
  assert.equal(ev.slug, 'hub');
  assert.equal(ev.actor, 'hub-agent:main');
  assert.equal(ev.data.pullRequests, 3);
  assert.equal(ev.data.practiceChanges, 3);
  const { digest: noChat } = build();
  await assert.rejects(
    noChat.post({ since: SINCE, until: UNTIL, requestedBy: 'hub' }),
    (e) => e.status === 503,
  );
  const failing = {
    async post() {
      return { ok: false, reason: 'mattermost POST /posts -> 401' };
    },
  };
  const { digest: bad } = build({ chat: failing });
  await assert.rejects(
    bad.post({ since: SINCE, until: UNTIL, requestedBy: 'hub' }),
    (e) => e.status === 502,
  );
});

test('docs proxy: allowlisted repos, markdown/yaml only, path hygiene, ref validation, 404 and cache', async () => {
  const { docs, github } = build();
  const d = await docs.read({
    repo: 'example-org/axle',
    path: 'docs/operations/fleet-operations-guide.md',
    ref: '',
  });
  assert.equal(d.ref, 'main');
  assert.equal(d.sha, 'abc123');
  assert.match(d.text, /^# Fleet Operations Guide/);
  assert.equal(d.truncated, false);
  const n = github.calls.length;
  await docs.read({ repo: 'example-org/axle', path: 'docs/operations/fleet-operations-guide.md' });
  assert.equal(github.calls.length, n, 'cached');
  await assert.rejects(
    docs.read({ repo: 'evil/repo', path: 'README.md' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    docs.read({ repo: 'example-org/axle', path: 'services/control-api/src/server.js' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    docs.read({ repo: 'example-org/axle', path: '../docs/x.md' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    docs.read({ repo: 'example-org/axle', path: 'docs/x.md', ref: 'main;rm' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    docs.read({ repo: 'example-org/axle', path: 'docs/missing.md' }),
    (e) => e.status === 404,
  );
  assert.equal(validateDocPath('roster.yaml'), 'roster.yaml');
  assert.equal(validateDocPath('spokes/canary/modules.yaml'), 'spokes/canary/modules.yaml');
});

test('routes: digest read by digest:read or telemetry:read, post by digest:post or requests:create, docs by tenants:read; tenant tokens 403; unconfigured 503', async () => {
  const { digest, docs } = build({
    chat: {
      async post() {
        return { ok: true, postId: 'p2' };
      },
    },
  });
  const HUB = 'H'.repeat(48);
  const tokens = {
    reviewer: mintHubAgentToken('reviewer'), // digest:read, no telemetry:read, no post
    legacyAdmin: mintHubAgentToken('main'), // scopes minted before digest:* existed
    modelops: mintHubAgentToken('miguel-model-ops'), // digest:read, requests:create (post grandfathered), tenants:read
  };
  const rows = {
    [tokens.reviewer.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reviewer',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
    [tokens.legacyAdmin.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: ['telemetry:read', 'tenants:read', 'requests:create', 'runners:create'],
    },
    [tokens.modelops.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'miguel-model-ops',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
  };
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const tenantTok = { token: 'axt_canary_' + 'x'.repeat(43) };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const mk = (svc) =>
    createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: {},
          breakglass: {},
          ...svc,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
  const server = mk({ digest, docs });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
  });
  try {
    const q = `?since=${SINCE}&until=${UNTIL}`;
    assert.equal((await fetch(`${base}/api/digest${q}`, as(HUB))).status, 200);
    assert.equal(
      (await fetch(`${base}/api/digest${q}`, as(tokens.reviewer.token))).status,
      200,
      'digest:read',
    );
    assert.equal(
      (await fetch(`${base}/api/digest${q}`, as(tokens.legacyAdmin.token))).status,
      200,
      'telemetry:read grandfathered',
    );
    assert.equal(
      (await fetch(`${base}/api/digest${q}`, as(tokens.reviewer.token.replace('axh_', 'axt_'))))
        .status,
      401,
    );
    assert.equal((await fetch(`${base}/api/digest?since=nope`, as(HUB))).status, 400);
    let res = await fetch(`${base}/api/digest/post`, {
      method: 'POST',
      body: JSON.stringify({ since: SINCE, until: UNTIL }),
      ...as(tokens.reviewer.token),
    });
    assert.equal(res.status, 403, 'reviewer cannot post');
    res = await fetch(`${base}/api/digest/post`, {
      method: 'POST',
      body: JSON.stringify({ since: SINCE, until: UNTIL, note: 'n' }),
      ...as(tokens.legacyAdmin.token),
    });
    assert.equal(res.status, 201, 'requests:create grandfathered for post');
    const body = await res.json();
    assert.equal(body.posted, true);
    assert.match(body.text, /requested by hub-agent:main/);
    res = await fetch(`${base}/api/digest/post`, {
      method: 'POST',
      body: JSON.stringify({ since: SINCE, until: UNTIL, note: 'x'.repeat(301) }),
      ...as(HUB),
    });
    assert.equal(res.status, 400);
    res = await fetch(
      `${base}/api/docs?repo=example-org/axle&path=docs/operations/fleet-operations-guide.md`,
      as(tokens.modelops.token),
    );
    assert.equal(res.status, 200, 'tenants:read reads docs');
    assert.match((await res.json()).text, /Fleet Operations Guide/);
    assert.equal(
      (
        await fetch(
          `${base}/api/docs?repo=example-org/axle&path=docs/operations/fleet-operations-guide.md`,
          as(tokens.reviewer.token),
        )
      ).status,
      403,
      'reviewer has no tenants:read',
    );
    assert.equal((await fetch(`${base}/api/docs?repo=evil/x&path=README.md`, as(HUB))).status, 403);
    res = await fetch(
      `${base}/api/docs/list?repo=example-org/axle-docs&path=wiki`,
      as(tokens.modelops.token),
    );
    assert.equal(res.status, 200, 'tenants:read lists the wiki');
    assert.deepEqual(
      (await res.json()).entries.map((e) => e.name),
      ['README.md', 'cost-management.md', 'drafts'],
    );
    assert.equal(
      (
        await fetch(
          `${base}/api/docs/list?repo=example-org/axle-docs&path=wiki`,
          as(tokens.reviewer.token),
        )
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/docs?repo=example-org/axle-docs&path=README.md`, as(HUB))).status,
      403,
      'outside the wiki scope',
    );
    void tenantTok;
  } finally {
    server.close();
  }
  const off = mk({
    digest: new Digest({
      github: null,
      pool: new MemPool(),
      audit: new FakeAudit(),
      config: { repos: [] },
    }),
    docs: new Docs({ github: null, config: { repos: [] } }),
  });
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  try {
    const b2 = `http://127.0.0.1:${off.address().port}`;
    assert.equal((await fetch(`${b2}/api/digest`, as(HUB))).status, 503);
    assert.equal((await fetch(`${b2}/api/docs?repo=x/y&path=a.md`, as(HUB))).status, 503);
  } finally {
    off.close();
  }
});

test('summarizeEvents caps notable lines and keeps counts', () => {
  const evs = Array.from({ length: 12 }, (_, i) => ({
    ts: `2026-09-21T0${i % 10}:00:00Z`,
    slug: 'hub',
    event: 'runner.created',
    actor: 'control-api',
    data: { requester: `hub-agent:p${i}` },
  }));
  const s = summarizeEvents(evs);
  assert.equal(s.runner.total, 12);
  assert.equal(s.runner.byEvent.created, 12);
  assert.equal(s.runner.notable.length, 8);
});

test('docs proxy: DOCS_EXTRA_REPOS serve only their globs (read and list); listing filters to documentation files; root listing of a scoped repo is allowed but filtered', async () => {
  const { docs, github } = build();
  assert.deepEqual(docs.allowedRepos, [...REPOS, 'example-org/axle-docs']);
  const page = await docs.read({ repo: 'example-org/axle-docs', path: 'wiki/cost-management.md' });
  assert.match(page.text, /^---\ntitle: Cost management/);
  await assert.rejects(
    docs.read({ repo: 'example-org/axle-docs', path: 'README.md' }),
    (e) => e.status === 403 && /outside the documentation scope/.test(e.message),
  );
  const list = await docs.list({ repo: 'example-org/axle-docs', path: 'wiki/' });
  assert.equal(list.path, 'wiki');
  assert.deepEqual(
    list.entries.map((e) => [e.name, e.type]),
    [
      ['README.md', 'file'],
      ['cost-management.md', 'file'],
      ['drafts', 'dir'],
    ],
    'png dropped, dir kept',
  );
  const n = github.calls.length;
  await docs.list({ repo: 'example-org/axle-docs', path: 'wiki' });
  assert.equal(github.calls.length, n, 'cached');
  const root = await docs.list({ repo: 'example-org/axle-docs', path: '' });
  assert.deepEqual(
    root.entries.map((e) => e.name),
    ['wiki'],
    'root README is outside wiki/**; the wiki directory shows',
  );
  await assert.rejects(
    docs.list({ repo: 'example-org/axle-docs', path: 'src' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    docs.list({ repo: 'example-org/axle-docs', path: 'wiki/missing' }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    docs.list({ repo: 'example-org/axle-docs', path: '../wiki' }),
    (e) => e.status === 400,
  );
  const unscoped = await docs.list({ repo: 'example-org/axle', path: 'docs' }).catch((e) => e);
  assert.equal(
    unscoped.status,
    404,
    'digest repos are unrestricted; the fake has no such directory',
  );
  assert.equal(validateDirPath('wiki/'), 'wiki');
  assert.equal(validateDirPath(''), '');
  assert.equal(validateDirPath('.'), '');
  const only = new Docs({
    github,
    config: { repos: [], extraRepos: ['example-org/axle-docs:wiki/**'] },
  });
  assert.equal(only.enabled, true, 'extra repos alone enable the proxy');
});

test('docs proxy: hub-admin skills under docs/skills/hub-admin are listable and readable', async () => {
  const { docs, github } = build();
  const skill = 'docs/skills/hub-admin/mattermost-desk/SKILL.md';
  github.docs[`example-org/axle|main|${skill}`] = '---\nname: mattermost-desk\n---\n';
  github.docs['example-org/axle|main|docs/skills/hub-admin/README.md'] = '# Hub-admin skills\n';
  github.dirs['example-org/axle|main|docs/skills/hub-admin'] = [
    {
      name: 'README.md',
      path: 'docs/skills/hub-admin/README.md',
      type: 'file',
      size: 20,
      sha: 'h1',
    },
    {
      name: 'mattermost-desk',
      path: 'docs/skills/hub-admin/mattermost-desk',
      type: 'dir',
      size: 0,
      sha: 'h2',
    },
    {
      name: 'planka-desk',
      path: 'docs/skills/hub-admin/planka-desk',
      type: 'dir',
      size: 0,
      sha: 'h3',
    },
    {
      name: 'terraform-apply',
      path: 'docs/skills/hub-admin/terraform-apply',
      type: 'dir',
      size: 0,
      sha: 'h4',
    },
  ];
  github.docs['example-org/axle|main|docs/skills/hub-admin/terraform-apply/SKILL.md'] =
    '---\nname: terraform-apply\n---\n';
  const page = await docs.read({ repo: 'example-org/axle', path: skill });
  assert.match(page.text, /name: mattermost-desk/);
  const apply = await docs.read({
    repo: 'example-org/axle',
    path: 'docs/skills/hub-admin/terraform-apply/SKILL.md',
  });
  assert.match(apply.text, /name: terraform-apply/);
  const list = await docs.list({ repo: 'example-org/axle', path: 'docs/skills/hub-admin' });
  assert.deepEqual(
    list.entries.map((e) => e.name),
    ['README.md', 'mattermost-desk', 'planka-desk', 'terraform-apply'],
  );

  const scoped = new Docs({
    github,
    config: { repos: [], extraRepos: ['example-org/axle:docs/**'] },
  });
  const again = await scoped.read({ repo: 'example-org/axle', path: skill });
  assert.match(again.text, /mattermost-desk/);
  const scopedList = await scoped.list({ repo: 'example-org/axle', path: 'docs/skills/hub-admin' });
  assert.equal(scopedList.count, 4);
  await assert.rejects(
    scoped.read({ repo: 'example-org/axle', path: 'services/control-api/README.md' }),
    (e) => e.status === 403,
    'a docs/** glob still refuses code',
  );

  const wikiOnly = new Docs({
    github,
    config: { repos: [], extraRepos: ['example-org/axle-docs:wiki/**'] },
  });
  await assert.rejects(
    wikiOnly.read({ repo: 'example-org/axle-docs', path: skill }),
    (e) => e.status === 403,
    'the product-wiki repo does not serve hub-admin skills',
  );
});

test('docs proxy: a customer edge reads the platform skill through the platform hub, not its own GitHub App', async () => {
  const github = fakeGithub();
  const skill = 'docs/skills/hub-admin/premium-model-use/SKILL.md';
  const forwarded = [];
  const hub = {
    doc: async (q) => {
      forwarded.push(['doc', q]);
      return {
        repo: q.repo,
        path: q.path,
        ref: q.ref,
        sha: 'deadbeef',
        size: 11,
        truncated: false,
        text: '# premium\n',
      };
    },
    docList: async (q) => {
      forwarded.push(['list', q]);
      return {
        repo: q.repo,
        path: q.path,
        ref: q.ref,
        count: 1,
        entries: [{ name: 'SKILL.md', path: skill, type: 'file', size: 11, sha: 'deadbeef' }],
      };
    },
  };
  const docs = new Docs({
    github,
    config: {
      repos: ['tenant-d/tenant-d-fleet'],
      extraRepos: ['brightwire-ai/axle:docs/**|services/control-api/README.md'],
    },
    platformRepo: (fullName) => (fullName === 'brightwire-ai/axle' ? hub : null),
  });
  const page = await docs.read({ repo: 'brightwire-ai/axle', path: skill });
  assert.equal(page.ref, 'main');
  assert.equal(page.sha, 'deadbeef');
  assert.equal(page.text, '# premium\n');
  assert.equal(
    github.calls.some((c) => String(c).startsWith('getFile')),
    false,
    'the customer App is not asked',
  );
  const again = await docs.read({ repo: 'axle', path: skill });
  assert.equal(again.repo, 'brightwire-ai/axle');
  assert.equal(
    forwarded.filter((row) => row[0] === 'doc').length,
    1,
    'the second read is the edge cache',
  );
  await assert.rejects(
    () => docs.read({ repo: 'brightwire-ai/axle', path: 'README.md' }),
    (e) => e.status === 403 && /outside the documentation scope/.test(e.message),
    'a docs/** glob still refuses a path outside it, before the hub',
  );
  assert.equal(forwarded.length, 1);
  github.docs['tenant-d/tenant-d-fleet|main|README.md'] = '# fleet\n';
  const local = await docs.read({
    repo: 'tenant-d/tenant-d-fleet',
    path: 'README.md',
  });
  assert.match(local.text, /fleet/);
  assert.equal(
    github.calls.some((c) => String(c).includes('tenant-d-fleet')),
    true,
    'a same-org repo stays on the local App',
  );
  const list = await docs.list({ repo: 'axle', path: 'docs/skills/hub-admin/premium-model-use' });
  assert.equal(list.ref, 'main');
  assert.equal(list.count, 1);
  assert.equal(list.entries[0].path, skill);
  assert.deepEqual(forwarded[1], [
    'list',
    { repo: 'brightwire-ai/axle', path: 'docs/skills/hub-admin/premium-model-use', ref: 'main' },
  ]);
});

test('docs proxy: a repository name resolves when it matches one served repo', async () => {
  const { docs } = build();
  const page = await docs.read({ repo: 'axle', path: 'docs/operations/fleet-operations-guide.md' });
  assert.equal(page.repo, 'example-org/axle');
  assert.match(page.text, /Fleet Operations Guide/);
  const list = await docs.list({ repo: 'axle-docs', path: 'wiki' });
  assert.equal(list.repo, 'example-org/axle-docs');
  assert.equal(list.count, 3);
  await assert.rejects(
    () => docs.read({ repo: '', path: 'README.md' }),
    (e) => e.status === 400 && /repo is required/.test(e.message),
  );
  await assert.rejects(
    () => docs.read({ repo: 'nope', path: 'README.md' }),
    (e) => e.status === 403 && /not in DIGEST_REPOS/.test(e.message),
  );
  const both = new Docs({
    github: docs.github,
    config: { repos: ['example-org/axle', 'other-org/axle'] },
  });
  await assert.rejects(
    () => both.read({ repo: 'axle', path: 'docs/operations/fleet-operations-guide.md' }),
    (e) => e.status === 400 && /owner\/name/.test(e.message),
  );
  const full = await both.read({
    repo: 'example-org/axle',
    path: 'docs/operations/fleet-operations-guide.md',
  });
  assert.equal(full.repo, 'example-org/axle');
});

test('docs routes: hub-admin may read and list by tenants:read, including a repository name; reviewer is refused', async () => {
  const { docs } = build();
  const HUB = 'H'.repeat(48);
  const reviewer = mintHubAgentToken('reviewer');
  const rows = {
    [reviewer.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reviewer',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
  };
  const hubKey = makeKey('RS256', 'hub-docs');
  const acmeKey = makeKey('RS256', 'acme-docs');
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    oidc: verifier,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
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
        docs,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({ headers: { authorization: `Bearer ${t}` } });
  try {
    let res = await fetch(
      `${base}/api/docs?repo=axle&path=docs/operations/fleet-operations-guide.md`,
      as(mint(hubKey, claims())),
    );
    assert.equal(res.status, 200, 'hub-admin tenants:read reads docs');
    const page = await res.json();
    assert.equal(page.repo, 'example-org/axle');
    assert.match(page.text, /Fleet Operations Guide/);
    res = await fetch(`${base}/api/docs/list?repo=axle-docs&path=wiki`, as(mint(hubKey, claims())));
    assert.equal(res.status, 200, 'hub-admin tenants:read lists docs');
    assert.equal((await res.json()).repo, 'example-org/axle-docs');
    res = await fetch(
      `${base}/api/docs?repo=example-org/axle&path=docs/operations/fleet-operations-guide.md`,
      as(reviewer.token),
    );
    assert.equal(res.status, 403, 'reviewer has no tenants:read');
    assert.match((await res.json()).error, /scope tenants:read required/);
    res = await fetch(
      `${base}/api/docs/list?repo=example-org/axle-docs&path=wiki`,
      as(reviewer.token),
    );
    assert.equal(res.status, 403, 'reviewer cannot list docs');
    assert.match((await res.json()).error, /scope tenants:read required/);
    const spoke = mint(
      acmeKey,
      claims({
        iss: 'https://auth.example.test/realms/client-acme',
        email: 'it@acme.example.test',
        groups: ['/spoke-admins'],
      }),
    );
    res = await fetch(
      `${base}/api/docs?repo=axle&path=docs/operations/fleet-operations-guide.md`,
      as(spoke),
    );
    assert.equal(res.status, 403, 'spoke-admin is refused on the hub docs route');
    assert.match((await res.json()).error, /tenant-bound operator token on a hub route/);
  } finally {
    server.close();
  }
});

test('docs proxy: a repo in both DIGEST_REPOS and DOCS_EXTRA_REPOS is scoped by its globs; the digest default excludes extra repos', async () => {
  const { docs } = build({ extraRepos: ['example-org/axle:docs/**'] });
  await assert.rejects(
    docs.read({ repo: 'example-org/axle', path: 'services/x/README.md' }),
    (e) => e.status === 403,
    'README outside docs/** refused',
  );
  const d = await docs.read({
    repo: 'example-org/axle',
    path: 'docs/operations/fleet-operations-guide.md',
  });
  assert.equal(d.sha, 'abc123');
  const { loadConfig } = await import('../src/config.js');
  const base = {
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'x',
    DB_PASSWORD: 'y',
    RUNNER_ALLOWED_REPOS: 'example-org/fleet,example-org/axle,example-org/axle-docs',
    DOCS_EXTRA_REPOS: 'example-org/axle-docs:wiki/**',
  };
  assert.deepEqual(
    loadConfig(base).digest.repos,
    ['example-org/fleet', 'example-org/axle'],
    'docs repo excluded from the digest by default',
  );
  assert.deepEqual(
    loadConfig({ ...base, DIGEST_REPOS: 'example-org/fleet,example-org/axle-docs' }).digest.repos,
    ['example-org/fleet', 'example-org/axle-docs'],
    'an explicit DIGEST_REPOS wins',
  );
  assert.deepEqual(loadConfig(base).runners.allowedRepos, [
    'example-org/fleet',
    'example-org/axle',
    'example-org/axle-docs',
  ]);
});

test('guide dedupe accepts qualified repo names from the actual guide history', () => {
  const expected = '2026-11-13|axle#1445|runbook';
  assert.equal(
    changeLogLineKey(
      '- 2026-11-13 brightwire-ai/axle#1445 (runbook, modified) Forward customer reads',
    ),
    expected,
  );
  assert.equal(
    changeLogLineKey('- 2026-11-13 axle#1445 (runbook, modified) Forward customer reads'),
    expected,
  );
});

test('guide proposal cap counts new operations after filtering already-recorded changes', async () => {
  const { digest } = build();
  const changes = Array.from({ length: 21 }, (_, i) => ({
    mergedAt: '2026-09-21T10:00:00Z',
    repo: 'example-org/axle',
    number: 200 + i,
    kind: 'runbook',
    status: 'modified',
    title: `Change ${i}`,
    path: `docs/runbooks/change-${i}.md`,
    guideSection: 'Runbook index (section 14)',
  }));
  digest.rollingGuide = async () => ({
    pr: null,
    seen: changes.slice(0, 20).map(practiceChangeKey),
  });
  const result = await digest.buildGuideProposal(changes);
  assert.equal(
    result.ops.length,
    1,
    'the new change after twenty recorded changes is still proposed',
  );
  assert.match(result.ops[0].line, /axle#220/);
});
