// Hub Pulse default-model Save: a stale save branch must not 409 when the tip
// differs from current main by only the one subscription model key (#90).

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

const VALUES_PATH = 'spokes/acme/values.yaml';
const EGRESS_PATH = 'spokes/acme/egress-allowlist.yaml';
const SAVE_BRANCH = 'model-auth/acme/openai-model-save';
const POLICY_PATH = 'policies/merge-classes.yaml';

const OLD_VALUES = [
  'gateway:',
  '  image: registry.example.com/gateway@sha256:old',
  '  memory: 256Mi',
  'sidecar:',
  '  modelAuthChain:',
  '    enabled: true',
  '    openaiModel: openai/gpt-5.6-sol',
  '    xaiToolCap: 350',
  '',
].join('\n');

const MAIN_VALUES = [
  'gateway:',
  '  image: registry.example.com/gateway@sha256:new',
  '  memory: 512Mi',
  'sidecar:',
  '  modelAuthChain:',
  '    enabled: true',
  '    openaiModel: openai/gpt-5.6-sol',
  '    xaiToolCap: 350',
  '',
].join('\n');

const COMPOSED_VALUES = MAIN_VALUES.replace('openai/gpt-5.6-sol', 'openai/gpt-5.5');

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

function filesAt(store, ref) {
  const prefix = `${ref}:`;
  const out = {};
  for (const [key, text] of Object.entries(store)) {
    if (key.startsWith(prefix)) out[key.slice(prefix.length)] = text;
  }
  return out;
}

function snapshot(store, sha, files) {
  for (const [path, text] of Object.entries(files)) store[`${sha}:${path}`] = text;
}

/**
 * GitHub stand-in for a fleet whose save branch was opened weeks ago.
 * PR files are the merge-base three-dot list. compareCommits is tip vs current main.
 */
