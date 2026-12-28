'use strict';

/**
 * specialist-router — typed delegate_to_specialist tool with live enum from specialists.local.json5.
 *
 * Default off. Loaded only when gateway.specialistRouter.enabled is true.
 * Uses OpenClaw's plugin tool factory (api.registerTool(factory, { name })) so the
 * active specialist enum refreshes live on the next turn whenever the sidecar updates
 * specialists.local.json5, with no gateway restart required for metadata/routing updates
 * (docs/status/sc04-specialist-router-reload.md).
 */

const crypto = require('node:crypto');
const router = require('./router');

const LOG_PREFIX = '[specialist-router]';

let STATE = router.defaultConfig();
const cache = router.createIndexCache();
/** @type {((args: { sessionKey: string, message: string, timeoutSeconds: number, specialist: string }) => Promise<any>) | null} */
let sessionsSendOverride = null;
/** @type {any} */
let runtimeRef = null;

function audit(entry) {
  const line = { audit: 'specialist-router', at: new Date().toISOString() };
  for (const key of ['caller', 'specialist', 'mode', 'status', 'sessionKey', 'ok', 'reason']) {
    if (entry[key] !== undefined && entry[key] !== null && entry[key] !== '') {
      line[key] = entry[key];
    }
  }
  console.log(JSON.stringify(line));
}

function callerAgentId(ctx) {
  if (!ctx || typeof ctx !== 'object') return '';
  if (typeof ctx.agentId === 'string' && ctx.agentId.trim()) return ctx.agentId.trim();
  const sk = typeof ctx.sessionKey === 'string' ? ctx.sessionKey.trim() : '';
  const m = /^agent:([a-z][a-z0-9-]{0,40})(?::|$)/i.exec(sk);
  return m ? m[1].toLowerCase() : '';
}

