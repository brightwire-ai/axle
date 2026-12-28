// `releases`: the artifact catalog (provision plan docs/plan/control-api-provision-plan.md 4.3).
// Rows are pack, service-image and chart digests. They arrive by one of three paths, chosen per hub by
// RELEASES_INGEST (`pubsub` | `github` | `both`; plan unit A7) plus the import path every hub has:
//
//   pubsub   one Pub/Sub *pull* subscription on the project's `cloud-builds` topic, read as control-api@ (no webhook,
//            no shared secret, no ingress). A row is accepted only from a SUCCESS build run by the Cloud Build
//            service account.
//   github   POST /api/releases/intake with a GitHub Actions OIDC token (ADR-008 (3) §34-37): the publish job of an
//            allowlisted workflow posts the release manifest (schemas/release-manifest.v1.json) it just pushed.
//   import   POST /api/releases/intake with the hub token or a `releases:write` token: tools/release/import-release.sh
//            --intake posts the manifest it imported into the customer registry, after verifying every signature.
//
// plus hub-token `manual-hub` records for artefacts nothing else emits. Provenance is graded:
//
//   trigger-main   buildTriggerId is a configured trigger for the kind and the branch is main
//   manual-submit  any other cloud-build@ build (a human `gcloud builds submit`; _REVISION is self-reported,
//                  `onMain` says whether that sha is reachable from main of the source repository)
//   workflow-main  an allowlisted workflow of a source repository, run on refs/heads/main
//   workflow-tag   the same, run on a v* tag
//   imported       a release imported into this hub's registry by digest, signatures verified by the importer;
//                  `source` keeps the upstream release version (import:<version>)
//   manual-hub     POST /api/releases with the hub token and a ticket
//
// Adoption is a request kind (pack-pin / image-pin, P0.7), never a write here. `GET /api/digest` stays the
// merged-PR practice digest; artefact digests live under /api/releases.

import { randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';

export const RELEASE_KINDS = Object.freeze(['pack', 'image', 'chart']);
export const PROVENANCES = Object.freeze([
  'trigger-main',
  'manual-submit',
  'workflow-main',
  'workflow-tag',
  'imported',
  'manual-hub',
]);
/** Grades a pin may take to any spoke (fleet.planPinChange); the others land on the canary only. */
export const MAIN_PROVENANCES = Object.freeze([
  'trigger-main',
  'workflow-main',
  'workflow-tag',
  'imported',
]);
/** Grades of a build of main itself (the tool-grant pack pin needs one: the merged packs PR, built). */
export const MAIN_BUILD_PROVENANCES = Object.freeze(['trigger-main', 'workflow-main']);
export const INGEST_MODES = Object.freeze(['pubsub', 'github', 'both']);
const WORKFLOW_GRADES = Object.freeze(['workflow-main', 'workflow-tag']);
export const CHANNELS = Object.freeze(['candidate', 'stable']);
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export const SHA_RE = /^[0-9a-f]{7,40}$/;
export const NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,120}$/;
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,80}$/;
const TERMINAL_FAILURES = new Set(['FAILURE', 'TIMEOUT', 'CANCELLED', 'INTERNAL_ERROR', 'EXPIRED']);
const COLUMNS = `id, kind, name, pack, version, digest, image, repo, git_sha AS "gitSha", build_id AS "buildId", trigger_id AS "triggerId",
              provenance, on_main AS "onMain", channel, source, recorded_by AS "recordedBy", ticket, build_finished_at AS "buildFinishedAt", created_at AS "createdAt"`;
const MANIFEST_COLUMNS = `id, version, manifest_digest AS "manifestDigest", commit_sha AS "commit", registry, repo, ref, workflow,
              run_id AS "runId", run_url AS "runUrl", provenance, source, recorded_by AS "recordedBy",
              images_count AS "imagesCount", charts_count AS "chartsCount", packs_count AS "packsCount",
              charts_json AS "charts", manifest_created_at AS "manifestCreatedAt", created_at AS "createdAt"`;

/** RELEASES_SOURCES: JSON {"pack": "owner/agent-packs", "image": "owner/axle", "chart": "owner/axle"}. */
export function parseReleasesSources(raw) {
  if (raw == null || raw === '') return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('RELEASES_SOURCES must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('RELEASES_SOURCES must be a JSON object');
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RELEASE_KINDS.includes(k))
      throw new Error(`RELEASES_SOURCES key ${k} is not one of ${RELEASE_KINDS.join(', ')}`);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(v)))
      throw new Error(`RELEASES_SOURCES.${k} must be owner/repo`);
    out[k] = String(v);
  }
  return out;
}

/** RELEASES_TRIGGERS: JSON {"pack": ["<trigger id>"], "image": ["<trigger id>", ...]} (a string is one id). */
export function parseReleasesTriggers(raw) {
  if (raw == null || raw === '') return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('RELEASES_TRIGGERS must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('RELEASES_TRIGGERS must be a JSON object');
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RELEASE_KINDS.includes(k))
      throw new Error(`RELEASES_TRIGGERS key ${k} is not one of ${RELEASE_KINDS.join(', ')}`);
    const list = (Array.isArray(v) ? v : [v])
      .map(String)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!list.every((id) => /^[A-Za-z0-9-]{8,80}$/.test(id)))
      throw new Error(`RELEASES_TRIGGERS.${k} entries must be trigger ids`);
    out[k] = list;
  }
  return out;
}

const WORKFLOW_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * RELEASES_WORKFLOWS: JSON {"image": ["build-images.yml"], "pack": ["<file>"]}: the workflow files of
 * RELEASES_SOURCES[kind] that POST /api/releases/build may dispatch at main (a string is one file). Replaces
 * RELEASES_TRIGGERS for the build route; the old name keeps the Cloud Build path for one release (deprecated).
 */
