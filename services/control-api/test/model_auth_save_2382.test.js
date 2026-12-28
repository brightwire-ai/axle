import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import { ModelAuthStatus, validateStatusInput } from '../src/modelauth.js';
import { FakeAudit, FakePool } from './fakes.js';

const HUMAN_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  client: 'pulse',
};

const VALUES = [
  'sidecar:',
  '  modelAuthChain:',
  '    enabled: true',
  '    openaiModel: openai/gpt-5.6-sol',
  '    xaiToolCap: 350',
  '',
].join('\n');

const ALLOWLIST = [
  'egress:',
  '  allowlist:',
  '    - class: openai-subscription',
  '      hosts:',
  '        - .openai.com',
  '        - .chatgpt.com',
  '',
].join('\n');

const POLICY_GRANT = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  '  org/fleet:',
  '    b:',
  '      - spokes/**',
  'hubAgent:',
  '  mergeWhenGreen:',
  '    - b',
  '',
].join('\n');

function pickerReport() {
  return validateStatusInput({
    reportedAt: new Date().toISOString(),
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai-codex',
            status: 'ok',
            defaultModel: 'openai/gpt-5.6-sol',
            models: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-5.7'] },
            gatewayModels: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-5.7'] },
          },
        ],
      },
    ],
  });
}

function fakePool() {
  const rows = new Map();
  const pool = new FakePool();
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    const q = String(sql);
    if (/INSERT INTO model_auth_status/i.test(q)) {
      rows.set(params[0], {
        slug: params[0],
        reportedAt: params[1],
        agents: JSON.parse(params[2]),
        failoverOrder: params[3] ? JSON.parse(params[3]) : null,
        capabilities: params[4] ? JSON.parse(params[4]) : null,
        seats: params[5] ? JSON.parse(params[5]) : null,
        receivedAt: new Date().toISOString(),
      });
      return { rows: [] };
    }
    if (/FROM model_auth_status WHERE slug/i.test(q)) {
      const r = rows.get(params[0]);
      return { rows: r ? [r] : [] };
    }
    if (/FROM assistant_model_prefs/i.test(q)) {
      return { rows: [] };
    }
    return origQuery(sql, params);
  };
  return pool;
}

function patchOf(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const out = [`@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`];
  for (let i = start; i < endA; i++) out.push(`-${a[i]}`);
  for (let i = start; i < endB; i++) out.push(`+${b[i]}`);
  return out.length > 1 ? out.join('\n') : null;
}

/**
 * Stateful fake GitHub modeling branch refs, PR metadata lag, concurrent writes,
 * PR title/body updates, and diff/CI/merge gates.
 */
