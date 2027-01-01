"use strict";

/**
 * Pure guard for user reminders. The gateway scheduler (`openclaw cron`) is the
 * mechanism; this module only decides which argv is safe to run and which jobs
 * a person may see. Pack-declared jobs (declarationKey) are never listed or
 * changed here.
 */

const SECRET_RE = /(?:api[_-]?key|secret|password|token)\s*[:=]\s*\S{8,}|sk-[A-Za-z0-9]{20,}|xox[abp]-|ghp_[A-Za-z0-9]{20,}/i;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const TZ_RE = /^(UTC|[A-Za-z_]+\/[A-Za-z0-9_+-]+)$/;
const CHANNEL_RE = /^[a-z][a-z0-9_-]{0,32}$/;
const ACCOUNT_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const RELATIVE_AT_RE = /^([1-9][0-9]{0,4})(m|h|d)$/;
const FORBIDDEN_TOOLS = new Set(["cron", "user_cron", "exec", "process", "gateway", "openclaw", "*"]);
const SESSION_ROUTE_RE = /:(msteams|mattermost):(channel|direct|dm|user):(.+)$/i;

const DEFAULTS = Object.freeze({
  enabled: false,
  maxJobsPerUser: 20,
  maxJobsGateway: 2000,
  minIntervalSeconds: 900,
  timeoutSeconds: 300,
  model: "litellm/default",
  agentId: "main",
  toolsAllow: Object.freeze(["read", "memory_search", "memory_get"]),
});

function defaultConfig() {
  return {
    enabled: DEFAULTS.enabled,
    maxJobsPerUser: DEFAULTS.maxJobsPerUser,
    maxJobsGateway: DEFAULTS.maxJobsGateway,
    minIntervalSeconds: DEFAULTS.minIntervalSeconds,
    timeoutSeconds: DEFAULTS.timeoutSeconds,
    model: DEFAULTS.model,
    agentId: DEFAULTS.agentId,
    toolsAllow: [...DEFAULTS.toolsAllow],
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const cfg = defaultConfig();
  cfg.enabled = src.enabled === true;
  cfg.maxJobsPerUser = clampInt(src.maxJobsPerUser, 1, 200, DEFAULTS.maxJobsPerUser);
  cfg.maxJobsGateway = clampInt(src.maxJobsGateway, 1, 100000, DEFAULTS.maxJobsGateway);
  cfg.minIntervalSeconds = clampInt(src.minIntervalSeconds, 60, 86400, DEFAULTS.minIntervalSeconds);
  cfg.timeoutSeconds = clampInt(src.timeoutSeconds, 60, 900, DEFAULTS.timeoutSeconds);
  if (typeof src.model === "string" && /^[A-Za-z0-9._/:-]{1,100}$/.test(src.model)) cfg.model = src.model;
  if (typeof src.agentId === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(src.agentId)) cfg.agentId = src.agentId;
  if (Array.isArray(src.toolsAllow)) cfg.toolsAllow = src.toolsAllow.map((t) => String(t));
  return cfg;
}

function configError(cfg) {
  if (!cfg.toolsAllow.length) return "toolsAllow is empty";
  if (cfg.toolsAllow.length > 30) return "toolsAllow is too long";
  for (const name of cfg.toolsAllow) {
    if (FORBIDDEN_TOOLS.has(name) || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
      return `toolsAllow refuses ${name}`;
    }
  }
  return null;
}

function normalizeToolName(name) {
  return String(name || "").trim().toLowerCase();
}

function normalizeUserId(value) {
  if (value == null) return null;
  let s = String(value).trim();
  if (!s || /[\s\]]/.test(s)) return null;
  const prefixes = ["msteams:user:", "mattermost:user:", "msteams:", "mattermost:", "mmuser:", "user:"];
  const lower = s.toLowerCase();
  for (const p of prefixes) {
    if (lower.startsWith(p)) {
      s = s.slice(p.length);
      break;
    }
  }
  s = s.trim();
  if (!USER_ID_RE.test(s)) return null;
  return s;
}

function ownerTag(userId) {
  return `[[user:${userId}]]`;
}

