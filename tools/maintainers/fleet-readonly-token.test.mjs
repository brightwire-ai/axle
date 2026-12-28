import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertGrantedReadOnlyPermissions,
  assertInstallationMetadata,
  assertKeyPathOutsideCwd,
  assertRequestedReadOnlyPermissions,
  parseAllowedFleetRepos,
  verifyFleetReadOnlyApp,
  withFleetReadOnlyToken,
} from './fleet-readonly-token.mjs';

const HELPER_PATH = fileURLToPath(new URL('./fleet-readonly-token.mjs', import.meta.url));
const JWT_RE = /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function makeJsonResponse(body, status = 200, headers = {}) {
  return {
    status,
    headers: {
      get: (name) => headers[name.toLowerCase()] ?? null,
    },
    text: async () => (body === null || body === undefined ? '' : JSON.stringify(body)),
  };
}

function makeGoodInstallation(overrides = {}) {
  return {
    id: 789012,
    account: { login: 'example-org' },
    repository_selection: 'selected',
    permissions: { contents: 'read', metadata: 'read' },
    suspended_at: null,
    ...overrides,
  };
}

function withTempKeyEnv(fn) {
  const workDir = mkdtempSync(join(tmpdir(), 'axle-fleet-ro-cwd-'));
  const secretDir = mkdtempSync(join(tmpdir(), 'axle-fleet-ro-secret-'));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyPath = join(secretDir, 'fleet-ro.pem');
  writeFileSync(keyPath, keyPem, { mode: 0o600 });

  const baseEnv = {
    APP_ID: '123456',
    INSTALLATION_ID: '789012',
    APP_PRIVATE_KEY_FILE: keyPath,
    ALLOWED_FLEET_REPOS: 'example-org/internal-fleet,example-org/testbed-fleet',
    PLATFORM_REPO: 'example-org/platform-core',
  };

  return Promise.resolve()
    .then(() => fn({ workDir, secretDir, keyPath, keyPem, baseEnv }))
    .finally(() => {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(secretDir, { recursive: true, force: true });
    });
}

test('happy path verifies installation, mints unscoped-repo read-only token, verifies repos, and revokes', async () => {
  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    const fakeToken = `ghs_${'r'.repeat(32)}`;
    const calls = [];
    let callbackToken = null;

    const result = await withFleetReadOnlyToken(
      async (token, meta) => {
        callbackToken = token;
        return {
          seen: meta.repositories,
          permissions: meta.permissions,
          expiresAt: meta.expiresAt,
        };
      },
      {
        env: baseEnv,
        cwd: workDir,
        now: new Date('2026-12-10T12:00:00.000Z'),
        fetchImpl: async (url, init) => {
          calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
          if (url.endsWith('/app/installations/789012')) {
            assert.equal(init.method, 'GET');
            assert.match(init.headers.Authorization, JWT_RE);
            return makeJsonResponse(makeGoodInstallation());
          }
          if (url.endsWith('/app/installations/789012/access_tokens')) {
            assert.equal(init.method, 'POST');
            assert.match(init.headers.Authorization, JWT_RE);
            return makeJsonResponse(
              {
                token: fakeToken,
                expires_at: '2026-12-10T13:00:00Z',
                repository_selection: 'selected',
                permissions: { contents: 'read', metadata: 'read' },
              },
              201,
            );
          }
          if (url.endsWith('/installation/repositories?per_page=100')) {
            assert.equal(init.method, 'GET');
            assert.equal(init.headers.Authorization, `Bearer ${fakeToken}`);
            return makeJsonResponse({
              total_count: 2,
              repositories: [
                { full_name: 'Example-Org/Internal-Fleet' },
                { full_name: 'example-org/testbed-fleet' },
              ],
            });
          }
          if (url.endsWith('/installation/token')) {
            assert.equal(init.method, 'DELETE');
            assert.equal(init.headers.Authorization, `Bearer ${fakeToken}`);
            return makeJsonResponse(null, 204);
          }
          throw new Error(`unexpected URL: ${url}`);
        },
      },
    );

    assert.equal(callbackToken, fakeToken);
    assert.deepEqual(result.seen, ['Example-Org/Internal-Fleet', 'example-org/testbed-fleet']);
    assert.deepEqual(result.permissions, { contents: 'read', metadata: 'read' });
    assert.equal(result.expiresAt, '2026-12-10T13:00:00Z');
    assert.equal(calls.length, 4);
    assert.equal(calls[0].method, 'GET');
    assert.deepEqual(calls[1].body, {
      permissions: { contents: 'read' },
    });
    assert.equal(calls[3].method, 'DELETE');
  });
});

