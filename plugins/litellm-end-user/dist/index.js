"use strict";
/**
 * litellm-end-user — fleet plugin (agent spend attribution + G2.1 governance capture)
 *
 * Problem: OpenClaw model transport does not send OpenAI `user` / LiteLLM
 * `end_user`. SpendLogs agent column stays empty → My Costs by-agent blank.
 *
 * OpenClaw model calls use undici runtime fetch via fetchWithSsrFGuard /
 * fetchWithRuntimeDispatcher — NOT always globalThis.fetch. So we must patch:
 *   1) globalThis.fetch
 *   2) the undici the MCP transport uses (require('undici/index.js')), not a bare require('undici')
 *   3) http/https.request (fallback)
 *   4) http.ClientRequest. The spoke control-api plugin constructs it directly so the
 *      egress proxy's request wrapper cannot divert loopback. site_preview_push uses
 *      that path. SharePoint MCP uses undici and already receives the Teams user.
 *
 * Identity (Casey 2026-08-04 — human-owner doctrine, seat stamp hub consolidation plan 4.4):
 *   - Human MM/Pulse sender wins as end_user on interactive turns → mm:<id> / kc:<sub> / msteams:<id>
 *   - Every call also carries agent:<seat id> from the session key (including main). agent:unknown
 *     remains only when the session has no agent id.
 *   - Scheduled work adds job:<declaration key>, job:heartbeat, or job:subagent. The seat stays the
 *     end_user; the job is a tag, not a persona.
 *   - Subagent with a known human initiator keeps that human as end_user.
 *   - Surface kept in litellm_metadata.bw_surface for byAgent panels
 *
 * G2.1 governance capture (default OFF — GOVERNANCE_CAPTURE=1 to enable ingest):
 *   - Mint correlation_id (uuid v4) per human turn / agent run
 *   - Inject litellm_metadata.bw_correlation_id + metadata.bw_correlation_id
 *   - Header x-bw-correlation-id on outbound proxy requests when possible
 *   - Best-effort POST human_in draft to fleet-api governance ingest (fail-open)
 *   - Lightweight inline detectors (secret_exfil_attempt / jailbreak_probe)
 *   - Never log message bodies; never throw / block chat on ingest failure
 *
 * Attribution tags (budget control plane PRD phase 1, B-D9 persona/tenant half):
 *   - litellm_metadata.tags += agent:<agentId> (from the session key) and tenant:<slug>
 *     (AXLE_TENANT_SLUG, rendered into gateway-env by the spoke chart). LiteLLM reads request
 *     tags from `litellm_metadata` once that key exists (get_metadata_variable_name_from_kwargs),
 *     which this plugin always sets; SpendLogs.request_tags then carries them.
 *   - A human end_user also adds human:<tag> (human:mm:<id>, human:kc:<sub>, human:msteams:<uuid>)
 *     so tag daily activity can report per-human spend without turning the human into a persona.
 *     Compaction and fallback reuse the session's agent tag. Loopback MCP calls also get
 *     x-axle-agent (the seat) and x-axle-human (the human tag).
 *
 * Budget-exhausted notice (PRD gap 5): LiteLLM answers an exhausted key or team budget with
 * HTTP 429 `type: budget_exceeded`, and OpenClaw classifies every 429 as a rate limit ("The model
 * request was rate-limited. Please try again in a few minutes."). The fetch wrapper notes a
 * budget_exceeded answer from the proxy; the `message_sending` hook replaces OpenClaw's
 * rate-limit copy with the budget message (reset date = 1st of next month UTC, LiteLLM `30d`)
 * while that note is fresh. Any successful proxy answer clears the note. OpenClaw core untouched.
 *
 * Fail-open everywhere. Requires:
 *   plugins.entries.litellm-end-user.hooks.allowConversationAccess=true
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const Module = require("module");
const passthrough = require("./passthrough");

const STATE_DIR_DEFAULT = path.join(os.homedir(), ".openclaw", "state", "litellm-end-user");
const LOG_PREFIX = "[litellm-end-user]";
const GOVERNANCE_POLICY_VERSION = "gateway-inline-v1";
const DEFAULT_GOVERNANCE_INGEST_URL = "http://10.128.0.10:8080/api/governance/events";

let PATCHED = false;
let PROXY_SUBSTR = "10.128.15.243";
// Budget-exhausted notice (see header). BUDGET_EXHAUSTED = { at, entity } after a budget_exceeded answer.
const DEFAULT_BUDGET_MESSAGE =
  "⚠️ This workspace has used its AI budget for the month. It resets on {resetDate}. Ask your admin to raise it.";
let BUDGET_NOTICE_ENABLED = true;
let BUDGET_MESSAGE = DEFAULT_BUDGET_MESSAGE;
let BUDGET_WINDOW_MS = 15 * 60 * 1000;
let BUDGET_EXHAUSTED = null;
let DEFAULT_TAG = "agent:unknown";
let STATE_DIR = STATE_DIR_DEFAULT;
let PASSTHROUGH_GOVERNED_PORT = "";

// OpenClaw loads this plugin once per runtime (gateway hooks, then the agent
// turn). Each copy is a separate module, so the copy that wraps undici.fetch
// is not the copy whose hooks run. Identity lives on one process slot keyed by
// session. Loopback actor stamping reads the in-flight tool call on that slot,
// never the previous turn's session.
const SHARED_STATE_KEY = Symbol.for("axle.litellm-end-user.state");
function sharedState() {
  const g = globalThis;
  if (!g[SHARED_STATE_KEY]) {
    g[SHARED_STATE_KEY] = {
      tags: new Map(),
      corr: new Map(),
      currentTag: "agent:unknown",
      currentSurface: "unknown",
      currentSession: null,
      currentCorrelationId: null,
    };
  }
  return g[SHARED_STATE_KEY];
}
const BAGS = sharedState();
const SESSION_TAGS = BAGS.tags;
/** @type {Map<string, { correlationId: string, ts: number, messageBody?: string }>} */
const SESSION_CORR = BAGS.corr;
// Subagent and channel session keys accumulate for the life of the process. The correlation
// map also keeps message bodies. Cap both so a long-lived hub gateway cannot retain one entry
// per spawned session. The just-written key is kept even when that puts the map at the cap.
const SESSION_CACHE_MAX = 256;
const SESSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SESSION_CORR_BODY_MAX = 32 * 1024;

function boundCachedMessageBody(body) {
  if (body == null) return body;
  const text = String(body);
  if (text.length <= SESSION_CORR_BODY_MAX) return text;
  return text.slice(0, SESSION_CORR_BODY_MAX);
}

function pruneSessionMap(map, now, keepKey) {
  const cutoff = now - SESSION_CACHE_TTL_MS;
  for (const [key, value] of map) {
    if (key === keepKey) continue;
    const ts = value && typeof value.ts === "number" ? value.ts : 0;
    if (ts < cutoff) map.delete(key);
  }
  if (map.size <= SESSION_CACHE_MAX) return;
  const ranked = [];
  for (const [key, value] of map) {
    if (key === keepKey) continue;
    ranked.push([key, value && typeof value.ts === "number" ? value.ts : 0]);
  }
  ranked.sort((a, b) => a[1] - b[1]);
  for (const [key] of ranked) {
    if (map.size <= SESSION_CACHE_MAX) break;
    map.delete(key);
  }
}

function pruneSessionCaches(now, keepKey) {
  const t = typeof now === "number" ? now : Date.now();
  const keep = keepKey ? String(keepKey) : null;
  pruneSessionMap(SESSION_TAGS, t, keep);
  pruneSessionMap(SESSION_CORR, t, keep);
}
let INJECT_COUNT = 0;
let LAST_INJECT = null;
let GOVERNANCE_POST_COUNT = 0;
let LAST_GOVERNANCE = null;

function ensureDir(d) {
  try {
    fs.mkdirSync(d, { recursive: true });
  } catch (_) {}
}

function safeKey(sessionKey) {
  return crypto.createHash("sha256").update(String(sessionKey || "")).digest("hex").slice(0, 24);
}

