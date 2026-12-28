import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import * as modelauth from '../src/modelauth.js';
import { FakeAudit, FakePool } from './fakes.js';

const { ensureSubscriptionEgress, extractAllowlistHosts, hostCoveredByAllowlist, ModelAuthStatus } =
  modelauth;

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

const SPOKE_VALUES = [
  'sidecar:',
  '  modelAuthChain:',
  '    xaiModel: xai/grok-4.7',
  '    openaiModel: openai/gpt-5.6-sol',
  '',
].join('\n');

const HUMAN_ADMIN = {
  kind: 'human',
  email: 'admin@example.test',
  role: 'hub-admin',
  binding: 'hub',
};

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

function lineDiffPatch(before, after) {
  const beforeLines = before ? before.split('\n') : [];
  const afterLines = after ? after.split('\n') : [];
  const removed = beforeLines.filter((l) => !afterLines.includes(l)).map((l) => `-${l}`);
  const added = afterLines.filter((l) => !beforeLines.includes(l)).map((l) => `+${l}`);
  return [...removed, ...added].join('\n');
}

function makeGithub({ files = {} } = {}) {
  const store = { 'policies/merge-classes.yaml': FLEET_POLICY, ...files };
  const getFileCalls = [];
  const opened = [];
  const merged = [];
  let nextNum = 50;
  let lastPr = null;
  let lastFiles = [];

  return {
    store,
    getFileCalls,
    opened,
    merged,
    async getFile(_repo, path, ref) {
      getFileCalls.push({ path, ref });
      return Object.hasOwn(store, path) ? { text: store[path] } : null;
    },
    async listPullRequests() {
      return [];
    },
    async openPullRequest({ branch, files: prFiles, title, body, draft }) {
      const num = nextNum++;
      const sha = `sha-${num}`;
      const patches = [];
      for (const [path, text] of Object.entries(prFiles)) {
        const before = store[path] || '';
        patches.push({ filename: path, patch: lineDiffPatch(before, text) });
        store[path] = text;
      }
      lastFiles = patches;
      lastPr = {
        number: num,
        url: `https://github.com/org/fleet/pull/${num}`,
        branch,
        sha,
        headSha: sha,
        headRef: branch,
        baseRef: 'main',
        title,
        body,
        state: 'open',
        draft: Boolean(draft),
        merged: false,
        author: 'axle-fleet[bot]',
      };
      opened.push({ ...lastPr, files: { ...prFiles } });
      return lastPr;
    },
    async pullRequest() {
      return lastPr;
    },
    async pullRequestFilesPage() {
      return { files: lastFiles };
    },
    async requiredStatusContexts() {
      return ['fleet-ci'];
    },
    async commitChecks() {
      return {
        total: 1,
        pending: 0,
        failed: 0,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', state: 'success' }],
      };
    },
    async mergePullRequest(_repo, number, opts) {
      merged.push({ number, opts });
      return { merged: true, sha: `merge-${number}` };
    },
  };
}

function makeStatus({ files = {}, nowMs = Date.parse('2026-12-18T12:00:00Z') } = {}) {
  const github = makeGithub({ files });
  const audit = new FakeAudit();
  const status = new ModelAuthStatus({
    pool: fakePool(),
    audit,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    now: () => nowMs,
    sleep: async () => {},
    mergeWaitSeconds: 5,
    mergePollSeconds: 1,
  });
  return { status, github, audit, nowMs };
}

