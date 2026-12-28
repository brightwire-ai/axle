import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  OBSERVER_CONFIG_REPOS_SCOPES,
  OBSERVER_DEFAULT_SCOPES,
} from '../../../lib/hub/observer-tokens';
import { ObserverTokensTile, observerTokensTileCopy } from '../observer-tokens-tile';

describe('ObserverTokensTile', () => {
  it('renders the Read-only Axle MCP tokens section with initial loading state', () => {
    const html = renderToStaticMarkup(
      createElement(ObserverTokensTile, { mcpUrl: 'https://mcp.example.com/mcp' }),
    );
    expect(html).toContain('Read-only Axle MCP tokens');
    expect(html).toContain('axo_');
    expect(html).toContain('Loading read-only MCP tokens');
  });

  it('keeps Config & repos only preset free of requests:read and observer:handoff', () => {
    expect(OBSERVER_CONFIG_REPOS_SCOPES).toEqual([
      'fleet:read',
      'diagnostics:read',
      'releases:read',
      'repos:read',
    ]);
    expect(OBSERVER_CONFIG_REPOS_SCOPES).not.toContain('requests:read');
    expect(OBSERVER_CONFIG_REPOS_SCOPES).not.toContain('observer:handoff');
    expect(OBSERVER_DEFAULT_SCOPES).toContain('requests:read');
  });

  it('switches tile copy away from strict read-only when testbed write scopes are enabled', () => {
    const readOnly = observerTokensTileCopy(false);
    expect(readOnly.heading).toBe('Read-only Axle MCP tokens');
    expect(readOnly.submitLabel).toBe('Mint read-only token');
    expect(readOnly.subtitleSuffix).toContain('Zero writes');

    const scoped = observerTokensTileCopy(true);
    expect(scoped.heading).toBe('Scoped Axle MCP tokens');
    expect(scoped.submitLabel).toBe('Mint scoped token');
    expect(scoped.presetLegend).toBe('Base read scope preset');
    expect(scoped.subtitleSuffix).not.toContain('Zero writes');
    expect(scoped.subtitleSuffix).toContain('opt-in below');
  });
});