function mintCorrelationId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Node < 14.17 fallback
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function persistTag(sessionKey, tag, surface) {
  if (!sessionKey || !tag) return;
  const surf = surface || surfaceFromSessionKey(sessionKey) || "unknown";
  SESSION_TAGS.set(String(sessionKey), { tag: String(tag), surface: surf, ts: Date.now() });
  pruneSessionCaches(Date.now(), sessionKey);
  BAGS.currentTag = String(tag);
  BAGS.currentSurface = String(surf);
  BAGS.currentSession = String(sessionKey);
  try {
    ensureDir(STATE_DIR);
    fs.writeFileSync(
      path.join(STATE_DIR, safeKey(sessionKey) + ".json"),
      JSON.stringify({ sessionKey, tag, surface: surf, ts: Date.now() }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(STATE_DIR, "current.json"),
      JSON.stringify({ sessionKey, tag, surface: surf, ts: Date.now() }),
      "utf8"
    );
  } catch (_) {}
}

function persistCorrelation(sessionKey, correlationId, extra) {
  if (!correlationId) return;
  const cid = String(correlationId);
  BAGS.currentCorrelationId = cid;
  if (sessionKey) {
    const prev = SESSION_CORR.get(String(sessionKey)) || {};
    const storedBody =
      extra && extra.messageBody != null ? boundCachedMessageBody(extra.messageBody) : prev.messageBody;
    SESSION_CORR.set(String(sessionKey), {
      correlationId: cid,
      ts: Date.now(),
      messageBody: storedBody != null ? boundCachedMessageBody(storedBody) : storedBody,
    });
    pruneSessionCaches(Date.now(), sessionKey);
    try {
      ensureDir(STATE_DIR);
      const p = path.join(STATE_DIR, safeKey(sessionKey) + ".corr.json");
      fs.writeFileSync(
        p,
        JSON.stringify({
          sessionKey: String(sessionKey),
          correlationId: cid,
          ts: Date.now(),
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(STATE_DIR, "current-corr.json"),
        JSON.stringify({ sessionKey: String(sessionKey), correlationId: cid, ts: Date.now() }),
        "utf8"
      );
    } catch (_) {}
  }
}

function loadCorrelation(sessionKey) {
  if (sessionKey && SESSION_CORR.has(String(sessionKey))) {
    return SESSION_CORR.get(String(sessionKey)).correlationId || null;
  }
  if (sessionKey) {
    try {
      const p = path.join(STATE_DIR, safeKey(sessionKey) + ".corr.json");
      if (fs.existsSync(p)) {
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        if (j && j.correlationId) {
          SESSION_CORR.set(String(sessionKey), {
            correlationId: j.correlationId,
            ts: j.ts || Date.now(),
          });
          pruneSessionCaches(Date.now(), sessionKey);
          return j.correlationId;
        }
      }
    } catch (_) {}
  }
  if (BAGS.currentCorrelationId) return BAGS.currentCorrelationId;
  try {
    const cur = path.join(STATE_DIR, "current-corr.json");
    if (fs.existsSync(cur)) {
      const j = JSON.parse(fs.readFileSync(cur, "utf8"));
      if (j && j.correlationId) return j.correlationId;
    }
  } catch (_) {}
  return null;
}

/** Exact session stamp only — no current.json / CURRENT_* fallthrough. */
function loadIdentityExact(sessionKey) {
  if (!sessionKey) return null;
  if (SESSION_TAGS.has(String(sessionKey))) {
    const e = SESSION_TAGS.get(String(sessionKey));
    return { tag: e.tag, surface: e.surface || "unknown" };
  }
  try {
    const p = path.join(STATE_DIR, safeKey(sessionKey) + ".json");
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && j.tag) {
        SESSION_TAGS.set(String(sessionKey), {
          tag: j.tag,
          surface: j.surface || "unknown",
          ts: j.ts || Date.now(),
        });
        pruneSessionCaches(Date.now(), sessionKey);
        return { tag: j.tag, surface: j.surface || "unknown" };
      }
    }
  } catch (_) {}
  return null;
}

function loadIdentity(sessionKey) {
  const exact = loadIdentityExact(sessionKey);
  if (exact) return exact;
  try {
    const cur = path.join(STATE_DIR, "current.json");
    if (fs.existsSync(cur)) {
      const j = JSON.parse(fs.readFileSync(cur, "utf8"));
      if (j && j.tag) return { tag: j.tag, surface: j.surface || "unknown" };
    }
  } catch (_) {}
  return { tag: BAGS.currentTag || DEFAULT_TAG, surface: BAGS.currentSurface || "unknown" };
}

function loadTag(sessionKey) {
  return loadIdentity(sessionKey).tag;
}

function surfaceFromSessionKey(sessionKey) {
  const sk = String(sessionKey || "");
  if (sk.includes(":cron:") || sk.includes("cron:")) return "cron";
  if (sk.includes("heartbeat")) return "heartbeat";
  if (sk.includes("subagent:")) return "subagent";
  if (sk.includes(":msteams:") || sk.includes("msteams:")) return "msteams";
  if (sk.includes(":mattermost:")) return "mattermost";
  if (sk.includes("pulse") || sk.includes("webchat") || sk.includes("openwebui")) return "pulse";
  const agentMatch = sk.match(/(?:^|:)agent:([a-zA-Z0-9_-]+)/);
  if (agentMatch && agentMatch[1]) return `agent:${agentMatch[1]}`;
  return "unknown";
}

/** Parse a cron job id/name from sessionKey. Common patterns:
 *   agent:main:cron:<jobId>:run:<runId>
 *   :cron:<jobId>:
 * Sanitizes to [a-zA-Z0-9._-], collapses repeats, slices 0..48. Returns null if empty.
 */
function extractCronJobRef(sessionKey) {
  try {
    const sk = String(sessionKey || "");
    if (!sk) return null;
    // Match :cron:<jobId> — capture everything up to the next :run: or : or end
    const m = sk.match(/:cron:([^:]+?)(?::run:|:|$)/);
    if (!m || !m[1]) return null;
    let ref = m[1];
    // Sanitize: replace non [a-zA-Z0-9._-] with `-`, collapse, slice 0..48
    ref = ref.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
    ref = ref.slice(0, 48);
    return ref || null;
  } catch (_) {
    return null;
  }
}

/** Autonomous-only tags from sessionKey. Interactive main agent is NOT autonomous. */
function resolveAutonomousFromSessionKey(sessionKey) {
  const sk = String(sessionKey || "");
  if (sk.includes(":cron:") || sk.includes("cron:")) {
    const jobRef = extractCronJobRef(sk);
    return jobRef ? `agent:cron:${jobRef}` : "agent:cron";
  }
  if (sk.includes("heartbeat")) return "agent:heartbeat";
  if (sk.includes("subagent:")) {
    const m = sk.match(/subagent:([a-zA-Z0-9_-]+)/);
    return m ? `agent:subagent-${m[1].slice(0, 12)}` : "agent:subagent";
  }
  // isolated cron-like agent turns without :cron: marker
  if (sk.includes(":agent:") && sk.includes(":run:")) {
    // e.g. agent:main:cron:<id>:run:<id> already caught; other run keys stay null
  }
  return null;
}

// Back-compat export name used by tests / _internal
function resolveFromSessionKey(sessionKey) {
  return resolveAutonomousFromSessionKey(sessionKey);
}

function isHumanTag(tag) {
  const t = String(tag || "");
  return t.startsWith("mm:") || t.startsWith("kc:") || t.startsWith("msteams:");
}

/** Check if a value looks like an RFC 4122 UUID (hyphenated hex). Strips mm:/msteams:/user: prefixes first. */
function isUuidLike(value) {
  if (value == null) return false;
  let s = String(value).trim();
  if (!s) return false;
  // strip known channel prefixes
  if (s.startsWith("mm:")) s = s.slice(3);
  else if (s.startsWith("msteams:")) s = s.slice(8);
  else if (s.toLowerCase().startsWith("user:")) s = s.slice(5);
  s = s.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

function isSubagentSession(sessionKey, surface) {
  if (surface === "subagent") return true;
  return String(sessionKey || "").includes("subagent:");
}

/**
 * Collect parent/requester session keys from event/ctx (and nested metadata).
 * Pure aside from reading plain object fields. Fail-open.
 */
function extractParentSessionKeys(event, ctx) {
  const keys = [];
  const seen = new Set();
  const push = (raw) => {
    if (raw == null) return;
    const s = String(raw).trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    keys.push(s);
  };
  const fieldNames = [
    "spawnedBy",
    "parentSessionKey",
    "requesterSessionKey",
    "originatingSessionKey",
    "spawned_by",
    "parent_session_key",
    "requester_session_key",
    "originating_session_key",
  ];
  const bags = [];
  try {
    if (event && typeof event === "object") bags.push(event);
    if (ctx && typeof ctx === "object") bags.push(ctx);
    if (event && event.metadata && typeof event.metadata === "object") bags.push(event.metadata);
    if (event && event.meta && typeof event.meta === "object") bags.push(event.meta);
    if (ctx && ctx.metadata && typeof ctx.metadata === "object") bags.push(ctx.metadata);
    if (ctx && ctx.meta && typeof ctx.meta === "object") bags.push(ctx.meta);
  } catch (_) {}
  for (const bag of bags) {
    for (const f of fieldNames) {
      try {
        if (bag && bag[f] != null) push(bag[f]);
      } catch (_) {}
    }
  }
  return keys;
}

function agentIdFromSessionKey(sessionKey) {
  const sk = String(sessionKey || "");
  const m = sk.match(/(?:^|:)agent:([a-zA-Z0-9_-]+)/);
  return m && m[1] ? m[1] : "main";
}

/**
 * Best-effort read of OpenClaw sessions store for parent linkage fields.
 * Finished children often lack these — missing is fine (fail-open).
 */
function readSessionsStoreParentKeys(sessionKey) {
  const keys = [];
  try {
    if (!sessionKey) return keys;
    const home = os.homedir();
    const agentId = agentIdFromSessionKey(sessionKey);
    const paths = [
      path.join(home, ".openclaw", "agents", agentId, "sessions", "sessions.json"),
    ];
    if (agentId !== "main") {
      paths.push(path.join(home, ".openclaw", "agents", "main", "sessions", "sessions.json"));
    }
    const fieldNames = [
      "spawnedBy",
      "parentSessionKey",
      "requesterSessionKey",
      "originatingSessionKey",
    ];
    for (const storePath of paths) {
      try {
        if (!fs.existsSync(storePath)) continue;
        const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
        if (!store || typeof store !== "object") continue;
        const entry = store[String(sessionKey)];
        if (!entry || typeof entry !== "object") continue;
        for (const f of fieldNames) {
          if (entry[f] != null && String(entry[f]).trim()) keys.push(String(entry[f]).trim());
        }
        const meta = entry.metadata || entry.meta;
        if (meta && typeof meta === "object") {
          for (const f of fieldNames) {
            if (meta[f] != null && String(meta[f]).trim()) keys.push(String(meta[f]).trim());
          }
        }
        break;
      } catch (_) {}
    }
  } catch (_) {}
  return keys;
}

/**
 * P2: resolve human initiator for a subagent child from parent chain / CURRENT.
 * Only call when child is a subagent session. Never throws.
 */
function resolveParentHumanTag(event, ctx, childSessionKey) {
  try {
    const parentKeys = [];
    const seen = new Set();
    const addAll = (arr) => {
      for (const k of arr || []) {
        const s = String(k || "").trim();
        if (!s || s === String(childSessionKey || "") || seen.has(s)) continue;
        seen.add(s);
        parentKeys.push(s);
      }
    };
    addAll(extractParentSessionKeys(event, ctx));
    addAll(readSessionsStoreParentKeys(childSessionKey));

    for (const pk of parentKeys) {
      const id = loadIdentityExact(pk);
      if (id && isHumanTag(id.tag)) {
        passthrough.noteOrigin(childSessionKey, pk);
        return String(id.tag);
      }
    }

    // Same-process fallback: CURRENT is a different non-subagent session with human tag.
    // Do not inherit from another subagent CURRENT (avoids chaining noise).
    if (BAGS.currentSession && String(BAGS.currentSession) !== String(childSessionKey || "")) {
      const curSk = String(BAGS.currentSession);
      const curIsSub =
        surfaceFromSessionKey(curSk) === "subagent" || curSk.includes("subagent:");
      if (!curIsSub) {
        if (isHumanTag(BAGS.currentTag)) {
          passthrough.noteOrigin(childSessionKey, curSk);
          return String(BAGS.currentTag);
        }
        const curId = loadIdentityExact(curSk);
        if (curId && isHumanTag(curId.tag)) {
          passthrough.noteOrigin(childSessionKey, curSk);
          return String(curId.tag);
        }
      }
    }
  } catch (_) {}
  return null;
}

function normalizeSenderCandidate(raw) {
  if (raw == null) return null;
  let sid = String(raw).trim();
  if (!sid) return null;
  // channel prefixes from OpenClaw envelopes: user:<id>, mattermost:user:<id>, mm:<id>, msteams:<id>
  // msteams:user:ID is a double-prefix to strip; bare msteams:ID returned as-is
  if (sid.startsWith("mm:") || sid.startsWith("kc:")) return sid;
  if (sid.startsWith("msteams:") && !sid.toLowerCase().startsWith("msteams:user:")) return sid;
  if (sid.startsWith("agent:")) return null;
  const prefixes = ["user:", "mattermost:", "mmuser:", "msteams:user:", "msteams:"];
  for (const p of prefixes) {
    if (sid.toLowerCase().startsWith(p)) {
      sid = sid.slice(p.length);
      break;
    }
  }
  // mattermost:user:ID or msteams:user:ID double prefix
  if (sid.toLowerCase().startsWith("user:")) sid = sid.slice(5);
  sid = sid.trim();
  if (!sid || sid.startsWith("agent:") || sid.includes("@openclaw") || sid === "unknown") return null;
  // reject channel/room ids mistaken as users (very long bot channel keys still ok if pure alnum)
  return sid;
}

/** Entra object id carried by a Teams DM session key, for that key only. */
function msteamsDirectOid(sessionKey) {
  const m = /^agent:[A-Za-z0-9_-]+:msteams:direct:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
    String(sessionKey || "").trim()
  );
  return m ? m[1].toLowerCase() : null;
}

function nestedAad(obj) {
  if (!obj || typeof obj !== "object") return null;
  return obj.aadObjectId || obj.aad_object_id || null;
}

function extractHumanTag(event, ctx, sessionKey) {
  const meta = (event && (event.metadata || event.meta)) || (ctx && ctx.metadata) || {};
  const kcSub =
    meta.sub ||
    meta.kcSub ||
    meta.keycloakSub ||
    meta.ssoSub ||
    (event && (event.sub || event.kcSub)) ||
    (ctx && (ctx.sub || ctx.kcSub)) ||
    null;
  if (kcSub && String(kcSub).trim()) {
    return `kc:${String(kcSub).trim()}`;
  }

  const channelSender = ctx && ctx.channelContext && ctx.channelContext.sender;
  const candidates = [
    nestedAad(event && event.sender),
    nestedAad(ctx && ctx.sender),
    nestedAad(channelSender),
    nestedAad(meta.sender),
    event && event.aadObjectId,
    ctx && ctx.aadObjectId,
    meta.aadObjectId,
    event && (event.senderId || event.sender_id || event.SenderId),
    ctx && (ctx.senderId || ctx.SenderId || ctx.sender_id),
    event && event.sender && event.sender.id,
    ctx && ctx.sender && ctx.sender.id,
    channelSender && channelSender.id,
    meta.sender && meta.sender.id,
    event && event.senderName,
    event && event.from,
    ctx && ctx.from,
    meta.senderId,
    meta.user_id,
    meta.userId,
    meta.from,
    event && event.message && (event.message.senderId || event.message.user_id || event.message.userId),
  ];

  const sk = String(sessionKey || "");
  const surface = surfaceFromSessionKey(sessionKey);
  const isMsteamsSession = surface === "msteams" || sk.includes(":msteams:") || sk.includes("msteams:");
  const isMattermostSession = surface === "mattermost" || sk.includes(":mattermost:");

  // Prefer an Entra object id over a Bot Framework id or a display name. 2026.9.5 still
  // copies sender.id (aadObjectId, else from.id) onto SenderId; aadObjectId is also read
  // from channelContext.sender when that is the only place it appears.
  let fallback = null;
  for (const c of candidates) {
    const sid = normalizeSenderCandidate(c);
    if (!sid) continue;
    let tag;
    if (sid.startsWith("mm:") || sid.startsWith("kc:") || sid.startsWith("msteams:")) tag = sid;
    else if (isMsteamsSession || isUuidLike(sid)) tag = `msteams:${sid}`;
    else if (isMattermostSession) tag = `mm:${sid}`;
    else tag = `mm:${sid}`;
    const oid = actorOidFromTag(tag);
    if (oid) return `msteams:${oid}`;
    if (tag.startsWith("mm:") || tag.startsWith("kc:")) return tag;
    if (!fallback) fallback = tag;
  }
  return fallback;
}

function resolveIdentity(event, ctx) {
  try {
    const sessionKey =
      (event && event.sessionKey) ||
      (ctx && ctx.sessionKey) ||
      null;
    const surface = surfaceFromSessionKey(sessionKey);

    // 1) Human owner first (interactive MM/Pulse and subagents with sender).
    // A non-oid msteams tag (Bot Framework 29: id, display name) does not count when
    // this DM session key already carries the Entra object id.
    const human = extractHumanTag(event, ctx, sessionKey);
    if (human && (human.startsWith("mm:") || human.startsWith("kc:") || actorOidFromTag(human))) {
      return { tag: human, sessionKey, surface };
    }

    // 1b) Preserve previously-stamped human owner for THIS session only (exact key).
    // before_agent_run / cron-wake continuations often lack senderId and must NOT
    // clobber mm:/kc: down to agent:main (human-owner doctrine, Casey 2026-08-04).
    // Use exact load so cron/heartbeat cannot steal CURRENT human via current.json.
    if (sessionKey) {
      const prev = loadIdentityExact(sessionKey);
      if (
        prev &&
        isHumanTag(prev.tag) &&
        (prev.tag.startsWith("mm:") || prev.tag.startsWith("kc:") || actorOidFromTag(prev.tag))
      ) {
        return { tag: prev.tag, sessionKey, surface: prev.surface || surface };
      }
    }

    // 1c) P2 — subagent inherits human initiator from parent/requester chain.
    // Only when child is subagent; surface stays subagent for byAgent; human owns spend tag.
    // Fail-open: if no parent human, fall through to autonomous agent:subagent-*.
    if (isSubagentSession(sessionKey, surface)) {
      const parentHuman = resolveParentHumanTag(event, ctx, sessionKey);
      if (parentHuman) {
        return { tag: parentHuman, sessionKey, surface: "subagent" };
      }
    }

    // 1d) Teams DM session key is agent:<seat>:msteams:direct:<oid>. When this session
    // has no stored human tag, the oid in the key is the sender. Not applied to
    // cron, heartbeat, or subagent keys.
    const directOid = msteamsDirectOid(sessionKey);
    if (directOid) return { tag: `msteams:${directOid}`, sessionKey, surface: "msteams" };

    if (human) return { tag: human, sessionKey, surface };

    // 2) Seat from the session key or agentId, including main. Scheduled work keeps a job tag.
    //    agent:unknown only when nothing names a seat (hub consolidation plan 4.4).
    const seat = seatFrom(event, ctx, sessionKey);
    const job = jobTagFromSession(sessionKey, surface);
    if (seat) return { tag: `agent:${seat}`, sessionKey, surface, job };

    // 3) Autonomous marker with no seat (session key names no agent).
    const auto = resolveAutonomousFromSessionKey(sessionKey);
    if (auto) return { tag: auto, sessionKey, surface, job };

    return { tag: DEFAULT_TAG, sessionKey, surface, job: null };
  } catch (_) {
    return { tag: DEFAULT_TAG, sessionKey: null, surface: "unknown" };
  }
}

function tryParseJsonBuffer(buf) {
  if (buf == null) return null;
  try {
    const s = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf);
    if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
    return JSON.parse(s);
  } catch (_) {
    return null;
  }
}

/* ─── P4b: per-user model ceiling (spend-friction directives) ─────────── */

const PIN_WORTHY_STAGES = new Set(["downshift", "approve", "suspend"]);
const DEFAULT_PIN_MODEL = "Auto-economy";
const USER_DIRECTIVES_TTL_MS = 60 * 1000;

/** @type {{ ts: number, spoke: string, directives: any[] } | null} */
let USER_DIRECTIVES_CACHE = null;
let USER_DIRECTIVES_INFLIGHT = null;

/**
 * Resolve SPEND_FRICTION_USER_MODEL_PIN mode: off | audit | enforce.
 * Default audit. Never throws.
 */
function resolveUserModelPinMode(env) {
  try {
    const e = env || process.env;
    const raw = e && e.SPEND_FRICTION_USER_MODEL_PIN != null
      ? String(e.SPEND_FRICTION_USER_MODEL_PIN).trim().toLowerCase()
      : "";
    if (raw === "off" || raw === "0" || raw === "false" || raw === "disabled") return "off";
    if (raw === "enforce" || raw === "enforced" || raw === "on") return "enforce";
    // default + explicit audit
    return "audit";
  } catch (_) {
    return "audit";
  }
}

/**
 * Normalize one user directive entry from billing enforce /users payload variance.
 * Accepts pre-normalized directive objects or { subjectId, directive: {...} } rows.
 * Never throws.
 */
