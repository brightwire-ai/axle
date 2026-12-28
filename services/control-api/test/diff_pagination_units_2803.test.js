// Diff and per-file patch pagination contract: the cursor unit is UTF-8 bytes, a page boundary
// never splits a character, and reaching the last page is separate from full-content completeness.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIFF_CURSOR_UNIT, paginateRedactedDiff, Repos } from '../src/repos.js';

const ORG = 'example-org';
const REPO = `${ORG}/alpha-app`;
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const LIMIT = 1024;

const utf8 = (s) => Buffer.byteLength(s, 'utf8');

/** True when the string has no lone surrogate and no U+FFFD left behind by a split sequence. */
function isIntact(s) {
  return s.isWellFormed() && !s.includes('�');
}

/** Follow `nextOffset` from 0 until `hasNext === false`. */
function readAllByOffset(text, limit = LIMIT, extra = {}) {
  const pages = [];
  let offset = 0;
  for (let i = 0; i < 1000; i++) {
    const p = paginateRedactedDiff(text, { offset, limit, ...extra });
    pages.push(p);
    if (!p.hasNext) return pages;
    offset = p.nextOffset;
  }
  throw new Error('pagination did not terminate');
}

/** Follow `nextPage` from 1 until `hasNext === false`. */
function readAllByPage(text, limit = LIMIT) {
  const pages = [];
  let page = 1;
  for (let i = 0; i < 1000; i++) {
    const p = paginateRedactedDiff(text, { page, limit });
    pages.push(p);
    if (!p.hasNext) return pages;
    page = p.nextPage;
  }
  throw new Error('pagination did not terminate');
}

class FakeAudit {
  constructor() {
    this.events = [];
  }
  async append(e) {
    this.events.push(e);
  }
}

function buildRepos({ diff, files = [], head = { sha: SHA1 } } = {}) {
  const calls = [];
  const github = {
    async pullRequest(repo, number) {
      calls.push(['pullRequest', repo, number]);
      return { number, headSha: head.sha };
    },
    async pullRequestDiffPaginated(repo, number) {
      calls.push(['pullRequestDiffPaginated', repo, number]);
      return typeof diff === 'string'
        ? {
            text: diff,
            totalBytes: diff.length,
            hardTruncated: false,
            assembledFromFiles: false,
            omittedFiles: [],
          }
        : diff;
    },
    async pullRequestFilesPage(repo, number, { perPage, page }) {
      calls.push(['pullRequestFilesPage', repo, number]);
      return { page, perPage, files };
    },
  };
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: { org: ORG, allowlist: ['alpha-app'], hubSlug: 'hub' },
  });
  return { repos, audit, calls, head };
}

test('byte counts are UTF-8 bytes and the cursor unit is declared', () => {
  // 2-byte (é), 3-byte (€, 漢), and 4-byte (😀, surrogate pair in UTF-16) characters.
  const text = `+café €5 漢字 \u{1F600}\n`.repeat(40);
  assert.notEqual(utf8(text), text.length);
  const p = paginateRedactedDiff(text, { limit: 200 * 1024 });
  assert.equal(p.cursorUnit, 'utf8-bytes');
  assert.equal(DIFF_CURSOR_UNIT, 'utf8-bytes');
  assert.equal(p.totalBytes, utf8(text));
  assert.equal(p.returnedBytes, utf8(p.diff));
  assert.equal(p.diff, text);
  assert.equal(p.offset, 0);
  assert.equal(p.hasNext, false);
  assert.equal(p.nextOffset, null);
  assert.equal(p.paginationComplete, true);
  assert.equal(p.complete, true);
});

test('ASCII-only text keeps the earlier offsets, counts, and page numbers', () => {
  const text = 'x'.repeat(2500);
  const pages = readAllByOffset(text);
  assert.deepEqual(
    pages.map((p) => [p.offset, p.returnedBytes, p.page, p.nextOffset, p.nextPage, p.hasNext]),
    [
      [0, 1024, 1, 1024, 2, true],
      [1024, 1024, 2, 2048, 3, true],
      [2048, 452, 3, null, null, false],
    ],
  );
  assert.equal(pages[0].totalBytes, 2500);
  assert.equal(pages[0].totalPages, 3);
  assert.deepEqual(
    pages.map((p) => [p.truncated, p.paginationComplete, p.complete]),
    [
      [true, false, false],
      [true, false, false],
      [false, true, true],
    ],
  );
});

