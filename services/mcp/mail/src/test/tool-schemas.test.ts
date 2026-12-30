import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { publishedToolSchemas } from '../compat-json-schema.js';

import { DailyQuotaTracker, loadMailPolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

function buildServer(): McpServer {
  const policy = loadMailPolicy({ MAIL_DOMAIN_SUFFIX: 'axle.example.test' } as NodeJS.ProcessEnv);
  return buildMcpServer('alpha', {
    resolver: new TenantResolver(new EnvCredSource({}), policy),
    policy,
    quotas: new DailyQuotaTracker(),
    mailgun: null,
  });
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
