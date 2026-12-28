// Same-tenant source reads: allowlisted text on main, or at one 40-hex commit id, plus that commit's SHA.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintRunnerBootstrapToken,
  mintTenantToken,
} from '../src/auth.js';
import { HttpError } from '../src/http.js';
import { parseTenantPolicies } from '../src/runners.js';
import {
  DEFAULT_SOURCE_PATHS,
  isSecretSourcePath,
  parseSourcePaths,
  TenantSource,
} from '../src/source.js';
import { FakeAudit } from './fakes.js';

const SHA = 'a'.repeat(40);
const BLOB = 'b'.repeat(40);
const REPO = 'your-org/content-repo';
const PAGE =
  "---\nimport Layout from '../layouts/Page.astro';\n---\n<Layout>LAYOUT_IMPORT_SENTINEL</Layout>\n";
const TOKEN = `ghp_${'A'.repeat(36)}`;

function entry(text, extra = {}) {
  const buf = Buffer.from(text, 'utf8');
  return {
    type: 'file',
    size: buf.length,
    encoding: 'base64',
    content: buf.toString('base64'),
    sha: BLOB,
    ...extra,
  };
}

function policies(raw) {
  return parseTenantPolicies(JSON.stringify(raw), { paths: ['wiki/**'], ops: ['write'] });
}

const BASE = {
  example: [
    { repo: REPO, paths: ['wiki/**'], ops: ['write', 'replace'] },
    { repo: 'brightwire-ai/other', paths: ['content/**'], ops: ['write'] },
  ],
  acme: 'your-org/acme-content',
};

function harness(raw = BASE, { githubExtra } = {}) {
  const calls = [];
  const files = new Map([
    [`${REPO}\tsite/pages/index.astro`, entry(PAGE)],
    [`${REPO}\tsite/pages/how-we-work.astro`, entry('how we work\n')],
    [`${REPO}\tsite/pages/consultation.astro`, entry('consultation\n')],
    [`${REPO}\t.github/CODEOWNERS`, entry('/site/pages/**/*.astro @clean-casey\n')],
    [`${REPO}\tsite/pages/leaky.astro`, entry(`${PAGE}\nconst key = "${TOKEN}";\n`)],
    [`${REPO}\twiki/home.md`, entry('# wiki\n')],
    ['your-org/acme-content\tsite/pages/index.astro', entry('acme home\n')],
  ]);
  const github = {
    headSha: async (repo, branch) => {
      calls.push(['headSha', repo, branch]);
      if (githubExtra?.headSha) return githubExtra.headSha(repo, branch);
      return SHA;
    },
    contentsEntry: async (repo, path, ref) => {
      calls.push(['contents', repo, path, ref]);
      if (githubExtra?.contentsEntry) return githubExtra.contentsEntry(repo, path, ref);
      return files.get(`${repo}\t${path}`) ?? null;
    },
  };
  const audit = new FakeAudit();
  const src = new TenantSource({
    github,
    audit,
    config: { tenantPolicies: policies(raw), maxFileBytes: 256 * 1024 },
  });
  return { src, audit, calls, github };
}

