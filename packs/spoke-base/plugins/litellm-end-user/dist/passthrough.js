"use strict";

/**
 * Per-turn identity passthrough for runtime specialists: the gateway plugin side
 * (axle PRD website-module-and-website-specialist P10, decision D12, Casey 2026-11-02).
 *
 * The plugin is the source of truth (D12 a). It never decides whether a specialist may use a
 * person's identity; the governed gateway does, per tenant, default off
 * (services/governed-gateway/src/passthrough.ts). The plugin only says, for each loopback MCP
 * call, which turn the call belongs to:
 *
 *   X-Axle-Turn: v1;via=<channel|delegated>;persona=<session persona>;turn=<run id>;msg=<source message id>;exp=<unix-ms>
 *   X-Axle-Origin-Persona: <persona that spawned this sub-agent session>   (sub-agent sessions only)
 *
 * Two ways a turn gets a person:
 *  - channel: the run's own session has a Teams sender (DM key oid, or the stored sender of a
 *    channel session). The actor is pinned to the run when it starts; a second person's message
 *    that changes the session sender mid-run makes the binding incomplete (D12 d).
 *  - delegated: main (or any person-driven run) calls `sessions_send` to another agent. The
 *    plugin mints a grant from the caller's pinned run actor for that target. A run of the target
 *    consumes it (single use) only when OpenClaw's own, host-set `inputProvenance` names that
 *    caller run: kind inter_session, sourceTool sessions_send, not from a sub-agent,
 *    `runId` = the caller's run id (gateway-image patch sessions-send-provenance-run) and
 *    `sourceSessionKey` = the caller's key (or, for a DM caller, `agent:<id>:<mainKey>`, which
 *    OpenClaw writes instead). The caller's sessions_send call must still be open. Nothing a model
 *    can write is part of the binding: no text in the prompt is read. Without the
 *    patch no delegated run can match: fail closed. Bound until the run ends or the grant
 *    expires (D12 b).
 *
 * Nothing here is written to disk, to the session tag store, to a workspace, to memory or to a
 * vector index; a delegated grant never becomes the target session's stored sender, so a cron,
 * heartbeat, sub-agent or later turn of that session cannot see it (D12 c). Every structure is
 * bounded and expires.
 */

const crypto = require("crypto");

const SHARED_KEY = Symbol.for("axle.litellm-end-user.passthrough");
const OID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000;
/** The governed gateway refuses a binding that claims more than 30 minutes. */
const MAX_TTL_MS = 30 * 60 * 1000;
const MAX_GRANTS_PER_TARGET = 8;
const MAX_RUNS = 256;
const MAX_ORIGINS = 256;
const MAX_MESSAGE_CHARS = 32 * 1024;

function state() {
  const g = globalThis;
  if (!g[SHARED_KEY]) {
    g[SHARED_KEY] = {
      runs: new Map(),
      grants: new Map(),
      origins: new Map(),
      grantTtlMs: DEFAULT_GRANT_TTL_MS,
      stats: { minted: 0, consumed: 0, unmatched: 0, ambiguous: 0 },
      mainKey: "main",
      lastMiss: null,
    };
  }
  return g[SHARED_KEY];
}

function configure(cfg) {
  const s = state();
  const secs = cfg && Number(cfg.actorPassthroughGrantTtlSeconds);
  s.grantTtlMs = Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, MAX_TTL_MS) : DEFAULT_GRANT_TTL_MS;
  // OpenClaw `session.mainKey` (default "main"): the key a DM requester is rewritten to.
  const mainKey = cfg && typeof cfg.sessionMainKey === "string" ? cfg.sessionMainKey.trim() : "";
  s.mainKey = /^[A-Za-z0-9_-]{1,64}$/.test(mainKey) ? mainKey : "main";
}

function reset() {
  const s = state();
  s.runs.clear();
  s.grants.clear();
  s.origins.clear();
  s.grantTtlMs = DEFAULT_GRANT_TTL_MS;
  s.stats = { minted: 0, consumed: 0, unmatched: 0, ambiguous: 0 };
  s.mainKey = "main";
  s.lastMiss = null;
}

function personaOf(sessionKey) {
  const m = /^agent:([a-z][a-z0-9-]{0,40})(?::|$)/i.exec(String(sessionKey || "").trim());
  return m ? m[1].toLowerCase() : null;
}

/** A turn id or message id in the header alphabet, else a short hash of it (never the raw text). */
function safeId(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return "";
  if (ID_RE.test(s)) return s;
  return "h-" + crypto.createHash("sha256").update(s).digest("hex").slice(0, 32);
}

