/**
 * Issue #2296 repro tests for RootLayout:
 * - R1: No runtime fetch to fonts.googleapis.com / fonts.gstatic.com; bundle Material Symbols locally.
 * - R7: Move themeColor out of generateMetadata() into generateViewport() (Next 16 Viewport API).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const REPO = process.cwd();

vi.mock('next/font/google', () => ({
  Manrope: () => ({ variable: '--font-manrope' }),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
}));
vi.mock('@/lib/auth', () => ({
  auth: async () => null,
}));
vi.mock('@/lib/brand/remote', () => ({
  loadBrandAsync: async () => ({
    slug: 'acme',
    displayName: 'Acme Corp',
    usedDefaults: false,
    logoSrc: '/brand-icon.png',
    cssVars: { '--color-brand-purple': '#123456' },
  }),
}));

describe('RootLayout runtime font and viewport contract (#2296 R1, R7)', () => {
  it('R1: makes no runtime request to fonts.googleapis.com or fonts.gstatic.com and bundles Material Symbols', () => {
    const src = readFileSync(join(REPO, 'app/layout.tsx'), 'utf8');
    expect(src).not.toContain('fonts.googleapis.com');
    expect(src).not.toContain('fonts.gstatic.com');
    expect(src).toMatch(/material-symbols\/outlined\.css/);
  });

  it('R7: exports generateViewport() with themeColor and omits themeColor from generateMetadata()', async () => {
    const mod = (await import('../layout')) as Record<string, unknown>;
    expect(typeof mod.generateMetadata).toBe('function');
    expect(typeof mod.generateViewport).toBe('function');

    const metadata = await (mod.generateMetadata as () => Promise<Record<string, unknown>>)();
    expect(metadata).not.toHaveProperty('themeColor');

    const viewport = await (mod.generateViewport as () => Promise<Record<string, unknown>>)();
    expect(viewport).toEqual({ themeColor: '#123456' });
  });
});
