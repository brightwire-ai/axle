// `runners` (PRD 9.3, 9.4, 12.1): coding runners are Kubernetes Jobs in the
// RUNNER_NAMESPACE, spawned and monitored by the Control API on behalf of the
// hub or a hub-agent persona. Output is a PR. v1 runs deterministic edit tasks
// only ({kind: edit, ops: [...]}); LLM-driven tasks are a documented follow-up.
//
// Flow:  POST /api/runners (hub | runners:create)
//          -> record queued, Job created with a single-purpose bootstrap token
//        runner: POST /api/runners/:id/claim (bootstrap token)
//          -> status running; response carries the task and a repo-scoped,
//             permission-limited GitHub installation token (contents and
//             pull_requests write; workflows write only when the binding policy
//             names a workflow glob and the task may edit one)
//        runner: POST /api/runners/:id/result (bootstrap token)
//          -> succeeded|failed, PR recorded, bootstrap invalidated, review requested
//        hub:   POST /api/runners/:id/cancel (hub token only)
//          -> cancelled, Job deleted the same way as a timeout; the branch and any
//             pull request are left as they are
//        sweep: queued|running past RUNNER_TIMEOUT_SECONDS -> timed-out, Job deleted
//        sweep: a queued|running runner with no pull request is noted once on its
//               card around 5 minutes (or at 10 minutes if that check was missed)
//
// The bootstrap token (RUNNER_BOOTSTRAP_TOKEN in the Job env) is the only
// secret the Job carries at creation: it resolves solely to its own runner id,
// is usable only while the runner is queued|running, expires after
// RUNNER_BOOTSTRAP_TTL_SECONDS if never claimed (extended to the run timeout on
// claim so the result can be posted), and is nulled on completion/timeout. The
// GitHub token is minted per claim and never stored.

import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { dirname, join } from 'node:path';
import {
  admitExecution,
  admitSubagent,
  resolveDispatchOwner,
  resolveUniqueViolation,
} from './admission.js';
import { actorOf, mintRunnerBootstrapToken, PERSONA_RE } from './auth.js';
import { parseTenantEntryAutoMerge } from './automerge.js';
import {
  assertCardOnlyDispatch,
  cardContentHash,
  checkAlreadyShipped,
  classifyVerifyLine,
  deliveryNeedsWorkflow,
  parseCardBrief,
  postSubagentReport,
  provenanceFromCard,
  publishPreviewJob,
  resolveCardDelivery,
  resolveExistingHead,
  retryBudgetUsd,
  runnerBodyFromCard,
  subagentTaskFromCard,
} from './card-dispatch.js';
import { budgetExceeds, parentSpend, remainingUsd } from './child-scope.js';
import {
  codingBillingRoute,
  codingJobTopology,
  codingTransportReady,
  effectiveCodingHarness,
  providersFromStatus,
} from './coding-route.js';
import {
  codingBodyFromNormalized,
  normalizeGatewayCoding,
  validateCodingTurnRequest,
} from './coding-turn.js';
import { runTurnLimits, runTurnModel } from './directives.js';
import {
  CARD_READ,
  DispatchGrants,
  ReportScopes,
  scopeAuthorization,
  scopedCardReader,
} from './dispatch-grants.js';
import { classifyDispatchOutcome } from './dispatch-outcome.js';
import {
  buildDispatchHoldError,
  evaluateCardDispatchGate,
  evaluateSubagentDispatchGate,
  mergeSubmissions,
  parseDispatchSubmission,
  readAuthoritativeCardInventory,
  resolveForkParentCardId,
  submissionFromPrevious,
} from './dispatch-reconcile.js';
import { globToRegExp, matchesAny } from './globs.js';
import { HttpError } from './http.js';
import {
  canonicalIssueRef,
  issueFromTrustedCardMetadata,
  ownerFromRequester,
  ownerIdentityForPrincipal,
} from './issue-ownership.js';
import { log } from './log.js';
import { loadMergeClasses } from './mergeclasses.js';
import { guardOptIn, harnessClaim, MODEL_TIER_IDS } from './model-tiers.js';
import { runtimeRoleModels } from './modelauth.js';
import { assertRepairColour } from './prrepair.js';
import {
  boardIdOf,
  CODING_AGENT_USERNAME,
  extractCardRef,
  isPlankaBoardNotFound,
  isPlankaTenantKeyMissing,
  postCardComment,
  REPORT_PERSONA,
  redactReportText as redactRunReport,
  renderRunnerNote,
} from './reporting.js';
import { deliverResultTurn, ResultDeliveries, requesterSessionKey } from './result-delivery.js';
import { reviewListKind } from './review-list-compat.js';
import {
  buildEvidenceEvent,
  buildEvidenceMissingEvent,
  buildPreviewPushEvent,
  EVIDENCE_MISSING_EVENT,
  EVIDENCE_RECORDED_EVENT,
  PREVIEW_RECORDED_EVENT,
  validateVerifyEvidence,
} from './run-evidence.js';
import {
  buildIdsForRows,
  computeElapsedMs,
  inferLaneTarget,
  readDailySeatSpend,
  resolveBuildId,
  summarizeBuilds,
  USAGE_SCOPE_SEAT_DAILY,
  validateLaneInput,
  validateLaneOutcome,
  validateUsageInput,
} from './run-ledger.js';
import {
  AUDIT_RECORD_EVENT,
  assembleRunRecord,
  CI_MERGE_KINDS,
  imageDigestFromJob,
  openingRecord,
  parentRecord,
  policyDigest,
  REVIEW_MERGE_KINDS,
  tokenScopeRecord,
} from './runner-audit.js';
import { DEFAULT_RUNNER_AUTHOR } from './runner-author.js';
import { summarizeRunners } from './runner-metrics.js';
import { parseCardNotificationOrigin } from './runner-notifications.js';
import { runnerCeilingUsd } from './runnerllm.js';
import { SF_COUNTER_EVENTS } from './sf-counters.js';
import { postEvidenceStatus } from './sf-evidence-status.js';
import { assertSitePushBuilds } from './site-push-check.js';
import { parseSourcePaths } from './source.js';
import { extractSources } from './sources.js';
import {
  ACTOR,
  checkSpokeAction,
  encodeFetchGrants,
  SPOKE_ACTIONS,
} from './spoke-broker-identity-contract.js';
import { gatewayActor, microsoftActor } from './sweep.js';

// `needs-input` (F20: one QUESTION posted, lease released) and `partial` (F21: a timeout or exit with
// in-scope work checkpointed) join the ledger's states with work-topology unit 1; the result path
// still accepts succeeded | failed only until units 5 and 8 land their finish outcomes.
export const RUNNER_STATES = Object.freeze([
  'queued',
  'running',
  'succeeded',
  'failed',
  'timed-out',
  'cancelled',
  'needs-input',
  'partial',
]);
// A live runner with no pull request is checked at these ages. One plain card note, not one per mark.
export const SILENCE_MARKS_SECONDS = Object.freeze([5 * 60, 10 * 60]);
export const POLICY_PRINCIPALS = Object.freeze(['hub', 'hub-agent', 'tenant']);
// `human` (a hub admin on Axle MCP runners_create, hub-runners.js) is accepted in `principals` but is never part of
// the default: a policy binds a human only when it names `human`, and that edge refuses a repo with no such policy.
export const POLICY_PRINCIPAL_KINDS = Object.freeze([...POLICY_PRINCIPALS, 'human']);
// `fetch` (plan WR15, PRD S4): binary media under site/media/**, downloaded and checked by the
// Control API at brief time and uploaded as a GitHub blob; the runner commits that blob (see fetchMedia below).
// The source is an https URL, or (tenant opt-in only) a SharePoint drive item read through mcp-sharepoint.
export const TASK_OPS = Object.freeze(['append-line', 'write', 'replace', 'fetch']);
// A RUNNER_REPO_POLICIES entry without `ops` gets the text ops; `fetch` is opt-in per policy (and per tenant entry).
export const DEFAULT_POLICY_OPS = Object.freeze(['append-line', 'write', 'replace']);
// Task kinds: `edit` (deterministic ops, v1) and `llm` (plan C62: a coder CLI against LiteLLM with a per-run key,
// gated by RUNNER_LLM_ENABLED; budget_usd is an optional estimate, alerted on, never enforced; the runner refuses any diff outside the claim paths).
export const TASK_KINDS = Object.freeze(['edit', 'llm']);
export const RUNNER_PROFILES = Object.freeze(['default', 'python-chromium']);

function parseRunnerProfile(raw, where) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const p = String(raw).trim();
  if (!RUNNER_PROFILES.includes(p)) {
    throw new Error(`${where}: runnerProfile must be among ${RUNNER_PROFILES.join(', ')}`);
  }
  return p;
}
export const MAX_VERIFY = 20;
export const MIN_BRIEF = 20;
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;
export const MAX_OPS = 20;
export const MAX_BODY = 8 * 1024;
export const MAX_TASK_CONTENT = 64 * 1024;
// Card-briefed runners (spoke project workflow, plan C60): a Planka card URL (`https://<boards host>/cards/<id>`),
// the card's cost tier, and at most this many OWNS globs.
export const RUNNER_TIERS = Object.freeze(['budget', 'premium']);
export const CARD_URL_RE = /^https:\/\/[a-z0-9][a-z0-9.-]{0,120}(?::\d{2,5})?\/cards\/(\d{1,32})$/;
// Longest URL CARD_URL_RE matches. The pattern is ASCII, so characters and
// UTF-8 bytes are the same: "https://" (8) + host (121) + ":65535" (6) +
// "/cards/" (7) + id (32).
export const MAX_CARD_URL_BYTES = 8 + 121 + 6 + 7 + 32;
// validateRunnerInput appends this when the brief does not already contain
// the card URL. Card dispatch refuses a longer BRIEF instead of slicing it.
// RUNNER_BRIEF_MAX_BYTES + CARD_BODY_SUFFIX_MAX is at most MAX_BODY, so the
// pull-request body, after that card line, still fits the runner body.
export const CARD_BODY_SUFFIX_MAX = '\n\nCard: '.length + MAX_CARD_URL_BYTES;
export const RUNNER_BRIEF_MAX_BYTES = 7500;
export const MAX_OWNS = 20;
export const DEFAULT_MAX_BUDGET_USD = 500;

/** F4 hard ceiling. Null while runners.spendCeiling is off, so the key stays warn-only. */
export function runCeilingUsd(cfg, budgetUsd) {
  if (cfg?.spendCeiling !== true) return null;
  return runnerCeilingUsd(budgetUsd, cfg.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD, {
    enabled: true,
  });
}

const RUNNER_COLUMNS = `id, slug, requester, repo, base, branch, title, body, task, reason, ticket, review, pull_request AS "pullRequest", status,
              job_name AS "jobName", result, pr, created_at AS "createdAt", claimed_at AS "claimedAt", last_heartbeat_at AS "lastHeartbeatAt", completed_at AS "completedAt",
              card, card_id AS "cardId", root_card_id AS "rootCardId", dispatch_id AS "dispatchId", budget_usd AS "budgetUsd", timeout_seconds AS "timeoutSeconds", tier, owns, llm_key_alias AS "llmKeyAlias",
              dispatch_generation AS "dispatchGeneration", dispatch_owner AS "dispatchOwner", supersedes_runner_id AS "supersedesRunnerId",
              check_fix_rounds AS "checkFixRounds", continuations, question,
              build_id AS "buildId", parent_run_id AS "parentRunId", review_id AS "reviewId", target, track,
              coder_runs AS "coderRuns", change_rounds AS "changeRounds", elapsed_ms AS "elapsedMs", outcome`;

function withRunId(task, data) {
  return task?.runId ? { ...data, runId: task.runId } : data;
}

const REPORT_TIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function parseReportTime(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new HttpError(
        400,
        `${name} must be an ISO-8601 date or date-time with a zone (e.g. 2026-10-08T00:00:00Z)`,
      );
    }
    return value;
  }
  if (typeof value !== 'string') {
    throw new HttpError(
      400,
      `${name} must be an ISO-8601 date or date-time with a zone (e.g. 2026-10-08T00:00:00Z)`,
    );
  }
  const v = value.trim();
  if (!v) return null;
  const iso = v.length === 10 ? `${v}T00:00:00Z` : v;
  const ok =
    REPORT_TIME_RE.test(v) &&
    Number.isFinite(Date.parse(iso)) &&
    new Date(`${v.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === v.slice(0, 10);
  if (!ok) {
    throw new HttpError(
      400,
      `${name} must be an ISO-8601 date or date-time with a zone (e.g. 2026-10-08T00:00:00Z)`,
    );
  }
  return new Date(iso);
}

export function parseReportRange({ from = null, to = null } = {}) {
  const parsedFrom = parseReportTime(from, 'from');
  const parsedTo = parseReportTime(to, 'to');
  if (parsedFrom && parsedTo && parsedTo < parsedFrom) {
    throw new HttpError(400, 'to must not be before from');
  }
  return { from: parsedFrom, to: parsedTo };
}

/**
 * Default runner commit identity. A deployment overrides it with
 * RUNNER_AUTHOR_NAME and RUNNER_AUTHOR_EMAIL (`runners.author` on the chart).
 * Claim, review, and merge detection read the configured value.
 */
export const RUNNER_AUTHOR = DEFAULT_RUNNER_AUTHOR;

/** The deployment's runner author, or the neutral default when unset. */
export function runnerAuthorOf(cfg) {
  const author = cfg?.runnerAuthor || cfg?.author;
  if (
    author &&
    typeof author.name === 'string' &&
    author.name &&
    typeof author.email === 'string' &&
    author.email
  ) {
    return { name: author.name, email: author.email };
  }
  return { name: RUNNER_AUTHOR.name, email: RUNNER_AUTHOR.email };
}

// Destructive-write guard (a runner write op replaced two large files with the word PLACEHOLDER).
// The runner is authoritative (it compares against the checkout: placeholder content, or a shrink past
// RUNNER_MAX_SHRINK_RATIO); here a write op whose whole content is a placeholder word is refused before a Job
// exists. Blank content stays legal (a new `.gitkeep`); the runner refuses it over an existing file. `allowShrink`
// on the op (edit) or the task (llm: true or globs) is the explicit opt-out for both checks.
const PLACEHOLDER_RE =
  /^(?:placeholder|todo|tbd|fixme|xxx|stub|wip|\.{3}|\u2026|<placeholder>|\[placeholder\]|\{\{\s*placeholder\s*\}\}|(?:placeholder|todo|tbd|fixme)\b[^\n]{0,80})$/i;
export function isPlaceholderContent(content) {
  const core = String(content ?? '')
    .trim()
    .replace(/^(?:#+|\/\/+|\/\*+|<!--|;+|--)\s*/, '')
    .replace(/\s*(?:\*+\/|-->)$/, '')
    .replace(/^["'`]+|["'`.:!]+$/g, '')
    .trim();
  return core !== '' && PLACEHOLDER_RE.test(core);
}

/** Relative, normalised, no `..`, no leading slash, <= 200 chars. */
export function validateTaskPath(p) {
  if (typeof p !== 'string' || !p || p.length > 200)
    throw new HttpError(400, 'task op path must be 1-200 chars');
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0'))
    throw new HttpError(400, `task op path must be relative: ${p}`);
  const parts = p.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..'))
    throw new HttpError(400, `task op path must be normalised without ..: ${p}`);
  return p;
}

/**
 * `delete` removes one file. It is not in TASK_OPS: only the spoke `site_preview_push` path (acceptSitePreviewPush)
 * passes `allowDelete`, where assertSitePreviewPushBody has already held every op to `site/**` on
 * `site-preview/<slug>`. The tenant policy authorizes it through its `write` op (enforceRepoPolicy).
 */
export const PREVIEW_DELETE_OP = 'delete';

export function validateTask(task, { allowDelete = false } = {}) {
  if (!task || typeof task !== 'object' || Array.isArray(task))
    throw new HttpError(400, 'task is required');
  if (!TASK_KINDS.includes(task.kind))
    throw new HttpError(400, `task.kind must be one of ${TASK_KINDS.join(', ')}`);
  if (task.kind === 'llm') {
    if (task.ops !== undefined) throw new HttpError(400, 'an llm task carries a brief, not ops');
    const brief = typeof task.brief === 'string' ? task.brief.trim() : '';
    if (brief.length < MIN_BRIEF)
      throw new HttpError(400, `task.brief is required (>= ${MIN_BRIEF} chars)`);
    if (Buffer.byteLength(brief, 'utf8') > MAX_TASK_CONTENT)
      throw new HttpError(400, 'task content exceeds 64 KiB');
    let verify = [];
    if (task.verify !== undefined) {
      if (
        !Array.isArray(task.verify) ||
        task.verify.length > MAX_VERIFY ||
        task.verify.some((v) => typeof v !== 'string' || !v.trim() || v.length > 500)
      ) {
        throw new HttpError(
          400,
          `task.verify must be a list of at most ${MAX_VERIFY} strings (<= 500 chars each)`,
        );
      }
      verify = task.verify.map((v) => v.trim());
    }
    if (
      task.allowShrink !== undefined &&
      typeof task.allowShrink !== 'boolean' &&
      !Array.isArray(task.allowShrink)
    ) {
      throw new HttpError(400, 'task.allowShrink must be a boolean or a list of path globs');
    }
    const allowShrink = Array.isArray(task.allowShrink)
      ? validateOwns(task.allowShrink, 'task.allowShrink')
      : task.allowShrink;
    if (task.draft !== undefined && typeof task.draft !== 'boolean')
      throw new HttpError(400, 'task.draft must be boolean');
    if (task.resume !== undefined && typeof task.resume !== 'boolean')
      throw new HttpError(400, 'task.resume must be boolean');
    let modelTier;
    if (task.modelTier !== undefined && task.modelTier !== null && task.modelTier !== '') {
      if (typeof task.modelTier !== 'string' || !MODEL_TIER_IDS.includes(task.modelTier)) {
        throw new HttpError(400, `task.modelTier must be one of ${MODEL_TIER_IDS.join(', ')}`);
      }
      guardOptIn(task.modelTier, { explicit: true });
      modelTier = task.modelTier;
    }
    return {
      kind: 'llm',
      brief,
      verify,
      ...(task.draft === true ? { draft: true } : {}),
      ...(task.resume === false ? { resume: false } : {}),
      ...(allowShrink === true || (Array.isArray(allowShrink) && allowShrink.length)
        ? { allowShrink }
        : {}),
      ...(modelTier ? { modelTier } : {}),
    };
  }
  if (!Array.isArray(task.ops) || task.ops.length < 1 || task.ops.length > MAX_OPS)
    throw new HttpError(400, `task.ops must have 1-${MAX_OPS} entries`);
  let total = 0;
  const str = (v, name) => {
    if (typeof v !== 'string') throw new HttpError(400, `task op ${name} must be a string`);
    total += Buffer.byteLength(v, 'utf8');
    return v;
  };
  const ops = task.ops.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new HttpError(400, 'task op must be an object');
    if (allowDelete && raw.op === PREVIEW_DELETE_OP)
      return { op: PREVIEW_DELETE_OP, path: validateTaskPath(raw.path) };
    if (!TASK_OPS.includes(raw.op))
      throw new HttpError(400, `task op must be one of ${TASK_OPS.join(', ')}`);
    const path = validateTaskPath(raw.path);
    if (raw.op === 'fetch') return validateFetchOp(raw, path);
    if (raw.op === 'append-line') return { op: 'append-line', path, line: str(raw.line, 'line') };
    if (raw.op === 'write') {
      if (raw.allowShrink !== undefined && typeof raw.allowShrink !== 'boolean')
        throw new HttpError(400, 'write op allowShrink must be boolean');
      const content = str(raw.content, 'content');
      if (raw.allowShrink !== true && isPlaceholderContent(content)) {
        throw new HttpError(
          400,
          `write op content for ${path} is a placeholder (${JSON.stringify(content.trim().slice(0, 40))}); send the full file or a replace op, or set allowShrink: true if that is intended`,
        );
      }
      return {
        op: 'write',
        path,
        content,
        ...(raw.allowShrink === true ? { allowShrink: true } : {}),
      };
    }
    const out = {
      op: 'replace',
      path,
      find: str(raw.find, 'find'),
      replace: str(raw.replace, 'replace'),
    };
    if (!out.find) throw new HttpError(400, 'replace op needs a non-empty find');
    if (raw.all !== undefined) {
      if (typeof raw.all !== 'boolean') throw new HttpError(400, 'replace op all must be boolean');
      out.all = raw.all;
    }
    return out;
  });
  if (total > MAX_TASK_CONTENT) throw new HttpError(400, 'task content exceeds 64 KiB');
  if (task.draft !== undefined && typeof task.draft !== 'boolean')
    throw new HttpError(400, 'task.draft must be boolean');
  return { kind: 'edit', ops, ...(task.draft === true ? { draft: true } : {}) };
}

// ---------------------------------------------------------------- `fetch` op: binary media (plan WR15, PRD S4)
// Shape in a brief: `{op: "fetch", path: "site/media/<file>", url: "https://…", sha256?: "<64 hex>"}`,
// or, instead of `url`, `{sharepoint: {drive_id, item_id}}` when the tenant runner policy lists
// `fetchSources: ["sharepoint"]` (off when the key is absent). SharePoint bytes come from the tenant's
// mcp-sharepoint `sharepoint_download_file`, called as the brief's tenant through the governed gateway
// (tenant JWT; the gateway sets X-Axle-Tenant and the signature). When the spoke agent files the brief
// during a user's turn, `X-Axle-Actor` (the Entra object id the gateway already forwards) is copied onto
// the fetch op and sent on that call, so the user's own ACL applies. A hub-agent turn sends the exact
// actor `hub-agent`, the audit line, and a fetch grant for this op's drive, item, and media path.
// Those calls stay on the spoke's app-only Entra application. The grant is not a general download.
// The brief cannot name an actor.
// No sharing link is created or followed, and no openSites bypass is added.
// Where: the Control API downloads at brief time (Runners.create), before a record or Job exists, so every refusal
// (type, size, digest, address, opt-in, drive) answers the briefing agent synchronously with the reason; it uploads
// the bytes to the target repository through the GitHub blob API (base64) and stores only `{blob, size, contentType,
// sha256, host}` on the task. The runner fetches that blob by sha from GitHub and commits it, so the PR tree entry
// is the same content-addressed blob. The URL (a Drive or SharePoint link may carry a pre-signed token), the
// drive and item ids, and the bytes never reach Postgres, the claim, the audit or a log; the audit carries the
// host and the size.
// Egress: the download leaves from the platform namespace, whose NetworkPolicy baseline is public internet on 443
// minus private, link-local and CGNAT ranges (charts/axle-platform platformNetwork.egress.internet; the hub has no
// FQDN egress proxy). The guard below applies the same rule at the application layer before connecting and on
// every redirect hop: https on the default port only, no credentials in the URL, no cluster-internal names, and
// every resolved address public.
export const MEDIA_PREFIX = 'site/media/';
export const MAX_FETCH_BYTES = 10 * 1024 * 1024;
export const MAX_FETCH_TOTAL = 30 * 1024 * 1024;
// Tenant runner opt-in for a fetch source other than an https URL. Default is none (RUNNER_TENANT_REPOS fetchSources).
export const FETCH_SOURCES = Object.freeze(['sharepoint']);
const SHAREPOINT_HOST = 'sharepoint';
const SHAREPOINT_LIST_SITES = 'sharepoint_list_sites';
const SHAREPOINT_LIST_DRIVES = 'sharepoint_list_drives';
const SHAREPOINT_DOWNLOAD = 'sharepoint_download_file';
export const MAX_FETCH_URL = 2048;
export const MAX_FETCH_REDIRECTS = 5;
export const FETCH_TIMEOUT_MS = 60_000;
export const FETCH_TYPES_TEXT = 'image/*, application/pdf, font/*';

// Extension -> the types a file with it may hold. SVG is left out on purpose: it is script-capable markup, not a
// sniffable binary; an SVG goes through a reviewed `write` op as text.
const MEDIA_EXT = {
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  avif: ['image/avif'],
  ico: ['image/x-icon', 'image/vnd.microsoft.icon'],
  bmp: ['image/bmp'],
  tif: ['image/tiff'],
  tiff: ['image/tiff'],
  heic: ['image/heic'],
  heif: ['image/heif'],
  pdf: ['application/pdf'],
  woff: ['font/woff'],
  woff2: ['font/woff2'],
  ttf: ['font/ttf', 'font/sfnt'],
  otf: ['font/otf', 'font/sfnt'],
  ttc: ['font/collection'],
};

// Magic bytes of the common types: a declared type in this table must match; octet-stream is accepted only when
// one of these identifies the bytes.
const at = (buf, off, bytes) =>
  buf.length >= off + bytes.length && bytes.every((b, i) => buf[off + i] === b);
const ascii = (s) => [...Buffer.from(s, 'latin1')];
const SNIFF = [
  ['image/png', (b) => at(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['image/jpeg', (b) => at(b, 0, [0xff, 0xd8, 0xff])],
  ['image/gif', (b) => at(b, 0, ascii('GIF87a')) || at(b, 0, ascii('GIF89a'))],
  ['image/webp', (b) => at(b, 0, ascii('RIFF')) && at(b, 8, ascii('WEBP'))],
  [
    'image/avif',
    (b) => at(b, 4, ascii('ftyp')) && (at(b, 8, ascii('avif')) || at(b, 8, ascii('avis'))),
  ],
  [
    'image/heic',
    (b) =>
      at(b, 4, ascii('ftyp')) && ['heic', 'heix', 'mif1', 'msf1'].some((t) => at(b, 8, ascii(t))),
  ],
  ['image/x-icon', (b) => at(b, 0, [0, 0, 1, 0])],
  ['image/bmp', (b) => at(b, 0, ascii('BM'))],
  ['image/tiff', (b) => at(b, 0, [0x49, 0x49, 0x2a, 0]) || at(b, 0, [0x4d, 0x4d, 0, 0x2a])],
  ['application/pdf', (b) => at(b, 0, ascii('%PDF-'))],
  ['font/woff', (b) => at(b, 0, ascii('wOFF'))],
  ['font/woff2', (b) => at(b, 0, ascii('wOF2'))],
  ['font/ttf', (b) => at(b, 0, [0, 1, 0, 0]) || at(b, 0, ascii('true'))],
  ['font/otf', (b) => at(b, 0, ascii('OTTO'))],
  ['font/collection', (b) => at(b, 0, ascii('ttcf'))],
];
const ALIASES = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/heif': 'image/heic',
  'font/sfnt': 'font/ttf',
  'application/x-font-ttf': 'font/ttf',
  'application/font-woff': 'font/woff',
  'application/x-font-otf': 'font/otf',
};
const canon = (t) => ALIASES[t] || t;
export function sniffMediaType(buf) {
  for (const [type, test] of SNIFF) if (test(buf)) return type;
  return null;
}

function mediaExt(path) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(path.slice(path.lastIndexOf('/') + 1));
  return m ? m[1].toLowerCase() : '';
}

/** A SharePoint id, never a URL, path, or sharing link. */
function sharePointId(value, name) {
  if (typeof value !== 'string')
    throw new HttpError(400, `fetch op sharepoint ${name} must be a string`);
  const id = value.trim();
  if (id.length < 1 || id.length > 512)
    throw new HttpError(400, `fetch op sharepoint ${name} must be 1-512 chars`);
  if (
    /[\s\\/]/.test(id) ||
    id.includes('://') ||
    id.includes('?') ||
    id.includes('#') ||
    /^https?:/i.test(id)
  ) {
    throw new HttpError(400, `fetch op sharepoint ${name} must be an id, not a url or path`);
  }
  return id;
}

function validateSharePointRef(raw) {
  const sp = raw.sharepoint;
  if (!sp || typeof sp !== 'object' || Array.isArray(sp))
    throw new HttpError(400, 'fetch op sharepoint must be {drive_id, item_id}');
  for (const key of Object.keys(sp)) {
    if (key !== 'drive_id' && key !== 'item_id')
      throw new HttpError(
        400,
        `fetch op sharepoint accepts drive_id and item_id only (no ${key}; sharing links are not a source)`,
      );
  }
  return {
    drive_id: sharePointId(sp.drive_id, 'drive_id'),
    item_id: sharePointId(sp.item_id, 'item_id'),
  };
}

/** Validate a brief's fetch op (sync, no network). `url` and `sharepoint` are alternatives. */
export function validateFetchOp(raw, path) {
  if (!path.startsWith(MEDIA_PREFIX) || path.length === MEDIA_PREFIX.length)
    throw new HttpError(400, `fetch op path must be under ${MEDIA_PREFIX}**: ${path}`);
  const ext = mediaExt(path);
  if (!MEDIA_EXT[ext])
    throw new HttpError(
      400,
      `fetch op path needs a media file extension (${Object.keys(MEDIA_EXT).join(', ')}; svg goes through a write op): ${path}`,
    );
  const hasUrl = raw.url != null;
  const hasSharePoint = raw.sharepoint != null;
  if (hasUrl === hasSharePoint)
    throw new HttpError(400, 'fetch op needs a url or sharepoint {drive_id, item_id}, not both');
  let sha256 = null;
  if (raw.sha256 !== undefined && raw.sha256 !== null) {
    if (typeof raw.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(raw.sha256))
      throw new HttpError(400, 'fetch op sha256 must be 64 hex chars');
    sha256 = raw.sha256.toLowerCase();
  }
  if (hasSharePoint)
    return {
      op: 'fetch',
      path,
      sharepoint: validateSharePointRef(raw),
      ...(sha256 ? { sha256 } : {}),
    };
  if (typeof raw.url !== 'string' || raw.url.length > MAX_FETCH_URL)
    throw new HttpError(400, `fetch op url must be an https URL of at most ${MAX_FETCH_URL} chars`);
  checkFetchUrl(raw.url, 400);
  return { op: 'fetch', path, url: raw.url, ...(sha256 ? { sha256 } : {}) };
}

/** Parse and shape-check a fetch URL (every hop): https, default port, no credentials. */
function checkFetchUrl(raw, status = 400) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(status, 'fetch op url must be an https URL');
  }
  if (u.protocol !== 'https:')
    throw new HttpError(status, `fetch op url must be https (got ${u.protocol.replace(/:$/, '')})`);
  if (u.username || u.password)
    throw new HttpError(status, 'fetch op url must not carry credentials');
  if (u.port && u.port !== '443')
    throw new HttpError(
      status,
      `fetch op url must use the default https port (the hub egress allows 443 only), not ${u.port}`,
    );
  return u;
}

// The platform egress baseline's except list, plus loopback, unspecified, multicast and the IPv6 local ranges.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
])
  PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
])
  PRIVATE.addSubnet(net, bits, 'ipv6');
export function isPrivateAddress(address) {
  let a = String(address)
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1];
  const fam = isIP(a);
  if (!fam) return true;
  return PRIVATE.check(a, fam === 4 ? 'ipv4' : 'ipv6');
}
const INTERNAL_HOST_RE =
  /(^|\.)(localhost|local|internal|svc|cluster\.local|home\.arpa|localdomain)$/i;

async function checkFetchHost(hostname, lookup) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const egress = 'the hub egress allows public internet on 443 only';
  if (isIP(host)) {
    if (isPrivateAddress(host))
      throw new HttpError(403, `fetch op url points at a private address (${egress})`);
    return;
  }
  if (INTERNAL_HOST_RE.test(host) || !host.includes('.'))
    throw new HttpError(403, `fetch op host ${host} is cluster-internal (${egress})`);
  let addrs;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new HttpError(422, `fetch op host ${host} does not resolve`);
  }
  if (!Array.isArray(addrs) || !addrs.length)
    throw new HttpError(422, `fetch op host ${host} does not resolve`);
  if (addrs.some((a) => isPrivateAddress(a.address)))
    throw new HttpError(403, `fetch op host ${host} resolves to a private address (${egress})`);
}

function assertDeclaredMediaType(declared, host) {
  const allowedFamily =
    /^image\/[a-z0-9.+-]+$/.test(declared) ||
    declared === 'application/pdf' ||
    /^font\/[a-z0-9.+-]+$/.test(declared);
  if (declared !== 'application/octet-stream' && (!allowedFamily || declared === 'image/svg+xml')) {
    throw new HttpError(
      415,
      `fetch from ${host} answered ${declared || 'no content type'}; allowed: ${FETCH_TYPES_TEXT} (not svg)`,
    );
  }
}

/** Shared checks for URL and SharePoint bytes: declared type, magic bytes, extension, optional sha256. */
function checkMediaBytes({ bytes, declared, path, sha256 = null, host }) {
  assertDeclaredMediaType(declared, host);
  if (!bytes.length) throw new HttpError(422, `fetch from ${host} returned an empty body`);
  const sniffed = sniffMediaType(bytes);
  let contentType = declared;
  if (declared === 'application/octet-stream') {
    if (!sniffed)
      throw new HttpError(
        415,
        `fetch from ${host} answered application/octet-stream and the bytes are not a known ${FETCH_TYPES_TEXT} format`,
      );
    contentType = sniffed;
  } else if (SNIFF.some(([t]) => t === declared) && sniffed !== declared) {
    throw new HttpError(
      415,
      `fetch from ${host}: the bytes do not match ${declared}${sniffed ? ` (they look like ${sniffed})` : ''}`,
    );
  } else if (
    !SNIFF.some(([t]) => t === declared) &&
    /^\s*</.test(bytes.subarray(0, 256).toString('latin1'))
  ) {
    throw new HttpError(415, `fetch from ${host}: ${declared} body looks like markup`);
  }
  const ext = mediaExt(path);
  if (!(MEDIA_EXT[ext] || []).map(canon).includes(contentType))
    throw new HttpError(
      415,
      `fetch from ${host} is ${contentType}, which does not fit the extension .${ext} of ${path}`,
    );
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (sha256 && digest !== sha256)
    throw new HttpError(422, `fetch from ${host}: sha256 mismatch for ${path} (got ${digest})`);
  return { bytes, contentType, sha256: digest, host };
}

/**
 * Download one fetch op's URL within `maxBytes` (streamed; the connection is aborted as soon as the body passes the
 * cap) and check it: allowed type, magic bytes for the common types, extension of `path`, optional sha256.
 * Returns `{ bytes, contentType, sha256, host }` (`host` is the final hop's). `limitText` names the cap in errors.
 * Pass `bytes` + `declared` + `host` (no `url`) to run the same checks on bytes already in hand (SharePoint).
 */