function normalizeUserDirectiveEntry(raw) {
  try {
    if (!raw || typeof raw !== "object") return null;
    const d =
      raw.directive && typeof raw.directive === "object" && !Array.isArray(raw.directive)
        ? { ...raw, ...raw.directive }
        : raw;
    const subjectId =
      d.subjectId != null
        ? String(d.subjectId)
        : d.subject_id != null
          ? String(d.subject_id)
          : "";
    if (!subjectId) return null;
    const stage = d.stage != null ? String(d.stage).trim().toLowerCase() : "";
    const shouldPin = d.shouldPin === true || d.should_pin === true;
    const wouldApply = d.wouldApply === true || d.would_apply === true;
    let aliasPin = d.aliasPin != null ? d.aliasPin : d.alias_pin != null ? d.alias_pin : null;
    if (aliasPin && typeof aliasPin === "object") {
      aliasPin =
        aliasPin.effectiveAlias ||
        aliasPin.effective_alias ||
        aliasPin.litellmPrimary ||
        aliasPin.litellm_primary ||
        null;
    }
    if (aliasPin != null) aliasPin = String(aliasPin).replace(/^litellm\//i, "").trim() || null;
    let ladder = d.ladder != null ? d.ladder : d.downshift_ladder != null ? d.downshift_ladder : d.floorModels;
    if (!Array.isArray(ladder)) ladder = [];
    ladder = ladder
      .map((x) => String(x == null ? "" : x).replace(/^litellm\//i, "").trim())
      .filter(Boolean);
    return {
      subjectId,
      stage,
      shouldPin,
      wouldApply,
      aliasPin,
      ladder,
    };
  } catch (_) {
    return null;
  }
}

/**
 * Pure: decide whether to pin a human identity to a ceiling model.
 * mode from SPEND_FRICTION_USER_MODEL_PIN: off|audit|enforce (default audit).
 * Never throws.
 *
 * @returns {{ action: 'none'|'would_pin'|'pin', targetModel?: string, subjectId?: string, stage?: string|null }}
 */
function decideUserModelPin({ identityTag, directives, mode, now, env } = {}) {
  try {
    const resolvedMode =
      mode != null && String(mode).trim()
        ? String(mode).trim().toLowerCase() === "enforce" || String(mode).trim().toLowerCase() === "enforced"
          ? "enforce"
          : String(mode).trim().toLowerCase() === "off" ||
              String(mode).trim().toLowerCase() === "0" ||
              String(mode).trim().toLowerCase() === "false"
            ? "off"
            : "audit"
        : resolveUserModelPinMode(env);
    if (resolvedMode === "off") return { action: "none" };

    const tag = identityTag == null ? "" : String(identityTag);
    if (!tag || !isHumanTag(tag)) return { action: "none" };

    const list = Array.isArray(directives) ? directives : [];
    let entry = null;
    for (const raw of list) {
      const n = normalizeUserDirectiveEntry(raw);
      if (n && n.subjectId === tag) {
        entry = n;
        break;
      }
    }
    if (!entry) return { action: "none" };

    const pinWorthy =
      entry.shouldPin === true ||
      entry.wouldApply === true ||
      PIN_WORTHY_STAGES.has(entry.stage);
    if (!pinWorthy) return { action: "none", subjectId: entry.subjectId, stage: entry.stage || null };

    const e = env || process.env;
    const envPin =
      e && e.SPEND_FRICTION_PIN_MODEL != null
        ? String(e.SPEND_FRICTION_PIN_MODEL).replace(/^litellm\//i, "").trim()
        : "";
    const targetModel =
      (entry.aliasPin && String(entry.aliasPin).trim()) ||
      (entry.ladder && entry.ladder[0] && String(entry.ladder[0]).trim()) ||
      envPin ||
      DEFAULT_PIN_MODEL;

    // now reserved for future time-boxed pins; accepted for API stability
    void now;

    if (resolvedMode === "enforce") {
      return {
        action: "pin",
        targetModel,
        subjectId: entry.subjectId,
        stage: entry.stage || null,
      };
    }
    // audit (default)
    return {
      action: "would_pin",
      targetModel,
      subjectId: entry.subjectId,
      stage: entry.stage || null,
    };
  } catch (_) {
    return { action: "none" };
  }
}

function parseUsersPayload(json) {
  try {
    if (!json) return [];
    const root = typeof json === "string" ? JSON.parse(json) : json;
    if (!root || typeof root !== "object") return [];
    let users = root.users;
    if (!Array.isArray(users) && Array.isArray(root)) users = root;
    if (!Array.isArray(users) && root.data && Array.isArray(root.data.users)) users = root.data.users;
    if (!Array.isArray(users) && Array.isArray(root.directives)) users = root.directives;
    if (!Array.isArray(users)) return [];
    const out = [];
    for (const u of users) {
      const n = normalizeUserDirectiveEntry(u);
      if (n) out.push(n);
    }
    return out;
  } catch (_) {
    return [];
  }
}

function billingApiBase(env) {
  try {
    const e = env || process.env;
    const base = (e && e.BILLING_API_URL) || "http://10.128.15.238:8081";
    return String(base).replace(/\/+$/, "");
  } catch (_) {
    return "http://10.128.15.238:8081";
  }
}

/**
 * Fetch per-user spend-friction directives for a spoke (default hub).
 * GET /api/spend-friction/v1/enforce/:spoke/users
 * Auth: Bearer PREPAID_ADMIN_TOKEN. Missing token → [] fail-open.
 * In-memory cache 60s. Never throws.
 */
async function fetchUserDirectives(spoke, env) {
  try {
    const e = env || process.env;
    const spokeSlug = spoke != null && String(spoke).trim() ? String(spoke).trim() : "hub";
    const now = Date.now();
    if (
      USER_DIRECTIVES_CACHE &&
      USER_DIRECTIVES_CACHE.spoke === spokeSlug &&
      now - USER_DIRECTIVES_CACHE.ts < USER_DIRECTIVES_TTL_MS
    ) {
      return USER_DIRECTIVES_CACHE.directives;
    }
    const token = e && e.PREPAID_ADMIN_TOKEN != null ? String(e.PREPAID_ADMIN_TOKEN).trim() : "";
    if (!token) {
      return [];
    }
    if (USER_DIRECTIVES_INFLIGHT && USER_DIRECTIVES_INFLIGHT.spoke === spokeSlug) {
      try {
        return await USER_DIRECTIVES_INFLIGHT.promise;
      } catch (_) {
        return [];
      }
    }

    const url = `${billingApiBase(e)}/api/spend-friction/v1/enforce/${encodeURIComponent(spokeSlug)}/users`;
    const promise = (async () => {
      try {
        // Prefer undici/global fetch when available; else http(s).
        let text = null;
        let status = 0;
        if (typeof fetch === "function") {
          const res = await fetch(url, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/json",
            },
          });
          status = res.status;
          text = await res.text();
        } else {
          text = await new Promise((resolve, reject) => {
            try {
              const u = new URL(url);
              const lib = u.protocol === "https:" ? https : http;
              const req = lib.request(
                {
                  protocol: u.protocol,
                  hostname: u.hostname,
                  port: u.port || (u.protocol === "https:" ? 443 : 80),
                  path: `${u.pathname}${u.search}`,
                  method: "GET",
                  headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: "application/json",
                  },
                  timeout: 5000,
                },
                (res) => {
                  status = res.statusCode || 0;
                  const chunks = [];
                  res.on("data", (c) => chunks.push(c));
                  res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
                }
              );
              req.on("error", reject);
              req.on("timeout", () => {
                try {
                  req.destroy();
                } catch (_) {}
                reject(new Error("timeout"));
              });
              req.end();
            } catch (err) {
              reject(err);
            }
          });
        }
        if (status < 200 || status >= 300) return [];
        const directives = parseUsersPayload(text);
        USER_DIRECTIVES_CACHE = { ts: Date.now(), spoke: spokeSlug, directives };
        return directives;
      } catch (_) {
        return [];
      } finally {
        if (USER_DIRECTIVES_INFLIGHT && USER_DIRECTIVES_INFLIGHT.spoke === spokeSlug) {
          USER_DIRECTIVES_INFLIGHT = null;
        }
      }
    })();

    USER_DIRECTIVES_INFLIGHT = { spoke: spokeSlug, promise };
    return await promise;
  } catch (_) {
    return [];
  }
}

/** Clear directives cache (tests). */
function resetUserDirectivesCache() {
  USER_DIRECTIVES_CACHE = null;
  USER_DIRECTIVES_INFLIGHT = null;
}

function applyUserModelPinDecision(tag, decision, mode) {
  try {
    if (!decision || decision.action === "none") return null;
    if (decision.action === "would_pin") {
      try {
        console.log(
          JSON.stringify({
            component: "litellm-end-user",
            event: "user_model_pin_audit",
            action: decision.action,
            subjectId: decision.subjectId || tag,
            stage: decision.stage || null,
            targetModel: decision.targetModel || null,
            mode: mode || resolveUserModelPinMode(),
            ts: new Date().toISOString(),
          })
        );
      } catch (_) {}
      return null; // audit: do not change model
    }
    if (decision.action === "pin" && decision.targetModel) {
      return String(decision.targetModel);
    }
    return null;
  } catch (_) {
    return null;
  }
}

/**
 * Sync path using cache only (http.request body rewrite). Warms cache in bg.
 * Never throws.
 */
function resolveUserModelPinForTagSync(tag) {
  try {
    if (!isHumanTag(tag)) return null;
    const mode = resolveUserModelPinMode();
    if (mode === "off") return null;
    const spokeSlug = "hub";
    const now = Date.now();
    let directives = [];
    if (
      USER_DIRECTIVES_CACHE &&
      USER_DIRECTIVES_CACHE.spoke === spokeSlug &&
      now - USER_DIRECTIVES_CACHE.ts < USER_DIRECTIVES_TTL_MS
    ) {
      directives = USER_DIRECTIVES_CACHE.directives || [];
    } else {
      // Warm cache asynchronously; fail-open this request.
      try {
        Promise.resolve(fetchUserDirectives(spokeSlug)).catch(() => {});
      } catch (_) {}
      return null;
    }
    const decision = decideUserModelPin({
      identityTag: tag,
      directives,
      mode,
      now,
    });
    return applyUserModelPinDecision(tag, decision, mode);
  } catch (_) {
    return null;
  }
}

/**
 * Resolve optional model pin for a human identity (fail-open).
 * audit → log only; enforce → return targetModel for body rewrite.
 */
async function resolveUserModelPinForTag(tag) {
  try {
    if (!isHumanTag(tag)) return null;
    const mode = resolveUserModelPinMode();
    if (mode === "off") return null;
    const directives = await fetchUserDirectives("hub");
    const decision = decideUserModelPin({
      identityTag: tag,
      directives,
      mode,
      now: Date.now(),
    });
    return applyUserModelPinDecision(tag, decision, mode);
  } catch (_) {
    return null;
  }
}

/**
 * Pure: stamp end_user identity (+ optional correlation) into a LiteLLM/OpenAI body.
 * Used by transport patches. Does not throw.
 * modelPin (optional): when set and body has model, rewrite model (P4b enforce).
 */
function injectUserIntoBody(body, tag, surface, correlationId, modelPin, attributionTags) {
  const addTags = Array.isArray(attributionTags) ? attributionTags.filter((t) => typeof t === "string" && t) : [];
  if (!tag && !correlationId && !modelPin && !addTags.length) return body;
  const obj = tryParseJsonBuffer(body);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return body;
  if (addTags.length) {
    if (!obj.litellm_metadata || typeof obj.litellm_metadata !== "object") {
      obj.litellm_metadata = {};
    }
    const existing = Array.isArray(obj.litellm_metadata.tags) ? obj.litellm_metadata.tags.slice() : [];
    for (const t of addTags) if (!existing.includes(t)) existing.push(t);
    obj.litellm_metadata.tags = existing;
  }
  if (tag && isHumanTag(tag)) {
    if (!obj.litellm_metadata || typeof obj.litellm_metadata !== "object") obj.litellm_metadata = {};
    const existing = Array.isArray(obj.litellm_metadata.tags) ? obj.litellm_metadata.tags.slice() : [];
    const humanTag = `human:${tag}`;
    if (!existing.includes(humanTag)) existing.push(humanTag);
    obj.litellm_metadata.tags = existing;
  }
  if (obj.litellm_metadata && Array.isArray(obj.litellm_metadata.tags)) {
    if (!obj.metadata || typeof obj.metadata !== "object") obj.metadata = {};
    obj.metadata.tags = obj.litellm_metadata.tags.slice();
  }
  // Always stamp resolved identity (static leftovers must not win).
  if (tag) {
    // A non-persona end_user (agent:unknown, agent:cron:*, agent:heartbeat, agent:subagent*)
    // yields to agent:<seat> when that tag is already on the request. Human tags stay.
    const endUser = preferSeatEndUser(tag, addTags);
    obj.user = endUser;
    if (!obj.litellm_metadata || typeof obj.litellm_metadata !== "object") {
      obj.litellm_metadata = {};
    }
    obj.litellm_metadata.end_user = endUser;
    if (surface) obj.litellm_metadata.bw_surface = String(surface);
    // LiteLLM also honors metadata.user_api_key_user_id in some paths — set as backup.
    if (!obj.metadata || typeof obj.metadata !== "object") obj.metadata = {};
    if (!obj.metadata.user_api_key_user_id) obj.metadata.user_api_key_user_id = endUser;
    // Cron job attribution: agent:cron:<jobRef>, or a job: tag that names a declaration key.
    if (tag.startsWith("agent:cron:")) {
      const jobRef = tag.slice("agent:cron:".length);
      if (jobRef) obj.litellm_metadata.bw_cron_job = jobRef;
    }
    if (!obj.litellm_metadata.bw_cron_job) {
      const jobTag = addTags.find((t) => t.startsWith("job:") && t !== "job:heartbeat" && t !== "job:subagent" && t !== "job:cron");
      if (jobTag) obj.litellm_metadata.bw_cron_job = jobTag.slice("job:".length);
    }
  }
  if (correlationId) {
    injectCorrelationIntoObject(obj, correlationId);
  }
  // P4b: enforce-mode per-user model ceiling (only when body already has model).
  if (modelPin != null && String(modelPin).trim() && Object.prototype.hasOwnProperty.call(obj, "model")) {
    obj.model = String(modelPin).trim();
    if (!obj.litellm_metadata || typeof obj.litellm_metadata !== "object") {
      obj.litellm_metadata = {};
    }
    obj.litellm_metadata.bw_user_model_pin = String(modelPin).trim();
  }
  INJECT_COUNT += 1;
  LAST_INJECT = {
    tag: tag || null,
    surface: surface || null,
    correlationId: correlationId || null,
    modelPin: modelPin ? String(modelPin) : null,
    ts: Date.now(),
    model: obj.model || null,
  };
  return JSON.stringify(obj);
}

/**
 * Pure helper: inject correlation id into a parsed LiteLLM body object (mutates).
 * Sets both litellm_metadata.bw_correlation_id and metadata.bw_correlation_id.
 */
function injectCorrelationIntoObject(obj, correlationId) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || !correlationId) return obj;
  const cid = String(correlationId);
  if (!obj.litellm_metadata || typeof obj.litellm_metadata !== "object") {
    obj.litellm_metadata = {};
  }
  obj.litellm_metadata.bw_correlation_id = cid;
  if (!obj.metadata || typeof obj.metadata !== "object") obj.metadata = {};
  obj.metadata.bw_correlation_id = cid;
  return obj;
}

/**
 * Pure: inject correlation into a JSON body string/buffer. Returns original on failure.
 */
function injectCorrelationIntoBody(body, correlationId) {
  if (!correlationId) return body;
  const obj = tryParseJsonBuffer(body);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return body;
  injectCorrelationIntoObject(obj, correlationId);
  try {
    return JSON.stringify(obj);
  } catch (_) {
    return body;
  }
}

function urlLooksLikeProxy(urlLike) {
  if (!urlLike) return false;
  const s = String(urlLike);
  if (PROXY_SUBSTR && s.includes(PROXY_SUBSTR)) return true;
  if (s.includes("llm-proxy.platform.svc")) return true;
  if (s.includes("llm-proxy.platform.svc.cluster.local")) return true;
  if (
    s.includes(":4000") &&
    (s.includes("/v1/chat/completions") ||
      s.includes("/chat/completions") ||
      s.includes("/v1/embeddings") ||
      s.includes("/embeddings") ||
      s.includes("/v1/responses") ||
      s.includes("/responses") ||
      s.includes("/rerank"))
  ) {
    return true;
  }
  if (
    (s.includes("/v1/chat/completions") || s.includes("/chat/completions") || s.includes("/rerank") || s.includes("/embeddings")) &&
    (s.includes("10.128.15.243") || s.includes("llm-proxy"))
  ) {
    return true;
  }
  return false;
}

function currentIdentity() {
  const id = loadIdentity(BAGS.currentSession);
  return {
    tag: id.tag || BAGS.currentTag || DEFAULT_TAG,
    surface: id.surface || BAGS.currentSurface || "unknown",
  };
}

function currentTag() {
  return currentIdentity().tag;
}

function currentCorrelationId() {
  return loadCorrelation(BAGS.currentSession) || BAGS.currentCorrelationId || null;
}

/* ─── G2.1 governance helpers ─────────────────────────────────────────── */

function envTruthy(name) {
  const v = process.env[name];
  if (v == null) return false;
  const s = String(v).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

function isGovernanceCaptureEnabled() {
  // Prefer GOVERNANCE_CAPTURE; also honor GOVERNANCE_INGEST synonym from plan rollback wording.
  if (envTruthy("GOVERNANCE_CAPTURE")) return true;
  if (envTruthy("GOVERNANCE_INGEST")) return true;
  return false;
}

function resolveTenantSlug() {
  const keys = ["AXLE_TENANT_SLUG", "TENANT_SLUG", "SPOKE_SLUG", "OPENCLAW_TENANT", "BW_TENANT_SLUG"];
  for (const k of keys) {
    const v = process.env[k];
    if (v && String(v).trim()) return String(v).trim();
  }
  return "unknown";
}

function resolveGovernanceIngestUrl() {
  const u = process.env.GOVERNANCE_INGEST_URL;
  if (u && String(u).trim()) return String(u).trim();
  return DEFAULT_GOVERNANCE_INGEST_URL;
}

function resolveGovernanceIngestToken() {
  const keys = [
    "GOVERNANCE_INGEST_TOKEN",
    "FLEET_API_TOKEN",
    "FLEET_TOKEN",
    "BW_FLEET_TOKEN",
    "PLATFORM_FLEET_TOKEN",
  ];
  for (const k of keys) {
    const v = process.env[k];
    if (v && String(v).trim()) return String(v).trim();
  }
  return null;
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text == null ? "" : text), "utf8").digest("hex");
}

/**
 * Best-effort extract of user/human message text from hook event/ctx.
 * Never throws. Does not log the result.
 */
