// Pure helpers for the Axle coding runner. No network, no process state, no
// secrets held beyond the arguments passed in. Everything here is unit-tested
// in test/lib.test.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Token-shaped substrings that must never reach a log line, an error message
// or the Control API result payload. Case-insensitive so `bearer`/`Basic`
// variants are caught too; over-redaction is the safe direction.
export const TOKEN_RE =
  /ghs_[A-Za-z0-9]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|axr_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}|Bearer [A-Za-z0-9._-]+|basic [A-Za-z0-9+/=]+/gi;

export function redact(text) {
  return String(text ?? '').replace(TOKEN_RE, '[REDACTED]');
}

// Value for git's http.<url>.extraheader: GitHub installation tokens are sent
// as HTTP basic auth with the fixed user `x-access-token`.
export function authHeader(token) {
  if (typeof token !== 'string' || token.length === 0)
    throw new Error('authHeader: token must be a non-empty string');
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`;
}

const GITHUB_EXTRAHEADER_KEY = 'http.https://github.com/.extraheader';

function nextGitConfigIndex(env) {
  const raw = env?.GIT_CONFIG_COUNT;
  if (raw != null && /^\d+$/.test(String(raw).trim())) return Number(String(raw).trim());
  let max = -1;
  for (const key of Object.keys(env || {})) {
    const match = /^GIT_CONFIG_(?:KEY|VALUE)_(\d+)$/.exec(key);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

// Copy `env` and, when a token is present, pass the GitHub extraheader through
// GIT_CONFIG_* on that child only. Existing GIT_CONFIG_* entries keep their
// indexes; the header is appended at the next slot.
export function withGitHubAuthConfig(env, token) {
  const next = { ...(env || {}) };
  if (typeof token !== 'string' || token.length === 0) return next;
  const index = nextGitConfigIndex(next);
  next[`GIT_CONFIG_KEY_${index}`] = GITHUB_EXTRAHEADER_KEY;
  next[`GIT_CONFIG_VALUE_${index}`] = authHeader(token);
  next.GIT_CONFIG_COUNT = String(index + 1);
  return next;
}

// GitHub installation tokens last about an hour. Refresh inside the slack window.
export function githubTokenNeedsRefresh(expiresAt, nowMs, slackMs = 600_000) {
  const expiryMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiryMs)) return true;
  return expiryMs <= nowMs + slackMs;
}

// Last `max` bytes of a log, cut at a line boundary when possible.
export function tailText(text, max = 4096) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let cut = s.slice(-max);
  const nl = cut.indexOf('\n');
  if (nl >= 0 && nl < cut.length - 1) cut = cut.slice(nl + 1);
  return cut;
}

// Resolve `p` (relative to the repository root) and assert it cannot escape
// the checkout: no absolute paths, no `..` segments, no NUL bytes, no writes
// into `.git/`, and no symlink in any existing ancestor (or the target
// itself) that resolves outside the real repository directory.
// Returns the absolute path to operate on.
export function safePath(repoDir, p) {
  if (typeof p !== 'string' || p.length === 0) throw new Error('path must be a non-empty string');
  if (p.includes('\0')) throw new Error(`path contains NUL: ${JSON.stringify(p)}`);
  if (path.isAbsolute(p) || p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) {
    throw new Error(`absolute paths are not allowed: ${p}`);
  }
  const segments = p.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.length === 0) throw new Error(`empty path: ${JSON.stringify(p)}`);
  if (segments.includes('..')) throw new Error(`path escapes the repository: ${p}`);
  if (segments[0] === '.git') throw new Error(`writes into .git/ are not allowed: ${p}`);

  const realRepo = fs.realpathSync(repoDir);
  const target = path.resolve(realRepo, ...segments);
  if (!isUnder(realRepo, target)) throw new Error(`path escapes the repository: ${p}`);

  // Walk down from the repo root; realpath every ancestor that exists so a
  // symlink pointing outside the checkout is caught before we create or write
  // anything beneath it.
  let cur = realRepo;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e.code === 'ENOENT') break; // rest of the path does not exist yet; will be created under `cur`'s parent
      throw e;
    }
    if (st.isSymbolicLink()) {
      const real = fs.realpathSync(cur);
      if (!isUnder(realRepo, real)) throw new Error(`symlink escapes the repository: ${p}`);
    }
  }
  return target;
}

function isUnder(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------- destructive-write guard
// A runner job overwrote charts/axle-spoke/values.yaml (41 KB) and
// tools/migrate/convert-overlay.py (30 KB) with the single word PLACEHOLDER and
// the PR merged. A whole-file write that replaces an existing file with
// placeholder content, or shrinks a file over `minBytes` by more than
// `maxShrinkRatio`, is refused unless the request says `allowShrink`.
export const SHRINK_DEFAULTS = Object.freeze({ maxShrinkRatio: 0.8, minBytes: 2048 });

// A lone placeholder word, optionally inside a comment marker or quotes, or a
// one-line `TODO: ...` style note. Empty or whitespace-only content counts too.
const PLACEHOLDER_RE =
  /^(?:placeholder|todo|tbd|fixme|xxx|stub|wip|\.{3}|\u2026|<placeholder>|\[placeholder\]|\{\{\s*placeholder\s*\}\}|(?:placeholder|todo|tbd|fixme)\b[^\n]{0,80})$/i;

export function isPlaceholder(content) {
  const core = String(content ?? '')
    .trim()
    .replace(/^(?:#+|\/\/+|\/\*+|<!--|;+|--)\s*/, '')
    .replace(/\s*(?:\*+\/|-->)$/, '')
    .replace(/^["'`]+|["'`.:!]+$/g, '')
    .trim();
  return core === '' || PLACEHOLDER_RE.test(core);
}

