'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteChangedRoute } from '@/lib/control-api-types';
import { cn } from '@/lib/utils';
import { formatWhen, shortSha } from '@/lib/website/format';
import {
  controlsFor,
  devPageUrl,
  devSignInUrl,
  FRAME_WIDTHS,
  type FrameMode,
  PROBE_TIMEOUT_MS,
  type ProbeManifest,
  type ProbeState,
  probeDevManifest,
} from '@/lib/website/probe';
import './website.css';

const btn =
  'touch-target inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40';
const primaryBtn = cn(btn, 'bg-brand-purple text-brand-surface hover:bg-brand-purple-mid');
const secondaryBtn = cn(
  btn,
  'border border-brand-border text-brand-purple hover:bg-brand-surface-mid',
);

export interface PreviewFrameViewProps {
  devUrl: string | null;
  pulseUrl: string | null;
  path: string;
  mode: FrameMode;
  state: ProbeState;
  manifest: ProbeManifest | null;
  reason?: string | null;
  copied: boolean;
  /** Optional changed routes for the compact page switcher dropdown. */
  routes?: SiteChangedRoute[];
  /** Optional CSS scale for fit-to-container desktop previews. */
  scale?: number;
  onPathChange?: (path: string) => void;
  onMode: (m: FrameMode) => void;
  onRetry: () => void;
  onCopy: () => void;
  onFrameLoad: () => void;
}

/**
 * Presentational preview (PRD F3, F4, F9; #2508 fit scaling + changed-page switcher).
 * DOM order is the keyboard order: width/page controls, frame, then the actions.
 */
