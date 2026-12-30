// Hub Pulse default-model Save: stale save branches, planner create/reuse/recover, and the merge-base guard (#90).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DEFAULT_MODEL_BRANCH_RECOVERY } from '../src/default-model-branch-reuse.js';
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
const OTHER_PATH = 'spokes/other/values.yaml';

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

const OLD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MAIN_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const STALE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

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
    if (/FROM assistant_model_prefs/i.test(q)) return { rows: [] };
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

function blobSha(text, mode = '100644') {
  return createHash('sha1')
    .update(`${mode}:${text ?? ''}`)
    .digest('hex');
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

function mergeBaseOf(parents, left, right) {
  if (left === right) return left;
  const ancestors = (sha, seen = new Set()) => {
    if (!sha || seen.has(sha)) return seen;
    seen.add(sha);
    for (const parent of parents[sha] || []) ancestors(parent, seen);
    return seen;
  };
  const rightAnc = ancestors(right);
  const queue = [left];
  const seen = new Set();
  while (queue.length) {
    const sha = queue.shift();
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    if (rightAnc.has(sha)) return sha;
    queue.push(...(parents[sha] || []));
  }
  return null;
}

/**
 * GitHub stand-in with three-dot compare (`base...head` from the merge base) and content-addressed blobs.
 */
function makeSaveGitHub({
  tipValues = COMPOSED_VALUES,
  mergeBaseValues = OLD_VALUES,
  currentMainValues = MAIN_VALUES,
  extraTipFiles = {},
  extraTipModes = {},
  draft = false,
  branchAuthor = 'axle-control-api',
  existingPr = true,
  resetRef = true,
} = {}) {
  const files = {};
  const modes = {};
  snapshot(files, OLD_SHA, {
    [VALUES_PATH]: mergeBaseValues,
    [EGRESS_PATH]: ALLOWLIST,
    [POLICY_PATH]: POLICY_GRANT,
    [OTHER_PATH]: MAIN_VALUES,
  });
  snapshot(files, MAIN_SHA, {
    [VALUES_PATH]: currentMainValues,
    [EGRESS_PATH]: ALLOWLIST,
    [POLICY_PATH]: POLICY_GRANT,
    [OTHER_PATH]: MAIN_VALUES,
  });
  snapshot(files, STALE_SHA, {
    [VALUES_PATH]: tipValues,
    [EGRESS_PATH]: ALLOWLIST,
    [POLICY_PATH]: POLICY_GRANT,
    [OTHER_PATH]: MAIN_VALUES,
    ...extraTipFiles,
  });
  for (const [path, mode] of Object.entries(extraTipModes)) modes[`${STALE_SHA}:${path}`] = mode;

  const heads = { main: MAIN_SHA };
  if (existingPr || tipValues) heads[SAVE_BRANCH] = existingPr ? STALE_SHA : undefined;
  if (existingPr) heads[SAVE_BRANCH] = STALE_SHA;
  const parents = { [OLD_SHA]: [], [MAIN_SHA]: [OLD_SHA], [STALE_SHA]: [OLD_SHA] };
  const trees = {
    [OLD_SHA]: filesAt(files, OLD_SHA),
    [MAIN_SHA]: filesAt(files, MAIN_SHA),
    [STALE_SHA]: filesAt(files, STALE_SHA),
  };
  const commitMeta = {
    [STALE_SHA]: {
      author: branchAuthor,
      email:
        branchAuthor === 'axle-control-api' ? 'control-api@axle.invalid' : 'other@example.test',
      committer: branchAuthor,
      committerEmail:
        branchAuthor === 'axle-control-api' ? 'control-api@axle.invalid' : 'other@example.test',
      message: 'save',
    },
  };
  const prs = new Map();
  const mergeCalls = [];
  const rebuildCalls = [];
  const closed = [];
  const openCalls = [];
  let seq = 0;
  let nextPr = 41;
  if (existingPr) {
    prs.set(17, {
      number: 17,
      url: 'https://github.example/org/fleet/pull/17',
      headRef: SAVE_BRANCH,
      headRepo: 'org/fleet',
      headSha: STALE_SHA,
      baseRef: 'main',
      state: 'open',
      merged: false,
      draft,
      mergeable: true,
      mergeableState: 'behind',
      author: 'axle-control-api',
      title: 'stale save',
      body: 'stale save',
    });
  }

  const rememberCommit = (sha, parentList, tree) => {
    parents[sha] = parentList;
    trees[sha] = { ...tree };
    snapshot(files, sha, tree);
    commitMeta[sha] = {
      author: 'axle-control-api',
      email: 'control-api@axle.invalid',
      committer: 'axle-control-api',
      committerEmail: 'control-api@axle.invalid',
      message: 'save',
    };
  };

  const treeDiff = (left, right, leftSha, rightSha) => {
    const names = new Set([...Object.keys(left), ...Object.keys(right)]);
    const out = [];
    for (const path of names) {
      const leftMode = modes[`${leftSha}:${path}`] || '100644';
      const rightMode = modes[`${rightSha}:${path}`] || '100644';
      const patch = patchOf(left[path] ?? '', right[path] ?? '');
      if (!patch && leftMode === rightMode && left[path] === right[path]) continue;
      if (!patch && leftMode !== rightMode) {
        out.push({
          filename: path,
          status: 'changed',
          additions: 0,
          deletions: 0,
          sha: null,
          patch: null,
        });
        continue;
      }
      if (patch)
        out.push({
          filename: path,
          status:
            left[path] === undefined ? 'added' : right[path] === undefined ? 'removed' : 'modified',
          additions: 1,
          deletions: 1,
          sha: null,
          patch,
          previousFilename: null,
        });
    }
    return out;
  };

  const gh = {
    files,
    heads,
    parents,
    trees,
    commitMeta,
    rememberCommit,
    prs,
    mergeCalls,
    rebuildCalls,
    closed,
    openCalls,
    resetRef,
    async headSha(_repo, branch) {
      if (!heads[branch]) {
        const err = new Error(`missing ${branch}`);
        err.status = 404;
        throw err;
      }
      return heads[branch];
    },
    async getFile(_repo, path, ref) {
      const sha = heads[ref] || ref;
      const text = files[`${sha}:${path}`] ?? files[`${ref}:${path}`];
      return text === undefined ? null : { text, sha: blobSha(text, modes[`${sha}:${path}`]) };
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
      const mergeBase = mergeBaseOf(parents, heads.main, hit.headSha) || OLD_SHA;
      return {
        page,
        perPage,
        files: treeDiff(trees[mergeBase] || {}, trees[hit.headSha] || {}, mergeBase, hit.headSha),
      };
    },
    async compareCommits(_repo, base, head) {
      const baseSha = heads[base] || base;
      const headSha = heads[head] || head;
      const mergeBase = mergeBaseOf(parents, baseSha, headSha);
      const left = trees[mergeBase] || {};
      const right = trees[headSha] || {};
      const baseAncestors = new Set();
      const baseQueue = [baseSha];
      while (baseQueue.length) {
        const sha = baseQueue.shift();
        if (!sha || baseAncestors.has(sha)) continue;
        baseAncestors.add(sha);
        baseQueue.push(...(parents[sha] || []));
      }
      const unique = [];
      const seenHead = new Set();
      const headQueue = [headSha];
      while (headQueue.length) {
        const sha = headQueue.shift();
        if (!sha || seenHead.has(sha) || baseAncestors.has(sha)) continue;
        seenHead.add(sha);
        unique.push(sha);
        headQueue.push(...(parents[sha] || []));
      }
      const behind = mergeBase !== baseSha;
      return {
        status:
          behind && unique.length
            ? 'diverged'
            : behind
              ? 'behind'
              : unique.length
                ? 'ahead'
                : 'identical',
        aheadBy: unique.length,
        behindBy: behind ? 1 : 0,
        mergeBaseSha: mergeBase,
        filesComplete: true,
        files: treeDiff(left, right, mergeBase, headSha),
        commits: unique.reverse().map((sha) => ({
          sha,
          message: commitMeta[sha]?.message || 'save',
          date: null,
          author: commitMeta[sha]?.author || null,
          email: commitMeta[sha]?.email || null,
          committer: commitMeta[sha]?.committer || null,
          committerEmail: commitMeta[sha]?.committerEmail || null,
        })),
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
        files: Object.entries(tree).map(([path, text]) => ({
          path,
          sha: blobSha(text, modes[`${sha}:${path}`] || '100644'),
          size: String(text ?? '').length,
          mode: modes[`${sha}:${path}`] || '100644',
        })),
      };
    },
    async openPullRequest(input) {
      openCalls.push(input);
      const parent = heads[input.branch] || heads[input.base] || MAIN_SHA;
      const parentTree = { ...(trees[parent] || filesAt(files, parent)) };
      const sha = `dddddddddddddddddddddddddddddddddddddd${String(++seq).padStart(2, '0')}`.slice(
        0,
        40,
      );
      rememberCommit(sha, [parent], { ...parentTree, ...input.files });
      heads[input.branch] = sha;
      const existing = [...prs.values()].find(
        (p) => p.state === 'open' && p.headRef === input.branch,
      );
      const mergeBase = mergeBaseOf(parents, heads.main, sha);
      if (existing) {
        existing.headSha = sha;
        existing.title = input.title;
        existing.body = input.body;
        existing.mergeableState = mergeBase === heads.main ? 'clean' : 'behind';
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
      return { number, url, branch: input.branch, sha, reused: false };
    },
    async rebuildBranchFromBase(input) {
      rebuildCalls.push(input);
      if (!resetRef) {
        const err = new Error('ref update refused');
        err.status = 422;
        throw err;
      }
      const current = heads[input.branch] || null;
      if (input.expectedSha && current && current !== input.expectedSha) {
        const err = new Error('save branch moved from the inspected head');
        err.status = 409;
        throw err;
      }
      const baseSha = input.baseSha || heads[input.base] || MAIN_SHA;
      const baseTree = { ...(trees[baseSha] || filesAt(files, baseSha)) };
      const sha = `eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee${String(++seq).padStart(2, '0')}`.slice(
        0,
        40,
      );
      rememberCommit(sha, current ? [current, baseSha] : [baseSha], {
        ...baseTree,
        ...input.files,
      });
      heads[input.branch] = sha;
      const existing = [...prs.values()].find(
        (p) => p.state === 'open' && p.headRef === input.branch,
      );
      if (existing) {
        existing.headSha = sha;
        existing.mergeableState = 'clean';
      }
      return { branch: input.branch, sha, baseSha, previousSha: current };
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
  const audit = new FakeAudit();
  const status = new ModelAuthStatus({
    pool: fakePool(),
    audit,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    mergeWaitSeconds: 0,
    mergePollSeconds: 1,
    sleep: async () => {},
  });
  return { status, audit };
}

test('saveDefaultModel: create on the compare path opens a new save pull request and merges', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ existingPr: false, tipValues: null });
  delete github.heads[SAVE_BRANCH];
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(out.pr.reused, false);
  assert.equal(github.openCalls.length, 1);
  assert.equal(github.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: reuse on the compare path keeps the current one-key pull request', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    mergeBaseValues: MAIN_VALUES,
    existingPr: true,
  });
  github.heads[SAVE_BRANCH] = STALE_SHA;
  github.prs.get(17).mergeableState = 'clean';
  github.prs.get(17).headSha = STALE_SHA;
  // Re-parent the save commit onto current main so the planner can reuse it.
  github.compareCommits = async (_repo, base, head) => {
    const baseSha = github.heads[base] || base;
    const headSha = github.heads[head] || head;
    return {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      mergeBaseSha: baseSha,
      files: [
        {
          filename: VALUES_PATH,
          status: 'modified',
          patch: patchOf(MAIN_VALUES, COMPOSED_VALUES),
        },
      ],
      commits: [
        {
          sha: headSha,
          message: 'save',
          author: 'axle-control-api',
          email: 'control-api@axle.invalid',
          committer: 'axle-control-api',
          committerEmail: 'control-api@axle.invalid',
        },
      ],
    };
  };
  github.pullRequestFilesPage = async () => ({
    page: 1,
    perPage: 5,
    files: [
      {
        filename: VALUES_PATH,
        status: 'modified',
        patch: patchOf(MAIN_VALUES, COMPOSED_VALUES),
      },
    ],
  });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(out.pr.number, 17);
  assert.equal(out.pr.reused, true);
  assert.equal(github.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: a stale save branch whose tip is only the one key vs current main is rebuilt and merges', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const { status, audit } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const mixed = await github.pullRequestFilesPage('org/fleet', 17, { perPage: 5, page: 1 });
  const mixedPatch = mixed.files.find((f) => f.filename === VALUES_PATH)?.patch || '';
  assert.match(mixedPatch, /sha256:old/);
  assert.match(mixedPatch, /512Mi/);

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(out.pr.number, 17);
  assert.equal(github.rebuildCalls.length, 1);
  assert.equal(github.rebuildCalls[0].expectedSha, STALE_SHA);
  const saved = await github.getFile('org/fleet', VALUES_PATH, github.heads[out.pr.branch]);
  assert.equal(saved.text, COMPOSED_VALUES);
  assert.ok(audit.events.some((e) => e.event === 'model-auth.default-model.branch-rebuilt'));
  clearMergeClassesCache();
});

test('saveDefaultModel: a stale save branch with extra key changes is rebuilt from current main, then merges', async () => {
  clearMergeClassesCache();
  const extraTip = COMPOSED_VALUES.replace('xaiToolCap: 350', 'xaiToolCap: 900');
  const github = makeSaveGitHub({ tipValues: extraTip });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(github.rebuildCalls.length, 1);
  assert.equal(github.rebuildCalls[0].files[VALUES_PATH], COMPOSED_VALUES);
  clearMergeClassesCache();
});

test('saveDefaultModel: a genuine non-stale multi-key PR is recovered, not rebuilt or merged', async () => {
  clearMergeClassesCache();
  const extraTip = COMPOSED_VALUES.replace('xaiToolCap: 350', 'xaiToolCap: 900');
  const github = makeSaveGitHub({
    tipValues: extraTip,
    mergeBaseValues: MAIN_VALUES,
  });
  github.parents[STALE_SHA] = [MAIN_SHA];
  github.prs.get(17).mergeableState = 'clean';
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) =>
      e.status === 409 &&
      /pull\/17/.test(e.message) &&
      String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
  );
  assert.equal(github.rebuildCalls.length, 0);
  assert.equal(github.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: an extra file, a mode-only change, or another spoke file is recovered, not rewritten', async () => {
  for (const over of [
    { extraTipFiles: { 'charts/unrelated.yaml': 'x: 1\n' } },
    { extraTipModes: { [POLICY_PATH]: '100755' } },
    { extraTipFiles: { [OTHER_PATH]: 'changed: true\n' } },
  ]) {
    clearMergeClassesCache();
    const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES, ...over });
    const before = github.heads[SAVE_BRANCH];
    const { status } = makeStatus(github);
    await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
    await assert.rejects(
      status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
      (e) =>
        e.status === 409 &&
        String(e.message).includes('https://github.example/org/fleet/pull/17') &&
        String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
    );
    assert.equal(github.heads[SAVE_BRANCH], before);
    assert.equal(github.rebuildCalls.length, 0);
    assert.equal(github.closed.length, 0);
    assert.equal(github.mergeCalls.length, 0);
  }
  clearMergeClassesCache();
});

