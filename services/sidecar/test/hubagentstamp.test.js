import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  canonicalFetchHeader,
  validHubAgentStamp,
  writeHubAgentStamp,
} from '../src/hubagentstamp.js';

const stamp = {
  kind: 'hub-agent',
  actor: 'hub-agent',
  audit: 'Hub agent (Carlos) for Casey',
  tenant: 'tenant-d',
};
const pair = { drive_id: 'b!drive', item_id: 'item-photo', path: 'site/media/team/photo.png' };

test('a stamp names a media fetch or names none, and a url is not a fetch', () => {
  assert.equal(validHubAgentStamp(stamp), true);
  assert.equal(canonicalFetchHeader(stamp), '');
  assert.equal(validHubAgentStamp({ ...stamp, fetches: [pair] }), true);
  assert.equal(canonicalFetchHeader({ fetches: [pair] }), JSON.stringify([pair]));
  assert.equal(
    validHubAgentStamp({ ...stamp, fetches: [{ ...pair, path: 'site/media/notes.docx' }] }),
    false,
  );
  assert.equal(
    validHubAgentStamp({
      ...stamp,
      fetches: [
        { drive_id: 'https://contoso.sharepoint.com/x', item_id: 'item-photo', path: pair.path },
      ],
    }),
    false,
  );
  assert.equal(canonicalFetchHeader({ fetch: JSON.stringify([pair]) }), JSON.stringify([pair]));
});

test('the stamp file keeps the audit line and a canonical fetch, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-agent-stamp-'));
  try {
    const file = await writeHubAgentStamp(dir, 'agent:billing:conversation:1', {
      ...stamp,
      fetches: [{ driveId: pair.drive_id, itemId: pair.item_id, path: pair.path }],
    });
    const body = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(body.audit, stamp.audit);
    assert.equal(body.fetch, JSON.stringify([pair]));
    assert.equal(body.actor, 'hub-agent');
    assert.equal('drive_id' in body, false);
    assert.equal(
      await writeHubAgentStamp(dir, 'agent:billing:conversation:2', {
        ...stamp,
        fetches: [{ ...pair, path: 'wiki/photo.png' }],
      }),
      null,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only an explicit private run-turn mint adds an expiring tenant-bound office capability', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'office-stamp-'));
  try {
    const key = 'agent:main:conversation:one',
      turn = '11111111-1111-4111-8111-111111111111',
      now = Date.now();
    const plain = await writeHubAgentStamp(dir, key, { ...stamp, privateOffice: 'forged' }, now);
    assert.equal(JSON.parse(readFileSync(plain, 'utf8')).privateOffice, undefined);
    const file = await writeHubAgentStamp(dir, key, stamp, now, turn);
    assert.deepEqual(JSON.parse(JSON.parse(readFileSync(file, 'utf8')).privateOffice), {
      tenant: stamp.tenant,
      turn,
      expires: now + 7200000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
