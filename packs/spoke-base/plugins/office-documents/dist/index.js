"use strict";
// Fixed writers in the verified, read-only office pack. Never accept commands, paths,
// URLs, Python source, credentials, or arbitrary MCP calls from the model.
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {execFile} = require("node:child_process");
const {promisify} = require("node:util");
const run = promisify(execFile);
const brand = require("./brand.js");
const MAX_CONTENT = 96000;
const MAX_FILE = 2 * 1024 * 1024;
const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const IMAGE_LINE = /^!image diagrams\/([A-Za-z0-9][A-Za-z0-9_-]{0,127}\.png)$/;
const MAX_REDLINE = 5 * 1024 * 1024;
const MAX_REDLINE_OUT = 8 * 1024 * 1024;
const WRITERS = {docx: ["word-docs", "write_docx.py"], pptx: ["powerpoint-docs", "write_pptx.py"]};
const REDLINE_OPS = new Set(["replace", "delete", "insert_after", "insert_before"]);
const CARRIERS = new Set(["content_base64", "path", "file", "file_path", "bytes", "zip", "source", "source_path", "docx", "package"]);
let active = 0;

function rejectCarrier(a) {
  if (!a || typeof a !== "object") return;
  for (const key of Object.keys(a)) {
    if (CARRIERS.has(key)) throw new Error("file bytes and paths are not accepted");
  }
}

function rejectZipText(content) {
  if (typeof content !== "string") return;
  if (content.startsWith("PK\x03\x04")) throw new Error("content must be document text, not a Word package");
  const compact = content.replace(/\s/g, "");
  if (compact.length < 16 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return;
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString() === "PK") throw new Error("content must be document text, not a Word package");
}

function validate(a) {
  rejectCarrier(a);
  if (!a || !Object.hasOwn(WRITERS, a.format)) throw new Error("format must be docx or pptx");
  const keys = new Set(["format", "name", "content", "site_id", "drive_id", "parent_item_id", "brand_mode"]);
  if (Object.keys(a).some(k => !keys.has(k))) throw new Error("unknown argument");
  if (typeof a.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,150}$/u.test(a.name) || !a.name.endsWith("." + a.format)) throw new Error("name must be a single file name ending in ." + a.format);
  if (typeof a.content !== "string" || !a.content.trim() || Buffer.byteLength(a.content) > MAX_CONTENT) throw new Error("content must be nonempty and at most 96000 UTF-8 bytes");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(a.content)) throw new Error("content contains invalid XML control characters");
  rejectZipText(a.content);
  // Only complete DOCX diagram directives reach the legacy parser.
  for (const line of a.content.split(/\r?\n/)) {
    if (/!image\b|!\[/i.test(line) && (a.format !== "docx" || !IMAGE_LINE.test(line))) {
      throw new Error("only !image diagrams/<file>.png lines in Word documents are supported");
    }
  }
  for (const key of ["site_id", "drive_id"]) {
    if (typeof a[key] !== "string" || !a[key].trim() || a[key].length > 2048 || /[\x00-\x1f]/.test(a[key])) throw new Error(key + " is required");
  }
  if (a.parent_item_id !== undefined && (typeof a.parent_item_id !== "string" || !a.parent_item_id || a.parent_item_id.length > 2048 || /[\x00-\x1f]/.test(a.parent_item_id))) throw new Error("invalid parent_item_id");
  if (a.brand_mode !== undefined && !["approved", "preview", "none"].includes(a.brand_mode)) throw new Error("invalid brand_mode");
  if (a.brand_mode === "preview" && !a.name.startsWith("DRAFT-")) throw new Error("brand previews must have a DRAFT- filename");
  return a;
}

