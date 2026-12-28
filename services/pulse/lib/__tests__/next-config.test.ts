import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

describe('pulse next config', () => {
  it('skips the trailing-slash redirect so edge-rewritten kiosk roots serve instead of 308 -> 404', () => {
    expect(nextConfig.skipTrailingSlashRedirect).toBe(true);
  });
});