export async function fetchMedia({
  url,
  path,
  sha256 = null,
  maxBytes = MAX_FETCH_BYTES,
  limitText = '10 MiB per file',
  fetchImpl = fetch,
  lookup = dnsLookup,
  timeoutMs = FETCH_TIMEOUT_MS,
  bytes = null,
  declared = null,
  host = null,
}) {
  if (bytes) {
    if (bytes.length > maxBytes)
      throw new HttpError(
        413,
        `fetch from ${host || SHAREPOINT_HOST} passed ${maxBytes} bytes; the cap is ${limitText}`,
      );
    return checkMediaBytes({
      bytes,
      declared: canon(
        String(declared || '')
          .split(';')[0]
          .trim()
          .toLowerCase(),
      ),
      path,
      sha256,
      host: host || SHAREPOINT_HOST,
    });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    let res;
    let u;
    for (let hop = 0; ; hop++) {
      u = checkFetchUrl(current, 400);
      await checkFetchHost(u.hostname, lookup);
      try {
        res = await fetchImpl(u.href, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            accept: 'image/*, application/pdf, font/*;q=0.9, */*;q=0.1',
            'user-agent': 'axle-control-api-media',
          },
        });
      } catch (err) {
        throw new HttpError(
          422,
          `fetch from ${u.hostname} failed (${controller.signal.aborted ? 'timed out' : err.code || err.cause?.code || 'network error'})`,
        );
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        res.body?.cancel().catch(() => {});
        if (hop >= MAX_FETCH_REDIRECTS)
          throw new HttpError(
            422,
            `fetch from ${u.hostname}: more than ${MAX_FETCH_REDIRECTS} redirects`,
          );
        current = new URL(res.headers.get('location'), u).href;
        continue;
      }
      break;
    }
    const host = u.hostname;
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new HttpError(422, `fetch answered HTTP ${res.status} from ${host}`);
    }
    const declared = canon(
      String(res.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase(),
    );
    try {
      assertDeclaredMediaType(declared, host);
    } catch (err) {
      res.body?.cancel().catch(() => {});
      throw err;
    }
    const length = Number(res.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
      res.body?.cancel().catch(() => {});
      controller.abort();
      throw new HttpError(413, `fetch from ${host} is ${length} bytes; the cap is ${limitText}`);
    }
    const chunks = [];
    let total = 0;
    const reader = res.body ? res.body.getReader() : null;
    while (reader) {
      let step;
      try {
        step = await reader.read();
      } catch {
        throw new HttpError(
          422,
          `fetch from ${host} failed while reading (${controller.signal.aborted ? 'timed out' : 'stream error'})`,
        );
      }
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        controller.abort();
        throw new HttpError(
          413,
          `fetch from ${host} passed ${maxBytes} bytes; the cap is ${limitText}`,
        );
      }
      chunks.push(Buffer.from(step.value));
    }
    const bytes = Buffer.concat(chunks, total);
    return checkMediaBytes({ bytes, declared, path, sha256, host });
  } finally {
    clearTimeout(timer);
  }
}

function mapSharePointError(err) {
  if (err instanceof HttpError) throw err;
  const msg = String(err?.message || 'sharepoint call failed')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
  if (
    /gateway 403|policy_denied|not on the allowlist|belongs to a site|no Microsoft user|stays closed|OneDrive|not a drive of tenant/i.test(
      msg,
    )
  ) {
    throw new HttpError(403, `sharepoint fetch refused: ${msg}`);
  }
  throw new HttpError(422, `sharepoint fetch failed: ${msg}`);
}

async function sharePointCall(client, slug, name, args, actor = '', hub = null) {
  const opts = {};
  if (actor) opts.actor = actor;
  if (actor === ACTOR && hub?.audit) opts.hubAgentAudit = hub.audit;
  if (actor === ACTOR && hub?.fetch) opts.hubAgentFetch = hub.fetch;
  let out;
  try {
    out = await client.call(slug, name, args, opts);
  } catch (err) {
    mapSharePointError(err);
  }
  if (typeof out !== 'string') throw new HttpError(422, `${name} did not answer text`);
  return out;
}

/** Ids printed by sharepoint_list_sites / sharepoint_list_drives (`id=<id>`). URLs in the same line are not followed. */
function sharePointIds(text) {
  const ids = [];
  for (const line of String(text).split('\n')) {
    const m = /(?:^|\s)id=([^\s]+)/.exec(line);
    if (m && m[1] !== '?') ids.push(m[1]);
  }
  return { ids, truncated: /truncated:/i.test(text) };
}

/**
 * The site id of `driveId` as this tenant's mcp-sharepoint lists it. A drive that is not in the list
 * (another tenant's library, a personal drive the app cannot see) is refused before any download.
 */
async function resolveSharePointSite(client, slug, driveId, actor = '') {
  const sites = sharePointIds(await sharePointCall(client, slug, SHAREPOINT_LIST_SITES, {}, actor));
  if (!sites.ids.length)
    throw new HttpError(
      403,
      `sharepoint fetch: tenant ${slug} has no SharePoint site, so drive ${driveId} is refused`,
    );
  let truncated = sites.truncated || sites.ids.length > 100;
  for (const siteId of sites.ids.slice(0, 100)) {
    const drives = sharePointIds(
      await sharePointCall(client, slug, SHAREPOINT_LIST_DRIVES, { site_id: siteId }, actor),
    );
    if (drives.truncated) truncated = true;
    if (drives.ids.includes(driveId)) return siteId;
  }
  if (truncated)
    throw new HttpError(
      422,
      `sharepoint fetch: could not confirm drive ${driveId} belongs to tenant ${slug} (the site or drive list was truncated)`,
    );
  throw new HttpError(403, `sharepoint fetch: drive ${driveId} is not a drive of tenant ${slug}`);
}

/** `sharepoint_download_file` text (`contentType=… size=…` / `encoding=base64|utf-8` / `---`) into bytes, capped. */
function sharePointFileBytes(text, { maxBytes, limitText }) {
  const raw = String(text);
  const at = raw.indexOf('\n---\n');
  if (at < 0) throw new HttpError(422, 'sharepoint download answer has no file body');
  const head = raw.slice(0, at);
  const body = raw.slice(at + 5);
  const ct = /^contentType=(\S+)/.exec(head);
  const sizeM = /\ssize=(\d+)/.exec(head);
  const enc = /encoding=(base64|utf-8)/.exec(head);
  if (!ct || !enc)
    throw new HttpError(422, 'sharepoint download answer is missing contentType or encoding');
  const declared = canon(ct[1].split(';')[0].toLowerCase());
  const size = sizeM ? Number(sizeM[1]) : null;
  if (size != null && size > maxBytes)
    throw new HttpError(
      413,
      `fetch from ${SHAREPOINT_HOST} is ${size} bytes; the cap is ${limitText}`,
    );
  let bytes;
  if (enc[1] === 'base64') {
    const compact = body.replace(/\s+/g, '');
    if (compact && !/^[A-Za-z0-9+/]*={0,2}$/.test(compact))
      throw new HttpError(422, 'sharepoint download base64 is not valid');
    const pad = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
    if (Math.floor((compact.length * 3) / 4) - pad > maxBytes)
      throw new HttpError(
        413,
        `fetch from ${SHAREPOINT_HOST} passed ${maxBytes} bytes; the cap is ${limitText}`,
      );
    bytes = Buffer.from(compact, 'base64');
  } else {
    bytes = Buffer.from(body, 'utf8');
  }
  if (bytes.length > maxBytes)
    throw new HttpError(
      413,
      `fetch from ${SHAREPOINT_HOST} passed ${maxBytes} bytes; the cap is ${limitText}`,
    );
  return { bytes, declared };
}

/**
 * Download one SharePoint item as the brief's tenant. Calls only list_sites, list_drives and
 * sharepoint_download_file. Never sharepoint_create_link, and never an https URL from the tool text.
 */
export async function fetchSharePointMedia({
  client,
  slug,
  driveId,
  itemId,
  path,
  sha256 = null,
  maxBytes = MAX_FETCH_BYTES,
  limitText = '10 MiB per file',
  siteId = null,
  actor = '',
  audit = '',
}) {
  if (typeof client?.call !== 'function')
    throw new HttpError(503, 'sharepoint fetch needs the governed gateway tenant JWT');
  const site = siteId || (await resolveSharePointSite(client, slug, driveId, actor));
  let hub = null;
  if (actor === ACTOR) {
    const fetchGrant = encodeFetchGrants([{ path, driveId, itemId }]);
    const line = typeof audit === 'string' ? audit.trim() : '';
    if (!fetchGrant || !/^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/.test(line)) {
      throw new HttpError(
        403,
        'hub agent fetch requires the audit line Hub agent (<name>) for <person> and a named media file',
      );
    }
    hub = { audit: line, fetch: fetchGrant };
  }
  let text;
  try {
    text = await sharePointCall(
      client,
      slug,
      SHAREPOINT_DOWNLOAD,
      { site_id: site, drive_id: driveId, item_id: itemId },
      actor,
      hub,
    );
  } catch (err) {
    mapSharePointError(err);
  }
  const file = sharePointFileBytes(text, { maxBytes, limitText });
  return fetchMedia({
    path,
    sha256,
    maxBytes,
    limitText,
    bytes: file.bytes,
    declared: file.declared,
    host: SHAREPOINT_HOST,
  });
}

/**
 * Per-repository task policy (RUNNER_REPO_POLICIES, JSON
 * `{ "owner/repo": { paths: [globs], ops?: [ops], principals?: [hub|hub-agent|tenant|human], draft?: bool, requireSources?: bool } }`):
 * a repository with a policy accepts only ops whose path matches one of `paths` and whose kind is in
 * `ops`; a repository without one accepts every op (the fleet, packs and platform repos, whose
 * hard-limit paths are guarded by the reviewer and CI instead). The docs repo is limited to
 * `write` on `wiki/**` (guide section 13). `principals` narrows who the policy binds (default: every
 * principal kind); with `principals: [hub-agent]` the hub token stays unrestricted while personas are
 * held to the paths: the planning-PR class (`docs/plan/**`, `docs/prd/**`, `docs/status/**` in the
 * platform repo, ADR-006 Stage 1). `draft: true` opens the PR as a draft (a human marks it ready);
 * `requireSources: true` refuses a brief whose body cites no source (sources.js) before a Job exists.
 * `readyPaths: [globs]` lets the briefing persona mark such a draft ready itself once every changed
 * file is under them (Runners.markReady; the spoke project workflow's PRDs and plans, merge class a).
 * A readyPath glob that names workflow files is refused: those drafts stay for a human to mark ready.
 */
const WORKFLOW_DIR = '.github/workflows/';

/** A policy glob that names workflow files. A catch-all `**` does not. */
export function globNamesWorkflow(glob) {
  const g = String(glob || '');
  return (
    g === `${WORKFLOW_DIR}**` ||
    g === `${WORKFLOW_DIR}*` ||
    g === '.github/**' ||
    g.startsWith(WORKFLOW_DIR)
  );
}

/** True for the `.github/workflows` directory and files under it. */
export function isWorkflowPath(filePath) {
  const p = String(filePath || '');
  return p === '.github/workflows' || p.startsWith(WORKFLOW_DIR);
}

/**
 * Permissions for the repo-scoped installation token minted at claim.
 * `workflows: write` is added only when the policy that binds this requester
 * lists a workflow glob and the task may change those files (an edit op under
 * `.github/workflows/`, or an llm task whose diff is not known yet). A non-empty
 * card OWNS list that does not name a workflow file narrows that llm task: the
 * token does not request `workflows: write`. Empty OWNS is no narrowing. An unbound
 * principal and a policy whose only glob is `**` do not get it. Site provisioning
 * still commits workflow files with the App token. upgradePublishedWorkflow still
 * leaves a hand-edited publish.yml alone. That skip is not an environment switch.
 */
export function runnerGithubPermissions(task, policy, owns) {
  const permissions = { contents: 'write', pull_requests: 'write', metadata: 'read' };
  if (!policy || !Array.isArray(policy.paths) || !policy.paths.some(globNamesWorkflow))
    return permissions;
  const editTouches =
    task?.kind === 'edit' &&
    Array.isArray(task.ops) &&
    task.ops.some((op) => isWorkflowPath(op?.path));
  const ownsList = Array.isArray(owns) ? owns.map(String).filter(Boolean) : [];
  const ownsLeavesWorkflows = ownsList.length > 0 && !ownsList.some((g) => globNamesWorkflow(g));
  if (editTouches || (task?.kind === 'llm' && !ownsLeavesWorkflows))
    permissions.workflows = 'write';
  return permissions;
}

/**
 * Sanitized claim-mint failure. Status only: the GitHub body is not copied,
 * and no token is included.
 */
export function classifyRunnerMintError(err) {
  const status =
    Number(err?.status) || Number(String(err?.message || '').match(/->\s(\d{3})/)?.[1] || 0);
  if (status === 422) {
    return 'GitHub refused the runner token (422): the App or its installation has not granted a requested permission. A task whose scope includes workflow files needs workflows:write accepted on the installation. An ordinary code scope does not request it. No token was issued.';
  }
  if (status === 401 || status === 403)
    return 'GitHub refused the runner token. No token was issued.';
  return 'GitHub could not mint the runner token. No token was issued.';
}

/** Review stays on when an edit touches a workflow file, or an llm brief is bound by a workflow glob. */
export function reviewForcedForWorkflow(task, policy) {
  if (
    task?.kind === 'edit' &&
    Array.isArray(task.ops) &&
    task.ops.some((op) => isWorkflowPath(op?.path))
  )
    return true;
  if (
    task?.kind === 'llm' &&
    policy &&
    Array.isArray(policy.paths) &&
    policy.paths.some(globNamesWorkflow)
  )
    return true;
  return false;
}

export function parseRepoPolicies(raw) {
  if (!raw) return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('RUNNER_REPO_POLICIES must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('RUNNER_REPO_POLICIES must be a JSON object');
  const out = {};
  for (const [repo, pol] of Object.entries(obj)) {
    if (!REPO_RE.test(repo)) throw new Error(`RUNNER_REPO_POLICIES: bad repo ${repo}`);
    const paths = Array.isArray(pol?.paths) ? pol.paths.map(String).filter(Boolean) : [];
    const ops = Array.isArray(pol?.ops)
      ? pol.ops.map(String).filter((o) => TASK_OPS.includes(o))
      : [...DEFAULT_POLICY_OPS];
    if (!paths.length)
      throw new Error(`RUNNER_REPO_POLICIES: ${repo} needs at least one path glob`);
    const principals = Array.isArray(pol?.principals)
      ? pol.principals.map(String)
      : [...POLICY_PRINCIPALS];
    for (const p of principals)
      if (!POLICY_PRINCIPAL_KINDS.includes(p))
        throw new Error(
          `RUNNER_REPO_POLICIES: ${repo} principals must be among ${POLICY_PRINCIPAL_KINDS.join(', ')}`,
        );
    if (!principals.length)
      throw new Error(`RUNNER_REPO_POLICIES: ${repo} principals must not be empty`);
    // readyPaths (optional): a draft PR whose every changed file is under these globs (and the policy paths) may be
    // marked ready by the persona that briefed it, POST /api/runners/:id/ready (project-loop PRDs and plans).
    const runnerProfile = parseRunnerProfile(pol?.runnerProfile, `RUNNER_REPO_POLICIES: ${repo}`);
    const readyPaths = Array.isArray(pol?.readyPaths)
      ? pol.readyPaths.map(String).filter(Boolean)
      : [];
    for (const g of readyPaths) {
      if (globNamesWorkflow(g))
        throw new Error(
          `RUNNER_REPO_POLICIES: ${repo} readyPaths must not name workflow files (${g})`,
        );
    }
    out[repo] = {
      paths,
      ops,
      principals,
      draft: pol?.draft === true,
      requireSources: pol?.requireSources === true,
      ...(readyPaths.length ? { readyPaths } : {}),
      ...(runnerProfile ? { runnerProfile } : {}),
    };
  }
  return out;
}

/**
 * Apply the repository's policy to a validated task for a principal kind. Returns the task, with
 * `draft: true` added when the policy asks for draft PRs; the caller checks `requireSources`
 * against the PR body (`policyRequiresSources`). A policy whose `principals` exclude the caller's
 * kind does not bind it (the hub token on the planning-PR class).
 */
export function enforceRepoPolicy(
  repo,
  task,
  policies = {},
  { principalKind = 'hub-agent', source = 'RUNNER_REPO_POLICIES' } = {},
) {
  const pol = policyFor(repo, policies, principalKind);
  if (task.kind === 'llm') {
    // No ops to check up front. The policy paths ride on the task. create() refuses card OWNS that are
    // not inside those paths before a row or a Job exists. A diff that still lands outside them is refused
    // by the runner after the coder runs (services/runner/src/llm.mjs). null means the whole repository.
    // runners.policyFailClosed refuses that null on an llm pull request before a row exists.
    const paths = pol ? [...pol.paths] : null;
    return { ...task, paths, ...(pol?.draft ? { draft: true } : {}) };
  }
  if (!pol) return task;
  for (const op of task.ops) {
    // A preview delete is a write to the tree: the policy's write op authorizes it (no fleet policy names delete).
    const needs = op.op === PREVIEW_DELETE_OP ? 'write' : op.op;
    if (!pol.ops.includes(needs))
      throw new HttpError(403, `repo ${repo} accepts only ${pol.ops.join(', ')} ops (${source})`);
    if (!matchesAny(op.path, pol.paths))
      throw new HttpError(
        403,
        `repo ${repo} accepts edits under ${pol.paths.join(', ')} only (${source}): ${op.path}`,
      );
  }
  return pol.draft ? { ...task, draft: true } : task;
}

/**
 * Secure software factory phase 1 (F10). When `enabled` (chart `runners.forceDraft`,
 * env `RUNNER_FORCE_DRAFT`, default off), an llm task that opens a pull request
 * carries `draft: true` whatever the binding policy's `draft` value. The claim
 * reads that bit. `pullRequest: false` is the preview path and is left alone.
 * A task the policy, or the hub route, already marked draft is not counted:
 * `forcedDraft` is set only when this flag is what adds the bit, and only when
 * the run will open a pull request. An existing-head update still carries
 * `draft: true` on the claim, and the runner leaves that pull request's draft
 * state as it is (`existingHead` skips the convert). Edit tasks are unchanged.
 * This does not widen `RUNNER_REPO_POLICIES` or the GitHub token.
 */
export function applyForceDraft(input, { enabled = false } = {}) {
  if (!enabled || !input || input.pullRequest === false) return input;
  const task = input.task;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!task || task.kind !== 'llm') return input;
  if (task.draft === true) return input;
  const next = { ...task, draft: true };
  if (!task.existingHead) next.forcedDraft = true;
  return { ...input, task: next };
}

/**
 * Secure software factory phase 2 (F9). When `enabled` (chart
 * `runners.policyFailClosed`, env `RUNNER_POLICY_FAIL_CLOSED`, default off),
 * an llm task that opens a pull request must carry the binding policy's path
 * list. `paths: null` is the whole repository and is refused before a row or
 * a Job. Card OWNS are checked against that list in `create` and can only
 * narrow it: a glob outside the policy is 403, and an empty OWNS list means
 * the policy paths. `pullRequest: false` is the preview path. Edit tasks are
 * unchanged. This does not widen `RUNNER_REPO_POLICIES` or the GitHub token.
 * `runners_create` (route `hub`) already refuses a repo whose policy does not
 * name `human`, before this check.
 */
export function codingPolicyUnbound(input, { enabled = false } = {}) {
  if (enabled !== true || !input || input.pullRequest === false) return false;
  const task = input.task;
  if (task?.kind !== 'llm') return false;
  return !Array.isArray(task.paths);
}

/** The policy that binds `principalKind` on `repo`, or null. */
export function policyFor(repo, policies = {}, principalKind = 'hub-agent') {
  const pol = policies[repo];
  if (!pol) return null;
  const principals =
    Array.isArray(pol.principals) && pol.principals.length ? pol.principals : POLICY_PRINCIPALS;
  return principals.includes(principalKind) ? pol : null;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** The branch that publishes a tenant's dev site. One branch per spoke, shared by dev-site briefs. */
export function previewBranch(slug) {
  return `site-preview/${slug}`;
}

/** Tenant slug named by `site-preview/<slug>`, or null when `branch` is not that ref. */
export function slugFromPreviewBranch(branch) {
  if (typeof branch !== 'string' || !branch.startsWith('site-preview/')) return null;
  const slug = branch.slice('site-preview/'.length);
  if (!SLUG_RE.test(slug) || previewBranch(slug) !== branch) return null;
  return slug;
}

/**
 * `pullRequest: false` commits straight to `site-preview/<slug>` and does not open a pull request.
 * Allowed only on that tenant's content repository (the first RUNNER_TENANT_REPOS entry).
 * `main`, tags, and every other branch stay on the pull-request path. The GitHub token is unchanged:
 * this is an allowlist on the brief, not a wider permission.
 */
export function assertDirectPreviewBrief({ slug, repo, branch, contentRepo, pullRequest }) {
  if (pullRequest !== false) return;
  const expected = previewBranch(slug);
  if (
    !SLUG_RE.test(String(slug || '')) ||
    branch !== expected ||
    branch === 'main' ||
    String(branch).startsWith('refs/')
  ) {
    throw new HttpError(400, `pullRequest false is only allowed on branch ${expected}`);
  }
  if (!contentRepo || repo !== contentRepo) {
    throw new HttpError(
      400,
      `pullRequest false is only allowed on ${slug}'s content repository${contentRepo ? ` (${contentRepo})` : ''}`,
    );
  }
}

/** A file path the site_preview_push tool is allowed to name. `site/` alone is not a file. */
function previewOpPath(path) {
  return (
    typeof path === 'string' &&
    /^site\/.+$/.test(path) &&
    !path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  );
}

/** True when the body names a card, including a bare id or a non-string the parser will refuse. */
function dispatchNamesCard(body) {
  if (body.card != null && body.card !== '') return true;
  if (body.cardId != null && body.cardId !== '') return true;
  return false;
}

/**
 * True when the body is trying to be the spoke `site_preview_push` brief rather than `{ card }`.
 * A card-only body is not this shape. A body that names a card is not this shape either, even
 * when `branch` is `site-preview/<slug>`: that is a promote (or a card dispatch with extras),
 * not the cardless push. Hub and operator routes ignore the flag and still require a card.
 */
export function isSitePreviewPushBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (dispatchNamesCard(body)) return false;
  if (body.pullRequest === false) return true;
  return typeof body.branch === 'string' && body.branch.startsWith('site-preview/');
}

/**
 * The only cardless tenant dispatch. Matches the body `site_preview_push` posts:
 * `pullRequest: false`, branch exactly `site-preview/<slug>`, `task.kind: edit`, every op under `site/`.
 * No card, no review, no draft, no pull repair. Anything else is 400 and creates nothing.
 */
export function assertSitePreviewPushBody(body, { slug, contentRepo = null } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'dispatch requires a card');
  if ((body.card != null && body.card !== '') || (body.cardId != null && body.cardId !== ''))
    throw new HttpError(400, 'a site preview push does not take a card');
  if (body.pullRequest !== false)
    throw new HttpError(
      400,
      'a site preview push sets pullRequest false and opens no pull request',
    );
  if (body.review !== undefined && body.review !== false)
    throw new HttpError(400, 'a site preview push does not open a review');
  if (body.pull != null && body.pull !== '')
    throw new HttpError(400, 'a site preview push does not repair a pull request');
  const expected = previewBranch(slug);
  if (!SLUG_RE.test(String(slug || '')) || body.branch !== expected) {
    throw new HttpError(400, `pullRequest false is only allowed on branch ${expected}`);
  }
  if (body.base != null && body.base !== '' && body.base !== 'main')
    throw new HttpError(400, 'a site preview push bases on main');
  if (
    typeof body.repo === 'string' &&
    body.repo.trim() &&
    contentRepo &&
    body.repo.trim() !== contentRepo
  ) {
    throw new HttpError(
      400,
      `pullRequest false is only allowed on ${slug}'s content repository (${contentRepo})`,
    );
  }
  if (
    body.owns != null &&
    !(Array.isArray(body.owns) && body.owns.length === 0) &&
    !(Array.isArray(body.owns) && body.owns.every((glob) => previewOpPath(glob)))
  ) {
    throw new HttpError(400, 'a site preview push owns only paths under site/');
  }
  const task = body.task;
  const ops = task && task.kind === 'edit' && Array.isArray(task.ops) ? task.ops : null;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!ops || !ops.length)
    throw new HttpError(400, 'a site preview push is task.kind edit with ops under site/');
  if (task.draft === true)
    throw new HttpError(400, 'a site preview push does not open a draft pull request');
  for (const op of ops) {
    const path = op && typeof op === 'object' ? op.path : '';
    if (!previewOpPath(path))
      throw new HttpError(
        400,
        `a site preview push only edits files under site/: ${typeof path === 'string' && path ? path : '(missing path)'}`,
      );
  }
}

/**
 * RUNNER_TENANT_REPOS (plan C60): per tenant, the repositories a tenant token may brief runners against,
 * each with its own path globs and ops:
 *   `{ "<slug>": [ { "repo": "owner/<slug>-content", "paths": ["wiki/**", "datasets/**"], "ops": ["write"], "fetchSources": ["sharepoint"], "sourcePaths": ["site/**", ".github/CODEOWNERS"] }, ... ] }`
 * The first entry is the tenant's content repository (site releases, the default repo of a brief). The
 * legacy shape `{ "<slug>": "owner/repo" }` still parses: that one repo gets the defaults (RUNNER_TENANT_PATHS /
 * RUNNER_TENANT_OPS). An entry without `paths` (or `ops`) gets the defaults too. `fetchSources` is optional and
 * defaults to none: `sharepoint` is the only name, and a SharePoint `fetch` is refused without it.
 * `sourcePaths` is optional and only legal on the first entry (the content repository). Absent means
 * GET /api/tenants/:slug/source allows `site/**` and `.github/CODEOWNERS`. Present replaces that default.
 * `readyWhenGreen` is optional (lane D5): true marks a draft routine pull request ready once green.
 * `autoMerge` is optional (lane Q13): per-repo override ("off", {enabled: false}, [globs], or {paths, method?, waitSeconds?});
 * absent falls back to fleet-wide REVIEW_TENANT_AUTO_MERGE.
 * Returns `{ slug: [ { repo, paths, ops, fetchSources?, sourcePaths?, readyWhenGreen?, autoMerge? } ] }`.
 */
export function parseTenantPolicies(
  raw,
  { paths: defaultPaths = ['wiki/**'], ops: defaultOps = ['write'] } = {},
) {
  if (!raw) return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('RUNNER_TENANT_REPOS must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('RUNNER_TENANT_REPOS must be a JSON object');
  const out = {};
  for (const [slug, value] of Object.entries(obj)) {
    if (!SLUG_RE.test(slug)) throw new Error(`RUNNER_TENANT_REPOS: bad slug ${slug}`);
    const entries = typeof value === 'string' ? [{ repo: value }] : value;
    if (!Array.isArray(entries))
      throw new Error(
        `RUNNER_TENANT_REPOS: ${slug} must be "owner/repo" or a list of {repo, paths, ops}`,
      );
    if (!entries.length) throw new Error(`RUNNER_TENANT_REPOS: ${slug} needs at least one repo`);
    const list = [];
    for (const e of entries) {
      const repo = typeof e?.repo === 'string' ? e.repo.trim() : '';
      if (!REPO_RE.test(repo))
        throw new Error(
          `RUNNER_TENANT_REPOS: bad repo for ${slug} (each entry needs repo: owner/repo)${repo ? `: ${repo}` : ''}`,
        );
      if (list.some((x) => x.repo === repo))
        throw new Error(`RUNNER_TENANT_REPOS: ${slug} lists ${repo} twice`);
      const paths =
        e.paths === undefined
          ? [...defaultPaths]
          : Array.isArray(e.paths)
            ? e.paths
                .map(String)
                .map((p) => p.trim())
                .filter(Boolean)
            : [];
      if (!paths.length)
        throw new Error(`RUNNER_TENANT_REPOS: ${slug}/${repo} needs at least one path glob`);
      const ops =
        e.ops === undefined ? [...defaultOps] : Array.isArray(e.ops) ? e.ops.map(String) : [];
      if (!ops.length || ops.some((o) => !TASK_OPS.includes(o)))
        throw new Error(
          `RUNNER_TENANT_REPOS: ${slug}/${repo} ops must be among ${TASK_OPS.join(', ')}`,
        );
      const fetchSources = parseFetchSources(e.fetchSources, `${slug}/${repo}`);
      const sourcePaths = parseSourcePaths(e.sourcePaths, `RUNNER_TENANT_REPOS: ${slug}/${repo}`, {
        allowAppPaths: list.length > 0,
      });
      // Lane D5: a draft routine pull request on this repository is marked ready once green (reviews.js).
      if (e.readyWhenGreen !== undefined && typeof e.readyWhenGreen !== 'boolean')
        throw new Error(
          `RUNNER_TENANT_REPOS: ${slug}/${repo} readyWhenGreen must be true or false`,
        );
      const readyWhenGreen = e.readyWhenGreen === true;
      // Lane Q13: optional per-tenant auto-merge override for this repository (automerge.js / reviews.js).
      const autoMerge = parseTenantEntryAutoMerge(e.autoMerge, {
        where: `RUNNER_TENANT_REPOS: ${slug}/${repo}`,
      });
      // Issue #2419: optional spoke wiki-only reviewer persona for this repository (matching spoke `wiki.reviewer`).
      // Only valid on a repository whose allowed paths include wiki/**, and strictly scoped to wiki/**-only PRs.
      let wikiReviewer;
      if (e.wikiReviewer !== undefined) {
        if (typeof e.wikiReviewer !== 'string' || !PERSONA_RE.test(e.wikiReviewer)) {
          throw new Error(
            `RUNNER_TENANT_REPOS: ${slug}/${repo} wikiReviewer must be a valid persona id`,
          );
        }
        const allowsWiki =
          paths.some((p) => p === 'wiki/**' || p.startsWith('wiki/')) ||
          matchesAny('wiki/index.md', paths);
        if (!allowsWiki) {
          throw new Error(
            `RUNNER_TENANT_REPOS: ${slug}/${repo} wikiReviewer requires paths to allow wiki/**`,
          );
        }
        wikiReviewer = e.wikiReviewer;
      }
      const runnerProfile = parseRunnerProfile(
        e.runnerProfile,
        `RUNNER_TENANT_REPOS: ${slug}/${repo}`,
      );
      list.push({
        repo,
        paths,
        ops,
        ...(fetchSources.length ? { fetchSources } : {}),
        ...(sourcePaths ? { sourcePaths } : {}),
        ...(readyWhenGreen ? { readyWhenGreen } : {}),
        ...(autoMerge !== undefined ? { autoMerge } : {}),
        ...(wikiReviewer ? { wikiReviewer } : {}),
        ...(runnerProfile ? { runnerProfile } : {}),
      });
    }
    out[slug] = list;
  }
  return out;
}

function parseFetchSources(raw, where) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw))
    throw new Error(`RUNNER_TENANT_REPOS: ${where} fetchSources must be a list`);
  const out = [];
  for (const item of raw) {
    const name = String(item ?? '').trim();
    if (!name) continue;
    if (!FETCH_SOURCES.includes(name))
      throw new Error(
        `RUNNER_TENANT_REPOS: ${where} fetchSources must be among ${FETCH_SOURCES.join(', ')}`,
      );
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** `{ "<slug>": "owner/repo" }`: each tenant's content repository (the first RUNNER_TENANT_REPOS entry). */
export function parseTenantRepos(raw) {
  const policies = parseTenantPolicies(raw);
  return Object.fromEntries(Object.entries(policies).map(([slug, list]) => [slug, list[0].repo]));
}

/** A `"slug owner/repo"` key for every parseTenantPolicies entry that sets `readyWhenGreen` (lane D5). */
export function tenantReadyRepos(policies) {
  const out = new Set();
  for (const [slug, list] of Object.entries(policies || {}))
    for (const e of list || []) if (e?.readyWhenGreen === true) out.add(`${slug} ${e.repo}`);
  return out;
}

/** Map `"slug owner/repo"` -> per-entry autoMerge override (`{ paths, method?, waitSeconds? }` or `null` for off) (lane Q13). */
export function tenantAutoMergeOverrides(policies) {
  const out = new Map();
  for (const [slug, list] of Object.entries(policies || {}))
    for (const e of list || [])
      if (e && Object.hasOwn(e, 'autoMerge')) out.set(`${slug} ${e.repo}`, e.autoMerge);
  return out;
}

/** Map `"slug owner/repo"` -> configured wiki-only reviewer persona id (issue #2419). */
export function tenantWikiReviewers(policies) {
  const out = new Map();
  for (const [slug, list] of Object.entries(policies || {}))
    for (const e of list || [])
      if (typeof e?.wikiReviewer === 'string' && PERSONA_RE.test(e.wikiReviewer))
        out.set(`${slug} ${e.repo}`, e.wikiReviewer);
  return out;
}

/** `card/<cardId>-<slug>`: the branch of every runner briefed from one card (plan C60, PRD C3). */
export function cardBranch(cardId, title) {
  let slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  slug = slug.slice(0, 48).replace(/-+$/g, '') || 'work';
  return `card/${String(cardId).slice(0, 32)}-${slug}`;
}

/**
 * Card fields of a brief (plan C60): `card` (Planka card URL), `budget_usd` (> 0, <= maxBudgetUsd),
 * `timeout_seconds` (60..maxTimeoutSeconds, the global RUNNER_TIMEOUT_SECONDS), `tier` (budget | premium).
 * All optional; absent fields are null.
 */
export function validateCardFields(
  body,
  { maxTimeoutSeconds = 1800, maxBudgetUsd = DEFAULT_MAX_BUDGET_USD } = {},
) {
  let card = null;
  let cardId = null;
  if (body.card != null && body.card !== '') {
    const m = typeof body.card === 'string' ? CARD_URL_RE.exec(body.card.trim()) : null;
    if (!m)
      throw new HttpError(
        400,
        'card must be a https Planka card URL (https://<boards host>/cards/<id>)',
      );
    card = body.card.trim();
    cardId = m[1];
  }
  if (body.cardId != null && body.cardId !== '') {
    if (typeof body.cardId !== 'string' || !/^\d{1,32}$/.test(body.cardId))
      throw new HttpError(400, 'cardId must be a decimal string');
    if (cardId && cardId !== body.cardId) throw new HttpError(400, 'card and cardId do not match');
    cardId = body.cardId;
  }
  let budgetUsd = null;
  if (body.budget_usd != null) {
    const b = body.budget_usd;
    if (typeof b !== 'number' || !Number.isFinite(b) || b <= 0 || b > maxBudgetUsd)
      throw new HttpError(400, `budget_usd must be a positive number <= ${maxBudgetUsd}`);
    budgetUsd = Math.round(b * 100) / 100;
  }
  let timeoutSeconds = null;
  if (body.timeout_seconds != null) {
    const t = body.timeout_seconds;
    if (!Number.isInteger(t) || t < 60 || t > maxTimeoutSeconds)
      throw new HttpError(
        400,
        `timeout_seconds must be an integer between 60 and ${maxTimeoutSeconds} (RUNNER_TIMEOUT_SECONDS)`,
      );
    timeoutSeconds = t;
  }
  let tier = null;
  if (body.tier != null && body.tier !== '') {
    if (typeof body.tier !== 'string' || !RUNNER_TIERS.includes(body.tier))
      throw new HttpError(400, `tier must be one of ${RUNNER_TIERS.join(', ')}`);
    tier = body.tier;
  }
  return { card, cardId, budgetUsd, timeoutSeconds, tier };
}

/** `owns`: the card's OWNS globs (1-20, relative, normalised); [] when absent. */
export function validateOwns(raw, name = 'owns') {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, `${name} must be an array of path globs`);
  if (!raw.length) return [];
  if (raw.length > MAX_OWNS) throw new HttpError(400, `${name} must have 1-${MAX_OWNS} entries`);
  return raw.map((g) => {
    if (typeof g !== 'string' || !g.trim() || g.length > 200)
      throw new HttpError(400, `${name} globs must be 1-200 char strings`);
    const glob = g.trim();
    if (
      glob.startsWith('/') ||
      glob.includes('\\') ||
      glob.includes('\0') ||
      glob.split('/').some((seg) => seg === '.' || seg === '..')
    ) {
      throw new HttpError(400, `${name} glob must be relative and normalised without ..: ${glob}`);
    }
    return glob;
  });
}