test('verifyFleetReadOnlyApp handles pagination and accepts 401 on revoke', async () => {
  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    const fakeToken = `ghs_${'p'.repeat(32)}`;
    const nextPage = 'https://api.github.com/installation/repositories?per_page=100&page=2';
    let revoked = false;

    const report = await verifyFleetReadOnlyApp({
      env: baseEnv,
      cwd: workDir,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/app/installations/789012')) {
          return makeJsonResponse(makeGoodInstallation());
        }
        if (url.endsWith('/access_tokens')) {
          return makeJsonResponse(
            {
              token: fakeToken,
              expires_at: '2026-12-10T13:00:00Z',
              repository_selection: 'selected',
              permissions: { contents: 'read' },
            },
            201,
          );
        }
        if (url.endsWith('/installation/repositories?per_page=100')) {
          return makeJsonResponse(
            {
              total_count: 2,
              repositories: [{ full_name: 'example-org/internal-fleet' }],
            },
            200,
            { link: `<${nextPage}>; rel="next"` },
          );
        }
        if (url === nextPage) {
          return makeJsonResponse({
            total_count: 2,
            repositories: [{ full_name: 'example-org/testbed-fleet' }],
          });
        }
        if (url.endsWith('/installation/token') && init.method === 'DELETE') {
          revoked = true;
          return makeJsonResponse({ message: 'Bad credentials' }, 401);
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });

    assert.equal(report.ok, true);
    assert.deepEqual(report.repositories, [
      'example-org/internal-fleet',
      'example-org/testbed-fleet',
    ]);
    assert.equal(revoked, true);
  });
});

test('fails closed on installation-level violations before minting any token', async () => {
  assert.throws(
    () =>
      assertInstallationMetadata(
        makeGoodInstallation({ repository_selection: 'all' }),
        'example-org',
      ),
    /installation was not limited to selected repositories/,
  );
  assert.throws(
    () =>
      assertInstallationMetadata(
        makeGoodInstallation({ permissions: { contents: 'write', metadata: 'read' } }),
        'example-org',
      ),
    /contents: read \(got write\)/,
  );
  assert.throws(
    () =>
      assertInstallationMetadata(
        makeGoodInstallation({ permissions: { contents: 'read', issues: 'read' } }),
        'example-org',
      ),
    /forbidden permission: issues/,
  );
  assert.throws(
    () =>
      assertInstallationMetadata(
        makeGoodInstallation({ account: { login: 'other-org' } }),
        'example-org',
      ),
    /installation owner mismatch/,
  );
  assert.throws(
    () =>
      assertInstallationMetadata(
        makeGoodInstallation({ suspended_at: '2026-12-10T00:00:00Z' }),
        'example-org',
      ),
    /installation is suspended/,
  );

  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    let mintedToken = false;
    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: baseEnv,
          cwd: workDir,
          fetchImpl: async (url) => {
            if (url.endsWith('/app/installations/789012')) {
              return makeJsonResponse(
                makeGoodInstallation({ permissions: { contents: 'write', metadata: 'read' } }),
              );
            }
            if (url.endsWith('/access_tokens')) {
              mintedToken = true;
            }
            throw new Error(`unexpected URL: ${url}`);
          },
        }),
      /contents: read \(got write\)/,
    );
    assert.equal(mintedToken, false);
  });
});