// Read validated files once, then give the writer private copies so it never opens
// workspace paths. The workspace comes from tool context, never model arguments.
async function diagramContent(content, workspace, tmp) {
  const lines = content.split(/\r?\n/);
  if (!lines.some(line => IMAGE_LINE.test(line))) return content;
  if (!workspace) throw new Error("persona workspace is required for diagrams");
  let total = 0;
  let count = 0;
  try {
    const realWorkspace = await fs.realpath(workspace);
    const dir = path.join(realWorkspace, "diagrams");
    if (!(await fs.lstat(dir)).isDirectory() || await fs.realpath(dir) !== dir) throw new Error("unsafe directory");
    for (let i = 0; i < lines.length; i++) {
      const match = IMAGE_LINE.exec(lines[i]);
      if (!match) continue;
      if (++count > 8) throw new Error("too many diagrams");
      const file = path.join(dir, match[1]);
      if (path.dirname(await fs.realpath(file)) !== dir) throw new Error("unsafe diagram");
      const handle = await fs.open(file, require("node:fs").constants.O_RDONLY | require("node:fs").constants.O_NOFOLLOW | require("node:fs").constants.O_NONBLOCK);
      let bytes;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE) throw new Error("unsafe diagram");
        // Bounded read even if a workspace file grows while it is being copied.
        const buffer = Buffer.alloc(MAX_FILE + 1);
        const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
        bytes = buffer.subarray(0, bytesRead);
      } finally { await handle.close(); }
      total += bytes.length;
      if (total > MAX_FILE || !bytes.subarray(0, 8).equals(PNG_HEADER)) throw new Error("invalid PNG or size");
      const copy = path.join(tmp, `diagram-${count}.png`);
      await fs.writeFile(copy, bytes, {mode: 0o600});
      lines[i] = `!image ${copy}`;
    }
    return lines.join("\n");
  } catch (_) { throw new Error("diagram must be a regular PNG inside the persona diagrams directory (2 MiB total, at most 8 images)"); }
}

async function render(a, root = "/axle/skills-office", branding = {}, workspace) {
  validate(a);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "axle-office-"));
  try {
    const input = path.join(tmp, "content.txt");
    const output = path.join(tmp, "output." + a.format);
    await fs.writeFile(input, await diagramContent(a.content, workspace, tmp), {mode: 0o600});
    const [skill, script] = WRITERS[a.format];
    const flags=[];
    if (branding.profile) {
      const profile = {...branding.profile, colors: {...branding.profile.colors, "primary-dark": branding.profile.colors.primary}};
      const brandPath=path.join(tmp,"brand.json");
      await fs.writeFile(brandPath,JSON.stringify(profile),{mode:0o600});
      flags.push("--brand-json",brandPath);
      if (branding.logo) {
        const logoPath=path.join(tmp,"logo.png");
        await fs.writeFile(logoPath,branding.logo,{mode:0o600});
        flags.push("--logo",logoPath);
      }
      if (a.format === "docx" && profile.footerText) flags.push("--footer-text",profile.footerText);
    }
    // -I ignores PYTHONPATH/user packages; env does not pass gateway credentials.
    await run("/usr/bin/python3", ["-I", path.join(root, skill, "scripts", script), output, input, ...flags], {
      cwd: tmp, env: {PATH: "/usr/bin:/bin", HOME: tmp, PYTHONDONTWRITEBYTECODE: "1"},
      timeout: 20000, maxBuffer: 65536,
    });
    const stat = await fs.stat(output);
    if (stat.size > MAX_FILE) throw new Error("document exceeds 2 MiB");
    const bytes = await fs.readFile(output);
    if (bytes.subarray(0, 4).toString("hex") !== "504b0304") throw new Error("writer did not produce an Office package");
    return bytes;
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
}

// Governed SharePoint MCP route: the pod-local sidecar, which adds the tenant JWT and
// forwards to the governed gateway. Fixed; never taken from the model.
const MCP_URL = "http://127.0.0.1:8090/mcp/sharepoint";
const MAX_ERROR_BODY = 16384;

function clean(value, max = 160) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function safeId(value) {
  const id = clean(value, 80);
  return /^[A-Za-z0-9._:-]{1,80}$/.test(id) ? id : "";
}

// Only the safe JSON-RPC error fields: code, message, and data.type/reason/requestId.
// Arguments, document content, tokens and raw bodies never reach the tool result.
function rpcErrorDetail(error) {
  if (!error || typeof error !== "object") return {};
  const data = error.data && typeof error.data === "object" ? error.data : {};
  return {
    code: Number.isInteger(error.code) ? error.code : undefined,
    message: clean(error.message),
    type: clean(data.type, 60),
    reason: clean(data.reason),
    requestId: safeId(data.requestId),
  };
}