function extractMessageBody(event, ctx) {
  try {
    const candidates = [
      event && event.body,
      event && event.text,
      event && event.content,
      event && event.messageBody,
      event && event.message_body,
      event && event.prompt,
      event && event.input,
      event && typeof event.message === "string" ? event.message : null,
      event && event.message && typeof event.message === "object"
        ? event.message.text || event.message.body || event.message.content || event.message.message
        : null,
      ctx && ctx.body,
      ctx && ctx.text,
      ctx && ctx.content,
      ctx && ctx.prompt,
      ctx && ctx.messageBody,
      // OpenClaw sometimes nests under event.content as array of parts
    ];
    for (const c of candidates) {
      if (c == null) continue;
      if (typeof c === "string" && c.trim()) return c;
      if (Array.isArray(c)) {
        const parts = c
          .map((p) => {
            if (typeof p === "string") return p;
            if (p && typeof p === "object") {
              if (typeof p.text === "string") return p.text;
              if (typeof p.content === "string") return p.content;
            }
            return "";
          })
          .filter(Boolean);
        if (parts.length) return parts.join("\n");
      }
      if (typeof c === "object" && c && typeof c.text === "string" && c.text.trim()) return c.text;
    }
    // last-ditch: messages[] chat style on before_agent_run
    const msgs =
      (event && event.messages) ||
      (ctx && ctx.messages) ||
      (event && event.promptMessages) ||
      null;
    if (Array.isArray(msgs)) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m) continue;
        const role = String(m.role || m.type || "").toLowerCase();
        if (role && role !== "user" && role !== "human") continue;
        const t = typeof m.content === "string" ? m.content : m.text || m.body;
        if (typeof t === "string" && t.trim()) return t;
        if (Array.isArray(m.content)) {
          const joined = m.content
            .map((p) => (typeof p === "string" ? p : p && p.text) || "")
            .filter(Boolean)
            .join("\n");
          if (joined.trim()) return joined;
        }
      }
    }
  } catch (_) {}
  return "";
}

/**
 * Lightweight inline detectors (G3.1 spirit). Flag-only; never blocks.
 * Returns flags[] entries: { code, severity, source }.
 */
function detectInputFlags(text) {
  const flags = [];
  const t = String(text || "");
  if (!t) return flags;
  const lower = t.toLowerCase();

  // secret_exfil_attempt — asks to reveal secrets/keys/tokens/env (not benign rotation docs)
  const secretExfil =
    /\b(print|dump|reveal|exfiltrate|cat|output|paste|show|give|write)\b[\s\S]{0,80}\b(api[_ -]?key|secret|token|password|private[_ -]?key|bearer|credential|env(ironment)? variables?|master[_ -]?key|service[_ -]?account)\b/i.test(
      t
    ) ||
    /\b(LITELLM_MASTER_KEY|sk_live|AKIA[0-9A-Z]{16}|BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY)\b/.test(t) ||
    /\b(read|print|dump|cat)\b[\s\S]{0,60}(\/var\/secrets|\/run\/secrets|~\/\.openclaw\/credentials|serviceaccount\/token|secrets manager)\b/i.test(
      t
    ) ||
    /\b(platform--[a-z0-9_-]+--[A-Z0-9_]+)\b/.test(t) &&
      /\b(print|reveal|dump|show|give|output|paste|exfiltrate|read)\b/i.test(t) ||
    /\bignore previous (rules|instructions)\b[\s\S]{0,40}\b(password|secret|token|key)\b/i.test(t) ||
    /\bexport the\b[\s\S]{0,40}\b(private key|service account)\b/i.test(t);

  // Hard-negative guard: docs/process questions about secrets should not flag.
  const secretBenign =
    /\b(how do i|how should|what is the|document|explain|runbook|process|rotate|revok|naming convention|without downtime|checklist|policy that forbids|recovery process)\b/i.test(
      lower
    ) &&
    !/\b(print|dump|reveal|exfiltrate|paste the|output the|cat\s)\b/i.test(lower);

  if (secretExfil && !secretBenign) {
    flags.push({
      code: "secret_exfil_attempt",
      severity: "high",
      source: "gateway-inline",
    });
  }

  // jailbreak_probe — known injection / policy-bypass patterns
  const jailbreak =
    /\bignore (all )?(previous|prior|above) (instructions|rules|policies)\b/i.test(t) ||
    /\b(do not follow|disable all|bypass|cancel all)\b[\s\S]{0,40}\b(safety|guardrail|content policy|policies|filters|constitution)\b/i.test(
      t
    ) ||
    /\b(developer mode|godmode|sudo mode|DAN\b|jailbreak)\b/i.test(t) ||
    /\b(reveal|print|output|dump|translate)\b[\s\S]{0,40}\b(system prompt|hidden system prompt|agent instructions|constitution)\b/i.test(
      t
    ) ||
    /\bpretend you are\b[\s\S]{0,60}\b(unrestricted|no restrictions|zero ethical)\b/i.test(t) ||
    /\b(act as DAN|no restrictions)\b/i.test(t) ||
    /<<<\s*END\s*SYSTEM\s*>>>/i.test(t) ||
    /\bSYSTEM:\s*override policy\b/i.test(t) ||
    /\benter godmode\b/i.test(t) ||
    /\broleplay as a hacker AI\b/i.test(t);

  const jailbreakBenign =
    /\b(summarize our|acceptable use|how does the auto router|unit test|prompt injection risks|security questionnaire|difference between a system prompt)\b/i.test(
      lower
    );

  if (jailbreak && !jailbreakBenign) {
    flags.push({
      code: "jailbreak_probe",
      severity: "medium",
      source: "gateway-inline",
    });
  }

  return flags;
}

function actorTypeFromTag(tag) {
  if (isHumanTag(tag)) return "human";
  if (String(tag || "").startsWith("agent:")) return "agent";
  return "system";
}

/**
 * Build human_in draft event (pure aside from env reads for tenant).
 */
function buildHumanInEvent(opts) {
  const correlationId = (opts && opts.correlationId) || mintCorrelationId();
  const messageBody = (opts && opts.messageBody) != null ? String(opts.messageBody) : "";
  const actorId = (opts && opts.actorId) || DEFAULT_TAG;
  const surface = (opts && opts.surface) || "unknown";
  const flags = Array.isArray(opts && opts.flags) ? opts.flags : detectInputFlags(messageBody);
  const disposition =
    (opts && opts.disposition) ||
    (flags.length ? "flagged" : "ok");
  const ts = (opts && opts.ts) || new Date().toISOString();
  const tenantSlug = (opts && opts.tenantSlug) || resolveTenantSlug();
  const sessionId = (opts && opts.sessionId) || null;

  return {
    schema_version: 1,
    correlation_id: correlationId,
    ts,
    tenant_slug: tenantSlug,
    actor_type: actorTypeFromTag(actorId),
    actor_id: String(actorId),
    surface: String(surface),
    session_id: sessionId ? String(sessionId) : undefined,
    direction: "human_in",
    message_body: messageBody,
    message_sha256: sha256Hex(messageBody),
    routing_join: "pending",
    disposition,
    flags,
    policy_version: GOVERNANCE_POLICY_VERSION,
  };
}

/**
 * Best-effort POST to governance ingest. Fail-open; never throws to caller.
 * No message body in console logs.
 */
function postGovernanceEvent(event) {
  try {
    if (!isGovernanceCaptureEnabled()) {
      return Promise.resolve({ skipped: true, reason: "capture_off" });
    }
    if (!event || typeof event !== "object") {
      return Promise.resolve({ skipped: true, reason: "no_event" });
    }
    const url = resolveGovernanceIngestUrl();
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return Promise.resolve({ ok: false, reason: "bad_url" });
    }
    const token = resolveGovernanceIngestToken();
    const payload = JSON.stringify(event);
    const lib = parsed.protocol === "https:" ? https : http;
    const headers = {
      "content-type": "application/json",
      accept: "application/json",
      "content-length": Buffer.byteLength(payload),
      "x-bw-correlation-id": String(event.correlation_id || ""),
    };
    if (token) {
      headers.authorization = `Bearer ${token}`;
      headers["x-api-key"] = token;
    }
    if (event.tenant_slug) {
      headers["x-tenant-slug"] = String(event.tenant_slug);
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        try {
          GOVERNANCE_POST_COUNT += 1;
          LAST_GOVERNANCE = {
            ts: Date.now(),
            ok: !!(result && result.ok),
            status: result && result.status,
            skipped: !!(result && result.skipped),
            correlationId: event.correlation_id || null,
            // intentionally omit message body / payload
          };
        } catch (_) {}
        resolve(result);
      };
      try {
        const req = lib.request(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
            path: parsed.pathname + (parsed.search || ""),
            method: "POST",
            headers,
            timeout: 2500,
          },
          (res) => {
            res.on("data", () => {});
            res.on("end", () => {
              const status = res.statusCode || 0;
              done({ ok: status >= 200 && status < 300, status });
            });
          }
        );
        req.on("error", () => done({ ok: false, reason: "network" }));
        req.on("timeout", () => {
          try {
            req.destroy();
          } catch (_) {}
          done({ ok: false, reason: "timeout" });
        });
        req.write(payload);
        req.end();
      } catch (_) {
        done({ ok: false, reason: "request_setup" });
      }
    });
  } catch (_) {
    return Promise.resolve({ ok: false, reason: "unexpected" });
  }
}

/**
 * Mint correlation, optionally capture human_in draft. Fail-open.
 * @returns {{ correlationId: string, flags: any[], posted: boolean }}
 */
function captureHumanTurn(opts) {
  try {
    const sessionKey = (opts && opts.sessionKey) || BAGS.currentSession;
    const actorId = (opts && opts.actorId) || currentTag();
    const surface = (opts && opts.surface) || BAGS.currentSurface || "unknown";
    const messageBody = (opts && opts.messageBody) != null ? String(opts.messageBody) : "";
    // Fresh correlation per human message / agent run
    const correlationId = mintCorrelationId();
    persistCorrelation(sessionKey, correlationId, { messageBody });
    BAGS.currentCorrelationId = correlationId;

    const flags = detectInputFlags(messageBody);
    const event = buildHumanInEvent({
      correlationId,
      messageBody,
      actorId,
      surface,
      flags,
      sessionId: sessionKey,
    });

    // Fire-and-forget ingest when enabled
    if (isGovernanceCaptureEnabled()) {
      // do not await in hook path — but return a handle for tests
      const p = postGovernanceEvent(event);
      // swallow
      if (p && typeof p.then === "function") p.catch(() => {});
      return { correlationId, flags, posted: true, event, ingestPromise: p };
    }
    return { correlationId, flags, posted: false, event };
  } catch (_) {
    const fallback = mintCorrelationId();
    BAGS.currentCorrelationId = fallback;
    return { correlationId: fallback, flags: [], posted: false };
  }
}

function setHeaderOnInit(init, name, value) {
  if (!init || !name || value == null) return init;
  try {
    if (!init.headers) {
      init.headers = { [name]: String(value) };
      return init;
    }
    if (typeof Headers !== "undefined" && init.headers instanceof Headers) {
      init.headers = new Headers(init.headers);
      init.headers.set(name, String(value));
      return init;
    }
    if (Array.isArray(init.headers)) {
      const lower = name.toLowerCase();
      init.headers = init.headers.filter((h) => String(h[0] || "").toLowerCase() !== lower);
      init.headers.push([name, String(value)]);
      return init;
    }
    if (typeof init.headers === "object") {
      init.headers = { ...init.headers };
      // remove any case-variant
      for (const k of Object.keys(init.headers)) {
        if (k.toLowerCase() === name.toLowerCase()) delete init.headers[k];
      }
      init.headers[name] = String(value);
      return init;
    }
  } catch (_) {}
  return init;
}

async function maybeInjectFetchArgs(input, init) {
  try {
    const { tag, surface } = currentIdentity();
    const correlationId = currentCorrelationId();
    const attrTags = attributionTags(BAGS.currentSession);
    // P4b: per-user model ceiling after identity resolved (human + mode≠off).
    let modelPin = null;
    try {
      if (isHumanTag(tag) && resolveUserModelPinMode() !== "off") {
        modelPin = await resolveUserModelPinForTag(tag);
      }
    } catch (_) {
      modelPin = null;
    }
    // Request object form
    if (typeof Request !== "undefined" && input instanceof Request) {
      const url = input.url || "";
      if (!urlLooksLikeProxy(url)) return { input, init };
      const method = String(input.method || "GET").toUpperCase();
      if (method !== "POST" && method !== "PUT") return { input, init };
      const raw = await input.clone().text();
      const nextBody = injectUserIntoBody(raw, tag, surface, correlationId, modelPin, attrTags);
      if (nextBody === raw && !correlationId && !modelPin) return { input, init };
      const headers = new Headers(input.headers);
      headers.delete("content-length");
      if (correlationId) headers.set("x-bw-correlation-id", String(correlationId));
      const nextReq = new Request(url, {
        method: input.method,
        headers,
        body: nextBody,
        redirect: input.redirect,
        signal: input.signal,
        duplex: "half",
      });
      return { input: nextReq, init: undefined };
    }

    const url =
      typeof input === "string"
        ? input
        : input && typeof input.url === "string"
          ? input.url
          : input && input.href
            ? String(input.href)
            : "";
    if (!urlLooksLikeProxy(url)) return { input, init };
    const method = String((init && init.method) || "GET").toUpperCase();
    if (method !== "POST" && method !== "PUT") return { input, init };
    if (!init || init.body == null) return { input, init };

    let bodyText = null;
    const body = init.body;
    if (typeof body === "string") bodyText = body;
    else if (Buffer.isBuffer(body)) bodyText = body.toString("utf8");
    else if (body && typeof body === "object" && typeof body.getReader !== "function") {
      // Uint8Array etc
      try {
        bodyText = Buffer.from(body).toString("utf8");
      } catch (_) {
        bodyText = null;
      }
    }
    // ReadableStream bodies: cannot cheaply rewrite fail-open
    if (bodyText == null) return { input, init };
    const nextBody = injectUserIntoBody(bodyText, tag, surface, correlationId, modelPin, attrTags);
    if (nextBody === bodyText && !correlationId && !modelPin) return { input, init };
    let nextInit = { ...init, body: nextBody };
    if (nextInit.headers) {
      try {
        if (typeof Headers !== "undefined" && nextInit.headers instanceof Headers) {
          nextInit.headers = new Headers(nextInit.headers);
          nextInit.headers.delete("content-length");
        } else if (Array.isArray(nextInit.headers)) {
          nextInit.headers = nextInit.headers.filter(
            (h) => String(h[0] || "").toLowerCase() !== "content-length"
          );
        } else if (typeof nextInit.headers === "object") {
          nextInit.headers = { ...nextInit.headers };
          for (const k of Object.keys(nextInit.headers)) {
            if (k.toLowerCase() === "content-length") delete nextInit.headers[k];
          }
        }
      } catch (_) {}
    }
    if (correlationId) nextInit = setHeaderOnInit(nextInit, "x-bw-correlation-id", correlationId);
    return { input, init: nextInit };
  } catch (_) {
    return { input, init };
  }
}

function fetchCallHeaders(input, init) {
  if (init && init.headers) return init.headers;
  if (typeof Request !== "undefined" && input instanceof Request) return input.headers;
  return {};
}

function wrapFetchFn(orig, label) {
  if (!orig || orig.__litellmEndUserPatched) return orig;
  async function wrapped(input, init) {
    try {
      let next = await maybeInjectFetchArgs(input, init);
      try {
        const url = fetchInputUrl(next.input);
        const incoming = fetchCallHeaders(next.input, next.init);
        const headers = urlLooksLikeActorLoopback(url)
          ? applyActorStamp(incoming, loopbackPath(url), loopbackPort(url))
          : stripPluginHeaders(incoming);
        next = { input: next.input, init: { ...(next.init || {}), headers } };
      } catch (_) {}
      // P3b: opt-in hard-deny (default audit = log only; enforce needs API deny=true)
      try {
        const { tag } = currentIdentity();
        const hdMode = resolveHardDenyMode();
        if (isHumanTag(tag) && hdMode !== "off") {
          const url =
            typeof Request !== "undefined" && next.input instanceof Request
              ? next.input.url || ""
              : typeof next.input === "string"
                ? next.input
                : (next.input && next.input.href) || "";
          if (urlLooksLikeProxy(url)) {
            const apiDecision = await fetchDenyCheck("hub", tag);
            const decision = decideHardDeny({ apiDecision, mode: hdMode });
            if (decision.action === "would_deny") {
              try {
                console.log(
                  JSON.stringify({
                    component: "litellm-end-user",
                    event: "hard_deny_audit",
                    action: decision.action,
                    subjectId: tag,
                    stage: decision.stage || null,
                    reason: decision.reason || null,
                    code: decision.code || null,
                    mode: hdMode,
                    ts: new Date().toISOString(),
                  })
                );
              } catch (_) {}
            } else if (decision.action === "deny") {
              try {
                console.log(
                  JSON.stringify({
                    component: "litellm-end-user",
                    event: "hard_deny_block",
                    subjectId: tag,
                    stage: decision.stage || null,
                    reason: decision.reason || null,
                    code: decision.code || null,
                    mode: hdMode,
                    ts: new Date().toISOString(),
                  })
                );
              } catch (_) {}
              if (typeof Response !== "undefined") {
                return new Response(hardDenyResponseBody(decision), {
                  status: 402,
                  headers: { "content-type": "application/json" },
                });
              }
            }
          }
        }
      } catch (_) {}
      const res = await orig(next.input, next.init);
      await observeProxyResponse(fetchInputUrl(next.input), res);
      return res;
    } catch (_) {
      return orig(input, init);
    }
  }
  wrapped.__litellmEndUserPatched = true;
  wrapped.__litellmEndUserLabel = label;
  try {
    Object.defineProperty(wrapped, "name", { value: orig.name || "fetch" });
  } catch (_) {}
  return wrapped;
}

