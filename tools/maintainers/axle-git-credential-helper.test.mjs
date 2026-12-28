import assert from 'node:assert/strict';
import test from 'node:test';
import {
  handleCredentialGet,
  inferRepoFromPathOrRemote,
  parseGitCredentialInput,
  runCli,
  sanitizeSecrets,
  validateLocalAgentBranch,
} from './axle-git-credential-helper.mjs';

const FAKE_CLIENT_SECRET = 'c'.repeat(20);
const FAKE_OIDC_TOKEN = 'd'.repeat(24);
const FAKE_GH_TOKEN = 'e'.repeat(24);

test('validateLocalAgentBranch accepts agent/<tool>/* and rejects main, detached HEAD, cross-tool, and unsafe refs', () => {
  assert.equal(
    validateLocalAgentBranch('claude-code', 'agent/claude-code/issue-2328'),
    'agent/claude-code/issue-2328',
  );
  assert.throws(() => validateLocalAgentBranch('claude-code', ''), /detached HEAD/);
  assert.throws(() => validateLocalAgentBranch('claude-code', 'main'), /must start with/);
  assert.throws(
    () => validateLocalAgentBranch('claude-code', 'agent/antigravity/issue-1'),
    /must start with agent\/claude-code\//,
  );
  assert.throws(
    () => validateLocalAgentBranch('claude-code', 'agent/claude-code/a..b'),
    /forbidden git ref syntax/,
  );
  assert.throws(
    () => validateLocalAgentBranch('claude-code', 'agent/claude-code/a.lock'),
    /forbidden git ref syntax/,
  );
  assert.throws(() => validateLocalAgentBranch('../bad', 'agent/bad/x'), /invalid AXLE_AGENT_TOOL/);
});

test('parseGitCredentialInput and inferRepoFromPathOrRemote parse git credential protocol and origin URLs', () => {
  const parsed = parseGitCredentialInput(
    'protocol=https\nhost=github.com\npath=example-org/axle.git\n\n',
  );
  assert.deepEqual(parsed, {
    protocol: 'https',
    host: 'github.com',
    path: 'example-org/axle.git',
  });
  assert.equal(inferRepoFromPathOrRemote('example-org/axle.git', ''), 'example-org/axle');
  assert.equal(
    inferRepoFromPathOrRemote('', 'https://github.com/example-org/axle.git'),
    'example-org/axle',
  );
  assert.equal(
    inferRepoFromPathOrRemote('', 'git@github.com:example-org/axle.git'),
    'example-org/axle',
  );
  assert.equal(inferRepoFromPathOrRemote('', 'https://evil.example.com/a/b'), '');
});

test('handleCredentialGet refuses non-github host or non-agent branch locally before any network call', async () => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    throw new Error('should not fetch');
  };

  await assert.rejects(
    () =>
      handleCredentialGet({
        stdinText: 'protocol=https\nhost=evil.example.com\n',
        env: { AXLE_AGENT_TOOL: 'claude-code' },
        fetchImpl,
        getCurrentBranch: () => 'agent/claude-code/issue-1',
      }),
    /only serves https:\/\/github\.com/,
  );

  await assert.rejects(
    () =>
      handleCredentialGet({
        stdinText: 'protocol=http\nhost=github.com\n',
        env: { AXLE_AGENT_TOOL: 'claude-code' },
        fetchImpl,
        getCurrentBranch: () => 'agent/claude-code/issue-1',
      }),
    /only serves https:\/\/github\.com/,
  );

  await assert.rejects(
    () =>
      handleCredentialGet({
        stdinText: 'protocol=https\nhost=github.com\npath=example-org/axle.git\n',
        env: { AXLE_AGENT_TOOL: 'claude-code', AXLE_CONTROL_API_URL: 'https://api.example.com' },
        fetchImpl,
        getCurrentBranch: () => 'main',
      }),
    /must start with agent\/claude-code\//,
  );

  assert.equal(fetched, 0);
});

test('handleCredentialGet exchanges Keycloak client credentials and returns git credential output', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
    if (url.includes('/openid-connect/token')) {
      return new Response(JSON.stringify({ access_token: FAKE_OIDC_TOKEN }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://api.example.com/api/hub/agent-git/token') {
      assert.equal(opts.headers.authorization, `Bearer ${FAKE_OIDC_TOKEN}`);
      assert.deepEqual(JSON.parse(opts.body), {
        repo: 'example-org/axle',
        branch: 'agent/antigravity/issue-2328',
      });
      return new Response(
        JSON.stringify({
          token: FAKE_GH_TOKEN,
          username: 'x-access-token',
          expiresAt: '2026-12-16T17:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected url ${url}`);
  };

  const out = await handleCredentialGet({
    stdinText: 'protocol=https\nhost=github.com\npath=example-org/axle.git\n',
    env: {
      AXLE_AGENT_TOOL: 'antigravity',
      AXLE_CONTROL_API_URL: 'https://api.example.com',
      AXLE_OIDC_TOKEN_URL: 'https://auth.example.com/realms/hub/protocol/openid-connect/token',
      AXLE_OIDC_CLIENT_ID: 'axle-coder-antigravity',
      AXLE_OIDC_CLIENT_SECRET: FAKE_CLIENT_SECRET,
    },
    fetchImpl,
    getCurrentBranch: () => 'agent/antigravity/issue-2328',
  });

  assert.equal(calls.length, 2);
  assert.equal(
    out,
    `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${FAKE_GH_TOKEN}\n`,
  );
});

test('handleCredentialGet redacts client secrets and bearer tokens from error messages', async () => {
  assert.equal(
    sanitizeSecrets(`bad ${FAKE_CLIENT_SECRET}`, [FAKE_CLIENT_SECRET]),
    'bad [REDACTED]',
  );

  await assert.rejects(
    () =>
      handleCredentialGet({
        stdinText: 'protocol=https\nhost=github.com\npath=example-org/axle.git\n',
        env: {
          AXLE_AGENT_TOOL: 'claude-code',
          AXLE_CONTROL_API_URL: 'https://api.example.com',
          AXLE_CONTROL_API_BEARER_TOKEN: FAKE_OIDC_TOKEN,
        },
        fetchImpl: async () => new Response(`denied token ${FAKE_OIDC_TOKEN}`, { status: 403 }),
        getCurrentBranch: () => 'agent/claude-code/issue-2328',
      }),
    (err) => err.message.includes('[REDACTED]') && !err.message.includes(FAKE_OIDC_TOKEN),
  );
});

test('runCli treats store and erase as strict no-ops and rejects unknown subcommands', async () => {
  assert.equal(await runCli(['store']), 0);
  assert.equal(await runCli(['erase']), 0);
  let errOut = '';
  const code = await runCli(['bogus'], {
    stderr: { write: (s) => (errOut += s) },
  });
  assert.equal(code, 2);
  assert.match(errOut, /usage:/);
});
