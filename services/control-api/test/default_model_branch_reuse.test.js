// The default-model Save branch planner (batch 1): create, reuse or recover, fail closed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MODEL_BRANCH_RECOVERY,
  planDefaultModelBranchReuse,
} from '../src/default-model-branch-reuse.js';

const VALUES = 'spokes/example/values.yaml';
const EGRESS = 'spokes/example/egress-allowlist.yaml';
const BRANCH = 'model-auth/example/openai-model-save';
const URL = 'https://github.com/example-org/example-fleet/pull/7';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

const BASE_TEXT = [
  'gateway:',
  '  image: registry.example.com/gateway@sha256:1111',
  'sidecar:',
  '  modelAuthChain:',
  '    openaiModel: openai/old',
  '',
].join('\n');
const COMPOSED_TEXT = BASE_TEXT.replace('openai/old', 'openai/new');
const ONE_KEY_PATCH = [
  '@@ -3,3 +3,3 @@ gateway:',
  ' sidecar:',
  '   modelAuthChain:',
  '-    openaiModel: openai/old',
  '+    openaiModel: openai/new',
].join('\n');
const EGRESS_TEXT = 'hosts:\n  - api.example.com\n';
const EGRESS_PATCH = '@@ -0,0 +1,2 @@\n+hosts:\n+  - api.example.com';

const existingPr = (over = {}) => ({
  number: 7,
  url: URL,
  branch: BRANCH,
  headSha: SHA_A,
  branchRefSha: SHA_A,
  draft: false,
  baseSha: SHA_B,
  currentBaseSha: SHA_B,
  headFiles: { [VALUES]: COMPOSED_TEXT },
  files: [{ filename: VALUES, patch: ONE_KEY_PATCH, status: 'modified' }],
  ...over,
});

const input = (existing, over = {}) => ({
  path: VALUES,
  composedFiles: { [VALUES]: COMPOSED_TEXT },
  existing,
  ...over,
});

const assertRecover = (out, { extraFiles = [], reason } = {}) => {
  assert.equal(out.action, 'recover');
  assert.deepEqual(out.pr, { number: 7, url: URL });
  assert.deepEqual(out.extraFiles, extraFiles);
  assert.equal(out.recovery, DEFAULT_MODEL_BRANCH_RECOVERY);
  assert.equal(typeof out.reason, 'string');
  if (reason) assert.match(out.reason, reason);
};

test('no existing pull request: create', () => {
  for (const existing of [null, undefined]) {
    const out = planDefaultModelBranchReuse(input(existing));
    assert.equal(out.action, 'create');
    assert.equal(out.pr, null);
    assert.deepEqual(out.extraFiles, []);
    assert.equal(out.recovery, null);
    assert.match(out.reason, /current base/);
  }
});

test('head equals the composed text, only the values file changed, readable patch: reuse', () => {
  const out = planDefaultModelBranchReuse(input(existingPr()));
  assert.deepEqual(out, {
    action: 'reuse',
    pr: { number: 7, url: URL },
    extraFiles: [],
    reason: out.reason,
    recovery: null,
  });
  assert.match(out.reason, /equals the composed change/);
});

test('reuse echoes a null url when the head and branch ref shas match', () => {
  const out = planDefaultModelBranchReuse(input(existingPr({ url: null })));
  assert.equal(out.action, 'reuse');
  assert.deepEqual(out.pr, { number: 7, url: null });
});

test('missing or invalid headSha or branchRefSha: recover', () => {
  const badShas = [null, undefined, '', '  ', 42, 'not-a-sha', 'a'.repeat(39), 'g'.repeat(40)];
  for (const sha of badShas) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ headSha: sha }))), {
      reason: /head or branch ref .* could not be read/,
    });
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ branchRefSha: sha }))), {
      reason: /head or branch ref .* could not be read/,
    });
  }
  const bothMissing = planDefaultModelBranchReuse(
    input(existingPr({ headSha: null, branchRefSha: null })),
  );
  assertRecover(bothMissing, { reason: /head or branch ref .* could not be read/ });
  const nullUrl = planDefaultModelBranchReuse(input(existingPr({ branchRefSha: null, url: null })));
  assert.equal(nullUrl.action, 'recover');
  assert.deepEqual(nullUrl.pr, { number: 7, url: null });
  assert.deepEqual(nullUrl.extraFiles, []);
  assert.equal(nullUrl.recovery, DEFAULT_MODEL_BRANCH_RECOVERY);
  assert.match(nullUrl.reason, /head or branch ref .* could not be read/);
});

