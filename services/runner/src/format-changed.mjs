// Format files a runner changed. biomePlan selects the safe paths when this checkout
// pins biome; runBiome runs that version from the image. R16b calls this module.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { verifyCommandEnv } from './verify-commands.mjs';

const DEFAULT_TIMEOUT_MS = 180_000;
const SOURCE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];
const VERSION_LINE = /^BIOME_VERSION=(\d+(?:\.\d+)*)$/;

function biomeVersionPin(repoDir) {
  const file = path.join(repoDir, 'ci', 'lint-versions.env');
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const match = VERSION_LINE.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

function hasBiomeConfig(repoDir) {
  return (
    fs.existsSync(path.join(repoDir, 'biome.json')) ||
    fs.existsSync(path.join(repoDir, 'biome.jsonc'))
  );
}

function isKeptFile(repoDir, file) {
  if (typeof file !== 'string' || file.length === 0) return false;
  if (!SOURCE_EXTS.some((ext) => file.endsWith(ext))) return false;
  if (path.isAbsolute(file)) return false;
  if (file.split('/').includes('..')) return false;
  return fs.existsSync(path.join(repoDir, file));
}

export function biomePlan(repoDir, files) {
  if (!hasBiomeConfig(repoDir)) return null;
  const version = biomeVersionPin(repoDir);
  if (!version) return null;
  const kept = (Array.isArray(files) ? files : []).filter((file) => isKeptFile(repoDir, file));
  if (kept.length === 0) return null;
  return { version, files: kept };
}

export function filesChangedSince(repoDir, sinceSha, { env } = {}) {
  if (typeof sinceSha !== 'string' || sinceSha.length === 0) return [];
  const options = { cwd: repoDir, encoding: 'utf8' };
  if (env !== undefined) options.env = env;
  const result = spawnSync(
    'git',
    ['diff', '--name-only', '--diff-filter=d', sinceSha, 'HEAD'],
    options,
  );
  if (result?.status !== 0) return [];
  return (result.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function outputText(result) {
  const stdout = result?.stdout ? result.stdout : '';
  const stderr = result?.stderr ? result.stderr : '';
  return `${stdout}\n${stderr}`;
}

function versionOf(result) {
  const match = outputText(result).match(/\d+(?:\.\d+)+/);
  return match ? match[0] : null;
}

function lastNonEmptyLine(result) {
  const lines = outputText(result).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return '';
}

function startFailure(result, what) {
  if (!result?.error) return null;
  if (result.error.code === 'ETIMEDOUT') {
    return { ok: false, skipped: true, why: `${what} timed out` };
  }
  return { ok: false, skipped: true, why: 'no biome in the runner image' };
}

function spawnBiome(spawnFn, args, repoDir, env, timeoutMs) {
  return spawnFn('biome', args, {
    cwd: repoDir,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function runBiome(
  repoDir,
  plan,
  { spawnFn = spawnSync, env = process.env, log = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const childEnv = verifyCommandEnv(env);
  log('format: biome --version');
  const versionRun = spawnBiome(spawnFn, ['--version'], repoDir, childEnv, timeoutMs);
  const failed = startFailure(versionRun, 'biome --version');
  if (failed) return failed;
  const got = versionOf(versionRun);
  if (got !== plan.version) {
    return {
      ok: false,
      skipped: true,
      why: `biome version is ${got || 'unknown'}, expected ${plan.version}`,
    };
  }
  const args = [
    'check',
    '--write',
    '--files-ignore-unknown=true',
    '--no-errors-on-unmatched',
    ...plan.files,
  ];
  log('format: biome check --write');
  const check = spawnBiome(spawnFn, args, repoDir, childEnv, timeoutMs);
  const checkFailed = startFailure(check, 'biome check');
  if (checkFailed) return checkFailed;
  if (check?.status !== 0) {
    const status = check ? check.status : 'unknown';
    return { ok: false, why: lastNonEmptyLine(check) || `biome check exited ${status}` };
  }
  return { ok: true };
}