function makeStatefulGitHub({ checks = null, prFileDetails = {} } = {}) {
  const files = {
    'main:spokes/acme/values.yaml': VALUES,
    'main:spokes/acme/egress-allowlist.yaml': ALLOWLIST,
    'main:policies/merge-classes.yaml': POLICY_GRANT,
  };
  const heads = { main: 'base-sha' };
  const prs = new Map();
  const prPushed = new Map();
  let seq = 0;
  let nextPr = 41;
  const openCalls = [];
  const updateCalls = [];
  const mergeCalls = [];
  const headShaCalls = [];
  let pullRequestCalls = 0;
  let onPullRequest = null;

  const gh = {
    files,
    heads,
    prs,
    openCalls,
    updateCalls,
    mergeCalls,
    headShaCalls,
    checks,
    prFileDetails,
    get pullRequestCalls() {
      return pullRequestCalls;
    },
    setOnPullRequest(fn) {
      onPullRequest = fn;
    },
    async headSha(_repo, branch) {
      headShaCalls.push(branch);
      return heads[branch] ?? null;
    },
    async getFile(_repo, path, ref) {
      const text = files[`${ref}:${path}`];
      return text === undefined ? null : { text, sha: `blob-${ref}-${path}` };
    },
    async listPullRequests(_repo, { state = 'open', head } = {}) {
      const branch = head ? head.split(':').slice(1).join(':') : null;
      return [...prs.values()]
        .filter((p) => p.state === state && (!branch || p.headRef === branch))
        .map((p) => ({ ...p }));
    },
    async openPullRequest(input) {
      openCalls.push(input);
      const sha = `sha-${++seq}`;
      heads[input.branch] = sha;
      for (const [path, content] of Object.entries(input.files || {})) {
        files[`${sha}:${path}`] = content;
      }
      const existing = [...prs.values()].find(
        (p) => p.state === 'open' && p.headRef === input.branch,
      );
      if (existing) {
        existing.headSha = sha;
        existing.title = input.title;
        existing.body = input.body;
        prPushed.set(existing.number, { base: input.base, files: { ...(input.files || {}) } });
        return {
          number: existing.number,
          url: existing.url,
          branch: input.branch,
          sha,
          reused: true,
        };
      }
      const number = nextPr++;
      const url = `https://github.example/${input.repo}/pull/${number}`;
      prs.set(number, {
        number,
        url,
        headRef: input.branch,
        headRepo: input.repo,
        headSha: sha,
        baseRef: input.base,
        state: 'open',
        merged: false,
        draft: input.draft === true,
        mergeable: true,
        mergeableState: 'clean',
        author: input.author?.name || 'axle-control-api',
        title: input.title,
        body: input.body,
      });
      prPushed.set(number, { base: input.base, files: { ...(input.files || {}) } });
      return { number, url, branch: input.branch, sha, reused: false };
    },
    async updatePullRequest(repo, number, patch) {
      updateCalls.push({ repo, number, patch });
      const pr = prs.get(Number(number));
      if (!pr) throw new Error(`missing PR ${number}`);
      if (patch.title !== undefined) pr.title = patch.title;
      if (patch.body !== undefined) pr.body = patch.body;
      return { ...pr };
    },
    async pullRequest(_repo, number) {
      pullRequestCalls += 1;
      const pr = prs.get(Number(number));
      if (!pr) return null;
      const copy = { ...pr };
      if (typeof onPullRequest === 'function') {
        return onPullRequest(copy, pullRequestCalls);
      }
      return copy;
    },
    async pullRequestFilesPage(_repo, number, { perPage = 30, page = 1 } = {}) {
      if (gh.prFileDetails[number]) return { page, perPage, files: gh.prFileDetails[number] };
      const pushed = prPushed.get(Number(number));
      const out = [];
      for (const [path, after] of Object.entries(pushed?.files || {})) {
        const before = files[`${pushed.base}:${path}`] ?? '';
        const patch = patchOf(before, after);
        if (patch) {
          out.push({
            filename: path,
            status: 'modified',
            additions: 1,
            deletions: 1,
            sha: null,
            patch,
          });
        }
      }
      return { page, perPage, files: out };
    },
    async commitChecks(repo, sha) {
      if (typeof gh.checks === 'function') return gh.checks(repo, sha);
      if (gh.checks) return gh.checks;
      return { pending: 0, failed: 0, total: 2, names: ['fleet-ci', 'values-lint'] };
    },
    async listPullRequestReviews() {
      return [];
    },
    async mergePullRequest(repo, number, { method = 'squash', sha, title } = {}) {
      const pr = prs.get(Number(number));
      if (pr) {
        pr.merged = true;
        pr.state = 'closed';
      }
      mergeCalls.push({ repo, number: Number(number), method, sha, title });
      return { sha: `merge-${number}`, merged: true, message: 'ok' };
    },
  };
  return gh;
}

function makeStatus(github, { sleep = null, headSyncDelaysMs } = {}) {
  const sleeps = [];
  const status = new ModelAuthStatus({
    pool: fakePool(),
    audit: new FakeAudit(),
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    mergeWaitSeconds: 0,
    mergePollSeconds: 1,
    ...(headSyncDelaysMs ? { headSyncDelaysMs } : {}),
    sleep:
      sleep ||
      (async (ms) => {
        sleeps.push(ms);
      }),
  });
  return { status, sleeps };
}

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function realGithubClient(fetchImpl) {
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  return client;
}

