// Loopback guard for a coder that calls LiteLLM directly (aliases coder,
// reviewer, max). It applies the unavailable-tool guard from coding-turn.mjs to
// chat/completions and messages, and nothing else: no task promotion, no
// exploration nudge or stop, no pace stop, and no change to the model, the
// stream flag, or the tools. Every other request and every response passes
// through. The caller's own Authorization or x-api-key header is forwarded.
// This module does not hold, add, or log a credential.

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {
  rememberDeclaredTools,
  unavailableToolGuard,
  withExplorationNudge,
} from './coding-turn.mjs';
import { prepareCoder } from './llm.mjs';
import { startSpendGate } from './spend-ceiling.mjs';

// Not CODING_ALIASES: that list also selects the subscription gateway path,
// the hub-gateway model id, and the spend rules.
export const DIRECT_LITELLM_ALIASES = Object.freeze([
  'coder',
  'litellm/coder',
  'reviewer',
  'litellm/reviewer',
  'max',
  'litellm/max',
]);

export function isDirectLitellmAlias(model) {
  return DIRECT_LITELLM_ALIASES.includes(
    String(model || '')
      .trim()
      .toLowerCase(),
  );
}

// A body past this size is forwarded without being read as JSON. The direct
// route has no body limit, so the guard does not add one.
export const LITELLM_GUARD_MAX_INSPECT_BYTES = 32 * 1024 * 1024;