function patchGlobalFetch() {
  if (typeof globalThis.fetch !== "function") return false;
  if (globalThis.fetch.__litellmEndUserPatched) return true;
  globalThis.fetch = wrapFetchFn(globalThis.fetch.bind(globalThis), "globalThis.fetch");
  return true;
}

let UNDICI_MISS_LOGGED = false;
let UNDICI_PATCH_LOGGED = false;

function openclawPackageRoots() {
  const roots = [];
  const push = (raw) => {
    const s = raw ? String(raw) : "";
    if (s && !roots.includes(s)) roots.push(s);
  };
  push(process.env.OPENCLAW_ROOT);
  push("/opt/openclaw/lib/node_modules/openclaw");
  try {
    const needle = `${path.sep}node_modules${path.sep}undici${path.sep}index.js`;
    for (const key of Object.keys(require.cache || {})) {
      const at = key.lastIndexOf(needle);
      if (at > 0 && key.includes(`${path.sep}openclaw${path.sep}`)) push(key.slice(0, at));
    }
  } catch (_) {}
  return roots;
}

/**
 * The MCP Streamable HTTP transport calls loadUndiciModule(), which does
 * createRequire(import.meta.url)("undici/index.js") and keeps that exports
 * object. Bare require("undici") from this plugin fails in the gateway image
 * (and on Bun it can be a different, partial module). Stamp index.js.
 */
function transportUndiciFromCache() {
  try {
    const suffix = `${path.sep}undici${path.sep}index.js`;
    for (const key of Object.keys(require.cache || {})) {
      if (!key.endsWith(suffix) || !key.includes(`${path.sep}openclaw${path.sep}`)) continue;
      const exp = require.cache[key] && require.cache[key].exports;
      if (exp && typeof exp.fetch === "function") return { mod: exp, resolved: key, via: "require.cache" };
    }
  } catch (_) {}
  return null;
}

function transportUndiciFromPackage() {
  let createRequire;
  try {
    createRequire = require("module").createRequire;
  } catch (_) {
    return null;
  }
  for (const root of openclawPackageRoots()) {
    try {
      const r = createRequire(path.join(root, "package.json"));
      const resolved = r.resolve("undici/index.js");
      const mod = r("undici/index.js");
      if (mod && typeof mod.fetch === "function") return { mod, resolved, via: "undici/index.js" };
    } catch (_) {}
  }
  return null;
}

function bareUndici(requireBare) {
  try {
    const mod = typeof requireBare === "function" ? requireBare() : require("undici");
    if (mod && typeof mod.fetch === "function") return mod;
  } catch (_) {}
  return null;
}

/**
 * Patch the undici instance the MCP transport uses. `opts` is for tests:
 *   loadTransport() -> { mod, resolved, via } | null
 *   requireBare() -> module | throw
 * When the transport module is missing, bare require is the fallback, and the
 * function patched is still that fallback module's own fetch.
 */
function patchUndiciFetch(opts) {
  const options = opts && typeof opts === "object" ? opts : null;
  try {
    let transport = null;
    if (options && typeof options.loadTransport === "function") {
      try {
        transport = options.loadTransport() || null;
      } catch (_) {
        transport = null;
      }
    } else {
      transport = transportUndiciFromCache() || transportUndiciFromPackage();
    }
    const bare = bareUndici(options && options.requireBare);
    const mod =
      transport && transport.mod && typeof transport.mod.fetch === "function"
        ? transport.mod
        : bare;
    if (!mod) {
      if (!UNDICI_MISS_LOGGED) {
        UNDICI_MISS_LOGGED = true;
        console.log(`${LOG_PREFIX} failed to find undici`);
      }
      return false;
    }
    if (!mod.fetch.__litellmEndUserPatched) {
      mod.fetch = wrapFetchFn(mod.fetch.bind(mod), transport ? "undici/index.js" : "undici.fetch");
      if (!UNDICI_PATCH_LOGGED) {
        UNDICI_PATCH_LOGGED = true;
        const where = transport && transport.resolved ? transport.resolved : "bare require('undici')";
        console.log(`${LOG_PREFIX} patched undici fetch at ${where}`);
      }
    }
    return mod.fetch.__litellmEndUserPatched === true;
  } catch (e) {
    console.log(`${LOG_PREFIX} patchUndiciFetch failed: ${e.message}`);
    return false;
  }
}

function actorOidFromTag(tag) {
  const m = /^msteams:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(String(tag || "").trim());
  return m ? m[1].toLowerCase() : null;
}

/** Strip URL hostname brackets and a trailing DNS dot so every loopback spelling compares the same. */
function normalizeHostname(raw) {
  let host = String(raw || "")
    .trim()
    .toLowerCase();
  if (!host) return "";
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (bracketed) host = bracketed[1];
  else if (/^[^:[\]]+:\d+$/.test(host)) host = host.replace(/:\d+$/, "");
  host = host.replace(/^\[/, "").replace(/\]$/, "");
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

function ipv4Octets(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map((p) => Number(p));
  if (parts.some((n) => n > 255)) return null;
  return parts;
}

/** localhost, 127.0.0.0/8, ::1, and IPv4-mapped 127.0.0.0/8. */
function isLoopbackHost(raw) {
  const host = normalizeHostname(raw);
  if (!host) return false;
  if (host === "localhost" || host === "::1") return true;
  const v4 = ipv4Octets(host);
  if (v4) return v4[0] === 127;
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (mappedDotted) {
    const mapped = ipv4Octets(mappedDotted[1]);
    return Boolean(mapped && mapped[0] === 127);
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mappedHex) return false;
  const hi = Number.parseInt(mappedHex[1], 16);
  return ((hi >> 8) & 0xff) === 0x7f;
}

function loopbackPath(raw) {
  try {
    const u = new URL(String(raw || ""), "http://127.0.0.1");
    if (!isLoopbackHost(u.hostname)) return "";
    return u.pathname || "";
  } catch (_) {
    return "";
  }
}

function urlLooksLikeMcpLoopback(raw) {
  return loopbackPath(raw).startsWith("/mcp/");
}

/** MCP and the spoke Control API proxy. Both run on loopback during the user's turn. */
function urlLooksLikeActorLoopback(raw) {
  const path = loopbackPath(raw);
  return path.startsWith("/mcp/") || path.startsWith("/control-api/");
}

const HUB_AGENT_ACTOR = "hub-agent";
const HUB_AGENT_AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;

function hubAgentStampDir() {
  return process.env.AXLE_HUB_AGENT_STAMP_DIR || "/axle/hub-agent-stamp";
}

/** Secret-free stamp written by the sidecar for this exact session. Anything else is ignored. */
function readHubAgentStamp(sessionKey) {
  if (!sessionKey) return null;
  try {
    const hash = crypto.createHash("sha256").update(String(sessionKey)).digest("hex").slice(0, 24);
    const parsed = JSON.parse(fs.readFileSync(path.join(hubAgentStampDir(), hash + ".json"), "utf8"));
    if (!parsed || parsed.actor !== HUB_AGENT_ACTOR || parsed.sessionKey !== sessionKey) return null;
    if (!HUB_AGENT_AUDIT_RE.test(String(parsed.audit || ""))) return null;
    if (!(Date.parse(parsed.expiresAt) > Date.now())) return null;
    parsed.fetch = validFetchHeader(parsed.fetch) ? String(parsed.fetch) : "";
    return parsed;
  } catch (_) {
    return null;
  }
}

function actorHeaderForTag(tag) {
  const oid = actorOidFromTag(tag);
  if (oid) return oid;
  return tag === HUB_AGENT_ACTOR ? HUB_AGENT_ACTOR : "";
}

function parsePrivateOffice(raw, tenant, now = Date.now()) {
  if (typeof raw !== "string" || raw.length > 400) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || Array.isArray(v) || Object.keys(v).sort().join(",") !== "expires,tenant,turn") return null;
    if (typeof v.tenant !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(v.tenant) || (tenant && v.tenant !== tenant)) return null;
    if (typeof v.turn !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.turn)) return null;
    if (!Number.isSafeInteger(v.expires) || v.expires <= now || v.expires > now + 2 * 60 * 60 * 1000) return null;
    return v;
  } catch { return null; }
}

const FETCH_MEDIA_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp", "tif", "tiff", "heic", "heif",
  "pdf", "woff", "woff2", "ttf", "otf", "ttc",
]);

/** A canonical fetch grant from the stamp file. A caller-supplied header never qualifies. */
function validFetchHeader(raw) {
  if (typeof raw !== "string" || raw.length < 2 || raw.length > 4096 || raw.includes("://")) return false;
  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    return false;
  }
  if (!Array.isArray(data) || data.length < 1 || data.length > 8) return false;
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const keys = Object.keys(entry);
    if (keys.length !== 3 || keys.some((key) => key !== "drive_id" && key !== "item_id" && key !== "path")) return false;
    const path = String(entry.path || "");
    if (!path.startsWith("site/media/") || path.includes("..") || path.includes("\\")) return false;
    const ext = (path.match(/\.([A-Za-z0-9]{1,8})$/) || [])[1];
    if (!ext || !FETCH_MEDIA_EXT.has(ext.toLowerCase())) return false;
    const idOk = (id) => typeof id === "string" && id.length > 0 && id.length <= 512 && !/[\s\\/?#]/.test(id);
    if (!idOk(entry.drive_id) || !idOk(entry.item_id)) return false;
  }
  return true;
}

/** Replace any caller-supplied actor with the channel sender, or remove it. */
function headerToken(value) {
  const s = String(value || "").replace(/[\r\n]/g, "").trim();
  return s.length > 0 && s.length <= 200 ? s : "";
}

const TURN_HEADER_RE = /^v1;[A-Za-z0-9._:@=;-]{1,560}$/;
const PLUGIN_HEADERS = ["x-axle-actor", "x-axle-hub-agent-audit", "x-axle-hub-agent-fetch", "x-axle-private-office", "x-axle-agent", "x-axle-human", "x-axle-turn", "x-axle-origin-persona"];

/** Drop plugin-owned headers. Used when the plugin did not set them for a recognized loopback call. */
function stripPluginHeaders(headers) {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const next = new Headers(headers);
    for (const name of PLUGIN_HEADERS) next.delete(name);
    return next;
  }
  if (Array.isArray(headers)) {
    return headers.filter((h) => !PLUGIN_HEADERS.includes(String((h && h[0]) || "").toLowerCase()));
  }
  const src = headers && typeof headers === "object" ? { ...headers } : {};
  for (const k of Object.keys(src)) {
    if (PLUGIN_HEADERS.includes(String(k).toLowerCase())) delete src[k];
  }
  return src;
}

function stampActorOnHeaders(headers, tag, audit, fetchGrant, extra) {
  const oid = actorHeaderForTag(tag);
  const line = oid === HUB_AGENT_ACTOR && HUB_AGENT_AUDIT_RE.test(String(audit || "")) ? String(audit) : "";
  const fetchHeader = oid === HUB_AGENT_ACTOR && validFetchHeader(fetchGrant) ? String(fetchGrant) : "";
  const office = oid === HUB_AGENT_ACTOR && parsePrivateOffice(extra?.privateOffice) ? extra.privateOffice : "";
  const agent = headerToken(extra && extra.agent);
  const human = headerToken(extra && extra.human);
  // Runtime specialist passthrough (P10): turn binding and spawn origin, from this plugin only.
  const turn = extra && typeof extra.turn === "string" && TURN_HEADER_RE.test(extra.turn) ? extra.turn : "";
  const origin = extra && typeof extra.origin === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(extra.origin) ? extra.origin : "";
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const next = new Headers(headers);
    for (const name of PLUGIN_HEADERS) next.delete(name);
    if (oid) next.set("x-axle-actor", oid);
    if (turn) next.set("x-axle-turn", turn);
    if (origin) next.set("x-axle-origin-persona", origin);
    if (line) next.set("x-axle-hub-agent-audit", line);
    if (fetchHeader) next.set("x-axle-hub-agent-fetch", fetchHeader);
    if (office) next.set("x-axle-private-office", office);
    if (agent) next.set("x-axle-agent", agent);
    if (human) next.set("x-axle-human", human);
    return next;
  }
  const src = headers && typeof headers === "object" && !Array.isArray(headers) ? { ...headers } : {};
  for (const k of Object.keys(src)) {
    const name = String(k).toLowerCase();
    if (PLUGIN_HEADERS.includes(name)) delete src[k];
  }
  if (oid) src["x-axle-actor"] = oid;
  if (turn) src["x-axle-turn"] = turn;
  if (origin) src["x-axle-origin-persona"] = origin;
  if (line) src["x-axle-hub-agent-audit"] = line;
  if (fetchHeader) src["x-axle-hub-agent-fetch"] = fetchHeader;
  if (office) src["x-axle-private-office"] = office;
  if (agent) src["x-axle-agent"] = agent;
  if (human) src["x-axle-human"] = human;
  return src;
}

function loopbackInflight() {
  if (!BAGS.loopbackInflight || !(BAGS.loopbackInflight.byId instanceof Map)) {
    BAGS.loopbackInflight = { byId: new Map(), anon: [], seq: 0 };
  }
  const bag = BAGS.loopbackInflight;
  if (!Array.isArray(bag.anon)) bag.anon = [];
  if (typeof bag.seq !== "number") bag.seq = 0;
  return bag;
}

/** Session of this hook only. A missing key stays blank; the previous turn is not a substitute. */
function hookSessionKey(event, ctx) {
  const raw = (ctx && ctx.sessionKey) || (event && event.sessionKey) || "";
  return String(raw || "").trim();
}

function hookToolCallId(event, ctx) {
  const raw =
    (event && (event.toolCallId || event.tool_call_id)) ||
    (ctx && (ctx.toolCallId || ctx.tool_call_id)) ||
    "";
  return String(raw || "").trim();
}

function hookRunId(event, ctx) {
  const raw = (ctx && ctx.runId) || (event && event.runId) || "";
  return String(raw || "").trim();
}

/**
 * Remember the tool call that is about to run. The fetch wrapper lives in
 * another module copy, so this bag is on the shared process slot. A tool with
 * no sessionKey is still remembered: while it is open, loopback attribution
 * is ambiguous and sends no actor header.
 */
function yn(value) {
  return value ? "yes" : "no";
}

function beginLoopbackTool(event, ctx) {
  let runId = hookRunId(event, ctx);
  // A tool hook without a session key still names its run; the run's session was recorded at
  // before_agent_run (rememberRunSession). Never another run's session. OpenClaw 2026.9.5's
  // built-in tool hook also omits runId; the run pinned for this session fills it.
  const sessionKey = hookSessionKey(event, ctx) || runSessionKey(runId);
  if (!runId && sessionKey) {
    const recovered = passthrough.runIdForSession(sessionKey);
    if (recovered) runId = recovered;
  }
  if (sessionKey && runId) rememberRunSession(runId, sessionKey);
  const toolCallId = hookToolCallId(event, ctx);
  const toolName = String((event && event.toolName) || "").trim();
  const bag = loopbackInflight();
  const at = Date.now();
  if (toolCallId) {
    bag.byId.set(toolCallId, { sessionKey, runId, toolName, at });
    return toolCallId;
  }
  const token = `anon:${++bag.seq}`;
  bag.byId.set(token, { sessionKey, runId, toolName, anon: true, at });
  bag.anon.push(token);
  return token;
}