test('saveDefaultModel: a draft pull request or a moved head is recovered without rewriting the branch', async () => {
  clearMergeClassesCache();
  const draft = makeSaveGitHub({ tipValues: COMPOSED_VALUES, draft: true });
  const { status } = makeStatus(draft);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /draft/.test(e.message) && /pull\/17/.test(e.message),
  );
  assert.equal(draft.rebuildCalls.length, 0);
  assert.equal(draft.heads[SAVE_BRANCH], STALE_SHA);

  const moved = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const movedSha = 'ffffffffffffffffffffffffffffffffffffffff';
  moved.heads[SAVE_BRANCH] = movedSha;
  const origCompare = moved.compareCommits.bind(moved);
  moved.compareCommits = async (repo, base, head) => {
    if ((moved.heads[head] || head) === movedSha) {
      return {
        status: 'diverged',
        aheadBy: 2,
        behindBy: 1,
        mergeBaseSha: OLD_SHA,
        files: [
          {
            filename: VALUES_PATH,
            status: 'modified',
            patch: patchOf(OLD_VALUES, COMPOSED_VALUES),
          },
        ],
        commits: [
          {
            sha: STALE_SHA,
            author: 'axle-control-api',
            email: 'control-api@axle.invalid',
            committer: 'axle-control-api',
            committerEmail: 'control-api@axle.invalid',
          },
          {
            sha: movedSha,
            author: 'other-writer',
            email: 'other@example.test',
            committer: 'other-writer',
            committerEmail: 'other@example.test',
          },
        ],
      };
    }
    return origCompare(repo, base, head);
  };
  const movedStatus = makeStatus(moved).status;
  await movedStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    movedStatus.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /pull\/17/.test(e.message),
  );
  assert.equal(moved.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: a refused lease does not close the pull request or open a dated branch', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES, resetRef: false });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) =>
      e.status === 409 &&
      /pull\/17/.test(e.message) &&
      String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
  );
  assert.equal(github.closed.length, 0);
  assert.equal(github.prs.get(17).state, 'open');
  assert.equal(
    [...github.prs.values()].some((p) => String(p.headRef).includes('2026')),
    false,
  );
  clearMergeClassesCache();
});

