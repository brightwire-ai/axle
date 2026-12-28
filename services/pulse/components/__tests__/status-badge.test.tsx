import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { badgeShortLabel, StatusBadge } from '../status-badge';

describe('StatusBadge long labels', () => {
  it('derives the narrow-screen label from the part before a colon, only for long labels', () => {
    expect(badgeShortLabel('Hard stop: the team is over its cap, LiteLLM refuses its calls')).toBe(
      'Hard stop',
    );
    expect(badgeShortLabel('Soft alert reached')).toBeNull();
    expect(badgeShortLabel('A long label without any colon in it')).toBeNull();
    expect(badgeShortLabel('Within budget', 'Within')).toBe('Within');
  });

  it('keeps the full text for screen readers and title, colour plus text', () => {
    const full = 'Hard stop: the team is over its cap, LiteLLM refuses its calls';
    const html = renderToStaticMarkup(<StatusBadge status="down" label={full} />);
    expect(html).toContain(`title="${full}"`);
    expect(html).toContain('<span aria-hidden="true" class="lg:hidden">Hard stop</span>');
    expect(html).toContain(`<span class="max-lg:sr-only">${full}</span>`);
    // Long labels may wrap, so the shape is a rounded rectangle at lg and up, and a pill only while the short label shows.
    expect(html).toMatch(/class="[^"]*rounded-md[^"]*max-lg:rounded-full/);
  });

  it('short labels stay a one-line pill with no extra markup', () => {
    const html = renderToStaticMarkup(<StatusBadge status="healthy" label="Within budget" />);
    expect(html).toContain('rounded-full');
    expect(html).toContain('whitespace-nowrap');
    expect(html).not.toContain('title=');
    expect(html).toMatch(/<\/span>Within budget<\/span>$/);
  });
});
