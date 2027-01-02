// Static pre-check for a spoke `site_preview_push` (POST /api/tenants/:slug/runners, the cardless preview shape).
//
// The site builder (services/site-builder/build.js, overlayTarget) stages only some files under site/ into the Astro
// kit: site/components/**/*.{astro,css} -> src/components/**, site/pages/**/*.astro -> src/pages/** (not the
// platform or dynamic routes), content (md, mdx, yaml, json) under pages/blog/newsletter/authors -> src/content/**,
// media -> public/media/**, and site.yaml / redirects.yaml / README.md as config. Everything else is skipped, with
// a log line nobody reads. A component that imports a file the builder skipped fails `astro build`, the dev site
// keeps serving the previous build, and the push looked accepted (Tenant D, 2026-10-31: Nav.astro imported
// ./review-set.json). This module refuses such a push before a runner exists, with the error Vite would print.
//
// It is the minimum check named in the brief: the builder's copy rules applied to the pushed files and to the
// imports the pushed text adds. It does not run Astro and does not read the branch, so an import of a file that is
// simply missing still fails in the build, where site-review now shows dev.status failed with the error tail.
// The copy rule mirrors overlayTarget; test/site_push_check.test.js compares the two when the builder is beside it.

import { posix } from 'node:path';
import { HttpError } from './http.js';
import { findMdxConstructs } from './mdx-check.js';

const CONTENT_DIRS = ['pages/', 'blog/', 'newsletter/', 'authors/'];
const CONTENT_EXT = /\.(md|mdx|ya?ml|json)$/i;
const MEDIA_EXT = /\.(png|jpe?g|gif|svg|webp|avif|ico|pdf|woff2?|txt|css)$/i;
const OVERRIDE_COMPONENT_EXT = /\.(astro|css)$/i;
const RESERVED_ROUTE = /^(blog(?!\/index\.astro$)|newsletter|email)(\/|\.|$)|^rss\.xml|(^|\/)\[/;
const PACKAGE_FILE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|node_modules)(\/|$)/;
const CONFIG_FILES = new Set([
  'site.yaml',
  'site.yml',
  'redirects.yaml',
  'redirects.yml',
  'README.md',
]);

/** True when the builder stages `rel` (a path under site/, without the prefix) into the build. */
export function builderCopies(rel) {
  if (PACKAGE_FILE.test(rel)) return false;
  if (CONFIG_FILES.has(rel)) return true;
  if (rel.startsWith('pages/') && /\.astro$/i.test(rel))
    return !RESERVED_ROUTE.test(rel.slice('pages/'.length));
  if (rel.startsWith('components/')) return OVERRIDE_COMPONENT_EXT.test(rel);
  if (rel.startsWith('media/')) return MEDIA_EXT.test(rel);
  if (CONTENT_DIRS.some((d) => rel.startsWith(d))) return CONTENT_EXT.test(rel);
  return false;
}

/** A code file the builder compiles as an override: its imports must resolve inside the staged kit. */
function isOverride(rel) {
  return (
    builderCopies(rel) &&
    ((rel.startsWith('components/') && OVERRIDE_COMPONENT_EXT.test(rel)) ||
      (rel.startsWith('pages/') && /\.astro$/i.test(rel)))
  );
}

