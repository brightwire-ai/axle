// MC20: merge class + depth-0 classifier (docs/plan/merge-classes-plan.md §3/§5).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLASS_RANK,
  classOf,
  classOfPath,
  clearMergeClassesCache,
  colourOf,
  colourWithLift,
  coreTouchedFiles,
  depthOf,
  globSpecificity,
  liftCandidate,
  liftedClass,
  loadMergeClasses,
  onlyPackPinChanged,
  parseMergeClassesPolicy,
  reverseApplyPatch,
  SPOKE_PACK_PIN,
} from '../src/mergeclasses.js';

const POLICY_TEXT = `
version: 1
defaults:
  unlisted: b
repos:
  brightwire-ai/axle:
    core:
      - terraform/**
      - services/control-api/src/auth.js
      - .github/**
    b:
      - services/control-api/**
      - docs/adr/**
    a:
      - docs/**
      - tools/**
      - "**/README.md"
  your-org/fleet-repo:
    core:
      - policies/**
      - bootstrap/**
    b:
      - spokes/**
      - hub/**
    a:
      - docs/**
      - spokes/canary/**
      - spokes/tenant-a-energy/**
  your-org/packs-repo:
    core:
      - .github/**
      - validate-pack.py
    b:
      - "*/pack.yaml"
      - "*/tools/**"
    a:
      - "*/skills/**"
      - docs/**
  your-org/axle-docs:
    core:
      - .github/**
    b: []
    a:
      - wiki/**
depth0:
  - pattern: fleet-pin-bump
    repos: [your-org/fleet-repo]
    paths: ["spokes/*/values.yaml", "hub/values.yaml", "versions.yaml"]
    hunk: '^[+-]\\s*(chartVersion|version|image|digest|tag):\\s*\\S+\\s*$'
  - pattern: status-note
    repos: [brightwire-ai/axle, your-org/fleet-repo]
    paths: ["docs/status/**"]
    hunk: '^\\+'
  - pattern: lockfile
    repos: [brightwire-ai/axle, your-org/packs-repo]
    paths: ["**/package-lock.json", "**/uv.lock"]
    hunk: '.*'
`;

const policy = parseMergeClassesPolicy(POLICY_TEXT);

test('parseMergeClassesPolicy: defaults, four repos, depth0 patterns', () => {
  assert.equal(policy.defaults.unlisted, 'b');
  assert.ok(policy.repos['brightwire-ai/axle']);
  assert.ok(policy.repos['your-org/fleet-repo']);
  assert.ok(policy.repos['your-org/packs-repo']);
  assert.ok(policy.repos['your-org/axle-docs']);
  assert.equal(policy.depth0.length, 3);
  assert.equal(globSpecificity('spokes/canary/**') > globSpecificity('spokes/**'), true);
  assert.equal(globSpecificity('docs/adr/**') > globSpecificity('docs/**'), true);
  assert.equal(CLASS_RANK.core > CLASS_RANK.b && CLASS_RANK.b > CLASS_RANK.a, true);
});

test('classOf per hub repo: a / b / core samples', () => {
  assert.equal(classOf('brightwire-ai/axle', ['docs/plan/x.md'], policy), 'a');
  assert.equal(
    classOf('brightwire-ai/axle', ['services/control-api/src/mergeclasses.js'], policy),
    'b',
  );
  assert.equal(classOf('brightwire-ai/axle', ['services/control-api/src/auth.js'], policy), 'core');
  assert.equal(classOf('brightwire-ai/axle', ['terraform/main.tf'], policy), 'core');
  assert.equal(classOf('your-org/fleet-repo', ['docs/status/x.md'], policy), 'a');
  assert.equal(classOf('your-org/fleet-repo', ['hub/values.yaml'], policy), 'b');
  assert.equal(classOf('your-org/fleet-repo', ['policies/merge-classes.yaml'], policy), 'core');
  assert.equal(classOf('your-org/packs-repo', ['hub/skills/x/SKILL.md'], policy), 'a');
  assert.equal(classOf('your-org/packs-repo', ['hub/pack.yaml'], policy), 'b');
  assert.equal(classOf('your-org/packs-repo', ['validate-pack.py'], policy), 'core');
  assert.equal(classOf('your-org/axle-docs', ['wiki/index.md'], policy), 'a');
  assert.equal(classOf('your-org/axle-docs', ['.github/workflows/x.yml'], policy), 'core');
});

