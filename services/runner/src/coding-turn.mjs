// Client for the hub gateway coding turn (card C01).
//
// Alias `coding` is a LiteLLM name (Fireworks, then gemini-3-flash). The runner
// does not send that name. It posts the chat messages to the Control API, which
// asks the hub gateway to run the subscription chain. The bootstrap token stays
// in this process. The coder child talks only to a loopback proxy and a
// non-secret marker.
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export const CODING_ALIASES = Object.freeze(['coding', 'litellm/coding']);
// Local model id. Not a LiteLLM alias and not a proxy model that bills an API key.
export const GATEWAY_CODING_MODEL = 'hub-gateway';
// Loopback marker. Not an API key, not the bootstrap token, not an OAuth token.
export const LOCAL_CODING_MARKER = 'local';

// Claude Code posts one JSON body per turn: tool schemas, the transcript, file
// contents, and up to 8 inline images of 300_000 characters. 256 KiB is below
// one of those images. That cap called req.destroy() while the upload was still
// in progress, and Claude Code reports the reset as
// "API Error: Connection dropped (ECONNRESET)". 8 MiB covers the image budget
// plus a coding transcript. A larger body is answered 413, and the socket is
// closed only after that response is written.
export const CODING_TURN_MAX_BODY_BYTES = 8 * 1024 * 1024;

// One extra attempt when the socket drops before any HTTP response. The coder
// never saw the turn, so repeating it does not apply a second edit. A completed
// 4xx or 5xx is the gateway's answer and is not retried.
export const CODING_TURN_FETCH_ATTEMPTS = 2;
export const CODING_TURN_FETCH_BACKOFF_MS = 200;
const TRANSIENT_SOCKET =
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|other side closed/;

// Must stay strictly above the Control API GatewayCodingTurn deadline.
// services/control-api/src/coding-turn.js documents the math: OpenClaw 2026.9.5
// idles for 120s and allows 8 same-model retries, but a 90s retry window fails
// over after one idle retry. The floor for primary xai/grok-4.7 plus the
// openai/gpt-5.6-sol fallback is 540_000ms. Control API waits 600_000ms
// (CODING_TURN_TIMEOUT_MS). This client waits another 60s so a gateway 502,
// including "LLM idle timeout (120s)", comes back instead of this abort.
export const CONTROL_API_CODING_TURN_TIMEOUT_MS = 600_000;
export const RUNNER_CODING_TURN_SLACK_MS = 60_000;
export const DEFAULT_CODING_TURN_TIMEOUT_MS =
  CONTROL_API_CODING_TURN_TIMEOUT_MS + RUNNER_CODING_TURN_SLACK_MS;
export const CODING_PACE_WARMUP = 3;
export const CODING_PACE_MIN_TURNS = 8;
export const CODING_PACE_MAX_TURNS = 40;
export const CODING_PACE_SECONDS_PER_TURN = 90;

export function runnerCodingTurnTimeoutMs(env = process.env) {
  const raw = env.RUNNER_CODING_TURN_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === '') return DEFAULT_CODING_TURN_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= CONTROL_API_CODING_TURN_TIMEOUT_MS) {
    const err = new Error(
      `RUNNER_CODING_TURN_TIMEOUT_MS must be an integer greater than the Control API coding-turn timeout (${CONTROL_API_CODING_TURN_TIMEOUT_MS})`,
    );
    err.status = 500;
    throw err;
  }
  return n;
}

function publicErrorMessage(err, token = '') {
  let message = String(err?.message || '')
    .replace(/\s+/g, ' ')
    .trim();
  const needle = typeof token === 'string' && token.length >= 8 ? token : '';
  if (needle && message.includes(needle))
    return 'coding turn refused: result would include a credential';
  if (!message) return 'coding turn failed';
  if (message.length > 500) message = message.slice(0, 500);
  return message;
}

function failureDetail(text, token = '') {
  let detail = String(text || '').trim();
  if (detail.startsWith('{')) {
    try {
      const json = JSON.parse(detail);
      const err = json?.error;
      const nested =
        typeof err === 'string' ? err : err && typeof err.message === 'string' ? err.message : '';
      if (nested) detail = nested;
    } catch {
      /* keep the raw body */
    }
  }
  detail = detail.replace(/\s+/g, ' ').trim();
  const needle = typeof token === 'string' && token.length >= 8 ? token : '';
  if (needle && detail.includes(needle)) return '';
  if (detail.length > 300) detail = detail.slice(0, 300);
  return detail;
}

const CREDENTIAL_KEY =
  /^(?:access_token|refresh_token|id_token|api_key|apikey|authorization|auth_token|oauth_token|auth_profile|authprofile|client_secret|private_key|reveal)$/i;

// LiteLLM model_name shape (control-api llmproxy MODEL_RE): a provider slash is
// a real id, as in litellm/gpt-5.6-sol. The name is sent as a JSON field, not a
// path. Whitespace, controls, `..`, and an empty slash segment stay refused.
const LITELLM_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Model alias from a Control API 409 that tells this job to use its LiteLLM key. */
export function litellmFallbackModel(body) {
  if (body?.fallback !== 'litellm') return '';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!LITELLM_ALIAS.test(model)) return '';
  if (model.includes('..') || model.includes('//') || model.endsWith('/')) return '';
  return model;
}

/**
 * One completion on the run's LiteLLM key. Used when a job was claimed on the
 * coding alias before a subscription claim was stored.
 */
