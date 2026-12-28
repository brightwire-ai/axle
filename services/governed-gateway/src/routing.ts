/** Path routing: /mcp/<server>[/<rest>][?query] or /mcp/remote/<rmcp_id>[/<rest>][?query]. */
export const SERVER_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const REMOTE_CONNECTOR_ID_RE = /^rmcp_[a-f0-9]{16}$/;

export interface Route {
  server: string;
  remoteId?: string;
  rest: string;
  query: string;
}

export function parseRoute(url: string): Route | null {
  const qi = url.indexOf('?');
  const path = qi >= 0 ? url.slice(0, qi) : url;
  const query = qi >= 0 ? url.slice(qi) : '';
  const remoteMatch = /^\/mcp\/remote\/([^/]+)(\/.*)?$/.exec(path);
  if (remoteMatch) {
    const remoteId = decodeURIComponent(remoteMatch[1] ?? '');
    if (!REMOTE_CONNECTOR_ID_RE.test(remoteId)) return null;
    const rest = remoteMatch[2] ?? '';
    if (rest.includes('..') || rest.includes('//')) return null;
    return { server: 'remote', remoteId, rest, query };
  }
  const m = /^\/mcp\/([^/]+)(\/.*)?$/.exec(path);
  if (!m) return null;
  const server = decodeURIComponent(m[1] ?? '');
  if (!SERVER_RE.test(server)) return null;
  const rest = m[2] ?? '';
  if (rest.includes('..') || rest.includes('//')) return null;
  return { server, rest, query };
}

/** Upstream URL for a route: <upstream>/mcp<rest><query>. Upstream is taken from policy, never from the request. */
export function upstreamUrl(upstream: string, route: Route): string {
  const base = upstream.replace(/\/+$/, '');
  return `${base}/mcp${route.rest}${route.query}`;
}
