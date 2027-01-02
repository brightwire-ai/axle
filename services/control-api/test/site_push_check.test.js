// A site_preview_push is checked against the site builder's copy rules before a runner exists
// (src/site-push-check.js). The 2026-10-31 Tenant D stall: a component imported a JSON file
// next to it, the builder copies only site/components/**/*.{astro,css}, the dev build failed and the
// push was accepted anyway.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertSitePushBuilds,
  builderCopies,
  importSpecifiers,
  sitePushMdxReports,
  sitePushProblems,
} from '../src/site-push-check.js';

const write = (path, content) => ({ op: 'write', path, content });

test('a component that imports a JSON file the builder does not copy is refused with a compiler-style error', () => {
  const ops = [
    write('site/components/home/review-set.json', '{"items":[]}'),
    write(
      'site/components/home/Nav.astro',
      "---\nimport set from './review-set.json';\n---\n<nav>{set.items.length}</nav>\n",
    ),
  ];
  const problems = sitePushProblems(ops);
  assert.equal(problems.length, 2, JSON.stringify(problems));
  assert.match(
    problems[0].message,
    /site\/components\/home\/review-set\.json is not copied by the site builder/,
  );
  assert.match(
    problems[1].message,
    /Could not resolve "\.\/review-set\.json" from "site\/components\/home\/Nav\.astro"/,
  );
  assert.throws(
    () => assertSitePushBuilds(ops),
    (e) =>
      e.status === 400 &&
      /the site build would fail/.test(e.message) &&
      /review-set\.json/.test(e.message),
  );
});

test('the @kit/components alias reaches tenant components, so it follows the same copy rule', () => {
  const ops = [
    write(
      'site/pages/about.astro',
      "---\nimport Nav from '@kit/components/home/Nav.astro';\nimport data from '@kit/components/home/review-set.json';\nimport '@kit/components/home/tokens.css';\nimport { site } from '@kit/lib/site';\n---\n<Nav />\n",
    ),
  ];
  const problems = sitePushProblems(ops);
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0].message, /Could not resolve "@kit\/components\/home\/review-set\.json"/);
});

test('imports the builder resolves are accepted: sibling .astro/.css, pages to components, kit aliases, packages', () => {
  const ops = [
    write(
      'site/components/home/Nav.astro',
      "---\nimport Link from './Link.astro';\nimport { getEntry } from 'astro:content';\nimport BaseLayout from '@kit/layouts/BaseLayout.astro';\n---\n<style>@import './tokens.css';</style>\n",
    ),
    write(
      'site/pages/index.astro',
      "---\nimport Nav from '../components/home/Nav.astro';\nimport '../components/home/tokens.css';\nconst x = await import('../components/home/Lazy.astro');\n---\n",
    ),
    write('site/components/home/tokens.css', "@import url('./base.css');\n:root{--x:1}\n"),
    write('site/pages/home.mdx', '---\ntitle: Home\n---\nimport Hero from "../not/checked.json"\n'),
    write('site/drafts/notes.md', 'drafts are not built and not checked'),
    { op: 'replace', path: 'site/pages/home.mdx', find: 'a', replace: 'b' },
    { op: 'fetch', path: 'site/media/photo.jpg', url: 'https://example.test/p.jpg' },
  ];
  assert.deepEqual(sitePushProblems(ops), []);
  assert.doesNotThrow(() => assertSitePushBuilds(ops));
});