test('(1): delayed PR metadata after push retries while branch ref matches pushed SHA and succeeds', async () => {
  clearMergeClassesCache();
  const github = makeStatefulGitHub();
  const { status, sleeps } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  // Simulate GitHub PR metadata lagging behind the pushed branch ref for the first 2 reads.
  github.setOnPullRequest((pr, callNum) =>
    callNum <= 2 ? { ...pr, headSha: 'sha-stale-previous' } : pr,
  );

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );

  assert.equal(out.merged, true);
  assert.equal(out.pr.number, 41);
  assert.equal(out.pr.sha, 'sha-1');
  assert.equal(github.pullRequestCalls, 3, 'retried PR metadata read until it matched pushed SHA');
  assert.equal(sleeps.length, 2, 'backed off between stale PR metadata reads');
  assert.deepEqual(github.headShaCalls, [
    'model-auth/acme/openai-model-save',
    'model-auth/acme/openai-model-save',
  ]);
  assert.equal(github.mergeCalls.length, 1);
  assert.equal(github.mergeCalls[0].sha, 'sha-1');
  clearMergeClassesCache();
});

test('(1b): persistently lagging PR metadata fails closed with 409 after bounded retries', async () => {
  clearMergeClassesCache();
  const github = makeStatefulGitHub();
  const { status, sleeps } = makeStatus(github, { headSyncDelaysMs: [10, 20, 30] });
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  github.setOnPullRequest((pr) => ({ ...pr, headSha: 'sha-forever-stale' }));

  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /head moved/.test(e.message),
  );
  assert.deepEqual(sleeps, [10, 20, 30]);
  assert.equal(github.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('(2): true concurrent write on branch refuses immediately with 409 head-moved without merging', async () => {
  clearMergeClassesCache();
  // Case A: branch ref and PR head both moved to a concurrent commit before readback.
  const ghA = makeStatefulGitHub();
  const { status: statusA, sleeps: sleepsA } = makeStatus(ghA);
  await statusA.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  ghA.setOnPullRequest((pr) => {
    ghA.heads['model-auth/acme/openai-model-save'] = 'sha-concurrent';
    return { ...pr, headSha: 'sha-concurrent' };
  });
  await assert.rejects(
    statusA.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /head moved/.test(e.message),
  );
  assert.equal(sleepsA.length, 0, 'does not retry when branch ref diverged');
  assert.equal(ghA.mergeCalls.length, 0);

  // Case B: PR metadata is still stale at previous SHA, while branch ref already moved to concurrent commit.
  const ghB = makeStatefulGitHub();
  const { status: statusB, sleeps: sleepsB } = makeStatus(ghB);
  await statusB.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  ghB.setOnPullRequest((pr) => {
    ghB.heads['model-auth/acme/openai-model-save'] = 'sha-concurrent-2';
    return { ...pr, headSha: 'sha-stale-previous' };
  });
  await assert.rejects(
    statusB.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /head moved/.test(e.message),
  );
  assert.equal(sleepsB.length, 0, 'fails immediately when ref diverges even if PR metadata lags');
  assert.equal(ghB.mergeCalls.length, 0);

  // Case C: concurrent writer moves the branch mid-retry.
  const ghC = makeStatefulGitHub();
  let callsC = 0;
  const { status: statusC, sleeps: sleepsC } = makeStatus(ghC, {
    headSyncDelaysMs: [10, 20, 30],
    sleep: async (ms) => {
      sleepsC.push(ms);
      ghC.heads['model-auth/acme/openai-model-save'] = 'sha-concurrent-mid-retry';
    },
  });
  await statusC.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  ghC.setOnPullRequest((pr) => {
    callsC += 1;
    return { ...pr, headSha: callsC === 1 ? 'sha-stale-previous' : 'sha-concurrent-mid-retry' };
  });
  await assert.rejects(
    statusC.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /head moved/.test(e.message),
  );
  assert.equal(sleepsC.length, 1, 'stops retrying as soon as concurrent divergence is observed');
  assert.equal(ghC.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('(3): repeated identical save avoids pushing a duplicate commit, refreshes stale title/body, surfaces PR link & pending state, and merges when green', async () => {
  clearMergeClassesCache();
  const github = makeStatefulGitHub({
    checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] },
  });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const first = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(first.merged, false);
  assert.equal(first.pr.number, 41);
  assert.equal(first.pr.url, 'https://github.example/org/fleet/pull/41');
  assert.equal(first.pr.sha, 'sha-1');
  assert.match(first.reason, /checks are still pending/);
  assert.equal(github.openCalls.length, 1);

  // Simulate an open PR whose title was stale from an earlier model while files already match.
  github.prs.get(41).title =
    'model-auth(spoke acme): openai subscription default -> openai/gpt-5.4';

  // Second identical Save while checks are pending must NOT push a duplicate commit,
  // must refresh the stale PR title, and must surface the PR link & pending state.
  const second = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(github.openCalls.length, 1, 'identical save must not push a duplicate commit');
  assert.equal(second.merged, false);
  assert.equal(second.pr.reused, true);
  assert.equal(second.pr.number, 41);
  assert.equal(second.pr.url, 'https://github.example/org/fleet/pull/41');
  assert.equal(second.pr.sha, 'sha-1');
  assert.match(second.reason, /checks are still pending/);
  assert.equal(
    github.prs.get(41).title,
    'model-auth(spoke acme): openai subscription default -> openai/gpt-5.5',
    'stale PR title refreshed even when no new commit is pushed',
  );
  assert.equal(github.updateCalls.length, 1);

  // Once checks turn green, saving again reuses the same head and merges it (still no duplicate commit).
  github.checks = { pending: 0, failed: 0, total: 2, names: ['fleet-ci'] };
  const third = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(github.openCalls.length, 1, 'still no duplicate commit');
  assert.equal(third.merged, true);
  assert.equal(third.pr.number, 41);
  assert.equal(third.pr.sha, 'sha-1');
  assert.equal(github.mergeCalls.length, 1);
  assert.equal(github.mergeCalls[0].sha, 'sha-1');
  assert.equal(
    github.mergeCalls[0].title,
    'model-auth(spoke acme): openai subscription default -> openai/gpt-5.5 (#41)',
  );
  clearMergeClassesCache();
});

test('(3b): reused PR still enforces all diff gates and refuses wider changes', async () => {
  clearMergeClassesCache();
  const github = makeStatefulGitHub({
    checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] },
  });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  await status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN);
  assert.equal(github.openCalls.length, 1);

  // Inject an out-of-scope file into the PR diff before the repeat save.
  github.checks = { pending: 0, failed: 0, total: 2, names: ['fleet-ci'] };
  github.prFileDetails[41] = [
    {
      filename: 'spokes/acme/values.yaml',
      patch: '-    openaiModel: openai/gpt-5.6-sol\n+    openaiModel: openai/gpt-5.5',
    },
    {
      filename: 'policies/merge-classes.yaml',
      patch: '-  unlisted: b\n+  unlisted: a',
    },
  ];

  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /must change only/.test(e.message),
  );
  assert.equal(github.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('(4): reused PR with changed model pushes new commit and updates PR title and body', async () => {
  clearMergeClassesCache();
  const github = makeStatefulGitHub({
    checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] },
  });
  // Simulate an openPullRequest implementation that leaves the reused PR title/body stale
  // so we also prove ModelAuthStatus reconciles stale metadata on reused PRs.
  const origOpen = github.openPullRequest.bind(github);
  github.openPullRequest = async (input) => {
    const existing = [...github.prs.values()].find(
      (p) => p.state === 'open' && p.headRef === input.branch,
    );
    const oldTitle = existing?.title;
    const oldBody = existing?.body;
    const res = await origOpen(input);
    if (existing) {
      existing.title = oldTitle;
      existing.body = oldBody;
    }
    return res;
  };
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const first = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(first.merged, false);
  assert.equal(
    github.prs.get(41).title,
    'model-auth(spoke acme): openai subscription default -> openai/gpt-5.5',
  );

  // Switch selection to openai/gpt-5.7 while checks turn green.
  github.checks = { pending: 0, failed: 0, total: 2, names: ['fleet-ci'] };
  const second = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.7' },
    HUMAN_ADMIN,
  );
  assert.equal(github.openCalls.length, 2, 'changed model pushes a new commit');
  assert.equal(second.merged, true);
  assert.equal(second.model, 'openai/gpt-5.7');
  assert.equal(second.pr.number, 41);
  assert.equal(second.pr.reused, true);
  assert.equal(
    github.prs.get(41).title,
    'model-auth(spoke acme): openai subscription default -> openai/gpt-5.7',
  );
  assert.match(github.prs.get(41).body, /\| To \| openai\/gpt-5\.7 \|/);
  assert.equal(
    github.mergeCalls[0].title,
    'model-auth(spoke acme): openai subscription default -> openai/gpt-5.7 (#41)',
  );
  clearMergeClassesCache();
});

