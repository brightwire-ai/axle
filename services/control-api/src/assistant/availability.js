import { freshHealth } from '../mention-responders.js';

export async function availability(store, rule, now = Date.now(), claimTimeoutSeconds = 600) {
  const health = await store.healthMap();
  const claims = await store.openClaims(now, claimTimeoutSeconds);
  const held = new Set(claims.map((row) => row.responder));
  const candidates = (rule.responders || []).filter((responder) => {
    if (responder.route.type === 'webhook' && !responder.kinds?.includes('turn')) return false;
    const report = freshHealth(health[responder.name], now);
    if (held.has(responder.name)) return true;
    if (report && ['down', 'quota'].includes(report.status)) return false;
    return responder.route.type === 'webhook' || report?.status === 'up';
  });
  if (!candidates.length) return 'offline';
  return candidates.every((responder) => held.has(responder.name)) ? 'busy' : 'online';
}
