/**
 * Layout/public contract: force-dynamic + BrandStyle injection + no auth on public.
 * Source-level guards (no full Next render in unit env).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = process.cwd();

describe('layout brand injection contract', () => {
  it('root layout is force-dynamic and injects BrandStyle after globals', () => {
    const src = readFileSync(join(REPO, 'app/layout.tsx'), 'utf8');
    expect(src).toMatch(/export const dynamic\s*=\s*["']force-dynamic["']/);
    expect(src).toMatch(/import\s+.*BrandStyle.*from\s+["']@\/lib\/brand["']/);
    expect(src).toMatch(/import\s+.*loadBrandAsync.*from\s+["']@\/lib\/brand\/remote["']/);
    expect(src).toContain("import './globals.css'");
    // BrandStyle appears in the head region after globals import (runtime cascade)
    expect(src).toContain('<BrandStyle brand={brand} />');
    expect(src).toContain('await loadBrandAsync()');
    // Public branch stays session-free
    expect(src).toMatch(/isPublic\s*\?/);
    expect(src).toContain('SessionProvider');
  });

  it('public dashboard page keeps noindex and force-dynamic', () => {
    const src = readFileSync(join(REPO, 'app/public/d/[token]/page.tsx'), 'utf8');
    expect(src).toMatch(/export const dynamic\s*=\s*["']force-dynamic["']/);
    expect(src).toMatch(/robots:\s*\{\s*index:\s*false/);
    // Must not import auth
    expect(src).not.toMatch(/from\s+['"]@\/lib\/auth['"]/);
  });

  it('sidebar consumes runtime brand logo injection', () => {
    const src = readFileSync(join(REPO, 'components/sidebar.tsx'), 'utf8');
    expect(src).toContain('brandLogo');
    expect(src).toContain('__PULSE');
    expect(src).toContain('ClientLogo');
  });

  it('globals.css mirrors brand tokens on :root for cascade', () => {
    const src = readFileSync(join(REPO, 'app/globals.css'), 'utf8');
    expect(src).toContain(':root');
    expect(src).toContain('--color-brand-purple:');
    // status colors not mirrored as override targets in the brand block note
    expect(src).toMatch(/Status colors stay semantic/i);
  });
});
