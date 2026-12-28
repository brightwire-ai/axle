// Progress governor for compaction livelocks.
//
// A coder harness can trap a cooperative model in a read/compaction cycle: the
// context is compacted, the model re-reads what was evicted, and that triggers
// the next compaction. Every tool call and every compaction succeeds, so the
// error-based guards never fire. This module watches the model requests of one
// coder run from the proxy side and tracks external progress across compaction
// epochs.
//
// It is a pure state machine: no I/O, no global state, `node:crypto` only. The
// proxy that serves a run owns one instance, calls `observe` for each request,
// and acts on the result. Checkpointing, the HTTP answer and the abort belong
// to that proxy, not to this module.
//
// Only hashes and counters are kept. No prompt text, file content, file path,
// tool argument or tool result is stored, logged or returned.

import { createHash } from 'node:crypto';

export const GOVERNOR_DEFAULTS = Object.freeze({
  patienceK: 4,
  summarizationFactor: 3,
  minResultChars: 64,
  minUnseenLineRatio: 0.1,
  sizeDropRatio: 0.5,
  minDropBaseBytes: 16384,
  maxSeenLines: 200000,
  maxBodyBytes: 8 * 1024 * 1024,
});

/** HTTP status for an enforce stop. 400 is not retried by the coder harnesses. */
export const GOVERNOR_STOP_STATUS = 400;
export const GOVERNOR_STOP_CODE = 'compaction_livelock';

export const GOVERNOR_K_MIN = 2;
export const GOVERNOR_K_MAX = 10;

const MODES = new Set(['off', 'shadow', 'enforce']);
const MODEL_CALL = /\/(?:v1\/)?(?:chat\/completions|completions|messages|responses)(?:\?|$)/;
const ANTHROPIC_CALL = /\/(?:v1\/)?messages(?:\?|$)/;
const MIN_SUMMARY_RATIO = 0.25;
const MAX_TRACKED_THREADS = 64;
const WRITE_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'applypatch',
  'strreplace',
  'str_replace',
]);

/** `off`, `shadow` or `enforce`. Unset or unrecognized means `shadow`. */
export function resolveGovernorMode(env = process.env) {
  const raw = String(env?.RUNNER_PROGRESS_GOVERNOR ?? '')
    .trim()
    .toLowerCase();
  return MODES.has(raw) ? raw : 'shadow';
}

function isValidGovernorK(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= GOVERNOR_K_MIN &&
    value <= GOVERNOR_K_MAX
  );
}

/** Patience K: an integer from 2 to 10, default 4. Anything else is 4, logged once. */
export function resolveGovernorK(env = process.env, log = () => {}) {
  const fallback = GOVERNOR_DEFAULTS.patienceK;
  const raw = String(env?.RUNNER_PROGRESS_GOVERNOR_K ?? '').trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (isValidGovernorK(value)) return value;
  try {
    log(
      `progress governor: RUNNER_PROGRESS_GOVERNOR_K is not an integer from ${GOVERNOR_K_MIN} to ${GOVERNOR_K_MAX}, using ${fallback}`,
    );
  } catch {
    // A failing logger must not change the result.
  }
  return fallback;
}

/** A generation request. A missing path is treated as one; listing models or counting tokens is not. */
export function isGovernedPath(pathname) {
  if (pathname == null || pathname === '') return true;
  return MODEL_CALL.test(String(pathname));
}

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The stop reason as one line. Counts only. Starts with `compaction livelock:`. */
export function governorMessage(snapshot) {
  const tail = `(requests ${count(snapshot?.requests)}, compactions ${count(snapshot?.compactions)}, progress events ${count(snapshot?.progressEvents)})`;
  if (snapshot?.trigger === 'summarizations') {
    return `compaction livelock: ${count(snapshot?.consecutiveSummarizations)} consecutive summarization requests without an agent turn ${tail}`;
  }
  return `compaction livelock: ${count(snapshot?.epochsWithoutProgress)} compaction epochs without progress ${tail}`;
}