test('saveDefaultModel: an extra file after the first files page is recovered, not rewritten', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const valuesFile = {
    filename: VALUES_PATH,
    status: 'modified',
    patch: patchOf(MAIN_VALUES, COMPOSED_VALUES),
  };
  const fillers = Array.from({ length: 99 }, (_, i) => ({
    filename: `charts/filler-${String(i).padStart(2, '0')}.yaml`,
    status: 'modified',
    patch: '@@ -1 +1 @@\n-old\n+new\n',
  }));
  const hidden = {
    filename: 'charts/hidden.yaml',
    status: 'modified',
    patch: '@@ -1 +1 @@\n-old\n+new\n',
  };
  const pages = [];
  github.pullRequestFilesPage = async (_repo, _number, { perPage = 100, page = 1 } = {}) => {
    pages.push(Number(page));
    const all = [valuesFile, ...fillers, hidden];
    const start = (Number(page) - 1) * Number(perPage);
    return { page, perPage, files: all.slice(start, start + Number(perPage)) };
  };
  const before = github.heads[SAVE_BRANCH];
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) =>
      e.status === 409 &&
      /pull\/17/.test(e.message) &&
      String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
  );
  assert.equal(github.heads[SAVE_BRANCH], before);
  assert.equal(github.rebuildCalls.length, 0);
  assert.ok(pages.includes(2), 'Save reads past the first files page');
  clearMergeClassesCache();
});