// C72: fleet topology, roster, decommission, and tenant re-designation for tenant hub.
// An owns glob touches the set when it can select one of these paths. versions.yaml and
// hub/values.yaml are whole files: a glob cannot name a YAML key, so owning the file owns
// the tenant lists and the tenant or canary sections in it.
export const HUMAN_REVIEW_LIST = 'Human Review';
export const HUB_TOPOLOGY_GLOBS = Object.freeze([
  'bootstrap/**',
  'roster.yaml',
  'versions.yaml',
  'hub/values.yaml',
]);
const HUB_TOPOLOGY_RULE =
  'bootstrap/**, roster.yaml, versions.yaml tenant lists, hub/values.yaml tenant or canary sections';

/** Concrete paths a glob matches, enough to test overlap in this dialect (`**`, `*`, literals). */
function globSamples(glob) {
  const out = new Set();
  const add = (path) => {
    const p = String(path)
      .replace(/\/{2,}/g, '/')
      .replace(/^\//, '')
      .replace(/\/$/, '');
    if (p && globToRegExp(glob).test(p)) out.add(p);
  };
  const walk = (g, depth) => {
    if (depth > 8 || !g.includes('*')) {
      add(g);
      return;
    }
    const i = g.indexOf('**');
    const whole =
      i >= 0 && (i === 0 || g[i - 1] === '/') && (i + 2 === g.length || g[i + 2] === '/');
    if (whole) {
      if (g[i + 2] === '/') {
        walk(g.slice(0, i) + g.slice(i + 3), depth + 1);
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        walk(g.slice(0, i) + 'a/' + g.slice(i + 3), depth + 1);
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        walk(g.slice(0, i) + 'a/b/' + g.slice(i + 3), depth + 1);
      } else {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        walk(g.slice(0, i) + 'a', depth + 1);
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        walk(g.slice(0, i) + 'a/b', depth + 1);
      }
      return;
    }
    const j = g.indexOf('*');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    walk(g.slice(0, j) + 'a' + g.slice(j + 1), depth + 1);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    walk(g.slice(0, j) + 'file' + g.slice(j + 1), depth + 1);
  };
  walk(glob, 0);
  return out;
}

/**
 * The latest silence mark `ageSeconds` has crossed, or null when a note is not due.
 * `noted` means the one plain note was already posted. The 10-minute mark posts only
 * when the 5-minute check was missed.
 */
export function silenceCheckDue(ageSeconds, { noted = false, marks = SILENCE_MARKS_SECONDS } = {}) {
  if (noted) return null;
  if (!Number.isFinite(ageSeconds) || ageSeconds < 0) return null;
  let due = null;
  for (const mark of marks) if (ageSeconds >= mark) due = mark;
  return due;
}

/**
 * Card OWNS globs the runner policy cannot contain. An empty owns list is the policy
 * paths alone (nothing to refuse here). `policyPaths` null means the whole repository.
 * A glob is outside when one of its concrete samples matches no policy path, which is
 * how `services/control-api/openapi.yaml` is refused under `docs/**` before a Job exists.
 */
export function ownsOutsidePolicy(owns, policyPaths) {
  if (!Array.isArray(owns) || !owns.length) return [];
  if (!Array.isArray(policyPaths)) return [];
  if (!policyPaths.length) return [...owns];
  const outside = [];
  for (const glob of owns) {
    if (typeof glob !== 'string' || !glob) {
      outside.push(String(glob));
      continue;
    }
    const samples = [...globSamples(glob)];
    const contained = samples.length > 0 && samples.every((path) => matchesAny(path, policyPaths));
    if (!contained) outside.push(glob);
  }
  return outside;
}

/** 403 before a row or a Job when card OWNS are not inside the runner path policy. */
export function assertOwnsInsidePolicy(owns, policyPaths) {
  const outside = ownsOutsidePolicy(owns, policyPaths);
  if (!outside.length) return;
  const allowed = policyPaths.length ? policyPaths.join(', ') : '(none)';
  const verb = outside.length === 1 ? 'is' : 'are';
  throw new HttpError(
    403,
    `card OWNS ${outside.join(', ')} ${verb} outside the runner path policy (${allowed}); refused before a job was started`,
  );
}

/** True when some relative path matches both globs. */
function globsOverlap(left, right) {
  const a = globToRegExp(left);
  const b = globToRegExp(right);
  for (const path of new Set([...globSamples(left), ...globSamples(right)])) {
    if (a.test(path) && b.test(path)) return true;
  }
  return false;
}

/** The owns globs that can select a C72 path, in order. `[]` when none do. */
export function ownsTouchingHubTopology(owns) {
  if (!Array.isArray(owns)) return [];
  return owns.filter(
    (g) => typeof g === 'string' && HUB_TOPOLOGY_GLOBS.some((s) => globsOverlap(g, s)),
  );
}

function hubTopologyError(hit, { hubSlug, cardId, cardList, detail }) {
  const why =
    detail ||
    (!cardId
      ? 'the request carries no card'
      : cardList
        ? `card ${cardId} is on ${cardList}`
        : `card ${cardId} is on an unknown list`);
  return `owns ${hit.join(', ')} touch fleet topology, roster, decommission or tenant re-designation (${HUB_TOPOLOGY_RULE}); tenant ${hubSlug} requires a card in Admin Review or Human Review (${why})`;
}

/**
 * Refuses an owns list that touches the C72 paths when `slug` is the hub tenant, unless `cardList`
 * is Admin Review or legacy Human Review. Other tenants are not gated. A miss returns; a hit throws 403.
 */
export function assertHubTopologyOwns(
  owns,
  { slug, hubSlug = 'hub', cardId = null, cardList = undefined, detail = '' } = {},
) {
  const hit = ownsTouchingHubTopology(owns);
  if (!hit.length || slug !== hubSlug) return;
  if (reviewListKind(cardList) !== null) return;
  throw new HttpError(403, hubTopologyError(hit, { hubSlug, cardId, cardList, detail }));
}

/** List name of a planka_get_card document, using planka_list_lists when the card document has no lists. */
export function cardListName(cardDoc, listsDoc = null) {
  const item = cardDoc?.item && typeof cardDoc.item === 'object' ? cardDoc.item : null;
  const listId = item?.listId;
  if (listId == null || listId === '') return null;
  const lists = [
    ...(Array.isArray(cardDoc?.included?.lists) ? cardDoc.included.lists : []),
    ...(Array.isArray(listsDoc?.lists) ? listsDoc.lists : []),
    ...(Array.isArray(listsDoc?.included?.lists) ? listsDoc.included.lists : []),
  ];
  const hit = lists.find((l) => l && String(l.id) === String(listId));
  return hit?.name == null || hit.name === '' ? null : String(hit.name);
}

/**
 * A tenant's runner brief (POST /api/tenants/:slug/runners): the repository is one of the tenant's
 * RUNNER_TENANT_REPOS entries (its content repository when `repo` is absent; any other repo is 403), every op
 * is one of that entry's ops on its paths, narrowed further by the brief's `owns` globs (403 otherwise, before
 * a Job exists), and review is on unless this is a direct preview push (`pullRequest: false`).
 * `tenantRepos` + `tenantPaths` + `tenantOps` is the legacy option shape.
 */
export function validateTenantRunnerInput(
  body,
  {
    slug,
    tenantPolicies = null,
    tenantRepos = {},
    tenantPaths = ['wiki/**'],
    tenantOps = ['write'],
    maxTimeoutSeconds,
    maxBudgetUsd,
    llmEnabled = false,
    actor = '',
    hubAgentAudit = '',
    previewDelete = false,
  } = {},
) {
  let list = tenantPolicies?.[slug];
  if (!list && tenantRepos[slug])
    list = [{ repo: tenantRepos[slug], paths: tenantPaths, ops: tenantOps }];
  if (!Array.isArray(list) || !list.length)
    throw new HttpError(
      403,
      `tenant ${slug} has no repository allowlisted for runners (RUNNER_TENANT_REPOS)`,
    );
  const given = typeof body.repo === 'string' ? body.repo.trim() : '';
  const pol = given ? list.find((p) => p.repo === given) : list[0];
  if (!pol)
    throw new HttpError(
      403,
      `repo ${given} is not in this tenant's runner allowlist (its content repository or another RUNNER_TENANT_REPOS entry)`,
    );
  const owns = validateOwns(body.owns);
  const input = validateRunnerInput(
    { ...body, repo: pol.repo, review: true },
    {
      allowedRepos: [pol.repo],
      repoPolicies: {
        [pol.repo]: {
          paths: pol.paths,
          ops: pol.ops,
          ...(pol.fetchSources?.length ? { fetchSources: pol.fetchSources } : {}),
        },
      },
      principalKind: 'tenant',
      policySource: 'RUNNER_TENANT_REPOS',
      maxTimeoutSeconds,
      maxBudgetUsd,
      llmEnabled,
      allowDelete: previewDelete,
    },
  );
  if (owns.length && input.task.kind === 'edit') {
    for (const op of input.task.ops) {
      if (!matchesAny(op.path, owns))
        throw new HttpError(
          403,
          `op outside the card's owns globs (${owns.join(', ')}): ${op.path}`,
        );
    }
  }
  // The actor is the turn header, never a field of the brief. A person is an Entra object id.
  // The hub agent is the exact actor plus the audit line, and only for a SharePoint fetch this
  // contract accepts. Anything else is dropped. The actor lives on the in-memory fetch op only
  // until the download; materializeFetches does not store it.
  const oid = microsoftActor(actor);
  const hub = !oid && gatewayActor(actor) === ACTOR;
  const audit = typeof hubAgentAudit === 'string' ? hubAgentAudit.trim() : '';
  const auditOk = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/.test(audit);
  if (input.task.kind === 'edit') {
    for (const op of input.task.ops) {
      if (!op.sharepoint) continue;
      if (oid) {
        op.actor = oid;
        continue;
      }
      if (!hub) continue;
      if (!auditOk)
        throw new HttpError(
          403,
          'hub agent fetch requires the audit line Hub agent (<name>) for <person>',
        );
      const decision = checkSpokeAction({
        actor: ACTOR,
        action: SPOKE_ACTIONS.FETCH_SHAREPOINT,
        tenant: slug,
        spoke: slug,
        killSwitch: false,
        path: op.path,
        driveId: op.sharepoint.drive_id,
        itemId: op.sharepoint.item_id,
        fetchSources: pol?.fetchSources || [],
      });
      if (!decision.ok)
        throw new HttpError(decision.code === 'file_refused' ? 400 : 403, decision.detail);
      op.actor = ACTOR;
    }
  }
  return {
    ...input,
    // biome-ignore lint/complexity/noUselessTernary: ternary is existing and left unchanged
    review: input.pullRequest === false ? false : true,
    owns,
    ...(hub && auditOk ? { hubAgentAudit: audit } : {}),
  };
}

export function validateRunnerInput(
  body,
  {
    allowedRepos = [],
    repoPolicies = {},
    principalKind = 'hub-agent',
    policySource = 'RUNNER_REPO_POLICIES',
    maxTimeoutSeconds,
    maxBudgetUsd,
    llmEnabled = false,
    allowDelete = false,
  } = {},
) {
  const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
  if (!REPO_RE.test(repo)) throw new HttpError(400, 'repo must be owner/repo');
  if (!allowedRepos.includes(repo))
    throw new HttpError(403, `repo ${repo} is not in RUNNER_ALLOWED_REPOS`);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title.length < 3 || title.length > 120)
    throw new HttpError(400, 'title is required (3-120 chars)');
  const cardFields = validateCardFields(body, { maxTimeoutSeconds, maxBudgetUsd });
  let text = body.body == null ? '' : String(body.body);
  // The PR body names the card it came from (PRD C3) unless the brief already does.
  if (cardFields.card && !text.includes(cardFields.card))
    text = text
      ? `${text.replace(/\s+$/, '')}\n\nCard: ${cardFields.card}`
      : `Card: ${cardFields.card}`;
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY) throw new HttpError(400, 'body exceeds 8 KiB');
  const base = body.base == null || body.base === '' ? 'main' : String(body.base).trim();
  if (!REF_RE.test(base)) throw new HttpError(400, 'base must match ^[A-Za-z0-9._/-]{1,100}$');
  let branch = null;
  if (body.branch != null && body.branch !== '') {
    branch = String(body.branch).trim();
    if (!REF_RE.test(branch) || branch === base)
      throw new HttpError(400, 'branch must match ^[A-Za-z0-9._/-]{1,100}$ and differ from base');
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500)
    throw new HttpError(400, 'reason is required (3-500 chars)');
  const ticket = body.ticket == null ? '' : String(body.ticket).trim();
  if (ticket.length > 120) throw new HttpError(400, 'ticket too long');
  let pull = null;
  if (body.pull != null && body.pull !== '') {
    const n = Number(body.pull);
    if (!Number.isInteger(n) || n <= 0 || n > 1_000_000_000)
      throw new HttpError(400, 'pull must be a pull request number');
    pull = n;
  }
  if (body.review !== undefined && typeof body.review !== 'boolean')
    throw new HttpError(400, 'review must be boolean');
  let pullRequest = true;
  if (body.pullRequest !== undefined) {
    if (typeof body.pullRequest !== 'boolean')
      throw new HttpError(400, 'pullRequest must be boolean');
    pullRequest = body.pullRequest;
  }
  const validated = validateTask(body.task, { allowDelete });
  if (validated.kind === 'llm') {
    if (!llmEnabled)
      throw new HttpError(400, 'task.kind llm is not enabled on this hub (RUNNER_LLM_ENABLED)');
  }
  const task = enforceRepoPolicy(repo, validated, repoPolicies, {
    principalKind,
    source: policySource,
  });
  const pol = policyFor(repo, repoPolicies, principalKind);
  // A non-workflow brief may still pass review: false. A workflow path, or an llm brief
  // whose binding policy names a workflow glob, is stored with review on.
  const review = body.review !== false || reviewForcedForWorkflow(task, pol);
  if (
    (task.ops || []).some((op) => op.sharepoint) &&
    !(pol?.fetchSources || []).includes('sharepoint')
  ) {
    throw new HttpError(
      403,
      `sharepoint fetch is off (${policySource} fetchSources does not include sharepoint)`,
    );
  }
  if (pol?.requireSources && !extractSources(text, { defaultRepo: repo }).length) {
    throw new HttpError(
      400,
      `repo ${repo} requires the PR body to cite its sources (owner/repo#N, ADR-00N, docs/status/<note>.md or owner/repo:path/file read through GET /api/repos) (RUNNER_REPO_POLICIES)`,
    );
  }
  const laneFields = validateLaneInput(body);
  return {
    repo,
    title,
    body: text,
    base,
    branch,
    pull,
    pullRequest,
    reason,
    ticket,
    review,
    task,
    ...cardFields,
    ...laneFields,
    owns: [],
  };
}

/** Playbook values a pull-request runner may name. Exact, case-sensitive. */
export const PULL_REQUEST_PLAYBOOKS = Object.freeze(['bug-fix', 'feature', 'refactor', 'babysit']);

const FAILING_COMMAND = new RegExp(
  '^(?:\\.[/]|node|npm|npx|pnpm|yarn|bun|deno|make|just|go|pytest|python3?|' +
    'cargo|mvn|gradle|bash|sh|git|helm|kubectl|ruby|perl|php|composer|rake|mix|dotnet|java)\\b',
);

const OPTIONAL_BULLET_PREFIX = /^[ \t]*(?:(?:[-*+]|\d+[.)])\s+)?/;

/**
 * Replace lines inside fenced code blocks (``` or ~~~) with empty strings so
 * quoted examples cannot satisfy Class/Playbook/ACCEPTANCE/waiver checks and
 * lines before/after a fence are never treated as adjacent.
 */
function stripFencedCodeBlocks(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  return lines.map((line) => {
    const trimmed = line.replace(/^ {0,3}/, '');
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        return '';
      }
      return line;
    }
    const close = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`);
    if (close.test(trimmed)) {
      fenceChar = '';
      fenceLen = 0;
    }
    return '';
  });
}

function stripBullet(line) {
  return String(line)
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '');
}

function stripWrappingBackticks(text) {
  const m = /^(`+)([\s\S]*?)\1$/.exec(text);
  return m ? m[2].trim() : text;
}

function classLinePresent(lines) {
  return lines.some((line) => /^[ \t]*Class:[ \t]*[A-Za-z0-9][A-Za-z0-9._-]*[ \t]*$/.test(line));
}

/** The first `Playbook:` line, or null when it is missing or not an allowed value. */
function playbookLine(lines) {
  for (const line of lines) {
    const match = /^[ \t]*Playbook:[ \t]*(.*)[ \t]*$/.exec(line);
    if (!match) continue;
    const value = match[1].trim();
    return PULL_REQUEST_PLAYBOOKS.includes(value) ? value : null;
  }
  return null;
}

function isFailingCommand(line) {
  const stripped = stripWrappingBackticks(stripBullet(line));
  if (!stripped) return false;
  if (FAILING_COMMAND.test(stripped)) return true;
  if (/^cd\s+\S/.test(stripped) && stripped.includes('&&')) {
    const rest = stripped
      .split('&&')
      .slice(1)
      .map((part) => part.trim())
      .find(Boolean);
    return Boolean(rest && FAILING_COMMAND.test(rest));
  }
  return false;
}

/** True when an ACCEPTANCE section's first content is a failing command. */
function acceptanceStartsWithCommand(lines) {
  let capture = false;
  for (const raw of lines) {
    const line = raw.trim();
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(line);
    if (heading) {
      if (capture) return false;
      capture = heading[1].toUpperCase() === 'ACCEPTANCE';
      continue;
    }
    const inline = /^ACCEPTANCE\s*:\s*(.*)$/.exec(line);
    if (!capture && inline) {
      if (!inline[1].trim()) {
        capture = true;
        continue;
      }
      return isFailingCommand(inline[1]);
    }
    if (!capture || !line) continue;
    return isFailingCommand(line);
  }
  return false;
}

function waiverLink(text) {
  return /https?:\/\/[^\s)]+/i.test(text) || /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b/.test(text);
}

/** The link has to sit with the waiver. The Card URL the API appends is not one. */
function recordedRepro(lines) {
  const re = new RegExp(`${OPTIONAL_BULLET_PREFIX.source}repro:[ \\t]+recorded\\b(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = re.exec(lines[i]);
    if (!match) continue;
    const next = (lines[i + 1] || '').trim();
    const window = `${match[1]}\n${/^Card:/i.test(next) ? '' : next}`;
    if (waiverLink(window)) return true;
  }
  return false;
}

function noAutomatedRepro(lines) {
  const re = new RegExp(`${OPTIONAL_BULLET_PREFIX.source}no-automated-repro\\b(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = re.exec(lines[i]);
    if (!match) continue;
    let reason = match[1].replace(/^[\s:.-]+/, '').trim();
    if (reason.length < 3) {
      const next = (lines[i + 1] || '').trim();
      if (next && !next.startsWith('##') && !/^Card:/i.test(next)) reason = next;
    }
    if (reason.length >= 3 && !reason.startsWith('##') && !/^Card:/i.test(reason)) return true;
  }
  return false;
}

/**
 * Section 4.4. A pull-request runner is refused before a job exists when the
 * body has no Class line, or Playbook is missing or not one of bug-fix,
 * feature, refactor, babysit. A bug-fix body also needs ACCEPTANCE to start
 * with a failing command, or a waiver (`repro: recorded` plus a link, or
 * `no-automated-repro` plus a reason). `pullRequest: false` is unchanged.
 */
export function assertPullRequestBrief(input) {
  if (!input || input.pullRequest === false) return input;
  const lines = stripFencedCodeBlocks(input.body == null ? '' : String(input.body));
  if (!classLinePresent(lines))
    throw new HttpError(400, 'a pull request runner needs a Class line');
  const playbook = playbookLine(lines);
  if (!playbook) {
    throw new HttpError(
      400,
      'a pull request runner needs Playbook: bug-fix, feature, refactor, or babysit',
    );
  }
  const bugFixOk =
    playbook !== 'bug-fix' ||
    acceptanceStartsWithCommand(lines) ||
    recordedRepro(lines) ||
    noAutomatedRepro(lines);
  if (!bugFixOk) {
    throw new HttpError(
      400,
      'a bug-fix pull request needs ACCEPTANCE to start with a failing command, ' +
        'or a waiver (repro: recorded plus a link, or no-automated-repro plus a reason)',
    );
  }
  return input;
}

export function validateRunnerResultInput(body) {
  if (!['succeeded', 'failed'].includes(body.status))
    throw new HttpError(400, 'status must be succeeded or failed');
  let pr = null;
  if (body.pr != null) {
    const p = body.pr;
    if (typeof p !== 'object') throw new HttpError(400, 'pr must be an object');
    const url = String(p.url || '');
    if (!/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/.test(url))
      throw new HttpError(400, 'pr.url must be a github.com pull request URL');
    if (!Number.isInteger(p.number) || p.number <= 0)
      throw new HttpError(400, 'pr.number must be a positive integer');
    const branch = p.branch == null ? '' : String(p.branch);
    if (branch && !REF_RE.test(branch)) throw new HttpError(400, 'pr.branch invalid');
    const sha = p.sha == null ? '' : String(p.sha);
    if (sha && !/^[0-9a-f]{7,64}$/.test(sha)) throw new HttpError(400, 'pr.sha invalid');
    pr = { url, number: p.number, branch, sha };
  }
  let push = null;
  if (body.push != null) {
    const p = body.push;
    if (typeof p !== 'object') throw new HttpError(400, 'push must be an object');
    const sha = p.sha == null ? '' : String(p.sha);
    const ref = p.ref == null ? '' : String(p.ref);
    if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new HttpError(400, 'push.sha invalid');
    if (!REF_RE.test(ref)) throw new HttpError(400, 'push.ref invalid');
    push = { sha, ref };
  }
  if (pr && push)
    throw new HttpError(400, 'a result carries a pull request or a preview push, not both');
  if (body.status === 'succeeded' && !pr && !push)
    throw new HttpError(400, 'a succeeded result needs pr {url, number}');
  const error = body.error == null ? '' : String(body.error);
  if (Buffer.byteLength(error, 'utf8') > 2 * 1024) throw new HttpError(400, 'error exceeds 2 KiB');
  const logText = body.log == null ? '' : String(body.log);
  if (Buffer.byteLength(logText, 'utf8') > 16 * 1024)
    throw new HttpError(400, 'log exceeds 16 KiB');
  let spendUsd = null;
  if (body.spend_usd != null) {
    if (
      typeof body.spend_usd !== 'number' ||
      !Number.isFinite(body.spend_usd) ||
      body.spend_usd < 0
    )
      throw new HttpError(400, 'spend_usd must be a non-negative number');
    spendUsd = Math.round(body.spend_usd * 10000) / 10000;
  }
  let ceilingStopped = false;
  if (body.ceiling_stopped != null) {
    if (typeof body.ceiling_stopped !== 'boolean')
      throw new HttpError(400, 'ceiling_stopped must be boolean');
    ceilingStopped = body.ceiling_stopped;
  }
  let egressDenied = 0;
  if (body.egress_denied != null) {
    if (!Number.isInteger(body.egress_denied) || body.egress_denied < 0)
      throw new HttpError(400, 'egress_denied must be a non-negative integer');
    egressDenied = body.egress_denied;
  }
  let mirrorBypassDenied = 0;
  if (body.mirror_bypass_denied != null) {
    if (!Number.isInteger(body.mirror_bypass_denied) || body.mirror_bypass_denied < 0)
      throw new HttpError(400, 'mirror_bypass_denied must be a non-negative integer');
    mirrorBypassDenied = body.mirror_bypass_denied;
  }
  const usage = body.usage !== undefined ? validateUsageInput(body.usage) : null;
  let elapsedMs = null;
  const rawElapsed = body.elapsed_ms ?? body.elapsedMs;
  if (rawElapsed != null && rawElapsed !== '') {
    const n = Number(rawElapsed);
    if (!Number.isSafeInteger(n) || n < 0)
      throw new HttpError(400, 'elapsed_ms must be a non-negative integer');
    elapsedMs = n;
  }
  let changeRounds = null;
  const rawRounds = body.change_rounds ?? body.changeRounds;
  if (rawRounds != null && rawRounds !== '') {
    const n = Number(rawRounds);
    if (!Number.isSafeInteger(n) || n < 0)
      throw new HttpError(400, 'change_rounds must be a non-negative integer');
    changeRounds = n;
  }
  const outcome = body.outcome !== undefined ? validateLaneOutcome(body.outcome) : undefined;
  // hub-card-report.v1: the coder's `.axle/report.md`, redacted and capped at 8 KiB by the runner image (optional).
  const report = body.report == null ? '' : String(body.report);
  if (Buffer.byteLength(report, 'utf8') > 8 * 1024)
    throw new HttpError(400, 'report exceeds 8 KiB');
  // Software Factory Phase 1 (S107): pass `verify` through the S103 validator and never answer
  // 400 for malformed, secret-bearing, or oversized input (treat invalid as null).
  let verify = null;
  let verifyInvalid = false;
  try {
    if (body.verify !== undefined) {
      verify = validateVerifyEvidence(body.verify);
      verifyInvalid = body.verify != null && verify === null;
    }
  } catch {
    verify = null;
    verifyInvalid = true;
  }
  const cleanRuntimeModel = (raw) => {
    const trimmed = String(raw).trim();
    if (!trimmed) return '';
    if (trimmed.length > 160) return null;
    for (let i = 0; i < trimmed.length; i++) {
      const code = trimmed.charCodeAt(i);
      if (code < 32 || code === 127) return null;
    }
    return trimmed;
  };
  let model = null;
  if (typeof body.model === 'string') {
    const cleaned = cleanRuntimeModel(body.model);
    if (cleaned === null) throw new HttpError(400, 'model is invalid');
    if (cleaned) model = cleaned;
  }
  let models = null;
  if (Array.isArray(body.models)) {
    const cleaned = [];
    for (const item of body.models.slice(0, 32)) {
      if (typeof item !== 'string') continue;
      const normalized = cleanRuntimeModel(item);
      if (normalized) cleaned.push(normalized);
    }
    if (cleaned.length) models = [...new Set(cleaned)];
  }
  return {
    status: body.status,
    pr,
    push,
    error,
    log: logText,
    spendUsd,
    ceilingStopped,
    egressDenied,
    mirrorBypassDenied,
    verify,
    ...(verifyInvalid ? { verifyInvalid: true } : {}),
    ...(report.trim() ? { report } : {}),
    ...(usage ? { usage } : {}),
    ...(elapsedMs != null ? { elapsedMs } : {}),
    ...(changeRounds != null ? { changeRounds } : {}),
    ...(outcome ? { outcome } : {}),
    ...(model ? { model } : {}),
    ...(models ? { models } : {}),
  };
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

function fullHeadSha(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (FULL_SHA_RE.test(trimmed)) return trimmed.toLowerCase();
    }
  }
  return null;
}

function expectedVerifyLineCount(task) {
  if (!task || typeof task !== 'object') return 0;
  if (Array.isArray(task.verify) && task.verify.length > 0) {
    return task.verify.filter((v) => typeof v === 'string' && v.trim()).length;
  }
  if (Array.isArray(task.verifyLines) && task.verifyLines.length > 0) {
    return task.verifyLines.filter((v) => typeof v === 'string' && v.trim()).length;
  }
  if (typeof task.brief === 'string' && /^##\s+VERIFY\b/im.test(task.brief)) {
    const lines = task.brief.split(/\r?\n/);
    let inVerify = false;
    let count = 0;
    for (const line of lines) {
      if (/^##\s+/.test(line)) {
        if (inVerify) break;
        if (/^##\s+VERIFY\b/i.test(line)) inVerify = true;
        continue;
      }
      if (inVerify && line.trim()) count += 1;
    }
    return count;
  }
  return 0;
}

function progressPaths(body, key, max) {
  if (body[key] == null) return [];
  if (!Array.isArray(body[key]) || body[key].length > max)
    throw new HttpError(400, `${key} must be a list of at most ${max} paths`);
  return body[key].map((p) => {
    if (typeof p !== 'string' || !p || p.length > 200 || /[\r\n\0]/.test(p))
      throw new HttpError(400, `${key} path invalid`);
    return p;
  });
}

/** A heartbeat or checkpoint while the run is still going. Does not finish the runner. */
export function validateRunnerProgressInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'progress body must be an object');
  if (body.heartbeat !== undefined && typeof body.heartbeat !== 'boolean')
    throw new HttpError(400, 'heartbeat must be boolean');
  const heartbeat = body.heartbeat === true;
  const note = body.note == null ? '' : String(body.note);
  if (Buffer.byteLength(note, 'utf8') > 500) throw new HttpError(400, 'note exceeds 500 bytes');
  let sha = '';
  if (body.sha != null && body.sha !== '') {
    sha = String(body.sha);
    if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new HttpError(400, 'sha invalid');
  }
  const touched = progressPaths(body, 'touched', 40);
  const outside = progressPaths(body, 'outside', 20);
  let pr = null;
  if (body.pr != null) {
    const parsed = validateRunnerResultInput({ status: 'failed', pr: body.pr, error: note });
    pr = parsed.pr;
  }
  let spendUsd = null;
  if (body.spend_usd != null) {
    if (
      typeof body.spend_usd !== 'number' ||
      !Number.isFinite(body.spend_usd) ||
      body.spend_usd < 0
    )
      throw new HttpError(400, 'spend_usd must be a non-negative number');
    spendUsd = Math.round(body.spend_usd * 10000) / 10000;
  }
  return { heartbeat, note, sha, touched, outside, pr, spendUsd };
}

/** Kubernetes label value: [A-Za-z0-9._-], starts/ends alphanumeric, <= 63. */
export function labelValue(s) {
  let v = String(s)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 63);
  v = v.replace(/^[^A-Za-z0-9]+/, '').replace(/[^A-Za-z0-9]+$/, '');
  return v || 'unknown';
}

function runnerK8sError(err) {
  if (err.status === 403)
    return new HttpError(502, 'control api is not permitted to create runner jobs');
  if (err.status === 404) return new HttpError(502, 'runner namespace not found');
  if (err.status === 409) return new HttpError(409, 'a job with this name already exists');
  return new HttpError(502, 'runner job creation failed');
}

/**
 * Render the Job manifest from the template. Only metadata (name, namespace,
 * labels) and the runner env on each container are set; image, command,
 * securityContext, serviceAccount and resources come from the template alone
 * and are never influenced by the request.
 */
export function renderJob(
  template,
  {
    id,
    namespace,
    requester,
    repo,
    controlApiUrl,
    bootstrapToken,
    timeoutSeconds,
    childScope = false,
    playbooks = false,
  },
) {
  if (
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    !template ||
    template.kind !== 'Job' ||
    !template.spec?.template?.spec ||
    !Array.isArray(template.spec.template.spec.containers) ||
    !template.spec.template.spec.containers.length
  ) {
    throw new HttpError(503, 'runner job template is not a batch/v1 Job with a pod template');
  }
  const job = structuredClone(template);
  const id8 = id.slice(0, 8);
  job.apiVersion = job.apiVersion || 'batch/v1';
  job.metadata = { ...(job.metadata || {}) };
  job.metadata.name = `runner-${id8}`;
  job.metadata.namespace = namespace;
  const labels = {
    'axle.dev/component': 'runner',
    'axle.dev/runner-id': id,
    'axle.dev/requester': labelValue(requester),
  };
  job.metadata.labels = { ...(job.metadata.labels || {}), ...labels };
  job.spec.template.metadata = { ...(job.spec.template.metadata || {}) };
  job.spec.template.metadata.labels = { ...(job.spec.template.metadata.labels || {}), ...labels };
  // The template's deadline is hub policy; a per-run timeout (plan C60) may only tighten it.
  if (
    job.spec.activeDeadlineSeconds === undefined ||
    (Number.isFinite(timeoutSeconds) && timeoutSeconds < job.spec.activeDeadlineSeconds)
  )
    job.spec.activeDeadlineSeconds = timeoutSeconds;
  const env = [
    { name: 'AXLE_CONTROL_API_URL', value: controlApiUrl },
    { name: 'RUNNER_JOB_ID', value: id },
    // Single-purpose bootstrap token (see module header): resolves only to this
    // runner, only while queued|running, expires, and is nulled at completion.
    { name: 'RUNNER_BOOTSTRAP_TOKEN', value: bootstrapToken },
    { name: 'RUNNER_REPO', value: repo },
    // F2. Absent unless the flag is on, so a job started with the flag off
    // keeps the coder config it has today.
    ...(childScope === true ? [{ name: 'RUNNER_CHILD_SCOPE', value: 'true' }] : []),
    // SF Phase 3 (S301). Absent unless softwareFactory.enabled && softwareFactory.playbooks
    // are both on, so jobs started with the flag off keep today's prompt unchanged.
    ...(playbooks === true ? [{ name: 'SF_PLAYBOOKS', value: 'true' }] : []),
  ];
  const names = new Set(env.map((e) => e.name));
  for (const c of job.spec.template.spec.containers) {
    c.env = [...(Array.isArray(c.env) ? c.env.filter((e) => !names.has(e?.name)) : []), ...env];
  }
  return job;
}

/**
 * The current runner sends this header when it can finish a LiteLLM alias
 * itself. Any other value, including a missing header, keeps the completion
 * this route returned before that client existed.
 */
export const LITELLM_FALLBACK_HEADER = 'x-axle-litellm-fallback';

