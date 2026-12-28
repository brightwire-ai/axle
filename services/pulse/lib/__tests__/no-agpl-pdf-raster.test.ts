import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKIP_DIRS = new Set(['node_modules', '.next', 'coverage']);
// Split so this file does not itself contain the package name the scan rejects.
const PACKAGE_NAME = ['mu', 'pdf'].join('');

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

describe('pulse ships no AGPL PDF raster package', () => {
  it('lockfile, manifest, and the rest of the Pulse tree do not name it', () => {
    const root = join(import.meta.dirname, '../..');
    const pattern = new RegExp(PACKAGE_NAME, 'i');
    const hits: string[] = [];
    for (const path of filesUnder(root)) {
      const bytes = readFileSync(path);
      if (bytes.includes(0)) continue;
      if (pattern.test(bytes.toString('utf8'))) hits.push(relative(root, path));
    }
    expect(hits).toEqual([]);
  });
});