test('colourOf: green routine paths, class a yellow, class b and core red, mixed takes the highest', () => {
  assert.deepEqual(colourOf('brightwire-ai/axle', ['docs/plan/x.md'], policy), {
    colour: 'yellow',
    mergeClass: 'a',
  });
  assert.deepEqual(
    colourOf('brightwire-ai/axle', ['services/control-api/src/mergeclasses.js'], policy),
    { colour: 'red', mergeClass: 'b' },
  );
  assert.deepEqual(colourOf('brightwire-ai/axle', ['services/control-api/src/auth.js'], policy), {
    colour: 'red',
    mergeClass: 'core',
  });
  assert.deepEqual(
    colourOf('brightwire-ai/axle', ['docs/plan/x.md', '.github/workflows/ci.yml'], policy),
    { colour: 'red', mergeClass: 'core' },
  );
  assert.deepEqual(colourOf('your-org/content-repo', ['wiki/index.md', 'datasets/a.csv'], policy), {
    colour: 'green',
    mergeClass: 'green',
  });
  assert.deepEqual(
    colourOf('your-org/content-repo', ['wiki/index.md', 'site/config.yaml'], policy),
    { colour: 'red', mergeClass: 'b' },
  );
  assert.equal(
    classOf('your-org/content-repo', ['wiki/index.md'], policy),
    'b',
    'classOf stays the unlisted default; colourOf is the repair and merge colour',
  );
  assert.deepEqual(colourOf('brightwire-ai/axle', [], policy), { colour: 'red', mergeClass: 'b' });
  const withGreen = parseMergeClassesPolicy(`
repos:
  brightwire-ai/axle:
    b: ["services/**"]
    green: ["notes/**"]
`);
  assert.deepEqual(colourOf('brightwire-ai/axle', ['notes/a.md'], withGreen), {
    colour: 'green',
    mergeClass: 'green',
  });
  assert.deepEqual(colourOf('brightwire-ai/axle', ['notes/a.md', 'services/x.js'], withGreen), {
    colour: 'red',
    mergeClass: 'b',
  });
});

test('classOf: unlisted defaults to b; empty files unlisted; unknown repo unlisted', () => {
  assert.equal(classOf('brightwire-ai/axle', ['random/orphan.txt'], policy), 'b');
  assert.equal(classOf('brightwire-ai/axle', [], policy), 'b');
  assert.equal(classOf('brightwire-ai/no-such-repo', ['docs/x.md'], policy), 'b');
  assert.equal(classOf('your-org/axle-docs', ['publish/config.yml'], policy), 'b');
});

test('classOf: mixed PR takes the highest class', () => {
  assert.equal(
    classOf('brightwire-ai/axle', ['docs/plan/x.md', 'services/control-api/src/x.js'], policy),
    'b',
  );
  assert.equal(
    classOf('brightwire-ai/axle', ['docs/plan/x.md', 'services/control-api/src/auth.js'], policy),
    'core',
  );
  assert.equal(
    classOf(
      'your-org/fleet-repo',
      ['docs/a.md', 'spokes/canary/values.yaml', 'policies/x.yaml'],
      policy,
    ),
    'core',
  );
});

test('classOf: canary-beats-spokes and adr-beats-docs (most specific glob)', () => {
  assert.equal(classOfPath('spokes/canary/values.yaml', policy.repos['your-org/fleet-repo']), 'a');
  assert.equal(classOfPath('spokes/example/values.yaml', policy.repos['your-org/fleet-repo']), 'b');
  assert.equal(classOf('your-org/fleet-repo', ['spokes/canary/values.yaml'], policy), 'a');
  assert.equal(
    classOf('your-org/fleet-repo', ['spokes/tenant-a-energy/modules.yaml'], policy),
    'a',
  );
  assert.equal(classOf('your-org/fleet-repo', ['spokes/tenant-b/values.yaml'], policy), 'b');
  assert.equal(classOfPath('docs/adr/ADR-006.md', policy.repos['brightwire-ai/axle']), 'b');
  assert.equal(classOfPath('docs/plan/x.md', policy.repos['brightwire-ai/axle']), 'a');
  assert.equal(classOf('brightwire-ai/axle', ['docs/adr/ADR-001.md'], policy), 'b');
  assert.equal(classOf('brightwire-ai/axle', ['docs/runbooks/x.md'], policy), 'a');
});

