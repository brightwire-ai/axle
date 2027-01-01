const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
process.env.KIT_DIR = process.env.KIT_DIR || path.join(__dirname, '..', 'kit');
const fs = require('node:fs');
const os = require('node:os');
const {
  stage,
  safeRel,
  overlayTarget,
  sourceHash,
  brandCss,
  siteConfig,
  redirects,
  htmlToText,
  makeWritable,
  placeholderTree,
} = require('../build.js');

test('safeRel strips the prefix and rejects traversal or dotfiles', () => {
  assert.strictEqual(safeRel('website/src/main/pages/a.mdx', 'website/src/main/'), 'pages/a.mdx');
  assert.strictEqual(safeRel('website/src/main/../x.md', 'website/src/main/'), null);
  assert.strictEqual(safeRel('website/src/main/.hidden', 'website/src/main/'), null);
  assert.strictEqual(safeRel('website/src/main/', 'website/src/main/'), null);
});

test('overlayTarget maps tenant content and refuses code', () => {
  assert.deepStrictEqual(overlayTarget('pages/home.mdx'), {
    kind: 'pages',
    dest: 'src/content/pages/home.mdx',
  });
  assert.deepStrictEqual(overlayTarget('blog/a/b.md'), {
    kind: 'blog',
    dest: 'src/content/blog/a/b.md',
  });
  assert.deepStrictEqual(overlayTarget('authors/x.yaml'), {
    kind: 'authors',
    dest: 'src/content/authors/x.yaml',
  });
  assert.deepStrictEqual(overlayTarget('media/logo.svg'), {
    kind: 'media',
    dest: 'public/media/logo.svg',
  });
  assert.strictEqual(overlayTarget('site.yaml').kind, 'config');
  assert.strictEqual(overlayTarget('package.json'), null);
  assert.strictEqual(overlayTarget('components/x.js'), null);
  assert.strictEqual(overlayTarget('components/package.json'), null);
  assert.strictEqual(overlayTarget('pages/package.json'), null);
  assert.strictEqual(overlayTarget('pages/evil.js'), null);
  assert.strictEqual(overlayTarget('media/evil.html'), null);
});

test('overlayTarget maps reviewed .astro overrides and refuses platform routes', () => {
  assert.deepStrictEqual(overlayTarget('pages/about.astro'), {
    kind: 'overrides',
    dest: 'src/pages/about.astro',
  });
  assert.deepStrictEqual(overlayTarget('pages/learn/index.astro'), {
    kind: 'overrides',
    dest: 'src/pages/learn/index.astro',
  });
  assert.deepStrictEqual(overlayTarget('pages/blog/index.astro'), {
    kind: 'overrides',
    dest: 'src/pages/blog/index.astro',
  });
  assert.deepStrictEqual(overlayTarget('components/bw/Hero.astro'), {
    kind: 'overrides',
    dest: 'src/components/bw/Hero.astro',
  });
  assert.deepStrictEqual(overlayTarget('components/bw/styles/tokens.css'), {
    kind: 'overrides',
    dest: 'src/components/bw/styles/tokens.css',
  });
  for (const r of [
    'pages/blog/article.astro',
    'pages/blog.astro',
    'pages/blog/page/2.astro',
    'pages/blog/tag/energy.astro',
    'pages/newsletter/x.astro',
    'pages/email/x.astro',
    'pages/rss.xml.astro',
    'pages/[...slug].astro',
    'pages/learn/[id].astro',
  ]) {
    assert.strictEqual(overlayTarget(r).kind, 'refused', r);
  }
});

test('siteConfig checks sitemap.exclude', () => {
  assert.deepStrictEqual(siteConfig('title: T\nsitemap: {exclude: [/design-system/]}\n').sitemap, {
    exclude: ['/design-system/'],
  });
  assert.throws(
    () => siteConfig('title: T\nsitemap: {exclude: design-system}\n'),
    /sitemap.exclude/,
  );
  assert.throws(
    () => siteConfig('title: T\nsitemap: {exclude: [design-system]}\n'),
    /sitemap.exclude/,
  );
});

test('sourceHash is order independent and content sensitive', () => {
  const a = sourceHash([
    { name: 'a', md5Hash: '1' },
    { name: 'b', md5Hash: '2' },
  ]);
  const b = sourceHash([
    { name: 'b', md5Hash: '2' },
    { name: 'a', md5Hash: '1' },
  ]);
  assert.strictEqual(a, b);
  assert.notStrictEqual(
    a,
    sourceHash([
      { name: 'a', md5Hash: 'x' },
      { name: 'b', md5Hash: '2' },
    ]),
  );
});

