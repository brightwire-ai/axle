#!/usr/bin/env node
// Axle coding runner (PRD 9.3). One Kubernetes Job = one claim.
// By default that claim opens a pull request. A claim with pullRequest false
// pushes site-preview/<tenant> and does not open one (dev site only).
//
//   claim -> clone base -> branch (a direct preview merges base into the existing tip) -> apply ops -> commit -> push -> open PR or preview push -> report
//
// Node 24 ESM, no npm dependencies. Secrets (bootstrap token, GitHub token)
// only ever travel in HTTP headers or a git `-c http.<url>.extraheader`
// argument; every log line and error message is redacted before it is
// printed or posted. See README.md for the full contract.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startCoderGitProxy } from './coder-git.mjs';
import {
  cardStateFromClaim,
  coderLoopEnabled,
  composeReviewBrief,
  finishAfterCoderLoop,
  remainingPassTimeoutMs,
  reviewBlocksPullRequest,
  reviewResultField,
  runCoderLoop,
  runTypedReviewLoop,
} from './coder-loop-run.mjs';
import { coderTimeoutMs } from './coder-timeout.mjs';
import {
  codingNudgeLog,
  codingPaceMayStop,
  codingPaceStopReason,
  isCodingAlias,
  startCodingTurnProxy,
} from './coding-turn.mjs';
import { egressDecision } from './egress-allowlist.mjs';
import { biomePlan, filesChangedSince, runBiome } from './format-changed.mjs';
import { heartbeatIntervalMs, postHeartbeat, startHeartbeat } from './heartbeat.mjs';
import {
  applyOps,
  assertDirectPreviewPush,
  authHeader,
  BLOB_RE,
  checkpointPushFailureNote,
  failedRunResult,
  gitBlobSha,
  githubTokenNeedsRefresh,
  MAX_FETCH_BYTES,
  mergeBaseIntoCheckedOutPreview,
  previewCheckoutPlan,
  pushBranchRecoveringRemoteMove,
  redact,
  resumedCheckpoint,
  runnerCommitMessage,
  shrinkPolicy,
  tailText,
} from './lib.mjs';
import { prepareCoderRoute } from './litellm-guard.mjs';
import {
  assertCoderBinary,
  changedFiles,
  checkpointIntervalMs,
  checkShrunkFiles,
  coderRunReport,
  composeReport,
  defaultCoderCommand,
  enforceSettleHarnessGuard,
  llmFinish,
  omitRunReport,
  resolveCoderEngine,
  restoreWorktree,
  revertPaths,
  runCheckpointWithCommit,
  runCoderWatched,
  snapshotWorktree,
  splitChangedPaths,
  stageWorktreeArgs,
  takeRunReport,
  withCoderTail,
} from './llm.mjs';
import {
  assertPackageMirrors,
  mirrorBypassDecision,
  packageMirrorPolicyFromEnv,
} from './package-mirrors.mjs';
import { installDeps, installDirs } from './prepare-deps.mjs';
import { openRunnerPullRequest } from './pull-request.mjs';
import { parseVerifyCommand, runVerifyCommands } from './verify-commands.mjs';
import { buildVerifyEvidence } from './verify-evidence.mjs';

const LOG_TAIL_BYTES = 4096;
const ERROR_MAX_BYTES = 2048;
// The last coder stdout tail of this run (llm tasks), appended to a failure's error so it explains itself (P1a).
let coderTailForError = '';
let egressDeniedCount = 0;
let mirrorBypassDeniedCount = 0;
const HTTP_TIMEOUT_MS = 30_000;
const NO_WORK_FRACTION = 0.6;
const GIT_TIMEOUT_MS = 10 * 60_000;
const WORK_DIR = process.env.RUNNER_WORK_DIR || '/work';
const REPO_DIR = path.join(WORK_DIR, 'repo');
// llm task kind (plan C62): the coder CLI command line (chart-owned Job env; argv, no shell; {brief-file} is the
// prompt file). RUNNER_CODER_ENGINE selects claude or openclaw. Unset, the command's first token selects it,
// and an unset command defaults to openclaw (the CLI shipped in the default public runner image).
const CODER_ENGINE = resolveCoderEngine({
  engine: process.env.RUNNER_CODER_ENGINE,
  command: process.env.RUNNER_CODER_COMMAND,
});
const CODER_COMMAND = process.env.RUNNER_CODER_COMMAND || defaultCoderCommand(CODER_ENGINE);
// Destructive-write guard: RUNNER_MAX_SHRINK_RATIO (default 0.8) and RUNNER_SHRINK_MIN_BYTES (default 2048).
const SHRINK_POLICY = shrinkPolicy(process.env);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// Conservative git ref-name subset: no leading '-', no '..', no control/space chars, no '@{', no trailing '.lock' or '/'.
const REF_RE = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\.lock$)(?!.*\/$)[A-Za-z0-9._/-]+$/;

// ---------------------------------------------------------------- logging
const logLines = [];
function log(msg) {
  const line = redact(msg);
  logLines.push(line);
  process.stdout.write(`[runner] ${line}\n`);
}
function logTail() {
  return tailText(logLines.join('\n'), LOG_TAIL_BYTES);
}

// ---------------------------------------------------------------- environment
function requireEnv(name) {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    process.stderr.write(`[runner] ${name} is required\n`);
    process.exit(2);
  }
  return v.trim();
}

const JOB_ID = requireEnv('RUNNER_JOB_ID');
const CONTROL_API_URL = requireEnv('AXLE_CONTROL_API_URL').replace(/\/+$/, '');
const BOOTSTRAP_TOKEN = requireEnv('RUNNER_BOOTSTRAP_TOKEN');
const REPO_HINT = process.env.RUNNER_REPO || '';
if (!/^[0-9a-fA-F-]{8,64}$/.test(JOB_ID)) {
  process.stderr.write('[runner] RUNNER_JOB_ID must be a uuid-like identifier\n');
  process.exit(2);
}

// Child processes never see the bootstrap token; git never prompts.
const GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^RUNNER_BOOTSTRAP_TOKEN$/.test(k)),
);
Object.assign(GIT_ENV, {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false',
  HOME: process.env.HOME || '/tmp',
  LC_ALL: 'C',
});

