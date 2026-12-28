const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  freshness,
  sourceDate,
  parseChanged,
  STALE_AFTER_DAYS,
  MS_PER_DAY,
} = require('../site/src/theme/freshness.js');

const themeDir = path.join(__dirname, '../site/src/theme');

function daysBefore(nowMs, days) {
  return new Date(nowMs - days * MS_PER_DAY).toISOString();
}

function dateOnlyBefore(nowMs, days) {
  return daysBefore(nowMs, days).slice(0, 10);
}

test('sourceDate prefers changed and falls back to updated', () => {
  const changed = daysBefore(Date.now(), 1);
  const updated = daysBefore(Date.now(), 2);
  assert.strictEqual(sourceDate({ changed, updated }), changed);
  assert.strictEqual(sourceDate({ updated }), updated);
  assert.strictEqual(sourceDate({}), undefined);
  assert.strictEqual(sourceDate({ changed: '' }), undefined);
  assert.strictEqual(sourceDate({ changed: '   ' }), undefined);
  assert.strictEqual(sourceDate(null), undefined);
});

test('parseChanged accepts calendar dates and ISO timestamps only', () => {
  const now = Date.now();
  const dateOnly = dateOnlyBefore(now, 1);
  assert.strictEqual(parseChanged(dateOnly), Date.parse(`${dateOnly}T00:00:00.000Z`));
  const iso = daysBefore(now, 1);
  assert.strictEqual(parseChanged(iso), Date.parse(iso));
  assert.strictEqual(parseChanged(new Date(iso)), Date.parse(iso));
  assert.strictEqual(parseChanged('not-a-date'), null);
  assert.strictEqual(parseChanged(''), null);
  assert.strictEqual(parseChanged(null), null);
  assert.strictEqual(parseChanged(20260901), null);
  assert.strictEqual(parseChanged(`${dateOnly.slice(0, 7)}`), null);
  const year = new Date(now).getUTCFullYear();
  assert.strictEqual(parseChanged(`${year}-13-40`), null);
});

test('freshness badge is the changed calendar date', () => {
  const now = Date.now();
  const changed = dateOnlyBefore(now, 1);
  const state = freshness(changed, new Date(now).toISOString());
  assert.ok(state);
  assert.strictEqual(state.label, changed);
  assert.strictEqual(state.stale, false);
  assert.strictEqual(state.staleAfterDays, STALE_AFTER_DAYS);
});

test('a page is stale only when changed is more than 30 days before the reference', () => {
  const now = Date.now();
  const reference = new Date(now).toISOString();
  assert.strictEqual(freshness(daysBefore(now, STALE_AFTER_DAYS), reference).stale, false);
  assert.strictEqual(freshness(daysBefore(now, STALE_AFTER_DAYS + 1), reference).stale, true);
  assert.strictEqual(freshness(dateOnlyBefore(now, STALE_AFTER_DAYS + 1), reference).stale, true);
  assert.strictEqual(freshness(daysBefore(now, 0), reference).stale, false);
  assert.strictEqual(freshness(null, reference), null);
  assert.strictEqual(freshness(daysBefore(now, 1), 'not-a-clock'), null);
});

test('freshness fixtures do not replace an existing homepage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-freshness-'));
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs);
  const marker = '---\nid: index\ntitle: Kept\nslug: /\n---\n\nKept homepage.\n';
  fs.writeFileSync(path.join(docs, 'index.md'), marker);
  const expected = path.join(root, 'expected.json');
  const r = spawnSync(
    process.execPath,
    [path.join(__dirname, 'write-freshness-fixtures.js'), docs, expected],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(docs, 'index.md'), 'utf8'), marker);
  assert.equal(fs.existsSync(path.join(docs, 'wiki/fresh.md')), true);
  assert.equal(fs.existsSync(path.join(docs, 'wiki/old.md')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('theme sources do not hardcode a calendar date', () => {
  const files = ['freshness.js', 'DocItem/Freshness/index.js', 'DocItem/Content/index.js'];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(themeDir, rel), 'utf8');
    assert.doesNotMatch(src, /\d{4}-\d{2}-\d{2}/, rel);
  }
  const config = fs.readFileSync(path.join(themeDir, '../../docusaurus.config.js'), 'utf8');
  assert.doesNotMatch(config, /\d{4}-\d{2}-\d{2}/);
});
