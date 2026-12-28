// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Checks a built docs site for F7: the changed date is on the page, a page
// older than the stale window carries the warning, and a page with no date
// does not. Dates come from the expected JSON written when the fixtures were
// generated — this file has no calendar dates.
const fs = require('node:fs');
const path = require('node:path');

const buildDir = process.argv[2];
const expectedPath = process.argv[3];
if (!buildDir || !expectedPath) {
  console.error('usage: node assert-freshness-html.js <buildDir> <expected.json>');
  process.exit(2);
}

const expected = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
const read = (rel) => fs.readFileSync(path.join(buildDir, rel), 'utf8');

const index = read('index.html');
const fresh = read('wiki/fresh.html');
const old = read('wiki/old.html');

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (index.includes('theme-doc-freshness'))
  fail('index page rendered a freshness badge without changed');
if (!fresh.includes(`Changed ${expected.fresh}`)) fail('fresh page is missing its changed badge');
if (!fresh.includes(`data-freshness-changed="${expected.fresh}"`))
  fail('fresh page badge date attribute mismatch');
if (fresh.includes('data-freshness="stale"')) fail('fresh page rendered a stale warning');
if (!old.includes(`Changed ${expected.old}`)) fail('stale page is missing its changed badge');
if (!old.includes('data-freshness="stale"')) fail('stale page is missing the stale warning');
if (!old.includes('Stale:')) fail('stale page warning has no visible text');

console.log('freshness html ok');
