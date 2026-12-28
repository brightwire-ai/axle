// Subscription egress probe. Before a hub admin asks a subscription owner to authorize,
// Hub Pulse shows whether this spoke can reach the provider at all. The gateway's outbound calls go
// through the tenant egress proxy (charts/axle-spoke templates/egress-proxy.yaml), so the sidecar
// asks that proxy for a CONNECT tunnel to each provider host and reports what the proxy answered:
//   200           the proxy admits the host and reached it        -> ok
//   403           the allowlist refuses the host                  -> denied
//   anything else the proxy admits it but could not reach it      -> unreachable
//   no answer                                                     -> timeout | error
// Nothing is sent through the tunnel: it is closed as soon as the proxy answers. No provider is
// called, and no credential is involved.

import http from 'node:http';
import { GATEWAY_PROBE_HOSTS } from './modelproviders.js';

/** Hosts a subscription sign-in and its model calls need, per family. All real, resolvable names. */
export const PROBE_HOSTS = GATEWAY_PROBE_HOSTS;
export const PROBE_REASONS = Object.freeze(['denied', 'unreachable', 'timeout', 'error']);

/** `{host, port}` of an http forward proxy URL, else null (https proxies and bad URLs are not probed). */
export function parseProxyUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || !u.hostname) return null;
  const port = u.port ? Number(u.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: u.hostname, port };
}

/** One CONNECT to `host:443` through the proxy. Resolves `{host, ok}` or `{host, ok:false, reason}`. */
export function probeConnect(proxy, host, { timeoutMs = 5000, request = http.request } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let req;
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        req?.destroy();
      } catch {
        // already closed
      }
      resolve({ host, ...out });
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
    try {
      req = request({
        host: proxy.host,
        port: proxy.port,
        method: 'CONNECT',
        path: `${host}:443`,
        headers: { host: `${host}:443` },
      });
    } catch {
      finish({ ok: false, reason: 'error' });
      return;
    }
    req.on('connect', (res, socket) => {
      try {
        socket?.destroy();
      } catch {
        // already closed
      }
      if (res.statusCode === 200) finish({ ok: true });
      else finish({ ok: false, reason: res.statusCode === 403 ? 'denied' : 'unreachable' });
    });
    // A proxy that answers a CONNECT with an ordinary response (some do for a refusal).
    req.on('response', (res) => {
      res.resume?.();
      finish({ ok: false, reason: res.statusCode === 403 ? 'denied' : 'unreachable' });
    });
    req.on('error', () => finish({ ok: false, reason: 'error' }));
    req.end();
  });
}

/**
 * Probe every host of each family. Returns `{[family]: {checkedAt, hosts}}`, or null when there is
 * no http proxy to ask (the report then carries no egress fact, and Hub Pulse says so).
 */
export async function probeFamilies(proxyUrl, families, opts = {}) {
  const proxy = parseProxyUrl(proxyUrl);
  if (!proxy) return null;
  const now = opts.now ?? Date.now;
  const out = {};
  for (const family of families) {
    const hosts = PROBE_HOSTS[family];
    if (!hosts) continue;
    out[family] = {
      checkedAt: new Date(now()).toISOString(),
      hosts: await Promise.all(hosts.map((h) => probeConnect(proxy, h, opts))),
    };
  }
  return out;
}