/**
 * The JSON error body for an enforce stop, to send with GOVERNOR_STOP_STATUS.
 * The `error` object is the same for every route. For an Anthropic messages
 * path the envelope also carries the top-level `type: "error"` of that dialect.
 */
export function governorRefusal(snapshot, { pathname } = {}) {
  const error = {
    type: 'invalid_request_error',
    code: GOVERNOR_STOP_CODE,
    message: governorMessage(snapshot),
  };
  if (pathname != null && ANTHROPIC_CALL.test(String(pathname))) return { type: 'error', error };
  return { error };
}

function hash64(text) {
  return createHash('sha256').update(text).digest().readBigUInt64BE(0);
}

/** The write tool a name folds to, or `''`. Mirrors the coding-turn proxy's write classification. */
function writeToolName(name) {
  const folded = String(name || '')
    .trim()
    .replace(/^client__/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
  if (WRITE_TOOLS.has(folded)) return folded;
  const head = folded.replace(/_[0-9a-f]{8}$/, '');
  return WRITE_TOOLS.has(head) ? head : '';
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => {
        const v = value[key];
        return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
      })
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Arguments arrive as an object or as a JSON string. Both canonicalize to the same text. */
function canonicalArguments(args) {
  if (typeof args === 'string') {
    try {
      return canonicalJson(JSON.parse(args));
    } catch {
      return args.trim();
    }
  }
  return canonicalJson(args ?? null);
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        return typeof part?.text === 'string' ? part.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return JSON.stringify(content) ?? '';
}

function idOf(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function contentIdentity(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return `s:${part}`;
        if (!part || typeof part !== 'object') return '';
        if (part.type === 'tool_use') {
          return `tu:${idOf(part.id)}:${String(part.name ?? '')}:${canonicalArguments(part.input)}`;
        }
        if (part.type === 'tool_result') {
          return `tr:${idOf(part.tool_use_id)}:${contentIdentity(part.content)}`;
        }
        if (typeof part.text === 'string') return `t:${part.text}`;
        return String(part.type ?? '');
      })
      .join('\n');
  }
  return resultText(content);
}

/** Stable identity string for a message/input item, ignoring volatile metadata. */
function itemIdentity(item) {
  if (item.role !== undefined) {
    const parts = [`r:${String(item.role)}`];
    const callId = idOf(item.tool_call_id);
    if (callId) parts.push(`cid:${callId}`);
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (!call || typeof call !== 'object') continue;
        parts.push(
          `tc:${idOf(call.id)}:${String(call.function?.name ?? call.custom?.name ?? call.name ?? '')}:${canonicalArguments(call.function?.arguments ?? call.custom?.input ?? call.arguments)}`,
        );
      }
    }
    const content = contentIdentity(item.content);
    if (content) parts.push(`c:${content}`);
    return parts.join('\u0000');
  }
  const type = String(item.type ?? '');
  const callId = idOf(item.call_id ?? item.id);
  const name = String(item.name ?? '');
  const body =
    item.output !== undefined
      ? contentIdentity(item.output)
      : item.content !== undefined
        ? contentIdentity(item.content)
        : item.arguments !== undefined || item.input !== undefined
          ? canonicalArguments(item.arguments ?? item.input)
          : '';
  return `t:${type}\u0000${callId}\u0000${name}\u0000${body}`;
}

function extractThreadKey(body, meta) {
  const convId = idOf(meta?.conversationId);
  if (convId) return { key: hash64(`conv\u0000${convId}`), explicit: true };
  let items = [];
  if (Array.isArray(body.messages)) items = body.messages;
  else if (Array.isArray(body.input)) items = body.input;
  else if (typeof body.input === 'string') items = [{ role: 'user', content: body.input }];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.role !== 'system' && item.role !== 'developer') {
      return { key: hash64(`first\u0000${itemIdentity(item)}`), explicit: false };
    }
  }
  const sys = `${resultText(body.system)}\u0000${resultText(body.instructions)}`;
  return { key: hash64(`empty\u0000${sys}`), explicit: false };
}