test('classOf accepts {filename} objects like GitHub file lists', () => {
  assert.equal(classOf('brightwire-ai/axle', [{ filename: 'docs/x.md' }], policy), 'a');
  assert.equal(
    classOf('brightwire-ai/axle', [{ path: 'services/control-api/src/x.js' }], policy),
    'b',
  );
});

test('depthOf: fleet pin-bump depth 0 when every hunk is a pin line', () => {
  const files = ['spokes/canary/values.yaml'];
  const good = ['+  chartVersion: 0.1.2', '-  chartVersion: 0.1.1'];
  assert.equal(depthOf('your-org/fleet-repo', files, good, policy), 0);
  const poisoned = ['+  chartVersion: 0.1.2', '+  extra: true'];
  assert.equal(depthOf('your-org/fleet-repo', files, poisoned, policy), null);
  assert.equal(depthOf('your-org/fleet-repo', files, [], policy), null, 'no hunks → not depth 0');
});

test('depthOf: status-note and lockfile patterns; wrong repo or mixed files → null', () => {
  assert.equal(depthOf('brightwire-ai/axle', ['docs/status/2026-09-23.md'], ['+hello'], policy), 0);
  assert.equal(
    depthOf('brightwire-ai/axle', ['docs/status/x.md'], ['-removed only'], policy),
    null,
  );
  assert.equal(depthOf('brightwire-ai/axle', ['package-lock.json'], ['+anything'], policy), 0);
  assert.equal(
    depthOf(
      'your-org/fleet-repo',
      ['spokes/canary/values.yaml', 'docs/status/x.md'],
      ['+  chartVersion: 1'],
      policy,
    ),
    null,
    'mixed paths cannot share one depth0 pattern',
  );
  assert.equal(
    depthOf('brightwire-ai/axle', ['spokes/canary/values.yaml'], ['+  chartVersion: 1'], policy),
    null,
  );
});

test('loadMergeClasses: reads fleet file once and caches', async () => {
  clearMergeClassesCache();
  let calls = 0;
  const github = {
    async getFile(repo, path, ref) {
      calls += 1;
      assert.equal(repo, 'your-org/fleet-repo');
      assert.equal(path, 'policies/merge-classes.yaml');
      assert.equal(ref, 'main');
      return { text: POLICY_TEXT };
    },
  };
  const a = await loadMergeClasses({
    github,
    fleet: { repo: 'your-org/fleet-repo', base: 'main' },
    cacheMs: 60_000,
  });
  const b = await loadMergeClasses({
    github,
    fleet: { repo: 'your-org/fleet-repo', base: 'main' },
    cacheMs: 60_000,
  });
  assert.equal(calls, 1);
  assert.equal(classOf('brightwire-ai/axle', ['docs/x.md'], a), 'a');
  assert.equal(a, b);
  clearMergeClassesCache();
});

// Label-free spoke-pack-pin lift (Casey 2026-11-02; fleet policies/merge-classes.yaml depth0).

const PIN_POLICY = parseMergeClassesPolicy(`${POLICY_TEXT}
  - pattern: spoke-pack-pin
    repos: [your-org/fleet-repo]
    paths: ["spokes/*/values.yaml"]
    class: a
    kind: spoke-pack-pin
    hunk: '^(?:[-+]\\s*version:\\s*\\d+\\.\\d+\\.\\d+|[-+](?:\\s*image:)?\\s+\\S*/packs/\\S*@sha256:[0-9a-f]{64}|-\\s*image:\\s*>-|\\+\\s*#.*)\\s*$'
`);
const FLEET = 'your-org/fleet-repo';
const SPOKE = 'spokes/acme/values.yaml';
const OLD = `reg.example/axle-images/packs/tenants/acme@sha256:${'a'.repeat(64)}`;
const NEW = `reg.example/axle-images/packs/tenants/acme@sha256:${'b'.repeat(64)}`;
const GW = `reg.example/axle-images/gateway@sha256:${'c'.repeat(64)}`;

// Head text of a #1207-shaped pin: comments added, `image: >-` collapsed to one line.
const AFTER = [
  'chartVersion: 0.4.2',
  'gateway:',
  `  image: ${GW}`,
  'pack:',
  '  name: acme',
  '  # 0.2.82: why. Casey authorized 2026-11-02.',
  '  #   Was 0.2.79.',
  '  version: 0.2.82',
  '  # 0.2.79: older note',
  `  image: ${NEW}`,
  '  plugins:',
  '    - litellm-end-user',
  '',
].join('\n');
const PATCH_1207 = [
  '@@ -3,9 +3,11 @@ gateway:',
  `   image: ${GW}`,
  ' pack:',
  '   name: acme',
  '-  version: 0.2.79',
  '+  # 0.2.82: why. Casey authorized 2026-11-02.',
  '+  #   Was 0.2.79.',
  '+  version: 0.2.82',
  '   # 0.2.79: older note',
  '-  image: >-',
  `-    ${OLD}`,
  `+  image: ${NEW}`,
  '   plugins:',
  '     - litellm-end-user',
].join('\n');