test('reuse compares the branch ref, head, and base shas without regard to case', () => {
  const out = planDefaultModelBranchReuse(
    input(
      existingPr({
        branchRefSha: SHA_A.toUpperCase(),
        baseSha: SHA_B.toUpperCase(),
        currentBaseSha: SHA_B.toUpperCase(),
      }),
    ),
  );
  assert.equal(out.action, 'reuse');
});

test('spoke Save that also adds the egress allowlist file, head equals both: reuse', () => {
  const composedFiles = { [VALUES]: COMPOSED_TEXT, [EGRESS]: EGRESS_TEXT };
  const existing = existingPr({
    headFiles: { ...composedFiles },
    files: [
      { filename: VALUES, patch: ONE_KEY_PATCH, status: 'modified' },
      { filename: EGRESS, patch: EGRESS_PATCH, status: 'added' },
    ],
  });
  const out = planDefaultModelBranchReuse(input(existing, { composedFiles }));
  assert.equal(out.action, 'reuse');
  assert.deepEqual(out.pr, { number: 7, url: URL });
});

test('egress file composed but absent from the head or the file list: recover', () => {
  const composedFiles = { [VALUES]: COMPOSED_TEXT, [EGRESS]: EGRESS_TEXT };
  const over = { composedFiles };
  // Listed nowhere on the pull request.
  assertRecover(planDefaultModelBranchReuse(input(existingPr(), over)), { extraFiles: [EGRESS] });
  // At the head, but the pull request does not list it.
  assertRecover(
    planDefaultModelBranchReuse(input(existingPr({ headFiles: { ...composedFiles } }), over)),
    { extraFiles: [EGRESS] },
  );
  // Listed, but null at the head.
  const listed = [
    { filename: VALUES, patch: ONE_KEY_PATCH },
    { filename: EGRESS, patch: EGRESS_PATCH },
  ];
  assertRecover(
    planDefaultModelBranchReuse(
      input(
        existingPr({ files: listed, headFiles: { [VALUES]: COMPOSED_TEXT, [EGRESS]: null } }),
        over,
      ),
    ),
    { reason: /mixed diff/ },
  );
});

test('reported mixed case: the values patch also changes an image digest and adds settings: recover', () => {
  const headText = [
    'gateway:',
    '  image: registry.example.com/gateway@sha256:0000',
    'sidecar:',
    '  modelAuthChain:',
    '    openaiModel: openai/new',
    'extra:',
    '  setting: true',
    '',
  ].join('\n');
  const mixedPatch = [
    '@@ -1,5 +1,7 @@',
    ' gateway:',
    '-  image: registry.example.com/gateway@sha256:1111',
    '+  image: registry.example.com/gateway@sha256:0000',
    ' sidecar:',
    '   modelAuthChain:',
    '-    openaiModel: openai/old',
    '+    openaiModel: openai/new',
    '+extra:',
    '+  setting: true',
  ].join('\n');
  const mixed = (over) =>
    existingPr({
      headFiles: { [VALUES]: headText },
      files: [{ filename: VALUES, patch: mixedPatch, status: 'modified' }],
      ...over,
    });
  // Whatever is known about the base, the mixed diff is never reused.
  assertRecover(planDefaultModelBranchReuse(input(mixed({ baseSha: SHA_C }))), {
    reason: /mixed diff.*behind the current base/,
  });
  assertRecover(planDefaultModelBranchReuse(input(mixed({ baseSha: null }))), {
    reason: /mixed diff.*base comparison is unknown/,
  });
  assertRecover(planDefaultModelBranchReuse(input(mixed())), {
    reason: /mixed diff.*on the current base/,
  });
});

