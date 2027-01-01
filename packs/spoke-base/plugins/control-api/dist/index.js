"use strict";
/**
 * control-api — the personas' Control API tool, spoke edition (spoke-base >= 0.1.3;
 * docs/runbooks/spoke-wiki.md; hub edition: agent-packs hub/plugins/control-api).
 *
 * Registers `control_api_request {method, path, body?}`, `lesson_file`
 * (POST /api/tenants/<slug>/lessons, PRD F2), `site_preview_push` (an ordinary website
 * edit committed to site-preview/<slug> with pullRequest false; it cannot open a pull request),
 * `diagram_render`, and `gdrive_doc_insert_image` (reads a PNG from diagrams/ and calls
 * mcp-gdrive on the governed loopback; the model never sends image bytes).
 * The calling persona is
 * resolved from the tool context (ctx.agentId, else the `agent:<id>:...` session key); without it
 * the tool is not registered for that session (fail closed). Credentials, in order:
 *   1. AXLE_CONTROL_API_TOKEN_<PERSONA> (hub gateway: a per-persona scoped token);
 *   2. AXLE_CONTROL_API_TOKEN (a gateway that holds one token; not the case on Axle spokes);
 *   3. none: proxy mode. The request goes to AXLE_CONTROL_PROXY_URL (the sidecar's loopback
 *      proxy in the same pod) with an `x-axle-persona` header; the sidecar adds the tenant token
 *      and forwards only this tenant's own /api/tenants/<slug> tree (runners, reviews, requests,
 *      lessons, site-review, source, site-render, specialists, and the site-preview push).
 *      Specialist writes require persona main; the header is this session's agent id, not a value
 *      the model sets. Source and site-render are GET routes for every persona of this tenant.
 * Methods GET and POST only; token-shaped strings are redacted from every result.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { createRenderTool: renderTool } = require("./render.js");

const LOG_PREFIX = "[control-api]";
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_BODY_BYTES = 96 * 1024;
const MAX_RESULT_CHARS = 60000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TOKEN_RE = /\b(axh|axt|axr|ghs|ghp|ghu)_[A-Za-z0-9_-]{8,}/g;
const DEFAULT_DENY = ["^/api/tokens", "^/api/tenants/[^/]+/tokens", "/breakglass", "^/api/hooks/"];

let CFG = { renderAgents: ["main", "engineering"], baseUrl: "", timeoutMs: DEFAULT_TIMEOUT_MS, methods: ["GET", "POST"], denyPaths: DEFAULT_DENY.map((r) => new RegExp(r)) };

function applyPluginConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const methods = Array.isArray(c.methods) && c.methods.length ? c.methods.map((m) => String(m).toUpperCase()).filter((m) => m === "GET" || m === "POST") : ["GET", "POST"];
  const deny = Array.isArray(c.denyPaths) ? c.denyPaths : DEFAULT_DENY;
  CFG = {
    renderAgents: c.renderAgents === undefined ? ["main", "engineering"] : Array.isArray(c.renderAgents) ? c.renderAgents.filter(id => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) : [],
    baseUrl: typeof c.baseUrl === "string" && c.baseUrl ? c.baseUrl.replace(/\/$/, "") : "",
    timeoutMs: Number.isFinite(Number(c.timeoutMs)) && Number(c.timeoutMs) >= 1000 ? Number(c.timeoutMs) : DEFAULT_TIMEOUT_MS,
    methods: methods.length ? methods : ["GET", "POST"],
    denyPaths: deny.map((r) => new RegExp(String(r))),
  };
}

/** Base URL: plugin config, else the sidecar proxy, else the Control API itself. */
function baseUrl() {
  return CFG.baseUrl || String(process.env.AXLE_CONTROL_PROXY_URL || process.env.AXLE_CONTROL_API_URL || "").replace(/\/$/, "");
}

/** `main` -> AXLE_CONTROL_API_TOKEN_MAIN; `pedro-product` -> AXLE_CONTROL_API_TOKEN_PEDRO_PRODUCT. */
function tokenEnvName(agentId) {
  return "AXLE_CONTROL_API_TOKEN_" + String(agentId).toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** {token, mode}: persona token, gateway token, or proxy (no token; persona header). */
function resolveCredential(agentId) {
  const perPersona = process.env[tokenEnvName(agentId)];
  if (perPersona) return { token: perPersona, mode: "persona-token" };
  if (process.env.AXLE_CONTROL_API_TOKEN) return { token: process.env.AXLE_CONTROL_API_TOKEN, mode: "gateway-token" };
  return { token: "", mode: "proxy" };
}

function parseAgentIdFromSessionKey(key) {
  if (typeof key !== "string") return undefined;
  const m = /^agent:([a-z0-9][a-z0-9-]{0,40})(?::|$)/i.exec(key.trim());
  return m ? m[1] : undefined;
}

function resolveAgentId(ctx) {
  if (!ctx || typeof ctx !== "object") return undefined;
  const direct = typeof ctx.agentId === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/i.test(ctx.agentId) ? ctx.agentId : undefined;
  return direct || parseAgentIdFromSessionKey(ctx.sessionKey) || parseAgentIdFromSessionKey(ctx.agentSessionKey);
}

function validatePath(p) {
  if (typeof p === "string" && /[\x00-\x1f\x7f]/.test(p)) throw new Error("path contains an illegal sequence");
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

/** Accept canonical, bounded PNG/JPEG data only; never include rejected data in errors. */
function renderImage(body) {
  const image = body && typeof body === "object" && !Array.isArray(body) ? body.image : null;
  const invalid = () => new Error("invalid site-render image (expected PNG/JPEG, at most 5 MiB)");
  if (!image || typeof image !== "object" || Array.isArray(image) ||
      !["image/png", "image/jpeg"].includes(image.mimeType) || typeof image.base64 !== "string") throw invalid();
  const data = image.base64;
  if (!data.length || data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3) || data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw invalid();
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== data) throw invalid();
  const matches = image.mimeType === "image/png"
    ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!matches) throw invalid();
  return { type: "image", mimeType: image.mimeType, data };
}

/**
 * Where a site-render raster may be written for the calling persona: the tool context's
 * workspace, OPENCLAW_WORKSPACE, then the OpenClaw state tree (main's workspace, every
 * other persona's workspace/personas/<id>), then workspace/<id>. The first candidate
 * that realpath's to a writable directory wins.
 */
function workspaceCandidates(ctx, agentId) {
  const candidates = [];
  if (ctx && typeof ctx.workspaceDir === "string" && ctx.workspaceDir.trim()) candidates.push(ctx.workspaceDir);
  if (typeof process.env.OPENCLAW_WORKSPACE === "string" && process.env.OPENCLAW_WORKSPACE.trim()) candidates.push(process.env.OPENCLAW_WORKSPACE);
  const stateDir = typeof process.env.OPENCLAW_STATE_DIR === "string" && process.env.OPENCLAW_STATE_DIR.trim() ? process.env.OPENCLAW_STATE_DIR : "/home/node/.openclaw";
  candidates.push(agentId === "main" ? path.join(stateDir, "workspace") : path.join(stateDir, "workspace", "personas", agentId));
  candidates.push(path.join("workspace", agentId));
  return candidates;
}

/**
 * Write a validated site-render raster into the calling persona's workspace as
 * site-renders/<first 16 hex of sha256>.png|.jpg (mode 0640) so a text session can
 * view_image it. The real path must stay under the workspace root; a symlink outside
 * it is not followed. Returns {file, sha256}, or null when no workspace is writable
 * (the text body then stays exactly as it is without the fields), or {imageFileError}
 * on a write failure (fixed message; never image data).
 */