const IMPORT_RES = [
  /(?<!@)\bimport\s+(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"\n]+)['"]/g,
  /\bexport\s+[\w*{}\s,$]+?\s+from\s+['"]([^'"\n]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/g,
];

/** Import specifiers in .astro / .css text, in source order. */
export function importSpecifiers(text) {
  const found = [];
  for (const re of IMPORT_RES) {
    for (const m of String(text || '').matchAll(re)) found.push({ at: m.index, spec: m[1] });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.spec);
}

/** The text an op adds to a file: whole content, the replacement, or the appended line. */
function addedText(op) {
  if (op.op === 'write') return op.content;
  if (op.op === 'replace') return op.replace;
  if (op.op === 'append-line') return op.line;
  return '';
}

const COPY_RULE =
  'site/components takes .astro and .css; site/pages takes .astro routes and .md/.mdx/.yaml/.json content';

function resolveProblem(spec, fromRel) {
  const from = `site/${fromRel}`;
  const fail = (why) => `Could not resolve "${spec}" from "${from}": ${why}`;
  if (spec.startsWith('@kit/components/')) {
    const rel = `components/${spec.slice('@kit/components/'.length)}`;
    if (!OVERRIDE_COMPONENT_EXT.test(rel))
      return fail(
        `@kit/components/ resolves to site/components/ (or a kit component), and the site builder copies only .astro and .css there (${COPY_RULE})`,
      );
    return null;
  }
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null; // a package, astro:*, or another @kit/ module
  const target = posix.normalize(posix.join(posix.dirname(from), spec));
  if (!target.startsWith('site/'))
    return fail(
      'the path is outside site/; import kit modules with @kit/ (for example @kit/layouts/BaseLayout.astro)',
    );
  const rel = target.slice('site/'.length);
  if (!posix.extname(rel))
    return fail(
      'name the file with its extension (.astro or .css); the site builder copies no extensionless module',
    );
  if (rel.startsWith('media/'))
    return fail(
      `site/media is served at /${rel}, not bundled; use the URL "/${rel}" instead of an import`,
    );
  if (!isOverride(rel)) {
    const kitHint = /^(layouts|lib|styles)\//.test(rel)
      ? ` Import kit modules with @kit/ (for example @kit/${rel}).`
      : '';
    return fail(
      `site/${rel} is not copied into the build (${COPY_RULE}). Inline the data in the component's front matter or make it an .astro component.${kitHint}`,
    );
  }
  return null;
}

/**
 * Problems that would make the dev build fail or silently drop a pushed file. [{path, message}], empty when clean.
 * Only `site/components/**` and `site/pages/**` files are held to the copy rule (other site/ folders such as drafts
 * are not built and may hold anything); only override code (.astro / .css) has its imports checked.
 */
export function sitePushProblems(ops) {
  const problems = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    const path = typeof op?.path === 'string' ? op.path : '';
    if (!path.startsWith('site/')) continue;
    // A delete removes a file; removing one the builder never copied is how a dead file is cleaned up.
    if (op.op === 'delete') continue;
    const rel = path.slice('site/'.length);
    if ((rel.startsWith('components/') || rel.startsWith('pages/')) && !builderCopies(rel)) {
      problems.push({
        path,
        message: `${path} is not copied by the site builder (${COPY_RULE}; no package files, no platform or [dynamic] routes), so nothing can import it and it never reaches the site`,
      });
      continue;
    }
    if (!isOverride(rel)) continue;
    for (const spec of importSpecifiers(addedText(op))) {
      const message = resolveProblem(spec, rel);
      if (message) problems.push({ path, message });
    }
  }
  return problems;
}

/**
 * Report-only MDX content check for a preview push. Does not refuse the push:
 * findings are for logs while the builder default stays audit.
 */
export async function sitePushMdxReports(ops) {
  const reports = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    const path = typeof op?.path === 'string' ? op.path : '';
    if (!path.startsWith('site/') || !/\.mdx$/i.test(path)) continue;
    if (op.op === 'delete') continue;
    const text = addedText(op);
    if (!text) continue;
    const hits = await findMdxConstructs(text, { file: path });
    for (const hit of hits) reports.push({ path, line: hit.line, kind: hit.kind });
  }
  return reports;
}

/** 400 with every problem when the pushed files would break the dev build. */
export function assertSitePushBuilds(ops) {
  const problems = sitePushProblems(ops);
  if (!problems.length) return;
  const list = problems
    .slice(0, 10)
    .map((p) => `- ${p.message}`)
    .join('\n');
  const more = problems.length > 10 ? `\n- and ${problems.length - 10} more` : '';
  throw new HttpError(
    400,
    `site preview push refused: the site build would fail. Nothing was committed.\n${list}${more}`,
  );
}