test('(github.js): openPullRequest skips duplicate commit on identical tree and refreshes stale PR title/body', async () => {
  const calls = [];
  const client = realGithubClient(async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path, body });

    if (method === 'GET' && path === '/repos/org/fleet/git/ref/heads/main') {
      return jsonResponse({ object: { sha: 'base-sha' } });
    }
    if (
      method === 'GET' &&
      path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
    ) {
      return jsonResponse({ object: { sha: 'existing-head-sha' } });
    }
    if (method === 'GET' && path === '/repos/org/fleet/git/commits/existing-head-sha') {
      return jsonResponse({ sha: 'existing-head-sha', tree: { sha: 'same-tree-sha' } });
    }
    if (method === 'POST' && path === '/repos/org/fleet/git/blobs') {
      return jsonResponse({ sha: 'blob-sha-1' });
    }
    if (method === 'POST' && path === '/repos/org/fleet/git/trees') {
      // Git returns the same tree SHA when file contents are identical.
      return jsonResponse({ sha: 'same-tree-sha' });
    }
    if (method === 'GET' && path.startsWith('/repos/org/fleet/pulls?head=')) {
      return jsonResponse([
        {
          number: 99,
          html_url: 'https://github.com/org/fleet/pull/99',
          title: 'model-auth(spoke acme): openai subscription default -> openai/gpt-5.4',
          body: 'old body',
        },
      ]);
    }
    if (method === 'PATCH' && path === '/repos/org/fleet/pulls/99') {
      return jsonResponse({
        number: 99,
        html_url: 'https://github.com/org/fleet/pull/99',
        title: body.title,
        body: body.body,
      });
    }
    throw new Error(`unexpected GitHub call: ${method} ${path}`);
  });

  const pr = await client.openPullRequest({
    repo: 'org/fleet',
    base: 'main',
    branch: 'model-auth/acme/openai-model-save',
    files: { 'spokes/acme/values.yaml': VALUES },
    title: 'model-auth(spoke acme): openai subscription default -> openai/gpt-5.5',
    body: 'new body',
    author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
    draft: false,
  });

  assert.deepEqual(pr, {
    number: 99,
    url: 'https://github.com/org/fleet/pull/99',
    branch: 'model-auth/acme/openai-model-save',
    sha: 'existing-head-sha',
    reused: true,
  });
  assert.ok(
    !calls.some((c) => c.method === 'POST' && c.path.endsWith('/git/commits')),
    'must not create a duplicate commit when tree SHA is unchanged',
  );
  assert.ok(
    !calls.some((c) => c.method === 'PATCH' && c.path.includes('/git/refs/heads/')),
    'must not patch branch ref when tree SHA is unchanged',
  );
  const patchPr = calls.find((c) => c.method === 'PATCH' && c.path === '/repos/org/fleet/pulls/99');
  assert.ok(patchPr, 'must refresh stale PR title and body');
  assert.deepEqual(patchPr.body, {
    title: 'model-auth(spoke acme): openai subscription default -> openai/gpt-5.5',
    body: 'new body',
  });
});

