// Read-only repository access for hub personas (repos.js, redact.js): allowlist resolution (names in
// the org, owner/name, globs), tree/file/search/pulls against a mocked GitHub App, the size cap and
// binary refusal, gitleaks-style redaction on the way out, `repo.read` audit events, the route scopes
// (repos:read, grandfathered tenants:read) and the 503 when unconfigured.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { looksLikeText, redactSecrets } from '../src/redact.js';
import {
  parseAllowlist,
  Repos,
  validateFilePath,
  validatePullState,
  validateQuery,
} from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { extractSources } from '../src/sources.js';
import { FakeAudit } from './fakes.js';

const T0 = Date.parse('2026-09-21T13:00:00Z');
const ORG = 'example-org';
const ALLOW = [
  'axle',
  'example-fleet',
  'agent-packs',
  'site-platform',
  'ghost-theme-*',
  'pulse-docs-*',
  'other-org/shared-lib',
];

/** GitHub App stand-in with the five read methods repos.js uses. */
class FakeGitHub {
  constructor() {
    this.calls = [];
    this.installed = [
      {
        fullName: 'example-org/axle',
        name: 'axle',
        description: 'platform',
        defaultBranch: 'main',
        private: true,
        url: 'https://github.com/example-org/axle',
        pushedAt: '2026-09-21T12:00:00Z',
      },
      {
        fullName: 'example-org/site-platform',
        name: 'site-platform',
        description: 'agent-first sites',
        defaultBranch: 'main',
        private: true,
        url: 'https://github.com/example-org/site-platform',
        pushedAt: null,
      },
      {
        fullName: 'example-org/ghost-theme-acme',
        name: 'ghost-theme-acme',
        description: null,
        defaultBranch: 'main',
        private: true,
        url: 'https://github.com/example-org/ghost-theme-acme',
        pushedAt: null,
      },
      {
        fullName: 'example-org/acme-content',
        name: 'acme-content',
        description: 'tenant content, never listed',
        defaultBranch: 'main',
        private: true,
        url: 'https://github.com/example-org/acme-content',
        pushedAt: null,
      },
      {
        fullName: 'other-org/shared-lib',
        name: 'shared-lib',
        description: null,
        defaultBranch: 'main',
        private: false,
        url: 'https://github.com/other-org/shared-lib',
        pushedAt: null,
      },
    ];
    this.dirs = {
      'example-org/site-platform|main|': [
        { name: 'src', path: 'src', type: 'dir', size: 0, sha: 'd1' },
        { name: 'README.md', path: 'README.md', type: 'file', size: 120, sha: 'f1' },
        { name: 'logo.png', path: 'logo.png', type: 'file', size: 4000, sha: 'f2' },
        { name: 'package.json', path: 'package.json', type: 'file', size: 300, sha: 'f3' },
      ],
    };
    const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');
    this.files = {
      'example-org/site-platform|main|README.md': {
        type: 'file',
        size: 120,
        encoding: 'base64',
        sha: 'f1',
        html_url: 'https://github.com/example-org/site-platform/blob/main/README.md',
        content: b64('# Site platform\n\nAgent-first sites.\n'),
      },
      'example-org/site-platform|main|.env.example': {
        type: 'file',
        size: 200,
        encoding: 'base64',
        sha: 'f4',
        content: b64(
          'GHOST_ADMIN_KEY="' +
            'abcdef0123456789'.repeat(2) +
            // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
            '"\nDB_PASSWORD=${DB_PASSWORD}\ntoken = "ghp_' +
            'A'.repeat(36) +
            '"\n',
        ),
      },
      'example-org/site-platform|main|big.js': {
        type: 'file',
        size: 300 * 1024,
        encoding: 'none',
        sha: 'f5',
        content: '',
      },
      'example-org/site-platform|main|blob.dat': {
        type: 'file',
        size: 10,
        encoding: 'base64',
        sha: 'f6',
        content: Buffer.from([0, 1, 2, 3, 255, 254, 0, 9, 8, 7]).toString('base64'),
      },
      'example-org/site-platform|main|src': [
        { name: 'index.js', path: 'src/index.js', type: 'file', size: 10, sha: 'x' },
      ],
      'example-org/site-platform|main|link': { type: 'symlink', size: 0, sha: 'f7' },
    };
    this.pulls = [
      {
        number: 12,
        title: 'feat: newsletter module',
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        body: 'Adds the newsletter. token = "sk-live-' + 'z'.repeat(40) + '"',
        author: 'dev',
        state: 'open',
        draft: true,
        merged: false,
        createdAt: '2026-09-20T00:00:00Z',
        updatedAt: '2026-09-21T00:00:00Z',
        mergedAt: null,
        url: 'https://github.com/example-org/site-platform/pull/12',
        headRef: 'feat/newsletter',
        baseRef: 'main',
        labels: ['feature'],
      },
    ];
  }
  async installationRepositories() {
    this.calls.push('installationRepositories');
    return this.installed;
  }
  async listDirectory(repo, path, ref) {
    this.calls.push(`listDirectory ${repo} ${path} ${ref}`);
    return this.dirs[`${repo}|${ref}|${path}`] || null;
  }
  async contentsEntry(repo, path, ref) {
    this.calls.push(`contentsEntry ${repo} ${path} ${ref}`);
    return this.files[`${repo}|${ref}|${path}`] || null;
  }
  async searchCode(repo, q, { perPage }) {
    this.calls.push(`searchCode ${repo} ${q} ${perPage}`);
    return {
      total: 2,
      incomplete: false,
      items: [
        {
          path: 'src/newsletter.js',
          name: 'newsletter.js',
          sha: 's1',
          url: 'https://github.com/example-org/site-platform/blob/main/src/newsletter.js',
          score: 1,
          textMatches: [
            {
              fragment:
                'export function newsletter() { const key = "' +
                'AKIA' +
                'ABCDEFGHIJKLMNOP' +
                '"; }',
            },
          ],
        },
        {
          path: 'docs/newsletter.md',
          name: 'newsletter.md',
          sha: 's2',
          url: 'https://github.com/example-org/site-platform/blob/main/docs/newsletter.md',
          score: 0.5,
          textMatches: [],
        },
      ],
    };
  }
  async listPullRequests(repo, { state, perPage }) {
    this.calls.push(`listPullRequests ${repo} ${state} ${perPage}`);
    return state === 'closed' ? [] : this.pulls;
  }
}