test('saveDefaultModel: a full files page whose next page cannot be read fails closed', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  github.pullRequestFilesPage = async (_repo, _number, { page = 1 } = {}) => {
    if (Number(page) === 1) {
      return {
        page: 1,
        perPage: 100,
        files: Array.from({ length: 100 }, (_, i) => ({
          filename: i === 0 ? VALUES_PATH : `charts/filler-${i}.yaml`,
          status: 'modified',
          patch: '@@ -1 +1 @@\n-old\n+new\n',
        })),
      };
    }
    throw new Error('files page 2 unavailable');
  };
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 502 && /files could not be read/.test(e.message),
  );
  assert.equal(github.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: a compare error fails closed and does not rebuild', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  github.compareCommits = async () => {
    throw new Error('compare unavailable');
  };
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 502 && /could not be compared/.test(e.message),
  );
  assert.equal(github.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('mergeDefaultModelPr: a stale non-rebuilt pull request is refused by the merge-base file list', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const { status } = makeStatus(github);
  await assert.rejects(
    status.mergeDefaultModelPr('acme', {
      family: 'openai',
      model: 'openai/gpt-5.5',
      picker: { current: 'openai/gpt-5.6-sol' },
      path: VALUES_PATH,
      key: 'sidecar.modelAuthChain.openaiModel',
      text: COMPOSED_VALUES,
      pr: {
        number: 17,
        url: 'https://github.example/org/fleet/pull/17',
        branch: SAVE_BRANCH,
        sha: STALE_SHA,
      },
    }),
    (e) => e.status === 409 && /more than the one subscription model key/.test(e.message),
  );
  clearMergeClassesCache();
});

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

test('(github.js): rebuildBranchFromBase leases the inspected head and fast-forwards the save branch', async () => {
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
      if (
        method === 'GET' &&
        path === '/repos/org/fleet/git/commits/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      ) {
        return jsonResponse({
          sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          tree: { sha: 'base-tree' },
        });
      }
      if (method === 'POST' && path === '/repos/org/fleet/git/blobs')
        return jsonResponse({ sha: 'blob-values' });
      if (method === 'POST' && path === '/repos/org/fleet/git/trees')
        return jsonResponse({ sha: 'new-tree' });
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
    baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    branch: 'model-auth/acme/openai-model-save',
    files: { [VALUES_PATH]: COMPOSED_VALUES },
    message: 'rebuild save branch',
    author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
    expectedSha: 'cccccccccccccccccccccccccccccccccccccccc',
  });
  assert.equal(out.sha, 'dddddddddddddddddddddddddddddddddddddddd');
  const commit = calls.find(
    (c) => c.method === 'POST' && c.path === '/repos/org/fleet/git/commits',
  );
  assert.deepEqual(commit.body.parents, [
    'cccccccccccccccccccccccccccccccccccccccc',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  ]);
  const patch = calls.find(
    (c) =>
      c.method === 'PATCH' &&
      c.path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save',
  );
  assert.equal(patch.body.force, false);
});