export async function postLitellmAlias({
  baseUrl,
  key,
  model,
  body,
  fetchImpl = deadlineFetch,
  timeoutMs = runnerCodingTurnTimeoutMs(),
} = {}) {
  const root = String(baseUrl || '').replace(/\/+$/, '');
  const alias = litellmFallbackModel({ fallback: 'litellm', model });
  if (!root || !key || !alias) {
    const err = new Error('litellm fallback is not configured');
    err.status = 502;
    throw err;
  }
  const payload = { ...(body && typeof body === 'object' ? body : {}), model: alias };
  const res = await fetchImpl(`${root}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (text.includes(key)) {
    const err = new Error('coding turn refused: result would include a credential');
    err.status = 502;
    throw err;
  }
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok || !json) {
    const err = new Error(
      `coding turn failed (${res.status || 502}): ${failureDetail(text, key) || 'litellm fallback failed'}`,
    );
    err.status = res.status || 502;
    throw err;
  }
  if (containsCredential(json, key)) {
    const err = new Error('coding turn refused: result would include a credential');
    err.status = 502;
    throw err;
  }
  return json;
}

export function isCodingAlias(model) {
  return CODING_ALIASES.includes(
    String(model || '')
      .trim()
      .toLowerCase(),
  );
}

export function codingPaceMinTurns(timeoutMs) {
  const seconds = timeoutMs / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return CODING_PACE_MIN_TURNS;
  return Math.min(
    CODING_PACE_MAX_TURNS,
    Math.max(CODING_PACE_MIN_TURNS, Math.floor(seconds / CODING_PACE_SECONDS_PER_TURN)),
  );
}

export function codingTurnPace({ durationsMs, elapsedMs, timeoutMs, minTurns } = {}) {
  const durations = (Array.isArray(durationsMs) ? durationsMs : []).filter(
    (d) => Number.isFinite(d) && d >= 0,
  );
  const need = Number.isFinite(minTurns) ? minTurns : codingPaceMinTurns(timeoutMs);
  if (durations.length < CODING_PACE_WARMUP) {
    return { stop: false, averageMs: null, turnsLeft: null, minTurns: need, reason: '' };
  }
  const averageMs = durations.reduce((sum, d) => sum + d, 0) / durations.length;
  const turnsLeft = averageMs === 0 ? Infinity : timeoutMs / averageMs;
  if (!(turnsLeft < need)) {
    return { stop: false, averageMs, turnsLeft, minTurns: need, reason: '' };
  }
  const avgS = Math.round(averageMs / 1000);
  const elapsedS = Math.max(0, Math.round((Number.isFinite(elapsedMs) ? elapsedMs : 0) / 1000));
  const budgetS = Math.max(0, Math.round((Number.isFinite(timeoutMs) ? timeoutMs : 0) / 1000));
  const fit = Math.max(0, Math.floor(turnsLeft));
  const reason =
    `coding turns average ${avgS}s after ${elapsedS}s; ` +
    `a ${budgetS}s job fits about ${fit} turns, under the ${need} this job needs`;
  return { stop: true, averageMs, turnsLeft, minTurns: need, reason };
}

export function codingPaceMayStop({ hasCheckpoint, changedInside } = {}) {
  return !hasCheckpoint && !(changedInside > 0);
}

// The deployed coder command's user turn is this sentence. The task is only in
// the appended system prompt, and a run then spends every turn on read tools.
// 2026-12-16: four runs, 24 to 38 HTTP 200 turns, millions of prompt tokens,
// and no in-scope edit before the no-work timer.
export const CODING_TASK_POINTER = 'Carry out the brief in the appended system prompt.';
// A short read-only stretch gets one reminder at the latest tool result.
// Twelve turns with no in-scope worktree edit stop the run, including when
// write tools were called and nothing in scope changed. An in-scope edit skips both.
export const EXPLORATION_NUDGE_TURNS = 6;
export const EXPLORATION_STOP_TURNS = 12;
// A model can keep calling a tool this run does not have (a provider-native
// name such as google:python_interpreter). Each such call is answered with an
// error and no file changes. The third call of the same name with no in-scope
// edit ends the run instead of spending the timeout on it.
export const UNAVAILABLE_TOOL_STOP_CALLS = 3;
const TOOL_LABEL_MAX = 12;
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

/** `write` for a file-editing tool, `read` for any other named tool, `''` when unnamed. */
export function classifyToolName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const folded = raw
    .replace(/^client__/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
  if (!folded) return '';
  if (WRITE_TOOLS.has(folded)) return 'write';
  const head = folded.replace(/_[0-9a-f]{8}$/, '');
  return WRITE_TOOLS.has(head) ? 'write' : 'read';
}

function assistantToolNames(message) {
  if (message?.role !== 'assistant') return [];
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    return message.tool_calls
      .map((call) => call?.function?.name || call?.custom?.name || call?.name || '')
      .filter(Boolean);
  }
  if (!Array.isArray(message.content)) return [];
  return message.content
    .filter((part) => part && part.type === 'tool_use' && part.name)
    .map((part) => part.name);
}

/** Read and write tool calls already in the coder's transcript. One assistant message is one turn. */
export function explorationStats(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let read = 0;
  let write = 0;
  let turns = 0;
  for (const message of messages) {
    const names = assistantToolNames(message);
    if (!names.length) continue;
    let turnRead = 0;
    let turnWrite = 0;
    for (const name of names) {
      const kind = classifyToolName(name);
      if (kind === 'write') turnWrite += 1;
      else if (kind === 'read') turnRead += 1;
    }
    if (!turnRead && !turnWrite) continue;
    turns += 1;
    read += turnRead;
    write += turnWrite;
  }
  return { read, write, turns };
}

export function codingPaceStopReason({ minutes, read = 0, write = 0, turns } = {}) {
  const counts = `${read} read tools, ${write} write tools`;
  if (Number.isFinite(turns) && turns > 0) {
    return `no in-scope edit after ${turns} turns (${counts})`;
  }
  const mins = Number.isFinite(minutes) ? Math.max(0, Math.round(minutes)) : null;
  const when = mins == null ? 'no work' : `no work after ${mins} min`;
  return `${when} (${counts})`;
}

export function explorationNudge({ read, turns } = {}) {
  return (
    `Coding pace: ${turns} turns so far used only read tools (${read} read, 0 write) and no file has been edited. ` +
    'On this turn, edit an in-scope file for the task. Do not read another file first.'
  );
}

/** Task body from a composed runner brief, or '' when the system text has none. */
export function taskFromSystem(system) {
  const text = typeof system === 'string' ? system : '';
  const briefAt = text.lastIndexOf('# Coding runner brief');
  const slice = briefAt === -1 ? text : text.slice(briefAt);
  const marker = '\n## Task\n';
  const start = slice.indexOf(marker);
  if (start === -1) return '';
  const bodyStart = start + marker.length;
  const rest = slice.slice(bodyStart);
  const beginMatch = /^\s*<!-- BEGIN SUPPLIED TASK BODY \(([^)\n]+)\) -->\r?\n/.exec(rest);
  if (beginMatch) {
    const innerStart = beginMatch[0].length;
    const endMarker = `\n<!-- END SUPPLIED TASK BODY (${beginMatch[1]}) -->`;
    const endIdx = rest.indexOf(endMarker, innerStart);
    return (endIdx === -1 ? rest.slice(innerStart) : rest.slice(innerStart, endIdx)).trim();
  }
  const next = slice.indexOf('\n## ', bodyStart);
  return (next === -1 ? slice.slice(bodyStart) : slice.slice(bodyStart, next)).trim();
}

/**
 * The pointer user turn becomes the task. A user turn that already states the
 * work is left alone. The system prompt still carries the full brief.
 */
export function promoteCodingTask(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const system = list.find((message) => message?.role === 'system');
  const task = taskFromSystem(typeof system?.content === 'string' ? system.content : '');
  if (!task) return list;
  let changed = false;
  const out = list.map((message) => {
    if (message?.role !== 'user' || typeof message.content !== 'string') return message;
    if (message.content.trim() !== CODING_TASK_POINTER) return message;
    changed = true;
    return {
      ...message,
      content: `${task}\n\nEdit the in-scope files for this task before further reading.`,
    };
  });
  return changed ? out : list;
}

/**
 * Put the reminder on the latest tool result, where the next completion reads.
 * OpenAI: the text of the last `role: "tool"` message. Anthropic: a text block
 * after the tool_result blocks of the last user message that has them. No
 * message is added between a tool call and its results.
 */
export function withExplorationNudge(messages, nudge) {
  const list = Array.isArray(messages) ? [...messages] : [];
  const note = String(nudge || '').trim();
  if (!note) return list;
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'tool' || message.role === 'function') {
      const text =
        typeof message.content === 'string' ? message.content : toolResultText(message.content);
      list[i] = { ...message, content: `${text}\n\n${note}` };
      return list;
    }
    if (
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((part) => part?.type === 'tool_result')
    ) {
      list[i] = { ...message, content: [...message.content, { type: 'text', text: note }] };
      return list;
    }
  }
  list.push({ role: 'user', content: note });
  return list;
}

function safeHasWork(hasWork) {
  if (typeof hasWork !== 'function') return false;
  try {
    return Boolean(hasWork());
  } catch {
    return true;
  }
}

/**
 * Tool names a request declares. `opaque` is true when an entry has no name
 * (a provider-native tool object), so the declared set cannot be trusted to be
 * complete.
 */
export function declaredTools(tools) {
  const names = new Set();
  let opaque = false;
  for (const tool of Array.isArray(tools) ? tools : []) {
    const raw = [tool?.function?.name, tool?.custom?.name, tool?.name].find(
      (value) => typeof value === 'string' && value.trim(),
    );
    if (raw) names.add(raw.trim());
    else opaque = true;
  }
  return { names: [...names], opaque };
}

/** The tool names a proxy has seen declared: a Set, an array, or `{ names, opaque }`. */
function rememberedScope(remembered) {
  const names =
    remembered instanceof Set || Array.isArray(remembered)
      ? [...remembered]
      : Array.isArray(remembered?.names)
        ? remembered.names
        : [];
  return {
    names: [...new Set(names.filter((name) => typeof name === 'string' && name))],
    opaque: remembered?.opaque === true,
  };
}

/**
 * The tools this request can call, for the reminder text. An explicit `tools`
 * array is the answer, including an empty one. An omitted `tools` uses the set
 * the caller remembers from an earlier request (a summary turn replays the
 * history without them), and no declared tools when nothing is remembered.
 */
function toolScope(body, remembered) {
  if (Array.isArray(body?.tools)) return { ...declaredTools(body.tools), source: 'declared' };
  const { names, opaque } = rememberedScope(remembered);
  return { names, opaque, source: names.length || opaque ? 'remembered' : 'omitted' };
}

const TOOL_NAME = String.raw`["'\x60]?([^\s"'\x60]+?)["'\x60]?`;
const LOOKUP_FAILURES = [
  new RegExp(
    `^tool ${TOOL_NAME} (?:was |is |does )?(?:not found|unavailable|not available|unknown|not exist|not allowed|not supported)$`,
    'i',
  ),
  new RegExp(
    `^(?:unknown|unavailable|unsupported|no such) tool(?: available)?:? ${TOOL_NAME}$`,
    'i',
  ),
];

/** The tool a result names when its whole text is a tool-lookup failure, else ''. */
function lookupFailureTool(text) {
  const body = String(text || '')
    .trim()
    .replace(/^<tool_use_error>([\s\S]*)<\/tool_use_error>$/, '$1')
    .trim()
    .replace(/^error:\s*/i, '')
    .replace(/[.!]$/, '')
    .replace(/\s+/g, ' ');
  if (!body || body.length > 300) return '';
  for (const pattern of LOOKUP_FAILURES) {
    const match = pattern.exec(body);
    if (match) return match[1];
  }
  return '';
}

/** A tool name is model output: no control characters, bounded length. */
function shownTool(name) {
  return [...String(name)]
    .filter((char) => char >= ' ' && char !== '\u007f')
    .join('')
    .slice(0, 80);
}

function toolsLabel(names) {
  const writes = names.filter((name) => classifyToolName(name) === 'write');
  const others = names.filter((name) => classifyToolName(name) !== 'write');
  const all = [...writes, ...others].map(shownTool);
  const more = all.length > TOOL_LABEL_MAX ? ` (+${all.length - TOOL_LABEL_MAX} more)` : '';
  return `${all.slice(0, TOOL_LABEL_MAX).join(', ')}${more}`;
}

/** The request's latest message is a tool result, in either format. */
function endsWithToolResult(messages) {
  const last = messages.at(-1);
  if (last?.role === 'tool' || last?.role === 'function') return true;
  return (
    last?.role === 'user' &&
    Array.isArray(last.content) &&
    last.content.some((part) => part?.type === 'tool_result')
  );
}

/**
 * Calls to a tool the run does not have, in an OpenAI or an Anthropic history.
 *
 * - A tool the request lists now counts only when its result carries the
 *   Anthropic `is_error: true` flag and its whole text is a tool-lookup failure
 *   naming that tool. An OpenAI `role: "tool"` message has no error flag, so a
 *   listed tool's output never counts from its text: a shell command may print
 *   "Error: Tool Bash not found".
 * - A tool the proxy saw declared earlier (`rememberedTools`) that this request
 *   does not list counts when its result's whole text is such a failure, in
 *   either format. A summary turn or a child agent replays the history with
 *   `tools` omitted, emptied, or narrowed; those calls ran.
 * - A tool never declared counts, whatever its result says.
 * - A request that omits `tools` with nothing remembered has an unknown tool
 *   scope, so no call is undeclared there. A call counts like a remembered
 *   one: only when its result's whole text is such a failure.
 * - A result flagged `is_error: false` is tool output and never such a failure.
 *
 * `tool` is the most-called name among the unavailable calls of the latest
 * assistant turn. It is `''` when that turn has none (the run recovered, or
 * answered in text), and when the request's latest message is not a tool
 * result (a summary or follow-up prompt). `count` is every unavailable call of
 * that name in the history. Names do not sum.
 */
export function unavailableToolStats(body, { rememberedTools = null } = {}) {
  const declared = toolScope(body, rememberedTools);
  const scope = ({ names, opaque }) => ({ names: new Set(names), opaque });
  const listed = scope(declared.source === 'declared' ? declared : { names: [], opaque: false });
  const earlier = scope(rememberedScope(rememberedTools));
  const bare = (call) => call.name.replace(/^client__/, '');
  const has = (tools, call) =>
    tools.opaque || tools.names.has(call.name) || tools.names.has(bare(call));
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const results = new Map();
  const turns = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'assistant') {
      const raw =
        Array.isArray(message.tool_calls) && message.tool_calls.length
          ? message.tool_calls.map((call) => ({
              id: call?.id,
              name: call?.function?.name || call?.custom?.name || call?.name,
            }))
          : Array.isArray(message.content)
            ? message.content.filter((part) => part?.type === 'tool_use')
            : [];
      // A text-only turn is a turn: it ends an unavailable-tool streak.
      turns.push(
        raw
          .filter((call) => typeof call.name === 'string' && call.name.trim())
          .map((call) => ({
            id: typeof call.id === 'string' ? call.id : '',
            name: call.name.trim(),
          })),
      );
      continue;
    }
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
      results.set(message.tool_call_id, { content: message.content, flagged: false });
      continue;
    }
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
      results.set(part.tool_use_id, {
        content: part.content,
        flagged: part.is_error === true,
        cleared: part.is_error === false,
      });
    }
  }
  const unavailable = (call) => {
    const isListed = has(listed, call);
    if (!isListed && !has(earlier, call) && declared.source !== 'omitted') return true;
    const result = call.id ? results.get(call.id) : null;
    if (!result || result.cleared || (isListed && !result.flagged)) return false;
    const named = lookupFailureTool(toolResultText(result.content));
    return Boolean(named) && (named === call.name || named === bare(call));
  };
  const counts = new Map();
  for (const calls of turns) {
    for (const call of calls) {
      if (unavailable(call)) counts.set(call.name, (counts.get(call.name) || 0) + 1);
    }
  }
  let tool = '';
  let count = 0;
  for (const call of endsWithToolResult(messages) ? turns.at(-1) || [] : []) {
    const seen = unavailable(call) ? counts.get(call.name) : 0;
    if (seen > count) {
      tool = call.name;
      count = seen;
    }
  }
  return { tool, count, declared };
}

/**
 * What to do about `unavailableToolStats`. `working` is an in-scope edit or a
 * checkpoint: a run with work is neither told off nor stopped.
 */
export function unavailableToolAction(stats, working) {
  const tool = shownTool(stats?.tool || '');
  const count = stats?.count || 0;
  if (!tool || working) return { action: 'none', tool: '', count: 0, nudge: '', reason: '' };
  const label = toolsLabel(stats.declared?.names || []);
  if (count >= UNAVAILABLE_TOOL_STOP_CALLS) {
    const reason = `repeated unavailable tool call: ${tool}; tool ${tool} is not available and was called ${count} times with no in-scope edit${label ? `; available tools: ${label}` : ''}`;
    return { action: 'stop', tool, count, nudge: '', reason };
  }
  const nudge =
    `Tool ${tool} is not available in this run (called ${count} time${count === 1 ? '' : 's'}). Do not call ${tool} again. ` +
    (label
      ? `Available tools: ${label}. `
      : stats.declared?.source === 'declared'
        ? 'No tools are declared in this request. '
        : 'Use only the tools declared in this request. ') +
    'Make the change for the task with an available tool.';
  return { action: 'nudge', tool, count, nudge, reason: '' };
}

/**
 * The unavailable-tool guard for one request body, in either format.
 * `hasWork` is called only when there is an unavailable call to decide on.
 * `declared` is what the request's tool scope was; a caller folds it into its
 * memory with `rememberDeclaredTools` and passes that back as `rememberedTools`.
 */
export function unavailableToolGuard(body, { rememberedTools = null, hasWork = null } = {}) {
  const stats = unavailableToolStats(body, { rememberedTools });
  const working = stats.tool ? safeHasWork(hasWork) : false;
  return { ...unavailableToolAction(stats, working), declared: stats.declared };
}

const REMEMBERED_TOOLS_MAX = 1024;

/**
 * What a proxy remembers after a request: every tool name it has seen
 * declared. One proxy serves the coder and its child agents, and each declares
 * its own tools, so the latest list alone would misjudge the other's history.
 * An explicit empty list declares nothing and leaves the memory as it was.
 */
export function rememberDeclaredTools(previous, declared) {
  if (declared?.source !== 'declared' || !(declared.names.length || declared.opaque)) {
    return previous;
  }
  const names = new Set(Array.isArray(previous?.names) ? previous.names : []);
  for (const name of declared.names) {
    if (names.size >= REMEMBERED_TOOLS_MAX) break;
    names.add(name);
  }
  return { names: [...names], opaque: previous?.opaque === true || declared.opaque };
}

/** The runner log line for a nudge. The exploration text is not used for a tool nudge. */
export function codingNudgeLog(stats, nudge = null) {
  if (nudge?.kind === 'unavailable-tool') {
    return `coding pace: tool ${nudge.tool} is not available (${nudge.count} call${nudge.count === 1 ? '' : 's'}); telling the coder to use the declared tools`;
  }
  return `coding pace: still reading after ${stats?.turns} turns (${stats?.read} read tools, 0 write tools); telling the coder to edit`;
}

/**
 * Task promotion, one read-only nudge, the unavailable-tool guard, and the
 * exploration stop. `stop` means the upstream model is not called. An in-scope
 * edit skips all of them. A write tool skips the read-only nudge. Twelve turns
 * and a clean worktree still stop; the unavailable-tool stop takes precedence
 * over that one. `nudge` says which reminder was added.
 */
export function shapeCodingRequest(body, { hasWork, rememberedTools = null } = {}) {
  const stats = explorationStats(body);
  const unavailable = unavailableToolStats(body, { rememberedTools });
  const { declared } = unavailable;
  const working =
    stats.turns >= EXPLORATION_NUDGE_TURNS || unavailable.tool ? safeHasWork(hasWork) : false;
  // The unavailable-tool stop names the cause, so it goes before the 12-turn stop.
  const tool = unavailableToolAction(unavailable, working);
  if (tool.action === 'stop') {
    return { stats, stop: true, nudged: false, nudge: null, declared, reason: tool.reason };
  }
  if (!working && stats.turns >= EXPLORATION_STOP_TURNS) {
    return {
      stats,
      stop: true,
      nudged: false,
      nudge: null,
      declared,
      reason: codingPaceStopReason({
        turns: stats.turns,
        read: stats.read,
        write: stats.write,
      }),
    };
  }
  const payload = codingTurnPayload(body);
  let messages = promoteCodingTask(payload.messages);
  let nudge = null;
  if (tool.action === 'nudge') {
    messages = withExplorationNudge(messages, tool.nudge);
    nudge = { kind: 'unavailable-tool', tool: tool.tool, count: tool.count };
  } else if (!working && stats.write === 0 && stats.turns >= EXPLORATION_NUDGE_TURNS) {
    messages = withExplorationNudge(messages, explorationNudge(stats));
    nudge = { kind: 'exploration' };
  }
  return {
    stats,
    stop: false,
    nudged: Boolean(nudge),
    nudge,
    declared,
    reason: '',
    body: { ...payload, messages },
  };
}

export function containsCredential(value, token = '') {
  const needle = typeof token === 'string' && token.length >= 16 ? token : '';
  const seen = new Set();
  const walk = (v) => {
    if (v == null) return false;
    if (typeof v === 'string') return Boolean(needle && v.includes(needle));
    if (typeof v !== 'object') return false;
    if (seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some((item) => walk(item));
    for (const [key, child] of Object.entries(v)) {
      if (CREDENTIAL_KEY.test(key)) return true;
      if (walk(child)) return true;
    }
    return false;
  };
  return walk(value);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : part?.text || ''))
    .filter(Boolean)
    .join('\n');
}

const DATA_IMAGE = /^data:image\/(?:jpeg|png|gif|webp|heic|heif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_IMAGES = 8;

function dataImageUrl(url) {
  const value = typeof url === 'string' ? url.trim() : '';
  if (!value || value.length > 300_000 || !DATA_IMAGE.test(value)) return '';
  return value;
}

function anthropicImageUrl(source) {
  if (!source || typeof source !== 'object') return '';
  if (
    source.type === 'base64' &&
    typeof source.data === 'string' &&
    typeof source.media_type === 'string'
  ) {
    return dataImageUrl(`data:${source.media_type};base64,${source.data}`);
  }
  // A remote URL is rejected by OpenClaw (images.allowUrl defaults false).
  return '';
}

function imageUrlOf(part) {
  if (!part || typeof part !== 'object') return '';
  if (part.type === 'image') return anthropicImageUrl(part.source);
  if (part.type !== 'image_url') return '';
  const raw = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
  return dataImageUrl(raw);
}

/**
 * OpenAI content OpenClaw can read. Anthropic image blocks become base64
 * image_url parts. Remote URLs are left out. An image-only message stays a
 * non-empty user turn so the gateway does not answer "Missing user message".
 */
function openAiContent(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (!Array.isArray(content)) return textOf(content);
  const parts = [];
  let images = 0;
  let omitted = false;
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (
      (part.type === 'text' || part.type === 'input_text' || part.type == null) &&
      typeof part.text === 'string'
    ) {
      if (part.text) parts.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image' || part.type === 'image_url') {
      const url = imageUrlOf(part);
      if (url && images < MAX_IMAGES) {
        images += 1;
        parts.push({ type: 'image_url', image_url: { url } });
      } else {
        omitted = true;
      }
    }
  }
  if (omitted && !parts.some((part) => part.type === 'text'))
    parts.push({ type: 'text', text: '[image]' });
  if (!parts.length) return '';
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) return textOf(content);
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function toolCallsFromContent(content, explicit) {
  if (Array.isArray(explicit) && explicit.length) return explicit;
  if (!Array.isArray(content)) return [];
  const calls = [];
  for (const part of content) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!part || part.type !== 'tool_use') continue;
    const id = typeof part.id === 'string' ? part.id.trim() : '';
    const name = typeof part.name === 'string' ? part.name.trim() : '';
    if (!id || !name) continue;
    let args;
    try {
      args = JSON.stringify(part.input ?? {});
    } catch {
      args = '{}';
    }
    calls.push({ id, type: 'function', function: { name, arguments: args } });
  }
  return calls;
}

function toolResultsFromContent(content) {
  if (!Array.isArray(content)) return [];
  const results = [];
  for (const part of content) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!part || part.type !== 'tool_result') continue;
    const id = typeof part.tool_use_id === 'string' ? part.tool_use_id.trim() : '';
    if (!id) continue;
    results.push({ role: 'tool', tool_call_id: id, content: toolResultText(part.content) });
  }
  return results;
}

/**
 * Messages, tools, and tool_choice only. The model name the CLI used is
 * dropped, so alias `coding`, Gemini, and a proxy model id never leave the
 * runner. Tool shapes are forwarded; control-api maps them onto the
 * chat-completions function tools OpenClaw accepts.
 *
 * Claude Code 2.1.278 posts Anthropic `/v1/messages`: assistant `tool_use`
 * blocks and user `tool_result` blocks. OpenClaw's follow-up contract is an
 * assistant `tool_calls` message plus `role: "tool"` results with
 * `tool_call_id`. A later turn that dropped those blocks would either lose
 * the tool result or be rejected with "Missing user message". Sampling
 * fields stay here; control-api does not copy them onto the gateway body.
 */
export function codingTurnPayload(body) {
  const src = body && typeof body === 'object' ? body : {};
  if (containsCredential(src)) {
    const err = new Error('coding turn does not accept or return a credential');
    err.status = 400;
    throw err;
  }
  const messages = [];
  const system = textOf(src.system);
  if (system.trim()) messages.push({ role: 'system', content: system });
  for (const message of Array.isArray(src.messages) ? src.messages : []) {
    if (!message || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role : 'user';
    const raw = message.content;
    if (role === 'user') {
      const results = message.tool_call_id ? [] : toolResultsFromContent(raw);
      if (results.length) {
        messages.push(...results);
        const text = openAiContent(
          // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
          Array.isArray(raw) ? raw.filter((part) => !part || part.type !== 'tool_result') : raw,
        );
        if (typeof text === 'string' ? text.trim() : text)
          messages.push({ role: 'user', content: text });
        continue;
      }
    }
    if ((role === 'tool' || role === 'function') && message.tool_call_id) {
      messages.push({
        role,
        tool_call_id: message.tool_call_id,
        content: typeof raw === 'string' ? raw : toolResultText(raw),
        ...(typeof message.name === 'string' ? { name: message.name } : {}),
      });
      continue;
    }
    const toolCalls = toolCallsFromContent(raw, message.tool_calls);
    const content =
      role === 'assistant' ? (typeof raw === 'string' ? raw : textOf(raw)) : openAiContent(raw);
    const out = { role, content: content == null ? '' : content };
    if (toolCalls.length) out.tool_calls = toolCalls;
    messages.push(out);
  }
  if (!messages.length) {
    const err = new Error('coding turn needs messages');
    err.status = 400;
    throw err;
  }
  const tools = Array.isArray(src.tools) ? src.tools : undefined;
  const toolChoice = src.tool_choice;
  return {
    messages,
    ...(tools?.length ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  };
}

function transientSocket(err) {
  const code = String(err?.code || err?.cause?.code || '');
  const message = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return TRANSIENT_SOCKET.test(code) || TRANSIENT_SOCKET.test(message);
}

function deadlineFetchOnce(url, init) {
  const target = new URL(url);
  const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const payload = init.body == null ? null : Buffer.from(init.body);
  const headers = { connection: 'close', ...(init.headers || {}) };
  if (payload && headers['content-length'] == null && headers['Content-Length'] == null)
    headers['content-length'] = String(payload.length);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const req = request(target, { method: init.method || 'GET', headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => text,
        });
      });
      res.on('error', fail);
    });
    // Node's global fetch (undici) gives up on response headers and body at
    // 300s. A coding turn is allowed to run to the Control API deadline, which
    // is longer than that. This socket stays open until the abort signal fires.
    req.setTimeout(0);
    req.on('error', fail);
    const signal = init.signal;
    const onAbort = () => {
      const reason =
        signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
      req.destroy(reason);
      fail(reason);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    if (payload) req.end(payload);
    else req.end();
  });
}

/**
 * POST/GET with the caller's abort signal as the only deadline. Retries one
 * dropped socket. Does not follow redirects and does not pool the connection.
 */
export async function deadlineFetch(url, init = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await deadlineFetchOnce(url, init);
    } catch (err) {
      const giveUp =
        init.signal?.aborted || attempt >= CODING_TURN_FETCH_ATTEMPTS || !transientSocket(err);
      if (giveUp) throw err;
      await new Promise((resolve) => setTimeout(resolve, CODING_TURN_FETCH_BACKOFF_MS));
    }
  }
}

export async function postCodingTurn({
  controlApiUrl,
  runnerId,
  bootstrapToken,
  body,
  fetchImpl = deadlineFetch,
  timeoutMs = runnerCodingTurnTimeoutMs(),
} = {}) {
  const payload = codingTurnPayload(body);
  const url = `${String(controlApiUrl || '').replace(/\/+$/, '')}/api/runners/${encodeURIComponent(runnerId)}/coding-turn`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${bootstrapToken}`,
      // Control API returns a 409 LiteLLM fallback only when this is 1.
      // Older images omit it and still receive a completion.
      'x-axle-litellm-fallback': '1',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (bootstrapToken && text.includes(bootstrapToken)) {
    const err = new Error('coding turn refused: result would include a credential');
    err.status = 502;
    throw err;
  }
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok || !json) {
    const detail = failureDetail(text, bootstrapToken);
    const err = new Error(
      detail
        ? `coding turn failed (${res.status}): ${detail}`
        : `coding turn failed (${res.status})`,
    );
    err.status = res.status || 502;
    err.body = json;
    throw err;
  }
  if (containsCredential(json, bootstrapToken)) {
    const err = new Error('coding turn refused: result would include a credential');
    err.status = 502;
    throw err;
  }
  return json;
}

