// Customer edges delegate platform-repo calls to the platform hub. The hub verifies
// the edge's existing fleet GitHub App JWT and files with its own App.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { Docs } from '../src/docs.js';
import { appJwt } from '../src/github.js';
import { HttpError } from '../src/http.js';
import {
  createPlatformEdgeVerifier,
  PlatformHubClient,
  parsePlatformCallers,
  validatePlatformHubUrl,
} from '../src/platform-repos.js';
import { Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

function githubFake() {
  const calls = [];
  return {
    calls,
    appId: '4242',
    privateKeyPem: PEM,
    async ensureIssueLabel(repo, label) {
      calls.push({ name: 'ensureIssueLabel', repo, label });
    },
    async createIssue(repo, input) {
      calls.push({ name: 'createIssue', repo, ...input });
      return {
        number: 7,
        url: `https://github.com/${repo}/issues/7`,
        labels: input.labels,
        state: 'open',
      };
    },
    async getIssue(repo, number) {
      calls.push({ name: 'getIssue', repo, number });
      return {
        number,
        title: 't',
        body: 'b',
        state: number === 3 ? 'closed' : 'open',
        pullRequest: number === 4,
        labels: number === 3 ? ['from:acme'] : ['bug'],
        author: 'a',
        url: 'u',
      };
    },
    async listIssues(repo, query) {
      calls.push({ name: 'listIssues', repo, ...query });
      return [
        {
          number: 1,
          title: 'open',
          body: 'b',
          state: 'open',
          pullRequest: false,
          labels: [],
          author: 'a',
          url: 'u',
        },
        {
          number: 4,
          title: 'pr',
          body: 'b',
          state: 'open',
          pullRequest: true,
          labels: [],
          author: 'a',
          url: 'u',
        },
      ];
    },
    async listDirectory() {
      return [];
    },
    async contentsEntry() {
      return null;
    },
    async searchCode() {
      return { total: 0, incomplete: false, page: 1, perPage: 20, items: [] };
    },
    async searchIssues() {
      return { total: 0, incomplete: false, page: 1, perPage: 20, items: [] };
    },
  };
}

test('platform caller map and hub URL', () => {
  assert.deepEqual(parsePlatformCallers(''), {});
  assert.deepEqual(parsePlatformCallers('4242:acme, 99:other'), { 4242: 'acme', 99: 'other' });
  assert.throws(() => parsePlatformCallers('4242:hub'), /edge id/);
  assert.throws(() => parsePlatformCallers('not-an-id:acme'), /digits/);
  assert.equal(validatePlatformHubUrl('https://mcp.example.test/'), 'https://mcp.example.test');
  assert.throws(() => validatePlatformHubUrl('http://mcp.example.test'), /https/);
  assert.throws(() => validatePlatformHubUrl('https://user:pw@mcp.example.test'), /credentials/);
  const hub = loadConfig({
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
    PLATFORM_REPOS_CALLERS: '4242:acme',
  });
  assert.equal(hub.repos.platformHubUrl, '');
  assert.deepEqual(hub.repos.platformCallers, { 4242: 'acme' });
  assert.throws(
    () =>
      loadConfig({
        HUB_TOKEN: 'h'.repeat(40),
        DB_HOST: 'db.example.test',
        DB_PASSWORD: 'pw',
        PLATFORM_REPOS_URL: 'http://nope',
      }),
    ConfigError,
  );
});

test('verifier: human-shaped tokens fall through, an unlisted App is refused, a listed App is checked with GitHub', async () => {
  const callers = { 4242: 'acme' };
  const seen = [];
  const frozen = () => 1_700_000_000_000;
  const verify = createPlatformEdgeVerifier({
    callers,
    now: frozen,
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization });
      return { ok: true, json: async () => ({ id: 4242 }) };
    },
  });
  assert.equal(await verify('not-a-jwt'), null);
  assert.equal(await verify('a.b.c'), null);
  const unknown = appJwt({ appId: '7', privateKeyPem: PEM, now: frozen });
  const refused = await verify(unknown);
  assert.equal(refused.refused, true);
  assert.equal(seen.length, 0, 'an unlisted App id is refused before GitHub');
  const token = appJwt({ appId: '4242', privateKeyPem: PEM, now: frozen });
  const principal = await verify(token);
  assert.equal(principal.kind, 'platform-edge');
  assert.equal(principal.caller, 'acme');
  assert.equal(principal.appId, '4242');
  assert.equal(seen.length, 1);
  assert.match(seen[0].authorization, /^Bearer /);
  const again = await verify(token);
  assert.equal(again.caller, 'acme');
  assert.equal(seen.length, 1, 'a verified JWT is not checked twice');
});

