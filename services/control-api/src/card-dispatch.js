// Card-first dispatch (runner card recovery plan, section 4.4).
//
// A coding-runner or gateway task sub-agent dispatch carries a Planka card URL and nothing else.
// The card description holds BRIEF, SCOPE, VERIFY and BUDGET. This module reads those sections
// and builds the runner claim or the sub-agent task. It does not create a card. The runner image
// still receives no Planka credential: the claim is the built brief.

import { createHash } from 'node:crypto';
import { scopeAuthorization } from './dispatch-grants.js';
import { parseDispatchSubmission } from './dispatch-reconcile.js';
import { HttpError } from './http.js';
import { cardStateObject, MODEL_TIER_IDS, MODEL_TIERS, parseCardModelTier } from './model-tiers.js';
import { postCardComment, REPORT_PERSONA } from './reporting.js';
import { validateLaneId, validateLaneTarget, validateLaneTrack } from './run-ledger.js';
import {
  CARD_URL_RE,
  DEFAULT_MAX_BUDGET_USD,
  previewBranch,
  REF_RE,
  RUNNER_BRIEF_MAX_BYTES,
  RUNNER_TIERS,
} from './runners.js';

export { checkAlreadyShipped, extractBriefShippedRefs } from './delegated-followup.js';

const SECTION_NAMES = ['BRIEF', 'SCOPE', 'VERIFY', 'BUDGET'];
const TITLE_MAX = 120;
const MIN_BRIEF = 20;
// runners_create accepts timeout_seconds from 60 through RUNNER_TIMEOUT_SECONDS.
// The hub chart sets that ceiling to 3600 (runners.timeoutSeconds). A card that
// omits timeout_seconds on a coding run takes min(3600, that ceiling). 3600 is
// also the stall-report and UNDISPATCHABLE ceiling: a card above it is refused.
export const DISPATCH_TIMEOUT_MIN = 60;
export const DISPATCH_TIMEOUT_MAX = 3600;
// A coding card that omits timeout_seconds gets this, capped by the deployment ceiling
// (RUNNER_TIMEOUT_SECONDS). 3600 is one hour: long enough for a multi-file brief, and the
// same number the stall report already allows. A sub-agent card keeps a missing timeout.
export const CODING_TIMEOUT_DEFAULT = 3600;
// model_tier max bills at the premium chain. A card must name it and fund it.
export const PREMIUM_MODEL_BUDGET_USD = 8;

/** Keys a card dispatch must not carry. Any other key is refused the same way. */
export const CARD_DISPATCH_BRIEF_KEYS = Object.freeze([
  'title',
  'body',
  'reason',
  'task',
  'budget_usd',
  'timeout_seconds',
  'tier',
  'owns',
  'repo',
  'base',
  'branch',
  'review',
  'pull',
  'pullRequest',
  'ticket',
]);

const CARD_ID_RE = /^\d{1,32}$/;
// A boards path, a trailing slash, or a query still names the card. The host is the caller's.
const CARD_URL_LOOSE_RE =
  /^https:\/\/([a-z0-9][a-z0-9.-]{0,120}(?::\d{2,5})?)\/(?:[A-Za-z0-9._~-]+\/)*cards\/(\d{1,32})\/?(?:\?[A-Za-z0-9._~%=&:+-]*)?$/;

/** Canonical `https://<host>/cards/<id>`, or a bare decimal id with no URL. Null when it is neither. */
function refFromCardString(text) {
  const exact = CARD_URL_RE.exec(text);
  if (exact) return { card: text, cardId: exact[1] };
  const loose = CARD_URL_LOOSE_RE.exec(text);
  if (loose) return { card: `https://${loose[1]}/cards/${loose[2]}`, cardId: loose[2] };
  if (CARD_ID_RE.test(text)) return { card: null, cardId: text };
  return null;
}

/**
 * The public dispatch body carries a card reference and optional `submission` reconciliation
 * metadata (`{ acknowledged, runnerId?, transport?, dispatchId? }`). No card, or a card URL that
 * appears only in prose, is 400 `dispatch requires a card`. A recognized reference is the strict
 * `https://<host>/cards/<id>` URL, the same URL with a path prefix, trailing slash, or query,
 * a bare decimal id in `card`, or `cardId` as a decimal string. A JSON number is refused so a
 * snowflake is not rounded. `card` and `cardId` must name the same id when both are set.
 * The calling session is not consulted. Any other field is 400.
 * @returns {{ card: string|null, cardId: string, submission?: object }}
 */
export function assertCardOnlyDispatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'dispatch requires a card');
  const cardPresent = body.card != null && body.card !== '';
  const idPresent = body.cardId != null && body.cardId !== '';
  if (!cardPresent && !idPresent) throw new HttpError(400, 'dispatch requires a card');
  if (cardPresent && typeof body.card !== 'string')
    throw new HttpError(400, 'card must be a https Planka card URL or a decimal card id');
  if (idPresent && typeof body.cardId !== 'string')
    throw new HttpError(400, 'cardId must be a decimal string');

  let fromCard = null;
  if (cardPresent) {
    fromCard = refFromCardString(body.card.trim());
    if (!fromCard)
      throw new HttpError(400, 'card must be a https Planka card URL or a decimal card id');
  }
  let fromId = null;
  if (idPresent) {
    const id = body.cardId.trim();
    if (!CARD_ID_RE.test(id)) throw new HttpError(400, 'cardId must be a decimal string');
    fromId = id;
  }
  if (fromCard && fromId && fromCard.cardId !== fromId)
    throw new HttpError(400, 'card and cardId do not match');

  const extras = Object.keys(body).filter(
    (key) => key !== 'card' && key !== 'cardId' && key !== 'submission' && body[key] !== undefined,
  );
  if (extras.length)
    throw new HttpError(400, `dispatch carries only a card; ${extras[0]} is not accepted`);
  if (body.submission !== undefined) {
    const submission = parseDispatchSubmission(body.submission);
    return { card: fromCard?.card || null, cardId: fromCard?.cardId || fromId, submission };
  }
  return { card: fromCard?.card || null, cardId: fromCard?.cardId || fromId };
}

function sectionMap(description) {
  const sections = { BRIEF: null, SCOPE: null, VERIFY: null, BUDGET: null };
  let current = null;
  for (const line of String(description || '')
    .replace(/\r\n/g, '\n')
    .split('\n')) {
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(line.trim());
    if (heading) {
      const name = heading[1].toUpperCase();
      if (SECTION_NAMES.includes(name)) {
        // A second copy of a section does not replace the first.
        current = sections[name] == null ? name : null;
        if (current) sections[current] = '';
        continue;
      }
      // ## GOAL and the other headings a brief uses stay inside the open section.
      // Ending the section here dropped the rest of the brief (the 2026-10-24 site edit).
    }
    if (current) sections[current] += (sections[current] ? '\n' : '') + line;
  }
  return sections;
}

// F3 control headings. A second one of these, outside a fence, refuses the dispatch.
const CONTROL_HEADINGS = ['SCOPE', 'VERIFY', 'BUDGET', 'OWNS'];
const PROVENANCE_CHANNELS = new Set(['chat', 'issue', 'web']);
const PROVENANCE_LABELS = new Set(['chat', 'issue', 'web', 'unattributed']);
const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/** Opening CommonMark fence (0–3 spaces, then ``` or ~~~). Null when the line is not one. */
function fenceOpen(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[2];
  // A backtick fence's info string cannot itself contain a backtick.
  if (marker[0] === '`' && m[3].includes('`')) return null;
  return { char: marker[0], len: marker.length };
}

/** True when `line` closes `open` (same marker, at least as long, nothing else). */
function fenceClose(line, open) {
  const m = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m || !open) return false;
  return m[2][0] === open.char && m[2].length >= open.len;
}

function appendSection(sections, current, line) {
  if (!current || sections[current] == null) return;
  sections[current] += (sections[current] ? '\n' : '') + line;
}

/**
 * F3 section scan. A heading inside a fence is text. A second SCOPE, VERIFY,
 * BUDGET, or OWNS heading throws 400 and names that heading. BRIEF stays
 * first-wins. OWNS is one section. Flag off keeps `sectionMap`.
 */
