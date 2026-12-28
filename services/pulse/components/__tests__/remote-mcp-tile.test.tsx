import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { IntegrationsPanel } from '@/components/integrations-panel';
import { RemoteMcpTileView } from '@/components/remote-mcp-tile';
import {
  defaultSelectedReadOnlyTools,
  REMOTE_MCP_PRESETS,
  type RemoteMcpConnector,
  type RemoteMcpDiscoverResult,
  scrubRemoteMcpError,
  validateRemoteMcpInput,
} from '@/lib/integrations/remote-mcp';

const SAMPLE_CONNECTOR: RemoteMcpConnector = {
  id: 'rmcp_0123456789abcdef',
  slug: 'acme',
  name: 'linear-ro',
  url: 'https://mcp.linear.app/mcp',
  host: 'mcp.linear.app',
  authType: 'bearer',
  hasSecret: true,
  mode: 'read-only',
  allowedTools: ['list_issues'],
  allowedPersonas: ['main'],
  discoveredTools: [
    { name: 'list_issues', description: 'List issues', readOnly: true },
    { name: 'delete_issue', description: 'Delete an issue', readOnly: false },
  ],
  status: 'active',
};

const SAMPLE_DISCOVER: RemoteMcpDiscoverResult = {
  url: 'https://mcp.linear.app/mcp',
  host: 'mcp.linear.app',
  hostAllowed: false,
  requiresAuth: false,
  authHint: { type: 'bearer', axleObserverConsentUrl: null, oauthResource: null },
  tools: [
    { name: 'list_issues', description: 'List issues', readOnly: true },
    { name: 'delete_issue', description: 'Delete an issue', readOnly: false },
  ],
  readOnlyCount: 1,
  writeCount: 1,
};

describe('RemoteMcpTileView & helpers', () => {
  it('validates connector inputs and scrubs bearer tokens from error messages', () => {
    expect(
      validateRemoteMcpInput({
        name: 'linear-ro',
        url: 'https://mcp.linear.app/mcp',
        authType: 'bearer',
        bearerToken: 'a'.repeat(10),
      }),
    ).toBeNull();
    expect(
      validateRemoteMcpInput({
        name: 'X',
        url: 'https://mcp.linear.app/mcp',
        authType: 'none',
      }),
    ).toMatch(/lowercase/i);
    expect(
      validateRemoteMcpInput({
        name: 'linear-ro',
        url: 'http://mcp.linear.app/mcp',
        authType: 'none',
      }),
    ).toMatch(/https/i);
    expect(
      validateRemoteMcpInput({
        name: 'linear-ro',
        url: 'https://mcp.linear.app/mcp',
        authType: 'bearer',
        bearerToken: '',
      }),
    ).toMatch(/bearer token/i);

    const sampleVal = 'x'.repeat(16);
    expect(scrubRemoteMcpError(`upstream rejected Bearer ${sampleVal}`)).not.toContain(sampleVal);
    expect(defaultSelectedReadOnlyTools(SAMPLE_DISCOVER.tools)).toEqual(['list_issues']);
    expect(REMOTE_MCP_PRESETS.some((p) => p.id === 'axle-hub')).toBe(true);
  });

  it('renders feature-off notice when remoteMcp is disabled', () => {
    const html = renderToStaticMarkup(
      createElement(RemoteMcpTileView, {
        enabled: false,
        loading: false,
        connectors: [],
        isAdmin: true,
      }),
    );
    expect(html).toContain('Remote MCP servers are turned off');
    expect(html).not.toContain('Add MCP Server');
  });

  it('renders connected servers, status badges, and hides mutating buttons for viewers', () => {
    const adminHtml = renderToStaticMarkup(
      createElement(RemoteMcpTileView, {
        enabled: true,
        loading: false,
        connectors: [SAMPLE_CONNECTOR],
        isAdmin: true,
      }),
    );
    expect(adminHtml).toContain('linear-ro');
    expect(adminHtml).toContain('1 connected');
    expect(adminHtml).toContain('Add MCP Server');
    expect(adminHtml).toContain('Manage tools');
    expect(adminHtml).toContain('Disconnect');

    const viewerHtml = renderToStaticMarkup(
      createElement(RemoteMcpTileView, {
        enabled: true,
        loading: false,
        connectors: [SAMPLE_CONNECTOR],
        isAdmin: false,
      }),
    );
    expect(viewerHtml).toContain('linear-ro');
    expect(viewerHtml).not.toContain('Add MCP Server');
    expect(viewerHtml).not.toContain('Disconnect');
    expect(viewerHtml).not.toContain('Manage tools');
  });

  it('renders the Add MCP Server form with uncontrolled password input and read-only tool checklist', () => {
    const html = renderToStaticMarkup(
      createElement(RemoteMcpTileView, {
        enabled: true,
        loading: false,
        connectors: [],
        isAdmin: true,
        adding: true,
        draftName: 'linear-ro',
        draftUrl: 'https://mcp.linear.app/mcp',
        draftAuthType: 'bearer',
        discoverResult: SAMPLE_DISCOVER,
        selectedTools: ['list_issues'],
      }),
    );
    expect(html).toContain('Add Remote MCP Server');
    expect(html).toContain('type="password"');
    expect(html).toContain('data-1p-ignore="true"');
    expect(html).toContain('Requires Hub Admin approval');
    expect(html).toContain('list_issues');
    expect(html).toContain('write (blocked)');
  });

  it('mounts RemoteMcpTile in IntegrationsPanel for spoke mode only', () => {
    const spokeHtml = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: true,
        controlApiConfigured: false,
        showMercury: true,
      }),
    );
    expect(spokeHtml).toContain('data-integration="remote-mcp"');

    const hubHtml = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: true,
        controlApiConfigured: false,
        showMercury: false,
      }),
    );
    expect(hubHtml).not.toContain('data-integration="remote-mcp"');
  });

  it('renders Authenticate in browser for oauth2 and Reconnect for needs_reauth connectors', () => {
    const oauthHtml = renderToStaticMarkup(
      createElement(RemoteMcpTileView, {
        enabled: true,
        loading: false,
        connectors: [{ ...SAMPLE_CONNECTOR, authType: 'oauth2', status: 'needs_reauth' }],
        isAdmin: true,
        adding: true,
        draftName: 'linear-oauth',
        draftUrl: 'https://mcp.linear.app/mcp',
        draftAuthType: 'oauth2',
      }),
    );
    expect(oauthHtml).toContain('Authenticate in browser');
    expect(oauthHtml).toContain('Reconnect');
    expect(oauthHtml).toContain('needs sign-in');
  });
});
