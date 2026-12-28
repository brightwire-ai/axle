// Hub coding turn (card C01). A runner Job has no OAuth profile. The bootstrap
// token calls POST /api/runners/:id/coding-turn, and this module asks the hub
// gateway to run that completion on the signed-in subscription chain. The
// gateway auth store stays on the gateway. The route returns the assistant
// message and nothing that could be a credential.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isGatewaySubscriptionRef } from './coding-route.js';
import { HttpError } from './http.js';
import { log } from './log.js';

// Planning-seat subscription order. No LiteLLM alias, so a Fireworks outage
// cannot fall through to gemini-3-flash, and the proxy names grok-4.7 /
// gpt-5.6-sol are not used (those bill API keys).
export const CODING_SUBSCRIPTION_CHAIN = Object.freeze(['xai/grok-4.7', 'openai/gpt-5.6-sol']);
// Hub gateway agent whose built-in tools are denied. Ordinary hub chat stays
// on main. CODING_GATEWAY_AGENT overrides this id (OpenClaw agent id shape).
export const CODING_GATEWAY_AGENT = 'coder';
const CODING_GATEWAY_AGENT_ID = /^[a-z][a-z0-9-]{0,30}$/;

export function resolveCodingGatewayAgent(env = process.env) {
  const raw = typeof env.CODING_GATEWAY_AGENT === 'string' ? env.CODING_GATEWAY_AGENT.trim() : '';
  const agent = raw || CODING_GATEWAY_AGENT;
  if (!CODING_GATEWAY_AGENT_ID.test(agent))
    throw new HttpError(500, 'CODING_GATEWAY_AGENT is not an OpenClaw agent id');
  return agent;
}

// Deadlines for one hub-gateway coding turn (card C02). OpenClaw 2026.9.5,
// the gateway image pin, is the source of the numbers below
// (src/agents/embedded-agent-runner/run/llm-idle-timeout.ts and helpers.ts):
//
//   DEFAULT_LLM_IDLE_TIMEOUT_MS   = 120_000
//   MAX_TRANSIENT_RETRIES          = 8       // log: "transient same-model retry N/8"
//   MAX_TRANSIENT_RETRY_TIME_MS    = 90_000  // starts when the first retry is chosen
//   TRANSIENT_RETRY_MAX_DELAY_MS   = 30_000
//   chain                          = xai/grok-4.7, then openai/gpt-5.6-sol
//
// A literal reading of the count cap is 8 idle retries per model:
//   2 models * (1 initial + 8 retries) * 120s = 2_160s, before backoff.
// That is most of a 3600s runner job, and a job makes many coding turns, so
// waiting out every counted retry is not a usable HTTP deadline.
//
// The 90s window makes that cap unreachable on the idle path. It starts when
// retry 1 is chosen and does not include the initial 120s of silence. The next
// retry is considered only after the retried attempt returns. A second 120s
// idle puts elapsed time past 90s, resolveTransientRetryDelayMs returns
// undefined, and the gateway fails over instead of logging retry 2/8.
// Retries considered on the idle path: 1 per model. Each model can also spend
// one backoff, at most 30s.
//
//   per model = (1 initial + 1 retry) * 120_000 + 30_000 = 270_000
//   floor     = 2 models * 270_000                     = 540_000
//             = idle * retries considered, plus the fallback model's same budget
//
// Control API waits the floor plus 60s (default 600_000, CODING_TURN_TIMEOUT_MS)
// so the gateway can finish the fallback and write the response. The runner
// waits another 60s (default 660_000, RUNNER_CODING_TURN_TIMEOUT_MS) so it does
// not abort first and replace this 502, including the idle-timeout text.
export const GATEWAY_IDLE_TIMEOUT_MS = 120_000;
export const GATEWAY_SAME_MODEL_RETRY_BUDGET = 8;
export const GATEWAY_RETRY_WINDOW_MS = 90_000;
export const GATEWAY_RETRY_MAX_DELAY_MS = 30_000;
/** Same-model retries that can finish an idle before the 90s window fails over. */
export const GATEWAY_IDLE_RETRIES_CONSIDERED = 1;
/** Primary xai/grok-4.7 plus the openai/gpt-5.6-sol fallback. */
export const CODING_TURN_MODELS = CODING_SUBSCRIPTION_CHAIN.length;
export const CODING_TURN_DEADLINE_SLACK_MS = 60_000;

export function codingTurnFloorMs({
  idleMs = GATEWAY_IDLE_TIMEOUT_MS,
  retriesConsidered = GATEWAY_IDLE_RETRIES_CONSIDERED,
  maxDelayMs = GATEWAY_RETRY_MAX_DELAY_MS,
  models = CODING_TURN_MODELS,
} = {}) {
  const perModel = (1 + retriesConsidered) * idleMs + maxDelayMs;
  return models * perModel;
}