test('fails closed when token repository_selection is all repositories and revokes token', async () => {
  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    const fakeToken = `ghs_${'a'.repeat(32)}`;
    let revoked = false;

    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: baseEnv,
          cwd: workDir,
          fetchImpl: async (url, init) => {
            if (url.endsWith('/app/installations/789012')) {
              return makeJsonResponse(makeGoodInstallation());
            }
            if (url.endsWith('/access_tokens')) {
              return makeJsonResponse(
                {
                  token: fakeToken,
                  expires_at: '2026-12-10T13:00:00Z',
                  repository_selection: 'all',
                  permissions: { contents: 'read', metadata: 'read' },
                },
                201,
              );
            }
            if (url.endsWith('/installation/token') && init.method === 'DELETE') {
              revoked = true;
              return makeJsonResponse(null, 204);
            }
            throw new Error(`unexpected URL: ${url}`);
          },
        }),
      /selected repositories/,
    );
    assert.equal(revoked, true);
  });
});

test('fails closed when caller requests write or extra permissions', async () => {
  assert.throws(
    () => assertRequestedReadOnlyPermissions({ contents: 'write' }),
    /refuses non-read level/,
  );
  assert.throws(
    () => assertRequestedReadOnlyPermissions({ contents: 'read', issues: 'read' }),
    /refuses permission: issues/,
  );
  assert.throws(
    () => assertRequestedReadOnlyPermissions({ pull_requests: 'read' }),
    /refuses permission: pull_requests/,
  );
  assert.throws(() => assertRequestedReadOnlyPermissions({}), /contents: read/);

  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    let calledFetch = false;
    await assert.rejects(
      () =>
        withFleetReadOnlyToken(async () => {}, {
          permissions: { contents: 'write' },
          env: baseEnv,
          cwd: workDir,
          fetchImpl: async () => {
            calledFetch = true;
            throw new Error('should not be called');
          },
        }),
      /refuses non-read level/,
    );
    assert.equal(calledFetch, false);
  });
});

test('fails closed when granted permissions include write or extra scopes', async () => {
  const badPermissionSets = [
    { contents: 'write', metadata: 'read' },
    { contents: 'read', metadata: 'read', issues: 'read' },
    { contents: 'read', metadata: 'read', pull_requests: 'read' },
    { contents: 'read', metadata: 'read', administration: 'read' },
    { contents: 'read', metadata: 'read', secrets: 'read' },
    { contents: 'read', metadata: 'read', variables: 'read' },
    { contents: 'read', metadata: 'read', workflows: 'write' },
    { contents: 'read', metadata: 'read', actions: 'read' },
    { metadata: 'read' },
  ];

  for (const perms of badPermissionSets) {
    assert.throws(() => assertGrantedReadOnlyPermissions(perms));
  }

  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    for (const badPerms of [
      { contents: 'write', metadata: 'read' },
      { contents: 'read', metadata: 'read', issues: 'read' },
      { contents: 'read', metadata: 'read', pull_requests: 'read' },
      { contents: 'read', metadata: 'read', administration: 'read' },
    ]) {
      const fakeToken = `ghs_${'b'.repeat(32)}`;
      let revoked = false;
      await assert.rejects(
        () =>
          verifyFleetReadOnlyApp({
            env: baseEnv,
            cwd: workDir,
            fetchImpl: async (url, init) => {
              if (url.endsWith('/app/installations/789012')) {
                return makeJsonResponse(makeGoodInstallation());
              }
              if (url.endsWith('/access_tokens')) {
                return makeJsonResponse(
                  {
                    token: fakeToken,
                    expires_at: '2026-12-10T13:00:00Z',
                    repository_selection: 'selected',
                    permissions: badPerms,
                  },
                  201,
                );
              }
              if (url.endsWith('/installation/token') && init.method === 'DELETE') {
                revoked = true;
                return makeJsonResponse(null, 204);
              }
              throw new Error(`unexpected URL: ${url}`);
            },
          }),
        /forbidden permission|contents: read|non-read/,
      );
      assert.equal(revoked, true);
    }
  });
});

