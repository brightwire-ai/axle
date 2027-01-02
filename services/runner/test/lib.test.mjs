import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  applyOps,
  assertDirectPreviewPush,
  authHeader,
  destructiveReplacement,
  githubTokenNeedsRefresh,
  isPlaceholder,
  mergeBaseIntoCheckedOutPreview,
  previewCheckoutPlan,
  redact,
  resumedCheckpoint,
  runnerCommitMessage,
  SHRINK_DEFAULTS,
  safePath,
  shrinkPolicy,
  tailText,
  withGitHubAuthConfig,
} from '../src/lib.mjs';

function tmpRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-runner-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'outside'));
  return { root, repo, outside: path.join(root, 'outside') };
}
const read = (p) => fs.readFileSync(p, 'utf8');

// ---------------------------------------------------------------- redact
test('redact removes every token shape', () => {
  const samples = [
    ['ghs_abcDEF123', 'ghs'],
    ['ghp_abcDEF123', 'ghp'],
    ['github_pat_11ABC_defGHI', 'github_pat'],
    ['axr_abc-DEF_123', 'axr'],
    ['Bearer eyJ.abc-def_1', 'Bearer'],
    ['basic eC1hY2Nlc3M6Zm9v==', 'basic'],
  ];
  for (const [secret, label] of samples) {
    const out = redact(`before ${secret} after`);
    assert.equal(out, 'before [REDACTED] after', label);
    assert.ok(!out.includes(secret.slice(-6)), `${label} leaked`);
  }
});

test('redact is case-insensitive on the scheme word and leaves plain text alone', () => {
  assert.equal(
    redact('AUTHORIZATION: Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ=='),
    'AUTHORIZATION: [REDACTED]',
  );
  assert.equal(redact('bearer tok.en'), '[REDACTED]');
  assert.equal(redact('cloning owner/repo at deadbeef'), 'cloning owner/repo at deadbeef');
  assert.equal(redact(undefined), '');
  assert.equal(redact(null), '');
});

test('redact handles several tokens in one line', () => {
  assert.equal(redact('a ghp_x b ghs_y c'), 'a [REDACTED] b [REDACTED] c');
});

// ---------------------------------------------------------------- authHeader
test('authHeader encodes x-access-token basic auth', () => {
  const h = authHeader('tok123');
  assert.equal(
    h,
    `AUTHORIZATION: basic ${Buffer.from('x-access-token:tok123').toString('base64')}`,
  );
  assert.equal(redact(h), 'AUTHORIZATION: [REDACTED]');
  assert.throws(() => authHeader(''), /non-empty/);
  assert.throws(() => authHeader(undefined), /non-empty/);
});