function extractToolSetHash(parsed) {
  if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) return null;
  const names = new Set();
  for (const tool of parsed.tools) {
    if (!tool || typeof tool !== 'object') continue;
    const name = String(tool.function?.name ?? tool.custom?.name ?? tool.name ?? tool.type ?? '')
      .trim()
      .toLowerCase();
    if (name) names.add(name);
  }
  if (names.size === 0) return null;
  return hash64([...names].sort().join('\u0000'));
}

function extractItemTraffic(item, calls, results) {
  // OpenAI chat.
  if (Array.isArray(item.tool_calls)) {
    for (const call of item.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      calls.push({
        name: call.function?.name ?? call.custom?.name ?? call.name,
        args: call.function?.arguments ?? call.custom?.input ?? call.arguments,
      });
    }
  }
  if (item.role === 'assistant' && item.function_call && typeof item.function_call === 'object') {
    calls.push({ name: item.function_call.name, args: item.function_call.arguments });
  }
  if (item.role === 'tool' || item.role === 'function') {
    results.push({ id: idOf(item.tool_call_id), text: resultText(item.content) });
    return;
  }
  // OpenAI responses.
  if (typeof item.type === 'string' && item.role === undefined) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      calls.push({ name: item.name, args: item.arguments ?? item.input });
      return;
    }
    if (item.type.endsWith('_call_output')) {
      results.push({ id: idOf(item.call_id), text: resultText(item.output) });
      return;
    }
  }
  // Anthropic messages.
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'tool_use') calls.push({ name: part.name, args: part.input });
      else if (part.type === 'tool_result') {
        results.push({ id: idOf(part.tool_use_id), text: resultText(part.content) });
      }
    }
  }
}

/**
 * Tool calls and tool results of a request, in any of the three shapes:
 * OpenAI chat (`tool_calls`, `role: "tool"`), Anthropic messages (`tool_use`,
 * `tool_result`) and OpenAI responses (`function_call`, `function_call_output`).
 * Also reports `hasCurrentTurnTraffic` from the last non-system/developer item
 * so full-transcript summarization requests are distinguished from agent turns.
 * Returns null for a body that is none of them.
 */
function extractToolTraffic(body) {
  let items = null;
  if (Array.isArray(body.messages)) items = body.messages;
  else if (Array.isArray(body.input)) items = body.input;
  else if (typeof body.input === 'string') items = [];
  if (!items) return null;
  const calls = [];
  const results = [];
  let hasCurrentTurnTraffic = false;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const callsBefore = calls.length;
    const resultsBefore = results.length;
    extractItemTraffic(item, calls, results);
    const itemHasTraffic = calls.length > callsBefore || results.length > resultsBefore;
    if (item.role !== 'system' && item.role !== 'developer') {
      hasCurrentTurnTraffic = itemHasTraffic;
    }
  }
  return { calls, results, hasCurrentTurnTraffic };
}

function resolveLimits(limits) {
  const out = { ...GOVERNOR_DEFAULTS };
  for (const key of Object.keys(GOVERNOR_DEFAULTS)) {
    if (key === 'patienceK') continue;
    const value = Number(limits?.[key]);
    if (limits?.[key] != null && Number.isFinite(value) && value > 0) out[key] = value;
  }
  if (isValidGovernorK(limits?.patienceK)) out.patienceK = limits.patienceK;
  out.summarizationFactor = Math.max(1, Math.floor(out.summarizationFactor));
  return out;
}