function writeRenderImage(ctx, agentId, image) {
  const bytes = Buffer.from(image.data, "base64");
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  const ext = image.mimeType === "image/jpeg" ? "jpg" : "png";
  for (const root of workspaceCandidates(ctx, agentId)) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch (_) {
      continue;
    }
    try {
      fs.accessSync(realRoot, fs.constants.W_OK);
    } catch (_) {
      continue;
    }
    try {
      const dir = path.join(realRoot, "site-renders");
      fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
      const realDir = fs.realpathSync(dir);
      const rel = path.relative(realRoot, realDir);
      if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("site-renders resolved outside the workspace root");
      const file = path.join(realDir, `${digest.slice(0, 16)}.${ext}`);
      fs.writeFileSync(file, bytes, { mode: 0o640 });
      return { file, sha256: digest };
    } catch (_) {
      return { imageFileError: "site-render image was not written to the workspace" };
    }
  }
  return null;
}

function isLoopbackUrl(raw) {
  try {
    const host = new URL(String(raw)).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch (_) {
    return false;
  }
}

/**
 * Direct node:http request with a fetch-like {status, ok, text()} result. OpenClaw's managed proxy
 * (Proxyline, OPENCLAW_PROXY_ACTIVE=1) replaces http.request, http.get and http.globalAgent so every
 * call is forced through the egress proxy whatever NO_PROXY says (proxy.loopbackMode gateway-only
 * bypasses only the gateway's own control plane). A ClientRequest built directly with a private
 * Agent goes through neither patched entry point, so it reaches the loopback sidecar itself.
 */
function loopbackRequest(target, { method, headers, body, timeoutMs }) {
  const http = require("http");
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(String(target));
    } catch (e) {
      reject(new Error(`invalid url: ${e && e.message ? e.message : e}`));
      return;
    }
    const hdrs = { ...headers };
    if (body !== undefined) hdrs["content-length"] = String(Buffer.byteLength(body, "utf8"));
    const agent = new http.Agent({ keepAlive: false });
    const req = new http.ClientRequest(
      { hostname: u.hostname, port: u.port || 80, path: `${u.pathname}${u.search}`, method, headers: hdrs, timeout: timeoutMs, agent },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode || 0;
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status, ok: status >= 200 && status < 300, text: async () => text });
        });
      },
    );
    req.once("close", () => agent.destroy());
    req.on("timeout", () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function callControlApi({ method, path, body, credential, agentId, timeoutMs = CFG.timeoutMs }) {
  const url = baseUrl();
  if (!url) throw new Error("neither AXLE_CONTROL_PROXY_URL nor AXLE_CONTROL_API_URL is set");
  const headers = { accept: "application/json", "user-agent": "axle-spoke-control-api-plugin/0.1", "x-axle-persona": String(agentId).toLowerCase() };
  if (credential.token) headers.authorization = `Bearer ${credential.token}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    if (Buffer.byteLength(payload, "utf8") > MAX_BODY_BYTES) throw new Error("body exceeds 96 KiB (split the brief: fewer pages per runner)");
    headers["content-type"] = "application/json";
  }
  // The gateway sends every fetch and every http.request through the tenant egress proxy, and that proxy
  // refuses loopback (403). The sidecar control proxy (127.0.0.1:9090) is reached with a direct
  // ClientRequest instead (loopbackRequest). `undici` is not resolvable from a pack plugin's path (it
  // lives under OpenClaw's own node_modules), so it is not required here.
  let res;
  try {
    if (isLoopbackUrl(url)) {
      res = await loopbackRequest(url + path, { method, headers, body: payload, timeoutMs });
    } else {
      res = await fetch(url + path, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
    }
  } catch (err) {
    throw new Error(`control api ${method} ${path} failed: ${err && err.message ? err.message : err}`);
  }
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
  const slug = String(process.env.AXLE_TENANT_SLUG || "<slug>");
  return {
    name: "control_api_request",
    label: "Control API",
    description:
      `Call the Axle Control API as persona "${agentId}" of tenant "${slug}" (audited as tenant:${slug}/${agentId}). ` +
      `method GET or POST; path starts with /api/ and may carry a query string. On a spoke only this tenant's own tree answers: ` +
      `/api/tenants/${slug}/runners (GET a runner; POST is a wiki brief or a promote pull request and opens a review), ` +
      `/api/tenants/${slug}/reviews (GET list, GET <id>/diff, POST <id>/decision), ` +
      `/api/tenants/${slug}/requests (support and other requests; body {kind, summary, payload}, summary 3-500 chars, evidence in payload), ` +
      `/api/tenants/${slug}/site-review (GET only), ` +
      `/api/tenants/${slug}/source (GET only; query path= a file on main; default allowlist site/** and .github/CODEOWNERS; POST refused) and ` +
      `/api/tenants/${slug}/site-render (GET only; query env=dev|prod, path= a route, width=; returns a PNG). ` +
      `Those two GET routes are on this tool for every persona of this tenant; another tenant stays refused. ` +
      `The site-render text result omits the image base64, attaches an image content part, and when this persona's workspace is writable adds body.imageFile and body.imageSha256; a text session calls view_image on imageFile. ` +
      `/api/tenants/${slug}/specialists (GET the list; POST create; POST /<id> update; POST /<id>/retire). ` +
      `Specialist writes require persona main. This tool sets x-axle-persona from this session, so call it as main. ` +
      `A pending specialist waits for an admin. Do not POST /specialists/<id>/decision. Returns {status, ok, method, path, body}. ` +
      `An ordinary website preview edit is not this tool. Call site_preview_push. That tool commits to site-preview/${slug} and cannot open a pull request. ` +
      `Do not POST /runners to change the preview site. Read-only repository access is GET /api/tenants/<slug>/hub-repo/tree, GET /api/tenants/<slug>/hub-repo/file, GET /api/tenants/<slug>/hub-repo/search, GET /api/tenants/<slug>/hub-repo/issues, GET /api/tenants/<slug>/hub-repo/issues/:number, GET /api/tenants/<slug>/hub-repo/issues/:number/comments, GET /api/tenants/<slug>/hub-repo/comments/:id, GET /api/tenants/<slug>/hub-repo/pulls/:number, and GET /api/tenants/<slug>/hub-repo/pulls/:number/diff. GET /source stays on its allowlist (site/** and .github/CODEOWNERS) and is not widened; a platform repository path uses /hub-repo/file. /hub-issue takes no issue number. GET /api/tenants/<slug>/hub-issue lists issues and POST /api/tenants/<slug>/hub-issue files one. /hub-issue/<number> returns 404. Other hub routes answer 403; ask the hub through a support request instead. Contract: services/control-api/openapi.yaml.`,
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
      const args = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      const method = String(args.method || "GET").toUpperCase();
      try {
        if (!CFG.methods.includes(method)) throw new Error(`method must be one of ${CFG.methods.join(", ")}`);
        const path = validatePath(args.path);
        const pathname = path.split("?")[0];
        const renderPath = `/api/tenants/${slug}/site-render`;
        if (method === "GET" && slug !== "<slug>") {
          let decodedPath = pathname;
          try { decodedPath = decodeURIComponent(pathname); } catch (_) { throw new Error("site-render requires the exact tenant path without aliases or trailing slash"); }
          // Server routing may accept trailing slashes or percent-encoded aliases. They must
          // not bypass image validation by falling through to the ordinary text response.
          if (decodedPath.split("/").some((segment) => segment === "." || segment === "..") ||
              (pathname !== renderPath && decodedPath.replace(/\/+$/, "") === renderPath)) {
            throw new Error("site-render requires the exact tenant path without aliases or trailing slash");
          }
        }
        if (method === "GET" && args.body !== undefined) throw new Error("GET takes no body");
        if (args.body !== undefined && (args.body === null || typeof args.body !== "object" || Array.isArray(args.body))) throw new Error("body must be a JSON object");
        const credential = resolveCredential(agentId);
        const out = await callControlApi({ method, path, body: args.body, credential, agentId });
        let image;
        if (method === "GET" && slug !== "<slug>" && pathname === renderPath) {
          if (out.ok) image = renderImage(out.body);
          // Even error responses on this route must not echo encoded image data.
          if (!out.body || typeof out.body !== "object" || Array.isArray(out.body)) throw new Error("invalid site-render response");
          const { image: omittedImage, ...metadata } = out.body;
          out.body = metadata;
          if (image) {
            // The raster goes into this persona's workspace so a text session can view_image it;
            // the base64 never enters the text body, and a write failure names no image data.
            const written = writeRenderImage(ctx, agentId, image);
            if (written && written.file) {
              out.body.imageFile = written.file;
              out.body.imageSha256 = written.sha256;
            } else if (written && written.imageFileError) {
              out.body.imageFileError = written.imageFileError;
            }
          }
        }
        let text = redact(JSON.stringify({ status: out.status, ok: out.ok, method, path, body: out.body }, null, 2));
        if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n… [result truncated; narrow the query]";
        const result = textResult(text, { status: out.status, ok: out.ok, method, path, persona: agentId, mode: credential.mode });
        if (image) result.content.push(image);
        return result;
      } catch (err) {
        const message = redact(err && err.message ? err.message : String(err));
        return textResult(JSON.stringify({ status: 0, ok: false, method, path: typeof args.path === "string" ? args.path.slice(0, 200) : "", error: message }, null, 2), { ok: false, error: message, persona: agentId });
      }
    },
  };
}

