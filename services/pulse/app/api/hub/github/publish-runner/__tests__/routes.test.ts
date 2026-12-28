import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_SECRET = `pulse-test-secret-${'s'.repeat(24)}`;

const mocks = vi.hoisted(() => ({
  pulseMode: vi.fn(() => 'hub'),
  requireRole: vi.fn(async () => ({
    user: { id: 'hub-admin-1', email: 'admin@example.test', roles: ['pulse-admin'] },
  })),
  getHumanAccess: vi.fn(async () => ({ token: 'human-jwt', state: 'active' })),
  getConfig: vi.fn(() => ({ tenant: { publicUrl: 'https://pulse.example.test' } })),
  authSecret: vi.fn(() => `pulse-test-secret-${'s'.repeat(24)}`),
  convertHubPublishRunnerManifest: vi.fn(async () => ({
    ok: true as const,
    data: {
      appId: '123456',
      appSlug: 'example-runner',
      htmlUrl: 'https://github.com/apps/example-runner',
      installUrl: 'https://github.com/apps/example-runner/installations/new',
      secretsWritten: [
        'platform--publish-runner--GITHUB-APP-ID',
        'platform--publish-runner--GITHUB-APP-PRIVATE-KEY',
      ],
    },
  })),
  discoverHubPublishRunnerInstallation: vi.fn(async () => ({
    ok: true as const,
    data: {
      appId: '123456',
      appSlug: 'example-runner',
      installationId: '778899',
      accountLogin: 'example-org',
      repositorySelection: 'selected',
      secretsWritten: ['platform--publish-runner--GITHUB-APP-INSTALL-ID'],
    },
  })),
  loadHubPublishRunnerStatus: vi.fn(async () => ({
    ok: true as const,
    data: { step: 'not-started' },
  })),
}));

vi.mock('@/lib/modules', () => ({ pulseMode: mocks.pulseMode }));
vi.mock('@/app/api/admin/_guard', () => ({ requireRole: mocks.requireRole }));
vi.mock('@/lib/hub/human-token', () => ({ getHumanAccess: mocks.getHumanAccess }));
vi.mock('@/lib/config', () => ({ getConfig: mocks.getConfig }));
vi.mock('@/lib/auth', () => ({ authSecret: mocks.authSecret }));
vi.mock('@/lib/hub/publish-runner-app', () => ({
  convertHubPublishRunnerManifest: mocks.convertHubPublishRunnerManifest,
  discoverHubPublishRunnerInstallation: mocks.discoverHubPublishRunnerInstallation,
  loadHubPublishRunnerStatus: mocks.loadHubPublishRunnerStatus,
}));

import {
  PUBLISH_RUNNER_STATE_COOKIE,
  resetPublishRunnerReplayStoreForTests,
} from '@/lib/hub/publish-runner-manifest';
import { GET as callbackGET } from '../callback/route';
import { POST as discoverPOST } from '../discover/route';
import { POST as initiatePOST } from '../initiate/route';
import { GET as statusGET } from '../status/route';

