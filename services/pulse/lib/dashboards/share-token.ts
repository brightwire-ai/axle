import { randomBytes } from 'node:crypto';

/**
 * Mint a 128-bit url-safe share token.
 * randomBytes(18) → 24 base64url chars → matches ^[A-Za-z0-9_-]{20,64}$.
 * Pure (no auth/next imports) so it is safe to unit-test and reuse.
 */
export function mintShareToken(): string {
  return randomBytes(18).toString('base64url');
}