/**
 * `lesson_file` — file one fleet lesson for this tenant (PRD F2). Same agent id, credential,
 * base URL and call path as control_api_request; the body is the lesson, nothing else.
 */
function createLessonTool(ctx) {
  const agentId = resolveAgentId(ctx);
  if (!agentId) {
    console.warn(`${LOG_PREFIX} no agent id in tool context; lesson_file not registered for this session`);
    return null;
  }
  const slug = String(process.env.AXLE_TENANT_SLUG || "<slug>");
  return {
    name: "lesson_file",
    label: "File a fleet lesson",
    description:
      `File one fleet lesson for tenant "${slug}" as persona "${agentId}" (POST /api/tenants/${slug}/lessons). ` +
      `Use it for a pattern worth the whole fleet learning: a workaround you have repeated, a review kickback that generalises. ` +
      `Fields: source (one of correction, run_failure, retro, skill_bug, agent_feedback), symptom, target (the skill, tool or process the lesson is about), ` +
      `proposedChange, scope ("tenant" or "fleet"), evidence (array of strings, may be empty). ` +
      `Server-side redaction applies to what you send. A tenant persona may file 3 lessons per UTC day; ` +
      `a repeat of the same dedupe key touches the open row instead of adding a new one. ` +
      `The sidecar proxy must allowlist the \`lessons\` resource; until it does this tool answers 403 — report that answer, do not retry. ` +
      `Returns {status, ok, path, body}.`,
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["correction", "run_failure", "retro", "skill_bug", "agent_feedback"], description: "What produced the lesson: correction (a human corrected you), run_failure (a job or tool run failed), retro (a project closeout), skill_bug (a skill's text is wrong), agent_feedback (friction worth reporting)" },
        symptom: { type: "string", description: "What went wrong, observed more than once" },
        target: { type: "string", description: "The skill, tool or process the lesson is about" },
        proposedChange: { type: "string", description: "The change that would stop it recurring" },
        scope: { type: "string", enum: ["tenant", "fleet"], description: "tenant: this tenant only; fleet: every spoke" },
        evidence: { type: "array", items: { type: "string" }, description: "Short citations (card ids, tool results); may be empty" },
      },
      required: ["source", "symptom", "target", "proposedChange", "scope", "evidence"],
      additionalProperties: false,
    },
    async execute(toolCallId, params) {
      const args = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      const path = `/api/tenants/${slug}/lessons`;
      try {
        if (slug === "<slug>") throw new Error("AXLE_TENANT_SLUG is not set; a lesson cannot be scoped to a tenant");
        const body = {};
        for (const field of ["source", "symptom", "target", "proposedChange"]) {
          const value = args[field];
          if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required and must be a non-empty string`);
          body[field] = value;
        }
        const sources = ["correction", "run_failure", "retro", "skill_bug", "agent_feedback"];
        if (!sources.includes(body.source)) throw new Error(`source must be one of ${sources.join(", ")}`);
        const scope = String(args.scope || "");
        if (scope !== "tenant" && scope !== "fleet") throw new Error('scope must be "tenant" or "fleet"');
        body.scope = scope;
        const evidence = args.evidence;
        if (!Array.isArray(evidence) || evidence.some((e) => typeof e !== "string")) throw new Error("evidence must be an array of strings (may be empty)");
        body.evidence = evidence;
        const credential = resolveCredential(agentId);
        const out = await callControlApi({ method: "POST", path, body, credential, agentId });
        let text = redact(JSON.stringify({ status: out.status, ok: out.ok, path, body: out.body }, null, 2));
        if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n… [result truncated]";
        return textResult(text, { status: out.status, ok: out.ok, path, persona: agentId, mode: credential.mode });
      } catch (err) {
        const message = redact(err && err.message ? err.message : String(err));
        return textResult(JSON.stringify({ status: 0, ok: false, path, error: message }, null, 2), { ok: false, error: message, persona: agentId });
      }
    },
  };
}

const PREVIEW_FORBIDDEN = ["pullRequest", "review", "branch", "base", "repo", "card", "body", "task"];
const SITE_PATH_RE = /^site\/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/;
const MEDIA_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp", "tif", "tiff", "heic", "heif", "pdf", "woff", "woff2", "ttf", "otf", "ttc"]);

function previewBranchName(slug) {
  return `site-preview/${slug}`;
}

function assertSitePath(path) {
  if (typeof path !== "string" || !SITE_PATH_RE.test(path) || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error("path must be a normalised file under site/");
  }
  return path;
}

/**
 * Body for POST /api/tenants/<slug>/runners that can only be a direct preview push.
 * pullRequest is always false. review is omitted. branch is always site-preview/<slug>.
 * The Control API then records no pull request (runners.js create: review is forced off
 * when pullRequest is false). There is no parameter that opens one.
 */
function buildSitePreviewBody(slug, args) {
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(String(slug || ""))) {
    throw new Error("AXLE_TENANT_SLUG is not set; a preview edit cannot be scoped to a tenant");
  }
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  for (const key of PREVIEW_FORBIDDEN) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      throw new Error(`site_preview_push does not open a pull request and refuses ${key}`);
    }
  }
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title.length < 3 || title.length > 120) throw new Error("title is required (3-120 chars)");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3 || reason.length > 500) throw new Error("reason is required (3-500 chars)");
  if (!Array.isArray(input.ops) || input.ops.length < 1 || input.ops.length > 20) throw new Error("ops must have 1-20 entries");
  let total = 0;
  const ops = input.ops.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("each op must be an object");
    const path = assertSitePath(raw.path);
    if (raw.op === "write") {
      if (typeof raw.content !== "string") throw new Error("write op content must be a string");
      total += Buffer.byteLength(raw.content, "utf8");
      const op = { op: "write", path, content: raw.content };
      if (raw.allowShrink === true) op.allowShrink = true;
      else if (raw.allowShrink !== undefined) throw new Error("write op allowShrink must be true or omitted");
      return op;
    }
    if (raw.op === "replace") {
      if (typeof raw.find !== "string" || !raw.find) throw new Error("replace op needs a non-empty find");
      if (typeof raw.replace !== "string") throw new Error("replace op replace must be a string");
      total += Buffer.byteLength(raw.find, "utf8") + Buffer.byteLength(raw.replace, "utf8");
      const op = { op: "replace", path, find: raw.find, replace: raw.replace };
      if (raw.all !== undefined) {
        if (typeof raw.all !== "boolean") throw new Error("replace op all must be boolean");
        op.all = raw.all;
      }
      return op;
    }
    if (raw.op === "append-line") {
      if (typeof raw.line !== "string") throw new Error("append-line op line must be a string");
      total += Buffer.byteLength(raw.line, "utf8");
      return { op: "append-line", path, line: raw.line };
    }
    if (raw.op === "fetch") {
      if (!path.startsWith("site/media/") || path === "site/media/") throw new Error("fetch op path must be a file under site/media/");
      const ext = (path.match(/\.([A-Za-z0-9]{1,8})$/) || [])[1];
      if (!ext || !MEDIA_EXT.has(ext.toLowerCase())) throw new Error("fetch op path needs a media extension; svg is a write op");
      const hasUrl = raw.url != null;
      const sharepoint = raw.sharepoint;
      const hasSharePoint = sharepoint != null;
      if (hasUrl === hasSharePoint) throw new Error("fetch op needs a url or sharepoint {drive_id, item_id}, not both");
      if (raw.actor !== undefined) throw new Error("fetch op must not name an actor");
      let sha256;
      if (raw.sha256 !== undefined && raw.sha256 !== null) {
        if (typeof raw.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(raw.sha256)) throw new Error("fetch op sha256 must be 64 hex chars");
        sha256 = raw.sha256.toLowerCase();
      }
      if (hasSharePoint) {
        if (!sharepoint || typeof sharepoint !== "object" || Array.isArray(sharepoint)) throw new Error("sharepoint must be {drive_id, item_id}");
        const drive = typeof sharepoint.drive_id === "string" ? sharepoint.drive_id : "";
        const item = typeof sharepoint.item_id === "string" ? sharepoint.item_id : "";
        if (!drive || !item || /[\s\\/?#]/.test(drive) || /[\s\\/?#]/.test(item)) throw new Error("sharepoint drive_id and item_id are required");
        return { op: "fetch", path, sharepoint: { drive_id: drive, item_id: item }, ...(sha256 ? { sha256 } : {}) };
      }
      if (typeof raw.url !== "string" || !raw.url.startsWith("https://") || raw.url.length > 2048) throw new Error("fetch op url must be https");
      return { op: "fetch", path, url: raw.url, ...(sha256 ? { sha256 } : {}) };
    }
    if (raw.op === "delete") {
      // one existing file under site/ on the cardless preview push only. The runner removes it.
      if (Object.keys(raw).some((key) => key !== "op" && key !== "path")) throw new Error("delete op takes only op and path");
      return { op: "delete", path };
    }
    throw new Error("op must be write, replace, append-line, fetch, or delete");
  });
  if (total > 64 * 1024) throw new Error("ops exceed 64 KiB");
  return {
    title,
    reason,
    body: reason,
    base: "main",
    branch: previewBranchName(slug),
    pullRequest: false,
    task: { kind: "edit", ops },
  };
}

function createSitePreviewTool(ctx) {
  const agentId = resolveAgentId(ctx);
  if (!agentId) {
    console.warn(`${LOG_PREFIX} no agent id in tool context; site_preview_push not registered for this session`);
    return null;
  }
  const slug = String(process.env.AXLE_TENANT_SLUG || "");
  const branch = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(slug) ? previewBranchName(slug) : "site-preview/<slug>";
  return {
    name: "site_preview_push",
    label: "Site preview push",
    description:
      `Commit an ordinary website preview edit for tenant "${slug || "<slug>"}" onto ${branch}. ` +
      `This tool always posts pullRequest false to POST /api/tenants/${slug || "<slug>"}/runners and never opens a pull request, a draft, or a review. ` +
      `It cannot target main, a card branch, or any other ref, and it cannot publish production or file site-publish. ` +
      `Use it when publish.yml has a publish-preview job, for files under site/ only (write the whole file, replace, append-line, fetch media, or delete one file in the same push as the edits that replace it). ` +
      `A one-line change is a replace op. Do not pass pullRequest, review, branch, repo, or card. ` +
      `Succeeded is push.sha and push.ref. Then control_api_request GET /api/tenants/${slug || "<slug>"}/runners/<id> and GET /api/tenants/${slug || "<slug>"}/site-review until source.sha is that sha. ` +
      `Promote onto main only when a person asks: main or engineering calls control_api_request POST /api/tenants/${slug || "<slug>"}/site-promote {sha}, not this tool.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["title", "reason", "ops"],
      properties: {
        title: { type: "string", description: "Commit title, 3-120 characters. Not a pull request title." },
        reason: { type: "string", description: "Why this preview edit, 3-500 characters." },
        ops: {
          type: "array",
          description: "1-20 edits under site/. A write sends the whole file. A one-line change is replace.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["op", "path"],
            properties: {
              op: { type: "string", enum: ["write", "replace", "append-line", "fetch", "delete"] },
              path: { type: "string", description: "File under site/, such as site/pages/home.mdx or site/media/photo.png" },
              content: { type: "string", description: "write: the whole file" },
              find: { type: "string", description: "replace: the exact text to find" },
              replace: { type: "string", description: "replace: the text to put in its place" },
              all: { type: "boolean", description: "replace: replace every match" },
              line: { type: "string", description: "append-line: the line to add" },
              allowShrink: { type: "boolean", description: "write: set true only when a shorter file is intended" },
              url: { type: "string", description: "fetch: https URL of a public file with no sign-in page" },
              sha256: { type: "string", description: "fetch: optional 64 hex digest" },
              sharepoint: {
                type: "object",
                additionalProperties: false,
                required: ["drive_id", "item_id"],
                properties: {
                  drive_id: { type: "string" },
                  item_id: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
    async execute(toolCallId, params) {
      const args = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      const path = `/api/tenants/${slug || "<slug>"}/runners`;
      try {
        const body = buildSitePreviewBody(slug, args);
        if (body.pullRequest !== false || body.branch !== previewBranchName(slug) || body.review !== undefined) {
          throw new Error("preview body drifted away from site-preview with pullRequest false");
        }
        const credential = resolveCredential(agentId);
        const out = await callControlApi({ method: "POST", path, body, credential, agentId });
        let text = redact(JSON.stringify({ status: out.status, ok: out.ok, method: "POST", path, pullRequest: false, branch: body.branch, body: out.body }, null, 2));
        if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n… [result truncated]";
        return textResult(text, { status: out.status, ok: out.ok, method: "POST", path, branch: body.branch, pullRequest: false, persona: agentId, mode: credential.mode });
      } catch (err) {
        const message = redact(err && err.message ? err.message : String(err));
        return textResult(JSON.stringify({ status: 0, ok: false, method: "POST", path, pullRequest: false, error: message }, null, 2), { ok: false, error: message, persona: agentId });
      }
    },
  };
}

// Diagrams only (D-B). Tenant and persona come from the gateway/session, never tool args.
// Governed mcp-gdrive on the spoke pod. The only URL this tool may call.
const GDRIVE_MCP_URL = "http://127.0.0.1:8090/mcp/gdrive";
const MAX_DOC_IMAGE_BYTES = 2 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DIAGRAM_BASENAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.png$/;

function assertGdriveMcpUrl(url) {
  let u;
  try { u = new URL(String(url)); }
  catch (_) { throw new Error("gdrive route is not the governed loopback"); }
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || u.port !== "8090" || u.pathname !== "/mcp/gdrive" || u.search || u.hash || u.username || u.password) {
    throw new Error("gdrive route is not the governed loopback");
  }
  return GDRIVE_MCP_URL;
}

function personaWorkspace(ctx, agentId) {
  const state = process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw";
  return (ctx && ctx.workspaceDir) || (String(agentId).toLowerCase() === "main" ? path.join(state, "workspace") : path.join(state, "workspace", "personas", agentId));
}

/** PNG bytes from diagrams/ only. Absolute paths must already live in that directory. */
function readDiagramPng(ctx, agentId, fileArg) {
  const refuse = () => { throw new Error("file must be a regular PNG inside the persona diagrams directory (2 MiB)"); };
  if (typeof fileArg !== "string" || !fileArg || fileArg.length > 4096 || /[\x00-\x1f]/.test(fileArg)) refuse();
  if (/^[a-z][a-z0-9+.-]*:/i.test(fileArg) || fileArg.includes("..") || fileArg.includes("\\")) refuse();
  let realRoot;
  try { realRoot = fs.realpathSync(personaWorkspace(ctx, agentId)); }
  catch (_) { refuse(); }
  const dir = path.join(realRoot, "diagrams");
  let dirStat;
  try { dirStat = fs.lstatSync(dir); }
  catch (_) { refuse(); }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) refuse();
  let realDir;
  try { realDir = fs.realpathSync(dir); }
  catch (_) { refuse(); }
  if (realDir !== dir) refuse();
  let base;
  if (path.isAbsolute(fileArg)) {
    let real;
    try { real = fs.realpathSync(fileArg); }
    catch (_) { refuse(); }
    if (path.dirname(real) !== dir) refuse();
    base = path.basename(real);
  } else {
    const normalized = fileArg.replace(/^\.\//, "");
    if (!normalized.startsWith("diagrams/")) refuse();
    const rel = normalized.slice("diagrams/".length);
    if (!rel || rel.includes("/") || !DIAGRAM_BASENAME.test(rel)) refuse();
    base = rel;
  }
  if (!DIAGRAM_BASENAME.test(base)) refuse();
  const file = path.join(dir, base);
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (_) { refuse(); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 8 || st.size > MAX_DOC_IMAGE_BYTES) refuse();
    const bytes = Buffer.alloc(st.size);
    const n = fs.readSync(fd, bytes, 0, st.size, 0);
    if (n !== st.size || !bytes.subarray(0, 8).equals(PNG_SIG)) refuse();
    return bytes;
  } finally { fs.closeSync(fd); }
}

function validateInsertArgs(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("unknown argument");
  const allowed = new Set(["docId", "heading", "file", "occurrence", "revisionId"]);
  for (const key of Object.keys(a)) if (!allowed.has(key)) throw new Error("unknown argument");
  if (typeof a.docId !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(a.docId)) throw new Error("docId must be a Google Doc id");
  if (typeof a.heading !== "string" || !a.heading.trim() || a.heading.length > 300 || /[\x00-\x1f]/.test(a.heading)) throw new Error("heading must be the exact heading text");
  if (typeof a.file !== "string") throw new Error("file must be a regular PNG inside the persona diagrams directory (2 MiB)");
  if (a.occurrence !== undefined && (!Number.isInteger(a.occurrence) || a.occurrence < 1 || a.occurrence > 50)) throw new Error("occurrence must be a positive integer");
  if (a.revisionId !== undefined && (typeof a.revisionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(a.revisionId))) throw new Error("invalid revisionId");
  return a;
}

function scrubInsertText(text, b64) {
  let out = String(text);
  if (b64) out = out.split(b64).join("[redacted]");
  return out.replace(/"imageBase64"\s*:\s*"(?:[^"\\]|\\.)*"/g, '"imageBase64":"[redacted]"');
}

async function callGdriveInsert(args, bytes, request) {
  const url = assertGdriveMcpUrl(GDRIVE_MCP_URL);
  const rpcArgs = { docId: args.docId, heading: args.heading, imageBase64: bytes.toString("base64") };
  if (args.occurrence !== undefined) rpcArgs.occurrence = args.occurrence;
  if (args.revisionId !== undefined) rpcArgs.revisionId = args.revisionId;
  const body = JSON.stringify({
    jsonrpc: "2.0", id: "gdrive-doc-insert-image", method: "tools/call",
    params: { name: "gdrive_doc_insert_image", arguments: rpcArgs },
  });
  let res;
  try {
    const send = request || ((target, init) => loopbackRequest(assertGdriveMcpUrl(target), init));
    res = await send(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body, timeoutMs: 90000,
    });
  } catch (e) {
    const message = e && e.message ? String(e.message).slice(0, 160) : "network error";
    throw new Error("Google Doc image insert could not complete (" + message + "); inspect the document before retrying");
  }
  const raw = typeof res.text === "function" ? await res.text() : String(res.text || "");
  if (raw.length > 131072) throw new Error("Google Doc image insert response exceeds the size limit; inspect the document before retrying");
  if (!res.ok) throw new Error("Google Doc image insert returned HTTP " + (res.status || 0) + "; inspect the document before retrying");
  let rpc = null;
  const ctype = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : res.contentType;
  if (String(ctype || "").includes("text/event-stream") || raw.startsWith("data:") || raw.includes("\ndata:")) {
    for (const event of raw.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      try {
        const obj = JSON.parse(data);
        if (obj.id === "gdrive-doc-insert-image") rpc = obj;
      } catch (_) { /* non-json event */ }
    }
  } else {
    try { rpc = JSON.parse(raw); } catch (_) { rpc = null; }
  }
  if (!rpc || rpc.error) {
    const msg = rpc && rpc.error ? String(rpc.error.message || rpc.error.code || "failed").slice(0, 500) : "failed";
    throw new Error("Google Doc image insert failed (" + msg + "); inspect the document before retrying");
  }
  const result = rpc.result || {};
  const text = (result.content || []).map((part) => (part && part.text) || "").join("\n").slice(0, 8000);
  if (result.isError) return { isError: true, text: text || "Google Doc image insert failed; inspect the document before retrying" };
  if (!text) throw new Error("Google Doc image insert failed; inspect the document before retrying");
  return { isError: false, text };
}

function createGdriveInsertTool(ctx, deps = {}) {
  const agentId = resolveAgentId(ctx);
  if (!agentId || !CFG.renderAgents.includes(agentId.toLowerCase())) return null;
  return {
    name: "gdrive_doc_insert_image",
    label: "Insert diagram in a Google Doc",
    description:
      "Insert a PNG that diagram_render already wrote under diagrams/ into a Google Doc, directly below a heading. " +
      "Pass docId, the exact heading from gdrive_doc_outline, and file (the path diagram_render returned). " +
      "PNG only, at most 2 MiB. Do not pass image bytes or imageBase64; this tool reads the workspace file and calls mcp-gdrive " +
      "gdrive_doc_insert_image on the governed loopback (http://127.0.0.1:8090/mcp/gdrive only). " +
      "Requires the tenant DEFAULT_SHARE_DOMAIN; if that is unset the insert fails closed. Never a public link.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["docId", "heading", "file"],
      properties: {
        docId: { type: "string", description: "Google Doc id" },
        heading: { type: "string", description: "Exact heading text to insert the image below (gdrive_doc_outline)" },
        file: { type: "string", description: "Workspace PNG from diagram_render: diagrams/<name>.png or the absolute file path it returned" },
        occurrence: { type: "integer", minimum: 1, description: "Which match when the heading text repeats (1-based)" },
        revisionId: { type: "string", description: "Refuse if the document changed since this revision (from gdrive_doc_outline)" },
      },
    },
    async execute(toolCallId, params) {
      const a = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      try {
        if (!CFG.renderAgents.includes(agentId.toLowerCase())) throw new Error("diagram insert is disabled for this persona");
        validateInsertArgs(a);
        const bytes = readDiagramPng(ctx, agentId, a.file);
        const result = await callGdriveInsert(a, bytes, deps.request);
        const text = scrubInsertText(result.text, bytes.toString("base64"));
        return {
          isError: result.isError === true,
          content: [{ type: "text", text }],
          details: { ok: result.isError !== true, persona: agentId, tool: "gdrive_doc_insert_image" },
        };
      } catch (e) {
        const message = e && e.message ? e.message : "insert failed";
        return { isError: true, content: [{ type: "text", text: message }], details: { ok: false, persona: agentId, tool: "gdrive_doc_insert_image" } };
      }
    },
  };
}

function createDiagramTool(ctx) {
  const agentId = resolveAgentId(ctx);
  if (!agentId || !CFG.renderAgents.includes(agentId.toLowerCase())) return null;
  return renderTool("diagram", ctx, { agentId, redact, tenantParameter: false, request: async ({ method, path, body }) => {
    if (!CFG.renderAgents.includes(agentId.toLowerCase())) throw new Error("diagram rendering is disabled for this persona");
    if (!CFG.methods.includes(method)) throw new Error("POST is disabled");
    path = validatePath(path);
    const url = baseUrl();
    if (!isLoopbackUrl(url) || new URL(url).protocol !== "http:") throw new Error("diagram rendering requires the sidecar HTTP loopback proxy");
    return callControlApi({ method, path, body, agentId, credential: resolveCredential(agentId), timeoutMs: 180000 });
  } });
}

const PAGEFORGE_ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
const PAGEFORGE_URL_RE = /^\/pageforge\/(diagrams|mermaid)\/([a-z0-9][a-z0-9-]{2,62})\/?$/;
const MAX_PAGEFORGE_EXPORT_BYTES = 2 * 1024 * 1024;
const MAX_PAGEFORGE_BASE64_LEN = Math.ceil(MAX_PAGEFORGE_EXPORT_BYTES / 3) * 4;
const MAX_PAGEFORGE_RAW_BASE64_LEN = Math.ceil(MAX_PAGEFORGE_BASE64_LEN * 1.25);
const MAX_PAGEFORGE_RAW_BODY_LEN = MAX_PAGEFORGE_RAW_BASE64_LEN + 64 * 1024;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SVG_MAX_BYTES = MAX_PAGEFORGE_EXPORT_BYTES;
const SVG_UNSAFE_ELEMENT_RE = /<\/?\s*(?:script|foreignobject|iframe|object|embed|applet|meta|link|base|audio|video)\b/i;
const SVG_EVENT_HANDLER_RE = /(?:^|[\s/])on[a-z]+\s*=/i;
const SVG_DANGEROUS_SCHEME_RE = /\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*(?!image\/(?:png|jpeg|webp|gif)\s*;\s*base64,)/i;
const SVG_GLOBAL_CSS_UNSAFE_RE = /@import\b|\bexpression\s*\(/i;
const SVG_URL_FN_RE = /\burl\s*\(([^)]*)\)/gi;
const SVG_LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;
const SVG_ATTR_REF_RE = /(?:^|[\s/])(xlink:href|href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi;
const SVG_STYLE_BLOCK_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const SVG_STYLE_UNSAFE_RE = /@import\b|\burl\s*\(|\bexpression\s*\(|\b(?:javascript|vbscript)\s*:/i;

function decodeHtmlNumericEntities(value) {
  return String(value || "")
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16) || 0))
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10) || 0));
}

