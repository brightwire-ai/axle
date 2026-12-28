/** Membership checks on and no Microsoft user on the turn: every write tool refuses before touching Graph. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseActorAcl } from '../actor-acl.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const WRITE_TOOLS = [
  ...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (write|destructive)$/gm),
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
].map((m) => m[1]!);

function server(actor: string | null, purpose: 'index' | null = null) {
  const env = { SHAREPOINT_WRITES_ENABLED: 'true' };
  return buildMcpServer(
    'alpha',
    {
      resolver: new TenantResolver(new EnvCredSource({})),
      sitePolicy: loadSharePointSitePolicy(env),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1024,
      maxUploadBytes: 1024,
    },
    {
      actor,
      purpose,
      acl: parseActorAcl({
        actorAcl: true,
        openSites: ['https://contoso.sharepoint.com/sites/Firm'],
      }),
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
}

test('no-user write refusals cover every write and destructive tool', async () => {
  assert.ok(WRITE_TOOLS.length >= 10, `found ${WRITE_TOOLS.length}`);
  for (const purpose of [null, 'index'] as const) {
    const mcp = server(null, purpose);
    for (const name of WRITE_TOOLS) {
      const tool = mcp._registeredTools[name];
      assert.ok(tool, name);
      const res = await tool.handler(
        {
          site_id: 's',
          drive_id: 'd',
          item_id: 'i',
          name: 'x',
          new_name: 'x',
          parent_item_id: 'p',
          file_name: 'a.txt',
          content: 'x',
          display_name: 'x',
          mail_nickname: 'x',
          version_id: '1',
          member: 'a',
          scope: 'organization',
          type: 'view',
          confirm_display_name: 'x',
          group_id: 'g',
        },
        {},
      );
      const text = JSON.stringify(res);
      assert.match(
        text,
        /no Microsoft user on it, so nothing is written/,
        `${name} (${purpose}): ${text.slice(0, 200)}`,
      );
    }
  }
});

test('a turn with a Microsoft user is not refused by the no-user gate', async () => {
  const mcp = server('00000000-0000-0000-0000-0000000000a1');
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  const res = await mcp._registeredTools['sharepoint_create_folder'].handler(
    { site_id: 's', drive_id: 'd', name: 'x' },
    {},
  );
  assert.doesNotMatch(JSON.stringify(res), /no Microsoft user on it/);
});
