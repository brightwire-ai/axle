import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planContentStandard, SITE_SPOKES } from '../../../tools/site/apply-content-standard.mjs';
import {
  // biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
  CONTENT_REPO_TEMPLATES,
  contentRepoStandardFiles,
  mergeSiteCodeowners,
  renderSiteCodeowners,
  upgradePublishedWorkflow,
} from '../src/siteprovision.js';

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => readFileSync(join(here, 'fixtures', 'site-optin', name), 'utf8');
const script = join(here, '..', 'templates', 'content-repo', 'check-site.sh');

function gitRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'check-site-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || `git ${args.join(' ')} failed`);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'test']);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  git(['add', '-A']);
  return dir;
}

function check(files) {
  const dir = gitRepo(files);
  try {
    const r = spawnSync('bash', [script], { cwd: dir, encoding: 'utf8' });
    if (r.error) throw r.error;
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const owners = renderSiteCodeowners();
const brightwireOwners = [
  '/site/pages/**/*.astro  @clean-casey',
  '/site/components/       @clean-casey',
  '/site/site.yaml         @clean-casey',
  '/site/redirects.yaml    @clean-casey',
  '/.github/               @clean-casey',
  '',
].join('\n');
const page = '---\ntitle: About\n---\nHello\n';

test('check-site.sh: astro needs CODEOWNERS; reviewed overrides follow Brightwire plus kit component names', () => {
  const bare = { 'site/site.yaml': 'title: T\n', 'site/pages/about.astro': '<p/>' };
  const noOwners = check(bare);
  assert.equal(noOwners.status, 1);
  assert.match(noOwners.out, /CODEOWNERS/);

  const contentOnly = check({ 'site/site.yaml': 'title: T\n', 'site/media/theme.css': '.x{}\n' });
  assert.equal(contentOnly.status, 0, contentOnly.out);

  const ok = check({
    ...bare,
    '.github/CODEOWNERS': owners,
    'site/pages/about.astro': '<p/>',
    'site/components/ec/Hero.astro': '<p/>',
    'site/components/extra.astro': '<p/>',
    'site/pages/index.astro': '<p/>',
    'site/pages/404.astro': '<p/>',
    'site/pages/blog/index.astro': '<p/>',
    'site/pages/learn/index.astro': '<p/>',
    'site/media/theme.css': '.x{}\n',
    'site/components/ec/theme.css': '.x{}\n',
    'site/pages/about.mdx': page,
  });
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /site ok/);

  const asBrightwire = check({
    'site/site.yaml': 'title: T\n',
    '.github/CODEOWNERS': brightwireOwners,
    'site/pages/index.astro': '<p/>',
  });
  assert.equal(asBrightwire.status, 0, asBrightwire.out);

  const reserved = check({
    'site/site.yaml': 'title: T\n',
    '.github/CODEOWNERS': owners,
    'site/pages/blog/post.astro': '<p/>',
    'site/pages/learn/[id].astro': '<p/>',
    'site/pages/newsletter/issue.astro': '<p/>',
    'site/pages/rss.xml.astro': '<p/>',
    'site/components/Hero.astro': '<p/>',
    'site/layouts/Base.astro': '<p/>',
    'site/pages/theme.css': '.x{}\n',
    'site/package.json': '{}\n',
    'site/lib/widget.tsx': 'export {}\n',
    'site/pages/bare.mdx': 'no frontmatter\n',
    'site/pages/learn/nested.mdx': 'no frontmatter\n',
  });
  assert.equal(reserved.status, 1);
  assert.match(reserved.out, /reserved route/);
  assert.match(reserved.out, /would replace the platform component/);
  assert.match(reserved.out, /\.astro files belong under site\/pages or site\/components/);
  assert.match(reserved.out, /\.css files belong under site\/components or site\/media/);
  assert.match(reserved.out, /package manifests/);
  assert.match(reserved.out, /missing frontmatter/);

  const huge = check({
    'site/site.yaml': 'title: T\n',
    'site/media/hero.bin': Buffer.alloc(5242881),
  });
  assert.equal(huge.status, 1);
  assert.match(huge.out, /over 5 MB/);
  const exact = check({
    'site/site.yaml': 'title: T\n',
    'site/media/hero.bin': Buffer.alloc(5242880),
  });
  assert.equal(exact.status, 0, exact.out);
});

test('upgradePublishedWorkflow replaces the old inline site check; dev publishes on main and the preview branch', () => {
  const legacy = fx('publish.legacy.yml');
  const first = upgradePublishedWorkflow(legacy, 'acme');
  assert.equal(first.changed, true);
  assert.match(first.text, /# axle-site-check/);
  assert.doesNotMatch(first.text, /bash \.github\/axle\/check-site\.sh/);
  assert.doesNotMatch(first.text, /site\/ holds content only/);
  assert.match(first.text, /branches: \[main, site-preview\/acme\]/);
  assert.match(
    first.text,
    /name: publish site \(dev source\)\n {8}if: github\.ref == 'refs\/heads\/main'\n/,
  );
  assert.match(
    first.text,
    /publish-preview:[\s\S]*if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/site-preview\/acme'/,
  );
  assert.match(
    first.text,
    /secrets:[\s\S]*if: github\.event_name == 'pull_request' \|\| github\.ref != 'refs\/heads\/site-preview\/acme'/,
  );
  const previewJob = first.text.slice(first.text.indexOf('  publish-preview:'));
  assert.doesNotMatch(previewJob, /\n {4}needs:/);
  assert.match(previewJob, /# axle-site-check/);
  assert.match(previewJob, /website\/src\/main\/\.published/);
  assert.doesNotMatch(previewJob, /gitleaks|npm install/);
  assert.match(first.text, /name: publish wiki\n {8}if: github\.ref == 'refs\/heads\/main'/);
  assert.doesNotMatch(first.text, /on main \(dev/);
  const devSource = first.text.indexOf('website/src/main/.source.json');
  const devMarker = first.text.indexOf('website/src/main/.published');
  const prodRelease = first.text.indexOf('website/release.json');
  const prodMarker = first.text.indexOf('website/release.published');
  assert.ok(devSource > 0 && devMarker > devSource, 'dev marker is written after .source.json');
  assert.ok(
    prodRelease > 0 && prodMarker > prodRelease,
    'prod marker is written after release.json',
  );
  const second = upgradePublishedWorkflow(first.text, 'acme');
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
  const stripped = first.text
    .split('\n')
    .filter((l) => !l.includes('.published'))
    .join('\n');
  const marked = upgradePublishedWorkflow(stripped, 'acme');
  assert.equal(marked.changed, true);
  assert.match(marked.reason, /publish markers/);
  assert.ok(
    marked.text.indexOf('website/src/main/.published') >
      marked.text.indexOf('website/src/main/.source.json'),
  );
  assert.ok(
    marked.text.indexOf('website/release.published') >
      marked.text.indexOf('"gs://$DOCS_BUCKET/website/release.json"'),
  );

  // The first cut of the standard (2026-10-06) published dev only from the preview branch, so a merge to main
  // never reached dev. The upgrade widens that step back to main and keeps the preview branch on the fast job.
  const heavyDev = first.text.indexOf('      - name: publish site (dev source)');
  const previewOnly =
    first.text.slice(0, heavyDev) +
    first.text
      .slice(heavyDev)
      .replace(
        "        if: github.ref == 'refs/heads/main'\n",
        "        if: github.ref == 'refs/heads/site-preview/acme'\n",
      )
      .replace(
        '      # on main, and on site-preview/acme for an optional preview (dev; last push wins).\n      # A site-v* tag writes website/src/release/<tag>/ and\n',
        '      # on site-preview/acme (dev). A site-v* tag writes website/src/release/<tag>/ and\n',
      );
  assert.notEqual(previewOnly, first.text);
  const widened = upgradePublishedWorkflow(previewOnly, 'acme');
  assert.equal(widened.changed, true);
  assert.equal(widened.text, first.text);
  assert.equal(upgradePublishedWorkflow(widened.text, 'acme').changed, false);

  const hand = legacy.replace('site/ holds content only', 'site/ custom check');
  const kept = upgradePublishedWorkflow(hand, 'acme');
  assert.equal(kept.changed, false);
  assert.match(kept.reason, /edit by hand/);
  assert.equal(kept.text, hand.endsWith('\n') ? hand : `${hand}\n`);

  const tuned = hand.replace('branches: [main]', 'branches: [main, site-preview/brightwire]');
  const keptTuned = upgradePublishedWorkflow(tuned, 'brightwire');
  assert.equal(keptTuned.changed, false);
  assert.match(keptTuned.reason, /site-preview\/brightwire/);
  assert.equal(keptTuned.text, tuned.endsWith('\n') ? tuned : `${tuned}\n`);
});

test('CODEOWNERS owner defaults to the hub admin; the generated file set is publish.yml and CODEOWNERS', () => {
  const block = renderSiteCodeowners();
  assert.match(block, /@clean-casey/);
  assert.match(block, /^\/site\/pages\/\*\*\/\*\.astro$/m);
  assert.match(block, /^\/site\/components\/$/m);
  assert.doesNotMatch(block, /^\/site\/pages\/\*\*\/\*\.astro\s+@/m);
  assert.doesNotMatch(block, /^\/site\/components\/\s+@/m);
  assert.match(block, /^\/site\/site\.yaml {9}@clean-casey$/m);
  assert.match(block, /^\/site\/redirects\.yaml {4}@clean-casey$/m);
  assert.match(block, /^\/\.github\/ {15}@clean-casey$/m);
  assert.equal(mergeSiteCodeowners(''), block);
  assert.equal(mergeSiteCodeowners(brightwireOwners), brightwireOwners);
  const partial = mergeSiteCodeowners('# team\n/site/pages/**/*.astro  @clean-casey\n');
  assert.equal(partial.startsWith('# team\n'), true);
  assert.match(partial, /^\/\.github\//m);
  assert.equal(partial.split('/site/pages/').length, 2);
  assert.equal(mergeSiteCodeowners(partial), partial);
  const team = renderSiteCodeowners('@your-org/site-repo-reviewers');
  assert.match(team, /@your-org\/site-repo-reviewers/);
  assert.throws(
    () => renderSiteCodeowners('acme'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => renderSiteCodeowners('@missing team'),
    (e) => e.status === 400,
  );

  const files = contentRepoStandardFiles({
    slug: 'acme',
    publishText: fx('publish.before.yml'),
    codeownersText: '# existing\n',
  });
  assert.deepEqual(Object.keys(files).sort(), [
    '.github/CODEOWNERS',
    '.github/workflows/publish.yml',
  ]);
  assert.equal(files['.github/workflows/publish.yml'], fx('publish.after.yml'));
  assert.match(files['.github/workflows/publish.yml'], /# axle-site-check/);
  assert.match(files['.github/workflows/publish.yml'], /refs\/heads\/site-preview\/acme/);
  assert.match(
    files['.github/workflows/publish.yml'],
    /name: publish site \(dev source\)\n {8}if: github\.ref == 'refs\/heads\/main'\n/,
  );
  assert.match(files['.github/workflows/publish.yml'], /publish-preview:/);
  assert.doesNotMatch(
    files['.github/workflows/publish.yml'],
    /bash \.github\/axle\/check-site\.sh/,
  );
  assert.match(files['.github/CODEOWNERS'], /# existing/);
  assert.match(files['.github/CODEOWNERS'], /@clean-casey/);
  const heavyPublish = files['.github/workflows/publish.yml'].slice(
    files['.github/workflows/publish.yml'].indexOf('  publish:'),
    files['.github/workflows/publish.yml'].indexOf('  publish-preview:'),
  );
  assert.match(heavyPublish, /no site\/ changes on main; skipping dev source sync/);
  const fastPreview = files['.github/workflows/publish.yml'].slice(
    files['.github/workflows/publish.yml'].indexOf('  publish-preview:'),
  );
  assert.doesNotMatch(fastPreview, /skipping dev source sync/);
  const overridden = contentRepoStandardFiles({
    slug: 'acme',
    publishText: fx('publish.before.yml'),
    codeownersText: '',
    owner: '@your-org/site-repo-reviewers',
  });
  assert.match(overridden['.github/CODEOWNERS'], /@your-org\/site-repo-reviewers/);
  assert.doesNotMatch(overridden['.github/CODEOWNERS'], /@clean-casey/);
});

test('rollout plan is dry-run data: legacy workflow is upgraded, a hand edit is not, spokes are listed', () => {
  const slugs = SITE_SPOKES.map((s) => s.slug);
  assert.deepEqual(slugs, ['brightwire', 'tenant-d', 'tenant-a-energy', 'tenant-c', 'canary']);
  assert.ok(SITE_SPOKES.every((s) => s.repo === 'your-org/content-repo'));

  const legacy = fx('publish.legacy.yml');
  const plan = planContentStandard({ slug: 'acme', publishText: legacy, codeownersText: '' });
  assert.match(plan.files['.github/workflows/publish.yml'], /# axle-site-check/);
  assert.match(plan.files['.github/workflows/publish.yml'], /site-preview\/acme/);
  assert.match(plan.files['.github/CODEOWNERS'], /@clean-casey/);
  assert.equal(plan.files['.github/workflows/site-preview.yml'], undefined);
  assert.equal(plan.files['.github/axle/check-site.sh'], undefined);

  const done = planContentStandard({
    slug: 'acme',
    publishText: plan.files['.github/workflows/publish.yml'],
    codeownersText: plan.files['.github/CODEOWNERS'],
  });
  assert.deepEqual(done.files, {});

  const hand = planContentStandard({
    slug: 'brightwire',
    publishText: legacy.replace('site/ holds content only', 'site/ custom check'),
    codeownersText: renderSiteCodeowners(),
  });
  assert.equal(hand.files['.github/workflows/publish.yml'], undefined);
  assert.match(hand.notes.join('\n'), /edit by hand/);
});