function makeStaleSaveGitHub({
  tipValues,
  mergeBaseValues = OLD_VALUES,
  currentMainValues = MAIN_VALUES,
  extraTipFiles = {},
  resetRef = true,
} = {}) {
  const oldSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const mainSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const staleSha = 'cccccccccccccccccccccccccccccccccccccccc';
  const files = {};
  snapshot(files, oldSha, {
    [VALUES_PATH]: mergeBaseValues,
    [EGRESS_PATH]: ALLOWLIST,
    [POLICY_PATH]: POLICY_GRANT,
  });
  snapshot(files, mainSha, {
    [VALUES_PATH]: currentMainValues,
    [EGRESS_PATH]: ALLOWLIST,
    [POLICY_PATH]: POLICY_GRANT,
  });
  snapshot(files, staleSha, {
    [VALUES_PATH]: tipValues,
    [EGRESS_PATH]: ALLOWLIST,
    [POLICY_PATH]: POLICY_GRANT,
    ...extraTipFiles,
  });
  snapshot(files, 'main', filesAt(files, mainSha));

  const heads = { main: mainSha, [SAVE_BRANCH]: staleSha };
  const parents = { [oldSha]: [], [mainSha]: [oldSha], [staleSha]: [oldSha] };
  const trees = {
    [oldSha]: filesAt(files, oldSha),
    [mainSha]: filesAt(files, mainSha),
    [staleSha]: filesAt(files, staleSha),
  };
  const prs = new Map();
  const mergeCalls = [];
  const rebuildCalls = [];
  const closed = [];
  const openCalls = [];
  let seq = 0;
  const pr = {
    number: 17,
    url: 'https://github.example/org/fleet/pull/17',
    headRef: SAVE_BRANCH,
    headRepo: 'org/fleet',
    headSha: staleSha,
    baseRef: 'main',
    state: 'open',
    merged: false,
    draft: false,
    mergeable: true,
    mergeableState: 'behind',
    author: 'axle-control-api',
    title: 'stale save',
    body: 'stale save',
  };
  prs.set(17, pr);

  const rememberCommit = (sha, parent, tree) => {
    parents[sha] = [parent];
    trees[sha] = { ...tree };
    snapshot(files, sha, tree);
  };

  const gh = {
    files,
    heads,
    prs,
    mergeCalls,
    rebuildCalls,
    closed,
    openCalls,
    resetRef,
    async headSha(_repo, branch) {
      return heads[branch] ?? null;
    },
    async getFile(_repo, path, ref) {
      const sha = heads[ref] || ref;
      const text = files[`${sha}:${path}`] ?? files[`${ref}:${path}`];
      return text === undefined ? null : { text, sha: `blob-${sha}-${path}` };
    },
    async listPullRequests(_repo, { state = 'open', head } = {}) {
      const branch = head ? head.split(':').slice(1).join(':') : null;
      return [...prs.values()]
        .filter((p) => p.state === state && (!branch || p.headRef === branch))
        .map((p) => ({ ...p }));
    },
    async pullRequest(_repo, number) {
      const hit = prs.get(Number(number));
      return hit ? { ...hit } : null;
    },
    async pullRequestFilesPage(_repo, number, { perPage = 30, page = 1 } = {}) {
      const hit = prs.get(Number(number));
      const tip = trees[hit.headSha] || {};
      const base = trees[oldSha] || {};
      const names = new Set([...Object.keys(tip), ...Object.keys(base)]);
      const out = [];
      for (const path of names) {
        const patch = patchOf(base[path] ?? '', tip[path] ?? '');
        if (patch)
          out.push({
            filename: path,
            status: base[path] === undefined ? 'added' : 'modified',
            additions: 1,
            deletions: 1,
            sha: null,
            patch,
          });
      }
      return { page, perPage, files: out };
    },
    async compareCommits(_repo, base, head) {
      const baseSha = heads[base] || base;
      const headSha = heads[head] || head;
      const left = trees[baseSha] || filesAt(files, baseSha);
      const right = trees[headSha] || filesAt(files, headSha);
      const names = new Set([...Object.keys(left), ...Object.keys(right)]);
      const changed = [];
      for (const path of names) {
        const patch = patchOf(left[path] ?? '', right[path] ?? '');
        if (patch)
          changed.push({
            filename: path,
            status:
              left[path] === undefined
                ? 'added'
                : right[path] === undefined
                  ? 'removed'
                  : 'modified',
            previousFilename: null,
            patch,
          });
      }
      const behind = headSha !== staleSha && parents[headSha]?.[0] === mainSha ? 0 : 12;
      return {
        status: behind ? 'diverged' : 'ahead',
        aheadBy: 1,
        behindBy: behind,
        files: changed,
        commits: [{ sha: headSha, message: 'save', date: null }],
      };
    },
    async compareStatus(repo, base, head) {
      return (await this.compareCommits(repo, base, head))?.status || null;
    },
    async treeFiles(_repo, ref) {
      const sha = heads[ref] || ref;
      const tree = trees[sha] || filesAt(files, sha);
      return {
        truncated: false,
        files: Object.keys(tree).map((path) => ({ path, sha: `blob-${sha}-${path}`, size: 1 })),
      };
    },
    async openPullRequest(input) {
      openCalls.push(input);
      const parent = heads[input.branch] || heads[input.base] || mainSha;
      const parentTree = { ...(trees[parent] || filesAt(files, parent)) };
      const sha = `sha-open-${++seq}`;
      const tree = { ...parentTree, ...input.files };
      rememberCommit(sha, parent, tree);
      heads[input.branch] = sha;
      const existing = [...prs.values()].find(
        (p) => p.state === 'open' && p.headRef === input.branch,
      );
      if (existing) {
        existing.headSha = sha;
        existing.title = input.title;
        existing.body = input.body;
        existing.mergeableState = parents[sha]?.[0] === mainSha ? 'clean' : 'behind';
        return {
          number: existing.number,
          url: existing.url,
          branch: input.branch,
          sha,
          reused: true,
        };
      }
      const number = 40 + prs.size;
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
      return { number, url, branch: input.branch, sha, reused: false };
    },
    async rebuildBranchFromBase(input) {
      rebuildCalls.push(input);
      if (!resetRef) {
        const err = new Error('ref update refused');
        err.status = 422;
        throw err;
      }
      const baseSha = heads[input.base] || mainSha;
      const baseTree = { ...(trees[baseSha] || filesAt(files, baseSha)) };
      const sha = `sha-rebuild-${++seq}`;
      rememberCommit(sha, baseSha, { ...baseTree, ...input.files });
      heads[input.branch] = sha;
      const existing = [...prs.values()].find(
        (p) => p.state === 'open' && p.headRef === input.branch,
      );
      if (existing) {
        existing.headSha = sha;
        existing.mergeableState = 'clean';
      }
      return { branch: input.branch, sha, baseSha };
    },
    async updatePullRequest(_repo, number, patch) {
      const hit = prs.get(Number(number));
      if (!hit) throw new Error(`missing PR ${number}`);
      if (patch.state === 'closed') {
        hit.state = 'closed';
        closed.push(Number(number));
      }
      if (patch.title !== undefined) hit.title = patch.title;
      if (patch.body !== undefined) hit.body = patch.body;
      return { ...hit };
    },
    async commitChecks() {
      return { pending: 0, failed: 0, total: 2, names: ['fleet-ci', 'values-lint'] };
    },
    async listPullRequestReviews() {
      return [];
    },
    async mergePullRequest(repo, number, { method = 'squash', sha } = {}) {
      const hit = prs.get(Number(number));
      if (hit) {
        hit.merged = true;
        hit.state = 'closed';
      }
      mergeCalls.push({ repo, number: Number(number), method, sha });
      return { sha: `merge-${number}`, merged: true, message: 'ok' };
    },
  };
  return gh;
}