function assertOnlyFragmentUrls(text) {
  SVG_URL_FN_RE.lastIndex = 0;
  let m;
  while ((m = SVG_URL_FN_RE.exec(text)) !== null) {
    const inner = String(m[1] || "").trim().replace(/^["']|["']$/g, "").trim();
    if (!SVG_LOCAL_FRAGMENT_RE.test(inner)) {
      throw new Error("PageForge SVG export rejected: non-fragment url() reference is not allowed");
    }
  }
}

function validateSafeSvg(svgText) {
  if (typeof svgText !== "string" || !svgText.trim()) {
    throw new Error("PageForge SVG export is invalid: empty content");
  }
  if (Buffer.byteLength(svgText, "utf8") > SVG_MAX_BYTES) {
    throw new Error(`PageForge SVG export exceeds ${SVG_MAX_BYTES} bytes`);
  }
  if (!/<svg[\s>]/i.test(svgText)) {
    throw new Error("PageForge SVG export is invalid: missing <svg> root element");
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(svgText) || /<\?\s*xml-stylesheet\b/i.test(svgText)) {
    throw new Error("PageForge SVG export rejected: DTD, ENTITY, or stylesheet processing instruction is not allowed");
  }
  if (SVG_UNSAFE_ELEMENT_RE.test(svgText)) {
    throw new Error("PageForge SVG export rejected: contains unsafe element");
  }
  if (SVG_EVENT_HANDLER_RE.test(svgText)) {
    throw new Error("PageForge SVG export rejected: contains inline event handler");
  }
  const decoded = decodeHtmlNumericEntities(svgText);
  if (SVG_DANGEROUS_SCHEME_RE.test(svgText) || SVG_DANGEROUS_SCHEME_RE.test(decoded)) {
    throw new Error("PageForge SVG export rejected: contains dangerous URI scheme");
  }
  if (SVG_GLOBAL_CSS_UNSAFE_RE.test(svgText) || SVG_GLOBAL_CSS_UNSAFE_RE.test(decoded)) {
    throw new Error("PageForge SVG export rejected: contains unsafe CSS directive");
  }
  assertOnlyFragmentUrls(svgText);
  assertOnlyFragmentUrls(decoded);
  SVG_ATTR_REF_RE.lastIndex = 0;
  let attrMatch;
  while ((attrMatch = SVG_ATTR_REF_RE.exec(svgText)) !== null) {
    const attrName = attrMatch[1].toLowerCase();
    const rawVal = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3] !== undefined ? attrMatch[3] : attrMatch[4] || "";
    const norm = decodeHtmlNumericEntities(rawVal).replace(/[\u0000-\u0020]+/g, "").trim();
    if (!norm) continue;
    if (!SVG_LOCAL_FRAGMENT_RE.test(norm)) {
      throw new Error(`PageForge SVG export rejected: non-fragment ${attrName} reference is not allowed`);
    }
  }
  const openStyles = (svgText.match(/<style\b/gi) || []).length;
  const closeStyles = (svgText.match(/<\/style\s*>/gi) || []).length;
  if (openStyles !== closeStyles) {
    throw new Error("PageForge SVG export rejected: malformed <style> block");
  }
  SVG_STYLE_BLOCK_RE.lastIndex = 0;
  let styleMatch;
  while ((styleMatch = SVG_STYLE_BLOCK_RE.exec(svgText)) !== null) {
    const css = styleMatch[1] || "";
    const cssDecoded = decodeHtmlNumericEntities(css);
    if (SVG_STYLE_UNSAFE_RE.test(css) || SVG_STYLE_UNSAFE_RE.test(cssDecoded)) {
      throw new Error("PageForge SVG export rejected: unsafe directive inside <style> block");
    }
  }
  return true;
}

function resolvePageforgeTarget(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("invalid arguments");
  const allowed = new Set(["idOrUrl", "kind", "id", "format"]);
  for (const key of Object.keys(args)) if (!allowed.has(key)) throw new Error("unknown argument: " + key);
  const format = args.format === undefined ? "png" : String(args.format).toLowerCase();
  if (format !== "png" && format !== "svg") throw new Error("format must be png or svg");
  let kind = args.kind ? String(args.kind).toLowerCase() : "";
  let id = args.id ? String(args.id).trim() : "";
  if (args.idOrUrl !== undefined) {
    const raw = String(args.idOrUrl || "").trim();
    if (!raw) throw new Error("idOrUrl must not be empty");
    let pathname = raw;
    if (/^https?:\/\//i.test(raw)) {
      let u;
      try { u = new URL(raw); } catch (_) { throw new Error("invalid PageForge URL"); }
      pathname = u.pathname;
    }
    if (pathname.includes("..") || pathname.includes("\\")) throw new Error("invalid PageForge path");
    const m = PAGEFORGE_URL_RE.exec(pathname);
    if (m) {
      kind = m[1];
      id = m[2];
    } else if (PAGEFORGE_ID_RE.test(raw) && (kind === "diagrams" || kind === "mermaid")) {
      id = raw;
    } else {
      throw new Error("idOrUrl must be a /pageforge/<diagrams|mermaid>/<id> URL/path (or pass kind + id)");
    }
  }
  if (kind !== "diagrams" && kind !== "mermaid") throw new Error("kind must be diagrams or mermaid");
  if (!PAGEFORGE_ID_RE.test(id)) throw new Error("id must be a valid PageForge asset id");
  return { kind, id, format };
}

function writeWorkspaceDiagramAsset(ctx, agentId, filename, bytes) {
  const ws = personaWorkspace(ctx, agentId);
  fs.mkdirSync(ws, { recursive: true, mode: 0o750 });
  const realRoot = fs.realpathSync(ws);
  const dir = path.join(realRoot, "diagrams");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o750 });
  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("diagrams directory must be a regular directory");
  const realDir = fs.realpathSync(dir);
  if (realDir !== dir) throw new Error("diagrams directory must not be a symlink");
  const filePath = path.join(dir, filename);
  const rel = path.join("diagrams", filename);
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, bytes, { mode: 0o640 });
  fs.renameSync(tmp, filePath);
  return { file: rel, absPath: filePath };
}