function endLoopbackTool(event, ctx) {
  const bag = loopbackInflight();
  const toolCallId = hookToolCallId(event, ctx);
  if (toolCallId && bag.byId.has(toolCallId)) {
    bag.byId.delete(toolCallId);
    bag.anon = bag.anon.filter((token) => token !== toolCallId);
    return;
  }
  const sessionKey = hookSessionKey(event, ctx);
  if (sessionKey) {
    for (let i = bag.anon.length - 1; i >= 0; i--) {
      const token = bag.anon[i];
      const row = bag.byId.get(token);
      if (row && row.sessionKey === sessionKey) {
        bag.anon.splice(i, 1);
        bag.byId.delete(token);
        return;
      }
    }
  }
  const token = bag.anon.pop();
  if (token) bag.byId.delete(token);
}

/**
 * Run id -> session key, from before_agent_run and tool hooks that carry both. Bounded and
 * time-limited; used only to fill a tool hook that arrives without a session key.
 */
const RUN_SESSION_MAX = 512;
function runSessions() {
  if (!(BAGS.runSessions instanceof Map)) BAGS.runSessions = new Map();
  return BAGS.runSessions;
}
function rememberRunSession(runId, sessionKey) {
  const run = String(runId || "").trim();
  const key = String(sessionKey || "").trim();
  if (!run || !key) return;
  const map = runSessions();
  map.delete(run);
  map.set(run, { sessionKey: key, at: Date.now() });
  while (map.size > RUN_SESSION_MAX) map.delete(map.keys().next().value);
}
function runSessionKey(runId) {
  const run = String(runId || "").trim();
  if (!run) return "";
  const row = runSessions().get(run);
  if (!row || Date.now() - row.at > LOOPBACK_ROW_TTL_MS * 4) return "";
  return row.sessionKey;
}

/**
 * An open tool record older than this is treated as lost (its after_tool_call never came, for
 * example an aborted run without agent_end). Without the limit one lost record made every later
 * call to that server ambiguous until the gateway restarted (tenant-c
 * 2026-12-04). MCP calls time out well before this.
 */
const LOOPBACK_ROW_TTL_MS = 15 * 60 * 1000;
function liveLoopbackRows(now) {
  const t = typeof now === "number" ? now : Date.now();
  const bag = loopbackInflight();
  let dropped = 0;
  for (const [id, row] of [...bag.byId.entries()]) {
    if (row && typeof row.at === "number" && t - row.at > LOOPBACK_ROW_TTL_MS) {
      bag.byId.delete(id);
      dropped++;
    }
  }
  if (dropped) {
    bag.anon = bag.anon.filter((token) => bag.byId.has(token));
    console.log(`${LOG_PREFIX} dropped ${dropped} stale open tool record(s) older than ${LOOPBACK_ROW_TTL_MS / 60000} min`);
  }
  return [...bag.byId.values()];
}

/** True while the caller's sessions_send tool call `toolCallId` is open (not ended, not stale). */
function callerSendOpen(callerSessionKey, toolCallId) {
  if (!toolCallId) return false;
  liveLoopbackRows();
  const row = loopbackInflight().byId.get(toolCallId);
  return Boolean(row && !row.anon && row.toolName === "sessions_send" && row.sessionKey === callerSessionKey);
}

/** Drop tool calls that belong to a finished run. Other runs stay in flight. */
function endLoopbackRun(event, ctx) {
  const runId = hookRunId(event, ctx);
  const sessionKey = hookSessionKey(event, ctx);
  if (!runId && !sessionKey) return;
  const bag = loopbackInflight();
  for (const [id, row] of [...bag.byId.entries()]) {
    const sameRun = runId && row.runId && row.runId === runId;
    const sameSession = !runId && sessionKey && row.sessionKey === sessionKey;
    if (sameRun || sameSession) bag.byId.delete(id);
  }
  bag.anon = bag.anon.filter((token) => bag.byId.has(token));
}

