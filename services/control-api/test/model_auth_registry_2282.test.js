import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import {
  assertBundledProviderPluginDiff,
  assertSubscriptionEgressDiff,
  ensureBundledProviderPlugin,
  ensureSubscriptionEgress,
  ModelAuthStatus,
} from '../src/modelauth.js';
import { FakeAudit, FakePool } from './fakes.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function readRel(rel) {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

const FLEET_POLICY = [
  'version: 1',
  'hubAgent:',
  '  mergeWhenGreen: [b]',
  'repos:',
  '  org/fleet:',
  '    b:',
  '      - spokes/**',
  '      - hub/**',
].join('\n');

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

function makeGithub({ files = {}, checksSequence = [], requiredContexts = [] } = {}) {
  const store = { 'policies/merge-classes.yaml': FLEET_POLICY, ...files };
  let checkIdx = 0;
  let openedPr = null;
  let lastPatch = '';
  const mergedCalls = [];
  return {
    mergedCalls,
    async getFile(_repo, path, _ref) {
      return Object.hasOwn(store, path) ? { text: store[path] } : null;
    },
    async listPullRequests() {
      return [];
    },
    async openPullRequest({ branch, files: prFiles, title }) {
      const [path, text] = Object.entries(prFiles)[0];
      const before = store[path] || '';
      const beforeLines = before ? before.split('\n') : [];
      const afterLines = text.split('\n');
      const added = afterLines.filter((l) => !beforeLines.includes(l));
      lastPatch = added.map((l) => `+${l}`).join('\n');
      store[path] = text;
      openedPr = {
        number: 42,
        url: 'https://github.com/org/fleet/pull/42',
        branch,
        sha: 'abc1234',
        title,
        baseRef: 'main',
        state: 'open',
        draft: false,
        merged: false,
        author: 'axle-fleet[bot]',
        headSha: 'abc1234',
        path,
      };
      return openedPr;
    },
    async pullRequest() {
      return openedPr;
    },
    async pullRequestFilesPage() {
      return { files: [{ filename: openedPr.path, patch: lastPatch }] };
    },
    async requiredStatusContexts() {
      return requiredContexts;
    },
    async commitChecks() {
      const idx = Math.min(checkIdx++, Math.max(0, checksSequence.length - 1));
      return (
        checksSequence[idx] || {
          total: 0,
          pending: 0,
          failed: 0,
          names: [],
          outcomes: [],
        }
      );
    },
    async mergePullRequest(_repo, number, opts) {
      mergedCalls.push({ number, opts });
      return { merged: true, sha: 'merged999' };
    },
  };
}

test('shared model-providers.v1.json is byte-identical across services and matches spoke chart schema', () => {
  const canonical = readRel('schemas/model-providers.v1.json');
  assert.equal(readRel('services/control-api/src/schemas/model-providers.v1.json'), canonical);
  assert.equal(readRel('services/sidecar/src/model-providers.v1.json'), canonical);
  assert.equal(readRel('services/pulse/lib/model-providers.v1.json'), canonical);

  const reg = JSON.parse(canonical);
  const spokeSchema = JSON.parse(readRel('charts/axle-spoke/values.schema.json'));
  const gwPlugins = reg.providers
    .filter((p) => p.gateway?.supported)
    .map((p) => p.gateway.pluginId)
    .sort();
  assert.deepEqual(
    [...spokeSchema.properties.gateway.properties.bundledProviderPlugins.items.enum].sort(),
    gwPlugins,
  );
  // Claude Code & Antigravity cannot be OpenClaw gateway providers, but ARE supported for HAA & repo maintainers.
  const anthropic = reg.providers.find((p) => p.id === 'anthropic');
  const google = reg.providers.find((p) => p.id === 'google');
  assert.equal(anthropic.gateway.supported, false);
  assert.ok(anthropic.gateway.unavailableReason);
  assert.equal(anthropic.assistant.supported, true);
  assert.equal(anthropic.maintainer.supported, true);
  assert.equal(google.gateway.supported, false);
  assert.ok(google.gateway.unavailableReason);
  assert.equal(google.assistant.supported, true);
  assert.equal(google.maintainer.supported, true);
});