test('shared Squid dstdomain matcher semantics (leading-dot, exact, case, trailing dots, ports, whitespace, suffix collisions, malformed)', () => {
  assert.equal(
    typeof modelauth.egressHostMatches,
    'function',
    'egressHostMatches must be exported as the shared Squid host matcher',
  );
  assert.equal(
    typeof modelauth.missingSubscriptionEgress,
    'function',
    'missingSubscriptionEgress must be exported as the shared allowlist gap helper',
  );
  const { egressHostMatches } = modelauth;

  // Leading-dot rules cover apex and any subdomain, case-insensitively, with trailing dots and host ports.
  assert.equal(egressHostMatches('.example.com', 'example.com'), true);
  assert.equal(egressHostMatches('.example.com', 'api.example.com'), true);
  assert.equal(egressHostMatches('.example.com', 'a.b.example.com'), true);
  assert.equal(egressHostMatches('.EXAMPLE.COM', 'API.Example.Com'), true);
  assert.equal(egressHostMatches('  .example.com.  ', '  api.example.com.  '), true);
  assert.equal(egressHostMatches('.example.com', 'api.example.com:443'), true);
  assert.equal(egressHostMatches('.example.com.', 'API.EXAMPLE.COM.:443'), true);

  // Exact rules cover ONLY themselves: never subdomains, never parent, never prefix/suffix collisions.
  assert.equal(egressHostMatches('api.example.com', 'api.example.com'), true);
  assert.equal(egressHostMatches('API.Example.COM.', 'api.example.com'), true);
  assert.equal(egressHostMatches('  api.example.com  ', 'api.example.com:443'), true);
  assert.equal(egressHostMatches('api.example.com', 'sub.api.example.com'), false);
  assert.equal(egressHostMatches('api.example.com', 'evil-api.example.com'), false);
  assert.equal(egressHostMatches('api.example.com', 'example.com'), false);
  assert.equal(egressHostMatches('example.com', 'api.example.com'), false);

  // Suffix collisions and domain-boundary spoofing must NEVER match.
  assert.equal(egressHostMatches('.example.com', 'notexample.com'), false);
  assert.equal(egressHostMatches('.example.com', 'example.com.evil.com'), false);
  assert.equal(egressHostMatches('.x.ai', 'notx.ai'), false);
  assert.equal(egressHostMatches('.x.ai', 'x.ai.evil.example'), false);

  // Ports in allowlist rules, invalid host ports, wildcards, comments, and malformed inputs fail closed.
  assert.equal(egressHostMatches('api.example.com:443', 'api.example.com'), false);
  assert.equal(egressHostMatches('.example.com:443', 'api.example.com'), false);
  assert.equal(egressHostMatches('.example.com', 'api.example.com:0'), false);
  assert.equal(egressHostMatches('.example.com', 'api.example.com:65536'), false);
  assert.equal(egressHostMatches('.example.com', 'api.example.com:abc'), false);
  assert.equal(egressHostMatches('.example.com', 'evil.com:443@api.example.com'), false);
  assert.equal(egressHostMatches('*.example.com', 'api.example.com'), false);
  assert.equal(egressHostMatches('.', 'api.example.com'), false);
  assert.equal(egressHostMatches('..example.com', 'api.example.com'), false);
  assert.equal(egressHostMatches('example.com..', 'example.com'), false);
  assert.equal(egressHostMatches('# .example.com', 'api.example.com'), false);
  assert.equal(egressHostMatches('.example.com # comment', 'api.example.com'), false);
  assert.equal(egressHostMatches('api.example.com#comment', 'api.example.com'), false);
  assert.equal(egressHostMatches('https://api.example.com', 'api.example.com'), false);
  assert.equal(egressHostMatches('api.example.com/v1', 'api.example.com'), false);
  assert.equal(egressHostMatches('bad_host.example.com', 'bad_host.example.com'), false);
  assert.equal(egressHostMatches('-bad.example.com', '-bad.example.com'), false);
  assert.equal(egressHostMatches('', 'api.example.com'), false);
  assert.equal(egressHostMatches(null, 'api.example.com'), false);
  assert.equal(egressHostMatches('.example.com', ''), false);
  assert.equal(egressHostMatches('.example.com', '.example.com'), false);

  // hostCoveredByAllowlist delegates to the exact same Squid rules.
  assert.equal(hostCoveredByAllowlist(['  .EXAMPLE.COM.  '], 'api.example.com:443'), true);
  assert.equal(
    hostCoveredByAllowlist(['api.example.com:443', '# .example.com'], 'api.example.com'),
    false,
  );
  assert.equal(hostCoveredByAllowlist(['notexample.com'], 'api.example.com'), false);
});