test('spoke-pack-pin: policy keeps class/kind; candidate is one class-b spoke values file only', () => {
  const d = PIN_POLICY.depth0.find((x) => x.pattern === SPOKE_PACK_PIN);
  assert.equal(d.class, 'a');
  assert.equal(d.kind, SPOKE_PACK_PIN);
  assert.ok(liftCandidate(FLEET, [SPOKE], PIN_POLICY));
  assert.equal(liftCandidate(FLEET, [SPOKE, 'spokes/other/values.yaml'], PIN_POLICY), null);
  assert.equal(liftCandidate(FLEET, ['hub/values.yaml'], PIN_POLICY), null);
  assert.equal(liftCandidate(FLEET, ['policies/merge-classes.yaml'], PIN_POLICY), null);
  assert.equal(liftCandidate('brightwire-ai/axle', [SPOKE], PIN_POLICY), null);
  assert.equal(liftCandidate(FLEET, [SPOKE], policy), null, 'no lift without the policy entry');
});

test('spoke-pack-pin: reverseApplyPatch rebuilds the base text, refuses a patch that does not apply', () => {
  const before = reverseApplyPatch(AFTER, PATCH_1207);
  assert.match(before, /version: 0\.2\.79/);
  assert.match(before, /image: >-\n {4}reg\.example/);
  assert.doesNotMatch(before, /Casey authorized/);
  assert.equal(reverseApplyPatch(AFTER.replace('0.2.82', '0.2.83'), PATCH_1207), null);
  assert.equal(reverseApplyPatch(AFTER, 'not a patch'), null);
});

test('spoke-pack-pin: #1207 shape (comments + block scalar collapse) is class a / yellow', () => {
  assert.deepEqual(liftedClass(FLEET, { filename: SPOKE, patch: PATCH_1207 }, AFTER, PIN_POLICY), {
    colour: 'yellow',
    mergeClass: 'a',
    lift: SPOKE_PACK_PIN,
  });
  const plain = [
    '@@ -1,2 +1,2 @@ pack:',
    '-  version: 0.1.0',
    '+  version: 0.1.1',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '-  image: ' + OLD,
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '+  image: ' + NEW,
  ].join('\n');
  // Hunk counts are loose here on purpose: a patch that does not apply never lifts.
  const after = `pack:\n  version: 0.1.1\n  image: ${NEW}\n`;
  const ok = [
    '@@ -1,3 +1,3 @@',
    ' pack:',
    '-  version: 0.1.0',
    '+  version: 0.1.1',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '-  image: ' + OLD,
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '+  image: ' + NEW,
  ].join('\n');
  assert.equal(
    liftedClass(FLEET, { filename: SPOKE, patch: ok }, after, PIN_POLICY)?.mergeClass,
    'a',
  );
  assert.equal(liftedClass(FLEET, { filename: SPOKE, patch: plain }, after, PIN_POLICY), null);
  // #1207 current head: `image: >-` kept, only the digest line under it changes.
  const blockAfter = `pack:\n  version: 0.1.1\n  image: >-\n    ${NEW}\n  plugins: []\n`;
  const inPlace = [
    '@@ -1,5 +1,5 @@',
    ' pack:',
    '-  version: 0.1.0',
    '+  version: 0.1.1',
    '   image: >-',
    `-    ${OLD}`,
    `+    ${NEW}`,
    '   plugins: []',
  ].join('\n');
  assert.equal(
    liftedClass(FLEET, { filename: SPOKE, patch: inPlace }, blockAfter, PIN_POLICY)?.mergeClass,
    'a',
  );
});