function createPageforgeFetchImageTool(ctx, deps = {}) {
  const agentId = resolveAgentId(ctx);
  if (!agentId) return null;
  const slug = String((deps.slug !== undefined ? deps.slug : process.env.AXLE_TENANT_SLUG) || "");
  return {
    name: "pageforge_fetch_image",
    label: "Fetch verified PageForge diagram image",
    description:
      "Fetch the current revision PNG or SVG export for a PageForge diagram or Mermaid asset via " +
      "GET /api/tenants/<slug>/pageforge/<kind>/<id>/export?format=png|svg and write it to diagrams/ " +
      "in this seat's workspace (<= 2 MiB). Returns {file, canonicalUrl, revId, sha256, bytes, format} " +
      "with no base64 in model context. Pass the returned file path to gdrive_doc_insert_image, " +
      "gdrive_slides_insert_image, or write_pptx.py !image.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        idOrUrl: { type: "string", description: "Canonical /pageforge/<diagrams|mermaid>/<id> URL/path or bare asset id (when kind is set)" },
        kind: { type: "string", enum: ["diagrams", "mermaid"], description: "Asset kind (required when passing a bare id)" },
        id: { type: "string", description: "Asset id (alternative to idOrUrl)" },
        format: { type: "string", enum: ["png", "svg"], description: "Export format (default png; png or svg for diagrams and mermaid)" },
      },
    },
    async execute(toolCallId, params) {
      const a = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      try {
        if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(slug)) {
          throw new Error("AXLE_TENANT_SLUG is not set; PageForge export cannot be scoped to a tenant");
        }
        const target = resolvePageforgeTarget(a);
        const apiPath = validatePath(`/api/tenants/${slug}/pageforge/${target.kind}/${target.id}/export?format=${target.format}`);
        const reqFn = deps.callApi || (async (opts) => {
          const url = baseUrl();
          if (!isLoopbackUrl(url) || new URL(url).protocol !== "http:") {
            throw new Error("pageforge_fetch_image requires the sidecar HTTP loopback proxy");
          }
          return callControlApi({ ...opts, agentId, credential: resolveCredential(agentId), timeoutMs: 90000 });
        });
        const res = await reqFn({ method: "GET", path: apiPath });
        if (!res || res.status < 200 || res.status >= 300) {
          const detail = res && res.body ? (typeof res.body === "string" ? res.body : JSON.stringify(res.body)).slice(0, 400) : "";
          throw new Error(`PageForge export returned HTTP ${res ? res.status : 0}${detail ? ": " + redact(detail) : ""}`);
        }
        if (typeof res.body === "string" && res.body.length > MAX_PAGEFORGE_RAW_BODY_LEN) {
          throw new Error(`PageForge export exceeds ${MAX_PAGEFORGE_EXPORT_BYTES} bytes`);
        }
        const data = typeof res.body === "string" ? JSON.parse(res.body) : (res.body || {});
        const rawB64 = typeof data.dataBase64 === "string" ? data.dataBase64 : "";
        if (!rawB64) throw new Error("PageForge export response missing dataBase64");
        if (rawB64.length > MAX_PAGEFORGE_RAW_BASE64_LEN) {
          throw new Error(`PageForge export exceeds ${MAX_PAGEFORGE_EXPORT_BYTES} bytes`);
        }
        const b64 = rawB64.replace(/\s+/g, "");
        if (!b64) throw new Error("PageForge export response missing dataBase64");
        if (b64.length > MAX_PAGEFORGE_BASE64_LEN) {
          throw new Error(`PageForge export exceeds ${MAX_PAGEFORGE_EXPORT_BYTES} bytes`);
        }
        if (!BASE64_RE.test(b64)) {
          throw new Error("PageForge export response has invalid dataBase64");
        }
        const bytes = Buffer.from(b64, "base64");
        if (!bytes.length || bytes.length > MAX_PAGEFORGE_EXPORT_BYTES) {
          throw new Error(`PageForge export exceeds ${MAX_PAGEFORGE_EXPORT_BYTES} bytes`);
        }
        if (target.format === "png" && (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIG))) {
          throw new Error("PageForge PNG export failed signature check");
        }
        if (target.format === "svg") {
          validateSafeSvg(bytes.toString("utf8"));
        }
        const revId = String(data.revId || "current").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40) || "current";
        const safeId = target.id.slice(0, 64);
        const filename = `pageforge-${safeId}-${revId}.${target.format}`;
        const written = writeWorkspaceDiagramAsset(ctx, agentId, filename, bytes);
        const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        const out = {
          file: written.file,
          canonicalUrl: data.canonicalUrl || data.path || `/pageforge/${target.kind}/${target.id}`,
          revId: data.revId || revId,
          sha256,
          bytes: bytes.length,
          format: target.format,
        };
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify(out) }],
          details: { ok: true, persona: agentId, tool: "pageforge_fetch_image", ...out },
        };
      } catch (e) {
        const message = e && e.message ? redact(e.message) : "pageforge_fetch_image failed";
        return { isError: true, content: [{ type: "text", text: message }], details: { ok: false, persona: agentId, tool: "pageforge_fetch_image" } };
      }
    },
  };
}