test('multibyte text concatenates to the exact full text by nextOffset and by nextPage', () => {
  for (const ch of ['é', '€', '\u{1F600}', 'aé€\u{1F600}']) {
    // A one-byte lead shifts the grid so a character straddles every page boundary.
    for (const lead of ['', 'x', 'xx', 'xxx']) {
      const text = lead + ch.repeat(1500);
      const byOffset = readAllByOffset(text);
      const byPage = readAllByPage(text);
      for (const pages of [byOffset, byPage]) {
        assert.ok(pages.length > 1);
        assert.equal(pages.map((p) => p.diff).join(''), text);
        let expectedOffset = 0;
        for (const p of pages) {
          assert.ok(isIntact(p.diff), 'no lone surrogate or replacement character');
          assert.equal(p.offset, expectedOffset);
          assert.equal(p.returnedBytes, utf8(p.diff));
          assert.equal(p.totalBytes, utf8(text));
          expectedOffset += p.returnedBytes;
          assert.equal(p.nextOffset, p.hasNext ? expectedOffset : null);
        }
        assert.equal(expectedOffset, utf8(text));
        assert.equal(pages.at(-1).complete, true);
      }
      // totalPages counts the page-mode grid, so it bounds page reads only. An offset walk can
      // take more reads when a boundary moves back (see the boundary-straddle test below).
      assert.equal(byPage.length <= byPage[0].totalPages, true);
    }
  }
});

test('a non-BMP character straddling a page boundary moves whole to the next page', () => {
  // Bytes 1022..1025 hold the emoji, so byte 1024 falls inside it.
  const text = `${'a'.repeat(1022)}\u{1F600}${'b'.repeat(100)}`;
  const p1 = paginateRedactedDiff(text, { offset: 0, limit: LIMIT });
  assert.equal(p1.diff, 'a'.repeat(1022));
  assert.equal(p1.returnedBytes, 1022);
  assert.equal(p1.nextOffset, 1022);
  assert.equal(p1.hasNext, true);
  const p2 = paginateRedactedDiff(text, { offset: p1.nextOffset, limit: LIMIT });
  assert.equal(p2.diff, `\u{1F600}${'b'.repeat(100)}`);
  assert.equal(p2.hasNext, false);
  assert.equal(p1.diff + p2.diff, text);

  // The same boundary read by page number.
  const g1 = paginateRedactedDiff(text, { page: 1, limit: LIMIT });
  const g2 = paginateRedactedDiff(text, { page: 2, limit: LIMIT });
  assert.equal(g1.diff + g2.diff, text);
  assert.equal(g2.page, 2);
  assert.equal(g2.offset, 1022);
  assert.ok(isIntact(g1.diff) && isIntact(g2.diff));
});

test('an arbitrary offset inside a character snaps back to the start of that character', () => {
  const text = `${'a'.repeat(10)}\u{1F600}€é${'b'.repeat(10)}`;
  for (const offset of [11, 12, 13]) {
    const p = paginateRedactedDiff(text, { offset, limit: LIMIT });
    assert.equal(p.offset, 10, `offset ${offset} lands inside the 4-byte character`);
    assert.equal(p.diff, text.slice(10));
    assert.equal(p.offset + p.returnedBytes, p.totalBytes);
    assert.ok(isIntact(p.diff));
  }
  for (const offset of [15, 16]) {
    const p = paginateRedactedDiff(text, { offset, limit: LIMIT });
    assert.equal(p.offset, 14, `offset ${offset} lands inside the 3-byte character`);
    assert.ok(p.diff.startsWith('€'));
  }
  const inTwoByte = paginateRedactedDiff(text, { offset: 18, limit: LIMIT });
  assert.equal(inTwoByte.offset, 17);
  assert.ok(inTwoByte.diff.startsWith('é'));
  // An offset on a boundary is used as given.
  assert.equal(paginateRedactedDiff(text, { offset: 14, limit: LIMIT }).offset, 14);
});

test('an offset or page beyond the end returns an empty last page', () => {
  const text = `\u{1F600}`.repeat(10);
  const total = utf8(text);
  for (const offset of [total, total + 1, total + 10_000]) {
    const p = paginateRedactedDiff(text, { offset, limit: LIMIT });
    assert.equal(p.diff, '');
    assert.equal(p.returnedBytes, 0);
    assert.equal(p.offset, total);
    assert.equal(p.totalBytes, total);
    assert.equal(p.hasNext, false);
    assert.equal(p.nextOffset, null);
    assert.equal(p.nextPage, null);
  }
  const beyond = paginateRedactedDiff(text, { page: 9, limit: LIMIT });
  assert.equal(beyond.diff, '');
  assert.equal(beyond.page, 9);
  assert.equal(beyond.hasNext, false);
  const empty = paginateRedactedDiff('', { limit: LIMIT });
  assert.deepEqual(
    [empty.diff, empty.totalBytes, empty.totalPages, empty.hasNext, empty.complete],
    ['', 0, 1, false, true],
  );
  assert.throws(() => paginateRedactedDiff(text, { offset: -1 }), /offset must be/);
  assert.throws(() => paginateRedactedDiff(text, { offset: 1.5 }), /offset must be/);
});

