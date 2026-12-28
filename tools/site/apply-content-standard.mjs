#!/usr/bin/env node
// Roll the website content-repo standard onto a checkout of an existing spoke.
// Dry-run unless --write. Does not clone. New spokes get these files from the
// Control API module-optin path; this is only for spokes that already publish a site.
//
//   node tools/site/apply-content-standard.mjs --list
//   node tools/site/apply-content-standard.mjs --slug tenant-d --repo /path/to/tenant-d-content
//   node tools/site/apply-content-standard.mjs --slug tenant-d --repo /path/to/tenant-d-content --owner @org/team --write

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_SITE_CODEOWNER,
  mergeSiteCodeowners,
  upgradePublishedWorkflow,
} from '../../services/control-api/src/siteprovision.js';

const PUBLISH = '.github/workflows/publish.yml';
const OWNERS = '.github/CODEOWNERS';

// Fleet spokes with modules/site, from your-org-fleet main on 2026-10-06
// (spokes/<slug>/modules.yaml and hub/values.yaml runners.tenantContentRepos).
// Opt-in after this change writes the standard itself. Spokes without the site
// module (tenant-b, tenant-e, tenant-f) are not in this list.
export const SITE_SPOKES = Object.freeze([
  {
    slug: 'brightwire',
    repo: 'your-org/content-repo',
    site: 'enabled',
    note: 'hand-tuned publish.yml; a non-standard site step that already has site-preview/brightwire is left unchanged',
  },
  {
    slug: 'tenant-d',
    repo: 'your-org/content-repo',
    site: 'enabled',
    note: 'standard applied 2026-10-06 (content #113) with dev publish on site-preview only; upgrade puts main on the heavy job and preview pushes on publish-preview',
  },
  { slug: 'tenant-a-energy', repo: 'your-org/content-repo', site: 'enabled', note: '' },
  {
    slug: 'tenant-c',
    repo: 'your-org/content-repo',
    site: 'enabled',
    note: '',
  },
  {
    slug: 'canary',
    repo: 'your-org/content-repo',
    site: 'disabled',
    note: 'site module present, enabled: false',
  },
]);

function readOrEmpty(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * Files that differ from the standard. `publishText` is the checkout's publish.yml.
 * A hand-edited site step is not rewritten. Dev publishes on main (heavy job) and on
 * site-preview/<slug> (publish-preview job in the same workflow). The site check is embedded there.
 * `owner` defaults to the hub admin (@clean-casey). Pass @org/team only when that team exists.
 */
export function planContentStandard({
  slug,
  publishText,
  codeownersText = '',
  owner = DEFAULT_SITE_CODEOWNER,
}) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!publishText || !publishText.trim()) {
    return {
      files: {},
      notes: [
        `${PUBLISH} is missing; create the content workflow before applying the site standard`,
      ],
    };
  }
  const files = {};
  const notes = [];
  const up = upgradePublishedWorkflow(publishText, slug);
  notes.push(`${PUBLISH}: ${up.reason}`);
  if (up.changed) files[PUBLISH] = up.text;
  const owners = mergeSiteCodeowners(codeownersText, owner);
  const current = String(codeownersText || '');
  if (owners !== current) {
    files[OWNERS] = owners;
    notes.push(`${OWNERS}: add the missing site owner lines (${owner || DEFAULT_SITE_CODEOWNER})`);
  } else notes.push(`${OWNERS}: already names the site paths`);
  notes.push(
    `dev source publishes on main (heavy job) and on site-preview/${slug} (publish-preview) inside ${PUBLISH}; no separate preview workflow`,
  );
  return { files, notes };
}

function printList() {
  console.log('slug\tsite\trepo\tnote');
  for (const s of SITE_SPOKES) console.log(`${s.slug}\t${s.site}\t${s.repo}\t${s.note}`);
}

function apply(argv) {
  const slug = argv.slug;
  const repo = argv.repo;
  if (!slug || !repo) {
    console.error('usage: --slug <slug> --repo <checkout> [--owner @user|@org/team] [--write]');
    process.exit(2);
  }
  const known = SITE_SPOKES.find((s) => s.slug === slug);
  const publishText = readOrEmpty(join(repo, PUBLISH));
  const plan = planContentStandard({
    slug,
    publishText,
    codeownersText: readOrEmpty(join(repo, OWNERS)),
    owner: argv.owner || DEFAULT_SITE_CODEOWNER,
  });
  console.log(`${known ? known.repo : slug} ${argv.write ? 'write' : 'dry-run'}`);
  for (const note of plan.notes) console.log(`- ${note}`);
  const paths = Object.keys(plan.files).sort();
  if (!paths.length) {
    console.log('no file changes');
    return;
  }
  for (const rel of paths) console.log(`${argv.write ? 'write' : 'would write'} ${rel}`);
  if (!argv.write) {
    console.log('dry-run; pass --write to update the checkout');
    return;
  }
  for (const rel of paths) {
    const path = join(repo, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, plan.files[rel]);
  }
}

function parseArgs(argv) {
  const out = { list: false, write: false, slug: '', repo: '', owner: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--write') out.write = true;
    else if (a === '--slug') out.slug = argv[++i] || '';
    else if (a === '--repo') out.repo = argv[++i] || '';
    else if (a === '--owner') out.owner = argv[++i] || '';
    else {
      console.error(`unknown argument ${a}`);
      process.exit(2);
    }
  }
  return out;
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) printList();
  else apply(args);
}
