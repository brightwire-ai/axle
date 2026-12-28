#!/usr/bin/env node
// Axle content-repo dashboard publish and cleanup helper (Spoke Build Lane L209, PL Phase 2).
// Source of truth: services/control-api/templates/content-repo/publish-remove.mjs.
//
// Tracks published dashboard objects in a manifest (`dashboards/shared/.published-manifest.json`)
// stored alongside published dashboards. When a dashboard document leaves the repository
// (deleted or reverted), this helper removes ONLY objects recorded in the prior publish
// manifest — never deleting unrelated or UI-authored files it did not publish.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PUBLISH_MANIFEST_SCHEMA = 'axle.content-publish-manifest.v1';
export const PUBLISH_MANIFEST_KEY = 'dashboards/shared/.published-manifest.json';
export const MANAGED_BY = 'content-repo-publish';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MANAGED_KEY_RE =
  /^dashboards\/shared\/[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}\.json$/;

function walkJsonFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsonFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(full);
  }
  return out.sort();
}

export function isManagedDashboardKey(key) {
  return typeof key === 'string' && !key.includes('..') && MANAGED_KEY_RE.test(key);
}

/**
 * Collect desired dashboard objects from `dashboardsDir`.
 */
export function collectDesiredDashboards(dashboardsDir, root = process.cwd()) {
  const desired = new Map();
  for (const abs of walkJsonFiles(dashboardsDir)) {
    const rel = relative(root, abs).replaceAll('\\', '/');
    const raw = readFileSync(abs, 'utf8');
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new Error(`invalid JSON in ${rel}: ${err.message}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error(`dashboard ${rel} must be a JSON object`);
    }
    if (doc.visibility !== 'shared') {
      throw new Error(`dashboard ${rel} must have visibility="shared"`);
    }
    if (typeof doc.section !== 'string' || !SLUG_RE.test(doc.section)) {
      throw new Error(`dashboard ${rel} has invalid section "${String(doc.section)}"`);
    }
    if (typeof doc.id !== 'string' || !SLUG_RE.test(doc.id)) {
      throw new Error(`dashboard ${rel} has invalid id "${String(doc.id)}"`);
    }
    const key = `dashboards/shared/${doc.section}/${doc.id}.json`;
    if (!isManagedDashboardKey(key)) {
      throw new Error(`dashboard ${rel} produced unsafe target key "${key}"`);
    }
    if (desired.has(key)) {
      throw new Error(
        `duplicate dashboard target key "${key}" (${desired.get(key).source} and ${rel})`,
      );
    }
    const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
    desired.set(key, { key, source: rel, absPath: abs, sha256, content: raw });
  }
  return desired;
}

/**
 * Validate a previously stored publish manifest. Returns normalized key list or throws (fail closed).
 */
export function parsePublishManifest(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`corrupt publish manifest JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('publish manifest must be a JSON object');
  }
  if (parsed.schema !== PUBLISH_MANIFEST_SCHEMA) {
    throw new Error(
      `unsupported publish manifest schema "${String(parsed.schema)}" (expected "${PUBLISH_MANIFEST_SCHEMA}")`,
    );
  }
  if (parsed.managedBy !== MANAGED_BY) {
    throw new Error(
      `publish manifest managedBy "${String(parsed.managedBy)}" does not match "${MANAGED_BY}"`,
    );
  }
  if (!Array.isArray(parsed.files)) {
    throw new Error('publish manifest files must be an array');
  }
  const keys = [];
  for (const entry of parsed.files) {
    const key = typeof entry === 'string' ? entry : entry?.key;
    if (!isManagedDashboardKey(key)) {
      throw new Error(`publish manifest contains unsafe or invalid key "${String(key)}"`);
    }
    keys.push(key);
  }
  return { ...parsed, keys: [...new Set(keys)].sort() };
}

/**
 * Compute upload, removal, and updated manifest plan.
 * Only keys present in `previousManifest` and absent from `desired` are scheduled for removal.
 */
export function planPublishSync({
  desired,
  previousManifest = null,
  sha = '',
  now = new Date().toISOString(),
}) {
  const prevKeys = previousManifest ? previousManifest.keys : [];
  const upload = [...desired.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ key, source, sha256, content }) => ({ key, source, sha256, content }));

  const remove = prevKeys.filter((key) => isManagedDashboardKey(key) && !desired.has(key));

  const nextManifest = {
    schema: PUBLISH_MANIFEST_SCHEMA,
    managedBy: MANAGED_BY,
    updatedAt: now,
    ...(sha ? { sha } : {}),
    files: upload.map(({ key, source, sha256 }) => ({ key, source, sha256 })),
  };

  return { upload, remove, nextManifest };
}

