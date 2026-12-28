import { describe, expect, it } from 'vitest';
import {
  firstHeading,
  renderWikiMarkdown,
  splitFrontMatter,
  titleFromPath,
  wikiTitle,
} from '../wiki/markdown';

describe('wiki titles', () => {
  it('prefers front matter title, then the first # heading, then the file name', () => {
    expect(
      wikiTitle(
        'index.md',
        '---\ntitle: Overview & priorities\nsidebar_position: 1\n---\n\n# Example — state\n',
      ),
    ).toBe('Overview & priorities');
    expect(wikiTitle('customers.md', 'Intro\n\n## Sub\n\n# Customers & pipeline\n')).toBe(
      'Customers & pipeline',
    );
    expect(wikiTitle('go-to-market.md', 'no heading here')).toBe('Go to market');
    expect(wikiTitle('what_changed.md', '')).toBe('What changed');
  });
  it('ignores headings inside code fences', () => {
    expect(firstHeading('```\n# not a title\n```\n# Real\n')).toBe('Real');
  });
  it('reads sidebar_position and strips the front matter from the body', () => {
    const { frontMatter, body } = splitFrontMatter(
      '---\ntitle: "Tools we use"\nsidebar_position: 9\n---\n# Tools\n',
    );
    expect(frontMatter).toEqual({ title: 'Tools we use', sidebarPosition: 9 });
    expect(body).toBe('# Tools\n');
    expect(splitFrontMatter('# No front matter').frontMatter).toEqual({});
  });
  it('titleFromPath uses the base name', () => {
    expect(titleFromPath('sales/price-list.md')).toBe('Price list');
  });
});

describe('wiki markdown sanitization', () => {
  const render = (src: string, page = 'index.md') => renderWikiMarkdown(src, page);

  it('renders ordinary markdown', () => {
    const html = render(
      '---\ntitle: T\n---\n# Heading\n\n- one\n- **two**\n\n| a | b |\n|---|---|\n| 1 | 2 |\n',
    );
    expect(html).toContain('<h1>Heading</h1>');
    expect(html).toContain('<strong>two</strong>');
    expect(html).toContain('<table>');
    expect(html).not.toContain('title: T');
  });
  it('escapes raw HTML: no script, no event handlers, no iframes', () => {
    const html = render(
      '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<iframe src="https://evil.test"></iframe>\n\nText <b onmouseover=alert(1)>x</b>',
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/<b /i);
    expect(html).toContain('&lt;script&gt;');
  });
  it('drops javascript:, data:, vbscript: and file: links and keeps their text', () => {
    const html = render(
      '[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](data:text/html;base64,PHNjcmlwdD4=) [d](vbscript:x) [e](file:///etc/passwd) [f](ftp://x.test)',
    );
    // Rejected links stay inert text: no anchor, no href.
    expect(html).not.toMatch(/<a\b/i);
    expect(html).not.toMatch(/href=/i);
    for (const t of ['a', 'b', 'c', 'd', 'e', 'f']) expect(html).toContain(t);
  });
  it('opens external links in a new tab with rel=noopener', () => {
    const html = render(
      '[site](https://example.test/x) and https://auto.example.test and [mail](mailto:team@example.test)',
    );
    expect(html).toContain(
      '<a href="https://example.test/x" target="_blank" rel="noopener noreferrer">site</a>',
    );
    expect(html).toContain(
      'href="https://auto.example.test" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).toContain(
      'href="mailto:team@example.test" target="_blank" rel="noopener noreferrer"',
    );
  });
  it('rewrites relative .md links to /wiki and drops other relative links', () => {
    const html = render(
      '[c](customers.md) [p](./people.md#owners) [up](../outside.md) [r](README) [img](logo.png) [anchor](#sources)',
      'index.md',
    );
    expect(html).toContain('<a href="/wiki/customers">c</a>');
    expect(html).toContain('<a href="/wiki/people#owners">p</a>');
    expect(html).toContain('<a href="#sources">anchor</a>');
    expect(html).not.toContain('outside.md');
    expect(html).not.toContain('href="README"');
    expect(html).not.toContain('logo.png');
    expect(html).toContain('up');
  });
  it('keeps https images only; others become their alt text', () => {
    const html = render(
      '![chart](https://img.example.test/c.png) ![local](assets/x.png) ![js](javascript:alert(1)) ![http](http://img.example.test/a.png)',
    );
    expect(html).toContain('src="https://img.example.test/c.png"');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).not.toContain('assets/x.png');
    expect(html).not.toContain('http://img.example.test');
    expect(html).not.toMatch(/src="(?!https:)/i);
    expect(html.match(/<img\b/g)?.length).toBe(1);
    expect(html).toContain('local');
  });
  it('escapes attribute breakouts in link URLs', () => {
    const html = render('[x](https://example.test/"onmouseover="alert(1))');
    expect(html).not.toMatch(/"\s*onmouseover=/i);
  });
});
