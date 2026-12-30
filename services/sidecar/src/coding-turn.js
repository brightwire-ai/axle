// Spoke coding turn. The runner has no subscription credential.
// This process calls the local gateway, which holds the OAuth profile, and
// names the signed-in subscription model. A LiteLLM alias is not a substitute:
// the same model id on the proxy bills an API key.
//
// The route admits only the runner bootstrap token the Control API already
// issued for one live job (`axr_<id prefix>_…`). It asks the Control API to
// resolve that token, then checks the job's slug and that the job is a
// running llm runner. A missing, wrong, or cross-tenant token never reaches
// the gateway.
//
// This route runs only the subscription chain stored on the job at claim.
// A LiteLLM claim (coder, review, or max), a job with no task.billing, and a
// subscription claim with no stored chain return 409. Live auth status is
// not read, and the gateway is not called. This path does not call LiteLLM.

export const GATEWAY_SUBSCRIPTION_REF = /^(?:xai|openai)\/[A-Za-z0-9._:-]+$/;
// Same prefix GatewayCodingTurn applies before a client tool reaches OpenClaw.
const CLIENT_TOOL_NAME_PREFIX = 'client__';
const TOOL_CALL_NAME_RE = /^[A-Za-z0-9_:.-]+$/;
const CODING_AGENT_MODEL = /^openclaw\/[a-z][a-z0-9-]{0,30}$/;
const RUNNER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Same shape as mintRunnerBootstrapToken: axr_<first 8 of the runner id>_<43 base64url chars>.
const RUNNER_BOOTSTRAP_RE = /^axr_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;
// Same credential keys as services/control-api/src/coding-turn.js, tokenized by
// word boundary so camelCase, hyphenated, prefixed, suffixed, and plural
// credential keys fail closed while benign token-usage counters pass through.
const ALWAYS_CREDENTIAL_WORD = new Set([
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'credential',
  'credentials',
  'authorization',
  'apikey',
  'apikeys',
  'privatekey',
  'passphrase',
  'bearer',
  'cookie',
  'cookies',
  'jwt',
  'oauth',
  'auth',
  'authprofile',
  'reveal',
]);
const BENIGN_TOKEN_USAGE_WORDS = new Set([
  'prompt',
  'completion',
  'total',
  'cached',
  'cache',
  'input',
  'output',
  'reasoning',
  'audio',
  'prediction',
  'accepted',
  'rejected',
  'details',
  'max',
  'min',
  'count',
  'counts',
  'used',
  'usage',
  'limit',
  'limits',
  'budget',
  'per',
  'second',
  'rate',
  'num',
  'read',
  'creation',
  'text',
  'image',
  'video',
  'thought',
  'thoughts',
  'billable',
  'billed',
  'context',
  'window',
  'remaining',
]);
const KEY_CREDENTIAL_PREFIX = new Set([
  'api',
  'secret',
  'private',
  'access',
  'auth',
  'signing',
  'master',
  'encryption',
  'webhook',
  'session',
  'client',
  'consumer',
  'gateway',
  'bearer',
  'oauth',
  'app',
  'bot',
  'github',
  'gh',
  'service',
  'bootstrap',
]);
const CREDENTIAL_COMPOUND_RE =
  /(?:secret|password|passwd|credential|apikey|privatekey|authprofile|authorization)/;

