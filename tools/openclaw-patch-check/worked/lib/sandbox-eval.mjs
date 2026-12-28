// Sandboxed runner for executing JavaScript snippets extracted from untrusted
// OpenClaw packages.
//
// Isolation boundary (all required, fail-closed — no unsandboxed fallback):
//   - Linux `unshare --user --net --pid --fork --kill-child`: isolated user,
//     network (no external routes and loopback down; both external and host
//     127.0.0.1 connections fail with ENETUNREACH), and PID namespace
//     (pid === 1, ppid === 0, so signaling host processes fails with ESRCH;
//     --kill-child terminates the child if `unshare` exits or is killed on
//     timeout).
//   - Node `--permission` with NO --allow-fs-read, --allow-fs-write,
//     --allow-child-process, --allow-worker, --allow-addons,
//     --allow-inspector, or --allow-wasi flags: denies filesystem access, child
//     processes, worker threads, and native addons.
//   - `env: {}`: no host environment variables or credentials.
//   - `cwd: '/'`: does not expose the workspace path.
//   - `timeout` + SIGKILL: bounds runaway loops.
//
// Remaining limits:
//   - No mount namespace, chroot, seccomp filter, or cgroup CPU/memory limits;
//     `unshare --user` without a UID mapping preserves the caller's kernel UID.
//   - Filesystem, child-process, worker, and addon isolation rests on Node
//     `--permission` (defense-in-depth per Node's docs, not OS-level
//     filesystem isolation).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const WORKER_SOURCE = `
const writeOut = process.stdout.write.bind(process.stdout);
const stringify = JSON.stringify;
const parseJson = JSON.parse;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
const payload = parseJson(raw);
const { token, harness, untrusted, invoke, inputs } = payload;

let envelope;
try {
  const fn = new AsyncFunction('inputs', \`\${harness}\\n\${untrusted}\\n\${invoke}\`);
  const value = await fn(inputs);
  envelope = { ok: true, isUndefined: value === undefined, value: value === undefined ? null : value };
} catch (err) {
  envelope = {
    ok: false,
    error: {
      name: err && typeof err.name === 'string' ? err.name : 'Error',
      message: err && typeof err.message === 'string' ? err.message : String(err),
    },
  };
}
writeOut(\`\\n\${token}:\${stringify(envelope)}\\n\`);
`;

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function searchPath(name, extraDirs = []) {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve `unshare` to an absolute executable path in the parent process
 * (before clearing the child environment). Fails closed if unavailable.
 */
export function resolveUnshareBin(override) {
  const explicit = override !== undefined ? override : process.env.SANDBOX_UNSHARE;
  if (explicit !== undefined) {
    if (!explicit) {
      throw new Error(
        'sandbox unavailable: SANDBOX_UNSHARE is empty; refusing to run untrusted code unsandboxed',
      );
    }
    if (explicit.includes(path.sep)) {
      if (isExecutableFile(explicit)) return explicit;
      throw new Error(
        `sandbox unavailable: unshare binary not executable at ${explicit}; refusing to run untrusted code unsandboxed`,
      );
    }
    const found = searchPath(explicit);
    if (found) return found;
    throw new Error(
      `sandbox unavailable: ${explicit} not found in PATH; refusing to run untrusted code unsandboxed`,
    );
  }
  const found = searchPath('unshare', ['/usr/bin', '/bin']);
  if (!found) {
    throw new Error(
      'sandbox unavailable: unshare not found; refusing to run untrusted code unsandboxed',
    );
  }
  return found;
}

/**
 * Run untrusted JavaScript code inside an isolated user/net/pid namespace
 * (`--fork --kill-child`) and zero-privilege Node permission sandbox. Returns
 * the JSON-serializable result (preserving `undefined` vs `null`). Throws on
 * sandbox failure, timeout, or error thrown inside the snippet. See file header
 * for remaining limits.
 */
export function runInSandbox({
  harness = '',
  untrusted,
  invoke,
  inputs = null,
  timeoutMs = 5000,
  unshareBin,
}) {
  if (typeof untrusted !== 'string') {
    throw new TypeError('runInSandbox requires untrusted to be a string');
  }
  if (typeof invoke !== 'string') {
    throw new TypeError('runInSandbox requires invoke to be a string');
  }
  const unsharePath = resolveUnshareBin(unshareBin);
  const token = randomBytes(16).toString('hex');
  const payload = JSON.stringify({ token, harness, untrusted, invoke, inputs });

  const res = spawnSync(
    unsharePath,
    [
      '--user',
      '--net',
      '--pid',
      '--fork',
      '--kill-child',
      process.execPath,
      '--permission',
      '--input-type=module',
      '-e',
      WORKER_SOURCE,
    ],
    {
      input: payload,
      encoding: 'utf8',
      env: {},
      cwd: '/',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    },
  );

  if (res.error) {
    throw new Error(
      `sandbox execution failed (${res.error.code ?? 'error'}): ${res.error.message}`,
    );
  }
  if (res.signal) {
    const detail = (res.stderr ?? '').trim();
    throw new Error(
      `sandbox execution killed by signal ${res.signal}${detail ? `: ${detail}` : ''}`,
    );
  }
  if (res.status !== 0) {
    const detail = (res.stderr ?? '').trim();
    throw new Error(
      `sandbox execution exited with status ${res.status}${detail ? `: ${detail}` : ''}`,
    );
  }

  const prefix = `${token}:`;
  const lines = (res.stdout ?? '').split('\n');
  let rawEnvelope = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith(prefix)) {
      rawEnvelope = lines[i].slice(prefix.length);
      break;
    }
  }
  if (rawEnvelope === null) {
    throw new Error('sandbox execution produced no result envelope');
  }

  let envelope;
  try {
    envelope = JSON.parse(rawEnvelope);
  } catch (err) {
    throw new Error(`sandbox execution returned invalid JSON envelope: ${err.message}`);
  }
  if (!envelope || typeof envelope !== 'object' || typeof envelope.ok !== 'boolean') {
    throw new Error('sandbox execution returned malformed result envelope');
  }
  if (!envelope.ok) {
    const name = envelope.error?.name ?? 'Error';
    const message = envelope.error?.message ?? 'unknown error';
    throw new Error(`sandboxed code threw ${name}: ${message}`);
  }
  return envelope.isUndefined ? undefined : envelope.value;
}