test('pull request changes an extra file: recover with that file in extraFiles', () => {
  const files = [
    { filename: 'spokes/example/zz-other.yaml', patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: VALUES, patch: ONE_KEY_PATCH },
    { filename: 'spokes/example/aa-other.yaml', patch: '@@ -1 +1 @@\n-a\n+b' },
  ];
  // The head equals the composed text, and still it is not reused.
  assertRecover(planDefaultModelBranchReuse(input(existingPr({ files }))), {
    extraFiles: ['spokes/example/aa-other.yaml', 'spokes/example/zz-other.yaml'],
    reason: /outside the composed change/,
  });
  // The egress file is extra when this Save did not compose it.
  assertRecover(
    planDefaultModelBranchReuse(
      input(
        existingPr({
          files: [
            { filename: VALUES, patch: ONE_KEY_PATCH },
            { filename: EGRESS, patch: EGRESS_PATCH },
          ],
        }),
      ),
    ),
    { extraFiles: [EGRESS] },
  );
});

test('branch behind the current base with a head different from the composed text: recover', () => {
  const existing = existingPr({
    baseSha: SHA_C,
    headFiles: { [VALUES]: BASE_TEXT.replace('openai/old', 'openai/other') },
  });
  assertRecover(planDefaultModelBranchReuse(input(existing)), {
    reason: /behind the current base/,
  });
});

test('base comparison unknown: recover', () => {
  const headFiles = { [VALUES]: BASE_TEXT.replace('openai/old', 'openai/other') };
  for (const over of [
    { baseSha: null },
    { currentBaseSha: null },
    { baseSha: null, currentBaseSha: null },
    { baseSha: undefined },
    { baseSha: '' },
    { currentBaseSha: 12 },
    { baseSha: 'not-a-sha' },
    { currentBaseSha: 'b'.repeat(39) },
  ]) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ headFiles, ...over }))), {
      reason: /base comparison is unknown/,
    });
  }
});

test('branch behind the current base with a matching head: recover', () => {
  assertRecover(planDefaultModelBranchReuse(input(existingPr({ baseSha: SHA_C }))), {
    reason: /behind the current base/,
  });
  const composedFiles = { [VALUES]: COMPOSED_TEXT, [EGRESS]: EGRESS_TEXT };
  const existing = existingPr({
    baseSha: SHA_C,
    headFiles: { ...composedFiles },
    files: [
      { filename: VALUES, patch: ONE_KEY_PATCH, status: 'modified' },
      { filename: EGRESS, patch: EGRESS_PATCH, status: 'added' },
    ],
  });
  assertRecover(planDefaultModelBranchReuse(input(existing, { composedFiles })), {
    reason: /behind the current base/,
  });
});

test('base comparison unknown with a matching head: recover', () => {
  for (const over of [
    { baseSha: null },
    { currentBaseSha: null },
    { baseSha: null, currentBaseSha: null },
    { baseSha: undefined },
    { currentBaseSha: undefined },
    { baseSha: '' },
    { baseSha: '  ' },
    { currentBaseSha: 12 },
    { baseSha: 'not-a-sha' },
    { currentBaseSha: 'b'.repeat(39) },
    { baseSha: 'g'.repeat(40) },
  ]) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr(over))), {
      reason: /base comparison is unknown/,
    });
  }
});