test('brandCss maps 6-digit hex colours only', () => {
  const css = brandCss({ colors: { primary: '#123456', accent: 'red', bgLight: '#fafafa' } });
  assert.match(css, /--brand-primary: #123456/);
  assert.match(css, /--brand-surface: #fafafa/);
  assert.doesNotMatch(css, /red/);
  assert.match(brandCss({}), /no brand/);
});

test('siteConfig fills the title and validates shapes', () => {
  assert.strictEqual(siteConfig('', 'Fallback').title, 'Fallback');
  assert.deepStrictEqual(siteConfig('title: T\nnav:\n  - {label: Home, href: /}\n').nav, [
    { label: 'Home', href: '/' },
  ]);
  assert.throws(() => siteConfig('title: T\nnav: nope\n'), /nav: must be a list/);
  assert.throws(() => siteConfig('title: T\nnav:\n  - {label: x}\n'), /label and href/);
  assert.throws(() => siteConfig('- a\n'), /mapping/);
});

test('redirects accept lists or {redirects: []} and check paths', () => {
  assert.deepStrictEqual(redirects('- {from: /a/, to: /b/}\n'), [
    { from: '/a/', to: '/b/', code: 301 },
  ]);
  assert.deepStrictEqual(
    redirects('redirects:\n  - {from: /a/, to: https://x.test/, code: 302}\n'),
    [{ from: '/a/', to: 'https://x.test/', code: 302 }],
  );
  assert.throws(
    () => redirects('- {from: a, to: /b/}\n'),
    /\[0\]\.from: must be a path starting with \//,
  );
  assert.throws(
    () => redirects('- {from: /../x, to: /b/}\n'),
    /\[0\]\.from: must not contain \.\./,
  );
  assert.throws(
    () => redirects('- {from: /a/, to: javascript:alert(1)}\n'),
    /\[0\]\.to: must be a path starting with \/ or an https:\/\/ URL/,
  );
  assert.deepStrictEqual(redirects(''), []);
});

test('htmlToText keeps links and paragraphs, drops head/style/script', () => {
  const t = htmlToText(
    '<html><head><title>x</title><style>p{}</style></head><body><p>Hi <a href="/b/">blog</a></p><script>1</script><p>Bye &amp; go</p></body></html>',
  );
  assert.strictEqual(t, 'Hi blog (/b/)\nBye & go\n');
});

test('makeWritable lifts read-only modes copied from the immutable kit', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-'));
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'a.json'), '{}');
  fs.chmodSync(path.join(d, 'src', 'a.json'), 0o444);
  fs.chmodSync(path.join(d, 'src'), 0o555);
  makeWritable(d);
  assert.strictEqual(fs.statSync(path.join(d, 'src', 'a.json')).mode & 0o777, 0o644);
  assert.strictEqual(fs.statSync(path.join(d, 'src')).mode & 0o777, 0o755);
  fs.writeFileSync(path.join(d, 'src', 'a.json'), '{"ok":true}');
});

