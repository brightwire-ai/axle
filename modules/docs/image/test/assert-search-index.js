#!/usr/bin/env node
// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';

// Proves F6 from a static Docusaurus build directory. The search index is a
// JSON file in that directory (same origin as index.html). Lunr, loaded from
// the vendored plugin, returns the wiki page for a phrase that appears only
// in that page's body. This script does not open a network connection.
const fs = require('node:fs');
const path = require('node:path');

const PHRASE = 'vellum quornhatch';
const ROUTE = '/wiki/pricing';
// Hosts that would make search a network call. The autocomplete UI library
// references the first two only from its optional insights plugin, which the
// site config aliases out.
const BANNED = [
  'algolia.net',
  'algolianet.com',
  'docsearch.algolia.com',
  'cdn.jsdelivr.net',
  'alg.li',
];

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

function fail(msg) {
  console.error(`assert-search-index: ${msg}`);
  process.exit(1);
}

function main() {
  const outDir = process.argv[2];
  const siteDir = process.argv[3];
  if (!outDir || !siteDir) fail('usage: assert-search-index.js <build-dir> <site-dir>');
  if (!fs.existsSync(path.join(outDir, 'index.html'))) fail('build has no index.html');

  const files = walk(outDir);
  // The browser fetches `${baseUrl}search-index-${tag}.json`, so the file has
  // to sit at the site root, next to index.html.
  const indexes = files.filter((f) => /^search-index-.+\.json$/.test(f));
  if (indexes.length === 0) fail('no search-index-*.json static file at the build root');

  const lunrPath = path.join(siteDir, 'node_modules/@cmfcmf/docusaurus-search-local/lib/lunr.js');
  if (!fs.existsSync(lunrPath)) fail(`vendored lunr missing at ${lunrPath}`);
  const lunr = require(lunrPath);

  const terms = PHRASE.split(/\s+/);
  let matched = null;
  for (const rel of indexes) {
    const data = JSON.parse(fs.readFileSync(path.join(outDir, rel), 'utf8'));
    if (!data.index || !Array.isArray(data.documents)) fail(`${rel} is not a lunr index document`);
    const index = lunr.Index.load(data.index);
    // Same shape as the search bar: the phrase is tokenized and each term is
    // queried against the page body. Lunr's quoted-phrase operator needs term
    // positions this index does not store.
    const hits = index.query((query) => {
      query.term(terms, { fields: ['content'], boost: 1 });
    });
    for (const hit of hits) {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      const meta = (hit.matchData && hit.matchData.metadata) || {};
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (!terms.every((term) => meta[term] && meta[term].content)) continue;
      const doc = data.documents.find((d) => String(d.id) === String(hit.ref));
      const route = (doc && (doc.sectionRoute || doc.pageRoute)) || '';
      const pathOnly = route.split('#')[0];
      if (pathOnly === ROUTE) {
        matched = { file: rel, route };
        break;
      }
    }
    if (matched) break;
  }
  if (!matched) {
    fail(
      `phrase "${PHRASE}" did not resolve to ${ROUTE} from page body content in ${indexes.join(', ')}`,
    );
  }

  const bundled = files.filter((f) => /\.(js|css|html)$/.test(f));
  for (const rel of bundled) {
    const text = fs.readFileSync(path.join(outDir, rel), 'utf8');
    for (const host of BANNED) {
      if (text.includes(host)) fail(`${rel} references remote search host ${host}`);
    }
    if (/url\(\s*['"]?https?:/i.test(text)) fail(`${rel} loads a remote stylesheet or font`);
  }

  const js = bundled
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(outDir, f), 'utf8'))
    .join('\n');
  if (!js.includes('search-index-'))
    fail('built JavaScript does not fetch a same-origin search-index- file');

  console.log(`assert-search-index: ${matched.file} phrase "${PHRASE}" -> ${matched.route}`);
}

main();