test('spoke-pack-pin: chartVersion, gateway image, other keys, removed comments, other maps stay b', () => {
  const miss = (after, patch) =>
    assert.equal(liftedClass(FLEET, { filename: SPOKE, patch }, after, PIN_POLICY), null);
  // chartVersion line is not in the hunk shape.
  miss(
    AFTER.replace('chartVersion: 0.4.2', 'chartVersion: 0.4.3'),
    `@@ -1,1 +1,1 @@\n-chartVersion: 0.4.2\n+chartVersion: 0.4.3\n${PATCH_1207.split('\n').slice(1).join('\n')}`,
  );
  // gateway image is not a /packs/ digest.
  miss(
    `gateway:\n  image: ${GW.replace('c', 'd')}\n`,
    `@@ -1,2 +1,2 @@\n gateway:\n-  image: ${GW}\n+  image: ${GW.replace('c', 'd')}`,
  );
  // Removing a comment is outside the shape.
  miss(
    `pack:\n  version: 0.1.1\n  image: ${NEW}\n`,
    [
      '@@ -1,4 +1,3 @@',
      ' pack:',
      '-  # old',
      '-  version: 0.1.0',
      '+  version: 0.1.1',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      '-  image: ' + OLD,
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      '+  image: ' + NEW,
    ].join('\n'),
  );
  // A version/image pair under another map matches the line regex but not pack.version/pack.image.
  const other = `pack:\n  version: 0.1.0\n  image: ${OLD}\nsidecar:\n  version: 0.1.1\n  image: ${NEW}\n`;
  miss(
    other,
    [
      '@@ -3,3 +3,3 @@',
      ' sidecar:',
      '-  version: 0.1.0',
      '+  version: 0.1.1',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      '-  image: ' + OLD,
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      '+  image: ' + NEW,
    ].join('\n'),
  );
  // Version only (image unchanged) is not a pin.
  assert.equal(
    onlyPackPinChanged(
      `pack:\n  version: 0.1.0\n  image: ${OLD}\n`,
      `pack:\n  version: 0.1.1\n  image: ${OLD}\n`,
    ),
    false,
  );
  // Another key changed alongside the pin.
  assert.equal(
    onlyPackPinChanged(
      `a: 1\npack:\n  version: 0.1.0\n  image: ${OLD}\n`,
      `a: 2\npack:\n  version: 0.1.1\n  image: ${NEW}\n`,
    ),
    false,
  );
  assert.equal(
    onlyPackPinChanged(
      `pack:\n  version: 0.1.0\n  image: >-\n    ${OLD}\n`,
      `pack:\n  version: 0.1.1\n  image: ${NEW}\n`,
    ),
    true,
  );
});

test('spoke-pack-pin: colourWithLift reads the head patch; errors and misses keep the path colour', async () => {
  const gh = {
    pullRequestFilesPage: async () => ({
      files: [{ filename: SPOKE, status: 'modified', patch: PATCH_1207 }],
    }),
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    getFile: async (repo, path, ref) => (ref === 'head1' ? { text: AFTER } : null),
  };
  const args = { github: gh, repo: FLEET, number: 1207, files: [SPOKE], policy: PIN_POLICY };
  assert.deepEqual(await colourWithLift({ ...args, headSha: 'head1' }), {
    colour: 'yellow',
    mergeClass: 'a',
    lift: SPOKE_PACK_PIN,
  });
  assert.deepEqual(await colourWithLift({ ...args, headSha: 'other' }), {
    colour: 'red',
    mergeClass: 'b',
  });
  assert.deepEqual(await colourWithLift({ ...args, headSha: null }), {
    colour: 'red',
    mergeClass: 'b',
  });
  const boom = {
    ...gh,
    pullRequestFilesPage: async () => {
      throw new Error('rate limited');
    },
  };
  assert.deepEqual(await colourWithLift({ ...args, github: boom, headSha: 'head1' }), {
    colour: 'red',
    mergeClass: 'b',
  });
  assert.deepEqual(
    await colourWithLift({ ...args, files: ['policies/merge-classes.yaml'], headSha: 'head1' }),
    { colour: 'red', mergeClass: 'core' },
  );
  assert.deepEqual(await colourWithLift({ ...args, policy, headSha: 'head1' }), {
    colour: 'red',
    mergeClass: 'b',
  });
});

test('hub-admin approval bypass requires an explicit boolean policy grant', () => {
  assert.equal(
    parseMergeClassesPolicy('hubAdmin:\n  mergeWithoutApproval: true\n').hubAdmin
      .mergeWithoutApproval,
    true,
  );
  for (const raw of [
    {},
    { hubAdmin: { mergeWithoutApproval: false } },
    { hubAdmin: { mergeWithoutApproval: 'true' } },
  ]) {
    assert.equal(parseMergeClassesPolicy(raw).hubAdmin.mergeWithoutApproval, false);
  }
});