for (const target of ['dev', 'prod']) {
  test(`${target}: diagram pairs build, orphan SVGs fail, and source-only diagrams warn`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagrams-'));
    const messages = [];
    t.mock.method(console, 'log', (message) => messages.push(message));
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    const run = (entries) =>
      stage({
        files: entries.map(([rel, body]) => ({ rel, read: async () => Buffer.from(body) })),
        workDir: root,
        kitDir: process.env.KIT_DIR,
        env: { SITE_TARGET: target },
        title: 'T',
        brand: null,
      });
    try {
      const pair = await run([
        ['media/diagrams/nested/flow.svg', svg],
        ['media/diagrams/nested/flow.mmd', 'graph TD; A-->B'],
        ['media/logo.svg', svg],
        ['media/diagrams-other/icon.svg', svg],
      ]);
      assert.strictEqual(
        fs.readFileSync(path.join(pair.outDir, 'media/diagrams/nested/flow.svg'), 'utf8'),
        svg,
      );
      assert.ok(fs.existsSync(path.join(pair.outDir, 'media/logo.svg')));
      assert.ok(fs.existsSync(path.join(pair.outDir, 'media/diagrams-other/icon.svg')));
      assert.ok(!messages.some((m) => m.includes('warning:')));
      await assert.rejects(
        run([
          ['media/diagrams/nested/flow.svg', svg],
          ['media/diagrams/flow.mmd', 'graph TD; A-->B'],
        ]),
        /orphan SVG media\/diagrams\/nested\/flow\.svg: missing sibling Mermaid source media\/diagrams\/nested\/flow\.mmd/,
      );
      const sourceOnly = await run([['media/diagrams/draft.mmd', 'graph TD; A-->B']]);
      assert.ok(fs.existsSync(path.join(sourceOnly.outDir, 'index.html')));
      assert.ok(
        messages.some((m) =>
          m.includes(
            'warning: Mermaid source media/diagrams/draft.mmd has no sibling SVG media/diagrams/draft.svg',
          ),
        ),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('stage refuses overrides that shadow the kit or collide with a collection page', async () => {
  const kitDir = process.env.KIT_DIR;
  const run = (files) =>
    stage({
      files: files.map(([rel, body]) => ({ rel, read: async () => Buffer.from(body) })),
      workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'stage-')),
      kitDir,
      env: {},
      title: 'T',
      brand: null,
    });
  await assert.rejects(
    run([['components/Hero.astro', '---\n---\n<p/>']]),
    /would replace the platform file src\/components\/Hero.astro/,
  );
  await assert.rejects(run([['pages/blog/article.astro', '<p/>']]), /refused/);
  await assert.rejects(
    run([
      ['pages/about.mdx', '---\ntitle: A\n---\n'],
      ['pages/about.astro', '<p/>'],
    ]),
    /both claim \/about\//,
  );
  await assert.rejects(
    run([
      ['pages/learn.mdx', '---\ntitle: Learn\n---\n'],
      ['pages/learn/index.astro', '<p/>'],
    ]),
    /both claim \/learn\//,
  );
  await assert.rejects(
    run([
      ['pages/learn.astro', '<p/>'],
      ['pages/learn/index.astro', '<p/>'],
    ]),
    /both claim \/learn\//,
  );
});

test('pre-publish placeholder uses the shared landing, keeps noindex, and escapes tenant titles', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'placeholder-'));
  try {
    placeholderTree(out, '<Firm & Co>');
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.match(html, /coming soon/);
    assert.match(html, /&lt;Firm &amp; Co&gt;/);
    assert.match(html, /noindex, nofollow/);
    assert.doesNotMatch(html, /site-publish|<header|<nav/);
    assert.strictEqual(
      fs.readFileSync(path.join(out, 'robots.txt'), 'utf8'),
      'User-agent: *\nDisallow: /\n',
    );
    assert.deepStrictEqual(
      fs.readFileSync(path.join(out, '_axle/coming-soon/landscape-dawn.jpg')),
      fs.readFileSync(
        path.join(process.env.KIT_DIR, 'public/_axle/coming-soon/landscape-dawn.jpg'),
      ),
    );
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('new sites get the landing in dev and prod; tenant homepages take precedence', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-'));
  const run = (target, files = []) =>
    stage({
      files: files.map(([rel, body]) => ({ rel, read: async () => Buffer.from(body) })),
      workDir,
      kitDir: process.env.KIT_DIR,
      env: {
        ...process.env,
        SITE_URL: 'https://example.test',
        SITE_TARGET: target,
        NOINDEX: target === 'prod' ? 'off' : 'on',
      },
      title: 'Future Firm',
      brand: null,
    });
  try {
    for (const target of ['dev', 'prod']) {
      const { outDir } = await run(target);
      const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
      assert.match(html, /coming-soon-title/);
      assert.match(html, /Coming soon \| Future Firm/);
      assert.match(html, /rel="canonical" href="https:\/\/example.test\/"/);
      assert.ok(html.includes(`name="axle-site-target" content="${target}"`));
      assert.ok(
        html.includes(
          `name="robots" content="${target === 'prod' ? 'index, follow' : 'noindex, nofollow'}"`,
        ),
      );
      assert.doesNotMatch(html, /<header|<nav|site-publish|No pages have been published/);
      assert.ok(fs.existsSync(path.join(outDir, '_axle/coming-soon/landscape-dawn.jpg')));
    }
    for (const [rel, body] of [
      ['pages/home.mdx', '---\ntitle: Custom homepage\n---\nTenant authored content'],
      ['pages/home.md', '---\ntitle: Custom homepage\n---\nTenant authored content'],
      ['pages/index.astro', '<html><body>Tenant authored content</body></html>'],
    ]) {
      const { outDir } = await run('prod', [[rel, body]]);
      const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
      assert.match(html, /Tenant authored content/);
      assert.doesNotMatch(html, /coming-soon-title/);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('chrome frontmatter hides kit chrome; hero: false names chrome.title', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-'));
  const run = (target, body) =>
    stage({
      files: [{ rel: 'pages/home.mdx', read: async () => Buffer.from(body) }],
      workDir,
      kitDir: process.env.KIT_DIR,
      env: {
        ...process.env,
        SITE_URL: 'https://example.test',
        SITE_TARGET: target,
        NOINDEX: target === 'prod' ? 'off' : 'on',
      },
      title: 'Future Firm',
      brand: null,
    });
  try {
    const shown = await run('dev', '---\ntitle: Custom homepage\n---\nTenant authored content');
    const shownHtml = fs.readFileSync(path.join(shown.outDir, 'index.html'), 'utf8');
    assert.match(shownHtml, /<header class="nav"/);
    assert.match(shownHtml, /<footer class="footer"/);
    assert.match(shownHtml, /<section class="hero"/);
    assert.match(shownHtml, /class="devbar"/);

    const hidden = await run(
      'dev',
      '---\ntitle: Custom homepage\nchrome: false\n---\nTenant authored content',
    );
    const hiddenHtml = fs.readFileSync(path.join(hidden.outDir, 'index.html'), 'utf8');
    assert.match(hiddenHtml, /Tenant authored content/);
    assert.doesNotMatch(hiddenHtml, /<header class="nav"/);
    assert.doesNotMatch(hiddenHtml, /<footer class="footer"/);
    assert.doesNotMatch(hiddenHtml, /<section class="hero"/);
    assert.doesNotMatch(hiddenHtml, /class="devbar"/);

    const partial = await run(
      'dev',
      '---\ntitle: Custom homepage\nchrome:\n  header: false\n---\nTenant authored content',
    );
    const partialHtml = fs.readFileSync(path.join(partial.outDir, 'index.html'), 'utf8');
    assert.doesNotMatch(partialHtml, /<header class="nav"/);
    assert.match(partialHtml, /<footer class="footer"/);
    assert.match(partialHtml, /<section class="hero"/);
    assert.match(partialHtml, /class="devbar"/);

    const about = await stage({
      files: [
        { rel: 'pages/home.mdx', read: async () => Buffer.from('---\ntitle: Home\n---\nHome') },
        {
          rel: 'pages/about.mdx',
          read: async () =>
            Buffer.from(
              '---\ntitle: About\nchrome:\n  title: false\n  footer: false\n---\nAbout body',
            ),
        },
      ],
      workDir,
      kitDir: process.env.KIT_DIR,
      env: {
        ...process.env,
        SITE_URL: 'https://example.test',
        SITE_TARGET: 'prod',
        NOINDEX: 'off',
      },
      title: 'Future Firm',
      brand: null,
    });
    const aboutHtml = fs.readFileSync(path.join(about.outDir, 'about/index.html'), 'utf8');
    assert.match(aboutHtml, /<header class="nav"/);
    assert.doesNotMatch(aboutHtml, /<footer class="footer"/);
    assert.doesNotMatch(aboutHtml, /<h1>About<\/h1>/);
    assert.match(aboutHtml, /About body/);

    await assert.rejects(
      run('prod', '---\ntitle: Custom homepage\nhero: false\n---\nBody'),
      /chrome\.title/,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// WR02: manifest source, nextScheduledAt, scheduled rebuild and readiness checks.
const { main, readSource, nextScheduledAt, buildDecision, siteChecks } = require('../build.js');
const FIXTURES = path.join(__dirname, 'fixtures');
const localEnv = (src, out, now, extra = {}) => ({
  ...process.env,
  KIT_DIR: process.env.KIT_DIR,
  WORK_DIR: path.join(out, '..', 'work'),
  SITE_LOCAL_SOURCE: src,
  SITE_LOCAL_OUT: out,
  SITE_URL: 'https://www.example.invalid',
  NOINDEX: 'off',
  SITE_TARGET: 'prod',
  HOME: os.tmpdir(),
  SITE_BUILD_NOW: now,
  FORCE_BUILD: '',
  ...extra,
});
const readManifest = (out) => JSON.parse(fs.readFileSync(path.join(out, '.manifest.json'), 'utf8'));

test('readSource keeps sha, ref and publishedAt and ignores anything else', () => {
  assert.deepStrictEqual(
    readSource('{"sha":"abc","ref":"refs/heads/main","publishedAt":"2026-09-28T12:00:00Z","x":1}'),
    { sha: 'abc', ref: 'refs/heads/main', publishedAt: '2026-09-28T12:00:00Z' },
  );
  assert.deepStrictEqual(readSource('{"sha":"abc"}'), { sha: 'abc', ref: null, publishedAt: null });
  assert.strictEqual(readSource(''), null);
  assert.strictEqual(readSource('not json'), null);
  assert.strictEqual(readSource('[1]'), null);
});

test('nextScheduledAt is the earliest future non-draft pubDate or issueDate, UTC ISO', () => {
  const now = new Date('2030-01-01T11:00:00Z');
  const e = (kind, fm) => ({ kind, text: `---\n${fm}\n---\nBody` });
  assert.strictEqual(
    nextScheduledAt(
      [
        e('blog', 'title: a\npubDate: 2030-01-01T10:00:00Z'),
        e('blog', 'title: b\npubDate: 2030-01-01T12:00:00Z'),
        e('newsletter', 'title: n\nissueDate: 2030-01-02'),
      ],
      now,
    ),
    '2030-01-01T12:00:00.000Z',
  );
  assert.strictEqual(
    nextScheduledAt(
      [
        e('blog', 'title: d\npubDate: 2030-01-01T11:30:00Z\ndraft: true'),
        e('newsletter', 'title: n\nissueDate: "2030-01-02"'),
      ],
      now,
    ),
    '2030-01-02T00:00:00.000Z',
  );
  assert.strictEqual(
    nextScheduledAt(
      [
        e('blog', 'title: a\npubDate: 2030-01-01T10:00:00Z'),
        e('pages', 'title: p\npubDate: 2031-01-01'),
      ],
      now,
    ),
    null,
  );
  assert.strictEqual(
    nextScheduledAt(
      [{ kind: 'blog', text: 'no front matter' }, e('blog', 'pubDate: [broken')],
      now,
    ),
    null,
  );
});

test('buildDecision rebuilds on change, force, or a passed schedule; skips otherwise', () => {
  const now = new Date('2030-01-01T12:30:00Z');
  assert.strictEqual(buildDecision({ previous: null, hash: 'h', now }).build, true);
  assert.strictEqual(buildDecision({ previous: { sourceHash: 'x' }, hash: 'h', now }).build, true);
  assert.deepStrictEqual(
    buildDecision({
      previous: { sourceHash: 'h', builtAt: '2030-01-01T00:00:00Z' },
      hash: 'h',
      now,
    }),
    { build: true, reason: 'manifest predates checks' },
  );
  assert.strictEqual(
    buildDecision({ previous: { sourceHash: 'h' }, hash: 'h', now, force: true }).build,
    true,
  );
  assert.deepStrictEqual(
    buildDecision({
      previous: { sourceHash: 'h', checks: null, nextScheduledAt: '2030-01-01T12:00:00.000Z' },
      hash: 'h',
      now,
    }),
    { build: true, reason: 'scheduled 2030-01-01T12:00:00.000Z' },
  );
  assert.deepStrictEqual(
    buildDecision({
      previous: { sourceHash: 'h', checks: null, nextScheduledAt: '2030-01-01T13:00:00.000Z' },
      hash: 'h',
      now,
    }),
    { build: false, reason: 'unchanged' },
  );
  assert.deepStrictEqual(
    buildDecision({
      previous: { sourceHash: 'h', checks: {}, nextScheduledAt: null },
      hash: 'h',
      now,
    }),
    { build: false, reason: 'unchanged' },
  );
});

test('siteChecks finds broken links, missing assets, noindex routes and canonical mismatches from HTML alone', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-'));
  const w = (rel, html) => {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), html);
  };
  try {
    w(
      'index.html',
      '<html><head><link rel="canonical" href="https://x.test/"><link rel="stylesheet" href="/_astro/a.css"><link rel="icon" href="/favicon.svg"></head><body><a href="/about/">a</a><a href="/about">b</a><a href="/gone/#x">c</a><a href="https://x.test/gone/">d</a><a href="https://other.test/">e</a><a href="#top">f</a><a href="mailto:a@b">g</a><a href="/old/">h</a><img src="/media/ok.png"><img src="/media/no.png"><script src="/_astro/x.js"></script></body></html>',
    );
    w(
      'about/index.html',
      '<html><head><meta name="robots" content="noindex, nofollow"><link rel="canonical" href="https://x.test/elsewhere/"></head><body><a href="../">up</a><a href="team.html">rel</a><img srcset="/media/ok.png 1x, /media/no2.png 2x"></body></html>',
    );
    w(
      'old/index.html',
      '<!doctype html><meta http-equiv="refresh" content="0;url=/about/"><meta name="robots" content="noindex"><link rel="canonical" href="https://x.test/about/">',
    );
    w(
      '404.html',
      '<html><head><meta name="robots" content="noindex"></head><body><a href="/">home</a></body></html>',
    );
    w('media/ok.png', 'x');
    w('_astro/a.css', 'x');
    const c = siteChecks(d, {
      siteUrl: 'https://x.test',
      redirects: [],
      now: new Date('2030-01-01T00:00:00Z'),
    });
    assert.deepStrictEqual(c.internalLinks.broken, [
      { route: '/', href: '/gone/#x' },
      { route: '/', href: 'https://x.test/gone/' },
      { route: '/about/', href: 'team.html' },
    ]);
    assert.deepStrictEqual(c.assets.missing, [
      { route: '/', src: '/_astro/x.js' },
      { route: '/', src: '/favicon.svg' },
      { route: '/', src: '/media/no.png' },
      { route: '/about/', src: '/media/no2.png' },
    ]);
    assert.deepStrictEqual(c.robots.noindexRoutes, ['/about/']);
    assert.deepStrictEqual(c.canonical.mismatches, [
      {
        route: '/about/',
        canonical: 'https://x.test/elsewhere/',
        expected: 'https://x.test/about/',
      },
    ]);
    assert.strictEqual(c.ranAt, '2030-01-01T00:00:00.000Z');
    assert.deepStrictEqual(
      siteChecks(d, { siteUrl: '', redirects: [], now: new Date(0) }).canonical.mismatches,
      [],
    );
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('golden: the sample prod manifest carries release, source, nextScheduledAt and clean checks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-'));
  const out = path.join(root, 'out');
  try {
    const r = await main(localEnv(path.join(__dirname, 'sample'), out, '2026-09-29T00:00:00Z'));
    assert.strictEqual(r.skipped, false);
    const m = readManifest(out);
    assert.match(m.sourceHash, /^[0-9a-f]{64}:[0-9a-f]{16}$/);
    assert.ok(m.files > 10);
    const { sourceHash: _h, files: _f, ...rest } = m;
    assert.deepStrictEqual(rest, {
      builtAt: '2026-09-29T00:00:00.000Z',
      target: 'prod',
      url: 'https://www.example.invalid',
      noindex: false,
      title: 'Sample',
      counts: { pages: 2, blog: 4, newsletter: 1, authors: 1, media: 0, overrides: 3, skipped: 1 },
      redirects: 2,
      emails: 1,
      release: null,
      sourcePrefix: null,
      placeholder: false,
      local: true,
      source: {
        sha: '0123456789abcdef0123456789abcdef01234567',
        ref: 'refs/heads/main',
        publishedAt: '2026-09-28T12:00:00Z',
      },
      nextScheduledAt: '2999-01-01T00:00:00.000Z',
      checks: {
        internalLinks: { broken: [] },
        assets: { missing: [] },
        robots: { noindexRoutes: [] },
        canonical: { mismatches: [] },
        ranAt: '2026-09-29T00:00:00.000Z',
        config: { errors: [] },
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a post one hour ahead is excluded and scheduled; a later clock rebuilds the unchanged source', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'));
  const out = path.join(root, 'out');
  const src = path.join(FIXTURES, 'scheduled');
  try {
    const first = await main(localEnv(src, out, '2030-01-01T11:00:00Z'));
    assert.strictEqual(first.skipped, false);
    const m1 = readManifest(out);
    assert.strictEqual(m1.nextScheduledAt, '2030-01-01T12:00:00.000Z');
    assert.strictEqual(m1.source, null);
    assert.ok(fs.existsSync(path.join(out, 'blog/live/index.html')));
    assert.ok(!fs.existsSync(path.join(out, 'blog/later/index.html')));

    const early = await main(localEnv(src, out, '2030-01-01T11:59:00Z'));
    assert.deepStrictEqual(
      { skipped: early.skipped, reason: early.reason },
      { skipped: true, reason: 'unchanged' },
    );
    assert.strictEqual(readManifest(out).builtAt, m1.builtAt);

    const due = await main(localEnv(src, out, '2030-01-01T12:30:00Z'));
    assert.deepStrictEqual(
      { skipped: due.skipped, reason: due.reason },
      { skipped: false, reason: 'scheduled 2030-01-01T12:00:00.000Z' },
    );
    const m2 = readManifest(out);
    assert.strictEqual(m2.sourceHash, m1.sourceHash);
    assert.strictEqual(m2.builtAt, '2030-01-01T12:30:00.000Z');
    assert.strictEqual(m2.nextScheduledAt, '2030-01-02T00:00:00.000Z');
    assert.ok(fs.existsSync(path.join(out, 'blog/later/index.html')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dead internal link and a missing image land in the manifest checks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broken-'));
  const out = path.join(root, 'out');
  try {
    await main(
      localEnv(path.join(FIXTURES, 'broken'), out, '2030-01-01T00:00:00Z', {
        SITE_TARGET: 'dev',
        NOINDEX: 'on',
        SITE_URL: 'https://site-dev.example.invalid',
      }),
    );
    const c = readManifest(out).checks;
    assert.deepStrictEqual(c.internalLinks.broken, [{ route: '/', href: '/no-such-page/' }]);
    assert.deepStrictEqual(c.assets.missing, [{ route: '/', src: '/media/missing.png' }]);
    assert.ok(c.robots.noindexRoutes.includes('/') && c.robots.noindexRoutes.includes('/about/'));
    assert.deepStrictEqual(c.canonical.mismatches, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// WR14 (builder half): site.yaml + redirects.yaml validator, as a build step and standalone for content CI.
const {
  validateSiteYaml,
  validateRedirectsYaml,
  validateSiteDir,
  ConfigError,
} = require('../build.js');
const { spawnSync: spawnNode } = require('node:child_process');

test('validateSiteYaml reports every bad key with its path and reason', () => {
  assert.deepStrictEqual(validateSiteYaml('title: T\nnav:\n  - {label: Home, href: /}\n'), []);
  assert.deepStrictEqual(
    validateSiteYaml(fs.readFileSync(path.join(FIXTURES, 'bad-config/site.yaml'), 'utf8')),
    [
      { file: 'site/site.yaml', path: 'nav[1].href', reason: 'external URLs must use https://' },
      {
        file: 'site/site.yaml',
        path: 'nav[2].href',
        reason: 'must be a path starting with / or an https:// URL',
      },
      {
        file: 'site/site.yaml',
        path: 'footer.columns[0].links[0]',
        reason: 'needs label and href',
      },
      { file: 'site/site.yaml', path: 'blog.pageSize', reason: 'must be a positive integer' },
    ],
  );
  assert.deepStrictEqual(validateSiteYaml('- a\n'), [
    { file: 'site/site.yaml', path: '', reason: 'must be a mapping' },
  ]);
  assert.match(validateSiteYaml('title: [unclosed\n')[0].reason, /^invalid YAML/);
  assert.deepStrictEqual(
    validateSiteYaml(
      'title: T\nlogo: http://x.test/l.png\nsocial: {x: https://x.test/a, y: ftp://x}\nsitemap: {exclude: [/a/, b]}\n',
      'site/site.yml',
    ).map((e) => e.path),
    ['logo', 'social.y', 'sitemap.exclude[1]'],
  );
});

test('validateRedirectsYaml finds loops, self redirects, duplicates, http targets and bad paths', () => {
  assert.deepStrictEqual(
    validateRedirectsYaml('- {from: /a/, to: /b/}\n- {from: /b/, to: https://x.test/}\n'),
    [],
  );
  assert.deepStrictEqual(
    validateRedirectsYaml(
      fs.readFileSync(path.join(FIXTURES, 'bad-config/redirects.yaml'), 'utf8'),
    ),
    [
      {
        file: 'site/redirects.yaml',
        path: '[0]',
        reason: 'redirect loop /a/ -> /b/ -> /c/ -> /a/',
      },
    ],
  );
  assert.deepStrictEqual(
    validateRedirectsYaml(
      'redirects:\n  - {from: /x/, to: /x}\n  - {from: /x, to: /y/}\n  - {from: y/, to: http://x.test/}\n  - {from: /z/, to: /q/, code: 307}\n',
    ),
    [
      { file: 'site/redirects.yaml', path: 'redirects[0]', reason: 'redirect loop /x/ -> /x' },
      {
        file: 'site/redirects.yaml',
        path: 'redirects[1].from',
        reason: 'duplicate of redirects[0].from',
      },
      {
        file: 'site/redirects.yaml',
        path: 'redirects[2].from',
        reason: 'must be a path starting with /',
      },
      {
        file: 'site/redirects.yaml',
        path: 'redirects[2].to',
        reason: 'external URLs must use https://',
      },
      { file: 'site/redirects.yaml', path: 'redirects[3].code', reason: 'must be 301 or 302' },
    ],
  );
  assert.deepStrictEqual(validateRedirectsYaml('{from: /a/}\n'), [
    { file: 'site/redirects.yaml', path: '', reason: 'must be a list or {redirects: [...]}' },
  ]);
  assert.deepStrictEqual(validateRedirectsYaml(''), []);
});

test('stage fails an invalid site.yaml and a redirect loop with path and reason before astro runs', async () => {
  const files = ['site.yaml', 'redirects.yaml'].map((rel) => ({
    rel,
    read: async () => fs.readFileSync(path.join(FIXTURES, 'bad-config', rel)),
  }));
  const err = await stage({
    files,
    workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')),
    kitDir: process.env.KIT_DIR,
    env: {},
    title: 'T',
    brand: null,
  }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err instanceof ConfigError, String(err));
  assert.match(err.message, /site\/site.yaml nav\[1\]\.href: external URLs must use https:\/\//);
  assert.match(
    err.message,
    /site\/redirects.yaml \[0\]: redirect loop \/a\/ -> \/b\/ -> \/c\/ -> \/a\//,
  );
  assert.strictEqual(err.errors.length, 5);
});

test('a read-only fixture copy can be edited after makeWritable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-copy-'));
  const src = path.join(root, 'src');
  const badRedirects = path.join(FIXTURES, 'bad-config/redirects.yaml');
  try {
    fs.cpSync(path.join(FIXTURES, 'broken'), src, { recursive: true });
    for (const entry of fs.readdirSync(src, { recursive: true, withFileTypes: true })) {
      const target = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory()) fs.chmodSync(target, 0o555);
      else if (entry.isFile()) fs.chmodSync(target, 0o444);
    }
    fs.chmodSync(src, 0o555);
    assert.throws(
      () => fs.copyFileSync(badRedirects, path.join(src, 'redirects.yaml')),
      (err) => err && err.code === 'EACCES',
    );
    makeWritable(src);
    fs.copyFileSync(badRedirects, path.join(src, 'redirects.yaml'));
    assert.strictEqual(
      fs.readFileSync(path.join(src, 'redirects.yaml'), 'utf8'),
      fs.readFileSync(badRedirects, 'utf8'),
    );
  } finally {
    makeWritable(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed config build keeps the served tree and records the reasons in the manifest', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgfail-'));
  const out = path.join(root, 'out');
  const src = path.join(root, 'src');
  try {
    fs.cpSync(path.join(FIXTURES, 'broken'), src, { recursive: true });
    // The image ships /app read-only. Node 24.24 keeps that directory mode on the copy.
    makeWritable(src);
    await main(localEnv(src, out, '2030-01-01T00:00:00Z'));
    const good = readManifest(out);
    assert.deepStrictEqual(good.checks.config, { errors: [] });
    fs.copyFileSync(
      path.join(FIXTURES, 'bad-config/redirects.yaml'),
      path.join(src, 'redirects.yaml'),
    );
    await assert.rejects(
      main(localEnv(src, out, '2030-01-01T00:10:00Z')),
      /redirect loop \/a\/ -> \/b\/ -> \/c\/ -> \/a\//,
    );
    const m = readManifest(out);
    assert.strictEqual(m.builtAt, good.builtAt);
    assert.strictEqual(m.sourceHash, good.sourceHash);
    assert.deepStrictEqual(m.checks.config.errors, [
      {
        file: 'site/redirects.yaml',
        path: '[0]',
        reason: 'redirect loop /a/ -> /b/ -> /c/ -> /a/',
      },
    ]);
    assert.strictEqual(m.failed.at, '2030-01-01T00:10:00.000Z');
    assert.strictEqual(m.failed.reason, 'site config invalid');
    assert.ok(fs.existsSync(path.join(out, 'index.html')));
    const again = await main(localEnv(src, out, '2030-01-01T00:20:00Z'));
    assert.deepStrictEqual(
      { skipped: again.skipped, reason: again.reason },
      { skipped: true, reason: 'unchanged since the failed build' },
    );
  } finally {
    // Node 24.24 keeps the read-only fixture mode on the copy. rmSync needs write permission.
    makeWritable(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an astro schema failure keeps the served tree and records the schema message', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astrofail-'));
  const out = path.join(root, 'out');
  const src = path.join(root, 'src');
  try {
    fs.mkdirSync(path.join(src, 'pages'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'pages/home.mdx'),
      '---\ntitle: Custom homepage\n---\nTenant authored content\n',
    );
    await main(localEnv(src, out, '2030-01-01T00:00:00Z', { SITE_TARGET: 'dev', NOINDEX: 'on' }));
    const good = readManifest(out);
    const goodHtml = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    fs.writeFileSync(
      path.join(src, 'pages/home.mdx'),
      '---\ntitle: Custom homepage\nhero: false\n---\nBroken\n',
    );
    await assert.rejects(
      main(localEnv(src, out, '2030-01-01T00:10:00Z', { SITE_TARGET: 'dev', NOINDEX: 'on' })),
      /chrome\.title/,
    );
    const m = readManifest(out);
    assert.strictEqual(m.builtAt, good.builtAt);
    assert.strictEqual(m.sourceHash, good.sourceHash);
    assert.match(m.failed.reason, /chrome\.title/);
    assert.strictEqual(m.failed.at, '2030-01-01T00:10:00.000Z');
    assert.strictEqual(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), goodHtml);
    const again = await main(
      localEnv(src, out, '2030-01-01T00:20:00Z', { SITE_TARGET: 'dev', NOINDEX: 'on' }),
    );
    assert.deepStrictEqual(
      { skipped: again.skipped, reason: again.reason },
      { skipped: true, reason: 'unchanged since the failed build' },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dev build that imports a file the builder does not copy records status failed, the attempted sha and the error tail', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'importfail-'));
  const out = path.join(root, 'out');
  const src = path.join(root, 'src');
  const env = (now) => localEnv(src, out, now, { SITE_TARGET: 'dev', NOINDEX: 'on' });
  try {
    fs.mkdirSync(path.join(src, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(src, 'pages/home.mdx'), '---\ntitle: Home\n---\nHello\n');
    fs.writeFileSync(
      path.join(src, '.source.json'),
      JSON.stringify({ sha: '860c672d00000000000000000000000000000000', ref: 'site-preview/acme' }),
    );
    await main(env('2030-01-01T00:00:00Z'));
    const good = readManifest(out);
    // The 2026-10-31 Tenant D shape: a component imports a JSON file next to it. site/components copies
    // only .astro and .css, so the import does not resolve in the staged kit.
    fs.mkdirSync(path.join(src, 'components/home'), { recursive: true });
    fs.writeFileSync(path.join(src, 'components/home/review-set.json'), '{"items":[]}\n');
    fs.writeFileSync(
      path.join(src, 'components/home/Nav.astro'),
      "---\nimport set from './review-set.json';\n---\n<nav>{set.items.length}</nav>\n",
    );
    fs.writeFileSync(
      path.join(src, 'pages/about.astro'),
      "---\nimport Nav from '../components/home/Nav.astro';\n---\n<html><body><Nav /></body></html>\n",
    );
    fs.writeFileSync(
      path.join(src, '.source.json'),
      JSON.stringify({ sha: '1ef88a9ba98789f3db22589cc779cc7749cdb70a', ref: 'site-preview/acme' }),
    );
    await assert.rejects(main(env('2030-01-01T00:10:00Z')), /astro build exited/);
    const m = readManifest(out);
    assert.strictEqual(m.builtAt, good.builtAt, 'the served build is unchanged');
    assert.strictEqual(
      m.source.sha,
      '860c672d00000000000000000000000000000000',
      'source stays the served commit',
    );
    assert.strictEqual(m.failed.status, 'failed');
    assert.strictEqual(m.failed.sha, '1ef88a9ba98789f3db22589cc779cc7749cdb70a');
    assert.strictEqual(m.failed.ref, 'site-preview/acme');
    assert.strictEqual(m.failed.at, '2030-01-01T00:10:00.000Z');
    assert.ok(
      Array.isArray(m.failed.errorTail) &&
        m.failed.errorTail.length > 0 &&
        m.failed.errorTail.length <= 40,
    );
    assert.match(m.failed.errorTail.join('\n'), /review-set\.json/);
    assert.ok(m.failed.errorTail.join('\n').length <= 4000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failureRecord bounds the error tail and redacts secrets', () => {
  const { failureRecord } = require('../build.js');
  const lines = Array.from({ length: 120 }, (_, i) => `line ${i}`);
  // Fake secret shapes built at run time so the secret scanner does not read a literal token in this file.
  const fakeGh = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  const fakeKey = ['Zx9q', 'Lw2p', 'Rt7m', 'Nb4v', 'Ck8s'].join('');
  lines.push(
    'fetch https://bot:hunter2secret@example.com/x failed',
    `token ${fakeGh} rejected`,
    `api_key = "${fakeKey}"`,
  );
  const err = Object.assign(new Error(`astro build exited 1: ${fakeGh}`), { logTail: lines });
  const r = failureRecord({
    hash: 'h',
    now: new Date('2030-01-01T00:00:00Z'),
    error: err,
    source: { sha: 'abc1234', ref: 'site-preview/acme' },
  });
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(r.sha, 'abc1234');
  assert.strictEqual(r.errorTail.length, 40);
  assert.strictEqual(r.errorTail[0], 'line 83');
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, new RegExp(`hunter2secret|${fakeGh}|${fakeKey}`));
  assert.match(text, /\[redacted\]/);
  const none = failureRecord({
    hash: 'h',
    now: new Date('2030-01-01T00:00:00Z'),
    error: new Error('x'),
    source: null,
  });
  assert.strictEqual(none.sha, null);
  assert.deepStrictEqual(none.errorTail, ['x']);
});

test('node build.js --validate <dir> is the content-CI check: exit 1 with path and reason, 0 when clean', () => {
  const run = (dir, extra = {}) =>
    spawnNode(process.execPath, [path.join(__dirname, '..', 'build.js'), '--validate', dir], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: '', ...extra },
    });
  const bad = run(path.join(FIXTURES, 'bad-config'));
  assert.strictEqual(bad.status, 1);
  assert.match(
    bad.stderr,
    /site\/site.yaml nav\[2\]\.href: must be a path starting with \/ or an https:\/\/ URL/,
  );
  assert.match(bad.stderr, /site\/redirects.yaml \[0\]: redirect loop/);
  const gha = run(path.join(FIXTURES, 'bad-config'), { GITHUB_ACTIONS: 'true' });
  assert.match(
    gha.stdout,
    /^::error file=site\/site.yaml::nav\[1\]\.href: external URLs must use https:\/\//m,
  );
  const ok = run(path.join(__dirname, 'sample'));
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /site config ok/);
  assert.deepStrictEqual(validateSiteDir(path.join(__dirname, 'sample')), []);
});

const {
  watch,
  watchDecision,
  watchSleepMs,
  publishMarkerName,
  buildLockName,
  lockIsHeld,
} = require('../build.js');

test('publish marker is one object written beside the source, overridable, and the lock sits outside the target tree', () => {
  assert.strictEqual(
    publishMarkerName({ SITE_TARGET: 'dev', SITE_SOURCE_PREFIX: 'website/src/main/' }),
    'website/src/main/.published',
  );
  assert.strictEqual(
    publishMarkerName({ SITE_TARGET: 'prod', RELEASE_MARKER: 'website/release.json' }),
    'website/release.published',
  );
  assert.strictEqual(
    publishMarkerName({ SITE_TARGET: 'dev', SITE_PUBLISH_MARKER: '/website/custom.published' }),
    'website/custom.published',
  );
  assert.strictEqual(buildLockName('website/dev/', 'dev'), 'website/.build-lock-dev');
  assert.strictEqual(buildLockName('website/prod/', 'prod'), 'website/.build-lock-prod');
  assert.strictEqual(lockIsHeld(null, 1_000, 500), false);
  assert.strictEqual(lockIsHeld({ generation: '1', updated: 900 }, 1_000, 500), true);
  assert.strictEqual(lockIsHeld({ generation: '1', updated: 100 }, 1_000, 500), false);
  assert.strictEqual(lockIsHeld({ generation: '1', updated: NaN }, 1_000, 500), true);
});

test('watchDecision collapses a burst to one build and keeps the full check as a backstop', () => {
  const base = { lastBuilt: '1', debounceMs: 10_000, maxDebounceMs: 30_000, fullDue: false };
  const first = watchDecision({ ...base, generation: '2', armed: null, now: 0 });
  assert.strictEqual(first.action, 'sleep');
  assert.strictEqual(first.reason, 'debounce');
  assert.strictEqual(first.armed.firstSeen, 0);
  const moved = watchDecision({ ...base, generation: '3', armed: first.armed, now: 5_000 });
  assert.strictEqual(moved.action, 'sleep');
  assert.strictEqual(moved.armed.generation, '3');
  assert.strictEqual(moved.armed.firstSeen, 0);
  assert.strictEqual(moved.armed.since, 5_000);
  const ready = watchDecision({ ...base, generation: '3', armed: moved.armed, now: 15_000 });
  assert.deepStrictEqual(
    { action: ready.action, generation: ready.generation, reason: ready.reason },
    { action: 'build', generation: '3', reason: 'marker' },
  );
  const capped = watchDecision({
    ...base,
    generation: '4',
    armed: { generation: '3', since: 29_000, firstSeen: 0 },
    now: 30_000,
  });
  assert.deepStrictEqual(
    { action: capped.action, generation: capped.generation, reason: capped.reason },
    { action: 'build', generation: '4', reason: 'marker-burst' },
  );
  assert.strictEqual(
    watchDecision({ ...base, generation: '1', armed: moved.armed, now: 0 }).action,
    'sleep',
  );
  assert.strictEqual(
    watchDecision({ ...base, generation: null, armed: moved.armed, now: 0 }).reason,
    'idle',
  );
  assert.strictEqual(
    watchDecision({ ...base, generation: null, armed: null, now: 0, fullDue: true }).action,
    'full',
  );
  assert.strictEqual(
    watchDecision({ ...base, generation: '9', armed: null, now: 0, lastBuilt: null, debounceMs: 0 })
      .action,
    'build',
  );
  assert.strictEqual(
    watchSleepMs({
      action: 'sleep',
      armed: { since: 0 },
      now: 4_000,
      watchMs: 30_000,
      debounceMs: 10_000,
    }),
    6_000,
  );
  assert.strictEqual(
    watchSleepMs({ action: 'build', armed: null, now: 0, watchMs: 30_000, debounceMs: 10_000 }),
    30_000,
  );
});

test('watch loop builds the settled generation once and never overlaps', async () => {
  let t = 0;
  let gen = '5';
  let builds = 0;
  let inflight = 0;
  let maxInflight = 0;
  const calls = [];
  await watch(
    {
      SITE_WATCH_SECONDS: '30',
      SITE_DEBOUNCE_SECONDS: '10',
      SITE_FULL_CHECK_SECONDS: '900',
      SITE_PUBLISH_MARKER: 'website/src/main/.published',
      SITE_TARGET: 'dev',
      SITE_BUCKET: 'docs',
    },
    {
      now: () => t,
      recorded: async () => '5',
      stat: async () => gen,
      sleep: async (ms) => {
        t += ms;
        if (t === 30_000) gen = '6';
        if (t === 40_000) gen = '7';
      },
      stopped: () => t > 120_000,
      build: async (expected) => {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        builds += 1;
        calls.push({ t, expected });
        inflight -= 1;
        return { skipped: false, reason: 'marker' };
      },
    },
  );
  assert.deepStrictEqual(calls, [{ t: 50_000, expected: '7' }]);
  assert.strictEqual(builds, 1);
  assert.strictEqual(maxInflight, 1);
});

test('watch loop full check runs when the marker has not changed', async () => {
  let t = 0;
  const calls = [];
  await watch(
    {
      SITE_WATCH_SECONDS: '30',
      SITE_DEBOUNCE_SECONDS: '10',
      SITE_FULL_CHECK_SECONDS: '60',
      SITE_PUBLISH_MARKER: 'website/release.published',
      SITE_TARGET: 'prod',
      SITE_BUCKET: 'docs',
    },
    {
      now: () => t,
      recorded: async () => '1',
      stat: async () => '1',
      sleep: async (ms) => {
        t += ms;
      },
      stopped: () => t >= 90_000,
      build: async (expected) => {
        calls.push({ t, expected });
        return { skipped: true, reason: 'unchanged' };
      },
    },
  );
  assert.deepStrictEqual(calls, [{ t: 60_000, expected: '1' }]);
});
