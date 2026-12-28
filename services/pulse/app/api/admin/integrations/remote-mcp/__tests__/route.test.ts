import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requireRoleMock = vi.fn();
const humanAccessForMock = vi.fn();
const pulseModeMock = vi.fn(() => 'spoke');
const isFeatureEnabledMock = vi.fn(() => true);

vi.mock('@/app/api/admin/_guard', () => ({
  requireRole: (...args: unknown[]) => requireRoleMock(...args),
}));
vi.mock('@/lib/human/token', () => ({
  humanAccessFor: (...args: unknown[]) => humanAccessForMock(...args),
}));
vi.mock('@/lib/modules', () => ({
  pulseMode: () => pulseModeMock(),
  isFeatureEnabled: () => isFeatureEnabledMock(),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { slug: 'acme', publicUrl: 'https://pulse.acme.example' },
    controlApi: { url: 'http://control-api.test', token: 'svc-token' },
  }),
}));

import { DELETE, PATCH } from '../[id]/route';
import { POST as DISCOVER } from '../discover/route';
import { GET, POST } from '../route';

describe('Spoke Pulse Remote MCP BFF routes', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    requireRoleMock.mockReset();
    humanAccessForMock.mockReset();
    pulseModeMock.mockReturnValue('spoke');
    isFeatureEnabledMock.mockReturnValue(true);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('GET maps Control API 404 disabled to { enabled: false, connectors: [] } with Cache-Control: no-store', async () => {
    const prevTok = process.env.CONTROL_API_TOKEN;
    process.env.CONTROL_API_TOKEN = 'svc-token';
    try {
      requireRoleMock.mockResolvedValue({ user: { email: 'v@acme.example', roles: ['viewer'] } });
      humanAccessForMock.mockResolvedValue({ token: null, state: 'missing' });
      globalThis.fetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'remote MCP connectors are not enabled' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      ) as unknown as typeof fetch;

      const res = await GET();
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ enabled: false, connectors: [] });

      globalThis.fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              slug: 'acme',
              count: 1,
              connectors: [{ id: 'rmcp_0123456789abcdef', name: 'linear-ro' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ) as unknown as typeof fetch;
      const listRes = await GET();
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toEqual({
        enabled: true,
        connectors: [{ id: 'rmcp_0123456789abcdef', name: 'linear-ro' }],
      });
    } finally {
      if (prevTok === undefined) delete process.env.CONTROL_API_TOKEN;
      else process.env.CONTROL_API_TOKEN = prevTok;
    }
  });

  it('POST enforces same-origin JSON CSRF, spoke-admin group, forwards human token, and sets no-store', async () => {
    // Cross-origin refused 403.
    const badOriginReq = new Request(
      'https://pulse.acme.example/api/admin/integrations/remote-mcp',
      {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'linear-ro', url: 'https://mcp.linear.app/mcp' }),
      },
    );
    expect((await POST(badOriginReq)).status).toBe(403);

    // Admin without spoke-admin group -> 403.
    requireRoleMock.mockResolvedValue({ user: { email: 'a@acme.example', roles: ['admin'] } });
    const noGroupReq = new Request('https://pulse.acme.example/api/admin/integrations/remote-mcp', {
      method: 'POST',
      headers: { origin: 'https://pulse.acme.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'linear-ro', url: 'https://mcp.linear.app/mcp' }),
    });
    expect((await POST(noGroupReq)).status).toBe(403);

    // Valid spoke-admin create forwards Bearer human token and returns 201.
    requireRoleMock.mockResolvedValue({
      user: { email: 'lead@acme.example', roles: ['admin', 'spoke-admin'] },
    });
    humanAccessForMock.mockResolvedValue({ token: 'human-oidc-jwt', state: 'ok' });
    let capturedAuth = '';
    globalThis.fetch = vi.fn(async (_url, init) => {
      capturedAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      return new Response(
        JSON.stringify({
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
          discoveredTools: [],
          status: 'active',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const okReq = new Request('https://pulse.acme.example/api/admin/integrations/remote-mcp', {
      method: 'POST',
      headers: { origin: 'https://pulse.acme.example', 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'linear-ro',
        url: 'https://mcp.linear.app/mcp',
        authType: 'bearer',
        bearerToken: 'a'.repeat(12),
      }),
    });
    const res = await POST(okReq);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(capturedAuth).toBe('Bearer human-oidc-jwt');
  });

  it('POST /discover and PATCH/DELETE /[id] validate connector id and forward cleanly', async () => {
    requireRoleMock.mockResolvedValue({
      user: { email: 'lead@acme.example', roles: ['admin', 'spoke-admin'] },
    });
    humanAccessForMock.mockResolvedValue({ token: 'human-oidc-jwt', state: 'ok' });
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).endsWith('/discover')) {
        return new Response(
          JSON.stringify({
            url: 'https://mcp.linear.app/mcp',
            host: 'mcp.linear.app',
            hostAllowed: true,
            requiresAuth: false,
            authHint: { type: 'none', axleObserverConsentUrl: null, oauthResource: null },
            tools: [{ name: 'list_issues', description: 'List', readOnly: true }],
            readOnlyCount: 1,
            writeCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ id: 'rmcp_0123456789abcdef', deleted: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const discReq = new Request(
      'https://pulse.acme.example/api/admin/integrations/remote-mcp/discover',
      {
        method: 'POST',
        headers: { origin: 'https://pulse.acme.example', 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://mcp.linear.app/mcp' }),
      },
    );
    expect((await DISCOVER(discReq)).status).toBe(200);

    // Invalid connector id refused 400.
    const badPatch = new Request(
      'https://pulse.acme.example/api/admin/integrations/remote-mcp/bad',
      {
        method: 'PATCH',
        headers: { origin: 'https://pulse.acme.example', 'content-type': 'application/json' },
        body: JSON.stringify({ allowedTools: ['list_issues'] }),
      },
    );
    expect((await PATCH(badPatch, { params: Promise.resolve({ id: 'bad' }) })).status).toBe(400);

    const okDelete = new Request(
      'https://pulse.acme.example/api/admin/integrations/remote-mcp/rmcp_0123456789abcdef',
      {
        method: 'DELETE',
        headers: { origin: 'https://pulse.acme.example', 'content-type': 'application/json' },
      },
    );
    expect(
      (await DELETE(okDelete, { params: Promise.resolve({ id: 'rmcp_0123456789abcdef' }) })).status,
    ).toBe(200);
  });
});
