/**
 * Copy the pristine OpenClaw dist, then run the profile fixture against that
 * copy. The pristine tree is not imported and not written.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(dirname(here));
const pristine = process.env.OPENCLAW_PRISTINE;
if (!pristine) throw new Error('Set OPENCLAW_PRISTINE to the pinned openclaw@2026.10.35 dist');

function removeOwnedCopy(root, pristineDist) {
  let resolvedRoot;
  let resolvedPristine;
  let tempRoot;
  try {
    resolvedRoot = realpathSync(root);
    tempRoot = realpathSync(tmpdir());
    resolvedPristine = realpathSync(pristineDist);
  } catch (error) {
    console.error(
      `refusing to remove ${root}: ${error instanceof Error ? error.message : 'path check failed'}`,
    );
    return;
  }
  const owned =
    resolvedRoot.startsWith(`${tempRoot}${sep}`) &&
    basename(resolvedRoot).startsWith('axle-profile-dist-');
  const hitsPristine =
    resolvedRoot === resolvedPristine ||
    resolvedRoot.startsWith(`${resolvedPristine}${sep}`) ||
    resolvedPristine.startsWith(`${resolvedRoot}${sep}`);
  if (!owned || hitsPristine) {
    console.error(`refusing to remove ${resolvedRoot}`);
    return;
  }
  rmSync(resolvedRoot, { recursive: true, force: true });
}

const root = mkdtempSync(join(tmpdir(), 'axle-profile-dist-'));
let status = 1;
try {
  const dist = join(root, 'dist');
  cpSync(pristine, dist, { recursive: true });
  cpSync(join(dirname(pristine), 'package.json'), join(root, 'package.json'));
  symlinkSync(join(here, 'node_modules'), join(root, 'node_modules'));
  const child = spawnSync(
    process.execPath,
    ['--import', join(here, 'register.mjs'), '--test', join(here, 'five-user-profile.mjs')],
    {
      cwd: repo,
      env: {
        ...process.env,
        OPENCLAW_DIST: dist,
        OPENCLAW_PRISTINE: pristine,
        FIXTURE_SCRATCH: root,
      },
      stdio: 'inherit',
    },
  );
  status = child.status ?? 1;
} finally {
  removeOwnedCopy(root, pristine);
}
process.exit(status);