function bearerOf(header) {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(\S+)\s*$/.exec(String(value || ''));
  return match ? match[1] : '';
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        fail(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        fail(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', fail);
  });
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    // A fresh socket per turn. Reusing one the server already closed is the
    // other way this proxy produced ECONNRESET between coder turns.
    connection: 'close',
  });
  res.end(data);
}

function nonNegativeTokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readUsageCounts(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const promptDetails =
    source.prompt_tokens_details &&
    typeof source.prompt_tokens_details === 'object' &&
    !Array.isArray(source.prompt_tokens_details)
      ? source.prompt_tokens_details
      : null;
  const input =
    nonNegativeTokenCount(source.input_tokens) ?? nonNegativeTokenCount(source.prompt_tokens);
  const output =
    nonNegativeTokenCount(source.output_tokens) ?? nonNegativeTokenCount(source.completion_tokens);
  const explicitTotal =
    source.total_tokens !== undefined && source.total_tokens !== null
      ? nonNegativeTokenCount(source.total_tokens)
      : undefined;
  const total =
    explicitTotal !== undefined
      ? explicitTotal
      : input != null && output != null
        ? input + output
        : null;
  const cacheRead =
    nonNegativeTokenCount(source.cache_read_input_tokens) ??
    nonNegativeTokenCount(source.cache_read_tokens) ??
    nonNegativeTokenCount(promptDetails?.cached_tokens);
  const cacheWrite =
    nonNegativeTokenCount(source.cache_creation_input_tokens) ??
    nonNegativeTokenCount(source.cache_write_input_tokens) ??
    nonNegativeTokenCount(source.cache_write_tokens);
  return { input, output, total, cacheRead, cacheWrite };
}

