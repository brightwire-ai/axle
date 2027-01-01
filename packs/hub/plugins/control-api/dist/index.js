"use strict";
/**
 * control-api — the hub personas' Control API tool (PRD 9.2, 12.2; ADR-006;
 * axle docs/operations/fleet-operations-guide.md section 4).
 *
 * Registers one agent tool, `control_api_request {method, path, body?}`, through the
 * OpenClaw plugin tool factory. The factory receives the session context and resolves the
 * calling persona (ctx.agentId, else the `agent:<id>:...` session key); the token is read
 * from AXLE_CONTROL_API_TOKEN_<PERSONA> (upper-cased, `-` -> `_`) at call time, so:
 *   - a persona can only ever use its own token (scopes per role, enforced by the API);
 *   - no token value is ever part of the tool result (token-shaped strings are redacted);
 *   - without a resolvable agent id the tool is not registered for that session (fail closed).
 * Methods are GET and POST; PUT/DELETE routes are hub-only on the API and stay unreachable.
 *
 * 0.2.0 (hub pack 0.1.4): five read-only repository tools over the Control API's GET /api/repos
 * routes (axle services/control-api/src/repos.js; scope repos:read, audited repo.read), for the
 * Stage-1 planning work (skill plan-document): repo_list, repo_tree, repo_read, repo_search,
 * repo_pulls. Same token resolution, same redaction, same fail-closed registration.
 */

const { createRenderTool: renderTool } = require("./render.js");

const LOG_PREFIX = "[control-api]";
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESULT_CHARS = 60000;
const TOKEN_RE = /\b(axh|axt|axr|ghs|ghp|ghu)_[A-Za-z0-9_-]{8,}/g;
const DEFAULT_DENY = ["^/api/tokens", "^/api/tenants/[^/]+/tokens", "/breakglass", "^/api/hooks/"];

/** @type {{baseUrl: string, timeoutMs: number, methods: string[], denyPaths: RegExp[]}} */
let CFG = { baseUrl: "", timeoutMs: DEFAULT_TIMEOUT_MS, methods: ["GET", "POST"], denyPaths: DEFAULT_DENY.map((r) => new RegExp(r)) };

function applyPluginConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const methods = Array.isArray(c.methods) && c.methods.length ? c.methods.map((m) => String(m).toUpperCase()).filter((m) => m === "GET" || m === "POST") : ["GET", "POST"];
  const deny = Array.isArray(c.denyPaths) ? c.denyPaths : DEFAULT_DENY;
  CFG = {
    baseUrl: typeof c.baseUrl === "string" && c.baseUrl ? c.baseUrl.replace(/\/$/, "") : "",
    timeoutMs: Number.isFinite(Number(c.timeoutMs)) && Number(c.timeoutMs) >= 1000 ? Number(c.timeoutMs) : DEFAULT_TIMEOUT_MS,
    methods: methods.length ? methods : ["GET", "POST"],
    denyPaths: deny.map((r) => new RegExp(String(r))),
  };
}

function baseUrl() {
  return CFG.baseUrl || String(process.env.AXLE_CONTROL_API_URL || "").replace(/\/$/, "");
}

