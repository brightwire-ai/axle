/**
 * Server-side Control API BFF forwarder for Remote MCP Server integrations (U5).
 * Kept separate from `remote-mcp.ts` so client components never import `lib/config` (`node:fs`).
 */

import { getConfig } from '@/lib/config';
import { scrubRemoteMcpError } from '@/lib/integrations/remote-mcp';

export interface ControlApiRemoteMcpResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  disabled?: boolean;
}

/**
 * Server-side forwarder from Pulse BFF routes to Control API `/api/tenants/:slug/remote-mcp*`.
 * Never logs request bodies or bearer credentials.
 */
export async function forwardRemoteMcpToControlApi<T = unknown>(opts: {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  slug: string;
  subpath?: string;
  token: string | null;
  body?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<ControlApiRemoteMcpResult<T>> {
  const cfg = getConfig();
  const baseUrl = cfg.controlApi.url?.replace(/\/+$/, '');
  if (!baseUrl) {
    return { ok: false, status: 503, error: 'Control API is not configured for this Pulse.' };
  }
  if (!opts.token) {
    return { ok: false, status: 401, error: 'Sign in again to manage Remote MCP servers.' };
  }
  const suffix = opts.subpath ? `/${opts.subpath.replace(/^\/+/, '')}` : '';
  const url = `${baseUrl}/api/tenants/${encodeURIComponent(opts.slug)}/remote-mcp${suffix}`;
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${opts.token}`,
  };
  let payload: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(opts.body);
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(url, {
      method: opts.method,
      headers,
      body: payload,
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => null)) as
      | (T & { error?: string; message?: string })
      | null;
    if (res.status === 404) {
      const msg = String(json?.error ?? json?.message ?? '');
      if (/not enabled|disabled/i.test(msg)) {
        return { ok: false, status: 404, disabled: true, error: msg };
      }
    }
    if (!res.ok) {
      const msg = scrubRemoteMcpError(
        String(json?.error ?? json?.message ?? `Control API returned HTTP ${res.status}`),
      );
      return { ok: false, status: res.status, error: msg };
    }
    return { ok: true, status: res.status, data: (json ?? undefined) as T };
  } catch {
    return { ok: false, status: 502, error: 'Could not reach the Control API.' };
  }
}