test('relative imports outside the copied tree, to media, extensionless, or escaping site/ are refused', () => {
  const ops = [
    write(
      'site/components/home/Hero.astro',
      [
        '---',
        "import photo from '../../media/hero.jpg';",
        "import helper from './helper';",
        "import util from './util.ts';",
        "import Base from '../../layouts/Base.astro';",
        "import secret from '../../../.github/x.astro';",
        '---',
      ].join('\n'),
    ),
  ];
  const msgs = sitePushProblems(ops).map((p) => p.message);
  assert.equal(msgs.length, 5, msgs.join('\n'));
  assert.match(msgs[0], /"\.\.\/\.\.\/media\/hero\.jpg".*\/media\/hero\.jpg/);
  assert.match(msgs[1], /"\.\/helper".*extension/);
  assert.match(msgs[2], /"\.\/util\.ts"/);
  assert.match(msgs[3], /@kit\//);
  assert.match(msgs[4], /outside site\//);
});

test('a replace or append-line that adds an import is checked too; plain text edits are not', () => {
  assert.equal(
    sitePushProblems([
      {
        op: 'replace',
        path: 'site/components/home/Nav.astro',
        find: '---\n',
        replace: "---\nimport s from './s.json';\n",
      },
    ]).length,
    1,
  );
  assert.equal(
    sitePushProblems([
      {
        op: 'append-line',
        path: 'site/components/home/Nav.astro',
        line: "import s from './s.json';",
      },
    ]).length,
    1,
  );
  assert.equal(
    sitePushProblems([
      { op: 'replace', path: 'site/components/home/Nav.astro', find: 'Old', replace: 'New' },
    ]).length,
    0,
  );
});

test('reserved or dynamic routes and package files under site/ are refused', () => {
  const msgs = sitePushProblems([
    write('site/pages/[slug].astro', '---\n---\n'),
    write('site/components/package.json', '{}'),
    write('site/pages/blog/post.astro', ''),
  ]).map((p) => p.message);
  assert.equal(msgs.length, 3, msgs.join('\n'));
});

test('preview push reports disallowed MDX constructs without refusing the push', async () => {
  const ops = [
    write(
      'site/pages/home.mdx',
      '---\ntitle: Home\nhero: { title: Hello }\n---\n\nPlain text.\n\nexport const probe = 1\n',
    ),
  ];
  const reports = await sitePushMdxReports(ops);
  assert.ok(reports.length >= 1, JSON.stringify(reports));
  assert.equal(reports[0].path, 'site/pages/home.mdx');
  assert.ok(reports[0].line >= 1);
  assert.deepEqual(sitePushProblems(ops), []);
  assert.doesNotThrow(() => assertSitePushBuilds(ops));
});

test('preview push does not report frontmatter braces or fenced MDX examples', async () => {
  const ops = [
    write(
      'site/pages/about.mdx',
      '---\ntitle: About\nhero: { title: Hello }\n---\n\nUse `{x}` in text.\n\n```\nexport const x = 1\n```\n',
    ),
  ];
  assert.deepEqual(await sitePushMdxReports(ops), []);
});

test('a delete of a file the builder does not copy is not a problem (that is the cleanup)', () => {
  assert.deepEqual(
    sitePushProblems([{ op: 'delete', path: 'site/components/home/review-set.json' }]),
    [],
  );
});

test('importSpecifiers finds static, side-effect, re-export, dynamic and CSS imports', () => {
  assert.deepEqual(
    importSpecifiers(
      "import a from './a.astro';\nimport './b.css';\nexport { c } from \"./c.astro\";\nawait import('./d.astro');\n@import url(\"./e.css\");\n@import './f.css';",
    ),
    ['./a.astro', './b.css', './c.astro', './d.astro', './e.css', './f.css'],
  );
});

// Drift guard: the copy rule here mirrors services/site-builder overlayTarget. Skipped when the builder is not beside
// this service (the per-service image test runs with control-api alone).
const builderPath = fileURLToPath(new URL('../../site-builder/build.js', import.meta.url));
test('builderCopies agrees with the site builder overlayTarget', {
  skip: !existsSync(builderPath) && 'site-builder not checked out beside control-api',
}, () => {
  const { overlayTarget } = createRequire(import.meta.url)(builderPath);
  const samples = [
    'components/home/Nav.astro',
    'components/home/tokens.css',
    'components/home/review-set.json',
    'components/x.ts',
    'components/package.json',
    'pages/about.astro',
    'pages/[slug].astro',
    'pages/blog/post.astro',
    'pages/blog/index.astro',
    'pages/home.mdx',
    'pages/data.json',
    'pages/x.ts',
    'media/a.png',
    'media/a.html',
    'blog/a.md',
    'authors/x.yaml',
    'drafts/a.md',
    'site.yaml',
    'README.md',
  ];
  for (const rel of samples) {
    const t = overlayTarget(rel);
    assert.equal(builderCopies(rel), Boolean(t && t.kind !== 'refused'), rel);
  }
});