function makeStatus(github) {
  return new ModelAuthStatus({
    pool: fakePool(),
    audit: new FakeAudit(),
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    mergeWaitSeconds: 0,
    mergePollSeconds: 1,
    sleep: async () => {},
  });
}

test('saveDefaultModel: a stale save branch whose tip is only the one key vs current main merges', async () => {
  clearMergeClassesCache();
  const github = makeStaleSaveGitHub({ tipValues: COMPOSED_VALUES });
  const status = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const mixed = await github.pullRequestFilesPage('org/fleet', 17, { perPage: 5, page: 1 });
  const mixedPatch = mixed.files.find((f) => f.filename === VALUES_PATH)?.patch || '';
  assert.match(mixedPatch, /sha256:old/, 'the merge-base PR file list still carries the old image');
  assert.match(
    mixedPatch,
    /512Mi/,
    'the merge-base PR file list still carries the later memory change',
  );

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(github.mergeCalls.length, 1);
  const head = github.heads[out.pr.branch];
  const saved = await github.getFile('org/fleet', VALUES_PATH, head);
  assert.equal(saved.text, COMPOSED_VALUES);
  clearMergeClassesCache();
});

test('saveDefaultModel: a stale save branch with extra tip changes is rebuilt from current main, then merges', async () => {
  clearMergeClassesCache();
  const extraTip = COMPOSED_VALUES.replace('xaiToolCap: 350', 'xaiToolCap: 900');
  const github = makeStaleSaveGitHub({ tipValues: extraTip });
  const status = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.ok(
    github.rebuildCalls.length >= 1,
    'the extra-change branch is rebuilt from current main',
  );
  assert.equal(github.rebuildCalls[0].base, 'main');
  assert.equal(github.rebuildCalls[0].files[VALUES_PATH], COMPOSED_VALUES);
  const saved = await github.getFile('org/fleet', VALUES_PATH, github.heads[out.pr.branch]);
  assert.equal(saved.text, COMPOSED_VALUES);
  assert.equal(github.mergeCalls.length, 1);
  clearMergeClassesCache();
});