/** `main` -> AXLE_CONTROL_API_TOKEN_MAIN; `sonya-support` -> AXLE_CONTROL_API_TOKEN_SONYA_SUPPORT. */
function tokenEnvName(agentId) {
  return "AXLE_CONTROL_API_TOKEN_" + String(agentId).toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

function parseAgentIdFromSessionKey(key) {
  if (typeof key !== "string") return undefined;
  const m = /^agent:([a-z0-9][a-z0-9-]{0,40})(?::|$)/i.exec(key.trim());
  return m ? m[1] : undefined;
}

/** Agent id from the tool factory context (fail closed: undefined when unknown). */
function resolveAgentId(ctx) {
  if (!ctx || typeof ctx !== "object") return undefined;
  const direct = typeof ctx.agentId === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/i.test(ctx.agentId) ? ctx.agentId : undefined;
  return direct || parseAgentIdFromSessionKey(ctx.sessionKey) || parseAgentIdFromSessionKey(ctx.agentSessionKey);
}

/** Path hygiene: /api/..., optional query, no whitespace, no `..`, no scheme, <= 400 chars. */
function validatePath(p) {
  const path = typeof p === "string" ? p.trim() : "";
  if (!path.startsWith("/api/")) throw new Error("path must start with /api/");
  if (path.length > 400) throw new Error("path too long");
  if (/\s|\/\/|\.\.|[#\\]/.test(path.slice(1))) throw new Error("path contains an illegal sequence");
  for (const re of CFG.denyPaths) if (re.test(path.split("?")[0])) throw new Error(`path is hub-only and refused by this tool: ${path.split("?")[0]}`);
  return path;
}

function redact(text) {
  return String(text).replace(TOKEN_RE, "$1_[redacted]");
}

function textResult(text, details) {
  return { content: [{ type: "text", text }], details };
}

async function callControlApi({ method, path, body, token, maxBodyBytes = MAX_BODY_BYTES, timeoutMs = CFG.timeoutMs }) {
  const url = baseUrl();
  if (!url) throw new Error("AXLE_CONTROL_API_URL is not set");
  const headers = { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "axle-hub-control-api-plugin/0.1" };
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    if (Buffer.byteLength(payload, "utf8") > maxBodyBytes) throw new Error("body exceeds the request size limit");
    headers["content-type"] = "application/json";
  }
  const res = await fetch(url + path, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = null;
  }
  return { status: res.status, ok: res.ok, body: json !== null ? json : redact(text.slice(0, MAX_RESULT_CHARS)) };
}

function createTool(ctx) {
  const agentId = resolveAgentId(ctx);
  if (!agentId) {
    console.warn(`${LOG_PREFIX} no agent id in tool context; control_api_request not registered for this session`);
    return null;
  }
  const envName = tokenEnvName(agentId);
  return {
    name: "control_api_request",
    label: "Control API",
    description:
      `Call the Axle Control API as persona "${agentId}" (your own scoped token; every mutation is audited as hub-agent:${agentId}). ` +
      `method GET or POST; path starts with /api/ and may carry a query string (e.g. /api/tenants, /api/tenants/<slug>/telemetry, ` +
      `/api/requests?status=open, /api/runners, /api/digest?since=<iso>, /api/docs?repo=<owner/repo>&path=<file.md>); body is the JSON object for POST. ` +
      `Returns {status, ok, method, path, body}. Hub-only routes (tokens, break-glass, request reject/needs-human/applied) answer 403; ask a human. ` +
      `Contract: services/control-api/openapi.yaml; guide: docs/operations/fleet-operations-guide.md section 4.`,
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", enum: CFG.methods, description: "GET or POST" },
        path: { type: "string", description: "Route starting with /api/, optional query string" },
        body: { type: "object", description: "JSON body for POST", additionalProperties: true },
      },
      required: ["method", "path"],
      additionalProperties: false,
    },
    async execute(toolCallId, params) {
      // OpenClaw calls execute(toolCallId, params, signal, onUpdate); tolerate execute(params).
      const args = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      const method = String(args.method || "GET").toUpperCase();
      try {
        if (!CFG.methods.includes(method)) throw new Error(`method must be one of ${CFG.methods.join(", ")}`);
        const path = validatePath(args.path);
        if (method === "GET" && args.body !== undefined) throw new Error("GET takes no body");
        if (args.body !== undefined && (args.body === null || typeof args.body !== "object" || Array.isArray(args.body))) throw new Error("body must be a JSON object");
        const token = process.env[envName];
        if (!token) throw new Error(`no Control API token for persona ${agentId} (${envName} is not set in the gateway)`);
        const out = await callControlApi({ method, path, body: args.body, token });
        let text = redact(JSON.stringify({ status: out.status, ok: out.ok, method, path, body: out.body }, null, 2));
        if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n… [result truncated; narrow the query]";
        return textResult(text, { status: out.status, ok: out.ok, method, path, persona: agentId });
      } catch (err) {
        const message = redact(err && err.message ? err.message : String(err));
        return textResult(JSON.stringify({ status: 0, ok: false, method, path: typeof args.path === "string" ? args.path.slice(0, 200) : "", error: message }, null, 2), { ok: false, error: message, persona: agentId });
      }
    },
  };
}