test('omitted files make the diff partial even on the last page with no hard size cap', () => {
  const text = 'diff --git a/src/app.py b/src/app.py\n--- a/src/app.py\n+++ b/src/app.py\n+new\n';
  const p = paginateRedactedDiff(text, {
    limit: LIMIT,
    hardTruncated: false,
    assembledFromFiles: true,
    omittedFiles: ['assets/logo.png'],
  });
  assert.equal(p.hasNext, false);
  assert.equal(p.paginationComplete, true);
  assert.equal(p.truncated, false);
  assert.equal(p.hardTruncated, undefined);
  assert.equal(p.complete, false);
  assert.deepEqual(p.omittedFiles, ['assets/logo.png']);
  assert.equal(p.diff, text);

  // Assembled from files with nothing omitted is still complete.
  const whole = paginateRedactedDiff(text, { assembledFromFiles: true, omittedFiles: [] });
  assert.equal(whole.complete, true);
  assert.deepEqual(whole.omittedFiles, []);

  // A hard size cap stays partial and is reported apart from page state.
  const capped = paginateRedactedDiff(text, { hardTruncated: true });
  assert.deepEqual(
    [capped.hasNext, capped.paginationComplete, capped.truncated, capped.complete],
    [false, true, true, false],
  );

  // Every page of a multi-page read with an omission reports complete false.
  const long = `${'漢'.repeat(1000)}\n`;
  const pages = readAllByOffset(long, LIMIT, {
    assembledFromFiles: true,
    omittedFiles: ['assets/logo.png'],
  });
  assert.ok(pages.length > 1);
  assert.equal(pages.map((x) => x.diff).join(''), long);
  assert.equal(
    pages.every((x) => x.complete === false),
    true,
  );
  assert.equal(pages.at(-1).paginationComplete, true);
});

test('Repos.pullDiff pages a multibyte diff cleanly and reports a binary-only omission as partial', async () => {
  const text = `${'a'.repeat(1022)}\u{1F600}${'€'.repeat(700)}\n`;
  const { repos, audit } = buildRepos({ diff: text });
  let out = await repos.pullDiff({ repo: REPO, number: 7, offset: 0, limit: LIMIT, actor: 'a' });
  const parts = [out.diff];
  assert.equal(out.cursorUnit, 'utf8-bytes');
  assert.equal(out.totalBytes, utf8(text));
  while (out.hasNext) {
    out = await repos.pullDiff({
      repo: REPO,
      number: 7,
      offset: out.nextOffset,
      limit: LIMIT,
      headSha: SHA1,
      actor: 'a',
    });
    assert.ok(isIntact(out.diff));
    assert.equal(out.returnedBytes, utf8(out.diff));
    parts.push(out.diff);
  }
  assert.equal(parts.join(''), text);
  assert.equal(out.complete, true);
  assert.equal(audit.events.at(-1).data.totalBytes, utf8(text));

  const omitted = buildRepos({
    diff: {
      text: 'diff --git a/src/app.py b/src/app.py\n+new\n',
      totalBytes: 42,
      hardTruncated: false,
      assembledFromFiles: true,
      omittedFiles: ['assets/logo.png'],
    },
  });
  const part = await omitted.repos.pullDiff({ repo: REPO, number: 7, actor: 'a' });
  assert.equal(part.hasNext, false);
  assert.equal(part.paginationComplete, true);
  assert.equal(part.complete, false);
  assert.deepEqual(part.omittedFiles, ['assets/logo.png']);
});