test('saveDefaultModel: a refused lease returns 409 with the pull request link and recovery step', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES, resetRef: false });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) =>
      e.status === 409 &&
      /pull\/17/.test(e.message) &&
      String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
  );
  clearMergeClassesCache();
});

test('saveDefaultModel: a spoofed author, a foreign committer, or a capped commit list is not rebuilt', async () => {
  for (const commits of [
    [
      {
        sha: STALE_SHA,
        author: 'someone',
        email: 'control-api@axle.invalid',
        committer: 'axle-control-api',
        committerEmail: 'control-api@axle.invalid',
      },
    ],
    [
      {
        sha: STALE_SHA,
        author: 'axle-control-api',
        email: 'control-api@axle.invalid',
        committer: 'someone',
        committerEmail: 'other@example.test',
      },
    ],
  ]) {
    clearMergeClassesCache();
    const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
    const orig = github.compareCommits.bind(github);
    github.compareCommits = async (repo, base, head) => {
      const cmp = await orig(repo, base, head);
      return { ...cmp, commits };
    };
    const { status } = makeStatus(github);
    await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
    await assert.rejects(
      status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
      (e) => e.status === 409 && /pull\/17/.test(e.message),
    );
    assert.equal(github.rebuildCalls.length, 0);
  }

  clearMergeClassesCache();
  const capped = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const orig = capped.compareCommits.bind(capped);
  capped.compareCommits = async (repo, base, head) => {
    const cmp = await orig(repo, base, head);
    return { ...cmp, aheadBy: 250, commits: cmp.commits };
  };
  const { status } = makeStatus(capped);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /pull\/17/.test(e.message),
  );
  assert.equal(capped.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: a behind head is left for landWhenGreen instead of a pre-merge refusal', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    mergeBaseValues: MAIN_VALUES,
  });
  github.prs.get(17).mergeableState = 'behind';
  github.compareCommits = async (_repo, base, head) => ({
    status: 'ahead',
    aheadBy: 1,
    behindBy: 0,
    mergeBaseSha: github.heads[base] || base,
    files: [
      { filename: VALUES_PATH, status: 'modified', patch: patchOf(MAIN_VALUES, COMPOSED_VALUES) },
    ],
    commits: [
      {
        sha: github.heads[head] || head,
        author: 'axle-control-api',
        email: 'control-api@axle.invalid',
        committer: 'axle-control-api',
        committerEmail: 'control-api@axle.invalid',
      },
    ],
  });
  github.pullRequestFilesPage = async () => ({
    page: 1,
    perPage: 5,
    files: [
      { filename: VALUES_PATH, status: 'modified', patch: patchOf(MAIN_VALUES, COMPOSED_VALUES) },
    ],
  });
  github.pullRequestQueue = async () => ({ enabled: true, inQueue: false, base: 'main' });
  github.mergeOrEnqueue = async () => ({
    sha: STALE_SHA,
    merged: false,
    queued: true,
    position: 1,
    message: 'enqueued in the merge queue at position 1',
  });
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, false);
  assert.equal(out.queued, true);

  const noQueue = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    mergeBaseValues: MAIN_VALUES,
  });
  noQueue.prs.get(17).mergeableState = 'behind';
  noQueue.compareCommits = github.compareCommits;
  noQueue.pullRequestFilesPage = github.pullRequestFilesPage;
  const noQueueStatus = makeStatus(noQueue).status;
  await noQueueStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    noQueueStatus.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /behind and was not merged/.test(e.message),
  );
  clearMergeClassesCache();
});

test('saveDefaultModel: an error after a successful rebuild returns 409 with the pull request link', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  github.updatePullRequest = async () => {
    throw new Error('metadata update failed');
  };
  github.prs.get(17).title = 'stale title';
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) =>
      e.status === 409 &&
      /pull\/17/.test(e.message) &&
      String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
  );
  assert.equal(github.rebuildCalls.length, 1);
  assert.equal(github.closed.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: listPullRequests failure, leftover foreign branch, and recorded SHA mismatch fail closed', async () => {
  clearMergeClassesCache();
  const listed = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  listed.listPullRequests = async () => {
    throw new Error('list failed');
  };
  const listedStatus = makeStatus(listed).status;
  await listedStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    listedStatus.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 502 && /could not be listed/.test(e.message),
  );

  const leftover = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    existingPr: false,
    branchAuthor: 'other-writer',
  });
  leftover.heads[SAVE_BRANCH] = STALE_SHA;
  const leftoverStatus = makeStatus(leftover).status;
  await leftoverStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    leftoverStatus.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /leftover save branch/.test(e.message),
  );
  assert.equal(leftover.rebuildCalls.length, 0);

  const recorded = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const { status, audit } = makeStatus(recorded);
  await audit.append({
    slug: 'acme',
    event: 'model-auth.default-model.saved',
    actor: 'control-api',
    subject: 'openai',
    data: { pr: { branch: SAVE_BRANCH, sha: '1111111111111111111111111111111111111111' } },
  });
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /pull\/17/.test(e.message),
  );
  assert.equal(recorded.rebuildCalls.length, 0);
  clearMergeClassesCache();
});