test('extractAllowlistHosts handles same-indent YAML, inline flow lists, comments, quotes, trailing dots, and rejects malformed entries', () => {
  const sameIndent = [
    'egress:',
    '  allowlist:',
    '  - class: oauth',
    '    hosts:',
    '    - ACCOUNTS.X.AI. # sign-in host',
    '    - "api.x.ai"',
    '  - class: inline-group',
    "    hosts: ['auth.openai.com', chatgpt.com.] # inline flow",
    '  - class: noisy',
    '    hosts:',
    '    # - .x.ai',
    '    - api.example.com:443',
    '    - api.example.com#notcomment',
    '    - \'mismatched.example.com"',
    '    - *.example.com',
    '    - .',
    '    - ..example.com',
    '    - notx.ai',
    '',
  ].join('\n');

  assert.deepEqual(extractAllowlistHosts(sameIndent), [
    'accounts.x.ai',
    'api.x.ai',
    'auth.openai.com',
    'chatgpt.com',
    'notx.ai',
  ]);
});

test('Squid collision avoidance covers leading-dot subdomains and exact apex entries', () => {
  // Leading-dot subdomain `.accounts.x.ai` already exists: adding `.x.ai` fatals Squid, so only `api.x.ai` may be added.
  const subDotAllowlist = [
    'egress:',
    '  allowlist:',
    '    - class: custom',
    '      hosts:',
    '        - .accounts.x.ai',
    '',
  ].join('\n');
  const ensuredSubDot = ensureSubscriptionEgress(subDotAllowlist, 'xai');
  assert.deepEqual(ensuredSubDot.added, ['api.x.ai']);
  assert.ok(!ensuredSubDot.text.includes('- .x.ai'));

  // Exact apex `x.ai` does NOT cover `accounts.x.ai` or `api.x.ai`, and `.x.ai` collides with `x.ai` in Squid.
  const exactApexAllowlist = [
    'egress:',
    '  allowlist:',
    '    - class: custom',
    '      hosts:',
    '        - x.ai',
    '',
  ].join('\n');
  const ensuredApex = ensureSubscriptionEgress(exactApexAllowlist, 'xai');
  assert.deepEqual(ensuredApex.added, ['accounts.x.ai', 'api.x.ai']);
  assert.ok(!ensuredApex.text.includes('- .x.ai'));
});

test('connectPreflight prefers live egress probe over allowlist file check and only falls back when no live probe exists or a host is denied', async () => {
  clearMergeClassesCache();
  const emptyAllowlist = 'egress:\n  allowlist: []\n';
  const { status, github, nowMs } = makeStatus({
    files: { 'spokes/spoke-a/egress-allowlist.yaml': emptyAllowlist },
  });

  // 1. Live probe passes for all required hosts -> state is ok, NO unnecessary egress change, NO fleet fallback read.
  await status.put(
    'spoke-a',
    {
      reportedAt: new Date(nowMs - 30_000).toISOString(),
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [
        {
          family: 'xai',
          egress: {
            checkedAt: new Date(nowMs - 30_000).toISOString(),
            hosts: [
              { host: 'accounts.x.ai', ok: true },
              { host: 'api.x.ai', ok: true },
            ],
          },
        },
      ],
    },
    { kind: 'tenant', slug: 'spoke-a' },
  );
  github.getFileCalls.length = 0;
  const liveOk = await status.connectPreflight('spoke-a', { family: 'xai' });
  assert.equal(liveOk.egress.state, 'ok');
  assert.equal(liveOk.egress.changeAvailable, false);
  assert.equal(liveOk.egress.fleet, null);
  assert.equal(liveOk.ready, true);
  assert.equal(
    github.getFileCalls.length,
    0,
    'a passing live egress probe must not fall back to reading the allowlist file',
  );

  // 2. Live probe admitted hosts but timed out -> unreachable (not blocked), NO unnecessary egress change, NO fleet fallback read.
  await status.put(
    'spoke-a',
    {
      reportedAt: new Date(nowMs - 20_000).toISOString(),
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [
        {
          family: 'xai',
          egress: {
            checkedAt: new Date(nowMs - 20_000).toISOString(),
            hosts: [
              { host: 'accounts.x.ai', ok: true },
              { host: 'api.x.ai', ok: false, reason: 'timeout' },
            ],
          },
        },
      ],
    },
    { kind: 'tenant', slug: 'spoke-a' },
  );
  github.getFileCalls.length = 0;
  const liveTimeout = await status.connectPreflight('spoke-a', { family: 'xai' });
  assert.equal(liveTimeout.egress.state, 'unreachable');
  assert.equal(liveTimeout.egress.changeAvailable, false);
  assert.equal(liveTimeout.egress.fleet, null);
  assert.equal(liveTimeout.ready, true);
  assert.equal(github.getFileCalls.length, 0);

  // 3. Partial live probe (api.x.ai unprobed) falls back to fleet allowlist and fails closed when missing.
  await status.put(
    'spoke-a',
    {
      reportedAt: new Date(nowMs - 10_000).toISOString(),
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [
        {
          family: 'xai',
          egress: {
            checkedAt: new Date(nowMs - 10_000).toISOString(),
            hosts: [{ host: 'accounts.x.ai', ok: true }],
          },
        },
      ],
    },
    { kind: 'tenant', slug: 'spoke-a' },
  );
  const partialBlocked = await status.connectPreflight('spoke-a', { family: 'xai' });
  assert.equal(partialBlocked.egress.state, 'blocked');
  assert.equal(partialBlocked.egress.changeAvailable, true);
  assert.equal(partialBlocked.ready, false);

  // 4. Live probe denied + exact hosts already in fleet -> rollout-pending, no unnecessary change.
  github.store['spokes/spoke-a/egress-allowlist.yaml'] = [
    'egress:',
    '  allowlist:',
    '    - class: xai-exact',
    '      hosts:',
    '        - accounts.x.ai',
    '        - api.x.ai',
    '',
  ].join('\n');
  await status.put(
    'spoke-a',
    {
      reportedAt: new Date(nowMs - 5_000).toISOString(),
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [
        {
          family: 'xai',
          egress: {
            checkedAt: new Date(nowMs - 5_000).toISOString(),
            hosts: [
              { host: 'accounts.x.ai', ok: true },
              { host: 'api.x.ai', ok: false, reason: 'denied' },
            ],
          },
        },
      ],
    },
    { kind: 'tenant', slug: 'spoke-a' },
  );
  const rolloutPending = await status.connectPreflight('spoke-a', { family: 'xai' });
  assert.equal(rolloutPending.egress.state, 'rollout-pending');
  assert.equal(rolloutPending.egress.changeAvailable, false);
  assert.deepEqual(rolloutPending.egress.fleet.missing, []);
  assert.equal(rolloutPending.ready, false);
  clearMergeClassesCache();
});