test('Repos.pullDiff without pagination arguments appends the notice after whole characters', async () => {
  const text = `${'a'.repeat(200 * 1024 - 2)}\u{1F600}tail\n`;
  const { repos } = buildRepos({ diff: text });
  const out = await repos.pullDiff({ repo: REPO, number: 7, actor: 'a' });
  assert.equal(out.hasNext, true);
  assert.equal(out.nextOffset, 200 * 1024 - 2);
  assert.ok(isIntact(out.diff));
  assert.match(out.diff, /diff truncated at 204800 bytes; fetch nextOffset=204798 or page=2/);
  const rest = await repos.pullDiff({ repo: REPO, number: 7, offset: out.nextOffset, actor: 'a' });
  assert.equal(rest.diff, '\u{1F600}tail\n');
  const byPage = await repos.pullDiff({ repo: REPO, number: 7, page: out.nextPage, actor: 'a' });
  assert.equal(byPage.diff, rest.diff);
});

test('Repos.pullFiles pages each patch by UTF-8 bytes without splitting a character', async () => {
  const straddle = `${'a'.repeat(1022)}\u{1F600}${'é'.repeat(900)}`;
  const short = '@@ -1 +1 @@\n-café\n+漢字';
  const files = [
    { filename: 'src/a.py', status: 'modified', patch: straddle },
    { filename: 'src/b.py', status: 'modified', patch: short },
  ];
  const { repos } = buildRepos({ files });
  const got = { 'src/a.py': '', 'src/b.py': '' };
  let patchOffset = 0;
  let rounds = 0;
  let last;
  for (;;) {
    last = await repos.pullFiles({
      repo: REPO,
      number: 7,
      patchOffset,
      patchLimit: LIMIT,
      headSha: SHA1,
      actor: 'a',
    });
    rounds++;
    assert.equal(last.patchCursorUnit, 'utf8-bytes');
    const a = last.files[0];
    for (const f of last.files) {
      assert.ok(isIntact(f.patch));
      assert.equal(f.patchReturnedBytes, utf8(f.patch));
      got[f.filename] += f.patch;
    }
    assert.equal(a.patchTotalBytes, utf8(straddle));
    assert.equal(last.files[1].patchTotalBytes, utf8(short));
    if (rounds === 1) {
      assert.equal(a.patch, 'a'.repeat(1022));
      assert.equal(a.patchOffset, 0);
      assert.equal(a.patchNextOffset, 1022);
      assert.equal(a.patchTruncated, true);
      assert.equal(last.files[1].patchTruncated, false);
      assert.equal(last.files[1].patchNextOffset, null);
      assert.equal(last.paginationComplete, false);
      assert.equal(last.complete, false);
    }
    if (!a.patchTruncated) break;
    assert.equal(a.patchNextOffset, a.patchOffset + a.patchReturnedBytes);
    patchOffset = a.patchNextOffset;
    assert.ok(rounds < 50);
  }
  assert.ok(rounds > 1);
  assert.equal(got['src/a.py'], straddle);
  assert.equal(got['src/b.py'], short);
  assert.equal(last.paginationComplete, true);
  assert.equal(last.complete, true);
  assert.deepEqual(last.omittedFiles, []);

  // An offset inside the surrogate pair snaps back; one beyond the end is an empty last slice.
  const mid = await repos.pullFiles({ repo: REPO, number: 7, patchOffset: 1024, actor: 'a' });
  assert.equal(mid.files[0].patchOffset, 1022);
  assert.ok(mid.files[0].patch.startsWith('\u{1F600}'));
  const past = await repos.pullFiles({
    repo: REPO,
    number: 7,
    patchOffset: 10_000_000,
    actor: 'a',
  });
  assert.deepEqual(
    past.files.map((f) => [f.patch, f.patchOffset, f.patchReturnedBytes, f.patchTruncated]),
    [
      ['', utf8(straddle), 0, false],
      ['', utf8(short), 0, false],
    ],
  );
});