test('unlisted paths in headFiles snapshot: recover with those paths in extraFiles', () => {
  assertRecover(
    planDefaultModelBranchReuse(
      input(
        existingPr({
          headFiles: { [VALUES]: COMPOSED_TEXT, 'spokes/example/extra.yaml': 'foo\n' },
        }),
      ),
    ),
    {
      extraFiles: ['spokes/example/extra.yaml'],
      reason: /head file snapshot .* outside the composed change/,
    },
  );
  assertRecover(
    planDefaultModelBranchReuse(
      input(
        existingPr({
          headFiles: { [VALUES]: COMPOSED_TEXT, [EGRESS]: null },
        }),
      ),
    ),
    {
      extraFiles: [EGRESS],
      reason: /head file snapshot .* outside the composed change/,
    },
  );
  assertRecover(
    planDefaultModelBranchReuse(
      input(
        existingPr({
          headFiles: {
            [VALUES]: COMPOSED_TEXT,
            'spokes/example/zz.yaml': 'z\n',
            'spokes/example/aa.yaml': 'a\n',
          },
        }),
      ),
    ),
    {
      extraFiles: ['spokes/example/aa.yaml', 'spokes/example/zz.yaml'],
      reason: /head file snapshot .* outside the composed change/,
    },
  );
});

test('malformed headFiles snapshot: recover', () => {
  const badSnapshots = [
    null,
    undefined,
    'text',
    42,
    [],
    { [VALUES]: undefined },
    { [VALUES]: 42 },
    { [VALUES]: {} },
    { [VALUES]: [] },
    { [VALUES]: true },
    { [VALUES]: COMPOSED_TEXT, 'spokes/example/extra.yaml': 42 },
    { [VALUES]: COMPOSED_TEXT, '': 'x' },
  ];
  for (const headFiles of badSnapshots) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ headFiles }))), {
      extraFiles: [],
      reason: /head file snapshot .* could not be read/,
    });
  }
});

test('head differs from the composed text on the current base: recover', () => {
  for (const headFiles of [{ [VALUES]: BASE_TEXT }, { [VALUES]: null }, {}]) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ headFiles }))), {
      reason: /on the current base/,
    });
  }
});

test('branch ref differs from the head sha: recover', () => {
  assertRecover(planDefaultModelBranchReuse(input(existingPr({ branchRefSha: SHA_C }))), {
    reason: /moved away from the head/,
  });
  // A sha that is not a string is never treated as a match.
  assertRecover(planDefaultModelBranchReuse(input(existingPr({ headSha: 42 }))), {
    reason: /head or branch ref .* could not be read/,
  });
});

test('draft pull request on the save branch: recover', () => {
  assertRecover(planDefaultModelBranchReuse(input(existingPr({ draft: true }))), {
    reason: /is a draft/,
  });
  for (const draft of [undefined, null, 'false', 0]) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ draft }))), {
      reason: /draft state .* unknown/,
    });
  }
});

test('missing or empty patch: recover', () => {
  const variants = [
    { filename: VALUES },
    { filename: VALUES, patch: null },
    { filename: VALUES, patch: '' },
    { filename: VALUES, patch: ' \n\t' },
    { filename: VALUES, patch: 7 },
    { filename: VALUES, patch: '', status: 'removed' },
    { filename: VALUES, patch: '@@ -1,1 +1,1 @@\n unchanged' },
    {
      filename: VALUES,
      patch:
        '--- a/spokes/example/values.yaml\n+++ b/spokes/example/values.yaml\n@@ -1 +1 @@\n unchanged',
    },
    { filename: VALUES, patch: 'Binary files a/values.yaml and b/values.yaml differ' },
  ];
  for (const file of variants) {
    assertRecover(planDefaultModelBranchReuse(input(existingPr({ files: [file] }))), {
      extraFiles: [VALUES],
      reason: /no readable diff/,
    });
  }
  // An empty file list leaves the composed path without a patch.
  assertRecover(planDefaultModelBranchReuse(input(existingPr({ files: [] }))), {
    extraFiles: [VALUES],
  });
});