// ---------------------------------------------------------------- repository tools (read-only)
const REPO_PARAM = { type: "string", description: "Repository name in the organisation (e.g. axle, agent-first-site-platform) or owner/name; must be on the Control API allowlist (repo_list shows it)" };
const REF_PARAM = { type: "string", description: "Branch or tag; default main" };
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100})?$/;
const MAX_FILE_CHARS = 200000;

function repoSegment(repo) {
  const r = typeof repo === "string" ? repo.trim() : "";
  if (!REPO_NAME_RE.test(r) || r.split("/").some((seg) => seg === "." || seg === "..")) throw new Error("repo must be a repository name or owner/name");
  return encodeURIComponent(r);
}

function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && String(v) !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
}

/** The five read-only repository tools: {name, description, parameters, path(args) -> "/api/repos..."}. */
const REPO_TOOLS = [
  {
    name: "repo_list",
    label: "Repositories",
    description: "List the repositories you may read (the Control API allowlist: platform, fleet, packs, docs, site platform, website and themes, Pulse and its docs, admin docs, infra-config). Start here before repo_tree / repo_read. Read-only; audited as repo.read.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    path: () => "/api/repos",
  },
  {
    name: "repo_tree",
    label: "Repository tree",
    description: "Directory listing of an allowlisted repository (every file type; directories first). Use it to find the files worth reading; then repo_read. path defaults to the root.",
    parameters: { type: "object", properties: { repo: REPO_PARAM, path: { type: "string", description: "Directory path, relative, no ..; default the root" }, ref: REF_PARAM }, required: ["repo"], additionalProperties: false },
    path: (a) => `/api/repos/${repoSegment(a.repo)}/tree${qs({ path: a.path, ref: a.ref })}`,
  },
  {
    name: "repo_read",
    label: "Read repository file",
    description: "Read one text file of an allowlisted repository (<= 256 KiB; binary files are refused; secret-shaped strings arrive as [redacted:<rule>] and are counted). Cite what you read as owner/repo:path in any document or PR body. One file per call; prefer repo_search to find the right file first.",
    parameters: { type: "object", properties: { repo: REPO_PARAM, path: { type: "string", description: "File path, relative, no .." }, ref: REF_PARAM }, required: ["repo", "path"], additionalProperties: false },
    path: (a) => `/api/repos/${repoSegment(a.repo)}/file${qs({ path: a.path, ref: a.ref })}`,
  },
  {
    name: "repo_search",
    label: "Search repository code",
    description: "GitHub code search inside one allowlisted repository: up to 20 files with matching fragments. q is one line (1-200 chars) of words and GitHub code-search qualifiers such as path:src language:js; do not add repo:/org:/user: (the tool scopes it). Rate-limited (10 searches a minute for the whole hub): search to locate, then repo_read.",
    parameters: { type: "object", properties: { repo: REPO_PARAM, q: { type: "string", description: "Search terms (one line)" } }, required: ["repo", "q"], additionalProperties: false },
    path: (a) => `/api/repos/${repoSegment(a.repo)}/search${qs({ q: a.q })}`,
  },
  {
    name: "repo_pulls",
    label: "Repository pull requests",
    description: "Pull requests of an allowlisted repository (titles, bodies, author, draft, refs; newest-updated first, up to 30): what is already in flight or recently merged before you plan. state: open (default), closed or all.",
    parameters: { type: "object", properties: { repo: REPO_PARAM, state: { type: "string", enum: ["open", "closed", "all"], description: "open (default), closed or all" } }, required: ["repo"], additionalProperties: false },
    path: (a) => `/api/repos/${repoSegment(a.repo)}/pulls${qs({ state: a.state })}`,
  },
];

/** repo_read answers as readable text with a one-line header; everything else as JSON. */
function renderRepoResult(name, out) {
  if (name === "repo_read" && out.ok && out.body && typeof out.body === "object" && typeof out.body.text === "string") {
    const b = out.body;
    const head = `# ${b.repo}:${b.path} @${b.ref} (sha ${String(b.sha || "").slice(0, 12)}, ${b.size} bytes${b.redactions ? `, ${b.redactions} secret-shaped string(s) redacted` : ""}) — cite as ${b.repo}:${b.path}`;
    let text = b.text;
    if (text.length > MAX_FILE_CHARS) text = text.slice(0, MAX_FILE_CHARS) + "\n… [file truncated by the tool at " + MAX_FILE_CHARS + " chars; read a narrower file]";
    return `${head}\n\n${text}`;
  }
  return JSON.stringify({ status: out.status, ok: out.ok, body: out.body }, null, 2);
}