export function parseReleasesWorkflows(raw) {
  if (raw == null || raw === '') return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('RELEASES_WORKFLOWS must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('RELEASES_WORKFLOWS must be a JSON object');
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!RELEASE_KINDS.includes(k))
      throw new Error(`RELEASES_WORKFLOWS key ${k} is not one of ${RELEASE_KINDS.join(', ')}`);
    const list = (Array.isArray(v) ? v : [v])
      .map(String)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!list.every((f) => WORKFLOW_FILE_RE.test(f)))
      throw new Error(
        `RELEASES_WORKFLOWS.${k} entries must be workflow file names (build-images.yml)`,
      );
    out[k] = list;
  }
  return out;
}

/**
 * RELEASES_GITHUB_WORKFLOWS: comma-separated `owner/repo/.github/workflows/<file>` whose OIDC tokens the intake
 * accepts (the token's `job_workflow_ref` without its `@ref`; the ref is checked on its own).
 */
export function parseGithubWorkflows(raw) {
  const list = String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const w of list) {
    const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([^/@]+)$/.exec(w);
    if (!m || !WORKFLOW_FILE_RE.test(m[2]))
      throw new Error(
        `RELEASES_GITHUB_WORKFLOWS entry ${w} must be owner/repo/.github/workflows/<file>.yml`,
      );
  }
  return [...new Set(list)];
}

/** RELEASES_INGEST: pubsub (default) | github | both. */
export function parseReleasesIngest(raw) {
  const v = String(raw || 'pubsub')
    .trim()
    .toLowerCase();
  if (!INGEST_MODES.includes(v))
    throw new Error(`RELEASES_INGEST must be one of ${INGEST_MODES.join(', ')}`);
  return v;
}

const MANIFEST_VERSION_RE = /^(0\.0\.0-dev\.[0-9]{14}|v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const MANIFEST_REPOSITORY_RE = /^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)+$/;
const MANIFEST_NAME_RE =
  /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?(\/[a-z0-9]([a-z0-9._-]*[a-z0-9])?){0,3}$/;
const IMAGE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const MAX_MANIFEST_ENTRIES = 500;

/**
 * A release manifest (schemas/release-manifest.v1.json; plan unit A6) -> catalog candidates, or 400. Checks the
 * fields the catalog stores (the schema's patterns); signature and attestation refs are the importer's concern.
 * Every entry keeps its own commit (the manifest is cumulative), so `gitSha` is per row.
 */
export function parseManifest(m) {
  const bad = (msg) => new HttpError(400, `release manifest: ${msg}`);
  if (!m || typeof m !== 'object' || Array.isArray(m))
    throw bad('body must be the release manifest object');
  if (m.schemaVersion !== 1) throw bad('schemaVersion must be 1');
  if (!MANIFEST_VERSION_RE.test(String(m.version || ''))) throw bad('version invalid');
  if (!COMMIT_RE.test(String(m.commit || ''))) throw bad('commit must be 40 hex');
  const src = m.source;
  if (!src || typeof src !== 'object') throw bad('source is required');
  if (!REPO_RE.test(String(src.repository || '')))
    throw bad('source.repository must be owner/repo');
  if (!/^[0-9]{1,20}$/.test(String(src.runId || ''))) throw bad('source.runId must be digits');
  if (typeof src.ref !== 'string' || !src.ref || src.ref.length > 200)
    throw bad('source.ref is required');
  const registry = String(m.registry || '');
  if (!MANIFEST_REPOSITORY_RE.test(registry)) throw bad('registry must be <host>/<path>');
  for (const k of ['images', 'charts', 'packs'])
    if (!Array.isArray(m[k])) throw bad(`${k} must be an array`);
  if (m.images.length + m.charts.length + m.packs.length > MAX_MANIFEST_ENTRIES)
    throw bad(`more than ${MAX_MANIFEST_ENTRIES} entries`);
  const out = [];
  const entry = (kind, e, i) => {
    const where = `${kind}s[${i}]`;
    if (!e || typeof e !== 'object') throw bad(`${where} must be an object`);
    const name = String(e.name || '');
    if (!MANIFEST_NAME_RE.test(name) || name.length > 100) throw bad(`${where}.name invalid`);
    const repository = String(e.repository || '');
    if (!MANIFEST_REPOSITORY_RE.test(repository) || repository.length > 300)
      throw bad(`${where}.repository must be <host>/<path>`);
    if (!DIGEST_RE.test(String(e.digest || '')))
      throw bad(`${where}.digest must be sha256:<64 hex>`);
    if (!COMMIT_RE.test(String(e.commit || ''))) throw bad(`${where}.commit must be 40 hex`);
    let version;
    if (kind === 'image') {
      if (e.tag !== undefined && !IMAGE_TAG_RE.test(String(e.tag)))
        throw bad(`${where}.tag invalid`);
      version = e.tag !== undefined ? String(e.tag) : String(m.version);
    } else {
      if (!SEMVER_RE.test(String(e.version || ''))) throw bad(`${where}.version invalid`);
      version = String(e.version);
    }
    if (!NAME_RE.test(name)) throw bad(`${where}.name invalid`);
    out.push({
      kind,
      name,
      pack: kind === 'pack' ? name : null,
      version: VERSION_RE.test(version) ? version : null,
      digest: e.digest,
      image: `${repository}@${e.digest}`,
      repository,
      gitSha: e.commit,
    });
  };
  // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
  m.images.forEach((e, i) => entry('image', e, i));
  // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
  m.charts.forEach((e, i) => entry('chart', e, i));
  // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
  m.packs.forEach((e, i) => entry('pack', e, i));
  return {
    version: String(m.version),
    commit: m.commit,
    createdAt: typeof m.createdAt === 'string' ? m.createdAt : null,
    source: src,
    registry,
    entries: out,
  };
}