test('malformed or marker-only patch: recover', () => {
  const malformedPatches = [
    '+',
    '-',
    '+\n-',
    '+foo',
    '-bar',
    '-old\n+new',
    '@@ -1 +1 @@junk\n-a\n+b',
    '@@ -0,1 +1,1 @@\n-a\n+b',
    '@@ -1,1 +0,1 @@\n-a\n+b',
    '@@ -0,0 +0,0 @@',
    '@@ -1 +1 @@\n+',
    '@@ -1 +1 @@\n-',
    '@@ -1,2 +1,2 @@\n-a\n+b',
    '@@ -1 +1 @@\n-a\n+b\nextra',
    '@@ -1 +1 @@\n-a\n+b\n@@',
    'junk\n@@ -1 +1 @@\n-a\n+b',
    '@@ -1 +1 @@\n\\ No newline at end of file\n-a\n+b',
    '--- a/spokes/example/values.yaml\n+++ b/spokes/example/values.yaml',
    '@@ -1 +1 @@\n-a\n+b\n\n',
  ];
  for (const patch of malformedPatches) {
    assertRecover(
      planDefaultModelBranchReuse(input(existingPr({ files: [{ filename: VALUES, patch }] }))),
      {
        extraFiles: [VALUES],
        reason: /no readable diff/,
      },
    );
  }
});

test('valid unified diff patch formats: reuse', () => {
  const validPatches = [
    `${ONE_KEY_PATCH}\n`,
    `${ONE_KEY_PATCH.replace(/\n/g, '\r\n')}\r\n`,
    [
      `diff --git a/${VALUES} b/${VALUES}`,
      'index 1111111..2222222 100644',
      `--- a/${VALUES}`,
      `+++ b/${VALUES}`,
      ONE_KEY_PATCH,
    ].join('\n'),
    [
      `diff --git a/${VALUES} b/${VALUES}`,
      'old mode 100644',
      'new mode 100755',
      'index 1111111..2222222',
      `--- a/${VALUES}`,
      `+++ b/${VALUES}`,
      ONE_KEY_PATCH,
    ].join('\n'),
    '@@ -1 +1 @@\n-a\n+b\n@@ -5,2 +5,2 @@\n ctx\n-c\n+d',
    '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file',
  ];
  for (const patch of validPatches) {
    const out = planDefaultModelBranchReuse(
      input(existingPr({ files: [{ filename: VALUES, patch, status: 'modified' }] })),
    );
    assert.equal(out.action, 'reuse');
    assert.deepEqual(out.pr, { number: 7, url: URL });
  }
});

test('full added-file git diff preamble: reuse', () => {
  const fullEgressPatch = [
    `diff --git a/${EGRESS} b/${EGRESS}`,
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    `+++ b/${EGRESS}`,
    EGRESS_PATCH,
  ].join('\n');
  const composedFiles = { [VALUES]: COMPOSED_TEXT, [EGRESS]: EGRESS_TEXT };
  const existing = existingPr({
    headFiles: { ...composedFiles },
    files: [
      { filename: VALUES, patch: ONE_KEY_PATCH, status: 'modified' },
      { filename: EGRESS, patch: fullEgressPatch, status: 'added' },
    ],
  });
  const out = planDefaultModelBranchReuse(input(existing, { composedFiles }));
  assert.equal(out.action, 'reuse');
  assert.deepEqual(out.pr, { number: 7, url: URL });
});

test('unsupported file status on a composed file: recover', () => {
  for (const status of ['renamed', 'removed', 'copied', 'changed', null, '', 42]) {
    assertRecover(
      planDefaultModelBranchReuse(
        input(existingPr({ files: [{ filename: VALUES, patch: ONE_KEY_PATCH, status }] })),
      ),
      {
        extraFiles: [VALUES],
        reason: /unsupported file status/,
      },
    );
  }
  const composedFiles = { [VALUES]: COMPOSED_TEXT, [EGRESS]: EGRESS_TEXT };
  const egressRenamed = existingPr({
    headFiles: { ...composedFiles },
    files: [
      { filename: VALUES, patch: ONE_KEY_PATCH, status: 'modified' },
      { filename: EGRESS, patch: EGRESS_PATCH, status: 'renamed' },
    ],
  });
  assertRecover(planDefaultModelBranchReuse(input(egressRenamed, { composedFiles })), {
    extraFiles: [EGRESS],
    reason: /unsupported file status/,
  });
  for (const status of ['added', 'modified', undefined]) {
    const file =
      status === undefined
        ? { filename: VALUES, patch: ONE_KEY_PATCH }
        : { filename: VALUES, patch: ONE_KEY_PATCH, status };
    assert.equal(planDefaultModelBranchReuse(input(existingPr({ files: [file] }))).action, 'reuse');
  }
});