test('withGitHubAuthConfig leaves env unchanged without a token and appends GIT_CONFIG otherwise', () => {
  const base = { PATH: '/usr/bin', KEEP: '1' };
  const plain = withGitHubAuthConfig(base, undefined);
  assert.deepEqual(plain, base);
  assert.equal(plain.GIT_CONFIG_COUNT, undefined);
  const empty = withGitHubAuthConfig(base, '');
  assert.equal(empty.GIT_CONFIG_COUNT, undefined);

  const once = withGitHubAuthConfig(base, 'tok123');
  assert.equal(once.GIT_CONFIG_COUNT, '1');
  assert.equal(once.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
  assert.equal(once.GIT_CONFIG_VALUE_0, authHeader('tok123'));
  assert.equal(once.PATH, '/usr/bin');
  assert.equal(base.GIT_CONFIG_COUNT, undefined, 'the source env is not mutated');

  const appended = withGitHubAuthConfig(
    {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '*',
    },
    'tok123',
  );
  assert.equal(appended.GIT_CONFIG_COUNT, '2');
  assert.equal(appended.GIT_CONFIG_KEY_0, 'safe.directory');
  assert.equal(appended.GIT_CONFIG_VALUE_0, '*');
  assert.equal(appended.GIT_CONFIG_KEY_1, 'http.https://github.com/.extraheader');
  assert.equal(appended.GIT_CONFIG_VALUE_1, authHeader('tok123'));
});

// ---------------------------------------------------------------- tailText
test('tailText keeps the last bytes and cuts on a line boundary', () => {
  assert.equal(tailText('short', 100), 'short');
  const lines = Array.from(
    { length: 50 },
    (_, i) => `line ${String(i).padStart(3, '0')} xxxxxxxxxx`,
  );
  const t = tailText(lines.join('\n'), 120);
  assert.ok(Buffer.byteLength(t) <= 120);
  assert.ok(t.startsWith('line '), `starts mid-line: ${JSON.stringify(t.slice(0, 20))}`);
  assert.ok(t.endsWith('line 049 xxxxxxxxxx'));
});

// ---------------------------------------------------------------- safePath
test('safePath accepts relative paths and returns an absolute path under the repo', () => {
  const { repo } = tmpRepo();
  const p = safePath(repo, 'docs/a/b.md');
  assert.equal(p, path.join(fs.realpathSync(repo), 'docs', 'a', 'b.md'));
  assert.equal(safePath(repo, './README.md'), path.join(fs.realpathSync(repo), 'README.md'));
});

test('safePath rejects escapes, absolute paths, .git and bad input', () => {
  const { repo } = tmpRepo();
  assert.throws(() => safePath(repo, '../x'), /escapes/);
  assert.throws(() => safePath(repo, 'a/../../x'), /escapes/);
  assert.throws(() => safePath(repo, 'a/..\\..\\x'), /escapes/);
  assert.throws(() => safePath(repo, '/etc/passwd'), /absolute/);
  assert.throws(() => safePath(repo, 'C:\\x'), /absolute/);
  assert.throws(() => safePath(repo, '.git/config'), /\.git/);
  assert.throws(() => safePath(repo, '.git'), /\.git/);
  assert.throws(() => safePath(repo, ''), /non-empty/);
  assert.throws(() => safePath(repo, 42), /non-empty/);
  assert.throws(() => safePath(repo, 'a\0b'), /NUL/);
  assert.throws(() => safePath(repo, '.'), /empty path|escapes/);
});

test('safePath rejects symlinks that resolve outside the repo (dir and file)', () => {
  const { repo, outside } = tmpRepo();
  fs.symlinkSync(outside, path.join(repo, 'escape-dir'));
  assert.throws(() => safePath(repo, 'escape-dir/new.txt'), /symlink escapes/);
  fs.writeFileSync(path.join(outside, 'target.txt'), 'x');
  fs.symlinkSync(path.join(outside, 'target.txt'), path.join(repo, 'escape-file'));
  assert.throws(() => safePath(repo, 'escape-file'), /symlink escapes/);
  // A symlink that stays inside the repo is fine.
  fs.mkdirSync(path.join(repo, 'real'));
  fs.symlinkSync(path.join(repo, 'real'), path.join(repo, 'alias'));
  assert.equal(safePath(repo, 'alias/f.txt'), path.join(fs.realpathSync(repo), 'alias', 'f.txt'));
});

// ---------------------------------------------------------------- applyOps
test('delete removes one file under site/ only on a preview push; missing, folders, outside site/ and non-preview briefs fail', () => {
  const { repo } = tmpRepo();
  fs.mkdirSync(path.join(repo, 'site/components/home'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'site/components/home/review-set.json'), '{}');
  fs.writeFileSync(path.join(repo, 'site/components/home/Nav.astro'), '<nav />');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x');
  const touched = applyOps(repo, [{ op: 'delete', path: 'site/components/home/review-set.json' }], {
    allowDelete: true,
  });
  assert.deepEqual(touched, ['site/components/home/review-set.json']);
  assert.equal(fs.existsSync(path.join(repo, 'site/components/home/review-set.json')), false);
  assert.equal(fs.existsSync(path.join(repo, 'site/components/home/Nav.astro')), true);
  assert.throws(
    () =>
      applyOps(repo, [{ op: 'delete', path: 'site/components/home/review-set.json' }], {
        allowDelete: true,
      }),
    /does not exist/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'delete', path: 'site/components/home' }], { allowDelete: true }),
    /not a file/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'delete', path: 'README.md' }], { allowDelete: true }),
    /under site\//,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'delete', path: 'site/components/home/Nav.astro' }]),
    /only on a site preview push/,
  );
  assert.equal(fs.existsSync(path.join(repo, 'site/components/home/Nav.astro')), true);
});