test('(github.js): openPullRequest commits changed files and updates reused PR title/body', async () => {
  const calls = [];
  const client = realGithubClient(async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path, body });

    if (method === 'GET' && path === '/repos/org/fleet/git/ref/heads/main') {
      return jsonResponse({ object: { sha: 'base-sha' } });
    }
    if (
      method === 'GET' &&
      path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
    ) {
      return jsonResponse({ object: { sha: 'old-head-sha' } });
    }
    if (method === 'GET' && path === '/repos/org/fleet/git/commits/old-head-sha') {
      return jsonResponse({ sha: 'old-head-sha', tree: { sha: 'old-tree-sha' } });
    }
    if (method === 'POST' && path === '/repos/org/fleet/git/blobs') {
      return jsonResponse({ sha: 'blob-sha-2' });
    }
    if (method === 'POST' && path === '/repos/org/fleet/git/trees') {
      return jsonResponse({ sha: 'new-tree-sha' });
    }
    if (method === 'POST' && path === '/repos/org/fleet/git/commits') {
      return jsonResponse({ sha: 'new-head-sha' });
    }
    if (
      method === 'PATCH' &&
      path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save'
    ) {
      return jsonResponse({ object: { sha: 'new-head-sha' } });
    }
    if (method === 'GET' && path.startsWith('/repos/org/fleet/pulls?head=')) {
      return jsonResponse([
        {
          number: 99,
          html_url: 'https://github.com/org/fleet/pull/99',
          title: 'model-auth(spoke acme): openai subscription default -> openai/gpt-5.5',
          body: 'old body',
        },
      ]);
    }
    if (method === 'PATCH' && path === '/repos/org/fleet/pulls/99') {
      return jsonResponse({
        number: 99,
        html_url: 'https://github.com/org/fleet/pull/99',
        title: body.title,
        body: body.body,
      });
    }
    throw new Error(`unexpected GitHub call: ${method} ${path}`);
  });

  const pr = await client.openPullRequest({
    repo: 'org/fleet',
    base: 'main',
    branch: 'model-auth/acme/openai-model-save',
    files: { 'spokes/acme/values.yaml': VALUES.replace('gpt-5.6-sol', 'gpt-5.7') },
    title: 'model-auth(spoke acme): openai subscription default -> openai/gpt-5.7',
    body: 'updated body for gpt-5.7',
    author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
    draft: false,
  });

  assert.deepEqual(pr, {
    number: 99,
    url: 'https://github.com/org/fleet/pull/99',
    branch: 'model-auth/acme/openai-model-save',
    sha: 'new-head-sha',
    reused: true,
  });
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/repos/org/fleet/git/commits'));
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'PATCH' &&
        c.path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save',
    ),
  );
  const patchPr = calls.find((c) => c.method === 'PATCH' && c.path === '/repos/org/fleet/pulls/99');
  assert.ok(patchPr, 'must update reused PR title and body when model changed');
  assert.deepEqual(patchPr.body, {
    title: 'model-auth(spoke acme): openai subscription default -> openai/gpt-5.7',
    body: 'updated body for gpt-5.7',
  });
});