/** Channel identity tag used by the identity plugin (`msteams:<id>` / `mm:<id>`). */
function ownerIdentityTag(caller) {
  if (!caller || !caller.userId) return null;
  if (caller.channel === "msteams") return `msteams:${caller.userId}`;
  if (caller.channel === "mattermost") return `mm:${caller.userId}`;
  return null;
}

function expandField(field, min, max) {
  if (typeof field !== "string" || field.length === 0 || field.length > 80) {
    throw new Error("bad cron field");
  }
  const values = new Set();
  for (const part of field.split(",")) {
    if (!part) throw new Error("empty cron field");
    const slash = part.indexOf("/");
    const base = slash >= 0 ? part.slice(0, slash) : part;
    const step = slash >= 0 ? Number(part.slice(slash + 1)) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error("bad cron step");
    let start;
    let end;
    if (base === "*") {
      start = min;
      end = max;
    } else if (/^\d+$/.test(base)) {
      start = Number(base);
      end = slash >= 0 ? max : start;
    } else if (/^\d+-\d+$/.test(base)) {
      const pair = base.split("-").map(Number);
      start = pair[0];
      end = pair[1];
    } else {
      throw new Error("unsupported cron field");
    }
    if (start < min || end > max || start > end) throw new Error("cron field out of range");
    if (slash < 0 && base !== "*" && !base.includes("-")) {
      values.add(start);
      continue;
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  if (values.size === 0) throw new Error("cron field matches nothing");
  return [...values].sort((a, b) => a - b);
}

/** Smallest gap the minute/hour pattern can produce. Day and month filters only make it rarer. */
function cronMinIntervalSeconds(expr) {
  const parts = String(expr || "").trim().split(/\s+/);
  if (parts.length !== 5) return { ok: false, error: "a recurring reminder uses a 5-field cron expression" };
  let minutes;
  let hours;
  try {
    minutes = expandField(parts[0], 0, 59);
    hours = expandField(parts[1], 0, 23);
    expandField(parts[2], 1, 31);
    expandField(parts[3], 1, 12);
    expandField(parts[4], 0, 7);
  } catch (err) {
    return { ok: false, error: err.message || "bad cron expression" };
  }
  const times = [];
  for (const h of hours) for (const m of minutes) times.push(h * 60 + m);
  times.sort((a, b) => a - b);
  let gapMin = 24 * 60;
  for (let i = 1; i < times.length; i++) gapMin = Math.min(gapMin, times[i] - times[i - 1]);
  gapMin = Math.min(gapMin, 24 * 60 - times[times.length - 1] + times[0]);
  return { ok: true, seconds: gapMin * 60 };
}

function deliveryFromSessionKey(sessionKey) {
  const m = SESSION_ROUTE_RE.exec(String(sessionKey || ""));
  if (!m) return null;
  const channel = m[1].toLowerCase();
  const kind = m[2].toLowerCase();
  const rest = m[3].trim();
  if (!rest || /[\s'"]/.test(rest)) return null;
  const toKind = kind === "direct" ? "user" : kind;
  return { channel, to: `${toKind}:${rest}` };
}

function resolveCaller(ctx) {
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const requester = c.requester && typeof c.requester === "object" ? c.requester : {};
  const sessionKey = String(c.sessionKey || "");
  if (/:(subagent|cron):/i.test(sessionKey)) {
    return { error: "reminders are set from the person's own chat, not from a background or delegated turn" };
  }
  const userId = normalizeUserId(requester.senderId || c.senderId);
  if (!userId) return { error: "no signed-in person on this turn, so a reminder cannot be tied to them" };
  let delivery = deliveryFromSessionKey(sessionKey);
  if (!delivery) {
    const channel = String(requester.channel || c.channelId || "").trim().toLowerCase();
    if (CHANNEL_RE.test(channel)) delivery = { channel, to: `user:${userId}` };
  }
  if (!delivery || !CHANNEL_RE.test(delivery.channel)) {
    return { error: "this chat has no delivery route, so the reminder would have nowhere to arrive" };
  }
  const accountRaw = requester.accountId || c.accountId;
  const accountId = typeof accountRaw === "string" && ACCOUNT_RE.test(accountRaw) ? accountRaw : null;
  return { userId, channel: delivery.channel, to: delivery.to, accountId, sessionKey };
}

function isUserJob(job, userId) {
  if (!job || typeof job !== "object") return false;
  if (job.declarationKey) return false;
  return String(job.description || "").includes(ownerTag(userId));
}

function isAnyUserJob(job) {
  if (!job || typeof job !== "object") return false;
  if (job.declarationKey) return false;
  return /\[\[user:[^\]]+\]\]/.test(String(job.description || ""));
}

function perUserCapMessage(maxJobsPerUser) {
  return `refused: you already have ${maxJobsPerUser} reminders; pause or delete one first`;
}

function gatewayCapMessage(maxJobsGateway) {
  return `refused: this gateway already holds ${maxJobsGateway} reminders; pause or delete one first`;
}

function parseCronList(text) {
  const raw = String(text || "");
  const startObj = raw.indexOf("{");
  const startArr = raw.indexOf("[");
  let start = -1;
  if (startObj >= 0 && (startArr < 0 || startObj < startArr)) start = startObj;
  else start = startArr;
  if (start < 0) throw new Error("scheduler list was not JSON");
  const parsed = JSON.parse(raw.slice(start));
  const jobs = Array.isArray(parsed) ? parsed : parsed.jobs || [];
  return { jobs, hasMore: Boolean(parsed && parsed.hasMore) };
}

function purposeOf(job) {
  const m = /\[\[purpose:([^\]]{0,80})\]\]/.exec(String(job.description || ""));
  return m ? m[1] : "";
}

function publicJob(job) {
  const schedule = job.schedule && typeof job.schedule === "object" ? job.schedule : {};
  const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
  const message = typeof payload.message === "string" ? payload.message : "";
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled !== false,
    schedule: {
      kind: schedule.kind || null,
      expr: schedule.expr || null,
      tz: schedule.tz || null,
      at: schedule.at || null,
    },
    purpose: purposeOf(job),
    prompt: message.slice(0, 500),
  };
}

function checkText(label, value, min, max) {
  const s = String(value || "").trim();
  if (s.length < min || s.length > max) return `${label} must be ${min}..${max} characters`;
  if (/[\r\n\0]/.test(s)) return `${label} must be a single line`;
  if (SECRET_RE.test(s)) return `${label} looks like it carries a credential`;
  return null;
}

function slugPart(label) {
  const slug = String(label || "reminder").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  return slug || "reminder";
}

function jobName(userId, label, now) {
  const hash = require("crypto").createHash("sha256").update(userId).digest("hex").slice(0, 8);
  const stamp = Number(now || Date.now()).toString(36);
  return `user-${hash}-${slugPart(label)}-${stamp}`;
}

function validateAt(at, tz, now) {
  const raw = String(at || "").trim();
  if (RELATIVE_AT_RE.test(raw)) {
    if (tz && !TZ_RE.test(tz)) return { error: "tz must be an IANA timezone like America/Chicago" };
    return { at: raw, tz: tz || null };
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([zZ]|[+-]\d{2}:\d{2})?$/.test(raw)) {
    return { error: "a one-shot reminder needs an ISO time or a relative delay like 20m" };
  }
  const hasOffset = /[zZ]$|[+-]\d{2}:\d{2}$/.test(raw);
  if (!hasOffset && !tz) return { error: "a one-shot time without an offset needs tz" };
  if (tz && !TZ_RE.test(tz)) return { error: "tz must be an IANA timezone like America/Chicago" };
  const parsed = Date.parse(hasOffset ? raw : `${raw}Z`);
  if (!Number.isFinite(parsed)) return { error: "a one-shot time is not a real timestamp" };
  if (hasOffset && parsed < Number(now || Date.now()) + 15 * 1000) {
    return { error: "that time is in the past" };
  }
  return { at: raw, tz: hasOffset ? null : tz };
}

/**
 * @returns {{error?: string, argv?: string[], name?: string, description?: string, scheduleKind?: string}}
 */
function planAdd(input, cfg, now) {
  const badCfg = configError(cfg);
  if (badCfg) return { error: badCfg };
  const caller = input && input.caller;
  if (!caller || !caller.userId) return { error: "no signed-in person on this turn" };
  const promptErr = checkText("prompt", input.prompt, 1, 2000);
  if (promptErr) return { error: promptErr };
  const purpose = String(input.purpose || input.label || "reminder").trim().slice(0, 80);
  if (/[\r\n\[\]]/.test(purpose) || SECRET_RE.test(purpose)) return { error: "purpose must be a short single line without brackets or credentials" };
  const kind = String(input.kind || "").trim().toLowerCase();
  const name = jobName(caller.userId, input.label || purpose, now);
  const description = `${ownerTag(caller.userId)} [[channel:${caller.channel}]] [[purpose:${purpose}]]`;
  const argv = [
    "cron", "add",
    "--name", name,
    "--agent", cfg.agentId,
    "--session", "isolated",
    "--light-context",
    "--timeout-seconds", String(cfg.timeoutSeconds),
    "--model", cfg.model,
    "--tools", cfg.toolsAllow.join(","),
    "--description", description,
    "--message", reminderMessage(input.prompt),
    "--announce", "--channel", caller.channel, "--to", caller.to, "--best-effort-deliver",
  ];
  if (caller.accountId) argv.push("--account", caller.accountId);
  if (kind === "at") {
    const when = validateAt(input.at, input.tz, now);
    if (when.error) return { error: when.error };
    argv.push("--at", when.at, "--delete-after-run");
    if (when.tz) argv.push("--tz", when.tz);
    return { argv, name, description, scheduleKind: "at" };
  }
  if (kind === "cron") {
    const tz = String(input.tz || "").trim();
    if (!TZ_RE.test(tz)) return { error: "a recurring reminder needs tz, an IANA timezone like America/Chicago" };
    const gap = cronMinIntervalSeconds(input.expr);
    if (!gap.ok) return { error: gap.error };
    if (gap.seconds < cfg.minIntervalSeconds) {
      return { error: `that schedule fires more often than every ${cfg.minIntervalSeconds} seconds` };
    }
    argv.push("--cron", String(input.expr).trim(), "--tz", tz);
    return { argv, name, description, scheduleKind: "cron" };
  }
  return { error: "kind must be at (one-shot) or cron (recurring)" };
}

function reminderMessage(prompt) {
  return [
    "Scheduled reminder for the person who asked. Reply with the reminder in this chat.",
    "Do not send mail, post to another conversation, or create another reminder.",
    "",
    String(prompt).trim(),
  ].join("\n");
}

function planOwnedMutation(action, jobId, jobs, userId) {
  if (!["pause", "resume", "remove"].includes(action)) return { error: "unsupported action" };
  if (!JOB_ID_RE.test(String(jobId || ""))) return { error: "jobId is not a scheduler id" };
  const job = (jobs || []).find((j) => j && j.id === jobId);
  if (!job || !isUserJob(job, userId)) return { error: "that reminder is not one of yours" };
  if (action === "pause") return { argv: ["cron", "disable", jobId], job };
  if (action === "resume") return { argv: ["cron", "enable", jobId], job };
  return { argv: ["cron", "remove", jobId], job };
}

function listOwn(jobs, userId) {
  return (jobs || []).filter((j) => isUserJob(j, userId)).map(publicJob);
}

function textResult(text) {
  return { content: [{ type: "text", text: String(text) }] };
}

function jsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

module.exports = {
  DEFAULTS,
  FORBIDDEN_TOOLS,
  defaultConfig,
  normalizeConfig,
  configError,
  normalizeToolName,
  normalizeUserId,
  ownerTag,
  ownerIdentityTag,
  expandField,
  cronMinIntervalSeconds,
  deliveryFromSessionKey,
  resolveCaller,
  isUserJob,
  isAnyUserJob,
  perUserCapMessage,
  gatewayCapMessage,
  parseCronList,
  publicJob,
  planAdd,
  planOwnedMutation,
  listOwn,
  reminderMessage,
  textResult,
  jsonResult,
};