// Shrink policy from the Job env (RUNNER_MAX_SHRINK_RATIO, RUNNER_SHRINK_MIN_BYTES);
// unset or malformed values fall back to SHRINK_DEFAULTS.
export function shrinkPolicy(env = {}) {
  const ratio = Number(env.RUNNER_MAX_SHRINK_RATIO);
  const min = Number(env.RUNNER_SHRINK_MIN_BYTES);
  return {
    maxShrinkRatio:
      env.RUNNER_MAX_SHRINK_RATIO && ratio > 0 && ratio <= 1
        ? ratio
        : SHRINK_DEFAULTS.maxShrinkRatio,
    minBytes:
      env.RUNNER_SHRINK_MIN_BYTES && Number.isInteger(min) && min >= 0
        ? min
        : SHRINK_DEFAULTS.minBytes,
  };
}

// Why replacing `before` with `after` (strings or Buffers) looks destructive,
// or null when it does not. A file that is already empty or a placeholder has
// nothing to lose.
export function destructiveReplacement(before, after, policy = SHRINK_DEFAULTS) {
  const b = Buffer.byteLength(before);
  const a = Buffer.byteLength(after);
  if (b === 0 || (b <= 4096 && isPlaceholder(before))) return null;
  if (a <= 4096 && isPlaceholder(after))
    return `would replace ${b} bytes with placeholder content (${a} bytes)`;
  if (b > policy.minBytes && a < b * (1 - policy.maxShrinkRatio)) {
    const pct = Math.round((1 - a / b) * 100);
    return `would shrink it from ${b} to ${a} bytes (-${pct}%; the limit is -${Math.round(policy.maxShrinkRatio * 100)}% for files over ${policy.minBytes} bytes)`;
  }
  return null;
}

// ---------------------------------------------------------------- fetch op (plan WR15, PRD S4)
// The Control API downloaded and checked the file at brief time and uploaded it as a git blob; the claim op is
// `{op: 'fetch', path: 'site/media/…', blob, size, contentType, sha256, host}`. runner.mjs reads each blob from
// GitHub (fetchBlobs) and applyOps writes the bytes after checking they hash to `blob`, so the commit's tree
// references exactly the uploaded blob.
export const MEDIA_PREFIX = 'site/media/';
export const MAX_FETCH_BYTES = 10 * 1024 * 1024;
export const BLOB_RE = /^[0-9a-f]{40}$/;