test('defect 1: exact provider hosts satisfy egress allowlist and prevent false blocked state without Squid collision', async () => {
  clearMergeClassesCache();
  const exactAllowlist = [
    'egress:',
    '  allowlist:',
    '    - class: oauth-exact',
    '      hosts:',
    '        - auth.openai.com',
    '        - chatgpt.com',
    '        - accounts.x.ai',
    '        - api.x.ai',
    '',
  ].join('\n');

  assert.deepEqual(ensureSubscriptionEgress(exactAllowlist, 'openai').added, []);
  assert.deepEqual(ensureSubscriptionEgress(exactAllowlist, 'xai').added, []);

  // Partial exact host under x.ai: must add only exact api.x.ai, never .x.ai (Squid fails if both exist).
  const partialXai = [
    'egress:',
    '  allowlist:',
    '    - class: oauth-exact',
    '      hosts:',
    '        - accounts.x.ai',
    '',
  ].join('\n');
  const ensuredXai = ensureSubscriptionEgress(partialXai, 'xai');
  assert.deepEqual(ensuredXai.added, ['api.x.ai']);
  assert.ok(!ensuredXai.text.includes('- .x.ai'));
  assertSubscriptionEgressDiff(
    {
      filename: 'spokes/spoke-a/egress-allowlist.yaml',
      patch: ['+    - class: xai-subscription', '+      hosts:', '+        - api.x.ai'].join('\n'),
    },
    { path: 'spokes/spoke-a/egress-allowlist.yaml', family: 'xai', hosts: ['api.x.ai'] },
  );

  // Older chart without AXLE_EGRESS_PROXY_URL (capabilities without live egress): must NOT report blocked.
  const nowMs = Date.parse('2026-12-16T00:00:00Z');
  const github = makeGithub({ files: { 'spokes/spoke-a/egress-allowlist.yaml': exactAllowlist } });
  const status = new ModelAuthStatus({
    pool: fakePool(),
    audit: new FakeAudit(),
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    now: () => nowMs,
  });
  await status.put(
    'spoke-a',
    {
      reportedAt: new Date(nowMs - 60_000).toISOString(),
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [{ family: 'openai' }, { family: 'xai' }],
    },
    { kind: 'tenant', slug: 'spoke-a' },
  );

  const pre = await status.connectPreflight('spoke-a', { family: 'openai' });
  assert.notEqual(pre.egress.state, 'blocked');
  assert.deepEqual(pre.egress.fleet.missing, []);
  assert.equal(pre.egress.changeAvailable, false);
  assert.equal(pre.ready, true);
  clearMergeClassesCache();
});

test('defect 2: landWhenGreen waits for initial checks and axle/independent-review before merging, and returns merged:false on timeout', async () => {
  clearMergeClassesCache();
  let t = Date.parse('2026-12-16T00:00:00Z');
  const sleep = async (ms) => {
    t += ms;
  };

  // Case A: checks start at total=0, then pending, then ci=success (still waiting on axle/independent-review), then all green.
  const githubA = makeGithub({
    files: { 'spokes/spoke-a/egress-allowlist.yaml': 'egress:\n  allowlist: []\n' },
    requiredContexts: ['ci', 'axle/independent-review'],
    checksSequence: [
      { total: 0, pending: 0, failed: 0, names: [], outcomes: [] },
      {
        total: 1,
        pending: 1,
        failed: 0,
        names: ['ci'],
        outcomes: [{ name: 'ci', state: 'pending' }],
      },
      {
        total: 1,
        pending: 0,
        failed: 0,
        names: ['ci'],
        outcomes: [{ name: 'ci', state: 'success' }],
      },
      {
        total: 2,
        pending: 0,
        failed: 0,
        names: ['ci', 'axle/independent-review'],
        outcomes: [
          { name: 'ci', state: 'success' },
          { name: 'axle/independent-review', state: 'success' },
        ],
      },
    ],
  });
  const statusA = new ModelAuthStatus({
    pool: fakePool(),
    audit: new FakeAudit(),
    github: githubA,
    fleet: { repo: 'org/fleet', base: 'main' },
    now: () => t,
    sleep,
    mergeWaitSeconds: 60,
    mergePollSeconds: 5,
  });
  const resA = await statusA.saveSubscriptionEgress(
    'spoke-a',
    { family: 'xai' },
    { kind: 'human', email: 'admin@example.test', role: 'hub-admin', binding: 'hub' },
  );
  assert.equal(resA.merged, true);
  assert.equal(githubA.mergedCalls.length, 1);

  // Case B: checks never appear before deadline -> returns merged:false cleanly instead of throwing 409.
  const githubB = makeGithub({
    files: { 'spokes/spoke-b/egress-allowlist.yaml': 'egress:\n  allowlist: []\n' },
    requiredContexts: ['axle/independent-review'],
    checksSequence: [{ total: 0, pending: 0, failed: 0, names: [], outcomes: [] }],
  });
  const statusB = new ModelAuthStatus({
    pool: fakePool(),
    audit: new FakeAudit(),
    github: githubB,
    fleet: { repo: 'org/fleet', base: 'main' },
    now: () => t,
    sleep,
    mergeWaitSeconds: 10,
    mergePollSeconds: 5,
  });
  const resB = await statusB.saveSubscriptionEgress(
    'spoke-b',
    { family: 'xai' },
    { kind: 'human', email: 'admin@example.test', role: 'hub-admin', binding: 'hub' },
  );
  assert.equal(resB.merged, false);
  assert.match(resB.reason, /waiting|checks|independent-review/i);
  assert.equal(githubB.mergedCalls.length, 0);
  clearMergeClassesCache();
});