export function PreviewFrameView({
  devUrl,
  pulseUrl,
  path,
  mode,
  state,
  manifest,
  reason,
  copied,
  routes,
  scale = 1,
  onPathChange,
  onMode,
  onRetry,
  onCopy,
  onFrameLoad,
}: PreviewFrameViewProps) {
  const c = controlsFor(state);
  const width = FRAME_WIDTHS[mode];
  const modeLabel = mode === 'desktop' ? `Desktop ${width} px` : `Mobile ${width} px`;
  const pageUrl = devUrl ? devPageUrl(devUrl, path) : null;
  const signIn = devSignInUrl(devUrl, pulseUrl);
  const sha = manifest?.source?.sha ?? null;

  const uniqueRoutes = (() => {
    const out = new Set<string>(['/']);
    for (const r of routes ?? []) {
      if (r.route?.startsWith('/') && r.kind !== 'asset') out.add(r.route);
    }
    if (path?.startsWith('/')) out.add(path);
    return [...out];
  })();

  const openDev = pageUrl && (
    <a
      key="open"
      href={pageUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={c.primary === 'openDev' ? primaryBtn : secondaryBtn}
    >
      <span aria-hidden className="material-symbol text-base">
        open_in_new
      </span>
      Open dev site
      <span className="sr-only">(new tab)</span>
    </a>
  );
  const signInLink = c.signIn && signIn && (
    <a
      key="signin"
      href={signIn}
      target="_top"
      className={c.primary === 'signIn' ? primaryBtn : secondaryBtn}
    >
      <span aria-hidden className="material-symbol text-base">
        login
      </span>
      Sign in to dev
    </a>
  );

  const scaled = mode === 'desktop' && scale < 0.99 && scale > 0.2;
  const frameHeightPx = 620;

  return (
    <section
      aria-label="Dev website preview"
      className="website-preview rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)]"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Preview width"
            className="inline-flex max-w-full flex-wrap rounded-2xl border border-brand-border bg-brand-surface p-0.5 md:rounded-full"
          >
            {(Object.keys(FRAME_WIDTHS) as FrameMode[]).map((m) => (
              // biome-ignore lint/a11y/useSemanticElements: element choice keeps existing ARIA contract
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                onClick={() => onMode(m)}
                className={cn(
                  'touch-target rounded-full px-3 py-1 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40',
                  mode === m
                    ? 'bg-brand-purple text-brand-surface'
                    : 'text-brand-ink-soft hover:text-brand-purple',
                )}
              >
                <span aria-hidden className="material-symbol mr-1 align-[-3px] text-sm">
                  {m === 'desktop' ? 'desktop_windows' : 'smartphone'}
                </span>
                {m === 'desktop' ? 'Desktop' : 'Mobile'}{' '}
                <span className="text-[11px] opacity-75">{FRAME_WIDTHS[m]} px</span>
              </button>
            ))}
          </div>

          {onPathChange && uniqueRoutes.length > 0 && (
            <label className="inline-flex items-center gap-1.5 text-xs text-brand-muted">
              <span className="sr-only">Page to preview</span>
              <select
                value={path}
                onChange={(e) => onPathChange(e.target.value)}
                aria-label="Page to preview"
                className="touch-target max-w-[220px] rounded-full border border-brand-border bg-brand-surface px-3 py-1 font-mono text-xs text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40"
              >
                {uniqueRoutes.map((r) => (
                  <option key={r} value={r}>
                    {r === '/' ? '/ (Home)' : r}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <p className="font-mono text-[11px] text-brand-muted">
          {sha || manifest?.builtAt ? (
            <>
              dev build <span className="font-semibold text-brand-ink-soft">{shortSha(sha)}</span>
              {manifest?.builtAt ? `, built ${formatWhen(manifest.builtAt)}` : ''}
            </>
          ) : null}
        </p>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={state === 'signed-in' ? 'sr-only' : 'mb-3 text-xs text-brand-ink-soft'}
      >
        {c.message}
        {state !== 'probing' && reason ? (
          <span className="text-brand-muted"> ({reason})</span>
        ) : null}
      </p>

      {c.frame && pageUrl ? (
        <div className="website-frame-viewport">
          <div
            className="website-frame-stage"
            style={
              scaled
                ? {
                    width: `${Math.round(width * scale)}px`,
                    height: `${Math.round(frameHeightPx * scale)}px`,
                  }
                : { width: `${width}px` }
            }
          >
            <iframe
              key={pageUrl}
              src={pageUrl}
              title={`Dev website preview, ${modeLabel}`}
              onLoad={onFrameLoad}
              referrerPolicy="strict-origin-when-cross-origin"
              className="website-frame"
              style={
                scaled
                  ? {
                      width: `${width}px`,
                      height: `${frameHeightPx}px`,
                      transform: `scale(${scale})`,
                      transformOrigin: 'top left',
                    }
                  : { width: `${width}px` }
              }
            />
          </div>
        </div>
      ) : (
        <div className="website-frame-placeholder" aria-hidden={state === 'probing'}>
          <span aria-hidden className="material-symbol text-4xl text-brand-muted">
            {state === 'probing'
              ? 'hourglass_top'
              : state === 'needs-sign-in'
                ? 'lock'
                : 'open_in_new'}
          </span>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {c.primary === 'signIn' ? [signInLink, openDev] : [openDev, signInLink]}
          {pageUrl && (
            <button type="button" onClick={onCopy} className={secondaryBtn}>
              <span aria-hidden className="material-symbol text-base">
                {copied ? 'check' : 'link'}
              </span>
              {copied ? 'Link copied' : 'Copy link'}
            </button>
          )}
          {c.retry && (
            <button type="button" onClick={onRetry} className={secondaryBtn}>
              <span aria-hidden className="material-symbol text-base">
                refresh
              </span>
              Try again
            </button>
          )}
        </div>
        {c.frame && pageUrl ? (
          <a
            href={pageUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="touch-target text-xs text-brand-muted hover:text-brand-purple hover:underline"
          >
            Preview blank? Open in a new tab
          </a>
        ) : null}
      </div>
    </section>
  );
}

/** Stateful preview: probe first, fit-scale desktop width to container, mount frame when signed in. */
export function PreviewFrame({
  devUrl,
  pulseUrl,
  path = '/',
  routes,
  onPathChange,
}: {
  devUrl: string | null;
  pulseUrl: string | null;
  path?: string;
  routes?: SiteChangedRoute[];
  onPathChange?: (path: string) => void;
}) {
  const [mode, setMode] = useState<FrameMode>('desktop');
  const [state, setState] = useState<ProbeState>('probing');
  const [manifest, setManifest] = useState<ProbeManifest | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [scale, setScale] = useState(1);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const loadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const returnTo = pulseUrl ?? (typeof window !== 'undefined' ? window.location.origin : null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const avail = el.clientWidth - 36;
      if (avail <= 0) return;
      if (mode === 'desktop' && avail < FRAME_WIDTHS.desktop) {
        setScale(Math.max(0.4, Math.min(1, avail / FRAME_WIDTHS.desktop)));
      } else {
        setScale(1);
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode]);

  const probe = useCallback(async () => {
    const r = await probeDevManifest(devUrl);
    setManifest(r.manifest);
    setReason(r.reason);
    setState(r.state);
  }, [devUrl]);

  useEffect(() => {
    void probe();
  }, [probe]);

  // The frame itself can still be refused (frame-ancestors) after a good probe: no load within 10 s -> fallback.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hook dependency list is existing behavior
  useEffect(() => {
    if (state !== 'signed-in') return;
    loadTimer.current = setTimeout(() => {
      setReason('the frame did not load within 10 seconds');
      setState('timeout');
    }, PROBE_TIMEOUT_MS);
    return () => {
      if (loadTimer.current) clearTimeout(loadTimer.current);
    };
  }, [state, path, mode]);

  const onFrameLoad = useCallback(() => {
    if (loadTimer.current) clearTimeout(loadTimer.current);
  }, []);

  const onCopy = useCallback(async () => {
    if (!devUrl) return;
    try {
      await navigator.clipboard.writeText(devPageUrl(devUrl, path));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }, [devUrl, path]);

  return (
    <div ref={wrapRef}>
      <PreviewFrameView
        devUrl={devUrl}
        pulseUrl={returnTo}
        path={path}
        mode={mode}
        state={state}
        manifest={manifest}
        reason={reason}
        copied={copied}
        routes={routes}
        scale={scale}
        onPathChange={onPathChange}
        onMode={setMode}
        onRetry={() => {
          setState('probing');
          void probe();
        }}
        onCopy={() => void onCopy()}
        onFrameLoad={onFrameLoad}
      />
    </div>
  );
}