test('(github.js): rebuildBranchFromBase refuses a moved or deleted save branch', async () => {
  const clientFor = (headSha) => {
    const client = new GitHubClient({
      appId: '1',
      installationId: '2',
      privateKeyPem: 'not-used',
      now: () => 1_700_000_000_000,
      fetchImpl: async (url, init = {}) => {
        const method = init.method || 'GET';
        const path = String(url).replace('https://api.github.com', '');
        if (
          method === 'GET' &&
          path === '/repos/org/fleet/git/commits/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        ) {
          return jsonResponse({
            sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            tree: { sha: 'base-tree' },
          });
        }
        if (method === 'POST' && path === '/repos/org/fleet/git/blobs')
          return jsonResponse({ sha: 'blob-values' });
        if (method === 'POST' && path === '/repos/org/fleet/git/trees')
          return jsonResponse({ sha: 'new-tree' });
        if (
          method === 'GET' &&
          path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
        ) {
          if (!headSha) return jsonResponse({ message: 'not found' }, 404);
          return jsonResponse({ object: { sha: headSha } });
        }
        throw new Error(`unexpected GitHub call: ${method} ${path}`);
      },
    });
    client.installation = { token: 'ghs_cached', exp: 1_700_000_120_000 };
    return client;
  };

  await assert.rejects(
    clientFor('ffffffffffffffffffffffffffffffffffffffff').rebuildBranchFromBase({
      repo: 'org/fleet',
      base: 'main',
      baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      branch: 'model-auth/acme/openai-model-save',
      files: { [VALUES_PATH]: COMPOSED_VALUES },
      expectedSha: 'cccccccccccccccccccccccccccccccccccccccc',
    }),
    (e) => e.status === 409 && /moved from the inspected head/.test(e.message),
  );
  await assert.rejects(
    clientFor(null).rebuildBranchFromBase({
      repo: 'org/fleet',
      base: 'main',
      baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      branch: 'model-auth/acme/openai-model-save',
      files: { [VALUES_PATH]: COMPOSED_VALUES },
      expectedSha: 'cccccccccccccccccccccccccccccccccccccccc',
    }),
    (e) => e.status === 409 && /deleted after it was inspected/.test(e.message),
  );
});

test('(github.js): rebuildBranchFromBase surfaces a non-fast-forward 422 from the ref update', async () => {
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init = {}) => {
      const method = init.method || 'GET';
      const path = String(url).replace('https://api.github.com', '');
      if (
        method === 'GET' &&
        path === '/repos/org/fleet/git/commits/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      ) {
        return jsonResponse({
          sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          tree: { sha: 'base-tree' },
        });
      }
      if (method === 'POST' && path === '/repos/org/fleet/git/blobs')
        return jsonResponse({ sha: 'blob-values' });
      if (method === 'POST' && path === '/repos/org/fleet/git/trees')
        return jsonResponse({ sha: 'new-tree' });
      if (
        method === 'GET' &&
        path === '/repos/org/fleet/git/ref/heads/model-auth%2Facme%2Fopenai-model-save'
      ) {
        return jsonResponse({ object: { sha: 'cccccccccccccccccccccccccccccccccccccccc' } });
      }
      if (method === 'POST' && path === '/repos/org/fleet/git/commits') {
        return jsonResponse({ sha: 'dddddddddddddddddddddddddddddddddddddddd' });
      }
      if (
        method === 'PATCH' &&
        path === '/repos/org/fleet/git/refs/heads/model-auth%2Facme%2Fopenai-model-save'
      ) {
        return jsonResponse({ message: 'Update is not a fast forward' }, 422);
      }
      throw new Error(`unexpected GitHub call: ${method} ${path}`);
    },
  });
  client.installation = { token: 'ghs_cached', exp: 1_700_000_120_000 };
  await assert.rejects(
    client.rebuildBranchFromBase({
      repo: 'org/fleet',
      base: 'main',
      baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      branch: 'model-auth/acme/openai-model-save',
      files: { [VALUES_PATH]: COMPOSED_VALUES },
      expectedSha: 'cccccccccccccccccccccccccccccccccccccccc',
    }),
    (e) => e.status === 422,
  );
});

test('saveDefaultModel: a pre-PR saved audit row (model ref in data.from, no pr.sha) does not block rebuilding a stale PR', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const { status, audit } = makeStatus(github);
  await audit.append({
    slug: 'acme',
    event: 'model-auth.default-model.saved',
    actor: 'human:admin@example.test via pulse',
    subject: 'openai',
    data: {
      model: 'openai/gpt-5.6-sol',
      from: 'openai/gpt-5.6-sol',
      pr: {
        number: 9,
        url: 'https://github.example/org/fleet/pull/9',
        branch: SAVE_BRANCH,
        merged: true,
        mergeSha: '9999999999999999999999999999999999999999',
      },
    },
  });
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(out.pr.number, 17);
  assert.equal(github.rebuildCalls.length, 1);
  clearMergeClassesCache();
});

