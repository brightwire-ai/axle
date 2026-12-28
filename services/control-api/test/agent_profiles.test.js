import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgentGitTokenBroker,
  AgentProfileCatalog,
  SHARED_MAINTAINER_SKILL_FILES,
} from '../src/agent-profiles.js';
import { buildRouter } from '../src/app.js';
import {
  AUDITOR_KIND,
  CODING_AGENT_KIND,
  parseCodingAgentClients,
  validateAgentBranch,
} from '../src/coding-agent-contract.js';
import { parseAgentProfilesConfig } from '../src/config.js';
import { OidcVerifier } from '../src/oidc.js';

const TEST_ISSUER = 'https://auth.example.com/realms/hub';
const TEST_TENANT_ISSUER = 'https://auth.example.com/realms/client-acme';
const SYNTHETIC_TOKEN = 'a'.repeat(24);

function makeJwt(privateKey, kid, payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${header}.${body}`;
  const sig = signBytes(null, Buffer.from(input, 'ascii'), privateKey).toString('base64url');
  return `${input}.${sig}`;
}

function makeOidcFixture(codingAgentClients = []) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'EdDSA', use: 'sig' };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ keys: [jwk] }),
  });
  const verifier = new OidcVerifier({
    config: {
      issuers: [
        { binding: 'hub', issuer: TEST_ISSUER, jwksUrl: `${TEST_ISSUER}/certs` },
        {
          binding: 'tenant:acme',
          issuer: TEST_TENANT_ISSUER,
          jwksUrl: `${TEST_TENANT_ISSUER}/certs`,
        },
      ],
      audience: 'control-api',
      groupRoles: { 'hub-admins': 'hub-admin' },
      mfaRequired: false,
      codingAgentClients,
    },
    fetch: fetchImpl,
  });
  return { verifier, privateKey, kid: 'k1' };
}

test('parseCodingAgentClients supports CSV, JSON, empty, and rejects malformed or duplicate entries', () => {
  assert.deepEqual(parseCodingAgentClients(''), []);
  const csv = parseCodingAgentClients(
    'axle-coder-claude:coding-agent:claude-code,axle-auditor-grok:auditor:grok-bot',
  );
  assert.equal(csv.length, 2);
  assert.equal(csv[0].clientId, 'axle-coder-claude');
  assert.equal(csv[0].lane, CODING_AGENT_KIND);
  assert.equal(csv[0].tool, 'claude-code');
  assert.equal(csv[0].branchPrefix, 'agent/claude-code/');
  assert.equal(csv[1].lane, AUDITOR_KIND);
  assert.equal(csv[1].branchPrefix, '');

  const fromJson = parseCodingAgentClients(
    JSON.stringify([{ clientId: 'axle-coder-agy', lane: 'coding-agent', tool: 'antigravity' }]),
  );
  assert.equal(fromJson[0].branchPrefix, 'agent/antigravity/');

  assert.throws(() => parseCodingAgentClients('bad-format'), /clientId:lane:tool/);
  assert.throws(() => parseCodingAgentClients('c1:unknown-lane:claude-code'), /invalid lane/);
  assert.throws(() => parseCodingAgentClients('c1:coding-agent:../etc'), /invalid tool/);
  assert.throws(
    () => parseCodingAgentClients('c1:coding-agent:claude-code,c1:auditor:grok-bot'),
    /duplicate clientId/,
  );
});

test('validateAgentBranch enforces agent/<tool>/* prefix and rejects unsafe git refs', () => {
  assert.equal(
    validateAgentBranch('claude-code', 'agent/claude-code/issue-2328-fix'),
    'agent/claude-code/issue-2328-fix',
  );
  assert.throws(() => validateAgentBranch('claude-code', 'main'), /must start with/);
  assert.throws(() => validateAgentBranch('claude-code', 'master'), /must start with/);
  assert.throws(
    () => validateAgentBranch('claude-code', 'agent/antigravity/issue-1'),
    /must start with agent\/claude-code\//,
  );
  assert.throws(() => validateAgentBranch('claude-code', 'agent/claude-code/'), /invalid/);
  assert.throws(
    () => validateAgentBranch('claude-code', 'agent/claude-code/foo..bar'),
    /forbidden git ref syntax/,
  );
  assert.throws(
    () => validateAgentBranch('claude-code', 'agent/claude-code/foo.lock'),
    /forbidden git ref syntax/,
  );
  assert.throws(
    () => validateAgentBranch('claude-code', 'agent/claude-code/a//b'),
    /forbidden git ref syntax/,
  );
  assert.throws(
    () => validateAgentBranch('claude-code', 'agent/claude-code/a/.hidden'),
    /forbidden git ref syntax/,
  );
});

test('parseAgentProfilesConfig defaults off and requires AGENT_PROFILES_ENABLED for gitPushEnabled', () => {
  const off = parseAgentProfilesConfig({});
  assert.equal(off.enabled, false);
  assert.equal(off.gitPushEnabled, false);
  assert.deepEqual(off.allowedRepos, []);
  assert.deepEqual(off.clients, []);

  const pushWithoutEnabled = parseAgentProfilesConfig({
    AGENT_GIT_PUSH_ENABLED: 'true',
    AGENT_GIT_ALLOWED_REPOS: 'example-org/axle',
  });
  assert.equal(pushWithoutEnabled.enabled, false);
  assert.equal(pushWithoutEnabled.gitPushEnabled, false);

  const on = parseAgentProfilesConfig({
    AGENT_PROFILES_ENABLED: 'true',
    AGENT_GIT_PUSH_ENABLED: 'true',
    AGENT_GIT_ALLOWED_REPOS: 'example-org/axle',
    CODING_AGENT_CLIENTS: 'axle-coder-claude:coding-agent:claude-code',
  });
  assert.equal(on.enabled, true);
  assert.equal(on.gitPushEnabled, true);
  assert.deepEqual(on.allowedRepos, ['example-org/axle']);
  assert.equal(on.clients.length, 1);
});

test('OidcVerifier maps listed coding-agent & auditor service accounts without hub-admins group', async () => {
  const { verifier, privateKey, kid } = makeOidcFixture([
    { clientId: 'axle-coder-claude', lane: 'coding-agent', tool: 'claude-code' },
    { clientId: 'axle-auditor-grok', lane: 'auditor', tool: 'grok-bot' },
  ]);
  const exp = Math.floor(Date.now() / 1000) + 300;

  const coderJwt = makeJwt(privateKey, kid, {
    iss: TEST_ISSUER,
    aud: 'control-api',
    sub: 'sa-coder-1',
    preferred_username: 'service-account-axle-coder-claude',
    azp: 'mcp-axle',
    groups: [],
    exp,
  });
  const coder = await verifier.verify(coderJwt);
  assert.equal(coder.kind, CODING_AGENT_KIND);
  assert.equal(coder.role, 'coding-agent');
  assert.equal(coder.agentTool, 'claude-code');
  assert.equal(coder.branchPrefix, 'agent/claude-code/');
  assert.equal(coder.coreApproval, false);
  assert.ok(coder.scopes.includes('agent-profile:read'));
  assert.ok(coder.scopes.includes('agent-git:push'));

  const auditorJwt = makeJwt(privateKey, kid, {
    iss: TEST_ISSUER,
    aud: 'control-api',
    sub: 'sa-auditor-1',
    preferred_username: 'service-account-axle-auditor-grok',
    azp: 'mcp-axle',
    groups: [],
    exp,
  });
  const auditor = await verifier.verify(auditorJwt);
  assert.equal(auditor.kind, AUDITOR_KIND);
  assert.equal(auditor.role, 'independent-auditor');
  assert.equal(auditor.agentTool, 'grok-bot');
  assert.equal(auditor.branchPrefix, '');
  assert.equal(auditor.coreApproval, false);
  assert.ok(!auditor.scopes.includes('agent-git:push'));

  // Tenant-realm service account is refused even with matching clientId.
  const tenantSaJwt = makeJwt(privateKey, kid, {
    iss: TEST_TENANT_ISSUER,
    aud: 'control-api',
    sub: 'sa-tenant-1',
    preferred_username: 'service-account-axle-coder-claude',
    azp: 'mcp-axle',
    groups: [],
    exp,
  });
  await assert.rejects(
    () => verifier.verify(tenantSaJwt),
    /service account is (in no hub-admin group|not a hub principal)/,
  );

  // Overlapping clientId in assistantClients & codingAgentClients fails closed.
  assert.throws(
    () =>
      new OidcVerifier({
        config: {
          issuers: [{ binding: 'hub', issuer: TEST_ISSUER, jwksUrl: `${TEST_ISSUER}/certs` }],
          audience: 'control-api',
          groupRoles: { 'hub-admins': 'hub-admin' },
          mfaRequired: false,
          assistantClients: ['shared-client'],
          codingAgentClients: [
            { clientId: 'shared-client', lane: 'coding-agent', tool: 'claude-code' },
          ],
        },
      }),
    /cannot be in both/,
  );
});

test('AgentProfileCatalog enforces feature flag, identity binding, SHA-256 digests, and blocks cross-tool reads', () => {
  const disabled = new AgentProfileCatalog({ enabled: false });
  assert.throws(
    () =>
      disabled.getProfile({
        kind: CODING_AGENT_KIND,
        binding: 'hub',
        agentTool: 'claude-code',
      }),
    (err) => err.status === 503,
  );

  const catalog = new AgentProfileCatalog({ enabled: true, gitPushEnabled: true });
  const coder = {
    kind: CODING_AGENT_KIND,
    role: 'coding-agent',
    binding: 'hub',
    client: 'axle-coder-claude',
    agentTool: 'claude-code',
    scopes: ['agent-profile:read', 'agent-git:push'],
  };
  const profile = catalog.getProfile(coder);
  assert.equal(profile.tool, 'claude-code');
  assert.equal(profile.lane, CODING_AGENT_KIND);
  assert.equal(profile.branchPrefix, 'agent/claude-code/');
  assert.equal(profile.gitPushEnabled, true);
  assert.ok(profile.effectiveTools.includes('agent_profile'));
  assert.ok(profile.effectiveTools.includes('agent_git_token'));
  assert.ok(!profile.effectiveTools.includes('repos_pull_merge'));
  assert.match(profile.files.profileYaml.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.match(profile.files.runbookMd.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.match(profile.files.skillsMd.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.match(profile.files.rolesMd.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(profile.files.fleetRolesMd.sha256, profile.files.rolesMd.sha256);

  // Coding agent cannot read another tool's profile.
  assert.throws(
    () => catalog.getProfile(coder, 'antigravity'),
    (err) => err.status === 403,
  );

  // Listing for a coding agent returns only its own bound tool.
  const listedForCoder = catalog.listProfiles(coder);
  assert.deepEqual(
    listedForCoder.profiles.map((p) => p.tool),
    ['claude-code'],
  );

  // Auditor gets read-only profile with gitPushEnabled=false.
  const auditor = {
    kind: AUDITOR_KIND,
    role: 'independent-auditor',
    binding: 'hub',
    client: 'axle-auditor-grok',
    agentTool: 'grok-bot',
    scopes: ['agent-profile:read'],
  };
  const audProfile = catalog.getProfile(auditor);
  assert.equal(audProfile.tool, 'grok-bot');
  assert.equal(audProfile.gitPushEnabled, false);
  assert.ok(!audProfile.effectiveTools.includes('agent_git_token'));
  assert.ok(!audProfile.effectiveTools.includes('repos_pull_open'));

  // Hub admin can list all profiles and inspect antigravity directly.
  const hubAdmin = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'a@example.com' };
  const all = catalog.listProfiles(hubAdmin);
  assert.deepEqual(
    all.profiles.map((p) => p.tool),
    ['antigravity', 'claude-code', 'grok-bot'],
  );
  const agy = catalog.getProfile(hubAdmin, 'antigravity');
  assert.equal(agy.tool, 'antigravity');
  assert.throws(
    () => catalog.getProfile(hubAdmin, ''),
    (err) => err.status === 400,
  );
  assert.throws(
    () => catalog.getProfile(hubAdmin, 'unknown-tool'),
    (err) => err.status === 404,
  );

  // Spoke admin and observer are refused.
  assert.throws(
    () => catalog.getProfile({ kind: 'observer', binding: 'hub', role: 'observer' }),
    (err) => err.status === 403,
  );
  assert.throws(
    () => catalog.getProfile({ kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' }),
    (err) => err.status === 403,
  );
});

test('AgentGitTokenBroker enforces coding-agent lane, repo allowlist, branch prefix, rate limit, and audit redaction', async () => {
  const auditEvents = [];
  const mintCalls = [];
  let nowMs = 1_700_000_000_000;
  const broker = new AgentGitTokenBroker({
    enabled: true,
    allowedRepos: ['example-org/axle'],
    maxMintsPerHour: 2,
    github: {
      async scopedInstallationToken(opts) {
        mintCalls.push(opts);
        return {
          token: SYNTHETIC_TOKEN,
          expiresAt: '2026-12-16T16:00:00Z',
          permissions: opts.permissions,
        };
      },
    },
    audit: {
      async append(ev) {
        auditEvents.push(ev);
      },
    },
    now: () => nowMs,
  });

  const coder = {
    kind: CODING_AGENT_KIND,
    role: 'coding-agent',
    binding: 'hub',
    client: 'axle-coder-claude',
    agentTool: 'claude-code',
  };

  // Refuses non-coding-agent principals (auditor, hub-admin, observer).
  for (const denied of [
    { kind: AUDITOR_KIND, binding: 'hub', agentTool: 'grok-bot' },
    { kind: 'human', role: 'hub-admin', binding: 'hub' },
    { kind: 'observer', binding: 'hub' },
  ]) {
    await assert.rejects(
      () =>
        broker.mintToken(denied, {
          repo: 'example-org/axle',
          branch: 'agent/claude-code/issue-1',
        }),
      (err) => err.status === 403,
    );
  }

  // Refuses unlisted repo & cross-tool / main branches.
  await assert.rejects(
    () =>
      broker.mintToken(coder, {
        repo: 'other-org/secret-repo',
        branch: 'agent/claude-code/issue-1',
      }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => broker.mintToken(coder, { repo: 'example-org/axle', branch: 'main' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      broker.mintToken(coder, {
        repo: 'example-org/axle',
        branch: 'agent/antigravity/issue-1',
      }),
    (err) => err.status === 403,
  );

  // Succeeds for valid coding-agent request with least-privilege permissions and redacted audit.
  const out = await broker.mintToken(coder, {
    repo: 'example-org/axle',
    branch: 'agent/claude-code/issue-2328',
  });
  assert.equal(out.token, SYNTHETIC_TOKEN);
  assert.equal(out.username, 'x-access-token');
  assert.equal(out.branchPrefix, 'agent/claude-code/');
  assert.deepEqual(mintCalls[0], {
    repositories: ['axle'],
    permissions: { contents: 'write', pull_requests: 'write' },
  });
  assert.equal(auditEvents.length, 1);
  assert.equal(auditEvents[0].event, 'agent_git.token_minted');
  assert.ok(!JSON.stringify(auditEvents[0]).includes(SYNTHETIC_TOKEN));

  // Second mint within window succeeds, third hits 429 rate limit.
  await broker.mintToken(coder, {
    repo: 'example-org/axle',
    branch: 'agent/claude-code/issue-2329',
  });
  await assert.rejects(
    () =>
      broker.mintToken(coder, {
        repo: 'example-org/axle',
        branch: 'agent/claude-code/issue-2330',
      }),
    (err) => err.status === 429,
  );

  // After 1 hour window passes, mint succeeds again.
  nowMs += 61 * 60 * 1000;
  const afterWindow = await broker.mintToken(coder, {
    repo: 'example-org/axle',
    branch: 'agent/claude-code/issue-2331',
  });
  assert.equal(afterWindow.token, SYNTHETIC_TOKEN);
});

test('Control API router exposes GET /api/hub/agent-profile(s) and POST /api/hub/agent-git/token', async () => {
  const agentProfiles = new AgentProfileCatalog({ enabled: true, gitPushEnabled: true });
  const agentGitTokens = new AgentGitTokenBroker({
    enabled: true,
    allowedRepos: ['example-org/axle'],
    github: {
      async scopedInstallationToken({ permissions }) {
        return { token: SYNTHETIC_TOKEN, expiresAt: '2026-12-16T16:00:00Z', permissions };
      },
    },
  });
  const router = buildRouter({ agentProfiles, agentGitTokens });
  const coder = {
    kind: CODING_AGENT_KIND,
    role: 'coding-agent',
    binding: 'hub',
    client: 'axle-coder-agy',
    agentTool: 'antigravity',
    scopes: ['agent-profile:read', 'agent-git:push'],
  };

  const matchProfile = router.match('GET', '/api/hub/agent-profile');
  assert.ok(matchProfile.route);
  const prof = await matchProfile.route.handlers[0]({
    principal: coder,
    url: new URL('http://localhost/api/hub/agent-profile'),
    params: matchProfile.params,
  });
  assert.equal(prof.tool, 'antigravity');

  const matchToken = router.match('POST', '/api/hub/agent-git/token');
  assert.ok(matchToken.route);
  const tok = await matchToken.route.handlers[0]({
    principal: coder,
    body: { repo: 'example-org/axle', branch: 'agent/antigravity/issue-2328' },
    params: matchToken.params,
  });
  assert.equal(tok.token, SYNTHETIC_TOKEN);
});

test('AgentProfileCatalog serves shared maintainer skills with SHA-256 digests and stays in sync with Dockerfile and build.yaml', () => {
  const catalog = new AgentProfileCatalog({ enabled: true, gitPushEnabled: false });
  const coder = {
    kind: CODING_AGENT_KIND,
    role: 'coding-agent',
    binding: 'hub',
    client: 'axle-coder-agy',
    agentTool: 'antigravity',
    scopes: ['agent-profile:read'],
  };

  const profile = catalog.getProfile(coder);
  const listed = catalog.listProfiles(coder);

  assert.ok(
    Array.isArray(SHARED_MAINTAINER_SKILL_FILES) && SHARED_MAINTAINER_SKILL_FILES.length >= 3,
  );
  for (const { key, filename } of SHARED_MAINTAINER_SKILL_FILES) {
    assert.ok(profile.files[key], `expected profile.files.${key}`);
    assert.equal(profile.files[key].path, `docs/maintainers/${filename}`);
    assert.match(profile.files[key].sha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(profile.files[key].text.length > 100);
    assert.equal(listed.sharedSkills[key]?.path, `docs/maintainers/${filename}`);
    assert.equal(listed.sharedSkills[key]?.sha256, profile.files[key].sha256);
  }

  // Empty sharedSkillsDir degrades cleanly without crashing or leaking unrelated files.
  const emptyDir = mkdtempSync(path.join(tmpdir(), 'axle-shared-skills-empty-'));
  try {
    const partial = new AgentProfileCatalog({ enabled: true, sharedSkillsDir: emptyDir });
    const partialProfile = partial.getProfile(coder);
    assert.equal(partialProfile.tool, 'antigravity');
    for (const { key } of SHARED_MAINTAINER_SKILL_FILES) {
      assert.equal(partialProfile.files[key], undefined);
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }

  // Packaging parity: Dockerfile copies and build.yaml extraPaths track every baked maintainer doc.
  const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dockerfile = readFileSync(path.join(serviceRoot, 'Dockerfile'), 'utf8');
  const buildYaml = readFileSync(path.join(serviceRoot, 'build.yaml'), 'utf8');
  assert.ok(dockerfile.includes('COPY docs/maintainers/agents /kit/maintainers/agents'));
  assert.ok(dockerfile.includes('COPY docs/maintainers/roles.md /kit/maintainers/roles.md'));
  assert.ok(dockerfile.includes('COPY docs/maintainers/spoke /kit/maintainers/spoke'));
  const hasMaintainersGlob = buildYaml.includes('- docs/maintainers/**');
  assert.ok(
    hasMaintainersGlob ||
      (buildYaml.includes('docs/maintainers/agents/**') &&
        buildYaml.includes('docs/maintainers/roles.md')),
    'build.yaml extraPaths must cover docs/maintainers/**',
  );
  for (const { filename } of SHARED_MAINTAINER_SKILL_FILES) {
    assert.ok(
      dockerfile.includes(`COPY docs/maintainers/${filename} /kit/maintainers/${filename}`),
      `Dockerfile missing COPY for ${filename}`,
    );
    assert.ok(
      hasMaintainersGlob || buildYaml.includes(`docs/maintainers/${filename}`),
      `build.yaml extraPaths missing coverage for ${filename}`,
    );
  }
});
