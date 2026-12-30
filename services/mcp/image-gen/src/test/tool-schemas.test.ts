import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { publishedToolSchemas } from '../compat-json-schema.js';

import { buildMcpServer } from '../server.js';

function buildServer(): McpServer {
  return buildMcpServer(
    { slug: 'alpha', persona: 'designer' },
    {},
    { proxyUrl: 'http://proxy:4000', key: 'test-secret', handoffs: {} },
    new Set(),
  );
}

const here = dirname(fileURLToPath(import.meta.url));

function packageRoot(start: string): string {
  let dir = start;
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error('package.json not found');
    dir = parent;
  }
  return dir;
}

const snapshotPath = join(packageRoot(here), 'src', 'test', 'tool-schemas.snap.json');

test('published tool schemas stay compatible with the Zod 3 wire shape', () => {
  const actual = publishedToolSchemas(buildServer());
  const encoded = JSON.stringify(actual);
  assert.equal(encoded.includes('propertyNames'), false);
  assert.equal(encoded.includes('9007199254740991'), false);
  const expected = JSON.parse(readFileSync(snapshotPath, 'utf8')) as unknown;
  assert.deepEqual(actual, expected);
});