function oidOf(tag) {
  const m = /^msteams:(.+)$/.exec(String(tag || "").trim());
  const v = m ? m[1].trim() : "";
  return OID_RE.test(v) ? v.toLowerCase() : null;
}

function prune(now) {
  const s = state();
  for (const [runId, row] of s.runs) if (!(row.exp > now)) s.runs.delete(runId);
  while (s.runs.size > MAX_RUNS) s.runs.delete(s.runs.keys().next().value);
  for (const [target, list] of s.grants) {
    const live = list.filter((g) => g.exp > now);
    if (live.length) s.grants.set(target, live);
    else s.grants.delete(target);
  }
  while (s.origins.size > MAX_ORIGINS) s.origins.delete(s.origins.keys().next().value);
}

/**
 * A run started. `actorTag` is the session's own pinned sender (msteams:<oid>, or anything else
 * for none). Autonomous runs (cron, heartbeat, sub-agent) never bind and never consume a grant.
 */
/**
 * The provenance keys OpenClaw may write for a sessions_send from `callerSessionKey`. openclaw
 * 2026.9.5 (sessions-spawn-tool, `replyRequesterSessionKey`) replaces a direct-chat requester key
 * with the agent's main session key (`agent:<id>:<mainKey>`, dmScope "main"), so a Teams DM
 * caller (`agent:main:msteams:direct:<oid>`) arrives as `agent:main:main`. Thread and channel
 * keys are kept as they are.
 */
function provenanceKeysFor(callerSessionKey) {
  const key = String(callerSessionKey || "");
  const keys = [key];
  const m = /^agent:([a-z][a-z0-9-]{0,40}):(?:[a-z0-9_-]+:)?(?:direct|dm):[^:]+$/i.exec(key);
  if (m) keys.push(`agent:${m[1].toLowerCase()}:${state().mainKey || "main"}`);
  return keys;
}

/** Host-set provenance of a primary sessions_send delivery from the grant's caller run. */
function fromCallerSend(provenance, grant) {
  return Boolean(
    provenance &&
      typeof provenance === "object" &&
      provenance.kind === "inter_session" &&
      provenance.sourceTool === "sessions_send" &&
      provenance.sourceRole !== "subagent" &&
      typeof provenance.runId === "string" &&
      provenance.runId === grant.callerRunId &&
      typeof provenance.sourceSessionKey === "string" &&
      grant.provenanceKeys.includes(provenance.sourceSessionKey)
  );
}

function beginRun({ sessionKey, runId, actorTag, sourceMessage, provenance, autonomous, isSendOpen, now }) {
  const t = typeof now === "number" ? now : Date.now();
  prune(t);
  const run = safeId(runId);
  const persona = personaOf(sessionKey);
  if (!run || !persona || autonomous) return null;
  const s = state();
  const own = oidOf(actorTag);
  if (own) {
    const row = { sessionKey: String(sessionKey), persona, via: "channel", actor: own, msg: safeId(sourceMessage) || run, exp: t + MAX_TTL_MS };
    s.runs.set(run, row);
    return row;
  }
  const list = s.grants.get(persona) || [];
  const matches = [];
  list.forEach((g, i) => {
    if (
      g.exp > t &&
      (!g.sessionKey || g.sessionKey === String(sessionKey)) &&
      fromCallerSend(provenance, g) &&
      typeof isSendOpen === "function" &&
      isSendOpen(g.callerSessionKey, g.toolCallId)
    )
      matches.push(i);
  });
  // Every match names the same caller run, so the same person. Several open sends from that run
  // to this seat: the oldest is used. Should two ever carry different people, use none.
  const provenanceKey = provenance && typeof provenance.sourceSessionKey === "string" ? provenance.sourceSessionKey : "";
  if (new Set(matches.map((i) => list[i].actor)).size > 1) {
    s.stats.ambiguous++;
    s.lastMiss = { sessionKey: String(sessionKey), reason: "ambiguous", provenanceKey };
    return null;
  }
  if (matches.length === 0) {
    if (list.length) {
      s.stats.unmatched++;
      s.lastMiss = {
        sessionKey: String(sessionKey),
        reason: provenance && provenance.runId ? "no-match" : "no-run-id",
        provenanceKey,
      };
    }
    return null;
  }
  const i = matches[0];
  const [grant] = list.splice(i, 1);
  if (list.length) s.grants.set(persona, list);
  else s.grants.delete(persona);
  s.stats.consumed++;
  const row = { sessionKey: String(sessionKey), persona, via: "delegated", actor: grant.actor, msg: grant.msg, exp: grant.exp };
  s.runs.set(run, row);
  return row;
}