test('append-line creates the file and ensures a trailing newline before appending', () => {
  const { repo } = tmpRepo();
  applyOps(repo, [{ op: 'append-line', path: 'new/dir/CHANGES.md', line: 'first' }]);
  assert.equal(read(path.join(repo, 'new/dir/CHANGES.md')), 'first\n');

  fs.writeFileSync(path.join(repo, 'no-nl.txt'), 'abc');
  applyOps(repo, [{ op: 'append-line', path: 'no-nl.txt', line: 'def' }]);
  assert.equal(read(path.join(repo, 'no-nl.txt')), 'abc\ndef\n');

  fs.writeFileSync(path.join(repo, 'nl.txt'), 'abc\n');
  applyOps(repo, [{ op: 'append-line', path: 'nl.txt', line: 'def' }]);
  assert.equal(read(path.join(repo, 'nl.txt')), 'abc\ndef\n');

  fs.writeFileSync(path.join(repo, 'empty.txt'), '');
  applyOps(repo, [{ op: 'append-line', path: 'empty.txt', line: 'only' }]);
  assert.equal(read(path.join(repo, 'empty.txt')), 'only\n');
});

test('write creates parent dirs and writes content verbatim', () => {
  const { repo } = tmpRepo();
  const content = 'line1\r\n  indented\n\ttab\nno trailing newline';
  applyOps(repo, [{ op: 'write', path: 'a/b/c.txt', content }]);
  assert.equal(read(path.join(repo, 'a/b/c.txt')), content);
  applyOps(repo, [{ op: 'write', path: 'a/b/c.txt', content: 'over' }]);
  assert.equal(read(path.join(repo, 'a/b/c.txt')), 'over');
});

test('replace is literal, first-only by default, all with all:true, and fails when find is absent', () => {
  const { repo } = tmpRepo();
  fs.writeFileSync(path.join(repo, 'f.txt'), 'x.y x.y $& [a-z]');
  applyOps(repo, [{ op: 'replace', path: 'f.txt', find: 'x.y', replace: 'Q' }]);
  assert.equal(read(path.join(repo, 'f.txt')), 'Q x.y $& [a-z]');
  applyOps(repo, [{ op: 'replace', path: 'f.txt', find: '[a-z]', replace: '$&$1' }]);
  assert.equal(read(path.join(repo, 'f.txt')), 'Q x.y $& $&$1');
  fs.writeFileSync(path.join(repo, 'g.txt'), 'aXbXc');
  applyOps(repo, [{ op: 'replace', path: 'g.txt', find: 'X', replace: '--', all: true }]);
  assert.equal(read(path.join(repo, 'g.txt')), 'a--b--c');
  assert.throws(
    () => applyOps(repo, [{ op: 'replace', path: 'g.txt', find: 'nope', replace: '' }]),
    /not present/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'replace', path: 'missing.txt', find: 'a', replace: '' }]),
    /does not exist/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'replace', path: 'g.txt', find: '', replace: '' }]),
    /non-empty/,
  );
});

test('applyOps runs ops in order, returns touched paths, and rejects bad ops', () => {
  const { repo } = tmpRepo();
  const touched = applyOps(repo, [
    { op: 'write', path: 'seq.txt', content: 'one\n' },
    { op: 'append-line', path: 'seq.txt', line: 'two' },
    { op: 'replace', path: 'seq.txt', find: 'one', replace: 'uno' },
  ]);
  assert.deepEqual(touched, ['seq.txt', 'seq.txt', 'seq.txt']);
  assert.equal(read(path.join(repo, 'seq.txt')), 'uno\ntwo\n');
  assert.throws(
    () => applyOps(repo, [{ op: 'delete', path: 'seq.txt' }]),
    /only on a site preview push/,
  );
  assert.throws(() => applyOps(repo, [{ op: 'rename', path: 'seq.txt' }]), /unknown op/);
  assert.throws(() => applyOps(repo, []), /non-empty array/);
  assert.throws(() => applyOps(repo, 'nope'), /non-empty array/);
  assert.throws(() => applyOps(repo, [null]), /must be an object/);
  assert.throws(
    () => applyOps(repo, [{ op: 'write', path: 'x', content: 5 }]),
    /content must be a string/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'append-line', path: 'x', line: null }]),
    /line must be a string/,
  );
});

