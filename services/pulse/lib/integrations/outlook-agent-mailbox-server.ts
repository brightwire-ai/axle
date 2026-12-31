import 'server-only';

/**
 * Server-side Control API BFF forwarder for Outlook agent email setup (brightwire-ai/axle#345).
 * Kept separate from `outlook-agent-mailbox.ts` so client components never import `lib/config`.
 */

import { getConfig } from '@/lib/config';
import { scrubOutlookAgentMailboxError } from '@/lib/integrations/outlook-agent-mailbox';

export interface ControlApiOutlookMailboxResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  disabled?: boolean;
}

/**
 * Forward a Spoke Pulse BFF request to Control API
 * `/api/tenants/:slug/integrations/outlook-agent-mailbox*`.
 * Never logs request bodies or bearer credentials; scrubs upstream errors.
 */
export async function forwardOutlookAgentMailboxToControlApi<T = unknown>(opts: {
  method: 'GET' | 'PUT' | 'POST';
  slug: string;
  subpath?: string;
  token: string | null;
  body?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<ControlApiOutlookMailboxResult<T>> {
  const cfg = getConfig();
  const baseUrl = cfg.controlApi.url?.replace(/\/+$/, '');
  if (!baseUrl) {
    return { ok: false, status: 503, error: 'Control API is not configured for this Pulse.' };
  }
  if (!opts.token) {
    return { ok: false, status: 401, error: 'Sign in again to manage Outlook agent email.' };
  }
  const suffix = opts.subpath ? `/${opts.subpath.replace(/^\/+/, '')}` : '';
  const url = `${baseUrl}/api/tenants/${encodeURIComponent(opts.slug)}/integrations/outlook-agent-mailbox${suffix}`;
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
      const msg = String(json?.message ?? json?.error ?? '');
      if (/not enabled|disabled/i.test(msg)) {
        return {
          ok: false,
          status: 404,
          disabled: true,
          error: scrubOutlookAgentMailboxError(msg),
        };
      }
    }
    if (!res.ok) {
      const msg = scrubOutlookAgentMailboxError(
        String(json?.message ?? json?.error ?? `Control API returned HTTP ${res.status}`),
      );
      return { ok: false, status: res.status, error: msg };
    }
    return { ok: true, status: res.status, data: (json ?? undefined) as T };
  } catch {
    return { ok: false, status: 502, error: 'Could not reach the Control API.' };
  }
}
