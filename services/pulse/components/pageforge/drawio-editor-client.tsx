'use client';

import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Download,
  History,
  Maximize2,
  Pencil,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CSRF_HEADER } from '@/lib/pageforge/csrf';
import { type EditorConfig, extractExportedXml, parseBridgeMessage } from '@/lib/pageforge/editor';

interface RevisionItem {
  revId: string;
  createdAt: string;
  createdBy: string;
  bytes: number;
  note?: string;
  hasPng?: boolean;
}

interface DiagramMeta {
  id: string;
  title: string;
  folderId: string;
  currentRevId: string;
  updatedAt: string;
  updatedBy: string;
  url: string;
  revisions: RevisionItem[];
}

export function DrawioEditorClient({
  diagramId,
  initialDiagram,
  initialVersion,
  initialXml,
  editor,
  canWrite,
  fullscreen,
}: {
  diagramId: string;
  initialDiagram: DiagramMeta;
  initialVersion: string;
  initialXml: string;
  editor: EditorConfig;
  canWrite: boolean;
  fullscreen: boolean;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [diagram, setDiagram] = useState<DiagramMeta>(initialDiagram);
  const [version, setVersion] = useState<string>(initialVersion);
  const [xml, setXml] = useState<string>(initialXml);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ savedRevId?: string; currentRevId?: string } | null>(
    null,
  );
  const [showHistory, setShowHistory] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(initialDiagram.title);
  const xmlRef = useRef(initialXml);
  const pendingSaveRef = useRef(false);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    xmlRef.current = xml;
  }, [xml]);

  const clearPendingSave = useCallback(() => {
    pendingSaveRef.current = false;
    if (saveTimeoutRef.current !== undefined) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = undefined;
    }
  }, []);

  const persistXml = useCallback(
    async (nextXml: string, note?: string) => {
      if (!canWrite) return;
      clearPendingSave();
      setSaving(true);
      setError(null);
      setConflict(null);
      setStatus(null);
      try {
        const res = await fetch(`/api/pageforge/diagrams/${diagramId}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
          body: JSON.stringify({
            xml: nextXml,
            expectedVersion: version,
            ...(note ? { note } : {}),
          }),
        });
        const data = await res.json();
        if (res.status === 409) {
          setConflict({ savedRevId: data.savedRevId, currentRevId: data.currentRevId });
          return;
        }
        if (!res.ok) throw new Error(data.error || 'Save failed');
        setDiagram(data.diagram);
        setVersion(data.version);
        setXml(nextXml);
        setStatus(`Saved revision ${data.revId}`);
        if (editor.configured && editor.editorOrigin) {
          iframeRef.current?.contentWindow?.postMessage(
            JSON.stringify({ action: 'status', message: 'Saved', modified: false }),
            editor.editorOrigin,
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Save failed');
      } finally {
        setSaving(false);
      }
    },
    [canWrite, clearPendingSave, diagramId, editor.configured, editor.editorOrigin, version],
  );
  const persistXmlRef = useRef(persistXml);
  useEffect(() => {
    persistXmlRef.current = persistXml;
  }, [persistXml]);

  useEffect(() => {
    setEditorReady(false);
    if (!editor.configured || !editor.editorOrigin) return;
    const expectedOrigin = editor.editorOrigin;
    let initReceived = false;
    let diagramLoaded = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const clearFallback = () => {
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
    };

    const postLoad = () => {
      iframeRef.current?.contentWindow?.postMessage(
        JSON.stringify({ action: 'load', xml: xmlRef.current, autosave: 0, diagramId }),
        expectedOrigin,
      );
    };

    const scheduleFallback = (delayMs: number) => {
      clearFallback();
      if (initReceived || diagramLoaded || attempts >= 60) return;
      fallbackTimer = setTimeout(() => {
        if (initReceived || diagramLoaded) return;
        attempts += 1;
        if (iframeRef.current?.contentWindow) postLoad();
        scheduleFallback(250);
      }, delayMs);
    };

    const onMessage = (event: MessageEvent) => {
      const msg = parseBridgeMessage(
        { origin: event.origin, source: event.source, data: event.data },
        expectedOrigin,
        iframeRef.current?.contentWindow,
        diagramId,
      );
      if (!msg) return;
      if (msg.event === 'init') {
        initReceived = true;
        clearFallback();
        postLoad();
      } else if (msg.event === 'load') {
        diagramLoaded = true;
        setEditorReady(true);
        clearFallback();
      } else if (msg.event === 'save') {
        const nextXml = extractExportedXml(msg);
        if (nextXml) {
          clearPendingSave();
          void persistXmlRef.current(nextXml);
        }
      } else if (msg.event === 'export' && pendingSaveRef.current && msg.format === 'xml') {
        const nextXml = extractExportedXml(msg);
        if (nextXml) {
          clearPendingSave();
          void persistXmlRef.current(nextXml);
        }
      }
    };

    window.addEventListener('message', onMessage);
    scheduleFallback(150);
    return () => {
      clearFallback();
      clearPendingSave();
      window.removeEventListener('message', onMessage);
    };
  }, [clearPendingSave, diagramId, editor.configured, editor.editorOrigin]);

  const requestSave = () => {
    if (!editor.configured || !editor.editorOrigin || saving) return;
    pendingSaveRef.current = true;
    setSaving(true);
    setError(null);
    setConflict(null);
    setStatus(null);
    if (saveTimeoutRef.current !== undefined) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(() => {
      if (!pendingSaveRef.current) return;
      clearPendingSave();
      setSaving(false);
      setError(
        'Editor did not respond to save request. Please try again or press Ctrl/Cmd+S in the diagram.',
      );
    }, 10_000);
    iframeRef.current?.contentWindow?.postMessage(
      JSON.stringify({ action: 'export', format: 'xml', diagramId }),
      editor.editorOrigin,
    );
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const nextTitle = renameDraft.trim();
    if (!nextTitle) return;
    setSaving(true);
    setError(null);
    setConflict(null);
    setStatus(null);
    try {
      const res = await fetch(`/api/pageforge/diagrams/${diagramId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({ title: nextTitle, expectedVersion: version }),
      });
      const data = await res.json();
      if (res.status === 409) {
        setConflict({ savedRevId: data.savedRevId, currentRevId: data.currentRevId });
        return;
      }
      if (!res.ok) throw new Error(data.error || 'Rename failed');
      setDiagram(data.diagram);
      setVersion(data.version);
      setRenameDraft(data.diagram.title);
      setRenaming(false);
      setStatus(`Renamed to "${data.diagram.title}"`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rename failed');
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (revId: string) => {
    setSaving(true);
    setError(null);
    setConflict(null);
    try {
      const res = await fetch(`/api/pageforge/diagrams/${diagramId}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({ revId, expectedVersion: version }),
      });
      const data = await res.json();
      if (res.status === 409) {
        setConflict({ savedRevId: data.savedRevId, currentRevId: data.currentRevId });
        return;
      }
      if (!res.ok) throw new Error(data.error || 'Restore failed');
      const reloaded = await fetch(`/api/pageforge/diagrams/${diagramId}`, { cache: 'no-store' });
      const rd = await reloaded.json();
      setDiagram(rd.diagram);
      setVersion(rd.version);
      setXml(rd.xml);
      if (editor.configured && editor.editorOrigin) {
        iframeRef.current?.contentWindow?.postMessage(
          JSON.stringify({ action: 'load', xml: rd.xml, diagramId }),
          editor.editorOrigin,
        );
      }
      setStatus(`Restored from ${revId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setSaving(false);
    }
  };

  const handleReload = async () => {
    const res = await fetch(`/api/pageforge/diagrams/${diagramId}`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    setDiagram(data.diagram);
    setVersion(data.version);
    setXml(data.xml);
    setConflict(null);
    if (editor.configured && editor.editorOrigin) {
      iframeRef.current?.contentWindow?.postMessage(
        JSON.stringify({ action: 'load', xml: data.xml, diagramId }),
        editor.editorOrigin,
      );
    }
  };

  const handleCopyLink = async () => {
    await navigator.clipboard.writeText(`${window.location.origin}${diagram.url}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className={fullscreen ? 'fixed inset-0 z-50 flex flex-col bg-white' : 'space-y-4'}>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-brand-border bg-white px-4 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href={fullscreen ? diagram.url : '/pageforge'}
            className="inline-flex items-center gap-1 text-sm text-brand-ink-soft hover:text-brand-purple"
          >
            <ArrowLeft className="h-4 w-4" />
            {fullscreen ? 'Exit fullscreen' : 'PageForge'}
          </Link>
          <span className="text-brand-border">/</span>
          {renaming ? (
            <form onSubmit={(e) => void handleRenameSubmit(e)} className="flex items-center gap-1">
              <input
                type="text"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setRenaming(false);
                    setRenameDraft(diagram.title);
                  }
                }}
                aria-label="Diagram title"
                maxLength={120}
                className="rounded-md border border-brand-border bg-white px-2 py-0.5 text-sm font-medium text-brand-ink focus:border-brand-purple focus:outline-none"
              />
              <button
                type="submit"
                disabled={saving || !renameDraft.trim()}
                aria-label="Save diagram title"
                className="rounded p-1 text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="Cancel rename"
                onClick={() => {
                  setRenaming(false);
                  setRenameDraft(diagram.title);
                }}
                className="rounded p-1 text-brand-muted hover:bg-brand-surface"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="truncate text-base font-bold text-brand-purple">{diagram.title}</h1>
              {canWrite && (
                <button
                  type="button"
                  aria-label="Rename diagram"
                  onClick={() => {
                    setRenameDraft(diagram.title);
                    setRenaming(true);
                  }}
                  className="rounded p-1 text-brand-muted hover:bg-brand-surface hover:text-brand-purple"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
          <span className="text-xs text-brand-muted">{diagram.currentRevId}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopyLink()}
            className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-600" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied ? 'Copied' : 'Copy link'}
          </button>
          <a
            href={`/api/pageforge/diagrams/${diagramId}/revisions/${diagram.currentRevId}?format=drawio&download=1`}
            className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface"
          >
            <Download className="h-3.5 w-3.5" />
            .drawio
          </a>
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface"
          >
            <History className="h-3.5 w-3.5" />
            History ({diagram.revisions.length})
          </button>
          {!fullscreen && (
            <a
              href={`${diagram.url}?fullscreen=1`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface"
            >
              <Maximize2 className="h-3.5 w-3.5" />
              Open Fullscreen
            </a>
          )}
          {canWrite && editor.configured && (
            <button
              type="button"
              disabled={saving}
              onClick={requestSave}
              className="inline-flex items-center gap-1 rounded-md bg-brand-purple px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-purple/90 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving…' : 'Save'}
            </button>
          )}
        </div>
      </header>

      {conflict && (
        <div className="mx-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            This diagram was updated in another tab. Your draft revision{' '}
            <code>{conflict.savedRevId}</code> was preserved safely.
          </span>
          <button
            type="button"
            onClick={() => void handleReload()}
            className="rounded-md border border-amber-400 bg-white px-2.5 py-1 text-xs font-medium text-amber-900"
          >
            Reload latest
          </button>
        </div>
      )}
      {error && (
        <div className="mx-4 rounded-md border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
          {error}
        </div>
      )}
      {status && (
        <div className="mx-4 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
          {status}
        </div>
      )}

      <div
        className={`relative flex flex-1 ${fullscreen ? 'min-h-0' : 'h-[78vh]'}`}
        data-pageforge-drawio-ready={
          editor.configured && editor.iframeUrl ? (editorReady ? 'true' : 'false') : undefined
        }
      >
        {editor.configured && editor.iframeUrl ? (
          <iframe
            ref={iframeRef}
            title={`Draw.io editor for ${diagram.title}`}
            src={editor.iframeUrl}
            className="h-full w-full flex-1 border border-brand-border bg-white"
            sandbox="allow-scripts allow-same-origin allow-downloads allow-popups"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-brand-border bg-brand-surface-low p-8 text-center">
            <p className="font-semibold text-brand-ink">Draw.io editor is not configured</p>
            <p className="max-w-md text-sm text-brand-muted">{editor.reason}</p>
            <a
              href={`/api/pageforge/diagrams/${diagramId}/revisions/${diagram.currentRevId}?format=drawio&download=1`}
              className="mt-2 inline-flex items-center gap-1 rounded-md bg-brand-purple px-3 py-1.5 text-xs font-medium text-white"
            >
              <Download className="h-3.5 w-3.5" />
              Download .drawio
            </a>
          </div>
        )}

        {showHistory && (
          <aside className="w-72 overflow-y-auto border-l border-brand-border bg-white p-3">
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-brand-muted">
              Revisions
            </h2>
            <ul className="space-y-2 text-xs">
              {diagram.revisions.map((rev) => (
                <li
                  key={rev.revId}
                  className="rounded-md border border-brand-border bg-brand-surface-low p-2.5"
                >
                  <div className="flex items-center justify-between gap-2 font-medium text-brand-ink">
                    <span className="truncate">{rev.revId}</span>
                    {rev.revId === diagram.currentRevId && (
                      <span className="rounded bg-brand-purple/10 px-1.5 py-0.5 text-[10px] text-brand-purple">
                        current
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-brand-muted">
                    {new Date(rev.createdAt).toLocaleString()} · {rev.createdBy}
                  </div>
                  {rev.note && <div className="mt-1 text-brand-ink-soft">{rev.note}</div>}
                  <div className="mt-2 flex items-center gap-2">
                    <a
                      href={`/api/pageforge/diagrams/${diagramId}/revisions/${rev.revId}?format=drawio&download=1`}
                      className="text-brand-purple hover:underline"
                    >
                      Download
                    </a>
                    {canWrite && rev.revId !== diagram.currentRevId && (
                      <button
                        type="button"
                        onClick={() => void handleRestore(rev.revId)}
                        className="inline-flex items-center gap-1 text-brand-ink-soft hover:text-brand-purple"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Restore
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>
    </div>
  );
}