test('Repos.pullFiles reports a file with no patch as omitted and the result as partial', async () => {
  const files = [
    { filename: 'src/a.py', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' },
    { filename: 'assets/logo.png', status: 'added', patch: null },
  ];
  const { repos } = buildRepos({ files });
  const out = await repos.pullFiles({ repo: REPO, number: 7, actor: 'a' });
  assert.equal(out.hasNext, false);
  assert.equal(out.paginationComplete, true);
  assert.equal(out.complete, false);
  assert.deepEqual(out.omittedFiles, ['assets/logo.png']);
  assert.equal(out.files[0].patchTruncated, false);
  assert.equal(out.files[1].patch, null);
  assert.equal(out.files[1].patchTotalBytes, undefined);
});

test('a moved head refuses the next diff or files page with 409 before any content is read', async () => {
  const text = '\u{1F600}'.repeat(600);
  const files = [{ filename: 'src/a.py', status: 'modified', patch: text }];
  const { repos, calls, head } = buildRepos({ diff: text, files });
  const d1 = await repos.pullDiff({
    repo: REPO,
    number: 7,
    offset: 0,
    limit: LIMIT,
    headSha: SHA1,
    actor: 'a',
  });
  const f1 = await repos.pullFiles({
    repo: REPO,
    number: 7,
    patchOffset: 0,
    patchLimit: LIMIT,
    headSha: SHA1,
    actor: 'a',
  });
  assert.equal(d1.hasNext, true);
  assert.equal(d1.headSha, SHA1);
  assert.equal(f1.files[0].patchTruncated, true);

  head.sha = SHA2;
  calls.length = 0;
  const stale = (err) => {
    assert.equal(err.status, 409);
    assert.match(err.message, /head_sha moved/);
    return true;
  };
  await assert.rejects(
    () =>
      repos.pullDiff({
        repo: REPO,
        number: 7,
        offset: d1.nextOffset,
        limit: LIMIT,
        headSha: SHA1,
        actor: 'a',
      }),
    stale,
  );
  await assert.rejects(
    () =>
      repos.pullFiles({
        repo: REPO,
        number: 7,
        patchOffset: f1.files[0].patchNextOffset,
        patchLimit: LIMIT,
        headSha: SHA1,
        actor: 'a',
      }),
    stale,
  );
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['pullRequest', 'pullRequest'],
    'no diff or files content is fetched for a stale head',
  );
});

test('a 2048-byte straddle read by offset takes three slices and never offers a lossy nextPage', () => {
  // 2048 bytes, limit 1024, a two-page grid. The 4-byte character at bytes 1022..1025 straddles
  // byte 1024, so grid page 1 is bytes 0..1021 and grid page 2 is bytes 1022..2047.
  const text = `${'a'.repeat(1022)}\u{1F600}${'a'.repeat(1022)}`;
  assert.equal(utf8(text), 2048);
  const pages = readAllByOffset(text);
  assert.equal(pages.map((p) => p.diff).join(''), text);
  assert.deepEqual(
    pages.map((p) => [p.offset, p.returnedBytes, p.nextOffset, p.page, p.nextPage, p.totalPages]),
    [
      // Ends where grid page 2 starts, so page 2 is a lossless next read.
      [0, 1022, 1022, 1, 2, 2],
      // Starts in grid page 2 and ends 2 bytes short of the text: only nextOffset continues it.
      [1022, 1024, 2046, 2, null, 2],
      [2046, 2, null, 2, null, 2],
    ],
  );
  // Three offset slices for a two-page grid: totalPages bounds page reads only.
  assert.equal(pages.length > pages[0].totalPages, true);
  for (const p of pages) {
    assert.ok(isIntact(p.diff));
    assert.equal(p.hasNext, p.nextOffset !== null);
    assert.equal(p.paginationComplete, !p.hasNext);
    if (!p.hasNext) assert.equal(p.nextPage, null);
    // A nextPage offered by an offset read continues with no gap and no overlap.
    if (p.nextPage !== null) {
      const viaPage = paginateRedactedDiff(text, { page: p.nextPage, limit: LIMIT });
      assert.equal(viaPage.offset, p.nextOffset);
    }
  }
  // Page reads stay on the grid, never repeat a page number, and are bounded by totalPages.
  const byPage = readAllByPage(text);
  assert.equal(byPage.map((p) => p.diff).join(''), text);
  assert.deepEqual(
    byPage.map((p) => [p.offset, p.returnedBytes, p.page, p.nextPage]),
    [
      [0, 1022, 1, 2],
      [1022, 1026, 2, null],
    ],
  );
  assert.equal(byPage.length <= byPage[0].totalPages, true);
});

test('an offset read off the page grid reports the page it starts in and no nextPage', () => {
  const text = 'x'.repeat(2500);
  const off = paginateRedactedDiff(text, { offset: 100, limit: LIMIT });
  assert.deepEqual(
    [off.offset, off.returnedBytes, off.page, off.hasNext, off.nextOffset, off.nextPage],
    [100, 1024, 1, true, 1124, null],
  );
  // Every offset walk, aligned or not, offers nextPage only where the page read continues exactly.
  for (const ch of ['x', 'é', '€', '\u{1F600}']) {
    for (const lead of ['', 'x', 'xx', 'xxx']) {
      const t = lead + ch.repeat(1500);
      const seen = [];
      for (const p of readAllByOffset(t)) {
        seen.push(p.page);
        assert.equal(p.page >= 1, true);
        if (!p.hasNext) assert.equal(p.nextPage, null);
        if (p.nextPage !== null) {
          assert.equal(
            paginateRedactedDiff(t, { page: p.nextPage, limit: LIMIT }).offset,
            p.nextOffset,
          );
        }
        const own = paginateRedactedDiff(t, { page: p.page, limit: LIMIT });
        assert.equal(own.offset <= p.offset, true, 'the slice starts inside its reported page');
        assert.equal(p.offset < own.offset + own.returnedBytes || own.returnedBytes === 0, true);
      }
      assert.deepEqual(
        seen,
        [...seen].sort((a, b) => a - b),
        'page never goes down',
      );
    }
  }
});

