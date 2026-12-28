#!/usr/bin/env node
// Option (e) read-only event-source poller for Axle Pipeline Watcher.
// Implements docs/prd/axle-pipeline-watcher-prd.md (F1, F2, F7/F10 signatures, F9, F10, F11)
// and docs/plan/axle-pipeline-watcher-plan.md.
//
// Zero external dependencies (Node.js standard library only). Performs read-only GitHub API
// GET calls using a short-lived GitHub App installation token from AXLE_GITHUB_TOKEN.
// Never writes to GitHub; outputs a structured JSON decision object to stdout for the
// Grok Bot routine. Runtime state lives outside the repository checkout (--state-file).

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = 'https://api.github.com';
const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const IGNORED_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group']);
const DEFAULT_FALLBACK_DAYS = 8;
const CURSOR_OVERLAP_MS = 60 * 1000;
const FLAKE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PROCESSED_IDS = 2000;
const MAX_SIGNATURE_LINE_LEN = 160;
const MAX_PAGES = 10;

export function isPersonalAccessToken(token) {
  const value = String(token || '');
  return value.startsWith('ghp_') || value.startsWith('github_pat_');
}

/**
 * Ensures the runtime state file lives outside the repository working tree
 * (matching docs/maintainers/github-app-setup.md and watch-recipes.md).
 */
export function assertStatePathOutsideCwd(stateFile, cwd = process.cwd()) {
  if (!stateFile) {
    throw new Error('state file path is required (--state-file)');
  }
  const resolvedCwd = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
  const absState = resolve(cwd, stateFile);
  const parent = dirname(absState);
  const resolvedParent = existsSync(parent) ? realpathSync(parent) : parent;
  const normalizedTarget = resolve(resolvedParent, relative(parent, absState));
  const rel = relative(resolvedCwd, normalizedTarget);
  if (rel === '' || (!rel.startsWith('..') && rel !== '..')) {
    throw new Error('state file must live outside the repository working directory');
  }
  return normalizedTarget;
}

/**
 * Strips timestamps, commit SHAs, numeric run/job IDs, and durations from a failure line
 * so repeat failures produce a stable signature (PRD section 5.1).
 */
export function normalizeErrorLine(line) {
  const raw = String(line || '');
  return raw
    .replace(
      /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s+UTC)?\b/gi,
      '',
    )
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '')
    .replace(/\b(?:run|job|attempt|id)[#:/=\s-]+\d+\b/gi, '')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m|h)\b/gi, '')
    .replace(/\b\d{6,}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, MAX_SIGNATURE_LINE_LEN);
}

export function buildFailureSignature({ workflow, job, step, firstErrorLine }) {
  const parts = [
    String(workflow || 'unknown')
      .trim()
      .toLowerCase(),
    String(job || 'unknown')
      .trim()
      .toLowerCase(),
    String(step || 'unknown')
      .trim()
      .toLowerCase(),
    normalizeErrorLine(firstErrorLine || ''),
  ];
  return parts.join('|');
}

function isMainOrVersionTag(branch) {
  const ref = String(branch || '');
  return ref === 'main' || /^v\d/.test(ref);
}

/**
 * F1 watched trigger scope: completed runs on main pushes, v* tags, schedule,
 * or workflow_dispatch on main/v* tags. Pull requests and merge groups are excluded.
 */
export function isWatchedRun(run) {
  if (run?.status !== 'completed') return false;
  const event = String(run.event || '');
  if (IGNORED_EVENTS.has(event)) return false;
  if (event === 'schedule') return true;
  if (event === 'push' || event === 'workflow_dispatch') {
    return isMainOrVersionTag(run.head_branch);
  }
  return false;
}

export function isFailureConclusion(conclusion) {
  return FAILURE_CONCLUSIONS.has(String(conclusion || ''));
}

export function emptyState() {
  return {
    workflow_runs_since: null,
    last_poll_at: null,
    processed_run_ids: [],
    open_signatures: {},
    wake_timestamps: [],
    flake_history: {},
  };
}

export function loadState(statePath) {
  if (!existsSync(statePath)) return emptyState();
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  return {
    ...emptyState(),
    ...parsed,
    processed_run_ids: Array.isArray(parsed?.processed_run_ids) ? parsed.processed_run_ids : [],
    open_signatures:
      parsed?.open_signatures && typeof parsed.open_signatures === 'object'
        ? parsed.open_signatures
        : {},
    wake_timestamps: Array.isArray(parsed?.wake_timestamps) ? parsed.wake_timestamps : [],
    flake_history:
      parsed?.flake_history && typeof parsed.flake_history === 'object' ? parsed.flake_history : {},
  };
}

export function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/**
 * F11 heartbeat check. Alerts the maintainer if the last successful poll is missing
 * or older than maxAgeHours (default 24 h).
 */
export function checkHeartbeat(state, { now = new Date(), maxAgeHours = 24 } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const lastPollAt = state?.last_poll_at || null;
  if (!lastPollAt) {
    return {
      ok: false,
      stale: true,
      ageHours: null,
      lastPollAt: null,
      message: 'Pipeline watcher heartbeat missing: no recorded successful poll.',
    };
  }
  const lastMs = Date.parse(lastPollAt);
  if (Number.isNaN(lastMs)) {
    return {
      ok: false,
      stale: true,
      ageHours: null,
      lastPollAt,
      message: `Pipeline watcher heartbeat unreadable: invalid timestamp ${lastPollAt}.`,
    };
  }
  const ageHours = Math.max(0, (nowMs - lastMs) / (60 * 60 * 1000));
  const stale = ageHours > maxAgeHours;
  return {
    ok: !stale,
    stale,
    ageHours: Number(ageHours.toFixed(2)),
    lastPollAt,
    message: stale
      ? `Pipeline watcher heartbeat stale: last poll was ${ageHours.toFixed(1)}h ago (limit ${maxAgeHours}h).`
      : `Pipeline watcher heartbeat healthy (${ageHours.toFixed(2)}h ago).`,
  };
}

function nextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of String(linkHeader).split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return null;
}

