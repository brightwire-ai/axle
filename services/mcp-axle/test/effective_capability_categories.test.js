import assert from 'node:assert/strict';
import test from 'node:test';

import { reconcileEffectiveCapabilityCategories } from '../src/effective-capability-categories.js';

const NOTE =
  'Tool presence on this connection does not grant per-repository authorization; each repository call is still authorized separately.';

const READS = ['repos_list', 'repos_file', 'repos_pulls', 'repos_issue'];
const REPO_WRITES = ['repos_pull_merge', 'repos_issue_create', 'repos_labels'];

function assertCategoriesWithinAllowed(result) {
  const allowed = new Set(result.allowedTools);
  for (const name of [...result.reads, ...result.repoWrites]) {
    assert.ok(allowed.has(name), `${name} is reported but not allowed`);
  }
}

test('a read-only observer reports no repository writes, and the catalog keeps them', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: ['operator_capabilities', ...READS],
    reads: READS,
    repoWrites: REPO_WRITES,
  });
  assert.deepEqual(result.repoWrites, []);
  assert.deepEqual(result.reads, READS);
  assert.deepEqual(result.catalog, {
    reads: READS,
    repoWrites: REPO_WRITES,
    authoritative: false,
  });
  assertCategoriesWithinAllowed(result);
});

test('an observer that is allowed one repository write keeps exactly that write', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: [...READS, 'repos_issue_create'],
    reads: READS,
    repoWrites: REPO_WRITES,
  });
  assert.deepEqual(result.repoWrites, ['repos_issue_create']);
  assert.deepEqual(result.catalog.repoWrites, REPO_WRITES);
  assertCategoriesWithinAllowed(result);
});

test('reads that are not allowed are removed', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: ['repos_list', 'repos_pulls'],
    reads: READS,
    repoWrites: [],
  });
  assert.deepEqual(result.reads, ['repos_list', 'repos_pulls']);
  assert.deepEqual(result.catalog.reads, READS);
  assertCategoriesWithinAllowed(result);
});

test('a hub admin that is allowed every category name gets the categories unchanged', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: ['operator_capabilities', ...READS, ...REPO_WRITES],
    reads: READS,
    repoWrites: REPO_WRITES,
  });
  assert.deepEqual(result.allowedTools, ['operator_capabilities', ...READS, ...REPO_WRITES]);
  assert.deepEqual(result.reads, READS);
  assert.deepEqual(result.repoWrites, REPO_WRITES);
  assert.equal(result.catalog.authoritative, false);
  assertCategoriesWithinAllowed(result);
});

test('a missing, null, or non-array allow list gives empty categories', () => {
  const malformed = [undefined, null, 'repos_list', 7, true, { 0: 'repos_list', length: 1 }];
  for (const allowedTools of malformed) {
    const result = reconcileEffectiveCapabilityCategories({
      allowedTools,
      reads: READS,
      repoWrites: REPO_WRITES,
    });
    assert.deepEqual(result.allowedTools, []);
    assert.deepEqual(result.reads, []);
    assert.deepEqual(result.repoWrites, []);
    assert.deepEqual(result.catalog.reads, READS);
    assert.deepEqual(result.catalog.repoWrites, REPO_WRITES);
  }
  const absent = reconcileEffectiveCapabilityCategories({ reads: READS, repoWrites: REPO_WRITES });
  assert.deepEqual(absent.allowedTools, []);
  assert.deepEqual(absent.reads, []);
  assert.deepEqual(absent.repoWrites, []);
});

test('a missing or non-array category is empty', () => {
  const allowedTools = [...READS, ...REPO_WRITES];
  for (const category of [undefined, null, 'repos_list', 7, { 0: 'repos_list', length: 1 }]) {
    const noReads = reconcileEffectiveCapabilityCategories({
      allowedTools,
      reads: category,
      repoWrites: REPO_WRITES,
    });
    assert.deepEqual(noReads.reads, []);
    assert.deepEqual(noReads.catalog.reads, []);
    assert.deepEqual(noReads.repoWrites, REPO_WRITES);

    const noWrites = reconcileEffectiveCapabilityCategories({
      allowedTools,
      reads: READS,
      repoWrites: category,
    });
    assert.deepEqual(noWrites.repoWrites, []);
    assert.deepEqual(noWrites.catalog.repoWrites, []);
    assert.deepEqual(noWrites.reads, READS);
  }
  const absent = reconcileEffectiveCapabilityCategories({ allowedTools });
  assert.deepEqual(absent.reads, []);
  assert.deepEqual(absent.repoWrites, []);
  assert.deepEqual(absent.catalog, { reads: [], repoWrites: [], authoritative: false });
});

