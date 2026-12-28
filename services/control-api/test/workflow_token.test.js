import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import { createWorkflowTokenHook } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { GitHubClient } from '../src/github.js';
import { GITHUB_ACTIONS_ISSUER, GithubActionsVerifier } from '../src/github-oidc.js';
import {
  DEFAULT_WORKFLOW_TOKEN_AUDIENCE,
  parseWorkflowTokenGrants,
  WorkflowTokenBroker,
} from '../src/workflow-token.js';

const REPO = 'example-org/example-packs';
const WORKFLOW = '.github/workflows/manifest-regen.yml';
const WF_SHA = 'a'.repeat(40);
const WF_CONTENT = Buffer.from('name: manifest-regen\non: pull_request\n', 'utf8');
const WF_SHA256 = createHash('sha256').update(WF_CONTENT).digest('hex');

const DEFAULT_GRANT = {
  repository: REPO,
  workflow: WORKFLOW,
  event: 'pull_request',
  headRefPatterns: ['card/*', 'runner/*', 'lesson/*'],
  permissions: { contents: 'write' },
};

function makeKeyAndSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const signJwt = (claims, header = { alg: 'RS256', typ: 'JWT', kid: 'k1' }) => {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };
  const fetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  return { signJwt, fetch };
}

function validClaims(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: GITHUB_ACTIONS_ISSUER,
    aud: DEFAULT_WORKFLOW_TOKEN_AUDIENCE,
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 300,
    repository: REPO,
    repository_owner: 'example-org',
    repository_id: '101',
    head_repository: REPO,
    head_repository_id: '101',
    job_workflow_ref: `${REPO}/${WORKFLOW}@refs/pull/42/merge`,
    job_workflow_sha: WF_SHA,
    event_name: 'pull_request',
    head_ref: 'card/123-fix',
    run_id: '9001',
    run_attempt: '1',
    sha: 'b'.repeat(40),
    ...overrides,
  };
}

function makeFakeAudit() {
  const rows = [];
  return {
    rows,
    async append(row) {
      rows.push(row);
      return row;
    },
  };
}

function makeFakeGithub(overrides = {}) {
  const calls = [];
  const revoked = [];
  const base = {
    calls,
    revoked,
    async installationOwner() {
      return 'example-org';
    },
    async getRepository(repo) {
      const [owner, name] = repo.split('/');
      return { fullName: repo, owner, name, defaultBranch: 'main' };
    },
    async getWorkflowRun(repo, runId) {
      return {
        id: Number(runId),
        event: 'pull_request',
        headBranch: 'card/123-fix',
        headRepository: repo,
        headRepositoryId: 101,
        repositoryId: 101,
      };
    },
    async getWorkflowBlob(_repo, _path, _ref) {
      return { bytes: WF_CONTENT, size: WF_CONTENT.length, sha256: WF_SHA256 };
    },
    async scopedInstallationToken(opts) {
      calls.push(opts);
      return {
        token: 'ghs_test_minted_secret_value_123456',
        expiresAt: '2099-01-01T00:00:00Z',
        permissions: { contents: 'write', metadata: 'read' },
      };
    },
    async revokeInstallationToken(token) {
      revoked.push(token);
    },
  };
  return { ...base, ...overrides };
}

describe('parseWorkflowTokenGrants', () => {
  it('returns empty array when unset and validates strict grant fields', () => {
    assert.deepEqual(parseWorkflowTokenGrants(''), []);
    assert.deepEqual(parseWorkflowTokenGrants(undefined), []);
    const parsed = parseWorkflowTokenGrants([DEFAULT_GRANT]);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].repository, REPO);
    assert.throws(() => parseWorkflowTokenGrants([{ ...DEFAULT_GRANT, repository: 'org/*' }]));
    assert.throws(() =>
      parseWorkflowTokenGrants([{ ...DEFAULT_GRANT, workflow: '.github/workflows/../evil.yml' }]),
    );
    assert.throws(() => parseWorkflowTokenGrants([{ ...DEFAULT_GRANT, headRefPatterns: ['*'] }]));
    assert.throws(() =>
      parseWorkflowTokenGrants([
        { ...DEFAULT_GRANT, permissions: { contents: 'write', workflows: 'write' } },
      ]),
    );
  });
});