test('sourcePaths: default is site and CODEOWNERS; an explicit list replaces it; broad globs are refused', () => {
  assert.deepEqual([...DEFAULT_SOURCE_PATHS], ['site/**', '.github/CODEOWNERS']);
  assert.equal(parseSourcePaths(undefined, 'where'), null);
  assert.deepEqual(parseSourcePaths(['wiki/**', 'site/**', '.github/CODEOWNERS'], 'where'), [
    'wiki/**',
    'site/**',
    '.github/CODEOWNERS',
  ]);
  for (const glob of [
    '**',
    '*',
    '.github/**',
    '.github/workflows/**',
    'site/../../etc/**',
    '/etc/**',
    'README.md',
    'secrets/**',
  ]) {
    assert.throws(
      () => parseSourcePaths([glob], 'RUNNER_TENANT_REPOS: example/r'),
      /source path glob/,
      glob,
    );
  }
  assert.throws(() => parseSourcePaths([], 'where'), /non-empty/);
  const parsed = policies({
    example: [
      {
        repo: REPO,
        paths: ['wiki/**'],
        ops: ['write'],
        sourcePaths: ['wiki/**', 'content/**', 'datasets/**', 'dashboards/**'],
      },
      { repo: 'brightwire-ai/other', paths: ['content/**'], ops: ['write'] },
    ],
    legacy: 'your-org/legacy-content',
  });
  assert.deepEqual(parsed.example[0].sourcePaths, [
    'wiki/**',
    'content/**',
    'datasets/**',
    'dashboards/**',
  ]);
  assert.equal(parsed.example[1].sourcePaths, undefined);
  assert.equal(
    parsed.legacy[0].sourcePaths,
    undefined,
    'a legacy string entry keeps the default allowlist',
  );
  const parsedWithApp = policies({
    alpha: [
      { repo: REPO, paths: ['wiki/**'], ops: ['write'] },
      {
        repo: 'example-org/alpha-app',
        paths: ['src/**', 'tests/**'],
        ops: ['write'],
        sourcePaths: ['src/**', 'tests/**', 'README.md', 'pyproject.toml', '.github/CODEOWNERS'],
      },
    ],
  });
  assert.deepEqual(parsedWithApp.alpha[1].sourcePaths, [
    'src/**',
    'tests/**',
    'README.md',
    'pyproject.toml',
    '.github/CODEOWNERS',
  ]);
  for (const badAppGlob of [
    '**',
    '*',
    '*.py',
    '*/**',
    '.github/**',
    '.github/workflows/**',
    '.git/**',
    '.env',
    '.env.local',
    '.ssh/**',
    'secrets/**',
    'credentials/**',
    'keys/**',
    'src/../../etc/**',
    '/etc/passwd',
  ]) {
    assert.throws(
      () =>
        policies({
          alpha: [
            { repo: REPO, paths: ['wiki/**'], ops: ['write'] },
            {
              repo: 'example-org/alpha-app',
              paths: ['src/**'],
              ops: ['write'],
              sourcePaths: [badAppGlob],
            },
          ],
        }),
      /source path glob/,
      badAppGlob,
    );
  }
  assert.equal(isSecretSourcePath('site/.env'), true);
  assert.equal(isSecretSourcePath('site/.env.local'), true);
  assert.equal(isSecretSourcePath('site/secrets/token.txt'), true);
  assert.equal(isSecretSourcePath('site/pages/index.astro'), false);
});

test('read returns main contents and the commit sha for allowlisted site pages and CODEOWNERS', async () => {
  const { src, audit, calls } = harness();
  const page = await src.read({
    slug: 'example',
    path: 'site/pages/index.astro',
    actor: 'tenant:example/sophia-marketing',
  });
  assert.equal(page.repo, REPO);
  assert.equal(page.ref, 'main');
  assert.equal(page.sha, SHA);
  assert.equal(page.blob, BLOB);
  assert.equal(page.path, 'site/pages/index.astro');
  assert.equal(page.encoding, 'utf-8');
  assert.equal(page.content, PAGE);
  assert.match(page.content, /import Layout/);
  assert.equal(page.redactions, 0);
  assert.deepEqual(calls, [
    ['headSha', REPO, 'main'],
    ['contents', REPO, 'site/pages/index.astro', 'main'],
  ]);
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, 'source.read');
  assert.equal(audit.events[0].slug, 'example');
  assert.equal(audit.events[0].actor, 'tenant:example/sophia-marketing');
  assert.equal(audit.events[0].subject, 'site/pages/index.astro');
  assert.equal(JSON.stringify(audit.events[0]).includes('LAYOUT_IMPORT_SENTINEL'), false);
  assert.equal(JSON.stringify(audit.events[0]).includes(PAGE), false);
  for (const path of [
    'site/pages/how-we-work.astro',
    'site/pages/consultation.astro',
    '.github/CODEOWNERS',
  ]) {
    const out = await src.read({
      slug: 'example',
      path,
      actor: 'tenant:example/diana-designer',
    });
    assert.equal(out.sha, SHA);
    assert.equal(out.repo, REPO);
    assert.ok(out.content.length > 0, path);
  }
  const again = await src.read({
    slug: 'example',
    path: 'site/pages/index.astro',
    ref: 'main',
    actor: 'tenant:example',
  });
  assert.equal(again.sha, SHA);
});