export function acceptsClientLitellmFallback(header) {
  return header === '1';
}

/** Extract a linked hub request/ticket id from the structured `runner.ticket` column (empty if absent/invalid). */
export function runnerTicketId(runner) {
  const id = String(runner?.ticket || '').trim();
  return /^[A-Za-z0-9._-]{1,80}$/.test(id) ? id : '';
}

export class Runners {
  constructor({
    pool,
    kube = null,
    audit,
    github = null,
    reviewerGithub = null,
    config = {},
    chat = null,
    reviews = null,
    reporter = null,
    llmKeys = null,
    cards = null,
    sharepoint = null,
    directives = null,
    codingGateway = null,
    modelAuth = null,
    spokeCoding = null,
    jobTemplate = null,
    jobTemplates = null,
    now = Date.now,
    grants = null,
    reportScopes = null,
    resultDeliveries = null,
    fetchImpl = fetch,
    lookup = dnsLookup,
    cancelCheckpoint = null,
    spend = null,
    spendAggregate = null,
    tenants = null,
    buildAcceptance = null,
    issueOwnership = null,
    requests = null,
    onRunnerEnd = null,
    delegatedFollowup = null,
    runnerNotifications = null,
    dispatchInventoryReader = null,
    gateRegistry = null,
  }) {
    this.pool = pool;
    this.spend = spend;
    this.spendAggregate = spendAggregate;
    this.tenants = tenants;
    this.buildAcceptance = buildAcceptance;
    this.issueOwnership = issueOwnership;
    this.requests = requests;
    this.onRunnerEnd = onRunnerEnd;
    this.delegatedFollowup = delegatedFollowup;
    this.runnerNotifications = runnerNotifications;
    this.dispatchInventoryReader = dispatchInventoryReader;
    this.gateRegistry = gateRegistry;
    this.kube = kube;
    this.audit = audit;
    this.github = github;
    this.reviewerGithub = reviewerGithub;
    this.cfg = {
      jobTemplatePath: '',
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      heartbeatLeaseSeconds: 300,
      bootstrapTtlSeconds: 900,
      controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
      hubSlug: 'hub',
      tenantPolicies: {}, // parseTenantPolicies output (plan C60)
      maxBudgetUsd: DEFAULT_MAX_BUDGET_USD,
      // llm task kind (plan C62): enabled flag, the proxy URL and model alias handed to the runner, key grace.
      llm: {
        enabled: false,
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        model: 'coder',
        keyGraceSeconds: 300,
      },
      auditRecord: false,
      coderVersion: '2.1.278',
      dispatchGrantTtlSeconds: 120,
      ...config,
    };
    this.chat = chat;
    this.reviews = reviews;
    if (
      this.reviews?.cfg &&
      !Object.isFrozen(this.reviews.cfg) &&
      this.reviews.cfg.softwareFactory === undefined &&
      this.cfg.softwareFactory !== undefined
    ) {
      this.reviews.cfg.softwareFactory = this.cfg.softwareFactory;
    }
    this.reporter = reporter; // reporting.RunnerReporter (plan C63): card comments as coding-agent, fire-and-forget
    this.cards = cards; // planka reads (GatewayToolClient) for the C72 Human Review check and card-first dispatch; null falls back to the reporter client
    this.directives = directives; // a sub-agent card starts a run-subagent directive; null refuses that runner kind
    this.llmKeys = llmKeys; // runnerllm.LitellmKeys, or null (llm claims are then 503)
    // Hub gateway client for the coding-turn route. Null leaves that route at 503.
    // The token stays in this process. It is not written onto the Job.
    this.codingGateway = codingGateway;
    this.modelAuth = modelAuth;
    this.spokeCoding = spokeCoding;
    this.jobTemplate = jobTemplate;
    this.jobTemplates = jobTemplates && typeof jobTemplates === 'object' ? jobTemplates : null;
    this.now = now;
    const ttlSeconds = Number(this.cfg.dispatchGrantTtlSeconds);
    this.grants =
      grants ||
      new DispatchGrants({
        pool,
        ttlMs: (Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 120) * 1000,
      });
    this.reportScopes = reportScopes || new ReportScopes({ pool });
    this.resultDeliveries = resultDeliveries || new ResultDeliveries({ pool });
    if (this.reporter) {
      this.reporter.loadScope = (runId) => this.reportScopes.get(runId);
      this.reporter.revokeScope = (runId) => this.reportScopes.revoke(runId);
    }
    this.fetchImpl = fetchImpl; // fetch ops (WR15): https media downloads
    this.lookup = lookup;
    // SharePoint fetch (opt-in): GatewayToolClient aimed at mcp-sharepoint. The gateway, not this process,
    // sets X-Axle-Tenant and the signature from the tenant JWT. Null when tenant JWT signing is off.
    this.sharepoint = sharepoint;
    // F22 cancel checkpoint seam: a no-op until unit 8's wiring replaces it (a cancel checkpoints
    // in-scope work before the Job is deleted). Never a credential, never stored.
    this.cancelCheckpoint = typeof cancelCheckpoint === 'function' ? cancelCheckpoint : null;
  }

  /**
   * fetch ops (WR15): download and check each file, upload it as a blob to `repo`, and replace the op with
   * `{op, path, blob, size, contentType, sha256, host}` (no URL, no bytes). 10 MiB per file, 30 MiB per brief.
   * Runs before the record and the Job exist; every file is checked before the first upload, so a refusal leaves nothing.
   */
  sharePointFetchEnabled(slug, repo) {
    const list = this.cfg.tenantPolicies?.[slug];
    const pol = Array.isArray(list) ? list.find((p) => p.repo === repo) : null;
    return Array.isArray(pol?.fetchSources) && pol.fetchSources.includes('sharepoint');
  }

  async materializeFetches(repo, task, { slug = '', hubAgentAudit = '' } = {}) {
    if (task?.kind !== 'edit' || !task.ops.some((op) => op.op === 'fetch'))
      return { task, media: [] };
    if (typeof this.github?.createBlob !== 'function')
      throw new HttpError(503, 'fetch ops need the GitHub App blob API');
    // Download and check every file first, so a refusal (the fourth file past 30 MiB, say) uploads nothing.
    const got = new Map();
    const sites = new Map();
    let total = 0;
    for (const [i, op] of task.ops.entries()) {
      if (op.op !== 'fetch') continue;
      const left = MAX_FETCH_TOTAL - total;
      const maxBytes = Math.min(MAX_FETCH_BYTES, left);
      const limitText = left < MAX_FETCH_BYTES ? '30 MiB per brief' : '10 MiB per file';
      let r;
      if (op.sharepoint) {
        if (!this.sharePointFetchEnabled(slug, repo))
          throw new HttpError(
            403,
            `sharepoint fetch is off for tenant ${slug || '(none)'} (RUNNER_TENANT_REPOS fetchSources does not include sharepoint)`,
          );
        let siteId = sites.get(op.sharepoint.drive_id);
        if (!siteId) {
          if (typeof this.sharepoint?.call !== 'function')
            throw new HttpError(503, 'sharepoint fetch needs the governed gateway tenant JWT');
          siteId = await resolveSharePointSite(
            this.sharepoint,
            slug,
            op.sharepoint.drive_id,
            op.actor || '',
          );
          sites.set(op.sharepoint.drive_id, siteId);
        }
        r = await fetchSharePointMedia({
          client: this.sharepoint,
          slug,
          driveId: op.sharepoint.drive_id,
          itemId: op.sharepoint.item_id,
          path: op.path,
          sha256: op.sha256 || null,
          maxBytes,
          limitText,
          siteId,
          actor: op.actor || '',
          audit: op.actor === ACTOR ? hubAgentAudit : '',
        });
      } else {
        r = await fetchMedia({
          url: op.url,
          path: op.path,
          sha256: op.sha256 || null,
          maxBytes,
          limitText,
          fetchImpl: this.fetchImpl,
          lookup: this.lookup,
        });
      }
      total += r.bytes.length;
      got.set(i, r);
    }
    const media = [];
    const ops = [];
    for (const [i, op] of task.ops.entries()) {
      const r = got.get(i);
      if (!r) {
        ops.push(op);
        continue;
      }
      let blob;
      try {
        blob = await this.github.createBlob(repo, r.bytes);
      } catch (err) {
        log.error('media blob upload failed', {
          repo,
          path: op.path,
          status: err.status,
          error: err.message,
        });
        throw new HttpError(
          502,
          `GitHub blob upload for ${op.path} failed (HTTP ${err.status || 'error'}); is ${repo} in the GitHub App installation?`,
        );
      }
      ops.push({
        op: 'fetch',
        path: op.path,
        blob: blob.sha,
        size: r.bytes.length,
        contentType: r.contentType,
        sha256: r.sha256,
        host: r.host,
      });
      media.push({
        path: op.path,
        host: r.host,
        bytes: r.bytes.length,
        contentType: r.contentType,
      });
    }
    return { task: { ...task, ops }, media };
  }

  /** Runners need the Kubernetes client and a Job template. */
  get enabled() {
    return Boolean(this.kube && (this.jobTemplate || this.cfg.jobTemplatePath));
  }

  loadTemplate(profile = 'default') {
    const resolved = profile && profile !== 'default' ? String(profile) : 'default';
    if (resolved !== 'default') {
      if (this.jobTemplates?.[resolved]) return this.jobTemplates[resolved];
      if (!this.cfg.jobTemplatePath) {
        throw new HttpError(503, `runner profile template unavailable: ${resolved}`);
      }
      const profilePath = join(dirname(this.cfg.jobTemplatePath), `job-${resolved}.json`);
      try {
        return JSON.parse(readFileSync(profilePath, 'utf8'));
      } catch (err) {
        log.error('runner profile job template unreadable', {
          profile: resolved,
          path: profilePath,
          error: err.message,
        });
        throw new HttpError(503, `runner profile job template unavailable: ${resolved}`);
      }
    }
    if (this.jobTemplate) return this.jobTemplate;
    try {
      return JSON.parse(readFileSync(this.cfg.jobTemplatePath, 'utf8'));
    } catch (err) {
      log.error('runner job template unreadable', {
        path: this.cfg.jobTemplatePath,
        error: err.message,
      });
      throw new HttpError(503, 'runner job template unavailable');
    }
  }

  /** Resolve hub-policy runnerProfile for `(slug, repo)` — never from HTTP caller body. */
  runnerProfileFor(slug, repo) {
    const list = this.cfg.tenantPolicies?.[slug];
    if (Array.isArray(list)) {
      const hit = list.find(
        (e) => String(e?.repo || '').toLowerCase() === String(repo || '').toLowerCase(),
      );
      if (hit?.runnerProfile) return hit.runnerProfile;
    }
    const repoPol = this.cfg.repoPolicies?.[repo];
    if (repoPol?.runnerProfile) return repoPol.runnerProfile;
    return 'default';
  }

  requireEnabled() {
    if (!this.enabled)
      throw new HttpError(
        503,
        'runners are not configured (RUNNER_JOB_TEMPLATE_PATH / Kubernetes client)',
      );
    if (!this.github) throw new HttpError(503, 'runners need the GitHub App (repo-scoped tokens)');
  }

  /** Authenticator hook: bootstrap token hash -> { runnerId, slug } while live. */
  async lookupBootstrap(hash) {
    const { rows } = await this.pool.query(
      `SELECT id, slug FROM runners WHERE bootstrap_hash = $1 AND status IN ('queued', 'running') AND bootstrap_expires_at > now()`,
      [hash],
    );
    return rows[0] ? { runnerId: rows[0].id, slug: rows[0].slug } : null;
  }

  /**
   * C72: tenant hub. An owns list that can select bootstrap/**, roster.yaml, versions.yaml (its tenant
   * lists) or hub/values.yaml (its tenant or canary sections) is refused before a record or a Job exists,
   * unless the brief's card is on Human Review. The list is read through `cards` (else the reporter client).
   * A missing client or a failed read fails closed.
   */
  async refuseHubTopologyOwns(owns, { slug, cardId }) {
    const hubSlug = this.cfg.hubSlug || 'hub';
    if (!ownsTouchingHubTopology(owns).length || slug !== hubSlug) return;
    if (!cardId) assertHubTopologyOwns(owns, { slug, hubSlug, cardId: null });
    const client = this.cards || this.reporter?.client;
    if (typeof client?.call !== 'function') {
      assertHubTopologyOwns(owns, {
        slug,
        hubSlug,
        cardId,
        detail: `card ${cardId} could not be read`,
      });
    }
    let cardDoc;
    try {
      cardDoc = await client.call(slug, 'planka_get_card', { cardId });
    } catch (err) {
      log.warn('hub topology card read failed', { slug, cardId, error: err.message });
      assertHubTopologyOwns(owns, {
        slug,
        hubSlug,
        cardId,
        detail: `card ${cardId} could not be read`,
      });
    }
    let cardList = cardListName(cardDoc);
    const boardId = cardDoc?.item?.boardId;
    if (!cardList && boardId != null && boardId !== '') {
      try {
        const listsDoc = await client.call(slug, 'planka_list_lists', { boardId: String(boardId) });
        cardList = cardListName(cardDoc, listsDoc);
      } catch (err) {
        log.warn('hub topology list read failed', { slug, cardId, error: err.message });
        assertHubTopologyOwns(owns, {
          slug,
          hubSlug,
          cardId,
          detail: `card ${cardId} could not be read`,
        });
      }
    }
    assertHubTopologyOwns(owns, { slug, hubSlug, cardId, cardList });
  }

  /** Planka client the C72 check uses: an explicit cards client, else the reporter. */
  cardClient() {
    return this.cards || this.reporter?.client || null;
  }

  /**
   * Card-first dispatch (section 4.4). The body is `{ card }` or `{ cardId }` only. The card is read, not created.
   * `route` is `operator` (POST /api/runners), `tenant`, or `hub` (runners_create).
   * A `runner: subagent` card starts a directive and no Job.
   * Hub `pullRequest: false` is the direct preview push. The slug is the one in
   * `site-preview/<slug>`. create() runs assertDirectPreviewBrief, the same check
   * as POST /api/tenants/:slug/runners. The card body stays `{ card }` only.
   * The tenant route also accepts the spoke `site_preview_push` body with no card.
   * That shape is the only cardless dispatch. A promote, a wiki brief, and every
   * other route still require `{ card }`.
   */
  async dispatchCard(
    body,
    principal,
    {
      slug: slugOverride = '',
      route = 'operator',
      actor = '',
      hubAgentAudit = '',
      pullRequest,
      branch,
      previous = null,
      channel,
      sourceId,
      admittedPersona = '',
      requesterSession = '',
      ownershipGeneration = null,
      acceptedAt = null,
      expectedOwner = '',
      submission = null,
      dispatchId = null,
    } = {},
  ) {
    if (previous && (previous.brief || previous.task || previous.body))
      throw new HttpError(400, 'recovery does not accept a brief');
    const slug = slugOverride || (principal.kind === 'hub' ? this.cfg.hubSlug : principal.slug);
    if (route === 'tenant' && isSitePreviewPushBody(body)) {
      this.requireEnabled();
      if (!slug) throw new HttpError(400, 'principal has no tenant');
      await this.refuseIfChildTurn({ principal, slug, runner: 'coding' });
      return this.acceptSitePreviewPush(body, principal, { slug, actor, hubAgentAudit });
    }
    const ref = assertCardOnlyDispatch(body);
    const bodyOrHeaderSub = mergeSubmissions(
      ref.submission ?? null,
      submission != null ? parseDispatchSubmission(submission) : null,
    );
    const effectiveSubmission =
      bodyOrHeaderSub || (previous ? submissionFromPrevious(previous) : null);
    const effectiveDispatchId =
      (typeof dispatchId === 'string' && dispatchId.trim()) || bodyOrHeaderSub?.dispatchId || null;
    if (!slug) throw new HttpError(400, 'principal has no tenant');
    let spec;
    try {
      spec = await this.briefFromCard(slug, ref, {
        channel,
        sourceId,
        principal,
        admittedPersona,
        requesterSession,
      });
    } catch (err) {
      if (err?.briefHeading) {
        await this.noteBriefRefusal({
          slug,
          principal,
          cardId: ref.cardId,
          heading: err.briefHeading,
        });
      }
      throw err;
    }
    const isForkFix = spec.forkRetry?.isForkFix === true;
    const forkParent = isForkFix
      ? await resolveForkParentCardId(this.pool, {
          slug,
          cardId: ref.cardId,
          repo: spec.repo || null,
          forkRetry: spec.forkRetry,
          cardsClient: this.cardClient(),
          boardId: spec.boardId || spec.ownershipBoardId || null,
          cardAccessPersona: spec.cardAccessPersona || null,
        })
      : null;
    const reconcileCardId = forkParent?.parentCardId || ref.cardId;
    const parentCardHash = forkParent?.parentCardHash || null;
    if (!effectiveSubmission && !isForkFix) {
      await this.assertRecoveryOpen(slug, ref.cardId, spec.hash);
    }
    let runSpec = spec;
    if (previous) {
      const budgetUsd = retryBudgetUsd(spec.budgetUsd, previous.budgetUsd);
      if (budgetUsd == null)
        throw new HttpError(
          409,
          `card ${ref.cardId} recovery budget cannot be set below the failed run`,
        );
      runSpec = { ...spec, budgetUsd };
    }
    await this.refuseIfChildTurn({ principal, slug, runner: runSpec.runner });
    if (runSpec.runner === 'subagent') {
      if (pullRequest === false)
        throw new HttpError(400, 'pullRequest false is only a coding runner preview push');
      const expectedSubagentOwner =
        this.issueOwnership && runSpec.canonicalIssue
          ? await this.resolveDispatchIssueOwner({
              slug,
              principal,
              previous,
              expectedOwner,
              admittedPersona,
            })
          : '';
      const plankaPersona =
        principal?.persona &&
        principal.persona !== 'control-api' &&
        principal.persona !== 'checkfix'
          ? principal.persona
          : null;
      const subagentOwnershipCheck =
        this.issueOwnership && runSpec.canonicalIssue
          ? async () => {
              await this.issueOwnership.verifyIssueOwnership({
                slug,
                canonicalIssue: runSpec.canonicalIssue,
                expectedOwner: expectedSubagentOwner,
                authority: principal?.authority || 'verified',
                principal,
                persona: plankaPersona,
                boardId: runSpec.boardId || runSpec.ownershipBoardId || null,
                boardName: runSpec.boardName || null,
                currentCardId: ref.cardId,
                acceptedAt,
                ignoreReservationGeneration: ownershipGeneration,
              });
            }
          : null;
      const subagentDispatchGate = async ({ client }) => {
        try {
          return await evaluateSubagentDispatchGate(this.directives, client || this.pool, {
            slug,
            cardId: ref.cardId,
            reconcileCardId,
            cardHash: spec.hash,
            submission: effectiveSubmission,
            dispatchId: effectiveDispatchId,
            isForkFix,
            parentCardHash,
            policyOk: true,
            inventoryReader: this.dispatchInventoryReader,
          });
        } catch (gateErr) {
          if (gateErr?.details?.code === 'dispatch_outcome_hold') {
            await this.audit
              ?.append?.({
                slug,
                event: 'runner.dispatch-held',
                actor: actorOf(principal),
                subject: String(ref.cardId),
                data: {
                  cardId: String(ref.cardId),
                  action: gateErr.details.action,
                  outcome: gateErr.details.outcome,
                  reason: gateErr.details.reason,
                  runnerId: gateErr.details.runnerId,
                  attempts: gateErr.details.attempts,
                  retriesLeft: gateErr.details.retriesLeft,
                  kind: 'subagent',
                },
              })
              .catch(() => {});
          }
          throw gateErr;
        }
      };
      const admitted = await admitSubagent(
        this.pool,
        {
          slug,
          cardId: ref.cardId,
          rootCardId: reconcileCardId,
          canonicalIssue: runSpec.canonicalIssue || null,
          ownershipCheck: subagentOwnershipCheck,
          dispatchGate: subagentDispatchGate,
          gateRegistry: this.gateRegistry,
        },
        async ({ isRetry, gateResult }) => {
          const child =
            this.cfg.childScope === true
              ? await this.childBudget({ spec: runSpec, principal, slug })
              : null;
          const recoveryCardId = gateResult?.recoveryCardId || reconcileCardId;
          const recoveryCardHash = gateResult?.recoveryCardHash || spec.hash;
          const recoveryPrev = previous || {
            id: effectiveSubmission?.runnerId || null,
            errorClass: null,
          };
          // Record the retry before the directive exists so a failed recovery write
          // cannot leave a delivered run-subagent behind.
          if (isRetry) {
            await this.markRecoveryAttempt(slug, recoveryCardId, recoveryCardHash, recoveryPrev);
          }
          try {
            return await this.startSubagent({
              spec: runSpec,
              ref,
              slug,
              principal,
              previous,
              child,
              rootCardId: reconcileCardId,
              dispatchId: effectiveDispatchId,
            });
          } catch (startErr) {
            // Release the reservation only when the directive was never stored.
            // A later audit, dispatch, or report error leaves the retry consumed.
            if (isRetry && startErr?.directiveStored !== true) {
              await this.rollbackRecoveryAttempt(slug, recoveryCardId, recoveryCardHash).catch(
                () => {},
              );
            }
            throw startErr;
          }
        },
      );
      if (admitted.kind === 'existing') {
        const rec = admitted.runner;
        return {
          kind: 'subagent',
          id: rec.id,
          runId: rec.runId || null,
          directiveId: rec.directiveId || null,
          status: rec.status || 'queued',
          cardId: ref.cardId,
          slug,
        };
      }
      return admitted.runner;
    }
    this.requireEnabled();
    await this.assertBoardSeatsCodingAgent({
      slug,
      boardId: spec.boardId,
      cardId: ref.cardId,
      actor: actor || principal?.persona || principal?.name || principal?.kind || '',
      cardAccess: spec.cardAccess
        ? { cardAccess: spec.cardAccess, cardAccessPersona: spec.cardAccessPersona }
        : null,
    });
    const built = runnerBodyFromCard(runSpec, ref, { previous });
    let input;
    let recordSlug = slug;
    // Hub and operator cards ignore SCOPE.branch today and always allocate card/<id>.
    // `branch:` or `pr:` on those routes checks out that existing head instead.
    // A tenant card with only `branch:` keeps preview-versus-card-branch delivery.
    // `pr:` on any route pins the open pull request and is not a preview push.
    let existingHead = null;
    const pinExistingHead = async () => {
      if (
        isForkFix &&
        spec.branch &&
        !spec.pull &&
        this.pool &&
        typeof this.pool.query === 'function'
      ) {
        const prior = await this.pool.query(
          `SELECT branch FROM runners WHERE slug = $1 AND repo = $2 AND card_id = $3 ORDER BY created_at DESC LIMIT 10`,
          [slug, built.repo, reconcileCardId],
        );
        if ((prior?.rows || []).some((r) => r?.branch === spec.branch)) {
          built.branch = spec.branch;
          built.pullRequest = true;
          return;
        }
      }
      existingHead = await resolveExistingHead(spec, this.github);
      built.branch = existingHead.branch;
      if (existingHead.base) built.base = existingHead.base;
      built.pullRequest = true;
    };
    if (route === 'tenant') {
      if (spec.pull) {
        await pinExistingHead();
      } else {
        // Card-only dispatch cannot carry pullRequest. An ordinary site edit on a
        // content repo with publish-preview pushes site-preview/<slug> and opens no PR.
        // A promotion (SCOPE promote / pullRequest true) stays a pull request.
        const delivery = await this.cardDelivery(slug, spec);
        if (delivery.pullRequest === false) {
          built.pullRequest = false;
          built.branch = delivery.branch;
        } else if (delivery.branch) {
          built.branch = delivery.branch;
        }
      }
      input = validateTenantRunnerInput(built, {
        slug,
        tenantPolicies: this.cfg.tenantPolicies || null,
        tenantRepos: this.cfg.tenantRepos || {},
        tenantPaths: this.cfg.tenantPaths,
        tenantOps: this.cfg.tenantOps,
        maxTimeoutSeconds: this.cfg.timeoutSeconds,
        maxBudgetUsd: this.cfg.maxBudgetUsd,
        llmEnabled: Boolean(this.cfg.llm?.enabled),
        actor,
        hubAgentAudit,
      });
    } else if (route === 'hub' && pullRequest === false) {
      const target = slugFromPreviewBranch(branch);
      if (!target) {
        // Not site-preview/<slug> (main, a tag, a card branch). The existing check refuses it.
        assertDirectPreviewBrief({
          slug,
          repo: built.repo,
          branch: typeof branch === 'string' ? branch : '',
          contentRepo: this.cfg.tenantRepos?.[slug] || null,
          pullRequest: false,
        });
      }
      input = validateTenantRunnerInput(
        { ...built, branch, pullRequest: false },
        {
          slug: target,
          tenantPolicies: this.cfg.tenantPolicies || null,
          tenantRepos: this.cfg.tenantRepos || {},
          tenantPaths: this.cfg.tenantPaths,
          tenantOps: this.cfg.tenantOps,
          maxTimeoutSeconds: this.cfg.timeoutSeconds,
          maxBudgetUsd: this.cfg.maxBudgetUsd,
          llmEnabled: Boolean(this.cfg.llm?.enabled),
        },
      );
      recordSlug = target;
    } else if (route === 'hub') {
      if (spec.pull || spec.branch) await pinExistingHead();
      const policies = this.cfg.repoPolicies || {};
      if (!policyFor(built.repo, policies, 'human')) {
        throw new HttpError(
          403,
          `repo ${built.repo} has no RUNNER_REPO_POLICIES entry whose principals include human; hub runners fail closed`,
        );
      }
      // task.brief is the text the coder receives on claim. body is that same
      // string here; validateRunnerInput may append the card line afterwards.
      if (!extractSources(built.task.brief, { defaultRepo: built.repo }).length) {
        throw new HttpError(
          400,
          'body must cite a source (owner/repo#N, ADR-00N, docs/status/<note>.md or owner/repo:path/file)',
        );
      }
      input = validateRunnerInput(built, {
        allowedRepos: this.cfg.allowedRepos || [],
        repoPolicies: policies,
        principalKind: 'human',
        maxTimeoutSeconds: this.cfg.timeoutSeconds,
        maxBudgetUsd: this.cfg.maxBudgetUsd,
        llmEnabled: Boolean(this.cfg.llm?.enabled),
      });
      input = { ...input, review: true, task: { ...input.task, draft: true } };
    } else {
      if (spec.pull || spec.branch) await pinExistingHead();
      input = validateRunnerInput(built, {
        allowedRepos: this.cfg.allowedRepos,
        repoPolicies: this.cfg.repoPolicies || {},
        principalKind: principal.kind,
        maxTimeoutSeconds: this.cfg.timeoutSeconds,
        maxBudgetUsd: this.cfg.maxBudgetUsd,
        llmEnabled: Boolean(this.cfg.llm?.enabled),
      });
    }
    input = {
      ...input,
      reason: `dispatched from card ${ref.cardId}`,
      owns: validateOwns(spec.owns),
      cardHash: spec.hash,
      ...(spec.cardAccess
        ? { cardAccess: spec.cardAccess, cardAccessPersona: spec.cardAccessPersona }
        : {}),
      ...(spec.reportScope ? { reportScope: spec.reportScope } : {}),
      ...(spec.canonicalIssue ? { canonicalIssue: spec.canonicalIssue } : {}),
      ...(spec.boardId || spec.ownershipBoardId
        ? { boardId: spec.boardId || spec.ownershipBoardId }
        : {}),
      ...(spec.boardName ? { boardName: spec.boardName } : {}),
    };
    if (existingHead) {
      const pin = {
        branch: existingHead.branch,
        ...(existingHead.pr ? { number: existingHead.pr.number, url: existingHead.pr.url } : {}),
      };
      input = {
        ...input,
        branch: existingHead.branch,
        ...(existingHead.base ? { base: existingHead.base } : {}),
        pullRequest: true,
        task: { ...input.task, existingHead: pin },
      };
    }
    input = applyForceDraft(input, { enabled: this.cfg.forceDraft === true });
    // F3. The dispatcher sets provenance after validation, so a task body or a
    // line in the brief cannot. The label does not make the brief trusted.
    if (runSpec.provenance) {
      input = {
        ...input,
        task: {
          ...input.task,
          provenance: runSpec.provenance.label,
          ...(runSpec.provenance.sourceId
            ? { provenanceSourceId: runSpec.provenance.sourceId }
            : {}),
        },
      };
    }
    if (this.cfg.softwareFactory?.enabled && this.cfg.softwareFactory?.playbooks) {
      assertPullRequestBrief(input);
    }
    if (
      input.task?.kind === 'llm' &&
      input.pullRequest !== false &&
      !existingHead &&
      !previous &&
      !isForkFix &&
      this.github
    ) {
      if (spec.dispatchDespiteShipped === true) {
        await this.audit
          ?.append?.({
            slug: recordSlug,
            event: 'runner.dispatch-already-shipped-override',
            actor: actorOf(principal),
            subject: ref.cardId || input.repo,
            data: {
              cardId: ref.cardId || null,
              repo: input.repo,
              base: input.base || 'main',
            },
          })
          .catch(() => {});
      } else {
        const shipped = await checkAlreadyShipped({
          github: this.github,
          repo: input.repo,
          base: input.base || 'main',
          title: input.title,
          brief: input.task?.brief || input.body || '',
          canonicalIssue: input.canonicalIssue || '',
          pull: spec.pull || null,
        });
        if (shipped.alreadyShipped) {
          await this.audit
            ?.append?.({
              slug: recordSlug,
              event: 'runner.dispatch-already-shipped',
              actor: actorOf(principal),
              subject: ref.cardId || input.repo,
              data: {
                cardId: ref.cardId || null,
                repo: input.repo,
                base: shipped.base || input.base || 'main',
                matchType: shipped.matchType,
                matchedRef: shipped.matchedRef,
                sha: shipped.sha || null,
                prNumber: shipped.prNumber ?? null,
                prUrl: shipped.prUrl || null,
              },
            })
            .catch(() => {});
          await this.delegatedFollowup
            ?.handleAlreadyShipped?.({
              slug: recordSlug,
              cardId: ref.cardId,
              repo: input.repo,
              base: shipped.base || input.base || 'main',
              match: shipped,
            })
            .catch(() => {});
          throw new HttpError(
            409,
            `work appears already shipped on ${shipped.base || input.base || 'main'}: ${shipped.reason}`,
            { code: 'already_shipped', match: shipped },
          );
        }
      }
    }
    const notificationOrigin = {
      ...(spec.notificationOrigin || {}),
      ownerPersona:
        spec.agent ||
        spec.notificationOrigin?.ownerPersona ||
        admittedPersona ||
        principal?.persona ||
        '',
      originChannel:
        spec.notificationOrigin?.originChannel || (typeof channel === 'string' ? channel : ''),
      originPrincipalSubject: principal?.kind === 'human' ? principal.subject || '' : '',
      originPrincipalEmail: principal?.kind === 'human' ? principal.email || '' : '',
    };
    const retryExpectedOwner = await this.resolveDispatchIssueOwner({
      slug: recordSlug,
      principal,
      previous,
      expectedOwner,
      admittedPersona,
    });
    const created = await this.create(input, principal, {
      slug: recordSlug,
      ownershipGeneration,
      acceptedAt,
      expectedOwner: retryExpectedOwner,
      notificationOrigin,
      submission: effectiveSubmission,
      previous,
      reconcileCardId,
      isForkFix,
      parentCardHash,
      dispatchId: effectiveDispatchId,
      recoveryCardId: reconcileCardId,
      recoveryCardHash: isForkFix ? parentCardHash || 'fork' : spec.hash,
    });
    if (this.runnerNotifications && created?.id && ref.cardId) {
      await this.runnerNotifications
        .subscribe({
          runnerId: created.id,
          slug: recordSlug,
          cardId: ref.cardId,
          ownerPersona: notificationOrigin.ownerPersona || created.dispatchOwner || '',
          originChannel: notificationOrigin.originChannel || '',
          originThreadId: notificationOrigin.originThreadId || '',
          originConversationId: notificationOrigin.originConversationId || '',
          originPrincipalSubject: notificationOrigin.originPrincipalSubject || '',
          originPrincipalEmail: notificationOrigin.originPrincipalEmail || '',
        })
        .catch((err) =>
          log.warn('runner notification subscribe failed', {
            runner: created.id,
            cardId: ref.cardId,
            error: err?.message || 'unknown',
          }),
        );
    }
    if (this.delegatedFollowup && created?.id && ref.cardId) {
      await this.delegatedFollowup
        .attachRunner({
          slug: recordSlug,
          cardId: ref.cardId,
          runnerId: created.id,
          repo: created.repo || input.repo,
          prNumber: existingHead?.pr?.number ?? null,
          prUrl: existingHead?.pr?.url || '',
          ownerAgent: spec.agent || '',
        })
        .catch((err) =>
          log.warn('delegated followup attachRunner failed', {
            runner: created.id,
            cardId: ref.cardId,
            error: err?.message || 'unknown',
          }),
        );
    }
    return created;
  }

  /**
   * Spoke `site_preview_push` (POST /api/tenants/:slug/runners). The plugin posts
   * title, reason, base main, branch site-preview/<slug>, pullRequest false, and
   * task.kind edit. It has no card parameter. This path does not read Planka and
   * does not open a pull request. A failed publish.yml read must not turn it into
   * one, so this path does not consult the workflow. The card path still does.
   */
  async acceptSitePreviewPush(body, principal, { slug, actor = '', hubAgentAudit = '' }) {
    const contentRepo = this.cfg.tenantRepos?.[slug] || null;
    assertSitePreviewPushBody(body, { slug, contentRepo });
    // The builder's copy rules, before a runner exists: an import of a file the builder skips fails the dev
    // build while the push looks accepted (site-push-check.js).
    assertSitePushBuilds(body.task.ops);
    let input = validateTenantRunnerInput(body, {
      slug,
      tenantPolicies: this.cfg.tenantPolicies || null,
      tenantRepos: this.cfg.tenantRepos || {},
      tenantPaths: this.cfg.tenantPaths,
      tenantOps: this.cfg.tenantOps,
      maxTimeoutSeconds: this.cfg.timeoutSeconds,
      maxBudgetUsd: this.cfg.maxBudgetUsd,
      llmEnabled: Boolean(this.cfg.llm?.enabled),
      actor,
      hubAgentAudit,
      previewDelete: true,
    });
    const branch = previewBranch(slug);
    const task = { ...input.task };
    delete task.draft;
    input = {
      ...input,
      branch,
      pullRequest: false,
      review: false,
      pull: null,
      card: null,
      cardId: null,
      target: 'site',
      task,
    };
    assertDirectPreviewBrief({ slug, repo: input.repo, branch, contentRepo, pullRequest: false });
    return this.create(input, principal, { slug });
  }