function validateSlidesInsertArgs(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("unknown argument");
  const allowed = new Set(["presentationId", "slideId", "file", "widthPt", "heightPt", "xPt", "yPt", "revisionId"]);
  for (const key of Object.keys(a)) if (!allowed.has(key)) throw new Error("unknown argument");
  if (typeof a.presentationId !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(a.presentationId)) throw new Error("presentationId must be a Google Slides id");
  if (typeof a.slideId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(a.slideId)) throw new Error("slideId must be a slide object id from gdrive_slides_read");
  if (typeof a.file !== "string") throw new Error("file must be a regular PNG inside the persona diagrams directory (2 MiB)");
  for (const k of ["widthPt", "heightPt"]) {
    if (a[k] !== undefined && (typeof a[k] !== "number" || !Number.isFinite(a[k]) || a[k] <= 0 || a[k] > 1440)) throw new Error(k + " must be a positive number <= 1440");
  }
  for (const k of ["xPt", "yPt"]) {
    if (a[k] !== undefined && (typeof a[k] !== "number" || !Number.isFinite(a[k]) || a[k] < 0 || a[k] > 1440)) throw new Error(k + " must be a number between 0 and 1440");
  }
  if (a.revisionId !== undefined && (typeof a.revisionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(a.revisionId))) throw new Error("invalid revisionId");
  return a;
}