test('hub-agent merge grant fails closed and never normalizes core authority', () => {
  assert.deepEqual(parseMergeClassesPolicy({}).hubAgent.mergeWhenGreen, []);
  assert.deepEqual(
    parseMergeClassesPolicy({ hubAgent: { mergeWhenGreen: ['a', 'b', 'core'] } }).hubAgent
      .mergeWhenGreen,
    ['a', 'b'],
  );
});

// F11 example core globs. A person merges this list into policies/merge-classes.yaml.
// `**/` core ties with a same-specificity class a and wins. A longer class-a prefix
// would hide a core glob, so tenant content is left unlisted rather than `tenants/**`.
const FACTORY_CORE = `
version: 1
defaults:
  unlisted: b
repos:
  example-org/axle:
    core:
      - .github/**
      - services/control-api/src/runners.js
      - services/control-api/src/reviews.js
      - services/control-api/src/config.js
      - services/runner/src/runner.mjs
      - charts/axle-hub/templates/runners/**
      - charts/axle-hub/values.yaml
    a:
      - docs/**
  example-org/fleet:
    core:
      - .github/**
      - policies/**
      - hub/values.yaml
    b:
      - hub/**
    a:
      - docs/**
  example-org/packs:
    core:
      - .github/**
      - "**/skills/**"
      - "**/pack.yaml"
      - "**/agents.local.json5*"
      - "**/tools/**"
    a:
      - "**/personas/**"
      - "*/skills/**"
`;

test('coreTouchedFiles reads core globs from the policy and leaves persona text and tenant content', () => {
  const p = parseMergeClassesPolicy(FACTORY_CORE);
  const axle = (files) => coreTouchedFiles('example-org/axle', files, p);
  assert.deepEqual(axle(['.github/workflows/ci.yml']), ['.github/workflows/ci.yml']);
  assert.deepEqual(axle(['services/control-api/src/runners.js']), [
    'services/control-api/src/runners.js',
  ]);
  assert.deepEqual(axle(['services/control-api/src/reviews.js']), [
    'services/control-api/src/reviews.js',
  ]);
  assert.deepEqual(axle(['services/control-api/src/config.js']), [
    'services/control-api/src/config.js',
  ]);
  assert.deepEqual(axle(['services/runner/src/runner.mjs']), ['services/runner/src/runner.mjs']);
  assert.deepEqual(axle(['charts/axle-hub/templates/runners/job.yaml']), [
    'charts/axle-hub/templates/runners/job.yaml',
  ]);
  assert.deepEqual(axle(['charts/axle-hub/values.yaml']), ['charts/axle-hub/values.yaml']);
  assert.deepEqual(axle(['docs/prd/note.md']), []);
  assert.deepEqual(axle(['src/app.js']), []);
  assert.deepEqual(coreTouchedFiles('example-org/fleet', ['hub/values.yaml'], p), [
    'hub/values.yaml',
  ]);
  assert.deepEqual(coreTouchedFiles('example-org/fleet', ['policies/merge-classes.yaml'], p), [
    'policies/merge-classes.yaml',
  ]);
  assert.deepEqual(coreTouchedFiles('example-org/fleet', ['hub/agents-values.yaml'], p), []);
  const packs = (files) => coreTouchedFiles('example-org/packs', files, p);
  assert.deepEqual(packs(['spoke-base/skills/review/SKILL.md']), [
    'spoke-base/skills/review/SKILL.md',
  ]);
  assert.deepEqual(packs(['tenants/example-content/skills/review/SKILL.md']), [
    'tenants/example-content/skills/review/SKILL.md',
  ]);
  assert.deepEqual(packs(['hub/skills/x/SKILL.md']), ['hub/skills/x/SKILL.md']);
  assert.deepEqual(packs(['spoke-base/pack.yaml']), ['spoke-base/pack.yaml']);
  assert.deepEqual(packs(['tenants/example-content/pack.yaml']), [
    'tenants/example-content/pack.yaml',
  ]);
  assert.deepEqual(packs(['spoke-base/defaults/agents.local.json5']), [
    'spoke-base/defaults/agents.local.json5',
  ]);
  assert.deepEqual(packs(['spoke-base/tools/allow.json']), ['spoke-base/tools/allow.json']);
  assert.deepEqual(packs(['spoke-base/personas/main/SOUL.md']), []);
  assert.deepEqual(packs(['tenants/example-content/notes/page.md']), []);
});