  /**
   * Branch and pullRequest for a tenant card dispatch. Reads publish.yml only when the card
   * could be a preview push. A GitHub error keeps the pull-request path (no silent preview).
   */
  async cardDelivery(slug, spec) {
    const contentRepo = this.cfg.tenantRepos?.[slug] || null;
    let publishPreview = false;
    if (
      deliveryNeedsWorkflow(spec, { slug, contentRepo }) &&
      contentRepo &&
      spec.repo === contentRepo
    ) {
      publishPreview = await this.repoHasPublishPreview(spec.repo, spec.base || 'main');
    }
    return resolveCardDelivery(spec, { slug, contentRepo, publishPreview });
  }

  /** True when `.github/workflows/publish.yml` at `ref` has a `publish-preview` job. Cached for five minutes. */
  async repoHasPublishPreview(repo, ref = 'main') {
    const key = `${repo}@${ref}`;
    const now = this.now ? this.now() : Date.now();
    const hit = this.previewWorkflowCache?.get(key);
    if (hit && now - hit.at < 5 * 60 * 1000) return hit.value;
    if (!this.github || typeof this.github.getFile !== 'function') return false;
    let file;
    try {
      file = await this.github.getFile(repo, '.github/workflows/publish.yml', ref);
    } catch (err) {
      log.warn('publish-preview lookup failed', { repo, ref, error: err.message });
      return false;
    }
    const value = publishPreviewJob(file?.text);
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.previewWorkflowCache ||= new Map()).set(key, { at: now, value });
    return value;
  }

  /** 409 once this card hash has had its one retry, or a non-recoverable handoff. A new hash is open. */
  async assertRecoveryOpen(slug, cardId, hash) {
    const row = await this.recoveryRow(slug, cardId, hash);
    if (row && (Number(row.attempts) >= 1 || row.handedOff === true || row.handed_off === true)) {
      throw new HttpError(
        409,
        `card ${cardId} already used its recovery for this brief; edit the card before dispatching again`,
      );
    }
  }

  async recoveryRow(slug, cardId, hash) {
    const { rows } = await this.pool.query(
      `SELECT attempts, handed_off AS "handedOff" FROM runner_recovery WHERE slug = $1 AND card_id = $2 AND card_hash = $3`,
      [slug, cardId, hash],
    );
    return rows[0] || null;
  }

  /** Records the one automatic retry atomically. A second attempt on this hash throws 409. */
  async markRecoveryAttempt(slug, cardId, hash, previous, db = this.pool) {
    const errorClass = previous?.errorClass || null;
    const runnerId = previous?.id || null;
    const { rows } = await db.query(
      `INSERT INTO runner_recovery (slug, card_id, card_hash, attempts, error_class, runner_id, handed_off, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (slug, card_id, card_hash) DO UPDATE
         SET attempts = runner_recovery.attempts + 1,
             error_class = EXCLUDED.error_class,
             runner_id = EXCLUDED.runner_id,
             updated_at = now()
         WHERE runner_recovery.attempts < 1 AND runner_recovery.handed_off = false
       RETURNING attempts`,
      [slug, cardId, hash, 1, errorClass, runnerId, false],
    );
    if (!rows?.length) {
      throw buildDispatchHoldError(
        {
          outcome: 'terminal-failed',
          action: 'blocked',
          runnerId,
          attempts: null,
          retriesLeft: 0,
          reason: 'recovery-used',
        },
        { cardId },
      );
    }
  }

  /** Undo a recovery reservation when the following subagent start fails. */
  async rollbackRecoveryAttempt(slug, cardId, hash, db = this.pool) {
    await db.query(
      `UPDATE runner_recovery SET attempts = 0, updated_at = now()
       WHERE slug = $1 AND card_id = $2 AND card_hash = $3 AND attempts = 1 AND handed_off = false`,
      [slug, cardId, hash],
    );
  }

  /**
   * Resolve the expected issue-ownership identity for card dispatch, preserving the prior
   * authenticated runner owner on automated sweep recovery retries and binding spoke callers
   * to the gateway-stamped `admittedPersona` (`X-Axle-Agent`) when present.
   */
  async resolveDispatchIssueOwner({
    slug,
    principal,
    previous = null,
    expectedOwner = '',
    admittedPersona = '',
  }) {
    if (expectedOwner) return expectedOwner;
    const isSystemRetry =
      Boolean(previous) &&
      (principal?.kind === 'hub' ||
        (principal?.kind === 'hub-agent' && principal?.persona === 'control-api') ||
        (principal?.kind === 'tenant' && principal?.persona === 'checkfix'));
    if (isSystemRetry) {
      const isInternalActor = (owner) =>
        !owner || owner === 'hub-agent:control-api' || owner.endsWith('/checkfix');
      const fromPrev = ownerFromRequester(previous?.requester);
      if (!isInternalActor(fromPrev)) return fromPrev;
      if (previous?.id && typeof this.pool?.query === 'function') {
        try {
          const { rows } = await this.pool.query(
            `SELECT requester FROM runners WHERE id = $1 AND slug = $2 LIMIT 1`,
            [previous.id, slug],
          );
          const fromRow = ownerFromRequester(rows[0]?.requester);
          if (!isInternalActor(fromRow)) return fromRow;
        } catch {
          /* fall through to slug/principal fallback */
        }
      }
      if (slug && slug !== this.cfg.hubSlug) return `tenant:${slug}`;
    }
    const verifiedAdmitted =
      typeof admittedPersona === 'string' && PERSONA_RE.test(admittedPersona.trim().toLowerCase())
        ? admittedPersona.trim().toLowerCase()
        : '';
    if (principal?.kind === 'tenant') {
      const trustedPersona = verifiedAdmitted || principal.admittedAgent || '';
      if (trustedPersona && slug) return `tenant:${slug}/${trustedPersona}`;
    }
    return ownerIdentityForPrincipal(principal) || '';
  }

  /** Read and parse the card. A failed read or a missing section is 400 and creates nothing. */
  async briefFromCard(
    slug,
    ref,
    { channel, sourceId, principal = null, admittedPersona = '', requesterSession = '' } = {},
  ) {
    const client = this.cardClient();
    if (typeof client?.call !== 'function')
      throw new HttpError(400, `card ${ref.cardId} could not be read`);
    let doc;
    let cardAccess = null;
    let reportScope = null;
    try {
      doc = await client.call(slug, 'planka_get_card', { cardId: ref.cardId });
    } catch (err) {
      const attribution =
        principal?.kind === 'tenant' && typeof principal.persona === 'string'
          ? principal.persona.trim().toLowerCase()
          : '';
      const admitted =
        typeof admittedPersona === 'string' && PERSONA_RE.test(admittedPersona.trim().toLowerCase())
          ? admittedPersona.trim().toLowerCase()
          : '';
      if (principal?.kind === 'tenant' && isPlankaTenantKeyMissing(err)) {
        let grant = null;
        try {
          // The session stamp admits the persona. The attribution header must
          // match it when present, and it never selects a grant on its own.
          if (admitted && (!attribution || attribution === admitted)) {
            grant = await this.grants.consume({
              slug,
              persona: admitted,
              operation: CARD_READ,
              cardId: ref.cardId,
            });
          }
        } catch (lookupErr) {
          log.warn('card dispatch grant lookup failed', {
            slug,
            cardId: ref.cardId,
            error: lookupErr.message,
          });
          throw new HttpError(400, `card ${ref.cardId} could not be read`);
        }
        if (!grant) {
          log.warn('card dispatch grant refused', { slug, cardId: ref.cardId });
          throw new HttpError(400, `card ${ref.cardId} could not be read`);
        }
        try {
          doc = await scopedCardReader(client, {
            slug,
            cardId: ref.cardId,
            persona: grant.persona,
          }).read();
          cardAccess = { cardAccess: 'dispatch-grant', cardAccessPersona: grant.persona };
          const boardId = boardIdOf(doc);
          const writer = this.reporter?.persona || REPORT_PERSONA;
          // A grant-backed dispatch must carry a report scope; without one, reporting would fall
          // back to the unscoped legacy path. Refuse admission instead.
          if (!boardId || !PERSONA_RE.test(writer)) {
            const scopeErr = new Error('report scope could not be established');
            scopeErr.code = 'report-scope-missing';
            throw scopeErr;
          }
          const session = requesterSessionKey(requesterSession, grant.persona);
          reportScope = {
            boardId,
            writer,
            ...(session ? { requesterSession: session } : {}),
          };
        } catch (retryErr) {
          log.warn('card dispatch read failed', {
            slug,
            cardId: ref.cardId,
            error: retryErr.message,
          });
          throw new HttpError(400, `card ${ref.cardId} could not be read`);
        }
      } else {
        log.warn('card dispatch read failed', { slug, cardId: ref.cardId, error: err.message });
        throw new HttpError(400, `card ${ref.cardId} could not be read`);
      }
    }
    const item = doc?.item && typeof doc.item === 'object' ? doc.item : {};
    const description = typeof item.description === 'string' ? item.description : '';
    const briefIsData = this.cfg.briefIsData === true;
    const spec = parseCardBrief(description, {
      cardId: ref.cardId,
      maxBudgetUsd: this.cfg.maxBudgetUsd,
      maxTimeoutSeconds: this.cfg.timeoutSeconds,
      briefIsData,
      labels: item.labels,
    });
    // The recovery hash stays the historical section fingerprint, so turning
    // the flag on does not look like an edit of every open card.
    const provenance = briefIsData ? provenanceFromCard(item, { channel, sourceId }) : null;
    const canonicalIssue = this.issueOwnership ? issueFromTrustedCardMetadata(item) : null;
    const notificationOrigin = parseCardNotificationOrigin(item);
    const numericBoardId = boardIdOf(doc);
    const ownershipBoardId =
      numericBoardId ||
      (typeof item?.boardId === 'string' && item.boardId.trim() ? item.boardId.trim() : null) ||
      (typeof doc?.boardId === 'string' && doc.boardId.trim() ? doc.boardId.trim() : null);
    let boardName =
      (typeof item?.boardName === 'string' && item.boardName.trim()
        ? item.boardName.trim()
        : null) ||
      (typeof doc?.boardName === 'string' && doc.boardName.trim() ? doc.boardName.trim() : null) ||
      (typeof doc?.board?.item?.name === 'string' && doc.board.item.name.trim()
        ? doc.board.item.name.trim()
        : null) ||
      (typeof doc?.board?.name === 'string' && doc.board.name.trim()
        ? doc.board.name.trim()
        : null) ||
      null;
    if (!boardName && ownershipBoardId && Array.isArray(doc?.included?.boards)) {
      const match = doc.included.boards.find(
        (b) => String(b?.id ?? '') === String(ownershipBoardId),
      );
      if (typeof match?.name === 'string' && match.name.trim()) boardName = match.name.trim();
    }
    if (!boardName && ownershipBoardId && canonicalIssue && this.issueOwnership?.boards?.size > 0) {
      const callOpts = cardAccess?.cardAccessPersona
        ? { persona: cardAccess.cardAccessPersona }
        : undefined;
      try {
        const boardDoc = await client.call(
          slug,
          'planka_get_board',
          { boardId: ownershipBoardId },
          callOpts,
        );
        const name = boardDoc?.item?.name ?? boardDoc?.name;
        if (typeof name === 'string' && name.trim()) boardName = name.trim();
      } catch {
        try {
          const projDoc = await client.call(slug, 'planka_list_projects', {}, callOpts);
          const boards = Array.isArray(projDoc?.included?.boards)
            ? projDoc.included.boards
            : Array.isArray(projDoc?.projects)
              ? projDoc.projects.flatMap((p) => (Array.isArray(p?.boards) ? p.boards : []))
              : [];
          const match = boards.find((b) => String(b?.id ?? '') === String(ownershipBoardId));
          if (typeof match?.name === 'string' && match.name.trim()) boardName = match.name.trim();
        } catch {
          /* leave boardName null; isScopeCovered fails closed when name-based board filter cannot resolve boardName */
        }
      }
    }
    return {
      ...spec,
      hash: cardContentHash(description),
      ...(canonicalIssue ? { canonicalIssue: canonicalIssue.key } : {}),
      ...(numericBoardId ? { boardId: numericBoardId } : {}),
      ...(ownershipBoardId ? { ownershipBoardId } : {}),
      ...(boardName ? { boardName } : {}),
      ...(provenance ? { provenance } : {}),
      ...(notificationOrigin ? { notificationOrigin } : {}),
      ...(cardAccess || {}),
      ...(reportScope ? { reportScope } : {}),
    };
  }

  async auditBoardMemberRefusal({
    slug,
    actor = '',
    cardId,
    boardId,
    reason,
    error = '',
    role = '',
  }) {
    try {
      await this.audit?.append?.({
        slug,
        event: 'runner.board-member-refused',
        actor: actor || 'unknown',
        subject: String(cardId || ''),
        data: {
          cardId: cardId || null,
          boardId,
          missingMember: CODING_AGENT_USERNAME,
          reason,
          ...(role ? { role } : {}),
          ...(error ? { error: String(error).slice(0, 200) } : {}),
        },
      });
    } catch (err) {
      log.warn('board member refusal audit failed', { slug, cardId, boardId, error: err.message });
    }
  }

  async assertBoardSeatsCodingAgent({ slug, boardId, cardId, actor = '', cardAccess = null }) {
    if (!boardId) return;
    const client = this.cardClient();
    const primaryPersona = String(cardAccess?.cardAccessPersona || '')
      .trim()
      .toLowerCase();
    const options = primaryPersona ? { persona: primaryPersona } : undefined;
    const reportPersona = String(this.reporter?.persona || REPORT_PERSONA)
      .trim()
      .toLowerCase();
    const clientDefaultPersona = String(client?.persona || '')
      .trim()
      .toLowerCase();
    const canFallbackToReporter = Boolean(
      reportPersona &&
        primaryPersona !== reportPersona &&
        (primaryPersona || clientDefaultPersona !== reportPersona),
    );
    const refuseUnreadable = async (error) => {
      await this.auditBoardMemberRefusal({
        slug,
        actor,
        cardId,
        boardId,
        reason: 'board-members-unreadable',
        error,
      });
      throw new HttpError(
        403,
        `board ${boardId} could not be checked for ${CODING_AGENT_USERNAME}; coding dispatch refused before a job was started`,
      );
    };
    const refuseMissing = async () => {
      await this.auditBoardMemberRefusal({
        slug,
        actor,
        cardId,
        boardId,
        reason: 'missing-board-member',
      });
      throw new HttpError(
        403,
        `board ${boardId} does not seat ${CODING_AGENT_USERNAME} (display name ${REPORT_PERSONA}); add ${CODING_AGENT_USERNAME} as a board member before dispatching a runner`,
      );
    };
    let membersDoc;
    try {
      membersDoc = await client.call(slug, 'planka_list_board_members', { boardId }, options);
    } catch (primaryErr) {
      if (!canFallbackToReporter) {
        await refuseUnreadable(primaryErr?.message || String(primaryErr));
      }
      try {
        membersDoc = await client.call(
          slug,
          'planka_list_board_members',
          { boardId },
          { persona: reportPersona },
        );
      } catch (fallbackErr) {
        // The card read already proved boardId exists. In Planka 2.1, GET /boards/:id
        // answers 404 E_NOT_FOUND to a boardUser who is not a member of that board.
        if (isPlankaBoardNotFound(fallbackErr)) {
          await refuseMissing();
        }
        const primaryMsg = String(primaryErr?.message || primaryErr || '');
        const fallbackMsg = String(fallbackErr?.message || fallbackErr || '');
        const combined =
          fallbackMsg && fallbackMsg !== primaryMsg
            ? `${primaryMsg}; fallback (${reportPersona}): ${fallbackMsg}`
            : primaryMsg || fallbackMsg;
        await refuseUnreadable(combined);
      }
    }
    if (!membersDoc || typeof membersDoc !== 'object' || !Array.isArray(membersDoc.members)) {
      await refuseUnreadable('planka_list_board_members returned no members array');
    }
    const members = membersDoc.members;
    const match = members.find(
      (m) =>
        String(m?.username || '')
          .trim()
          .toLowerCase() === CODING_AGENT_USERNAME,
    );
    if (!match) {
      // If any membership lacked a resolved username, absence cannot be proved: treat as unreadable.
      if (members.some((m) => !String(m?.username || '').trim())) {
        await refuseUnreadable('board member list contained unresolved usernames');
      }
      await refuseMissing();
    }
    const role =
      match.role == null || String(match.role).trim() === ''
        ? 'editor'
        : String(match.role).trim().toLowerCase();
    if (role !== 'editor') {
      await this.auditBoardMemberRefusal({
        slug,
        actor,
        cardId,
        boardId,
        reason: 'board-member-not-editor',
        role,
      });
      throw new HttpError(
        403,
        `board ${boardId} seats ${CODING_AGENT_USERNAME} as ${role}, not editor; grant ${CODING_AGENT_USERNAME} editor role before dispatching a runner`,
      );
    }
  }

  /**
   * F2. A caller that is itself a child turn cannot dispatch a runner.
   * The child is the open `run-subagent` whose seat is this caller's persona.
   * A subagent dispatch is a child of a child. Any other dispatch is a runner
   * dispatch from a child turn. Both are 403 before a row or a directive.
   * The flag off skips this. Card text is not read.
   */
  async refuseIfChildTurn({ principal, slug, runner }) {
    if (this.cfg.childScope !== true) return;
    const persona = String(principal?.persona || '');
    if (!persona || typeof this.directives?.activeSubagent !== 'function') return;
    const child = await this.directives.activeSubagent({ slug, agent: persona });
    if (!child) return;
    const subagent = runner === 'subagent';
    await this.noteChildScopeRefusal({
      slug,
      principal,
      reason: subagent ? 'child' : 'child-turn',
      parentCardId: child.params?.parent?.cardId || null,
    });
    if (subagent) throw new HttpError(403, 'a child of a child is refused');
    throw new HttpError(403, 'a runner dispatch from a child turn is refused');
  }

  /**
   * F2. The parent is the caller's active runner, never a line on the card.
   * No active card: the child still omits runner dispatch, and there is no
   * budget to cap. A budget above the remainder is 403 before a directive.
   */
  async childBudget({ spec, principal, slug }) {
    const parent = await this.callerParent({ principal, slug });
    if (!parent) return { omitRunnerDispatch: true, parent: null };
    const remaining = remainingUsd(parent.budgetUsd, parentSpend(parent.result));
    if (budgetExceeds(spec.budgetUsd, remaining)) {
      await this.noteChildScopeRefusal({
        slug,
        principal,
        reason: 'budget',
        parentCardId: parent.cardId,
        budgetUsd: spec.budgetUsd,
        remainingUsd: remaining,
      });
      throw new HttpError(
        403,
        `child budget_usd ${spec.budgetUsd} is above the parent's remaining ${remaining}; refused before a job or a directive`,
      );
    }
    return {
      omitRunnerDispatch: true,
      parent: {
        cardId: parent.cardId,
        runnerId: parent.id,
        budgetUsd: parent.budgetUsd,
        remainingUsd: remaining,
      },
    };
  }

  /** The card this caller is working: their newest queued or running runner. */
  async callerParent({ principal, slug }) {
    const requester = actorOf(principal);
    const { rows } = await this.pool.query(
      `SELECT id, card_id AS "cardId", budget_usd AS "budgetUsd", result FROM runners WHERE requester = $1 AND slug = $2 AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1`,
      [requester, slug],
    );
    const row = rows[0];
    if (!row?.cardId) return null;
    return row;
  }

  async noteChildScopeRefusal({
    slug,
    principal,
    reason,
    parentCardId = null,
    budgetUsd = null,
    remainingUsd: remaining = null,
  }) {
    try {
      await this.audit?.append?.({
        slug,
        event: 'runner.child-scope-refused',
        actor: actorOf(principal),
        subject: String(parentCardId || ''),
        data: {
          reason,
          parentCardId,
          ...(budgetUsd != null ? { budgetUsd } : {}),
          ...(remaining != null ? { remainingUsd: remaining } : {}),
        },
      });
    } catch (err) {
      log.warn('child scope refusal audit failed', { slug, reason, error: err.message });
    }
  }

  /**
   * Gateway task sub-agent. No runner row and no Job. The child task is the card sections.
   * `previous` is the failed run state a recovery retry appends; a first dispatch omits it.
   * `child` is the F2 scope (parent from the caller, and the dispatch tools to omit).
   */
  async startSubagent({
    spec,
    ref,
    slug,
    principal,
    previous = null,
    child = null,
    rootCardId = null,
    dispatchId = null,
  }) {
    if (!this.directives || typeof this.directives.create !== 'function') {
      throw new HttpError(503, 'sub-agent dispatch needs directives');
    }
    const task = subagentTaskFromCard(spec, { previous });
    const runId = randomUUID();
    const reason = `dispatched from card ${ref.cardId}`;
    // The child's own key. The secret stays in this process long enough to
    // mint and is not stored on the directive or returned. Spend is read
    // back by the alias. A parent budget with no key admin is 503 before
    // a directive exists.
    let llm = null;
    if (child?.parent) {
      if (!this.llmKeys?.enabled) {
        throw new HttpError(503, 'a child model key is not configured; refused before a directive');
      }
      llm = await this.llmKeys.mint({
        runnerId: runId,
        slug,
        cardId: ref.cardId,
        budgetUsd: spec.budgetUsd,
        maxBudgetUsd: runCeilingUsd(this.cfg, spec.budgetUsd),
        durationSeconds: (spec.timeoutSeconds || 600) + (this.cfg.llm?.keyGraceSeconds ?? 300),
        model: this.cfg.llm?.model || '',
        requester: actorOf(principal),
        extraTags: [`parent:${child.parent.cardId}`, 'child:1'],
      });
    }
    const params = {
      runId,
      agent: spec.agent,
      ...(spec.cardAccess
        ? { cardAccess: spec.cardAccess, cardAccessPersona: spec.cardAccessPersona }
        : {}),
      ...(spec.reportScope
        ? { reportScope: { ...spec.reportScope, runId, cardId: ref.cardId, slug } }
        : {}),
      cardId: ref.cardId,
      rootCardId: rootCardId || ref.cardId,
      cardHash: spec.hash || null,
      ...(dispatchId ? { dispatchId } : {}),
      card: ref.card,
      title: spec.title,
      task,
      budgetUsd: spec.budgetUsd,
      timeoutSeconds: spec.timeoutSeconds,
      tier: spec.tier,
      repo: spec.repo || null,
      ...(spec.modelTier && spec.sessionModel
        ? { model: spec.sessionModel, modelTier: spec.modelTier }
        : {}),
      ...(child?.omitRunnerDispatch ? { omitRunnerDispatch: true } : {}),
      ...(child?.parent ? { parent: child.parent } : {}),
      ...(llm ? { llmKeyAlias: llm.alias } : {}),
      ...(spec.provenance
        ? {
            provenance: spec.provenance.label,
            ...(spec.provenance.sourceId ? { provenanceSourceId: spec.provenance.sourceId } : {}),
          }
        : {}),
    };
    // Store the report scope before the child exists, so a grant-backed child never runs unscoped.
    if (params.reportScope) {
      try {
        await this.reportScopes.put({
          runId,
          slug,
          boardId: params.reportScope.boardId,
          cardId: ref.cardId,
          writer: params.reportScope.writer,
          requesterSession: params.reportScope.requesterSession,
        });
      } catch (err) {
        if (llm) await this.llmKeys.revoke(llm.alias);
        throw err;
      }
    }
    let directive;
    try {
      directive = await this.directives.create(
        slug,
        { type: 'run-subagent', reason, ticket: '', params },
        principal,
      );
    } catch (err) {
      if (llm) await this.llmKeys.revoke(llm.alias);
      if (params.reportScope) await this.reportScopes.revoke(runId).catch(() => {});
      if (err?.code === '23505' && err?.constraint === 'directives_active_subagent_card_idx') {
        throw new HttpError(
          409,
          `dispatch held for card ${ref.cardId} (an open subagent already holds this card)`,
          {
            code: 'dispatch_outcome_hold',
            hold: true,
            action: 'wait',
            outcome: 'active',
            reason: 'runner-active',
            runnerId: null,
            attempts: null,
            retriesLeft: null,
            attemptsStatus: 'unknown',
            retriesLeftStatus: 'unknown',
          },
        );
      }
      throw err;
    }
    try {
      return await this.finishSubagentStart({
        directive,
        runId,
        spec,
        ref,
        slug,
        principal,
        params,
        task,
        child,
        llm,
      });
    } catch (err) {
      if (err && typeof err === 'object') err.directiveStored = true;
      throw err;
    }
  }

  async finishSubagentStart({
    directive,
    runId,
    spec,
    ref,
    slug,
    principal,
    params,
    task,
    child,
    llm,
  }) {
    const run = {
      id: runId,
      agent: spec.agent,
      slug,
      cardId: ref.cardId,
      card: ref.card,
      title: spec.title,
      budgetUsd: spec.budgetUsd,
      requester: actorOf(principal),
      modelTier: params.modelTier || null,
      model: params.model || null,
      ...(params.reportScope ? { reportScope: params.reportScope } : {}),
    };
    const client = this.reporter?.client || this.cardClient();
    await postSubagentReport(
      run,
      'queued',
      {},
      {
        client,
        persona: this.reporter?.persona || REPORT_PERSONA,
        audit: this.audit,
        loadScope: (scopeId) => this.reportScopes.get(scopeId),
        revokeScope: (scopeId) => this.reportScopes.revoke(scopeId),
      },
    );
    return {
      kind: 'subagent',
      id: `subagent:${runId}`,
      runId,
      directiveId: directive?.id || null,
      status: 'queued',
      agent: spec.agent,
      cardId: ref.cardId,
      card: ref.card,
      title: spec.title,
      budgetUsd: spec.budgetUsd,
      timeoutSeconds: spec.timeoutSeconds,
      task,
      slug,
      ...(spec.modelTier ? { modelTier: spec.modelTier, model: spec.sessionModel } : {}),
      ...(child?.parent ? { parent: child.parent } : {}),
      ...(llm ? { llmKeyAlias: llm.alias } : {}),
    };
  }

  async create(
    input,
    principal,
    {
      slug: slugOverride = '',
      ownershipGeneration = null,
      acceptedAt = null,
      expectedOwner = '',
      notificationOrigin = null,
      submission = null,
      previous = null,
      reconcileCardId = null,
      isForkFix = false,
      parentCardHash = null,
      dispatchId = null,
      recoveryCardId = null,
      recoveryCardHash = null,
    } = {},
  ) {
    const effectiveSubmission =
      submission != null
        ? parseDispatchSubmission(submission)
        : previous != null
          ? submissionFromPrevious(previous)
          : null;
    const effectiveDispatchId =
      (typeof dispatchId === 'string' && dispatchId.trim()) ||
      effectiveSubmission?.dispatchId ||
      null;
    const cardId = input.cardId || null;
    const rootCardId = reconcileCardId ? String(reconcileCardId) : cardId ? String(cardId) : null;
    const attachPolicyClassification = async (err, targetSlug) => {
      if (!(err instanceof HttpError) || !cardId) return;
      if (!effectiveSubmission && !isForkFix) return;
      const effectiveCardId = rootCardId || String(cardId);
      const rawCardId = String(cardId);
      const sub = effectiveSubmission || {
        acknowledged: false,
        runnerId: null,
        transport: 'fork-dispatch',
      };
      const { inventory, inventoryComplete } = await readAuthoritativeCardInventory(this.pool, {
        slug: targetSlug,
        cardId: rawCardId,
        reconcileCardId: effectiveCardId,
        runnerId: sub.runnerId || null,
        dispatchId: effectiveDispatchId,
        inventoryReader: this.dispatchInventoryReader,
      });
      const slugStr = String(targetSlug || '');
      const normalizedInventory = Array.isArray(inventory)
        ? inventory.map((row) => {
            if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
            const isLineage =
              (!row.slug || row.slug === slugStr) &&
              (row.cardId === rawCardId ||
                row.cardId === effectiveCardId ||
                (effectiveCardId && row.rootCardId === effectiveCardId));
            return isLineage ? { ...row, cardId: effectiveCardId } : row;
          })
        : inventory;
      const decision = classifyDispatchOutcome({
        cardId: effectiveCardId,
        submission: sub,
        inventory: normalizedInventory,
        inventoryComplete,
        recoveryAttempts: null,
        ownershipOk: true,
        policyOk: false,
      });
      err.details = {
        ...(err.details || {}),
        classification: decision,
        attempts: decision.attempts,
        retriesLeft: decision.retriesLeft,
        attemptsStatus: decision.attempts === null ? 'unknown' : decision.attempts,
        retriesLeftStatus: decision.retriesLeft === null ? 'unknown' : decision.retriesLeft,
      };
    };
    this.requireEnabled();
    if (input.pull) {
      if (principal.kind !== 'hub-agent')
        throw new HttpError(403, 'repairing a pull request is a hub-agent action');
      input = await this.prepareRepair(input);
    }
    const requester = actorOf(principal);
    // Tenant-scoped briefs (POST /api/tenants/:slug/runners) are recorded on that tenant even when the hub
    // token files them on the tenant's behalf; everything else the hub files is the hub's.
    const slug = slugOverride || (principal.kind === 'hub' ? this.cfg.hubSlug : principal.slug);
    if (!slug) throw new HttpError(400, 'principal has no tenant');
    if (codingPolicyUnbound(input, { enabled: this.cfg.policyFailClosed === true })) {
      const principalKind = principal?.kind || 'unknown';
      try {
        await this.audit?.append?.({
          slug,
          event: 'runner.policy-refused',
          actor: requester,
          subject: String(input.repo || ''),
          data: { repo: input.repo, principalKind, reason: 'unbound' },
        });
      } catch (err) {
        log.warn('runner policy refusal audit failed', { repo: input.repo, error: err.message });
      }
      const policyErr = new HttpError(
        403,
        `repo ${input.repo} has no runner policy binding principal ${principalKind}; ` +
          'coding dispatch refused before a job was started',
      );
      await attachPolicyClassification(policyErr, slug);
      throw policyErr;
    }
    // S012: at most runners.maxActiveCoding queued or running coding runs on this hub. Every coding
    // Job runs in the one runners namespace, so llm rows of every slug count.
    const codingCap = this.cfg.maxActiveCoding;
    if (typeof codingCap === 'number' && input.task?.kind === 'llm') {
      const active = await this.pool.query(
        `SELECT id, task FROM runners WHERE status IN ('queued', 'running')`,
      );
      const running = active.rows.filter((r) => r.task?.kind === 'llm').length;
      if (running >= codingCap) {
        try {
          await this.audit?.append?.({
            slug,
            event: 'runner.cap-refused',
            actor: requester,
            subject: String(input.repo || ''),
            data: { repo: input.repo, running, cap: codingCap },
          });
        } catch (err) {
          log.warn('runner cap refusal audit failed', { repo: input.repo, error: err.message });
        }
        throw new HttpError(
          429,
          `coding run cap reached: ${running} coding runs are queued or running ` +
            `(runners.maxActiveCoding ${codingCap}); dispatch again when one finishes`,
        );
      }
    }
    if (effectiveSubmission && !cardId) {
      const decision = classifyDispatchOutcome({
        cardId: null,
        submission: effectiveSubmission,
        inventory: null,
        inventoryComplete: false,
        recoveryAttempts: null,
        ownershipOk: false,
        policyOk: true,
      });
      throw buildDispatchHoldError(decision, { cardId: null });
    }
    const owns = Array.isArray(input.owns) ? input.owns : [];
    // Before any fetch, row or Job: topology owns for the hub tenant need a Human Review card (C72).
    try {
      await this.refuseHubTopologyOwns(owns, { slug, cardId });
      // llm tasks carry the repo policy paths. Card OWNS outside those paths used to fail only after
      // the coder edited the checkout. Refuse them here so no Job is started.
      if (Array.isArray(input.task?.paths)) assertOwnsInsidePolicy(owns, input.task.paths);
    } catch (policyErr) {
      await attachPolicyClassification(policyErr, slug);
      throw policyErr;
    }
    const runnerProfile = this.runnerProfileFor(slug, input.repo);
    const verifyLines = Array.isArray(input.task?.verify) ? input.task.verify : [];
    const needsPython = verifyLines.some((line) => {
      const c = classifyVerifyLine(line);
      return c.kind === 'command' && c.requiresPython === true;
    });
    if (needsPython && runnerProfile !== 'python-chromium') {
      throw new HttpError(
        400,
        `VERIFY command requires runnerProfile "python-chromium" on repository ${input.repo}`,
      );
    }
    const template = this.loadTemplate(runnerProfile);
    const id = randomUUID();
    const timeoutSeconds = input.timeoutSeconds || null;
    const branch =
      (await this.resolveBranch({
        slug,
        repo: input.repo,
        branch: input.branch,
        cardId: isForkFix && rootCardId ? rootCardId : cardId,
        allowedCardIds: isForkFix && rootCardId ? [cardId, rootCardId] : null,
        title: input.title,
        resume: input.task?.resume !== false,
        freshId: id,
      })) || `runner/${id.slice(0, 8)}`;
    // Atomic admission (work-topology unit 1). The lease is (slug, card, branch)
    // over the active set. An identical dispatch of an active row returns that
    // runner and spends nothing. A changed brief is 409. The insert records the
    // generation only when no active row holds the lease.
    const dispatchOwner = resolveDispatchOwner(requester);
    const canonicalIssue =
      this.issueOwnership && input.canonicalIssue
        ? canonicalIssueRef(input.canonicalIssue).key
        : null;
    let resolvedOwnershipGen =
      this.issueOwnership && canonicalIssue
        ? (ownershipGeneration ?? input.ownershipGeneration ?? null)
        : null;
    const existingPrNum = input.task?.existingHead?.number ?? input.task?.existingHead?.prNumber;
    const allowPullNumbers = existingPrNum ? [Number(existingPrNum)] : [];
    const expectedIssueOwner = expectedOwner || ownerIdentityForPrincipal(principal) || '';
    const plankaReadPersona =
      principal?.persona && principal.persona !== 'control-api' && principal.persona !== 'checkfix'
        ? principal.persona
        : null;
    const ownershipCheck =
      this.issueOwnership && canonicalIssue
        ? async ({ client }) => {
            const verified = await this.issueOwnership.verifyIssueOwnership({
              slug,
              canonicalIssue,
              expectedOwner: expectedIssueOwner,
              authority: principal?.authority || 'verified',
              principal,
              persona: plankaReadPersona,
              boardId: input.boardId || null,
              boardName: input.boardName || null,
              currentCardId: cardId,
              allowPullNumbers,
              acceptedAt,
              ignoreReservationGeneration: resolvedOwnershipGen,
              db: client,
            });
            if (resolvedOwnershipGen == null && verified?.reservation?.generation != null) {
              resolvedOwnershipGen = Number(verified.reservation.generation);
            }
          }
        : null;
    const dispatchGate = cardId
      ? async ({ client }) => {
          try {
            return await evaluateCardDispatchGate(client, {
              slug,
              cardId,
              reconcileCardId: rootCardId,
              branch,
              cardHash: input.cardHash ?? null,
              submission: effectiveSubmission,
              dispatchId: effectiveDispatchId,
              isForkFix,
              parentCardHash,
              policyOk: true,
              inventoryReader: this.dispatchInventoryReader,
            });
          } catch (gateErr) {
            if (gateErr?.details?.code === 'dispatch_outcome_hold') {
              await this.audit
                ?.append?.({
                  slug,
                  event: 'runner.dispatch-held',
                  actor: requester,
                  subject: String(cardId),
                  data: {
                    cardId: String(cardId),
                    action: gateErr.details.action,
                    outcome: gateErr.details.outcome,
                    reason: gateErr.details.reason,
                    runnerId: gateErr.details.runnerId,
                    attempts: gateErr.details.attempts,
                    retriesLeft: gateErr.details.retriesLeft,
                  },
                })
                .catch(() => {});
            }
            throw gateErr;
          }
        }
      : null;
    const admitted = await admitExecution(
      this.pool,
      {
        slug,
        cardId,
        rootCardId,
        branch,
        cardHash: input.cardHash ?? null,
        canonicalIssue,
        ownershipGeneration: resolvedOwnershipGen,
        ownershipCheck,
        dispatchGate,
        allowIdempotentShortCircuit:
          !effectiveSubmission && !isForkFix && !this.dispatchInventoryReader,
        gateRegistry: this.gateRegistry,
      },
      async ({
        generation,
        supersedesRunnerId,
        client = this.pool,
        isRetry = false,
        gateResult = null,
      }) => {
        const fetched = await this.materializeFetches(input.repo, input.task, {
          slug,
          hubAgentAudit: input.hubAgentAudit || '',
        });
        let task = fetched.task;
        if (this.cfg.auditRecord === true && task?.kind === 'llm') {
          task = { ...task, runId: randomUUID() };
        }
        const direct = input.pullRequest === false;
        assertDirectPreviewBrief({
          slug,
          repo: input.repo,
          branch,
          contentRepo: this.cfg.tenantRepos?.[slug] || null,
          // biome-ignore lint/complexity/noUselessTernary: ternary is existing and left unchanged
          pullRequest: direct ? false : true,
        });
        const review = direct ? false : input.review;
        const jobName = `runner-${id.slice(0, 8)}`;
        const boot = mintRunnerBootstrapToken(id);
        const parentRunId =
          input.parentRunId || task?.parent?.runnerId || supersedesRunnerId || null;
        let parentMeta = null;
        if (parentRunId) {
          try {
            const parentRes = await this.pool.query(
              `SELECT build_id AS "buildId", target, track FROM runners WHERE id = $1`,
              [parentRunId],
            );
            parentMeta = parentRes.rows[0] || null;
          } catch {
            parentMeta = null;
          }
        }
        const laneTarget =
          inferLaneTarget({
            target: input.target ?? parentMeta?.target ?? null,
            pullRequest: !direct,
            branch,
            owns,
            task,
          }) || null;
        const laneTrack = input.track ?? parentMeta?.track ?? null;
        const buildId = resolveBuildId({
          buildId: input.buildId ?? null,
          parentBuildId: parentMeta?.buildId ?? null,
          cardId,
          target: laneTarget,
          runnerId: id,
        });
        const reviewId = input.reviewId ?? null;
        const coderRuns = input.coderRuns ?? (task?.kind === 'llm' ? 1 : 0);
        const changeRounds = input.changeRounds ?? 0;
        const elapsedMs = input.elapsedMs ?? null;
        const outcome = input.outcome ?? 'queued';
        // Store the report scope before the runner row (keyed by the new id). A scope failure then
        // creates nothing; a later INSERT failure leaves only a scope for an id no runner has.
        const scoped = Boolean(input.reportScope?.boardId && cardId);
        if (scoped) {
          await this.reportScopes.put({
            runId: id,
            slug,
            boardId: input.reportScope.boardId,
            cardId,
            writer: input.reportScope.writer,
            requesterSession: input.reportScope.requesterSession,
          });
        }
        const insertSql = `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, ticket, review, pull_request, status, job_name, bootstrap_hash, bootstrap_expires_at, card, card_id, root_card_id, dispatch_id, budget_usd, timeout_seconds, tier, owns, llm_key_alias, card_hash, dispatch_generation, dispatch_owner, supersedes_runner_id, build_id, parent_run_id, review_id, target, track, coder_runs, change_rounds, elapsed_ms, outcome, canonical_issue, issue_ownership_generation)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'queued',$14,$15, now() + ($16 || ' seconds')::interval, $17, $18, $19, $20, $21, $22, $23, $24, NULL, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39)`;
        const insertArgs = [
          id,
          slug,
          requester,
          input.repo,
          input.base,
          branch,
          input.title,
          input.body,
          JSON.stringify(task),
          input.reason,
          input.ticket,
          review,
          !direct,
          jobName,
          boot.hash,
          String(this.cfg.bootstrapTtlSeconds),
          input.card || null,
          cardId,
          rootCardId,
          effectiveDispatchId,
          input.budgetUsd ?? null,
          timeoutSeconds,
          input.tier || null,
          JSON.stringify(owns),
          input.cardHash || null,
          generation,
          dispatchOwner,
          supersedesRunnerId,
          buildId,
          parentRunId,
          reviewId,
          laneTarget,
          laneTrack,
          coderRuns,
          changeRounds,
          elapsedMs,
          outcome,
          canonicalIssue,
          resolvedOwnershipGen,
        ];
        const effRecoveryCardId = recoveryCardId || gateResult?.recoveryCardId || rootCardId;
        const effRecoveryCardHash =
          recoveryCardHash || gateResult?.recoveryCardHash || input.cardHash || null;
        const shouldRecordRecovery = Boolean(isRetry && effRecoveryCardId && effRecoveryCardHash);
        const recoveryPrev = previous || {
          id: effectiveSubmission?.runnerId || null,
          errorClass: null,
        };
        const needsTx =
          typeof this.pool.connect === 'function' &&
          ((this.issueOwnership && canonicalIssue && resolvedOwnershipGen != null) ||
            shouldRecordRecovery);
        try {
          if (needsTx) {
            // Short DB-only transaction: zero network I/O and zero nested pool queries.
            const txClient = await this.pool.connect();
            try {
              await txClient.query('BEGIN');
              await txClient.query(insertSql, insertArgs);
              if (this.issueOwnership && canonicalIssue && resolvedOwnershipGen != null) {
                await this.issueOwnership.bindRunner(
                  txClient,
                  slug,
                  canonicalIssue,
                  resolvedOwnershipGen,
                  id,
                  { leaseMs: (Number(timeoutSeconds) || 0) * 1000 },
                );
              }
              if (shouldRecordRecovery) {
                await this.markRecoveryAttempt(
                  slug,
                  effRecoveryCardId,
                  effRecoveryCardHash,
                  recoveryPrev,
                  txClient,
                );
              }
              await txClient.query('COMMIT');
            } catch (txErr) {
              await txClient.query('ROLLBACK').catch(() => {});
              throw txErr;
            } finally {
              if (typeof txClient.release === 'function') txClient.release();
            }
          } else {
            await client.query(insertSql, insertArgs);
            if (this.issueOwnership && canonicalIssue && resolvedOwnershipGen != null) {
              await this.issueOwnership.bindRunner(
                client,
                slug,
                canonicalIssue,
                resolvedOwnershipGen,
                id,
                { leaseMs: (Number(timeoutSeconds) || 0) * 1000 },
              );
            }
            if (shouldRecordRecovery) {
              try {
                await this.markRecoveryAttempt(
                  slug,
                  effRecoveryCardId,
                  effRecoveryCardHash,
                  recoveryPrev,
                  client,
                );
              } catch (recErr) {
                await this.pool
                  .query(
                    `UPDATE runners SET status = 'failed', result = $2, completed_at = now(), bootstrap_hash = NULL WHERE id = $1`,
                    [id, JSON.stringify({ error: 'recovery record failed' })],
                  )
                  .catch(() => {});
                await this.releaseIssueOwnership({
                  id,
                  slug,
                  cardId,
                  canonicalIssue,
                  issueOwnershipGeneration: resolvedOwnershipGen,
                }).catch(() => {});
                throw recErr;
              }
            }
          }
        } catch (err) {
          if (scoped) await this.reportScopes.revoke(id).catch(() => {});
          if (
            err?.code !== '23505' ||
            (err?.constraint !== 'runners_active_card_idx' &&
              err?.constraint !== 'runners_active_lease_idx' &&
              err?.constraint !== 'runners_active_issue_idx')
          )
            throw err;
          const winnerId = await resolveUniqueViolation(this.pool, err, {
            slug,
            cardId,
            rootCardId,
            branch,
            cardHash: input.cardHash ?? null,
            canonicalIssue,
            hasExplicitSubmission: Boolean(effectiveSubmission || isForkFix),
          });
          return { existingId: winnerId };
        }
        return {
          id,
          generation,
          supersedesRunnerId,
          media: fetched.media,
          direct,
          review,
          jobName,
          boot,
          task,
          lane: { buildId, parentRunId, target: laneTarget, track: laneTrack },
        };
      },
    );
    if (admitted.runner?.existingId) return await this.get(admitted.runner.existingId);
    if (admitted.kind === 'existing') return await this.get(admitted.runner);
    const { generation, supersedesRunnerId, media, direct, review, jobName, boot, task, lane } =
      admitted.runner;
    if (this.runnerNotifications && (cardId || notificationOrigin)) {
      await this.runnerNotifications
        .subscribe({
          runnerId: id,
          slug,
          cardId: cardId || '',
          ownerPersona: notificationOrigin?.ownerPersona || dispatchOwner,
          originChannel: notificationOrigin?.originChannel || '',
          originThreadId: notificationOrigin?.originThreadId || '',
          originConversationId: notificationOrigin?.originConversationId || '',
          originPrincipalSubject: notificationOrigin?.originPrincipalSubject || '',
          originPrincipalEmail: notificationOrigin?.originPrincipalEmail || '',
        })
        .catch((err) =>
          log.warn('runner notification subscribe failed', {
            runner: id,
            cardId: cardId || null,
            error: err?.message || 'unknown',
          }),
        );
    }
    input = { ...input, task };
    const mintBlock = await this.workflowPermissionBlock(input.task, input.repo, requester, owns);
    if (mintBlock) {
      await this.failQueuedRunner(id, {
        slug,
        requester,
        repo: input.repo,
        jobName,
        error: mintBlock,
      });
      throw new HttpError(422, mintBlock);
    }
    const manifest = renderJob(template, {
      id,
      namespace: this.cfg.namespace,
      requester,
      repo: input.repo,
      controlApiUrl: this.cfg.controlApiUrl,
      bootstrapToken: boot.token,
      timeoutSeconds: timeoutSeconds || this.cfg.timeoutSeconds,
      childScope: this.cfg.childScope === true,
      playbooks: Boolean(this.cfg.softwareFactory?.enabled && this.cfg.softwareFactory?.playbooks),
    });
    if (input.task?.runId) {
      try {
        await this.writeOpeningRecord({
          id,
          slug,
          requester,
          input,
          manifest,
          lane,
        });
      } catch (err) {
        log.error('runner audit record write failed', { id, error: err.message });
        await this.failQueuedRunner(id, {
          slug,
          requester,
          repo: input.repo,
          jobName,
          error: 'audit record could not be written',
        });
        throw new HttpError(503, 'audit record could not be written; no job was started');
      }
    }
    try {
      await this.kube.createJob(this.cfg.namespace, manifest);
    } catch (err) {
      log.error('runner job creation failed', { id, error: err.message, status: err.status });
      const http = runnerK8sError(err);
      await this.pool.query(
        `UPDATE runners SET status = 'failed', result = $2, completed_at = now(), bootstrap_hash = NULL WHERE id = $1`,
        [id, JSON.stringify({ error: 'job creation failed', detail: http.message })],
      );
      await this.releaseIssueOwnership({
        id,
        slug,
        cardId,
        canonicalIssue,
        issueOwnershipGeneration: resolvedOwnershipGen,
      });
      await this.audit.append({
        slug,
        event: 'runner.failed',
        actor: 'control-api',
        subject: id,
        data: withRunId(input.task, {
          requester,
          repo: input.repo,
          jobName,
          error: 'job creation failed',
        }),
      });
      await this.notifyTicketOnTerminal(
        { id, slug, ticket: input.ticket, task: input.task, status: 'failed' },
        'failed',
      );
      await this.notifyRunnerNotificationsOnTerminal(
        {
          id,
          slug,
          cardId,
          dispatchOwner,
          repo: input.repo,
          title: input.title,
          status: 'failed',
        },
        'failed',
        { error: `job creation failed: ${http.message}` },
      );
      throw http;
    }
    if (input.repair) {
      await this.audit.append({
        slug,
        event: 'runner.repair',
        actor: requester,
        subject: id,
        data: {
          repo: input.repo,
          pull: input.repair.pull,
          branch,
          base: input.base,
          mergeClass: input.repair.mergeClass,
          colour: input.repair.colour,
          files: input.repair.files.slice(0, 50),
          persona: principal.persona || null,
        },
      });
    }
    await this.audit.append({
      slug,
      event: 'runner.created',
      actor: requester,
      subject: id,
      data: withRunId(input.task, {
        repo: input.repo,
        base: input.base,
        branch,
        title: input.title,
        jobName,
        review,
        pullRequest: !direct,
        reason: input.reason,
        ticket: input.ticket,
        card: input.card || null,
        cardId,
        budgetUsd: input.budgetUsd ?? null,
        timeoutSeconds,
        tier: input.tier || null,
        owns,
        dispatchGeneration: generation,
        dispatchOwner,
        supersedesRunnerId,
        ...(media.length ? { media } : {}),
        ...(input.hubAgentAudit ? { hubAgentAudit: input.hubAgentAudit } : {}),
        ...(input.cardAccess
          ? { cardAccess: input.cardAccess, persona: input.cardAccessPersona }
          : {}),
        ...(input.task?.provenance ? { provenance: input.task.provenance } : {}),
        ...(input.task?.provenanceSourceId
          ? { provenanceSourceId: input.task.provenanceSourceId }
          : {}),
      }),
    });
    if (this.chat?.enabled) {
      this.chat
        .post(
          `:robot_face: runner \`${id.slice(0, 8)}\` queued by ${requester}: ${input.title} (${input.repo})`,
          { runner: id },
        )
        .catch(() => {});
    }
    const created = await this.get(id);
    this.reporter?.fire(created, 'queued');
    return created;
  }

  /**
   * Pin a hub-agent brief onto an open pull request's head. The class is the files
   * on that head plus the fix paths. Green and class a stay. Red, including a fix
   * that touches a tool allowlist or a policy, is refused before a Job exists.
   * The repair does not mark the pull request draft.
   */
  async prepareRepair(input) {
    if (
      !this.github ||
      typeof this.github.pullRequest !== 'function' ||
      typeof this.github.pullRequestFiles !== 'function'
    ) {
      throw new HttpError(503, 'pull repair needs the GitHub App');
    }
    if (input.task?.kind !== 'edit')
      throw new HttpError(
        403,
        'a pull repair is an edit task so the fix paths are known before the job exists',
      );
    let pr;
    try {
      pr = await this.github.pullRequest(input.repo, input.pull);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (Number(err.status) === 404)
        throw new HttpError(404, `pull request ${input.repo}#${input.pull} was not found`);
      throw new HttpError(
        502,
        `pull request lookup failed: ${String(err.message || err).slice(0, 200)}`,
      );
    }
    if (!pr || pr.merged || pr.state !== 'open')
      throw new HttpError(409, `pull request ${input.repo}#${input.pull} is not open`);
    if (!pr.headRef)
      throw new HttpError(409, `pull request ${input.repo}#${input.pull} has no head branch`);
    const files = await this.github.pullRequestFiles(input.repo, input.pull);
    let policy;
    try {
      policy = await this.repairPolicy();
    } catch (err) {
      throw new HttpError(
        403,
        `repair refused: merge class could not be read (${String(err.message || err).slice(0, 200)})`,
      );
    }
    const colour = assertRepairColour({ repo: input.repo, files, ops: input.task.ops, policy });
    const task = { ...input.task };
    delete task.draft;
    return {
      ...input,
      base: pr.baseRef || input.base,
      branch: pr.headRef,
      task,
      repair: {
        pull: input.pull,
        mergeClass: colour.combined.mergeClass,
        colour: colour.combined.colour,
        files: Array.isArray(files) ? files.map(String) : [],
      },
    };
  }

  async repairPolicy() {
    if (this.cfg.mergePolicy) return this.cfg.mergePolicy;
    if (!this.cfg.fleet?.repo) throw new Error('fleet repository unset');
    return loadMergeClasses({
      github: this.github,
      fleet: this.cfg.fleet,
      path: this.cfg.mergeClassesPath,
      cacheMs: 0,
    });
  }

  /**
   * The branch a brief lands on (plan C60): the explicit `branch`; else, for a card brief, the branch of the
   * latest runner for that card on this repo (a re-dispatch commits on top) or `card/<cardId>-<slug>`; else
   * null (the caller falls back to runner/<id8>). A branch already bound to another card (or a card branch
   * taken by a cardless brief) is refused with 409 before any Job exists.
   */
  async resolveBranch({
    slug,
    repo,
    branch = null,
    cardId = null,
    allowedCardIds = null,
    title = '',
    resume = true,
    freshId = '',
  }) {
    let out = branch || null;
    if (!out && cardId && resume !== false) {
      const prior = await this.pool.query(
        `SELECT branch FROM runners WHERE slug = $1 AND repo = $2 AND card_id = $3 ORDER BY created_at DESC LIMIT 1`,
        [slug, repo, cardId],
      );
      out = prior.rows[0]?.branch || cardBranch(cardId, title);
    }
    if (!out && cardId && resume === false) {
      const suffix =
        String(freshId || '')
          .replace(/[^a-z0-9]/gi, '')
          .slice(0, 8) || 'new';
      out = `${cardBranch(cardId, title)}-${suffix}`;
    }
    if (!out) return null;
    // site-preview/<slug> is the spoke's shared dev branch, not a card-private branch. Follow-ups commit on top.
    if (out === previewBranch(slug)) return out;
    const allowed = new Set(
      (Array.isArray(allowedCardIds) && allowedCardIds.length ? allowedCardIds : [cardId])
        .filter((v) => v != null && String(v) !== '')
        .map(String),
    );
    const bound = await this.pool.query(
      `SELECT card_id AS "cardId", root_card_id AS "rootCardId" FROM runners WHERE slug = $1 AND repo = $2 AND branch = $3 AND card_id IS NOT NULL`,
      [slug, repo, out],
    );
    const other = bound.rows.find(
      (r) => !allowed.has(String(r.cardId)) && !(r.rootCardId && allowed.has(String(r.rootCardId))),
    );
    if (other) throw new HttpError(409, `branch ${out} is bound to card ${other.cardId}`);
    return out;
  }

  async get(id) {
    const { rows } = await this.pool.query(`SELECT ${RUNNER_COLUMNS} FROM runners WHERE id = $1`, [
      id,
    ]);
    return rows[0] || null;
  }

  async mustGet(id) {
    const r = await this.get(id);
    if (!r) throw new HttpError(404, 'unknown runner');
    return r;
  }

  async list({ slug, status, limit = 100, requesterPrefix = '', from = null, to = null } = {}) {
    const range = parseReportRange({ from, to });
    const args = [Math.min(Math.max(Number(limit) || 100, 1), 500)];
    const where = [];
    if (slug) {
      args.push(slug);
      where.push(`slug = $${args.length}`);
    }
    if (requesterPrefix) {
      // Literal prefix: LIKE wildcards in it are escaped (Postgres' default escape is backslash).
      args.push(`${String(requesterPrefix).replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where.push(`requester LIKE $${args.length}`);
    }
    if (status) {
      args.push(status);
      where.push(`status = $${args.length}`);
    }
    if (range.from) {
      args.push(range.from);
      where.push(`created_at >= $${args.length}`);
    }
    if (range.to) {
      args.push(range.to);
      where.push(`created_at <= $${args.length}`);
    }
    const { rows } = await this.pool.query(
      `SELECT ${RUNNER_COLUMNS} FROM runners ${
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        where.length ? 'WHERE ' + where.join(' AND ') : ''
      } ORDER BY created_at DESC LIMIT $1`,
      args,
    );
    return rows;
  }

  /**
   * Recent rows rolled up: success rate, timeout rate, checkpoints that still
   * have a PR, runs F10 forced to draft, F9 coding dispatches refused
   * because no policy bound the caller, F11 auto-merges skipped because
   * the diff touched a core glob, and F1 merges refused because independent
   * verification did not hold, F2 child-scope refusals, and F3 duplicate
   * control headings. F4 adds `egressDenied` (connections the allowlist
   * refused, summed from the run record) and `ceilingStopped` (runs that
   * hit the spend ceiling). F5 adds `mirrorBypassDenied` (package hosts that
   * were not a configured mirror, summed from the run record). `policyRefused`,
   * `coreMergeSkipped`, `unverifiedMergeRefused`, `childScopeRefused`, and
   * `briefRefused` are audit counts for the same slug filter and window, not
   * runner rows. Optional `from` / `to` ISO-8601 bounds filter both runner rows
   * (`created_at`) and audit counts (`ts`) inclusively (SF unit S121). When
   * `softwareFactory.enabled && softwareFactory.evidenceLog` is on, preview
   * push rows (`pullRequest === false`) are excluded from card-run counts and
   * counted apart in `previewPushes` (SF unit S123).
   */
  /**
   * Reviews tied to recent runner rows (best-effort; missing reviews table returns []).
   * Uses MemPool-compatible SQL so unit tests and Postgres execute identically.
   */
  async reviewsForRange({ slug, limit = 500 } = {}) {
    if (typeof this.pool?.query !== 'function') return [];
    const cap = Math.min(Math.max(Number(limit) || 500, 1), 1000);
    try {
      const args = [cap];
      let where = '';
      if (slug) {
        args.push(slug);
        where = `WHERE slug = $${args.length}`;
      }
      const { rows } = await this.pool.query(
        `SELECT id, runner_id AS "runnerId", slug, status, verdict, created_at AS "createdAt", decided_at AS "decidedAt"
         FROM reviews ${where} ORDER BY created_at DESC LIMIT $1`,
        args,
      );
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }

  /** Known tenant slugs for gateway seat-key attribution (best-effort). */
  async knownTenantSlugs(explicitSlugs = null) {
    if (Array.isArray(explicitSlugs)) return explicitSlugs;
    if (typeof this.tenants?.list === 'function') {
      try {
        const list = await this.tenants.list();
        return (list || []).map((t) => t.slug).filter(Boolean);
      } catch {
        /* ignore */
      }
    }
    return Object.keys(this.cfg.tenantRepos || {});
  }

  /**
   * Batch-load L303 acceptance records for a set of canonical build IDs (L305).
   * Safely degrades to `[]` (all builds unaccepted) when `buildAcceptance` is absent/unconfigured.
   */
  async acceptancesForBuilds({ slug = null, buildIds = [], buildAcceptance = null } = {}) {
    const svc = buildAcceptance || this.buildAcceptance || null;
    if (!svc || !Array.isArray(buildIds) || buildIds.length === 0) return [];
    try {
      if (typeof svc.listByBuildIds === 'function') {
        const rows = await svc.listByBuildIds(slug || null, buildIds);
        return Array.isArray(rows) ? rows : [];
      }
      if (typeof svc.listForBuilds === 'function') {
        const rows = await svc.listForBuilds({ slug: slug || null, buildIds });
        return Array.isArray(rows) ? rows : [];
      }
      if (slug && typeof svc.list === 'function') {
        const rows = await svc.list(slug, { limit: 1000 });
        return Array.isArray(rows) ? rows : [];
      }
    } catch {
      return [];
    }
    return [];
  }

  /**
   * Cost per build and cost per accepted build over S121's `from`/`to` date range
   * (L217, L305, L401; PL G3, F9, F12).
   * Includes both coding/PR runs and site preview pushes (`target: 'site'`) with
   * `usageScope: 'runner_only'` and `spendUsd: null` whenever dollars are unknown.
   */
  async builds({
    slug,
    limit = 200,
    from = null,
    to = null,
    target = null,
    track = null,
    cardId = null,
    buildId = null,
    buildAcceptance = null,
  } = {}) {
    const range = parseReportRange({ from, to });
    const rangeOpts = {
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
    };
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const rows = await this.list({ slug, limit: cap, ...rangeOpts });
    const reviews = await this.reviewsForRange({ slug, limit: Math.min(cap * 2, 1000) });
    const acceptances = await this.acceptancesForBuilds({
      slug: slug || null,
      buildIds: buildIdsForRows(rows),
      buildAcceptance,
    });
    return summarizeBuilds(rows, {
      reviews,
      acceptances,
      from: range.from,
      to: range.to,
      target: target || null,
      track: track || null,
      cardId: cardId || null,
      buildId: buildId || null,
    });
  }

  /**
   * Daily seat spend and tokens over `from`/`to` beside the run ledger (L220; PL Q15a).
   * Preserves `spendUsd: null` whenever dollars are unknown (never `0`).
   */
  async seatSpend({
    slug = null,
    from = null,
    to = null,
    spend = null,
    spendAggregate = null,
    slugs = null,
  } = {}) {
    const range = parseReportRange({ from, to });
    const rawToBare =
      typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to.trim()) ? to.trim() : null;
    const aggregate = spendAggregate || this.spendAggregate || null;
    const spendClient = spend || this.spend || null;
    const tenantSlugs = await this.knownTenantSlugs(slugs);
    return readDailySeatSpend({
      slug: slug || null,
      from: range.from,
      to: rawToBare || range.to,
      aggregate,
      spend: spendClient,
      slugs: tenantSlugs,
      hubSlug: this.cfg.hubSlug || 'hub',
      now: this.now,
    });
  }

  async metrics({
    slug,
    limit = 200,
    from = null,
    to = null,
    seatTo = null,
    spend = null,
    spendAggregate = null,
    slugs = null,
    buildAcceptance = null,
  } = {}) {
    const range = parseReportRange({ from, to });
    const rangeOpts = {
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
    };
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const rows = await this.list({ slug, limit: cap, ...rangeOpts });
    const sf = this.cfg.softwareFactory || {};
    const evidenceOn = Boolean(sf.enabled && sf.evidenceLog);
    const cardRows = evidenceOn ? rows.filter((row) => row?.pullRequest !== false) : rows;
    const report = summarizeRunners(cardRows, { limit: cap });
    report.policyRefused = await this.countPolicyRefused({ slug, limit: cap, ...rangeOpts });
    report.coreMergeSkipped = await this.countCoreMergeSkipped({ slug, limit: cap, ...rangeOpts });
    report.unverifiedMergeRefused = await this.countUnverifiedMergeRefused({
      slug,
      limit: cap,
      ...rangeOpts,
    });
    report.childScopeRefused = await this.countChildScopeRefused({
      slug,
      limit: cap,
      ...rangeOpts,
    });
    report.briefRefused = await this.countBriefRefused({ slug, limit: cap, ...rangeOpts });
    report.ciMergeRefused = await this.countUnverifiedMergeRefused({
      slug,
      limit: cap,
      kinds: CI_MERGE_KINDS,
      ...rangeOpts,
    });
    report.reviewMergeRefused = await this.countUnverifiedMergeRefused({
      slug,
      limit: cap,
      kinds: REVIEW_MERGE_KINDS,
      ...rangeOpts,
    });
    report.auditRecorded = await this.countAuditRecorded({ slug, limit: cap, ...rangeOpts });
    report.capRefused = await this.countCapRefused({ slug, limit: cap, ...rangeOpts });
    for (const [counter, event] of Object.entries(SF_COUNTER_EVENTS)) {
      report[counter] = await this.countAuditEvent({ event, slug, limit: cap, ...rangeOpts });
    }
    report.previewPushes = await this.countPreviewPushes({ slug, limit: cap, ...rangeOpts });
    const reviews = await this.reviewsForRange({ slug, limit: Math.min(cap * 2, 1000) });
    const acceptances = await this.acceptancesForBuilds({
      slug: slug || null,
      buildIds: buildIdsForRows(rows),
      buildAcceptance,
    });
    report.builds = summarizeBuilds(rows, {
      reviews,
      acceptances,
      from: range.from,
      to: range.to,
    });
    const agg = spendAggregate || this.spendAggregate || null;
    const sp = spend || this.spend || null;
    if (agg?.enabled || sp?.enabled) {
      try {
        report.seatSpend = await this.seatSpend({
          slug: slug || null,
          from,
          to: seatTo ?? to,
          spend: sp,
          spendAggregate: agg,
          slugs,
        });
      } catch (err) {
        report.seatSpend = {
          available: false,
          error: String(err?.message || err).slice(0, 200),
          usageScope: USAGE_SCOPE_SEAT_DAILY,
          slug: slug || null,
          range: {
            from: range.from ? range.from.toISOString().slice(0, 10) : null,
            to: range.to ? range.to.toISOString().slice(0, 10) : null,
          },
          days: [],
          bySeat: {},
          totals: { spendUsd: null, requests: 0, tokens: 0 },
        };
      }
    }
    return report;
  }

  /** Software Factory and generic audit event counts. Missing audit support counts as zero. */
  async countAuditEvent({ event, slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event,
      slug: slug || undefined,
      limit,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /** S123 preview push records counted apart from card runs. Missing audit support counts as zero. */
  async countPreviewPushes({ slug, limit, from, to }) {
    return this.countAuditEvent({ event: PREVIEW_RECORDED_EVENT, slug, limit, from, to });
  }

  /** F9 refusals recorded before a runner row exists. Missing audit support counts as zero. */
  async countPolicyRefused({ slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: 'runner.policy-refused',
      slug: slug || undefined,
      limit,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /**
   * S012 refusals: a coding dispatch over runners.maxActiveCoding. Missing audit support
   * counts as zero.
   */
  async countCapRefused({ slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: 'runner.cap-refused',
      slug: slug || undefined,
      limit,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /**
   * F11 skips: `review.merge-skipped` with `data.core` true. Other skip
   * reasons (checks, drafts, structural pack changes) are not this count.
   * Missing audit support counts as zero.
   */
  async countCoreMergeSkipped({ slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: 'review.merge-skipped',
      slug: slug || undefined,
      limit,
      core: true,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /**
   * F1 refusals: `review.merge-skipped` with `data.unverified` true. A draft
   * skip, a checks failure while the flag is off, and an F11 core skip are
   * not this count. Missing audit support counts as zero.
   */
  async countUnverifiedMergeRefused({ slug, limit, kinds = null, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: 'review.merge-skipped',
      slug: slug || undefined,
      limit,
      unverified: true,
      ...(Array.isArray(kinds) ? { kinds } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /** F6 opening records. Missing audit support counts as zero. */
  async countAuditRecorded({ slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: AUDIT_RECORD_EVENT,
      slug: slug || undefined,
      limit,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /** The policy that bound this repo for the caller, or the tenant entry, or null. */
  policyBound(repo, principalKind) {
    const fromRepo = policyFor(repo, this.cfg.repoPolicies || {}, principalKind);
    if (fromRepo) return fromRepo;
    for (const list of Object.values(this.cfg.tenantPolicies || {})) {
      if (!Array.isArray(list)) continue;
      const hit = list.find((entry) => entry && entry.repo === repo);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * F6. One opening record before the Job. The object write is ifNoneMatch.
   * A failure throws and the caller does not start the Job. The coding agent
   * has no route that updates this record.
   */
  async writeOpeningRecord({ id, slug, requester, input, manifest, lane = null }) {
    if (typeof this.audit?.append !== 'function') {
      throw new Error('audit object write failed');
    }
    const principalKind = String(requester || '').split(':')[0];
    const policyKind = POLICY_PRINCIPAL_KINDS.includes(principalKind) ? principalKind : 'hub-agent';
    const policy =
      this.policyBound(input.repo, policyKind) ||
      (Array.isArray(input.task?.paths) ? { paths: input.task.paths } : null);
    const record = openingRecord({
      runId: input.task.runId,
      cardId: input.cardId || null,
      runnerId: id,
      parent: parentRecord(input.task),
      requester,
      repo: input.repo,
      owns: input.owns,
      tokenScopes: tokenScopeRecord(runnerGithubPermissions(input.task, policy, input.owns)),
      budgetUsd: input.budgetUsd ?? null,
      model: this.cfg.llm?.model || '',
      imageDigest: imageDigestFromJob(manifest),
      coderVersion: this.cfg.coderVersion || '',
      policyDigest: policyDigest(policy),
      buildId: lane?.buildId ?? input.buildId ?? null,
      parentRunId: lane?.parentRunId ?? input.parentRunId ?? null,
      target: lane?.target ?? input.target ?? null,
      track: lane?.track ?? input.track ?? null,
    });
    await this.audit.append(
      {
        slug,
        event: AUDIT_RECORD_EVENT,
        actor: requester,
        subject: record.runId,
        data: record,
      },
      this.pool,
      { requireObject: true },
    );
    return record;
  }

  /**
   * The run record for GET /api/runners/report?run= and the tenant report.
   * Later boundary events that carry the same run id fill the alias, the
   * checkpoint shas, the final sha, the pull request number, elapsed seconds,
   * metered cost, verify evidence, preview push details, check results, and
   * spoke build lane fields.
   */
  async auditRecord({ runId, slug } = {}) {
    const id = String(runId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new HttpError(400, 'run id is invalid');
    }
    let events =
      typeof this.audit?.eventsForRun === 'function'
        ? await this.audit.eventsForRun(id, { slug })
        : [];
    let opening =
      (events || []).find(
        (event) => event.event === AUDIT_RECORD_EVENT && event.data?.runId === id,
      ) ||
      (events || []).find(
        (event) =>
          event.event === PREVIEW_RECORDED_EVENT &&
          (event.data?.runnerId === id || event.data?.runId === id),
      );
    if (!opening?.data) throw new HttpError(404, 'unknown run');
    if (slug && opening.slug && opening.slug !== slug) throw new HttpError(404, 'unknown run');
    if (
      opening.event === PREVIEW_RECORDED_EVENT &&
      opening.data.runId &&
      opening.data.runId !== id &&
      typeof this.audit?.eventsForRun === 'function'
    ) {
      const runEvents = await this.audit.eventsForRun(opening.data.runId, { slug });
      if (runEvents?.length) {
        const auditOpening = runEvents.find(
          (event) => event.event === AUDIT_RECORD_EVENT && event.data?.runId === opening.data.runId,
        );
        if (auditOpening?.data) opening = auditOpening;
        events = runEvents;
      }
    }
    const assembled = assembleRunRecord(opening.data, events);
    const runnerId = assembled.runnerId || id;
    if (runnerId && typeof this.pool?.query === 'function') {
      try {
        const row = await this.get(runnerId);
        if (row && (!slug || row.slug === slug)) {
          if (row.buildId && !assembled.buildId) assembled.buildId = row.buildId;
          if (row.parentRunId && !assembled.parentRunId) assembled.parentRunId = row.parentRunId;
          if (row.reviewId && !assembled.reviewId) assembled.reviewId = row.reviewId;
          if (row.target && !assembled.target) assembled.target = row.target;
          if (row.track && !assembled.track) assembled.track = row.track;
          if (row.coderRuns != null && assembled.coderRuns == null)
            assembled.coderRuns = row.coderRuns;
          if (row.changeRounds != null && assembled.changeRounds == null)
            assembled.changeRounds = row.changeRounds;
          const elapsedMs = computeElapsedMs(row);
          if (elapsedMs != null && assembled.elapsedMs == null) assembled.elapsedMs = elapsedMs;
          if (row.outcome && !assembled.outcome) assembled.outcome = row.outcome;
        }
      } catch {
        /* best-effort enrichment from runners row */
      }
    }
    return assembled;
  }

  /**
   * F2 refusals: budget above the parent's remainder, a child of a child, or
   * a runner dispatch from a child turn. Recorded before a row or a
   * directive. Missing audit support counts as zero.
   */
  async countChildScopeRefused({ slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: 'runner.child-scope-refused',
      slug: slug || undefined,
      limit,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  /**
   * F3 refusals: a second SCOPE, VERIFY, BUDGET, or OWNS heading outside a
   * fence. Recorded before a row or a Job. Missing audit support counts as zero.
   */
  async countBriefRefused({ slug, limit, from, to }) {
    if (typeof this.audit?.countEvents !== 'function') return 0;
    const n = await this.audit.countEvents({
      event: 'runner.brief-refused',
      slug: slug || undefined,
      limit,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  async noteBriefRefusal({ slug, principal, cardId, heading }) {
    try {
      await this.audit?.append?.({
        slug,
        event: 'runner.brief-refused',
        actor: actorOf(principal),
        subject: String(cardId || ''),
        data: { heading, cardId: cardId || null },
      });
    } catch (err) {
      log.warn('brief refusal audit failed', { slug, heading, error: err.message });
    }
  }

  /**
   * Heartbeat or checkpoint from the runner bootstrap token while the job is still running.
   * Always stamps `last_heartbeat_at = now()`. A heartbeat-only post (`{ heartbeat: true }`
   * with no progress fields) updates only the heartbeat column without touching `result`,
   * firing card reports, or emitting noisy `runner.progress` audit events. A regular
   * checkpoint records the draft PR and posts a progress line on the card without finishing
   * the run, revoking the key, or requesting review.
   */
  async progress(id, input, principal) {
    this.requireRunnerPrincipal(principal, id);
    const r = await this.mustGet(id);
    if (r.status !== 'running') throw new HttpError(409, `runner is ${r.status}`);
    const body = input && typeof input === 'object' ? input : {};
    const touched = Array.isArray(body.touched) ? body.touched : [];
    const outside = Array.isArray(body.outside) ? body.outside : [];
    const note = body.note || '';
    const sha = body.sha || '';
    const hasProgress = Boolean(
      note || sha || body.pr || touched.length || outside.length || body.spendUsd != null,
    );
    if (body.heartbeat === true && !hasProgress) {
      const { rowCount, rows } = await this.pool.query(
        `UPDATE runners SET last_heartbeat_at = now() WHERE id = $1 AND status = 'running' RETURNING last_heartbeat_at AS "lastHeartbeatAt"`,
        [id],
      );
      if (!rowCount) throw new HttpError(409, 'runner is no longer running');
      return {
        id,
        status: 'running',
        heartbeat: true,
        lastHeartbeatAt: rows[0]?.lastHeartbeatAt || new Date(this.now()).toISOString(),
      };
    }
    const prev = r.result && typeof r.result === 'object' ? r.result : {};
    const at = new Date(this.now()).toISOString();
    const progressNote = {
      at,
      note,
      ...(sha ? { sha } : {}),
      ...(touched.length ? { touched } : {}),
      ...(outside.length ? { outside } : {}),
    };
    const result = {
      ...prev,
      progress: progressNote,
      ...(body.spendUsd != null ? { spendUsd: body.spendUsd } : {}),
    };
    const pr = body.pr || (r.pr && typeof r.pr === 'object' ? r.pr : null);
    const { rowCount } = await this.pool.query(
      `UPDATE runners SET pr = $2, result = $3, last_heartbeat_at = now() WHERE id = $1 AND status = 'running'`,
      [id, pr ? JSON.stringify(pr) : null, JSON.stringify(result)],
    );
    if (!rowCount) throw new HttpError(409, 'runner is no longer running');
    const fresh = await this.get(id);
    this.reporter?.fire(fresh, 'running', { progress: note || 'checkpoint' });
    await this.audit.append({
      slug: r.slug,
      event: 'runner.progress',
      actor: actorOf(principal),
      subject: id,
      data: withRunId(r.task, {
        sha: sha || null,
        files: touched.length,
        dropped: outside.length,
        pr: pr ? { url: pr.url, number: pr.number } : null,
      }),
    });
    return {
      id,
      status: 'running',
      pr,
      progress: progressNote,
      lastHeartbeatAt: fresh?.lastHeartbeatAt || null,
    };
  }

  /** One hub-memory fact for a terminal hub run. Skips when memory is off, and never throws. */
  async rememberRunner(runner, status, extra = {}) {
    const memory = this.hubMemory;
    if (!memory || typeof memory.noteFromRunner !== 'function') return null;
    if (!runner || runner.slug !== (this.cfg.hubSlug || 'hub')) return null;
    try {
      return await memory.noteFromRunner(runner, {
        status,
        pr: extra.pr || runner.pr || null,
        spendUsd: extra.spendUsd ?? runner.result?.spendUsd ?? null,
      });
    } catch (err) {
      log.warn('runner memory note failed', { runner: runner.id, error: err.message });
      return null;
    }
  }

  /**
   * Release any active issue ownership reservation bound to a runner once it enters a terminal
   * state (succeeded, failed, cancelled, timed-out). No-op when issueOwnership is not wired.
   */
  async releaseIssueOwnership(runner) {
    if (!this.issueOwnership || !runner?.id || !runner?.slug) return;
    try {
      let canonicalIssue = runner.canonicalIssue ?? null;
      let generation = runner.issueOwnershipGeneration ?? null;
      let cardId = runner.cardId ?? null;
      if (canonicalIssue == null && generation == null) {
        const { rows } = await this.pool.query(
          `SELECT canonical_issue AS "canonicalIssue", issue_ownership_generation AS "issueOwnershipGeneration", card_id AS "cardId" FROM runners WHERE id = $1`,
          [runner.id],
        );
        canonicalIssue = rows[0]?.canonicalIssue ?? null;
        generation = rows[0]?.issueOwnershipGeneration ?? null;
        if (!cardId) cardId = rows[0]?.cardId ?? null;
      }
      await this.issueOwnership.releaseForRunner(runner.slug, runner.id, {
        canonicalIssue,
        generation,
        cardId,
      });
    } catch (err) {
      log.warn('issue ownership release failed', { runner: runner.id, error: err.message });
    }
  }

  /**
   * Best-effort wake for a linked open hub ticket when this runner reaches a terminal state
   * (docs/plan/hub-ticket-loop-plan.md Phase 2). Never throws or blocks runner completion.
   */
  async notifyTicketOnTerminal(runner, status) {
    if (!this.onRunnerEnd && !this.requests) return { woke: false, reason: 'unwired' };
    const ticketId = runnerTicketId(runner);
    if (!ticketId || !runner?.id) return { woke: false, reason: 'no-ticket' };
    const finalStatus = status || runner.status || '';
    try {
      if (typeof this.onRunnerEnd === 'function') {
        return await this.onRunnerEnd(runner, finalStatus, ticketId);
      }
      if (typeof this.requests?.wakeTicketOnRunnerEnd === 'function') {
        return await this.requests.wakeTicketOnRunnerEnd({
          ticketId,
          runId: runner.id,
          runnerSlug: runner.slug || '',
          status: finalStatus,
        });
      }
      return { woke: false, reason: 'unwired' };
    } catch (err) {
      log.warn('runner-end ticket wake failed', {
        runner: runner.id,
        ticket: ticketId,
        status: finalStatus,
        error: err.message,
      });
      return { woke: false, reason: 'error' };
    }
  }

  async notifyDelegatedFollowupOnTerminal(runner, status, extra = {}) {
    if (
      !this.delegatedFollowup ||
      typeof this.delegatedFollowup.handleRunnerReport !== 'function'
    ) {
      return null;
    }
    if (!runner?.id) return null;
    try {
      return await this.delegatedFollowup.handleRunnerReport({
        slug: runner.slug || '',
        runnerId: runner.id,
        cardId: runner.cardId || '',
        status: status || runner.status || '',
        repo: runner.repo || '',
        pr: extra.pr || runner.pr || null,
        error: extra.error || runner.result?.error || '',
      });
    } catch (err) {
      log.warn('delegated followup runner terminal hook failed', {
        runner: runner.id,
        status: status || runner.status || '',
        error: err?.message || 'unknown',
      });
      return null;
    }
  }

  async notifyRunnerNotificationsOnTerminal(runner, status, extra = {}) {
    if (
      !this.runnerNotifications ||
      typeof this.runnerNotifications.notifyTerminal !== 'function'
    ) {
      return null;
    }
    if (!runner?.id) return null;
    try {
      return await this.runnerNotifications.notifyTerminal(runner, status || runner.status || '', {
        pr: extra.pr || runner.pr || null,
        error: extra.error || runner.result?.error || '',
        report: extra.report || '',
        summary: extra.summary || '',
      });
    } catch (err) {
      log.warn('runner terminal notification hook failed', {
        runner: runner.id,
        status: status || runner.status || '',
        error: err?.message || 'unknown',
      });
      return null;
    }
  }

  /**
   * Terminal failure while the row is still queued. Used when the GitHub App
   * cannot mint the token, before a Job exists or when claim fails. The card
   * report uses the same path as any other failed run. No secret is stored.
   */
  async failQueuedRunner(id, { slug, requester, repo, jobName, error }) {
    const { rowCount } = await this.pool.query(
      `UPDATE runners SET status = 'failed', result = $2, completed_at = now(), bootstrap_hash = NULL WHERE id = $1 AND status = 'queued'`,
      [id, JSON.stringify({ error, reportedAt: new Date(this.now()).toISOString() })],
    );
    if (!rowCount) return null;
    await this.releaseIssueOwnership({ id, slug });
    await this.audit.append({
      slug,
      event: 'runner.failed',
      actor: 'control-api',
      subject: id,
      data: { requester, repo, jobName, error },
    });
    const done = await this.get(id);
    this.reporter?.fire(done, 'failed', { error });
    await this.notifyTicketOnTerminal(done, 'failed');
    await this.notifyDelegatedFollowupOnTerminal(done, 'failed', { error });
    await this.notifyRunnerNotificationsOnTerminal(done, 'failed', { error });
    return done;
  }

  /**
   * When the task would request workflows:write and the installation grant is
   * known to lack it, refuse before the Job is created. A missing grant read
   * does not block: claim still classifies the mint error.
   */
  async workflowPermissionBlock(task, repo, requester, owns) {
    const requesterKind = String(requester || '').split(':')[0];
    const policyKind = POLICY_PRINCIPAL_KINDS.includes(requesterKind) ? requesterKind : 'hub-agent';
    const policy = policyFor(repo, this.cfg.repoPolicies || {}, policyKind);
    if (!runnerGithubPermissions(task, policy, owns).workflows) return null;
    if (typeof this.github?.installationPermissions !== 'function') return null;
    let granted;
    try {
      granted = await this.github.installationPermissions();
    } catch {
      return null;
    }
    if (!granted || typeof granted !== 'object') return null;
    if (granted.workflows === 'write') return null;
    return 'GitHub App installation has not granted workflows:write. Accept workflows:write on the installation before a task whose scope includes workflow files. No runner Job was started.';
  }

  requireRunnerPrincipal(principal, id) {
    if (principal.kind !== 'runner' || principal.runnerId !== id)
      throw new HttpError(403, 'runner bootstrap token for this runner required');
  }

  /**
   * The harness this job's runner actually starts. Claude Code and OpenClaw can
   * use the gateway subscription. Cursor, Antigravity, and any other name stay
   * on the LiteLLM alias. The deployment names it with RUNNER_CODER_ENGINE;
   * a coder command whose first token is the harness is the same fact.
   */
  codingHarness() {
    return effectiveCodingHarness({
      harness: this.cfg.llm?.harness,
      engine: this.cfg.llm?.engine,
      coderCommand: this.cfg.llm?.coderCommand,
    });
  }

  /** A subscription claim needs the hop that will actually run it. */
  async subscriptionTransportReady(runner) {
    const ready = codingTransportReady({
      hubSlug: this.cfg.hubSlug,
      slug: runner?.slug,
      spokeCoding: this.spokeCoding,
      codingGateway: this.codingGateway,
    });
    if (!ready) return false;
    const topology = codingJobTopology({ hubSlug: this.cfg.hubSlug, slug: runner?.slug });
    if (topology !== 'spoke' || typeof this.spokeCoding?.supports !== 'function') return true;
    return this.spokeCoding.supports(runner.slug);
  }

  /**
   * Subscription billing for a coding job on this runner's gateway.
   * Null when model-auth status is not wired (the historical hub-gateway path).
   */
  async subscriptionBilling(runner) {
    const input = {
      configuredModel: this.cfg.llm?.model || 'coder',
      modelTier: runner.task?.modelTier || null,
      harness: this.codingHarness(),
      transportReady: await this.subscriptionTransportReady(runner),
    };
    if (!this.modelAuth?.read || !runner?.slug) return null;
    let status;
    try {
      status = await this.modelAuth.read(runner.slug);
    } catch {
      return codingBillingRoute({ ...input, providers: [] });
    }
    return codingBillingRoute({
      ...input,
      order: status?.failoverOrder,
      providers: providersFromStatus(status),
      codingModel: runtimeRoleModels(status?.roleModels, status?.agents).coding || null,
    });
  }

  /** The billing choice claim stored on the job. A later status read does not replace it. */
  claimedBilling(runner) {
    const saved = runner?.task?.billing;
    if (!saved || (saved.route !== 'subscription' && saved.route !== 'litellm')) return null;
    return {
      route: saved.route,
      model: saved.model || null,
      chain: Array.isArray(saved.chain) ? saved.chain : [],
      auth: saved.auth || null,
    };
  }

  /**
   * One coding completion for a running llm Job. A spoke job uses that spoke's
   * gateway subscription. The hub job uses the hub gateway. The answer is the
   * assistant message. No credential is read from the auth store and none is
   * returned. A LiteLLM route (coder, review, max, or a subscription that
   * cannot be used) is chosen at claim and stored on the job. This route
   * uses that decision. A persisted LiteLLM claim (review, max, an explicit
   * model, or a coder pin) is a 409 and never calls the gateway, with or
   * without `x-axle-litellm-fallback`. Only a pre-rollout job with no stored
   * billing still receives the hub gateway completion, and only when that
   * header is absent. This route does not recompute a claim from live status.
   * A later exhausted, disconnected, or unreadable status does not turn a
   * claimed subscription into a 409.
   *
   * `token` is the runner bootstrap token this request already presented.
   * A spoke sidecar call sends it so the sidecar can bind the turn to this
   * slug and this job. A hub call keeps the gateway bearer; the bootstrap
   * check above is the job binding, and there is no sidecar hop.
   */
  async codingTurn(id, body, principal, { token = '', litellmFallback = false } = {}) {
    this.requireRunnerPrincipal(principal, id);
    const request = validateCodingTurnRequest(body);
    const runner = await this.mustGet(id);
    if (runner.status !== 'running') throw new HttpError(409, `runner is ${runner.status}`);
    if (runner.task?.kind !== 'llm')
      throw new HttpError(409, 'coding turn is only for an llm runner');
    // A job claimed before billing was stored has no claim. Do not recompute
    // one from live status, and do not send it to the spoke sidecar.
    const billing = this.claimedBilling(runner);
    const tier =
      typeof runner.task?.modelTier === 'string' ? runner.task.modelTier.trim().toLowerCase() : '';
    const subscriptionClaim =
      billing?.route === 'subscription' && Array.isArray(billing.chain) && billing.chain.length > 0;
    // review and max are explicit LiteLLM tiers. Claim stores the harness
    // model and does not also store a billing row, so the tier itself is the claim.
    const persistedLitellm = billing?.route === 'litellm' || tier === 'review' || tier === 'max';
    const topology = codingJobTopology({ hubSlug: this.cfg.hubSlug, slug: runner.slug });
    const legacy = !billing && tier !== 'review' && tier !== 'max';
    if (
      persistedLitellm ||
      (legacy && litellmFallback === true) ||
      (subscriptionClaim && !topology && litellmFallback === true)
    ) {
      const alias =
        billing?.route === 'litellm' && billing.model
          ? billing.model
          : tier === 'review'
            ? 'reviewer'
            : tier === 'max'
              ? 'max'
              : 'coder';
      throw new HttpError(
        409,
        `coding turn is only the subscription path; this job uses the LiteLLM alias ${alias}`,
        { fallback: 'litellm', model: alias },
      );
    }
    const spoke = subscriptionClaim && topology === 'spoke';
    if (spoke) {
      if (!this.spokeCoding?.enabled)
        throw new HttpError(503, 'spoke subscription coding turn is not configured');
    } else if (!this.codingGateway?.enabled) {
      throw new HttpError(503, 'hub gateway coding turn is not configured');
    }
    const started = this.now();
    let completion;
    const chain = subscriptionClaim ? billing.chain : [];
    const normalized = normalizeGatewayCoding(request);
    try {
      completion =
        !subscriptionClaim || !topology
          ? await this.codingGateway.run(request)
          : spoke
            ? await this.spokeCoding.run(runner.slug, codingBodyFromNormalized(normalized), {
                token,
                runnerId: id,
                model: chain[0] || '',
                chain,
                gatewayToolNames: normalized.gatewayToolNames,
                customNames: normalized.customNames,
              })
            : await this.codingGateway.run({
                ...request,
                backend: billing.model,
                fallbacks: chain.slice(1),
              });
    } catch (err) {
      await this.audit.append({
        slug: runner.slug,
        event: 'runner.coding-turn-failed',
        actor: actorOf(principal),
        subject: id,
        data: withRunId(runner.task, {
          runnerId: id,
          chain,
          auth: billing?.auth || 'gateway-oauth',
          agent: 'main',
          ms: this.now() - started,
          status: err instanceof HttpError && Number.isInteger(err.status) ? err.status : 502,
        }),
      });
      throw err;
    }
    await this.audit.append({
      slug: runner.slug,
      event: 'runner.coding-turn',
      actor: actorOf(principal),
      subject: id,
      data: withRunId(runner.task, {
        runnerId: id,
        ...(completion.model ? { model: completion.model } : {}),
        chain: completion.chain || chain,
        auth: completion.auth || billing?.auth || 'gateway-oauth',
        apiCharge: completion.apiCharge === true,
        agent: 'main',
        ms: this.now() - started,
        usage: completion.usage,
      }),
    });
    return completion;
  }

  runnerTokenPolicy(r) {
    const requesterKind = String(r.requester || '').split(':')[0];
    const policyKind = POLICY_PRINCIPAL_KINDS.includes(requesterKind) ? requesterKind : 'hub-agent';
    let tokenPolicy = policyFor(r.repo, this.cfg.repoPolicies || {}, policyKind);
    // A hub-admin preview push is stored as human. The token follows the tenant
    // content-repo entry, the same bound as POST /api/tenants/:slug/runners.
    // A human policy that names workflow files does not widen this token.
    if (r.pullRequest === false && policyKind === 'human') {
      const list = this.cfg.tenantPolicies?.[r.slug];
      const entry = Array.isArray(list) ? list.find((p) => p.repo === r.repo) : null;
      tokenPolicy = entry ? { paths: entry.paths, ops: entry.ops } : null;
    }
    return tokenPolicy;
  }

  async mintRunnerGithubToken(r) {
    if (!this.github) throw new HttpError(503, 'GitHub App not configured');
    const repoName = r.repo.split('/')[1];
    return this.github.scopedInstallationToken({
      repositories: [repoName],
      permissions: runnerGithubPermissions(r.task, this.runnerTokenPolicy(r), r.owns),
    });
  }

  /** Runner picks up its task; single-shot (409 once claimed). Mints the repo-scoped GitHub token. */
  async claim(id, principal) {
    this.requireRunnerPrincipal(principal, id);
    const r = await this.mustGet(id);
    if (r.status !== 'queued') throw new HttpError(409, `runner is ${r.status}`);
    if (!this.github) throw new HttpError(503, 'GitHub App not configured');
    const llmTask = r.task?.kind === 'llm';
    let llmModel = this.cfg.llm?.model || '';
    let llmModels;
    let llmExtraTags;
    let billing = null;
    if (llmTask && r.task?.modelTier) {
      const claim = harnessClaim(r.task.modelTier);
      if (claim) {
        llmModel = claim.model;
        llmModels = claim.models;
        llmExtraTags = claim.tags;
      }
    }
    // No explicit review/max harness claim. A healthy subscription uses the
    // gateway alias `coding`, and the runner posts turns to this API. Every
    // other billing result names the LiteLLM alias (`coder`, or the explicit
    // model already configured). The runner then talks to LiteLLM and does
    // not call the coding-turn route.
    if (llmTask && !llmModels) {
      billing = await this.subscriptionBilling(r);
      if (billing?.route === 'subscription') llmModel = 'coding';
      else if (billing?.route === 'litellm' && billing.model) llmModel = billing.model;
      // One line per claim, not per status poll. Without it this fallback looks
      // like a gateway that cannot serve the subscription.
      if (billing?.reason === 'capabilities-missing')
        log.warn('coding claim falls back to the LiteLLM coder alias', {
          runner: id,
          slug: r.slug,
          billingReason: billing.reason,
          detail: 'model-auth status for this gateway has no capabilities list',
        });
    }
    const subscriptionClaim = billing?.route === 'subscription';
    // A subscription job does not need LiteLLM to start. Minting stays required
    // for every other llm task, including review, max, and a coder pin.
    if (llmTask && !subscriptionClaim && !this.llmKeys?.enabled)
      throw new HttpError(
        503,
        'llm runner tasks need the LiteLLM admin key (LITELLM_ADMIN_KEY) on the Control API',
      );
    let gh;
    try {
      gh = await this.mintRunnerGithubToken(r);
    } catch (err) {
      const message = classifyRunnerMintError(err);
      await this.failQueuedRunner(id, {
        slug: r.slug,
        requester: r.requester,
        repo: r.repo,
        jobName: r.jobName,
        error: message,
      });
      throw new HttpError(Number(err?.status) === 422 ? 422 : 502, message);
    }
    const runTimeout = r.timeoutSeconds || this.cfg.timeoutSeconds;
    // The sweep (created_at + timeout) and the Job's activeDeadlineSeconds both count from
    // creation, not from this claim. Hand the runner only what is left, so the coder stops,
    // checkpoints and posts its result before the sweep deletes the Job.
    const remainingTimeout = remainingRunSeconds(r.createdAt, runTimeout, this.now());
    let llm = null;
    if (llmTask && !subscriptionClaim) {
      // The one place the run's LiteLLM key exists outside LiteLLM: this response. budget_usd is a soft budget (alert only); the run's lifetime is the bound.
      llm = await this.llmKeys.mint({
        runnerId: id,
        slug: r.slug,
        cardId: r.cardId || null,
        budgetUsd: r.budgetUsd,
        maxBudgetUsd: runCeilingUsd(this.cfg, r.budgetUsd),
        durationSeconds: runTimeout + (this.cfg.llm?.keyGraceSeconds ?? 300),
        model: llmModel,
        models: llmModels,
        extraTags: llmExtraTags,
        requester: r.requester || '',
      });
    } else if (llmTask && subscriptionClaim && this.llmKeys?.enabled) {
      // The coding turn stays on the subscription. This key is only for a
      // later 409 that sends the runner to the coder alias, after a sidecar
      // that advertised /coding-turn stops answering. A mint failure does
      // not fail the subscription claim.
      try {
        llm = await this.llmKeys.mint({
          runnerId: id,
          slug: r.slug,
          cardId: r.cardId || null,
          budgetUsd: r.budgetUsd,
          maxBudgetUsd: runCeilingUsd(this.cfg, r.budgetUsd),
          durationSeconds: runTimeout + (this.cfg.llm?.keyGraceSeconds ?? 300),
          model: 'coder',
          extraTags: llmExtraTags,
          requester: r.requester || '',
        });
      } catch (err) {
        log.warn('subscription fallback key mint failed', { runner: id, error: err.message });
        llm = null;
      }
    }
    const claimedTask = billing
      ? {
          ...r.task,
          billing: {
            route: billing.route,
            model: billing.model || null,
            chain: Array.isArray(billing.chain) ? [...billing.chain] : [],
            auth: billing.auth || null,
          },
        }
      : null;
    const { rowCount } = await this.pool.query(
      claimedTask
        ? `UPDATE runners SET status = 'running', claimed_at = now(), last_heartbeat_at = now(), bootstrap_expires_at = now() + ($2 || ' seconds')::interval, llm_key_alias = $3, task = $4 WHERE id = $1 AND status = 'queued'`
        : `UPDATE runners SET status = 'running', claimed_at = now(), last_heartbeat_at = now(), bootstrap_expires_at = now() + ($2 || ' seconds')::interval, llm_key_alias = $3 WHERE id = $1 AND status = 'queued'`,
      claimedTask
        ? [id, String(runTimeout), llm ? llm.alias : null, JSON.stringify(claimedTask)]
        : [id, String(runTimeout), llm ? llm.alias : null],
    );
    if (!rowCount) {
      if (llm) await this.llmKeys.revoke(llm.alias);
      throw new HttpError(409, 'runner was claimed concurrently');
    }
    if (llm) {
      await this.audit.append({
        slug: r.slug,
        event: 'runner.llm-key-minted',
        actor: 'control-api',
        subject: id,
        data: withRunId(r.task, {
          alias: llm.alias,
          budgetUsd: llm.budgetUsd,
          ...(llm.maxBudgetUsd != null ? { maxBudgetUsd: llm.maxBudgetUsd } : {}),
          expiresAt: llm.expiresAt,
          model: llmModel || null,
          ...(Array.isArray(llmModels) && llmModels.length ? { models: llmModels } : {}),
          card: r.card || null,
          ...(billing
            ? {
                billingRoute: billing.route,
                billingAuth: billing.auth,
                apiCharge: billing.apiCharge,
                billingReason: billing.reason,
              }
            : {}),
        }),
      });
    }
    await this.audit.append({
      slug: r.slug,
      event: 'runner.claimed',
      actor: actorOf(principal),
      subject: id,
      data: withRunId(r.task, {
        requester: r.requester,
        repo: r.repo,
        jobName: r.jobName,
        githubTokenExpiresAt: gh.expiresAt,
      }),
    });
    this.reporter?.fire({ ...r, status: 'running' }, 'running');
    return {
      id,
      repo: r.repo,
      base: r.base,
      branch: r.branch,
      title: r.title,
      body: r.body,
      task: r.task,
      draft: Boolean(r.task?.draft),
      // false only for a direct push to site-preview/<slug>. Absent or true opens a pull request, as before.
      pullRequest: r.pullRequest !== false,
      commitMessage: r.title,
      author: { ...runnerAuthorOf(this.cfg) },
      github: { token: gh.token, expiresAt: gh.expiresAt },
      controlApiUrl: this.cfg.controlApiUrl,
      // Card brief (plan C60): informational for edit tasks; the llm task kind (C62) bounds itself by them.
      card: r.card || null,
      cardId: r.cardId || null,
      budgetUsd: r.budgetUsd ?? null,
      tier: r.tier || null,
      owns: Array.isArray(r.owns) ? r.owns : [],
      timeoutSeconds: remainingTimeout,
      // Paths the runner may change (llm tasks enforce them on the diff): the repo policy's globs (null = whole
      // repo) and the card's OWNS globs ([] = no further narrowing).
      paths: {
        policy: Array.isArray(r.task?.paths) ? r.task.paths : null,
        owns: Array.isArray(r.owns) ? r.owns : [],
      },
      ...(r.task?.runId ? { runId: r.task.runId } : {}),
      ...(subscriptionClaim
        ? {
            llm: {
              model: llmModel || 'coding',
              budgetUsd: r.budgetUsd ?? null,
              ...(llm
                ? {
                    baseUrl: this.cfg.llm?.proxyUrl,
                    key: llm.key,
                    alias: llm.alias,
                    expiresAt: llm.expiresAt,
                  }
                : {}),
            },
          }
        : llm
          ? {
              llm: {
                baseUrl: this.cfg.llm?.proxyUrl,
                key: llm.key,
                alias: llm.alias,
                model: llmModel || null,
                budgetUsd: llm.budgetUsd,
                expiresAt: llm.expiresAt,
                ...(llm.maxBudgetUsd != null
                  ? { spendCeiling: true, maxBudgetUsd: llm.maxBudgetUsd }
                  : {}),
              },
            }
          : {}),
    };
  }

  async refreshGithubToken(id, principal) {
    this.requireRunnerPrincipal(principal, id);
    const r = await this.mustGet(id);
    if (r.status !== 'running') throw new HttpError(409, `runner is ${r.status}`);
    let gh;
    try {
      gh = await this.mintRunnerGithubToken(r);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(Number(err?.status) === 422 ? 422 : 502, classifyRunnerMintError(err));
    }
    await this.audit.append({
      slug: r.slug,
      event: 'runner.github-token-refreshed',
      actor: actorOf(principal),
      subject: id,
      data: withRunId(r.task, { repo: r.repo, githubTokenExpiresAt: gh.expiresAt }),
    });
    return { token: gh.token, expiresAt: gh.expiresAt };
  }

  /** llm runs: read the key's spend (TODO C23: tag read-back via src/spend.js), record it, revoke the key. Never throws. Returns the spend, or null. */
  async settleLlmKey(r, { reason }) {
    if (!r?.llmKeyAlias || !this.llmKeys) return null;
    try {
      const spendUsd = await this.llmKeys.spend(r.llmKeyAlias);
      const revoked = await this.llmKeys.revoke(r.llmKeyAlias);
      if (spendUsd != null) {
        await this.pool.query(`UPDATE runners SET result = $2 WHERE id = $1`, [
          r.id,
          JSON.stringify({ ...((await this.get(r.id))?.result || {}), keySpendUsd: spendUsd }),
        ]);
      }
      await this.audit.append({
        slug: r.slug,
        event: 'runner.llm-key-revoked',
        actor: 'control-api',
        subject: r.id,
        data: withRunId(r.task, {
          alias: r.llmKeyAlias,
          spendUsd,
          budgetUsd: r.budgetUsd ?? null,
          revoked: revoked.revoked,
          reason,
        }),
      });
      return spendUsd ?? null;
    } catch (err) {
      log.warn('llm key settlement failed', { runner: r.id, error: err.message });
      return null;
    }
  }

  /** Coding-turn usage for this run, or null. Never throws. */
  async codingTurnUsage(r) {
    const runId = r?.task?.runId || null;
    const runnerId = r?.id || null;
    if (!runId && !runnerId) return null;
    try {
      let events = null;
      if (runId && typeof this.audit?.eventsForRun === 'function') {
        events = await this.audit.eventsForRun(runId, { slug: r.slug });
      } else if (!runId && runnerId) {
        if (typeof this.audit?.eventsForRunner === 'function') {
          events = await this.audit.eventsForRunner(runnerId, { slug: r.slug });
        } else if (typeof this.audit?.eventsForRun === 'function') {
          events = await this.audit.eventsForRun(runnerId, { slug: r.slug });
        }
      }
      if (!events) return null;
      return assembleRunRecord({ runId, runnerId }, events).usage;
    } catch (err) {
      log.warn('coding-turn usage read failed', { runner: r.id, error: err.message });
      return null;
    }
  }

  /**
   * ADR-019. One RESULT turn into the requester session recorded for this run.
   * Off, or with no session, this posts nothing and writes no result.delivered row.
   * A second call for the same run is refused. Never throws into the caller.
   */
  async deliverCardResult({ runId, slug, cardId, state, reply, inFlight = false }) {
    if (this.cfg.resultDelivery !== true) return { posted: false, reason: 'disabled' };
    if (!['succeeded', 'failed', 'timed-out'].includes(state))
      return { posted: false, reason: 'not-terminal' };
    if (!runId || !this.directives || typeof this.directives.create !== 'function')
      return { posted: false, reason: 'disabled' };
    try {
      const scope = await this.reportScopes.get(runId);
      const session = scope?.requesterSession || '';
      const agent = session.startsWith('agent:') ? session.split(':')[1] : '';
      const prior = await this.resultDeliveries.get(runId);
      return await deliverResultTurn({
        enabled: true,
        now: this.now(),
        run: {
          id: runId,
          slug: scope?.slug || slug,
          cardId: scope?.cardId || cardId,
          agent,
          requesterSession: session,
          dispatchedAt: scope?.createdAt || prior?.dispatchedAt || null,
          state: state || prior?.state || '',
          reply: typeof reply === 'string' && reply ? reply : prior?.reply || '',
          inFlight,
        },
        audit: this.audit,
        ledger: this.resultDeliveries,
        post: (turn) => this.issueResultTurn(turn),
      });
    } catch (err) {
      log.warn('result delivery failed', { runId, error: err.message });
      return { posted: false, reason: 'error' };
    }
  }

  /** Sidecar outcome for a RESULT directive. The sidecar already wrote the audit. */
  async noteResultOutcome(directive) {
    const params = directive?.params || {};
    if (
      directive?.type !== 'run-turn' ||
      params.rule !== 'RESULT' ||
      params.resultDelivery !== true
    )
      return;
    const runId = typeof params.resultRunId === 'string' ? params.resultRunId : '';
    if (!runId) return;
    const result = directive.result && typeof directive.result === 'object' ? directive.result : {};
    const base = {
      runId,
      slug: directive.slug,
      cardId: params.cardId,
      requesterSession: params.sessionKey,
    };
    try {
      if (result.deferred === true) {
        await this.resultDeliveries.save({ ...base, status: 'deferred', reason: 'in-flight' });
        return;
      }
      if (result.deliveryRefused) {
        await this.resultDeliveries.save({
          ...base,
          status: 'refused',
          reason: String(result.deliveryRefused),
        });
        return;
      }
      if (result.deliver === true) {
        await this.resultDeliveries.save({ ...base, status: 'delivered', reason: '' });
      }
    } catch (err) {
      log.warn('result delivery outcome failed', { runId, error: err.message });
    }
  }

  /** Retry RESULT turns deferred because the requester session was busy, inside the window. */
  async retryDeferredResults() {
    if (this.cfg.resultDelivery !== true) return;
    let rows = [];
    try {
      rows = await this.resultDeliveries.listDeferred();
    } catch (err) {
      log.warn('result delivery retry list failed', { error: err.message });
      return;
    }
    for (const row of rows) {
      await this.deliverCardResult({
        runId: row.runId,
        slug: row.slug,
        cardId: row.cardId,
        state: row.state || 'succeeded',
        reply: row.reply || '',
      });
    }
  }

  /** The one RESULT directive. The sidecar posts it only when the session still exists. */
  async issueResultTurn(turn) {
    const limits = runTurnLimits();
    const reply = turn.reply.trim().slice(0, 1500);
    const lines = [
      'The person asked for this. Reply in this conversation with the result.',
      `Card: ${turn.cardId}`,
      `State: ${turn.state}`,
    ];
    if (reply) lines.push('Reply:', reply);
    await this.directives.create(
      turn.slug,
      {
        type: 'run-turn',
        reason: `result ${turn.runId}`.slice(0, 500),
        ticket: String(turn.cardId).slice(0, 120),
        params: {
          agent: turn.agent,
          cardId: String(turn.cardId),
          rule: 'RESULT',
          message: lines.join('\n').slice(0, 8000),
          timeoutSeconds: limits.minTimeoutSeconds,
          tools: ['planka_get_card'],
          model: runTurnModel(),
          correlationId: `result:${turn.runId}`,
          sessionKey: turn.sessionKey,
          resultRunId: turn.runId,
          resultDelivery: true,
        },
      },
      { kind: 'hub', requester: 'control-api' },
    );
  }

  /** Runner reports its outcome; invalidates the bootstrap token; requests review. */
  async complete(id, input, principal) {
    this.requireRunnerPrincipal(principal, id);
    const r = await this.mustGet(id);
    if (!['queued', 'running'].includes(r.status))
      throw new HttpError(409, `runner already ${r.status}`);
    const direct = r.pullRequest === false;
    if (input.status === 'succeeded') {
      if (direct) {
        if (input.pr) throw new HttpError(400, 'a preview push does not open a pull request');
        if (!input.push || input.push.ref !== r.branch)
          throw new HttpError(400, `a preview push result needs push {sha, ref} for ${r.branch}`);
      } else if (input.push) {
        throw new HttpError(400, 'push results are only for a site-preview branch');
      } else if (!input.pr) {
        throw new HttpError(400, 'a succeeded result needs pr {url, number}');
      }
    }
    const sf = this.cfg.softwareFactory || {};
    const evidenceOn = Boolean(sf.enabled && sf.evidenceLog);
    let verify = null;
    if (evidenceOn) {
      try {
        verify = validateVerifyEvidence(input.verify);
      } catch {
        verify = null;
      }
    }
    const turnUsage = await this.codingTurnUsage(r);
    const usage = turnUsage || input.usage || null;
    const nowMs = this.silenceClock();
    const createdMs = r.createdAt ? new Date(r.createdAt).getTime() : NaN;
    const elapsedMs =
      input.elapsedMs != null
        ? input.elapsedMs
        : Number.isFinite(createdMs)
          ? Math.max(0, Math.round(nowMs - createdMs))
          : null;
    const outcome = input.outcome || input.status;
    const changeRounds = input.changeRounds != null ? input.changeRounds : (r.changeRounds ?? 0);
    const result = {
      error: input.error || null,
      log: input.log || '',
      reportedAt: new Date(this.now()).toISOString(),
      ...(input.spendUsd != null ? { spendUsd: input.spendUsd } : {}),
      ...(input.ceilingStopped ? { ceilingStopped: true } : {}),
      ...(input.egressDenied ? { egressDenied: input.egressDenied } : {}),
      ...(input.mirrorBypassDenied ? { mirrorBypassDenied: input.mirrorBypassDenied } : {}),
      ...(input.push ? { push: input.push } : {}),
      ...(input.report ? { report: redactRunReport(input.report) } : {}),
      ...(usage ? { usage } : {}),
      ...(verify ? { verify } : {}),
      ...(input.model ? { reportedModel: input.model } : {}),
      ...(input.models ? { reportedModels: input.models } : {}),
    };
    const { rowCount } = await this.pool.query(
      `UPDATE runners SET status = $2, result = $3, pr = $4, completed_at = now(), bootstrap_hash = NULL, elapsed_ms = $5, outcome = $6, change_rounds = $7 WHERE id = $1 AND status IN ('queued', 'running')`,
      [
        id,
        input.status,
        JSON.stringify(result),
        input.pr ? JSON.stringify(input.pr) : null,
        elapsedMs,
        outcome,
        changeRounds,
      ],
    );
    if (!rowCount) throw new HttpError(409, 'runner completed concurrently');
    await this.releaseIssueOwnership(r);
    await this.audit.append({
      slug: r.slug,
      event: `runner.${input.status}`,
      actor: actorOf(principal),
      subject: id,
      data: withRunId(r.task, {
        requester: r.requester,
        jobName: r.jobName,
        repo: r.repo,
        title: r.title,
        pr: input.pr ? { url: input.pr.url, number: input.pr.number } : null,
        ...(input.push ? { sha: input.push.sha, ref: input.push.ref } : {}),
        ...(r.task?.runId && input.pr?.sha ? { sha: input.pr.sha } : {}),
        ...(r.task?.runId && input.pr?.number ? { pullRequestNumber: input.pr.number } : {}),
        ...(evidenceOn && input.spendUsd != null && input.spendUsd > 0
          ? { spendUsd: input.spendUsd }
          : {}),
        error: input.error || null,
      }),
    });
    if (evidenceOn) {
      const runId = r.task?.runId || id;
      const expectedLines = expectedVerifyLineCount(r.task);
      const hasVerifyLines = expectedLines > 0;
      const headSha = fullHeadSha(input.pr?.sha, input.push?.sha, verify?.headSha);
      if (direct && input.status === 'succeeded' && input.push?.sha) {
        const previewData = buildPreviewPushEvent({
          runId,
          runnerId: id,
          repo: r.repo,
          ref: input.push.ref,
          sha: input.push.sha,
        });
        if (previewData) {
          await this.audit.append({
            slug: r.slug,
            event: PREVIEW_RECORDED_EVENT,
            actor: actorOf(principal),
            subject: id,
            data: previewData,
          });
        }
      }
      if (verify) {
        const evData = buildEvidenceEvent({
          runId,
          runnerId: id,
          verify,
          ...(headSha ? { headSha } : {}),
          ...(verify.pointers ? { pointers: verify.pointers } : {}),
        });
        if (evData) {
          await this.audit.append({
            slug: r.slug,
            event: EVIDENCE_RECORDED_EVENT,
            actor: actorOf(principal),
            subject: id,
            data: evData,
          });
        }
      } else if ((input.pr || input.push) && hasVerifyLines) {
        await this.audit.append({
          slug: r.slug,
          event: EVIDENCE_MISSING_EVENT,
          actor: actorOf(principal),
          subject: id,
          data: buildEvidenceMissingEvent({
            runId,
            runnerId: id,
            headSha,
            reason: input.verifyInvalid || input.verify != null ? 'invalid' : 'missing',
            expectedLines,
          }),
        });
      }
      if (input.pr) {
        const statusClient = this.reviewerGithub || this.reviews?.reviewerGithub || null;
        if (statusClient) {
          let statusSha = headSha;
          if (!statusSha && typeof this.github?.pullRequest === 'function' && input.pr.number) {
            try {
              const head = await this.github.pullRequest(r.repo, input.pr.number);
              statusSha = fullHeadSha(head?.headSha) || head?.headSha || null;
            } catch (err) {
              log.warn('sf evidence head sha lookup failed', {
                runner: id,
                repo: r.repo,
                pr: input.pr.number,
                error: String(err?.message || err).slice(0, 200),
              });
            }
          }
          if (!statusSha && input.pr.sha) statusSha = input.pr.sha;
          if (statusSha) {
            await postEvidenceStatus({
              github: statusClient,
              repo: r.repo,
              sha: statusSha,
              verify,
              hasVerifyLines,
            });
          }
        }
      }
    }
    if (this.chat?.enabled) {
      const icon = input.status === 'succeeded' ? ':white_check_mark:' : ':x:';
      const tail = input.pr
        ? ` PR ${input.pr.url}`
        : input.push
          ? ` pushed ${input.push.ref} ${input.push.sha.slice(0, 8)}`
          : input.error
            ? ` ${input.error.slice(0, 300)}`
            : '';
      this.chat
        .post(
          `${icon} runner \`${id.slice(0, 8)}\` ${input.status} (${r.repo}, requested by ${r.requester}): ${r.title}.${tail}`,
          { runner: id },
        )
        .catch(() => {});
    }
    const done = await this.get(id);
    // The terminal comment carries the actual spend. Settle the key first; the runner's own
    // spend_usd is used when the key read has nothing.
    let spendUsd = input.spendUsd != null ? input.spendUsd : null;
    if (r.llmKeyAlias) {
      const settled = await this.settleLlmKey(r, { reason: input.status });
      if (spendUsd == null && settled != null) spendUsd = settled;
    }
    this.reporter?.fire(done, input.status, {
      pr: input.pr || null,
      error: input.error || '',
      log: input.log || '',
      spendUsd,
      ...(input.report ? { report: input.report } : {}),
      ...(usage ? { usage } : {}),
    });
    await this.rememberRunner(done, input.status, { pr: input.pr || null, spendUsd });
    await this.deliverCardResult({
      runId: id,
      slug: r.slug,
      cardId: r.cardId,
      state: input.status,
      reply: typeof input.report === 'string' ? input.report : '',
    });
    if (input.status === 'failed') {
      // A plain note, separate from the ## REPORT the fast path may wake on. Path-policy rejections
      // are this status: the error text is the reason, posted now, not on a later sweep.
      await this.postCardNote(
        { ...done, status: 'failed' },
        renderRunnerNote(
          { ...done, status: 'failed' },
          { error: input.error || '', now: this.now },
        ),
      );
    }
    if (
      input.pr &&
      r.task?.draft &&
      !r.task?.existingHead &&
      this.github &&
      (input.status === 'succeeded' || input.status === 'failed')
    ) {
      // Policy says draft: the runner opens it as one, and the API makes sure (GraphQL convert) so a
      // ready-for-review PR never results from a persona's planning brief.
      Promise.resolve()
        .then(() => this.github.convertPullRequestToDraft(r.repo, input.pr.number))
        .then((out) =>
          out.already
            ? null
            : this.audit.append({
                slug: r.slug,
                event: 'runner.pr-drafted',
                actor: 'control-api',
                subject: id,
                data: { repo: r.repo, pr: { url: input.pr.url, number: input.pr.number } },
              }),
        )
        .catch((err) => log.warn('draft conversion failed', { runner: id, error: err.message }));
    }
    if (input.status === 'succeeded' && input.pr && r.review && this.reviews) {
      // Fire-and-forget: the review flow talks to GitHub and the LLM proxy and
      // must never delay or fail the runner's result call.
      Promise.resolve()
        .then(() => this.reviews.requestForRunner(done))
        .catch((err) => log.error('review request failed', { runner: id, error: err.message }));
    }
    await this.notifyTicketOnTerminal(done, input.status);
    await this.notifyDelegatedFollowupOnTerminal(done, input.status, {
      pr: input.pr || null,
      error: input.error || '',
    });
    await this.notifyRunnerNotificationsOnTerminal(done, input.status, {
      pr: input.pr || null,
      error: input.error || '',
      report: typeof input.report === 'string' ? input.report : '',
    });
    return done;
  }

  /**
   * POST /api/runners/:id/ready: turn a runner's draft PR into a ready one when the repository policy allows
   * it (`readyPaths`), then request a fresh platform review, so an approve can merge it under REVIEW_AUTO_MERGE.
   * Used at the end of a planning card's loop (skills prd-draft / implementation-plan, documents provider
   * `repo`): the draft is the working copy while the card review runs; the author marks it ready once the
   * card verdict is `approve`. Only the persona that briefed the runner (or the hub token) may call it; every
   * file the PR changes must be under both the policy paths and `readyPaths`, else 403 and nothing changes.
   */
  async markReady(id, principal) {
    if (!this.github) throw new HttpError(503, 'runners need the GitHub App (repo-scoped tokens)');
    const r = await this.mustGet(id);
    if (principal.kind !== 'hub' && r.requester !== actorOf(principal)) {
      throw new HttpError(
        403,
        'only the persona that briefed this runner (or the hub token) may mark its PR ready',
      );
    }
    if (r.status !== 'succeeded' || !r.pr?.number)
      throw new HttpError(409, `runner ${id.slice(0, 8)} has no PR (status ${r.status})`);
    const kind = String(r.requester || '').split(':')[0];
    const pol = policyFor(
      r.repo,
      this.cfg.repoPolicies || {},
      POLICY_PRINCIPALS.includes(kind) ? kind : 'hub-agent',
    );
    if (!pol?.readyPaths?.length)
      throw new HttpError(
        403,
        `repo ${r.repo} has no readyPaths in RUNNER_REPO_POLICIES: a human marks this PR ready`,
      );
    const files = await this.github.pullRequestFiles(r.repo, r.pr.number);
    const workflows = files.filter((f) => isWorkflowPath(f));
    if (workflows.length) {
      throw new HttpError(
        403,
        `PR ${r.repo}#${r.pr.number} changes workflow files (${workflows.slice(0, 5).join(', ')}): a human marks this PR ready`,
      );
    }
    const outside = files.filter(
      (f) => !(matchesAny(f, pol.readyPaths) && matchesAny(f, pol.paths)),
    );
    if (!files.length || outside.length) {
      throw new HttpError(
        403,
        `PR ${r.repo}#${r.pr.number} changes files outside readyPaths (${pol.readyPaths.join(', ')}): ${outside.slice(0, 5).join(', ') || 'no files'}`,
      );
    }
    const pr = { url: r.pr.url, number: r.pr.number };
    const out = await this.github.markPullRequestReady(r.repo, r.pr.number);
    if (out.already) return { id, repo: r.repo, pr, ready: true, already: true };
    await this.audit.append({
      slug: r.slug,
      event: 'runner.pr-ready',
      actor: actorOf(principal),
      subject: id,
      data: { repo: r.repo, pr, files: files.length },
    });
    if (this.reviews) {
      // Fire-and-forget like the result call: the review talks to GitHub and the LLM proxy.
      Promise.resolve()
        .then(() => this.reviews.requestForRunner(r))
        .catch((err) =>
          log.error('review request after ready failed', { runner: id, error: err.message }),
        );
    }
    return { id, repo: r.repo, pr, ready: true, already: false };
  }

  /**
   * POST /api/runners/:id/cancel (merged #1062 route, work-topology unit 1's seam). The route stays
   * hub-token-only (requireHub); the seam beneath it authorizes the hub token and the generation's
   * dispatch owner (F2/F22) — a hub-agent persona holding the `dispatch_owner` seat — and records
   * who cancelled and why: `reason` (optional for the merged route's callers, <= 500 chars) lands in
   * the result and the audit row. Tenant tokens, the runner's bootstrap token, other hub-agent
   * personas and human principals are refused (a human cancels through the hub token); unit 8 calls
   * this seam for continuation-side cancels and the card contract widens the owner set then. The
   * checkpoint hook (`cancelCheckpoint`, a no-op until unit 8) runs before the Job is deleted so
   * in-scope work survives the stop. The Job is deleted the same way a timeout deletes it. Status
   * becomes `cancelled`. The branch is not deleted and an open pull request is not closed. A second
   * cancel of an already cancelled runner returns that record. succeeded, failed, and timed-out are
   * 409. An unknown id is 404.
   */
  async cancel(id, principal, { reason = '' } = {}) {
    if (principal?.kind === 'tenant')
      throw new HttpError(403, 'tenant tokens cannot cancel runners');
    if (principal?.kind === 'runner')
      throw new HttpError(403, 'bootstrap tokens cannot cancel runners');
    const why = reason == null ? '' : String(reason).trim().slice(0, 500);
    const existing = await this.mustGet(id);
    if (existing.status === 'cancelled') return existing;
    if (!['queued', 'running'].includes(existing.status))
      throw new HttpError(409, `runner already ${existing.status}`);
    const owner = existing.dispatchOwner || 'engineering';
    const authorized =
      principal?.kind === 'hub' || (principal?.kind === 'hub-agent' && principal.persona === owner);
    if (!authorized) {
      throw new HttpError(
        403,
        `hub token required: cancel is limited to the hub token or this generation's dispatch owner (${owner})`,
      );
    }
    const canceller = actorOf(principal);
    const createdMs = existing.createdAt ? new Date(existing.createdAt).getTime() : NaN;
    const elapsedMs = Number.isFinite(createdMs)
      ? Math.max(0, Math.round(this.silenceClock() - createdMs))
      : null;
    const { rows } = await this.pool.query(
      `UPDATE runners SET status = 'cancelled', outcome = 'cancelled', elapsed_ms = $4, completed_at = now(), bootstrap_hash = NULL,
              result = jsonb_build_object('error', 'cancelled by hub', 'cancelledBy', $2, 'reason', $3)
       WHERE id = $1 AND status IN ('queued', 'running')
       RETURNING id, slug, requester, repo, title, branch, task, ticket, pr, job_name AS "jobName", card, card_id AS "cardId", llm_key_alias AS "llmKeyAlias", budget_usd AS "budgetUsd", timeout_seconds AS "timeoutSeconds", dispatch_owner AS "dispatchOwner"`,
      [id, canceller, why || null, elapsedMs],
    );
    const r = rows[0];
    if (!r) {
      const again = await this.mustGet(id);
      if (again.status === 'cancelled') return again;
      throw new HttpError(409, `runner already ${again.status}`);
    }
    await this.releaseIssueOwnership(r);
    await this.audit.append({
      slug: r.slug,
      event: 'runner.cancelled',
      actor: canceller,
      subject: r.id,
      data: withRunId(r.task, {
        requester: r.requester,
        repo: r.repo,
        jobName: r.jobName,
        title: r.title,
        branch: r.branch,
        dispatchOwner: owner,
        reason: why || null,
      }),
    });
    const spendUsd = r.llmKeyAlias ? await this.settleLlmKey(r, { reason: 'cancelled' }) : null;
    let usage = null;
    try {
      const fresh = await this.get(r.id);
      usage = await this.codingTurnUsage(fresh);
      if (usage) {
        await this.pool.query(`UPDATE runners SET result = $2 WHERE id = $1`, [
          r.id,
          JSON.stringify({ ...(fresh?.result || {}), usage }),
        ]);
      }
    } catch (err) {
      log.warn('coding-turn usage read failed', { runner: r.id, error: err.message });
    }
    // F22: checkpoint in-scope work before the Job is deleted. The hook is the unit 1 no-op until
    // unit 8's wiring replaces it; a hook failure is logged and never blocks the stop.
    try {
      if (this.cancelCheckpoint) await this.cancelCheckpoint(r);
    } catch (err) {
      log.warn('runner cancel checkpoint failed', {
        id: r.id,
        jobName: r.jobName,
        error: err.message,
      });
    }
    await this.deleteRunnerJob(r);
    const done = await this.get(id);
    this.reporter?.fire({ ...done, status: 'cancelled' }, 'cancelled', {
      spendUsd,
      error: 'cancelled by hub',
      ...(why ? { reason: why } : {}),
      ...(usage ? { usage } : {}),
    });
    if (this.chat?.enabled) {
      this.chat
        .post(
          `:octagonal_sign: runner \`${id.slice(0, 8)}\` cancelled by ${canceller}${why ? ` (${why})` : ''} (${r.repo}): ${r.title}. The Job was deleted. The branch and any pull request were left open.`,
          { runner: id },
        )
        .catch(() => {});
    }
    await this.notifyTicketOnTerminal(done || r, 'cancelled');
    await this.notifyDelegatedFollowupOnTerminal(done || r, 'cancelled', {
      error: why || 'cancelled by hub',
    });
    await this.notifyRunnerNotificationsOnTerminal(done || r, 'cancelled', {
      error: why || 'cancelled by hub',
    });
    return done;
  }

  /** Clock shared with the timeout sweep: MemPool tests set pool.now, Postgres uses this.now. */
  silenceClock() {
    return typeof this.pool?.now === 'number' ? this.pool.now : this.now();
  }

  /** Delete the runner Job. Best-effort, same as a timeout. Never touches a branch or a pull request. */
  async deleteRunnerJob(r) {
    if (!this.kube || !r?.jobName) return;
    try {
      await this.kube.deleteJob(this.cfg.namespace, r.jobName);
    } catch (err) {
      log.warn('runner job delete failed', { id: r.id, jobName: r.jobName, error: err.message });
    }
  }

  /**
   * One plain card comment. Not a ## REPORT, so the fast path does not start a turn.
   * A missing card or a disabled reporter is a skip. A gateway error is audited and does not throw.
   */
  async postCardNote(runner, text) {
    const ref = extractCardRef(runner);
    if (!ref?.cardId) return { posted: false, reason: 'no card' };
    if (!this.reporter?.enabled || typeof this.reporter.client?.call !== 'function')
      return { posted: false, reason: 'reporting disabled' };
    try {
      const posted = await postCardComment({
        client: this.reporter.client,
        slug: runner.slug,
        cardId: ref.cardId,
        text,
        persona: this.reporter.persona || 'coding-agent',
        authorization: scopeAuthorization(
          typeof this.reporter.loadScope === 'function'
            ? await this.reporter.loadScope(runner.id)
            : null,
        ),
        runId: runner.id,
      });
      await this.audit.append({
        slug: runner.slug,
        event: 'runner.note',
        actor: 'control-api',
        subject: runner.id,
        data: {
          cardId: ref.cardId,
          status: runner.status,
          ...(posted.cardAccess ? { cardAccess: posted.cardAccess, persona: posted.persona } : {}),
        },
      });
      return { posted: true, cardId: ref.cardId };
    } catch (err) {
      const error = String(err?.message || err).slice(0, 300);
      log.warn('runner card note failed', { runner: runner.id, error });
      await this.audit
        .append({
          slug: runner.slug,
          event: 'runner.note-failed',
          actor: 'control-api',
          subject: runner.id,
          data: {
            cardId: ref.cardId,
            error,
            ...(err?.cardAccess ? { cardAccess: err.cardAccess, persona: err.persona } : {}),
          },
        })
        .catch(() => {});
      return { posted: false, reason: error };
    }
  }

  /** Periodic: queued|running past the timeout (the run's own, else RUNNER_TIMEOUT_SECONDS) -> timed-out; Job deleted best-effort. */
  async sweep() {
    const live = await this.pool.query(
      `SELECT id, timeout_seconds AS "timeoutSeconds", created_at AS "createdAt" FROM runners WHERE status IN ('queued', 'running')`,
    );
    const stale = { rows: [] };
    for (const cand of live.rows) {
      const createdMs = cand.createdAt ? new Date(cand.createdAt).getTime() : NaN;
      const elapsedMs = Number.isFinite(createdMs)
        ? Math.max(0, Math.round(this.silenceClock() - createdMs))
        : null;
      const { rows } = await this.pool.query(
        `UPDATE runners SET status = 'timed-out', outcome = 'timed-out', elapsed_ms = $3, completed_at = now(), bootstrap_hash = NULL,
                result = jsonb_build_object('error', 'no result within timeout')
         WHERE id = $1 AND status IN ('queued', 'running') AND created_at < now() - ($2 || ' seconds')::interval
         RETURNING id, slug, requester, repo, base, branch, title, body, task, ticket, card, card_id AS "cardId", pr, job_name AS "jobName", timeout_seconds AS "timeoutSeconds", llm_key_alias AS "llmKeyAlias", budget_usd AS "budgetUsd"`,
        [cand.id, String(cand.timeoutSeconds || this.cfg.timeoutSeconds), elapsedMs],
      );
      stale.rows.push(...rows);
    }
    for (const r of stale.rows) {
      await this.releaseIssueOwnership(r);
      await this.audit.append({
        slug: r.slug,
        event: 'runner.timed-out',
        actor: 'control-api',
        subject: r.id,
        data: withRunId(r.task, {
          requester: r.requester,
          repo: r.repo,
          jobName: r.jobName,
          title: r.title,
        }),
      });
      const spendUsd = r.llmKeyAlias ? await this.settleLlmKey(r, { reason: 'timed-out' }) : null;
      // The timeout UPDATE above already stored { error: 'no result within timeout' } as the result.
      // It does not return task, so read the row and add usage to that stored result.
      let usage = null;
      try {
        const fresh = await this.get(r.id);
        usage = await this.codingTurnUsage(fresh);
        if (usage) {
          await this.pool.query(`UPDATE runners SET result = $2 WHERE id = $1`, [
            r.id,
            JSON.stringify({ ...(fresh?.result || {}), usage }),
          ]);
        }
      } catch (err) {
        log.warn('coding-turn usage read failed', { runner: r.id, error: err.message });
      }
      let pr = r.pr || null;
      if (typeof pr === 'string') {
        try {
          pr = JSON.parse(pr);
        } catch {
          pr = null;
        }
      }
      const timed = {
        ...r,
        pr,
        status: 'timed-out',
        timeoutSeconds: r.timeoutSeconds || this.cfg.timeoutSeconds,
      };
      this.reporter?.fire(timed, 'timed-out', {
        pr,
        spendUsd,
        error: 'no result within timeout',
        ...(usage ? { usage } : {}),
      });
      await this.rememberRunner(timed, 'timed-out', { pr, spendUsd });
      await this.deliverCardResult({
        runId: r.id,
        slug: r.slug,
        cardId: r.cardId,
        state: 'timed-out',
        reply: '',
      });
      await this.postCardNote(
        timed,
        renderRunnerNote(timed, { error: 'no result within timeout', now: this.now }),
      );
      if (this.chat?.enabled) {
        this.chat
          .post(
            `:x: runner \`${r.id.slice(0, 8)}\` timed out (${r.repo}): no result within timeout. The Job was deleted. The branch and any pull request were left open.`,
            { runner: r.id },
          )
          .catch(() => {});
      }
      await this.deleteRunnerJob(r);
      await this.notifyTicketOnTerminal(timed, 'timed-out');
      await this.notifyDelegatedFollowupOnTerminal(timed, 'timed-out', {
        pr,
        error: 'no result within timeout',
      });
      await this.notifyRunnerNotificationsOnTerminal(timed, 'timed-out', {
        pr,
        error: 'no result within timeout',
      });
    }
    const reclaimed = await this.reclaimStaleHeartbeats();
    await this.sweepSilence();
    await this.retryDeferredResults();
    return stale.rows.length + reclaimed;
  }

  /**
   * Reclaim running rows whose heartbeat lease has expired (SF unit S602, SF
   * decisions 41 & 44, N1, N4). Inert unless `softwareFactory.enabled &&
   * softwareFactory.readyQueue` is true. Ends stale running rows (freeing
   * `runners_active_lease_idx` and invalidating their bootstrap token),
   * attempts best-effort Job cleanup, and appends `runner.claim-reclaimed`
   * without secrets, tokens, or brief text.
   */
  async reclaimStaleHeartbeats() {
    const sf = this.cfg.softwareFactory || {};
    if (!(sf.enabled && sf.readyQueue)) return 0;
    const leaseSeconds =
      Number(this.cfg.heartbeatLeaseSeconds) > 0 ? Number(this.cfg.heartbeatLeaseSeconds) : 300;
    const { rows } = await this.pool.query(
      `UPDATE runners SET status = 'timed-out', completed_at = now(), bootstrap_hash = NULL,
              result = jsonb_build_object('error', 'runner heartbeat expired; lease reclaimed')
       WHERE status = 'running'
         AND (
           (last_heartbeat_at IS NOT NULL AND last_heartbeat_at < now() - ($1 || ' seconds')::interval)
           OR (last_heartbeat_at IS NULL AND claimed_at IS NOT NULL AND claimed_at < now() - ($1 || ' seconds')::interval)
           OR (last_heartbeat_at IS NULL AND claimed_at IS NULL AND created_at < now() - ($1 || ' seconds')::interval)
         )
       RETURNING id, slug, requester, repo, base, branch, title, body, task, ticket, card, card_id AS "cardId", pr, job_name AS "jobName", timeout_seconds AS "timeoutSeconds", llm_key_alias AS "llmKeyAlias", budget_usd AS "budgetUsd", last_heartbeat_at AS "lastHeartbeatAt"`,
      [String(leaseSeconds)],
    );
    for (const r of rows) {
      await this.releaseIssueOwnership(r);
      await this.audit.append({
        slug: r.slug,
        event: SF_COUNTER_EVENTS.claimReclaimed,
        actor: 'control-api',
        subject: r.id,
        data: withRunId(r.task, {
          requester: r.requester,
          repo: r.repo,
          branch: r.branch,
          cardId: r.cardId || null,
          jobName: r.jobName,
          leaseSeconds,
          lastHeartbeatAt:
            r.lastHeartbeatAt instanceof Date
              ? r.lastHeartbeatAt.toISOString()
              : r.lastHeartbeatAt || null,
        }),
      });
      const spendUsd = r.llmKeyAlias
        ? await this.settleLlmKey(r, { reason: 'claim-reclaimed' })
        : null;
      let pr = r.pr || null;
      if (typeof pr === 'string') {
        try {
          pr = JSON.parse(pr);
        } catch {
          pr = null;
        }
      }
      const reclaimed = {
        ...r,
        pr,
        status: 'timed-out',
        timeoutSeconds: r.timeoutSeconds || this.cfg.timeoutSeconds,
      };
      this.reporter?.fire(reclaimed, 'timed-out', {
        pr,
        spendUsd,
        error: 'runner heartbeat expired; lease reclaimed',
      });
      await this.deleteRunnerJob(r);
      await this.notifyTicketOnTerminal(reclaimed, 'timed-out');
      await this.notifyDelegatedFollowupOnTerminal(reclaimed, 'timed-out', {
        pr,
        error: 'runner heartbeat expired; lease reclaimed',
      });
      await this.notifyRunnerNotificationsOnTerminal(reclaimed, 'timed-out', {
        pr,
        error: 'runner heartbeat expired; lease reclaimed',
      });
    }
    return rows.length;
  }

  /**
   * One plain note when a queued or running runner still has no pull request at 5 minutes,
   * or at 10 minutes if that check was missed. Not a model turn. A runner that already has
   * a pull request is left alone. The note is posted once.
   */
  async sweepSilence() {
    const { rows } = await this.pool.query(
      `SELECT id, slug, requester, repo, title, branch, status, pr, card, card_id AS "cardId", created_at AS "createdAt", silence_noted_at AS "silenceNotedAt" FROM runners WHERE status IN ('queued', 'running')`,
    );
    const now = this.silenceClock();
    for (const r of rows) {
      if (r.pr && (r.pr.url || r.pr.number)) continue;
      if (r.silenceNotedAt) continue;
      const created =
        r.createdAt instanceof Date ? r.createdAt.getTime() : Date.parse(r.createdAt || '');
      if (!Number.isFinite(created)) continue;
      const ageSeconds = (now - created) / 1000;
      if (silenceCheckDue(ageSeconds, { noted: false }) == null) continue;
      const text = renderRunnerNote(r, { ageSeconds, now: () => now });
      const outcome = await this.postCardNote(r, text);
      if (!this.silenceChatted) this.silenceChatted = new Set();
      if (this.chat?.enabled && !this.silenceChatted.has(r.id)) {
        const mins = Math.max(1, Math.round(ageSeconds / 60));
        this.chat
          .post(
            `:hourglass: runner \`${String(r.id).slice(0, 8)}\` still ${r.status} after ${mins} minutes with no pull request (${r.repo}). No turn was started.`,
            { runner: r.id },
          )
          .catch(() => {});
        this.silenceChatted.add(r.id);
      }
      const giveUp =
        outcome.posted || outcome.reason === 'no card' || outcome.reason === 'reporting disabled';
      if (!giveUp) continue;
      await this.pool.query(
        `UPDATE runners SET silence_noted_at = now() WHERE id = $1 AND silence_noted_at IS NULL AND status IN ('queued', 'running')`,
        [r.id],
      );
    }
  }

  /**
   * Distinct dispatcher requester identities for runners that authored or worked on
   * `(repo, prNumber, headRef)`. Uses explicitly bounded LIMIT queries and safe JSON
   * parsing so one malformed `pr` row never breaks merges or reviews in the repo.
   */
  async dispatchersForPull(repo, prNumber, headRef = null) {
    if (!this.pool || typeof this.pool.query !== 'function' || !repo) return [];
    const out = new Set();
    const collect = (rows) => {
      for (const row of rows) {
        if (!row?.requester) continue;
        const stored = safeParseJson(row.pr);
        const matchesPr =
          prNumber != null && stored?.number != null && Number(stored.number) === Number(prNumber);
        const matchesBranch = Boolean(headRef && row.branch && row.branch === headRef);
        if (matchesPr || matchesBranch) {
          out.add(String(row.requester));
        }
      }
    };
    if (headRef) {
      const { rows } = await this.pool.query(
        `SELECT requester, branch, pr FROM runners WHERE repo = $1 AND branch = $2 ORDER BY created_at DESC LIMIT $3`,
        [repo, headRef, RUNNER_BRANCH_LOOKUP_LIMIT],
      );
      collect(rows);
    }
    const { rows } = await this.pool.query(
      `SELECT requester, branch, pr FROM runners WHERE repo = $1 ORDER BY created_at DESC LIMIT $2`,
      [repo, RUNNER_REPO_LOOKUP_LIMIT],
    );
    collect(rows);
    return [...out];
  }
}

const RUNNER_BRANCH_LOOKUP_LIMIT = 50;
const RUNNER_REPO_LOOKUP_LIMIT = 200;

function safeParseJson(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof value === 'object' ? value : null;
}

/**
 * Seconds left in a run that was created at `createdAt` with a `timeoutSeconds` lifetime.
 * Queue and pod start time come out of the run's budget, the same way the sweep counts it.
 * An unknown createdAt keeps the full timeout. Never below 1.
 */
export function remainingRunSeconds(createdAt, timeoutSeconds, nowMs = Date.now()) {
  const total = Number(timeoutSeconds);
  if (!Number.isFinite(total) || total <= 0) return timeoutSeconds;
  const created = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  if (!Number.isFinite(created)) return total;
  const elapsed = Math.max(0, (Number(nowMs) - created) / 1000);
  return Math.max(1, Math.min(total, Math.ceil(total - elapsed)));
}