async function callGdriveSlidesInsert(args, bytes, request) {
  const url = assertGdriveMcpUrl(GDRIVE_MCP_URL);
  const rpcArgs = { presentationId: args.presentationId, slideId: args.slideId, imageBase64: bytes.toString("base64") };
  for (const k of ["widthPt", "heightPt", "xPt", "yPt", "revisionId"]) {
    if (args[k] !== undefined) rpcArgs[k] = args[k];
  }
  const body = JSON.stringify({
    jsonrpc: "2.0", id: "gdrive-slides-insert-image", method: "tools/call",
    params: { name: "gdrive_slides_insert_image", arguments: rpcArgs },
  });
  let res;
  try {
    const send = request || ((target, init) => loopbackRequest(assertGdriveMcpUrl(target), init));
    res = await send(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body, timeoutMs: 90000,
    });
  } catch (e) {
    const message = e && e.message ? String(e.message).slice(0, 160) : "network error";
    throw new Error("Google Slides image insert could not complete (" + message + "); inspect the deck before retrying");
  }
  const raw = typeof res.text === "function" ? await res.text() : String(res.text || "");
  if (raw.length > 131072) throw new Error("Google Slides image insert response exceeds the size limit; inspect the deck before retrying");
  if (!res.ok) throw new Error("Google Slides image insert returned HTTP " + (res.status || 0) + "; inspect the deck before retrying");
  let rpc = null;
  const ctype = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : res.contentType;
  if (String(ctype || "").includes("text/event-stream") || raw.startsWith("data:") || raw.includes("\ndata:")) {
    for (const event of raw.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      try {
        const obj = JSON.parse(data);
        if (obj.id === "gdrive-slides-insert-image") rpc = obj;
      } catch (_) { /* non-json event */ }
    }
  } else {
    try { rpc = JSON.parse(raw); } catch (_) { rpc = null; }
  }
  if (!rpc || rpc.error) {
    const msg = rpc && rpc.error ? String(rpc.error.message || rpc.error.code || "failed").slice(0, 500) : "failed";
    throw new Error("Google Slides image insert failed (" + msg + "); inspect the deck before retrying");
  }
  const result = rpc.result || {};
  const text = (result.content || []).map((part) => (part && part.text) || "").join("\n").slice(0, 8000);
  if (result.isError) return { isError: true, text: text || "Google Slides image insert failed; inspect the deck before retrying" };
  if (!text) throw new Error("Google Slides image insert failed; inspect the deck before retrying");
  return { isError: false, text };
}

