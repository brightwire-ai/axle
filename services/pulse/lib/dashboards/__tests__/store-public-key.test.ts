import { describe, expect, it } from 'vitest';
import { isValidShareToken, privateKey, publicKey, sharedKey } from '@/lib/dashboards/store';

describe('dashboard store keys', () => {
  it('publicKey nests under dashboards/public/<token>.json', () => {
    expect(publicKey('AbC_def-0123456789xyz')).toBe('dashboards/public/AbC_def-0123456789xyz.json');
  });

  it('publicKey rejects path-traversal / malformed tokens', () => {
    expect(() => publicKey('../shared/finance/fleet-cost-overview')).toThrow(/invalid share token/);
    expect(() => publicKey('short')).toThrow(/invalid share token/);
    expect(() => publicKey('has/slash/inside-token-1234')).toThrow(/invalid share token/);
    expect(isValidShareToken('AbC_def-0123456789xyz')).toBe(true);
    expect(isValidShareToken('../evil')).toBe(false);
  });

  it('shared/private keys unchanged', () => {
    expect(sharedKey('ops', 'board-1')).toBe('dashboards/shared/ops/board-1.json');
    expect(privateKey('sub123', 'ops', 'mine')).toBe('dashboards/private/sub123/ops/mine.json');
  });
});
