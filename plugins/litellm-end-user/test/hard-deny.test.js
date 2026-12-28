'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mod = require('../dist/index.js');
const { decideHardDeny, resolveHardDenyMode } = mod._internal;

describe('P3b decideHardDeny', () => {
  it('mode off → none', () => {
    const d = decideHardDeny({ apiDecision: { deny: true, wouldDeny: true }, mode: 'off' });
    assert.equal(d.action, 'none');
  });
  it('audit + wouldDeny → would_deny', () => {
    const d = decideHardDeny({
      apiDecision: {
        deny: false,
        wouldDeny: true,
        stage: 'suspend',
        code: 'would_deny_audit_mode',
      },
      mode: 'audit',
    });
    assert.equal(d.action, 'would_deny');
  });
  it('enforce + api deny → deny', () => {
    const d = decideHardDeny({
      apiDecision: { deny: true, wouldDeny: true, stage: 'suspend', code: 'hard_deny' },
      mode: 'enforce',
    });
    assert.equal(d.action, 'deny');
  });
  it('enforce + api wouldDeny only → would_deny not block', () => {
    const d = decideHardDeny({
      apiDecision: { deny: false, wouldDeny: true, code: 'would_deny_audit_mode' },
      mode: 'enforce',
    });
    assert.equal(d.action, 'would_deny');
  });
  it('default mode audit', () => {
    assert.equal(resolveHardDenyMode({}), 'audit');
    assert.equal(resolveHardDenyMode({ SPEND_FRICTION_HARD_DENY: 'enforce' }), 'enforce');
    assert.equal(resolveHardDenyMode({ SPEND_FRICTION_HARD_DENY: 'off' }), 'off');
  });
});