function tokenizeKeyWords(key) {
  return String(key || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isCredentialKey(key) {
  const words = tokenizeKeyWords(key);
  if (!words.length) return false;
  if (words.some((w) => ALWAYS_CREDENTIAL_WORD.has(w))) return true;
  if (words.includes('token') || words.includes('tokens')) {
    const otherWords = words.filter((w) => w !== 'token' && w !== 'tokens');
    if (!(otherWords.length > 0 && otherWords.every((w) => BENIGN_TOKEN_USAGE_WORDS.has(w)))) {
      return true;
    }
  }
  for (let i = 0; i < words.length - 1; i++) {
    if (
      KEY_CREDENTIAL_PREFIX.has(words[i]) &&
      (words[i + 1] === 'key' || words[i + 1] === 'keys')
    ) {
      return true;
    }
  }
  return CREDENTIAL_COMPOUND_RE.test(words.join(''));
}

export function isGatewaySubscriptionRef(ref) {
  return GATEWAY_SUBSCRIPTION_REF.test(String(ref || '').trim());
}

function headerValue(headers, name) {
  const value = headers?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

/** Bearer token, or '' when the header is missing or not a single bearer token. */
export function codingTurnCredential(headers) {
  const match = /^Bearer\s+([A-Za-z0-9\-._~+/=]+)\s*$/.exec(headerValue(headers, 'authorization'));
  return match ? match[1] : '';
}

/**
 * True when `token` is a runner bootstrap token minted for this runner id.
 * The prefix is the id's first 8 hex characters, matching the Control API mint.
 */
export function isRunnerBootstrap(token) {
  return RUNNER_BOOTSTRAP_RE.test(String(token || ''));
}

export function runnerBootstrapFor(token, runnerId) {
  const id = String(runnerId || '');
  if (!RUNNER_ID_RE.test(id)) return false;
  const match = RUNNER_BOOTSTRAP_RE.exec(String(token || ''));
  return Boolean(match && match[1] === id.slice(0, 8));
}

/**
 * Admit a caller for this spoke and this coding job.
 * Returns null when the Control API resolves the bootstrap token to a running
 * llm job on `expectedSlug`. Otherwise a 401 or 403 and the gateway is not called.
 */
export async function authorizeCodingTurn({ headers, expectedSlug, verify } = {}) {
  const token = codingTurnCredential(headers);
  const slug = headerValue(headers, 'x-axle-tenant');
  const runnerId = headerValue(headers, 'x-axle-runner');
  if (!token) return { status: 401, body: { error: 'coding turn credential required' } };
  if (!expectedSlug || slug !== expectedSlug)
    return { status: 403, body: { error: 'coding turn is for this spoke only' } };
  if (!isRunnerBootstrap(token))
    return { status: 401, body: { error: 'coding turn credential refused' } };
  if (!runnerBootstrapFor(token, runnerId))
    return { status: 403, body: { error: 'coding turn credential is not this job' } };
  if (typeof verify !== 'function')
    return { status: 401, body: { error: 'coding turn credential refused' } };
  let runner;
  try {
    runner = await verify({ token, runnerId });
  } catch (err) {
    const status = err?.status === 403 ? 403 : 401;
    return {
      status,
      body: {
        error: status === 403 ? 'coding turn is not this job' : 'coding turn credential refused',
      },
    };
  }
  if (
    !runner ||
    runner.id !== runnerId ||
    runner.slug !== expectedSlug ||
    runner.status !== 'running' ||
    runner.task?.kind !== 'llm'
  )
    return { status: 403, body: { error: 'coding turn is not this job' } };
  return null;
}

/**
 * Resolve a presented runner bootstrap token through the Control API.
 * GET /api/runners/:id accepts that token only for its own runner. The returned
 * record is reduced to the fields the admission check needs.
 */
export async function verifyRunnerWithControlApi({
  baseUrl,
  fetchImpl = globalThis.fetch,
  token,
  runnerId,
  timeoutMs = 10_000,
} = {}) {
  const root = String(baseUrl || '').replace(/\/$/, '');
  if (!root) {
    const err = new Error('refused');
    err.status = 401;
    throw err;
  }
  const res = await fetchImpl(`${root}/api/runners/${encodeURIComponent(runnerId)}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error('refused');
    err.status = res.status === 403 || res.status === 404 ? 403 : 401;
    throw err;
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!json || typeof json !== 'object') {
    const err = new Error('refused');
    err.status = 401;
    throw err;
  }
  const task = json.task && typeof json.task === 'object' ? json.task : null;
  return {
    id: json.id,
    slug: json.slug,
    status: json.status,
    task: task ? { kind: task.kind, billing: storedBilling(task.billing) } : null,
  };
}

/** Subscription chain stored on the job at claim. Not a header the runner can rewrite. */
export function storedSubscriptionChain(runner) {
  const billing = runner?.task?.billing;
  if (billing?.route !== 'subscription') return null;
  const chain = Array.isArray(billing.chain)
    ? billing.chain.map((ref) => String(ref || '').trim()).filter(Boolean)
    : [];
  const model = typeof billing.model === 'string' ? billing.model.trim() : '';
  const refs = chain.length ? chain : model ? [model] : [];
  if (!refs.length || !refs.every((ref) => isGatewaySubscriptionRef(ref))) return null;
  if (model && refs[0] !== model) return null;
  return refs;
}

function storedBilling(billing) {
  if (!billing || typeof billing !== 'object') return null;
  const chain = Array.isArray(billing.chain)
    ? billing.chain.filter((ref) => typeof ref === 'string')
    : [];
  return {
    route: billing.route === 'subscription' || billing.route === 'litellm' ? billing.route : null,
    model: typeof billing.model === 'string' ? billing.model : null,
    chain,
  };
}

function sameChain(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((ref, index) => ref === right[index])
  );
}

/**
 * Auth, then the body, then the gateway. `readBody` runs only after admission
 * so a refused caller does not spend the subscription or parse the turn.
 */
export async function codingTurnRoute({ headers, readBody, ctx }) {
  let verified = null;
  const denied = await authorizeCodingTurn({
    headers,
    expectedSlug: ctx?.slug,
    verify: async (presented) => {
      const runner = await ctx?.verify?.(presented);
      verified = runner;
      return runner;
    },
  });
  if (denied) return denied;
  // The runner holds the bootstrap token, so a chain header is not a claim.
  // The chain is the one Control API stored on the job. A different ref is refused.
  const headerChain = claimedSubscriptionChain(headers);
  if (headerChain?.error) return { status: 400, body: { error: headerChain.error } };
  const stored = storedSubscriptionChain(verified);
  if (headerChain?.chain && !sameChain(headerChain.chain, stored || [])) {
    return { status: 403, body: { error: 'coding turn chain is not this job' } };
  }
  // Omitting the chain headers is not permission to recompute a subscription
  // from live auth status. Only a verified stored subscription chain proceeds.
  if (!stored) {
    return { status: 409, body: { error: 'coding turn requires a claimed subscription' } };
  }
  let body;
  try {
    body = await readBody();
  } catch (err) {
    const status = Number(err?.status) || 400;
    return {
      status,
      body: {
        error: status === 413 ? 'coding turn body is too large' : 'coding turn body must be JSON',
      },
    };
  }
  return handleCodingTurn(body, {
    ...ctx,
    claimedChain: stored,
    gatewayToolNames: toolNameHeader(headers),
    customNames: customNameHeader(headers),
  });
}

/** Gateway name -> coder name, only for names this request's tool list actually sent. */
function toolNameMap(body, headerMap) {
  const listed = new Set();
  for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
    const name = tool?.function?.name;
    if (typeof name === 'string' && name) listed.add(name);
  }
  const reverse = new Map();
  for (const name of listed) {
    if (!name.startsWith(CLIENT_TOOL_NAME_PREFIX)) continue;
    const original = name.slice(CLIENT_TOOL_NAME_PREFIX.length);
    if (
      original &&
      TOOL_CALL_NAME_RE.test(original) &&
      `${CLIENT_TOOL_NAME_PREFIX}${original}` === name
    )
      reverse.set(name, original);
  }
  if (headerMap instanceof Map) {
    for (const [gateway, original] of headerMap) {
      if (reverse.has(gateway) || !listed.has(gateway)) continue;
      if (typeof original !== 'string' || !TOOL_CALL_NAME_RE.test(original)) continue;
      reverse.set(gateway, original);
    }
  }
  return reverse;
}

function toolNameHeader(headers) {
  const raw = headerValue(headers, 'x-axle-tool-names');
  if (!raw || raw.length > 8000) return null;
  try {
    const pairs = JSON.parse(raw);
    if (!Array.isArray(pairs)) return null;
    const map = new Map();
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [gateway, original] = pair;
      if (typeof gateway !== 'string' || typeof original !== 'string') continue;
      map.set(gateway, original);
    }
    return map;
  } catch {
    return null;
  }
}

function customNameHeader(headers) {
  const raw = headerValue(headers, 'x-axle-custom-tools');
  if (!raw || raw.length > 4000) return null;
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => TOOL_CALL_NAME_RE.test(name));
  return names.length ? new Set(names) : null;
}

/** Map gateway tool names back to the names the coder sent. Same rule as GatewayCodingTurn. */
export function restoreCoderToolNames(toolCalls, gatewayToolNames) {
  if (!Array.isArray(toolCalls) || !gatewayToolNames || gatewayToolNames.size === 0)
    return toolCalls;
  return toolCalls.map((call) => {
    if (!call || typeof call !== 'object' || !call.function || typeof call.function !== 'object')
      return call;
    const name = typeof call.function.name === 'string' ? call.function.name.trim() : '';
    const original = name ? gatewayToolNames.get(name) : '';
    if (!original || original === name) return call;
    return { ...call, function: { ...call.function, name: original } };
  });
}

function customInputFromArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.input === 'string')
        return parsed.input;
    } catch {
      /* the raw string is the tool input */
    }
    return raw;
  }
  if (raw && typeof raw === 'object' && typeof raw.input === 'string') return raw.input;
  return raw == null ? '' : String(raw);
}

function restoreCoderToolCalls(toolCalls, customNames) {
  if (!Array.isArray(toolCalls) || !customNames || customNames.size === 0) return toolCalls;
  return toolCalls.map((call) => {
    if (!call || typeof call !== 'object' || !call.function || typeof call.function !== 'object')
      return call;
    const name = typeof call.function.name === 'string' ? call.function.name.trim() : '';
    if (!name || !customNames.has(name)) return call;
    return {
      ...(call.id != null ? { id: call.id } : {}),
      type: 'custom',
      custom: { name, input: customInputFromArguments(call.function.arguments) },
    };
  });
}

function codingTurnUsage(payload) {
  const usage = payload?.usage;
  const source = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : {};
  const count = (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const out = {
    prompt_tokens: count(source.prompt_tokens),
    completion_tokens: count(source.completion_tokens),
    total_tokens: count(source.total_tokens),
  };
  const promptDetails =
    source.prompt_tokens_details && typeof source.prompt_tokens_details === 'object'
      ? source.prompt_tokens_details
      : null;
  const cacheRead =
    count(source.cache_read_input_tokens) ??
    count(source.cache_read_tokens) ??
    count(promptDetails?.cached_tokens);
  const cacheWrite =
    count(source.cache_creation_input_tokens) ??
    count(source.cache_write_input_tokens) ??
    count(source.cache_write_tokens);
  if (cacheRead != null) out.cache_read_input_tokens = cacheRead;
  if (cacheWrite != null) out.cache_creation_input_tokens = cacheWrite;
  return out;
}

// Vendor prefixes need a minimum token length so prose such as `hf_` or
// `npm_config_registry` is not treated as a credential.
const SECRET_VALUE_TEST_RE =
  /\b(?:(?:sk-|axr_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|ya29\.)[A-Za-z0-9._~+/=-]+|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_.-]{8,}|(?:npm|hf)_[A-Za-z0-9]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16,}|(?:xai|pplx)-[A-Za-z0-9]{16,}|r8_[A-Za-z0-9]{16,})/;
const JWT_TEST_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/;
const AUTH_SCHEME_TEST_RE = /\b(?:Bearer|Basic)\s+\S+/i;

function hasCredentialAssignment(text) {
  const re = new RegExp(KEY_ASSIGN_HEAD_RE.source, 'g');
  let match = re.exec(text);
  while (match !== null) {
    const [, , quotedKey, bareKey] = match;
    const key = quotedKey || bareKey;
    if (isCredentialKey(key)) {
      const rest = text.slice(match.index + match[0].length);
      if (/\S/.test(rest)) return true;
    }
    match = re.exec(text);
  }
  return false;
}

// Fail closed for every non-empty configured token: match as a substring
// regardless of length so short secrets cannot leak inside longer words.
function includesConfiguredToken(text, token) {
  return typeof token === 'string' && token.length > 0 && text.includes(token);
}

// Same exact credential keys as services/control-api/src/coding-turn.js
// (CREDENTIAL_KEY) and services/runner/src/coding-turn.mjs. Keep those files
// in sync. Request admission matches only these keys, not the response-side
// tokenizer in isCredentialKey.
const REQUEST_CREDENTIAL_KEY =
  /^(?:access_token|refresh_token|id_token|api_key|apikey|authorization|auth_token|oauth_token|auth_profile|authprofile|client_secret|private_key|reveal)$/i;
const REQUEST_PATH_MAX = 120;
const REQUEST_PATH_UNSAFE_RE = /[^A-Za-z0-9_.[\]-]/g;

function sanitizeRequestPath(path, gatewayToken = '') {
  const sanitized = String(path || '')
    .replace(REQUEST_PATH_UNSAFE_RE, '_')
    .slice(0, REQUEST_PATH_MAX);
  return includesConfiguredToken(sanitized, gatewayToken) ? '[redacted]' : sanitized;
}

function appendRequestPath(path, key, gatewayToken = '') {
  if (typeof key === 'number') return sanitizeRequestPath(`${path}[${key}]`, gatewayToken);
  const raw = String(key);
  const safe = raw.replace(REQUEST_PATH_UNSAFE_RE, '_');
  const segment =
    includesConfiguredToken(raw, gatewayToken) || includesConfiguredToken(safe, gatewayToken)
      ? '[redacted]'
      : safe;
  return sanitizeRequestPath(path ? `${path}.${segment}` : segment, gatewayToken);
}

/**
 * Request admission: an exact credential key, or the configured gateway token
 * as a substring of a string value or object key. Prose and value heuristics
 * stay on the response path. Returns null, or { reason, path? }. Never
 * includes a string value or a key that contains the gateway token.
 */
function requestCredentialReason(body, gatewayToken) {
  const seen = new Set();
  let tokenInKey = false;
  const walk = (value, path) => {
    if (typeof value === 'string') {
      return includesConfiguredToken(value, gatewayToken) ? { reason: 'configured_token' } : null;
    }
    if (!value || typeof value !== 'object') return null;
    if (seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const found = walk(value[i], appendRequestPath(path, i, gatewayToken));
        if (found) return found;
      }
      return null;
    }
    for (const [key, child] of Object.entries(value)) {
      if (includesConfiguredToken(key, gatewayToken)) tokenInKey = true;
      const childPath = appendRequestPath(path, key, gatewayToken);
      if (REQUEST_CREDENTIAL_KEY.test(key)) return { reason: 'request_key', path: childPath };
      const found = walk(child, childPath);
      if (found) return found;
    }
    return null;
  };
  const found = walk(body, '');
  if (found) return found;
  return tokenInKey ? { reason: 'configured_token' } : null;
}

// JSON \\uXXXX escapes can hide a credential key or value from the literal
// checks (for example in truncated JSON that never parses). Decode them for
// detection; callers fail closed rather than returning the escaped form.
function decodeJsonUnicodeEscapes(text) {
  if (!text.includes('\\u')) return text;
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function hasLiteralCredentialValue(text, token) {
  return (
    includesConfiguredToken(text, token) ||
    AUTH_SCHEME_TEST_RE.test(text) ||
    SECRET_VALUE_TEST_RE.test(text) ||
    JWT_TEST_RE.test(text) ||
    hasCredentialAssignment(text)
  );
}

function hasCredentialValue(text, token = '') {
  if (hasLiteralCredentialValue(text, token)) return true;
  const decoded = decodeJsonUnicodeEscapes(text);
  return decoded !== text && hasLiteralCredentialValue(decoded, token);
}

function containsCredential(value, token = '') {
  const seen = new Set();
  const walk = (v) => {
    if (typeof v === 'string') return hasCredentialValue(v, token);
    if (!v || typeof v !== 'object') return false;
    if (seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some((item) => walk(item));
    return Object.entries(v).some(([key, child]) => isCredentialKey(key) || walk(child));
  };
  return walk(value);
}

/**
 * The chain claim stored for this job, sent by the Control API. Null when the
 * caller did not name one. An error when the header is present but is not a
 * subscription chain, so the sidecar does not invent a new one.
 */
export function claimedSubscriptionChain(headers) {
  const model = headerValue(headers, 'x-axle-model');
  const raw = headerValue(headers, 'x-axle-chain');
  if (!model && !raw) return null;
  const refs = (raw ? raw.split(',') : [model]).map((ref) => ref.trim()).filter(Boolean);
  if (!refs.length || !refs.every((ref) => isGatewaySubscriptionRef(ref)))
    return { error: 'coding turn chain is not a subscription' };
  if (model && refs[0] !== model) return { error: 'coding turn chain is not a subscription' };
  return { chain: refs };
}

const FAILURE_DETAIL_MAX = 300;
const GENERIC_GATEWAY_ERROR = 'spoke gateway coding turn failed';
const SECRET_VALUE_RE = new RegExp(SECRET_VALUE_TEST_RE.source, 'g');
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const KEY_ASSIGN_HEAD_RE =
  /(?:(\\"|["'])([A-Za-z][A-Za-z0-9_.-]{1,63})\1|\b([A-Za-z][A-Za-z0-9_.-]{1,63}))(\s*[:=]\s*)/g;
const ASSIGN_VALUE_RE =
  /^(?:\\"(?:\\\\.|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'\\\s,;&}\]{[]+)/;

function redactToken(text, token) {
  const needle = typeof token === 'string' ? token : '';
  if (!needle) return text;
  if (needle.length < 4) return text.includes(needle) ? '' : text;
  return text.includes(needle) ? text.split(needle).join('[redacted]') : text;
}

function scrubKeyValueAssignments(text) {
  KEY_ASSIGN_HEAD_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let match = KEY_ASSIGN_HEAD_RE.exec(text);
  while (match !== null) {
    const [, , quotedKey, bareKey] = match;
    const key = quotedKey || bareKey;
    if (isCredentialKey(key)) {
      const valueStart = match.index + match[0].length;
      const valueMatch = ASSIGN_VALUE_RE.exec(text.slice(valueStart));
      if (!valueMatch) return '';
      let valueEnd = valueStart + valueMatch[0].length;
      // An unquoted value may contain spaces; consume it through the next
      // clear delimiter (or the end) so trailing words are not left exposed.
      if (!/^\\?["']/.test(valueMatch[0])) {
        const tail = /^[^,;&}\]]*/.exec(text.slice(valueEnd))[0];
        valueEnd += tail.replace(/\s+$/, '').length;
      }
      out += `${text.slice(cursor, valueStart)}[redacted]`;
      cursor = valueEnd;
      KEY_ASSIGN_HEAD_RE.lastIndex = cursor;
    }
    match = KEY_ASSIGN_HEAD_RE.exec(text);
  }
  return out + text.slice(cursor);
}

function scrubPlainTextCredentials(text) {
  const scrubbed = text
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bBasic\s+\S+/gi, 'Basic [redacted]')
    .replace(SECRET_VALUE_RE, '[redacted]')
    .replace(JWT_RE, '[redacted]');
  return scrubKeyValueAssignments(scrubbed);
}

function hasEmbeddedCredentialJson(text) {
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return false;
  try {
    const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
    return containsCredential(parsed);
  } catch {
    return false;
  }
}

function gatewayFailureDetail(source, token = '') {
  let text = '';
  if (typeof source === 'string') text = source;
  else if (source && typeof source === 'object' && typeof source.message === 'string')
    text = source.message;
  text = text.trim();
  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text);
      if (containsCredential(json)) return '';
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
  if (hasEmbeddedCredentialJson(text)) return '';
  const idle = text.match(/LLM idle timeout \([^)]{1,40}\): [^"]{0,180}/);
  if (idle) text = idle[0].trim();
  text = redactToken(text, token);
  if (!text) return '';
  const decoded = decodeJsonUnicodeEscapes(text);
  if (
    decoded !== text &&
    (hasLiteralCredentialValue(decoded, token) || hasEmbeddedCredentialJson(decoded))
  )
    return '';
  text = scrubPlainTextCredentials(text);
  if (text.length > FAILURE_DETAIL_MAX) text = text.slice(0, FAILURE_DETAIL_MAX);
  return text;
}

function gatewayFailureMessage({ status, source, token = '', fallback = '' } = {}) {
  const prefix = Number.isInteger(status)
    ? `${GENERIC_GATEWAY_ERROR} (HTTP ${status})`
    : GENERIC_GATEWAY_ERROR;
  const detail = gatewayFailureDetail(source, token) || fallback;
  if (!detail || detail === '[redacted]') return prefix;
  const message = `${prefix}: ${detail}`;
  return message.length > FAILURE_DETAIL_MAX ? message.slice(0, FAILURE_DETAIL_MAX) : message;
}

/** One local-gateway completion. `fetchImpl` is injectable. Never calls LiteLLM. */
export async function runSpokeCodingTurn({
  gatewayUrl,
  gatewayToken,
  fetchImpl,
  claimedChain = null,
  body,
  gatewayToolNames = null,
  customNames = null,
  timeoutMs = 600_000,
} = {}) {
  const refused = requestCredentialReason(body, gatewayToken);
  if (refused)
    return {
      status: 400,
      body: {
        error: 'coding turn does not accept or return a credential',
        reason: refused.reason,
        ...(refused.path ? { path: refused.path } : {}),
      },
    };
  // Live auth status is not a claim. A missing chain stays off the gateway.
  const chain = Array.isArray(claimedChain) ? claimedChain : [];
  if (!chain.length || !chain.every((ref) => isGatewaySubscriptionRef(ref))) {
    return { status: 409, body: { error: 'coding turn requires a claimed subscription' } };
  }
  const decision = {
    model: chain[0],
    chain,
    auth: 'gateway-oauth',
    reason: 'claimed',
  };
  const url = `${String(gatewayUrl || '').replace(/\/$/, '')}/v1/chat/completions`;
  const requestedModel = typeof body?.model === 'string' ? body.model.trim() : '';
  const payload = {
    ...(body && typeof body === 'object' ? body : {}),
    model: CODING_AGENT_MODEL.test(requestedModel) ? requestedModel : 'openclaw/coder',
    modelFallbacksOverride: decision.chain.slice(1),
  };
  const chainIsSubscription = decision.chain.every((ref) => isGatewaySubscriptionRef(ref));
  if (String(payload.model).startsWith('litellm/') || !chainIsSubscription)
    return { status: 500, body: { error: 'coding turn chain is misconfigured' } };
  let res;
  let text = '';
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${gatewayToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'x-openclaw-model': decision.model,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    return {
      status: 502,
      body: { error: gatewayFailureMessage({ source: err, token: gatewayToken }) },
    };
  }
  if (res.ok && includesConfiguredToken(text, gatewayToken))
    return {
      status: 502,
      body: { error: 'coding turn refused: result would include a credential' },
    };
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok)
    return {
      status: 502,
      body: {
        error: gatewayFailureMessage({
          status: res.status,
          source: json && containsCredential(json) ? '' : text,
          token: gatewayToken,
        }),
      },
    };
  if (!json)
    return {
      status: 502,
      body: {
        error: gatewayFailureMessage({
          status: res.status,
          source: text,
          token: gatewayToken,
          fallback: 'invalid JSON response',
        }),
      },
    };
  if (containsCredential(json, gatewayToken))
    return { status: 502, body: { error: GENERIC_GATEWAY_ERROR } };
  const choice = json.choices?.[0];
  const message = choice?.message;
  let toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : null;
  if (toolCalls) {
    const names = toolNameMap(body, gatewayToolNames);
    toolCalls = restoreCoderToolNames(toolCalls, names);
    const custom = customNames instanceof Set ? customNames : null;
    if (custom) toolCalls = restoreCoderToolCalls(toolCalls, custom);
  }
  return {
    status: 200,
    body: {
      id: 'coding-turn',
      object: 'chat.completion',
      model: decision.model,
      chain: decision.chain,
      auth: 'gateway-oauth',
      billing: 'subscription',
      apiCharge: false,
      usage: codingTurnUsage(json),
      choices: [
        {
          index: 0,
          finish_reason: choice?.finish_reason || (toolCalls ? 'tool_calls' : 'stop'),
          message: {
            role: 'assistant',
            content: typeof message?.content === 'string' ? message.content : '',
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
        },
      ],
    },
  };
}

/** Run one coding turn on the chain claim stored for this job. Live auth status is not read. */
export async function handleCodingTurn(body, ctx) {
  if (!ctx?.gatewayUrl || !ctx.gatewayToken)
    return { status: 503, body: { error: 'spoke gateway coding turn is not configured' } };
  if (!Array.isArray(ctx.claimedChain) || !ctx.claimedChain.length) {
    return { status: 409, body: { error: 'coding turn requires a claimed subscription' } };
  }
  return runSpokeCodingTurn({
    gatewayUrl: ctx.gatewayUrl,
    gatewayToken: ctx.gatewayToken,
    fetchImpl: ctx.fetchImpl,
    claimedChain: ctx.claimedChain,
    body,
    gatewayToolNames: ctx.gatewayToolNames,
    customNames: ctx.customNames,
    timeoutMs: ctx.timeoutMs,
  });
}
