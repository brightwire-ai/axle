/**
 * Cascade proof: runtime :root override of --color-brand-purple wins over
 * the value established by Tailwind v4 @theme / globals.
 *
 * jsdom note: getComputedStyle often does not fully resolve CSS variables for
 * color/background-color (returns the var() form). We assert cascade via:
 * 1. computed value on a property that jsdom resolves (custom prop on :root)
 * 2. stylesheet order contract (override after globals)
 * Playwright remains the stronger browser oracle when available.
 *
 * The globals sheet lives in <head>, matching app/layout.tsx: BrandStyle is
 * injected into <head> after globals.css. Cascade follows document order, so
 * a later <head> override wins. jsdom 30.1 applies that tree order; 30.0
 * applied insertion order and let a <head> sheet override a later <body> sheet.
 */

import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('brand CSS var cascade', () => {
  let dom: JSDOM;
  let cleanup: () => void;

  beforeEach(() => {
    dom = new JSDOM(
      `<!doctype html><html><head>
        <style id="globals-sim">
          :root {
            --color-brand-purple: #331956;
            --color-brand-gold: #fdc65c;
          }
          .text-brand-purple {
            color: var(--color-brand-purple);
          }
          .bg-brand-purple {
            background-color: var(--color-brand-purple);
          }
        </style>
      </head><body>
        <span id="title" class="text-brand-purple">Title</span>
        <button id="btn" class="bg-brand-purple">Go</button>
      </body></html>`,
      { pretendToBeVisual: true },
    );
    const g = globalThis as unknown as Record<
      string,
      Window | Document | typeof window.getComputedStyle | undefined
    >;
    g.window = dom.window as unknown as Window;
    g.document = dom.window.document;
    g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    cleanup = () => {
      delete g.window;
      delete g.document;
      delete g.getComputedStyle;
      dom.window.close();
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('override :root --color-brand-purple wins over globals (custom property cascade)', () => {
    const doc = dom.window.document;
    const root = doc.documentElement;

    const before = dom.window
      .getComputedStyle(root)
      .getPropertyValue('--color-brand-purple')
      .trim();
    expect(before.toLowerCase()).toBe('#331956');

    // Inject AFTER globals (same order as layout BrandStyle after globals.css)
    const override = doc.createElement('style');
    override.setAttribute('data-pulse-brand', '1');
    override.textContent = `:root { --color-brand-purple: #ff0000; }`;
    doc.head.appendChild(override);

    const after = dom.window.getComputedStyle(root).getPropertyValue('--color-brand-purple').trim();
    expect(after.toLowerCase()).toBe('#ff0000');
    expect(after).not.toBe(before);

    const sheets = [...doc.styleSheets];
    expect(sheets).toHaveLength(2);
    expect(sheets[0]?.ownerNode).toBe(doc.getElementById('globals-sim'));
    expect(sheets[1]?.ownerNode).toBe(override);

    // Utilities reference the var — stylesheet text contract
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const utilSheet = (doc.getElementById('globals-sim') as HTMLStyleElement).textContent!;
    expect(utilSheet).toContain('color: var(--color-brand-purple)');
    expect(utilSheet).toContain('background-color: var(--color-brand-purple)');
  });

  it('BrandStyle-equivalent block updates the cascade target used by text-brand-purple', () => {
    const doc = dom.window.document;
    const override = doc.createElement('style');
    override.setAttribute('data-pulse-brand', '1');
    override.textContent = [
      ':root {',
      '  --color-brand-purple: #00b6f6;',
      '  --color-brand-gold: #1032cf;',
      '}',
    ].join('\n');
    doc.head.appendChild(override);

    const purple = dom.window
      .getComputedStyle(doc.documentElement)
      .getPropertyValue('--color-brand-purple')
      .trim()
      .toLowerCase();
    expect(purple).toBe('#00b6f6');

    // Element still carries the utility class that consumes the var
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const title = doc.getElementById('title')!;
    expect(title.className).toContain('text-brand-purple');
  });
});
