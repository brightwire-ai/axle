import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandProfileSchema } from '../brand-profile.js';
import { sheetOpSchema, slideOpSchema } from '../server.js';

const profile = {
  schemaVersion: 1,
  company: 'Example Firm',
  revision: 1,
  status: 'LOCKED',
  colors: { primary: '#112233', secondary: '#334455', accent: '#DDAA33', muted: '#666666' },
  fonts: { heading: 'Georgia', body: 'Arial' },
  logo: null,
  approval: { by: 'owner', at: '2026-09-27T12:00:00Z', evidence: 'Approved revision 1' },
};

test('sheet and slide operations keep unknown keys and reject a missing op', () => {
  for (const schema of [sheetOpSchema, slideOpSchema]) {
    const parsed = schema.parse({ op: 'rename_tab', sheet: 'Plan', title: 'Budget' });
    assert.equal(parsed.op, 'rename_tab');
    assert.equal(parsed.sheet, 'Plan');
    assert.equal(parsed.title, 'Budget');
    const missing = schema.safeParse({ sheet: 'Plan' });
    assert.equal(missing.success, false);
    assert.ok(missing.error.issues.length > 0);
    assert.equal(typeof missing.error.issues[0]?.message, 'string');
  }
});

test('brand profile stays strict and reports a custom issue when approval is missing', () => {
  assert.equal(brandProfileSchema.safeParse({ ...profile, command: 'x' }).success, false);
  const unlocked = brandProfileSchema.safeParse({ ...profile, approval: null });
  assert.equal(unlocked.success, false);
  assert.ok(unlocked.error.issues.some((issue) => issue.code === 'custom'));
  assert.match(
    unlocked.error.issues.map((issue) => issue.message).join('\n'),
    /LOCKED requires recorded owner approval/,
  );
});