test('ensureBundledProviderPlugin & assertBundledProviderPluginDiff handle empty, block, inline, missing key, and reject non-gateway harnesses', () => {
  const emptyList = 'gateway:\n  bundledProviderPlugins: []\n  replicas: 1\n';
  const r1 = ensureBundledProviderPlugin(emptyList, 'xai');
  assert.equal(r1.added, true);
  assert.equal(r1.text, 'gateway:\n  bundledProviderPlugins:\n    - xai\n  replicas: 1\n');
  assert.equal(ensureBundledProviderPlugin(r1.text, 'xai').added, false);

  const r2 = ensureBundledProviderPlugin(r1.text, 'openai');
  assert.equal(r2.added, true);
  assert.equal(
    r2.text,
    'gateway:\n  bundledProviderPlugins:\n    - xai\n    - openai\n  replicas: 1\n',
  );

  const withBlankLine =
    'gateway:\n  bundledProviderPlugins:\n    - xai\n\ningress:\n  enabled: true\n';
  const rBlank = ensureBundledProviderPlugin(withBlankLine, 'openai');
  assert.equal(rBlank.added, true);
  assert.equal(
    rBlank.text,
    'gateway:\n  bundledProviderPlugins:\n    - xai\n    - openai\n\ningress:\n  enabled: true\n',
  );

  const emptyGw = 'gateway: {}\ningress:\n  enabled: true\n';
  const rEmptyGw = ensureBundledProviderPlugin(emptyGw, 'xai');
  assert.equal(rEmptyGw.added, true);
  assert.equal(
    rEmptyGw.text,
    'gateway:\n  bundledProviderPlugins:\n    - xai\ningress:\n  enabled: true\n',
  );
  assertBundledProviderPluginDiff(
    [
      {
        filename: 'spokes/spoke-a/values.yaml',
        patch: '-gateway: {}\n+gateway:\n+  bundledProviderPlugins:\n+    - xai',
      },
    ],
    { path: 'spokes/spoke-a/values.yaml', family: 'xai' },
  );

  const inline = 'gateway:\n  bundledProviderPlugins: [xai]\n';
  const r3 = ensureBundledProviderPlugin(inline, 'openai');
  assert.equal(r3.added, true);
  assert.equal(r3.text, 'gateway:\n  bundledProviderPlugins: [xai, openai]\n');
  assertBundledProviderPluginDiff(
    [
      {
        filename: 'spokes/spoke-a/values.yaml',
        patch: '-  bundledProviderPlugins: [xai]\n+  bundledProviderPlugins: [xai, openai]',
      },
    ],
    { path: 'spokes/spoke-a/values.yaml', family: 'openai' },
  );

  // Reject non-gateway harnesses (Claude Code, Antigravity, Anthropic, Google, Codex, Cursor).
  for (const bad of ['anthropic', 'claude', 'google', 'antigravity', 'codex', 'cursor']) {
    assert.throws(() => ensureBundledProviderPlugin(emptyList, bad), /family must be one of/);
  }

  // Diff guard rejects wider edits or unrelated removals.
  assert.throws(
    () =>
      assertBundledProviderPluginDiff(
        [
          {
            filename: 'spokes/spoke-a/values.yaml',
            patch: '+  bundledProviderPlugins:\n+    - xai\n+  replicas: 2',
          },
        ],
        { path: 'spokes/spoke-a/values.yaml', family: 'xai' },
      ),
    /changes more than gateway\.bundledProviderPlugins/,
  );
});

test('enableProviderPlugin opens scoped PR, merges when green, audits, and rejects already-enabled or non-gateway providers', async () => {
  clearMergeClassesCache();
  const values = 'gateway:\n  bundledProviderPlugins: []\n  replicas: 1\n';
  const audit = new FakeAudit();
  const github = makeGithub({
    files: { 'spokes/spoke-a/values.yaml': values },
    checksSequence: [
      {
        total: 1,
        pending: 0,
        failed: 0,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', state: 'success' }],
      },
    ],
  });
  const status = new ModelAuthStatus({
    pool: fakePool(),
    audit,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    sleep: async () => {},
    mergeWaitSeconds: 5,
    mergePollSeconds: 1,
  });
  const admin = { kind: 'human', email: 'admin@example.test', role: 'hub-admin', binding: 'hub' };

  const out = await status.enableProviderPlugin('spoke-a', { family: 'xai' }, admin);
  assert.equal(out.merged, true);
  assert.equal(out.path, 'spokes/spoke-a/values.yaml');
  assert.deepEqual(out.added, ['xai']);
  assert.equal(github.mergedCalls.length, 1);
  assert.ok(
    audit.events.some((e) => e.event === 'model-auth.plugin.enabled' && e.subject === 'xai'),
  );

  // Already enabled -> 409.
  await assert.rejects(
    () => status.enableProviderPlugin('spoke-a', { family: 'xai' }, admin),
    (err) => err.status === 409 && /already enables/.test(err.message),
  );
  // Non-gateway provider -> 400.
  await assert.rejects(
    () => status.enableProviderPlugin('spoke-a', { family: 'anthropic' }, admin),
    (err) => err.status === 400,
  );
  // hub-assistant -> 400.
  await assert.rejects(
    () => status.enableProviderPlugin('hub-assistant', { family: 'xai' }, admin),
    (err) => err.status === 400,
  );
  clearMergeClassesCache();
});