function toAnthropicUsage(raw) {
  const { input, output, cacheRead, cacheWrite } = readUsageCounts(raw);
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    ...(cacheRead != null ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite != null ? { cache_creation_input_tokens: cacheWrite } : {}),
  };
}

function createUsageAccumulator() {
  let requests = 0;
  let failed = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let hasCacheRead = false;
  let hasCacheWrite = false;
  return {
    recordSuccess(rawUsage) {
      requests += 1;
      const counts = readUsageCounts(rawUsage);
      if (counts.input != null) promptTokens += counts.input;
      if (counts.output != null) completionTokens += counts.output;
      if (counts.total != null) totalTokens += counts.total;
      if (counts.cacheRead != null) {
        hasCacheRead = true;
        cacheReadTokens += counts.cacheRead;
      }
      if (counts.cacheWrite != null) {
        hasCacheWrite = true;
        cacheWriteTokens += counts.cacheWrite;
      }
    },
    recordFailure() {
      requests += 1;
      failed += 1;
    },
    snapshot() {
      if (!requests) return null;
      return {
        requests,
        failed,
        promptTokens,
        completionTokens,
        totalTokens,
        ...(hasCacheRead ? { cacheReadTokens } : {}),
        ...(hasCacheWrite ? { cacheWriteTokens } : {}),
        cost: 'unknown',
      };
    },
  };
}