export const CODING_TURN_FLOOR_MS = codingTurnFloorMs();
export const DEFAULT_CODING_TURN_TIMEOUT_MS = CODING_TURN_FLOOR_MS + CODING_TURN_DEADLINE_SLACK_MS;

// Same cap as the runner loopback proxy (services/runner/src/coding-turn.mjs).
// The global JSON cap is 256 KiB, which is below one inline image the proxy
// already accepts and below a coder transcript. Overflow used to destroy the
// socket, which the coder reports as ECONNRESET.
export const CODING_TURN_MAX_BODY_BYTES = 8 * 1024 * 1024;
export const CODING_TURN_MAX_MESSAGES = 2000;
export const CODING_TURN_ROUTE = '/api/runners/:id/coding-turn';

/** Byte caps for routes that accept more than the global 256 KiB (or tighter caps). */
export function requestBodyLimit(pattern) {
  if (pattern === '/api/hub/assistant/turns') return 512 * 1024;
  if (pattern === '/api/hub/chat-agents/turns') return 64 * 1024;
  if (
    pattern === '/api/tenants/:slug/render/drawio' ||
    pattern === '/api/tenants/:slug/pageforge/diagrams' ||
    pattern === '/api/tenants/:slug/pageforge/diagrams/:id' ||
    pattern === '/api/tenants/:slug/pageforge/mermaid' ||
    pattern === '/api/tenants/:slug/pageforge/mermaid/:id'
  )
    return 2 * 1024 * 1024;
  return pattern === CODING_TURN_ROUTE ? CODING_TURN_MAX_BODY_BYTES : undefined;
}

// One extra attempt when the gateway socket drops before a response. A
// completed 4xx or 5xx is not retried.
export const CODING_TURN_FETCH_ATTEMPTS = 2;
export const CODING_TURN_FETCH_BACKOFF_MS = 200;
const TRANSIENT_SOCKET =
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|other side closed/;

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
    // Global fetch stops at undici's 300s header and body timeouts. This
    // deadline is the abort signal, which is the coding-turn timeout.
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

/** Gateway call whose only deadline is the abort signal. Retries one dropped socket. */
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

const FAILURE_DETAIL_MAX = 300;

/**
 * Short, token-free reason from a gateway body or a client abort.
 * The idle-timeout regex only prefers that sentence when it is present.
 * Any other gateway message is still returned, clipped. A structured error
 * contract with the gateway would replace this text match; until then a
 * wording change does not drop the failure back to a generic 502.
 */