/**
 * One governor per coder run.
 *
 * `observe(body, { pathname, bodyBytes, conversationId })` takes the request
 * body (parsed object, JSON string or bytes) and returns `{ action, snapshot }`.
 * `action` is `refuse` only in `enforce` mode, on the request that trips the
 * governor and on every model call after it. The caller then checkpoints once,
 * answers GOVERNOR_STOP_STATUS with `governorRefusal(snapshot)` and stops the
 * coder. `observe` never throws and never refuses a request it could not read.
 *
 * Progress is (a) a tool result under a new id, at least `minResultChars`
 * long, with at least `minUnseenLineRatio` of its trimmed non-empty lines
 * unseen in this run, or (b) a write-tool call with a new (tool, canonical
 * arguments) pair. A plain reply, a compaction and a repeated write are not.
 *
 * A compaction is either (1) a tool-less summarization request (no declared
 * tools, no current-turn tool calls or results on the last non-system/developer
 * item, after an earlier request that declared tools, and at least
 * `max(minDropBaseBytes / 2, 0.25 * priorAgentBytes)` bytes so small side
 * requests like titles, classifiers or command-prefix checks are ignored), or
 * (2) an agent request at most `sizeDropRatio` of the previous agent request,
 * when that one was at least `minDropBaseBytes`. Size-drop tracking is keyed
 * per conversation (explicit `meta.conversationId`, or a hash of the first
 * non-system/developer item). Cross-thread drops between distinct tool sets or
 * explicit conversation IDs are ignored; a cross-thread drop between matching
 * tool sets without explicit IDs is tentative and rolled back when the prior
 * conversation resumes uncompacted. One compaction counts once: a run of
 * summarization requests is one compaction, and so is a summarization paired
 * with a size-drop request in either order, even when progress lands on the
 * size-drop request or on another thread between the two halves. The compacted
 * state ends when the pair completes, when the compacted thread takes a later
 * agent turn after a size drop or makes progress on a later turn, or when an
 * agent request is larger than the one before it or than the size before the
 * drop. (Requiring growth past the size before the drop alone would miss a
 * livelock whose cycles return to the same size and never exceed it.)
 */
