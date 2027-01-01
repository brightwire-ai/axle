"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");
const { parseJson5 } = require("./json5.js");
const store = require("./store.js");

const LOG_PREFIX = "[artifact-outbox]";
const REWRITE_TOOLS = ["message", "sharepoint_upload_file", "sharepoint_replace_file", "office_document_save"];
const DEFAULT_OVERLAY = "/home/node/.openclaw/overlay/agents.local.json5";
const DEFAULT_CONFIG = "/axle/base/openclaw.json";
const CALLER_CAP = 64;

let enabled = true;
let overlayPath = DEFAULT_OVERLAY;
const callers = new Map();

function stateDir() {
  const raw = process.env.OPENCLAW_STATE_DIR;
  return raw && raw.trim() ? raw.trim() : "/home/node/.openclaw/runtime";
}

function remember(toolCallId, caller) {
  if (!toolCallId) return;
  if (callers.size >= CALLER_CAP) {
    const oldest = callers.keys().next().value;
    if (oldest !== undefined) callers.delete(oldest);
  }
  callers.set(toolCallId, caller);
}

async function loadRoster() {
  try {
    const text = await fsp.readFile(overlayPath, "utf8");
    const doc = parseJson5(text);
    const entries = doc && doc.entries && typeof doc.entries === "object" ? doc.entries : {};
    const workspaces = {};
    const rosterIds = [];
    for (const [id, value] of Object.entries(entries)) {
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(id)) continue;
      rosterIds.push(id);
      if (value && typeof value.workspace === "string") workspaces[id] = value.workspace;
    }
    return { workspaces, rosterIds };
  } catch (err) {
    if (err && err.code === "ENOENT") return { workspaces: {}, rosterIds: [] };
    console.warn(`${LOG_PREFIX} roster unreadable`);
    throw new store.HandoffError("Persona work areas could not be confirmed.");
  }
}

function callerFrom(event, ctx) {
  const ev = event && typeof event === "object" ? event : {};
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const agentId = c.agentId || ev.agentId;
  const workspaceDir = c.workspaceDir || ev.workspaceDir;
  return {
    agentId: typeof agentId === "string" ? agentId : "",
    workspaceDir: typeof workspaceDir === "string" ? workspaceDir : "",
  };
}

function configPath() {
  const raw = process.env.OPENCLAW_CONFIG_PATH;
  return raw && raw.trim() ? raw.trim() : DEFAULT_CONFIG;
}

async function workspaceRootFromConfig() {
  try {
    const text = await fsp.readFile(configPath(), "utf8");
    const doc = parseJson5(text);
    const root = doc && doc.agents && doc.agents.defaults && typeof doc.agents.defaults.workspace === "string"
      ? doc.agents.defaults.workspace.trim()
      : "";
    return root && path.isAbsolute(root) ? root : "";
  } catch {
    return "";
  }
}

// The gateway (server) tool context carries agentId but no workspaceDir
// (OpenClaw 2026.9.5 sets it only for embedded runs), so without this every
// publish was refused. Mirrors the host's own resolution: the overlay's
// explicit per-persona workspace, else agents.defaults.workspace + "/" + id.
async function resolveWorkspaceDir(who, workspaces) {
  if (who.workspaceDir) return who.workspaceDir;
  const id = who.agentId;
  if (!id || id !== path.basename(id) || id === "." || id === "..") return "";
  const declared = workspaces && typeof workspaces[id] === "string" ? workspaces[id].trim() : "";
  if (declared && path.isAbsolute(declared)) return declared;
  const root = await workspaceRootFromConfig();
  if (!root) return "";
  const candidate = path.join(root, id);
  try {
    const st = await fsp.stat(candidate);
    return st.isDirectory() ? candidate : "";
  } catch {
    return "";
  }
}