test('saveDefaultModel: a pushed save commit whose merge fails is audited so a later Save can rebuild it when stale', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ existingPr: false, tipValues: null });
  delete github.heads[SAVE_BRANCH];
  let checksPass = false;
  github.commitChecks = async () =>
    checksPass
      ? { pending: 0, failed: 0, total: 2, names: ['fleet-ci', 'values-lint'] }
      : { pending: 0, failed: 1, total: 2, names: ['fleet-ci'], failedNames: ['fleet-ci'] };

  const { status, audit } = makeStatus(github);
  // An earlier save SHA already exists for this branch, so recorded SHAs are non-empty.
  await audit.append({
    slug: 'acme',
    event: 'model-auth.default-model.saved',
    actor: 'human:admin@example.test via pulse',
    subject: 'openai',
    data: {
      model: 'openai/gpt-5.6-sol',
      from: 'openai/gpt-5.5',
      pr: {
        number: 11,
        url: 'https://github.example/org/fleet/pull/11',
        branch: SAVE_BRANCH,
        sha: '1111111111111111111111111111111111111111',
        merged: true,
      },
    },
  });
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  // First Save creates a commit and PR, then mergeDefaultModelPr throws because checks failed.
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /check/.test(e.message),
  );
  const pushedSha = github.heads[SAVE_BRANCH];
  assert.ok(pushedSha, 'first Save created the branch commit');
  assert.ok(
    audit.events.some(
      (e) => e.event === 'model-auth.default-model.branch-pushed' && e.data?.sha === pushedSha,
    ),
    'pushed commit SHA is audited before mergeDefaultModelPr',
  );

  // Advance main so the open save PR becomes stale, then turn checks green.
  const main2Sha = '2222222222222222222222222222222222222222';
  const main2Values = MAIN_VALUES.replace('512Mi', '1Gi');
  github.rememberCommit(main2Sha, [MAIN_SHA], {
    ...github.trees[MAIN_SHA],
    [VALUES_PATH]: main2Values,
  });
  github.heads.main = main2Sha;
  checksPass = true;

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(github.rebuildCalls.length, 1);
  assert.equal(github.rebuildCalls[0].expectedSha, pushedSha);
  clearMergeClassesCache();
});

test('saveDefaultModel: a multi-commit stale branch records all verified commits on rebuild so a second rebuild succeeds', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
  const commit1 = '3333333333333333333333333333333333333333';
  const commit2 = '4444444444444444444444444444444444444444';
  const midValues = OLD_VALUES.replace('openai/gpt-5.6-sol', 'openai/gpt-5.7');
  github.rememberCommit(commit1, [OLD_SHA], { ...github.trees[OLD_SHA], [VALUES_PATH]: midValues });
  github.rememberCommit(commit2, [commit1], {
    ...github.trees[OLD_SHA],
    [VALUES_PATH]: COMPOSED_VALUES,
  });
  github.heads[SAVE_BRANCH] = commit2;
  github.prs.get(17).headSha = commit2;

  let checksPass = false;
  github.commitChecks = async () =>
    checksPass
      ? { pending: 0, failed: 0, total: 2, names: ['fleet-ci', 'values-lint'] }
      : { pending: 0, failed: 1, total: 2, names: ['fleet-ci'], failedNames: ['fleet-ci'] };

  const { status, audit } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });

  // First Save rebuilds the two-commit branch onto MAIN_SHA, then checks fail so the PR stays open.
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /check/.test(e.message),
  );
  assert.equal(github.rebuildCalls.length, 1);
  const rebuiltEvent = audit.events.find(
    (e) => e.event === 'model-auth.default-model.branch-rebuilt',
  );
  assert.ok(rebuiltEvent);
  assert.ok(rebuiltEvent.data?.commits?.includes(commit1));
  assert.ok(rebuiltEvent.data?.commits?.includes(commit2));

  // Advance main again; compareCommits now reports [commit1, commit2, rebuilt1].
  const main2Sha = '5555555555555555555555555555555555555555';
  const main2Values = MAIN_VALUES.replace('512Mi', '1Gi');
  github.rememberCommit(main2Sha, [MAIN_SHA], {
    ...github.trees[MAIN_SHA],
    [VALUES_PATH]: main2Values,
  });
  github.heads.main = main2Sha;
  checksPass = true;

  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(github.rebuildCalls.length, 2);
  clearMergeClassesCache();
});