async function githubGetJson(fetchImpl, url, token) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'axle-pipeline-watcher-poller',
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GitHub API GET ${url} failed: HTTP ${res.status}`);
  }
  const link = typeof res.headers?.get === 'function' ? res.headers.get('link') : null;
  return { json, next: nextLink(link) };
}

async function fetchWorkflowRuns(fetchImpl, repo, sinceIso, token) {
  const runs = [];
  let url = `${API_BASE}/repos/${repo}/actions/runs?created=${encodeURIComponent(`>=${sinceIso}`)}&per_page=100`;
  for (let page = 0; url && page < MAX_PAGES; page += 1) {
    const { json, next } = await githubGetJson(fetchImpl, url, token);
    const batch = Array.isArray(json?.workflow_runs) ? json.workflow_runs : [];
    runs.push(...batch);
    url = batch.length < 100 ? null : next;
  }
  return runs;
}

async function fetchRunFailureDetail(fetchImpl, repo, run, token) {
  const url = `${API_BASE}/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`;
  const { json } = await githubGetJson(fetchImpl, url, token);
  const jobs = Array.isArray(json?.jobs) ? json.jobs : [];
  const failedJob = jobs.find((job) => isFailureConclusion(job?.conclusion)) ||
    jobs[0] || { name: 'unknown' };
  const steps = Array.isArray(failedJob.steps) ? failedJob.steps : [];
  const failedStep = steps.find((step) => isFailureConclusion(step?.conclusion)) || {
    name: 'unknown',
  };
  const firstErrorLine =
    failedStep.error_line || failedJob.error_line || `${failedJob.name}: ${failedStep.name} failed`;
  return {
    job: failedJob.name || 'unknown',
    step: failedStep.name || 'unknown',
    firstErrorLine,
  };
}

async function fetchOpenTriageIssues(fetchImpl, repo, token) {
  const url = `${API_BASE}/repos/${repo}/issues?state=open&per_page=100`;
  const { json } = await githubGetJson(fetchImpl, url, token);
  const rows = Array.isArray(json) ? json : [];
  return rows.filter((item) => !item.pull_request);
}

function issueMatchesSignature(issue, signature) {
  const labels = Array.isArray(issue?.labels)
    ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name))
    : [];
  if (!labels.includes('needs-triage') && !labels.includes('accepted')) return false;
  const body = String(issue?.body || '').toLowerCase();
  return body.includes(`signature: ${signature}`) || body.includes(`signature:${signature}`);
}

function hasLaterGreenOnSameCommit(run, allRuns) {
  const runTime = Date.parse(run.updated_at || run.created_at || 0);
  const runAttempt = Number(run.run_attempt || 1);
  return allRuns.some((other) => {
    if (!other || (other.id === run.id && Number(other.run_attempt || 1) === runAttempt))
      return false;
    if (other.conclusion !== 'success') return false;
    if (other.head_sha !== run.head_sha) return false;
    const sameWorkflow =
      (run.workflow_id != null && other.workflow_id === run.workflow_id) ||
      String(other.name || '') === String(run.name || '');
    if (!sameWorkflow) return false;
    const otherTime = Date.parse(other.updated_at || other.created_at || 0);
    return otherTime >= runTime || Number(other.run_attempt || 1) > runAttempt;
  });
}

/**
 * Runs one read-only poll cycle and returns { state, result } without mutating GitHub.
 */
export async function pollPipelineRuns({
  repo,
  token,
  state = emptyState(),
  fetchImpl = globalThis.fetch,
  now = new Date(),
  fallbackDays = DEFAULT_FALLBACK_DAYS,
  cooldownHours = 24,
  maxWakesPerHour = 4,
  flakeThreshold = 2,
} = {}) {
  if (!/^[^/\s]+\/[^/\s]+$/.test(String(repo || ''))) {
    throw new Error('repo must be owner/name');
  }
  if (!token) {
    throw new Error('AXLE_GITHUB_TOKEN is required (GitHub App installation token)');
  }
  if (isPersonalAccessToken(token)) {
    throw new Error('pipeline watcher refuses a personal access token; use the GitHub App token');
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const sinceIso =
    state.workflow_runs_since || new Date(nowMs - fallbackDays * 24 * 60 * 60 * 1000).toISOString();

  const allRuns = await fetchWorkflowRuns(fetchImpl, repo, sinceIso, token);
  const watchedRuns = allRuns.filter(isWatchedRun);
  const processedSet = new Set(state.processed_run_ids || []);

  const nextState = {
    workflow_runs_since: new Date(nowMs - CURSOR_OVERLAP_MS).toISOString(),
    last_poll_at: nowDate.toISOString(),
    processed_run_ids: [...(state.processed_run_ids || [])],
    open_signatures: { ...(state.open_signatures || {}) },
    wake_timestamps: (state.wake_timestamps || []).filter(
      (ts) => nowMs - Date.parse(ts) < 60 * 60 * 1000,
    ),
    flake_history: { ...(state.flake_history || {}) },
  };

  // Prune flake_history older than 7 days
  for (const [key, list] of Object.entries(nextState.flake_history)) {
    const recent = (Array.isArray(list) ? list : []).filter(
      (ts) => nowMs - Date.parse(ts) <= FLAKE_WINDOW_MS,
    );
    if (recent.length) nextState.flake_history[key] = recent;
    else delete nextState.flake_history[key];
  }

  // Sort oldest-first for deterministic processing
  const unseenRuns = watchedRuns
    .filter((run) => !processedSet.has(run.id))
    .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0));

  const newFailedRuns = unseenRuns.filter((run) => isFailureConclusion(run.conclusion));
  const openIssues = newFailedRuns.length
    ? await fetchOpenTriageIssues(fetchImpl, repo, token)
    : [];

  const wakes = [];
  const suppressed = [];
  let capped = false;
  const cooldownMs = cooldownHours * 60 * 60 * 1000;

  for (const run of unseenRuns) {
    processedSet.add(run.id);
    nextState.processed_run_ids.push(run.id);
    if (!isFailureConclusion(run.conclusion)) continue;

    const detail = await fetchRunFailureDetail(fetchImpl, repo, run, token);
    const workflow = run.name || 'unknown';
    const signature = buildFailureSignature({
      workflow,
      job: detail.job,
      step: detail.step,
      firstErrorLine: detail.firstErrorLine,
    });

    const isFlake = hasLaterGreenOnSameCommit(run, watchedRuns);
    let classification = 'failure';
    if (isFlake) {
      const flakeKey = `${workflow.toLowerCase()}|${detail.job.toLowerCase()}`;
      const history = [...(nextState.flake_history[flakeKey] || []), nowDate.toISOString()];
      nextState.flake_history[flakeKey] = history;
      if (history.length < flakeThreshold) {
        suppressed.push({
          runId: run.id,
          workflow,
          job: detail.job,
          signature,
          reason: 'isolated-flake',
          flakesIn7d: history.length,
        });
        continue;
      }
      classification = 'repeat-flake';
    }

    const existingOpen = openIssues.find((issue) => issueMatchesSignature(issue, signature));
    if (existingOpen) {
      nextState.open_signatures[signature] = {
        last_wake_at: nowDate.toISOString(),
        issue_number: existingOpen.number,
      };
      suppressed.push({
        runId: run.id,
        workflow,
        job: detail.job,
        signature,
        reason: 'open-issue',
        issueNumber: existingOpen.number,
      });
      continue;
    }

    const prevSig = nextState.open_signatures[signature];
    if (prevSig?.last_wake_at && nowMs - Date.parse(prevSig.last_wake_at) < cooldownMs) {
      suppressed.push({
        runId: run.id,
        workflow,
        job: detail.job,
        signature,
        reason: 'cooldown',
        lastWakeAt: prevSig.last_wake_at,
      });
      continue;
    }

    if (nextState.wake_timestamps.length >= maxWakesPerHour) {
      capped = true;
      suppressed.push({
        runId: run.id,
        workflow,
        job: detail.job,
        signature,
        reason: 'hourly-cap',
      });
      continue;
    }

    nextState.wake_timestamps.push(nowDate.toISOString());
    nextState.open_signatures[signature] = {
      last_wake_at: nowDate.toISOString(),
      issue_number: null,
    };
    wakes.push({
      runId: run.id,
      workflow,
      event: run.event,
      branch: run.head_branch,
      headSha: run.head_sha,
      conclusion: run.conclusion,
      htmlUrl: run.html_url || null,
      job: detail.job,
      step: detail.step,
      signature,
      classification,
    });
  }

  if (nextState.processed_run_ids.length > MAX_PROCESSED_IDS) {
    nextState.processed_run_ids = nextState.processed_run_ids.slice(-MAX_PROCESSED_IDS);
  }

  return {
    state: nextState,
    result: {
      repo,
      polledAt: nowDate.toISOString(),
      since: sinceIso,
      watchedCount: watchedRuns.length,
      unseenCount: unseenRuns.length,
      wakeRequired: wakes.length > 0,
      capped,
      wakes,
      suppressed,
    },
  };
}

function parseArgs(argv) {
  const args = {
    repo: process.env.AXLE_WATCH_REPO || '',
    stateFile: process.env.AXLE_WATCH_STATE_FILE || '',
    checkHeartbeat: false,
    maxAgeHours: 24,
    cooldownHours: 24,
    maxWakesPerHour: 4,
    flakeThreshold: 2,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--check-heartbeat') args.checkHeartbeat = true;
    else if (flag === '--repo') args.repo = argv[++i] || '';
    else if (flag === '--state-file') args.stateFile = argv[++i] || '';
    else if (flag === '--max-age-hours') args.maxAgeHours = Number(argv[++i]);
    else if (flag === '--cooldown-hours') args.cooldownHours = Number(argv[++i]);
    else if (flag === '--max-wakes-per-hour') args.maxWakesPerHour = Number(argv[++i]);
    else if (flag === '--flake-threshold') args.flakeThreshold = Number(argv[++i]);
    else throw new Error(`unknown argument: ${flag}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const statePath = assertStatePathOutsideCwd(args.stateFile);
  const state = loadState(statePath);

  if (args.checkHeartbeat) {
    const report = checkHeartbeat(state, { maxAgeHours: args.maxAgeHours });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 2);
  }

  const token = process.env.AXLE_GITHUB_TOKEN || '';
  const { state: nextState, result } = await pollPipelineRuns({
    repo: args.repo,
    token,
    state,
    cooldownHours: args.cooldownHours,
    maxWakesPerHour: args.maxWakesPerHour,
    flakeThreshold: args.flakeThreshold,
  });
  saveState(statePath, nextState);
  console.log(JSON.stringify(result, null, 2));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error(err.message || String(err));
    process.exit(1);
  });
}
