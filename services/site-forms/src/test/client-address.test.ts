import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clientAddress, ipInCidrs, normalizeIp } from '../client-address.js';

const EDGE = ['130.211.0.0/22', '35.191.0.0/16'];

describe('clientAddress', () => {
  it('normalizes an IPv4-mapped socket peer', () => {
    assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(ipInCidrs('::ffff:127.0.0.1', ['127.0.0.0/8']), true);
    assert.equal(ipInCidrs('127.0.0.1', []), false);
    assert.equal(ipInCidrs('127.0.0.1', ['10.0.0.0/8']), false);
    assert.equal(ipInCidrs('35.191.1.1', EDGE), true);
    assert.equal(ipInCidrs('203.0.113.10', EDGE), false);
  });

  it('uses the second-to-last X-Forwarded-For entry for a trusted peer, never the first', () => {
    const address = clientAddress({
      socketPeer: '35.191.1.8',
      xForwardedFor: '203.0.113.9, 198.51.100.20, 130.211.0.4',
      trustedCidrs: EDGE,
    });
    assert.equal(address, '198.51.100.20');
  });

  it('keeps one bucket when the client rotates a prepended spoof', () => {
    const seen = new Set<string>();
    for (let i = 1; i <= 6; i++) {
      seen.add(
        clientAddress({
          socketPeer: '35.191.1.8',
          xForwardedFor: `1.2.3.${i}, 198.51.100.20, 130.211.0.4`,
          trustedCidrs: EDGE,
        }),
      );
    }
    assert.deepEqual([...seen], ['198.51.100.20']);
  });

  it('ignores X-Forwarded-For from an untrusted peer and returns the socket', () => {
    assert.equal(
      clientAddress({
        socketPeer: '203.0.113.50',
        xForwardedFor: '198.51.100.20, 203.0.113.8',
        trustedCidrs: EDGE,
      }),
      '203.0.113.50',
    );
  });

  it('falls back to the socket when a trusted peer sends one or a malformed entry', () => {
    assert.equal(
      clientAddress({
        socketPeer: '35.191.1.8',
        xForwardedFor: '198.51.100.20',
        trustedCidrs: EDGE,
      }),
      '35.191.1.8',
    );
    assert.equal(
      clientAddress({
        socketPeer: '35.191.1.8',
        xForwardedFor: 'not-an-ip, 198.51.100.20',
        trustedCidrs: EDGE,
      }),
      '35.191.1.8',
    );
    assert.equal(
      clientAddress({
        socketPeer: '::ffff:35.191.1.8',
        xForwardedFor: undefined,
        trustedCidrs: EDGE,
      }),
      '35.191.1.8',
    );
  });

  it('trusts no header when the CIDR list is empty', () => {
    assert.equal(
      clientAddress({
        socketPeer: '35.191.1.8',
        xForwardedFor: '1.2.3.4, 198.51.100.20, 130.211.0.4',
        trustedCidrs: [],
      }),
      '35.191.1.8',
    );
  });
});