function toAnthropic(completion) {
  const message = completion?.choices?.[0]?.message || { role: 'assistant', content: '' };
  const content = [];
  if (message.content) content.push({ type: 'text', text: String(message.content) });
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (call?.type === 'custom' && call.custom && typeof call.custom === 'object') {
      const raw = call.custom.input;
      const input =
        typeof raw === 'string'
          ? { input: raw }
          : raw && typeof raw === 'object' && !Array.isArray(raw)
            ? raw
            : { input: raw == null ? '' : String(raw) };
      content.push({
        type: 'tool_use',
        id: call.id || 'tool',
        name: call.custom.name || 'tool',
        input,
      });
      continue;
    }
    let input = {};
    try {
      input = JSON.parse(call?.function?.arguments || '{}');
    } catch {
      input = {};
    }
    content.push({
      type: 'tool_use',
      id: call.id || 'tool',
      name: call?.function?.name || 'tool',
      input,
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: `msg_${randomUUID().replace(/-/g, '')}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content,
    stop_reason: message.tool_calls?.length ? 'tool_use' : 'end_turn',
    usage: toAnthropicUsage(completion?.usage),
  };
}

/**
 * Loopback OpenAI and Anthropic endpoint. The coder child uses it instead of
 * LiteLLM. This process adds the bootstrap token on the way to the Control API.
 */
export function startCodingTurnProxy({
  controlApiUrl,
  runnerId,
  bootstrapToken,
  fetchImpl = deadlineFetch,
  timeoutMs = runnerCodingTurnTimeoutMs(),
  budgetMs = 0,
  now = Date.now,
  onUnfinishable = null,
  onNudge = null,
  hasWork = null,
  litellm = null,
} = {}) {
  const startedAt = now();
  const durationsMs = [];
  const live = { read: 0, write: 0, turns: 0 };
  const usageTracker = createUsageAccumulator();
  let reported = false;
  const nudged = new Set();
  let rememberedTools = null;
  const counted = (reason) =>
    String(reason).includes('read tools')
      ? reason
      : `${reason} (${live.read} read tools, ${live.write} write tools)`;
  const report = (reason) => {
    if (reported) return;
    reported = true;
    try {
      if (typeof onUnfinishable === 'function') onUnfinishable(counted(reason));
    } catch {
      /* the turn answer does not depend on the observer */
    }
  };
  const noteTurn = (durationMs) => {
    durationsMs.push(durationMs);
    if (!(budgetMs > 0) || reported) return;
    const pace = codingTurnPace({
      durationsMs,
      elapsedMs: now() - startedAt,
      timeoutMs: budgetMs,
    });
    if (!pace.stop) return;
    report(pace.reason);
  };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const presented = bearerOf(req.headers.authorization);
      if (presented && presented !== LOCAL_CODING_MARKER) {
        return sendJson(res, 403, { error: 'coding turn proxy refused the caller' });
      }
      if (
        req.method !== 'POST' ||
        (url.pathname !== '/v1/chat/completions' && url.pathname !== '/v1/messages')
      ) {
        return sendJson(res, 404, { error: 'not found' });
      }
      const body = await readBody(req, CODING_TURN_MAX_BODY_BYTES);
      const shaped = shapeCodingRequest(body, { hasWork, rememberedTools });
      rememberedTools = rememberDeclaredTools(rememberedTools, shaped.declared);
      live.read = shaped.stats.read;
      live.write = shaped.stats.write;
      live.turns = shaped.stats.turns;
      if (shaped.stop) {
        report(shaped.reason);
        const stop = {
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: shaped.reason },
            },
          ],
        };
        if (url.pathname === '/v1/messages') return sendJson(res, 200, toAnthropic(stop));
        return sendJson(res, 200, { ...stop, model: GATEWAY_CODING_MODEL });
      }
      if (shaped.nudge && !nudged.has(shaped.nudge.kind)) {
        nudged.add(shaped.nudge.kind);
        try {
          if (typeof onNudge === 'function') onNudge(shaped.stats, shaped.nudge);
        } catch {
          /* the turn answer does not depend on the observer */
        }
      }
      const turnStarted = now();
      let completion;
      try {
        try {
          completion = await postCodingTurn({
            controlApiUrl,
            runnerId,
            bootstrapToken,
            body: shaped.body,
            fetchImpl,
            timeoutMs,
          });
        } catch (err) {
          const alias = err?.status === 409 ? litellmFallbackModel(err.body) : '';
          if (!alias || !litellm?.baseUrl || !litellm?.key) throw err;
          completion = await postLitellmAlias({
            baseUrl: litellm.baseUrl,
            key: litellm.key,
            model: alias,
            body: shaped.body,
            fetchImpl,
            timeoutMs,
          });
        }
        usageTracker.recordSuccess(completion?.usage);
      } catch (err) {
        usageTracker.recordFailure();
        throw err;
      } finally {
        noteTurn(now() - turnStarted);
      }
      if (url.pathname === '/v1/messages') return sendJson(res, 200, toAnthropic(completion));
      const rest = { ...completion, model: GATEWAY_CODING_MODEL };
      delete rest.chain;
      return sendJson(res, 200, rest);
    } catch (err) {
      const status = Number(err.status) || 502;
      if (!res.writableEnded)
        sendJson(res, status, { error: publicErrorMessage(err, bootstrapToken) });
      if (status === 413) res.once('finish', () => req.destroy());
    }
  });
  // requestTimeout defaults to 300_000 and, on a slow upload, destroys the
  // socket. The turn's deadline is the abort signal on the upstream call.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requestTimeout: server.requestTimeout,
        keepAliveTimeout: server.keepAliveTimeout,
        toolStats: () => ({ read: live.read, write: live.write, turns: live.turns }),
        usageStats: () => usageTracker.snapshot(),
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