test('parity across connectPreflight, saveSubscriptionEgress, and default-model path for exact hosts, missing hosts, and Squid-safe partial additions', async () => {
  clearMergeClassesCache();

  // Case A: Exact required xAI hosts (same-indent YAML, mixed case + trailing dot) with NO live probe.
  const exactXaiAllowlist = [
    'egress:',
    '  allowlist:',
    '  - class: xai-exact',
    '    hosts:',
    '    - ACCOUNTS.X.AI.',
    '    - api.x.ai # API host',
    '',
  ].join('\n');
  const exactRig = makeStatus({
    files: {
      'spokes/spoke-a/egress-allowlist.yaml': exactXaiAllowlist,
      'spokes/spoke-a/values.yaml': SPOKE_VALUES,
    },
  });
  await exactRig.status.put(
    'spoke-a',
    {
      reportedAt: new Date(exactRig.nowMs - 30_000).toISOString(),
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'xai',
              status: 'ok',
              defaultModel: 'xai/grok-4.7',
              models: { ids: ['xai/grok-4.7', 'xai/grok-4.8'] },
              gatewayModels: { ids: ['xai/grok-4.7', 'xai/grok-4.8'] },
            },
          ],
        },
      ],
      capabilities: [{ family: 'xai' }],
    },
    { kind: 'tenant', slug: 'spoke-a' },
  );

  // 1) Preflight: NOT blocked, no missing hosts, no egress change offered.
  const preExact = await exactRig.status.connectPreflight('spoke-a', { family: 'xai' });
  assert.notEqual(preExact.egress.state, 'blocked');
  assert.equal(preExact.egress.state, 'unknown');
  assert.deepEqual(preExact.egress.fleet.missing, []);
  assert.equal(preExact.egress.changeAvailable, false);
  assert.equal(preExact.egress.probeUnavailable, true);
  assert.equal(preExact.ready, true);

  // 2) Egress fix path: refuses 409 (already listed, no unnecessary PR).
  await assert.rejects(
    exactRig.status.saveSubscriptionEgress('spoke-a', { family: 'xai' }, HUMAN_ADMIN),
    (err) => err.status === 409 && /already lists/.test(err.message),
  );
  assert.equal(exactRig.github.opened.length, 0);

  // 3) Default-model Save and Propose paths: edit ONLY values.yaml, never touch egress-allowlist.yaml.
  const proposedExact = await exactRig.status.proposeDefaultModel(
    'spoke-a',
    { family: 'xai', model: 'xai/grok-4.8', target: 'spoke' },
    HUMAN_ADMIN,
  );
  assert.equal(proposedExact.pr.draft, true);
  assert.deepEqual(Object.keys(exactRig.github.opened[0].files), ['spokes/spoke-a/values.yaml']);

  exactRig.github.store['spokes/spoke-a/values.yaml'] = SPOKE_VALUES;
  const savedExact = await exactRig.status.saveDefaultModel(
    'spoke-a',
    { family: 'xai', model: 'xai/grok-4.8', target: 'spoke' },
    HUMAN_ADMIN,
  );
  assert.equal(savedExact.merged, true);
  assert.deepEqual(Object.keys(exactRig.github.opened[1].files), ['spokes/spoke-a/values.yaml']);

  // Case B: Genuinely missing host (`api.x.ai` missing while `.accounts.x.ai` is present) with NO live probe.
  const partialAllowlist = [
    'egress:',
    '  allowlist:',
    '    - class: xai-partial',
    '      hosts:',
    '        - .accounts.x.ai',
    '        - notx.ai',
    '        - api.x.ai:443',
    '        # - api.x.ai',
    '',
  ].join('\n');
  const partialRig = makeStatus({
    files: {
      'spokes/spoke-b/egress-allowlist.yaml': partialAllowlist,
      'spokes/spoke-b/values.yaml': SPOKE_VALUES,
    },
  });
  await partialRig.status.put(
    'spoke-b',
    {
      reportedAt: new Date(partialRig.nowMs - 30_000).toISOString(),
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'xai',
              status: 'ok',
              defaultModel: 'xai/grok-4.7',
              models: { ids: ['xai/grok-4.7', 'xai/grok-4.8'] },
              gatewayModels: { ids: ['xai/grok-4.7', 'xai/grok-4.8'] },
            },
          ],
        },
      ],
      capabilities: [{ family: 'xai' }],
    },
    { kind: 'tenant', slug: 'spoke-b' },
  );

  // 1) Preflight: blocked, identifies exact missing `api.x.ai` (never `.x.ai` which would collide with `.accounts.x.ai`).
  const prePartial = await partialRig.status.connectPreflight('spoke-b', { family: 'xai' });
  assert.equal(prePartial.egress.state, 'blocked');
  assert.deepEqual(prePartial.egress.fleet.missing, ['api.x.ai']);
  assert.equal(prePartial.egress.changeAvailable, true);
  assert.equal(prePartial.ready, false);

  // 2) Default-model Save path: adds ONLY `api.x.ai` (exact parity with preflight!).
  const savedPartial = await partialRig.status.saveDefaultModel(
    'spoke-b',
    { family: 'xai', model: 'xai/grok-4.8', target: 'spoke' },
    HUMAN_ADMIN,
  );
  assert.equal(savedPartial.merged, true);
  const saveEgressText = partialRig.github.opened[0].files['spokes/spoke-b/egress-allowlist.yaml'];
  assert.ok(
    saveEgressText,
    'default-model Save updates egress allowlist when a required host is missing',
  );
  assert.match(saveEgressText, /- api\.x\.ai/);
  assert.ok(!saveEgressText.includes('- .x.ai'));

  // 3) Egress fix path on the same initial partial allowlist: adds ONLY `api.x.ai` (exact parity!).
  const egressFixRig = makeStatus({
    files: { 'spokes/spoke-b/egress-allowlist.yaml': partialAllowlist },
  });
  const fixed = await egressFixRig.status.saveSubscriptionEgress(
    'spoke-b',
    { family: 'xai' },
    HUMAN_ADMIN,
  );
  assert.equal(fixed.merged, true);
  assert.deepEqual(fixed.added, ['api.x.ai']);
  assert.ok(
    !egressFixRig.github.opened[0].files['spokes/spoke-b/egress-allowlist.yaml'].includes(
      '- .x.ai',
    ),
  );
  clearMergeClassesCache();
});