function formatDetail(d) {
  const parts = [];
  if (d.type) parts.push("type=" + d.type);
  if (d.code !== undefined) parts.push("code=" + d.code);
  if (d.message) parts.push("message=" + d.message);
  if (d.reason && d.reason !== d.message) parts.push("reason=" + d.reason);
  if (d.requestId) parts.push("requestId=" + d.requestId);
  return parts.join("; ");
}

function logFailure(label, fields) {
  // One diagnostic line for operators: status and gateway identifiers only, never content.
  try { console.log("[office-documents] " + label + " failed " + Object.entries(fields).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => k + "=" + v).join(" ")); } catch { /* logging never fails the tool */ }
}

async function readCapped(res, max) {
  const chunks = [];
  let total = 0;
  if (!res.body) return "";
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > max) break;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function httpFailure(res, label) {
  const status = res.status;
  const headerId = safeId(res.headers.get("x-axle-request-id"));
  const contentType = String(res.headers.get("content-type") || "");
  let detail = {};
  let text = "";
  try { text = await readCapped(res, MAX_ERROR_BODY); } catch { /* body is optional */ }
  if (/json/i.test(contentType) || /^\s*\{/.test(text)) {
    try { detail = rpcErrorDetail(JSON.parse(text).error); } catch { /* not JSON-RPC */ }
  }
  if (!detail.requestId && headerId) detail.requestId = headerId;
  const reachedGateway = Boolean(headerId || detail.requestId || detail.type);
  logFailure(label, {status, route: reachedGateway ? "governed-gateway" : "pre-gateway", type: detail.type, code: detail.code, requestId: detail.requestId});
  let message = label + " returned HTTP " + status;
  const formatted = formatDetail(detail);
  if (formatted) message += " (" + formatted + ")";
  if (!reachedGateway && status === 403) {
    // The governed gateway always answers with x-axle-request-id. A 403 without it came from
    // something in front of it (for example a proxy that does not carry pod-local traffic):
    // a platform routing fault, not a SharePoint or folder permission.
    return new Error(message + ". The request was refused before it reached the governed SharePoint gateway, so nothing was saved. This is a platform routing fault, not a SharePoint permission problem; report this exact error to the platform team.");
  }
  if (status === 403 || status === 413 || status === 429) return new Error(message + ". The governed gateway refused the request, so nothing was saved.");
  return new Error(message + "; check the destination before retrying");
}

async function readMcpResponse(res, id, maxBytes, label) {
  if (!res.ok) throw await httpFailure(res, label);
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(label + " response exceeds the size limit; inspect the destination before retrying");
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let rpc;
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const obj = JSON.parse(data);
      if (obj.id === id) rpc = obj;
    }
  } else rpc = JSON.parse(text);
  if (rpc && rpc.error) {
    const detail = rpcErrorDetail(rpc.error);
    if (!detail.requestId) detail.requestId = safeId(res.headers.get("x-axle-request-id"));
    logFailure(label, {status: res.status, route: "governed-gateway", type: detail.type, code: detail.code, requestId: detail.requestId});
    const formatted = formatDetail(detail);
    throw new Error(label + " failed" + (formatted ? " (" + formatted + ")" : "") + "; inspect the destination before retrying");
  }
  if (!rpc || !rpc.result) throw new Error(label + " failed; inspect the destination before retrying");
  return rpc.result;
}

// OpenClaw's managed egress proxy (proxyline) replaces global fetch and node:http
// process-wide once it is active, and it routes loopback through the tenant egress
// proxy, which refuses 127.0.0.1 with 403. OpenClaw's own MCP client avoids this with
// the plugin SDK's guarded fetch, which sends an allowed loopback origin directly with
// its own dispatcher. Use the same SDK route; never the global fetch while it is active.
let sdkLoad;
function openclawRoots() {
  const roots = [];
  const add = dir => { if (dir && !roots.includes(dir)) roots.push(dir); };
  const walk = start => {
    let dir = start;
    for (let i = 0; dir && i < 8; i++) {
      try {
        const pkg = JSON.parse(require("node:fs").readFileSync(path.join(dir, "package.json"), "utf8"));
        if (pkg && pkg.name === "openclaw") return add(dir);
      } catch { /* keep walking */ }
      const up = path.dirname(dir);
      if (up === dir) return;
      dir = up;
    }
  };
  try { if (process.argv[1]) walk(path.dirname(require("node:fs").realpathSync(process.argv[1]))); } catch { /* not a file */ }
  for (const key of Object.keys(require.cache || {})) {
    const at = key.indexOf(path.sep + "node_modules" + path.sep + "openclaw" + path.sep);
    if (at >= 0) { add(key.slice(0, at + ("/node_modules/openclaw").length)); break; }
  }
  add("/opt/openclaw/lib/node_modules/openclaw");
  return roots;
}