async function executeDelegate(toolCallId, params, ctx) {
  if (!STATE.enabled) {
    return router.jsonResult({ ok: false, error: 'specialist-router is disabled' });
  }
  const caller = callerAgentId(ctx) || 'main';
  if (!STATE.allowedCallers.includes(caller)) {
    audit({ caller, ok: false, status: 'denied', reason: 'caller-not-allowed' });
    return router.jsonResult({
      ok: false,
      error: `agent "${caller}" is not permitted to call delegate_to_specialist`,
    });
  }

  const seats = cache.loadActiveSeats(STATE.specialistsPath);
  const validated = router.validateInput(params, seats);
  if (validated.error) {
    audit({
      caller,
      specialist: typeof params?.specialist === 'string' ? params.specialist.slice(0, 48) : '',
      ok: false,
      status: 'invalid',
      reason: validated.error,
    });
    return router.jsonResult({ ok: false, error: validated.error });
  }

  const sessionKey = router.resolveTargetSessionKey(
    validated.specialist,
    validated.followUpKey,
    STATE.requestSessions,
  );
  const message = router.formatHandoffPacket(validated);

  const plan = router.resolveDispatchPlan(STATE, ctx);
  if (plan.mode === 'invalid') {
    audit({
      caller,
      specialist: validated.specialist,
      ok: false,
      status: 'invalid',
      reason: plan.error,
    });
    return router.jsonResult({ ok: false, error: plan.error });
  }

  if (plan.mode === 'subagent') {
    const subagent = runtimeRef?.subagent;
    if (!subagent || typeof subagent.run !== 'function') {
      audit({
        caller,
        specialist: validated.specialist,
        mode: 'subagent',
        sessionKey,
        ok: false,
        status: 'unavailable',
        reason: 'subagent runtime unavailable',
      });
      return router.jsonResult({
        ok: false,
        mode: 'subagent',
        status: 'unavailable',
        ...(plan.fallback ? { fallback: true } : {}),
        error: 'subagent runtime unavailable in this gateway context',
      });
    }
    if (plan.fallback && typeof subagent.waitForRun !== 'function') {
      audit({
        caller,
        specialist: validated.specialist,
        mode: 'subagent',
        sessionKey,
        ok: false,
        status: 'unavailable',
        reason: 'subagent waitForRun unavailable',
      });
      return router.jsonResult({
        ok: false,
        mode: 'subagent',
        status: 'unavailable',
        fallback: true,
        error: 'in-process dispatch requires subagent.waitForRun',
      });
    }
    try {
      const idempotencyKey =
        typeof toolCallId === 'string' && toolCallId.trim()
          ? `delegate-${toolCallId.trim()}`
          : `delegate-${crypto.randomUUID()}`;
      const started = await subagent.run({
        sessionKey,
        message,
        deliver: false,
        idempotencyKey,
        ...(typeof ctx?.assertInvocationCurrent === 'function'
          ? { assertCurrent: ctx.assertInvocationCurrent }
          : {}),
      });
      const runId = started?.runId || '';
      const canonicalKey = started?.sessionKey || sessionKey;
      if (plan.fallback && !runId) {
        const reason = 'subagent run returned no runId';
        audit({
          caller,
          specialist: validated.specialist,
          mode: 'subagent',
          sessionKey: canonicalKey,
          ok: false,
          status: 'error',
          reason,
        });
        return router.jsonResult({
          ok: false,
          mode: 'subagent',
          status: 'error',
          specialist: validated.specialist,
          sessionKey: canonicalKey,
          fallback: true,
          error: reason,
        });
      }
      let status = 'accepted';
      let reply = '';
      if (plan.waitTimeoutMs > 0 && runId && typeof subagent.waitForRun === 'function') {
        const waited = await subagent.waitForRun({ runId, timeoutMs: plan.waitTimeoutMs });
        status = waited?.status || (plan.fallback ? 'error' : 'accepted');
        if (status === 'ok' && typeof subagent.getSessionMessages === 'function') {
          const hist = await subagent.getSessionMessages({ sessionKey: canonicalKey, limit: 6 });
          reply = router.extractLastAssistantText(hist?.messages);
        }
        if (status === 'timeout' || status === 'error' || (plan.fallback && status !== 'ok')) {
          const reason =
            status === 'timeout'
              ? `specialist run timed out after ${plan.waitTimeoutMs}ms`
              : waited?.error
                ? String(waited.error).slice(0, 200)
                : `specialist run ended with status "${status}"`;
          audit({
            caller,
            specialist: validated.specialist,
            mode: 'subagent',
            sessionKey: canonicalKey,
            ok: false,
            status,
            reason,
          });
          return router.jsonResult({
            ok: false,
            mode: 'subagent',
            status,
            specialist: validated.specialist,
            sessionKey: canonicalKey,
            ...(runId ? { runId } : {}),
            ...(plan.fallback ? { fallback: true } : {}),
            error: reason,
          });
        }
      }
      audit({
        caller,
        specialist: validated.specialist,
        mode: 'subagent',
        sessionKey: canonicalKey,
        ok: true,
        status,
        ...(plan.fallback ? { reason: 'no-external-route' } : {}),
      });
      return router.jsonResult({
        ok: true,
        mode: 'subagent',
        status,
        specialist: validated.specialist,
        sessionKey: canonicalKey,
        runId,
        ...(plan.fallback ? { fallback: true } : {}),
        ...(reply ? { reply } : {}),
        handoff: {
          objective: validated.objective,
          expected_output: validated.expectedOutput,
          ...(validated.followUpKey ? { follow_up_key: validated.followUpKey } : {}),
        },
      });
    } catch (err) {
      const reason = err?.message ? String(err.message).slice(0, 200) : 'subagent dispatch failed';
      audit({
        caller,
        specialist: validated.specialist,
        mode: 'subagent',
        sessionKey,
        ok: false,
        status: 'error',
        reason,
      });
      return router.jsonResult({
        ok: false,
        mode: 'subagent',
        status: 'error',
        ...(plan.fallback ? { fallback: true } : {}),
        error: reason,
      });
    }
  }

  // Default dispatchMode === 'sessions_send': wraps durable sessions_send(timeoutSeconds: 0),
  // preserving async-session-reply completion relay and litellm-end-user actorPassthrough.
  const sessionsSendArgs = {
    sessionKey,
    message,
    timeoutSeconds: 0,
  };
  if (typeof sessionsSendOverride === 'function') {
    try {
      const sent = await sessionsSendOverride({
        ...sessionsSendArgs,
        specialist: validated.specialist,
        caller,
      });
      const status = sent?.status || 'accepted';
      audit({
        caller,
        specialist: validated.specialist,
        mode: 'sessions_send',
        sessionKey,
        ok: true,
        status,
      });
      return router.jsonResult({
        ok: true,
        mode: 'sessions_send',
        status,
        specialist: validated.specialist,
        sessionKey,
        ...(sent?.runId ? { runId: sent.runId } : {}),
        timeoutSeconds: 0,
        handoff: {
          objective: validated.objective,
          expected_output: validated.expectedOutput,
          ...(validated.followUpKey ? { follow_up_key: validated.followUpKey } : {}),
        },
      });
    } catch (err) {
      const reason = err?.message ? String(err.message).slice(0, 200) : 'sessions_send failed';
      audit({
        caller,
        specialist: validated.specialist,
        mode: 'sessions_send',
        sessionKey,
        ok: false,
        status: 'error',
        reason,
      });
      return router.jsonResult({ ok: false, error: reason });
    }
  }

  audit({
    caller,
    specialist: validated.specialist,
    mode: 'sessions_send',
    sessionKey,
    ok: true,
    status: 'dispatch_required',
  });
  return router.jsonResult({
    ok: true,
    mode: 'sessions_send',
    status: 'dispatch_required',
    nextTool: 'sessions_send',
    specialist: validated.specialist,
    sessionKey,
    sessionsSendArgs,
    instruction:
      'Dispatch this validated handoff now by calling sessions_send with sessionsSendArgs verbatim (timeoutSeconds: 0).',
  });
}

