import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(tsx|ts)$/.test(name)) out.push(path);
  }
  return out;
}

describe('AutoRefresh production callers', () => {
  it('requires onRefresh on every production AutoRefresh usage', () => {
    const callers: string[] = [];
    for (const file of walk(ROOT)) {
      if (
        file.endsWith('/components/auto-refresh.tsx') ||
        file.endsWith('/components/hub/auto-refresh.tsx')
      ) {
        continue;
      }
      const src = readFileSync(file, 'utf8');
      if (!src.includes('<AutoRefresh')) continue;
      callers.push(file);
      expect(src, file).toMatch(/<AutoRefresh[^>]*onRefresh=/);
    }
    expect(callers.length).toBeGreaterThan(0);
  });
});
