import { describe, expect, it } from 'vitest';
import { buildPwaManifest, shortInstallName } from '@/lib/pwa-manifest';

describe('shortInstallName', () => {
  it('keeps short names', () => {
    expect(shortInstallName('Sample')).toBe('Sample');
  });
  it('prefers first word when long', () => {
    expect(shortInstallName('Sample Incentive Energy')).toBe('Sample');
  });
  it('hard-truncates a single long token', () => {
    expect(shortInstallName('Supercalifragilistic')).toBe('Supercalifra');
  });
});

describe('buildPwaManifest', () => {
  it('uses PULSE_CLIENT_NAME', () => {
    const m = buildPwaManifest({
      NODE_ENV: 'test',
      PULSE_CLIENT_NAME: 'Sample Co',
      // force defaults path — no brand file
      PULSE_BRAND_PATH: '/nonexistent/brand.json',
    } as NodeJS.ProcessEnv);
    expect(m.name).toBe('Sample Co');
    // 12 chars fits Android soft cap as-is
    expect(m.short_name).toBe('Sample Co');
  });

  it('includes maskable icons', () => {
    const m = buildPwaManifest({
      NODE_ENV: 'test',
      PULSE_CLIENT_NAME: 'TENANT_B',
    } as NodeJS.ProcessEnv);
    expect(m.icons?.some((i) => String(i.purpose).includes('maskable'))).toBe(true);
  });
});