const GUARDED_PATH = /^\/(?:v1\/)?(chat\/completions|messages)\/?$/;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function connectionTokens(value) {
  return String(Array.isArray(value) ? value.join(',') : value || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function upstreamHeaders(reqHeaders, target, body) {
  const drop = new Set([...HOP_BY_HOP, ...connectionTokens(reqHeaders.connection)]);
  const headers = {};
  for (const [name, value] of Object.entries(reqHeaders)) {
    if (!drop.has(name)) headers[name] = value;
  }
  headers.host = target.host;
  if (body) headers['content-length'] = String(body.length);
  return headers;
}

function downstreamHeaders(up) {
  const drop = new Set([...HOP_BY_HOP, ...connectionTokens(up.headers.connection)]);
  const raw = [];
  for (let i = 0; i + 1 < up.rawHeaders.length; i += 2) {
    if (!drop.has(up.rawHeaders[i].toLowerCase())) raw.push(up.rawHeaders[i], up.rawHeaders[i + 1]);
  }
  return raw;
}

/**
 * A JSON answer from the guard itself. With `req` still uploading its body the
 * socket cannot serve another request: the answer says `connection: close`,
 * the upload is unpiped, and the request ends once the answer is flushed.
 */
function sendJson(res, status, body, req = null) {
  const data = JSON.stringify(body);
  const cut = Boolean(req) && !req.complete;
  if (cut) {
    req.unpipe();
    res.once('finish', () => req.destroy());
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    ...(cut ? { connection: 'close' } : {}),
  });
  res.end(data);
}

/**
 * Send the request upstream and pipe the answer back as it arrives. `body` is
 * a buffered request body. Without it the request stream is piped, after any
 * `prefix` chunks already read from it.
 */
function forward(req, res, target, { body = null, prefix = null } = {}) {
  const transport = target.protocol === 'https:' ? https : http;
  const basePath = target.pathname.replace(/\/+$/, '');
  return new Promise((resolve) => {
    const out = transport.request({
      protocol: target.protocol,
      hostname: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${basePath}${req.url}`,
      method: req.method,
      headers: upstreamHeaders(req.headers, target, body),
      // A fresh socket per call. A reused socket the upstream already closed
      // would surface as a reset the direct route does not have.
      agent: false,
    });
    out.on('response', (up) => {
      res.writeHead(up.statusCode || 502, up.statusMessage, downstreamHeaders(up));
      res.flushHeaders();
      up.pipe(res);
      // An upstream that drops mid-body is a truncated answer, not a complete one.
      up.on('close', () => {
        if (!up.complete) res.destroy();
      });
    });
    out.on('error', (err) => {
      if (res.destroyed) return;
      // The code only: an error message can name a header or a URL.
      if (!res.headersSent) {
        sendJson(
          res,
          502,
          {
            error: {
              message: `model endpoint did not answer (${String(err?.code || 'request failed')})`,
              type: 'upstream_unreachable',
            },
          },
          req,
        );
      } else {
        res.destroy();
      }
    });
    // The coder went away: stop paying for the completion.
    res.on('close', () => {
      if (!res.writableFinished) out.destroy();
      resolve();
    });
    if (body) {
      out.end(body);
      return;
    }
    // The prefix first, at the pace the upstream takes it. pipe() resumes the
    // request, paused or not, and pauses it again when the upstream is full.
    const pending = [...(prefix || [])];
    const pump = () => {
      while (pending.length) {
        if (!out.write(pending.shift())) return out.once('drain', pump);
      }
      return req.pipe(out);
    };
    pump();
  });
}

/**
 * The whole body, or `overflow` with the chunks read so far and the request
 * paused, or `aborted` when the caller left or the request failed mid-upload.
 */
export function readCapped(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    const done = (result) => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onAbort);
      req.off('close', onAbort);
      resolve(result);
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size <= maxBytes) return;
      req.pause();
      done({ overflow: true, chunks });
    };
    const onEnd = () => done({ overflow: false, buffer: Buffer.concat(chunks) });
    // A caller that left, or a request that failed, mid-upload: 'end' never comes.
    const onAbort = () => done({ aborted: true });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onAbort);
    req.on('close', onAbort);
  });
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.end(events.join(''));
}

/** A completed assistant turn carrying `reason`, in the shape the request asked for. */
function answerStop(res, { anthropic, body, reason }) {
  const model = typeof body.model === 'string' ? body.model : '';
  const stream = body.stream === true;
  const id = randomUUID().replace(/-/g, '');
  if (anthropic) {
    const usage = { input_tokens: 0, output_tokens: 0 };
    const message = {
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      model,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage,
    };
    if (!stream) {
      return sendJson(res, 200, { ...message, content: [{ type: 'text', text: reason }] });
    }
    const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    return sse(res, [
      event('message_start', { message: { ...message, content: [], stop_reason: null } }),
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reason } }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 0 },
      }),
      event('message_stop', {}),
    ]);
  }
  const base = { id: `chatcmpl-${id}`, created: Math.floor(Date.now() / 1000), model };
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (!stream) {
    return sendJson(res, 200, {
      ...base,
      object: 'chat.completion',
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reason } },
      ],
      usage,
    });
  }
  const chunk = (fields) =>
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...fields })}\n\n`;
  return sse(res, [
    chunk({
      choices: [{ index: 0, delta: { role: 'assistant', content: reason }, finish_reason: null }],
    }),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    ...(body.stream_options?.include_usage === true ? [chunk({ choices: [], usage })] : []),
    'data: [DONE]\n\n',
  ]);
}

/**
 * Loopback proxy in front of `upstream` (LiteLLM, or the spend gate). A
 * request whose latest tool call is unavailable gets one reminder appended to
 * its latest tool result. The third call of one unavailable tool with no
 * in-scope work is answered here, the upstream is not called, and
 * `onUnfinishable(reason)` fires once.
 */
export function startLitellmGuard({
  upstream,
  hasWork = null,
  onNudge = null,
  onUnfinishable = null,
  maxInspectBytes = LITELLM_GUARD_MAX_INSPECT_BYTES,
} = {}) {
  const target = new URL(upstream);
  const stats = { forwarded: 0, nudged: 0, stopped: 0 };
  const nudgedTools = new Set();
  let rememberedTools = null;
  let reported = false;
  const observe = (fn, ...args) => {
    try {
      if (typeof fn === 'function') fn(...args);
    } catch {
      /* the model call does not depend on the observer */
    }
  };

  const handle = async (req, res) => {
    const pass = (options) => {
      stats.forwarded += 1;
      return forward(req, res, target, options);
    };
    const pathname = String(req.url || '/').split('?')[0];
    const guarded = req.method === 'POST' ? GUARDED_PATH.exec(pathname) : null;
    if (!guarded || req.headers['content-encoding']) return pass();
    const read = await readCapped(req, maxInspectBytes);
    if (read.aborted) return res.destroy();
    if (read.overflow) return pass({ prefix: read.chunks });
    let verdict = null;
    let body = null;
    try {
      body = JSON.parse(read.buffer.toString('utf8'));
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        verdict = unavailableToolGuard(body, { rememberedTools, hasWork });
        rememberedTools = rememberDeclaredTools(rememberedTools, verdict.declared);
      }
    } catch {
      // Not JSON this guard can read. LiteLLM answers it.
      verdict = null;
    }
    if (verdict?.action === 'stop') {
      stats.stopped += 1;
      if (!reported) {
        reported = true;
        observe(onUnfinishable, verdict.reason);
      }
      return answerStop(res, {
        anthropic: guarded[1] === 'messages',
        body,
        reason: verdict.reason,
      });
    }
    if (verdict?.action !== 'nudge') return pass({ body: read.buffer });
    stats.nudged += 1;
    if (!nudgedTools.has(verdict.tool)) {
      nudgedTools.add(verdict.tool);
      observe(onNudge, null, {
        kind: 'unavailable-tool',
        tool: verdict.tool,
        count: verdict.count,
      });
    }
    const messages = withExplorationNudge(body.messages, verdict.nudge);
    return pass({ body: Buffer.from(JSON.stringify({ ...body, messages })) });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) return res.destroy();
      sendJson(res, 502, { error: { message: 'model guard failed', type: 'guard_error' } }, req);
    });
  });
  // The direct route has no request deadline. requestTimeout defaults to
  // 300_000 and would reset a slow upload; a short keep-alive would reset a
  // coder that reuses its socket between turns.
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
        stats,
        requestTimeout: server.requestTimeout,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            // A coder child that outlived the coder must not hold the run open.
            server.closeAllConnections();
          }),
      });
    });
  });
}