function build({ allowlist = ALLOW, github = new FakeGitHub(), now = () => T0 } = {}) {
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: { org: ORG, allowlist, hubSlug: 'hub', maxFileBytes: 256 * 1024 },
    now,
  });
  return { repos, audit, github };
}

test('parseAllowlist and resolve: names in the org, owner/name entries, globs; anything else is 403 before GitHub is asked', () => {
  const rules = parseAllowlist(ALLOW, ORG);
  assert.equal(rules.length, 7);
  assert.deepEqual(rules[0], { owner: ORG, pattern: 'axle', re: rules[0].re });
  assert.equal(rules[6].owner, 'other-org');
  assert.throws(() => parseAllowlist(['axle'], ''), /needs an owner/);
  assert.throws(() => parseAllowlist(['bad name'], ORG), /bad repository pattern/);
  const { repos, github } = build();
  assert.equal(repos.resolve('axle'), 'example-org/axle');
  assert.equal(repos.resolve('example-org/axle'), 'example-org/axle');
  assert.equal(repos.resolve('ghost-theme-acme'), 'example-org/ghost-theme-acme');
  assert.equal(repos.resolve('pulse-docs-acme'), 'example-org/pulse-docs-acme');
  assert.equal(repos.resolve('other-org/shared-lib'), 'other-org/shared-lib');
  assert.throws(
    () => repos.resolve('acme-content'),
    (e) => e.status === 403 && /not in REPOS_ALLOWLIST/.test(e.message),
  );
  assert.throws(
    () => repos.resolve('example-org/acme-content'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => repos.resolve('evil-org/axle'),
    (e) => e.status === 403,
    'a name in another org does not match an org-relative rule',
  );
  assert.throws(
    () => repos.resolve('ghost-theme-*'),
    (e) => e.status === 400,
    'no globs in a request',
  );
  assert.throws(
    () => repos.resolve(''),
    (e) => e.status === 400,
  );
  assert.throws(
    () => repos.resolve('a/b/c'),
    (e) => e.status === 400,
  );
  assert.equal(github.calls.length, 0);
  assert.equal(
    new Repos({ github: null, audit: new FakeAudit(), config: { org: ORG, allowlist: ALLOW } })
      .enabled,
    false,
  );
  assert.equal(
    new Repos({ github, audit: new FakeAudit(), config: { org: ORG, allowlist: [] } }).enabled,
    false,
  );
});

test('list: installation repositories filtered by the allowlist; audited as repo.read op list', async () => {
  const { repos, audit } = build();
  const out = await repos.list({ actor: 'hub-agent:main' });
  assert.deepEqual(
    out.repos.map((r) => r.repo),
    [
      'example-org/axle',
      'example-org/ghost-theme-acme',
      'example-org/site-platform',
      'other-org/shared-lib',
    ],
    'the tenant content repo the App can reach is not listed',
  );
  assert.equal(out.allowlist.length, 7);
  assert.equal(out.org, ORG);
  assert.deepEqual(
    audit.events.map((e) => [e.event, e.actor, e.subject, e.data.op]),
    [['repo.read', 'hub-agent:main', '*', 'list']],
  );
  assert.deepEqual(out.hubContext, {
    fleetRepo: null,
    fleetUrl: null,
    platformRepo: 'example-org/axle',
    platformUrl: 'https://github.com/example-org/axle',
    issueFrom: 'hub',
    adoptWorkflow: {
      configured: false,
      repo: null,
      workflow: 'adopt-release.yml',
      ref: 'main',
      allowedInputs: [],
      source: null,
      unavailableReason: 'no-fleet',
    },
  });
});

test('list: hubContext exposes configured fleetRepo, platformRepo, issueFrom, and adoptWorkflow without fixedInputs values', async () => {
  const { github } = build();
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: ORG,
      allowlist: [...ALLOW, 'example-fleet'],
      fleet: { repo: 'example-org/example-fleet' },
      issueAllowlist: ['platform-org/axle'],
      issueFrom: 'edge-alpha',
      workflowAllowlist: [
        {
          repo: 'example-org/example-fleet',
          workflow: 'adopt-release.yml',
          ref: 'main',
          allowedInputs: ['version', 'digest', 'downgrade'],
          fixedInputs: { secret_flag: 'do-not-expose' },
        },
      ],
    },
  });
  const out = await repos.list({ actor: 'human:admin@example.test' });
  assert.deepEqual(out.hubContext, {
    fleetRepo: 'example-org/example-fleet',
    fleetUrl: 'https://github.com/example-org/example-fleet',
    platformRepo: 'platform-org/axle',
    platformUrl: 'https://github.com/platform-org/axle',
    issueFrom: 'edge-alpha',
    adoptWorkflow: {
      configured: true,
      repo: 'example-org/example-fleet',
      workflow: 'adopt-release.yml',
      ref: 'main',
      allowedInputs: ['version', 'digest', 'downgrade'],
      source: 'allowlist',
    },
  });
  assert.equal(JSON.stringify(out).includes('do-not-expose'), false);
});