function sectionMapData(description, { cardId = '' } = {}) {
  const sections = { BRIEF: null, SCOPE: null, VERIFY: null, BUDGET: null, OWNS: null };
  let current = null;
  let fence = null;
  const where = cardId ? `card ${cardId}` : 'card';
  for (const line of String(description || '')
    .replace(/\r\n/g, '\n')
    .split('\n')) {
    if (fence) {
      if (fenceClose(line, fence)) fence = null;
      appendSection(sections, current, line);
      continue;
    }
    const opened = fenceOpen(line);
    if (opened) {
      fence = opened;
      appendSection(sections, current, line);
      continue;
    }
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(line.trim());
    if (heading) {
      const name = heading[1].toUpperCase();
      if (name === 'BRIEF' || CONTROL_HEADINGS.includes(name)) {
        if (name !== 'BRIEF' && sections[name] != null) {
          const err = new HttpError(
            400,
            `${where} has a second ## ${name} heading; fence the quoted text`,
          );
          err.briefHeading = name;
          throw err;
        }
        if (sections[name] != null) {
          current = null;
          continue;
        }
        current = name;
        sections[current] = '';
        continue;
      }
      // ## GOAL and the other headings a brief uses stay inside the open section.
    }
    appendSection(sections, current, line);
  }
  return sections;
}

/** Bullet globs of one OWNS section, up to the next heading. A bullet inside a fence is text, not a glob. */
function ownsFromSection(text) {
  const owns = [];
  let fence = null;
  for (const raw of String(text || '').split('\n')) {
    if (fence) {
      if (fenceClose(raw, fence)) fence = null;
      continue;
    }
    const opened = fenceOpen(raw);
    if (opened) {
      fence = opened;
      continue;
    }
    const line = raw.trim();
    // OWNS is a list. A later heading such as ## ACCEPTANCE stays inside the
    // open section in sectionMapData, so its bullets are not globs: stop here.
    if (/^#{1,6}\s+/.test(line)) break;
    if (/^[-*]\s+/.test(line)) owns.push(bulletText(line));
  }
  return owns;
}

function normalizeProvenanceLabel(value) {
  if (typeof value !== 'string') return '';
  const label = value.trim().toLowerCase();
  return PROVENANCE_LABELS.has(label) ? label : '';
}

function normalizeSourceId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return SOURCE_ID_RE.test(id) ? id : '';
}

/** One channel label on the card, outside the description. Two different labels settle nothing. */
function channelFromLabels(labels) {
  if (!Array.isArray(labels)) return '';
  const hits = [];
  for (const raw of labels) {
    const name = String(raw ?? '')
      .trim()
      .toLowerCase();
    const prefixed = /^channel:(chat|issue|web)$/.exec(name);
    let hit = '';
    if (prefixed) hit = prefixed[1];
    else if (PROVENANCE_CHANNELS.has(name)) hit = name;
    if (hit && !hits.includes(hit)) hits.push(hit);
  }
  return hits.length === 1 ? hits[0] : '';
}

/**
 * Provenance the dispatcher records. `channel` and `sourceId` options win, then
 * the same fields on the card item, then one channel label. The description is
 * not read. A missing channel is `unattributed`. The label does not make text trusted.
 * @returns {{ label: 'chat'|'issue'|'web'|'unattributed', sourceId: string|null }}
 */
export function provenanceFromCard(item, { channel, sourceId } = {}) {
  const fromDispatcher = normalizeProvenanceLabel(channel);
  const fromItem = normalizeProvenanceLabel(item?.channel);
  const label = fromDispatcher || fromItem || channelFromLabels(item?.labels) || 'unattributed';
  const id = normalizeSourceId(sourceId) || normalizeSourceId(item?.sourceId) || null;
  return { label, sourceId: id };
}

function bulletText(line) {
  return line.replace(/^[-*]\s+/, '').trim();
}

function parseBool(value) {
  if (/^(true|yes|1)$/i.test(value)) return true;
  if (/^(false|no|0)$/i.test(value)) return false;
  return null;
}

function parseScope(text) {
  const owns = [];
  let repo = '';
  let base = '';
  let agent = '';
  let branch = '';
  let pull = '';
  let promote = false;
  let dispatchDespiteShipped = false;
  let pullRequest = null;
  let target = '';
  let track = '';
  let buildId = '';
  let parentRunId = '';
  let parentCardId = '';
  let ticket = '';
  let inOwns = false;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^owns\s*:/i.test(line)) {
      inOwns = true;
      const rest = line.replace(/^owns\s*:/i, '').trim();
      if (rest) owns.push(bulletText(rest));
      continue;
    }
    if (inOwns && /^[-*]\s+/.test(line)) {
      owns.push(bulletText(line));
      continue;
    }
    inOwns = false;
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === 'repo') repo = value;
    else if (key === 'base') base = value;
    else if (key === 'agent') agent = value;
    else if (key === 'branch') branch = value;
    else if (key === 'pr') pull = value;
    else if (key === 'promote') promote = parseBool(value) === true;
    else if (key === 'dispatch_despite_shipped' || key === 'dispatchdespiteshipped')
      dispatchDespiteShipped = parseBool(value) === true;
    else if (key === 'pullrequest' || key === 'pull_request') pullRequest = parseBool(value);
    else if (key === 'target') target = value;
    else if (key === 'track') track = value;
    else if (key === 'build_id' || key === 'buildid') buildId = value;
    else if (key === 'parent_run_id' || key === 'parentrunid') parentRunId = value;
    else if (
      key === 'parent_card' ||
      key === 'parentcard' ||
      key === 'parent_card_id' ||
      key === 'parentcardid'
    )
      parentCardId = value;
    else if (key === 'ticket' || key === 'ticket_id' || key === 'request_id')
      ticket = value.slice(0, 120);
  }
  return {
    repo,
    base,
    agent,
    branch,
    pull,
    promote,
    ...(dispatchDespiteShipped ? { dispatchDespiteShipped: true } : {}),
    pullRequest,
    owns,
    ...(target ? { target } : {}),
    ...(track ? { track } : {}),
    ...(buildId ? { buildId } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(parentCardId ? { parentCardId } : {}),
    ...(ticket ? { ticket } : {}),
  };
}

/**
 * A SCOPE `pr` value: `1272`, `#1272`, `owner/repo#1272`, or a github.com pull URL.
 * Null when empty or not that shape. The caller refuses a non-empty value that does not parse.
 */
export function parseScopePull(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  const bare = /^(?:#)?(\d{1,10})$/.exec(v);
  if (bare) return boundedPull(bare[1], null);
  const short = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,10})$/.exec(v);
  if (short) return boundedPull(short[2], short[1]);
  const url =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,10})\/?$/.exec(v);
  if (url) return boundedPull(url[2], url[1]);
  return null;
}

function boundedPull(raw, repo) {
  const number = Number(raw);
  if (!Number.isInteger(number) || number <= 0 || number > 1_000_000_000) return null;
  return { number, repo };
}

