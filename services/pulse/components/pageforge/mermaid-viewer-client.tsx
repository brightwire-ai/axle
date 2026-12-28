'use client';

import { ArrowLeft, Check, Code2, Copy, Download, Pencil, X } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { CSRF_HEADER } from '@/lib/pageforge/csrf';

interface MermaidMeta {
  id: string;
  title: string;
  currentRevId: string;
  updatedAt: string;
  updatedBy: string;
  url: string;
  revisions: {
    revId: string;
    createdAt: string;
    createdBy: string;
    hasSvg?: boolean;
    hasPng?: boolean;
  }[];
}

export function MermaidViewerClient({
  asset: initialAsset,
  initialVersion,
  source,
  canWrite,
}: {
  asset: MermaidMeta;
  initialVersion: string;
  source: string;
  canWrite: boolean;
}) {
  const [asset, setAsset] = useState(initialAsset);
  const [version, setVersion] = useState(initialVersion);
  const [selectedRev, setSelectedRev] = useState(initialAsset.currentRevId);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(initialAsset.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = asset.revisions.find((r) => r.revId === selectedRev) ?? asset.revisions[0];

  const handleCopy = async () => {
    await navigator.clipboard.writeText(`${window.location.origin}${asset.url}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const nextTitle = renameDraft.trim();
    if (!nextTitle) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/pageforge/mermaid/${asset.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({ title: nextTitle, expectedVersion: version }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Rename failed');
      setAsset(data.mermaid);
      setVersion(data.version);
      setRenameDraft(data.mermaid.title);
      setRenaming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rename failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-brand-border pb-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/pageforge"
            className="inline-flex items-center gap-1 text-sm text-brand-ink-soft hover:text-brand-purple"
          >
            <ArrowLeft className="h-4 w-4" />
            PageForge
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
                    setRenameDraft(asset.title);
                  }
                }}
                aria-label="Mermaid diagram title"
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
                  setRenameDraft(asset.title);
                }}
                className="rounded p-1 text-brand-muted hover:bg-brand-surface"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="truncate text-xl font-bold text-brand-purple">{asset.title}</h1>
              {canWrite && (
                <button
                  type="button"
                  aria-label="Rename diagram"
                  onClick={() => {
                    setRenameDraft(asset.title);
                    setRenaming(true);
                  }}
                  className="rounded p-1 text-brand-muted hover:bg-brand-surface hover:text-brand-purple"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedRev}
            onChange={(e) => setSelectedRev(e.target.value)}
            aria-label="Select revision"
            className="rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs"
          >
            {asset.revisions.map((r) => (
              <option key={r.revId} value={r.revId}>
                {r.revId}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-600" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied ? 'Copied' : 'Copy link'}
          </button>
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink"
          >
            <Code2 className="h-3.5 w-3.5" />
            {showSource ? 'Hide source' : 'View source'}
          </button>
          {current?.hasPng && (
            <a
              href={`/api/pageforge/mermaid/${asset.id}/revisions/${selectedRev}?format=png&download=1`}
              className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink"
            >
              <Download className="h-3.5 w-3.5" />
              PNG
            </a>
          )}
          {current?.hasSvg && (
            <a
              href={`/api/pageforge/mermaid/${asset.id}/revisions/${selectedRev}?format=svg&download=1`}
              className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink"
            >
              <Download className="h-3.5 w-3.5" />
              SVG
            </a>
          )}
          <a
            href={`/api/pageforge/mermaid/${asset.id}/revisions/${selectedRev}?format=mmd&download=1`}
            className="inline-flex items-center gap-1 rounded-md bg-brand-purple px-2.5 py-1.5 text-xs font-medium text-white"
          >
            <Download className="h-3.5 w-3.5" />
            .mmd
          </a>
        </div>
      </header>

      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
          {error}
        </div>
      )}

      <div className="rounded-[var(--radius-card)] border border-brand-border bg-white p-6">
        {current?.hasPng ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/pageforge/mermaid/${asset.id}/revisions/${selectedRev}?format=png&download=0`}
            alt={asset.title}
            className="mx-auto max-h-[70vh] w-auto object-contain"
          />
        ) : (
          <pre className="overflow-x-auto rounded-md bg-brand-surface-low p-4 text-xs text-brand-ink">
            {source}
          </pre>
        )}
      </div>

      {showSource && (
        <pre className="overflow-x-auto rounded-md border border-brand-border bg-brand-surface-low p-4 text-xs text-brand-ink">
          {source}
        </pre>
      )}
    </div>
  );
}