export function createProgressGovernor({ mode, limits, log } = {}) {
  const resolvedMode = MODES.has(mode) ? mode : 'shadow';
  const lim = resolveLimits(limits);
  const k = lim.patienceK;
  const summarizationCap = lim.summarizationFactor * k;
  const minSummaryBytes = Math.floor(lim.minDropBaseBytes * 0.5);

  const seenResultIds = new Set();
  const seenLineHashes = new Set();
  const seenWriteFingerprints = new Set();
  const seenRequestHashes = new Set();
  const notedOnce = new Set();
  const threads = new Map();

  let lastAgentRequestBytes = 0;
  let lastThreadKey = null;
  let preDropBytes = 0;
  let compactedEpoch = null;
  let compactedThreadKey = null;
  let tentativeDrop = null;
  let sawToolsRequest = false;
  let progressSinceEpoch = false;
  let lineCapReached = false;
  let epochsWithoutProgress = 0;
  let consecutiveSummarizations = 0;
  let requests = 0;
  let compactions = 0;
  let progressEvents = 0;
  let readResults = 0;
  let writeCalls = 0;
  let lastProgressRequest = 0;
  let trigger = null;

  function getThread(key) {
    if (!threads.has(key)) return undefined;
    const entry = threads.get(key);
    threads.delete(key);
    threads.set(key, entry);
    return entry;
  }

  function setThread(key, entry) {
    if (threads.has(key)) threads.delete(key);
    else if (threads.size >= MAX_TRACKED_THREADS) {
      threads.delete(threads.keys().next().value);
    }
    threads.set(key, entry);
  }

  function emit(line) {
    if (typeof log !== 'function') return;
    try {
      log(line);
    } catch {
      // A failing logger must not fail the request.
    }
  }

  function noteOnce(kind) {
    if (notedOnce.has(kind)) return;
    notedOnce.add(kind);
    emit(`progress governor: request not scored reason=${kind}`);
  }

  function snapshot() {
    return {
      mode: resolvedMode,
      k,
      tripped: trigger !== null,
      reason: trigger !== null ? GOVERNOR_STOP_CODE : null,
      trigger,
      epochsWithoutProgress,
      consecutiveSummarizations,
      requests,
      compactions,
      progressEvents,
      readResults,
      writeCalls,
      lastProgressRequest,
      tracked: {
        resultIds: seenResultIds.size,
        lineHashes: seenLineHashes.size,
        writeFingerprints: seenWriteFingerprints.size,
        requestHashes: seenRequestHashes.size,
      },
    };
  }

  function forward() {
    return { action: 'forward', snapshot: snapshot() };
  }

  function progress() {
    progressEvents += 1;
    epochsWithoutProgress = 0;
    consecutiveSummarizations = 0;
    progressSinceEpoch = true;
    lastProgressRequest = requests;
  }

  function scoreResult({ id, text }) {
    if (!id) return;
    const key = hash64(id);
    if (seenResultIds.has(key)) return;
    if (seenResultIds.size < lim.maxSeenLines) seenResultIds.add(key);
    readResults += 1;
    const trimmed = String(text ?? '').trim();
    if (trimmed.length < lim.minResultChars) return;
    if (lineCapReached) {
      progress();
      return;
    }
    let totalLines = 0;
    const fresh = new Set();
    for (const line of trimmed.split('\n')) {
      const cleaned = line.trim();
      if (!cleaned) continue;
      totalLines += 1;
      const hashed = hash64(cleaned);
      if (!seenLineHashes.has(hashed)) fresh.add(hashed);
    }
    for (const hashed of fresh) {
      if (seenLineHashes.size >= lim.maxSeenLines) {
        lineCapReached = true;
        break;
      }
      seenLineHashes.add(hashed);
    }
    if (lineCapReached) {
      // Novelty can no longer be judged, so fail open.
      noteOnce('seen_line_cap');
      progress();
      return;
    }
    if (totalLines > 0 && fresh.size / totalLines >= lim.minUnseenLineRatio) {
      progress();
    }
  }

  function scoreCall({ name, args }) {
    const tool = writeToolName(name);
    if (!tool) return;
    const fingerprint = hash64(`${tool}\u0000${canonicalArguments(args)}`);
    if (seenWriteFingerprints.has(fingerprint)) return;
    if (seenWriteFingerprints.size < lim.maxSeenLines) seenWriteFingerprints.add(fingerprint);
    writeCalls += 1;
    progress();
  }

  function compaction(source, threadKey = lastThreadKey, sourceBytes) {
    compactions += 1;
    if (!progressSinceEpoch) epochsWithoutProgress += 1;
    progressSinceEpoch = false;
    compactedEpoch = source;
    compactedThreadKey = threadKey;
    preDropBytes =
      sourceBytes ??
      (threadKey !== null ? threads.get(threadKey)?.lastBytes : undefined) ??
      lastAgentRequestBytes;
  }

  function rollbackTentativeDrop(threadKey) {
    if (!tentativeDrop || tentativeDrop.sourceThreadKey !== threadKey) return;
    const td = tentativeDrop;
    tentativeDrop = null;
    compactions = Math.max(0, compactions - 1);
    if (progressEvents === td.progressEventsAtDrop && td.countedIdleEpoch) {
      epochsWithoutProgress = Math.max(0, epochsWithoutProgress - 1);
    }
    if (compactions === td.compactionsBefore) {
      compactedEpoch = td.prevCompactedEpoch;
      compactedThreadKey = td.prevCompactedThreadKey;
      preDropBytes = td.prevPreDropBytes;
      if (progressEvents === td.progressEventsAtDrop) {
        progressSinceEpoch = td.prevProgressSinceEpoch;
      }
    }
  }

  /** Reads one request into the state. Returns false when the request was not scored. */
  function ingest(body, meta) {
    const declaredBytes = Number(meta?.bodyBytes);
    const hasDeclaredBytes = Number.isFinite(declaredBytes) && declaredBytes > 0;
    if (hasDeclaredBytes && declaredBytes > lim.maxBodyBytes) return noteOnce('oversized');

    let parsed = null;
    let raw;
    if (typeof body === 'string') raw = body;
    else if (body instanceof Uint8Array) {
      if (body.byteLength > lim.maxBodyBytes) return noteOnce('oversized');
      raw = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
    } else if (body && typeof body === 'object' && !Array.isArray(body)) parsed = body;
    else return noteOnce('malformed');

    if (parsed === null) {
      // A string has at least as many bytes as characters.
      if (raw.length > lim.maxBodyBytes) return noteOnce('oversized');
      try {
        parsed = JSON.parse(raw);
      } catch {
        return noteOnce('malformed');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return noteOnce('malformed');
      }
    } else {
      try {
        raw = JSON.stringify(parsed);
      } catch {
        return noteOnce('malformed');
      }
      if (typeof raw !== 'string') return noteOnce('malformed');
    }
    const bytes = hasDeclaredBytes ? declaredBytes : Buffer.byteLength(raw);
    if (bytes > lim.maxBodyBytes) return noteOnce('oversized');

    const traffic = extractToolTraffic(parsed);
    if (!traffic) return noteOnce('unknown_shape');

    // An identical retried request on the same conversation and route is counted once.
    const convId = idOf(meta?.conversationId);
    const route = meta?.pathname == null ? '' : String(meta.pathname).trim();
    const requestHash = hash64(
      `${convId.length}:${convId}\u0000${route.length}:${route}\u0000${raw}`,
    );
    if (seenRequestHashes.has(requestHash)) return false;
    if (seenRequestHashes.size >= lim.maxSeenLines) {
      seenRequestHashes.delete(seenRequestHashes.values().next().value);
    }
    seenRequestHashes.add(requestHash);
    requests += 1;

    const thread = extractThreadKey(parsed, meta);
    const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
    if (!hasTools && !traffic.hasCurrentTurnTraffic) {
      if (!sawToolsRequest) return false;
      const priorBytes = threads.get(thread.key)?.lastBytes ?? lastAgentRequestBytes;
      if (bytes < Math.max(minSummaryBytes, priorBytes * MIN_SUMMARY_RATIO)) return false;
      rollbackTentativeDrop(thread.key);
      // Historical tool traffic in a full-transcript summarization request
      // happened before this compaction, so score it in the closing epoch.
      for (const result of traffic.results) scoreResult(result);
      for (const call of traffic.calls) scoreCall(call);
      // Summarization request. A run of them is one compaction.
      consecutiveSummarizations += 1;
      if (consecutiveSummarizations === 1) {
        const canCoalesceDrop =
          compactedEpoch === 'drop' &&
          (!thread.explicit || compactedThreadKey === null || compactedThreadKey === thread.key);
        if (canCoalesceDrop) {
          compactedEpoch = null;
          compactedThreadKey = null;
          tentativeDrop = null;
        } else {
          compaction('summary', threads.has(thread.key) ? thread.key : lastThreadKey);
        }
      }
    } else {
      // Agent request.
      consecutiveSummarizations = 0;
      if (hasTools) sawToolsRequest = true;
      const toolSetHash = extractToolSetHash(parsed);
      rollbackTentativeDrop(thread.key);
      let closeCompactedOnProgress = false;
      const existing = getThread(thread.key);
      if (existing) {
        const prevBytes = existing.lastBytes;
        const dropped = prevBytes >= lim.minDropBaseBytes && bytes <= lim.sizeDropRatio * prevBytes;
        const matchesCompacted =
          compactedEpoch !== null &&
          (!thread.explicit || compactedThreadKey === null || compactedThreadKey === thread.key);
        if (dropped) {
          if (!matchesCompacted) {
            compaction('drop', thread.key, prevBytes);
          } else if (compactedEpoch === 'summary') {
            compactedEpoch = null;
            compactedThreadKey = null;
          }
        } else if (compactedEpoch !== null && compactedThreadKey === thread.key) {
          if (compactedEpoch === 'drop' || bytes > prevBytes || bytes > preDropBytes) {
            compactedEpoch = null;
            compactedThreadKey = null;
          } else {
            closeCompactedOnProgress = true;
          }
        }
        setThread(thread.key, {
          lastBytes: bytes,
          toolSetHash: toolSetHash ?? existing.toolSetHash,
        });
      } else {
        const prevThread = lastThreadKey !== null ? threads.get(lastThreadKey) : null;
        const compatibleTools =
          !prevThread?.toolSetHash || !toolSetHash || prevThread.toolSetHash === toolSetHash;
        const dropped =
          !thread.explicit &&
          compatibleTools &&
          prevThread != null &&
          prevThread.lastBytes >= lim.minDropBaseBytes &&
          bytes <= lim.sizeDropRatio * prevThread.lastBytes;
        if (dropped) {
          if (compactedEpoch === null) {
            const prevCompactions = compactions;
            const countedIdleEpoch = !progressSinceEpoch;
            const prevProgressSinceEpoch = progressSinceEpoch;
            const prevCompactedEpoch = compactedEpoch;
            const prevCompactedThreadKey = compactedThreadKey;
            const prevPreDropBytes = preDropBytes;
            const progressEventsAtDrop = progressEvents;
            compaction('drop', thread.key, prevThread.lastBytes);
            tentativeDrop = {
              sourceThreadKey: lastThreadKey,
              compactionsBefore: prevCompactions,
              countedIdleEpoch,
              prevProgressSinceEpoch,
              prevCompactedEpoch,
              prevCompactedThreadKey,
              prevPreDropBytes,
              progressEventsAtDrop,
            };
          } else {
            compactedThreadKey = thread.key;
          }
        } else if (compactedEpoch !== null && !thread.explicit && compatibleTools) {
          const baseBytes =
            (compactedThreadKey !== null
              ? threads.get(compactedThreadKey)?.lastBytes
              : undefined) ?? lastAgentRequestBytes;
          if (bytes > baseBytes || bytes > preDropBytes) {
            compactedEpoch = null;
            compactedThreadKey = null;
          } else {
            compactedThreadKey = thread.key;
          }
        }
        setThread(thread.key, { lastBytes: bytes, toolSetHash });
      }
      lastAgentRequestBytes = bytes;
      lastThreadKey = thread.key;
      // Score progress after the compaction this request reveals, so progress
      // on the first request after a size drop belongs to the new epoch.
      const progressBefore = progressEvents;
      for (const result of traffic.results) scoreResult(result);
      for (const call of traffic.calls) scoreCall(call);
      if (closeCompactedOnProgress && progressEvents > progressBefore) {
        compactedEpoch = null;
        compactedThreadKey = null;
      }
    }
    return true;
  }

  function checkTrip() {
    if (trigger !== null) return;
    if (epochsWithoutProgress >= k) trigger = 'epochs';
    else if (consecutiveSummarizations >= summarizationCap) trigger = 'summarizations';
    if (trigger === null) return;
    const verb = resolvedMode === 'enforce' ? 'stopping' : 'shadow would stop';
    emit(
      `progress governor: ${verb} ${GOVERNOR_STOP_CODE} epochs=${epochsWithoutProgress} summarizations=${consecutiveSummarizations} requests=${requests} compactions=${compactions} progress=${progressEvents} reads=${readResults} writes=${writeCalls} k=${k}`,
    );
  }

  function observe(body, meta) {
    if (resolvedMode === 'off') return forward();
    try {
      if (!isGovernedPath(meta?.pathname)) return forward();
      const refusing = () => resolvedMode === 'enforce' && trigger !== null;
      if (refusing()) return { action: 'refuse', snapshot: snapshot() };
      if (ingest(body, meta)) checkTrip();
      if (refusing()) return { action: 'refuse', snapshot: snapshot() };
    } catch {
      // The governor never turns a healthy request into an error.
      noteOnce('internal_error');
    }
    return forward();
  }

  return { observe, snapshot, tripped: () => trigger !== null };
}