function clipError(err) {
  return String(err?.message || err)
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

/**
 * SCOPE `branch` or `pr` names an existing head in `spec.repo`.
 * Returns null when neither is set. Does not create a branch and does not push.
 * The head must already exist in that repository, differ from `spec.base` and from
 * the repository default branch, and not be protected. A fork head, a tag, and
 * `site-preview/*` are refused. When `pr` is set, `branch` must be that pull request's
 * head, and the returned `base` is the pull request base.
 * @returns {Promise<{ branch: string, base: string|null, pr: { number: number, url: string }|null }|null>}
 */
export async function resolveExistingHead(spec, github) {
  const asked = typeof spec?.branch === 'string' ? spec.branch : '';
  const pull = spec?.pull || null;
  if (!asked && !pull) return null;
  if (
    !github ||
    typeof github.getBranch !== 'function' ||
    typeof github.defaultBranch !== 'function' ||
    (pull && typeof github.pullRequest !== 'function')
  ) {
    throw new HttpError(503, 'targeting an existing branch needs the GitHub App');
  }
  const repo = spec.repo;
  const base = spec.base || 'main';
  let head = asked;
  let pr = null;
  let prBase = null;
  if (pull) {
    if (pull.repo && pull.repo !== repo)
      throw new HttpError(400, `SCOPE.pr must be a pull request in ${repo}`);
    let found;
    try {
      found = await github.pullRequest(repo, pull.number);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (Number(err?.status) === 404)
        throw new HttpError(404, `pull request ${repo}#${pull.number} was not found`);
      throw new HttpError(502, `pull request lookup failed: ${clipError(err)}`);
    }
    if (!found || found.merged || found.state !== 'open')
      throw new HttpError(409, `pull request ${repo}#${pull.number} is not open`);
    if (!found.headRepo || found.headRepo !== repo)
      throw new HttpError(400, `pull request ${repo}#${pull.number} head is not in ${repo}`);
    if (!found.headRef || !REF_RE.test(found.headRef))
      throw new HttpError(409, `pull request ${repo}#${pull.number} has no usable head branch`);
    if (asked && asked !== found.headRef)
      throw new HttpError(
        400,
        `SCOPE.branch ${asked} does not match pull request head ${found.headRef}`,
      );
    head = found.headRef;
    pr = {
      number: found.number || pull.number,
      url: found.url || `https://github.com/${repo}/pull/${pull.number}`,
    };
    if (typeof found.baseRef === 'string' && REF_RE.test(found.baseRef)) prBase = found.baseRef;
  }
  if (!head || !REF_RE.test(head))
    throw new HttpError(400, 'SCOPE.branch must match ^[A-Za-z0-9._/-]{1,100}$');
  if (head === base || head === 'HEAD')
    throw new HttpError(400, `SCOPE.branch must differ from base ${base}`);
  if (head.startsWith('refs/') || head.startsWith('site-preview/')) {
    throw new HttpError(400, 'SCOPE.branch cannot be a tag or a site-preview branch');
  }
  let defaultBranch;
  try {
    defaultBranch = await github.defaultBranch(repo);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `default branch lookup failed: ${clipError(err)}`);
  }
  if (typeof defaultBranch !== 'string' || !defaultBranch)
    throw new HttpError(502, `default branch lookup failed for ${repo}`);
  if (head === defaultBranch) throw new HttpError(400, `refusing the default branch ${head}`);
  let info;
  try {
    info = await github.getBranch(repo, head);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (Number(err?.status) === 404) info = null;
    else throw new HttpError(502, `branch lookup failed: ${clipError(err)}`);
  }
  if (!info)
    throw new HttpError(
      400,
      `branch ${head} does not exist in ${repo}; the runner will not create it`,
    );
  if (info.protected) throw new HttpError(403, `branch ${head} is protected`);
  return { branch: head, base: prBase && prBase !== head ? prBase : null, pr };
}

/** Globs under a `## OWNS` heading. Coder cards use that heading beside SCOPE. */
function ownsFromHeading(description) {
  const owns = [];
  let inOwns = false;
  for (const raw of String(description || '').split('\n')) {
    const line = raw.trim();
    if (/^##\s+OWNS\s*$/i.test(line)) {
      inOwns = true;
      continue;
    }
    if (!inOwns) continue;
    if (/^##\s+/.test(line)) {
      inOwns = false;
      continue;
    }
    if (/^[-*]\s+/.test(line)) owns.push(bulletText(line));
    else if (line && !/^owns\s*:/i.test(line)) inOwns = false;
  }
  return owns;
}

function parseBudget(text) {
  const out = {
    budgetUsd: null,
    timeoutSeconds: null,
    tier: '',
    runner: 'coding',
    modelTier: '',
    resume: null,
  };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === 'budget_usd') out.budgetUsd = Number(value);
    else if (key === 'timeout_seconds') out.timeoutSeconds = Number(value);
    else if (key === 'tier') out.tier = value;
    else if (key === 'runner') out.runner = value;
    else if (key === 'model_tier') out.modelTier = value;
    else if (key === 'resume') out.resume = parseBool(value);
  }
  return out;
}

/** Coding cards that omit timeout_seconds take min(CODING_TIMEOUT_DEFAULT, the deployment ceiling). */
export function defaultCodingTimeout(runner, explicit, maxTimeoutSeconds) {
  if (explicit != null && explicit !== '') return explicit;
  if (runner !== 'coding') return null;
  const ceiling = Number(maxTimeoutSeconds);
  const cap = Number.isInteger(ceiling) && ceiling >= DISPATCH_TIMEOUT_MIN ? ceiling : 1800;
  return Math.min(CODING_TIMEOUT_DEFAULT, cap);
}

function budgetModelTier(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return { error: 'invalid' };
  const slug = value.trim().toLowerCase();
  if (!slug) return null;
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug) || !MODEL_TIERS[slug])
    return { error: 'unknown', slug };
  return { id: MODEL_TIERS[slug].id };
}