test('applyOps refuses path escapes and never writes outside the repo', () => {
  const { repo, outside } = tmpRepo();
  fs.symlinkSync(outside, path.join(repo, 'ln'));
  assert.throws(
    () => applyOps(repo, [{ op: 'write', path: '../outside/pwned', content: 'x' }]),
    /escapes/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'write', path: 'ln/pwned', content: 'x' }]),
    /symlink escapes/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'append-line', path: '.git/config', line: '[core]' }]),
    /\.git/,
  );
  assert.throws(
    () => applyOps(repo, [{ op: 'write', path: '/tmp/pwned', content: 'x' }]),
    /absolute/,
  );
  assert.deepEqual(fs.readdirSync(outside), []);
});

// ---------------------------------------------------------------- destructive-write guard
const BIG = 'key: value\n'.repeat(4000); // 44 000 bytes, the size class of charts/axle-spoke/values.yaml

test('isPlaceholder: lone placeholder words, comment-wrapped or quoted, one-line TODO notes and blank content', () => {
  for (const t of [
    'PLACEHOLDER',
    'placeholder\n',
    '',
    '  \n\t',
    'TODO',
    '# TODO',
    '// FIXME',
    '<!-- placeholder -->',
    '/* TBD */',
    '"PLACEHOLDER"',
    '...',
    '\u2026',
    'TODO: fill in later',
    'stub',
  ]) {
    assert.equal(isPlaceholder(t), true, JSON.stringify(t));
  }
  for (const t of [
    '{}',
    '[]',
    'hello',
    'key: value',
    'TODO list\n- one\n- two\n',
    '# Title\n\nBody.',
  ]) {
    assert.equal(isPlaceholder(t), false, JSON.stringify(t));
  }
});

