import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeOutlookItem, type OutlookItem } from '../outlook-message.js';

const person = (address: string) => ({ emailAddress: { address } });
const body = (content: string) => ({ contentType: 'text', content });
const mailbox = 'agent@example.test';
const member = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  mail: 'sam@example.test',
  accountEnabled: true,
  userType: 'Member',
};
const policy = { mailbox, orgDomains: ['example.test'] };
function item(): OutlookItem {
  return {
    id: 'message-1',
    conversationId: 'thread-1',
    subject: 'Review',
    isDraft: false,
    sender: person(member.mail),
    from: person(member.mail),
    toRecipients: [person(mailbox)],
    ccRecipients: [person('peer@example.test')],
    body: body('Please review.'),
    internetMessageHeaders: [
      { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' },
      { name: 'Authentication-Results', value: 'compauth=pass reason=115' },
    ],
  };
}

test("extracts the authenticated forwarder's note and retains envelope recipient roles", () => {
  for (const marker of [
    '-----Original Message-----',
    'Begin forwarded message:',
    'From: One\nSent: Monday\nTo: Two',
    '---------- Forwarded message ----------',
  ]) {
    const mail = item();
    mail.subject = 'Fw: Review';
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    mail.body = body('Summarize this.\r\n' + marker + '\r\nQuoted request');
    const turn = normalizeOutlookItem(mail, member, policy);
    assert.equal(turn.instruction, 'Summarize this.');
    assert.match(turn.reference, /Quoted request/);
    assert.equal(turn.actor.objectId, member.id);
    assert.deepEqual(turn.cc, ['peer@example.test']);
  }
});
test('an ambiguous forward has no executable instruction', () => {
  const mail = item();
  mail.subject = 'FW: pasted chain';
  assert.equal(normalizeOutlookItem(mail, member, policy).instruction, '');
});
test('blocks unauthenticated, delegated, unaddressed and automated deliveries', () => {
  for (const alter of [
    (m: OutlookItem) => {
      m.from = person('other@example.test');
    },
    (m: OutlookItem) => {
      m.toRecipients = [];
    },
    (m: OutlookItem) => {
      m.internetMessageHeaders.pop();
    },
    (m: OutlookItem) => {
      m.internetMessageHeaders.push({ name: 'Auto-Submitted', value: 'auto-replied' });
    },
    (m: OutlookItem) => {
      m.body.contentType = 'html';
    },
  ]) {
    const mail = item();
    alter(mail);
    assert.throws(() => normalizeOutlookItem(mail, member, policy));
  }
  for (const override of [{ accountEnabled: false }, { userType: 'Guest' }, { id: 'unverified' }]) {
    assert.throws(() => normalizeOutlookItem(item(), { ...member, ...override }, policy));
  }
});
