import { describe, expect, it } from 'vitest';
import { publicClientAddress } from '../public-client-address';

function headers(init: Record<string, string>) {
  return {
    get(name: string) {
      return init[name.toLowerCase()] ?? null;
    },
  };
}

describe('publicClientAddress', () => {
  it('uses the rightmost forwarded entry when one trusted hop is configured', () => {
    expect(
      publicClientAddress(headers({ 'x-forwarded-for': '198.51.100.9, 203.0.113.10' }), {
        trustedHops: 1,
      }),
    ).toBe('203.0.113.10');
  });

  it('uses the configured trusted-hop count from the right', () => {
    expect(
      publicClientAddress(headers({ 'x-forwarded-for': '198.51.100.9, 203.0.113.10, 192.0.2.1' }), {
        trustedHops: 2,
      }),
    ).toBe('203.0.113.10');
  });

  it('keeps the trusted hop when a caller prepends a forwarded value', () => {
    const first = publicClientAddress(
      headers({ 'x-forwarded-for': '198.51.100.1, 203.0.113.10' }),
      { trustedHops: 1 },
    );
    const rotated = publicClientAddress(
      headers({ 'x-forwarded-for': '198.51.100.99, 203.0.113.10' }),
      { trustedHops: 1 },
    );
    expect(first).toBe('203.0.113.10');
    expect(rotated).toBe(first);
  });

  it('walks from the right past trusted proxy addresses', () => {
    expect(
      publicClientAddress(headers({ 'x-forwarded-for': '198.51.100.9, 203.0.113.10, 10.0.0.2' }), {
        trustedCidrs: ['10.0.0.0/8'],
      }),
    ).toBe('203.0.113.10');
  });

  it('falls back to x-real-ip when X-Forwarded-For is absent', () => {
    expect(publicClientAddress(headers({ 'x-real-ip': '203.0.113.20' }))).toBe('203.0.113.20');
  });

  it('uses the closest hop when every forwarded address is trusted', () => {
    const trustedCidrs = ['10.0.0.0/8', '198.51.100.0/24'];
    const first = publicClientAddress(
      headers({ 'x-forwarded-for': '198.51.100.1, 10.0.0.2, 10.0.0.3' }),
      { trustedCidrs },
    );
    const rotated = publicClientAddress(
      headers({ 'x-forwarded-for': '198.51.100.99, 10.0.0.2, 10.0.0.3' }),
      { trustedCidrs },
    );
    expect(first).toBe('10.0.0.3');
    expect(rotated).toBe(first);
  });
});
