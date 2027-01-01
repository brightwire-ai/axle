"use strict";
// Fleet rendering handoff. Kept identical in the hub and spoke plugins; transport and
// persona admission belong to each plugin. No artifact bytes enter text or details.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const MAX_BYTES = 20 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const diagramProperties = {
  source: { type: "string", description: "Mermaid source (without Markdown fences), at most 64 KiB" },
  format: { type: "string", enum: ["png", "svg"] },
  scale: { type: "integer", enum: [1, 2] },
  theme: { type: "string", enum: ["default", "neutral", "brand"] },
  brand: { type: "object", additionalProperties: true, description: "Brand diagram block; required for theme brand" },
  layout: { type: "string", enum: ["dagre", "elk"] },
  background: { type: "string", enum: ["white", "transparent"] },
  maxEdge: { type: "integer", minimum: 512, maximum: 8192 },
  maxNodes: { type: "integer", minimum: 1, maximum: 200 },
};
const htmlProperties = {
  html: { type: "string", description: "Self-contained HTML; inline all assets as data URLs" },
  paper: { type: "string", enum: ["A4", "Letter", "Legal", "A5"] },
  landscape: { type: "boolean" }, marginsIn: { type: "object", additionalProperties: { type: "number" } },
  printBackground: { type: "boolean" }, preferCssPageSize: { type: "boolean" },
  scale: { type: "number", minimum: 0.1, maximum: 2 },
  previews: { type: "integer", minimum: 0, maximum: 10 },
};

function decode(part, mimeType) {
  if (!part || part.mimeType !== mimeType || typeof part.base64 !== "string" || !part.base64.length ||
      part.base64.length > Math.ceil(MAX_BYTES / 3) * 4 || (part.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(part.base64))) {
    throw new Error("invalid render media");
  }
  const bytes = Buffer.from(part.base64, "base64");
  if (bytes.length > MAX_BYTES || bytes.toString("base64") !== part.base64) throw new Error("invalid render media");
  if (mimeType === "image/png" && !bytes.subarray(0, 8).equals(PNG)) throw new Error("invalid render PNG");
  if (mimeType === "application/pdf" && bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("invalid render PDF");
  if (mimeType === "image/svg+xml" && !/^\s*(?:<\?xml[^>]*>\s*)?<svg\b/i.test(bytes.toString("utf8"))) throw new Error("invalid render SVG");
  return bytes;
}

function writeArtifact(ctx, agentId, bytes, ext) {
  // An explicit session workspace is authoritative: never fall back after a failed write.
  const state = process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw";
  const root = ctx && ctx.workspaceDir || (agentId.toLowerCase() === "main" ? path.join(state, "workspace") : path.join(state, "workspace", "personas", agentId));
  try {
    const realRoot = fs.realpathSync(root);
    const dir = path.join(realRoot, "diagrams");
    try { fs.mkdirSync(dir, { mode: 0o750 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error("unsafe directory");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const file = path.join(dir, `${sha256.slice(0, 16)}.${ext}`);
    // Exclusive creation refuses both symlinks and existing files. Verify cached artifacts
    // through O_NOFOLLOW; never truncate a file or hardlink placed by another actor.
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o640); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o777) !== 0o640 || st.size !== bytes.length || !fs.readFileSync(fd).equals(bytes)) throw new Error("unsafe artifact");
      } finally { fs.closeSync(fd); }
      return { file, sha256 };
    }
    try { fs.writeFileSync(fd, bytes); fs.fchmodSync(fd, 0o640); } finally { fs.closeSync(fd); }
    return { file, sha256 };
  } catch (_) { throw new Error("render artifact could not be written inside the persona workspace"); }
}

// Closed output fields prevent artifact/preview blobs on success and failure from leaking.
function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([k]) => !/^(base64|data|artifact|preview|previews)$/i.test(k)).map(([k, v]) => [k, clean(v)]));
  return value;
}

function createRenderTool(kind, ctx, { agentId, request, redact, tenantParameter = true }) {
  if (!agentId || !["diagram", "html"].includes(kind)) return null;
  const properties = kind === "diagram" ? diagramProperties : htmlProperties;
  const name = `${kind}_render`;
  return {
    name, label: kind === "diagram" ? "Render diagram" : "Render HTML to PDF",
    description: `Render ${kind === "diagram" ? "Mermaid to PNG/SVG" : "self-contained HTML to PDF"} through the governed Control API as ${agentId}. ` +
      "Writes the artifact to diagrams/<sha16>.<ext> in your workspace and returns file, sha256, checks, summary plus image previews. Inspect previews before embedding; revise up to three times. No base64 in text.",
    parameters: { type: "object", properties: { ...(tenantParameter ? { tenant: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$", description: "Tenant slug to render for" } } : {}), ...properties }, required: [...(tenantParameter ? ["tenant"] : []), kind === "diagram" ? "source" : "html"], additionalProperties: false },
    async execute(toolCallId, params) {
      const args = params && typeof params === "object" ? params : toolCallId && typeof toolCallId === "object" ? toolCallId : {};
      let status = 0;
      const result = (body, images = []) => ({ content: [{ type: "text", text: redact(JSON.stringify(body)) }, ...images], details: { status: body.status, ok: body.ok, persona: agentId, tool: name } });
      try {
        const tenant = tenantParameter ? args.tenant : process.env.AXLE_TENANT_SLUG;
        if (typeof tenant !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant)) throw new Error("valid tenant slug is required");
        if (Object.keys(args).some(k => !(k in properties) && !(tenantParameter && k === "tenant"))) throw new Error("unknown render parameter");
        const body = Object.fromEntries(Object.keys(properties).filter(k => args[k] !== undefined).map(k => [k, args[k]]));
        const required = kind === "diagram" ? "source" : "html";
        if (typeof body[required] !== "string" || !body[required].trim()) throw new Error(`${required} is required`);
        if (Buffer.byteLength(body[required], "utf8") > (kind === "diagram" ? 64 * 1024 : 10 * 1024 * 1024)) throw new Error("render input exceeds size limit");
        const out = await request({ method: "POST", path: `/api/tenants/${tenant}/render/${kind}`, body });
        status = out.status;
        const b = out.body;
        if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("invalid render response");
        if (!out.ok) return result({ status, ok: false, code: b.code || b.details?.code, error: typeof b.error === "string" ? b.error.slice(0, 2000) : "render failed", details: clean(b.details) });
        const mime = kind === "html" ? "application/pdf" : body.format === "svg" ? "image/svg+xml" : "image/png";
        const bytes = decode(b.artifact, mime);
        const previews = kind === "html" ? b.previews : [b.preview];
        if (!Array.isArray(previews) || previews.length > 10) throw new Error("invalid render previews");
        const images = previews.map(p => { decode(p, "image/png"); return { type: "image", mimeType: "image/png", data: p.base64 }; });
        const artifact = writeArtifact(ctx, agentId, bytes, kind === "html" ? "pdf" : body.format === "svg" ? "svg" : "png");
        return result({ status, ok: true, ...artifact, checks: clean(b.checks || []), summary: clean(b.summary || {}), ...(kind === "html" ? { pages: b.artifact.pages } : {}) }, images);
      } catch (e) {
        return result({ status, ok: false, error: e && e.message ? e.message : "render failed" });
      }
    },
  };
}
module.exports = { createRenderTool };