test('diff pagination clamps a small limit and rejects a bad limit, offset, or page', () => {
  const text = '\u{1F600}'.repeat(600);
  // limit 1 is raised to the 1024-byte minimum, so a walk over 4-byte characters moves forward.
  const small = readAllByOffset(text, 1);
  assert.equal(small[0].limit, 1024);
  assert.equal(small[0].returnedBytes, 1024);
  assert.equal(small.length, 3);
  assert.equal(small.map((p) => p.diff).join(''), text);
  assert.equal(
    readAllByPage(text, 1)
      .map((p) => p.diff)
      .join(''),
    text,
  );
  for (const limit of [0, -1, 1.5, Number.NaN, 'abc']) {
    assert.throws(() => paginateRedactedDiff(text, { limit }), /limit must be/);
  }
  for (const offset of [Number.NaN, 'abc', -1, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => paginateRedactedDiff(text, { offset }), /offset must be/);
  }
  for (const page of [0, 1.5, -1, Number.NaN, 'abc']) {
    assert.throws(() => paginateRedactedDiff(text, { page }), /page must be/);
  }
  for (const fn of [
    () => paginateRedactedDiff(text, { offset: Number.NaN }),
    () => paginateRedactedDiff(text, { page: 0 }),
    () => paginateRedactedDiff(text, { limit: 0 }),
  ]) {
    assert.throws(fn, (err) => err.status === 400);
  }
});

test('Repos.pullFiles completeness fields describe the returned file page only', async () => {
  const patch = (word) => `@@ -1 +1 @@\n-old\n+${word}`;
  const pagesByNumber = {
    1: [
      { filename: 'assets/logo.png', status: 'added', patch: null },
      { filename: 'src/a.py', status: 'modified', patch: patch('new') },
    ],
    2: [
      { filename: 'src/b.py', status: 'modified', patch: patch('newer') },
      { filename: 'src/c.py', status: 'modified', patch: patch('newest') },
    ],
    3: [{ filename: 'src/d.py', status: 'modified', patch: patch('latest') }],
  };
  const github = {
    async pullRequest(_repo, number) {
      return { number, headSha: SHA1 };
    },
    async pullRequestFilesPage(_repo, _number, { perPage, page }) {
      return { page, perPage, files: pagesByNumber[page] ?? [] };
    },
  };
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: { org: ORG, allowlist: ['alpha-app'], hubSlug: 'hub' },
  });
  const read = (page) =>
    repos.pullFiles({ repo: REPO, number: 7, page, perPage: 2, headSha: SHA1, actor: 'a' });

  // A full page (files.length === perPage) has a next page, so it is never complete.
  const first = await read(1);
  assert.equal(first.files.length, first.perPage);
  assert.equal(first.hasNext, true);
  assert.equal(first.paginationComplete, false);
  assert.equal(first.complete, false);
  assert.deepEqual(first.omittedFiles, ['assets/logo.png']);

  // Also when every patch on the full page is whole and nothing on it is omitted.
  const second = await read(2);
  assert.equal(second.files.length, second.perPage);
  assert.equal(
    second.files.every((f) => f.patchTruncated === false),
    true,
  );
  assert.equal(second.hasNext, true);
  assert.equal(second.paginationComplete, false);
  assert.equal(second.complete, false);
  assert.deepEqual(second.omittedFiles, []);

  // The last page reports its own state only: complete is true here although page 1 omitted a
  // binary file. A multi-page caller collects omittedFiles from every page.
  const third = await read(3);
  assert.equal(third.hasNext, false);
  assert.equal(third.paginationComplete, true);
  assert.equal(third.complete, true);
  assert.deepEqual(third.omittedFiles, []);
  const allOmitted = [first, second, third].flatMap((p) => p.omittedFiles);
  assert.deepEqual(allOmitted, ['assets/logo.png']);
});