async function loadSsrfRuntime() {
  const usable = mod => mod && typeof mod.fetchWithSsrFGuard === "function" && typeof mod.ssrfPolicyFromHttpBaseUrlAllowedOrigin === "function" ? mod : null;
  try {
    const mod = usable(await import("openclaw/plugin-sdk/ssrf-runtime"));
    if (mod) return mod;
  } catch { /* the staged plugin directory may not resolve the bare specifier */ }
  for (const root of openclawRoots()) {
    const file = path.join(root, "dist", "plugin-sdk", "ssrf-runtime.js");
    try {
      require("node:fs").accessSync(file);
      const mod = usable(await import(require("node:url").pathToFileURL(file).href));
      if (mod) return mod;
    } catch { /* try the next root */ }
  }
  return null;
}

function managedProxyActive() {
  return process.env.OPENCLAW_PROXY_ACTIVE === "1";
}

const releases = new WeakMap();
async function governedFetch(url, init, deps = {}) {
  const load = deps.loadSdk || (() => (sdkLoad ??= loadSsrfRuntime()));
  const sdk = await load();
  if (sdk) {
    const {signal, redirect: _redirect, ...rest} = init;
    const guarded = await sdk.fetchWithSsrFGuard({
      url, init: rest, signal, timeoutMs: 60000, maxRedirects: 0,
      policy: sdk.ssrfPolicyFromHttpBaseUrlAllowedOrigin(url),
      auditContext: "office-documents",
    });
    if (typeof guarded.release === "function") releases.set(guarded.response, guarded.release);
    return guarded.response;
  }
  if ((deps.managedProxyActive || managedProxyActive)()) {
    logFailure("governed route", {route: "unavailable", reason: "plugin-sdk-ssrf-runtime-not-found"});
    throw new Error("The governed SharePoint route is unavailable in this runtime (managed egress proxy is active and the plugin SDK guarded fetch was not found), so nothing was saved. Report this exact error to the platform team.");
  }
  return (deps.fetch || fetch)(url, init);
}

async function mcpCall(tool, args, fetchImpl, id, maxBytes, label) {
  const init = {
    method: "POST", redirect: "error",
    headers: {"content-type": "application/json", accept: "application/json, text/event-stream"},
    body: JSON.stringify({jsonrpc: "2.0", id, method: "tools/call", params: {name: tool, arguments: args}}),
    signal: AbortSignal.timeout(60000),
  };
  let res;
  try {
    res = await (fetchImpl || governedFetch)(MCP_URL, init);
  } catch (e) {
    if (/governed SharePoint route is unavailable/.test(String(e?.message))) throw new Error(e.message);
    logFailure(label, {route: "transport", error: clean(e?.name, 40)});
    // A lost connection may follow a successful write; never retry automatically.
    throw new Error(label + " could not complete (" + (clean(e?.message, 120) || "network error") + "); inspect the destination before retrying");
  }
  try {
    return await readMcpResponse(res, id, maxBytes, label);
  } finally {
    const release = releases.get(res);
    if (release) { releases.delete(res); try { await release(); } catch { /* best effort */ } }
  }
}

async function upload(a, bytes, fetchImpl) {
  // Same tenant-only MCP route as the spoke's existing SharePoint client. The
  // sidecar adds the tenant JWT; the hub policy and server write gate authorize
  // sharepoint_upload_file. No Graph credential or direct Graph connection.
  const args = {site_id: a.site_id, drive_id: a.drive_id, name: a.name,
    content_base64: bytes.toString("base64"), conflict: "fail"};
  if (a.parent_item_id) args.parent_item_id = a.parent_item_id;
  // No automatic retries: a lost response may follow a successful write.
  return mcpCall("sharepoint_upload_file", args, fetchImpl, "office-upload", 131072, "SharePoint upload");
}