test('a 40-hex commit id is read at that commit and is not resolved as a branch', async () => {
  const COMMIT = 'c'.repeat(40);
  const AT = 'commit-specific page\n';
  const { src, audit, calls } = harness(BASE, {
    githubExtra: {
      headSha: async () => {
        throw new Error('headSha must not be called for a commit id');
      },
      contentsEntry: async (repo, path, ref) => {
        if (repo === REPO && path === 'site/pages/index.astro' && ref === COMMIT) return entry(AT);
        return null;
      },
    },
  });
  const page = await src.read({
    slug: 'example',
    path: 'site/pages/index.astro',
    ref: COMMIT.toUpperCase(),
    actor: 'tenant:example',
  });
  assert.equal(page.ref, COMMIT);
  assert.equal(page.sha, COMMIT);
  assert.equal(page.blob, BLOB);
  assert.equal(page.content, AT);
  assert.equal(
    calls.some((c) => c[0] === 'headSha'),
    false,
  );
  assert.deepEqual(calls, [['contents', REPO, 'site/pages/index.astro', COMMIT]]);
  assert.equal(audit.events[0].data.sha, COMMIT);
  assert.equal(audit.events[0].data.ref, COMMIT);
  assert.equal(audit.events[0].data.blob, BLOB);
  assert.equal(JSON.stringify(audit.events[0]).includes(AT), false);
  await assert.rejects(
    src.read({ slug: 'example', path: 'site/pages/missing.astro', ref: COMMIT }),
    (e) =>
      e.status === 404 &&
      e.message === `no such file at commit ${COMMIT}: site/pages/missing.astro`,
  );
});

test('a legacy content repo and an explicit sourcePaths list stay inside their own allowlist', async () => {
  const { src, calls } = harness();
  const acme = await src.read({
    slug: 'acme',
    path: 'site/pages/index.astro',
    actor: 'tenant:acme',
  });
  assert.equal(acme.repo, 'your-org/acme-content');
  assert.equal(acme.content, 'acme home\n');
  assert.ok(
    calls.every((c) => c[1] !== 'brightwire-ai/other'),
    'the second runner repo is never read',
  );
  await assert.rejects(
    src.read({ slug: 'example', path: 'wiki/home.md', actor: 'tenant:example' }),
    (e) => e.status === 403 && /source allowlist/.test(e.message),
  );
  const wiki = harness({
    notes: [
      {
        repo: 'your-org/notes-content',
        paths: ['wiki/**'],
        ops: ['write'],
        sourcePaths: ['wiki/**'],
      },
    ],
  });
  wiki.github.contentsEntry = async (repo, path) =>
    repo === 'your-org/notes-content' && path === 'wiki/home.md' ? entry('# notes\n') : null;
  const home = await wiki.src.read({ slug: 'notes', path: 'wiki/home.md', actor: 'tenant:notes' });
  assert.equal(home.content, '# notes\n');
  await assert.rejects(
    wiki.src.read({ slug: 'notes', path: 'site/pages/index.astro', actor: 'tenant:notes' }),
    (e) => e.status === 403 && /wiki\/\*\*/.test(e.message),
  );
});