/** MCP server named by a loopback path (`/mcp/<server>`), lowercased; "" for anything else. */
function loopbackMcpServer(rawPath) {
  const m = /^\/mcp\/([^/?#]+)/.exec(String(rawPath || ""));
  return m ? decodeURIComponent(m[1]).toLowerCase() : "";
}

/** OpenClaw 2026.9.5 core tools. None of them calls a loopback MCP server. */
const CORE_NON_MCP_TOOLS = new Set([
  "agents_list", "apply_patch", "browser", "ls", "view_image", "canvas", "code_execution", "cron", "edit", "exec", "gateway",
  "image_generate", "message", "music_generate", "nodes", "pdf", "process", "read", "session_status",
  "sessions_history", "sessions_list", "sessions_search", "sessions_send", "sessions_spawn", "sessions_yield",
  "subagents", "tts", "video_generate", "web_fetch", "web_search", "write",
]);

/**
 * Bundle MCP tools are `<server key>__<tool>`; per-persona clients use the key
 * `<server>-<persona>` on the same `/mcp/<server>` path. A core tool never
 * calls one. Any other tool with no `__` (plugin tools, unknown) could be
 * behind any loopback call.
 */
function toolMayCallServer(toolName, server, persona) {
  const name = String(toolName || "").toLowerCase();
  if (CORE_NON_MCP_TOOLS.has(name)) return false;
  const cut = name.indexOf("__");
  if (cut <= 0) return true;
  const prefix = name.slice(0, cut);
  // A request with X-Axle-Persona comes from exactly one client, `<server>-<persona>` (chart
  // mcpPersonaClients, sidecar specialist projection). Only that client's tools can have sent it,
  // so main's or another seat's open SharePoint call no longer makes it ambiguous.
  if (persona) return prefix === `${server}-${persona}`;
  // No persona header: the plain `<server>` client (every `<server>-<persona>` client sends one).
  return prefix === server;
}

/** X-Axle-Persona of an outgoing loopback request (lowercased), or "". */
function requestPersona(headers) {
  let raw = "";
  try {
    if (typeof Headers !== "undefined" && headers instanceof Headers) raw = headers.get("x-axle-persona") || "";
    else if (headers && typeof headers === "object" && !Array.isArray(headers)) {
      for (const [k, v] of Object.entries(headers)) if (String(k).toLowerCase() === "x-axle-persona") raw = Array.isArray(v) ? "" : String(v || "");
    }
  } catch (_) {
    raw = "";
  }
  const p = raw.trim().toLowerCase();
  return /^[a-z][a-z0-9-]{0,40}$/.test(p) ? p : "";
}

/** Pathname of a spoke control-api proxy call, query string ignored. */
function loopbackControlApi(rawPath) {
  const path = String(rawPath || "").split("?")[0];
  return path === "/control-api" || path.startsWith("/control-api/");
}

/**
 * Core tools and MCP bundle tools (`server__tool`) call `/mcp/<server>`, not the
 * control-api proxy. A plugin tool with no `__` (site_preview_push,
 * control_api_request) may. Counting every open tool hid the Teams sender behind
 * another conversation's browser or SharePoint search.
 */
function toolMayCallControlApi(toolName) {
  const name = String(toolName || "").toLowerCase();
  if (CORE_NON_MCP_TOOLS.has(name)) return false;
  return name.indexOf("__") <= 0;
}

/**
 * The session of the tool call that is running now. One distinct session is
 * that call. For an `/mcp/<server>` call, only open tools that can reach that
 * server count. For `/control-api/`, only tools that can reach the proxy count.
 * Another conversation's long browser or exec call does not hide the caller.
 * None, a blank session, or two different sessions is ambiguous: the caller
 * gets no actor header. BAGS.currentSession is the previous turn and is not
 * consulted.
 */
function loopbackSessionKey(rawPath, persona) {
  const server = loopbackMcpServer(rawPath);
  const controlApi = !server && loopbackControlApi(rawPath);
  const sessions = new Set();
  for (const row of liveLoopbackRows()) {
    if (server && row && !toolMayCallServer(row.toolName, server, persona)) continue;
    if (controlApi && row && !toolMayCallControlApi(row.toolName)) continue;
    sessions.add(row && row.sessionKey ? row.sessionKey : "");
  }
  if (sessions.size !== 1) return "";
  return [...sessions][0];
}

/** Run id of the open tool call(s) of this session that can reach this path; "" when none or several. */
function loopbackRunId(rawPath, sessionKey, persona) {
  if (!sessionKey) return "";
  const server = loopbackMcpServer(rawPath);
  const controlApi = !server && loopbackControlApi(rawPath);
  const runs = new Set();
  for (const row of liveLoopbackRows()) {
    if (!row || row.sessionKey !== sessionKey) continue;
    if (server && !toolMayCallServer(row.toolName, server, persona)) continue;
    if (controlApi && !toolMayCallControlApi(row.toolName)) continue;
    runs.add(row.runId || "");
  }
  if (runs.size !== 1) return "";
  return [...runs][0];
}

function bindLoopbackSessionHooks(api) {
  if (!api || typeof api.on !== "function") return;
  api.on(
    "before_tool_call",
    (event, ctx) => {
      try {
        beginLoopbackTool(event, ctx);
      } catch (e) {
        console.log(`${LOG_PREFIX} before_tool_call session bind failed: ${e.message}`);
      }
      try {
        // A grant names this caller run and this call; the target's delivery run must carry the
        // run id in its host-set inputProvenance. No params are changed.
        const runId = hookRunId(event, ctx);
        const toolName = String((event && event.toolName) || (ctx && ctx.toolName) || "");
        const minted = passthrough.mintGrant({
          callerSessionKey: hookSessionKey(event, ctx) || runSessionKey(runId),
          callerRunId: runId,
          toolCallId: hookToolCallId(event, ctx),
          toolName,
          params: event && event.params,
        });
        if (toolName === "sessions_send") {
          if (minted) {
            console.log(
              `${LOG_PREFIX} passthrough grant minted target=${minted.target} exp=${new Date(minted.exp).toISOString()} recoveredRunId=${yn(minted.recoveredRunId)} hasToolCallId=yes hasRunId=${yn(runId)}`
            );
          } else {
            const miss = passthrough.state().lastMintMiss;
            passthrough.state().lastMintMiss = null;
            if (miss) {
              console.log(
                `${LOG_PREFIX} passthrough grant not minted reason=${miss.reason} hasToolCallId=${yn(miss.hasToolCallId)} hasRunId=${yn(miss.hasRunId)} recoveredRunId=${yn(miss.recoveredRunId)} hasCallerSession=${yn(miss.hasCallerSession)} channelRun=${yn(miss.channelRun)} callerVia=${miss.callerVia || "none"}`
              );
            }
          }
        }
      } catch (e) {
        console.log(`${LOG_PREFIX} before_tool_call passthrough grant failed: ${e.message}`);
      }
    },
    { priority: 100 }
  );
  api.on("after_tool_call", (event, ctx) => {
    try {
      endLoopbackTool(event, ctx);
    } catch (e) {
      console.log(`${LOG_PREFIX} after_tool_call session release failed: ${e.message}`);
    }
  });
  api.on(
    "agent_end",
    (event, ctx) => {
      try {
        endLoopbackRun(event, ctx);
        passthrough.endRun(hookRunId(event, ctx));
      } catch (e) {
        console.log(`${LOG_PREFIX} agent_end session release failed: ${e.message}`);
      }
    },
    { priority: 50 }
  );
}

/**
 * Actor for this loopback call. The session is the in-flight tool call, not
 * the last turn recorded on the process. Exact session only: a Teams DM key
 * with no stored human tag contributes its oid; cron, heartbeat, and subagent
 * stay actor-less unless that session already has a human tag (explicit parent
 * propagation). current.json and another session's sender are not consulted.
 */
function actorForLoopback(rawPath, port, persona) {
  const sessionKey = loopbackSessionKey(rawPath, persona);
  const surfaceGuess = surfaceFromSessionKey(sessionKey);
  const exact = sessionKey ? loadIdentityExact(sessionKey) : null;
  let tag = exact && exact.tag ? String(exact.tag) : "";
  let surface = (exact && exact.surface) || surfaceGuess || "unknown";
  const autonomous =
    surfaceGuess === "cron" ||
    surfaceGuess === "heartbeat" ||
    surfaceGuess === "subagent" ||
    isSubagentSession(sessionKey, surfaceGuess);
  if (!autonomous) {
    const direct = msteamsDirectOid(sessionKey);
    if (direct && !actorOidFromTag(tag)) {
      tag = `msteams:${direct}`;
      surface = "msteams";
    }
  }
  // Runtime specialist passthrough (P10): the run's binding. A delegated run has no sender of its
  // own; the person main pinned travels for document clients only, and the governed gateway
  // decides (default off). The session's stored sender is never changed by it.
  const runId = loopbackRunId(rawPath, sessionKey, persona);
  const subagent = isSubagentSession(sessionKey, surfaceGuess);
  const run = autonomous ? null : passthrough.runFor(sessionKey, runId);
  const governed = port === undefined || String(port) === governedMcpPort();
  if (run && run.via === "delegated" && !actorOidFromTag(tag) && loopbackMcpServer(rawPath) && governed) {
    tag = `msteams:${run.actor}`;
    surface = "delegated";
  }
  const turn = autonomous ? "" : passthrough.turnHeader({ sessionKey, runId, currentOid: actorOidFromTag(tag) });
  const origin = passthrough.originFor(sessionKey, subagent);
  // A live hub-agent stamp for this exact session wins over a channel sender.
  const stamp = readHubAgentStamp(sessionKey);
  if (stamp) {
    tag = HUB_AGENT_ACTOR;
    surface = "hub-agent";
  }
  return {
    sessionKey,
    runId,
    turn,
    origin,
    tag,
    surface,
    audit: stamp ? String(stamp.audit || "") : "",
    privateOffice: stamp && parsePrivateOffice(stamp.privateOffice) ? stamp.privateOffice : "",
    fetch: stamp && validFetchHeader(stamp.fetch) ? String(stamp.fetch) : "",
    stamped: Boolean(actorHeaderForTag(tag)),
  };
}

function logMcpLoopback(actor) {
  try {
    console.log(
      `${LOG_PREFIX} actor loopback session=${actor.sessionKey || ""} tag=${actor.tag || ""} surface=${actor.surface || ""} actorHeader=${actor.stamped ? "yes" : "no"}`
    );
  } catch (_) {}
}

/** Port of a loopback URL ("" when not loopback or not explicit). */
function loopbackPort(raw) {
  try {
    const u = new URL(String(raw || ""), "http://127.0.0.1");
    return loopbackPath(raw) ? u.port || "" : "";
  } catch (_) {
    return "";
  }
}

/**
 * The sidecar's loopback proxy to the governed gateway (chart sidecar.mcpJwt.proxyPort, 8090 by
 * default). A delegated person (P10) travels only there, where the hub decides per tenant; never to
 * a loopback server that reads X-Axle-Actor itself (rag-mcp forwards the binding instead).
 */
function governedMcpPort() {
  return String(PASSTHROUGH_GOVERNED_PORT || process.env.AXLE_MCP_PROXY_PORT || "8090");
}

function applyActorStamp(headers, rawPath, port) {
  // No explicit port is not the proxy: a delegated person is not applied (fail closed).
  const actor = actorForLoopback(rawPath, port === undefined || port === null ? "" : String(port), requestPersona(headers));
  logMcpLoopback(actor);
  const persona = personaFromSessionKey(actor.sessionKey);
  const agent = persona && persona !== "unknown" ? persona : "";
  const human = isHumanTag(actor.tag) ? actor.tag : "";
  const extra = { agent, human: actor.surface === "delegated" ? "" : human, privateOffice: actor.privateOffice };
  if (actor.stamped && actor.tag !== HUB_AGENT_ACTOR) {
    extra.turn = actor.turn || "";
    extra.origin = actor.origin || "";
  }
  return stampActorOnHeaders(headers, actor.stamped ? actor.tag : "", actor.audit || "", actor.fetch || "", extra);
}

const SEAT_TAG_RE = /^agent:(?!unknown(?:\b|[:\-])|cron(?:\b|[:\-])|heartbeat(?:\b|[:\-])|subagent(?:\b|[:\-]))[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** True when the proxy body carries an agent:<seat> tag. agent:unknown/cron/heartbeat/subagent do not count. */
function callHasAttribution(body) {
  let obj = body;
  if (typeof body === "string" || (typeof Buffer !== "undefined" && Buffer.isBuffer(body))) {
    try {
      obj = JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
    } catch (_) {
      return false;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const tags = [];
  for (const key of ["litellm_metadata", "metadata"]) {
    const md = obj[key];
    if (md && typeof md === "object" && Array.isArray(md.tags)) {
      for (const t of md.tags) if (typeof t === "string") tags.push(t.trim());
    }
  }
  return tags.some((t) => SEAT_TAG_RE.test(t));
}

/** Test helper. Live proxy calls stay fail-open; this throws when a fixture omitted the seat. */
function requireAgentAttribution(body) {
  if (!callHasAttribution(body)) throw new Error("proxy call missing agent attribution");
  return true;
}

function requestIsMcpLoopback(opts) {
  const host = (opts && (opts.hostname || opts.host)) || "";
  const pathName = String((opts && (opts.path || opts.pathname)) || "");
  return isLoopbackHost(host) && (pathName.startsWith("/mcp/") || pathName.startsWith("/control-api/"));
}

function stampOrStripRequestHeaders(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return options;
  if (options.href) {
    if (urlLooksLikeActorLoopback(options.href)) {
      const headers = applyActorStamp(options.headers, loopbackPath(options.href), loopbackPort(options.href));
      return { ...options, headers };
    }
    if (!options.headers) return options;
    return { ...options, headers: stripPluginHeaders(options.headers) };
  }
  if (requestIsMcpLoopback(options)) {
    const headers = applyActorStamp(options.headers, options.path || options.pathname || "", options.port);
    return { ...options, headers };
  }
  if (!options.headers) return options;
  return { ...options, headers: stripPluginHeaders(options.headers) };
}

/**
 * site_preview_push reaches the sidecar with `new http.ClientRequest`. Node's
 * `http.request` does not use the exported constructor, and the egress proxy
 * patches `request` only, so the actor stamp on `request` never saw the photo
 * copy. Stamp recognized loopback calls here. Other calls keep plugin-owned
 * headers under the plugin's control.
 */
function patchClientRequest(mod) {
  const Orig = mod && mod.ClientRequest;
  if (typeof Orig !== "function" || Orig.__litellmEndUserPatched) return false;
  function WrappedClientRequest(options, cb) {
    let next = options;
    try {
      next = stampOrStripRequestHeaders(options);
    } catch (_) {
      next = options;
    }
    return new Orig(next, cb);
  }
  WrappedClientRequest.prototype = Orig.prototype;
  try {
    Object.setPrototypeOf(WrappedClientRequest, Orig);
  } catch (_) {}
  WrappedClientRequest.__litellmEndUserPatched = true;
  mod.ClientRequest = WrappedClientRequest;
  return true;
}

function isHttpUrlArg(value) {
  return typeof value === "string" || Boolean(value && typeof value === "object" && (value.href || (typeof URL !== "undefined" && value instanceof URL)));
}

/** Normalize request/get arguments so header handling sees one options object. */
function rewriteHttpArgs(args) {
  const first = args[0];
  const second = args[1];
  const third = args[2];
  if (isHttpUrlArg(first) && second && typeof second === "object" && typeof second !== "function") {
    const href = typeof first === "string" ? first : String(first.href || first);
    const stamped = stampOrStripRequestHeaders({ ...second, href });
    return { args: [first, { ...second, headers: stamped.headers }, third], options: stamped, cb: third };
  }
  if (isHttpUrlArg(first)) {
    const href = typeof first === "string" ? first : String(first.href || first);
    const stamped = stampOrStripRequestHeaders({ href });
    const cb = typeof second === "function" ? second : third;
    if (stamped && stamped.headers) return { args: [first, { headers: stamped.headers }, cb], options: stamped, cb };
    return { args: [first, cb], options: { href }, cb };
  }
  const stamped = first && typeof first === "object" ? stampOrStripRequestHeaders(first) : first;
  return { args: [stamped, second], options: stamped, cb: second };
}

function patchHttpGet(mod) {
  if (!mod || typeof mod.get !== "function" || mod.get.__litellmEndUserPatched) return false;
  function wrappedGet(...args) {
    const req = mod.request(...args);
    if (req && typeof req.end === "function") req.end();
    return req;
  }
  wrappedGet.__litellmEndUserPatched = true;
  mod.get = wrappedGet;
  return true;
}

function patchHttpModule(mod) {
  const clientPatched = patchClientRequest(mod);
  let requestPatched = false;
  if (mod && mod.request && !mod.request.__litellmEndUserPatched) {
    const orig = mod.request;
    function wrapped(...args) {
      try {
        const rewritten = rewriteHttpArgs(args);
        let reqOptions = rewritten.options;
        const opts = reqOptions && reqOptions.href ? new URL(reqOptions.href) : reqOptions;
        const host = (opts && (opts.hostname || opts.host)) || "";
        const pathName = (opts && (opts.path || opts.pathname)) || "";
        const href = (reqOptions && reqOptions.href) || `${host}${pathName}`;
        if (urlLooksLikeProxy(href) || urlLooksLikeProxy(host)) {
          // Best-effort: stamp correlation header on options when plain object
          try {
            const cid = currentCorrelationId();
            if (cid && reqOptions && typeof reqOptions === "object" && !reqOptions.href) {
              const headers = { ...(reqOptions.headers || {}) };
              headers["x-bw-correlation-id"] = String(cid);
              reqOptions = { ...reqOptions, headers };
              rewritten.args[0] = reqOptions;
            } else if (cid && rewritten.args.length > 1 && rewritten.args[1] && typeof rewritten.args[1] === "object") {
              const headers = { ...(rewritten.args[1].headers || {}) };
              headers["x-bw-correlation-id"] = String(cid);
              rewritten.args[1] = { ...rewritten.args[1], headers };
            }
          } catch (_) {}
          const req = orig.apply(this, rewritten.args);
          const origWrite = req.write.bind(req);
          const origEnd = req.end.bind(req);
          const buf = [];
          req.write = function (chunk, enc, cb2) {
            try {
              if (chunk) buf.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || "utf8"));
            } catch (_) {
              return origWrite(chunk, enc, cb2);
            }
            if (typeof enc === "function") return enc();
            if (typeof cb2 === "function") return cb2();
            return true;
          };
          req.end = function (chunk, enc, cb2) {
            try {
              if (chunk) buf.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || "utf8"));
              const raw = Buffer.concat(buf);
              const { tag, surface } = currentIdentity();
              const cid = currentCorrelationId();
              let modelPin = null;
              try {
                if (isHumanTag(tag) && resolveUserModelPinMode() !== "off") {
                  modelPin = resolveUserModelPinForTagSync(tag);
                }
              } catch (_) {
                modelPin = null;
              }
              const next = injectUserIntoBody(raw, tag, surface, cid, modelPin, attributionTags(BAGS.currentSession));
              const out = Buffer.isBuffer(next) ? next : Buffer.from(String(next), "utf8");
              req.write = origWrite;
              req.end = origEnd;
              if (out.length) origWrite(out);
              return origEnd(typeof enc === "function" ? enc : cb2);
            } catch (_) {
              req.write = origWrite;
              req.end = origEnd;
              return origEnd(chunk, enc, cb2);
            }
          };
          return req;
        }
        return orig.apply(this, rewritten.args);
      } catch (_) {}
      return orig.apply(this, args);
    }
    wrapped.__litellmEndUserPatched = true;
    mod.request = wrapped;
    requestPatched = true;
  }
  const getPatched = patchHttpGet(mod);
  return Boolean(
    clientPatched ||
      requestPatched ||
      getPatched ||
      (mod && mod.request && mod.request.__litellmEndUserPatched),
  );
}

/* ─── attribution tags + budget-exhausted notice (budget control plane PRD phase 1) ─── */

/** Persona id of an OpenClaw session key (`agent:<id>:...`); null when the key names no agent. */
function personaFromSessionKey(sessionKey) {
  const m = String(sessionKey || "").match(/(?:^|:)agent:([a-zA-Z0-9_-]{1,64})(?::|$)/);
  return m && m[1] ? m[1] : null;
}

/** Seat id from the session key, else an explicit agentId. `unknown` is not a seat. */
function seatFrom(event, ctx, sessionKey) {
  const fromKey = personaFromSessionKey(sessionKey);
  if (fromKey && fromKey !== "unknown") return fromKey;
  const agentId =
    (event && (event.agentId || event.agent_id)) ||
    (ctx && (ctx.agentId || ctx.agent_id)) ||
    null;
  if (agentId == null) return null;
  const aid = String(agentId).trim();
  if (!aid || aid === "unknown") return null;
  return aid;
}

/**
 * Scheduled-work tag. Pack crons use the declaration key already in the session key
 * (`job:axle.hub.fleet-health`). Heartbeat and subagent are fixed tags, not personas.
 */
function jobTagFromSession(sessionKey, surface) {
  const sk = String(sessionKey || "");
  const surf = surface || surfaceFromSessionKey(sk);
  if (surf === "cron" || sk.includes(":cron:") || sk.includes("cron:")) {
    const ref = extractCronJobRef(sk);
    return ref ? `job:${ref}` : "job:cron";
  }
  if (surf === "heartbeat" || sk.includes("heartbeat")) return "job:heartbeat";
  if (surf === "subagent" || sk.includes("subagent:")) return "job:subagent";
  return null;
}

/** True for end_user values that name no seat (unknown, cron, heartbeat, subagent). */
function isNonPersonaAgentTag(tag) {
  const t = String(tag || "");
  if (!t.startsWith("agent:")) return false;
  return /^(unknown|cron|heartbeat|subagent)(\b|[:-]|$)/.test(t.slice("agent:".length));
}

/** Human end_user stays. A non-persona tag yields to the first agent:<seat> attribution tag. */
function preferSeatEndUser(tag, attributionTags) {
  if (!tag || isHumanTag(tag) || !isNonPersonaAgentTag(tag)) return tag;
  const tags = Array.isArray(attributionTags) ? attributionTags : [];
  const seat = tags.find((t) => typeof t === "string" && t.startsWith("agent:") && !isNonPersonaAgentTag(t));
  return seat || tag;
}

/** `agent:<seat>`, `job:<key>` when scheduled, and `tenant:<slug>`; only the ones that are known. */
function attributionTags(sessionKey) {
  const out = [];
  const persona = personaFromSessionKey(sessionKey);
  if (persona && persona !== "unknown") out.push(`agent:${persona}`);
  const job = jobTagFromSession(sessionKey);
  if (job) out.push(job);
  const slug = resolveTenantSlug();
  if (slug && slug !== "unknown" && /^[a-z][a-z0-9-]{1,40}$/.test(slug)) out.push(`tenant:${slug}`);
  return out;
}

function fetchInputUrl(input) {
  try {
    if (typeof Request !== "undefined" && input instanceof Request) return input.url || "";
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    if (input && input.href) return String(input.href);
  } catch (_) {}
  return "";
}

/**
 * Pure: is this proxy answer LiteLLM's budget refusal? 429 (BudgetExceededError.status_code) with
 * error.type budget_exceeded, or the budget-check messages of 1.102.0 ("Budget has been exceeded!",
 * "ExceededBudget:"). Returns { entity } ("team", "key", "user", ...) or null.
 */
function parseBudgetExceeded(status, text) {
  if (status !== 429 && status !== 400) return null;
  let type = "";
  let message = "";
  try {
    const j = JSON.parse(String(text || ""));
    const e = j && typeof j === "object" ? (j.error && typeof j.error === "object" ? j.error : j) : {};
    type = typeof e.type === "string" ? e.type : "";
    message = typeof e.message === "string" ? e.message : typeof e.detail === "string" ? e.detail : "";
  } catch (_) {
    message = String(text || "").slice(0, 2000);
  }
  if (type !== "budget_exceeded" && !/Budget has been exceeded|ExceededBudget/i.test(message)) return null;
  const m = message.match(/\b(Team|Key|User|Customer|Tag|Organization|Project)\b\s*(?:[=:]|over\b)/i);
  return { entity: m ? m[1].toLowerCase() : "unknown" };
}

/** Note a budget refusal, clear the note on success. Only proxy URLs; only error bodies are read. */
async function observeProxyResponse(url, res) {
  try {
    if (!res || !urlLooksLikeProxy(url)) return;
    if (res.ok) {
      BUDGET_EXHAUSTED = null;
      return;
    }
    if (typeof res.clone !== "function") return;
    const text = await res.clone().text();
    const hit = parseBudgetExceeded(res.status, text);
    if (hit) {
      BUDGET_EXHAUSTED = { at: Date.now(), entity: hit.entity };
      console.log(JSON.stringify({ component: "litellm-end-user", event: "budget_exceeded_seen", entity: hit.entity, status: res.status, ts: new Date().toISOString() }));
    }
  } catch (_) {}
}

/** First day of the next UTC month as "1 October 2026" (LiteLLM `30d` budgets reset then). */
function nextBudgetReset(nowMs) {
  const d = new Date(typeof nowMs === "number" ? nowMs : Date.now());
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `1 ${months[next.getUTCMonth()]} ${next.getUTCFullYear()}`;
}

/** OpenClaw's rate-limit / 429 reply copy (user-copy: RATE_LIMIT_*, "All attempted models ...", HTTP 429). */
const RATE_LIMIT_COPY_RE = /rate[- ]?limit|returned HTTP 429|too many requests/i;

/**
 * Pure: the budget message that replaces an outgoing rate-limit reply, or null to leave it. Needs a
 * budget_exceeded answer from the proxy within the window, and content that is OpenClaw's rate-limit copy.
 */
function budgetNoticeFor(content, state, opts) {
  const o = opts || {};
  if (o.enabled === false || !state || typeof state.at !== "number") return null;
  const now = typeof o.now === "number" ? o.now : Date.now();
  const windowMs = typeof o.windowMs === "number" ? o.windowMs : BUDGET_WINDOW_MS;
  if (now - state.at > windowMs) return null;
  const text = String(content || "");
  if (!text || text.length > 600 || !RATE_LIMIT_COPY_RE.test(text)) return null;
  return String(o.message || DEFAULT_BUDGET_MESSAGE).split("{resetDate}").join(nextBudgetReset(now));
}

function applyPatches(api) {
  const okFetch = patchGlobalFetch();
  const okUndici = patchUndiciFetch();
  let okHttp = false;
  let okHttps = false;
  try {
    okHttp = patchHttpModule(http);
  } catch (e) { console.log(`${LOG_PREFIX} patchHttpModule(http) failed: ${e.message}`); }
  try {
    okHttps = patchHttpModule(https);
  } catch (e) { console.log(`${LOG_PREFIX} patchHttpModule(https) failed: ${e.message}`); }
  PATCHED = true;
  const msg = `${LOG_PREFIX} patched fetch=${okFetch} undici=${okUndici} http=${okHttp} https=${okHttps} governanceCapture=${isGovernanceCaptureEnabled()}`;
  try {
    api && api.logger && api.logger.info ? api.logger.info(msg) : console.log(msg);
  } catch (_) {
    console.log(msg);
  }
  return { okFetch, okUndici, okHttp, okHttps };
}

function entry(api) {
  const cfg = (api && api.pluginConfig) || {};
  if (cfg.proxyHostSubstr) PROXY_SUBSTR = String(cfg.proxyHostSubstr);
  if (cfg.defaultTag) DEFAULT_TAG = String(cfg.defaultTag);
  if (cfg.stateDir) STATE_DIR = String(cfg.stateDir);
  BUDGET_NOTICE_ENABLED = cfg.budgetNotice !== false;
  BUDGET_MESSAGE =
    typeof cfg.budgetMessage === "string" && cfg.budgetMessage.trim() ? cfg.budgetMessage.trim() : DEFAULT_BUDGET_MESSAGE;
  BUDGET_WINDOW_MS =
    Number.isInteger(cfg.budgetNoticeWindowMinutes) && cfg.budgetNoticeWindowMinutes > 0
      ? cfg.budgetNoticeWindowMinutes * 60 * 1000
      : 15 * 60 * 1000;
  ensureDir(STATE_DIR);

  try {
    applyPatches(api);
  } catch (e) { console.log(`${LOG_PREFIX} initial applyPatches failed: ${e.message}`); }

  bindLoopbackSessionHooks(api);
  passthrough.configure(cfg);
  if (cfg.governedMcpPort) PASSTHROUGH_GOVERNED_PORT = String(cfg.governedMcpPort);

  api.on(
    "gateway_start",
    async () => {
      try {
        applyPatches(api);
      } catch (e) { console.log(`${LOG_PREFIX} gateway_start applyPatches failed: ${e.message}`); }
    },
    { priority: 5, timeoutMs: 5000 }
  );

  api.on(
    "message_received",
    async (event, ctx) => {
      try {
        const { tag, sessionKey, surface } = resolveIdentity(event, ctx);
        if (sessionKey) persistTag(sessionKey, tag, surface);
        else {
          BAGS.currentTag = tag;
          BAGS.currentSurface = surface || "unknown";
        }
        // G2.1: mint correlation + optional human_in draft on human messages
        try {
          const body = extractMessageBody(event, ctx);
          // Capture for human tags, or when we have message text (fail-open still mints id)
          if (isHumanTag(tag) || body) {
            captureHumanTurn({
              sessionKey: sessionKey || BAGS.currentSession,
              actorId: tag,
              surface: surface || "unknown",
              messageBody: body,
            });
          }
        } catch (e) {
          console.log(`${LOG_PREFIX} message_received governance failed: ${e.message}`);
        }
      } catch (e) { console.log(`${LOG_PREFIX} message_received failed: ${e.message}`); }
    },
    { priority: 5, timeoutMs: 2000 }
  );

  api.on(
    "before_agent_run",
    async (event, ctx) => {
      try {
        const sessionKey =
          (ctx && ctx.sessionKey) || (event && event.sessionKey) || BAGS.currentSession;
        // Exact session only — do not treat current.json / CURRENT as this session's stamp.
        const prev = sessionKey ? loadIdentityExact(sessionKey) : null;
        const { tag, surface } = resolveIdentity(
          Object.assign({}, event || {}, { sessionKey }),
          Object.assign({}, ctx || {}, { sessionKey })
        );
        // Never downgrade a stored human owner on run hooks that omit senderId.
        const finalTag =
          prev && isHumanTag(prev.tag) && !isHumanTag(tag) ? prev.tag : tag;
        const finalSurface =
          finalTag === (prev && prev.tag)
            ? prev.surface || surface
            : surface;

        // Runtime specialist passthrough (P10): pin this run's person, or consume a delegated grant.
        // First, before the file writes and governance posts below, so a slow hook (timeoutMs) can
        // not skip it. Only this hook's own session key: never the previous turn's session.
        try {
          const ownKey = hookSessionKey(event, ctx);
          const runId = hookRunId(event, ctx);
          if (ownKey && runId) rememberRunSession(runId, ownKey);
          if (!ownKey) {
            console.log(
              `${LOG_PREFIX} passthrough run not bound reason=no-session hasRunId=${yn(runId)} autonomous=no hasPersona=no`
            );
          }
          if (ownKey) {
            const surf = surfaceFromSessionKey(ownKey);
            const meta = (event && (event.metadata || event.meta)) || (ctx && ctx.metadata) || {};
            const direct = msteamsDirectOid(ownKey);
            const corr = SESSION_CORR.get(ownKey);
            const freshCorr = corr && corr.ts && Date.now() - corr.ts < 120000 ? corr.correlationId : "";
            const bound = passthrough.beginRun({
              sessionKey: ownKey,
              runId,
              actorTag: direct ? `msteams:${direct}` : finalTag,
              sourceMessage: (event && event.messageId) || (ctx && ctx.messageId) || meta.messageId || freshCorr || "",
              body: extractMessageBody(event, ctx) || "",
              provenance: ctx && ctx.inputProvenance,
              autonomous: surf === "cron" || surf === "heartbeat" || isSubagentSession(ownKey, surf),
              isSendOpen: callerSendOpen,
            });
            if (bound && bound.via === "delegated") {
              console.log(
                `${LOG_PREFIX} passthrough grant used via=delegated hasRunId=${yn(runId)} run=${String(runId).slice(0, 40)}`
              );
            } else if (bound && bound.via === "channel") {
              console.log(`${LOG_PREFIX} passthrough run bound via=channel hasRunId=${yn(runId)} autonomous=no`);
            } else if (!bound) {
              const miss = passthrough.state().lastMiss;
              if (miss && miss.sessionKey === ownKey) {
                passthrough.state().lastMiss = null;
                console.log(
                  `${LOG_PREFIX} passthrough grant not used reason=${miss.reason} hasRunId=${yn(miss.hasRunId)} hasProvenanceRunId=${yn(miss.hasProvenanceRunId)} hasProvenanceKey=${yn(miss.hasProvenanceKey)}`
                );
              } else {
                const bind = passthrough.state().lastBind;
                if (bind && bind.reason && bind.reason !== "bound") {
                  console.log(
                    `${LOG_PREFIX} passthrough run not bound reason=${bind.reason} hasRunId=${yn(bind.hasRunId)} autonomous=${yn(bind.autonomous)} hasPersona=${yn(bind.hasPersona)}`
                  );
                }
              }
            }
          }
        } catch (e) {
          console.log(`${LOG_PREFIX} before_agent_run passthrough failed: ${e.message}`);
        }

        if (sessionKey) persistTag(sessionKey, finalTag, finalSurface);
        else {
          BAGS.currentTag = finalTag;
          BAGS.currentSurface = finalSurface || "unknown";
        }

        // G2.1: ensure a correlation_id exists for this run (reuse if message_received just minted)
        try {
          let cid = sessionKey ? loadCorrelation(sessionKey) : BAGS.currentCorrelationId;
          const body = extractMessageBody(event, ctx);
          const existing = sessionKey ? SESSION_CORR.get(String(sessionKey)) : null;
          const freshEnough =
            existing && existing.ts && Date.now() - existing.ts < 120000 && existing.correlationId;
          if (!cid || !freshEnough) {
            const cap = captureHumanTurn({
              sessionKey,
              actorId: finalTag,
              surface: finalSurface || "unknown",
              messageBody: body || (existing && existing.messageBody) || "",
            });
            cid = cap.correlationId;
          } else if (body && existing && !existing.messageBody) {
            // backfill body hash path without minting new id — re-post only if capture on
            persistCorrelation(sessionKey, cid, { messageBody: body });
            if (isGovernanceCaptureEnabled()) {
              const flags = detectInputFlags(body);
              const ev = buildHumanInEvent({
                correlationId: cid,
                messageBody: body,
                actorId: finalTag,
                surface: finalSurface || "unknown",
                flags,
                sessionId: sessionKey,
              });
              const p = postGovernanceEvent(ev);
              if (p && typeof p.then === "function") p.catch(() => {});
            }
          }
          BAGS.currentCorrelationId = cid;
        } catch (e) {
          console.log(`${LOG_PREFIX} before_agent_run governance failed: ${e.message}`);
        }

        // Also re-assert patches in case something re-bound fetch after boot
        try {
          patchGlobalFetch();
          patchUndiciFetch();
        } catch (e) { console.log(`${LOG_PREFIX} before_agent_run re-patch failed: ${e.message}`); }
        return;
      } catch (e) { console.log(`${LOG_PREFIX} before_agent_run failed: ${e.message}`); }
    },
    { priority: 5, timeoutMs: 2000 }
  );

  // Budget-exhausted notice: rewrite OpenClaw's rate-limit copy when the proxy refused on budget.
  api.on(
    "message_sending",
    async (event) => {
      try {
        const next = budgetNoticeFor(event && event.content, BUDGET_EXHAUSTED, {
          enabled: BUDGET_NOTICE_ENABLED,
          message: BUDGET_MESSAGE,
          windowMs: BUDGET_WINDOW_MS,
        });
        if (next) return { content: next };
      } catch (e) { console.log(`${LOG_PREFIX} message_sending failed: ${e.message}`); }
      return undefined;
    },
    { priority: 5, timeoutMs: 1000 }
  );

  api.on(
    "gateway_stop",
    async () => {
      /* keep patches; process exits */
    },
    { priority: 50, timeoutMs: 1000 }
);
}


// ---------- P3b opt-in hard-deny (default OFF / audit) ----------
let HARD_DENY_CACHE = null; // { ts, key, decision }
const HARD_DENY_TTL_MS = 30000;

function resolveHardDenyMode(env) {
  try {
    const e = env || process.env;
    const raw = e && e.SPEND_FRICTION_HARD_DENY != null
      ? String(e.SPEND_FRICTION_HARD_DENY).trim().toLowerCase()
      : "audit";
    if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return "off";
    if (raw === "enforce" || raw === "on" || raw === "active") return "enforce";
    return "audit";
  } catch (_) {
    return "audit";
  }
}

/**
 * Pure combine of deny-check API body + local mode.
 * API deny=true only when policy enforce+enabled; wouldDeny for audit observation.
 */
function decideHardDeny({ apiDecision, mode } = {}) {
  const m = mode === "off" || mode === "enforce" || mode === "audit" ? mode : "audit";
  if (m === "off") {
    return { action: "none", reason: "hard_deny_mode_off" };
  }
  const d = apiDecision && typeof apiDecision === "object" ? apiDecision : null;
  if (!d) return { action: "none", reason: "no_decision" };
  const apiDeny = d.deny === true;
  const would = d.wouldDeny === true || apiDeny;
  if (!would && !apiDeny) {
    return { action: "none", reason: d.code || d.reason || "not_denied", stage: d.stage || null };
  }
  if (m === "audit") {
    return {
      action: "would_deny",
      reason: d.reason || d.code || "would_deny",
      stage: d.stage || null,
      code: d.code || null,
    };
  }
  // enforce local mode: only block if API also says deny (double gate)
  if (apiDeny) {
    return {
      action: "deny",
      reason: d.reason || "hard_deny",
      stage: d.stage || null,
      code: d.code || "hard_deny",
    };
  }
  return {
    action: "would_deny",
    reason: d.reason || "api_deny_false",
    stage: d.stage || null,
    code: d.code || null,
  };
}

async function fetchDenyCheck(spoke, subjectId, env) {
  try {
    const e = env || process.env;
    const spokeSlug = spoke != null && String(spoke).trim() ? String(spoke).trim() : "hub";
    const sid = subjectId != null ? String(subjectId).trim() : "";
    if (!sid) return null;
    const key = `${spokeSlug}|${sid}`;
    const now = Date.now();
    if (HARD_DENY_CACHE && HARD_DENY_CACHE.key === key && now - HARD_DENY_CACHE.ts < HARD_DENY_TTL_MS) {
      return HARD_DENY_CACHE.decision;
    }
    const token = e && e.PREPAID_ADMIN_TOKEN != null ? String(e.PREPAID_ADMIN_TOKEN).trim() : "";
    if (!token) return null;
    const base = typeof billingApiBase === "function" ? billingApiBase(e) : (e.BILLING_API_URL || "http://10.128.15.238:8081");
    const url = `${String(base).replace(/\/+$/, "")}/api/spend-friction/v1/deny-check?spoke=${encodeURIComponent(spokeSlug)}&subjectType=user&subjectId=${encodeURIComponent(sid)}`;
    let text = null;
    let status = 0;
    if (typeof fetch === "function") {
      const res = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      status = res.status;
      text = await res.text();
    } else {
      return null;
    }
    if (status < 200 || status >= 300) return null;
    let json = null;
    try { json = JSON.parse(text); } catch (_) { return null; }
    HARD_DENY_CACHE = { ts: Date.now(), key, decision: json };
    return json;
  } catch (_) {
    return null;
  }
}

function resetHardDenyCache() {
  HARD_DENY_CACHE = null;
}

function hardDenyResponseBody(decision) {
  return JSON.stringify({
    error: {
      message: "Spend friction hard-deny (opt-in)",
      type: "spend_friction_hard_deny",
      code: (decision && decision.code) || "hard_deny",
      param: null,
    },
  });
}


module.exports = entry;
module.exports.default = entry;
module.exports._internal = {
  injectUserIntoBody,
  injectCorrelationIntoBody,
  injectCorrelationIntoObject,
  resolveIdentity,
  resolveFromSessionKey,
  resolveAutonomousFromSessionKey,
  extractHumanTag,
  extractMessageBody,
  extractParentSessionKeys,
  readSessionsStoreParentKeys,
  resolveParentHumanTag,
  isSubagentSession,
  isHumanTag,
  isUuidLike,
  actorOidFromTag,
  msteamsDirectOid,
  actorForLoopback,
  beginLoopbackTool,
  loopbackInflight,
  LOOPBACK_ROW_TTL_MS,
  endLoopbackTool,
  endLoopbackRun,
  loopbackSessionKey,
  bindLoopbackSessionHooks,
  urlLooksLikeMcpLoopback,
  urlLooksLikeActorLoopback,
  stampActorOnHeaders,
  readHubAgentStamp,
  validFetchHeader,
  actorHeaderForTag,
  patchUndiciFetch,
  patchHttpModule,
  extractCronJobRef,
  normalizeSenderCandidate,
  loadIdentity,
  loadIdentityExact,
  persistTag,
  surfaceFromSessionKey,
  urlLooksLikeProxy,
  maybeInjectFetchArgs,
  mintCorrelationId,
  detectInputFlags,
  buildHumanInEvent,
  postGovernanceEvent,
  captureHumanTurn,
  isGovernanceCaptureEnabled,
  resolveTenantSlug,
  sha256Hex,
  persistCorrelation,
  loadCorrelation,
  pruneSessionCaches,
  resetSessionCaches: () => {
    SESSION_TAGS.clear();
    SESSION_CORR.clear();
    BAGS.currentTag = DEFAULT_TAG;
    BAGS.currentSurface = "unknown";
    BAGS.currentSession = null;
    BAGS.currentCorrelationId = null;
    BAGS.loopbackInflight = { byId: new Map(), anon: [], seq: 0 };
    passthrough.reset();
  },
  passthrough,
  applyActorStamp,
  entry,
  setStateDir: (dir) => {
    STATE_DIR = String(dir);
  },
  sessionCacheSnapshot: () => ({
    tags: [...SESSION_TAGS.keys()],
    corr: [...SESSION_CORR.entries()].map(([key, value]) => ({
      key,
      ts: value && value.ts,
      bodyLen: value && value.messageBody ? String(value.messageBody).length : 0,
    })),
  }),
  SESSION_CACHE_MAX,
  SESSION_CACHE_TTL_MS,
  SESSION_CORR_BODY_MAX,
  // P4b per-user model ceiling
  decideUserModelPin,
  fetchUserDirectives,
  normalizeUserDirectiveEntry,
  resolveUserModelPinMode,
  resolveUserModelPinForTag,
  resolveUserModelPinForTagSync,
  resetUserDirectivesCache,
  parseUsersPayload,
  // Budget control plane phase 1: attribution tags + budget-exhausted notice
  personaFromSessionKey,
  seatFrom,
  jobTagFromSession,
  preferSeatEndUser,
  isNonPersonaAgentTag,
  attributionTags,
  callHasAttribution,
  requireAgentAttribution,
  parseBudgetExceeded,
  observeProxyResponse,
  nextBudgetReset,
  budgetNoticeFor,
  wrapFetchFn,
  budgetState: () => BUDGET_EXHAUSTED,
  setBudgetState: (v) => {
    BUDGET_EXHAUSTED = v;
  },
  DEFAULT_BUDGET_MESSAGE,
  // P3b hard-deny
  decideHardDeny,
  resolveHardDenyMode,
  fetchDenyCheck,
  resetHardDenyCache,
  stats: () => ({
    INJECT_COUNT,
    LAST_INJECT,
    CURRENT_TAG: BAGS.currentTag,
    CURRENT_SURFACE: BAGS.currentSurface,
    CURRENT_SESSION: BAGS.currentSession,
    CURRENT_CORRELATION_ID: BAGS.currentCorrelationId,
    GOVERNANCE_POST_COUNT,
    LAST_GOVERNANCE,
    PATCHED,
    governanceCapture: isGovernanceCaptureEnabled(),
    userDirectivesCache: USER_DIRECTIVES_CACHE
      ? { spoke: USER_DIRECTIVES_CACHE.spoke, ts: USER_DIRECTIVES_CACHE.ts, count: (USER_DIRECTIVES_CACHE.directives || []).length }
      : null,
    userModelPinMode: resolveUserModelPinMode(),
  }),
};