test('a missing, null, or non-object input is all empty and does not throw', () => {
  for (const input of [undefined, null, 'repos_list', 7, true, []]) {
    assert.deepEqual(reconcileEffectiveCapabilityCategories(input), {
      allowedTools: [],
      reads: [],
      repoWrites: [],
      catalog: { reads: [], repoWrites: [], authoritative: false },
      note: NOTE,
    });
  }
  assert.deepEqual(reconcileEffectiveCapabilityCategories().allowedTools, []);
});

test('non-string entries, empty strings, and duplicates are dropped, and order is kept', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: [
      'repos_pulls',
      null,
      'repos_list',
      '',
      'repos_pulls',
      42,
      ['repos_file'],
      { name: 'repos_file' },
      'repos_labels',
      undefined,
      'repos_list',
    ],
    reads: ['repos_pulls', 'repos_file', '', 'repos_list', 'repos_pulls', 3, null, 'repos_list'],
    repoWrites: ['repos_labels', false, 'repos_pull_merge', 'repos_labels', '', ['repos_labels']],
  });
  assert.deepEqual(result.allowedTools, ['repos_pulls', 'repos_list', 'repos_labels']);
  assert.deepEqual(result.reads, ['repos_pulls', 'repos_list']);
  assert.deepEqual(result.repoWrites, ['repos_labels']);
  assert.deepEqual(result.catalog.reads, ['repos_pulls', 'repos_file', 'repos_list']);
  assert.deepEqual(result.catalog.repoWrites, ['repos_labels', 'repos_pull_merge']);
  assertCategoriesWithinAllowed(result);
});

test('names are compared exactly, with no case folding, trimming, or prefix matching', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: ['repos_list', 'repos_pull', 'REPOS_LABELS'],
    reads: ['Repos_List', 'repos_list ', 'repos_pulls', 'repos_list'],
    repoWrites: ['repos_labels', 'repos_pull_merge', 'repos_pul'],
  });
  assert.deepEqual(result.reads, ['repos_list']);
  assert.deepEqual(result.repoWrites, []);
  assertCategoriesWithinAllowed(result);
});

test('the function never adds a name that the allow list does not hold', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: ['repos_list'],
    reads: ['repos_list'],
    repoWrites: REPO_WRITES,
  });
  assert.deepEqual(result.allowedTools, ['repos_list']);
  assert.deepEqual(result.repoWrites, []);
});

test('the note is returned exactly', () => {
  const result = reconcileEffectiveCapabilityCategories({
    allowedTools: READS,
    reads: READS,
    repoWrites: REPO_WRITES,
  });
  assert.equal(result.note, NOTE);
  assert.deepEqual(Object.keys(result), ['allowedTools', 'reads', 'repoWrites', 'catalog', 'note']);
  assert.deepEqual(Object.keys(result.catalog), ['reads', 'repoWrites', 'authoritative']);
});

test('the input is not mutated, and the result shares no array with it', () => {
  const input = {
    allowedTools: ['repos_list', 'repos_list', 5, 'repos_labels'],
    reads: ['repos_file', 'repos_list', null, 'repos_file'],
    repoWrites: ['repos_pull_merge', 'repos_labels', ''],
  };
  Object.freeze(input.allowedTools);
  Object.freeze(input.reads);
  Object.freeze(input.repoWrites);
  Object.freeze(input);
  const before = structuredClone(input);

  const result = reconcileEffectiveCapabilityCategories(input);

  assert.deepEqual(input, before);
  for (const list of [
    result.allowedTools,
    result.reads,
    result.repoWrites,
    result.catalog.reads,
    result.catalog.repoWrites,
  ]) {
    assert.notEqual(list, input.allowedTools);
    assert.notEqual(list, input.reads);
    assert.notEqual(list, input.repoWrites);
  }
  result.reads.push('repos_pull_merge');
  result.catalog.repoWrites.length = 0;
  assert.deepEqual(input, before);
  assert.deepEqual(reconcileEffectiveCapabilityCategories(input).reads, ['repos_list']);
});

test('every returned category name is a member of the returned allow list', () => {
  const cases = [
    { allowedTools: READS, reads: READS, repoWrites: REPO_WRITES },
    { allowedTools: REPO_WRITES, reads: READS, repoWrites: REPO_WRITES },
    { allowedTools: [], reads: READS, repoWrites: REPO_WRITES },
    { allowedTools: null, reads: READS, repoWrites: REPO_WRITES },
    { allowedTools: ['repos_file', 7, 'repos_labels'], reads: READS, repoWrites: REPO_WRITES },
    { allowedTools: [...REPO_WRITES, ...READS], reads: 'repos_list', repoWrites: REPO_WRITES },
    {},
    null,
  ];
  for (const input of cases) {
    assertCategoriesWithinAllowed(reconcileEffectiveCapabilityCategories(input));
  }
});