test('realistic GitHub API mock detects over-installed customer repo without hiding it', async () => {
  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    const installedRepos = [
      { full_name: 'example-org/internal-fleet' },
      { full_name: 'example-org/testbed-fleet' },
      { full_name: 'example-org/customer-fleet' },
    ];
    const fakeToken = `ghs_${'c'.repeat(32)}`;
    let tokenVisibleRepos = installedRepos;
    let revoked = false;

    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: baseEnv,
          cwd: workDir,
          fetchImpl: async (url, init) => {
            if (url.endsWith('/app/installations/789012') && init.method === 'GET') {
              return makeJsonResponse(makeGoodInstallation());
            }
            if (url.endsWith('/app/installations/789012/access_tokens') && init.method === 'POST') {
              const reqBody = init.body ? JSON.parse(init.body) : {};
              // Simulate real GitHub API behavior: passing repositories scopes the token
              // so GET /installation/repositories only returns those requested repositories.
              if (Array.isArray(reqBody.repositories)) {
                const requested = new Set(reqBody.repositories.map((r) => r.toLowerCase()));
                tokenVisibleRepos = installedRepos.filter((r) =>
                  requested.has(r.full_name.split('/')[1].toLowerCase()),
                );
              } else {
                tokenVisibleRepos = installedRepos;
              }
              return makeJsonResponse(
                {
                  token: fakeToken,
                  expires_at: '2026-12-10T13:00:00Z',
                  repository_selection: 'selected',
                  permissions: { contents: 'read', metadata: 'read' },
                },
                201,
              );
            }
            if (url.endsWith('/installation/repositories?per_page=100')) {
              return makeJsonResponse({
                total_count: tokenVisibleRepos.length,
                repositories: tokenVisibleRepos,
              });
            }
            if (url.endsWith('/installation/token') && init.method === 'DELETE') {
              revoked = true;
              return makeJsonResponse(null, 204);
            }
            throw new Error(`unexpected URL: ${url}`);
          },
        }),
      /unapproved repository: example-org\/customer-fleet/,
    );
    assert.equal(revoked, true);
  });
});

test('fails closed on truncated, overcounted, duplicate, or hijacked-link repository listings', async () => {
  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    const cases = [
      {
        name: 'truncated',
        repoResp: () =>
          makeJsonResponse({
            total_count: 3,
            repositories: [{ full_name: 'example-org/internal-fleet' }],
          }),
        pattern: /list incomplete: saw 1 of 3/,
      },
      {
        name: 'overcounted',
        repoResp: () =>
          makeJsonResponse({
            total_count: 1,
            repositories: [
              { full_name: 'example-org/internal-fleet' },
              { full_name: 'example-org/testbed-fleet' },
            ],
          }),
        pattern: /list incomplete: saw 2 of 1/,
      },
      {
        name: 'duplicate entries',
        repoResp: () =>
          makeJsonResponse({
            total_count: 2,
            repositories: [
              { full_name: 'example-org/internal-fleet' },
              { full_name: 'Example-Org/Internal-Fleet' },
            ],
          }),
        pattern: /duplicate repository/,
      },
      {
        name: 'unexpected next link endpoint',
        repoResp: () =>
          makeJsonResponse(
            {
              total_count: 2,
              repositories: [{ full_name: 'example-org/internal-fleet' }],
            },
            200,
            { link: '<https://api.github.com/other/endpoint?page=2>; rel="next"' },
          ),
        pattern: /unexpected pagination URL/,
      },
    ];

    for (const tc of cases) {
      const fakeToken = `ghs_${'t'.repeat(32)}`;
      let revoked = false;
      await assert.rejects(
        () =>
          verifyFleetReadOnlyApp({
            env: baseEnv,
            cwd: workDir,
            fetchImpl: async (url, init) => {
              if (url.endsWith('/app/installations/789012')) {
                return makeJsonResponse(makeGoodInstallation());
              }
              if (url.endsWith('/access_tokens')) {
                return makeJsonResponse(
                  {
                    token: fakeToken,
                    expires_at: '2026-12-10T13:00:00Z',
                    repository_selection: 'selected',
                    permissions: { contents: 'read', metadata: 'read' },
                  },
                  201,
                );
              }
              if (url.endsWith('/installation/repositories?per_page=100')) {
                return tc.repoResp();
              }
              if (url.endsWith('/installation/token') && init.method === 'DELETE') {
                revoked = true;
                return makeJsonResponse(null, 204);
              }
              throw new Error(`unexpected URL: ${url}`);
            },
          }),
        tc.pattern,
        tc.name,
      );
      assert.equal(revoked, true, tc.name);
    }
  });
});

