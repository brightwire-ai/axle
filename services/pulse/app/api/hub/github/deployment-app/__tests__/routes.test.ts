import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_SECRET = 'test-session-secret-at-least-32-chars!!';
const ORIGIN = 'https://pulse.example.test';
const FAKE_PEM = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(240)}\n-----END PRIVATE KEY-----\n`;

let mode: 'hub' | 'spoke' = 'hub';
let gateResult: { user: { id: string; email: string } } | { response: Response } = {
  user: { id: 'admin-1', email: 'admin@example.test' },
};
let humanAccessResult: { token: string | null; state: 'ok' | 'none' | 'retry' } = {
  token: 'human-jwt',
  state: 'ok',
};

const convertMock = vi.fn();
const discoverMock = vi.fn();
const importMock = vi.fn();
const statusMock = vi.fn();

vi.mock('@/lib/modules', () => ({ pulseMode: () => mode }));
vi.mock('@/app/api/admin/_guard', () => ({ requireRole: async () => gateResult }));
vi.mock('@/lib/auth', () => ({ authSecret: () => TEST_SECRET }));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/hub/human-token', () => ({ getHumanAccess: async () => humanAccessResult }));
vi.mock('@/lib/hub/deployment-github-app', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hub/deployment-github-app')>(
    '@/lib/hub/deployment-github-app',
  );
  return {
    ...actual,
    loadHubDeploymentGithubAppStatus: (...args: unknown[]) => statusMock(...args),
    convertHubDeploymentGithubAppManifest: (...args: unknown[]) => convertMock(...args),
    discoverHubDeploymentGithubAppInstallation: (...args: unknown[]) => discoverMock(...args),
    importHubDeploymentGithubAppCredentials: (...args: unknown[]) => importMock(...args),
  };
});

import {
  buildDeploymentAppManifest,
  DEPLOYMENT_APP_REQUIRED_PERMISSIONS,
  DEPLOYMENT_APP_STATE_COOKIE,
  resetDeploymentAppReplayStoreForTests,
} from '@/lib/hub/deployment-github-app';
import { GET as callbackGet } from '../callback/route';
import { POST as discoverPost } from '../discover/route';
import { POST as importPost } from '../import/route';
import { POST as initiatePost } from '../initiate/route';
import { GET as statusGet } from '../status/route';

function jsonPost(url: string, body: unknown, origin = ORIGIN) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify(body),
  });
}

describe('deployment-app BFF routes (#1875)', () => {
  beforeEach(() => {
    mode = 'hub';
    gateResult = { user: { id: 'admin-1', email: 'admin@example.test' } };
    humanAccessResult = { token: 'human-jwt', state: 'ok' };
    convertMock.mockReset();
    discoverMock.mockReset();
    importMock.mockReset();
    statusMock.mockReset();
    resetDeploymentAppReplayStoreForTests();
  });

  it('matches canonical contract requiredPermissions from schemas/github-deployment-apps.v1.json', () => {
    const schemaPath = resolve(process.cwd(), '../../schemas/github-deployment-apps.v1.json');
    const contract = JSON.parse(readFileSync(schemaPath, 'utf8'));
    expect(DEPLOYMENT_APP_REQUIRED_PERMISSIONS).toEqual(
      contract.apps['control-api'].requiredPermissions,
    );
    const manifest = buildDeploymentAppManifest({ org: 'acme', origin: ORIGIN });
    expect(manifest.public).toBe(false);
    expect(manifest.default_permissions).toEqual(contract.apps['control-api'].requiredPermissions);
  });

  it('returns 404 on spoke mode for all routes', async () => {
    mode = 'spoke';
    expect((await statusGet()).status).toBe(404);
    expect(
      (
        await initiatePost(
          jsonPost(`${ORIGIN}/api/hub/github/deployment-app/initiate`, { org: 'acme' }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await callbackGet(
          new Request(`${ORIGIN}/api/hub/github/deployment-app/callback?code=abc12345`),
        )
      ).status,
    ).toBe(404);
    expect(
      (await discoverPost(jsonPost(`${ORIGIN}/api/hub/github/deployment-app/discover`, {}))).status,
    ).toBe(404);
    expect(
      (await importPost(jsonPost(`${ORIGIN}/api/hub/github/deployment-app/import`, {}))).status,
    ).toBe(404);
  });

  it('binds initiate -> callback with signed single-use state, cookie digest, and actor', async () => {
    const initRes = await initiatePost(
      jsonPost(`${ORIGIN}/api/hub/github/deployment-app/initiate`, { org: 'acme' }),
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { actionUrl: string; manifest: string };
    const state = new URL(initJson.actionUrl).searchParams.get('state') || '';
    const cookieHeader = initRes.headers.get('set-cookie') || '';
    const cookieMatch = cookieHeader.match(new RegExp(`${DEPLOYMENT_APP_STATE_COOKIE}=([^;]+)`));
    expect(cookieMatch).not.toBeNull();
    const cookie = `${DEPLOYMENT_APP_STATE_COOKIE}=${cookieMatch?.[1]}`;

    // Cross-actor rejection.
    gateResult = { user: { id: 'other-admin', email: 'other@example.test' } };
    const crossActor = await callbackGet(
      new Request(
        `${ORIGIN}/api/hub/github/deployment-app/callback?code=validcode1234&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
    );
    expect(crossActor.status).toBe(403);

    // Matching actor succeeds once.
    gateResult = { user: { id: 'admin-1', email: 'admin@example.test' } };
    convertMock.mockResolvedValue({
      ok: true,
      data: { appId: '10', appSlug: 'acme-control-api' },
    });
    const okRes = await callbackGet(
      new Request(
        `${ORIGIN}/api/hub/github/deployment-app/callback?code=validcode1234&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
    );
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get('location')).toContain('deployment_app=app_created');
    expect(convertMock).toHaveBeenCalledWith(
      { humanToken: 'human-jwt' },
      { code: 'validcode1234', org: 'acme' },
    );

    // Replay rejection.
    const replay = await callbackGet(
      new Request(
        `${ORIGIN}/api/hub/github/deployment-app/callback?code=validcode1234&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
    );
    expect(replay.status).toBe(403);
  });

  it('forwards 409 drift details on discover and never echoes PEM on import', async () => {
    discoverMock.mockResolvedValue({
      ok: false,
      status: 409,
      notice: 'drift',
      error: 'contract mismatch',
      details: { drift: { checked: true, ok: false, errors: ['missing actions: write'] } },
    });
    const dRes = await discoverPost(
      jsonPost(`${ORIGIN}/api/hub/github/deployment-app/discover`, { org: 'acme' }),
    );
    expect(dRes.status).toBe(409);
    const dJson = await dRes.json();
    expect(dJson.drift.errors).toContain('missing actions: write');

    importMock.mockResolvedValue({
      ok: true,
      data: { appId: '77', appSlug: 'acme-control-api', installationId: '99' },
    });
    const iRes = await importPost(
      jsonPost(`${ORIGIN}/api/hub/github/deployment-app/import`, {
        org: 'acme',
        appId: '77',
        installationId: '99',
        privateKeyPem: FAKE_PEM,
      }),
    );
    expect(iRes.status).toBe(200);
    const raw = await iRes.text();
    expect(raw).not.toContain('PRIVATE KEY');
  });
});
