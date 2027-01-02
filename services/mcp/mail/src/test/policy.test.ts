/**
 * Pure policy helpers: env loading and defaults, kill switch, new-message gate,
 * recipient deny patterns (agent loops, machine senders, own address), allowed
 * domains, caps, quota, Re: prefixing, References assembly, redaction.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildReferences,
  DailyQuotaTracker,
  defaultDeniedRecipientPatterns,
  formatFrom,
  loadMailPolicy,
  MAIL_SEND_QUOTA,
  normalizeAddress,
  normalizeMessageId,
  redactSecrets,
  replySubject,
  SafetyError,
  sendGateMessage,
  validateBody,
  validateRecipients,
  validateSubject,
} from '../policy.js';

const BASE = { MAIL_DOMAIN_SUFFIX: 'axle.example.test' } as NodeJS.ProcessEnv;
const OWN = 'agents@alpha.axle.example.test';

describe('loadMailPolicy', () => {
  it('applies the documented defaults', () => {
    const p = loadMailPolicy(BASE);
    assert.equal(p.apiBase, 'https://api.mailgun.net');
    assert.equal(p.domainSuffix, 'axle.example.test');
    assert.equal(p.localpart, 'agents');
    assert.equal(p.fromNameDefault, 'Agents');
    assert.equal(p.sendEnabled, true);
    assert.equal(p.newMessageEnabled, false);
    assert.equal(p.maxSendsPerDay, 100);
    assert.equal(p.maxRecipients, 5);
    assert.equal(p.maxBodyChars, 20000);
    assert.equal(p.maxSubjectChars, 255);
    assert.deepEqual(p.allowedRecipientDomains, []);
    assert.equal(p.allowedRecipientDomainsEnforced, false);
    assert.equal(p.domainOverride, '');
    assert.deepEqual(
      p.deniedRecipientPatterns,
      defaultDeniedRecipientPatterns('agents', 'axle.example.test'),
    );
    assert.deepEqual(p.deniedRecipientPatterns, [
      'agents@*.axle.example.test',
      'noreply@*',
      'no-reply@*',
      'mailer-daemon@*',
      'postmaster@*',
      'bounce*@*',
    ]);
  });
  it('requires MAIL_DOMAIN_SUFFIX and a sane API base', () => {
    assert.throws(() => loadMailPolicy({} as NodeJS.ProcessEnv), /MAIL_DOMAIN_SUFFIX is required/);
    assert.throws(
      () => loadMailPolicy({ ...BASE, MAILGUN_API_BASE: 'http://api.mailgun.net' }),
      /https/,
    );
  });
  it('reads overrides', () => {
    const p = loadMailPolicy({
      ...BASE,
      MAILGUN_API_BASE: 'https://api.eu.mailgun.net/',
      MAIL_LOCALPART: 'Team',
      MAIL_FROM_NAME_DEFAULT: 'The Team',
      MAIL_SEND_ENABLED: 'false',
      MAIL_NEW_MESSAGE_ENABLED: 'true',
      MAIL_MAX_SENDS_PER_DAY: '7',
      MAIL_MAX_RECIPIENTS: '2',
      MAIL_MAX_BODY_CHARS: '100',
      MAIL_MAX_SUBJECT_CHARS: '20',
      MAIL_ALLOWED_RECIPIENT_DOMAINS: 'Example.test, other.example.test,,',
      MAIL_DENIED_RECIPIENT_PATTERNS: 'spam@*',
    });
    assert.equal(p.apiBase, 'https://api.eu.mailgun.net');
    assert.equal(p.localpart, 'team');
    assert.equal(p.fromNameDefault, 'The Team');
    assert.equal(p.sendEnabled, false);
    assert.equal(p.newMessageEnabled, true);
    assert.equal(p.maxSendsPerDay, 7);
    assert.equal(p.maxRecipients, 2);
    assert.equal(p.maxBodyChars, 100);
    assert.equal(p.maxSubjectChars, 20);
    assert.deepEqual(p.allowedRecipientDomains, ['example.test', 'other.example.test']);
    assert.equal(p.allowedRecipientDomainsEnforced, true);
    assert.deepEqual(p.deniedRecipientPatterns, ['spam@*']);
  });
  it('MAIL_SENDING_DOMAIN_OVERRIDE is normalized, validated and adds the plus-addressed loop pattern', () => {
    const p = loadMailPolicy({ ...BASE, MAIL_SENDING_DOMAIN_OVERRIDE: ' Example.test. ' });
    assert.equal(p.domainOverride, 'example.test');
    assert.deepEqual(p.deniedRecipientPatterns.slice(0, 2), [
      'agents@*.axle.example.test',
      'agents+*@example.test',
    ]);
    assert.throws(
      () => validateRecipients(['agents+beta@example.test'], [], p, 'agents+alpha@example.test'),
      /denied pattern 'agents\+\*@example\.test'/,
    );
    assert.doesNotThrow(() =>
      validateRecipients(['person@example.test'], [], p, 'agents+alpha@example.test'),
    );
    assert.throws(
      () => loadMailPolicy({ ...BASE, MAIL_SENDING_DOMAIN_OVERRIDE: 'not a domain' }),
      /MAIL_SENDING_DOMAIN_OVERRIDE/,
    );
  });
});

describe('gates', () => {
  it('kill switch refuses every kind', () => {
    const p = { sendEnabled: false, newMessageEnabled: true };
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(sendGateMessage(p, 'reply')!, /MAIL_SEND_ENABLED/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(sendGateMessage(p, 'new')!, /MAIL_SEND_ENABLED/);
  });
  it('new-message gate refuses mail_send but allows replies', () => {
    const p = { sendEnabled: true, newMessageEnabled: false };
    assert.equal(sendGateMessage(p, 'reply'), null);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(sendGateMessage(p, 'new')!, /MAIL_NEW_MESSAGE_ENABLED/);
    assert.equal(sendGateMessage({ sendEnabled: true, newMessageEnabled: true }, 'new'), null);
  });
});

describe('recipients', () => {
  const p = loadMailPolicy(BASE);
  it('normalizes, accepts display-name form, lowercases and de-duplicates', () => {
    const r = validateRecipients(
      ['Person <Person@Example.test>', 'person@example.test'],
      ['other@example.test', 'person@example.test'],
      p,
      OWN,
    );
    assert.deepEqual(r, { to: ['person@example.test'], cc: ['other@example.test'] });
  });
  it('requires at least one to and refuses junk', () => {
    assert.throws(() => validateRecipients([], [], p, OWN), /to is required/);
    assert.throws(() => validateRecipients(['nope'], [], p, OWN), /not a valid email/);
    assert.throws(
      () => validateRecipients(['a@example.test, b@example.test'], [], p, OWN),
      /single email address/,
    );
    assert.throws(
      () => normalizeAddress('a@example.test\r\nBcc: x@example.test', 'to'),
      /single email address/,
    );
  });
  it("denies agent-to-agent loops under the platform suffix and the tenant's own address", () => {
    assert.throws(
      () => validateRecipients(['agents@beta.axle.example.test'], [], p, OWN),
      /denied pattern 'agents@\*\.axle\.example\.test'/,
    );
    assert.throws(
      () => validateRecipients(['AGENTS@Beta.Axle.Example.Test'], [], p, OWN),
      /denied pattern/,
    );
    assert.throws(() => validateRecipients([OWN], [], p, OWN), /own sending address/);
    assert.throws(
      () => validateRecipients(['person@example.test'], [OWN], p, OWN),
      /own sending address/,
    );
    // An alias on another domain is protected too.
    assert.throws(
      () =>
        validateRecipients(
          ['hello@alpha-corp.example.test'],
          [],
          p,
          'hello@alpha-corp.example.test',
        ),
      /own sending address/,
    );
  });
  it('denies machine senders and bounce addresses', () => {
    for (const a of [
      'noreply@example.test',
      'no-reply@shop.example.test',
      'MAILER-DAEMON@example.test',
      'postmaster@example.test',
      'bounce@example.test',
      'bounces+123@example.test',
    ]) {
      assert.throws(() => validateRecipients([a], [], p, OWN), /denied pattern/, a);
    }
    assert.doesNotThrow(() =>
      validateRecipients(['person@example.test', 'agents@example.test'], [], p, OWN),
    );
  });
  it('allowed domains: exact or subdomain match, checked after deny', () => {
    const p2 = loadMailPolicy({ ...BASE, MAIL_ALLOWED_RECIPIENT_DOMAINS: 'example.test' });
    assert.doesNotThrow(() =>
      validateRecipients(['a@example.test', 'b@sub.example.test'], [], p2, OWN),
    );
    assert.throws(
      () => validateRecipients(['a@example.org'], [], p2, OWN),
      /not on MAIL_ALLOWED_RECIPIENT_DOMAINS/,
    );
    assert.throws(
      () => validateRecipients(['a@notexample.test'], [], p2, OWN),
      /not on MAIL_ALLOWED_RECIPIENT_DOMAINS/,
    );
    assert.throws(
      () => validateRecipients(['noreply@example.test'], [], p2, OWN),
      /denied pattern/,
    );
  });
  it('caps to + cc', () => {
    const p3 = loadMailPolicy({ ...BASE, MAIL_MAX_RECIPIENTS: '2' });
    assert.doesNotThrow(() => validateRecipients(['a@example.test'], ['b@example.test'], p3, OWN));
    assert.throws(
      () => validateRecipients(['a@example.test', 'b@example.test'], ['c@example.test'], p3, OWN),
      /exceeds MAIL_MAX_RECIPIENTS \(2\)/,
    );
  });
});

describe('subject and body caps', () => {
  const p = loadMailPolicy({ ...BASE, MAIL_MAX_SUBJECT_CHARS: '10', MAIL_MAX_BODY_CHARS: '5' });
  it('subject required, no header breaks, capped', () => {
    assert.throws(() => validateSubject('  ', p), /subject is required/);
    assert.throws(() => validateSubject('a\nb', p), /line breaks/);
    assert.throws(() => validateSubject('12345678901', p), /exceeds MAIL_MAX_SUBJECT_CHARS \(10\)/);
    assert.equal(validateSubject(' hi ', p), 'hi');
  });
  it('text required and capped; html optional and capped', () => {
    assert.throws(() => validateBody('', undefined, p), /text is required/);
    assert.throws(
      () => validateBody('123456', undefined, p),
      /text length 6 exceeds MAIL_MAX_BODY_CHARS \(5\)/,
    );
    assert.throws(() => validateBody('ok', '<p>too long</p>', p), /html length/);
    assert.deepEqual(validateBody('ok', undefined, p), { text: 'ok' });
    assert.deepEqual(validateBody('ok', '<b>', p), { text: 'ok', html: '<b>' });
  });
});

describe('reply helpers', () => {
  it('prefixes Re: unless already present in any case', () => {
    assert.equal(replySubject('Hello'), 'Re: Hello');
    assert.equal(replySubject('Re: Hello'), 'Re: Hello');
    assert.equal(replySubject('RE: Hello'), 'RE: Hello');
    assert.equal(replySubject('re:Hello'), 're:Hello');
    assert.equal(replySubject('  Hello '), 'Re: Hello');
  });
  it('normalizes Message-Ids and refuses injection', () => {
    assert.equal(normalizeMessageId('abc@example.test', 'inReplyTo'), '<abc@example.test>');
    assert.equal(normalizeMessageId(' <abc@example.test> ', 'inReplyTo'), '<abc@example.test>');
    assert.throws(() => normalizeMessageId('', 'inReplyTo'), /inReplyTo is required/);
    assert.throws(
      () => normalizeMessageId('a b@example.test', 'inReplyTo'),
      /not a valid Message-Id/,
    );
    assert.throws(() => normalizeMessageId('<a>\r\nX: y', 'inReplyTo'), /not a valid Message-Id/);
  });
  it('assembles References = inbound references + inReplyTo last, de-duplicated', () => {
    assert.equal(buildReferences(undefined, '<c@x.test>'), '<c@x.test>');
    assert.equal(
      buildReferences(['<a@x.test>', 'b@x.test'], '<c@x.test>'),
      '<a@x.test> <b@x.test> <c@x.test>',
    );
    assert.equal(
      buildReferences(['<a@x.test> <b@x.test>'], 'c@x.test'),
      '<a@x.test> <b@x.test> <c@x.test>',
    );
    assert.equal(
      buildReferences(['<a@x.test>', '<c@x.test>', '<a@x.test>'], '<c@x.test>'),
      '<a@x.test> <c@x.test>',
    );
  });
  it('formats the From header safely', () => {
    assert.equal(formatFrom('Agents', OWN), `Agents <${OWN}>`);
    assert.equal(formatFrom('Alpha, Inc.', OWN), `"Alpha, Inc." <${OWN}>`);
    assert.equal(formatFrom('', OWN), OWN);
    assert.throws(() => formatFrom('x\r\nBcc: y', OWN), SafetyError);
  });
});

describe('DailyQuotaTracker', () => {
  it('counts per slug and day and refuses at the limit', () => {
    const q = new DailyQuotaTracker();
    assert.equal(q.consume('alpha', MAIL_SEND_QUOTA, 2), 1);
    assert.equal(q.consume('alpha', MAIL_SEND_QUOTA, 2), 2);
    assert.throws(
      () => q.consume('alpha', MAIL_SEND_QUOTA, 2),
      /Daily quota exceeded for mail_sends: 2\/2/,
    );
    assert.equal(q.consume('beta', MAIL_SEND_QUOTA, 2), 1, 'other tenants are unaffected');
    assert.equal(q.get('alpha', MAIL_SEND_QUOTA), 2);
    assert.equal(q.get('alpha', MAIL_SEND_QUOTA, '1999-01-01'), 0);
    q.reset();
    assert.equal(q.get('alpha', MAIL_SEND_QUOTA), 0);
  });
});

describe('redactSecrets', () => {
  it('scrubs key-shaped values, Basic/Bearer credentials and secret-named fields', () => {
    const key = 'key-00000000000000000000000000000000';
    const out = redactSecrets({
      apiKey: key,
      nested: {
        msg: `Authorization: Basic ${Buffer.from(`api:${key}`).toString('base64')} and ${key}`,
      },
      id: '<20240101.1.ABC@alpha.axle.example.test>',
      list: ['Bearer abc.def.ghi', 'plain'],
    });
    assert.equal(out.apiKey, '[REDACTED]');
    assert.equal(out.nested.msg.includes(key), false);
    assert.match(out.nested.msg, /Basic \[REDACTED\]/);
    assert.equal(out.id, '<20240101.1.ABC@alpha.axle.example.test>', 'message ids survive');
    assert.equal(out.list[0], 'Bearer [REDACTED]');
    assert.equal(out.list[1], 'plain');
  });
});