test('the platform hub files a delegated issue with its own App, redacts, caps, and audits', async () => {
  const github = githubFake();
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      dailyCap: 1,
    },
  });
  const token = `ghp_${'c'.repeat(36)}`;
  const filed = await repos.acceptDelegatedIssue({
    repo: 'axle',
    title: `leak ${token}`,
    body: 'body',
    labels: ['bug', 'from:acme'],
    caller: 'acme',
    actor: 'platform-edge:acme',
    edge: 'acme',
  });
  assert.equal(filed.repo, 'brightwire-ai/axle');
  assert.equal(
    github.calls.some((c) => c.name === 'createIssue' && c.title.includes(token)),
    false,
  );
  assert.match(
    github.calls.find((c) => c.name === 'createIssue').title,
    /\[redacted:github-token\]/,
  );
  assert.deepEqual(github.calls.find((c) => c.name === 'createIssue').labels, ['bug', 'from:acme']);
  assert.equal(audit.events.at(-1).event, 'repo.write');
  assert.equal(audit.events.at(-1).data.caller, 'acme');
  assert.equal(audit.events.at(-1).data.via, 'platform-edge');
  await assert.rejects(
    () =>
      repos.acceptDelegatedIssue({
        repo: 'axle',
        title: 't2',
        body: 'b',
        labels: ['from:acme'],
        caller: 'acme',
        actor: 'platform-edge:acme',
        edge: 'acme',
      }),
    (e) => e.status === 429,
  );
  await assert.rejects(
    () =>
      repos.acceptDelegatedIssue({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: ['from:other'],
        caller: 'acme',
        actor: 'x',
        edge: 'acme',
      }),
    (e) => e.status === 400 && /from:acme/.test(e.message),
  );
});

