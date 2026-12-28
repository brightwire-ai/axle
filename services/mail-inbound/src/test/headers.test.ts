/** Header lookup (message-headers JSON and individual fields) and address parsing. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HeaderMap, normalizeRecipient, parseAddress, parseAddressList } from '../headers.js';

describe('HeaderMap', () => {
  it('reads message-headers JSON case-insensitively', () => {
    const hm = HeaderMap.fromFields({
      'message-headers': JSON.stringify([
        ['Message-Id', '<m1@example.test>'],
        ['In-Reply-To', '<m0@example.test>'],
        ['X-Mailgun-Sflag', 'Yes'],
        ['Received', 'a'],
        ['Received', 'b'],
      ]),
    });
    assert.equal(hm.get('message-id'), '<m1@example.test>');
    assert.equal(hm.get('IN-REPLY-TO'), '<m0@example.test>');
    assert.equal(hm.get('x-mailgun-sflag'), 'Yes');
    assert.deepEqual(hm.all('received'), ['a', 'b']);
    assert.equal(hm.has('List-Id'), false);
  });

  it('falls back to individual header fields', () => {
    const hm = HeaderMap.fromFields({
      'Message-Id': '<f@example.test>',
      'Auto-Submitted': 'auto-generated',
      'body-plain': 'hi',
    });
    assert.equal(hm.get('message-id'), '<f@example.test>');
    assert.equal(hm.get('auto-submitted'), 'auto-generated');
    // Mailgun body fields are not MIME headers but are harmless in the map
    assert.equal(hm.get('body-plain'), 'hi');
  });

  it('prefers the JSON array over an individual field of the same name', () => {
    const hm = HeaderMap.fromFields({
      'message-headers': JSON.stringify([['Message-Id', '<json@example.test>']]),
      'Message-Id': '<field@example.test>',
    });
    assert.equal(hm.get('Message-Id'), '<json@example.test>');
  });

  it('tolerates malformed message-headers', () => {
    const hm = HeaderMap.fromFields({
      'message-headers': '{not json',
      'Message-Id': '<x@example.test>',
    });
    assert.equal(hm.get('message-id'), '<x@example.test>');
    const hm2 = HeaderMap.fromFields({ 'message-headers': JSON.stringify({ a: 1 }) });
    assert.equal(hm2.has('a'), false);
  });
});

describe('parseAddress', () => {
  it('handles Name <addr>, quoted names and bare addresses; lowercases', () => {
    assert.deepEqual(parseAddress('A B <A@B.Test>'), { address: 'a@b.test', name: 'A B' });
    assert.deepEqual(parseAddress('"Last, First" <lf@example.test>'), {
      address: 'lf@example.test',
      name: 'Last, First',
    });
    assert.deepEqual(parseAddress('Plain@Example.Test'), {
      address: 'plain@example.test',
      name: '',
    });
    assert.deepEqual(parseAddress('<only@example.test>'), {
      address: 'only@example.test',
      name: '',
    });
    assert.equal(parseAddress(''), null);
    assert.equal(parseAddress('no address here'), null);
    assert.equal(parseAddress(undefined), null);
  });
});

describe('parseAddressList', () => {
  it('splits on commas outside quotes and angle brackets', () => {
    assert.deepEqual(
      parseAddressList(
        '"Doe, Jane" <jane@example.test>, bob@example.test, Agents <agents@alpha.example.test>',
      ),
      ['jane@example.test', 'bob@example.test', 'agents@alpha.example.test'],
    );
    assert.deepEqual(parseAddressList(undefined), []);
    assert.deepEqual(parseAddressList('undisclosed-recipients:;'), []);
  });
});

describe('normalizeRecipient', () => {
  it('strips angle brackets and lowercases', () => {
    assert.equal(normalizeRecipient('<Agents@Alpha.Example.Test>'), 'agents@alpha.example.test');
    assert.equal(normalizeRecipient('agents@alpha.example.test'), 'agents@alpha.example.test');
    assert.equal(normalizeRecipient(undefined), '');
  });
});