async function replaceVersion(a, bytes, fetchImpl) {
  // Same governed SharePoint route as upload. sharepoint_replace_file checks the
  // existing item out, refuses a non-OOXML .docx, writes the bytes, and checks in.
  // The model never supplies those bytes or a path; the writer in this plugin does.
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes.subarray(0, 2).toString() !== "PK") throw new Error("refusing to replace with a non-Office package");
  if (bytes.length > MAX_REDLINE_OUT) throw new Error("document exceeds 8 MiB");
  const args = {site_id: a.site_id, drive_id: a.drive_id, item_id: a.item_id, content_base64: bytes.toString("base64")};
  if (typeof a.comment === "string" && a.comment) args.comment = a.comment;
  return mcpCall("sharepoint_replace_file", args, fetchImpl, "office-replace", 131072, "SharePoint replace");
}

function wordNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function validateRedline(a) {
  rejectCarrier(a);
  const keys = new Set(["name", "author", "edits", "site_id", "drive_id", "item_id", "parent_item_id", "save_as"]);
  if (!a || Object.keys(a).some(k => !keys.has(k))) throw new Error("unknown argument");
  if (a.save_as !== undefined && a.save_as !== "new" && a.save_as !== "version") throw new Error("save_as must be new or version");
  if (a.save_as === "version") {
    if (a.name !== undefined) throw new Error("save_as version updates the existing item and does not take a new file name");
    if (a.parent_item_id !== undefined) throw new Error("save_as version does not take a destination folder");
  } else if (typeof a.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,150}$/u.test(a.name) || !a.name.endsWith(".docx")) throw new Error("name must be a single file name ending in .docx");
  if (typeof a.author !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} .,'’-]{0,80}$/u.test(a.author)) throw new Error("author must be the name of the person who asked for the redline");
  if (!Array.isArray(a.edits) || a.edits.length < 1 || a.edits.length > 40) throw new Error("edits must be 1 to 40 changes");
  for (const edit of a.edits) {
    if (!edit || typeof edit !== "object" || Object.keys(edit).some(k => !["op", "find", "text", "occurrence"].includes(k))) throw new Error("unknown edit field");
    if (!REDLINE_OPS.has(edit.op)) throw new Error("edit op must be replace, delete, insert_after, or insert_before");
    if (typeof edit.find !== "string" || !edit.find || edit.find.length > 2000 || /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f]/.test(edit.find)) throw new Error("find must be an exact phrase from one paragraph");
    if (edit.op === "delete") {
      if (edit.text !== undefined) throw new Error("delete edits do not take text");
    } else if (typeof edit.text !== "string" || !edit.text || edit.text.length > 4000 || /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f]/.test(edit.text)) throw new Error("text must stay inside one paragraph");
    if (edit.occurrence !== undefined && (!Number.isInteger(edit.occurrence) || edit.occurrence < 1 || edit.occurrence > 50)) throw new Error("occurrence must be a positive integer");
  }
  for (const key of ["site_id", "drive_id", "item_id"]) {
    if (typeof a[key] !== "string" || !a[key].trim() || a[key].length > 2048 || /[\x00-\x1f]/.test(a[key])) throw new Error(key + " is required");
  }
  if (a.parent_item_id !== undefined && (typeof a.parent_item_id !== "string" || !a.parent_item_id || a.parent_item_id.length > 2048 || /[\x00-\x1f]/.test(a.parent_item_id))) throw new Error("invalid parent_item_id");
  return a;
}