export function codingTurnErrorDetail(source, token = '') {
  let text = '';
  if (typeof source === 'string') text = source;
  else if (source && typeof source === 'object' && typeof source.message === 'string')
    text = source.message;
  text = text.trim();
  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text);
      const err = json?.error;
      const nested =
        typeof err === 'string' ? err : err && typeof err.message === 'string' ? err.message : '';
      const message = typeof json?.message === 'string' ? json.message : '';
      if (nested || message) text = nested || message;
    } catch {
      /* keep the raw body */
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  const idle = text.match(/LLM idle timeout \([^)]{1,40}\): [^"]{0,180}/);
  if (idle) text = idle[0].trim();
  const needle = typeof token === 'string' && token.length >= 8 ? token : '';
  if (needle && text.includes(needle)) text = text.split(needle).join('[redacted]');
  if (text.length > FAILURE_DETAIL_MAX) text = text.slice(0, FAILURE_DETAIL_MAX);
  return text;
}

export function codingTurnFailureMessage(source, token = '') {
  const detail = codingTurnErrorDetail(source, token);
  if (!detail || detail === '[redacted]') return 'hub gateway coding turn failed';
  return `hub gateway coding turn failed: ${detail}`;
}

const FORBIDDEN_MODEL = /^(?:litellm\/)?(?:coding|gemini[\w.-]*|fireworks[\w.-]*|glm-5\.3)$/i;
const CREDENTIAL_KEY =
  /^(?:access_token|refresh_token|id_token|api_key|apikey|authorization|auth_token|oauth_token|auth_profile|authprofile|client_secret|private_key|reveal)$/i;

export function isForbiddenCodingModel(model) {
  return FORBIDDEN_MODEL.test(String(model || '').trim());
}

/** True when an object key, or the gateway token itself, would leave this process. */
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

/**
 * The body the runner may send. `model` is ignored when it is a catalog id.
 * Alias `coding`, Gemini, and Fireworks are refused. A credential field is
 * refused before the gateway is called, because the answer would otherwise
 * be able to carry that field back.
 */
export function validateCodingTurnRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'coding turn body must be a JSON object');
  if (containsCredential(body))
    throw new HttpError(400, 'coding turn does not accept or return a credential');
  if (body.model != null && body.model !== '') {
    const model = String(body.model).trim();
    if (isForbiddenCodingModel(model))
      throw new HttpError(400, 'coding turn does not request that model');
  }
  if (
    !Array.isArray(body.messages) ||
    body.messages.length === 0 ||
    body.messages.length > CODING_TURN_MAX_MESSAGES
  ) {
    throw new HttpError(
      400,
      `coding turn messages must be a list of 1 to ${CODING_TURN_MAX_MESSAGES}`,
    );
  }
  const messages = body.messages.map((message, i) => {
    if (!message || typeof message !== 'object' || Array.isArray(message))
      throw new HttpError(400, `messages[${i}] must be an object`);
    const role = typeof message.role === 'string' ? message.role.trim() : '';
    // OpenClaw 2026.9.5 buildAgentPrompt keeps system, developer, user,
    // assistant, tool, and function. developer joins the system prompt.
    // function is a legacy tool result. Any other role is skipped there, so
    // accepting it here would not reach the model.
    if (!['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(role)) {
      throw new HttpError(400, `messages[${i}].role is not a chat role`);
    }
    // OpenClaw accepts a legacy function result with content null and treats
    // it as an empty tool result. Any other missing content is still refused.
    const content = role === 'function' && message.content === null ? '' : message.content;
    if (content == null || (typeof content !== 'string' && !Array.isArray(content))) {
      throw new HttpError(400, `messages[${i}].content must be a string or a list`);
    }
    const out = { role, content };
    if (message.tool_calls != null) out.tool_calls = message.tool_calls;
    if (message.tool_call_id != null) out.tool_call_id = message.tool_call_id;
    if (message.name != null) out.name = message.name;
    return out;
  });
  const tools = Array.isArray(body.tools) ? body.tools : undefined;
  const toolChoice = body.tool_choice;
  return {
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function trimmedName(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function optionalText(value) {
  return typeof value === 'string' ? value : undefined;
}

function objectSchema(value) {
  return isPlainObject(value) ? value : undefined;
}

/**
 * JSON schema for a freeform or grammar tool. OpenClaw only forwards a
 * function's parameters object, so the raw text the coder expects is one
 * string property. The response mapper unwraps that property.
 */
function freeformParameters() {
  return {
    type: 'object',
    properties: {
      input: { type: 'string', description: 'The full tool input.' },
    },
    required: ['input'],
    additionalProperties: false,
  };
}

function toolNameOf(tool) {
  if (!isPlainObject(tool)) return '';
  return (
    trimmedName(tool.name) || trimmedName(tool.custom?.name) || trimmedName(tool.function?.name)
  );
}

/**
 * OpenClaw 2026.9.5 `extractClientToolsFromChatRequest` rejects the whole
 * request when `type` is not `"function"`. Built-ins the model host would
 * run (web search, local shell, dated Anthropic server tools) are not client
 * functions. The coder's own Bash, Read, and Edit tools stay, so a turn can
 * proceed without the built-in.
 */
function droppedToolType(tool) {
  const type = typeof tool.type === 'string' ? tool.type.trim() : '';
  if (!type || type === 'function' || type === 'custom') return '';
  return type;
}

function functionSpec(name, source, fallback) {
  const description = optionalText(source?.description) ?? optionalText(fallback?.description);
  const parameters =
    objectSchema(source?.parameters) ||
    objectSchema(fallback?.parameters) ||
    objectSchema(fallback?.input_schema);
  const strict =
    typeof source?.strict === 'boolean'
      ? source.strict
      : typeof fallback?.strict === 'boolean'
        ? fallback.strict
        : undefined;
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(parameters ? { parameters } : {}),
    ...(strict !== undefined ? { strict } : {}),
  };
}

function chatFunctionTool(tool) {
  const nested = isPlainObject(tool.function) ? tool.function : null;
  const name = trimmedName(nested?.name) || trimmedName(tool.name);
  if (!name) return null;
  return { type: 'function', function: functionSpec(name, nested, tool) };
}

function customFunctionTool(tool) {
  const nested = isPlainObject(tool.custom) ? tool.custom : null;
  const name = trimmedName(nested?.name) || trimmedName(tool.name);
  if (!name) return null;
  const description = optionalText(nested?.description) ?? optionalText(tool.description);
  return {
    type: 'function',
    function: {
      name,
      ...(description !== undefined ? { description } : {}),
      parameters: freeformParameters(),
    },
  };
}

/**
 * One coder tool, as a chat-completions function tool.
 * `custom` is true when the response must be mapped back to a custom call.
 * `drop` is the type that was left out.
 */
function projectTool(tool) {
  if (!isPlainObject(tool)) return { drop: 'invalid' };
  const type = typeof tool.type === 'string' ? tool.type.trim() : '';
  const dropped = droppedToolType(tool);
  if (dropped) return { drop: dropped };
  if (type === 'custom') {
    const projected = customFunctionTool(tool);
    return projected ? { tool: projected, custom: true } : { drop: 'custom' };
  }
  const projected = chatFunctionTool(tool);
  return projected ? { tool: projected } : { drop: type || 'function' };
}

function warnDropped(tool, drop) {
  log.warn('coding turn dropped unsupported gateway tool', {
    type: drop,
    name: toolNameOf(tool) || undefined,
  });
}

/**
 * tool_choice values OpenClaw 2026.9.5 `resolveChatToolChoice` accepts:
 * omitted or `"auto"`, `"none"`, `"required"`, and
 * `{type:"function", function:{name}}` where name is one of the tools.
 * Anything else becomes one of those. A pin that names a dropped tool
 * becomes auto, because the gateway rejects an unknown name.
 */
function normalizeToolChoice(choice, names) {
  if (choice == null || choice === 'auto') return undefined;
  if (choice === 'none') return 'none';
  if (choice === 'required') return names.size ? 'required' : undefined;
  if (typeof choice === 'string') {
    log.warn('coding turn normalized unsupported tool_choice', { tool_choice: choice });
    return undefined;
  }
  if (!isPlainObject(choice)) return undefined;
  const type = typeof choice.type === 'string' ? choice.type : '';
  if (!type || type === 'auto') return undefined;
  if (type === 'none') return 'none';
  if (type === 'required' || type === 'any') return names.size ? 'required' : undefined;
  if (type === 'function' || type === 'tool' || type === 'custom') {
    const name =
      trimmedName(choice.function?.name) ||
      trimmedName(choice.name) ||
      trimmedName(choice.custom?.name);
    if (name && names.has(name)) return { type: 'function', function: { name } };
    log.warn('coding turn normalized tool_choice to auto', {
      tool_choice: type,
      name: name || undefined,
    });
    return undefined;
  }
  if (type === 'allowed_tools' && isPlainObject(choice.allowed_tools)) {
    const mode = choice.allowed_tools.mode;
    const listed = Array.isArray(choice.allowed_tools.tools) ? choice.allowed_tools.tools : [];
    const kept = [];
    for (const entry of listed) {
      if (!isPlainObject(entry)) continue;
      const name =
        trimmedName(entry.function?.name) ||
        trimmedName(entry.name) ||
        trimmedName(entry.custom?.name);
      if (name && names.has(name) && !kept.includes(name)) kept.push(name);
    }
    if (kept.length === 1) return { type: 'function', function: { name: kept[0] } };
    if ((mode === 'required' || mode === 'any') && kept.length > 0) return 'required';
    return undefined;
  }
  log.warn('coding turn normalized unsupported tool_choice', { tool_choice: type || 'unknown' });
  return undefined;
}

function customInputString(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// OpenClaw 2026.9.5 src/agents/tool-call-shared.ts. A model-supplied tool
// call name longer than this, or outside this charset, is dropped before the
// client ever sees it.
const TOOL_CALL_NAME_MAX_CHARS = 64;
const TOOL_CALL_NAME_RE = /^[A-Za-z0-9_:.-]+$/;
// src/agents/tool-policy-shared.ts. Conflict checks compare these folded
// names, so `Bash` collides with the reserved tool `bash` (aliased to `exec`)
// and `apply-patch` collides with `apply_patch`.
const TOOL_POLICY_ALIASES = new Map([
  ['bash', 'exec'],
  ['apply-patch', 'apply_patch'],
  ['cron', 'automations'],
]);
// Prefix for every client tool. OpenClaw 2026.9.5 POST /v1/chat/completions
// has no field or header that disables the target agent's built-in tools
// (`disableTools` is an internal attempt flag, and the zod request schema
// strips unknown keys). The main agent's reserved names are bash, edit, find,
// grep, ls, read, and write, and its coding profile also registers exec,
// apply_patch, ask_user, and the rest of the core catalog. A stable prefix
// keeps client tools off that set without a fleet or agent-config change.
export const CLIENT_TOOL_NAME_PREFIX = 'client__';
const ALLOWED_DATA_IMAGE = /^data:image\/(?:jpeg|png|gif|webp|heic|heif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_GATEWAY_IMAGES = 8;

function policyToolName(name) {
  const folded = String(name || '')
    .trim()
    .toLowerCase();
  return TOOL_POLICY_ALIASES.get(folded) ?? folded;
}

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

/** A gateway tool name: prefixed, inside the 64-char charset, stable for one original name. */
function fitGatewayToolName(original) {
  const prefixed = `${CLIENT_TOOL_NAME_PREFIX}${original}`;
  if (prefixed.length <= TOOL_CALL_NAME_MAX_CHARS && TOOL_CALL_NAME_RE.test(prefixed))
    return prefixed;
  const sanitized = String(original).replace(/[^A-Za-z0-9_:.-]/g, '_');
  const suffix = `_${shortHash(original)}`;
  const room = TOOL_CALL_NAME_MAX_CHARS - CLIENT_TOOL_NAME_PREFIX.length - suffix.length;
  const stem = sanitized.slice(0, Math.max(0, room)).replace(/^[_\-.]+|[_\-.]+$/g, '');
  return `${CLIENT_TOOL_NAME_PREFIX}${stem}${suffix}`;
}

/**
 * original name -> gateway name, and the reverse. Sibling tools that fold to
 * the same policy name (Bash and bash) get distinct gateway names.
 */
function assignGatewayToolNames(originalNames) {
  const forward = new Map();
  const reverse = new Map();
  const used = new Set();
  for (const original of originalNames) {
    let gateway = fitGatewayToolName(original);
    if (used.has(policyToolName(gateway)) || reverse.has(gateway)) {
      const suffix = `_${shortHash(original)}`;
      gateway = `${gateway.slice(0, TOOL_CALL_NAME_MAX_CHARS - suffix.length)}${suffix}`;
      let n = 2;
      while (used.has(policyToolName(gateway)) || reverse.has(gateway)) {
        const extra = `_${n}`;
        gateway = `${gateway.slice(0, TOOL_CALL_NAME_MAX_CHARS - extra.length)}${extra}`;
        n += 1;
      }
    }
    used.add(policyToolName(gateway));
    forward.set(original, gateway);
    reverse.set(gateway, original);
  }
  return { forward, reverse };
}

function gatewayCallName(name, forward, reverse) {
  if (!name) return name;
  if (forward.has(name)) return forward.get(name);
  if (reverse.has(name)) return name;
  return name;
}

function dataImageUrl(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url || url.length > 300_000 || !ALLOWED_DATA_IMAGE.test(url)) return '';
  return url;
}

/**
 * OpenClaw reads image_url only from the latest user message, and only as a
 * base64 data URI. A remote URL, or a ninth image, rejects the whole request
 * with "Invalid image_url content" / "Too many image_url parts". Those parts
 * become text so the turn still has a user message.
 */
function contentForGateway(content) {
  if (!Array.isArray(content)) return content;
  let dropped = false;
  let images = 0;
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object' || Array.isArray(part) || part.type !== 'image_url') {
      parts.push(part);
      continue;
    }
    const raw = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
    const url = dataImageUrl(raw);
    if (url && images < MAX_GATEWAY_IMAGES) {
      images += 1;
      parts.push({ type: 'image_url', image_url: { url } });
    } else {
      dropped = true;
    }
  }
  if (!dropped && parts.length === content.length) return content;
  const hasText = parts.some(
    (part) =>
      typeof part === 'string' ||
      part?.type === 'text' ||
      part?.type === 'input_text' ||
      typeof part?.text === 'string',
  );
  if (dropped && !hasText) parts.push({ type: 'text', text: '[image]' });
  if (!parts.length) return dropped ? '[image]' : '';
  return parts;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return customInputString(content);
}

/** A custom tool call the coder sent, rewritten as the function call the gateway recorded. */
function functionCallFromCustom(call, customNames) {
  if (!isPlainObject(call) || call.type !== 'custom' || !isPlainObject(call.custom)) return call;
  const name = trimmedName(call.custom.name);
  if (!name || !customNames.has(name)) return call;
  return {
    ...(call.id != null ? { id: call.id } : {}),
    type: 'function',
    function: { name, arguments: JSON.stringify({ input: customInputString(call.custom.input) }) },
  };
}

function namedToolCall(call, customNames, forward, reverse) {
  const rewritten = functionCallFromCustom(call, customNames);
  if (!isPlainObject(rewritten) || !isPlainObject(rewritten.function)) return rewritten;
  const name = trimmedName(rewritten.function.name);
  const gateway = gatewayCallName(name, forward, reverse);
  if (!gateway || gateway === name) return rewritten;
  return { ...rewritten, function: { ...rewritten.function, name: gateway } };
}

/**
 * Assistant tool_calls in a follow-up use the gateway names, so they match
 * the namespaced tool list. Tool results stay role `tool` with tool_call_id
 * and a string body: OpenClaw drops a result whose content does not yield
 * text, and then the turn can fail with "Missing user message".
 */
function messagesForGateway(messages, customNames, forward, reverse) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((message) => {
    if (!isPlainObject(message)) return message;
    let next = message;
    const edit = () => {
      if (next === message) next = { ...message };
      return next;
    };
    if (Array.isArray(message.tool_calls)) {
      let callsChanged = false;
      const toolCalls = message.tool_calls.map((call) => {
        const rewritten = namedToolCall(call, customNames, forward, reverse);
        if (rewritten !== call) callsChanged = true;
        return rewritten;
      });
      if (callsChanged) edit().tool_calls = toolCalls;
    }
    const role = message.role;
    if ((role === 'tool' || role === 'function') && typeof message.name === 'string') {
      const gateway = gatewayCallName(trimmedName(message.name), forward, reverse);
      if (gateway && gateway !== message.name) edit().name = gateway;
    }
    if (role === 'tool' || role === 'function') {
      const text = toolResultText(message.content);
      if (text !== message.content) edit().content = text;
    } else if (Array.isArray(message.content)) {
      const content = contentForGateway(message.content);
      if (content !== message.content) edit().content = content;
    }
    if (next !== message) changed = true;
    return next;
  });
  return changed ? out : messages;
}

