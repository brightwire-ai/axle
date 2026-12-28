// Reap stdio MCP children when a gateway session or turn ends.
//
// OpenClaw keeps a session MCP runtime until something calls retire. The
// gateway reply path leaves cleanupBundleMcpOnRunEnd unset, idle TTL defaults
// to 0 ("keep for the process lifetime"), and session delete / maintenance
// eviction do not retire the runtime. mempalace-mcp and its service-child
// relay / group-anchor pair then stay up after the session is gone.
//
// Children are recorded against the session that spawned them. Reap sends
// SIGKILL to the named stdio owners and asks the runtime to dispose.

import { AsyncLocalStorage } from 'node:async_hooks';

const SESSION = new AsyncLocalStorage();

const REAP_NAMES = new Set([
  'mempalace-mcp',
  'service-child-relay',
  'service-child-group-anchor',
  'group-anchor',
]);

function baseName(value) {
  const text = String(value ?? '');
  const cut = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
  const name = cut >= 0 ? text.slice(cut + 1) : text;
  return name.endsWith('.js') ? name.slice(0, -3) : name;
}

/** True for the stdio owners that were left behind after sessions ended. */
export function stdioChildShouldReap(command, args) {
  const names = [command, ...(Array.isArray(args) ? args : [])].map(baseName);
  return names.some((name) => REAP_NAMES.has(name) || name.startsWith('mempalace-mcp'));
}

export function createStdioMcpReaper() {
  const sessionByTransport = new WeakMap();
  const childrenBySession = new Map();

  function runWithSession(sessionId, fn) {
    return SESSION.run(sessionId, fn);
  }

  function noteTransport(transport) {
    const sessionId = SESSION.getStore();
    if (typeof sessionId === 'string' && sessionId && transport)
      sessionByTransport.set(transport, sessionId);
  }

  function track(transport, command, args, kill) {
    const sessionId = (transport && sessionByTransport.get(transport)) || '';
    if (!sessionId || typeof kill !== 'function') return () => {};
    if (!stdioChildShouldReap(command, args)) return () => {};
    const row = { command, args, kill, alive: true };
    const list = childrenBySession.get(sessionId) ?? [];
    list.push(row);
    childrenBySession.set(sessionId, list);
    return () => {
      row.alive = false;
    };
  }

  function killTracked(sessionId) {
    const list = childrenBySession.get(sessionId) ?? [];
    let killed = 0;
    for (const row of list) {
      if (!row.alive) continue;
      row.alive = false;
      try {
        row.kill('SIGKILL');
        killed += 1;
      } catch {
        // The process is already gone. Session close still succeeds.
      }
    }
    childrenBySession.delete(sessionId);
    return killed;
  }

  async function reapSession(sessionId, retire) {
    const killed = killTracked(sessionId);
    if (typeof retire === 'function' && sessionId) {
      try {
        await retire({
          sessionId,
          reason: 'axle-session-end',
          preserveActiveLeases: false,
        });
      } catch {
        // SIGKILL already ran. A dispose error must not fail session close.
      }
    }
    return killed;
  }

  async function reapSessionKeys(keys, retireForKey) {
    const list = keys && typeof keys[Symbol.iterator] === 'function' ? [...keys] : [];
    await Promise.allSettled(
      list.map(async (sessionKey) => {
        if (!sessionKey || typeof retireForKey !== 'function') return;
        try {
          await retireForKey({ sessionKey, reason: 'axle-session-evict' });
        } catch {
          // Eviction already removed the row. Keep going for the other keys.
        }
      }),
    );
  }

  return {
    runWithSession,
    noteTransport,
    track,
    killTracked,
    reapSession,
    reapSessionKeys,
    trackedCount(sessionId) {
      return (childrenBySession.get(sessionId) ?? []).filter((row) => row.alive).length;
    },
  };
}

let reaper = createStdioMcpReaper();

export function resetStdioMcpReaperForTests() {
  reaper = createStdioMcpReaper();
}

export function runWithStdioSession(sessionId, fn) {
  return reaper.runWithSession(sessionId, fn);
}

export function noteStdioTransport(transport) {
  reaper.noteTransport(transport);
}

export function trackSpawnedStdioChild(transport, command, args, kill) {
  return reaper.track(transport, command, args, kill);
}

export function untrackSpawnedStdioChild(untrack) {
  if (typeof untrack === 'function') untrack();
}

export function reapSessionMcp(sessionId, retire) {
  return reaper.reapSession(sessionId, retire);
}

export function reapRemovedSessionKeys(keys, retireForKey) {
  return reaper.reapSessionKeys(keys, retireForKey);
}

export function stdioMcpReaperForTests() {
  return reaper;
}