function endRun(runId) {
  const run = safeId(runId);
  if (run) state().runs.delete(run);
}

function runFor(sessionKey, runId, now) {
  const run = safeId(runId);
  if (!run) return null;
  const row = state().runs.get(run);
  if (!row || row.sessionKey !== String(sessionKey) || !(row.exp > (typeof now === "number" ? now : Date.now()))) return null;
  return { ...row, turn: run };
}

/** Target persona and session of a sessions_send call, or null when it names none we can bind. */
function sendTarget(params) {
  if (!params || typeof params !== "object") return null;
  const key = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
  if (key) {
    const persona = personaOf(key);
    return persona ? { persona, sessionKey: key } : null;
  }
  const id = typeof params.agentId === "string" ? params.agentId.trim().toLowerCase() : "";
  return PERSONA_RE.test(id) ? { persona: id, sessionKey: null } : null;
}

/**
 * Mint a delegated grant when a person-driven run sends work to another agent. The caller's
 * actor is the one pinned to its run (`runFor`), never the session's latest sender, and only a
 * channel run mints: a delegated run cannot pass the person on again.
 */
function mintGrant({ callerSessionKey, callerRunId, toolCallId, toolName, params, now }) {
  if (String(toolName || "") !== "sessions_send") return null;
  // notify starts no run.
  if (params && params.mode === "notify") return null;
  const callId = typeof toolCallId === "string" ? toolCallId.trim() : "";
  if (!callId || !callerRunId) return null;
  const t = typeof now === "number" ? now : Date.now();
  const caller = runFor(callerSessionKey, callerRunId, t);
  if (!caller || caller.via !== "channel") return null;
  const target = sendTarget(params);
  if (!target || target.persona === caller.persona) return null;
  const message = typeof params.message === "string" ? params.message.trim() : "";
  if (!message || message.length > MAX_MESSAGE_CHARS) return null;
  const s = state();
  prune(t);
  const exp = Math.min(t + s.grantTtlMs, caller.exp + s.grantTtlMs, t + MAX_TTL_MS);
  const list = s.grants.get(target.persona) || [];
  list.push({
    actor: caller.actor,
    msg: caller.msg,
    sessionKey: target.sessionKey,
    callerSessionKey: String(callerSessionKey),
    callerRunId: String(callerRunId),
    toolCallId: callId,
    provenanceKeys: provenanceKeysFor(callerSessionKey),
    exp,
    from: caller.persona,
  });
  while (list.length > MAX_GRANTS_PER_TARGET) list.shift();
  s.grants.set(target.persona, list);
  s.stats.minted++;
  return { target: target.persona, exp };
}

/** Remember which persona spawned a sub-agent session (the parent whose sender it inherited). */
function noteOrigin(childSessionKey, parentSessionKey) {
  const child = String(childSessionKey || "");
  const persona = personaOf(parentSessionKey);
  if (child && persona) state().origins.set(child, persona);
}

/** Origin persona for a sub-agent session: the recorded parent, else the persona in its own key. */
function originFor(sessionKey, isSubagent) {
  if (!isSubagent) return "";
  return state().origins.get(String(sessionKey || "")) || personaOf(sessionKey) || "";
}

/**
 * X-Axle-Turn for a loopback call. A run with a binding gets the full value; any other session
 * that names a persona gets `v1;persona=<id>` so the gateway can still see a specialist session
 * and refuse its actor. `currentOid` is the session sender at call time: if it no longer matches
 * a channel binding (another person spoke mid-run), the binding is left incomplete.
 */
function turnHeader({ sessionKey, runId, currentOid, now }) {
  const persona = personaOf(sessionKey);
  if (!persona) return "";
  const row = runFor(sessionKey, runId, now);
  if (!row) return `v1;persona=${persona}`;
  if (row.via === "channel" && currentOid && currentOid !== row.actor) return `v1;persona=${persona}`;
  return `v1;via=${row.via};persona=${persona};turn=${row.turn};msg=${row.msg};exp=${row.exp}`;
}

module.exports = {
  configure,
  reset,
  beginRun,
  endRun,
  runFor,
  mintGrant,
  noteOrigin,
  originFor,
  turnHeader,
  personaOf,
  safeId,
  sendTarget,
  provenanceKeysFor,
  state,
  MAX_TTL_MS,
};