test('delegated reads on the hub keep the platform-only rules even when the repo is allowlisted', async () => {
  const github = githubFake();
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const open = await repos.issues({
    repo: 'axle',
    actor: 'platform-edge:acme',
    forcePlatform: true,
  });
  assert.deepEqual(
    open.issues.map((issue) => issue.number),
    [1],
  );
  await assert.rejects(
    () =>
      repos.search({
        repo: 'axle',
        q: 'hello',
        kind: 'issues',
        actor: 'platform-edge:acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403,
  );
  const own = await repos.issue({
    repo: 'axle',
    number: 3,
    actor: 'platform-edge:acme',
    owner: 'acme',
    forcePlatform: true,
  });
  assert.equal(own.state, 'closed');
  await assert.rejects(
    () =>
      repos.issue({
        repo: 'axle',
        number: 4,
        actor: 'platform-edge:acme',
        owner: 'acme',
        forcePlatform: true,
      }),
    (e) => e.status === 403 && /pull requests/.test(e.message),
  );
});

test('platform-repos routes admit only the platform-edge principal', async () => {
  const github = githubFake();
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const edge = {
    kind: 'platform-edge',
    appId: '4242',
    caller: 'acme',
    slug: null,
    role: '',
    persona: '',
    scopes: [],
  };
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
    verifyPlatformEdge: async () => edge,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        hubSlug: 'hub',
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jwt = appJwt({ appId: '4242', privateKeyPem: PEM, now: () => Date.now() });
  try {
    const filed = await fetch(`${base}/api/platform-repos/issues`, {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: ['from:acme'],
        caller: 'acme',
      }),
    });
    assert.equal(filed.status, 201);
    const body = await filed.json();
    assert.equal(body.number, 7);
    assert.equal(
      github.calls.some((c) => c.name === 'createIssue'),
      true,
    );
    const hub = await fetch(`${base}/api/platform-repos/issues`, {
      method: 'POST',
      headers: { authorization: `Bearer ${'H'.repeat(48)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: 'axle',
        title: 't',
        body: 'b',
        labels: ['from:acme'],
        caller: 'acme',
      }),
    });
    assert.equal(hub.status, 403);
    const other = await fetch(`${base}/api/repos/axle/file?path=README.md`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    assert.equal(other.status, 403);
    assert.match((await other.json()).error, /platform-repo only/);
  } finally {
    server.close();
  }
});

test('docsDelegate forwards only the platform repo on a customer edge', () => {
  const hub = { enabled: true };
  const edge = new Repos({
    github: { appId: '1', privateKeyPem: 'k' },
    audit: new FakeAudit(),
    config: {
      org: 'tenant-d',
      allowlist: ['tenant-d-fleet'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'ec',
      platformHubUrl: 'https://mcp.example.test',
    },
    platformHub: hub,
  });
  assert.equal(edge.docsDelegate('brightwire-ai/axle'), hub);
  assert.equal(edge.docsDelegate('tenant-d/tenant-d-fleet'), null, 'same org stays local');
  assert.equal(
    edge.docsDelegate('brightwire-ai/other'),
    null,
    'a repo outside the issue allowlist stays local',
  );
  const platform = new Repos({
    github: githubFake(),
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
    platformHub: hub,
  });
  assert.equal(
    platform.docsDelegate('brightwire-ai/axle'),
    null,
    'the platform hub reads with its own App',
  );
  const unsigned = new Repos({
    github: {},
    audit: new FakeAudit(),
    config: { org: 'tenant-d', issueAllowlist: ['brightwire-ai/axle'], issueFrom: 'ec' },
  });
  assert.throws(
    () => unsigned.docsDelegate('brightwire-ai/axle'),
    (e) => e.status === 503,
  );
});

test('platform-repos doc routes serve the issue-allowlist skill to a platform edge', async () => {
  const skill = 'docs/skills/hub-admin/premium-model-use/SKILL.md';
  const github = {
    calls: [],
    async getFile(repo, path, ref) {
      this.calls.push({ name: 'getFile', repo, path, ref });
      if (repo === 'brightwire-ai/axle' && path === skill && ref === 'main')
        return { text: '# premium\n', sha: 'abc' };
      return null;
    },
    async listDirectory(repo, path, ref) {
      this.calls.push({ name: 'listDirectory', repo, path, ref });
      if (
        repo === 'brightwire-ai/axle' &&
        path === 'docs/skills/hub-admin/premium-model-use' &&
        ref === 'main'
      ) {
        return [{ name: 'SKILL.md', path: skill, type: 'file', size: 10, sha: 'abc' }];
      }
      return null;
    },
  };
  const docs = new Docs({ github, config: { repos: ['brightwire-ai/axle'], extraRepos: [] } });
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const edge = {
    kind: 'platform-edge',
    appId: '4242',
    caller: 'ec',
    slug: null,
    role: '',
    persona: '',
    scopes: [],
  };
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
    verifyPlatformEdge: async () => edge,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit: new FakeAudit(),
        breakglass: {},
        repos,
        docs,
        hubSlug: 'hub',
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jwt = appJwt({ appId: '4242', privateKeyPem: PEM, now: () => Date.now() });
  try {
    const read = await fetch(
      `${base}/api/platform-repos/doc?repo=axle&path=${encodeURIComponent(skill)}`,
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    );
    assert.equal(read.status, 200);
    const body = await read.json();
    assert.equal(body.repo, 'brightwire-ai/axle');
    assert.equal(body.path, skill);
    assert.equal(body.ref, 'main');
    assert.match(body.text, /premium/);
    assert.equal(
      github.calls.some(
        (c) => c.name === 'getFile' && c.repo === 'brightwire-ai/axle' && c.ref === 'main',
      ),
      true,
    );
    const list = await fetch(
      `${base}/api/platform-repos/doc-list?repo=brightwire-ai/axle&path=docs/skills/hub-admin/premium-model-use`,
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    );
    assert.equal(list.status, 200);
    assert.equal((await list.json()).entries[0].path, skill);
    const denied = await fetch(
      `${base}/api/platform-repos/doc?repo=axle&path=${encodeURIComponent(skill)}`,
      {
        headers: { authorization: `Bearer ${'H'.repeat(48)}` },
      },
    );
    assert.equal(denied.status, 403);
    const other = await fetch(
      `${base}/api/platform-repos/doc?repo=your-org/fleet-repo&path=README.md`,
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    );
    assert.equal(other.status, 403);
    assert.match((await other.json()).error, /issue allowlist/);
  } finally {
    server.close();
  }
});

test('PlatformHubClient posts to the platform hub and does not echo the signing key', async () => {
  const seen = [];
  const client = new PlatformHubClient({
    baseUrl: 'https://mcp.example.test',
    appId: '4242',
    privateKeyPem: PEM,
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: init.body });
      return {
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({
            repo: 'brightwire-ai/axle',
            number: 1,
            url: 'u',
            labels: ['from:acme'],
          }),
      };
    },
  });
  const out = await client.createIssue({
    repo: 'brightwire-ai/axle',
    title: 't',
    body: 'b',
    labels: ['from:acme'],
    caller: 'acme',
  });
  assert.equal(out.number, 1);
  assert.match(seen[0].url, /^https:\/\/mcp\.example\.test\/platform-repos\/issues$/);
  assert.match(seen[0].authorization, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(seen[0].authorization.includes(PEM.slice(0, 40)), false);
  const skill = 'docs/skills/hub-admin/premium-model-use/SKILL.md';
  const doc = await client.doc({ repo: 'brightwire-ai/axle', path: skill, ref: 'main' });
  assert.equal(doc.number, 1);
  const listed = new URL(seen[1].url);
  assert.equal(listed.pathname, '/platform-repos/doc');
  assert.equal(listed.searchParams.get('path'), skill);
  assert.equal(listed.searchParams.get('ref'), 'main');
  const dir = await client.docList({
    repo: 'brightwire-ai/axle',
    path: 'docs/skills/hub-admin/premium-model-use',
  });
  assert.equal(dir.number, 1);
  assert.equal(new URL(seen[2].url).pathname, '/platform-repos/doc-list');
});

test('delegated closed-issue reads stay scoped to from:<caller> across hub-agent and hub-admin callers', async () => {
  const issueLabels = new Map([[99, ['from:acme']]]);
  const platformGithub = {
    async getIssue(repo, number) {
      return {
        number,
        title: 'Closed report',
        body: 'details',
        state: 'closed',
        pullRequest: false,
        labels: issueLabels.get(number) || [],
        author: 'bot',
        url: `https://github.com/${repo}/issues/${number}`,
      };
    },
  };
  const platformRepos = new Repos({
    github: platformGithub,
    audit: new FakeAudit(),
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
    },
  });
  const acmeEdgeJwt = appJwt({ appId: '4242', privateKeyPem: PEM, now: () => Date.now() });
  const otherEdgeJwt = appJwt({ appId: '4343', privateKeyPem: PEM, now: () => Date.now() });
  const humanJwt = 'hdr.eyJzdWIiOiJhZG1pbiJ9.sig';
  const agentTok = 'axh_main_testtoken1234567890';
  const agentHash = sha256Hex(agentTok);

  const verifyPlatformEdge = async (token) => {
    const caller = token === acmeEdgeJwt ? 'acme' : token === otherEdgeJwt ? 'other' : null;
    if (!caller) return null;
    return {
      kind: 'platform-edge',
      appId: caller === 'acme' ? '4242' : '4343',
      caller,
      slug: null,
      role: '',
      persona: '',
      scopes: [],
    };
  };
  const platformServer = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit: new FakeAudit(),
        breakglass: {},
        repos: platformRepos,
        hubSlug: 'hub',
      }),
      authenticator: createAuthenticator({
        hubToken: 'H'.repeat(48),
        lookupTenantToken: async () => null,
        verifyPlatformEdge,
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => platformServer.listen(0, '127.0.0.1', resolve));
  const platformBase = `http://127.0.0.1:${platformServer.address().port}`;

  const makeEdgeServer = (caller, edgeToken) => {
    const client = {
      enabled: true,
      async issue(number, query) {
        const qs = new URLSearchParams(query).toString();
        const res = await fetch(`${platformBase}/api/platform-repos/issues/${number}?${qs}`, {
          headers: { authorization: `Bearer ${edgeToken}` },
        });
        const json = await res.json();
        if (!res.ok) throw new HttpError(res.status, json.error);
        return json;
      },
    };
    const edgeRepos = new Repos({
      github: { appId: '4242', privateKeyPem: PEM },
      audit: new FakeAudit(),
      config: {
        org: `${caller}-org`,
        allowlist: [`${caller}-fleet`],
        issueAllowlist: ['brightwire-ai/axle'],
        issueFrom: caller,
        hubSlug: 'hub',
        platformHubUrl: platformBase,
      },
      platformHub: client,
    });
    const edgeServer = createServer(
      createHandler({
        router: buildRouter({
          tenants: {},
          directives: {},
          telemetry: {},
          requests: null,
          tokens: {},
          audit: new FakeAudit(),
          breakglass: {},
          repos: edgeRepos,
          hubSlug: 'hub',
        }),
        authenticator: createAuthenticator({
          hubToken: 'E'.repeat(48),
          lookupTenantToken: async (hash) => {
            if (hash === agentHash) {
              return {
                kind: 'hub-agent',
                slug: 'hub',
                persona: 'main',
                role: 'admin',
                scopes: ['repos:read'],
              };
            }
            return null;
          },
          oidc: {
            async verify(tok) {
              if (tok === humanJwt) {
                return {
                  kind: 'human',
                  role: 'hub-admin',
                  binding: 'hub',
                  email: 'admin@example.test',
                  client: 'axle-mcp',
                  scopes: ['repos:read'],
                };
              }
              throw new Error('unexpected token');
            },
          },
        }),
        readiness: async () => true,
      }),
    );
    return edgeServer;
  };

  const acmeServer = makeEdgeServer('acme', acmeEdgeJwt);
  const otherServer = makeEdgeServer('other', otherEdgeJwt);
  await new Promise((resolve) => acmeServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => otherServer.listen(0, '127.0.0.1', resolve));
  const acmeBase = `http://127.0.0.1:${acmeServer.address().port}`;
  const otherBase = `http://127.0.0.1:${otherServer.address().port}`;

  try {
    // 1. With from:acme intact, both hub-agent and hub-admin callers on acme can read closed #99.
    for (const [label, tok] of [
      ['hub-agent', agentTok],
      ['hub-admin', humanJwt],
    ]) {
      const res = await fetch(`${acmeBase}/api/repos/axle/issues/99`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(res.status, 200, `${label} should read closed from:acme issue`);
      const body = await res.json();
      assert.equal(body.number, 99);
      assert.deepEqual(body.labels, ['from:acme']);
    }

    // 2. Unrelated caller edge (other) is refused on closed #99.
    for (const [label, tok] of [
      ['hub-agent', agentTok],
      ['hub-admin', humanJwt],
    ]) {
      const res = await fetch(`${otherBase}/api/repos/axle/issues/99`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(res.status, 403, `unrelated edge ${label} must be refused`);
      assert.match(
        (await res.json()).error,
        /a closed platform issue is readable only when this caller filed it or is affected by it/,
      );
    }

    // 3. When from:acme is replaced with from:hub, acme gets 403 on both routes.
    issueLabels.set(99, ['from:hub']);
    for (const [label, tok] of [
      ['hub-agent', agentTok],
      ['hub-admin', humanJwt],
    ]) {
      const res = await fetch(`${acmeBase}/api/repos/axle/issues/99`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(
        res.status,
        403,
        `${label} must be refused when from:acme is replaced by from:hub`,
      );
      assert.match(
        (await res.json()).error,
        /a closed platform issue is readable only when this caller filed it or is affected by it/,
      );
    }
  } finally {
    platformServer.close();
    acmeServer.close();
    otherServer.close();
  }
});
