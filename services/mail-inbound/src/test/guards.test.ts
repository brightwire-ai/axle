/** Each loop/spam guard, allowlist semantics, rate caps. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkAllowlist, checkMessageGuards, RateGuard, senderAllowed } from '../guards.js';
import { HeaderMap } from '../headers.js';

const RECIPIENT = 'agents@alpha.example.test';

function run(headers: Record<string, string>, from = 'user@example.test', sender = from) {
  return checkMessageGuards({
    headers: HeaderMap.fromFields(headers),
    fromAddress: from,
    senderAddress: sender,
    recipient: RECIPIENT,
    localpart: 'agents',
    mailDomainSuffix: 'example.test',
  });
}

describe('message guards', () => {
  it('passes a normal message', () => {
    assert.equal(run({ 'Message-Id': '<m@example.test>' }), null);
    assert.equal(run({ 'Auto-Submitted': 'no', Precedence: 'normal' }), null);
  });
  it('rejects our own loop stamp', () => {
    assert.equal(run({ 'X-Axle-Agent-Email': '1' }), 'loop-stamp');
  });
  it('rejects Auto-Submitted other than no', () => {
    assert.equal(run({ 'Auto-Submitted': 'auto-replied' }), 'auto-submitted');
    assert.equal(run({ 'Auto-Submitted': 'AUTO-GENERATED' }), 'auto-submitted');
  });
  it('rejects bulk/list/junk/auto_reply precedence', () => {
    for (const p of ['bulk', 'List', 'junk', 'auto_reply'])
      assert.equal(run({ Precedence: p }), 'precedence', p);
  });
  it('rejects list mail', () => {
    assert.equal(run({ 'List-Id': '<l.example.test>' }), 'list-mail');
    assert.equal(run({ 'List-Unsubscribe': '<mailto:u@example.test>' }), 'list-mail');
  });
  it('rejects the Mailgun spam flag', () => {
    assert.equal(run({ 'X-Mailgun-Sflag': 'Yes' }), 'spam-flag');
    assert.equal(run({ 'X-Mailgun-Sflag': 'No' }), null);
  });
  it('rejects self-addressed and agent-to-agent mail (from or sender)', () => {
    assert.equal(run({}, RECIPIENT), 'self-addressed');
    assert.equal(run({}, 'agents@beta.example.test'), 'agent-to-agent');
    assert.equal(run({}, 'user@example.test', 'agents@beta.example.test'), 'agent-to-agent');
    // a different local part at a tenant domain is not an agent
    assert.equal(run({}, 'person@beta.example.test'), null);
    // the bare suffix domain is not a tenant
    assert.equal(run({}, 'agents@example.test'), null);
  });
  it('rejects system senders', () => {
    for (const lp of [
      'noreply',
      'no-reply',
      'mailer-daemon',
      'postmaster',
      'bounce',
      'bounces+123',
      'bounce-abc',
    ]) {
      assert.equal(run({}, `${lp}@example.test`), 'system-sender', lp);
    }
    assert.equal(run({}, 'user@example.test', 'MAILER-DAEMON@example.test'), 'system-sender');
  });
  it('rejects an empty from', () => {
    assert.equal(run({}, ''), 'empty-from');
  });
});

describe('allowlist', () => {
  it('matches exact addresses and @domain entries', () => {
    assert.equal(senderAllowed('a@example.test', ['a@example.test']), true);
    assert.equal(senderAllowed('A@Example.Test', ['a@example.test']), true);
    assert.equal(senderAllowed('b@example.test', ['a@example.test']), false);
    assert.equal(senderAllowed('b@example.test', ['@example.test']), true);
    assert.equal(senderAllowed('b@sub.example.test', ['@example.test']), false);
    assert.equal(senderAllowed('b@example.test', []), false);
  });
  it('empty lists impose no restriction; both lists must pass when configured', () => {
    assert.equal(checkAllowlist('x@anywhere.test', [], null), null);
    assert.equal(checkAllowlist('x@anywhere.test', [], []), null);
    assert.equal(checkAllowlist('x@anywhere.test', ['@example.test'], null), 'sender-not-allowed');
    assert.equal(checkAllowlist('x@example.test', ['@example.test'], null), null);
    assert.equal(checkAllowlist('x@example.test', [], ['y@example.test']), 'sender-not-allowed');
    assert.equal(checkAllowlist('x@example.test', ['@example.test'], ['x@example.test']), null);
    assert.equal(
      checkAllowlist('x@example.test', ['@example.test'], ['y@example.test']),
      'sender-not-allowed',
    );
    assert.equal(
      checkAllowlist('x@other.test', ['@other.test'], ['@example.test']),
      'sender-not-allowed',
    );
  });
});

describe('rate caps', () => {
  it('caps per sender per hour with a sliding window', () => {
    const g = new RateGuard(2, 100);
    const t0 = 1_700_000_000_000;
    assert.equal(g.check('alpha', 'a@example.test', t0), null);
    assert.equal(g.check('alpha', 'a@example.test', t0 + 1), null);
    assert.equal(g.check('alpha', 'a@example.test', t0 + 2), 'rate-sender');
    assert.equal(g.check('alpha', 'b@example.test', t0 + 3), null, 'other sender unaffected');
    assert.equal(
      g.check('beta', 'a@example.test', t0 + 4),
      null,
      'same sender, other tenant unaffected',
    );
    assert.equal(g.check('alpha', 'a@example.test', t0 + 3_600_001), null, 'window slid');
  });
  it('caps per tenant per hour', () => {
    const g = new RateGuard(100, 3);
    const t0 = 0;
    for (let i = 0; i < 3; i++) assert.equal(g.check('alpha', `u${i}@example.test`, t0 + i), null);
    assert.equal(g.check('alpha', 'u9@example.test', t0 + 9), 'rate-tenant');
    assert.equal(g.check('beta', 'u9@example.test', t0 + 9), null);
  });
  it('zero disables a cap', () => {
    const g = new RateGuard(0, 0);
    for (let i = 0; i < 500; i++) assert.equal(g.check('alpha', 'a@example.test', i), null);
  });
});
