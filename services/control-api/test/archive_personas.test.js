// archive-personas directive (gateway templates GT07 / F8-F9).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DIRECTIVE_TYPES,
  validateArchivePersonasParams,
  validateDirectiveInput,
} from '../src/directives.js';
import { ROLES, SCOPES } from '../src/scopes.js';

const is400 = (re) => (e) => e.status === 400 && re.test(e.message);

test('archive-personas is a directive type', () => {
  assert.ok(DIRECTIVE_TYPES.includes('archive-personas'));
});

test('directives:archive scope exists; admin has it, reliability does not', () => {
  assert.ok(SCOPES.includes('directives:archive'));
  assert.ok(ROLES.admin.includes('directives:archive'));
  assert.ok(!ROLES.reliability.includes('directives:archive'));
  assert.ok(!ROLES.deployment.includes('directives:archive'));
  assert.ok(!ROLES.support.includes('directives:archive'));
  assert.ok(!ROLES.reviewer.includes('directives:archive'));
});

test('validateArchivePersonasParams: happy path normalises personas and defaults requireBackup', () => {
  const p = validateArchivePersonasParams({
    personas: ['governance', 'sonya-support', 'governance'],
    archiveLabel: 'hub-rebuild-2026-09-25',
  });
  assert.deepEqual(p.personas, ['governance', 'sonya-support']);
  assert.equal(p.archiveLabel, 'hub-rebuild-2026-09-25');
  assert.equal(p.requireBackup, true);
  assert.equal(
    validateArchivePersonasParams({ personas: ['engineering'], requireBackup: false })
      .requireBackup,
    false,
  );
  assert.equal(validateArchivePersonasParams({ personas: ['engineering'] }).archiveLabel, null);
  // Hub rebuild (F9): main is archivable; sessions default on, palace and roster reset opt-in.
  const all = validateArchivePersonasParams({
    personas: ['main', 'reviewer'],
    palace: true,
    resetRoster: true,
  });
  assert.deepEqual(all.personas, ['main', 'reviewer']);
  assert.deepEqual([all.sessions, all.palace, all.resetRoster], [true, true, true]);
  assert.deepEqual(
    [
      validateArchivePersonasParams({ personas: ['main'], sessions: false }).sessions,
      validateArchivePersonasParams({ personas: ['main'] }).palace,
    ],
    [false, false],
  );
});

test('validateArchivePersonasParams: rejects empty, bad ids, bad label, non-boolean flags', () => {
  assert.throws(() => validateArchivePersonasParams({}), is400(/personas/));
  assert.throws(() => validateArchivePersonasParams({ personas: [] }), is400(/personas/));
  assert.throws(
    () => validateArchivePersonasParams({ personas: ['main'], palace: 'yes' }),
    is400(/palace must be a boolean/),
  );
  assert.throws(() => validateArchivePersonasParams({ personas: ['Bad Id'] }), is400(/invalid/));
  assert.throws(
    () => validateArchivePersonasParams({ personas: ['engineering'], archiveLabel: 'has spaces' }),
    is400(/archiveLabel/),
  );
});

test('validateDirectiveInput wires archive-personas params', () => {
  const ok = validateDirectiveInput({
    type: 'archive-personas',
    reason: 'hub rebuild archive retired seats',
    ticket: 'HR01',
    params: { personas: ['governance'] },
  });
  assert.equal(ok.type, 'archive-personas');
  assert.deepEqual(ok.params.personas, ['governance']);
  assert.deepEqual(
    validateDirectiveInput({
      type: 'archive-personas',
      reason: 'hub rebuild',
      params: { personas: ['main'] },
    }).params.personas,
    ['main'],
  );
});
