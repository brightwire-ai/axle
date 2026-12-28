"use strict";

/**
 * Self-correcting specialist redirect hints (SC05, PRD F8).
 *
 * When enabled (default off), intercepts non-owner tool calls targeting an
 * active exclusive claim in specialists.local.json5 and returns an actionable
 * redirect naming the owning specialist and delegate_to_specialist(...).
 */

const fs = require("node:fs");

const DEFAULT_SPECIALISTS_PATH = "/home/node/.openclaw/overlay/specialists.local.json5";
const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;

function stripJson5CommentsAndTrailingCommas(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      let s = '"';
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === "\\") {
          const e = text[i + 1];
          if (e === q) s += q === "'" ? "'" : '\\"';
          else if (e === "\n") {
            /* continuation */
          } else s += `\\${e}`;
          i += 2;
          continue;
        }
        if (text[i] === '"' && q === "'") s += '\\"';
        else s += text[i];
        i++;
      }
      i++;
      out += `${s}"`;
      continue;
    }
    if (c === ",") {
      let k = i + 1;
      while (k < n && /\s/.test(text[k])) k++;
      if (text[k] === "}" || text[k] === "]") {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

function parseOverlay(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(stripJson5CommentsAndTrailingCommas(raw));
  }
}

let cachedPath = "";
let cachedMtimeMs = -1;
let cachedSize = -1;
let cachedClaims = [];

function resetCache() {
  cachedPath = "";
  cachedMtimeMs = -1;
  cachedSize = -1;
  cachedClaims = [];
}

function loadClaims(filePath) {
  const target = filePath || DEFAULT_SPECIALISTS_PATH;
  try {
    const st = fs.statSync(target);
    if (target === cachedPath && st.mtimeMs === cachedMtimeMs && st.size === cachedSize) {
      return cachedClaims;
    }
    const raw = fs.readFileSync(target, "utf8");
    const doc = parseOverlay(raw);
    const list = Array.isArray(doc && doc.claims) ? doc.claims : [];
    const normalized = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (typeof item.ownerId !== "string" || !AGENT_ID_RE.test(item.ownerId)) continue;
      if (typeof item.server !== "string" || !item.server) continue;
      if (item.exclusivity !== "exclusive-all" && item.exclusivity !== "exclusive-write") continue;
      normalized.push({
        ownerId: item.ownerId,
        domain: typeof item.domain === "string" && item.domain ? item.domain : item.server,
        server: item.server,
        exclusivity: item.exclusivity,
        readTools: new Set(Array.isArray(item.readTools) ? item.readTools : []),
        writeTools: new Set(Array.isArray(item.writeTools) ? item.writeTools : []),
        deleteTools: new Set(Array.isArray(item.deleteTools) ? item.deleteTools : []),
        deniedTools: new Set(Array.isArray(item.deniedTools) ? item.deniedTools : []),
      });
    }
    cachedPath = target;
    cachedMtimeMs = st.mtimeMs;
    cachedSize = st.size;
    cachedClaims = normalized;
    return normalized;
  } catch {
    resetCache();
    return [];
  }
}

function parseMcpTool(toolName) {
  if (typeof toolName !== "string" || !toolName) return null;
  const dunder = toolName.indexOf("__");
  if (dunder > 0) {
    return { server: toolName.slice(0, dunder), tool: toolName.slice(dunder + 2) };
  }
  const slash = toolName.indexOf("/");
  if (slash > 0) {
    return { server: toolName.slice(0, slash), tool: toolName.slice(slash + 1) };
  }
  return null;
}

function resolveAgentId(agentId, sessionId) {
  if (typeof agentId === "string" && AGENT_ID_RE.test(agentId.trim())) {
    return agentId.trim();
  }
  if (typeof sessionId === "string") {
    const m = /^agent:([a-z][a-z0-9-]{0,40})(?::|$)/i.exec(sessionId.trim());
    if (m) return m[1].toLowerCase();
  }
  return "";
}

/**
 * Decide whether a non-owner tool call should receive a specialist redirect hint.
 * @param {string} toolName
 * @param {string | undefined} agentId
 * @param {string | undefined} sessionId
 * @param {{ specialistRedirects?: boolean, specialistsPath?: string }} state
 * @returns {{ redirect: false } | { redirect: true, ownerId: string, domain: string, reason: string }}
 */
function decideSpecialistRedirect(toolName, agentId, sessionId, state) {
  if (!state || state.specialistRedirects !== true) return { redirect: false };
  const parsed = parseMcpTool(toolName);
  if (!parsed) return { redirect: false };
  const caller = resolveAgentId(agentId, sessionId);
  const claims = loadClaims(state.specialistsPath);
  if (!claims.length) return { redirect: false };

  for (const claim of claims) {
    if (caller && caller === claim.ownerId) continue;
    const ownerServer = `${claim.server}-${claim.ownerId}`;
    const isOwnerClient = parsed.server === ownerServer;
    const isBaseServer = parsed.server === claim.server;
    if (!isOwnerClient && !isBaseServer) continue;

    let blocked = false;
    if (isOwnerClient || claim.exclusivity === "exclusive-all") {
      blocked = true;
    } else if (claim.exclusivity === "exclusive-write") {
      // Allow known read tools on base server; block writes, deletes, denied, or unknown tools.
      blocked =
        claim.writeTools.has(parsed.tool) ||
        claim.deleteTools.has(parsed.tool) ||
        claim.deniedTools.has(parsed.tool) ||
        !claim.readTools.has(parsed.tool);
    }

    if (blocked) {
      return {
        redirect: true,
        ownerId: claim.ownerId,
        domain: claim.domain,
        reason: `Tool "${toolName}" belongs to the "${claim.domain}" domain owned by specialist "${claim.ownerId}". Do not call it directly or tell the user you lack access; delegate via delegate_to_specialist(specialist="${claim.ownerId}", objective="...", context="...", expected_output="...").`,
      };
    }
  }

  return { redirect: false };
}

module.exports = {
  DEFAULT_SPECIALISTS_PATH,
  decideSpecialistRedirect,
  parseMcpTool,
  resetCache,
};
