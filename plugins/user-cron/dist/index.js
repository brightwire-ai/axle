"use strict";

/**
 * user-cron — governed reminders on the existing gateway scheduler.
 *
 * OpenClaw already stores cron jobs and wakes an agent with a saved prompt.
 * Spoke seats that share one fronted agent cannot be handed the raw `cron`
 * tool: list/update/remove would cover every job on the gateway, including
 * pack-declared work and other people's reminders. This plugin registers
 * `user_cron` and, only while enabled, refuses the raw tool.
 *
 * Default off. The chart loads the plugin only when gateway.userCron.enabled
 * is true. A loaded plugin with enabled:false registers nothing and does not
 * touch the hub's raw cron tool.
 */

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const guard = require("./guard");

const LOG_PREFIX = "[user-cron]";
const CALLER_CAP = 50;
const USER_JOB_NAME_RE = /^user-[A-Za-z0-9._-]{1,80}$/;
const OWNER_TAG_RE = /^(?:msteams|mm|kc):[A-Za-z0-9._:-]{1,160}$/;

let STATE = guard.defaultConfig();
/** @type {Map<string, object>} */
const callers = new Map();
/** @type {(argv: string[]) => Promise<string>} */
let runner = defaultRunner;
/** @type {Map<string, Promise<void>>} */
const userAddTails = new Map();
let gatewayAddTail = Promise.resolve();
let IDENTITY_STATE_DIR = defaultIdentityStateDir();

function defaultIdentityStateDir() {
  const override = process.env.AXLE_IDENTITY_STATE_DIR;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".openclaw", "state", "litellm-end-user");
}

function enqueueChain(getTail, setTail, work) {
  const prev = getTail() || Promise.resolve();
  const run = prev.then(work, work);
  setTail(run.then(() => undefined, () => undefined));
  return run;
}

function enqueueUserAdd(userId, work) {
  return enqueueChain(
    () => userAddTails.get(userId),
    (tail) => {
      userAddTails.set(userId, tail);
      tail.finally(() => {
        if (userAddTails.get(userId) === tail) userAddTails.delete(userId);
      });
    },
    work,
  );
}

function enqueueGatewayAdd(work) {
  return enqueueChain(
    () => gatewayAddTail,
    (tail) => {
      gatewayAddTail = tail;
    },
    work,
  );
}

/** Match the identity plugin's cron job ref: sanitized, then sliced to 48. */
function cronJobRef(name) {
  let ref = String(name || "")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  ref = ref.slice(0, 48);
  return ref || null;
}

function ownerRecordPath(name) {
  const ref = cronJobRef(name);
  if (!ref || !ref.startsWith("user-") || !USER_JOB_NAME_RE.test(ref)) return null;
  return path.join(IDENTITY_STATE_DIR, "user-cron-owners", `${ref}.json`);
}

function persistOwnerRecord(name, caller) {
  const ownerTag = guard.ownerIdentityTag(caller);
  const file = ownerRecordPath(name);
  if (!file || !ownerTag || !OWNER_TAG_RE.test(ownerTag)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ name, ownerTag, channel: caller.channel }),
      "utf8",
    );
  } catch (_) {}
}

function forgetOwnerRecord(name) {
  const file = ownerRecordPath(name);
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch (_) {}
}

function parseAddedJobId(text) {
  try {
    const raw = String(text || "");
    const startObj = raw.indexOf("{");
    if (startObj < 0) return null;
    const parsed = JSON.parse(raw.slice(startObj));
    if (parsed && typeof parsed.id === "string" && parsed.id) return parsed.id;
    if (parsed && parsed.job && typeof parsed.job.id === "string" && parsed.job.id) return parsed.job.id;
  } catch (_) {}
  return null;
}

function findCreatedJob(jobs, plan, addedId) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (addedId) {
    const byId = list.find((job) => job && job.id === addedId);
    if (byId) return byId;
  }
  return list.find((job) => job && job.name === plan.name) || null;
}

async function removeCreatedJob(jobs, plan, addedId) {
  const created = findCreatedJob(jobs, plan, addedId);
  if (created && created.id) {
    try {
      await runner(["cron", "remove", created.id]);
    } catch (_) {}
  }
  forgetOwnerRecord(plan.name);
}