function toolChoiceForGateway(choice, forward, reverse) {
  if (!isPlainObject(choice) || choice.type !== 'function') return choice;
  const name = trimmedName(choice.function?.name);
  const gateway = gatewayCallName(name, forward, reverse);
  if (!gateway || gateway === name) return choice;
  return { type: 'function', function: { name: gateway } };
}

/**
 * Tools and tool_choice in the shape OpenClaw 2026.9.5 accepts.
 * `customNames` are freeform tools whose calls are mapped back to
 * `{type:"custom", custom:{name, input}}` on the way to the coder.
 */
export function normalizeGatewayCoding({ messages, tools, toolChoice } = {}) {
  const projected = [];
  const customNames = new Set();
  const names = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    const result = projectTool(tool);
    if (!result.tool) {
      warnDropped(tool, result.drop || 'invalid');
      continue;
    }
    const name = result.tool.function.name;
    if (names.has(name)) {
      log.warn('coding turn dropped duplicate tool name', { name });
      continue;
    }
    names.add(name);
    if (result.custom) customNames.add(name);
    projected.push(result.tool);
  }
  const { forward, reverse } = assignGatewayToolNames(projected.map((tool) => tool.function.name));
  for (const tool of projected) tool.function.name = forward.get(tool.function.name);
  return {
    messages: messagesForGateway(messages, customNames, forward, reverse),
    tools: projected,
    toolChoice: toolChoiceForGateway(normalizeToolChoice(toolChoice, names), forward, reverse),
    customNames,
    gatewayToolNames: reverse,
  };
}