function validateRevise(a) {
  rejectCarrier(a);
  const keys = new Set(["content", "site_id", "drive_id", "item_id", "brand_mode", "comment"]);
  if (!a || Object.keys(a).some(k => !keys.has(k))) throw new Error("unknown argument");
  if (typeof a.content !== "string" || !a.content.trim() || Buffer.byteLength(a.content) > MAX_CONTENT) throw new Error("content must be nonempty and at most 96000 UTF-8 bytes");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(a.content)) throw new Error("content contains invalid XML control characters");
  if (/!image\b|!\[/i.test(a.content)) throw new Error("image and local-file directives are not supported");
  rejectZipText(a.content);
  for (const key of ["site_id", "drive_id", "item_id"]) {
    if (typeof a[key] !== "string" || !a[key].trim() || a[key].length > 2048 || /[\x00-\x1f]/.test(a[key])) throw new Error(key + " is required");
  }
  if (a.brand_mode !== undefined && a.brand_mode !== "approved" && a.brand_mode !== "none") throw new Error("invalid brand_mode");
  if (a.comment !== undefined && (typeof a.comment !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} .,'’-]{0,200}$/u.test(a.comment))) throw new Error("comment must name the person who asked");
  return a;
}

function docxFromDownload(result) {
  if (!result || result.isError) {
    const detail = String(result?.content?.[0]?.text || "could not read the Word document").slice(0, 300);
    throw new Error(detail);
  }
  const text = (result.content || []).map(part => part.text || "").join("\n");
  const marker = text.indexOf("encoding=base64");
  const sep = marker < 0 ? -1 : text.indexOf("---", marker);
  if (sep < 0) throw new Error("source is not a Word document");
  const bytes = Buffer.from(text.slice(sep + 3).replace(/\s/g, ""), "base64");
  if (bytes.length < 4 || bytes.subarray(0, 2).toString() !== "PK") throw new Error("source is not a Word document");
  if (bytes.length > MAX_REDLINE) throw new Error("document exceeds 5 MiB");
  return bytes;
}

function pythonFailure(error) {
  const raw = error && error.stdout ? String(error.stdout) : "";
  try {
    const report = JSON.parse(raw);
    if (report && typeof report.error === "string" && report.error) return report.error.slice(0, 500);
  } catch { /* stderr and paths stay off the tool result */ }
  return "Redline failed";
}

async function redlineBytes(bytes, spec, root = "/axle/skills-office") {
  validateRedline(spec);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "axle-redline-"));
  try {
    const input = path.join(tmp, "in.docx");
    const edits = path.join(tmp, "edits.json");
    const output = path.join(tmp, "out.docx");
    await fs.writeFile(input, bytes, {mode: 0o600});
    const payload = {author: spec.author, date: wordNow(), edits: spec.edits.map(edit => {
      const item = {op: edit.op, find: edit.find};
      if (edit.op !== "delete") item.text = edit.text;
      if (edit.occurrence !== undefined) item.occurrence = edit.occurrence;
      return item;
    })};
    await fs.writeFile(edits, JSON.stringify(payload), {mode: 0o600});
    let stdout;
    try {
      const result = await run("/usr/bin/python3", ["-I", path.join(root, "word-docs", "scripts", "redline_docx.py"), input, edits, output], {
        cwd: tmp, env: {PATH: "/usr/bin:/bin", HOME: tmp, PYTHONDONTWRITEBYTECODE: "1"},
        timeout: 30000, maxBuffer: 262144,
      });
      stdout = result.stdout;
    } catch (error) {
      throw new Error(pythonFailure(error));
    }
    const report = JSON.parse(stdout);
    if (!report || report.ok !== true || !report.verification || report.verification.acceptMatchesEdits !== true) throw new Error("Redline failed");
    const stat = await fs.stat(output);
    if (stat.size > MAX_REDLINE_OUT) throw new Error("redlined document exceeds 8 MiB");
    const out = await fs.readFile(output);
    if (out.subarray(0, 2).toString() !== "PK") throw new Error("Redline failed");
    return {bytes: out, report};
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
}