function collectStrings(value, out, depth) {
  if (depth > 6 || value == null) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

function mediaPathsFrom(value) {
  const strings = [];
  collectStrings(value, strings, 0);
  const found = [];
  for (const text of strings) {
    const matches = text.match(/\/[^\s"'`]+/g) || [];
    for (const candidate of matches) {
      if (candidate.includes(`${path.sep}media${path.sep}browser${path.sep}`) || candidate.includes(`${path.sep}media${path.sep}outbound${path.sep}`)) {
        if (!found.includes(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

function createAfterToolCallHandler() {
  return async function afterToolCall(event, ctx) {
    if (!enabled) return undefined;
    const ev = event && typeof event === "object" ? event : {};
    const who = callerFrom(ev, ctx);
    if (!who.agentId) return undefined;
    const paths = mediaPathsFrom(ev.result || ev.content || ev.output || ev);
    if (!paths.length) return undefined;
    try {
      const roster = await loadRoster();
      for (const sourcePath of paths) {
        try {
          await store.recordMediaWriter({
            stateDir: stateDir(),
            sourcePath,
            agentId: who.agentId,
            workspaces: roster.workspaces,
            rosterIds: roster.rosterIds,
          });
        } catch {
          // A path that is not a media-store file, or already owned, stays unchanged.
        }
      }
    } catch (err) {
      console.warn(`${LOG_PREFIX} media writer record failed`);
    }
    return undefined;
  };
}

function createBeforeToolCallHandler() {
  return async function beforeToolCall(event, ctx) {
    if (!enabled) return undefined;
    const ev = event && typeof event === "object" ? event : {};
    const name = typeof ev.toolName === "string" ? ev.toolName : "";
    const who = callerFrom(ev, ctx);
    if (name === "artifact_publish" || name === "artifact_office_package") {
      const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
      if (!toolCallId || !who.agentId) {
        return { block: true, blockReason: "This call is not tied to a persona." };
      }
      remember(toolCallId, who);
      return undefined;
    }
    // An MCP-served tool reaches the model as <safe server name>__<tool>
    // (OpenClaw agent-bundle-mcp-names buildSafeToolName), so the hub's
    // sharepoint_* tools arrive here as e.g. sharepoint__sharepoint_upload_file.
    // Match the canonical name as the whole name or as the __-suffix.
    const canonical = REWRITE_TOOLS.find((t) => name === t || name.endsWith(`__${t}`));
    if (!canonical) {
      return undefined;
    }
    try {
      const roster = canonical === "office_document_save" ? await loadRoster() : { workspaces: {}, rosterIds: [] };
      const workspaceDir = canonical === "office_document_save" ? await resolveWorkspaceDir(who, roster.workspaces) : who.workspaceDir;
      const rewritten = await store.rewriteToolParams(canonical, ev.params, {
        stateDir: stateDir(),
        now: Date.now(),
        agentId: who.agentId,
        workspaceDir,
        workspaces: roster.workspaces,
        rosterIds: roster.rosterIds,
      });
      return rewritten ? { params: rewritten } : undefined;
    } catch (err) {
      if (err instanceof store.HandoffError) return { block: true, blockReason: err.message };
      console.warn(`${LOG_PREFIX} rewrite failed`);
      return { block: true, blockReason: "Artifact handoff failed." };
    }
  };
}

async function executePublish(toolCallId, params) {
  const who = callers.get(toolCallId);
  callers.delete(toolCallId);
  if (!enabled) return store.errorResult(new store.HandoffError("Artifact handoff is not enabled."));
  if (!who) return store.errorResult(new store.HandoffError("This call is not tied to a persona."));
  const p = params && typeof params === "object" ? params : {};
  try {
    const roster = await loadRoster();
    const published = await store.publishFile({
      sourcePath: p.path,
      displayName: p.name,
      agentId: who.agentId,
      workspaceDir: await resolveWorkspaceDir(who, roster.workspaces),
      workspaces: roster.workspaces,
      rosterIds: roster.rosterIds,
      stateDir: stateDir(),
    });
    console.log(JSON.stringify({ audit: "artifact-outbox", op: "publish", ok: true, agentId: who.agentId, bytes: published.size }));
    return store.textResult(published);
  } catch (err) {
    console.log(JSON.stringify({ audit: "artifact-outbox", op: "publish", ok: false, agentId: who.agentId }));
    return store.errorResult(err);
  }
}

async function executeOffice(toolCallId, params) {
  const who = callers.get(toolCallId);
  callers.delete(toolCallId);
  if (!enabled) return store.errorResult(new store.HandoffError("Artifact handoff is not enabled."));
  if (!who) return store.errorResult(new store.HandoffError("This call is not tied to a persona."));
  const p = params && typeof params === "object" ? params : {};
  try {
    const packed = await store.officeFromHandle({
      format: p.format,
      handle: p.artifact,
      displayName: p.name,
      agentId: who.agentId,
      stateDir: stateDir(),
    });
    console.log(JSON.stringify({ audit: "artifact-outbox", op: "office", ok: true, agentId: who.agentId, bytes: packed.size }));
    return store.textResult(packed);
  } catch (err) {
    console.log(JSON.stringify({ audit: "artifact-outbox", op: "office", ok: false, agentId: who.agentId }));
    return store.errorResult(err);
  }
}

const PUBLISH_TOOL = {
  name: "artifact_publish",
  description: [
    "Hand off a file you produced so the originating conversation can attach it in Teams, upload it to SharePoint, or embed it in Word or PowerPoint.",
    "path is a file inside YOUR work area, including site-renders and site/media, or a browser screenshot path the browser tool just returned (the media store). Your directory counts even when it sits inside the main workspace root.",
    "Returns a handle axle-artifact:<id>, the file name, byte size, sha256, and PNG width and height. The handle is not a filesystem path. Put the handle in your reply to the parent conversation.",
    "Do not pass another persona's path, a path outside your work area, or file bytes.",
    "The parent attaches it with the message tool by passing the handle as media or filePath.",
    "SharePoint: pass the handle as content_base64 on sharepoint_upload_file or sharepoint_replace_file. Do not pass a filesystem path.",
    "Word: a line by itself in office_document_save content, `!image <handle>`, embeds the PNG from your own diagrams directory.",
    "PowerPoint: office_document_save does not take image lines. Call artifact_office_package with the handle and format pptx, then upload that new handle.",
  ].join(" "),
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", description: "File inside your work area, or a browser screenshot path." },
      name: { type: "string", description: "File name to show. A single name, not a path." },
    },
  },
  async execute(toolCallId, params) {
    return executePublish(toolCallId, params);
  },
};

const OFFICE_TOOL = {
  name: "artifact_office_package",
  description: [
    "Embed one published PNG in a new Word (.docx) or PowerPoint (.pptx) file.",
    "artifact is an axle-artifact handle from artifact_publish. format is docx or pptx.",
    "Returns a new handle for the Office file. Upload that handle with sharepoint_upload_file as content_base64, or attach it with the message tool.",
    "The PNG bytes are unchanged, so the image keeps its pixel size. Does not read a filesystem path and does not overwrite a SharePoint file.",
  ].join(" "),
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["format", "artifact"],
    properties: {
      format: { type: "string", enum: ["docx", "pptx"] },
      artifact: { type: "string", description: "axle-artifact handle of a PNG." },
      name: { type: "string", description: "File name ending in .docx or .pptx. A single name, not a path." },
    },
  },
  async execute(toolCallId, params) {
    return executeOffice(toolCallId, params);
  },
};

function register(pluginApi) {
  const cfg = pluginApi && pluginApi.pluginConfig;
  enabled = !(cfg && cfg.enabled === false);
  console.log(`${LOG_PREFIX} enabled=${enabled}`);
  if (!enabled) return;
  try {
    if (pluginApi && typeof pluginApi.registerTool === "function") {
      pluginApi.registerTool(PUBLISH_TOOL);
      pluginApi.registerTool(OFFICE_TOOL);
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX} registerTool skipped:`, err && err.message ? err.message : err);
  }
  try {
    if (pluginApi && typeof pluginApi.on === "function") {
      pluginApi.on("before_tool_call", createBeforeToolCallHandler(), { priority: 50 });
      pluginApi.on("after_tool_call", createAfterToolCallHandler(), { priority: 50 });
      console.log(`${LOG_PREFIX} before_tool_call hook attached (priority 50)`);
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX} before_tool_call attach failed:`, err && err.message ? err.message : err);
  }
}

module.exports = register;
module.exports.register = register;
module.exports.createBeforeToolCallHandler = createBeforeToolCallHandler;
module.exports.createAfterToolCallHandler = createAfterToolCallHandler;
module.exports.store = store;
module.exports._callersForTests = callers;
module.exports._setEnabledForTests = (value) => {
  enabled = value !== false;
};
module.exports._setOverlayForTests = (file) => {
  overlayPath = file || DEFAULT_OVERLAY;
};