export function codingBodyFromNormalized(normalized, agent = resolveCodingGatewayAgent()) {
  return {
    model: `openclaw/${agent}`,
    modelFallbacksOverride: [CODING_SUBSCRIPTION_CHAIN[1]],
    agentId: agent,
    deliver: false,
    stream: false,
    messages: normalized.messages,
    ...(normalized.tools.length ? { tools: normalized.tools } : {}),
    ...(normalized.toolChoice != null ? { tool_choice: normalized.toolChoice } : {}),
  };
}

/**
 * What the hub gateway is asked to run. The chain is fixed here, not taken from the caller.
 *
 * OpenClaw 2026.9.5 `POST /v1/chat/completions` treats `model` as the agent
 * target (`openclaw`, `openclaw/default`, or `openclaw/<agentId>`). The
 * subscription chain is that agent's backend, sent as `x-openclaw-model`
 * from GatewayCodingTurn.run. A provider id in `model` is rejected.
 *
 * `agentId` and `modelFallbacksOverride` are not documented fields on that
 * endpoint. The zod request schema strips unknown keys instead of rejecting
 * them, so both stay. `parallel_tool_calls` is one of those stripped keys.
 * It is not forwarded. `strict` is forwarded only when it is a boolean,
 * which is the only value `extractClientToolsFromChatRequest` keeps.
 *
 * Claude Code 2.1.278 (the runner's coder) sends Anthropic client tools
 * `{name, description, input_schema}` with no `type`, and can send the
 * server tool `{type:"web_search_20250305"}` plus `tool_choice`
 * `{type:"auto"}` or `{type:"tool", name}`. Those are rejected with
 * "only function tools are supported" or "tool_choice auto is not supported".
 * Responses-API flat functions and custom tools such as apply_patch are
 * converted here too, because the runner proxy forwards the tools array unchanged.
 *
 * Client tool names are prefixed (`client__`, or a hashed form when the
 * prefixed name would miss the 64-character charset). A built-in with the
 * same name otherwise aborts the turn with `client tool name conflict`
 * before any provider fetch. The coder agent's deny list removes those
 * built-ins; the prefix stays so a name still cannot collide. The prefix
 * is removed on the tool_calls returned to the coder. Follow-up
 * assistant tool_calls are prefixed again from the original names the coder
 * sends back. Sampling fields (`max_tokens`, `temperature`, `stop`, and the
 * rest) are not copied: OpenClaw rejects an out-of-range value, and this
 * turn does not need them. `stream` stays false so a tool call comes back
 * as one `finish_reason: "tool_calls"` message rather than SSE deltas.
 */