test('list: hubContext treats adopt-release as configured from the fleet repo when workflowAllowlist is empty', async () => {
  const { github } = build();
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: ORG,
      allowlist: [...ALLOW, 'example-fleet'],
      fleet: { repo: 'example-org/example-fleet', base: 'main' },
      issueAllowlist: ['platform-org/axle'],
      issueFrom: 'edge-alpha',
      workflowAllowlist: [],
    },
  });
  const out = await repos.list({ actor: 'human:admin@example.test' });
  assert.equal(out.hubContext.adoptWorkflow.configured, true);
  assert.equal(out.hubContext.adoptWorkflow.repo, 'example-org/example-fleet');
  assert.equal(out.hubContext.adoptWorkflow.ref, 'main');
  assert.deepEqual(out.hubContext.adoptWorkflow.allowedInputs, ['version', 'digest', 'downgrade']);
});

test('tree: every file type, directories first; 404 for a missing path; cached', async () => {
  const { repos, github, audit } = build();
  const t = await repos.tree({ repo: 'site-platform', path: '', ref: '', actor: 'hub-agent:main' });
  assert.equal(t.repo, 'example-org/site-platform');
  assert.equal(t.ref, 'main');
  assert.deepEqual(
    t.entries.map((e) => `${e.type}:${e.path}`),
    ['dir:src', 'file:README.md', 'file:logo.png', 'file:package.json'],
    'binary files are listed (only reading them is refused)',
  );
  const n = github.calls.length;
  await repos.tree({ repo: 'site-platform', path: '/', ref: 'main', actor: 'hub-agent:main' });
  assert.equal(github.calls.length, n, 'cached');
  await assert.rejects(
    repos.tree({ repo: 'site-platform', path: 'missing', actor: 'hub' }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    repos.tree({ repo: 'site-platform', path: '../x', actor: 'hub' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    repos.tree({ repo: 'site-platform', path: '', ref: 'main;rm', actor: 'hub' }),
    (e) => e.status === 400,
  );
  assert.equal(
    audit.events.filter((e) => e.data.op === 'tree').length,
    2,
    'a cached read is still audited',
  );
});

test('file: text with secrets redacted and counted; size cap 413; binary extension 415; binary bytes 415; directory 400; symlink 415; 404', async () => {
  const { repos, audit } = build();
  const f = await repos.file({
    repo: 'site-platform',
    path: 'README.md',
    ref: '',
    actor: 'hub-agent:main',
  });
  assert.equal(f.sha, 'f1');
  assert.match(f.text, /^# Site platform/);
  assert.equal(f.redactions, 0);
  const env = await repos.file({
    repo: 'site-platform',
    path: '.env.example',
    actor: 'hub-agent:main',
  });
  assert.equal(
    env.redactions,
    2,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
    'the quoted admin key and the GitHub token are redacted; the ${DB_PASSWORD} placeholder is not',
  );
  assert.match(env.text, /GHOST_ADMIN_KEY="\[redacted:generic-secret\]"/);
  assert.match(env.text, /DB_PASSWORD=\$\{DB_PASSWORD\}/);
  assert.match(env.text, /token = "\[redacted:github-token\]"/);
  assert.doesNotMatch(env.text, /ghp_A/);
  assert.deepEqual(env.redactedRules, { 'generic-secret': 1, 'github-token': 1 });
  await assert.rejects(
    repos.file({ repo: 'site-platform', path: 'big.js', actor: 'hub' }),
    (e) => e.status === 413 && /cap is 262144/.test(e.message),
  );
  await assert.rejects(
    repos.file({ repo: 'site-platform', path: 'logo.png', actor: 'hub' }),
    (e) => e.status === 415 && /binary file type/.test(e.message),
  );
  await assert.rejects(
    repos.file({ repo: 'site-platform', path: 'blob.dat', actor: 'hub' }),
    (e) => e.status === 415 && /not a text file/.test(e.message),
  );
  await assert.rejects(
    repos.file({ repo: 'site-platform', path: 'src', actor: 'hub' }),
    (e) => e.status === 400 && /directory/.test(e.message),
  );
  await assert.rejects(
    repos.file({ repo: 'site-platform', path: 'link', actor: 'hub' }),
    (e) => e.status === 415,
  );
  await assert.rejects(
    repos.file({ repo: 'site-platform', path: 'nope.md', actor: 'hub' }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    repos.file({ repo: 'acme-content', path: 'README.md', actor: 'hub' }),
    (e) => e.status === 403,
  );
  const ev = audit.events.find((e) => e.data.op === 'file' && e.data.path === '.env.example');
  assert.equal(
    ev.data.redactions,
    2,
    'the audit event carries the redaction count, never the text',
  );
  assert.equal(JSON.stringify(ev).includes('abcdef0123456789'), false);
  assert.equal(validateFilePath('src/a.js'), 'src/a.js');
  assert.throws(
    () => validateFilePath('a.woff2'),
    (e) => e.status === 415,
  );
});

test('search: scoped to the repository, fragments redacted; q hygiene refuses repo:/org: qualifiers and multi-line queries', async () => {
  const { repos, github } = build();
  const s = await repos.search({ repo: 'site-platform', q: 'newsletter', actor: 'hub-agent:main' });
  assert.equal(s.total, 2);
  assert.equal(s.items[0].fragments[0].includes('AKIA'), false);
  assert.match(s.items[0].fragments[0], /\[redacted:aws-access-key\]/);
  assert.equal(s.redactions, 1);
  assert.match(github.calls.at(-1), /^searchCode example-org\/site-platform newsletter 20$/);
  assert.equal(validateQuery('  ghost   '), 'ghost');
  assert.throws(
    () => validateQuery(''),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateQuery('x'.repeat(201)),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateQuery('a\nb'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateQuery('secret repo:example-org/acme-content'),
    (e) => e.status === 400 && /qualifier/.test(e.message),
  );
  assert.throws(
    () => validateQuery('org:example-org password'),
    (e) => e.status === 400,
  );
});

test('pulls: titles and bodies (redacted, capped), state validated', async () => {
  const { repos } = build();
  const p = await repos.pulls({ repo: 'site-platform', state: '', actor: 'hub-agent:main' });
  assert.equal(p.state, 'open');
  assert.equal(p.pulls[0].number, 12);
  assert.equal(p.pulls[0].draft, true);
  assert.match(p.pulls[0].body, /\[redacted:/);
  assert.equal(p.redactions, 1);
  assert.equal(
    (await repos.pulls({ repo: 'site-platform', state: 'closed', actor: 'hub' })).count,
    0,
  );
  assert.equal(validatePullState('ALL'), 'all');
  assert.throws(
    () => validatePullState('merged'),
    (e) => e.status === 400,
  );
});

test('redactSecrets: gitleaks-style rules (PEM, provider prefixes, JWT, basic-auth URL, generic assignment) and placeholders left alone; looksLikeText', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nABC\n-----END RSA PRIVATE KEY-----';
  const r = redactSecrets(
    `key:\n${pem}\nurl: https://user:p4ssw0rd@db.internal/x\njwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop\nAPI_KEY = "<your-api-key>"\npassword: "changeme-please-now"\nsk-ant-api03-${'q'.repeat(30)}\nSG.${'a'.repeat(22)}.${'b'.repeat(22)}\nAIza${'C'.repeat(35)}\naxh_main_${'t'.repeat(43)}`,
  );
  assert.deepEqual(r.redactions, {
    'private-key': 1,
    'axle-token': 1,
    'anthropic-key': 1,
    'google-api-key': 1,
    'sendgrid-key': 1,
    jwt: 1,
    'basic-auth-url': 1,
  });
  assert.equal(r.total, 7);
  assert.doesNotMatch(r.text, /MIIEow|p4ssw0rd|eyJzdWI|api03|axh_main_t/);
  assert.match(r.text, /API_KEY = "<your-api-key>"/, 'angle-bracket placeholder kept');
  assert.match(r.text, /password: "changeme-please-now"/, 'changeme placeholder kept');
  assert.equal(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    redactSecrets('image: x@sha256:' + 'a'.repeat(64)).total,
    0,
    'a digest is not a secret',
  );
  assert.equal(
    redactSecrets('secretName: platform--control-api--HUB_TOKEN').total,
    0,
    'a secret *name* is not a secret',
  );
  assert.equal(redactSecrets('').text, '');
  assert.equal(looksLikeText(Buffer.from('plain text\n')), true);
  assert.equal(looksLikeText(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13])), false);
  assert.equal(looksLikeText(Buffer.alloc(0)), true);
});

test('extractSources recognises repository files read through the API as citations (owner/repo[@ref]:path)', () => {
  const s = extractSources(
    'Research: example-org/site-platform:README.md, example-org/site-platform@main:src/newsletter.js, example-org/axle#12, ADR-006. Not a source: https://example.test/x.md, 10.0.0.1:8080',
  );
  assert.deepEqual(
    s.map((x) => x.ref),
    [
      'example-org/axle#12',
      'ADR-006',
      'example-org/site-platform:README.md',
      'example-org/site-platform@main:src/newsletter.js',
    ],
  );
});

test('routes: GET /api/repos* by repos:read or the grandfathered tenants:read; tenant tokens 403; {repo} accepts a name or an encoded owner/name; 503 when unconfigured', async () => {
  const { repos } = build();
  const HUB = 'H'.repeat(48);
  const tokens = {
    reviewer: mintHubAgentToken('governance'), // reviewer role: repos:read, no tenants:read
    legacy: mintHubAgentToken('main'), // minted before repos:read existed: tenants:read only
    narrow: mintHubAgentToken('narrow'), // neither scope
  };
  const rows = {
    [tokens.reviewer.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'governance',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
    [tokens.legacy.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: ['telemetry:read', 'tenants:read', 'runners:create'],
    },
    [tokens.narrow.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'narrow',
      role: 'reviewer',
      scopes: ['reviews:post'],
    },
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    [require_hash('axt_canary_' + 'x'.repeat(43))]: { id: 'd', slug: 'canary', kind: 'tenant' },
  };
  assert.ok(
    scopesForRole('reviewer').includes('repos:read') &&
      !scopesForRole('reviewer').includes('tenants:read'),
  );
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const mk = (svc) =>
    createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: {},
          breakglass: {},
          ...svc,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
  const server = mk({ repos });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({ headers: { authorization: `Bearer ${t}` } });
  try {
    let res = await fetch(`${base}/api/repos`, as(HUB));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).count, 4);
    assert.equal(
      (await fetch(`${base}/api/repos`, as(tokens.reviewer.token))).status,
      200,
      'repos:read',
    );
    assert.equal(
      (await fetch(`${base}/api/repos`, as(tokens.legacy.token))).status,
      200,
      'tenants:read grandfathered',
    );
    assert.equal((await fetch(`${base}/api/repos`, as(tokens.narrow.token))).status, 403);
    assert.equal(
      (
        await fetch(
          `${base}/api/repos`,
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          as('axt_canary_' + 'x'.repeat(43)),
        )
      ).status,
      403,
      'tenant tokens never read repositories',
    );
    res = await fetch(`${base}/api/repos/site-platform/tree`, as(tokens.legacy.token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).count, 4);
    res = await fetch(
      `${base}/api/repos/${encodeURIComponent('example-org/site-platform')}/file?path=README.md`,
      as(tokens.reviewer.token),
    );
    assert.equal(res.status, 200, 'owner/name URL-encoded in the path segment');
    assert.match((await res.json()).text, /Site platform/);
    assert.equal(
      (await fetch(`${base}/api/repos/acme-content/file?path=README.md`, as(HUB))).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/repos/site-platform/file?path=logo.png`, as(HUB))).status,
      415,
    );
    assert.equal(
      (await fetch(`${base}/api/repos/site-platform/file?path=big.js`, as(HUB))).status,
      413,
    );
    res = await fetch(
      `${base}/api/repos/site-platform/search?q=newsletter`,
      as(tokens.reviewer.token),
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).count, 2);
    assert.equal(
      (await fetch(`${base}/api/repos/site-platform/search`, as(HUB))).status,
      400,
      'q required',
    );
    res = await fetch(`${base}/api/repos/site-platform/pulls?state=open`, as(tokens.legacy.token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).pulls[0].title, 'feat: newsletter module');
    assert.equal(
      (await fetch(`${base}/api/repos/site-platform/pulls?state=merged`, as(HUB))).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/repos/site-platform/file?path=README.md`, {
          method: 'POST',
          ...as(HUB),
        })
      ).status,
      405,
      'read-only surface',
    );
  } finally {
    server.close();
  }
  const off = mk({
    repos: new Repos({ github: null, audit: new FakeAudit(), config: { org: ORG, allowlist: [] } }),
  });
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  try {
    assert.equal(
      (await fetch(`http://127.0.0.1:${off.address().port}/api/repos`, as(HUB))).status,
      503,
    );
  } finally {
    off.close();
  }
});

import { sha256Hex } from '../src/auth.js';

function require_hash(t) {
  return sha256Hex(t);
}
