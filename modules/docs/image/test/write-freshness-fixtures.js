// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Writes a tiny docs tree whose `changed` dates are relative to now.
// No calendar date is stored in this file.
const fs = require('node:fs');
const path = require('node:path');
const { MS_PER_DAY, STALE_AFTER_DAYS } = require('../site/src/theme/freshness.js');

const docsDir = process.argv[2];
const expectedPath = process.argv[3];
if (!docsDir || !expectedPath) {
  console.error('usage: node write-freshness-fixtures.js <docsDir> <expected.json>');
  process.exit(2);
}

const now = Date.now();
const day = (n) => new Date(now - n * MS_PER_DAY).toISOString().slice(0, 10);
const fresh = day(1);
const old = day(STALE_AFTER_DAYS + 5);

fs.mkdirSync(path.join(docsDir, 'wiki'), { recursive: true });
// Leave an existing homepage in place. The image test copies the search
// fixture's index.md first; replacing it would drop that page's content.
const indexPath = path.join(docsDir, 'index.md');
if (!fs.existsSync(indexPath)) {
  fs.writeFileSync(indexPath, '---\nid: index\ntitle: Smoke\nslug: /\n---\n\nSmoke page.\n');
}
fs.writeFileSync(
  path.join(docsDir, 'wiki/fresh.md'),
  `---\ntitle: Fresh\nchanged: ${fresh}\n---\n\nFresh.\n`,
);
fs.writeFileSync(
  path.join(docsDir, 'wiki/old.md'),
  `---\ntitle: Old\nchanged: ${old}\n---\n\nOld.\n`,
);
fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
fs.writeFileSync(expectedPath, JSON.stringify({ fresh, old }));
console.log(`freshness fixtures: fresh ${fresh}, old ${old}`);