test('destructiveReplacement: placeholder over real content, and a >80% shrink of a file over 2 KB, are flagged', () => {
  assert.match(destructiveReplacement(BIG, 'PLACEHOLDER'), /placeholder content/);
  assert.match(
    destructiveReplacement('a: 1\n', ''),
    /placeholder content/,
    'small files are protected from placeholder writes too',
  );
  assert.match(
    destructiveReplacement(BIG, BIG.slice(0, 4000)),
    /shrink it from 44000 to 4000 bytes \(-91%/,
  );
  assert.equal(
    destructiveReplacement(BIG, BIG.slice(0, 9000)),
    null,
    'a shrink under the ratio passes',
  );
  assert.equal(
    destructiveReplacement('x'.repeat(2000), 'y'),
    null,
    'files at or under minBytes may shrink freely',
  );
  assert.equal(destructiveReplacement('', 'anything'), null);
  assert.equal(destructiveReplacement('TODO', ''), null, 'a placeholder file has nothing to lose');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(destructiveReplacement(BIG, BIG + 'more'), null);
  assert.equal(
    destructiveReplacement(Buffer.from(BIG), Buffer.from('x')) !== null,
    true,
    'Buffers work',
  );
  assert.match(
    destructiveReplacement(BIG, BIG.slice(0, 20000), { maxShrinkRatio: 0.5, minBytes: 100 }),
    /-55%; the limit is -50%/,
  );
});

test('shrinkPolicy: env overrides with fallback on unset or malformed values', () => {
  assert.deepEqual(shrinkPolicy({}), SHRINK_DEFAULTS);
  assert.deepEqual(shrinkPolicy({ RUNNER_MAX_SHRINK_RATIO: '0.5', RUNNER_SHRINK_MIN_BYTES: '0' }), {
    maxShrinkRatio: 0.5,
    minBytes: 0,
  });
  assert.deepEqual(
    shrinkPolicy({ RUNNER_MAX_SHRINK_RATIO: '2', RUNNER_SHRINK_MIN_BYTES: '-1' }),
    SHRINK_DEFAULTS,
  );
  assert.deepEqual(
    shrinkPolicy({ RUNNER_MAX_SHRINK_RATIO: 'x', RUNNER_SHRINK_MIN_BYTES: '1.5' }),
    SHRINK_DEFAULTS,
  );
});

test('applyOps write refuses to gut an existing file unless the op sets allowShrink, and leaves the file untouched', () => {
  const { repo } = tmpRepo();
  const f = path.join(repo, 'values.yaml');
  fs.writeFileSync(f, BIG);
  assert.throws(
    () => applyOps(repo, [{ op: 'write', path: 'values.yaml', content: 'PLACEHOLDER' }]),
    /op\[0\] write: refusing to overwrite values\.yaml: it would replace 44000 bytes with placeholder content.*allowShrink: true/,
  );
  assert.equal(read(f), BIG);
  assert.throws(
    () => applyOps(repo, [{ op: 'write', path: 'values.yaml', content: 'key: value\n' }]),
    /would shrink it from 44000 to 11 bytes/,
  );
  assert.equal(read(f), BIG);
  // a later op in the same task is checked too; earlier ops have already run (the run fails, nothing is pushed)
  assert.throws(
    () =>
      applyOps(repo, [
        { op: 'write', path: 'new.txt', content: 'ok' },
        { op: 'write', path: 'values.yaml', content: '' },
      ]),
    /op\[1\] write/,
  );
  // explicit opt-out, new files and ordinary rewrites pass
  applyOps(repo, [{ op: 'write', path: 'values.yaml', content: BIG.replace('value', 'other') }]);
  applyOps(repo, [{ op: 'write', path: 'values.yaml', content: 'short: 1\n', allowShrink: true }]);
  assert.equal(read(f), 'short: 1\n');
  applyOps(repo, [{ op: 'write', path: 'fresh/.gitkeep', content: '' }]);
  assert.equal(read(path.join(repo, 'fresh/.gitkeep')), '');
  // a custom policy from the Job env is honoured
  fs.writeFileSync(f, 'x'.repeat(1000));
  assert.throws(
    () =>
      applyOps(repo, [{ op: 'write', path: 'values.yaml', content: 'y' }], {
        shrink: { maxShrinkRatio: 0.5, minBytes: 100 },
      }),
    /shrink/,
  );
});

// ---------------------------------------------------------------- fetch op (plan WR15)
test('applyOps fetch: writes the materialised blob bytes under site/media/**, checks the git blob sha, refuses anything else', async () => {
  const { spawnSync } = await import('node:child_process');
  const { gitBlobSha, MEDIA_PREFIX } = await import('../src/lib.mjs');
  assert.equal(MEDIA_PREFIX, 'site/media/');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-runner-git-'));
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0, 255, 13, 10, 0, 1]),
  ]);
  const blob = gitBlobSha(bytes);
  const hashed = spawnSync('git', ['hash-object', '--stdin'], { cwd: root, input: bytes })
    .stdout.toString()
    .trim();
  assert.equal(blob, hashed, "gitBlobSha is git's own blob id");
  const op = {
    op: 'fetch',
    path: 'site/media/team/photo.png',
    blob,
    size: bytes.length,
    contentType: 'image/png',
    sha256: 'x',
    host: 'drive.example.com',
  };
  assert.deepEqual(applyOps(root, [op], { blobs: new Map([[blob, bytes]]) }), [
    'site/media/team/photo.png',
  ]);
  assert.deepEqual(
    fs.readFileSync(path.join(root, 'site/media/team/photo.png')),
    bytes,
    'binary written byte for byte',
  );
  git('add', '-A');
  const tree = git('ls-files', '-s', 'site/media/team/photo.png').stdout;
  assert.match(
    tree,
    new RegExp(`^100644 ${blob} `),
    'the index (the PR tree) holds the same blob the Control API uploaded',
  );
  assert.throws(
    () =>
      applyOps(root, [{ ...op, path: 'site/pages/x.png' }], { blobs: new Map([[blob, bytes]]) }),
    /site\/media\//,
  );
  assert.throws(
    () =>
      applyOps(root, [{ ...op, path: 'site/media/../pages/x.png' }], {
        blobs: new Map([[blob, bytes]]),
      }),
    /escapes|site\/media\//,
  );
  assert.throws(() => applyOps(root, [op], { blobs: new Map() }), /not materialised/);
  assert.throws(
    () => applyOps(root, [op], { blobs: new Map([[blob, Buffer.from('other')]]) }),
    /blob sha mismatch/,
  );
  assert.throws(
    () => applyOps(root, [{ ...op, blob: 'nothex' }], { blobs: new Map() }),
    /blob must be/,
  );
});

