'use client';

import {
  Check,
  Copy,
  Download,
  FileCode2,
  Folder,
  FolderPlus,
  LayoutGrid,
  Loader2,
  Pencil,
  Plus,
  Search,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import { CSRF_HEADER } from '@/lib/pageforge/csrf';

interface FolderEntry {
  id: string;
  name: string;
  parentId: string;
}

interface AssetEntry {
  id: string;
  kind: 'diagrams' | 'mermaid';
  title: string;
  folderId: string;
  currentRevId: string;
  updatedAt: string;
  updatedBy: string;
  url: string;
  version?: string;
  revisions?: { revId: string; hasPng?: boolean; hasSvg?: boolean }[];
}

export function PageForgeFolderBrowser({
  canWrite,
  spoke = false,
}: {
  canWrite: boolean;
  spoke?: boolean;
}) {
  const tt = spoke ? 'touch-target ' : '';
  const router = useRouter();
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [assets, setAssets] = useState<AssetEntry[]>([]);
  const [activeFolder, setActiveFolder] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<'all' | 'diagrams' | 'mermaid'>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [newDiagramTitle, setNewDiagramTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (activeFolder !== 'all') qs.set('folderId', activeFolder);
      if (kindFilter !== 'all') qs.set('kind', kindFilter);
      if (search.trim()) qs.set('q', search.trim());
      const [fRes, aRes] = await Promise.all([
        fetch('/api/pageforge/folders', { cache: 'no-store' }),
        fetch(`/api/pageforge/assets?${qs.toString()}`, { cache: 'no-store' }),
      ]);
      if (!fRes.ok) throw new Error((await fRes.json()).error || 'Failed to load folders');
      if (!aRes.ok) throw new Error((await aRes.json()).error || 'Failed to load assets');
      const fData = await fRes.json();
      const aData = await aRes.json();
      setFolders(fData.folders ?? []);
      setAssets(aData.assets ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load PageForge');
    } finally {
      setLoading(false);
    }
  }, [activeFolder, kindFilter, search]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCopyLink = async (asset: AssetEntry) => {
    const full = `${window.location.origin}${asset.url}`;
    await navigator.clipboard.writeText(full);
    setCopiedId(asset.id);
    setTimeout(() => setCopiedId((prev) => (prev === asset.id ? null : prev)), 1800);
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/pageforge/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({
          name,
          parentId: activeFolder !== 'all' ? activeFolder : 'root',
        }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Failed to create folder');
      setNewFolderName('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create folder');
    } finally {
      setCreating(false);
    }
  };

  const handleCreateDiagram = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newDiagramTitle.trim() || 'Untitled diagram';
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/pageforge/diagrams', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({
          title,
          folderId: activeFolder !== 'all' ? activeFolder : 'root',
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create diagram');
      setNewDiagramTitle('');
      router.push(data.diagram.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create diagram');
      setCreating(false);
    }
  };

  const handleMove = async (asset: AssetEntry, targetFolderId: string) => {
    setError(null);
    try {
      const res = await fetch('/api/pageforge/assets/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({ kind: asset.kind, id: asset.id, folderId: targetFolderId }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Move failed');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Move failed');
    }
  };

  const handleRename = async (e: React.FormEvent, asset: AssetEntry) => {
    e.preventDefault();
    const nextTitle = renameDraft.trim();
    if (!nextTitle) return;
    setRenaming(true);
    setError(null);
    try {
      const res = await fetch(`/api/pageforge/${asset.kind}/${asset.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
        body: JSON.stringify({
          title: nextTitle,
          ...(asset.version ? { expectedVersion: asset.version } : {}),
        }),
      });
      const data = await res.json();
      if (res.status === 409) {
        throw new Error('This asset was updated in another tab. Refresh the list and try again.');
      }
      if (!res.ok) throw new Error(data.error || 'Rename failed');
      const updated = asset.kind === 'diagrams' ? data.diagram : data.mermaid;
      setAssets((prev) =>
        prev.map((a) =>
          a.kind === asset.kind && a.id === asset.id
            ? { ...a, ...updated, kind: asset.kind, version: data.version }
            : a,
        ),
      );
      setRenamingKey(null);
      setRenameDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rename failed');
    } finally {
      setRenaming(false);
    }
  };

  const downloadHref = (asset: AssetEntry) => {
    const ext = asset.kind === 'diagrams' ? 'drawio' : 'mmd';
    return `/api/pageforge/${asset.kind}/${asset.id}/revisions/${asset.currentRevId}?format=${ext}&download=1`;
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
            PageForge
          </p>
          <h1 className="mt-1 text-2xl font-bold text-brand-purple">Workspace Assets</h1>
          <p className="mt-1 text-sm text-brand-ink-soft">
            Structured folders for interactive draw.io diagrams and Mermaid visuals. Asset links
            stay stable when you move them between folders.
          </p>
        </div>
        {canWrite && (
          <form
            onSubmit={handleCreateDiagram}
            className={spoke ? 'flex flex-wrap items-center gap-2' : 'flex items-center gap-2'}
          >
            <input
              type="text"
              value={newDiagramTitle}
              onChange={(e) => setNewDiagramTitle(e.target.value)}
              placeholder="New diagram title"
              className={
                spoke
                  ? 'min-w-0 flex-1 rounded-md border border-brand-border bg-white px-3 py-2 text-sm text-brand-ink focus:border-brand-purple focus:outline-none'
                  : 'rounded-md border border-brand-border bg-white px-3 py-2 text-sm text-brand-ink focus:border-brand-purple focus:outline-none'
              }
            />
            <button
              type="submit"
              disabled={creating}
              className={`${tt}inline-flex items-center gap-1.5 rounded-md bg-brand-purple px-3 py-2 text-sm font-medium text-white hover:bg-brand-purple/90 disabled:opacity-50`}
            >
              <Plus className="h-4 w-4" />
              New diagram
            </button>
          </form>
        )}
      </div>

      {error ? (
        spoke ? (
          <Notice role="alert" tone="error" notice={error} />
        ) : (
          <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[240px_1fr]">
        <aside className="space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
            Folders
          </div>
          <nav className="space-y-1 text-sm">
            {[{ id: 'all', name: 'All assets' }, { id: 'root', name: 'Unfiled' }, ...folders].map(
              (f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setActiveFolder(f.id)}
                  className={`${tt}flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left ${
                    activeFolder === f.id
                      ? 'bg-brand-purple/10 font-medium text-brand-purple'
                      : 'text-brand-ink-soft hover:bg-brand-surface'
                  }`}
                >
                  <Folder className="h-4 w-4 shrink-0" />
                  <span className="truncate">{f.name}</span>
                </button>
              ),
            )}
          </nav>

          {canWrite && (
            <form
              onSubmit={handleCreateFolder}
              className="space-y-2 border-t border-brand-border pt-3"
            >
              <input
                type="text"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="New folder name"
                className="w-full rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-sm text-brand-ink focus:border-brand-purple focus:outline-none"
              />
              <button
                type="submit"
                disabled={creating || !newFolderName.trim()}
                className={`${tt}inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface disabled:opacity-50`}
              >
                <FolderPlus className="h-3.5 w-3.5" />
                Create folder
              </button>
            </form>
          )}
        </aside>

        <section className={spoke ? 'min-w-0 space-y-4' : 'space-y-4'}>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-brand-muted" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by title or id"
                className="w-full rounded-md border border-brand-border bg-white py-2 pl-9 pr-3 text-sm text-brand-ink focus:border-brand-purple focus:outline-none"
              />
            </div>
            <select
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as 'all' | 'diagrams' | 'mermaid')}
              aria-label="Filter by asset type"
              className={`${tt}rounded-md border border-brand-border bg-white px-3 py-2 text-sm text-brand-ink`}
            >
              <option value="all">All types</option>
              <option value="diagrams">Draw.io diagrams</option>
              <option value="mermaid">Mermaid diagrams</option>
            </select>
          </div>

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-brand-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading assets…
            </div>
          ) : assets.length === 0 ? (
            spoke ? (
              <Notice data-testid="pageforge-empty-state">
                No assets in this folder yet. Create a diagram above or ask your agent to save one
                to PageForge.
              </Notice>
            ) : (
              <div className="rounded-[var(--radius-card)] border border-dashed border-brand-border p-10 text-center text-sm text-brand-muted">
                No assets in this folder yet. Create a diagram above or ask your agent to save one
                to PageForge.
              </div>
            )
          ) : (
            <div className={spoke ? 'grid min-w-0 gap-3' : 'grid gap-3'}>
              {assets.map((asset) => (
                <div
                  key={`${asset.kind}-${asset.id}`}
                  className={
                    spoke
                      ? 'flex min-w-0 max-w-full flex-wrap items-center justify-between gap-4 rounded-[var(--radius-card)] border border-brand-border bg-white p-4 shadow-[var(--shadow-brand-sm)]'
                      : 'flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius-card)] border border-brand-border bg-white p-4 shadow-[var(--shadow-brand-sm)]'
                  }
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className={
                        spoke ? 'flex min-w-0 items-center gap-2' : 'flex items-center gap-2'
                      }
                    >
                      {asset.kind === 'diagrams' ? (
                        <LayoutGrid className="h-4 w-4 shrink-0 text-brand-purple" />
                      ) : (
                        <FileCode2 className="h-4 w-4 shrink-0 text-brand-gold-deep" />
                      )}
                      {renamingKey === `${asset.kind}-${asset.id}` ? (
                        <form
                          onSubmit={(e) => void handleRename(e, asset)}
                          className="flex flex-1 items-center gap-1 min-w-0"
                        >
                          <input
                            type="text"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                setRenamingKey(null);
                                setRenameDraft('');
                              }
                            }}
                            aria-label={`New title for ${asset.title}`}
                            maxLength={120}
                            className="flex-1 min-w-0 rounded-md border border-brand-border bg-white px-2 py-0.5 text-sm font-medium text-brand-ink focus:border-brand-purple focus:outline-none"
                          />
                          <button
                            type="submit"
                            disabled={renaming || !renameDraft.trim()}
                            aria-label="Save title"
                            className={`${tt}rounded p-1 text-emerald-700 hover:bg-emerald-50 disabled:opacity-50`}
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            aria-label="Cancel rename"
                            onClick={() => {
                              setRenamingKey(null);
                              setRenameDraft('');
                            }}
                            className={`${tt}rounded p-1 text-brand-muted hover:bg-brand-surface`}
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </form>
                      ) : spoke ? (
                        <Link
                          href={asset.url}
                          className="touch-target overflow-hidden md:min-w-0 font-semibold text-brand-ink hover:text-brand-purple hover:underline"
                        >
                          <span className="block min-w-0 truncate">{asset.title}</span>
                        </Link>
                      ) : (
                        <Link
                          href={asset.url}
                          className="truncate font-semibold text-brand-ink hover:text-brand-purple hover:underline"
                        >
                          {asset.title}
                        </Link>
                      )}
                      <span
                        className={
                          spoke
                            ? 'shrink-0 rounded-full bg-brand-surface-low px-2 py-0.5 text-xs font-medium text-brand-ink-soft'
                            : 'rounded-full bg-brand-surface-low px-2 py-0.5 text-xs font-medium text-brand-ink-soft'
                        }
                      >
                        {asset.kind === 'diagrams' ? 'draw.io' : 'Mermaid'}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-xs text-brand-muted">
                      {asset.url} · Updated {new Date(asset.updatedAt).toLocaleString()} by{' '}
                      {asset.updatedBy}
                    </p>
                  </div>

                  <div
                    className={
                      spoke
                        ? 'flex min-w-0 max-w-full flex-wrap items-center gap-2'
                        : 'flex flex-wrap items-center gap-2'
                    }
                  >
                    {canWrite && renamingKey !== `${asset.kind}-${asset.id}` && (
                      <button
                        type="button"
                        aria-label={`Rename ${asset.title}`}
                        onClick={() => {
                          setRenamingKey(`${asset.kind}-${asset.id}`);
                          setRenameDraft(asset.title);
                        }}
                        className={`${tt}inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Rename
                      </button>
                    )}
                    {canWrite && (
                      <select
                        aria-label={`Move ${asset.title} to folder`}
                        value={asset.folderId}
                        onChange={(e) => void handleMove(asset, e.target.value)}
                        className={
                          spoke
                            ? 'touch-target max-w-full rounded-md border border-brand-border bg-white px-2 py-1 text-xs text-brand-ink-soft'
                            : 'rounded-md border border-brand-border bg-white px-2 py-1 text-xs text-brand-ink-soft'
                        }
                      >
                        <option value="root">Unfiled</option>
                        {folders.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCopyLink(asset)}
                      className={`${tt}inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface`}
                    >
                      {copiedId === asset.id ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          Copy link
                        </>
                      )}
                    </button>
                    <a
                      href={downloadHref(asset)}
                      className={`${tt}inline-flex items-center gap-1 rounded-md border border-brand-border bg-white px-2.5 py-1.5 text-xs font-medium text-brand-ink hover:bg-brand-surface`}
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </a>
                    <Link
                      href={asset.url}
                      className={`${tt}inline-flex items-center gap-1 rounded-md bg-brand-purple px-2.5 py-1.5 text-xs font-medium text-white hover:bg-brand-purple/90`}
                    >
                      Open
                    </Link>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
