// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubChannelsView } from '@/components/hub/channels-view';
import { TeamsTile } from '@/components/integrations-panel';
import {
  buildHubTeamsTargets,
  HUB_TEAMS_PACKAGE_URL,
  teamsMetaUrl,
} from '@/lib/integrations/teams-targets';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = '0123456789abcdef0123456789abcdef01234567';
const HUB_META = {
  configured: true,
  version: '1.2.0',
  filename: 'hub-teams-1.2.0.zip',
  sourceSha: SHA,
  sha256: 'a'.repeat(64),
  size: 16000,
  appName: 'Hub Ops',
  appId: '11111111-2222-3333-4444-555555555555',
  channelReady: true,
};
const OPS_META = {
  configured: true,
  version: '2.1.0',
  filename: 'operations-teams-2.1.0.zip',
  sourceSha: SHA,
  sha256: 'b'.repeat(64),
  size: 17000,
  appName: 'Operations Bot',
  appId: '22222222-3333-4444-5555-666666666666',
  channelReady: false,
  channelNotice:
    'This package can be downloaded, but the spoke gateway has no Teams channel. Set the tenant teams answer, re-render, and confirm gateway.channels.msteams is enabled before installing the app.',
};

describe('buildHubTeamsTargets', () => {
  it('lists the hub first, then active spokes sorted by slug, skipping hub/decommissioned/invalid entries', () => {
    const targets = buildHubTeamsTargets('hub', [
      { slug: 'finance', displayName: 'Finance', profile: 'standard', status: 'active' },
      { slug: 'hub', displayName: 'Hub', profile: 'hub', status: 'active' },
      { slug: 'operations', displayName: 'Operations', profile: 'standard', status: 'active' },
      {
        slug: 'retired-spoke',
        displayName: 'Retired',
        profile: 'standard',
        status: 'decommissioned',
      },
      { slug: 'operations', displayName: 'Duplicate', profile: 'standard', status: 'active' },
      { slug: '../bad', displayName: 'Bad', profile: 'standard', status: 'active' },
      { slug: 'other-hub', displayName: 'Other Hub', profile: 'hub', status: 'active' },
    ]);

    expect(targets).toEqual([
      {
        slug: 'hub',
        label: 'Hub',
        kind: 'hub',
        packageUrl: HUB_TEAMS_PACKAGE_URL,
      },
      {
        slug: 'finance',
        label: 'Finance',
        kind: 'spoke',
        packageUrl: `${HUB_TEAMS_PACKAGE_URL}?slug=finance`,
      },
      {
        slug: 'operations',
        label: 'Operations',
        kind: 'spoke',
        packageUrl: `${HUB_TEAMS_PACKAGE_URL}?slug=operations`,
      },
    ]);
    expect(teamsMetaUrl(targets[0].packageUrl)).toBe(`${HUB_TEAMS_PACKAGE_URL}?meta=1`);
    expect(teamsMetaUrl(targets[1].packageUrl)).toBe(
      `${HUB_TEAMS_PACKAGE_URL}?slug=finance&meta=1`,
    );
  });

  it('still includes the hub tile when the spoke list is empty', () => {
    expect(buildHubTeamsTargets('hub', [])).toEqual([
      { slug: 'hub', label: 'Hub', kind: 'hub', packageUrl: HUB_TEAMS_PACKAGE_URL },
    ]);
  });
});

describe('TeamsTile version_bump_required presentation', () => {
  it('shows the version bump required badge and fleet hint callout', () => {
    const html = renderToStaticMarkup(
      createElement(TeamsTile, {
        pkg: null,
        error:
          'The Teams app changed since version 1.2.0 was built. Raise the version in fleet (hub/teams-app.yaml) before downloading this package.',
        errorCode: 'version_bump_required',
        loading: false,
        isAdmin: true,
        targetLabel: 'Hub',
        targetSlug: 'hub',
        targetKind: 'hub',
      }),
    );
    expect(html).toContain('Microsoft Teams · Hub');
    expect(html).toContain('version bump required');
    expect(html).toContain('Raise the version in fleet (hub/teams-app.yaml)');
    expect(html).toContain('role="alert"');
  });
});

