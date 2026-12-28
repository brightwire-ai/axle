// Directories a later card can npm ci before VERIFY runs. Not called from the runner.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { hasNpmLockfile, parseVerifyCommand, verifyCommandEnv } from './verify-commands.mjs';

const DEFAULT_TIMEOUT_MS = 300_000;

function lastNonEmptyLine(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return '';
}

function failureWhy(result) {
  return lastNonEmptyLine(result?.stderr);
}

/** cwd of each VERIFY command that includes npm ci, in order, without duplicates. */
export function installDirs(verifyLines) {
  const dirs = [];
  const seen = new Set();
  for (const line of Array.isArray(verifyLines) ? verifyLines : []) {
    let plan;
    try {
      plan = parseVerifyCommand(line);
    } catch {
      continue;
    }
    if (plan.kind !== 'command' || !plan.steps?.includes('ci')) continue;
    const dir = plan.cwd || '';
    if (seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  return dirs;
}

/**
 * npm ci, as argv and without a shell, in each dir that already has a lockfile.
 * Never throws. A non-zero exit, a timeout, or a process that cannot start is
 * recorded in failed and the remaining directories still run.
 */
export function installDeps(
  repoDir,
  dirs,
  { spawnFn = spawnSync, env = process.env, log = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const installed = [];
  const failed = [];
  let childEnv;
  try {
    childEnv = verifyCommandEnv(env);
  } catch (err) {
    return { installed, failed: [{ dir: '', why: lastNonEmptyLine(err?.message) }] };
  }
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    try {
      const cwd = path.resolve(repoDir, dir || '.');
      if (!hasNpmLockfile(cwd)) {
        try {
          log(`prepare-deps: npm ci skipped in ${dir || '.'}: no lockfile`);
        } catch {
          // a log failure must not abort the install
        }
        continue;
      }
      try {
        log(`prepare-deps: npm ci${dir ? ` in ${dir}` : ''}`);
      } catch {
        // a log failure must not abort the install
      }
      const result = spawnFn('npm', ['ci'], {
        cwd,
        env: childEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        shell: false,
      });
      if (result && !result.error && result.status === 0) {
        installed.push(dir);
        continue;
      }
      failed.push({ dir, why: failureWhy(result) });
    } catch (err) {
      failed.push({ dir, why: lastNonEmptyLine(err?.message) });
    }
  }
  return { installed, failed };
}