// ---------------------------------------------------------------- direct preview push
test('assertDirectPreviewPush allows pullRequest false only on site-preview/<tenant>', () => {
  assert.doesNotThrow(() => assertDirectPreviewPush('site-preview/tenant-d', false));
  assert.doesNotThrow(() => assertDirectPreviewPush('site-preview/brightwire', false));
  assert.doesNotThrow(() => assertDirectPreviewPush('main', true));
  assert.doesNotThrow(() => assertDirectPreviewPush('main', undefined));
  assert.throws(() => assertDirectPreviewPush('main', false), /site-preview\/<tenant>/);
  assert.throws(
    () => assertDirectPreviewPush('refs/tags/site-v1', false),
    /site-preview\/<tenant>/,
  );
  assert.throws(
    () => assertDirectPreviewPush('refs/heads/site-preview/acme', false),
    /site-preview\/<tenant>/,
  );
  assert.throws(() => assertDirectPreviewPush('runner/abcd1234', false), /site-preview\/<tenant>/);
  assert.throws(() => assertDirectPreviewPush('site-preview/A', false), /site-preview\/<tenant>/);
  assert.throws(() => assertDirectPreviewPush('', false), /site-preview\/<tenant>/);
});

test('previewCheckoutPlan merges base into a shared preview branch and never force-pushes it', () => {
  assert.deepEqual(
    previewCheckoutPlan({ pullRequest: false, remoteExists: false, ownRetry: false }),
    { action: 'create-from-base', forceLease: false, mergeBase: false },
  );
  assert.deepEqual(
    previewCheckoutPlan({ pullRequest: false, remoteExists: true, ownRetry: false }),
    { action: 'checkout-tip', forceLease: false, mergeBase: true },
  );
  assert.deepEqual(
    previewCheckoutPlan({ pullRequest: false, remoteExists: true, ownRetry: true }),
    { action: 'checkout-tip', forceLease: false, mergeBase: true },
  );
  assert.deepEqual(previewCheckoutPlan({ pullRequest: true, remoteExists: true, ownRetry: true }), {
    action: 'rebuild-from-base',
    forceLease: true,
    mergeBase: false,
  });
  assert.deepEqual(
    previewCheckoutPlan({ pullRequest: undefined, remoteExists: true, ownRetry: false }),
    { action: 'checkout-tip', forceLease: false, mergeBase: false },
  );
  assert.deepEqual(
    previewCheckoutPlan({
      pullRequest: true,
      remoteExists: true,
      ownRetry: true,
      existingHead: true,
    }),
    { action: 'checkout-tip', forceLease: false, mergeBase: false },
  );
  assert.deepEqual(
    previewCheckoutPlan({
      pullRequest: true,
      remoteExists: false,
      ownRetry: false,
      existingHead: true,
    }),
    { action: 'missing', forceLease: false, mergeBase: false },
  );
  assert.deepEqual(
    previewCheckoutPlan({
      pullRequest: false,
      remoteExists: true,
      ownRetry: true,
      existingHead: false,
    }),
    { action: 'checkout-tip', forceLease: false, mergeBase: true },
  );
});

test('resumedCheckpoint returns the remote sha when a dispatch continues that branch', () => {
  const checkpoint = { sha: 'abc123def456', pr: null, touched: [] };
  assert.deepEqual(resumedCheckpoint({ continuing: true, remoteSha: 'abc123def456' }), checkpoint);
  assert.deepEqual(
    resumedCheckpoint({ continuing: true, remoteSha: 'abc123def456', pullRequest: true }),
    checkpoint,
  );
});