function defaultRunner(argv) {
  return new Promise((resolve, reject) => {
    execFile("openclaw", argv, { timeout: 30_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const wrapped = new Error("scheduler command failed");
        wrapped.detail = String(stderr || "").replace(/\s+/g, " ").trim().slice(0, 300);
        reject(wrapped);
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

function audit(entry) {
  const line = { audit: "user-cron", at: new Date().toISOString() };
  for (const key of ["op", "ok", "userId", "jobId", "scheduleKind", "reason"]) {
    if (entry[key] !== undefined && entry[key] !== null && entry[key] !== "") line[key] = entry[key];
  }
  console.log(JSON.stringify(line));
}

function rememberCaller(toolCallId, caller) {
  if (callers.size >= CALLER_CAP) {
    const oldest = callers.keys().next().value;
    if (oldest !== undefined) callers.delete(oldest);
  }
  callers.set(toolCallId, caller);
}

function createBeforeToolCallHandler() {
  return function beforeToolCall(event, ctx) {
    if (!STATE.enabled) return undefined;
    const ev = event && typeof event === "object" ? event : {};
    const name = guard.normalizeToolName(ev.toolName);
    if (name === "cron" || name === "automations") {
      return {
        block: true,
        blockReason: "The built-in cron tool is closed on this gateway. Use user_cron for your own reminders.",
      };
    }
    if (name !== "user_cron") return undefined;
    const caller = guard.resolveCaller(ctx || {});
    if (caller.error) return { block: true, blockReason: caller.error };
    const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
    if (!toolCallId) return { block: true, blockReason: "refused: the scheduler could not tie this call to the turn" };
    rememberCaller(toolCallId, caller);
    const params = ev.params && typeof ev.params === "object" ? { ...ev.params } : {};
    delete params.axle;
    delete params.userId;
    return { params };
  };
}

async function executeUserCron(toolCallId, params) {
  const id = typeof toolCallId === "string" ? toolCallId : "";
  const caller = callers.get(id);
  callers.delete(id);
  if (!STATE.enabled) return guard.textResult("reminders are not enabled on this gateway");
  if (!caller) return guard.textResult("refused: this reminder was not tied to a signed-in person");
  const cfgErr = guard.configError(STATE);
  if (cfgErr) {
    audit({ op: "config", ok: false, userId: caller.userId, reason: cfgErr });
    return guard.textResult(`refused: ${cfgErr}`);
  }
  const p = params && typeof params === "object" ? params : {};
  const action = guard.normalizeToolName(p.action);
  try {
    if (action === "list") {
      const listed = guard.parseCronList(await runner(["cron", "list", "--all", "--json"]));
      const jobs = guard.listOwn(listed.jobs, caller.userId);
      audit({ op: "list", ok: true, userId: caller.userId });
      return guard.jsonResult({ jobs, truncated: listed.hasMore });
    }
    if (action === "add") {
      return enqueueGatewayAdd(() => enqueueUserAdd(caller.userId, () => addUserJob(caller, p)));
    }
    if (action === "pause" || action === "resume" || action === "remove") {
      const listed = guard.parseCronList(await runner(["cron", "list", "--all", "--json"]));
      const plan = guard.planOwnedMutation(action, p.jobId, listed.jobs, caller.userId);
      if (plan.error) {
        audit({ op: action, ok: false, userId: caller.userId, jobId: p.jobId, reason: plan.error });
        return guard.textResult(`refused: ${plan.error}`);
      }
      await runner(plan.argv);
      if (action === "remove" && plan.job && plan.job.name) forgetOwnerRecord(plan.job.name);
      audit({ op: action, ok: true, userId: caller.userId, jobId: p.jobId });
      return guard.jsonResult({ ok: true, action, jobId: p.jobId });
    }
    audit({ op: action || "unknown", ok: false, userId: caller.userId, reason: "bad action" });
    return guard.textResult("refused: action must be add, list, pause, resume, or remove");
  } catch (err) {
    const reason = err && err.detail ? err.detail : "scheduler command failed";
    audit({ op: action || "unknown", ok: false, userId: caller.userId, reason: "scheduler command failed" });
    return guard.textResult(`refused: ${reason}`);
  }
}

async function addUserJob(caller, params) {
  const listed = guard.parseCronList(await runner(["cron", "list", "--all", "--json"]));
  if (listed.hasMore) {
    audit({ op: "add", ok: false, userId: caller.userId, reason: "list paginated" });
    return guard.textResult("refused: the scheduler list is paginated, so the per-person cap cannot be checked");
  }
  const owned = listed.jobs.filter((job) => guard.isUserJob(job, caller.userId));
  if (owned.length >= STATE.maxJobsPerUser) {
    audit({ op: "add", ok: false, userId: caller.userId, reason: "cap" });
    return guard.textResult(guard.perUserCapMessage(STATE.maxJobsPerUser));
  }
  const gatewayOwned = listed.jobs.filter((job) => guard.isAnyUserJob(job));
  if (gatewayOwned.length >= STATE.maxJobsGateway) {
    audit({ op: "add", ok: false, userId: caller.userId, reason: "gateway cap" });
    return guard.textResult(guard.gatewayCapMessage(STATE.maxJobsGateway));
  }
  const plan = guard.planAdd({ ...params, caller }, STATE, Date.now());
  if (plan.error) {
    audit({ op: "add", ok: false, userId: caller.userId, scheduleKind: params.kind, reason: plan.error });
    return guard.textResult(`refused: ${plan.error}`);
  }
  const addedId = parseAddedJobId(await runner(plan.argv));
  persistOwnerRecord(plan.name, caller);
  const after = guard.parseCronList(await runner(["cron", "list", "--all", "--json"]));
  if (after.hasMore) {
    await removeCreatedJob(after.jobs, plan, addedId);
    audit({ op: "add", ok: false, userId: caller.userId, reason: "list paginated" });
    return guard.textResult("refused: the scheduler list is paginated, so the per-person cap cannot be checked");
  }
  const ownedAfter = after.jobs.filter((job) => guard.isUserJob(job, caller.userId));
  if (ownedAfter.length > STATE.maxJobsPerUser) {
    await removeCreatedJob(after.jobs, plan, addedId);
    audit({ op: "add", ok: false, userId: caller.userId, reason: "cap" });
    return guard.textResult(guard.perUserCapMessage(STATE.maxJobsPerUser));
  }
  const gatewayAfter = after.jobs.filter((job) => guard.isAnyUserJob(job));
  if (gatewayAfter.length > STATE.maxJobsGateway) {
    await removeCreatedJob(after.jobs, plan, addedId);
    audit({ op: "add", ok: false, userId: caller.userId, reason: "gateway cap" });
    return guard.textResult(guard.gatewayCapMessage(STATE.maxJobsGateway));
  }
  audit({ op: "add", ok: true, userId: caller.userId, scheduleKind: plan.scheduleKind });
  return guard.jsonResult({ ok: true, name: plan.name, scheduleKind: plan.scheduleKind });
}

const TOOL = {
  name: "user_cron",
  description: [
    "Reminders and recurring jobs for the person in this chat. The gateway scheduler wakes you with the stored prompt and delivers your reply to this chat.",
    "action=add kind=at at=<ISO-8601 or 20m> tz? prompt purpose? label? — fire once.",
    "action=add kind=cron expr=<5-field> tz=<IANA> prompt purpose? label? — recurring, in that timezone.",
    "action=list — this person's jobs only.",
    "action=pause|resume|remove jobId — this person's jobs only.",
    "Do not use for pack-declared or platform jobs. Do not put secrets or client matter identifiers in the prompt, name, or purpose.",
  ].join(" "),
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["add", "list", "pause", "resume", "remove"] },
      kind: { type: "string", enum: ["at", "cron"] },
      at: { type: "string" },
      expr: { type: "string" },
      tz: { type: "string" },
      prompt: { type: "string" },
      purpose: { type: "string" },
      label: { type: "string" },
      jobId: { type: "string" },
    },
  },
  async execute(toolCallId, params) {
    return executeUserCron(toolCallId, params);
  },
};

function register(pluginApi) {
  const cfg = pluginApi && pluginApi.pluginConfig;
  STATE = guard.normalizeConfig(cfg);
  if (cfg && typeof cfg.identityStateDir === "string" && cfg.identityStateDir.trim()) {
    IDENTITY_STATE_DIR = cfg.identityStateDir.trim();
  } else {
    IDENTITY_STATE_DIR = defaultIdentityStateDir();
  }
  console.log(`${LOG_PREFIX} enabled=${STATE.enabled} maxJobsPerUser=${STATE.maxJobsPerUser} maxJobsGateway=${STATE.maxJobsGateway} minIntervalSeconds=${STATE.minIntervalSeconds}`);
  if (!STATE.enabled) return;
  try {
    if (pluginApi && typeof pluginApi.registerTool === "function") pluginApi.registerTool(TOOL);
  } catch (err) {
    console.warn(`${LOG_PREFIX} registerTool skipped:`, err && err.message ? err.message : err);
  }
  try {
    if (pluginApi && typeof pluginApi.on === "function") {
      pluginApi.on("before_tool_call", createBeforeToolCallHandler(), { priority: 90 });
      console.log(`${LOG_PREFIX} before_tool_call hook attached (priority 90)`);
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX} before_tool_call attach failed:`, err && err.message ? err.message : err);
  }
}

module.exports = register;
module.exports.register = register;
module.exports.guard = guard;
module.exports.createBeforeToolCallHandler = createBeforeToolCallHandler;
module.exports.executeUserCron = executeUserCron;
module.exports.audit = audit;
module.exports._setStateForTests = (cfg) => {
  STATE = guard.normalizeConfig({ ...guard.defaultConfig(), ...cfg, enabled: cfg && cfg.enabled === true });
  if (cfg && typeof cfg.identityStateDir === "string" && cfg.identityStateDir) {
    IDENTITY_STATE_DIR = cfg.identityStateDir;
  } else {
    IDENTITY_STATE_DIR = defaultIdentityStateDir();
  }
};
module.exports._identityStateDirForTests = () => IDENTITY_STATE_DIR;
module.exports._setRunnerForTests = (fn) => {
  runner = typeof fn === "function" ? fn : defaultRunner;
};
module.exports._callersForTests = callers;
module.exports.TOOL = TOOL;