test('reuse is never returned when any file outside the composed paths is present', () => {
  const outside = { filename: 'hub/values.yaml', patch: '@@ -1 +1 @@\n-a\n+b' };
  const shapes = [
    {},
    { branchRefSha: null },
    { headSha: null },
    { baseSha: null, currentBaseSha: null },
    { baseSha: SHA_C },
    { headFiles: { [VALUES]: COMPOSED_TEXT, 'hub/values.yaml': 'a\n' } },
    { headFiles: { [VALUES]: BASE_TEXT } },
  ];
  for (const shape of shapes) {
    const hasBothShas = !Object.hasOwn(shape, 'headSha') && !Object.hasOwn(shape, 'branchRefSha');
    for (const files of [
      [outside],
      [{ filename: VALUES, patch: ONE_KEY_PATCH }, outside],
      [outside, { filename: VALUES, patch: ONE_KEY_PATCH }],
      [
        { filename: VALUES, patch: ONE_KEY_PATCH },
        { ...outside, patch: null },
      ],
    ]) {
      const out = planDefaultModelBranchReuse(input(existingPr({ ...shape, files })));
      assert.equal(out.action, 'recover');
      if (hasBothShas) assert.ok(out.extraFiles.includes('hub/values.yaml'));
    }
  }
});

test('malformed input never yields reuse', () => {
  const good = existingPr();
  const leadingHole = [];
  leadingHole[1] = good.files[0];
  const trailingHole = [good.files[0]];
  trailingHole.length = 2;
  const cases = [
    input('pr'),
    input([good]),
    input(7),
    input(existingPr({ files: null })),
    input(existingPr({ files: { [VALUES]: ONE_KEY_PATCH } })),
    input(existingPr({ files: [null] })),
    input(existingPr({ files: leadingHole })),
    input(existingPr({ files: trailingHole })),
    input(existingPr({ files: [{ patch: ONE_KEY_PATCH }] })),
    input(existingPr({ files: [good.files[0], good.files[0]] })),
    input(good, { composedFiles: null }),
    input(good, { composedFiles: [COMPOSED_TEXT] }),
    input(good, { composedFiles: {} }),
    input(good, { composedFiles: { [VALUES]: null } }),
    input(good, { composedFiles: { [VALUES]: COMPOSED_TEXT, '': 'x' } }),
    input(good, { composedFiles: { [EGRESS]: EGRESS_TEXT } }),
    input(good, { path: null }),
    input(good, { path: 'toString' }),
  ];
  for (const bad of cases) {
    const out = planDefaultModelBranchReuse(bad);
    assert.equal(out.action, 'recover');
    assert.equal(out.recovery, DEFAULT_MODEL_BRANCH_RECOVERY);
    assert.deepEqual(out.extraFiles, []);
    assert.deepEqual(Object.keys(out.pr), ['number', 'url']);
  }
  // No input at all carries no existing pull request.
  for (const none of [undefined, null, 'x', {}]) {
    assert.equal(planDefaultModelBranchReuse(none).action, 'create');
  }
});

