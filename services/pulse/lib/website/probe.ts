/**
 * Dev preview probe (docs/plan/pulse-website-review-plan.md 2.4, WR08).
 *
 * Before mounting the iframe, Pulse fetches `<dev>/.manifest.json` with the
 * browser's dev-site cookie (credentials: include, mode: cors). The site chart
 * (WR03) answers that request with CORS for the Pulse origin only; oauth2-proxy
 * redirects it to Keycloak when the dev SSO cookie is missing. Outcomes:
 *   signed-in      JSON manifest: mount the frame, show the build identity
 *   needs-sign-in  redirect (opaque, redirect: manual) or 401/403: offer the
 *                  top-level Sign in to dev that returns to Pulse
 *   blocked        CORS/network refusal, non-JSON or 5xx: new-tab fallback
 *   timeout        no answer within 10 s: new-tab fallback
 */

export type ProbeState = 'probing' | 'signed-in' | 'needs-sign-in' | 'blocked' | 'timeout';

/** The subset of the dev manifest the frame header shows. */
export interface ProbeManifest {
  builtAt?: string | null;
  source?: { sha?: string | null } | null;
}

export interface ProbeResult {
  state: Exclude<ProbeState, 'probing'>;
  manifest: ProbeManifest | null;
  /** Short reason for the status line (never an upstream body). */
  reason: string | null;
}

export const PROBE_TIMEOUT_MS = 10_000;
/** Reproducible preview widths (PRD F3): the frame gets this CSS width, never a transform scale. */
export const FRAME_WIDTHS = { desktop: 1280, mobile: 390 } as const;
export type FrameMode = keyof typeof FRAME_WIDTHS;

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

export async function probeDevManifest(
  devUrl: string | null | undefined,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ProbeResult> {
  if (!devUrl) return { state: 'blocked', manifest: null, reason: 'the dev address is unknown' };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, opts.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${trimSlash(devUrl)}/.manifest.json`, {
      method: 'GET',
      credentials: 'include',
      mode: 'cors',
      redirect: 'manual',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (
      res.type === 'opaqueredirect' ||
      res.status === 401 ||
      res.status === 403 ||
      (res.status >= 300 && res.status < 400)
    ) {
      return { state: 'needs-sign-in', manifest: null, reason: 'not signed in to the dev site' };
    }
    if (!res.ok)
      return {
        state: 'blocked',
        manifest: null,
        reason: `the dev site answered HTTP ${res.status}`,
      };
    const text = await res.text();
    try {
      const j = JSON.parse(text) as unknown;
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
      return { state: 'signed-in', manifest: j as ProbeManifest, reason: null };
    } catch {
      return {
        state: 'blocked',
        manifest: null,
        reason: 'the dev site did not answer with its build manifest',
      };
    }
  } catch {
    if (timedOut)
      return {
        state: 'timeout',
        manifest: null,
        reason: 'the dev site did not answer within 10 seconds',
      };
    return { state: 'blocked', manifest: null, reason: 'the browser blocked the dev site check' };
  } finally {
    clearTimeout(timer);
  }
}

export interface FrameControls {
  frame: boolean;
  signIn: boolean;
  openDev: boolean;
  retry: boolean;
  /** Which control leads (rendered first and styled primary). */
  primary: 'frame' | 'signIn' | 'openDev' | null;
  message: string;
}

/** Pure: probe state -> which controls render. */
export function controlsFor(state: ProbeState): FrameControls {
  switch (state) {
    case 'probing':
      return {
        frame: false,
        signIn: false,
        openDev: true,
        retry: false,
        primary: null,
        message: 'Checking your dev site sign-in…',
      };
    case 'signed-in':
      return {
        frame: true,
        signIn: false,
        openDev: true,
        retry: false,
        primary: 'frame',
        message: 'Showing the current dev build.',
      };
    case 'needs-sign-in':
      return {
        frame: false,
        signIn: true,
        openDev: true,
        retry: false,
        primary: 'signIn',
        message: 'Sign in to the dev site once; you come back here and the preview loads.',
      };
    case 'blocked':
      return {
        frame: false,
        signIn: true,
        openDev: true,
        retry: true,
        primary: 'openDev',
        message:
          'The dev site cannot be shown inside Pulse right now. Open it in a new tab instead.',
      };
    case 'timeout':
      return {
        frame: false,
        signIn: true,
        openDev: true,
        retry: true,
        primary: 'openDev',
        message: 'The dev site took longer than 10 seconds. Open it in a new tab or try again.',
      };
  }
}

/** Top-level oauth2-proxy sign-in on the dev host that returns to <pulse>/website (WR03 whitelist_domains). */
export function devSignInUrl(
  devUrl: string | null | undefined,
  pulseUrl: string | null | undefined,
): string | null {
  if (!devUrl || !pulseUrl) return null;
  return `${trimSlash(devUrl)}/oauth2/start?rd=${encodeURIComponent(`${trimSlash(pulseUrl)}/website`)}`;
}

/** Dev URL for a route; stays on the dev host. */
export function devPageUrl(devUrl: string, path: string | null | undefined): string {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const p = path && path.startsWith('/') && !path.startsWith('//') ? path : '/';
  return `${trimSlash(devUrl)}${p}`;
}