function createRepoTool(spec, ctx) {
  const agentId = resolveAgentId(ctx);
  if (!agentId) {
    console.warn(`${LOG_PREFIX} no agent id in tool context; ${spec.name} not registered for this session`);
    return null;
  }
  const envName = tokenEnvName(agentId);
  return {
    name: spec.name,
    label: spec.label,
    description: `${spec.description} Runs as persona "${agentId}" with its own Control API token (scope repos:read).`,
    parameters: spec.parameters,
    async execute(toolCallId, params) {
      const args = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      let path = "";
      try {
        path = validatePath(spec.path(args));
        const token = process.env[envName];
        if (!token) throw new Error(`no Control API token for persona ${agentId} (${envName} is not set in the gateway)`);
        const out = await callControlApi({ method: "GET", path, token });
        let text = redact(renderRepoResult(spec.name, out));
        if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n… [result truncated; narrow the query]";
        return textResult(text, { status: out.status, ok: out.ok, method: "GET", path, persona: agentId, tool: spec.name });
      } catch (err) {
        const message = redact(err && err.message ? err.message : String(err));
        return textResult(JSON.stringify({ status: 0, ok: false, tool: spec.name, path: path.slice(0, 200), error: message }, null, 2), { ok: false, error: message, persona: agentId, tool: spec.name });
      }
    },
  };
}

function createRenderTool(kind, ctx) {
  const agentId = resolveAgentId(ctx);
  return renderTool(kind, ctx, { agentId, redact, request: async ({ method, path, body }) => {
    if (!CFG.methods.includes(method)) throw new Error("POST is disabled");
    path = validatePath(path);
    const token = process.env[tokenEnvName(agentId)];
    if (!token) throw new Error("no Control API token for the calling persona");
    return callControlApi({ method, path, body, token, maxBodyBytes: kind === "html" ? 12 * 1024 * 1024 : 96 * 1024, timeoutMs: 180000 });
  } });
}

/**
 * OpenClaw plugin entry.
 * @param {any} pluginApi
 */
function register(pluginApi) {
  applyPluginConfig((pluginApi && pluginApi.pluginConfig) || {});
  console.log(`${LOG_PREFIX} methods=${CFG.methods.join(",")} baseUrl=${baseUrl() || "(AXLE_CONTROL_API_URL unset)"} deny=${CFG.denyPaths.length}`);
  try {
    if (pluginApi && typeof pluginApi.registerTool === "function") {
      pluginApi.registerTool((ctx) => createTool(ctx), { name: "control_api_request" });
      for (const kind of ["diagram", "html"]) pluginApi.registerTool((ctx) => createRenderTool(kind, ctx), { name: `${kind}_render` });
      for (const spec of REPO_TOOLS) pluginApi.registerTool((ctx) => createRepoTool(spec, ctx), { name: spec.name });
    } else {
      console.warn(`${LOG_PREFIX} registerTool missing; tool not registered (non-fatal)`);
    }
  } catch (e) {
    console.warn(`${LOG_PREFIX} registerTool failed (non-fatal):`, e && e.message ? e.message : e);
  }
}

module.exports = register;
module.exports.register = register;
module.exports.applyPluginConfig = applyPluginConfig;
module.exports.tokenEnvName = tokenEnvName;
module.exports.resolveAgentId = resolveAgentId;
module.exports.parseAgentIdFromSessionKey = parseAgentIdFromSessionKey;
module.exports.validatePath = validatePath;
module.exports.redact = redact;
module.exports.createTool = createTool;
module.exports.createRepoTool = createRepoTool;
module.exports.REPO_TOOLS = REPO_TOOLS;
module.exports.renderRepoResult = renderRepoResult;
module.exports._getConfig = () => CFG;

module.exports.createRenderTool = createRenderTool;