describe('WorkflowTokenBroker & createWorkflowTokenHook', () => {
  it('mints single-repo contents:write token and writes clean audit row', async () => {
    const { signJwt, fetch } = makeKeyAndSigner();
    const audit = makeFakeAudit();
    const github = makeFakeGithub();
    const verifier = new GithubActionsVerifier({
      audience: DEFAULT_WORKFLOW_TOKEN_AUDIENCE,
      fetch,
    });
    const broker = new WorkflowTokenBroker({
      github,
      audit,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
    });
    const hook = createWorkflowTokenHook({ workflowTokens: broker, verifier, audit });
    const jwt = signJwt(validClaims());
    const res = await hook({ req: { headers: { authorization: `Bearer ${jwt}` } } });

    assert.equal(res.status, 200);
    assert.equal(res.body.repository, REPO);
    assert.deepEqual(res.body.permissions, { contents: 'write' });
    assert.deepEqual(github.calls, [
      { repositories: ['example-packs'], permissions: { contents: 'write' } },
    ]);
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].event, 'workflow_token.minted');
    const serialized = JSON.stringify(audit.rows);
    assert.ok(!serialized.includes(jwt), 'audit row must not contain OIDC JWT');
    assert.ok(!serialized.includes(res.body.token), 'audit row must not contain minted token');
  });

  it('fails closed with 403 when grants list is empty', async () => {
    const audit = makeFakeAudit();
    const broker = new WorkflowTokenBroker({ github: makeFakeGithub(), audit, grants: [] });
    await assert.rejects(
      () => broker.mint(validClaims()),
      (err) => err.status === 403 && /no_grants_configured/.test(err.message),
    );
    assert.equal(audit.rows[0].event, 'workflow_token.refused');
  });

  it('refuses wrong repo, cross-org owner, workflow path, traversal, event, ref, default branch, and fork PR', async () => {
    const cases = [
      [
        'wrong repo',
        {
          repository: 'example-org/other',
          head_repository: 'example-org/other',
          job_workflow_ref: `example-org/other/${WORKFLOW}@refs/pull/42/merge`,
        },
        {},
        /repository_not_granted/,
      ],
      [
        'wrong workflow',
        { job_workflow_ref: `${REPO}/.github/workflows/other.yml@refs/pull/1/merge` },
        {},
        /workflow_not_granted/,
      ],
      [
        'traversal workflow ref',
        { job_workflow_ref: `${REPO}/.github/workflows/../evil.yml@refs/pull/1/merge` },
        {},
        /invalid_job_workflow_ref/,
      ],
      ['wrong event', { event_name: 'push' }, {}, /event_not_granted/],
      ['ungranted head ref', { head_ref: 'feature/arbitrary' }, {}, /head_ref_not_granted/],
      ['default branch head ref', { head_ref: 'main' }, {}, /head_ref_not_granted/],
      [
        'default branch explicitly matched in grant',
        { head_ref: 'main' },
        {
          grants: parseWorkflowTokenGrants([{ ...DEFAULT_GRANT, headRefPatterns: ['main'] }]),
        },
        /default_branch_head_ref_forbidden/,
      ],
      [
        'fork PR by repository',
        { head_repository: 'attacker/example-packs' },
        {},
        /fork_pull_request/,
      ],
      [
        'fork PR by repository_id',
        { repository_id: '101', head_repository_id: '202' },
        {},
        /fork_pull_request/,
      ],
      [
        'cross-org installation owner mismatch',
        {},
        {
          github: makeFakeGithub({
            async installationOwner() {
              return 'different-org';
            },
          }),
        },
        /installation_owner_mismatch/,
      ],
    ];

    for (const [label, claimOverrides, brokerOverrides, re] of cases) {
      const audit = makeFakeAudit();
      const broker = new WorkflowTokenBroker({
        github: brokerOverrides.github || makeFakeGithub(),
        audit,
        grants: brokerOverrides.grants || parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(validClaims(claimOverrides)),
        (err) => err.status === 403 && re.test(err.message),
        label,
      );
      assert.equal(audit.rows.at(-1).event, 'workflow_token.refused', label);
    }
  });

  it('refuses workflow drift, missing file, symlink, oversized file, and GitHub API errors (403)', async () => {
    const cases = [
      [
        'drift from default branch',
        async (_repo, _path, ref) => {
          const bytes = ref === WF_SHA ? Buffer.from('tampered\n') : WF_CONTENT;
          return {
            bytes,
            size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          };
        },
        /workflow_file_differs_from_default_branch/,
      ],
      ['missing workflow file', async () => null, /workflow_file_missing/],
      [
        'symlink/non-regular blob',
        async () => {
          throw Object.assign(new Error('not regular'), { code: 'not_regular_blob' });
        },
        /workflow_not_regular_blob/,
      ],
      [
        'oversized workflow blob',
        async () => {
          throw Object.assign(new Error('too large'), { code: 'too_large' });
        },
        /workflow_file_too_large/,
      ],
      [
        'GitHub API failure',
        async () => {
          throw Object.assign(new Error('github 500'), { status: 500 });
        },
        /workflow_file_unavailable/,
      ],
    ];

    for (const [label, getWorkflowBlob, re] of cases) {
      const audit = makeFakeAudit();
      const broker = new WorkflowTokenBroker({
        github: makeFakeGithub({ getWorkflowBlob }),
        audit,
        grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(validClaims()),
        (err) => err.status === 403 && re.test(err.message),
        label,
      );
      assert.equal(audit.rows.at(-1).event, 'workflow_token.refused', label);
    }
  });

  it('refuses missing bearer, bad issuer, bad audience, and expired token with 401 and audits refusal', async () => {
    const { signJwt, fetch } = makeKeyAndSigner();
    const audit = makeFakeAudit();
    const verifier = new GithubActionsVerifier({
      audience: DEFAULT_WORKFLOW_TOKEN_AUDIENCE,
      fetch,
    });
    const broker = new WorkflowTokenBroker({
      github: makeFakeGithub(),
      audit,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
    });
    const hook = createWorkflowTokenHook({ workflowTokens: broker, verifier, audit });

    await assert.rejects(
      () => hook({ req: { headers: {} } }),
      (err) => err.status === 401,
    );

    const badTokens = [
      signJwt(validClaims({ iss: 'https://evil.example' })),
      signJwt(validClaims({ aud: 'axle-releases' })),
      signJwt(validClaims({ exp: Math.floor(Date.now() / 1000) - 600 })),
    ];
    for (const jwt of badTokens) {
      await assert.rejects(
        () => hook({ req: { headers: { authorization: `Bearer ${jwt}` } } }),
        (err) => err.status === 401,
      );
      assert.ok(!JSON.stringify(audit.rows).includes(jwt), 'audit must never include JWT');
    }
    assert.equal(audit.rows.length, 4);
    assert.ok(audit.rows.every((r) => r.event === 'workflow_token.refused'));
  });

  it('refuses fork PRs and missing run source even when OIDC head_repository claims are omitted', async () => {
    const noHeadClaims = validClaims({
      head_repository: undefined,
      head_repository_id: undefined,
    });
    const cases = [
      [
        'fork detected via getWorkflowRun',
        makeFakeGithub({
          async getWorkflowRun() {
            return {
              id: 9001,
              event: 'pull_request',
              headBranch: 'card/123-fix',
              headRepository: 'attacker/example-packs',
              headRepositoryId: 999,
              repositoryId: 101,
            };
          },
        }),
        /fork_pull_request/,
      ],
      [
        'missing headRepository from getWorkflowRun',
        makeFakeGithub({
          async getWorkflowRun() {
            return { id: 9001, event: 'pull_request', headRepository: null };
          },
        }),
        /run_source_unavailable/,
      ],
      [
        'getWorkflowRun API error',
        makeFakeGithub({
          async getWorkflowRun() {
            throw new Error('github 500');
          },
        }),
        /run_source_unavailable/,
      ],
    ];
    for (const [label, github, re] of cases) {
      const audit = makeFakeAudit();
      const broker = new WorkflowTokenBroker({
        github,
        audit,
        grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(noHeadClaims),
        (err) => err.status === 403 && re.test(err.message),
        label,
      );
      assert.equal(audit.rows.at(-1).event, 'workflow_token.refused', label);
    }
  });

  it('fails closed when installationOwner returns empty or throws', async () => {
    for (const [label, fn] of [
      ['empty', async () => ''],
      [
        'throws',
        async () => {
          throw new Error('boom');
        },
      ],
    ]) {
      const audit = makeFakeAudit();
      const broker = new WorkflowTokenBroker({
        github: makeFakeGithub({ installationOwner: fn }),
        audit,
        grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(validClaims()),
        (err) => err.status === 403 && /installation_owner_unavailable/.test(err.message),
        label,
      );
      assert.equal(audit.rows.at(-1).event, 'workflow_token.refused', label);
    }
  });

  it('enforces durable mint cap across replicas/restarts via Postgres audit_events', async () => {
    const audit = makeFakeAudit();
    const pool = {
      async query() {
        return { rows: [{ n: 2 }] };
      },
    };
    const broker = new WorkflowTokenBroker({
      github: makeFakeGithub(),
      audit,
      pool,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      maxMintsPerRunAttempt: 2,
    });
    await assert.rejects(
      () => broker.mint(validClaims()),
      (err) => err.status === 429 && /mint_rate_limit_exceeded/.test(err.message),
    );
    assert.equal(audit.rows.at(-1).event, 'workflow_token.refused');
  });

  it('strictly validates returned permissions and revokes unexpected tokens without returning them', async () => {
    for (const badPerms of [{ contents: 'read' }, {}, { contents: 'write', actions: 'write' }]) {
      const audit = makeFakeAudit();
      const github = makeFakeGithub({
        async scopedInstallationToken() {
          return {
            token: 'ghs_unexpected_secret_token_999999',
            expiresAt: '2099-01-01T00:00:00Z',
            permissions: badPerms,
          };
        },
      });
      const broker = new WorkflowTokenBroker({
        github,
        audit,
        grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(validClaims()),
        (err) => err.status === 502 && /unexpected_token_permissions/.test(err.message),
      );
      assert.deepEqual(github.revoked, ['ghs_unexpected_secret_token_999999']);
      assert.ok(!JSON.stringify(audit.rows).includes('ghs_unexpected_secret_token_999999'));
    }
  });

  it('serializes concurrent mints atomically via pool.connect() advisory lock', async () => {
    const reserved = [];
    const auditRows = [];
    let lockChain = Promise.resolve();
    const pool = {
      async connect() {
        let unlock = null;
        return {
          async query(sql, params) {
            if (sql === 'BEGIN') return { rows: [] };
            if (sql.includes('pg_advisory_xact_lock')) {
              const prev = lockChain;
              lockChain = new Promise((resolve) => {
                unlock = resolve;
              });
              await prev;
              return { rows: [] };
            }
            if (sql.includes('SELECT COUNT(*)')) {
              const [since, repo, runId, attempt] = params;
              const n = reserved.filter(
                (r) =>
                  r.ts >= since &&
                  r.repository === repo &&
                  r.runId === runId &&
                  r.runAttempt === attempt,
              ).length;
              return { rows: [{ n }] };
            }
            if (sql === 'COMMIT' || sql === 'ROLLBACK') {
              if (unlock) {
                const fn = unlock;
                unlock = null;
                fn();
              }
              return { rows: [] };
            }
            return { rows: [] };
          },
          release() {
            if (unlock) {
              const fn = unlock;
              unlock = null;
              fn();
            }
          },
        };
      },
    };
    const audit = {
      async append(row) {
        if (row.event === 'workflow_token.reserved') {
          reserved.push({ ts: new Date(), ...row.data });
        }
        auditRows.push(row);
        return row;
      },
    };
    const github = makeFakeGithub({
      async scopedInstallationToken(opts) {
        await new Promise((r) => setTimeout(r, 15));
        this.calls.push(opts);
        return {
          token: 'ghs_concurrent_token_value',
          expiresAt: '2099-01-01T00:00:00Z',
          permissions: { contents: 'write', metadata: 'read' },
        };
      },
    });
    const broker = new WorkflowTokenBroker({
      github,
      audit,
      pool,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      maxMintsPerRunAttempt: 2,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => broker.mint(validClaims())),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 2);
    assert.equal(rejected.length, 3);
    assert.equal(github.calls.length, 2);
    assert.ok(rejected.every((r) => r.reason?.status === 429));
  });

  it('revokes minted token and returns 503 if workflow_token.minted audit append fails', async () => {
    const github = makeFakeGithub();
    const audit = {
      async append(row) {
        if (row.event === 'workflow_token.minted') {
          throw new Error('audit store unavailable');
        }
        return row;
      },
    };
    const broker = new WorkflowTokenBroker({
      github,
      audit,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
    });
    await assert.rejects(
      () => broker.mint(validClaims()),
      (err) => err.status === 503 && /audit write failed/.test(err.message),
    );
    assert.deepEqual(github.revoked, ['ghs_test_minted_secret_value_123456']);
  });

  it('audits refusal (502) when scopedInstallationToken throws', async () => {
    const audit = makeFakeAudit();
    const github = makeFakeGithub({
      async scopedInstallationToken() {
        throw new Error('github 502 upstream');
      },
    });
    const broker = new WorkflowTokenBroker({
      github,
      audit,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
    });
    await assert.rejects(
      () => broker.mint(validClaims()),
      (err) => err.status === 502 && /scoped_token_mint_failed/.test(err.message),
    );
    assert.equal(audit.rows.at(-1).event, 'workflow_token.refused');
    assert.equal(audit.rows.at(-1).data.reason, 'scoped_token_mint_failed');
  });

  it('GitHubClient.getWorkflowBlob traverses Git trees by SHA and rejects symlink mode 120000', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const rootTree = '1'.repeat(40);
    const ghTree = '2'.repeat(40);
    const wfTree = '3'.repeat(40);
    const blobSha = '4'.repeat(40);
    const makeClient = (leafMode) => {
      const seenUrls = [];
      const client = new GitHubClient({
        appId: '1',
        installationId: '2',
        privateKeyPem: pem,
        fetchImpl: async (url) => {
          const u = String(url);
          seenUrls.push(u);
          if (u.includes('/access_tokens')) {
            return new Response(
              JSON.stringify({ token: 'ghs_stub', expires_at: '2099-01-01T00:00:00Z' }),
              { status: 201 },
            );
          }
          if (u.endsWith('/git/ref/heads/main')) {
            return new Response(
              JSON.stringify({ object: { sha: 'd'.repeat(40), type: 'commit' } }),
              { status: 200 },
            );
          }
          if (
            u.endsWith(`/git/commits/${WF_SHA}`) ||
            u.endsWith(`/git/commits/${'d'.repeat(40)}`)
          ) {
            return new Response(JSON.stringify({ tree: { sha: rootTree } }), { status: 200 });
          }
          if (u.endsWith(`/git/trees/${rootTree}`)) {
            return new Response(
              JSON.stringify({
                tree: [{ path: '.github', mode: '040000', type: 'tree', sha: ghTree }],
              }),
              { status: 200 },
            );
          }
          if (u.endsWith(`/git/trees/${ghTree}`)) {
            return new Response(
              JSON.stringify({
                tree: [{ path: 'workflows', mode: '040000', type: 'tree', sha: wfTree }],
              }),
              { status: 200 },
            );
          }
          if (u.endsWith(`/git/trees/${wfTree}`)) {
            return new Response(
              JSON.stringify({
                tree: [
                  {
                    path: 'manifest-regen.yml',
                    mode: leafMode,
                    type: 'blob',
                    sha: blobSha,
                    size: WF_CONTENT.length,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (u.endsWith(`/git/blobs/${blobSha}`)) {
            return new Response(
              JSON.stringify({
                encoding: 'base64',
                size: WF_CONTENT.length,
                content: WF_CONTENT.toString('base64'),
              }),
              { status: 200 },
            );
          }
          return new Response('not found', { status: 404 });
        },
      });
      return { client, seenUrls, rootTree };
    };

    const ok = makeClient('100644');
    const atSha = await ok.client.getWorkflowBlob(REPO, WORKFLOW, WF_SHA);
    const atMain = await ok.client.getWorkflowBlob(REPO, WORKFLOW, 'main');
    assert.equal(atSha.sha256, WF_SHA256);
    assert.equal(atMain.sha256, WF_SHA256);
    assert.ok(
      ok.seenUrls.every((u) => !u.includes('%3A')),
      'must not use ref:path syntax',
    );

    const sym = makeClient('120000');
    await assert.rejects(
      () => sym.client.getWorkflowBlob(REPO, WORKFLOW, WF_SHA),
      (err) => err.code === 'not_regular_blob',
    );
  });

  it('throttles repeated mints per (run_id, run_attempt) with 429', async () => {
    const audit = makeFakeAudit();
    const broker = new WorkflowTokenBroker({
      github: makeFakeGithub(),
      audit,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      maxMintsPerRunAttempt: 2,
    });
    await broker.mint(validClaims());
    await broker.mint(validClaims());
    await assert.rejects(
      () => broker.mint(validClaims()),
      (err) => err.status === 429 && /mint_rate_limit_exceeded/.test(err.message),
    );
    assert.equal(audit.rows.at(-1).event, 'workflow_token.refused');
  });

  it('fails closed when getWorkflowRun omits headBranch or event', async () => {
    for (const [label, runOverride, re] of [
      ['missing headBranch', { headBranch: null }, /run_head_branch_mismatch/],
      ['missing event', { event: null }, /run_event_mismatch/],
    ]) {
      const audit = makeFakeAudit();
      const broker = new WorkflowTokenBroker({
        github: makeFakeGithub({
          async getWorkflowRun(repo, runId) {
            return {
              id: Number(runId),
              event: 'pull_request',
              headBranch: 'card/123-fix',
              headRepository: repo,
              headRepositoryId: 101,
              repositoryId: 101,
              ...runOverride,
            };
          },
        }),
        audit,
        grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(validClaims()),
        (err) => err.status === 403 && re.test(err.message),
        label,
      );
      assert.equal(audit.rows.at(-1).event, 'workflow_token.refused', label);
    }
  });

  it('query-only fallback counts only workflow_token.reserved rows (no double counting with minted)', async () => {
    const events = [];
    const pool = {
      async query(sql, params) {
        if (sql.includes('SELECT COUNT(*)')) {
          assert.ok(
            sql.includes("event = 'workflow_token.reserved'"),
            'query-only fallback must count reserved rows only',
          );
          assert.ok(!sql.includes('workflow_token.minted'), 'must not double-count minted rows');
          const [since, repo, runId, attempt] = params;
          const n = events.filter(
            (e) =>
              e.event === 'workflow_token.reserved' &&
              e.ts >= since &&
              e.data.repository === repo &&
              e.data.runId === runId &&
              e.data.runAttempt === attempt,
          ).length;
          return { rows: [{ n }] };
        }
        return { rows: [] };
      },
    };
    const audit = {
      async append(row) {
        events.push({ ts: new Date(), ...row });
        return row;
      },
    };
    // Seed 2 prior completed mints (each persisted as reserved + minted = 4 total rows).
    for (let i = 0; i < 2; i++) {
      const data = { repository: REPO, runId: '9001', runAttempt: '1' };
      events.push({ ts: new Date(), event: 'workflow_token.reserved', data });
      events.push({ ts: new Date(), event: 'workflow_token.minted', data });
    }
    const broker = new WorkflowTokenBroker({
      github: makeFakeGithub(),
      audit,
      pool,
      grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      maxMintsPerRunAttempt: 4,
    });
    // 3rd and 4th calls must still succeed under cap 4.
    const r3 = await broker.mint(validClaims());
    assert.equal(r3.repository, REPO);
    const r4 = await broker.mint(validClaims());
    assert.equal(r4.repository, REPO);
    await assert.rejects(
      () => broker.mint(validClaims()),
      (err) => err.status === 429 && /mint_rate_limit_exceeded/.test(err.message),
    );
  });

  it('rejects missing or empty run_attempt claim instead of defaulting to 1', async () => {
    for (const badAttempt of [undefined, null, '']) {
      const audit = makeFakeAudit();
      const broker = new WorkflowTokenBroker({
        github: makeFakeGithub(),
        audit,
        grants: parseWorkflowTokenGrants([DEFAULT_GRANT]),
      });
      await assert.rejects(
        () => broker.mint(validClaims({ run_attempt: badAttempt })),
        (err) => err.status === 403 && /invalid_run_identity/.test(err.message),
      );
      assert.equal(audit.rows.at(-1).event, 'workflow_token.refused');
    }
  });

  it('allows empty JSON array grants with same audience and rejects non-empty grants with colliding audience', () => {
    const cfg = loadConfig({
      HUB_TOKEN: 'h'.repeat(40),
      DB_HOST: '127.0.0.1',
      DB_NAME: 'axle',
      DB_USER: 'axle',
      DB_PASSWORD: 'pw',
      GITHUB_WORKFLOW_TOKEN_GRANTS: '[]',
      GITHUB_WORKFLOW_TOKEN_AUDIENCE: 'axle-releases',
      RELEASES_GITHUB_AUDIENCE: 'axle-releases',
    });
    assert.equal(cfg.workflowTokens.grants, '[]');

    assert.throws(
      () =>
        loadConfig({
          HUB_TOKEN: 'h'.repeat(40),
          DB_HOST: '127.0.0.1',
          DB_NAME: 'axle',
          DB_USER: 'axle',
          DB_PASSWORD: 'pw',
          GITHUB_WORKFLOW_TOKEN_GRANTS: JSON.stringify([DEFAULT_GRANT]),
          GITHUB_WORKFLOW_TOKEN_AUDIENCE: 'axle-releases',
          RELEASES_GITHUB_AUDIENCE: 'axle-releases',
        }),
      /GITHUB_WORKFLOW_TOKEN_AUDIENCE must differ from RELEASES_GITHUB_AUDIENCE/,
    );
  });
});