export function gatewayCodingBody({ messages, tools, toolChoice } = {}) {
  return codingBodyFromNormalized(normalizeGatewayCoding({ messages, tools, toolChoice }));
}

function customInputFromArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed) && typeof parsed.input === 'string') return parsed.input;
    } catch {
      /* the raw string is the tool input */
    }
    return raw;
  }
  if (isPlainObject(raw) && typeof raw.input === 'string') return raw.input;
  return customInputString(raw);
}

/**
 * Map a gateway function call for a freeform tool back to the custom call
 * the coder sent. Other calls stay chat-completions function calls, which
 * the runner's Anthropic adapter turns into tool_use.
 */
/** Map gateway tool names on a completion back to the names the coder sent. */
export function restoreCoderToolNames(toolCalls, gatewayToolNames) {
  if (!Array.isArray(toolCalls) || !gatewayToolNames || gatewayToolNames.size === 0)
    return toolCalls;
  return toolCalls.map((call) => {
    if (!isPlainObject(call) || !isPlainObject(call.function)) return call;
    const name = trimmedName(call.function.name);
    const original = name ? gatewayToolNames.get(name) : '';
    if (!original || original === name) return call;
    return { ...call, function: { ...call.function, name: original } };
  });
}

export function restoreCoderToolCalls(toolCalls, customNames) {
  if (!Array.isArray(toolCalls) || !customNames || customNames.size === 0) return toolCalls;
  return toolCalls.map((call) => {
    if (!isPlainObject(call) || !isPlainObject(call.function)) return call;
    const name = trimmedName(call.function.name);
    if (!name || !customNames.has(name)) return call;
    return {
      ...(call.id != null ? { id: call.id } : {}),
      type: 'custom',
      custom: { name, input: customInputFromArguments(call.function.arguments) },
    };
  });
}