test('saveDefaultModel: malformed/duplicate PR file entries and renamed/removed/changed composed files are never rebuilt', async () => {
  const validPatch = patchOf(OLD_VALUES, COMPOSED_VALUES);
  const cases = [
    [
      { filename: VALUES_PATH, status: 'modified', patch: validPatch },
      { filename: VALUES_PATH, status: 'modified', patch: validPatch },
      { filename: 'charts/unrelated.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    ],
    [
      { filename: '', status: 'modified', patch: validPatch },
      { filename: 'charts/unrelated.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    ],
    [null, { filename: 'charts/unrelated.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }],
    [
      {
        filename: VALUES_PATH,
        status: 'renamed',
        previousFilename: POLICY_PATH,
        patch: validPatch,
      },
    ],
    [
      {
        filename: VALUES_PATH,
        status: 'modified',
        previousFilename: POLICY_PATH,
        patch: validPatch,
      },
    ],
    [{ filename: VALUES_PATH, status: 'removed', patch: validPatch }],
    [{ filename: VALUES_PATH, status: 'changed', patch: null }],
  ];
  for (const files of cases) {
    clearMergeClassesCache();
    const github = makeSaveGitHub({ tipValues: COMPOSED_VALUES });
    github.pullRequestFilesPage = async () => ({ page: 1, perPage: 100, files });
    const { status } = makeStatus(github);
    await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
    await assert.rejects(
      status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
      (e) =>
        e.status === 409 &&
        /pull\/17/.test(e.message) &&
        String(e.message).includes(DEFAULT_MODEL_BRANCH_RECOVERY),
    );
    assert.equal(github.rebuildCalls.length, 0);
    assert.equal(github.mergeCalls.length, 0);
  }
  clearMergeClassesCache();
});

test('saveDefaultModel: a leftover branch whose compare omits the file list is not rebuilt', async () => {
  clearMergeClassesCache();
  const github = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    existingPr: false,
    extraTipFiles: { 'charts/unrelated.yaml': 'x: 1\n' },
  });
  github.heads[SAVE_BRANCH] = STALE_SHA;
  const orig = github.compareCommits.bind(github);
  github.compareCommits = async (repo, base, head) => {
    const cmp = await orig(repo, base, head);
    return { ...cmp, files: [] };
  };
  const { status } = makeStatus(github);
  await status.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /leftover save branch/.test(e.message),
  );
  assert.equal(github.rebuildCalls.length, 0);
  assert.equal(github.openCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: leftover branches inspect compare.files before rebuilding or stacking, while clean stale leftover branches still rebuild', async () => {
  // Stale leftover branch with an extra file -> 409, no rebuild, no stacked commit.
  clearMergeClassesCache();
  const staleDirty = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    existingPr: false,
    extraTipFiles: { 'charts/unrelated.yaml': 'x: 1\n' },
  });
  staleDirty.heads[SAVE_BRANCH] = STALE_SHA;
  const staleDirtyStatus = makeStatus(staleDirty).status;
  await staleDirtyStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    staleDirtyStatus.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /leftover save branch/.test(e.message),
  );
  assert.equal(staleDirty.rebuildCalls.length, 0);
  assert.equal(staleDirty.openCalls.length, 0);

  // Non-stale leftover branch with an extra file -> 409, no rebuild, no stacked commit.
  clearMergeClassesCache();
  const freshDirty = makeSaveGitHub({
    tipValues: COMPOSED_VALUES,
    mergeBaseValues: MAIN_VALUES,
    existingPr: false,
    extraTipFiles: { 'charts/unrelated.yaml': 'x: 1\n' },
  });
  const freshSha = '6666666666666666666666666666666666666666';
  freshDirty.rememberCommit(freshSha, [MAIN_SHA], {
    ...freshDirty.trees[MAIN_SHA],
    [VALUES_PATH]: COMPOSED_VALUES,
    'charts/unrelated.yaml': 'x: 1\n',
  });
  freshDirty.heads[SAVE_BRANCH] = freshSha;
  const freshDirtyStatus = makeStatus(freshDirty).status;
  await freshDirtyStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  await assert.rejects(
    freshDirtyStatus.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /leftover save branch/.test(e.message),
  );
  assert.equal(freshDirty.rebuildCalls.length, 0);
  assert.equal(freshDirty.openCalls.length, 0);

  // Clean stale leftover branch owned by control-api -> still rebuilds and merges.
  clearMergeClassesCache();
  const staleClean = makeSaveGitHub({ tipValues: COMPOSED_VALUES, existingPr: false });
  staleClean.heads[SAVE_BRANCH] = STALE_SHA;
  const staleCleanStatus = makeStatus(staleClean).status;
  await staleCleanStatus.put('acme', pickerReport(), { kind: 'tenant', slug: 'acme' });
  const out = await staleCleanStatus.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(out.merged, true);
  assert.equal(staleClean.rebuildCalls.length, 1);
  clearMergeClassesCache();
});

test('(github.js): pullRequestFilesPage preserves previous_filename as previousFilename', async () => {
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init = {}) => {
      const method = init.method || 'GET';
      const path = String(url).replace('https://api.github.com', '');
      if (method === 'GET' && path === '/repos/org/fleet/pulls/17/files?per_page=100&page=1') {
        return jsonResponse([
          {
            filename: VALUES_PATH,
            status: 'renamed',
            previous_filename: POLICY_PATH,
            additions: 1,
            deletions: 1,
            sha: 'blob-1',
            patch: '@@ -1 +1 @@\n-old\n+new',
          },
          {
            filename: EGRESS_PATH,
            status: 'added',
            additions: 3,
            deletions: 0,
            sha: 'blob-2',
            patch: '@@ -0,0 +1,3 @@\n+a\n+b\n+c',
          },
        ]);
      }
      throw new Error(`unexpected GitHub call: ${method} ${path}`);
    },
  });
  client.installation = { token: 'ghs_cached', exp: 1_700_000_120_000 };
  const page = await client.pullRequestFilesPage('org/fleet', 17, { perPage: 100, page: 1 });
  assert.equal(page.files[0].previousFilename, POLICY_PATH);
  assert.equal(page.files[1].previousFilename, null);
});

test('(github.js): compareCommits marks a missing file list incomplete', async () => {
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init = {}) => {
      const method = init.method || 'GET';
      const path = String(url).replace('https://api.github.com', '');
      if (
        method === 'GET' &&
        path ===
          '/repos/org/fleet/compare/main...aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?per_page=100'
      ) {
        return jsonResponse({
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          merge_base_commit: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
          commits: [],
        });
      }
      throw new Error(`unexpected GitHub call: ${method} ${path}`);
    },
  });
  client.installation = { token: 'ghs_cached', exp: 1_700_000_120_000 };
  const cmp = await client.compareCommits(
    'org/fleet',
    'main',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  );
  assert.equal(cmp.filesComplete, false);
  assert.deepEqual(cmp.files, []);
});
