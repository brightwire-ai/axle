// Non-LLM liveness of one gateway agent. OpenClaw answers /healthz while a sealed
// state-database read admission fails every state read with
// STATE_DATABASE_READ_ADMISSION_INVALIDATED and the agent method returns
// UNAVAILABLE (openclaw/openclaw#162085). sessions.list is that read: the agent
// turn loads the session catalog before any model call. A successful list is
// proof the gateway and the state database admitted a read. It does not start
// a turn and spends nothing at the model.

const AGENT_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const ADMISSION_CODE = 'STATE_DATABASE_READ_ADMISSION_INVALIDATED';

export function classifyProbeError(err) {
  const message = String(err?.message || 'gateway probe failed').slice(0, 300);
  const code = String(err?.code || '');
  const blob = `${code} ${message}`;
  if (blob.includes(ADMISSION_CODE)) return { ok: false, code: ADMISSION_CODE, error: message };
  if (code === 'UNAVAILABLE' || /\bUNAVAILABLE\b/.test(blob))
    return { ok: false, code: 'UNAVAILABLE', error: message };
  if (/timeout/i.test(message)) return { ok: false, code: 'timeout', error: message };
  return { ok: false, code: code || 'rpc-error', error: message };
}

/**
 * One state-database read for `agentId`. Resolves `{ ok, agent, code, sessions? }`.
 * `sessions` is a count. Session keys and transcripts are not returned.
 * `rpc` is a GatewayRpc (session + enabled). Never throws.
 */
export async function probeAgent(rpc, agentId) {
  const agent = String(agentId || 'main');
  if (!rpc?.enabled || typeof rpc.session !== 'function') {
    return { ok: false, agent, code: 'rpc-disabled', error: 'gateway rpc disabled' };
  }
  try {
    const list = await rpc.session(
      (call) => call('sessions.list', { agentId: agent, limit: 1 }, { timeoutMs: 8_000 }),
      { scopes: ['operator.read'], lifetimeMs: 12_000 },
    );
    const sessions = Array.isArray(list?.sessions) ? list.sessions.length : 0;
    return { ok: true, agent, code: 'ok', sessions };
  } catch (err) {
    return { ...classifyProbeError(err), agent };
  }
}

/** HTTP mapping for GET /agent-liveness. 200 only when the state read succeeded. */
export async function agentLivenessResult(rpc, agent) {
  const name = String(agent || '').trim();
  if (!AGENT_RE.test(name))
    return { status: 400, body: { ok: false, code: 'bad-agent', error: 'invalid agent' } };
  const body = await probeAgent(rpc, name);
  return { status: body.ok ? 200 : 503, body };
}