function messageFrom(payload) {
  const choice = payload?.choices?.[0];
  const fromChoice = choice?.message;
  if (fromChoice && typeof fromChoice === 'object') {
    const message = {
      role: 'assistant',
      content: typeof fromChoice.content === 'string' ? fromChoice.content : '',
    };
    if (Array.isArray(fromChoice.tool_calls)) message.tool_calls = fromChoice.tool_calls;
    return {
      message,
      finish_reason: choice.finish_reason || (message.tool_calls ? 'tool_calls' : 'stop'),
    };
  }
  const text =
    typeof payload?.reply === 'string'
      ? payload.reply
      : typeof payload?.result?.reply === 'string'
        ? payload.result.reply
        : typeof payload?.result?.payloads?.[0]?.text === 'string'
          ? payload.result.payloads[0].text
          : '';
  return { message: { role: 'assistant', content: text }, finish_reason: 'stop' };
}

/** A non-negative safe integer, or null when the gateway count is absent or invalid. */
function nonNegativeTokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Token counts the gateway reported. Cost is not here: a coding turn stays on
 * the subscription sign-ins, so the run record marks cost unknown. No other
 * gateway field is copied.
 */
export function codingTurnUsage(payload) {
  const usage = payload?.usage;
  const source = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : {};
  const promptTokens =
    nonNegativeTokenCount(source.prompt_tokens) ?? nonNegativeTokenCount(source.input_tokens);
  const completionTokens =
    nonNegativeTokenCount(source.completion_tokens) ?? nonNegativeTokenCount(source.output_tokens);
  const explicitTotal =
    source.total_tokens !== undefined && source.total_tokens !== null
      ? nonNegativeTokenCount(source.total_tokens)
      : undefined;
  const totalTokens =
    explicitTotal !== undefined
      ? explicitTotal
      : promptTokens != null && completionTokens != null
        ? promptTokens + completionTokens
        : null;
  const out = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
  const promptDetails =
    source.prompt_tokens_details && typeof source.prompt_tokens_details === 'object'
      ? source.prompt_tokens_details
      : null;
  const cacheRead =
    nonNegativeTokenCount(source.cache_read_input_tokens) ??
    nonNegativeTokenCount(source.cache_read_tokens) ??
    nonNegativeTokenCount(promptDetails?.cached_tokens);
  const cacheWrite =
    nonNegativeTokenCount(source.cache_creation_input_tokens) ??
    nonNegativeTokenCount(source.cache_write_input_tokens) ??
    nonNegativeTokenCount(source.cache_write_tokens);
  if (cacheRead != null) out.cache_read_input_tokens = cacheRead;
  if (cacheWrite != null) out.cache_creation_input_tokens = cacheWrite;
  return out;
}