function egressPolicy() {
  if (process.env.RUNNER_EGRESS_ALLOWLIST !== 'true') return { enabled: false, allow: [] };
  const allow = String(process.env.RUNNER_EGRESS_ALLOW_HOSTS || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return { enabled: true, allow };
}

function packageMirrorPolicy() {
  return packageMirrorPolicyFromEnv(process.env);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function clusterHost(host) {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.svc') ||
    host.endsWith('.svc.cluster.local') ||
    host.endsWith('.cluster.local')
  );
}

/** F4. Flag off returns. Flag on throws before a socket to an unlisted host.
 * Cluster names stay direct. F5. When package mirrors are required, a
 * package-registry host that is not a configured mirror throws before the
 * egress check. Flag off, that check does not refuse. */
function refuseUnlisted(url) {
  const host = hostOf(url);
  if (!host || clusterHost(host)) return;
  const bypass = mirrorBypassDecision(host, packageMirrorPolicy());
  if (bypass.deny) {
    mirrorBypassDeniedCount += 1;
    const err = new Error(`package mirror bypass denied: ${host} is not a configured mirror`);
    err.code = 'mirror-bypass';
    err.mirrorBypassDenied = mirrorBypassDeniedCount;
    throw err;
  }
  const decision = egressDecision(host, egressPolicy());
  if (decision.allow) return;
  egressDeniedCount += 1;
  const err = new Error(`egress denied: ${host} is not on the allowlist`);
  err.code = 'egress-denied';
  err.egressDenied = egressDeniedCount;
  throw err;
}

// ---------------------------------------------------------------- http helpers
async function httpJson(method, url, { bearer, body, headers = {}, okStatuses } = {}) {
  refuseUnlisted(url);
  const res = await fetch(url, {
    method,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'axle-runner',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    redirect: 'error',
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  const ok = okStatuses ? okStatuses.includes(res.status) : res.ok;
  return { status: res.status, ok, json, text };
}

// ---------------------------------------------------------------- git helper
// `auth` adds the GitHub token as an extraheader for github.com only. The
// logged command line never includes the -c argument; redact() is the second
// line of defence in case git echoes anything.
function git(args, { cwd = REPO_DIR, auth, input, allowFail = false } = {}) {
  for (const arg of args) {
    if (typeof arg === 'string' && /^https?:\/\//.test(arg)) refuseUnlisted(arg);
  }
  const full = auth
    ? ['-c', `http.https://github.com/.extraheader=${authHeader(auth)}`, ...args]
    : [...args];
  log(`git ${args.join(' ')}`);
  const r = spawnSync('git', full, {
    cwd,
    env: GIT_ENV,
    input,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (r.error) throw new Error(`git ${args[0]}: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    const err = (r.stderr || '').trim().split('\n').slice(-20).join('\n');
    throw new Error(`git ${args[0]} failed (exit ${r.status}): ${err}`);
  }
  return r;
}

// ---------------------------------------------------------------- claim
function assertString(v, name, re) {
  if (typeof v !== 'string' || v.length === 0)
    throw new Error(`claim.${name} missing or not a string`);
  if (re && !re.test(v)) throw new Error(`claim.${name} has an unexpected shape`);
  return v;
}

async function claim() {
  const url = `${CONTROL_API_URL}/api/runners/${encodeURIComponent(JOB_ID)}/claim`;
  log(`claiming job ${JOB_ID} at ${url}`);
  let res;
  try {
    res = await httpJson('POST', url, { bearer: BOOTSTRAP_TOKEN, body: {} });
  } catch (e) {
    log(`claim request failed: ${e.message}`);
    process.exit(3);
  }
  if (!res.ok) {
    // Never log the body: an error response could echo request material.
    log(`claim rejected: HTTP ${res.status}`);
    process.exit(3);
  }
  const c = res.json;
  if (!c || typeof c !== 'object') throw new Error('claim response is not a JSON object');
  assertString(c.id, 'id', /^[0-9a-fA-F-]{8,64}$/);
  assertString(c.repo, 'repo', REPO_RE);
  assertString(c.base, 'base', REF_RE);
  assertString(c.branch, 'branch', REF_RE);
  assertString(c.title, 'title');
  if (c.body !== undefined && typeof c.body !== 'string')
    throw new Error('claim.body must be a string');
  assertString(c.commitMessage, 'commitMessage');
  if (!c.task || !['edit', 'llm'].includes(c.task.kind))
    throw new Error(`unsupported task kind ${JSON.stringify(c.task?.kind)}`);
  if (c.task.kind === 'edit' && !Array.isArray(c.task.ops))
    throw new Error('claim.task.ops must be an array');
  if (
    c.task.allowShrink !== undefined &&
    c.task.allowShrink !== true &&
    c.task.allowShrink !== false &&
    !(Array.isArray(c.task.allowShrink) && c.task.allowShrink.every((g) => typeof g === 'string'))
  ) {
    throw new Error('claim.task.allowShrink must be a boolean or a list of globs');
  }
  if (c.task.kind === 'llm') {
    assertString(c.task.brief, 'task.brief');
    if (!c.llm || typeof c.llm !== 'object') throw new Error('claim.llm missing for an llm task');
    // A subscription job is alias `coding` and has no LiteLLM key. Every other
    // llm task still needs the per-run key and the proxy URL.
    if (!isCodingAlias(c.llm.model)) {
      assertString(c.llm.baseUrl, 'llm.baseUrl', /^https?:\/\/[A-Za-z0-9._-]+(?::\d+)?$/);
      assertString(c.llm.key, 'llm.key');
    }
    if (c.paths !== undefined && (typeof c.paths !== 'object' || c.paths === null))
      throw new Error('claim.paths must be an object');
  }
  if (!c.author || typeof c.author !== 'object') throw new Error('claim.author missing');
  assertString(c.author.name, 'author.name');
  assertString(c.author.email, 'author.email');
  if (!c.github || typeof c.github !== 'object') throw new Error('claim.github missing');
  assertString(c.github.token, 'github.token');
  if (c.controlApiUrl !== undefined && typeof c.controlApiUrl !== 'string')
    throw new Error('claim.controlApiUrl must be a string');
  if (c.draft !== undefined && typeof c.draft !== 'boolean')
    throw new Error('claim.draft must be a boolean');
  if (c.pullRequest !== undefined && typeof c.pullRequest !== 'boolean')
    throw new Error('claim.pullRequest must be a boolean');
  if (
    c.runId !== undefined &&
    (typeof c.runId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(c.runId))
  )
    throw new Error('claim.runId must be a uuid');
  if (c.base === c.branch) throw new Error('claim.branch must differ from claim.base');
  assertDirectPreviewPush(c.branch, c.pullRequest);
  if (c.id !== JOB_ID)
    log(`warning: claim.id ${c.id} differs from RUNNER_JOB_ID ${JOB_ID}; reporting under claim.id`);
  if (REPO_HINT && REPO_HINT !== c.repo)
    log(`warning: RUNNER_REPO=${REPO_HINT} differs from claim.repo=${c.repo}`);
  log(
    `claimed: repo=${c.repo} base=${c.base} branch=${c.branch} kind=${c.task.kind} ${c.task.kind === 'edit' ? `ops=${c.task.ops.length}` : `budget_usd=${c.llm?.budgetUsd ?? 'n/a'} model=${c.llm?.model ?? 'n/a'}`} draft=${c.draft === true} pullRequest=${c.pullRequest !== false} github token expires ${c.github.expiresAt ?? 'unknown'}`,
  );
  return c;
}

// ---------------------------------------------------------------- git flow
function cloneAndBranch(c) {
  const token = c.github.token;
  const remote = `https://github.com/${c.repo}.git`;

  fs.mkdirSync(WORK_DIR, { recursive: true });
  if (fs.existsSync(REPO_DIR)) {
    log('removing leftover checkout from a previous attempt in this pod');
    fs.rmSync(REPO_DIR, { recursive: true, force: true });
  }

  git(['clone', '--depth', '50', '--no-tags', '--branch', c.base, remote, REPO_DIR], {
    cwd: WORK_DIR,
    auth: token,
  });
  git(['config', 'user.name', c.author.name]);
  git(['config', 'user.email', c.author.email]);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.hooksPath', '/dev/null']);

  // Does the branch already exist on origin (re-run of this job, or another job's branch)?
  const ls = git(['ls-remote', '--heads', 'origin', c.branch], { auth: token });
  const remoteSha = (ls.stdout || '').trim().split(/\s+/)[0] || null;
  let ownRetry = false;
  if (remoteSha) {
    git(['fetch', '--depth', '50', '--no-tags', 'origin', c.branch], { auth: token });
    const msg = git(['log', '-1', '--format=%B', 'FETCH_HEAD']).stdout || '';
    ownRetry = new RegExp(`^Runner: ${JOB_ID}$`, 'm').test(msg);
  }
  const existingHead = Boolean(c.task?.existingHead && typeof c.task.existingHead === 'object');
  const plan = previewCheckoutPlan({
    pullRequest: c.pullRequest,
    remoteExists: Boolean(remoteSha),
    ownRetry,
    existingHead,
  });
  let forceLease = null;
  if (plan.action === 'missing') {
    throw new Error(`branch ${c.branch} does not exist on origin; refusing to create it`);
  } else if (plan.action === 'create-from-base') {
    git(['checkout', '-b', c.branch]);
  } else if (plan.action === 'rebuild-from-base') {
    // An edit task rebuilds deterministically from base and replaces the earlier
    // tip (guarded by --force-with-lease). An llm task keeps that tip: it is a
    // checkpoint of this same job, and rebuilding would drop the partial work.
    if (c.task?.kind === 'llm') {
      log(
        `branch ${c.branch} exists on origin from this runner (${remoteSha.slice(0, 12)}); keeping the checkpoint and committing on top`,
      );
      git(['checkout', '-B', c.branch, 'FETCH_HEAD']);
    } else {
      log(
        `branch ${c.branch} exists on origin from a previous attempt of this runner (${remoteSha.slice(0, 12)}); rebuilding from ${c.base}`,
      );
      git(['checkout', '-B', c.branch]);
      forceLease = remoteSha;
    }
  } else if (plan.mergeBase) {
    // Shared dev branch. Commit on its tip, but merge base first so a stale
    // site-preview branch cannot publish an old tree over the current dev site.
    // Conflicts fail the job. No force-push.
    log(
      `branch ${c.branch} exists on origin (${remoteSha.slice(0, 12)}); checking it out and merging ${c.base} before the preview commit`,
    );
    git(['checkout', '-B', c.branch, 'FETCH_HEAD']);
    mergeBaseIntoCheckedOutPreview((args, opts = {}) => git(args, { ...opts, auth: token }), {
      baseRef: `origin/${c.base}`,
    });
  } else if (existingHead) {
    // A card named this head. Commit on the tip. Never rebuild it and never force-push.
    log(
      `branch ${c.branch} is an existing head (${remoteSha.slice(0, 12)}); checking it out and committing on top with a normal push`,
    );
    git(['checkout', '-B', c.branch, 'FETCH_HEAD']);
  } else {
    // Someone else's card branch with this name: build on top of it, never force.
    log(
      `branch ${c.branch} exists on origin (${remoteSha.slice(0, 12)}), not created by this runner; checking it out and committing on top`,
    );
    git(['checkout', '-B', c.branch, 'FETCH_HEAD']);
  }
  // A later dispatch of the same card checks this branch out. Tell the coder to continue it.
  if (
    c.task &&
    c.task.kind === 'llm' &&
    c.task.resume !== false &&
    remoteSha &&
    plan.action !== 'create-from-base' &&
    plan.action !== 'missing'
  ) {
    c.task.continuing = true;
  }
  const startSha = git(['rev-parse', 'HEAD']).stdout.trim();
  return {
    forceLease,
    pr: null,
    checkpoint: resumedCheckpoint({
      continuing: c.task?.continuing === true,
      remoteSha,
      pullRequest: c.pullRequest,
    }),
    checkpointing: false,
    startSha,
  };
}

async function refreshGithubToken(c) {
  if (!githubTokenNeedsRefresh(c.github?.expiresAt, Date.now())) return c.github.token;
  const base = (c?.controlApiUrl || CONTROL_API_URL).replace(/\/+$/, '');
  const id = c?.id || JOB_ID;
  const url = `${base}/api/runners/${encodeURIComponent(id)}/github-token`;
  let res;
  let thrown;
  try {
    res = await httpJson('POST', url, {
      bearer: BOOTSTRAP_TOKEN,
      body: {},
    });
  } catch (err) {
    thrown = err;
  }
  if (!thrown && res.ok && typeof res.json?.token === 'string') {
    const { token } = res.json;
    c.github = { ...c.github, token, expiresAt: res.json.expiresAt || null };
    log(`github token refreshed; expires ${c.github.expiresAt}`);
    return token;
  }
  const reason = thrown ? thrown.message : `HTTP ${res.status}`;
  const expiresAt = c.github?.expiresAt;
  const expiryMs = Date.parse(expiresAt);
  if (Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
    throw new Error(`github token refresh failed: ${reason}`);
  }
  log(
    `github token refresh failed: ${reason}; ` + `using the current token (expires ${expiresAt})`,
  );
  return c.github.token;
}

async function commitAndPush(c, { forceLease }) {
  const token = await refreshGithubToken(c);
  // Next to the push: a preview claim never pushes main, a tag, or any other branch.
  assertDirectPreviewPush(c.branch, c.pullRequest);
  git(stageWorktreeArgs());
  const staged = git(['diff', '--cached', '--quiet'], { allowFail: true });
  if (staged.status === 0) throw new Error('no changes produced');
  const message = runnerCommitMessage(c.commitMessage, { jobId: JOB_ID, author: c.author });
  git(['commit', '--quiet', '--no-verify', '-F', '-'], { input: message });
  const before = git(['rev-parse', 'HEAD']).stdout.trim();
  // A remote that moved under this push is fetched and rebased. The second
  // push is never a force push. A conflict aborts and names those commits.
  const recovered = pushBranchRecoveringRemoteMove((args, opts = {}) => git(args, opts), {
    branch: c.branch,
    auth: token,
    forceLease,
  });
  const sha = recovered.rebased ? recovered.sha : before;
  log(
    recovered.rebased
      ? `pushed ${c.branch} at ${sha} after rebase onto the moved remote`
      : `pushed ${c.branch} at ${sha}`,
  );
  return sha;
}

// ---------------------------------------------------------------- fetch op blobs (plan WR15)
// Read each fetch op's blob (uploaded by the Control API at brief time) from GitHub with the claim's repo-scoped
// token. The runner never downloads the original URL: it only ever talks to GitHub and the Control API.
async function fetchBlobs(c) {
  const blobs = new Map();
  for (const op of c.task.ops.filter((o) => o?.op === 'fetch')) {
    if (typeof op.blob !== 'string' || !BLOB_RE.test(op.blob))
      throw new Error(`fetch op for ${op.path}: blob must be a 40-hex git blob sha`);
    if (blobs.has(op.blob)) continue;
    const blobUrl = `https://api.github.com/repos/${c.repo}/git/blobs/${op.blob}`;
    refuseUnlisted(blobUrl);
    const res = await fetch(blobUrl, {
      headers: {
        authorization: `Bearer ${c.github.token}`,
        accept: 'application/vnd.github.raw+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'axle-runner',
      },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS * 4),
      redirect: 'error',
    });
    if (!res.ok)
      throw new Error(`GitHub blob ${op.blob.slice(0, 12)} for ${op.path}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_FETCH_BYTES)
      throw new Error(
        `GitHub blob for ${op.path} is ${bytes.length} bytes, over the 10 MiB fetch cap`,
      );
    if (gitBlobSha(bytes) !== op.blob)
      throw new Error(`GitHub blob for ${op.path} does not hash to ${op.blob.slice(0, 12)}`);
    blobs.set(op.blob, bytes);
    log(
      `fetched blob ${op.blob.slice(0, 12)} for ${op.path} (${bytes.length} bytes, ${op.contentType || 'unknown type'}, from ${op.host || 'unknown host'})`,
    );
  }
  return blobs;
}

/**
 * In-scope files named in the pull request report. Checkpoint commits are already on the branch,
 * so this is the diff against the claim's base plus anything still uncommitted, not `git status` alone.
 * The coder's `.axle/report.md` is not part of the commit.
 */
function reportTouched(c) {
  const base = typeof c?.base === 'string' ? c.base : '';
  const files = omitRunReport(changedFiles(REPO_DIR, base ? { base } : {}));
  return splitChangedPaths(files, c.paths || {}).inside;
}

// ---------------------------------------------------------------- pull request
async function openPullRequest(c) {
  await refreshGithubToken(c);
  const token = c.github.token;
  const gh = (method, url, body) =>
    httpJson(method, url, {
      bearer: token,
      body,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
  return openRunnerPullRequest(c, gh, { log });
}

// ---------------------------------------------------------------- result
async function postResult(c, payload) {
  const base = (c?.controlApiUrl || CONTROL_API_URL).replace(/\/+$/, '');
  const id = c?.id || JOB_ID;
  const url = `${base}/api/runners/${encodeURIComponent(id)}/result`;
  const res = await httpJson('POST', url, {
    bearer: BOOTSTRAP_TOKEN,
    body: { ...payload, log: logTail() },
  });
  if (!res.ok) throw new Error(`result post rejected: HTTP ${res.status}`);
  log(`result posted: ${payload.status}`);
}

// ---------------------------------------------------------------- llm task (plan C62)
// The run's own LiteLLM key may read its own record: spend so far, for the report and the budget check.
// TODO(C23): the Control API reads spend by tag through src/spend.js; this is the runner's view only.
async function keySpend(c) {
  if (!c?.llm?.key || !c?.llm?.baseUrl) return null;
  try {
    const res = await httpJson('GET', `${c.llm.baseUrl.replace(/\/+$/, '')}/key/info`, {
      bearer: c.llm.key,
    });
    const spend = res.ok ? Number(res.json?.info?.spend ?? res.json?.spend) : NaN;
    return Number.isFinite(spend) ? spend : null;
  } catch (e) {
    log(`spend lookup failed: ${e.message}`);
    return null;
  }
}

// A checkpoint comment. Paths and a short sha only: never file contents, tokens, or the brief.
async function postProgress(c, { note, sha, touched, outside, pr, spendUsd }) {
  const base = (c?.controlApiUrl || CONTROL_API_URL).replace(/\/+$/, '');
  const id = c?.id || JOB_ID;
  const url = `${base}/api/runners/${encodeURIComponent(id)}/progress`;
  try {
    const res = await httpJson('POST', url, {
      bearer: BOOTSTRAP_TOKEN,
      body: {
        note: String(note || '').slice(0, 500),
        ...(sha ? { sha } : {}),
        ...(touched?.length ? { touched: touched.slice(0, 40) } : {}),
        ...(outside?.length ? { outside: outside.slice(0, 20) } : {}),
        ...(pr?.url ? { pr } : {}),
        ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
      },
    });
    if (!res.ok) log(`progress post rejected: HTTP ${res.status}`);
    else log(`progress posted: ${String(note || '').slice(0, 160)}`);
  } catch (e) {
    log(`progress post failed: ${e.message}`);
  }
}

/** True when a VERIFY line is a command the runner has not run yet. A checkpoint may push, but it must not open a pull request. */
function verifyCommandsPending(c) {
  const lines = Array.isArray(c?.task?.verify) ? c.task.verify : [];
  return lines.some((line) => {
    const kind = parseVerifyCommand(line).kind;
    return kind === 'command' || kind === 'refuse';
  });
}

function codingVerifyEvidence(outcomes, headSha) {
  return buildVerifyEvidence({
    outcomes,
    headSha,
    pointers: headSha ? { commitSha: headSha } : undefined,
  });
}

/**
 * Drop out-of-scope and destructive files, then commit and push whatever is still in scope.
 * A preview push (`pullRequest: false`) is not checkpointed: that branch is the dev site.
 * A card with command VERIFY lines does not get a pull request here: that waits until those
 * commands have exited 0 after the coder exits. Returns the checkpoint `{ sha, pr, touched }`
 * or the one already stored. Never throws. A push the remote rejects because the
 * branch moved is rebased and pushed once more. When that rebase fails, the
 * progress note says the checkpoint was rejected and could not be rebased.
 */
async function checkpointWork(c, branchState, { brief = '' } = {}) {
  if (c.pullRequest === false) return branchState.checkpoint || null;
  if (branchState.checkpointing) return branchState.checkpoint || null;
  branchState.checkpointing = true;
  try {
    const cp = await runCheckpointWithCommit({
      repoDir: REPO_DIR,
      paths: c.paths,
      allowShrink: c.task.allowShrink,
      shrinkPolicy: SHRINK_POLICY,
      brief,
      taskBody: c.task?.brief || '',
      base: c.base,
      commitAndPush: async () => {
        const pushedSha = await commitAndPush(c, { forceLease: branchState.forceLease });
        return pushedSha;
      },
      log,
    });
    if (!cp.committed) return branchState.checkpoint || null;
    const { sha, keep, outside } = cp;
    branchState.forceLease = null;
    // Record the push before the pull-request call. A GitHub error must not forget the sha.
    branchState.checkpoint = { sha, pr: branchState.pr || null, touched: keep };
    let pr = branchState.pr || null;
    try {
      if (!pr && verifyCommandsPending(c)) {
        log('checkpoint push kept; pull request waits until VERIFY commands exit 0');
      } else if (!pr) {
        const opened = await openPullRequest({
          ...c,
          body: composeReport({
            claim: c,
            touched: reportTouched(c),
            spendUsd: null,
            coder: { timedOut: false, status: 0 },
            partial: true,
            dropped: outside,
          }),
        });
        pr = { url: opened.html_url, number: opened.number, branch: c.branch, sha };
      } else {
        pr = { ...pr, sha };
      }
      if (pr) {
        branchState.pr = pr;
        branchState.checkpoint.pr = pr;
      }
    } catch (e) {
      log(`checkpoint pull request not opened: ${e.message}`);
    }
    const spendUsd = await keySpend(c);
    const note = `checkpoint: ${keep.length} file(s) at ${sha.slice(0, 7)}${outside.length ? `; dropped out of scope: ${outside.slice(0, 8).join(', ')}` : ''}`;
    await postProgress(c, { note, sha, touched: keep, outside, pr, spendUsd });
    return branchState.checkpoint;
  } catch (e) {
    const raw = checkpointPushFailureNote(e);
    if (raw) {
      const note = redact(raw);
      log(note);
      await postProgress(c, { note, pr: branchState.pr || null });
    } else {
      log(`checkpoint skipped: ${e.message}`);
    }
    return branchState.checkpoint || null;
  } finally {
    branchState.checkpointing = false;
  }
}

/**
 * After the coder stops: keep in-scope files, drop the rest, and refuse a destructive rewrite
 * only when nothing in scope remains. Does not commit.
 */
async function settleWorktree(c, { brief = '' } = {}) {
  const report = takeRunReport(REPO_DIR);
  if (report) log(`run report: ${Buffer.byteLength(report, 'utf8')} bytes from .axle/report.md`);
  const dropped = [];
  const remember = (files) => {
    for (const f of files) if (!dropped.includes(f)) dropped.push(f);
  };
  let split = splitChangedPaths(changedFiles(REPO_DIR), c.paths || {});
  if (split.outside.length) {
    remember(split.outside);
    revertPaths(REPO_DIR, split.outside);
    log(`left out of scope: ${split.outside.slice(0, 10).join(', ')}`);
  }
  split = splitChangedPaths(changedFiles(REPO_DIR), c.paths || {});
  if (split.outside.length) {
    remember(split.outside);
    revertPaths(REPO_DIR, split.outside);
  }
  const shrunk = checkShrunkFiles(REPO_DIR, split.inside, {
    allowShrink: c.task.allowShrink,
    policy: SHRINK_POLICY,
  });
  if (!shrunk.ok) {
    const bad = shrunk.violations.map((v) => v.file);
    revertPaths(REPO_DIR, bad);
    const left = splitChangedPaths(changedFiles(REPO_DIR), c.paths || {}).inside;
    if (!left.length) {
      const spent = await keySpend(c);
      throw Object.assign(
        new Error(
          `destructive write refused, checkout reverted (set task.allowShrink if intended): ${shrunk.violations
            .slice(0, 5)
            .map((v) => `${v.file} ${v.why}`)
            .join(
              '; ',
            )}${shrunk.violations.length > 5 ? ` (+${shrunk.violations.length - 5})` : ''}`,
        ),
        { spendUsd: spent, dropped },
      );
    }
    log(`left destructive writes out: ${bad.slice(0, 5).join(', ')}`);
  }
  const keep = splitChangedPaths(changedFiles(REPO_DIR), c.paths || {}).inside;
  try {
    enforceSettleHarnessGuard(REPO_DIR, {
      paths: c.paths,
      brief,
      taskBody: c.task?.brief || '',
      base: c.base,
    });
  } catch (err) {
    const spent = await keySpend(c);
    throw Object.assign(err, { spendUsd: spent, dropped });
  }
  return { keep, dropped, report };
}

function partialError({ coder, timeoutMs, spendUsd, dropped, branch, loopReason }) {
  const why = loopReason
    ? `coder loop failed (${loopReason})`
    : coder.timedOut
      ? `coder timed out after ${Math.round(timeoutMs / 1000)} s (spend so far ${spendUsd ?? 'unknown'})`
      : `coder exited ${coder.status}${coder.error ? ` (${coder.error})` : ''}`;
  const drop = dropped?.length ? `; dropped out of scope: ${dropped.slice(0, 10).join(', ')}` : '';
  return `${why}; partial work kept on ${branch}${drop}`;
}

async function runLlmTask(c, branchState) {
  const startedAt = Date.now();
  if (Array.isArray(c.task.verify) && c.task.verify.length) {
    const deps = installDeps(REPO_DIR, installDirs(c.task.verify), { env: GIT_ENV, log });
    if (deps.installed.length) {
      log(`deps installed: ${deps.installed.map((dir) => dir || '.').join(', ')}`);
    }
    for (const failure of deps.failed) {
      log(`deps install failed in ${failure.dir || '.'}: ${failure.why}`);
    }
  }
  const timeoutMs = Math.max(
    60_000,
    coderTimeoutMs(c.timeoutSeconds, c.task?.verify) - (Date.now() - startedAt),
  );
  const loopOn = coderLoopEnabled(process.env);
  if (loopOn) c.task.coderLoop = true;
  const loopDeadlineMs = Date.now() + timeoutMs;
  let loopResult = null;
  let paceReason = null;
  let currentBrief = '';
  const stopAbort = new AbortController();
  // The proxy holds the claim token. The coder's git is a client and never receives it.
  // OpenClaw's deny wrappers stay first on PATH (commit, push, and gh still exit 126) and
  // forward every other git command to this client. Claude has no wrappers, so the client is first.
  const proxy = await startCoderGitProxy({
    repoDir: REPO_DIR,
    repo: c.repo,
    token: c.github.token,
  });
  // Both model proxies ask the same questions: is there in-scope work, and
  // what happens when the run cannot finish.
  const noWorkYet = () =>
    codingPaceMayStop({
      hasCheckpoint: Boolean(branchState.checkpoint?.sha),
      changedInside: splitChangedPaths(changedFiles(REPO_DIR), c.paths || {}).inside.length,
    });
  const hasWork = () => !noWorkYet();
  const onNudge = (stats, nudge) => log(codingNudgeLog(stats, nudge));
  const onUnfinishable = (reason) => {
    if (noWorkYet()) {
      paceReason = reason;
      log(`coding pace: ${reason}; no work yet, stopping instead of waiting out the timeout`);
      stopAbort.abort();
    } else {
      log(`coding pace: ${reason}; the run has work, so it continues`);
    }
  };
  // Alias coding does not call LiteLLM. The proxy holds the bootstrap token and
  // the coder child only sees the loopback marker.
  let codingProxy = null;
  try {
    codingProxy = isCodingAlias(c.llm?.model)
      ? await startCodingTurnProxy({
          controlApiUrl: c.controlApiUrl || CONTROL_API_URL,
          runnerId: c.id,
          bootstrapToken: BOOTSTRAP_TOKEN,
          litellm: { baseUrl: c.llm?.baseUrl || '', key: c.llm?.key || '' },
          budgetMs: timeoutMs,
          hasWork,
          onNudge,
          onUnfinishable,
        })
      : null;
  } catch (err) {
    await proxy.close();
    throw err;
  }
  const ceilingOn = c.llm?.spendCeiling === true && Number(c.llm?.maxBudgetUsd) > 0;
  let ceilingStopped = false;
  // A direct LiteLLM alias (coder, reviewer, max) runs behind the loopback
  // guard, and behind the spend gate when the ceiling is on. Spend reads below
  // keep using c.llm.baseUrl.
  let route;
  try {
    route = await prepareCoderRoute({
      claim: c,
      gate: ceilingOn
        ? {
            budgetUsd: c.llm.budgetUsd,
            ceilingUsd: c.llm.maxBudgetUsd,
            readSpend: () => keySpend(c),
            checkpoint: () => checkpointWork(c, branchState, { brief: currentBrief }),
            warn: (info) =>
              log(`spend USD ${info.spendUsd} passed budget_usd ${info.budgetUsd}; continuing`),
            onStop: () => {
              ceilingStopped = true;
              stopAbort.abort();
            },
          }
        : null,
      guard: { hasWork, onNudge, onUnfinishable },
      prepare: {
        engine: CODER_ENGINE,
        command: CODER_COMMAND,
        repoDir: REPO_DIR,
        baseEnv: GIT_ENV,
        timeoutMs,
        codingTurnBaseUrl: codingProxy?.baseUrl,
        childScope: process.env.RUNNER_CHILD_SCOPE === 'true',
      },
    });
  } catch (err) {
    await proxy.close();
    if (codingProxy) await codingProxy.close();
    throw err;
  }
  const prepared = route.prepared;
  if (route.guard) log('model guard: unavailable-tool guard is in front of the model endpoint');
  const everyMs = checkpointIntervalMs();
  log(
    `running coder (engine ${prepared.engine}, timeout ${Math.round(timeoutMs / 1000)} s, turns ${prepared.maxTurns ?? 'n/a'}, budget_usd ${c.llm.budgetUsd ?? 'n/a'}, checkpoint ${Math.round(everyMs / 1000)} s)`,
  );
  const env = prepared.env;
  const pathParts = String(env.PATH || '')
    .split(path.delimiter)
    .filter((p) => p.length > 0);
  if (prepared.engine === 'openclaw' && pathParts.length > 0) pathParts.splice(1, 0, proxy.binDir);
  else pathParts.unshift(proxy.binDir);
  env.PATH = pathParts.join(path.delimiter);
  env.AXLE_CODER_GIT_SOCK = proxy.socketPath;
  let coder;
  let noWorkTimer;
  try {
    if (codingProxy) {
      noWorkTimer = setTimeout(
        () => {
          if (paceReason) return;
          if (noWorkYet()) {
            const stats = codingProxy.toolStats();
            paceReason = codingPaceStopReason({
              minutes: Math.round((timeoutMs * NO_WORK_FRACTION) / 60000),
              read: stats.read,
              write: stats.write,
            });
            log(
              `coding pace: ${paceReason}; no work yet, stopping instead of waiting out the timeout`,
            );
            stopAbort.abort();
          }
        },
        Math.round(timeoutMs * NO_WORK_FRACTION),
      );
      noWorkTimer.unref();
    }
    if (loopOn) {
      loopResult = await runCoderLoop({
        deadlineMs: loopDeadlineMs,
        cardState: cardStateFromClaim(c),
        runPass: async ({ pass, timeoutMs: passTimeoutMs, context }) => {
          if (pass > 1) {
            c.task.continuing = true;
            c.task.freshPass = context;
            c.task.loopPass = pass;
            log(`coder loop: starting fresh pass ${pass}`);
          }
          return runCoderWatched({
            repoDir: REPO_DIR,
            claim: c,
            command: prepared.command,
            env,
            timeoutMs: passTimeoutMs,
            vars: prepared.vars,
            checkpointEveryMs: everyMs,
            onBrief: (b) => {
              currentBrief = b;
            },
            onCheckpoint: () => checkpointWork(c, branchState, { brief: currentBrief }),
            abortSignal: ceilingOn || codingProxy || route.guard ? stopAbort.signal : null,
          });
        },
        afterPass: async ({ pass, coder: passCoder }) => {
          if (passCoder.stdoutTail)
            for (const line of passCoder.stdoutTail.split('\n').slice(-40)) log(`coder> ${line}`);
          if (passCoder.stderrTail)
            for (const line of passCoder.stderrTail.split('\n').slice(-20)) log(`coder! ${line}`);
          try {
            fs.rmSync(passCoder.briefFile, { force: true });
          } catch {
            /* brief file is in tmpfs anyway */
          }
          const settledPass = await settleWorktree(c, { brief: passCoder.brief || currentBrief });
          if (settledPass.keep.length) {
            await checkpointWork(c, branchState, { brief: passCoder.brief || currentBrief });
          }
          log(`coder loop: pass ${pass} kept ${settledPass.keep.length} in-scope file(s)`);
          return { kept: settledPass.keep.length > 0, keepCount: settledPass.keep.length };
        },
      });
      coder = loopResult.coder || {
        status: 1,
        timedOut: loopResult.reason === 'timeout',
        stdout: '',
        stdoutTail: '',
        stderrTail: '',
        briefFile: '',
        brief: currentBrief,
      };
      if (loopResult.action === 'complete') {
        coder = { ...coder, timedOut: false, status: 0 };
      }
    } else {
      coder = await runCoderWatched({
        repoDir: REPO_DIR,
        claim: c,
        command: prepared.command,
        env,
        timeoutMs,
        vars: prepared.vars,
        checkpointEveryMs: everyMs,
        onBrief: (b) => {
          currentBrief = b;
        },
        onCheckpoint: () => checkpointWork(c, branchState, { brief: currentBrief }),
        abortSignal: ceilingOn || codingProxy || route.guard ? stopAbort.signal : null,
      });
    }
  } catch (err) {
    if (loopOn) {
      clearTimeout(noWorkTimer);
      await proxy.close();
      if (codingProxy) await codingProxy.close();
      await route.close();
    }
    throw err;
  } finally {
    if (!loopOn) {
      clearTimeout(noWorkTimer);
      await proxy.close();
      if (codingProxy) await codingProxy.close();
      await route.close();
    }
  }
  if (ceilingStopped) coder = { ...coder, ceilingStopped: true, status: 1, timedOut: false };
  if (paceReason)
    coder = { ...coder, paceStopped: true, status: 1, timedOut: false, error: paceReason };
  coderTailForError = coder.stdoutTail || '';
  if (!loopOn) {
    if (coder.stdoutTail)
      for (const line of coder.stdoutTail.split('\n').slice(-40)) log(`coder> ${line}`);
    if (coder.stderrTail)
      for (const line of coder.stderrTail.split('\n').slice(-20)) log(`coder! ${line}`);
    try {
      fs.rmSync(coder.briefFile, { force: true });
    } catch {
      /* brief file is in tmpfs anyway */
    }
  }
  const codingUsage = () => codingProxy?.usageStats?.() || null;
  const spendUsd = await keySpend(c);
  try {
    const settled = await settleWorktree(c, { brief: coder.brief || currentBrief });
    const finish = finishAfterCoderLoop({
      loopResult: loopOn ? loopResult : null,
      finish: llmFinish({
        timedOut: coder.timedOut,
        status: coder.status,
        keepCount: settled.keep.length,
        checkpoint: Boolean(branchState.checkpoint?.sha),
      }),
      keepCount: settled.keep.length,
      checkpoint: Boolean(branchState.checkpoint?.sha),
    });
    if (finish.action === 'fail') {
      if (loopOn && loopResult?.action === 'fail') {
        throw Object.assign(new Error(`coder loop failed (${loopResult.reason})`), {
          spendUsd,
          ceilingStopped,
        });
      }
      if (settled.dropped.length && !settled.keep.length && !branchState.checkpoint?.sha) {
        throw Object.assign(
          new Error(
            `diff outside the allowed paths (OWNS / repo policy); no in-scope changes kept: ${settled.dropped.slice(0, 10).join(', ')}${settled.dropped.length > 10 ? ` (+${settled.dropped.length - 10})` : ''}`,
          ),
          { spendUsd, ceilingStopped },
        );
      }
      if (finish.reason === 'timeout') {
        throw Object.assign(
          new Error(
            `coder timed out after ${Math.round(timeoutMs / 1000)} s (spend so far ${spendUsd ?? 'unknown'})`,
          ),
          { spendUsd, ceilingStopped },
        );
      }
      if (coder.paceStopped) {
        throw Object.assign(
          new Error(`coding pace: ${paceReason}; stopped instead of waiting out the timeout`),
          { spendUsd, ceilingStopped },
        );
      }
      if (finish.reason === 'no-changes')
        throw Object.assign(new Error('no changes produced'), { spendUsd, ceilingStopped });
      const over =
        spendUsd != null && c.llm.budgetUsd != null && spendUsd >= Number(c.llm.budgetUsd);
      const ceilingNote = ceilingStopped ? ' (spend ceiling)' : '';
      throw Object.assign(
        new Error(
          `coder exited ${coder.status}${coder.error ? ` (${coder.error})` : ''}${ceilingNote}${over ? ` (spend over the ${c.llm.budgetUsd} USD estimate)` : ''}; ${coder.stderrTail.split('\n').slice(-3).join(' | ').slice(0, 400)}`,
        ),
        { spendUsd, ceilingStopped },
      );
    }
    const settledKeep = new Set(settled.keep);
    const committed = splitChangedPaths(
      filesChangedSince(REPO_DIR, branchState.startSha, { env: GIT_ENV }),
      c.paths || {},
    ).inside.filter((file) => !settledKeep.has(file));
    const plan = biomePlan(REPO_DIR, [...settled.keep, ...committed]);
    if (plan) {
      const formatted = runBiome(REPO_DIR, plan, { env: GIT_ENV, log });
      if (!formatted.ok && !formatted.skipped) {
        throw Object.assign(
          new Error(`format failed (${formatted.why}); no commit, no push, no pull request`),
          { spendUsd, ceilingStopped },
        );
      }
      if (formatted.skipped) log(`format skipped: ${formatted.why}`);
      else {
        log(`formatted: ${plan.files.length} files with biome ${plan.version}`);
        const dirty = new Set(changedFiles(REPO_DIR));
        const formattedCheckpointed = committed.filter((file) => dirty.has(file));
        for (const file of formattedCheckpointed) settled.keep.push(file);
        if (formattedCheckpointed.length) {
          log(`formatted checkpointed: ${formattedCheckpointed.join(', ')}`);
        }
      }
      const keep = new Set(settled.keep);
      for (const extra of changedFiles(REPO_DIR).filter((f) => !keep.has(f))) {
        git(['checkout', '--', extra], { allowFail: true });
        git(['clean', '-fdq', '--', extra], { allowFail: true });
      }
    }
    // After the coder exits, the runner — not the coder — runs each command
    // VERIFY line, in order, before any commit, push, or pull request. A non-zero exit
    // or a command that cannot be run fails the job. This covers a clean exit and a
    // partial finish: neither opens a pull request until those commands have exited 0.
    const allVerifyLines = Array.isArray(c.task.verify) ? c.task.verify : [];
    const verifyLines = ceilingStopped ? [] : allVerifyLines;
    let verifyRan = [];
    let verifyOutcomes = allVerifyLines.map(() => 'not-run');
    if (verifyLines.length) {
      const verify = runVerifyCommands(REPO_DIR, verifyLines, { env: GIT_ENV, log });
      verifyOutcomes = verify.outcomes;
      if (!verify.ok) {
        const fail = verify.failures[0];
        throw Object.assign(
          new Error(
            `verify failed (${fail.why}; VERIFY line: ${fail.line}); no commit, no push, no pull request`,
          ),
          { spendUsd, ceilingStopped, verifyOutcomes },
        );
      }
      verifyRan = verify.ran;
      // npm ci can leave files behind (node_modules); anything new since the settled
      // diff is a verify artifact and must not ride into the commit.
      const keep = new Set(settled.keep);
      for (const extra of omitRunReport(changedFiles(REPO_DIR)).filter((f) => !keep.has(f))) {
        git(['checkout', '--', extra], { allowFail: true });
        git(['clean', '-fdq', '--', extra], { allowFail: true });
      }
    }
    if (settled.keep.length) log(`touched: ${settled.keep.join(', ')}`);
    if (settled.dropped.length) log(`dropped: ${settled.dropped.join(', ')}`);
    let review = null;
    const loopFailed = loopOn && loopResult?.action === 'fail';
    if (loopOn && !loopFailed) {
      const reviewTimeoutMs = remainingPassTimeoutMs(loopDeadlineMs, Date.now());
      if (reviewTimeoutMs <= 0) {
        throw Object.assign(new Error('typed review skipped: job timeout exhausted'), {
          spendUsd,
          ceilingStopped,
        });
      }
      const reviewSnapshot = snapshotWorktree(REPO_DIR);
      let reviewOutcome;
      try {
        reviewOutcome = await runTypedReviewLoop({
          runReview: async () => {
            const left = remainingPassTimeoutMs(loopDeadlineMs, Date.now()) || 1_000;
            const reviewed = await runCoderWatched({
              repoDir: REPO_DIR,
              claim: c,
              command: prepared.command,
              env,
              timeoutMs: left,
              vars: prepared.vars,
              checkpointEveryMs: everyMs,
              briefOverride: composeReviewBrief({ claim: c, keep: settled.keep }),
              abortSignal: ceilingOn || codingProxy || route.guard ? stopAbort.signal : null,
            });
            try {
              fs.rmSync(reviewed.briefFile, { force: true });
            } catch {
              /* brief file is in tmpfs anyway */
            }
            return reviewed.stdout || reviewed.stdoutTail || '';
          },
        });
      } finally {
        restoreWorktree(REPO_DIR, reviewSnapshot);
      }
      review = reviewResultField(reviewOutcome);
      if (reviewOutcome.action !== 'accept') {
        throw Object.assign(new Error(`typed review failed (${reviewOutcome.reason})`), {
          spendUsd,
          ceilingStopped,
          review,
        });
      }
      if (
        reviewBlocksPullRequest({
          verifyFailed: false,
          review: reviewOutcome.review,
        })
      ) {
        throw Object.assign(new Error('typed review has blocking findings'), {
          spendUsd,
          ceilingStopped,
          review,
        });
      }
      log(`typed review: score ${review.score}, blocking ${review.blockingFindings.length}`);
    }
    return {
      ...settled,
      spendUsd,
      usage: codingUsage(),
      coder,
      finish,
      timeoutMs,
      verifyRan,
      verifyOutcomes,
      ceilingStopped,
      ...(loopFailed ? { loopReason: loopResult.reason } : {}),
      ...(review ? { review } : {}),
    };
  } catch (err) {
    const usage = codingUsage();
    if (usage && err && typeof err === 'object' && !err.usage) err.usage = usage;
    throw err;
  } finally {
    if (loopOn) {
      clearTimeout(noWorkTimer);
      await proxy.close();
      if (codingProxy) await codingProxy.close();
      await route.close();
    }
  }
}

// ---------------------------------------------------------------- main
async function main() {
  let c = null;
  let spendUsd;
  let reported = false;
  // The catch reports a pull request a checkpoint already opened. It has to
  // live outside the try so a later failure still carries it.
  let branchState = null;
  let verifyOutcomes = null;
  let pushedSha = null;
  let heartbeat = null;
  try {
    c = await claim();
    heartbeat = startHeartbeat({
      intervalMs: heartbeatIntervalMs(process.env),
      postFn: () =>
        postHeartbeat(
          {
            controlApiUrl: c?.controlApiUrl || CONTROL_API_URL,
            id: c?.id || JOB_ID,
            bootstrapToken: BOOTSTRAP_TOKEN,
          },
          (url, init) => {
            refuseUnlisted(url);
            return fetch(url, init);
          },
        ),
      onError: (err) => log(`heartbeat post failed: ${err?.message || String(err)}`),
    });
    assertPackageMirrors(process.env, packageMirrorPolicy());
    if (c.task.kind === 'llm') {
      assertCoderBinary(CODER_COMMAND, { pathEnv: process.env.PATH, engine: CODER_ENGINE });
    }
    branchState = cloneAndBranch(c);
    let touched;
    let body = c.body;
    let report = null;
    if (c.task.kind === 'llm') {
      const out = await runLlmTask(c, branchState);
      verifyOutcomes = out.verifyOutcomes;
      touched = out.keep;
      spendUsd = out.spendUsd;
      const usageField = out.usage ? { usage: out.usage } : {};
      report = coderRunReport(out.report);
      if (out.review) {
        const reviewText = [
          `Typed review score ${out.review.score}: ${out.review.summary}`,
          ...(out.review.blockingFindings || []).map((finding) => `- ${finding}`),
        ].join('\n');
        report = report ? `${report}\n\n${reviewText}` : reviewText;
      }
      const reviewField = out.review ? { review: out.review } : {};
      const partial = out.finish.action === 'partial';
      const ceilingStopped = out.ceilingStopped === true;
      const ceilingField = ceilingStopped ? { ceiling_stopped: true } : {};
      // site-preview is the dev site. A timeout must not publish a half-finished tree there.
      if (partial && c.pullRequest === false) {
        throw Object.assign(
          new Error(
            partialError({
              coder: out.coder,
              timeoutMs: out.timeoutMs,
              spendUsd,
              dropped: out.dropped,
              branch: c.branch,
              loopReason: out.loopReason,
            }),
          ),
          { spendUsd, ceilingStopped, ...usageField },
        );
      }
      let sha = touched.length ? null : branchState.checkpoint?.sha || null;
      if (touched.length) sha = await commitAndPush(c, branchState);
      if (!sha)
        throw Object.assign(new Error('no changes produced'), {
          spendUsd,
          ceilingStopped,
          ...usageField,
        });
      pushedSha = sha;
      if (c.pullRequest === false) {
        log(`preview push ${c.branch} at ${sha}; no pull request`);
        await postResult(c, {
          status: 'succeeded',
          push: { sha, ref: c.branch },
          ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
          ...ceilingField,
          ...usageField,
          ...(report ? { report } : {}),
          verify: codingVerifyEvidence(verifyOutcomes, sha),
          ...reviewField,
        });
        reported = true;
        log('done');
        return 0;
      }
      // After the commit, the report names the branch diff (checkpoint commits included), not the
      // empty status of a clean worktree. `report` is the coder's final `.axle/report.md`, including
      // any follow-up. The same string is the result post the control API puts on the card.
      body = composeReport({
        claim: c,
        touched: reportTouched(c),
        spendUsd,
        coder: out.coder,
        dropped: out.dropped,
        partial,
        verifyRan: out.verifyRan,
        runReport: report,
        review: out.review || null,
      });
      const pr = await openPullRequest({ ...c, body });
      const prObj = { url: pr.html_url, number: pr.number, branch: c.branch, sha };
      if (partial) {
        const message = partialError({
          coder: out.coder,
          timeoutMs: out.timeoutMs,
          spendUsd,
          dropped: out.dropped,
          branch: c.branch,
          loopReason: out.loopReason,
        });
        await postResult(c, {
          status: 'failed',
          error: ceilingStopped ? `spend ceiling reached; ${message}` : message,
          pr: prObj,
          ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
          ...ceilingField,
          ...usageField,
          ...(report ? { report } : {}),
          verify: codingVerifyEvidence(verifyOutcomes, sha),
          ...reviewField,
        });
        reported = true;
        log(`partial work kept on ${pr.html_url}`);
        return 0;
      }
      await postResult(c, {
        status: 'succeeded',
        pr: prObj,
        ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
        ...ceilingField,
        ...usageField,
        ...(report ? { report } : {}),
        verify: codingVerifyEvidence(verifyOutcomes, sha),
        ...reviewField,
      });
      reported = true;
      log('done');
      return 0;
    } else {
      log(`applying ${c.task.ops.length} op(s)`);
      const blobs = await fetchBlobs(c);
      touched = applyOps(REPO_DIR, c.task.ops, {
        shrink: SHRINK_POLICY,
        blobs,
        allowDelete: c.pullRequest === false,
      });
      log(`touched: ${touched.join(', ')}`);
    }
    const sha = await commitAndPush(c, branchState);
    if (c.pullRequest === false) {
      log(`preview push ${c.branch} at ${sha}; no pull request`);
      await postResult(c, {
        status: 'succeeded',
        push: { sha, ref: c.branch },
        ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
        ...(report ? { report } : {}),
      });
    } else {
      const pr = await openPullRequest({ ...c, body });
      await postResult(c, {
        status: 'succeeded',
        pr: { url: pr.html_url, number: pr.number, branch: c.branch, sha },
        ...(spendUsd != null ? { spend_usd: spendUsd } : {}),
        ...(report ? { report } : {}),
      });
    }
    log('done');
    return 0;
  } catch (err) {
    if (reported) return 1;
    const message = withCoderTail(
      redact(err?.message || String(err)).slice(0, ERROR_MAX_BYTES),
      coderTailForError,
      { lines: 60, maxBytes: ERROR_MAX_BYTES },
    );
    log(`FAILED: ${message.split('\n')[0]}`);
    const spent = err?.spendUsd ?? spendUsd;
    const failurePayload = failedRunResult({
      error: message,
      pr: branchState?.pr || null,
      spendUsd: spent,
      ceilingStopped: Boolean(err?.ceilingStopped),
      egressDenied: err?.code === 'egress-denied' ? err.egressDenied || egressDeniedCount || 1 : 0,
      mirrorBypassDenied:
        err?.code === 'mirror-bypass' ? err.mirrorBypassDenied || mirrorBypassDeniedCount || 1 : 0,
      usage: err?.usage || null,
      review: err?.review || null,
      report: err?.review
        ? `Typed review score ${err.review.score ?? 'n/a'}: ${err.review.summary || err.review.reason || ''}`.slice(
            0,
            8000,
          )
        : null,
    });
    if (c?.task?.kind === 'llm') {
      const outcomes =
        err?.verifyOutcomes ??
        verifyOutcomes ??
        (Array.isArray(c.task.verify) ? c.task.verify.map(() => 'not-run') : []);
      const headSha =
        pushedSha || branchState?.pr?.sha || branchState?.checkpoint?.sha || branchState?.startSha;
      failurePayload.verify = codingVerifyEvidence(outcomes, headSha);
    }
    try {
      await postResult(c, failurePayload);
    } catch (e2) {
      log(`could not report failure: ${e2.message}`);
    }
    return 1;
  } finally {
    heartbeat?.stop();
  }
}

main().then(
  (code) => process.exit(code),
  () => process.exit(1),
);