test('refuses other refs, secret paths, binaries, missing files and other repos before or without returning bytes', async () => {
  const { src, calls, audit } = harness();
  const before = calls.length;
  for (const ref of [
    'site-preview/brightwire',
    'v1.2.3',
    'refs/tags/v1',
    'refs/heads/main',
    'abc1234',
    'd'.repeat(39),
    'e'.repeat(41),
    'MAIN',
  ]) {
    await assert.rejects(
      src.read({ slug: 'example', path: 'site/pages/index.astro', ref }),
      (e) => e.status === 400 && /40-hex commit id/.test(e.message),
      ref,
    );
  }
  await assert.rejects(
    src.read({ slug: 'example', path: '' }),
    (e) => e.status === 400 && /path is required/.test(e.message),
  );
  await assert.rejects(
    src.read({ slug: 'example', path: '.github/workflows/publish.yml' }),
    (e) => e.status === 403 && /source allowlist/.test(e.message),
  );
  await assert.rejects(
    src.read({ slug: 'example', path: 'site/.env' }),
    (e) => e.status === 403 && /not a readable source path/.test(e.message),
  );
  await assert.rejects(
    src.read({ slug: 'example', path: 'site/secrets/token.txt' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    src.read({ slug: 'example', path: 'site/media/hero.png' }),
    (e) => e.status === 415,
  );
  await assert.rejects(
    src.read({ slug: 'example', path: '../etc/passwd' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    src.read({ slug: 'nobody', path: 'site/pages/index.astro' }),
    (e) => e.status === 403 && /no content repository/.test(e.message),
  );
  assert.equal(calls.length, before, 'refused reads do not call GitHub');
  await assert.rejects(
    src.read({ slug: 'example', path: 'site/pages/missing.astro' }),
    (e) => e.status === 404 && /no such file on main/.test(e.message),
  );
  assert.equal(audit.events.length, 0, 'a miss is not audited as a successful read');
});

test('redacts secret-shaped text, caps size, and refuses non-files', async () => {
  const { src, audit } = harness();
  const leaky = await src.read({
    slug: 'example',
    path: 'site/pages/leaky.astro',
    actor: 'tenant:example/sophia-marketing',
  });
  assert.match(leaky.content, /LAYOUT_IMPORT_SENTINEL/);
  assert.equal(leaky.content.includes(TOKEN), false);
  assert.match(leaky.content, /\[redacted:github-token\]/);
  assert.equal(leaky.redactions, 1);
  assert.equal(JSON.stringify(audit.events.at(-1)).includes(TOKEN), false);
  assert.equal(JSON.stringify(audit.events.at(-1)).includes('LAYOUT_IMPORT_SENTINEL'), false);

  const big = harness(BASE, {
    githubExtra: { contentsEntry: async () => entry('x', { size: 300 * 1024, content: '' }) },
  });
  await assert.rejects(
    big.src.read({ slug: 'example', path: 'site/pages/index.astro' }),
    (e) => e.status === 413,
  );

  const dir = harness(BASE, {
    githubExtra: { contentsEntry: async () => [{ type: 'dir', name: 'pages' }] },
  });
  await assert.rejects(
    dir.src.read({ slug: 'example', path: 'site/pages/index.astro' }),
    (e) => e.status === 400 && /directory/.test(e.message),
  );

  const link = harness(BASE, {
    githubExtra: { contentsEntry: async () => ({ type: 'symlink', size: 1, sha: BLOB }) },
  });
  await assert.rejects(
    link.src.read({ slug: 'example', path: 'site/pages/index.astro' }),
    (e) => e.status === 415 && /symlink/.test(e.message),
  );

  const binary = harness(BASE, {
    githubExtra: {
      contentsEntry: async () =>
        entry('ok', { content: Buffer.from([0, 1, 2, 3, 4]).toString('base64'), size: 5 }),
    },
  });
  await assert.rejects(
    binary.src.read({ slug: 'example', path: 'site/pages/index.astro' }),
    (e) => e.status === 415 && /not a text file/.test(e.message),
  );

  const refused = harness(BASE, {
    githubExtra: {
      headSha: async () => {
        const err = new Error('nope');
        err.status = 403;
        throw err;
      },
    },
  });
  await assert.rejects(
    refused.src.read({ slug: 'example', path: 'site/pages/index.astro' }),
    (e) => e.status === 502 && /fleet-repo App installation/.test(e.message),
  );

  const named = new TenantSource({
    github: {
      headSha: async () => {
        const err = new Error('nope');
        err.status = 403;
        throw err;
      },
    },
    audit: new FakeAudit(),
    config: {
      tenantPolicies: policies({
        example: [{ repo: 'example-org/example-content', paths: ['site/**'], ops: ['write'] }],
      }),
      githubAppSlug: 'example-fleet-app',
    },
  });
  await assert.rejects(
    named.read({ slug: 'example', path: 'site/index.md' }),
    (e) =>
      e.status === 502 &&
      /example-fleet-app App installation is missing contents read/.test(e.message),
  );
  const injected = new TenantSource({
    github: {
      headSha: async () => {
        const err = new Error('nope');
        err.status = 403;
        throw err;
      },
    },
    audit: new FakeAudit(),
    config: {
      tenantPolicies: policies({
        example: [{ repo: 'example-org/example-content', paths: ['site/**'], ops: ['write'] }],
      }),
      githubAppSlug: 'example-fleet-app\nlogged-in-as-other',
    },
  });
  await assert.rejects(
    injected.read({ slug: 'example', path: 'site/index.md' }),
    (e) =>
      e.status === 502 &&
      e.message.includes('fleet-repo App installation') &&
      !e.message.includes('logged-in-as-other') &&
      !/[\r\n]/.test(e.message),
  );

  const off = new TenantSource({
    github: null,
    audit: new FakeAudit(),
    config: { tenantPolicies: policies(BASE) },
  });
  await assert.rejects(
    off.read({ slug: 'example', path: 'site/pages/index.astro' }),
    (e) => e.status === 503,
  );
});

test('route: sophia reads index.astro; other tenants, hub agents and runners do not', async () => {
  const { src, audit, calls } = harness();
  const example = mintTenantToken('example');
  const acme = mintTenantToken('acme');
  const agent = mintHubAgentToken('deployment');
  const runner = mintRunnerBootstrapToken('11111111-2222-3333-4444-555555555555');
  const lookupTenantToken = async (hash) => {
    if (hash === example.hash) return { id: 't1', slug: 'example' };
    if (hash === acme.hash) return { id: 't2', slug: 'acme' };
    if (hash === agent.hash)
      return {
        id: 'a1',
        slug: 'hub',
        kind: 'hub-agent',
        persona: 'deployment',
        role: 'deployment',
        scopes: ['repos:read', 'runners:create'],
      };
    return null;
  };
  const lookupRunnerToken = async (hash) =>
    hash === runner.hash
      ? { runnerId: '11111111-2222-3333-4444-555555555555', slug: 'example' }
      : null;
  const tenants = {
    mustExist: async (slug) => {
      if (!['example', 'acme'].includes(slug)) throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    tenantSource: src,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator: createAuthenticator({
        hubToken: 'H'.repeat(48),
        lookupTenantToken,
        lookupRunnerToken,
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, token, headers = {}) =>
    fetch(base + path, { headers: { authorization: `Bearer ${token}`, ...headers } });
  try {
    const ok = await get('/api/tenants/example/source?path=site/pages/index.astro', example.token, {
      'x-axle-persona': 'sophia-marketing',
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.repo, REPO);
    assert.equal(body.sha, SHA);
    assert.equal(body.ref, 'main');
    assert.match(body.content, /import Layout/);
    assert.equal(audit.events.at(-1).actor, 'tenant:example/sophia-marketing');
    assert.equal(JSON.stringify(audit.events.at(-1)).includes('LAYOUT_IMPORT_SENTINEL'), false);

    const hub = await get('/api/tenants/example/source?path=.github/CODEOWNERS', 'H'.repeat(48));
    assert.equal(hub.status, 200);
    assert.match((await hub.json()).content, /CODEOWNERS|clean-casey/);
    assert.equal(audit.events.at(-1).actor, 'hub');

    assert.equal(
      (await get('/api/tenants/acme/source?path=site/pages/index.astro', example.token)).status,
      403,
    );
    assert.equal(
      (
        await get(
          '/api/tenants/example/source?path=site/pages/index.astro&repo=example-org/unlisted-repo',
          example.token,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await get(
          '/api/tenants/example/source?path=site/pages/index.astro&repo=bad-repo',
          example.token,
        )
      ).status,
      400,
    );
    // Secondary repo without sourcePaths is default-deny (403).
    assert.equal(
      (
        await get(
          '/api/tenants/example/source?path=content/index.md&repo=brightwire-ai/other',
          example.token,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await get(
          '/api/tenants/example/source?path=site/pages/index.astro&ref=site-preview/brightwire',
          example.token,
        )
      ).status,
      400,
    );
    const pinned = await get(
      `/api/tenants/example/source?path=site/pages/index.astro&ref=${'c'.repeat(40)}`,
      example.token,
    );
    assert.equal(pinned.status, 200);
    const pinnedBody = await pinned.json();
    assert.equal(pinnedBody.ref, 'c'.repeat(40));
    assert.equal(pinnedBody.sha, 'c'.repeat(40));
    assert.equal(pinnedBody.blob, BLOB);
    assert.match(pinnedBody.content, /import Layout/);
    assert.equal(calls.filter((c) => c[0] === 'headSha' && c[2] === 'c'.repeat(40)).length, 0);
    assert.ok(calls.some((c) => c[0] === 'contents' && c[3] === 'c'.repeat(40)));
    assert.equal(
      (
        await get(
          `/api/tenants/example/source?path=site/pages/index.astro&ref=${'c'.repeat(7)}`,
          example.token,
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await get(
          '/api/tenants/example/source?path=site/pages/index.astro&ref=v1.2.3',
          example.token,
        )
      ).status,
      400,
    );
    assert.equal((await get('/api/tenants/example/source', example.token)).status, 400);
    assert.equal(
      (await get('/api/tenants/example/source?path=site/pages/index.astro', agent.token)).status,
      403,
    );
    assert.equal(
      (await get('/api/tenants/example/source?path=site/pages/index.astro', runner.token)).status,
      403,
    );
    const post = await fetch(`${base}/api/tenants/example/source?path=site/pages/index.astro`, {
      method: 'POST',
      headers: { authorization: `Bearer ${example.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 405);
    assert.equal(
      calls.some((c) => c[1] === 'brightwire-ai/other'),
      false,
    );

    const bare = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: new FakeAudit(),
      breakglass: {},
    });
    const off = createServer(
      createHandler({
        router: bare,
        authenticator: createAuthenticator({ hubToken: 'H'.repeat(48), lookupTenantToken }),
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => off.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(
        `http://127.0.0.1:${off.address().port}/api/tenants/example/source?path=site/pages/index.astro`,
        {
          headers: { authorization: `Bearer ${example.token}` },
        },
      );
      assert.equal(res.status, 503);
    } finally {
      off.close();
    }
  } finally {
    server.close();
  }
});

test('multi-repo source reads: secondary app repo requires explicit sourcePaths and reads immutable commits', async () => {
  const APP_REPO = 'example-org/alpha-app';
  const CONTENT_REPO = 'example-org/alpha-content';
  const APP_SHA = 'd'.repeat(40);
  const { src, audit, calls } = harness(
    {
      alpha: [
        { repo: CONTENT_REPO, paths: ['site/**', 'wiki/**'], ops: ['write'] },
        {
          repo: APP_REPO,
          paths: ['src/**', 'tests/**'],
          ops: ['write'],
          sourcePaths: ['src/**', 'tests/**', 'README.md', 'pyproject.toml', '.github/CODEOWNERS'],
        },
        {
          repo: 'example-org/alpha-locked',
          paths: ['src/**'],
          ops: ['write'],
        },
      ],
      beta: 'example-org/beta-content',
    },
    {
      githubExtra: {
        headSha: async (repo) => (repo === APP_REPO ? APP_SHA : SHA),
        contentsEntry: async (repo, file) => {
          if (repo === CONTENT_REPO && file === 'site/pages/index.astro') return entry(PAGE);
          if (repo === APP_REPO && file === 'src/app.py')
            return entry('def main():\n    return 1\n');
          if (repo === APP_REPO && file === 'pyproject.toml')
            return entry('[project]\nname = "alpha-app"\n');
          if (repo === APP_REPO && file === 'secrets/api.key') return entry('nope\n');
          if (repo === APP_REPO && file === '.github/workflows/ci.yml') return entry('name: ci\n');
          return null;
        },
      },
    },
  );

  // Default (no repo) still reads the content repository.
  const site = await src.read({
    slug: 'alpha',
    path: 'site/pages/index.astro',
    actor: 'tenant:alpha/editor',
  });
  assert.equal(site.repo, CONTENT_REPO);
  assert.equal(site.sha, SHA);

  // Secondary app repo with explicit sourcePaths reads pinned files at immutable commit.
  const app = await src.read({
    slug: 'alpha',
    repo: APP_REPO,
    path: 'src/app.py',
    ref: APP_SHA,
    actor: 'tenant:alpha/reviewer',
  });
  assert.equal(app.repo, APP_REPO);
  assert.equal(app.ref, APP_SHA);
  assert.equal(app.sha, APP_SHA);
  assert.match(app.content, /def main/);
  assert.equal(audit.events.at(-1).data.repo, APP_REPO);

  // Exact root file allowlisted on secondary app repo.
  const pyproject = await src.read({
    slug: 'alpha',
    repo: APP_REPO,
    path: 'pyproject.toml',
    actor: 'tenant:alpha/engineering',
  });
  assert.equal(pyproject.repo, APP_REPO);
  assert.match(pyproject.content, /alpha-app/);

  // Secondary repo without sourcePaths is default-deny.
  await assert.rejects(
    src.read({ slug: 'alpha', repo: 'example-org/alpha-locked', path: 'src/app.py' }),
    (e) => e.status === 403 && /sourcePaths/.test(e.message),
  );

  // Other tenant's repo and unlisted repos are denied.
  await assert.rejects(
    src.read({ slug: 'alpha', repo: 'example-org/beta-content', path: 'site/pages/index.astro' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    src.read({ slug: 'alpha', repo: 'example-org/unlisted', path: 'src/app.py' }),
    (e) => e.status === 403,
  );

  // Malformed repo is 400.
  await assert.rejects(
    src.read({ slug: 'alpha', repo: '../bad', path: 'src/app.py' }),
    (e) => e.status === 400,
  );

  // Secret paths and workflows stay refused even on app repo.
  await assert.rejects(
    src.read({ slug: 'alpha', repo: APP_REPO, path: 'secrets/api.key' }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    src.read({ slug: 'alpha', repo: APP_REPO, path: '.github/workflows/ci.yml' }),
    (e) => e.status === 403,
  );
  assert.equal(
    calls.some((c) => c[1] === 'example-org/beta-content'),
    false,
  );
});