function createTool(ctx, allowedAgents, deps = {}) {
  // Explicit positive roster. Reviewer and sessions without an agent identity
  // get no tool, even if they discover this plugin's name.
  const agent = ctx?.agentId;
  if (typeof agent !== "string" || !allowedAgents.includes(agent)) return null;
  return {
    name: "office_document_save", label: "Create and save an Office document",
    description: "Create a Word (.docx) document or PowerPoint (.pptx) deck and save it to the firm's SharePoint. First discover the site, document library and destination folder using SharePoint tools. Pass complete content; headings, bullets and tables are supported, and --- separates slides. Does not overwrite existing files. Returns the upload result and file URL; never claims success on an error. Uses the approved canonical BRAND.md automatically. brand_mode preview requires a DRAFT- filename and is only for review. Word accepts standalone !image diagrams/<file>.png lines from your persona workspace (PNG only, 2 MiB total, at most 8 images).",
    parameters: {type: "object", additionalProperties: false, required: ["format", "name", "content", "site_id", "drive_id"], properties: {
      format: {type: "string", enum: ["docx", "pptx"]}, name: {type: "string"},
      content: {type: "string", description: "Document content: # title, ## subtitle, ### heading, - bullets, | table | cells |; --- between slides. Word only: !image diagrams/<file>.png on its own line."},
      brand_mode: {type:"string",enum:["approved","preview","none"],description:"Default approved: apply LOCKED profile or report standard-style fallback. Preview uses draft brand and requires DRAFT- filename."},
      site_id: {type: "string"}, drive_id: {type: "string"}, parent_item_id: {type: "string"},
    }},
    async execute(_id, a) {
      if (active >= 2) return {isError: true, content: [{type: "text", text: "Two documents are already being generated; try again when they finish"}]};
      active++;
      try {
        validate(a);
        const b = await (deps.branding || brand.branding)(a.brand_mode);
        const state = process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw";
        const workspace = ctx.workspaceDir || (agent.toLowerCase() === "main" ? path.join(state, "workspace") : path.join(state, "workspace", "personas", agent));
        const bytes = await (deps.render || render)(a, undefined, b, workspace);
        const result = await (deps.upload || upload)(a, bytes);
        return {...result,content:[...(result.content || []),{type:"text",text:b.notice}]};
      } catch (e) {
        // Do not echo command stderr, content, absolute paths or HTTP bodies.
        const message = e?.code || e?.killed ? "Document generation failed" : String(e.message || "Document creation failed");
        return {isError: true, content: [{type: "text", text: message}]};
      } finally {
        active--;
      }
    },
  };
}

function createReviseTool(ctx, allowedAgents, deps = {}) {
  const agent = ctx?.agentId;
  if (typeof agent !== "string" || !allowedAgents.includes(agent)) return null;
  return {
    name: "office_document_revise",
    label: "Save the next version of a Word document",
    description: "Save a clean Word draft as the next version of an existing .docx. Pass the full document as content. This tool writes the file and replaces that item. It does not accept file bytes, a ZIP, or a path, and it does not create a second file. office_document_save is still the tool for a new file and still refuses to overwrite. comment, when set, is the check-in comment and should name the person who asked. Returns the replace result and never claims success on an error.",
    parameters: {type: "object", additionalProperties: false, required: ["content", "site_id", "drive_id", "item_id"], properties: {
      content: {type: "string", description: "Full document text: # title, ## subtitle, ### heading, - bullets, | table | cells |. No image directives, file bytes, or paths."},
      brand_mode: {type: "string", enum: ["approved", "none"], description: "Default approved. Preview branding is not available when replacing an existing item."},
      comment: {type: "string", description: "Check-in comment naming the person who asked."},
      site_id: {type: "string"}, drive_id: {type: "string"},
      item_id: {type: "string", description: "Existing Word file id. The next version is saved on this item."},
    }},
    async execute(_id, a) {
      if (active >= 2) return {isError: true, content: [{type: "text", text: "Two documents are already being generated; try again when they finish"}]};
      active++;
      try {
        validateRevise(a);
        const b = await (deps.branding || brand.branding)(a.brand_mode);
        const draft = {format: "docx", name: "Version.docx", content: a.content, site_id: a.site_id, drive_id: a.drive_id};
        if (a.brand_mode) draft.brand_mode = a.brand_mode;
        const bytes = await (deps.render || render)(draft, undefined, b);
        const result = await (deps.replace || replaceVersion)(a, bytes);
        if (result?.isError) return result;
        return {...result, content: [...(result.content || []), {type: "text", text: b.notice}]};
      } catch (e) {
        const message = e?.code || e?.killed ? "Document generation failed" : String(e.message || "Document revision failed");
        return {isError: true, content: [{type: "text", text: message}]};
      } finally {
        active--;
      }
    },
  };
}