function makeInitiateReq(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
  return new Request('https://pulse.example.test/api/hub/github/publish-runner/initiate', {
    method: 'POST',
    headers: {
      origin: 'https://pulse.example.test',
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe('publish-runner BFF routes (#2607)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPublishRunnerReplayStoreForTests();
    mocks.pulseMode.mockReturnValue('hub');
    mocks.getConfig.mockReturnValue({ tenant: { publicUrl: 'https://pulse.example.test' } });
    mocks.authSecret.mockReturnValue(TEST_SECRET);
    mocks.requireRole.mockResolvedValue({
      user: { id: 'hub-admin-1', email: 'admin@example.test', roles: ['pulse-admin'] },
    });
    mocks.getHumanAccess.mockResolvedValue({ token: 'human-jwt', state: 'active' });
  });

  it('returns 404 outside hub mode and 403 for non-admin callers', async () => {
    mocks.pulseMode.mockReturnValue('spoke');
    expect((await statusGET()).status).toBe(404);
    expect((await initiatePOST(makeInitiateReq({ org: 'example-org' }))).status).toBe(404);
    expect(
      (
        await callbackGET(
          new Request('https://pulse.example.test/api/hub/github/publish-runner/callback?code=abc'),
        )
      ).status,
    ).toBe(404);

    mocks.pulseMode.mockReturnValue('hub');
    mocks.requireRole.mockResolvedValue({
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    } as never);
    expect((await statusGET()).status).toBe(403);
    expect((await initiatePOST(makeInitiateReq({ org: 'example-org' }))).status).toBe(403);
    expect((await discoverPOST(makeInitiateReq({}))).status).toBe(403);
  });

  it('ignores spoofed Host/X-Forwarded-* headers and rejects client-supplied redirect_url', async () => {
    const spoofed = await initiatePOST(
      makeInitiateReq(
        { org: 'example-org', scope: 'repo' },
        {
          host: 'evil.example',
          'x-forwarded-host': 'evil.example',
          'x-forwarded-proto': 'http',
        },
      ),
    );
    expect(spoofed.status).toBe(200);
    const json = (await spoofed.json()) as { manifest: string; redirectUrl: string };
    expect(json.redirectUrl).toBe(
      'https://pulse.example.test/api/hub/github/publish-runner/callback',
    );
    const manifest = JSON.parse(json.manifest) as { redirect_url: string; public: boolean };
    expect(manifest.redirect_url).toBe(
      'https://pulse.example.test/api/hub/github/publish-runner/callback',
    );
    expect(manifest.public).toBe(false);

    // Client-supplied redirect_url rejected with 400
    const bad = await initiatePOST(
      makeInitiateReq({
        org: 'example-org',
        redirect_url: 'https://evil.example/cb',
      }),
    );
    expect(bad.status).toBe(400);

    // Missing configured public URL fails closed with 503
    mocks.getConfig.mockReturnValue({ tenant: { publicUrl: '' } });
    const prevAuthUrl = process.env.AUTH_URL;
    delete process.env.AUTH_URL;
    try {
      const missing = await initiatePOST(makeInitiateReq({ org: 'example-org' }));
      expect(missing.status).toBe(503);
    } finally {
      if (prevAuthUrl !== undefined) process.env.AUTH_URL = prevAuthUrl;
    }
  });

  it('enforces single-use signed CSRF state bound to session and cookie on callback', async () => {
    const initRes = await initiatePOST(makeInitiateReq({ org: 'example-org', scope: 'org' }));
    expect(initRes.status).toBe(200);
    const setCookie = initRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${PUBLISH_RUNNER_STATE_COOKIE}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    const cookiePair = setCookie.split(';')[0];
    const initJson = (await initRes.json()) as { actionUrl: string };
    const state = new URL(initJson.actionUrl).searchParams.get('state') ?? '';
    expect(state).not.toBe('');

    // Missing state -> 403
    const missingState = await callbackGET(
      new Request(
        'https://pulse.example.test/api/hub/github/publish-runner/callback?code=validcode1234',
        { headers: { cookie: cookiePair } },
      ),
    );
    expect(missingState.status).toBe(403);

    // Tampered state -> 403
    const badState = await callbackGET(
      new Request(
        `https://pulse.example.test/api/hub/github/publish-runner/callback?code=validcode1234&state=${encodeURIComponent(`${state}x`)}`,
        { headers: { cookie: cookiePair } },
      ),
    );
    expect(badState.status).toBe(403);

    // Valid callback converts code and redirects cleanly without code/PEM
    const okRes = await callbackGET(
      new Request(
        `https://pulse.example.test/api/hub/github/publish-runner/callback?code=validcode1234&state=${encodeURIComponent(state)}`,
        { headers: { cookie: cookiePair } },
      ),
    );
    expect(okRes.status).toBe(302);
    const location = okRes.headers.get('location') ?? '';
    expect(location).toContain('https://pulse.example.test/admin/github');
    expect(location).toContain('publish_runner=app_created');
    expect(location).not.toContain('validcode1234');
    expect(mocks.convertHubPublishRunnerManifest).toHaveBeenCalledTimes(1);

    // Replay of same state -> 403 and no second conversion call
    const replayRes = await callbackGET(
      new Request(
        `https://pulse.example.test/api/hub/github/publish-runner/callback?code=validcode1234&state=${encodeURIComponent(state)}`,
        { headers: { cookie: cookiePair } },
      ),
    );
    expect(replayRes.status).toBe(403);
    expect(mocks.convertHubPublishRunnerManifest).toHaveBeenCalledTimes(1);
  });
});