/** Git's blob id of `bytes` (sha1 over `blob <len>\0` + bytes). */
export function gitBlobSha(bytes) {
  const buf = Buffer.from(bytes);
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

// Apply the claim's edit ops in order. Returns the list of repo-relative paths touched.
// A `write` over an existing file is checked with destructiveReplacement unless the op sets `allowShrink: true`.
// `blobs` maps a fetch op's blob sha to its bytes (runner.mjs fetchBlobs).
// `delete` (one file under site/) only when `allowDelete`: runner.mjs sets it for a direct preview push
// (pullRequest false on site-preview/<slug>), the one brief the Control API lets carry a delete. `git add -A` stages it.
export function applyOps(
  repoDir,
  ops,
  { shrink = SHRINK_DEFAULTS, blobs = new Map(), allowDelete = false } = {},
) {
  if (!Array.isArray(ops) || ops.length === 0)
    throw new Error('task.ops must be a non-empty array');
  const touched = [];
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object') throw new Error(`op[${i}] must be an object`);
    const file = safePath(repoDir, op.path);
    switch (op.op) {
      case 'append-line': {
        if (typeof op.line !== 'string')
          throw new Error(`op[${i}] append-line: line must be a string`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        let existing = '';
        if (fs.existsSync(file)) existing = fs.readFileSync(file, 'utf8');
        const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
        fs.appendFileSync(file, `${prefix}${op.line}\n`, 'utf8');
        break;
      }
      case 'write': {
        if (typeof op.content !== 'string')
          throw new Error(`op[${i}] write: content must be a string`);
        if (op.allowShrink !== true && fs.existsSync(file) && fs.statSync(file).isFile()) {
          const why = destructiveReplacement(fs.readFileSync(file), op.content, shrink);
          if (why)
            throw new Error(
              `op[${i}] write: refusing to overwrite ${op.path}: it ${why}; send the full file, a replace op, or allowShrink: true on the op if the shrink is intended`,
            );
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, op.content, 'utf8');
        break;
      }
      case 'replace': {
        if (typeof op.find !== 'string' || op.find.length === 0)
          throw new Error(`op[${i}] replace: find must be a non-empty string`);
        if (typeof op.replace !== 'string')
          throw new Error(`op[${i}] replace: replace must be a string`);
        if (!fs.existsSync(file)) throw new Error(`op[${i}] replace: ${op.path} does not exist`);
        const src = fs.readFileSync(file, 'utf8');
        const at = src.indexOf(op.find);
        if (at < 0) throw new Error(`op[${i}] replace: find string not present in ${op.path}`);
        // Literal replacement: never String.prototype.replace with a string
        // argument (it interprets `$&`, `$1`, ...).
        const out =
          op.all === true
            ? src.split(op.find).join(op.replace)
            : src.slice(0, at) + op.replace + src.slice(at + op.find.length);
        fs.writeFileSync(file, out, 'utf8');
        break;
      }
      case 'fetch': {
        if (
          typeof op.path !== 'string' ||
          !op.path.startsWith(MEDIA_PREFIX) ||
          op.path.split('/').includes('..')
        )
          throw new Error(`op[${i}] fetch: path must be under ${MEDIA_PREFIX}: ${op.path}`);
        if (typeof op.blob !== 'string' || !BLOB_RE.test(op.blob))
          throw new Error(`op[${i}] fetch: blob must be a 40-hex git blob sha`);
        const bytes = blobs.get(op.blob);
        if (!Buffer.isBuffer(bytes))
          throw new Error(`op[${i}] fetch: blob ${op.blob} was not materialised`);
        if (gitBlobSha(bytes) !== op.blob)
          throw new Error(`op[${i}] fetch: blob sha mismatch for ${op.path}`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        break;
      }
      case 'delete': {
        if (!allowDelete) throw new Error(`op[${i}] delete: only on a site preview push`);
        if (
          typeof op.path !== 'string' ||
          !/^site\/.+/.test(op.path) ||
          op.path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
        ) {
          throw new Error(`op[${i}] delete: path must be a file under site/: ${op.path}`);
        }
        if (!fs.existsSync(file))
          throw new Error(`op[${i}] delete: ${op.path} does not exist on the branch`);
        if (!fs.lstatSync(file).isFile())
          throw new Error(`op[${i}] delete: ${op.path} is not a file`);
        fs.rmSync(file);
        break;
      }
      default:
        throw new Error(`op[${i}]: unknown op ${JSON.stringify(op.op)}`);
    }
    touched.push(op.path);
  });
  return touched;
}

/** site-preview/<tenant>, the spoke's dev branch. Same shape as a Control API tenant slug. */
export const PREVIEW_BRANCH_RE = /^site-preview\/[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/**
 * A claim with pullRequest false may push only site-preview/<tenant>.
 * main, tags (refs/...), and every other branch are refused before any push.
 * The default (pullRequest omitted or true) is unchanged: the runner opens a pull request.
 */
export function assertDirectPreviewPush(branch, pullRequest) {
  if (pullRequest !== false) return;
  const ref = String(branch || '');
  if (ref === 'main' || ref.startsWith('refs/') || !PREVIEW_BRANCH_RE.test(ref)) {
    throw new Error('pullRequest false is only allowed when branch is site-preview/<tenant>');
  }
}

/**
 * How to prepare the claim branch before applying ops.
 * A direct preview push (`pullRequest: false`) is a shared branch. Check out the
 * existing tip and merge base into it. Never rebuild it from base and never
 * force-push it: that would publish a stale tree over the current dev site.
 * Any other branch keeps the card-branch rules: rebuild this job's own retry
 * from base, otherwise commit on top of someone else's tip.
 * `existingHead` is a card that named SCOPE `branch` or `pr`. The remote branch
 * must already exist. Check out its tip and never force-push, including when
 * this job is retrying its own commit.
 */
export function previewCheckoutPlan({ pullRequest, remoteExists, ownRetry, existingHead = false }) {
  if (existingHead) {
    if (!remoteExists) return { action: 'missing', forceLease: false, mergeBase: false };
    return { action: 'checkout-tip', forceLease: false, mergeBase: false };
  }
  if (!remoteExists) return { action: 'create-from-base', forceLease: false, mergeBase: false };
  if (pullRequest === false) return { action: 'checkout-tip', forceLease: false, mergeBase: true };
  if (ownRetry) return { action: 'rebuild-from-base', forceLease: true, mergeBase: false };
  return { action: 'checkout-tip', forceLease: false, mergeBase: false };
}

/**
 * Checkpoint already on a card branch this dispatch continues. `llmFinish`
 * counts it, so a clean exit with no new changes still runs VERIFY and opens
 * the pull request. A preview push (`pullRequest: false`) starts with none,
 * so a website edit that changes nothing still fails. A dispatch that is
 * not continuing starts with none.
 */
export function resumedCheckpoint({ continuing, remoteSha, pullRequest }) {
  if (pullRequest === false) return null;
  if (continuing === true && typeof remoteSha === 'string' && remoteSha.length > 0) {
    return { sha: remoteSha, pr: null, touched: [] };
  }
  return null;
}

/**
 * Merge `baseRef` (origin/main) into the checked-out site-preview branch.
 * A shallow clone of depth 50 does not contain a weeks-old merge base, so
 * unshallow first. A conflict aborts the merge and throws: the caller must
 * not push. `git` is the runner's git helper (`(args, { allowFail })`).
 */
export function mergeBaseIntoCheckedOutPreview(git, { baseRef }) {
  const ref = String(baseRef || '');
  if (!ref || ref === 'HEAD') throw new Error('preview merge needs the base ref');
  const shallow = git(['rev-parse', '--is-shallow-repository'], { allowFail: true });
  if ((shallow.stdout || '').trim() === 'true') {
    const unshallow = git(['fetch', '--unshallow', '--no-tags', 'origin'], { allowFail: true });
    if (unshallow.status !== 0) {
      const deepen = git(['fetch', '--deepen=1000', '--no-tags', 'origin'], { allowFail: true });
      if (deepen.status !== 0) {
        const err = (unshallow.stderr || deepen.stderr || '')
          .trim()
          .split('\n')
          .slice(-3)
          .join(' ');
        throw new Error(
          `could not deepen history to merge ${ref} into the site-preview branch: ${err}`,
        );
      }
    }
  }
  const merge = git(['merge', '--no-edit', ref], { allowFail: true });
  if (merge.status !== 0) {
    git(['merge', '--abort'], { allowFail: true });
    const err = (merge.stderr || '').trim().split('\n').slice(-5).join(' ');
    throw new Error(
      `refusing to publish a stale site-preview branch; merge of ${ref} failed: ${err}`,
    );
  }
}

function gitCommandError(args, result) {
  const err = (result?.stderr || '').trim().split('\n').slice(-20).join('\n');
  const status = result?.status == null ? 'unknown' : result.status;
  return new Error(`git ${args[0]} failed (exit ${status}): ${err}`);
}

function pushRejectedBecauseRemoteMoved(result) {
  const text = `${result?.stderr || ''}\n${result?.stdout || ''}`;
  return /\(non-fast-forward\)/.test(text) || /\(fetch first\)/.test(text);
}

function commitsThatMovedBranch(git, local, fetched) {
  if (!local || !fetched || local === fetched) return [];
  const listed = git(['log', '--format=%H%x09%an%x09%ae', `${local}..${fetched}`], {
    allowFail: true,
  });
  if (listed.status !== 0) return [];
  const moved = [];
  for (const line of String(listed.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const [sha, name, email] = line.split('\t');
    if (!/^[0-9a-f]{7,64}$/i.test(sha || '')) continue;
    const author = email ? `${name} <${email}>` : name || 'unknown author';
    moved.push({ sha, author });
  }
  return moved;
}

function formatMovedCommits(moved) {
  if (!moved.length) return 'unknown commit';
  return moved.map((c) => `${c.sha} (${c.author})`).join(', ');
}

/**
 * Push `branch` to origin. When the remote rejects the push because the branch
 * moved (non-fast-forward or fetch first), fetch that branch, rebase the
 * unpushed commits onto the fetched tip, and push once more. The second push
 * is never a force push. A rebase conflict aborts the rebase and throws an
 * error that names the commits that moved the branch and their authors.
 * `git` is the runner's git helper (`(args, { auth, allowFail })`).
 */
export function pushBranchRecoveringRemoteMove(git, { branch, auth, forceLease } = {}) {
  if (typeof branch !== 'string' || branch.length === 0) throw new Error('push needs a branch');
  const pushArgs = ['push', '-u', 'origin', branch];
  if (forceLease) pushArgs.push(`--force-with-lease=refs/heads/${branch}:${forceLease}`);
  const first = git(pushArgs, { auth, allowFail: true });
  if (first.status === 0) return { rebased: false };
  if (!pushRejectedBecauseRemoteMoved(first)) throw gitCommandError(pushArgs, first);

  git(['fetch', '--no-tags', 'origin', branch], { auth });
  const local = git(['rev-parse', 'HEAD']).stdout.trim();
  const fetched = git(['rev-parse', 'FETCH_HEAD']).stdout.trim();
  const moved = commitsThatMovedBranch(git, local, fetched);
  const rebase = git(['rebase', 'FETCH_HEAD'], { allowFail: true });
  if (rebase.status !== 0) {
    git(['rebase', '--abort'], { allowFail: true });
    const text = `${rebase.stderr || ''}\n${rebase.stdout || ''}`;
    const conflicted = /CONFLICT|could not apply|fix conflicts/i.test(text);
    const why = conflicted ? 'rebase conflict' : 'rebase failed';
    const named = formatMovedCommits(moved);
    let detail = `push rejected because the remote branch moved; ${why}; branch moved by ${named}`;
    if (!conflicted) {
      const tail = (rebase.stderr || '').trim().split('\n').slice(-4).join(' ');
      if (tail) detail = `${detail}: ${tail}`;
    }
    const err = new Error(detail);
    err.code = 'remote-moved-rebase';
    throw err;
  }
  git(['push', '-u', 'origin', branch], { auth });
  return { rebased: true, sha: git(['rev-parse', 'HEAD']).stdout.trim() };
}

/**
 * Progress note when a checkpoint push was rejected and the rebase did not
 * finish. Any other checkpoint error returns null, and the caller keeps the
 * existing skip log.
 */
export function checkpointPushFailureNote(err) {
  if (err?.code !== 'remote-moved-rebase') return null;
  return `checkpoint push rejected and could not be rebased: ${err.message}`;
}

const COMMIT_TRAILER_UNSAFE = /[\r\n]/;

/**
 * Commit message for a runner push. The `Signed-off-by` trailer uses the same
 * name and email the runner writes to `user.name` and `user.email`.
 */
export function runnerCommitMessage(message, { jobId, author } = {}) {
  const name = typeof author?.name === 'string' ? author.name : '';
  const email = typeof author?.email === 'string' ? author.email : '';
  if (
    !jobId ||
    !name ||
    !email ||
    COMMIT_TRAILER_UNSAFE.test(name) ||
    COMMIT_TRAILER_UNSAFE.test(email) ||
    name.includes('<') ||
    name.includes('>') ||
    email.includes('<') ||
    email.includes('>') ||
    /\s/.test(email)
  ) {
    throw new Error('runner commit author must be a single-line name and email');
  }
  const body = String(message ?? '').replace(/\s+$/, '');
  return `${body}\n\nRunner: ${jobId}\nSigned-off-by: ${name} <${email}>\n`;
}

/**
 * Failure payload for the control API. `pr` is the pull request a checkpoint
 * already opened, so a later failure still names it.
 */
export function failedRunResult({
  error,
  pr,
  spendUsd,
  ceilingStopped,
  egressDenied,
  mirrorBypassDenied,
  usage,
} = {}) {
  return {
    status: 'failed',
    error,
    ...(pr ? { pr } : {}),
    ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
    ...(ceilingStopped ? { ceiling_stopped: true } : {}),
    ...(egressDenied ? { egress_denied: egressDenied } : {}),
    ...(mirrorBypassDenied ? { mirror_bypass_denied: mirrorBypassDenied } : {}),
    ...(usage ? { usage } : {}),
  };
}
