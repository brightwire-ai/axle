// Spoke issue filing, pure pieces (card 9000000000000001141): the spoke-issue contract (tools,
// arguments, slug, daily cap, status rows) and the filing service against a faked repos backend.
// No repos.js import here: this file runs without the service dependencies. The GitHub-facing
// behaviour (allowlist, redaction, from:<spoke> label, audit rows, the routes) is in
// spoke_issue.test.js.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpokeIssueFiling } from '../src/spoke-issue.js';
import {
  assertSpokeIssueArguments,
  assessSpokeIssueCap,
  hubIssueCaller,
  SPOKE_ISSUE_MARKER,
  SPOKE_ISSUE_POLICY_VERSION,
  SPOKE_ISSUE_TOOLS,
  SPOKE_REFUSED_WRITES,
  spokeCommentFooter,
  spokeIssueCatalog,
  spokeIssueSlug,
  spokeIssueStatusRows,
  spokeWriteRefusal,
} from '../src/spoke-issue-contract.js';

const GH_TOKEN = `ghp_${'a'.repeat(36)}`;

test("contract: the cap counts today's linked rows, the status rows are shaped, arguments and slug are checked", () => {
  const today = new Date('2026-11-12T10:00:00Z');
  const yesterday = new Date('2026-11-11T10:00:00Z');
  const hubIssueRow = (number, createdAt) => ({
    id: `old-${number}`,
    slug: 'acme',
    kind: 'support',
    status: 'open',
    payload: {
      [SPOKE_ISSUE_MARKER]: {
        repo: 'example-org/axle',
        number,
        url: `https://github.com/example-org/axle/issues/${number}`,
        filedBy: 'tenant:acme',
      },
    },
    createdAt,
    updatedAt: createdAt,
  });
  const rows = [
    hubIssueRow(1, yesterday),
    hubIssueRow(2, today),
    hubIssueRow(3, today),
    {
      id: 'r',
      slug: 'acme',
      kind: 'support',
      payload: { note: 'not an issue filing' },
      createdAt: today,
    },
  ];
  const under = assessSpokeIssueCap(rows, { cap: 3, now: today.getTime() });
  assert.equal(under.blocked, false);
  assert.equal(under.filedToday, 2);
  assert.equal(assessSpokeIssueCap(rows, { cap: 2, now: today.getTime() }).blocked, true);
  assert.equal(assessSpokeIssueCap([], { cap: 10, now: today.getTime() }).blocked, false);

  const listed = spokeIssueStatusRows(rows);
  assert.deepEqual(
    listed.map((row) => row.number),
    [1, 2, 3],
  );
  assert.equal(listed[1].requestId, 'old-2');
  assert.equal(listed[1].repo, 'example-org/axle');

  assert.deepEqual(assertSpokeIssueArguments('hub_issue_file', { title: 't', body: 'b' }), {
    title: 't',
    body: 'b',
  });
  assert.deepEqual(assertSpokeIssueArguments('hub_issue_status', {}), {});
  assert.throws(
    () => assertSpokeIssueArguments('hub_issue_file', { title: 't', body: 'b', repo: 'axle' }),
    /unexpected argument repo/,
  );
  assert.throws(
    () => assertSpokeIssueArguments('hub_issue_file', { title: 't' }),
    /body is required/,
  );
  assert.throws(
    () => assertSpokeIssueArguments('repos_issue_create', {}),
    /unknown spoke issue tool/,
  );
  assert.deepEqual(assertSpokeIssueArguments('hub_repo_file', { path: 'README.md', ref: 'main' }), {
    path: 'README.md',
    ref: 'main',
  });
  assert.throws(
    () => assertSpokeIssueArguments('hub_repo_file', { path: 'README.md', repo: 'axle' }),
    /unexpected argument repo/,
  );
  assert.throws(() => assertSpokeIssueArguments('hub_repo_search', {}), /q is required/);
  assert.deepEqual(assertSpokeIssueArguments('hub_issue', { number: '12' }), { number: 12 });
  assert.deepEqual(
    assertSpokeIssueArguments('hub_issue', {
      number: 1519,
      repo: 'example-org/example-fleet',
    }),
    { number: 1519, repo: 'example-org/example-fleet' },
  );
  assert.deepEqual(assertSpokeIssueArguments('hub_repo_pull', { number: '2285' }), {
    number: 2285,
  });
  assert.deepEqual(
    assertSpokeIssueArguments('hub_repo_pull_diff', { number: 2285, repo: 'example-fleet' }),
    { number: 2285, repo: 'example-fleet' },
  );
  assert.deepEqual(assertSpokeIssueArguments('hub_repo_comment', { id: '7756237824' }), {
    id: 7756237824,
  });
  assert.throws(
    () => assertSpokeIssueArguments('hub_repo_pull', { number: 1, body: 'no' }),
    /unexpected argument body/,
  );
  assert.throws(
    () => assertSpokeIssueArguments('hub_issues', { state: 'closed' }),
    /unexpected argument state/,
  );

  assert.equal(spokeIssueSlug({ kind: 'tenant', slug: 'acme' }), 'acme');
  assert.equal(
    spokeIssueSlug({ kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' }),
    'acme',
  );
  assert.equal(spokeIssueSlug({ kind: 'tenant', binding: 'hub' }), null);
  assert.equal(spokeIssueSlug({ kind: 'hub-agent', role: 'admin' }), null);

  // Hub callers are on by default. Plain spoke agents are not hub callers.
  assert.equal(hubIssueCaller({ kind: 'hub-agent', role: 'admin', persona: 'main' }), true);
  assert.equal(hubIssueCaller({ kind: 'hub-agent', role: 'engineering', persona: 'eng' }), true);
  assert.equal(
    hubIssueCaller({
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'casey@example.test',
    }),
    true,
  );
  assert.equal(
    hubIssueCaller({ kind: 'service-account', binding: 'hub', client: 'grok-bot' }),
    true,
  );
  assert.equal(hubIssueCaller({ kind: 'hub' }), true);
  assert.equal(hubIssueCaller({ kind: 'tenant', slug: 'acme', role: 'spoke-admin' }), false);
  assert.equal(
    hubIssueCaller({ kind: 'human', role: 'spoke-user', binding: 'tenant:acme' }),
    false,
  );
  assert.equal(
    hubIssueCaller({ kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' }),
    false,
  );
  assert.equal(hubIssueCaller({ kind: 'runner', slug: 'acme' }), false);
  assert.equal(hubIssueCaller(null), false);

  const catalog = spokeIssueCatalog({ kind: 'tenant', slug: 'acme', binding: 'tenant:acme' });
  assert.deepEqual(
    catalog.map((tool) => tool.name),
    [...SPOKE_ISSUE_TOOLS],
  );
  assert.deepEqual(spokeIssueCatalog({ kind: 'human', role: 'hub-admin', binding: 'hub' }), []);
  assert.deepEqual(spokeIssueCatalog(null), []);
  assert.equal(SPOKE_ISSUE_POLICY_VERSION, '2026-12-16.1');
  assert.equal(
    catalog.some((tool) => tool.name === 'hub_repo_issue_state'),
    false,
    'issue close and reopen are not a spoke tool',
  );
  assert.equal(spokeCommentFooter('acme', 'main'), '— spoke acme (persona main), via Axle MCP');
  assert.equal(spokeCommentFooter('acme', ''), '— spoke acme, via Axle MCP');
  assert.deepEqual(
    assertSpokeIssueArguments('hub_repo_comment_create', { number: '12', body: 'hi' }),
    {
      number: 12,
      body: 'hi',
    },
  );
  assert.deepEqual(
    assertSpokeIssueArguments('hub_repo_labels', { number: 4, add: ['bug'], remove: ['docs'] }),
    { number: 4, add: ['bug'], remove: ['docs'] },
  );
  assert.throws(
    () => assertSpokeIssueArguments('hub_repo_comment_update', { id: 1, body: 'x', merge: true }),
    /unexpected argument merge/,
  );
  assert.throws(
    () => assertSpokeIssueArguments('hub_repo_issue_state', { number: 4, state: 'closed' }),
    /unknown spoke issue tool/,
  );
  assert.throws(() => assertSpokeIssueArguments('hub_repo_labels', { number: 4 }), /add or remove/);
  for (const action of SPOKE_REFUSED_WRITES) {
    assert.match(spokeWriteRefusal(action), /stay refused/);
  }
  assert.equal(spokeWriteRefusal('comment'), null);
});

/** Faked repos backend: records the filing call, answers like Repos.createIssue would. */
function fakeRepos() {
  return {
    calls: [],
    async createIssue(input) {
      this.calls.push(input);
      return {
        repo: 'example-org/axle',
        number: 1439,
        url: 'https://github.com/example-org/axle/issues/1439',
        labels: input.spoke ? [`from:${input.spoke.slug}`] : input.labels,
        redactions: 1,
      };
    },
  };
}

function fakeRequests(rows = []) {
  return {
    rows,
    async supportRows(slug) {
      return this.rows.filter((row) => row.slug === slug);
    },
    async create(slug, input) {
      const row = {
        id: `req-${this.rows.length + 1}`,
        slug,
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        status: 'open',
        requester: 'tenant',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      this.rows.push(row);
      return { ...row };
    },
  };
}

const tenants = { mustExist: async (slug) => ({ slug }) };
const principal = { kind: 'tenant', slug: 'acme', persona: 'main' };

test('SpokeIssueFiling: disabled spoke refused, daily cap refused before GitHub, happy path links a support request', async () => {
  const repos = fakeRepos();
  const requests = fakeRequests();
  const filing = new SpokeIssueFiling({ repos, requests, tenants, config: { tenants: ['acme'] } });

  // Default is on. The fleet kill switch and a per-spoke opt-out refuse before GitHub.
  const off = new SpokeIssueFiling({
    repos,
    requests: fakeRequests(),
    tenants,
    config: { enabled: false },
  });
  await assert.rejects(
    () => off.file({ slug: 'acme', persona: 'main', title: 't', body: 'b', principal }),
    (e) => e.status === 403 && /SPOKE_ISSUE_ENABLED/.test(e.message),
  );
  await assert.rejects(
    () => off.createComment({ slug: 'acme', number: 1, body: 'note', persona: 'main', principal }),
    (e) => e.status === 403 && /SPOKE_ISSUE_ENABLED/.test(e.message),
  );
  const opted = new SpokeIssueFiling({
    repos,
    requests: fakeRequests(),
    tenants,
    config: { optOut: ['acme'] },
  });
  await assert.rejects(
    () => opted.file({ slug: 'acme', persona: 'main', title: 't', body: 'b', principal }),
    (e) => e.status === 403 && /SPOKE_ISSUE_OPT_OUT/.test(e.message),
  );
  await assert.rejects(
    () => opted.setLabels({ slug: 'acme', number: 1, add: ['bug'], principal }),
    (e) => e.status === 403 && /SPOKE_ISSUE_OPT_OUT/.test(e.message),
  );
  const other = new SpokeIssueFiling({
    repos,
    requests: fakeRequests(),
    tenants,
    config: { optOut: ['canary'] },
  });
  assert.equal(other.enabledFor('acme'), true);
  assert.equal(repos.calls.length, 0);

  // Rate cap: two filings already today, cap 2 -> refused before the repos backend is asked.
  const today = new Date();
  const capped = new SpokeIssueFiling({
    repos,
    requests: fakeRequests([
      {
        id: 'a',
        slug: 'acme',
        kind: 'support',
        status: 'open',
        payload: { [SPOKE_ISSUE_MARKER]: { number: 10 } },
        createdAt: today,
        updatedAt: today,
      },
      {
        id: 'b',
        slug: 'acme',
        kind: 'support',
        status: 'open',
        payload: { [SPOKE_ISSUE_MARKER]: { number: 11 } },
        createdAt: today,
        updatedAt: today,
      },
    ]),
    tenants,
    config: { tenants: ['acme'], dailyCap: 2 },
  });
  await assert.rejects(
    () => capped.file({ slug: 'acme', persona: 'main', title: 't', body: 'b', principal }),
    (e) => e.status === 429 && /cap 2/.test(e.message),
  );
  assert.equal(repos.calls.length, 0);

  // Happy path: one issue, one linked support request, the spoke label requested.
  const out = await filing.file({
    slug: 'acme',
    persona: 'main',
    title: 'Runner briefs stall on retry',
    body: `It stalls. Token: ${GH_TOKEN}`,
    principal,
  });
  assert.equal(out.repo, 'example-org/axle');
  assert.equal(out.number, 1439);
  assert.deepEqual(out.labels, ['from:acme']);
  assert.equal(out.remainingToday, 9);
  assert.equal(repos.calls.length, 1);
  assert.equal(repos.calls[0].repo, 'axle', 'the repo is fixed server-side');
  assert.deepEqual(repos.calls[0].spoke, { slug: 'acme', persona: 'main' });
  const request = requests.rows.at(-1);
  assert.equal(request.kind, 'support');
  assert.equal(request.payload[SPOKE_ISSUE_MARKER].number, 1439);
  assert.equal(request.payload[SPOKE_ISSUE_MARKER].url, out.url);
  assert.equal(request.summary.includes(GH_TOKEN), false, 'the request summary is redacted');

  // Status: this spoke's filed issues only, read-only.
  const status = await filing.status({ slug: 'acme' });
  assert.equal(status.slug, 'acme');
  assert.equal(status.count, 1);
  assert.equal(status.issues[0].number, 1439);
  assert.equal(status.issues[0].requestId, out.requestId);
});