function buildToolForContext(ctx) {
  if (!STATE.enabled) return null;
  const caller = callerAgentId(ctx);
  if (caller && !STATE.allowedCallers.includes(caller)) return null;
  const seats = cache.loadActiveSeats(STATE.specialistsPath);
  if (!seats.length) return null;
  return {
    name: 'delegate_to_specialist',
    description: router.buildDescription(seats),
    parameters: router.buildParametersSchema(seats),
    async execute(toolCallId, params) {
      return executeDelegate(toolCallId, params, ctx);
    },
  };
}

function register(pluginApi) {
  const cfg = pluginApi?.pluginConfig;
  STATE = router.normalizeConfig(cfg);
  runtimeRef = pluginApi?.runtime || null;
  console.log(
    `${LOG_PREFIX} enabled=${STATE.enabled} mode=${STATE.dispatchMode} requestSessions=${STATE.requestSessions}`,
  );
  if (!STATE.enabled) return;
  try {
    if (pluginApi && typeof pluginApi.registerTool === 'function') {
      pluginApi.registerTool((ctx) => buildToolForContext(ctx), {
        name: 'delegate_to_specialist',
        workspaceAccess: false,
      });
    }
  } catch (err) {
    console.warn(`${LOG_PREFIX} registerTool skipped:`, err?.message || err);
  }
}

module.exports = register;
module.exports.register = register;
module.exports.router = router;
module.exports.buildToolForContext = buildToolForContext;
module.exports.executeDelegate = executeDelegate;
module.exports._setSessionsSendForTests = (fn) => {
  sessionsSendOverride = typeof fn === 'function' ? fn : null;
};
module.exports._resetForTests = () => {
  STATE = router.defaultConfig();
  sessionsSendOverride = null;
  runtimeRef = null;
  cache.reset();
};
