import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadActorAcl, parseActorAcl } from '../actor-acl.js';

const CYNTHIA = '00000000-0000-0000-0000-0000000000a2';

test('parseActorAcl accepts admins and rejects unknown keys', () => {
  const acl = parseActorAcl({
    actorAcl: true,
    adminObjectIds: [CYNTHIA.toUpperCase()],
    adminTeamIds: [],
  });
  assert.equal(acl.enabled, true);
  assert.deepEqual(acl.adminObjectIds, [CYNTHIA]);
  assert.throws(() => parseActorAcl({ actorAcl: true, onlyCynthia: true }), /unknown key/);
});

test('loadActorAcl is off when the file is missing and closed when the file is not JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'actor-acl-'));
  assert.equal(loadActorAcl(dir, 'tenant-d').enabled, false);
  writeFileSync(join(dir, 'tenant-d.json'), '{');
  const bad = loadActorAcl(dir, 'tenant-d');
  assert.equal(bad.enabled, true);
  assert.match(bad.error ?? '', /JSON/);
});