/**
 * `<host>/<path>[:tag][@digest]` -> { host, project, repository, path, tag, repoRef }; null when the first segment
 * is not a registry host or no path follows it. The ref contract shared with the release manifest (plan unit A6):
 *   Artifact Registry  <region>-docker.pkg.dev/<project>/<repository>/<path>   (project and repository fixed)
 *   any other registry <host>/<namespace...>/<path>                            (GHCR, ACR, registry:2, ...)
 * Elsewhere `path` starts at a `packs` segment when there is one (pack images), else it is the last segment;
 * `repository` is the namespace segment before it and `project` whatever lies between the host and that.
 */
export function parseImageRef(ref) {
  const s = String(ref || '');
  const noDigest = s.split('@')[0];
  const parts = noDigest.split('/');
  if (parts.length < 2 || parts.some((p) => !p)) return null;
  const host = parts[0];
  if (!host.includes('.') && !host.includes(':') && host !== 'localhost') return null;
  const last = parts[parts.length - 1];
  const tagIdx = last.lastIndexOf(':');
  const segs = [...parts.slice(1, -1), tagIdx > 0 ? last.slice(0, tagIdx) : last];
  const tag = tagIdx > 0 ? last.slice(tagIdx + 1) : null;
  let root;
  if (host.endsWith('-docker.pkg.dev')) {
    if (segs.length < 3) return null;
    root = 2;
  } else {
    const packs = segs.indexOf('packs');
    root = packs >= 0 ? packs : segs.length - 1;
  }
  const ns = segs.slice(0, root);
  const path = segs.slice(root).join('/');
  return {
    host,
    project: ns.length > 1 ? ns.slice(0, -1).join('/') : null,
    repository: ns.length ? ns[ns.length - 1] : null,
    path,
    tag,
    repoRef: [host, ...ns, path].join('/'),
  };
}

/**
 * Turn one Cloud Build resource (the Pub/Sub message body) into release candidates, or an
 * `{ ignored: reason, terminal }` record. Only SUCCESS builds run by `buildServiceAccount` count.
 */
