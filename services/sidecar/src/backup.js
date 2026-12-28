// Tenant state backups (PRD 10.4, 20): tar.gz of the PVC trees the tenant owns
// (overlay, workspace, memory, tenant-skills; never runtime secrets) uploaded
// to <backup prefix>/<slug>/state-<ts>.tar.gz with the tenant identity, plus a
// small state-<ts>.manifest.json (bytes, sha256, trees) beside it. The prefix
// (AXLE_BACKUP_BUCKET) is an object URL (plan unit A3): az://<account>/<container>
// on Azure, gs://<bucket> or a bare bucket name on GCP.
// Sessions are excluded by default (conversation transcripts; opt in with
// AXLE_BACKUP_INCLUDE).
//
// The archive is never staged on disk: tar writes to a pipe and the sidecar
// streams it into objects.putStream (a GCS resumable upload, or Blob Put Block +
// Put Block List), holding one chunk (config
// backup.chunkBytes, 8 MiB) in memory. The previous design wrote the whole
// tar.gz into the sidecar's tmp emptyDir and evicted the gateway pod as soon as
// a tenant's state outgrew the volume's sizeLimit (2026-09-22: 256Mi against
// 0.3–1.4 GiB archives, every six hours, on three spokes). A tar failure
// cancels the session (GCS) or never commits the block list (Blob), so no
// partial object ever lands.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { log } from './log.js';
import { joinObjectUrl, toObjectUrl } from './objects/url.js';

export function backupObjectName(slug, date = new Date()) {
  return `${slug}/state-${date.toISOString().replace(/[:.]/g, '-')}.tar.gz`;
}

async function existingDirs(root, names) {
  const out = [];
  for (const n of names) {
    try {
      const st = await fs.stat(join(root, n));
      if (st.isDirectory()) out.push(n);
    } catch {
      /* skip missing trees */
    }
  }
  return out;
}

/**
 * Spawn tar writing to stdout. Returns the process and a promise for its exit:
 * { code, stderr }. Exit 1 is GNU tar's "some files differ" (a file changed
 * while it was read; expected on a live workspace) and yields a complete,
 * valid archive; anything else is fatal.
 */
export function spawnTar(args, { command = 'tar' } = {}) {
  const p = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  p.stderr.on('data', (c) => (stderr += c.toString().slice(0, 2000)));
  const exit = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stderr: stderr.trim() }));
  });
  return { proc: p, exit };
}

/**
 * Async iterable over the tar output that only completes once tar has exited
 * successfully, so the upload cannot finalize an archive tar did not finish.
 * tar is spawned on first pull (after the GCS session exists, or the first Blob block is due) and consumed on
 * the same tick: Node drains an unread child stdout when the child exits, so a
 * reader attached late would lose the archive. `out.tar` is the spawned
 * process; `out.warning` is set when tar exited 1.
 */
async function* archiveChunks(spawnFn, out) {
  const tar = spawnFn();
  out.tar = tar;
  for await (const chunk of tar.proc.stdout) yield chunk;
  const { code, stderr } = await tar.exit;
  if (code === 0) return;
  const msg = `tar exited ${code}${stderr ? `: ${stderr}` : ''}`;
  if (code === 1) {
    out.warning = msg;
    return;
  }
  throw new Error(msg);
}

export class Backup {
  /** @param {{config: object, objects: object, controlApi: object, slug: string}} o objects = objects/objects.js */
  constructor({ config, objects, controlApi, slug, tarCommand = 'tar' }) {
    this.cfg = config.backup;
    this.stateDir = config.stateDir;
    this.objects = objects;
    this.controlApi = controlApi;
    this.slug = slug;
    this.tarCommand = tarCommand;
    this.status = {
      lastSuccessAt: null,
      lastObject: null,
      lastManifest: null,
      lastError: null,
      lastBytes: null,
      lastSha256: null,
      running: false,
    };
  }

  get enabled() {
    return Boolean(this.cfg.bucket);
  }

  /**
   * The backup does not use the tmp volume; a staged archive left by the
   * previous sidecar design (axle-backup-<pid>.tar.gz) is the one thing that
   * could still fill it, so sweep those before every run.
   */
  async sweepStaging() {
    let names = [];
    try {
      names = await fs.readdir(this.cfg.tmpDir);
    } catch {
      return [];
    }
    const stale = names.filter((n) => /^axle-backup-.*\.tar\.gz$/.test(n));
    for (const n of stale) await fs.rm(join(this.cfg.tmpDir, n), { force: true }).catch(() => {});
    if (stale.length) log.warn('backup: removed stale staging files from tmp', { files: stale });
    return stale;
  }

  async runOnce(trigger = 'schedule') {
    if (!this.enabled) return { skipped: 'no backup bucket configured' };
    if (this.status.running) return { skipped: 'backup already running' };
    this.status.running = true;
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const objectUrl = joinObjectUrl(
      toObjectUrl(this.cfg.bucket),
      backupObjectName(this.slug, new Date(started)),
    );
    const tarState = { tar: null, warning: null };
    try {
      await this.sweepStaging();
      const dirs = await existingDirs(this.stateDir, this.cfg.include);
      if (!dirs.length) throw new Error(`no state trees to back up under ${this.stateDir}`);
      const spawnFn = () =>
        spawnTar(['-C', this.stateDir, '-czf', '-', '--warning=no-file-changed', ...dirs], {
          command: this.tarCommand,
        });
      const up = await this.objects.putStream(objectUrl, archiveChunks(spawnFn, tarState), {
        contentType: 'application/gzip',
        chunkBytes: this.cfg.chunkBytes,
      });
      const finishedAt = new Date().toISOString();
      const manifest = {
        slug: this.slug,
        object: up.url,
        bytes: up.bytes,
        sha256: up.sha256,
        trees: dirs,
        startedAt,
        finishedAt,
        trigger,
        ...(tarState.warning ? { warning: tarState.warning } : {}),
      };
      let manifestUri = null;
      try {
        const body = Buffer.from(JSON.stringify(manifest, null, 2));
        manifestUri = (
          await this.objects.put(objectUrl.replace(/\.tar\.gz$/, '.manifest.json'), body, {
            contentType: 'application/json',
          })
        ).url;
      } catch (err) {
        log.warn('backup manifest upload failed', { error: err.message, object: up.url });
      }
      const result = {
        object: up.url,
        manifest: manifestUri,
        bytes: up.bytes,
        sha256: up.sha256,
        trees: dirs,
        ...(tarState.warning ? { warning: tarState.warning } : {}),
      };
      this.status = {
        ...this.status,
        lastSuccessAt: finishedAt,
        lastObject: up.url,
        lastManifest: manifestUri,
        lastError: null,
        lastBytes: up.bytes,
        lastSha256: up.sha256,
      };
      log.info('backup uploaded', { ...result, ms: Date.now() - started, trigger });
      if (this.controlApi?.enabled) {
        this.controlApi
          .postAudit('sidecar.backup.completed', { ...result, trigger })
          .catch((err) => log.warn('backup audit failed', { error: err.message }));
      }
      return result;
    } catch (err) {
      tarState.tar?.proc.kill('SIGTERM');
      this.status = {
        ...this.status,
        lastError: { at: new Date().toISOString(), error: err.message },
      };
      log.error('backup failed', { error: err.message, trigger });
      if (this.controlApi?.enabled) {
        this.controlApi
          .postAudit('sidecar.backup.failed', { error: err.message, trigger })
          .catch(() => {});
      }
      throw err;
    } finally {
      this.status.running = false;
    }
  }
}