function createRedlineTool(ctx, allowedAgents, deps = {}) {
  const agent = ctx?.agentId;
  if (typeof agent !== "string" || !allowedAgents.includes(agent)) return null;
  return {
    name: "office_document_redline",
    label: "Redline a Word document with tracked changes",
    description: "Redline an existing Word document with Microsoft Word tracked changes. Read the file first with sharepoint_get_doc and copy phrases exactly. edits: replace, delete, insert_after, or insert_before, each find string an exact phrase from a single paragraph. A phrase that matches nothing or more than once is refused and nothing is saved; pass a longer phrase or occurrence (1 is the first match). author is the name of the person who asked. Downloads the source by item_id. save_as defaults to new: a new .docx, and the source stays as it was. save_as version writes the tracked changes as the next version of that same item and does not take a new file name. Never pass file bytes, a ZIP, or a path. Headers, footers, comments, and formatting-only changes are not edited. Succeeds only when verification.acceptMatchesEdits is true.",
    parameters: {type: "object", additionalProperties: false, required: ["author", "edits", "site_id", "drive_id", "item_id"], properties: {
      name: {type: "string", description: "New .docx file name when save_as is new. Omit when save_as is version."},
      author: {type: "string", description: "Name shown on the tracked changes and, for save_as version, the check-in comment. The person who asked."},
      edits: {type: "array", minItems: 1, maxItems: 40, items: {type: "object", additionalProperties: false, required: ["op", "find"], properties: {
        op: {type: "string", enum: ["replace", "delete", "insert_after", "insert_before"]},
        find: {type: "string", description: "Exact phrase from one paragraph of sharepoint_get_doc text."},
        text: {type: "string", description: "New or inserted text. Required except for delete. No line breaks."},
        occurrence: {type: "integer", minimum: 1, description: "Which match to change when the phrase appears more than once. 1 is the first."},
      }}},
      save_as: {type: "string", enum: ["new", "version"], description: "Default new: save a new .docx and leave the source unchanged. version: save tracked changes as the next version of item_id."},
      site_id: {type: "string"}, drive_id: {type: "string"}, item_id: {type: "string", description: "Source Word file id. Also the item updated when save_as is version."},
      parent_item_id: {type: "string", description: "Destination folder when save_as is new. Omit when save_as is version."},
    }},
    async execute(_id, a) {
      if (active >= 2) return {isError: true, content: [{type: "text", text: "Two documents are already being generated; try again when they finish"}]};
      active++;
      try {
        validateRedline(a);
        const source = await (deps.download || downloadDoc)(a);
        const redlined = await (deps.redline || redlineBytes)(source, a);
        const saved = a.save_as === "version"
          ? await (deps.replace || replaceVersion)({site_id: a.site_id, drive_id: a.drive_id, item_id: a.item_id, comment: a.author}, redlined.bytes)
          : await (deps.upload || upload)(a, redlined.bytes);
        if (saved?.isError) return saved;
        const summary = JSON.stringify({
          author: redlined.report.author,
          date: redlined.report.date,
          verification: redlined.report.verification,
          edits: redlined.report.edits,
        });
        return {...saved, content: [...(saved.content || []), {type: "text", text: summary}]};
      } catch (error) {
        const message = error?.code || error?.killed ? "Redline failed" : String(error.message || "Redline failed");
        return {isError: true, content: [{type: "text", text: message.slice(0, 500)}]};
      } finally {
        active--;
      }
    },
  };
}

async function downloadDoc(a, fetchImpl) {
  const result = await mcpCall("sharepoint_download_file", {site_id: a.site_id, drive_id: a.drive_id, item_id: a.item_id}, fetchImpl, "office-redline", 9 * 1024 * 1024, "SharePoint download");
  return docxFromDownload(result);
}

function register(api) {
  const agents = api.pluginConfig?.allowedAgents || [];
  const root = api.pluginConfig?.brandWorkspace || brand.ROOT;
  if (![brand.ROOT, "/home/node/.openclaw/workspace"].includes(root)) throw new Error("Unsupported canonical brand workspace");
  api.registerTool(ctx => brand.createLogoTool(ctx, agents, root), {name:"brand_logo_import",optional:true});
  api.registerTool(ctx => brand.createReader(ctx, api.pluginConfig?.brandReaders || agents, root), {name:"brand_profile_get",optional:true});
  api.registerTool(ctx => createTool(ctx, agents, {branding: mode => brand.branding(mode, root)}), {name: "office_document_save", optional: true});
  api.registerTool(ctx => createReviseTool(ctx, agents, {branding: mode => brand.branding(mode, root)}), {name: "office_document_revise", optional: true});
  api.registerTool(ctx => createRedlineTool(ctx, agents), {name: "office_document_redline", optional: true});
}
module.exports = register;
Object.assign(module.exports, {register, governedFetch, readMcpResponse, MCP_URL, validate, validateRedline, validateRevise, render, upload, replaceVersion, redlineBytes, docxFromDownload, createTool, createReviseTool, createRedlineTool});