export function parseBuild(build, { buildServiceAccount = '', sources = {}, triggers = {} } = {}) {
  if (!build || typeof build !== 'object')
    return { ignored: 'not a build resource', terminal: true };
  const status = String(build.status || '');
  if (status !== 'SUCCESS')
    return { ignored: `status ${status || 'unknown'}`, terminal: TERMINAL_FAILURES.has(status) };
  const sa = String(build.serviceAccount || '')
    .split('/')
    .pop();
  if (!buildServiceAccount || sa !== buildServiceAccount)
    return {
      ignored: `service account ${sa || 'unknown'} is not the build identity`,
      terminal: true,
    };
  const images = Array.isArray(build.results?.images) ? build.results.images : [];
  if (!images.length)
    return { ignored: 'no results.images (declare images: in cloudbuild.yaml)', terminal: true };
  const subs =
    build.substitutions && typeof build.substitutions === 'object' ? build.substitutions : {};
  const gitSha =
    [subs.COMMIT_SHA, subs._REVISION, subs.REVISION_ID]
      .map((x) => String(x || '').trim())
      .find((x) => SHA_RE.test(x)) || null;
  const branch = String(subs.BRANCH_NAME || '').trim() || null;
  const triggerId = build.buildTriggerId ? String(build.buildTriggerId) : null;
  const out = [];
  const seen = new Set();
  for (const img of images) {
    const digest = String(img.digest || '');
    const ref = parseImageRef(img.name);
    if (!DIGEST_RE.test(digest) || !ref) continue;
    const key = `${ref.repoRef}@${digest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const isPack = ref.path.startsWith('packs/') || Boolean(subs._PACK);
    const kind = isPack ? 'pack' : 'image';
    const name = isPack ? ref.path.replace(/^packs\//, '') : ref.path;
    if (!NAME_RE.test(name)) continue;
    const version = String(subs._TAG || ref.tag || '').trim() || null;
    // trigger-main needs the configured trigger AND BRANCH_NAME=main: a configured trigger run by hand against a
    // sha or a tag has no BRANCH_NAME and must not skip the main check (review of #258, finding 1).
    const provenance =
      triggerId && (triggers[kind] || []).includes(triggerId) && branch === 'main'
        ? 'trigger-main'
        : 'manual-submit';
    out.push({
      kind,
      name,
      pack: isPack ? String(subs._PACK || name) : null,
      version: version && VERSION_RE.test(version) ? version : null,
      digest,
      image: `${ref.repoRef}@${digest}`,
      repo: sources[kind] || null,
      gitSha,
      buildId: String(build.id || ''),
      triggerId,
      provenance,
      buildFinishedAt: build.finishTime || null,
    });
  }
  if (!out.length)
    return { ignored: 'no image with a sha256 digest in results.images', terminal: true };
  return { releases: out };
}

export class Releases {
  constructor({
    pool,
    audit,
    gcp = null,
    github = null,
    config = {},
    hubSlug = 'hub',
    now = Date.now,
  }) {
    this.pool = pool;
    this.audit = audit;
    this.gcp = gcp;
    this.github = github;
    this.config = {
      ingest: 'pubsub',
      subscription: '',
      buildServiceAccount: '',
      sources: {},
      triggers: {},
      workflows: {},
      githubWorkflows: [],
      maxMessages: 50,
      buildRatePerHour: 6,
      ...config,
    };
    this.buildCalls = new Map();
    this.hubSlug = hubSlug;
    this.now = now;
  }

  /**
   * Pub/Sub ingest runs only when RELEASES_INGEST names it, with a subscription name and the GCP client; the
   * catalog routes work regardless.
   */
  get ingestEnabled() {
    return this.config.ingest !== 'github' && Boolean(this.gcp && this.config.subscription);
  }

  /** GitHub Actions intake (POST /api/releases/intake with a workflow token) is accepted only in github / both. */
  get workflowIntakeEnabled() {
    return this.config.ingest === 'github' || this.config.ingest === 'both';
  }

  async find({ buildId, digest }) {
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM releases WHERE build_id = $1 AND digest = $2`,
      [buildId, digest],
    );
    return rows[0] || null;
  }

  /** A row of one of `provenances` for this kind, name and digest (the manifest is cumulative: one row per digest). */
  async findDigest({ kind, name, digest, provenances }) {
    const marks = provenances.map((_, i) => `$${i + 4}`).join(', ');
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM releases WHERE kind = $1 AND name = $2 AND digest = $3 AND provenance IN (${marks})`,
      [kind, name, digest, ...provenances],
    );
    return rows[0] || null;
  }

  async get(id) {
    const { rows } = await this.pool.query(`SELECT ${COLUMNS} FROM releases WHERE id = $1`, [id]);
    return rows[0] || null;
  }

  async list({ kind, name, pack, channel, provenance, limit = 50 } = {}) {
    const conds = [];
    const args = [];
    const add = (col, v, re) => {
      if (v === undefined || v === null || v === '') return;
      const s = String(v);
      if (re && !re.test(s)) throw new HttpError(400, `${col} filter invalid`);
      args.push(s);
      conds.push(`${col} = $${args.length}`);
    };
    if (kind !== undefined && kind !== null && kind !== '' && !RELEASE_KINDS.includes(String(kind)))
      throw new HttpError(400, `kind must be one of ${RELEASE_KINDS.join(', ')}`);
    add('kind', kind);
    add('name', name, NAME_RE);
    add('pack', pack, NAME_RE);
    if (
      channel !== undefined &&
      channel !== null &&
      channel !== '' &&
      !CHANNELS.includes(String(channel))
    )
      throw new HttpError(400, `channel must be one of ${CHANNELS.join(', ')}`);
    add('channel', channel);
    if (
      provenance !== undefined &&
      provenance !== null &&
      provenance !== '' &&
      !PROVENANCES.includes(String(provenance))
    )
      throw new HttpError(400, `provenance must be one of ${PROVENANCES.join(', ')}`);
    add('provenance', provenance);
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    args.push(n);
    const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM releases${where} ORDER BY created_at DESC LIMIT $${args.length}`,
      args,
    );
    return rows;
  }

  async findManifest({ version, provenance, runId }) {
    const { rows } = await this.pool.query(
      `SELECT ${MANIFEST_COLUMNS} FROM release_manifests WHERE version = $1 AND provenance = $2 AND run_id = $3`,
      [version, provenance, runId],
    );
    return rows[0] || null;
  }

  async recordManifestOnce(m, { provenance, source, recordedBy, runId, manifestDigest = null }) {
    if (manifestDigest !== null && !DIGEST_RE.test(String(manifestDigest))) {
      throw new HttpError(400, 'manifest digest must be sha256:<64 hex>');
    }
    const existing = await this.findManifest({ version: m.version, provenance, runId });
    if (existing) return null;
    const id = randomUUID();
    const imagesCount = m.entries.filter((e) => e.kind === 'image').length;
    const charts = m.entries
      .filter((e) => e.kind === 'chart')
      .map((e) => ({ name: e.name, version: e.version, digest: e.digest }));
    const packsCount = m.entries.filter((e) => e.kind === 'pack').length;
    const rawRunUrl = typeof m.source?.runUrl === 'string' ? m.source.runUrl.trim() : '';
    const runUrl = /^https:\/\/[^\s]{1,400}$/.test(rawRunUrl) ? rawRunUrl : null;
    const workflow =
      typeof m.source?.workflow === 'string' ? m.source.workflow.trim().slice(0, 300) : '';
    try {
      await this.pool.query(
        `INSERT INTO release_manifests (id, version, manifest_digest, commit_sha, registry, repo, ref, workflow, run_id, run_url, provenance, source, recorded_by, images_count, charts_count, packs_count, charts_json, manifest_created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [
          id,
          m.version,
          manifestDigest,
          m.commit,
          m.registry,
          m.source.repository,
          m.source.ref,
          workflow,
          runId,
          runUrl,
          provenance,
          source,
          recordedBy,
          imagesCount,
          charts.length,
          packsCount,
          JSON.stringify(charts),
          m.createdAt ?? null,
        ],
      );
      return this.findManifest({ version: m.version, provenance, runId });
    } catch (err) {
      if (err?.code === '23505') return null;
      throw err;
    }
  }

  async listManifests({ provenance, limit = 25 } = {}) {
    const conds = [];
    const args = [];
    if (provenance !== undefined && provenance !== null && provenance !== '') {
      const p = String(provenance);
      if (!PROVENANCES.includes(p)) {
        throw new HttpError(400, `provenance must be one of ${PROVENANCES.join(', ')}`);
      }
      args.push(p);
      conds.push(`provenance = $${args.length}`);
    }
    const n = Math.min(Math.max(Number(limit) || 25, 1), 100);
    args.push(n);
    const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT ${MANIFEST_COLUMNS} FROM release_manifests${where} ORDER BY created_at DESC LIMIT $${args.length}`,
      args,
    );
    return rows.map((r) => ({
      ...r,
      charts: Array.isArray(r.charts) ? r.charts : [],
    }));
  }

  /**
   * Look up one recorded release manifest by its concrete version (e.g. `0.0.0-dev.<ts>` or `vX.Y.Z`).
   * Used by AX9 `fleet-adopt-release` instead of `get(id)`, which queries individual artifact row UUIDs.
   */
  async getManifestByVersion(version) {
    const v = String(version || '').trim();
    if (!v) return null;
    const { rows } = await this.pool.query(
      `SELECT ${MANIFEST_COLUMNS} FROM release_manifests WHERE version = $1 ORDER BY created_at DESC LIMIT 1`,
      [v],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ...row,
      digest: row.manifestDigest || null,
      charts: Array.isArray(row.charts) ? row.charts : [],
    };
  }

  /**
   * Is `sha` on `main` of `repo`? true / false / null. null means unknown: no GitHub App, no repo or sha, an API
   * error, or a 404 the App cannot tell apart from "repo not installed" (then the repo is probed: reachable repo
   * plus unknown commit is a definite false; unreachable repo stays unknown, the fail-safe direction).
   */
  async onMain(repo, sha) {
    if (!this.github || !repo || !sha || typeof this.github.compareStatus !== 'function')
      return null;
    try {
      const status = await this.github.compareStatus(repo, 'main', sha);
      if (status === null) {
        if (typeof this.github.repoReachable !== 'function') return null;
        return (await this.github.repoReachable(repo)) ? false : null;
      }
      return status === 'identical' || status === 'behind';
    } catch (err) {
      log.warn('release main check failed', { repo, sha, error: err.message });
      return null;
    }
  }

  async insert(rel, { source, recordedBy, ticket = '' }) {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO releases (id, kind, name, pack, version, digest, image, repo, git_sha, build_id, trigger_id, provenance, on_main, channel, source, recorded_by, ticket, build_finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'candidate',$14,$15,$16,$17)`,
      [
        id,
        rel.kind,
        rel.name,
        rel.pack ?? null,
        rel.version ?? null,
        rel.digest,
        rel.image ?? null,
        rel.repo ?? null,
        rel.gitSha ?? null,
        rel.buildId ?? null,
        rel.triggerId ?? null,
        rel.provenance,
        rel.onMain ?? null,
        source,
        recordedBy,
        ticket,
        rel.buildFinishedAt ?? null,
      ],
    );
    await this.audit.append({
      slug: this.hubSlug,
      event: 'release.recorded',
      actor: recordedBy,
      subject: id,
      data: {
        kind: rel.kind,
        name: rel.name,
        pack: rel.pack ?? null,
        version: rel.version ?? null,
        digest: rel.digest,
        provenance: rel.provenance,
        onMain: rel.onMain ?? null,
        buildId: rel.buildId ?? null,
        repo: rel.repo ?? null,
        gitSha: rel.gitSha ?? null,
        source,
        ticket,
      },
    });
    return this.get(id);
  }

  /** One Cloud Build resource -> recorded rows (idempotent on build id + digest). */
  async recordBuild(build) {
    const parsed = parseBuild(build, this.config);
    if (parsed.ignored) {
      if (parsed.terminal) {
        await this.audit.append({
          slug: this.hubSlug,
          event: 'release.ignored',
          actor: 'cloud-build',
          subject: String(build?.id || ''),
          data: {
            reason: parsed.ignored,
            status: build?.status || null,
            buildId: build?.id || null,
          },
        });
      }
      return { recorded: [], ignored: parsed.ignored };
    }
    const recorded = [];
    for (const rel of parsed.releases) {
      if (await this.find({ buildId: rel.buildId, digest: rel.digest })) continue;
      rel.onMain =
        rel.provenance === 'trigger-main' ? true : await this.onMain(rel.repo, rel.gitSha);
      recorded.push(await this.insert(rel, { source: 'cloud-build', recordedBy: 'cloud-build' }));
    }
    return { recorded, ignored: null };
  }

  /**
   * Periodic: pull, record, ack. A message is acked right after it is handled (not one batch after fifty
   * GitHub compares, which could outlive the ack deadline). Poison messages (not JSON, ignored builds) are
   * acked so they never redeliver; a message whose recording threw (database or GitHub down) is left
   * unacked so Pub/Sub redelivers it, and `find` keeps that redelivery idempotent.
   */
  async poll() {
    if (!this.ingestEnabled) return { pulled: 0, recorded: 0, deferred: 0 };
    const msgs = await this.gcp.pullMessages(this.config.subscription, this.config.maxMessages);
    let recorded = 0;
    let deferred = 0;
    for (const m of msgs) {
      let build = null;
      try {
        build = JSON.parse(Buffer.from(m.data || '', 'base64').toString('utf8'));
      } catch {
        log.warn('release message is not JSON', { messageId: m.messageId });
        await this.gcp.acknowledge(this.config.subscription, [m.ackId]);
        continue;
      }
      try {
        const out = await this.recordBuild(build);
        recorded += out.recorded.length;
      } catch (err) {
        deferred++;
        log.error('release record failed; left for redelivery', {
          buildId: build?.id,
          error: err.message,
        });
        continue;
      }
      await this.gcp.acknowledge(this.config.subscription, [m.ackId]);
    }
    return { pulled: msgs.length, recorded, deferred };
  }

  /**
   * The claims of a verified GitHub Actions token -> { provenance, repository, runId, sha, ref, workflow }, or 403.
   * `repository` must be a RELEASES_SOURCES value, `job_workflow_ref` (without its @ref) a RELEASES_GITHUB_WORKFLOWS
   * entry, and `ref` refs/heads/main (workflow-main) or a v* tag (workflow-tag). Anything else is refused.
   */
  authorizeWorkflow(claims) {
    const refuse = (msg) => new HttpError(403, `workflow token refused: ${msg}`);
    const repository = String(claims?.repository || '');
    if (!Object.values(this.config.sources || {}).includes(repository))
      throw refuse(
        `repository ${repository || '(none)'} is not a release source (RELEASES_SOURCES)`,
      );
    const ref = String(claims.ref || '');
    let provenance;
    if (ref === 'refs/heads/main') provenance = 'workflow-main';
    else if (/^refs\/tags\/v[0-9A-Za-z._+-]{1,80}$/.test(ref)) provenance = 'workflow-tag';
    else throw refuse(`ref ${ref || '(none)'} is neither refs/heads/main nor a v* tag`);
    const jobWorkflow = String(claims.job_workflow_ref || '');
    const at = jobWorkflow.lastIndexOf('@');
    const workflow = at > 0 ? jobWorkflow.slice(0, at) : jobWorkflow;
    if (!workflow || !(this.config.githubWorkflows || []).includes(workflow))
      throw refuse(
        `job_workflow_ref ${jobWorkflow || '(none)'} is not allowlisted (RELEASES_GITHUB_WORKFLOWS)`,
      );
    const runId = String(claims.run_id || '');
    if (!/^[0-9]{1,20}$/.test(runId)) throw refuse('run_id missing');
    const sha = String(claims.sha || '');
    if (!COMMIT_RE.test(sha)) throw refuse('sha missing');
    return { provenance, repository, runId, sha, ref, workflow };
  }

  /** Insert one candidate unless it is already there; a concurrent insert of the same build+digest counts as present. */
  async recordOnce(rel, dedupe, meta) {
    if (await this.find({ buildId: rel.buildId, digest: rel.digest })) return null;
    if (
      await this.findDigest({
        kind: rel.kind,
        name: rel.name,
        digest: rel.digest,
        provenances: dedupe,
      })
    )
      return null;
    try {
      return await this.insert(rel, meta);
    } catch (err) {
      if (err?.code === '23505') return null;
      throw err;
    }
  }

  /**
   * POST /api/releases/intake from a workflow (plan unit A7): `claims` are verified (github-oidc.js), the body is the
   * release manifest the job just pushed. Rows: build_id = run id, trigger_id = the workflow, one per image, chart
   * and pack. Idempotent on build id + digest and, because each manifest repeats every earlier digest, on the
   * digest: an entry this hub already holds from an earlier run is not recorded again.
   */
  async intakeWorkflow(body, claims, { manifestDigest = null } = {}) {
    if (!this.workflowIntakeEnabled)
      throw new HttpError(
        403,
        `GitHub Actions intake is off on this hub (RELEASES_INGEST=${this.config.ingest})`,
      );
    const normalizedDigest =
      manifestDigest === undefined || manifestDigest === null || manifestDigest === ''
        ? null
        : String(manifestDigest).trim();
    if (normalizedDigest !== null && !DIGEST_RE.test(normalizedDigest)) {
      throw new HttpError(400, 'manifest digest must be sha256:<64 hex>');
    }
    const run = this.authorizeWorkflow(claims);
    const m = parseManifest(body);
    if (m.source.repository !== run.repository)
      throw new HttpError(
        403,
        `manifest source.repository ${m.source.repository} is not the token's repository ${run.repository}`,
      );
    if (String(m.source.runId) !== run.runId)
      throw new HttpError(
        403,
        `manifest source.runId ${m.source.runId} is not the token's run ${run.runId}`,
      );
    if (m.source.ref !== run.ref)
      throw new HttpError(
        403,
        `manifest source.ref ${m.source.ref} is not the token's ref ${run.ref}`,
      );
    if (m.commit !== run.sha)
      throw new HttpError(403, `manifest commit ${m.commit} is not the token's sha ${run.sha}`);
    const recordedBy = `github-actions:${run.repository}`;
    const recorded = [];
    let present = 0;
    for (const e of m.entries) {
      const rel = {
        ...e,
        repo: run.repository,
        buildId: run.runId,
        triggerId: run.workflow,
        provenance: run.provenance,
        buildFinishedAt: m.createdAt,
      };
      rel.onMain =
        run.provenance === 'workflow-main' ? true : await this.onMain(run.repository, e.gitSha);
      const row = await this.recordOnce(rel, WORKFLOW_GRADES, {
        source: 'github-actions',
        recordedBy,
      });
      if (row) recorded.push(row);
      else present++;
    }
    await this.recordManifestOnce(m, {
      provenance: run.provenance,
      source: 'github-actions',
      recordedBy,
      runId: run.runId,
      manifestDigest: normalizedDigest,
    });
    return {
      version: m.version,
      provenance: run.provenance,
      buildId: run.runId,
      recorded,
      present,
    };
  }

  /**
   * POST /api/releases/intake from the importer (hub token or `releases:write`): the manifest import-release.sh
   * imported, with refs rewritten to this hub's registry and `import` saying what was verified:
   *   import: { registry, from: "<dist>/releases@sha256:..", verified: true, verifiedAt }
   * Rows are graded `imported`; build_id is import:<upstream run id>, `source` import:<upstream version>, `repo`
   * and `gitSha` stay the upstream ones. onMain is true for a release built on refs/heads/main, else unknown (the
   * customer hub's GitHub App normally cannot read the upstream repository).
   */
  async intakeImported(body, principal) {
    const imp = body?.import;
    if (!imp || typeof imp !== 'object')
      throw new HttpError(
        400,
        'import is required ({registry, from, verified}); a workflow posts with its OIDC token',
      );
    if (imp.verified !== true)
      throw new HttpError(
        422,
        'import.verified must be true: only a release whose signatures verified in this registry is recorded',
      );
    const registry = String(imp.registry || '').replace(/\/$/, '');
    if (!MANIFEST_REPOSITORY_RE.test(registry))
      throw new HttpError(400, 'import.registry must be <host>/<path>');
    const from = String(imp.from || '');
    if (!/^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$/.test(from))
      throw new HttpError(400, 'import.from must be <dist>/releases@sha256:<64 hex>');
    const manifestDigest = from.slice(from.lastIndexOf('@') + 1);
    const m = parseManifest({ ...body, import: undefined });
    if (m.registry !== registry)
      throw new HttpError(
        400,
        `manifest registry ${m.registry} is not import.registry ${registry}`,
      );
    for (const e of m.entries) {
      if (!e.repository.startsWith(`${registry}/`))
        throw new HttpError(400, `${e.kind} ${e.name} is not under import.registry ${registry}`);
    }
    const actor = actorOf(principal);
    const onMain = m.source.ref === 'refs/heads/main' ? true : null;
    const recorded = [];
    let present = 0;
    for (const e of m.entries) {
      const rel = {
        ...e,
        repo: m.source.repository,
        buildId: `import:${m.source.runId}`,
        triggerId: null,
        provenance: 'imported',
        onMain,
        buildFinishedAt: m.createdAt,
      };
      const row = await this.recordOnce(rel, ['imported'], {
        source: `import:${m.version}`,
        recordedBy: actor,
        ticket: `import:${m.version}`,
      });
      if (row) recorded.push(row);
      else present++;
    }
    await this.recordManifestOnce(m, {
      provenance: 'imported',
      source: `import:${m.version}`,
      recordedBy: actor,
      runId: `import:${m.source.runId}`,
      manifestDigest,
    });
    await this.audit.append({
      slug: this.hubSlug,
      event: 'release.imported',
      actor,
      subject: m.version,
      data: {
        version: m.version,
        from,
        registry,
        runId: m.source.runId,
        repository: m.source.repository,
        recorded: recorded.length,
        present,
      },
    });
    return {
      version: m.version,
      provenance: 'imported',
      buildId: `import:${m.source.runId}`,
      recorded,
      present,
    };
  }

  static buildRateKey(principal) {
    if (principal.kind === 'hub-agent') return `hub-agent:${principal.persona || 'unknown'}`;
    return principal.kind;
  }

  /** One build per actor slot (RELEASES_BUILD_RATE_PER_HOUR), 429 when the hour is used up. */
  takeBuildSlot(principal) {
    const key = Releases.buildRateKey(principal);
    const now = this.now();
    const recent = (this.buildCalls.get(key) || []).filter((ts) => now - ts < 3600_000);
    if (recent.length >= this.config.buildRatePerHour)
      throw new HttpError(429, `build rate limit: ${this.config.buildRatePerHour} per hour`);
    recent.push(now);
    this.buildCalls.set(key, recent);
  }

  /**
   * POST /api/releases/build (ADR-008 (3), card HC11; plan unit A7): build one kind at the head of main, as the
   * Control API, never a command a persona runs. With RELEASES_WORKFLOWS[kind] set, an allowlisted workflow of
   * RELEASES_SOURCES[kind] is dispatched at main through the hub's GitHub App (`workflow_dispatch`); the release
   * then arrives graded workflow-main through the intake. Without it, the deprecated RELEASES_TRIGGERS path runs
   * an allowlisted Cloud Build trigger that itself builds `^main$` (graded trigger-main by the Pub/Sub ingest).
   * No ref, substitution, input or source override is accepted. Rate-limited per actor, audited.
   */
  async build(body, principal) {
    if (!body || typeof body !== 'object') throw new HttpError(400, 'body must be an object');
    for (const k of ['ref', 'branch', 'commit', 'substitutions', 'source', 'inputs', 'repo']) {
      if (body[k] !== undefined)
        throw new HttpError(400, `${k} is not accepted: builds run at the head of main only`);
    }
    const kind = body.kind === undefined ? 'image' : String(body.kind);
    if (!RELEASE_KINDS.includes(kind))
      throw new HttpError(400, `kind must be one of ${RELEASE_KINDS.join(', ')}`);
    const workflows = this.config.workflows?.[kind] || [];
    if (workflows.length) return this.dispatchBuild(kind, workflows, body, principal);
    if (!this.gcp) {
      if (!(this.config.triggers[kind] || []).length)
        throw new HttpError(
          409,
          `no workflows are configured for kind ${kind} (RELEASES_WORKFLOWS)`,
        );
      throw new HttpError(503, 'release builds need the GCP client');
    }
    const allowed = this.config.triggers[kind] || [];
    if (!allowed.length)
      throw new HttpError(
        409,
        `no workflows (RELEASES_WORKFLOWS) or triggers (RELEASES_TRIGGERS, deprecated) are configured for kind ${kind}`,
      );
    const trigger = String(body.trigger || '').trim();
    if (!/^[A-Za-z0-9-]{1,80}$/.test(trigger))
      throw new HttpError(400, 'trigger is required (trigger name or id)');
    const ticket = String(body.ticket || '').trim();
    if (!ticket || ticket.length > 120)
      throw new HttpError(400, 'ticket is required (<= 120 chars)');
    const reason = String(body.reason || '')
      .trim()
      .slice(0, 500);

    const t = await this.gcp.getTrigger(trigger);
    if (!t) throw new HttpError(404, `unknown trigger ${trigger}`);
    if (!allowed.includes(t.id))
      throw new HttpError(403, `trigger ${t.name || trigger} is not allowlisted for kind ${kind}`);
    if (t.disabled) throw new HttpError(409, `trigger ${t.name || t.id} is disabled`);
    const branch = t.github?.push?.branch ?? t.triggerTemplate?.branchName ?? null;
    if (branch !== '^main$')
      throw new HttpError(403, `trigger ${t.name || t.id} does not build ^main$`);

    const actor = actorOf(principal);
    this.takeBuildSlot(principal);

    const run = await this.gcp.runTrigger(t.id, 'main');
    await this.audit.append({
      slug: this.hubSlug,
      event: 'release.build.requested',
      actor,
      subject: t.id,
      data: {
        kind,
        trigger: t.name || null,
        triggerId: t.id,
        buildId: run.buildId,
        branch: 'main',
        ticket,
        reason,
      },
    });
    return {
      kind,
      triggerId: t.id,
      trigger: t.name || null,
      branch: 'main',
      buildId: run.buildId,
      logUrl: run.logUrl,
      status: 'QUEUED',
    };
  }

  /**
   * The workflow half of build(): `workflow` (default the first listed; `trigger` is read as an alias for one
   * release) must be in RELEASES_WORKFLOWS[kind]; `service` is the one dispatch input passed through (the
   * build-images.yml input; default `all` for images). 409 when this hub has no GitHub App token that may dispatch
   * workflows on the source repository (a customer hub: the MSP App has no write there, releases arrive by import).
   */
  async dispatchBuild(kind, workflows, body, principal) {
    const repo = this.config.sources?.[kind];
    if (!repo) throw new HttpError(409, `no source repository for kind ${kind} (RELEASES_SOURCES)`);
    const requested = body.workflow !== undefined ? body.workflow : body.trigger;
    const workflow = requested === undefined ? workflows[0] : String(requested).trim();
    if (!WORKFLOW_FILE_RE.test(workflow))
      throw new HttpError(400, 'workflow must be a workflow file name');
    if (!workflows.includes(workflow))
      throw new HttpError(403, `workflow ${workflow} is not allowlisted for kind ${kind}`);
    const service =
      body.service === undefined ? (kind === 'image' ? 'all' : null) : String(body.service).trim();
    if (
      service !== null &&
      !/^(all|[a-z0-9][a-z0-9_-]{0,40}(\/[a-z0-9][a-z0-9_-]{0,40})?)$/.test(service)
    )
      throw new HttpError(400, 'service must be a service key under services/ or all');
    const ticket = String(body.ticket || '').trim();
    if (!ticket || ticket.length > 120)
      throw new HttpError(400, 'ticket is required (<= 120 chars)');
    const reason = String(body.reason || '')
      .trim()
      .slice(0, 500);
    const noWrite = `this hub has no GitHub App token that may dispatch workflows on ${repo}: releases reach it by import (tools/release/import-release.sh --intake), not by build`;
    if (!this.github || typeof this.github.dispatchWorkflow !== 'function')
      throw new HttpError(409, noWrite);
    if (typeof this.github.installationPermissions === 'function') {
      const perms = await this.github.installationPermissions();
      if (perms?.actions !== 'write') throw new HttpError(409, noWrite);
    }

    const actor = actorOf(principal);
    this.takeBuildSlot(principal);
    let run;
    try {
      run = await this.github.dispatchWorkflow(
        repo,
        workflow,
        'main',
        service === null ? {} : { service },
      );
    } catch (err) {
      if (err.status === 403 || err.status === 404) throw new HttpError(409, noWrite);
      if (err.status === 422)
        throw new HttpError(
          409,
          `workflow ${workflow} on ${repo} refused the dispatch: ${err.message}`,
        );
      throw err;
    }
    const buildId = run?.runId ? String(run.runId) : null;
    await this.audit.append({
      slug: this.hubSlug,
      event: 'release.build.requested',
      actor,
      subject: workflow,
      data: {
        kind,
        trigger: workflow,
        triggerId: workflow,
        buildId,
        branch: 'main',
        ticket,
        reason,
      },
    });
    return {
      kind,
      triggerId: workflow,
      trigger: workflow,
      workflow,
      repo,
      branch: 'main',
      buildId,
      logUrl: run?.url || `https://github.com/${repo}/actions/workflows/${workflow}`,
      status: 'QUEUED',
    };
  }

  /** POST /api/releases (hub token): an artefact no build emits, with a ticket. */
  async recordManual(body, principal) {
    if (!body || typeof body !== 'object') throw new HttpError(400, 'body must be an object');
    const kind = String(body.kind || '');
    if (!RELEASE_KINDS.includes(kind))
      throw new HttpError(400, `kind must be one of ${RELEASE_KINDS.join(', ')}`);
    const name = String(body.name || '').trim();
    if (!NAME_RE.test(name)) throw new HttpError(400, 'name is required (lower-case path)');
    const version =
      body.version === undefined || body.version === null ? null : String(body.version).trim();
    if (version !== null && !VERSION_RE.test(version)) throw new HttpError(400, 'version invalid');
    const digest =
      body.digest === undefined || body.digest === null ? null : String(body.digest).trim();
    if (kind !== 'chart' && !DIGEST_RE.test(digest || ''))
      throw new HttpError(400, 'pack and image releases need digest sha256:<64 hex>');
    if (kind === 'chart' && !version) throw new HttpError(400, 'chart releases need version');
    if (digest !== null && !DIGEST_RE.test(digest))
      throw new HttpError(400, 'digest must be sha256:<64 hex>');
    const image =
      body.image === undefined || body.image === null ? null : String(body.image).trim();
    if (image !== null && (!parseImageRef(image) || image.length > 400))
      throw new HttpError(400, 'image must be a full registry reference');
    const gitSha =
      body.gitSha === undefined || body.gitSha === null ? null : String(body.gitSha).trim();
    if (gitSha !== null && !SHA_RE.test(gitSha))
      throw new HttpError(400, 'gitSha must be 7-40 hex');
    const ticket = String(body.ticket || '').trim();
    if (!ticket || ticket.length > 120)
      throw new HttpError(400, 'ticket is required (<= 120 chars)');
    const repo =
      body.repo === undefined || body.repo === null
        ? this.config.sources[kind] || null
        : String(body.repo);
    if (repo !== null && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
      throw new HttpError(400, 'repo must be owner/repo');
    const rel = {
      kind,
      name,
      pack: kind === 'pack' ? String(body.pack || name) : null,
      version,
      digest: digest || `chart:${version}`,
      image,
      repo,
      gitSha,
      buildId: null,
      triggerId: null,
      provenance: 'manual-hub',
      buildFinishedAt: null,
    };
    rel.onMain = await this.onMain(repo, gitSha);
    return this.insert(rel, { source: 'manual-hub', recordedBy: actorOf(principal), ticket });
  }
}