test('fails closed when PLATFORM_REPO is allowed or visible in installation repos', async () => {
  assert.throws(
    () =>
      parseAllowedFleetRepos(
        'example-org/internal-fleet,example-org/platform-core',
        'Example-Org/Platform-Core',
      ),
    /PLATFORM_REPO must not appear in ALLOWED_FLEET_REPOS/,
  );

  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    const fakeToken = `ghs_${'x'.repeat(32)}`;
    let revoked = false;

    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: baseEnv,
          cwd: workDir,
          fetchImpl: async (url, init) => {
            if (url.endsWith('/app/installations/789012')) {
              return makeJsonResponse(makeGoodInstallation());
            }
            if (url.endsWith('/access_tokens')) {
              return makeJsonResponse(
                {
                  token: fakeToken,
                  expires_at: '2026-12-10T13:00:00Z',
                  repository_selection: 'selected',
                  permissions: { contents: 'read', metadata: 'read' },
                },
                201,
              );
            }
            if (url.endsWith('/installation/repositories?per_page=100')) {
              return makeJsonResponse({
                total_count: 2,
                repositories: [
                  { full_name: 'example-org/internal-fleet' },
                  { full_name: 'example-org/platform-core' },
                ],
              });
            }
            if (url.endsWith('/installation/token') && init.method === 'DELETE') {
              revoked = true;
              return makeJsonResponse(null, 204);
            }
            throw new Error(`unexpected URL: ${url}`);
          },
        }),
      /must not see platform repository: example-org\/platform-core/,
    );
    assert.equal(revoked, true);
  });
});

test('fails closed when APP_PRIVATE_KEY_FILE is inside cwd or symlinks into cwd', async () => {
  await withTempKeyEnv(async ({ workDir, secretDir, keyPem, baseEnv }) => {
    const insideKey = join(workDir, 'key.pem');
    writeFileSync(insideKey, keyPem, { mode: 0o600 });

    assert.throws(
      () => assertKeyPathOutsideCwd(insideKey, workDir),
      /inside the working directory/,
    );

    const externalSymlinkToInside = join(secretDir, 'link-to-inside.pem');
    symlinkSync(insideKey, externalSymlinkToInside);
    assert.throws(
      () => assertKeyPathOutsideCwd(externalSymlinkToInside, workDir),
      /resolves inside the working directory/,
    );

    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: { ...baseEnv, APP_PRIVATE_KEY_FILE: insideKey },
          cwd: workDir,
          fetchImpl: async () => {
            throw new Error('fetch should not run');
          },
        }),
      /inside the working directory/,
    );
  });
});

test('fails closed on non-digit IDs and empty, trailing-comma, or mixed ALLOWED_FLEET_REPOS', async () => {
  await withTempKeyEnv(async ({ workDir, baseEnv }) => {
    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: { ...baseEnv, APP_ID: 'abc' },
          cwd: workDir,
          fetchImpl: async () => {
            throw new Error('fetch should not run');
          },
        }),
      /must be digits/,
    );
    await assert.rejects(
      () =>
        verifyFleetReadOnlyApp({
          env: { ...baseEnv, INSTALLATION_ID: '123-bad' },
          cwd: workDir,
          fetchImpl: async () => {
            throw new Error('fetch should not run');
          },
        }),
      /must be digits/,
    );
    assert.throws(() => parseAllowedFleetRepos(''), /missing ALLOWED_FLEET_REPOS/);
    assert.throws(() => parseAllowedFleetRepos('example-org/internal-fleet,'), /owner\/repo/);
    assert.throws(() => parseAllowedFleetRepos('org-a/fleet-1,org-b/fleet-2'), /single owner/);
    assert.throws(
      () => parseAllowedFleetRepos('example-org/internal-fleet', 'bad-platform'),
      /PLATFORM_REPO must use owner\/repo/,
    );
  });
});

