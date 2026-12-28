// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublishRunnerAppStatus } from '@/lib/publish-runner-app';
import { PublishRunnerWizardCard } from '../publish-runner-wizard-card';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<PublishRunnerAppStatus> = {}): PublishRunnerAppStatus {
  return {
    cloudProvider: 'azure',
    secretsConfigured: true,
    fleetConfigured: true,
    configuredPublishRunner: '',
    defaultOrg: 'example-org',
    step: 'not-started',
    secrets: {
      appId: {
        logicalName: 'platform--publish-runner--GITHUB_APP_ID',
        keyVaultName: 'platform--publish-runner--GITHUB-APP-ID',
        present: false,
        updatedAt: null,
      },
      privateKey: {
        logicalName: 'platform--publish-runner--GITHUB_APP_PRIVATE_KEY',
        keyVaultName: 'platform--publish-runner--GITHUB-APP-PRIVATE-KEY',
        present: false,
        updatedAt: null,
      },
      installId: {
        logicalName: 'platform--publish-runner--GITHUB_APP_INSTALL_ID',
        keyVaultName: 'platform--publish-runner--GITHUB-APP-INSTALL-ID',
        present: false,
        updatedAt: null,
      },
    },
    app: {
      id: null,
      slug: null,
      htmlUrl: null,
      installUrl: null,
      installationId: null,
    },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

describe('PublishRunnerWizardCard (#2607)', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('initiates manifest handshake with GitHub and passes validated actionUrl', async () => {
    const onNavigateForm = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          actionUrl: 'https://github.com/organizations/example-org/settings/apps/new?state=abc.def',
          manifest: '{"public":false}',
          redirectUrl: 'https://pulse.example.test/api/hub/github/publish-runner/callback',
          org: 'example-org',
          scope: 'repo',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    await act(async () => {
      root.render(
        createElement(PublishRunnerWizardCard, {
          status: makeStatus(),
          onNavigateForm,
        }),
      );
    });

    const form = container.querySelector('form');
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(onNavigateForm).toHaveBeenCalledTimes(1);
    expect(onNavigateForm.mock.calls[0][0].actionUrl).toBe(
      'https://github.com/organizations/example-org/settings/apps/new?state=abc.def',
    );
  });

  it('renders Install link, Discover button, and fleet opt-in link as wizard progresses', async () => {
    const createdStatus = makeStatus({
      step: 'app-created',
      secrets: {
        ...makeStatus().secrets,
        appId: { ...makeStatus().secrets.appId, present: true },
        privateKey: { ...makeStatus().secrets.privateKey, present: true },
      },
      app: {
        id: '123456',
        slug: 'example-runner',
        htmlUrl: 'https://github.com/apps/example-runner',
        installUrl: 'https://github.com/apps/example-runner/installations/new',
        installationId: null,
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          appId: '123456',
          appSlug: 'example-runner',
          installationId: '778899',
          accountLogin: 'example-org',
          repositorySelection: 'selected',
          secretsWritten: ['platform--publish-runner--GITHUB-APP-INSTALL-ID'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    await act(async () => {
      root.render(createElement(PublishRunnerWizardCard, { status: createdStatus }));
    });

    expect(container.textContent).toContain('Install GitHub App');
    const installLink = container.querySelector(
      'a[href="https://github.com/apps/example-runner/installations/new"]',
    );
    expect(installLink).not.toBeNull();

    const discoverBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Discover & save Installation ID'),
    );
    expect(discoverBtn).toBeDefined();
    await act(async () => {
      discoverBtn?.click();
    });
    await flush();

    expect(container.textContent).toContain('778899');
    expect(container.textContent).toContain('arc-runners');
    expect(container.textContent).toContain('GitHub Free orgs');
    expect(container.querySelector('a[href="#capability-publish-runner"]')).not.toBeNull();
  });
});
