import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { notConfiguredText, shortSha, TeamsTile } from '@/components/integrations-panel';
import { buildConfig } from '@/lib/config';
import {
  ControlApiClient,
  ControlApiError,
  normalizeTeamsPackage,
  type TeamsPackageMeta,
} from '@/lib/control-api';
import { isFeatureEnabled, isGatedPath } from '@/lib/modules';

const SHA = 'abc1234def5678abc1234def5678abc1234def56';
const PKG: TeamsPackageMeta = {
  configured: true,
  version: '2.0.0',
  filename: 'sample-teams-2.0.0.zip',
  sourceSha: SHA,
  sha256: 'b'.repeat(64),
  size: 17169,
  appName: 'Sample Agent',
  appId: null,
};

describe('integrations flag', () => {
  it('is off by default and gates the BFF prefix', () => {
    expect(isFeatureEnabled('integrations', {})).toBe(false);
    expect(isGatedPath('/api/admin/integrations/teams/package', {})).toBe(true);
    expect(isGatedPath('/api/admin/tenant', {})).toBe(false);
    expect(isGatedPath('/admin', {})).toBe(false);
    const on = { FEATURE_INTEGRATIONS: 'true' };
    expect(isFeatureEnabled('integrations', on)).toBe(true);
    expect(isGatedPath('/api/admin/integrations/teams/package', on)).toBe(false);
  });
  it('shows up in config features', () => {
    const base: Record<string, string> = {
      PULSE_TENANT_SLUG: 'sample',
      PULSE_CLIENT_NAME: 'Sample Co',
      PULSE_PROFILE: 'standard',
      PULSE_PUBLIC_URL: 'https://sample-pulse.example.test',
      KEYCLOAK_URL: 'https://auth.example.test',
      KEYCLOAK_REALM: 'client-sample',
      KEYCLOAK_CLIENT_ID: 'pulse',
      CONTROL_API_URL: 'http://control-api.platform.svc:8080',
      PULSE_DASHBOARDS_BUCKET: 'proj-sample-dashboards',
      PULSE_DATASETS_BUCKET: 'proj-sample-datasets',
      PULSE_DOCS_BUCKET: 'proj-sample-docs',
    };
    expect(buildConfig(base).features.integrations).toBe(false);
    expect(buildConfig({ ...base, FEATURE_INTEGRATIONS: 'true' }).features.integrations).toBe(true);
  });
});

describe('TeamsTile', () => {
  it('shows version, short fleet commit, download and the install steps for an admin', () => {
    const html = renderToStaticMarkup(<TeamsTile pkg={PKG} error={null} loading={false} isAdmin />);
    expect(html).toContain('Microsoft Teams');
    expect(html).toContain('configured');
    expect(html).toContain(
      'Package version <span class="font-mono">2.0.0</span> · from fleet commit',
    );
    expect(html).toContain('>abc1234<');
    expect(html).not.toContain(`disabled=""`);
    expect(html).toContain('Manage apps → Sample Agent → Update');
    expect(html).toContain('remove and re-add the app in each team');
    expect(html).toContain('Manage channel → Apps → Add → Sample Agent, then @mention it once');
    expect(html).toContain('Always download from here. Uploading an older zip downgrades the app.');
    expect(html).not.toContain('Only pulse-admin users can download');
  });

  it('disables download for a viewer with a hint', () => {
    const html = renderToStaticMarkup(
      <TeamsTile pkg={PKG} error={null} loading={false} isAdmin={false} />,
    );
    expect(html).toContain(`disabled=""`);
    expect(html).toContain('Only pulse-admin users can download the app.');
  });

  it('explains not configured in plain words', () => {
    const html = renderToStaticMarkup(
      <TeamsTile
        pkg={{ configured: false, reason: 'teams_disabled' }}
        error={null}
        loading={false}
        isAdmin
      />,
    );
    expect(html).toContain('not configured');
    expect(html).toContain('Microsoft Teams is turned off for this workspace.');
    expect(html).not.toContain('Download');
    expect(notConfiguredText('no_fleet_file')).toMatch(/not been set up/);
    expect(notConfiguredText('no_app_id')).toMatch(/not been registered/);
    expect(notConfiguredText(null)).toMatch(/not set up/);
    expect(shortSha(SHA)).toBe('abc1234');
  });
});

describe('ControlApiClient Teams package', () => {
  const client = (fetchImpl: typeof fetch) =>
    new ControlApiClient({ baseUrl: 'http://c', slug: 'sample', token: 'axt_t', fetchImpl });

  it('meta call drops any zip and sends no on-behalf-of header', async () => {
    const fetchImpl = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      // biome-ignore lint/correctness/noUnsafeOptionalChaining: optional chain is existing behavior
      expect((init?.headers as Record<string, string>)['x-axle-on-behalf-of']).toBeUndefined();
      return new Response(JSON.stringify({ ...PKG, zipBase64: 'UEsDBA==' }), { status: 200 });
    }) as unknown as typeof fetch;
    const m = await client(fetchImpl).getTeamsPackageMeta();
    expect(m).toMatchObject({ configured: true, version: '2.0.0' });
    expect((m as { zipBase64?: string }).zipBase64).toBeUndefined();
  });

  it('full call strips newlines from the on-behalf-of header', async () => {
    const fetchImpl = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      // biome-ignore lint/correctness/noUnsafeOptionalChaining: optional chain is existing behavior
      expect((init?.headers as Record<string, string>)['x-axle-on-behalf-of']).toBe(
        'a@b.testX-Evil: 1',
      );
      return new Response(JSON.stringify({ ...PKG, zipBase64: 'UEsDBA==' }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = await client(fetchImpl).getTeamsPackage({ onBehalfOf: 'a@b.test\r\nX-Evil: 1' });
    expect(p.zipBase64).toBe('UEsDBA==');
  });

  it('keeps the parsed error body on ControlApiError', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'invalid_manifest', errors: ['x'] }), { status: 422 }),
    ) as unknown as typeof fetch;
    const err = await client(fetchImpl)
      .getTeamsPackage()
      .catch((e) => e);
    expect(err).toBeInstanceOf(ControlApiError);
    expect(err.status).toBe(422);
    expect(err.body).toEqual({ error: 'invalid_manifest', errors: ['x'] });
  });

  it('rejects a configured answer without the fields Pulse shows', () => {
    expect(() =>
      normalizeTeamsPackage({ configured: true, version: '2.0.0' }, '/p', false),
    ).toThrow(ControlApiError);
    expect(() => normalizeTeamsPackage({ ...PKG }, '/p', true)).toThrow(/no zip/);
    expect(normalizeTeamsPackage({ configured: false, reason: 'weird' }, '/p', false)).toEqual({
      configured: false,
      reason: null,
    });
  });
});
