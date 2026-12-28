import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildPublishRunnerManifest,
  buildPublishRunnerRedirectUrl,
  ConsumedNonceStore,
  createSignedManifestState,
  resolveConfiguredHubOrigin,
  verifyAndConsumeManifestState,
} from '../publish-runner-manifest';

const SECRET = `test-session-secret-${'a'.repeat(24)}`;

describe('publish-runner manifest and CSRF state (#2607)', () => {
  let replayStore: ConsumedNonceStore;

  beforeEach(() => {
    replayStore = new ConsumedNonceStore();
  });

  it('resolves redirect_url strictly from configured https origin and refuses missing/http', () => {
    const origin = resolveConfiguredHubOrigin('https://pulse.example.test/extra?foo=1', null);
    expect(origin).toBe('https://pulse.example.test');
    expect(buildPublishRunnerRedirectUrl(origin)).toBe(
      'https://pulse.example.test/api/hub/github/publish-runner/callback',
    );
    expect(() => resolveConfiguredHubOrigin('', '')).toThrow(/not configured/i);
    expect(() => resolveConfiguredHubOrigin('http://pulse.example.test', '')).toThrow(/https/i);
    expect(() => resolveConfiguredHubOrigin('https://user:pass@pulse.example.test', '')).toThrow(
      /credentials/i,
    );
  });

  it('builds private least-privilege manifests for repo and org scopes', () => {
    const repoManifest = buildPublishRunnerManifest({
      org: 'example-org',
      scope: 'repo',
      origin: 'https://pulse.example.test',
    });
    expect(repoManifest.public).toBe(false);
    expect(repoManifest.redirect_url).toBe(
      'https://pulse.example.test/api/hub/github/publish-runner/callback',
    );
    expect(repoManifest.default_permissions).toEqual({
      administration: 'write',
      metadata: 'read',
    });

    const orgManifest = buildPublishRunnerManifest({
      org: 'example-org',
      scope: 'org',
      origin: 'https://pulse.example.test',
    });
    expect(orgManifest.public).toBe(false);
    expect(orgManifest.default_permissions).toEqual({
      organization_self_hosted_runners: 'write',
      metadata: 'read',
    });
  });

  it('accepts valid state once and rejects missing, tampered, expired, mismatched, and replayed state', () => {
    const now = Date.parse('2026-12-20T20:00:00.000Z');
    const created = createSignedManifestState({
      secret: SECRET,
      actorKey: 'admin-1',
      org: 'example-org',
      scope: 'repo',
      now,
    });

    // Missing state / cookie
    expect(
      verifyAndConsumeManifestState({
        state: null,
        cookieDigest: created.cookieDigest,
        secret: SECRET,
        actorKey: 'admin-1',
        now,
        replayStore,
      }).ok,
    ).toBe(false);
    expect(
      verifyAndConsumeManifestState({
        state: created.state,
        cookieDigest: null,
        secret: SECRET,
        actorKey: 'admin-1',
        now,
        replayStore,
      }).ok,
    ).toBe(false);

    // Tampered signature
    expect(
      verifyAndConsumeManifestState({
        state: `${created.state}x`,
        cookieDigest: created.cookieDigest,
        secret: SECRET,
        actorKey: 'admin-1',
        now,
        replayStore,
      }).ok,
    ).toBe(false);

    // Different authenticated admin session
    expect(
      verifyAndConsumeManifestState({
        state: created.state,
        cookieDigest: created.cookieDigest,
        secret: SECRET,
        actorKey: 'admin-2',
        now,
        replayStore,
      }).ok,
    ).toBe(false);

    // Expired
    expect(
      verifyAndConsumeManifestState({
        state: created.state,
        cookieDigest: created.cookieDigest,
        secret: SECRET,
        actorKey: 'admin-1',
        now: now + 11 * 60 * 1000,
        replayStore,
      }).ok,
    ).toBe(false);

    // Valid first use
    const first = verifyAndConsumeManifestState({
      state: created.state,
      cookieDigest: created.cookieDigest,
      secret: SECRET,
      actorKey: 'admin-1',
      now: now + 1000,
      replayStore,
    });
    expect(first.ok).toBe(true);

    // Replay rejected
    const second = verifyAndConsumeManifestState({
      state: created.state,
      cookieDigest: created.cookieDigest,
      secret: SECRET,
      actorKey: 'admin-1',
      now: now + 2000,
      replayStore,
    });
    expect(second.ok).toBe(false);
  });
});