/** Assistant message only. Drops every other gateway field. Preserves resolved failover model when present. */
export function publicCodingTurn(payload, token = '') {
  if (containsCredential(payload, token))
    throw new HttpError(502, 'coding turn refused: result would include a credential');
  const { message, finish_reason: finishReason } = messageFrom(payload);
  if (containsCredential(message, token))
    throw new HttpError(502, 'coding turn refused: result would include a credential');
  const rawModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
  const model =
    rawModel && !/^openclaw(?:\/|$)/i.test(rawModel) ? rawModel : CODING_SUBSCRIPTION_CHAIN[0];
  return {
    id: 'coding-turn',
    object: 'chat.completion',
    model,
    chain: [...CODING_SUBSCRIPTION_CHAIN],
    choices: [{ index: 0, finish_reason: finishReason, message }],
  };
}

export class GatewayCodingTurn {
  constructor({
    url,
    token,
    fetchImpl = deadlineFetch,
    timeoutMs = DEFAULT_CODING_TURN_TIMEOUT_MS,
  } = {}) {
    this.url = String(url || '').replace(/\/$/, '');
    this.token = String(token || '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get enabled() {
    return Boolean(this.url && this.token);
  }

  async run({ messages, tools, toolChoice, backend, fallbacks } = {}) {
    if (!this.enabled) throw new HttpError(503, 'hub gateway coding turn is not configured');
    const normalized = normalizeGatewayCoding({ messages, tools, toolChoice });
    const body = codingBodyFromNormalized(normalized);
    const primary =
      backend == null || backend === '' ? CODING_SUBSCRIPTION_CHAIN[0] : String(backend).trim();
    const rest = Array.isArray(fallbacks)
      ? fallbacks.map((ref) => String(ref || '').trim()).filter(isGatewaySubscriptionRef)
      : [CODING_SUBSCRIPTION_CHAIN[1]];
    if (!isGatewaySubscriptionRef(primary))
      throw new HttpError(500, 'coding turn chain is misconfigured');
    body.modelFallbacksOverride = rest;
    if (
      isForbiddenCodingModel(body.model) ||
      isForbiddenCodingModel(primary) ||
      rest.some(isForbiddenCodingModel)
    ) {
      throw new HttpError(500, 'coding turn chain is misconfigured');
    }
    let res;
    let text = '';
    try {
      res = await this.fetch(`${this.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          // OpenClaw 2026.9.5 resolveOpenAiCompatModelOverride reads this on
          // /v1/chat/completions and uses it as the agent's backend model.
          'x-openclaw-model': primary,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, codingTurnFailureMessage(err, this.token));
    }
    if (text.includes(this.token))
      throw new HttpError(502, 'coding turn refused: result would include a credential');
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok || !json) throw new HttpError(502, codingTurnFailureMessage(text, this.token));
    const published = publicCodingTurn(json, this.token);
    // Keep the model the gateway actually ran. A failover off the claimed
    // primary is what review independence reads. An openclaw echo is not that.
    const reported = typeof json?.model === 'string' ? json.model.trim() : '';
    const completion = {
      ...published,
      model: reported && !/^openclaw(?:\/|$)/i.test(reported) ? reported : primary,
      chain: [primary, ...rest],
      auth: 'gateway-oauth',
      billing: 'subscription',
      apiCharge: false,
      usage: codingTurnUsage(json),
    };
    const message = completion.choices[0]?.message;
    if (message && Array.isArray(message.tool_calls)) {
      message.tool_calls = restoreCoderToolNames(message.tool_calls, normalized.gatewayToolNames);
      if (normalized.customNames.size)
        message.tool_calls = restoreCoderToolCalls(message.tool_calls, normalized.customNames);
    }
    return completion;
  }
}