/**
 * The model route for one coder run and the coder prepared against it:
 * coder -> guard (direct aliases) -> spend gate (when on) -> LiteLLM. The
 * coder's env and config get the outermost URL. `claim.llm.baseUrl` is not
 * changed, so spend reads keep using LiteLLM. A failure at any step closes
 * what was already opened. `close()` closes both proxies.
 */
export async function prepareCoderRoute({
  claim,
  prepare = {},
  gate = null,
  guard = null,
  startGate = startSpendGate,
  startGuard = startLitellmGuard,
  prepareImpl = prepareCoder,
} = {}) {
  const opened = [];
  const close = async () => {
    for (const proxy of opened.splice(0).reverse()) {
      try {
        await proxy.close();
      } catch {
        /* closing the next proxy matters more */
      }
    }
  };
  try {
    let baseUrl = claim?.llm?.baseUrl;
    let gateProxy = null;
    let guardProxy = null;
    if (gate) {
      gateProxy = await startGate({ ...gate, upstream: baseUrl });
      opened.push(gateProxy);
      baseUrl = gateProxy.baseUrl;
    }
    if (guard && isDirectLitellmAlias(claim?.llm?.model)) {
      guardProxy = await startGuard({ ...guard, upstream: baseUrl });
      opened.push(guardProxy);
      baseUrl = guardProxy.baseUrl;
    }
    const coderClaim = opened.length ? { ...claim, llm: { ...claim.llm, baseUrl } } : claim;
    const prepared = prepareImpl({ ...prepare, claim: coderClaim });
    return { prepared, gate: gateProxy, guard: guardProxy, close };
  } catch (err) {
    await close();
    throw err;
  }
}
