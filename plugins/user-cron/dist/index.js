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
const guard = require("./guard");

const LOG_PREFIX = "[user-cron]";
const CALLER_CAP = 50;

let STATE = guard.defaultConfig();
/** @type {Map<string, object>} */
const callers = new Map();
/** @type {(argv: string[]) => Promise<string>} */
let runner = defaultRunner;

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
      const listed = guard.parseCronList(await runner(["cron", "list", "--all", "--json"]));
      if (listed.hasMore) {
        audit({ op: "add", ok: false, userId: caller.userId, reason: "list paginated" });
        return guard.textResult("refused: the scheduler list is paginated, so the per-person cap cannot be checked");
      }
      const owned = listed.jobs.filter((job) => guard.isUserJob(job, caller.userId));
      if (owned.length >= STATE.maxJobsPerUser) {
        audit({ op: "add", ok: false, userId: caller.userId, reason: "cap" });
        return guard.textResult(`refused: you already have ${STATE.maxJobsPerUser} reminders; pause or delete one first`);
      }
      const plan = guard.planAdd({ ...p, caller }, STATE, Date.now());
      if (plan.error) {
        audit({ op: "add", ok: false, userId: caller.userId, scheduleKind: p.kind, reason: plan.error });
        return guard.textResult(`refused: ${plan.error}`);
      }
      await runner(plan.argv);
      audit({ op: "add", ok: true, userId: caller.userId, scheduleKind: plan.scheduleKind });
      return guard.jsonResult({ ok: true, name: plan.name, scheduleKind: plan.scheduleKind });
    }
    if (action === "pause" || action === "resume" || action === "remove") {
      const listed = guard.parseCronList(await runner(["cron", "list", "--all", "--json"]));
      const plan = guard.planOwnedMutation(action, p.jobId, listed.jobs, caller.userId);
      if (plan.error) {
        audit({ op: action, ok: false, userId: caller.userId, jobId: p.jobId, reason: plan.error });
        return guard.textResult(`refused: ${plan.error}`);
      }
      await runner(plan.argv);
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
  console.log(`${LOG_PREFIX} enabled=${STATE.enabled} maxJobsPerUser=${STATE.maxJobsPerUser} minIntervalSeconds=${STATE.minIntervalSeconds}`);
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
};
module.exports._setRunnerForTests = (fn) => {
  runner = typeof fn === "function" ? fn : defaultRunner;
};
module.exports._callersForTests = callers;
module.exports.TOOL = TOOL;