test('resumedCheckpoint is null unless the dispatch continues a branch with a sha', () => {
  assert.equal(resumedCheckpoint({ continuing: false, remoteSha: 'abc123def456' }), null);
  assert.equal(resumedCheckpoint({ remoteSha: 'abc123def456' }), null);
  assert.equal(resumedCheckpoint({ continuing: true }), null);
  assert.equal(resumedCheckpoint({ continuing: true, remoteSha: '' }), null);
  assert.equal(resumedCheckpoint({ continuing: true, remoteSha: null }), null);
  assert.equal(
    resumedCheckpoint({ continuing: true, remoteSha: 'abc123def456', pullRequest: false }),
    null,
  );
});

function gitAt(cwd, args, { allowFail = false, input } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r;
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitAt(dir, ['init', '-q', '-b', 'main']);
  gitAt(dir, ['config', 'user.email', 'runner-test@example.com']);
  gitAt(dir, ['config', 'user.name', 'runner-test']);
}

test('mergeBaseIntoCheckedOutPreview unshallows and brings main into a stale preview branch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-preview-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  gitAt(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  initRepo(seed);
  fs.mkdirSync(path.join(seed, 'site'));
  fs.writeFileSync(path.join(seed, 'site/page.md'), 'v1\n');
  gitAt(seed, ['add', '-A']);
  gitAt(seed, ['commit', '-q', '-m', 'v1']);
  gitAt(seed, ['remote', 'add', 'origin', origin]);
  gitAt(seed, ['push', '-q', 'origin', 'main']);
  gitAt(seed, ['checkout', '-q', '-b', 'site-preview/acme']);
  fs.writeFileSync(path.join(seed, 'README.md'), 'preview-only\n');
  gitAt(seed, ['add', '-A']);
  gitAt(seed, ['commit', '-q', '-m', 'preview marker']);
  gitAt(seed, ['push', '-q', 'origin', 'site-preview/acme']);
  gitAt(seed, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(seed, 'site/page.md'), 'v2\n');
  gitAt(seed, ['add', '-A']);
  gitAt(seed, ['commit', '-q', '-m', 'v2']);
  gitAt(seed, ['push', '-q', 'origin', 'main']);

  gitAt(root, ['clone', '-q', '--depth', '1', '--branch', 'main', origin, clone]);
  gitAt(clone, ['config', 'user.email', 'runner-test@example.com']);
  gitAt(clone, ['config', 'user.name', 'runner-test']);
  gitAt(clone, ['fetch', '-q', '--depth', '1', 'origin', 'site-preview/acme']);
  gitAt(clone, ['checkout', '-q', '-B', 'site-preview/acme', 'FETCH_HEAD']);
  assert.equal(fs.readFileSync(path.join(clone, 'site/page.md'), 'utf8'), 'v1\n');
  mergeBaseIntoCheckedOutPreview((args, opts) => gitAt(clone, args, opts), {
    baseRef: 'origin/main',
  });
  assert.equal(
    fs.readFileSync(path.join(clone, 'site/page.md'), 'utf8'),
    'v2\n',
    'preview tree includes current main',
  );
  assert.equal(
    fs.readFileSync(path.join(clone, 'README.md'), 'utf8'),
    'preview-only\n',
    'preview-only file survives the merge',
  );
  const merging = gitAt(clone, ['status', '--porcelain']);
  assert.equal(merging.stdout, '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('mergeBaseIntoCheckedOutPreview refuses a conflict and leaves the checkout unmerged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-preview-conflict-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  gitAt(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  initRepo(seed);
  fs.mkdirSync(path.join(seed, 'site'));
  fs.writeFileSync(path.join(seed, 'site/page.md'), 'base\n');
  gitAt(seed, ['add', '-A']);
  gitAt(seed, ['commit', '-q', '-m', 'base']);
  gitAt(seed, ['remote', 'add', 'origin', origin]);
  gitAt(seed, ['push', '-q', 'origin', 'main']);
  gitAt(seed, ['checkout', '-q', '-b', 'site-preview/acme']);
  fs.writeFileSync(path.join(seed, 'site/page.md'), 'preview\n');
  gitAt(seed, ['add', '-A']);
  gitAt(seed, ['commit', '-q', '-m', 'preview edit']);
  gitAt(seed, ['push', '-q', 'origin', 'site-preview/acme']);
  gitAt(seed, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(seed, 'site/page.md'), 'main\n');
  gitAt(seed, ['add', '-A']);
  gitAt(seed, ['commit', '-q', '-m', 'main edit']);
  gitAt(seed, ['push', '-q', 'origin', 'main']);

  gitAt(root, ['clone', '-q', origin, clone]);
  gitAt(clone, ['config', 'user.email', 'runner-test@example.com']);
  gitAt(clone, ['config', 'user.name', 'runner-test']);
  gitAt(clone, ['checkout', '-q', 'site-preview/acme']);
  assert.throws(
    () =>
      mergeBaseIntoCheckedOutPreview((args, opts) => gitAt(clone, args, opts), {
        baseRef: 'origin/main',
      }),
    /refusing to publish a stale site-preview branch/,
  );
  const status = gitAt(clone, ['status', '--porcelain']).stdout;
  assert.equal(status, '', 'conflicted merge is aborted');
  assert.equal(fs.readFileSync(path.join(clone, 'site/page.md'), 'utf8'), 'preview\n');
  fs.rmSync(root, { recursive: true, force: true });
});

test('githubTokenNeedsRefresh is true inside the slack window and when expiry is unusable', () => {
  const now = 1_700_000_000_000;
  const at = (deltaMs) => new Date(now + deltaMs).toISOString();
  assert.equal(githubTokenNeedsRefresh(at(11 * 60_000), now), false);
  assert.equal(githubTokenNeedsRefresh(at(9 * 60_000), now), true);
  assert.equal(githubTokenNeedsRefresh(at(-60_000), now), true);
  assert.equal(githubTokenNeedsRefresh(undefined, now), true);
  assert.equal(githubTokenNeedsRefresh('not-a-date', now), true);
  assert.equal(githubTokenNeedsRefresh(at(11 * 60_000), now, 12 * 60_000), true);
});

test('runner awaits commitAndPush and refreshes before the pull request token', () => {
  const src = fs.readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  let from = 0;
  let awaited = 0;
  for (;;) {
    const at = src.indexOf('commitAndPush(', from);
    if (at < 0) break;
    const prior = src.slice(Math.max(0, at - 20), at);
    if (!prior.endsWith('function ')) {
      assert.ok(prior.endsWith('await '), `commitAndPush at ${at} is not awaited`);
      awaited += 1;
    }
    from = at + 1;
  }
  assert.ok(awaited > 0);
  const open = src.slice(src.indexOf('async function openPullRequest'));
  const beforeToken = open.slice(0, open.indexOf('c.github.token'));
  assert.match(beforeToken, /refreshGithubToken\(c\)/);
  const refreshStart = src.indexOf('async function refreshGithubToken');
  const refreshFn = src.slice(refreshStart, src.indexOf('async function commitAndPush'));
  const callAt = refreshFn.indexOf('httpJson(');
  assert.ok(refreshFn.slice(0, callAt).includes('try {'));
  assert.ok(refreshFn.indexOf('catch', callAt) > callAt);
});

test('runner commit message signs off as the configured author', () => {
  const author = {
    name: 'axle-runner[bot]',
    email: '1000+axle-runner[bot]@users.noreply.github.com',
  };
  const message = runnerCommitMessage('docs: note the runner\n', {
    jobId: '11111111-1111-1111-1111-111111111111',
    author,
  });
  assert.equal(
    message,
    'docs: note the runner\n\nRunner: 11111111-1111-1111-1111-111111111111\nSigned-off-by: axle-runner[bot] <1000+axle-runner[bot]@users.noreply.github.com>\n',
  );
  assert.match(message, /^Runner: 11111111-1111-1111-1111-111111111111$/m);
  assert.throws(() =>
    runnerCommitMessage('x', { jobId: 'job', author: { name: 'a\nb', email: author.email } }),
  );
});