/** Local directory destination backend (used in tests and local staging). */
export function createLocalStore(destDir) {
  const base = resolve(destDir);
  const safePath = (key) => {
    if (key !== PUBLISH_MANIFEST_KEY && !isManagedDashboardKey(key)) {
      throw new Error(`refusing operation on unmanaged key "${key}"`);
    }
    const target = resolve(base, key);
    if (!target.startsWith(`${base}/`) && target !== base) {
      throw new Error(`path traversal blocked for key "${key}"`);
    }
    return target;
  };
  return {
    readManifest() {
      const p = safePath(PUBLISH_MANIFEST_KEY);
      if (!existsSync(p)) return null;
      return readFileSync(p, 'utf8');
    },
    putObject(key, content) {
      const p = safePath(key);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content, 'utf8');
    },
    deleteObject(key) {
      if (!isManagedDashboardKey(key)) {
        throw new Error(`refusing to delete unmanaged key "${key}"`);
      }
      const p = safePath(key);
      if (!existsSync(p)) return false;
      unlinkSync(p);
      return true;
    },
  };
}

/** GCP Cloud Storage backend via `gcloud storage` (no shell interpolation). */
export function createGcsStore(gsUrl, runner = execFileSync) {
  const bucket = String(gsUrl || '')
    .replace(/^gs:\/\//, '')
    .replace(/\/+$/, '');
  if (!bucket || bucket.includes('/')) {
    throw new Error(`invalid GCS destination "${gsUrl}" (expected gs://<bucket>)`);
  }
  const uri = (key) => `gs://${bucket}/${key}`;
  return {
    readManifest() {
      try {
        return runner('gcloud', ['storage', 'cat', uri(PUBLISH_MANIFEST_KEY)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const stderr = String(err.stderr || err.message || '');
        if (/matched no objects|not found|404/i.test(stderr)) return null;
        throw err;
      }
    },
    putObject(key, content) {
      if (key !== PUBLISH_MANIFEST_KEY && !isManagedDashboardKey(key)) {
        throw new Error(`refusing operation on unmanaged key "${key}"`);
      }
      runner('gcloud', ['storage', 'cp', '-', uri(key), '--content-type=application/json'], {
        input: content,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    },
    deleteObject(key) {
      if (!isManagedDashboardKey(key)) {
        throw new Error(`refusing to delete unmanaged key "${key}"`);
      }
      try {
        runner('gcloud', ['storage', 'rm', uri(key)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return true;
      } catch (err) {
        const stderr = String(err.stderr || err.message || '');
        if (/matched no objects|not found|404/i.test(stderr)) return false;
        throw err;
      }
    },
  };
}

/** Azure Blob Storage backend via `az storage blob` (no shell interpolation). */
export function createAzureStore(azUrl, runner = execFileSync) {
  const stripped = String(azUrl || '')
    .replace(/^az:\/\//, '')
    .replace(/\/+$/, '');
  const parts = stripped.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`invalid Azure destination "${azUrl}" (expected az://<account>/<container>)`);
  }
  const [account, container] = parts;
  const baseArgs = [
    '--auth-mode',
    'login',
    '--account-name',
    account,
    '--container-name',
    container,
  ];

  return {
    readManifest() {
      const tmp = join(tmpdir(), `axle-manifest-${process.pid}-${Date.now()}.json`);
      try {
        runner(
          'az',
          [
            'storage',
            'blob',
            'download',
            ...baseArgs,
            '--name',
            PUBLISH_MANIFEST_KEY,
            '--file',
            tmp,
            '--only-show-errors',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        return readFileSync(tmp, 'utf8');
      } catch (err) {
        const stderr = String(err.stderr || err.message || '');
        if (/BlobNotFound|404|does not exist/i.test(stderr)) return null;
        throw err;
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    putObject(key, content) {
      if (key !== PUBLISH_MANIFEST_KEY && !isManagedDashboardKey(key)) {
        throw new Error(`refusing operation on unmanaged key "${key}"`);
      }
      const tmp = join(tmpdir(), `axle-upload-${process.pid}-${Date.now()}.json`);
      try {
        writeFileSync(tmp, content, 'utf8');
        runner(
          'az',
          [
            'storage',
            'blob',
            'upload',
            ...baseArgs,
            '--name',
            key,
            '--file',
            tmp,
            '--content-type',
            'application/json',
            '--overwrite',
            '--only-show-errors',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    deleteObject(key) {
      if (!isManagedDashboardKey(key)) {
        throw new Error(`refusing to delete unmanaged key "${key}"`);
      }
      try {
        runner(
          'az',
          ['storage', 'blob', 'delete', ...baseArgs, '--name', key, '--only-show-errors'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        return true;
      } catch (err) {
        const stderr = String(err.stderr || err.message || '');
        if (/BlobNotFound|404|does not exist/i.test(stderr)) return false;
        throw err;
      }
    },
  };
}

/**
 * Execute publish + manifest-tracked removal.
 * Order: upload current dashboards -> delete only previously-published removed dashboards -> write manifest last.
 */
export function publishDashboards({
  root = process.cwd(),
  dashboardsDir = join(root, 'dashboards'),
  store,
  dryRun = false,
  sha = process.env.GITHUB_SHA || '',
  now = new Date().toISOString(),
}) {
  if (!store) throw new Error('store is required');
  const desired = collectDesiredDashboards(dashboardsDir, root);
  const rawPrev = store.readManifest();
  const previousManifest = rawPrev !== null ? parsePublishManifest(rawPrev) : null;
  const plan = planPublishSync({ desired, previousManifest, sha, now });

  const uploaded = [];
  const removed = [];
  const alreadyMissing = [];

  if (!dryRun) {
    for (const item of plan.upload) {
      store.putObject(item.key, item.content);
      uploaded.push(item.key);
    }
    for (const key of plan.remove) {
      const deleted = store.deleteObject(key);
      if (deleted) removed.push(key);
      else alreadyMissing.push(key);
    }
    store.putObject(PUBLISH_MANIFEST_KEY, `${JSON.stringify(plan.nextManifest, null, 2)}\n`);
  }

  return {
    ok: true,
    dryRun,
    manifestKey: PUBLISH_MANIFEST_KEY,
    plannedUpload: plan.upload.map((u) => u.key),
    plannedRemove: plan.remove,
    uploaded,
    removed,
    alreadyMissing,
    manifest: plan.nextManifest,
  };
}

function parseCliArgs(argv) {
  const opts = {
    root: process.cwd(),
    dashboardsDir: null,
    destDir: '',
    dest: '',
    dryRun: false,
    sha: process.env.GITHUB_SHA || '',
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i] || '');
    else if (a === '--dashboards') opts.dashboardsDir = resolve(argv[++i] || '');
    else if (a === '--dest-dir') opts.destDir = resolve(argv[++i] || '');
    else if (a === '--dest') opts.dest = argv[++i] || '';
    else if (a === '--sha') opts.sha = argv[++i] || '';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return {
    ...opts,
    dashboardsDir: opts.dashboardsDir || join(opts.root, 'dashboards'),
  };
}

const isDirect =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirect) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    let store;
    if (opts.destDir) store = createLocalStore(opts.destDir);
    else if (opts.dest.startsWith('gs://')) store = createGcsStore(opts.dest);
    else if (opts.dest.startsWith('az://')) store = createAzureStore(opts.dest);
    else {
      console.error(
        'usage: publish-remove.mjs (--dest-dir <dir> | --dest gs://<bucket> | --dest az://<acct>/<cont>) [--root <dir>] [--dashboards <dir>] [--dry-run] [--json]',
      );
      process.exit(2);
    }
    const result = publishDashboards({
      root: opts.root,
      dashboardsDir: opts.dashboardsDir,
      store,
      dryRun: opts.dryRun,
      sha: opts.sha,
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const mode = opts.dryRun ? 'dry-run' : 'published';
      console.log(
        `dashboards ${mode}: upload=${result.plannedUpload.length} remove=${result.plannedRemove.length}`,
      );
      for (const k of result.plannedRemove) {
        console.log(`${opts.dryRun ? 'would remove' : 'removed'} ${k}`);
      }
    }
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