test('missing, non-positive, or invalid pull request numbers recover instead of reusing', () => {
  const badNumbers = [
    undefined,
    null,
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '7',
    true,
    {},
  ];
  for (const number of badNumbers) {
    const out = planDefaultModelBranchReuse(input(existingPr({ number })));
    assert.equal(out.action, 'recover');
    assert.deepEqual(out.pr, { number: null, url: URL });
    assert.deepEqual(out.extraFiles, []);
    assert.equal(out.recovery, DEFAULT_MODEL_BRANCH_RECOVERY);
    assert.match(out.reason, /no valid pull request number/);
  }
  const omitted = existingPr();
  delete omitted.number;
  const omittedOut = planDefaultModelBranchReuse(input(omitted));
  assert.equal(omittedOut.action, 'recover');
  assert.deepEqual(omittedOut.pr, { number: null, url: URL });
  assert.deepEqual(omittedOut.extraFiles, []);
  assert.equal(omittedOut.recovery, DEFAULT_MODEL_BRANCH_RECOVERY);
  assert.match(omittedOut.reason, /no valid pull request number/);

  const inherited = Object.assign(Object.create({ number: 7 }), omitted);
  const inheritedOut = planDefaultModelBranchReuse(input(inherited));
  assert.equal(inheritedOut.action, 'recover');
  assert.deepEqual(inheritedOut.pr, { number: null, url: URL });
  assert.deepEqual(inheritedOut.extraFiles, []);
  assert.equal(inheritedOut.recovery, DEFAULT_MODEL_BRANCH_RECOVERY);
  assert.match(inheritedOut.reason, /no valid pull request number/);

  const draftWithInvalid = planDefaultModelBranchReuse(
    input(existingPr({ number: 0, draft: true })),
  );
  assert.equal(draftWithInvalid.action, 'recover');
  assert.deepEqual(draftWithInvalid.pr, { number: null, url: URL });
  assert.match(draftWithInvalid.reason, /is a draft/);

  const extraFile = 'spokes/example/extra.yaml';
  const extraWithInvalid = planDefaultModelBranchReuse(
    input(
      existingPr({
        number: -1,
        files: [
          { filename: VALUES, patch: ONE_KEY_PATCH, status: 'modified' },
          { filename: extraFile, patch: '@@ -1 +1 @@\n-a\n+b' },
        ],
      }),
    ),
  );
  assert.equal(extraWithInvalid.action, 'recover');
  assert.deepEqual(extraWithInvalid.pr, { number: null, url: URL });
  assert.deepEqual(extraWithInvalid.extraFiles, [extraFile]);

  const valid = planDefaultModelBranchReuse(input(existingPr({ number: 1 })));
  assert.equal(valid.action, 'reuse');
  assert.deepEqual(valid.pr, { number: 1, url: URL });
});

test('a recover result proposes no automatic close, force-push or merge', () => {
  const out = planDefaultModelBranchReuse(input(existingPr({ draft: true })));
  assert.match(out.recovery, /cannot be reused safely/);
  assert.match(out.recovery, /Review it/);
  assert.match(out.recovery, /Save again/);
  assert.doesNotMatch(out.recovery, /force|automatic/i);
  assert.deepEqual(Object.keys(out), ['action', 'pr', 'extraFiles', 'reason', 'recovery']);
});

test('calling twice gives the same result; inputs are not mutated', () => {
  const deepFreeze = (v) => {
    if (v && typeof v === 'object') {
      Object.values(v).forEach(deepFreeze);
      Object.freeze(v);
    }
    return v;
  };
  const shapes = [
    null,
    existingPr(),
    existingPr({ number: 0 }),
    existingPr({ draft: true }),
    existingPr({ branchRefSha: SHA_C }),
    existingPr({ baseSha: SHA_C }),
    existingPr({ headFiles: { [VALUES]: COMPOSED_TEXT, [EGRESS]: EGRESS_TEXT } }),
    existingPr({ baseSha: SHA_C, headFiles: { [VALUES]: BASE_TEXT } }),
    existingPr({
      files: [
        { filename: 'spokes/example/zz-other.yaml', patch: '@@' },
        { filename: VALUES, patch: null },
      ],
    }),
  ];
  for (const existing of shapes) {
    const given = input(existing);
    const snapshot = JSON.stringify(given);
    deepFreeze(given);
    const first = planDefaultModelBranchReuse(given);
    const second = planDefaultModelBranchReuse(given);
    assert.deepEqual(first, second);
    assert.notEqual(first, second);
    assert.equal(JSON.stringify(given), snapshot);
  }
});