function parseVerify(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const trimmed = raw.trim();
    if (/^##\s+(?:BUILD|INTAKE)\s*$/i.test(trimmed)) break;
    const item = bulletText(trimmed);
    if (item) out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------- spoke build lane card contract (PL F2, F3, unit L304)
// A Spoke Build Lane card carries the six intake fields (target, audience, datasets, data_class,
// requester, track) and at least one acceptance line (A1, A2, ...) under ## VERIFY.
// Non-lane coding cards are unchanged.
export const BUILD_CARD_REQUIRED_FIELDS = Object.freeze([
  'target',
  'audience',
  'datasets',
  'data_class',
  'requester',
  'track',
]);

const BUILD_FIELD_ALIASES = Object.freeze({
  target: 'target',
  audience: 'audience',
  datasets: 'datasets',
  data_class: 'data_class',
  dataclass: 'data_class',
  'data class': 'data_class',
  requester: 'requester',
  track: 'track',
});

// Plain-language acceptance line starting with its id (A1, A2, ...) and non-empty text (PL F3).
export const BUILD_ACCEPTANCE_LINE_RE = /^A[1-9]\d*(?:[\s:.)—–-]+|\s+)\S+/;

function hasBuildLaneLabel(labels) {
  if (!Array.isArray(labels)) return false;
  return labels.some((raw) => {
    const name = String(raw ?? '')
      .trim()
      .toLowerCase();
    return name === 'lane:build' || name === 'lane: build';
  });
}

/**
 * Extract Spoke Build Lane intake metadata from unfenced card lines and optional card labels.
 * A card is recognized as a build-lane card when it has the `lane:build` label, a `## BUILD`
 * or `## INTAKE` heading, a `lane: build` / `lane:build` line, or a `target:` / `track:` line
 * outside fences, VERIFY, and BUDGET.
 */
export function parseBuildCardIntake(description, { labels = [] } = {}) {
  const fields = {
    target: '',
    audience: '',
    datasets: '',
    data_class: '',
    requester: '',
    track: '',
  };
  let isBuildCard = hasBuildLaneLabel(labels);
  let section = '';
  let fence = null;
  for (const raw of String(description || '')
    .replace(/\r\n/g, '\n')
    .split('\n')) {
    if (fence) {
      if (fenceClose(raw, fence)) fence = null;
      continue;
    }
    const opened = fenceOpen(raw);
    if (opened) {
      fence = opened;
      continue;
    }
    const trimmed = raw.trim();
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(trimmed);
    if (heading) {
      const name = heading[1].toUpperCase();
      if (name === 'BUILD' || name === 'INTAKE') {
        isBuildCard = true;
        section = name;
        continue;
      }
      if (SECTION_NAMES.includes(name) || name === 'OWNS') {
        section = name;
        continue;
      }
    }
    if (section === 'VERIFY' || section === 'BUDGET') continue;
    const stripped = bulletText(trimmed);
    if (!stripped) continue;
    if (/^lane\s*:\s*build\b/i.test(stripped)) {
      isBuildCard = true;
      continue;
    }
    const kv =
      /^(target|audience|datasets|data_class|data\s+class|dataclass|requester|track)\s*:\s*(.*)$/i.exec(
        stripped,
      );
    if (!kv) continue;
    const key = BUILD_FIELD_ALIASES[kv[1].toLowerCase().replace(/\s+/g, ' ')];
    if (!key) continue;
    if (key === 'target' || key === 'track') isBuildCard = true;
    const value = kv[2].trim();
    if (value && !fields[key]) fields[key] = value;
  }
  return { isBuildCard, fields };
}

/** Acceptance lines (`A1`, `A2`, ...) parsed from `## VERIFY`. */
export function buildAcceptanceLinesFromVerify(verify) {
  if (!Array.isArray(verify)) return [];
  return verify.filter((line) => BUILD_ACCEPTANCE_LINE_RE.test(String(line || '').trim()));
}

/** Missing required fields / acceptance lines for a build card (empty for non-build or complete cards). */
export function buildCardMissingFields(description, verify, { labels = [] } = {}) {
  const intake = parseBuildCardIntake(description, { labels });
  if (!intake.isBuildCard) return { isBuildCard: false, missing: [], intake, acceptanceLines: [] };
  const missing = [];
  for (const field of BUILD_CARD_REQUIRED_FIELDS) {
    if (!intake.fields[field]) missing.push(field);
  }
  const acceptanceLines = buildAcceptanceLinesFromVerify(verify);
  if (acceptanceLines.length === 0) {
    missing.push('acceptance lines (A1, A2, ... under ## VERIFY)');
  }
  return { isBuildCard: true, missing, intake, acceptanceLines };
}

function assertBuildCardComplete(description, verify, where, { labels = [] } = {}) {
  const check = buildCardMissingFields(description, verify, { labels });
  if (!check.isBuildCard) return null;
  if (check.missing.length > 0) {
    throw new HttpError(
      400,
      `${where} is an incomplete build card; missing ${check.missing.join(', ')}`,
    );
  }
  return {
    target: check.intake.fields.target,
    audience: check.intake.fields.audience,
    datasets: check.intake.fields.datasets,
    dataClass: check.intake.fields.data_class,
    requester: check.intake.fields.requester,
    track: check.intake.fields.track,
    acceptanceLines: check.acceptanceLines,
  };
}

// ---------------------------------------------------------------- fail-closed dispatch
// A coding runner must not open a pull request when a VERIFY line is a command it did not
// run to exit 0. Dispatch refuses, before any Job exists (parseCardBrief runs ahead of any
// runner row or Job): a VERIFY command the runner cannot execute, a placeholder output
// path, and a docs-only card whose job is a live Drive or Docs action. The executing copy
// of the command grammar is services/runner/src/verify-commands.mjs; the control-api test
// asserts the two agree.

// First words that make a VERIFY line a command rather than a prose check a human reads.
// Detection is by first word only: card VERIFY prose embeds commands in backticks
// mid-sentence, and that prose must stay prose. A line that starts with one of these and
// is not the allowed grammar is refused (fail closed). Pure English sentence-starters
// (`test`, `date`, `open`) are left out.
const VERIFY_COMMAND_BINS = new Set([
  'cd',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'node',
  'git',
  'gh',
  'curl',
  'wget',
  'make',
  'cmake',
  'python',
  'python3',
  'pip',
  'pip3',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'sh',
  'bash',
  'zsh',
  'echo',
  'cat',
  'ls',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'touch',
  'sed',
  'awk',
  'grep',
  'find',
  'xargs',
  'go',
  'cargo',
  'rustc',
  'mvn',
  'gradle',
  'dotnet',
  'php',
  'composer',
  'ruby',
  'gem',
  'bundle',
  'java',
  'jq',
  'ssh',
  'scp',
  'rsync',
  'tar',
  'zip',
  'unzip',
  'tsc',
  'eslint',
  'prettier',
  'vitest',
  'jest',
  'pytest',
  'sudo',
  'apt',
  'brew',
  'export',
  'source',
  'env',
  'chmod',
  'head',
  'tail',
  'sort',
  'tee',
]);

function safeRelPath(p) {
  if (
    typeof p !== 'string' ||
    p.length === 0 ||
    p.startsWith('/') ||
    p.startsWith('~') ||
    /^[A-Za-z]:/.test(p)
  )
    return false;
  if (p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  return parts.length > 0 && parts.every((seg) => seg.length > 0 && seg !== '..' && seg !== '.');
}

function verifyFirstWord(raw) {
  return raw
    .replace(/^[\s`"']*/, '')
    .split(/\s+/)[0]
    .replace(/[`'".,;:]+$/, '')
    .toLowerCase();
}

const SAFE_PY_SCRIPT_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.py$/;
const SAFE_PY_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;

function isPythonVerifyStep(seg) {
  const tokens = seg.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const bin = tokens[0];
  if (bin === 'pytest') {
    const args = tokens.slice(1);
    if (args.length > 1) return false;
    return args.length === 0 || safeRelPath(args[0]);
  }
  if (bin !== 'python' && bin !== 'python3') return false;
  if (tokens.length === 2) {
    const script = tokens[1];
    return SAFE_PY_SCRIPT_RE.test(script) && safeRelPath(script);
  }
  if (
    tokens.length >= 3 &&
    tokens[1] === '-m' &&
    (tokens[2] === 'unittest' || tokens[2] === 'pytest')
  ) {
    const mod = tokens[2];
    const target = tokens.slice(3);
    if (target.length > 1) return false;
    if (target.length === 1) {
      const t = target[0];
      return mod === 'unittest'
        ? SAFE_PY_MODULE_RE.test(t) ||
            (SAFE_PY_SCRIPT_RE.test(t) && safeRelPath(t)) ||
            safeRelPath(t)
        : (SAFE_PY_SCRIPT_RE.test(t) && safeRelPath(t)) || safeRelPath(t);
    }
    return true;
  }
  return false;
}

/**
 * One `## VERIFY` line of a coding card.
 * - { kind: 'command', cwd, requiresPython? } — `cd <relative dir> &&` (optional, first) then
 *   `npm ci`, `npm test`, `python[3] <script.py>`, `python[3] -m unittest [target]`, or
 *   `[python[3] -m] pytest [target]`.
 * - { kind: 'text' } — prose a human checks; not run by the runner.
 * - { kind: 'refuse', reason } — a command the runner cannot run; dispatch is 400.
 */
export function classifyVerifyLine(line) {
  const raw = String(line ?? '').trim();
  if (!raw) return { kind: 'text' };
  if (!VERIFY_COMMAND_BINS.has(verifyFirstWord(raw))) return { kind: 'text' };
  const parts = raw.split('&&');
  if (parts.some((p) => !p.trim()))
    return { kind: 'refuse', reason: 'the command has an empty step around &&' };
  let cwd = '';
  let steps = 0;
  let requiresPython = false;
  for (const seg of parts.map((p) => p.trim())) {
    if (/["'`]/.test(seg))
      return { kind: 'refuse', reason: 'a VERIFY command step is quoted; write it as plain argv' };
    if (/^cd\s+/i.test(seg)) {
      if (cwd) return { kind: 'refuse', reason: 'a VERIFY command takes at most one cd' };
      if (steps) return { kind: 'refuse', reason: 'cd must be the first step' };
      const dir = seg.slice(2).trim();
      if (!safeRelPath(dir))
        return {
          kind: 'refuse',
          reason: `cd ${dir} must be a relative directory inside the checkout`,
        };
      cwd = dir;
      continue;
    }
    if (seg === 'npm ci' || seg === 'npm test') {
      steps += 1;
      continue;
    }
    if (isPythonVerifyStep(seg)) {
      steps += 1;
      requiresPython = true;
      continue;
    }
    return {
      kind: 'refuse',
      reason: `VERIFY step "${seg}" is not one the runner runs; a VERIFY command is cd <dir> && npm ci && npm test (or python tests/verify.py, python -m unittest, pytest)`,
    };
  }
  if (!steps)
    return {
      kind: 'refuse',
      reason: 'a VERIFY command must run npm ci, npm test, or a Python test step',
    };
  return { kind: 'command', cwd, ...(requiresPython ? { requiresPython: true } : {}) };
}

// A `<...>` placeholder segment inside a path: `docs/plan/<date>/note.md`, `docs/<service>.md`,
// `<root>/docs`. A `<placeholder>` that is not part of a path is prose and stays allowed.
const PLACEHOLDER_PATH_RE = /\/<[A-Za-z0-9_.-]+>|<[A-Za-z0-9_.-]+>\//;

/** True when every glob is under `docs/`. Empty is not: a card with no OWNS is not docs-only. */
export function ownsAreDocsOnly(owns) {
  if (!Array.isArray(owns) || !owns.length) return false;
  return owns.every((glob) => {
    const g = String(glob || '');
    return /^docs\/.+$/.test(g) && !g.split('/').includes('..');
  });
}

// Live Drive or Docs actions a file-editing runner cannot perform: it holds no Drive or Docs
// credential, and its only output is a git diff under OWNS.
const LIVE_DRIVE_ACTION_RES = [
  /\bcreate\s+(?:a\s+|an\s+|the\s+|new\s+)*google\s+docs?\b/i,
  /\binsert\s+(?:a\s+|an\s+|the\s+|new\s+)*image\b/i,
  /\b(?:grant|revoke)\b[^.\n]{0,80}\b(?:drive|google\s+doc)\b/i,
  /\b(?:drive|google\s+doc)\b[^.\n]{0,80}\b(?:grant|revoke)\b/i,
  /\b(?:grant|revoke)\s+(?:a\s+|an\s+|the\s+)?(?:drive\s+|google\s+docs?\s+)?permission\b/i,
];

/** True when the BRIEF asks the runner to perform a live Drive or Docs action. */
export function briefAsksLiveDriveAction(brief) {
  return LIVE_DRIVE_ACTION_RES.some((re) => re.test(String(brief || '')));
}

/** Fail-closed refusals for a coding card, before any Job exists. Throws 400. */
function assertCodingCardRunnable(spec, where) {
  for (const v of spec.verify) {
    if (classifyVerifyLine(v).kind === 'refuse') {
      throw new HttpError(
        400,
        `${where} VERIFY ${JSON.stringify(String(v).slice(0, 120))} is a command the coding runner cannot run; a VERIFY command is cd <dir> && npm ci && npm test`,
      );
    }
  }
  if (PLACEHOLDER_PATH_RE.test(spec.brief)) {
    throw new HttpError(
      400,
      `${where} BRIEF names a placeholder path with a <...> segment; write the real path`,
    );
  }
  if (spec.owns.some((glob) => /[<>]/.test(String(glob)))) {
    throw new HttpError(
      400,
      `${where} OWNS contains a placeholder <...> segment; write the real path globs`,
    );
  }
  if (ownsAreDocsOnly(spec.owns) && briefAsksLiveDriveAction(spec.brief)) {
    throw new HttpError(
      400,
      `${where} is a docs-only card whose BRIEF asks for a live Drive or Docs action (create a Google Doc, insert an image, grant or revoke a Drive permission); a coding runner changes files in the repository and cannot perform it`,
    );
  }
}

function titleFromBrief(brief) {
  const line =
    brief
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || '';
  return line.slice(0, TITLE_MAX).trim();
}

function normalizedSection(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** sha256 of the normalized BRIEF, SCOPE, VERIFY and BUDGET sections, plus a selected model_tier. */
export function cardContentHash(description) {
  const sections = sectionMap(description);
  const body = SECTION_NAMES.map((name) => `## ${name}\n${normalizedSection(sections[name])}`).join(
    '\n',
  );
  const model = parseCardModelTier(description);
  const extra = model.outcome === 'selected' ? `\nmodel_tier:${model.tier}` : '';
  return createHash('sha256')
    .update(body + extra)
    .digest('hex');
}

/**
 * Budget for the one automatic retry: the minimum of the card budget and a cap strictly below
 * the failed run's budget. Null when that cap would not be positive.
 */
export function retryBudgetUsd(cardBudget, failedBudget) {
  const failed = Number(failedBudget);
  const card = Number(cardBudget);
  if (!Number.isFinite(failed) || failed <= 0.01) return null;
  const below = Math.round((failed - 0.01) * 100) / 100;
  if (below <= 0) return null;
  const cap = Number.isFinite(card) && card > 0 ? Math.min(card, below) : below;
  return cap < failed ? cap : null;
}

/**
 * Why runners_create would refuse this card, as short tokens.
 * Empty when the description is not a string (the caller has not read it) and STATE
 * does not itself name an over-long budget or an explicit split.
 * A github URL in prose is not a gap and is not a pull-request link.
 * @returns {string[]}
 */
export function dispatchGaps(
  description,
  { maxTimeoutSeconds = DISPATCH_TIMEOUT_MAX, state = null, labels = [] } = {},
) {
  const gaps = [];
  const max = Number.isFinite(Number(maxTimeoutSeconds))
    ? Number(maxTimeoutSeconds)
    : DISPATCH_TIMEOUT_MAX;
  const saw = typeof description === 'string';
  let timeout = null;
  if (saw) {
    const sections = sectionMap(description);
    const brief = sections.BRIEF == null ? '' : sections.BRIEF.trim();
    if (!brief || brief.length < MIN_BRIEF || titleFromBrief(brief).length < 3) gaps.push('BRIEF');
    const scope = parseScope(sections.SCOPE || '');
    const budget = parseBudget(sections.BUDGET || '');
    const runner = (budget.runner || 'coding').toLowerCase();
    if (runner === 'subagent') {
      if (!scope.agent) gaps.push('SCOPE.agent');
    } else if (!scope.repo) gaps.push('SCOPE.repo');
    if (budget.budgetUsd == null || !Number.isFinite(budget.budgetUsd) || budget.budgetUsd <= 0)
      gaps.push('BUDGET.budget_usd');
    if (budget.timeoutSeconds != null && budget.timeoutSeconds !== '')
      timeout = budget.timeoutSeconds;
    const timeoutOk =
      Number.isInteger(timeout) && timeout >= DISPATCH_TIMEOUT_MIN && timeout <= max;
    if (timeout != null && timeout !== '' && !timeoutOk) gaps.push(`timeout_seconds<=${max}`);
    const verify = sections.VERIFY == null ? [] : parseVerify(sections.VERIFY);
    const buildCheck = buildCardMissingFields(description, verify, { labels });
    if (buildCheck.isBuildCard) {
      for (const m of buildCheck.missing) gaps.push(m);
    }
  }
  const needsSplit =
    state && typeof state === 'object' && !Array.isArray(state) && state.needs_split === true;
  if (needsSplit) gaps.push('needs split');
  const hours = Number(state?.hours);
  const timeoutOk = Number.isInteger(timeout) && timeout >= DISPATCH_TIMEOUT_MIN && timeout <= max;
  if (!needsSplit && !timeoutOk && Number.isFinite(hours) && hours > 0 && hours * 3600 > max)
    gaps.push(`split for ${hours}h`);
  return gaps;
}

/** One sweep detail line. Missing pieces keep the `undispatchable: missing …` shape. */
export function undispatchableDetail(gaps) {
  const list = Array.isArray(gaps) ? gaps.filter(Boolean) : [];
  const missing = list.filter(
    (gap) => gap !== 'needs split' && !String(gap).startsWith('split for '),
  );
  const parts = [];
  if (missing.length) parts.push(`missing ${missing.join(', ')}`);
  for (const gap of list) {
    if (gap === 'needs split' || String(gap).startsWith('split for ')) parts.push(gap);
  }
  return `undispatchable: ${parts.join('; ') || 'missing BRIEF'}`;
}

function extractCardIdCandidate(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const ref = refFromCardString(trimmed);
  return ref ? ref.cardId : '';
}

/**
 * Extract fork-retry identity hints from a card's `## STATE` block and parsed `## SCOPE`.
 * Returns null unless `state.fork_reason` is `'fix'`.
 */
export function parseForkRetryMetadata(description, scope = null) {
  const state = cardStateObject(description);
  const forkReason =
    typeof state?.fork_reason === 'string' ? state.fork_reason.trim().toLowerCase() : '';
  if (forkReason !== 'fix') return null;
  const branch = typeof scope?.branch === 'string' ? scope.branch.trim() : '';
  const branchMatch = /^card\/(\d{1,32})(?:-|$)/.exec(branch);
  const stateParent = typeof state?.parent === 'string' ? state.parent.trim() : '';
  const stateParentCardId =
    typeof state?.parent_card_id === 'string' ? state.parent_card_id.trim() : '';
  const parentCardId =
    extractCardIdCandidate(scope?.parentCardId) ||
    extractCardIdCandidate(stateParentCardId) ||
    extractCardIdCandidate(stateParent) ||
    (branchMatch ? branchMatch[1] : '') ||
    null;
  const parentCardCode =
    stateParent && stateParent.toUpperCase() !== 'EPIC' && !extractCardIdCandidate(stateParent)
      ? stateParent
      : null;
  const parentRunId =
    typeof scope?.parentRunId === 'string' && scope.parentRunId.trim()
      ? scope.parentRunId.trim()
      : null;
  return {
    isForkFix: true,
    forkReason: 'fix',
    cardCode: typeof state?.card === 'string' && state.card.trim() ? state.card.trim() : null,
    parentCardId,
    parentCardCode,
    parentRunId,
    branch,
  };
}

/**
 * Read BRIEF / SCOPE / VERIFY / BUDGET from a card description. Throws 400 naming the missing
 * piece. `runner` is `coding` (default) or `subagent`.
 */
export function parseCardBrief(
  description,
  {
    cardId = '',
    maxBudgetUsd = DEFAULT_MAX_BUDGET_USD,
    maxTimeoutSeconds = DISPATCH_TIMEOUT_MAX,
    briefIsData = false,
    labels = [],
  } = {},
) {
  const where = cardId ? `card ${cardId}` : 'card';
  if (typeof description !== 'string' || !description.trim())
    throw new HttpError(400, `${where} could not be read`);
  // F3 is off until the dispatcher passes briefIsData. Off, the first heading
  // wins and a fence does not hide a heading, which is today's parse.
  const data = briefIsData === true;
  const sections = data ? sectionMapData(description, { cardId }) : sectionMap(description);
  if (sections.BRIEF == null || !sections.BRIEF.trim())
    throw new HttpError(400, `${where} is missing BRIEF`);
  const brief = sections.BRIEF.trim();
  if (brief.length < MIN_BRIEF) throw new HttpError(400, `${where} BRIEF is too short`);
  const title = titleFromBrief(brief);
  if (title.length < 3)
    throw new HttpError(400, `${where} BRIEF title is required (3-${TITLE_MAX} chars)`);
  const scope = parseScope(sections.SCOPE || '');
  const owns = [...scope.owns];
  const headingOwns = data ? ownsFromSection(sections.OWNS || '') : ownsFromHeading(description);
  for (const glob of headingOwns) {
    if (!owns.includes(glob)) owns.push(glob);
  }
  if (scope.branch && !REF_RE.test(scope.branch))
    throw new HttpError(400, `${where} SCOPE.branch must match ^[A-Za-z0-9._/-]{1,100}$`);
  const pull = parseScopePull(scope.pull);
  if (String(scope.pull || '').trim() && !pull) {
    throw new HttpError(
      400,
      `${where} SCOPE.pr must be a pull request number, owner/repo#N, or a https://github.com/<owner>/<repo>/pull/<n> URL`,
    );
  }
  if (pull?.repo && scope.repo && pull.repo !== scope.repo)
    throw new HttpError(400, `${where} SCOPE.pr is in ${pull.repo}, not ${scope.repo}`);
  const budget = parseBudget(sections.BUDGET || '');
  const runner = (budget.runner || 'coding').toLowerCase();
  if (runner !== 'coding' && runner !== 'subagent')
    throw new HttpError(400, `${where} runner must be coding or subagent`);
  if (runner === 'coding' && !scope.repo)
    throw new HttpError(400, `${where} is missing SCOPE.repo`);
  if (runner === 'subagent' && !scope.agent)
    throw new HttpError(400, `${where} is missing SCOPE.agent`);
  if (scope.agent && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(scope.agent))
    throw new HttpError(400, `${where} SCOPE.agent is not a persona id`);
  const needsBudget = runner === 'subagent' || runner === 'coding';
  if (needsBudget && (budget.budgetUsd == null || !Number.isFinite(budget.budgetUsd))) {
    throw new HttpError(400, `${where} is missing BUDGET.budget_usd`);
  }
  if (
    budget.budgetUsd != null &&
    (!Number.isFinite(budget.budgetUsd) || budget.budgetUsd <= 0 || budget.budgetUsd > maxBudgetUsd)
  ) {
    throw new HttpError(400, `${where} budget_usd must be a positive number <= ${maxBudgetUsd}`);
  }
  if (
    budget.timeoutSeconds != null &&
    budget.timeoutSeconds !== '' &&
    (!Number.isInteger(budget.timeoutSeconds) ||
      budget.timeoutSeconds < 60 ||
      budget.timeoutSeconds > maxTimeoutSeconds)
  ) {
    throw new HttpError(
      400,
      `${where} timeout_seconds must be an integer between 60 and ${maxTimeoutSeconds}`,
    );
  }
  if (budget.tier && !RUNNER_TIERS.includes(budget.tier))
    throw new HttpError(400, `${where} tier must be one of ${RUNNER_TIERS.join(', ')}`);
  if (budget.resume === null && /^\s*resume\s*:/im.test(sections.BUDGET || '')) {
    throw new HttpError(400, `${where} resume must be true or false`);
  }
  const askedTier = budgetModelTier(budget.modelTier);
  if (askedTier?.error === 'invalid')
    throw new HttpError(
      400,
      `${where} model_tier ${JSON.stringify(budget.modelTier)} is not a tier; known tiers: ${MODEL_TIER_IDS.join(', ')}`,
    );
  if (askedTier?.error === 'unknown')
    throw new HttpError(
      400,
      `${where} unknown model_tier ${JSON.stringify(askedTier.slug)}; known tiers: ${MODEL_TIER_IDS.join(', ')}`,
    );
  const model = parseCardModelTier(description);
  if (model.outcome === 'unknown' || model.outcome === 'invalid')
    throw new HttpError(400, `${where} ${model.message}`);
  let modelTier = model.outcome === 'selected' ? model.tier : null;
  if (askedTier?.id) {
    if (modelTier && modelTier !== askedTier.id)
      throw new HttpError(
        400,
        `${where} BUDGET model_tier ${askedTier.id} does not match STATE model_tier ${modelTier}`,
      );
    modelTier = askedTier.id;
  }
  if (modelTier === 'max' && !(Number(budget.budgetUsd) >= PREMIUM_MODEL_BUDGET_USD)) {
    throw new HttpError(
      400,
      `${where} model_tier max needs budget_usd >= ${PREMIUM_MODEL_BUDGET_USD}`,
    );
  }
  const chosen = modelTier ? MODEL_TIERS[modelTier] : null;
  const verify = sections.VERIFY == null ? [] : parseVerify(sections.VERIFY);
  const build = assertBuildCardComplete(description, verify, where, { labels });
  const timeoutSeconds = defaultCodingTimeout(runner, budget.timeoutSeconds, maxTimeoutSeconds);
  const laneTarget = scope.target ? validateLaneTarget(scope.target) : undefined;
  const laneTrack = scope.track ? validateLaneTrack(scope.track) : undefined;
  const laneBuildId = scope.buildId ? validateLaneId(scope.buildId, 'buildId') : undefined;
  const laneParentRunId = scope.parentRunId
    ? validateLaneId(scope.parentRunId, 'parentRunId')
    : undefined;
  const forkRetry = parseForkRetryMetadata(description, scope);
  const spec = {
    brief,
    title,
    repo: scope.repo,
    base: scope.base || 'main',
    branch: scope.branch,
    pull,
    promote: scope.promote,
    ...(scope.dispatchDespiteShipped ? { dispatchDespiteShipped: true } : {}),
    pullRequest: scope.pullRequest,
    agent: scope.agent,
    owns,
    description,
    verify,
    budgetUsd: budget.budgetUsd == null ? null : Math.round(budget.budgetUsd * 100) / 100,
    timeoutSeconds,
    tier: budget.tier || null,
    runner,
    resume: budget.resume !== false,
    ...(forkRetry ? { forkRetry } : {}),
    ...(laneTarget ? { target: laneTarget } : {}),
    ...(laneTrack ? { track: laneTrack } : {}),
    ...(laneBuildId ? { buildId: laneBuildId } : {}),
    ...(laneParentRunId ? { parentRunId: laneParentRunId } : {}),
    ...(scope.ticket ? { ticket: scope.ticket } : {}),
    ...(build ? { build } : {}),
    ...(chosen
      ? {
          modelTier: chosen.id,
          sessionModel: chosen.sessionModel,
          harnessModel: chosen.harnessModel,
        }
      : {}),
  };
  // Refuse, before any Job exists, a coding card the runner cannot satisfy.
  if (runner === 'coding') assertCodingCardRunnable(spec, where);
  return spec;
}

/** True when every glob is under `site/` (`site/**`, `site/pages/home.mdx`). Empty is not. */
export function ownsAreSiteOnly(owns) {
  if (!Array.isArray(owns) || !owns.length) return false;
  return owns.every((glob) => {
    const g = String(glob || '');
    return /^site\/.+$/.test(g) && !g.split('/').includes('..');
  });
}

/** The card names a path under `site/` or the preview branch. A mention of the rule is not enough. */
export function cardTextNamesSiteEdit(text) {
  const s = String(text || '');
  if (/(^|[\s`'"(])site\/[A-Za-z0-9_.*[\]{}?-]+/.test(s)) return true;
  return /site-preview\/[a-z0-9-]+/.test(s);
}

/**
 * This card's job is the promotion pull request, not another dev edit.
 * "only when a person asks to promote" is the standing rule and is not a promotion.
 */
export function isPromotionRequest(text) {
  const s = String(text || '');
  if (/^\s*promote\s*:\s*(true|yes|1)\s*$/im.test(s)) return true;
  return (
    /\bpromote\b[^.\n]{0,80}\b(?:to|into|onto)\s+(?:main|production)\b/i.test(s) &&
    !/\bonly when\b/i.test(s)
  );
}

/** `publish.yml` has the fast dev job. Two-space job key, the shape `ensurePreviewFastPath` writes. */
export function publishPreviewJob(text) {
  return /^ {2}publish-preview:\s*$/m.test(String(text || ''));
}

/**
 * Whether a tenant card dispatch should read publish.yml before choosing the branch.
 * A docs card does not. An explicit `pullRequest: false`, a `site/**` owns list, or a
 * brief that names `site/` does.
 */
export function deliveryNeedsWorkflow(spec, { slug, contentRepo }) {
  if (spec?.pullRequest === false) return true;
  if (!contentRepo || spec?.repo !== contentRepo) return false;
  if (spec.promote === true || spec.pullRequest === true) return false;
  if (spec.owns?.length && !ownsAreSiteOnly(spec.owns)) return false;
  if (ownsAreSiteOnly(spec.owns)) return true;
  if (spec.branch === previewBranch(slug)) return true;
  return cardTextNamesSiteEdit(spec.description || spec.brief || '');
}

/**
 * Ordinary dev website edits on a content repo that has `publish-preview` push
 * `site-preview/<slug>` and open no pull request. A promotion (`promote: true`,
 * `pullRequest: true`, or "promote … to main") stays a pull request. Wiki and
 * docs owns stay a pull request. An explicit `pullRequest: false` that cannot
 * be a preview push is 400, not a silent pull request.
 * @returns {{ pullRequest: boolean, branch: string|null }}
 */
export function resolveCardDelivery(spec, { slug, contentRepo, publishPreview }) {
  const previewRef = previewBranch(slug);
  const siteOwns = ownsAreSiteOnly(spec.owns);
  const outside = Array.isArray(spec.owns) && spec.owns.length > 0 && !siteOwns;
  const namesSite = cardTextNamesSiteEdit(spec.description || spec.brief || '');
  const promotion = spec.promote === true || isPromotionRequest(spec.description || '');
  const explicitFalse = spec.pullRequest === false;
  const explicitTrue = spec.pullRequest === true;
  const explicitBranch = typeof spec.branch === 'string' ? spec.branch : '';
  const onContent = Boolean(contentRepo) && spec.repo === contentRepo;
  const website =
    siteOwns || (!outside && (namesSite || explicitBranch === previewRef || explicitFalse));
  const canPreview =
    onContent && publishPreview === true && !outside && website && !promotion && !explicitTrue;
  if (explicitFalse && !canPreview) {
    const why = promotion
      ? 'a promotion stays a pull request'
      : !onContent
        ? `only ${contentRepo || 'the content repository'} can take a preview push`
        : !publishPreview
          ? 'publish.yml has no publish-preview job'
          : outside
            ? 'owns leave site/'
            : 'the card does not name a site/ edit';
    throw new HttpError(400, `pullRequest false is only a push to ${previewRef} (${why})`);
  }
  if (promotion || explicitTrue) {
    if (explicitBranch === previewRef) return { pullRequest: true, branch: previewRef };
    return { pullRequest: true, branch: explicitBranch || null };
  }
  if (canPreview) return { pullRequest: false, branch: previewRef };
  if (explicitBranch === previewRef) return { pullRequest: true, branch: null };
  return { pullRequest: true, branch: explicitBranch || null };
}

/** The object `validateRunnerInput` already accepts, built from the card. Reason names the card.
 * `previous` appends the failed run's state. The brief still comes from the card, not from that row. */
/** Visible model handoff for the harness. Plan and coding keep the harness default (`coder`). */
export function modelNote(brief, spec) {
  if (!spec?.modelTier) return brief;
  const lines = [`model_tier: ${spec.modelTier}`];
  if (spec.sessionModel) lines.push(`model: ${spec.sessionModel}`);
  lines.push(`harness_model: ${spec.harnessModel || 'coder'}`);
  return `${String(brief || '').trim()}\n\n## MODEL\n${lines.join('\n')}\n`;
}

export function runnerBodyFromCard(spec, ref, { previous = null } = {}) {
  const reason = `dispatched from card ${ref.cardId}`;
  // The coder reads this string (claim.task.brief). It is also the pull-request
  // body until validateRunnerInput appends the card line. Measure UTF-8 bytes.
  // A longer brief is refused; nothing in this path slices it.
  const brief = previous ? cardTaskText(spec, { previous }) : modelNote(spec.brief, spec);
  const bytes = Buffer.byteLength(brief, 'utf8');
  if (bytes > RUNNER_BRIEF_MAX_BYTES) {
    throw new HttpError(
      400,
      `BRIEF is ${bytes} bytes; the runner body holds ${RUNNER_BRIEF_MAX_BYTES}`,
    );
  }
  return {
    repo: spec.repo,
    title: spec.title,
    body: brief,
    reason,
    base: spec.base || 'main',
    card: ref.card,
    cardId: ref.cardId,
    budget_usd: spec.budgetUsd,
    ...(spec.timeoutSeconds != null ? { timeout_seconds: spec.timeoutSeconds } : {}),
    ...(spec.tier ? { tier: spec.tier } : {}),
    ...(spec.target ? { target: spec.target } : {}),
    ...(spec.track ? { track: spec.track } : {}),
    ...(spec.buildId ? { buildId: spec.buildId } : {}),
    ...(spec.parentRunId ? { parentRunId: spec.parentRunId } : {}),
    ...(spec.ticket ? { ticket: spec.ticket } : {}),
    owns: spec.owns,
    task: {
      kind: 'llm',
      brief,
      ...(spec.verify.length ? { verify: spec.verify } : {}),
      ...(spec.modelTier ? { modelTier: spec.modelTier } : {}),
      ...(spec.resume === false ? { resume: false } : {}),
    },
  };
}

function scopeBlock(spec) {
  const lines = [];
  if (spec.repo) lines.push(`repo: ${spec.repo}`);
  if (spec.base) lines.push(`base: ${spec.base}`);
  if (spec.branch) lines.push(`branch: ${spec.branch}`);
  if (spec.pull?.number)
    lines.push(
      `pr: ${spec.pull.repo ? `${spec.pull.repo}#${spec.pull.number}` : spec.pull.number}`,
    );
  if (spec.owns.length) lines.push('owns:', ...spec.owns.map((g) => `- ${g}`));
  if (spec.agent) lines.push(`agent: ${spec.agent}`);
  if (spec.ticket) lines.push(`ticket: ${spec.ticket}`);
  return lines.join('\n');
}

function budgetBlock(spec) {
  const lines = [`budget_usd: ${spec.budgetUsd}`, `runner: ${spec.runner || 'coding'}`];
  if (spec.timeoutSeconds != null) lines.push(`timeout_seconds: ${spec.timeoutSeconds}`);
  if (spec.tier) lines.push(`tier: ${spec.tier}`);
  if (spec.resume === false) lines.push('resume: false');
  if (spec.modelTier) {
    lines.push(`model_tier: ${spec.modelTier}`);
    if (spec.sessionModel) lines.push(`model: ${spec.sessionModel}`);
  }
  return lines.join('\n');
}

/** Recorded state of a failed run, appended so the child sees the error. Never the failed brief. */
export function previousRunBlock(previous) {
  const pr =
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    previous?.pr && previous.pr.url
      ? `${previous.pr.url}${previous.pr.number ? ` (#${previous.pr.number})` : ''}`
      : 'none';
  return [
    '## Previous run',
    `runner: ${previous?.id || ''}`,
    `status: ${previous?.status || ''}`,
    `error_class: ${previous?.errorClass || previous?.error || ''}`,
    `spend_usd: ${previous?.spendUsd ?? 'unknown'}`,
    `attempt: ${previous?.attempt ?? ''}`,
    `pr: ${pr}`,
  ].join('\n');
}

/** Card sections as the child task. `previous` adds the failed run's state (section 4.3). */
export function cardTaskText(spec, { previous = null } = {}) {
  const parts = [
    '## BRIEF',
    spec.brief.trim(),
    '## SCOPE',
    scopeBlock(spec),
    '## VERIFY',
    spec.verify.length ? spec.verify.map((v) => `- ${v}`).join('\n') : '(none)',
    '## BUDGET',
    budgetBlock(spec),
  ];
  if (previous && typeof previous === 'object') parts.push(previousRunBlock(previous));
  return parts.join('\n\n');
}

/**
 * Child task text. `previous` is the failed run's recorded state (section 4.3). Recovery passes
 * it; a first dispatch does not.
 */
export function subagentTaskFromCard(spec, { previous = null } = {}) {
  return cardTaskText({ ...spec, runner: 'subagent' }, { previous });
}

function formatSpend(value) {
  if (value == null || value === '') return 'unknown';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'unknown';
  return String(Math.round(n * 10000) / 10000);
}

/** `## REPORT <persona>` for a gateway sub-agent. `runner:` is `subagent:<id>`. */
export function renderSubagentReport(run, state, extra = {}, { now = Date.now } = {}) {
  const lines = [
    `## REPORT ${run.agent}`,
    `runner: subagent:${run.id}`,
    `card: ${run.cardId}`,
    `state: **${state}**`,
    `title: ${run.title || ''}`,
  ];
  if (run.budgetUsd != null) lines.push(`budget_usd: ${run.budgetUsd}`);
  if (run.modelTier) lines.push(`model_tier: ${run.modelTier}`);
  if (run.modelTier && run.model) lines.push(`model: ${run.model}`);
  const pr = extra.pr || null;
  if (state === 'succeeded' && pr?.url) {
    lines.push(
      `pr: ${pr.url} (#${pr.number}${pr.sha ? `, \`${String(pr.sha).slice(0, 7)}\`` : ''})`,
    );
    lines.push(`pr.url: ${pr.url}`);
    lines.push(`pr.number: ${pr.number}`);
    if (pr.sha) lines.push(`pr.sha: ${pr.sha}`);
  }
  if (state === 'failed' || state === 'timed-out') {
    if (extra.error) lines.push(`error: ${String(extra.error).slice(0, 400)}`);
  }
  if (state === 'succeeded' || state === 'failed' || state === 'timed-out')
    lines.push(`spend_usd: ${formatSpend(extra.spendUsd)}`);
  lines.push(`at: ${new Date(now()).toISOString()}`);
  const reply = quotedReply(extra.reply);
  if (reply) lines.push('reply:', reply);
  return lines.join('\n');
}

// Quoted so a line of the child's reply never starts a `## REPORT` or `state:` line the sweep reads.
const REPORT_REPLY_CHARS = 1500;
function quotedReply(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  const cut = text.length > REPORT_REPLY_CHARS ? `${text.slice(0, REPORT_REPLY_CHARS)} …` : text;
  return cut
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

const TERMINAL_SUBAGENT = new Set(['succeeded', 'failed', 'timed-out']);

async function revokeSubagentScope(revokeScope, state, runId) {
  if (!TERMINAL_SUBAGENT.has(state) || typeof revokeScope !== 'function' || !runId) return;
  try {
    await revokeScope(runId);
  } catch {
    // A missed revoke leaves the row until it is unused. The next report still rechecks it.
  }
}

/**
 * Post one sub-agent report through the same Planka client the coding-agent reporter uses.
 * Never throws for a gateway or Planka error.
 */
export async function postSubagentReport(
  run,
  state,
  extra,
  {
    client,
    persona = REPORT_PERSONA,
    audit,
    now = Date.now,
    loadScope = null,
    revokeScope = null,
  } = {},
) {
  const text = renderSubagentReport(run, state, extra, { now });
  if (!client || typeof client.call !== 'function')
    return { posted: false, reason: 'reporting disabled', state, text };
  try {
    // Inside the try: a failed scope lookup is an audited refusal, not a thrown dispatch error.
    const stored = typeof loadScope === 'function' ? await loadScope(run.id) : null;
    const authorization = scopeAuthorization(stored) || scopeAuthorization(run.reportScope);
    const posted = await postCardComment({
      client,
      slug: run.slug,
      cardId: run.cardId,
      text,
      persona,
      authorization,
      runId: run.id,
    });
    await audit?.append({
      slug: run.slug,
      event: 'runner.reported',
      actor: run.agent,
      subject: `subagent:${run.id}`,
      data: {
        state,
        cardId: run.cardId,
        spendUsd: extra.spendUsd ?? null,
        seated: posted.seated === true,
        ...(posted.cardAccess ? { cardAccess: posted.cardAccess, persona: posted.persona } : {}),
        pr: extra.pr
          ? { url: extra.pr.url, number: extra.pr.number, sha: extra.pr.sha || null }
          : null,
      },
    });
    await revokeSubagentScope(revokeScope, state, run.id);
    return { posted: true, state, text, seated: posted.seated === true };
  } catch (err) {
    const error = String(err?.message || err).slice(0, 300);
    await audit
      ?.append({
        slug: run.slug,
        event: 'runner.report-failed',
        actor: run.agent,
        subject: `subagent:${run.id}`,
        data: {
          state,
          cardId: run.cardId,
          error,
          ...(err?.cardAccess ? { cardAccess: err.cardAccess, persona: err.persona } : {}),
        },
      })
      .catch(() => {});
    await revokeSubagentScope(revokeScope, state, run.id);
    return { posted: false, reason: error, state, text };
  }
}

/** Terminal comment for a finished `run-subagent` directive. Ignores every other type. */
export async function reportSubagentDirective(directive, deps = {}) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!directive || directive.type !== 'run-subagent') return null;
  const params = directive.params || {};
  const result = directive.result && typeof directive.result === 'object' ? directive.result : {};
  let state = 'failed';
  if (directive.status === 'done' && result.status === 'succeeded') state = 'succeeded';
  else if (directive.status === 'timed-out' || result.status === 'timed-out') state = 'timed-out';
  const run = {
    id: params.runId,
    agent: params.agent,
    slug: directive.slug,
    cardId: params.cardId,
    title: params.title || '',
    budgetUsd: params.budgetUsd ?? null,
    requester: directive.requester || '',
    modelTier: result.modelTier || params.modelTier || null,
    model: result.modelTier ? result.model : params.model || null,
    ...(params.reportScope ? { reportScope: params.reportScope } : {}),
  };
  return postSubagentReport(
    run,
    state,
    {
      spendUsd: result.spendUsd ?? null,
      pr: result.pr || null,
      error: result.error || '',
      reply: result.reply || '',
    },
    deps,
  );
}