function createGdriveSlidesInsertTool(ctx, deps = {}) {
  const agentId = resolveAgentId(ctx);
  if (!agentId || !CFG.renderAgents.includes(agentId.toLowerCase())) return null;
  return {
    name: "gdrive_slides_insert_image",
    label: "Insert diagram on a Google Slide",
    description:
      "Insert a PNG under diagrams/ (from diagram_render or pageforge_fetch_image) onto a Google Slides slide. " +
      "Pass presentationId, the exact slideId from gdrive_slides_read, and file. PNG only, at most 2 MiB. " +
      "Do not pass image bytes or imageBase64; this tool reads the workspace file and calls mcp-gdrive " +
      "gdrive_slides_insert_image on the governed loopback (http://127.0.0.1:8090/mcp/gdrive only). " +
      "Requires DEFAULT_SHARE_DOMAIN; fails closed otherwise.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["presentationId", "slideId", "file"],
      properties: {
        presentationId: { type: "string", description: "Google Slides id" },
        slideId: { type: "string", description: "Exact slide object id from gdrive_slides_read" },
        file: { type: "string", description: "Workspace PNG: diagrams/<name>.png or absolute path returned by diagram_render / pageforge_fetch_image" },
        widthPt: { type: "number", exclusiveMinimum: 0, maximum: 1440, description: "Width in points (default 540)" },
        heightPt: { type: "number", exclusiveMinimum: 0, maximum: 1440, description: "Height in points (default 300)" },
        xPt: { type: "number", minimum: 0, maximum: 1440, description: "Left offset in points (default 90)" },
        yPt: { type: "number", minimum: 0, maximum: 1440, description: "Top offset in points (default 72)" },
        revisionId: { type: "string", description: "Refuse if the deck changed since this revision (from gdrive_slides_read)" },
      },
    },
    async execute(toolCallId, params) {
      const a = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      try {
        if (!CFG.renderAgents.includes(agentId.toLowerCase())) throw new Error("slide image insert is disabled for this persona");
        validateSlidesInsertArgs(a);
        const bytes = readDiagramPng(ctx, agentId, a.file);
        const result = await callGdriveSlidesInsert(a, bytes, deps.request);
        const text = scrubInsertText(result.text, bytes.toString("base64"));
        return {
          isError: result.isError === true,
          content: [{ type: "text", text }],
          details: { ok: result.isError !== true, persona: agentId, tool: "gdrive_slides_insert_image" },
        };
      } catch (e) {
        const message = e && e.message ? e.message : "slide insert failed";
        return { isError: true, content: [{ type: "text", text: message }], details: { ok: false, persona: agentId, tool: "gdrive_slides_insert_image" } };
      }
    },
  };
}

function register(pluginApi) {
  applyPluginConfig((pluginApi && pluginApi.pluginConfig) || {});
  console.log(`${LOG_PREFIX} methods=${CFG.methods.join(",")} baseUrl=${baseUrl() || "(unset)"} mode=${process.env.AXLE_CONTROL_API_TOKEN ? "gateway-token" : process.env.AXLE_CONTROL_PROXY_URL ? "proxy" : "persona-token-or-direct"} deny=${CFG.denyPaths.length}`);
  try {
    if (pluginApi && typeof pluginApi.registerTool === "function") {
      pluginApi.registerTool((ctx) => createTool(ctx), { name: "control_api_request" });
      pluginApi.registerTool((ctx) => createDiagramTool(ctx), { name: "diagram_render" });
      pluginApi.registerTool((ctx) => createGdriveInsertTool(ctx), { name: "gdrive_doc_insert_image" });
      pluginApi.registerTool((ctx) => createGdriveSlidesInsertTool(ctx), { name: "gdrive_slides_insert_image" });
      pluginApi.registerTool((ctx) => createPageforgeFetchImageTool(ctx), { name: "pageforge_fetch_image" });
      pluginApi.registerTool((ctx) => createLessonTool(ctx), { name: "lesson_file" });
      pluginApi.registerTool((ctx) => createSitePreviewTool(ctx), { name: "site_preview_push" });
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
module.exports.resolveCredential = resolveCredential;
module.exports.resolveAgentId = resolveAgentId;
module.exports.parseAgentIdFromSessionKey = parseAgentIdFromSessionKey;
module.exports.validatePath = validatePath;
module.exports.redact = redact;
module.exports.createTool = createTool;
module.exports.createLessonTool = createLessonTool;
module.exports.createSitePreviewTool = createSitePreviewTool;
module.exports.buildSitePreviewBody = buildSitePreviewBody;
module.exports.previewBranchName = previewBranchName;
module.exports.callControlApi = callControlApi;
module.exports.isLoopbackUrl = isLoopbackUrl;
module.exports.loopbackRequest = loopbackRequest;
module.exports._getConfig = () => CFG;

module.exports.createDiagramTool = createDiagramTool;
module.exports.createGdriveInsertTool = createGdriveInsertTool;
module.exports.createGdriveSlidesInsertTool = createGdriveSlidesInsertTool;
module.exports.createPageforgeFetchImageTool = createPageforgeFetchImageTool;
module.exports.resolvePageforgeTarget = resolvePageforgeTarget;
module.exports.validateSafeSvg = validateSafeSvg;
module.exports.validateSlidesInsertArgs = validateSlidesInsertArgs;
module.exports.callGdriveSlidesInsert = callGdriveSlidesInsert;
module.exports.readDiagramPng = readDiagramPng;
module.exports.validateInsertArgs = validateInsertArgs;
module.exports.assertGdriveMcpUrl = assertGdriveMcpUrl;
module.exports.callGdriveInsert = callGdriveInsert;
module.exports.GDRIVE_MCP_URL = GDRIVE_MCP_URL;