describe('HubChannelsView multi-package Teams tiles and channel sections', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createObjectURLMock: ReturnType<typeof vi.fn>;
  let revokeObjectURLMock: ReturnType<typeof vi.fn>;
  const clickedDownloads: string[] = [];

  const targets = buildHubTeamsTargets('hub', [
    { slug: 'hub', displayName: 'Hub', profile: 'hub', status: 'active' },
    { slug: 'operations', displayName: 'Operations', profile: 'standard', status: 'active' },
    { slug: 'finance', displayName: 'Finance', profile: 'standard', status: 'active' },
  ]);

  const flush = async () => {
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    clickedDownloads.length = 0;

    createObjectURLMock = vi.fn(() => 'blob:mock-teams-zip');
    revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURLMock,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectURLMock,
    });

    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedDownloads.push(this.download);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const zipResponse = (filename: string) =>
    new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]), {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${filename}"`,
      },
    });

  it('renders hub + configured spoke + unconfigured spoke tiles and downloads both zips matching ?meta=1', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(String(url));
        if (url === `${HUB_TEAMS_PACKAGE_URL}?meta=1`) return json({ package: HUB_META });
        if (url === HUB_TEAMS_PACKAGE_URL) return zipResponse(HUB_META.filename);
        if (url === `${HUB_TEAMS_PACKAGE_URL}?slug=operations&meta=1`)
          return json({ package: OPS_META });
        if (url === `${HUB_TEAMS_PACKAGE_URL}?slug=operations`)
          return zipResponse(OPS_META.filename);
        if (url === `${HUB_TEAMS_PACKAGE_URL}?slug=finance&meta=1`)
          return json({ package: { configured: false, reason: 'no_fleet_file' } });
        return json({ permissions: { configured: false, reason: 'no_manifest' } });
      }),
    );

    await act(async () => {
      root.render(
        createElement(HubChannelsView, {
          isAdmin: true,
          integrationsEnabled: true,
          controlApiConfigured: true,
          teamsTargets: targets,
        }),
      );
    });
    await flush();

    const hubTile = container.querySelector('[data-teams-slug="hub"]') as HTMLElement;
    const opsTile = container.querySelector('[data-teams-slug="operations"]') as HTMLElement;
    const finTile = container.querySelector('[data-teams-slug="finance"]') as HTMLElement;
    expect(hubTile).not.toBeNull();
    expect(opsTile).not.toBeNull();
    expect(finTile).not.toBeNull();

    // Hub tile
    expect(hubTile.textContent).toContain('Microsoft Teams · Hub');
    expect(hubTile.textContent).toContain('Hub Ops');
    expect(hubTile.textContent).toContain('1.2.0');
    expect(hubTile.textContent).toContain('configured');

    // Configured spoke tile (with channelReady: false)
    expect(opsTile.textContent).toContain('Microsoft Teams · Operations');
    expect(opsTile.textContent).toContain('Operations Bot');
    expect(opsTile.textContent).toContain('2.1.0');
    expect(opsTile.textContent).toContain('channel off');
    expect(opsTile.textContent).toContain('spoke gateway has no Teams channel');

    // Unconfigured spoke tile (no teams-app.yaml)
    expect(finTile.textContent).toContain('Microsoft Teams · Finance');
    expect(finTile.textContent).toContain('not configured');
    expect(finTile.textContent).toContain(
      'Microsoft Teams has not been set up for this workspace yet.',
    );
    expect(finTile.querySelector('button')).toBeNull();

    // Download hub zip and spoke zip independently
    await act(async () => {
      (hubTile.querySelector('button') as HTMLButtonElement).click();
    });
    await flush();
    expect(hubTile.textContent).toContain(`Downloaded ${HUB_META.filename}.`);

    await act(async () => {
      (opsTile.querySelector('button') as HTMLButtonElement).click();
    });
    await flush();
    expect(opsTile.textContent).toContain(`Downloaded ${OPS_META.filename}.`);

    expect(clickedDownloads).toEqual([HUB_META.filename, OPS_META.filename]);
    expect(calls).toContain(HUB_TEAMS_PACKAGE_URL);
    expect(calls).toContain(`${HUB_TEAMS_PACKAGE_URL}?slug=operations`);
  });

  it('isolates 409 version_bump_required to its own tile without blocking other tiles', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === `${HUB_TEAMS_PACKAGE_URL}?meta=1`) {
          return json(
            {
              error: 'version_bump_required',
              version: '1.2.0',
              fleetPath: 'hub/teams-app.yaml',
              message:
                'The Teams app changed since version 1.2.0 was built. Raise the version in fleet (hub/teams-app.yaml) before downloading this package.',
            },
            409,
          );
        }
        if (url === `${HUB_TEAMS_PACKAGE_URL}?slug=operations&meta=1`)
          return json({ package: OPS_META });
        if (url === `${HUB_TEAMS_PACKAGE_URL}?slug=operations`)
          return zipResponse(OPS_META.filename);
        if (url === `${HUB_TEAMS_PACKAGE_URL}?slug=finance&meta=1`)
          return json({ package: { configured: false, reason: 'no_fleet_file' } });
        return json({ permissions: { configured: false, reason: 'no_manifest' } });
      }),
    );

    await act(async () => {
      root.render(
        createElement(HubChannelsView, {
          isAdmin: true,
          integrationsEnabled: true,
          controlApiConfigured: true,
          teamsTargets: targets,
        }),
      );
    });
    await flush();

    const hubTile = container.querySelector('[data-teams-slug="hub"]') as HTMLElement;
    const opsTile = container.querySelector('[data-teams-slug="operations"]') as HTMLElement;
    const finTile = container.querySelector('[data-teams-slug="finance"]') as HTMLElement;

    // Hub tile surfaces the 409 hint
    expect(hubTile.textContent).toContain('version bump required');
    expect(hubTile.textContent).toContain('Raise the version in fleet (hub/teams-app.yaml)');
    expect(hubTile.querySelector('[role="alert"]')).not.toBeNull();

    // Spoke tiles are NOT blocked and operations can still download
    expect(opsTile.textContent).toContain('Operations Bot');
    expect(opsTile.textContent).toContain('2.1.0');
    await act(async () => {
      (opsTile.querySelector('button') as HTMLButtonElement).click();
    });
    await flush();
    expect(opsTile.textContent).toContain(`Downloaded ${OPS_META.filename}.`);
    expect(clickedDownloads).toEqual([OPS_META.filename]);

    // Finance tile still renders its not configured reason
    expect(finTile.textContent).toContain('not configured');
  });

  it('surfaces 409 version_bump_required hint when it occurs on clicking Download', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === `${HUB_TEAMS_PACKAGE_URL}?meta=1`) return json({ package: HUB_META });
        if (url === HUB_TEAMS_PACKAGE_URL) {
          return json(
            {
              error: 'version_bump_required',
              version: '1.2.0',
              fleetPath: 'hub/teams-app.yaml',
              message:
                'The Teams app changed since version 1.2.0 was built. Raise the version in fleet (hub/teams-app.yaml) before downloading this package.',
            },
            409,
          );
        }
        return json({ permissions: { configured: false, reason: 'no_manifest' } });
      }),
    );

    await act(async () => {
      root.render(
        createElement(HubChannelsView, {
          isAdmin: true,
          integrationsEnabled: true,
          controlApiConfigured: true,
          teamsTargets: [targets[0]],
        }),
      );
    });
    await flush();

    const hubTile = container.querySelector('[data-teams-slug="hub"]') as HTMLElement;
    await act(async () => {
      (hubTile.querySelector('button') as HTMLButtonElement).click();
    });
    await flush();

    const alert = hubTile.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Raise the version in fleet (hub/teams-app.yaml)');
  });

  it('shows the roster error alert while still rendering the hub Teams tile', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === `${HUB_TEAMS_PACKAGE_URL}?meta=1`) return json({ package: HUB_META });
        return json({ error: 'unexpected' }, 404);
      }),
    );

    await act(async () => {
      root.render(
        createElement(HubChannelsView, {
          isAdmin: true,
          integrationsEnabled: true,
          controlApiConfigured: true,
          teamsTargets: [targets[0]],
          rosterError: 'Not available: tenants read failed (503).',
        }),
      );
    });
    await flush();

    const teamsSection = container.querySelector('[data-channel-section="teams"]') as HTMLElement;
    const alert = teamsSection.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain(
      'Could not list spoke Teams packages: Not available: tenants read failed (503).',
    );
    expect(teamsSection.querySelector('[data-teams-slug="hub"]')).not.toBeNull();
  });

  it('renders a not-configured Teams card without fetching when integrations are disabled', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        createElement(HubChannelsView, {
          isAdmin: true,
          integrationsEnabled: false,
          controlApiConfigured: true,
          teamsTargets: targets,
        }),
      );
    });
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    const teamsSection = container.querySelector('[data-channel-section="teams"]') as HTMLElement;
    expect(teamsSection.textContent).toContain('not configured');
    expect(teamsSection.textContent).toContain('integrations feature is turned off');
    expect(teamsSection.querySelector('[data-teams-slug="hub"]')).toBeNull();
  });

  it('renders Mattermost and Slack as not configured by default and configured with safe https links only', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(HubChannelsView, {
        isAdmin: true,
        integrationsEnabled: false,
        controlApiConfigured: true,
        teamsTargets: [],
      }),
    );
    expect(emptyHtml).toContain('data-channel="mattermost"');
    expect(emptyHtml).toContain('Mattermost is not configured for this hub yet.');
    expect(emptyHtml).toContain('data-channel="slack"');
    expect(emptyHtml).toContain('Slack is not configured for this hub yet.');

    const configuredHtml = renderToStaticMarkup(
      createElement(HubChannelsView, {
        isAdmin: true,
        integrationsEnabled: false,
        controlApiConfigured: true,
        teamsTargets: [],
        mattermostUrl: 'https://mattermost.example.test',
        slackUrl: 'javascript:alert(1)',
      }),
    );
    expect(configuredHtml).toContain('href="https://mattermost.example.test/"');
    expect(configuredHtml).toContain('Open Mattermost');
    expect(configuredHtml).toContain('Mattermost is configured for this hub.');
    expect(configuredHtml).not.toContain('javascript:');
    expect(configuredHtml).toContain('Slack is not configured for this hub yet.');
  });
});
