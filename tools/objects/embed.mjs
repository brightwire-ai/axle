#!/usr/bin/env node
// Embeds tools/objects/node/{url,objects}.js into single-file programs that ship alone (a ConfigMap script, an
// image that copies one build.js): dataset-producer producer.mjs (both copies), site-builder build.js, docs
// builder build.js. Each target holds the block between
//   // BEGIN EMBEDDED tools/objects/node/<file> ... // END EMBEDDED tools/objects/node/<file>
// with the canonical body minus its own imports (the host file imports createHash, and url.js comes first). A BEGIN
// line ending in "(cjs)" embeds into a CommonJS file: `export ` is dropped from declarations as well.
//
//   node tools/objects/embed.mjs <file>...          rewrite the blocks
//   node tools/objects/embed.mjs --check <file>...  exit 1 when a block differs from the canonical source
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DROP = [
  /^import \{ createHash \} from 'node:crypto';\n/m,
  /^import \{ parseObjectUrl \} from '\.\/url\.js';\n/m,
];

export function embeddable(file) {
  let body = readFileSync(join(HERE, 'node', file), 'utf8');
  for (const re of DROP) body = body.replace(re, '');
  // Removing the import lines leaves the blank line above them and the blank line
  // below them. One blank line is what the host file's formatter keeps.
  body = body.replace(/\n\n\n(?=(?:export )?const )/, '\n\n');
  return body;
}

export function blockRe(file) {
  const tag = `tools/objects/node/${file}`.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`(// BEGIN EMBEDDED ${tag}[^\\n]*\\n)([\\s\\S]*?)(// END EMBEDDED ${tag}\\n)`);
}

const args = process.argv.slice(2);
const check = args[0] === '--check';
const files = check ? args.slice(1) : args;
let bad = 0;
for (const target of files) {
  let text = readFileSync(target, 'utf8');
  for (const file of ['url.js', 'objects.js']) {
    const re = blockRe(file);
    const m = re.exec(text);
    if (!m) {
      console.error(`${target}: no embedded block for tools/objects/node/${file}`);
      bad++;
      continue;
    }
    const want = m[1].includes('(cjs)')
      ? embeddable(file).replace(/^export /gm, '')
      : embeddable(file);
    if (check) {
      if (m[2] !== want) {
        console.error(
          `${target}: embedded tools/objects/node/${file} differs from the canonical source`,
        );
        bad++;
      }
    } else {
      text = text.replace(re, (_, a, _b, c) => `${a}${want}${c}`);
    }
  }
  if (!check) writeFileSync(target, text);
}
if (bad) process.exit(1);
if (check) console.log(`embedded blocks match in ${files.length} file(s)`);