test('(github.js): openPullRequest skips PATCH when title/body already match and still creates commit + PR for new branch', async () => {
  // 1. Identical tree + identical title/body -> no commit, no ref patch, no PR patch.
  const callsReuse = [];
  const reuseClient = realGithubClient(async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = String(url).replace('https://api.github.com', '');
    callsReuse.push({ method, path });
    if (method === 'GET' && path === '/repos/org/fleet/git/ref/heads/main')
      return jsonResponse({ object: { sha: 'base-sha' } });
    if (
      method === 'GET' &&
      path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
    )
      return jsonResponse({ object: { sha: 'head-sha' } });
    if (method === 'GET' && path === '/repos/org/fleet/git/commits/head-sha')
      return jsonResponse({ sha: 'head-sha', tree: { sha: 'tree-sha' } });
    if (method === 'POST' && path === '/repos/org/fleet/git/blobs')
      return jsonResponse({ sha: 'blob-sha' });
    if (method === 'POST' && path === '/repos/org/fleet/git/trees')
      return jsonResponse({ sha: 'tree-sha' });
    if (method === 'GET' && path.startsWith('/repos/org/fleet/pulls?head='))
      return jsonResponse([
        {
          number: 99,
          html_url: 'https://github.com/org/fleet/pull/99',
          title: 'same title',
          body: 'same body',
        },
      ]);
    throw new Error(`unexpected GitHub call: ${method} ${path}`);
  });
  const reused = await reuseClient.openPullRequest({
    repo: 'org/fleet',
    base: 'main',
    branch: 'model-auth/acme/openai-model-save',
    files: { 'spokes/acme/values.yaml': VALUES },
    title: 'same title',
    body: 'same body',
    draft: false,
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.sha, 'head-sha');
  assert.ok(!callsReuse.some((c) => c.method === 'PATCH'));

  // 2. Brand new branch (404 on ref) -> creates ref, creates commit, patches ref, opens PR.
  const callsNew = [];
  const newClient = realGithubClient(async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = String(url).replace('https://api.github.com', '');
    callsNew.push({ method, path });
    if (method === 'GET' && path === '/repos/org/fleet/git/ref/heads/main')
      return jsonResponse({ object: { sha: 'base-sha' } });
    if (
      method === 'GET' &&
      path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
    )
      return jsonResponse({ message: 'Not Found' }, 404);
    if (method === 'POST' && path === '/repos/org/fleet/git/refs')
      return jsonResponse({ ref: 'refs/heads/model-auth/acme/openai-model-save' }, 201);
    if (method === 'GET' && path === '/repos/org/fleet/git/commits/base-sha')
      return jsonResponse({ sha: 'base-sha', tree: { sha: 'base-tree-sha' } });
    if (method === 'POST' && path === '/repos/org/fleet/git/blobs')
      return jsonResponse({ sha: 'blob-sha' });
    if (method === 'POST' && path === '/repos/org/fleet/git/trees')
      return jsonResponse({ sha: 'new-tree-sha' });
    if (method === 'POST' && path === '/repos/org/fleet/git/commits')
      return jsonResponse({ sha: 'first-commit-sha' });
    if (
      method === 'PATCH' &&
      path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save'
    )
      return jsonResponse({ object: { sha: 'first-commit-sha' } });
    if (method === 'GET' && path.startsWith('/repos/org/fleet/pulls?head='))
      return jsonResponse([]);
    if (method === 'POST' && path === '/repos/org/fleet/pulls')
      return jsonResponse({ number: 100, html_url: 'https://github.com/org/fleet/pull/100' }, 201);
    throw new Error(`unexpected GitHub call: ${method} ${path}`);
  });
  const created = await newClient.openPullRequest({
    repo: 'org/fleet',
    base: 'main',
    branch: 'model-auth/acme/openai-model-save',
    files: { 'spokes/acme/values.yaml': VALUES.replace('gpt-5.6-sol', 'gpt-5.5') },
    title: 'first title',
    body: 'first body',
    draft: false,
  });
  assert.deepEqual(created, {
    number: 100,
    url: 'https://github.com/org/fleet/pull/100',
    branch: 'model-auth/acme/openai-model-save',
    sha: 'first-commit-sha',
    reused: false,
  });
  assert.ok(callsNew.some((c) => c.method === 'POST' && c.path === '/repos/org/fleet/git/commits'));
  assert.ok(callsNew.some((c) => c.method === 'POST' && c.path === '/repos/org/fleet/pulls'));
});

test('(multi-file spoke save): identical spoke save with egress allowlist reuses without duplicate commit, and differing egress file pushes update', async () => {
  clearMergeClassesCache();
  const github = makeStatefulGitHub({
    checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] },
  });
  // Spoke lacks subscription egress hosts on main, so Save composes BOTH values.yaml and egress-allowlist.yaml.
  github.files['main:spokes/acme/egress-allowlist.yaml'] = 'egress:\n  allowlist: []\n';
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const first = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(first.merged, false);
  assert.equal(github.openCalls.length, 1);

  // Repeat identical save: both files match at head -> no duplicate commit.
  const second = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(github.openCalls.length, 1);
  assert.equal(second.pr.reused, true);
  assert.equal(second.pr.sha, first.pr.sha);

  // If the egress file on the branch drifted, repeat save pushes an update rather than reusing stale files.
  github.files[`${first.pr.sha}:spokes/acme/egress-allowlist.yaml`] = 'egress:\n  allowlist: []\n';
  const third = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(github.openCalls.length, 2);
  assert.equal(third.pr.number, first.pr.number);
  clearMergeClassesCache();
});