test('saveDefaultModel: a genuine multi-key tip vs current main is still refused 409', async () => {
  clearMergeClassesCache();
  const github = makeStaleSaveGitHub({
    tipValues: MAIN_VALUES,
    mergeBaseValues: MAIN_VALUES,
  });
  const origOpen = github.openPullRequest.bind(github);
  github.openPullRequest = async (input) => {
    const widened = {
      ...input,
      files: {
        ...input.files,
        [VALUES_PATH]: String(input.files[VALUES_PATH]).replace(
          'xaiToolCap: 350',
          'xaiToolCap: 900',
        ),
      },
    };
    return origOpen(widened);
  };
  const origRebuild = github.rebuildBranchFromBase.bind(github);
  github.rebuildBranchFromBase = async (input) => {
    const widened = {
      ...input,
      files: {
        ...input.files,
        [VALUES_PATH]: String(input.files[VALUES_PATH]).replace(
          'xaiToolCap: 350',
          'xaiToolCap: 900',
        ),
      },
    };
    return origRebuild(widened);
  };
  const status = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) =>
      e.status === 409 &&
      (/more than the one subscription model key/.test(e.message) ||
        /head file is not the one-key change/.test(e.message)),
  );
  assert.equal(github.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: a refused ref reset closes the stale pull request and opens a dated branch', async () => {
  clearMergeClassesCache();
  const extraTip = COMPOSED_VALUES.replace('xaiToolCap: 350', 'xaiToolCap: 900');
  const github = makeStaleSaveGitHub({ tipValues: extraTip, resetRef: false });
  const status = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.deepEqual(github.closed, [17]);
  assert.match(out.pr.branch, /^model-auth\/acme\/openai-model-save-\d{8}/);
  assert.equal(github.mergeCalls.length, 1);
  clearMergeClassesCache();
});

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

test('(github.js): rebuildBranchFromBase commits on current base and moves the existing branch ref', async () => {
  const calls = [];
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init = {}) => {
      const method = init.method || 'GET';
      const path = String(url).replace('https://api.github.com', '');
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/repos/org/fleet/git/ref/heads/main') {
        return jsonResponse({ object: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } });
      }
      if (
        method === 'GET' &&
        path === '/repos/org/fleet/git/commits/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      ) {
        return jsonResponse({
          sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          tree: { sha: 'base-tree' },
        });
      }
      if (method === 'POST' && path === '/repos/org/fleet/git/blobs') {
        return jsonResponse({ sha: 'blob-values' });
      }
      if (method === 'POST' && path === '/repos/org/fleet/git/trees') {
        return jsonResponse({ sha: 'new-tree' });
      }
      if (method === 'POST' && path === '/repos/org/fleet/git/commits') {
        return jsonResponse({ sha: 'dddddddddddddddddddddddddddddddddddddddd' });
      }
      if (
        method === 'GET' &&
        path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
      ) {
        const moved = calls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save',
        );
        return jsonResponse({
          object: {
            sha: moved
              ? 'dddddddddddddddddddddddddddddddddddddddd'
              : 'cccccccccccccccccccccccccccccccccccccccc',
          },
        });
      }
      if (
        method === 'PATCH' &&
        path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save'
      ) {
        return jsonResponse({ object: { sha: body.sha } });
      }
      throw new Error(`unexpected GitHub call: ${method} ${path}`);
    },
  });
  client.installation = { token: 'ghs_cached', exp: 1_700_000_120_000 };

  const out = await client.rebuildBranchFromBase({
    repo: 'org/fleet',
    base: 'main',
    branch: 'model-auth/acme/openai-model-save',
    files: { [VALUES_PATH]: COMPOSED_VALUES },
    message: 'rebuild save branch',
    author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
  });
  assert.equal(out.sha, 'dddddddddddddddddddddddddddddddddddddddd');
  assert.equal(out.baseSha, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  const commit = calls.find(
    (c) => c.method === 'POST' && c.path === '/repos/org/fleet/git/commits',
  );
  assert.deepEqual(commit.body.parents, ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']);
  const tree = calls.find((c) => c.method === 'POST' && c.path === '/repos/org/fleet/git/trees');
  assert.equal(tree.body.base_tree, 'base-tree');
  const patch = calls.find(
    (c) =>
      c.method === 'PATCH' &&
      c.path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save',
  );
  assert.equal(patch.body.sha, 'dddddddddddddddddddddddddddddddddddddddd');
  assert.equal(patch.body.force, true);
});