test('always revokes token when callback throws and redacts token and key', async () => {
  await withTempKeyEnv(async ({ workDir, keyPem, baseEnv }) => {
    const fakeToken = `ghs_${'s'.repeat(32)}`;
    let revoked = false;
    let caught = null;

    try {
      await withFleetReadOnlyToken(
        async (token) => {
          throw new Error(`callback boom token=${token} key=${keyPem}`);
        },
        {
          env: baseEnv,
          cwd: workDir,
          fetchImpl: async (url, init) => {
            if (url.endsWith('/app/installations/789012')) {
              return makeJsonResponse(makeGoodInstallation());
            }
            if (url.endsWith('/access_tokens')) {
              return makeJsonResponse(
                {
                  token: fakeToken,
                  expires_at: '2026-12-10T13:00:00Z',
                  repository_selection: 'selected',
                  permissions: { contents: 'read', metadata: 'read' },
                },
                201,
              );
            }
            if (url.endsWith('/installation/repositories?per_page=100')) {
              return makeJsonResponse({
                total_count: 1,
                repositories: [{ full_name: 'example-org/internal-fleet' }],
              });
            }
            if (url.endsWith('/installation/token') && init.method === 'DELETE') {
              revoked = true;
              return makeJsonResponse(null, 204);
            }
            throw new Error(`unexpected URL: ${url}`);
          },
        },
      );
    } catch (err) {
      caught = err;
    }

    assert.equal(revoked, true);
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /callback boom/);
    assert.equal(caught.message.includes(fakeToken), false);
    assert.equal(caught.message.includes('BEGIN PRIVATE KEY'), false);
    assert.equal(caught.message.includes(keyPem.trim()), false);
  });
});

test('redacts JWT and token if fetch or API error echoes credentials', async () => {
  await withTempKeyEnv(async ({ workDir, keyPem, baseEnv }) => {
    let jwtCaught = null;
    let seenJwt = null;
    try {
      await verifyFleetReadOnlyApp({
        env: baseEnv,
        cwd: workDir,
        fetchImpl: async (_url, init) => {
          seenJwt = init.headers.Authorization.replace(/^Bearer /, '');
          throw new Error(`network failure auth=${seenJwt} pem=${keyPem}`);
        },
      });
    } catch (err) {
      jwtCaught = err;
    }
    assert.ok(jwtCaught instanceof Error);
    assert.ok(seenJwt);
    assert.equal(jwtCaught.message.includes(seenJwt), false);
    assert.equal(jwtCaught.message.includes('BEGIN PRIVATE KEY'), false);

    const fakeToken = `ghs_${'z'.repeat(32)}`;
    let revoked = false;
    let caught = null;

    try {
      await verifyFleetReadOnlyApp({
        env: baseEnv,
        cwd: workDir,
        fetchImpl: async (url, init) => {
          if (url.endsWith('/app/installations/789012')) {
            return makeJsonResponse(makeGoodInstallation());
          }
          if (url.endsWith('/access_tokens')) {
            return makeJsonResponse(
              {
                token: fakeToken,
                expires_at: '2026-12-10T13:00:00Z',
                repository_selection: 'selected',
                permissions: { contents: 'read', metadata: 'read' },
              },
              201,
            );
          }
          if (url.endsWith('/installation/repositories?per_page=100')) {
            return makeJsonResponse({ message: `denied for ${fakeToken}` }, 500);
          }
          if (url.endsWith('/installation/token') && init.method === 'DELETE') {
            revoked = true;
            return makeJsonResponse({ message: `revoke error ${fakeToken}` }, 500);
          }
          throw new Error(`unexpected URL: ${url}`);
        },
      });
    } catch (err) {
      caught = err;
    }

    assert.equal(revoked, true);
    assert.ok(caught instanceof Error);
    assert.match(caught.message, /installation repositories check failed: 500/);
    assert.match(caught.message, /revoke failed: 500/);
    assert.equal(caught.message.includes(fakeToken), false);
    assert.equal(caught.message.includes(keyPem.trim()), false);
  });
});

test('CLI entrypoint exits non-zero cleanly when required env vars are missing', () => {
  assert.throws(
    () =>
      execFileSync(process.execPath, [HELPER_PATH], {
        env: { PATH: process.env.PATH ?? '' },
        stdio: 'pipe',
      }),
    (err) => {
      assert.equal(err.status, 1);
      assert.match(String(err.stderr), /missing APP_ID/);
      assert.equal(String(err.stdout), '');
      return true;
    },
  );
});
