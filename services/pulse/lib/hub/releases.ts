import { type HubClientOptions, type HubResult, hubClient } from './control-api';
import { normalizeAutoUpdatePolicy, type ReleaseAutoUpdatePolicy } from './release-adopt';
import { loadTestbedLeases, type TestbedLeaseStatus } from './testbed-leases';

/**
 * Hub Releases & GitHub read model (/admin/releases).
 *
 * Compares live Argo CD chart/image pins against signed releases from the Control API release catalog,
 * and loads the hub's fleet PRs, hub-filed platform issues (`from:<id>`), and recent `adopt-release`
 * workflow runs. Every section degrades independently with an inline notice; no tenant slugs or repo
 * names are hardcoded here.
 */

export interface ArgoSourceSummary {
  repoURL: string;
  chart?: string;
  path?: string;
  ref?: string;
  targetRevision: string;
  syncRevision: string | null;
}

export interface ArgoAppExtended {
  name: string;
  project?: string;
  destination?: { namespace?: string; name?: string };
  source?: { repoURL?: string; path?: string; targetRevision?: string; chart?: string };
  sources?: ArgoSourceSummary[];
  images?: string[];
  sync?: { status?: string; revision?: string | null };
  health?: { status?: string; message?: string | null };
  operation?: { phase?: string } | null;
}

export interface ReleaseRow {
  id: string;
  kind: 'pack' | 'image' | 'chart' | string;
  name: string;
  pack?: string | null;
  version?: string | null;
  digest?: string | null;
  image?: string | null;
  repo?: string | null;
  gitSha?: string | null;
  provenance?: string | null;
  onMain?: boolean | null;
  channel?: string | null;
  createdAt?: string | null;
}

export interface ReleaseManifestChart {
  name: string;
  version: string | null;
  digest: string;
}

export interface ReleaseManifestRow {
  id: string;
  version: string;
  manifestDigest: string | null;
  commit: string;
  registry: string;
  repo: string;
  ref: string;
  workflow: string;
  runId: string;
  runUrl: string | null;
  provenance: string;
  source: string;
  recordedBy: string;
  imagesCount: number;
  chartsCount: number;
  packsCount: number;
  charts: ReleaseManifestChart[];
  manifestCreatedAt: string | null;
  createdAt: string | null;
}

export interface AdoptWorkflowContext {
  configured: boolean;
  repo: string | null;
  workflow: string;
  ref: string;
  allowedInputs: string[];
  source?: 'allowlist' | 'implicit' | null;
  unavailableReason?: string | null;
}

export interface HubGitHubContext {
  fleetRepo: string | null;
  fleetUrl: string | null;
  platformRepo: string | null;
  platformUrl: string | null;
  issueFrom: string;
  adoptWorkflow: AdoptWorkflowContext;
}

interface ReposListResponse {
  org?: string | null;
  count?: number;
  repos?: { repo: string; name: string; url?: string | null; defaultBranch?: string | null }[];
  hubContext?: HubGitHubContext;
}

export interface FleetPullRow {
  repo: string;
  number: number;
  title: string;
  author: string | null;
  url: string | null;
  draft: boolean;
  headRef: string;
  headSha: string | null;
  baseRef: string;
  labels: string[];
  mergeClass: string | null;
  checksState: string | null;
  stale: boolean;
  isAdoptPr: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface HubIssueRow {
  number: number;
  title: string;
  state: string;
  url: string | null;
  labels: string[];
  author: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface WorkflowRunRow {
  id: number | null;
  runNumber: number | null;
  status: string | null;
  conclusion: string | null;
  event: string | null;
  headBranch: string | null;
  headSha: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
}

export type VersionDelta = 'up-to-date' | 'update-available' | 'ahead' | 'unknown';

export interface DeployedAppComparison {
  name: string;
  namespace: string;
  chart: string | null;
  deployedVersion: string | null;
  availableVersion: string | null;
  delta: VersionDelta;
  syncStatus: string;
  healthStatus: string;
  isHubWorkload: boolean;
}

export interface DeployedImageComparison {
  name: string;
  kind: 'image' | 'pack';
  deployedDigest: string;
  availableDigest: string;
  availableVersion: string | null;
  availableGitSha: string | null;
  delta: 'up-to-date' | 'update-available';
  apps: string[];
}

export interface HubReleasesModel {
  now: number;
  hubContext: HubResult<HubGitHubContext>;
  manifests: HubResult<ReleaseManifestRow[]>;
  releases: HubResult<ReleaseRow[]>;
  argo: HubResult<ArgoAppExtended[]>;
  deployedApps: DeployedAppComparison[];
  deployedImages: DeployedImageComparison[];
  updatesAvailableCount: number;
  fleetPulls: HubResult<FleetPullRow[]> | null;
  hubIssues: HubResult<HubIssueRow[]> | null;
  adoptRuns: HubResult<WorkflowRunRow[]> | null;
  autoUpdate: HubResult<ReleaseAutoUpdatePolicy> | null;
  testbedLeases?: HubResult<TestbedLeaseStatus> | null;
}

interface PodContainerSummary {
  name?: string;
  image?: string;
}

interface PodWithContainers {
  name?: string;
  containers?: PodContainerSummary[];
}

const DEV_TS_RE = /^v?0\.0\.0-dev\.(\d{8,20})$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const DIGEST_REF_RE = /^([a-z0-9.-]+(?::\d+)?\/[a-z0-9._/-]+)@(sha256:[0-9a-f]{64})$/i;

/**
 * Compare two Axle release/chart versions (`vX.Y.Z[-pre]` or `0.0.0-dev.<UTC timestamp>`).
 * Returns -1 when a < b, 0 when equal, 1 when a > b, or null when either is not a version string.
 */
export function compareReleaseVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): -1 | 0 | 1 | null {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();
  if (!sa || !sb) return null;
  const da = DEV_TS_RE.exec(sa);
  const db = DEV_TS_RE.exec(sb);
  if (da && db) {
    const xa = BigInt(da[1]);
    const xb = BigInt(db[1]);
    return xa === xb ? 0 : xa < xb ? -1 : 1;
  }
  const ma = SEMVER_RE.exec(sa);
  const mb = SEMVER_RE.exec(sb);
  if (!ma || !mb) return null;
  for (const idx of [1, 2, 3] as const) {
    const na = Number(ma[idx]);
    const nb = Number(mb[idx]);
    if (na !== nb) return na < nb ? -1 : 1;
  }
  const pa = ma[4] ?? '';
  const pb = mb[4] ?? '';
  if (pa === pb) return 0;
  if (!pa) return 1; // stable > prerelease
  if (!pb) return -1;
  return pa < pb ? -1 : 1;
}

/** Extract `{ kind, name, digest }` from a digest-pinned image reference, matching Control API parseImageRef. */
export function parseDeployedImageRef(
  ref: string,
): { kind: 'image' | 'pack'; name: string; digest: string } | null {
  const m = DIGEST_REF_RE.exec(ref.trim());
  if (!m) return null;
  const repoRef = m[1];
  const digest = m[2].toLowerCase();
  const parts = repoRef.split('/');
  if (parts.length < 2) return null;
  const host = parts[0];
  const segs = parts.slice(1);
  let root: number;
  if (host.endsWith('-docker.pkg.dev')) {
    if (segs.length < 3) return null;
    root = 2;
  } else {
    const packsIdx = segs.indexOf('packs');
    root = packsIdx >= 0 ? packsIdx : segs.length - 1;
  }
  const path = segs.slice(root).join('/');
  if (!path) return null;
  if (path.startsWith('packs/')) {
    return { kind: 'pack', name: path.slice('packs/'.length), digest };
  }
  return { kind: 'image', name: path, digest };
}

const HUB_APP_ORDER = ['hub', 'hub-agents', 'hub-chat', 'axle-platform', 'axle-argocd-bootstrap'];

function hubAppRank(name: string): number {
  const idx = HUB_APP_ORDER.indexOf(name);
  return idx >= 0 ? idx : HUB_APP_ORDER.length;
}

/** Pick the newest version per chart name from catalog rows and signed manifests. */
export function latestChartVersions(
  releases: readonly ReleaseRow[],
  manifests: readonly ReleaseManifestRow[],
): Map<string, string> {
  const latest = new Map<string, string>();
  const consider = (name: string | null | undefined, version: string | null | undefined) => {
    const n = String(name ?? '').trim();
    const v = String(version ?? '').trim();
    if (!n || !v) return;
    const prev = latest.get(n);
    if (!prev) {
      latest.set(n, v);
      return;
    }
    const cmp = compareReleaseVersions(v, prev);
    if (cmp !== null && cmp > 0) latest.set(n, v);
  };
  for (const r of releases) {
    if (r.kind === 'chart') consider(r.name, r.version);
  }
  for (const m of manifests) {
    for (const c of m.charts ?? []) consider(c.name, c.version);
  }
  return latest;
}

/** Build the Deployed vs. Available table rows for Argo CD Applications. */
export function buildDeployedAppComparisons(
  apps: readonly ArgoAppExtended[],
  releases: readonly ReleaseRow[],
  manifests: readonly ReleaseManifestRow[],
): DeployedAppComparison[] {
  const latestCharts = latestChartVersions(releases, manifests);
  return [...apps]
    .sort((a, b) => {
      const ra = hubAppRank(a.name);
      const rb = hubAppRank(b.name);
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    })
    .map((app) => {
      const chartSource =
        (Array.isArray(app.sources) ? app.sources.find((s) => Boolean(s?.chart)) : null) ??
        (app.source?.chart
          ? {
              repoURL: app.source.repoURL ?? '',
              chart: app.source.chart,
              targetRevision: app.source.targetRevision ?? '',
              syncRevision: app.sync?.revision ?? null,
            }
          : null);
      const chart = chartSource?.chart ?? null;
      const deployedVersion =
        (
          chartSource?.syncRevision ||
          chartSource?.targetRevision ||
          app.sync?.revision ||
          ''
        ).trim() || null;
      const availableVersion = chart ? (latestCharts.get(chart) ?? null) : null;
      let delta: VersionDelta = 'unknown';
      if (deployedVersion && availableVersion) {
        const cmp = compareReleaseVersions(deployedVersion, availableVersion);
        if (cmp === 0) delta = 'up-to-date';
        else if (cmp === -1) delta = 'update-available';
        else if (cmp === 1) delta = 'ahead';
      }
      return {
        name: app.name,
        namespace: app.destination?.namespace || app.destination?.name || '—',
        chart,
        deployedVersion,
        availableVersion,
        delta,
        syncStatus: app.sync?.status ?? 'Unknown',
        healthStatus: app.health?.status ?? 'Unknown',
        isHubWorkload: hubAppRank(app.name) < HUB_APP_ORDER.length,
      };
    });
}

/** Match deployed container image digests from Argo CD and hub pods against the release catalog. */
export function buildDeployedImageComparisons(
  apps: readonly ArgoAppExtended[],
  hubPods: readonly { namespace: string; pods: readonly PodWithContainers[] }[],
  releases: readonly ReleaseRow[],
): DeployedImageComparison[] {
  // Newest release row per kind+name (releases are already ordered newest-first by createdAt).
  const latestByKey = new Map<string, ReleaseRow>();
  for (const r of releases) {
    if ((r.kind !== 'image' && r.kind !== 'pack') || !r.digest) continue;
    const key = `${r.kind}:${r.name}`;
    if (!latestByKey.has(key)) latestByKey.set(key, r);
  }
  if (!latestByKey.size) return [];

  const deployed = new Map<
    string,
    { kind: 'image' | 'pack'; name: string; digest: string; apps: Set<string> }
  >();
  const addRef = (rawRef: string, sourceLabel: string) => {
    const parsed = parseDeployedImageRef(rawRef);
    if (!parsed) return;
    const catalogKey = `${parsed.kind}:${parsed.name}`;
    if (!latestByKey.has(catalogKey)) return;
    const rowKey = `${catalogKey}@${parsed.digest}`;
    let entry = deployed.get(rowKey);
    if (!entry) {
      entry = { kind: parsed.kind, name: parsed.name, digest: parsed.digest, apps: new Set() };
      deployed.set(rowKey, entry);
    }
    entry.apps.add(sourceLabel);
  };

  for (const app of apps) {
    for (const img of app.images ?? []) {
      if (typeof img === 'string') addRef(img, app.name);
    }
  }
  for (const ns of hubPods) {
    for (const pod of ns.pods) {
      for (const c of pod.containers ?? []) {
        if (typeof c?.image === 'string')
          addRef(c.image, `${ns.namespace}/${pod.name ?? c.name ?? 'pod'}`);
      }
    }
  }

  return [...deployed.values()]
    .flatMap((entry) => {
      const latest = latestByKey.get(`${entry.kind}:${entry.name}`);
      if (!latest?.digest) return [];
      const availableDigest = String(latest.digest).toLowerCase();
      return [
        {
          name: entry.name,
          kind: entry.kind,
          deployedDigest: entry.digest,
          availableDigest,
          availableVersion: latest.version ?? null,
          availableGitSha: latest.gitSha ?? null,
          delta:
            entry.digest === availableDigest
              ? ('up-to-date' as const)
              : ('update-available' as const),
          apps: [...entry.apps].sort(),
        },
      ];
    })
    .sort((a, b) => {
      if (a.delta !== b.delta) return a.delta === 'update-available' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

const malformed = (what: string) => ({
  ok: false as const,
  status: 502,
  notice: `Not available: the ${what} answer was malformed.`,
});

function normalizePulls(raw: unknown): FleetPullRow[] | null {
  const rows =
    raw && typeof raw === 'object' && Array.isArray((raw as { pulls?: unknown }).pulls)
      ? (raw as { pulls: Record<string, unknown>[] }).pulls
      : null;
  if (!rows) return null;
  return rows
    .filter((p) => p && typeof p === 'object' && typeof p.number === 'number')
    .map((p) => {
      const headRef = typeof p.headRef === 'string' ? p.headRef : '';
      const checks =
        p.checks && typeof p.checks === 'object' ? (p.checks as Record<string, unknown>) : null;
      return {
        repo: typeof p.repo === 'string' ? p.repo : '',
        number: p.number as number,
        title: typeof p.title === 'string' ? p.title.slice(0, 200) : '',
        author: typeof p.author === 'string' ? p.author : null,
        url: typeof p.url === 'string' ? p.url : null,
        draft: Boolean(p.draft),
        headRef,
        headSha:
          typeof p.headSha === 'string' && /^[0-9a-f]{40}$/i.test(p.headSha)
            ? p.headSha.toLowerCase()
            : null,
        baseRef: typeof p.baseRef === 'string' ? p.baseRef : 'main',
        labels: Array.isArray(p.labels)
          ? p.labels.filter((l): l is string => typeof l === 'string')
          : [],
        mergeClass: typeof p.mergeClass === 'string' ? p.mergeClass : null,
        checksState:
          typeof checks?.state === 'string'
            ? checks.state
            : typeof p.checksState === 'string'
              ? p.checksState
              : null,
        stale: Boolean(p.stale),
        isAdoptPr: headRef.startsWith('release/'),
        createdAt: typeof p.createdAt === 'string' ? p.createdAt : null,
        updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : null,
      };
    })
    .sort((a, b) => {
      if (a.isAdoptPr !== b.isAdoptPr) return a.isAdoptPr ? -1 : 1;
      return (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0);
    });
}

function normalizeIssues(raw: unknown): HubIssueRow[] | null {
  const rows =
    raw && typeof raw === 'object' && Array.isArray((raw as { issues?: unknown }).issues)
      ? (raw as { issues: Record<string, unknown>[] }).issues
      : null;
  if (!rows) return null;
  return rows
    .filter((i) => i && typeof i === 'object' && typeof i.number === 'number')
    .map((i) => ({
      number: i.number as number,
      title: typeof i.title === 'string' ? i.title.slice(0, 200) : '',
      state: typeof i.state === 'string' ? i.state : 'open',
      url: typeof i.url === 'string' ? i.url : null,
      labels: Array.isArray(i.labels)
        ? i.labels.filter((l): l is string => typeof l === 'string')
        : [],
      author: typeof i.author === 'string' ? i.author : null,
      createdAt: typeof i.createdAt === 'string' ? i.createdAt : null,
      updatedAt: typeof i.updatedAt === 'string' ? i.updatedAt : null,
    }))
    .sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0));
}

export async function loadHubReleases(opts: HubClientOptions = {}): Promise<HubReleasesModel> {
  const client = hubClient(opts);
  const hasHuman = Boolean((opts.humanToken ?? '').trim());

  const [reposRes, manifestsRes, releasesRes, argoRes, hubPodsRes, platformPodsRes] =
    await Promise.all([
      client.read<ReposListResponse>('/api/repos', { scope: 'repos:read' }),
      client.read<ReleaseManifestRow[]>('/api/releases/manifests?limit=25', {
        scope: 'releases:read',
      }),
      client.read<ReleaseRow[]>('/api/releases?limit=200', { scope: 'releases:read' }),
      client.read<{ applications?: ArgoAppExtended[] }>('/api/diagnostics/argocd/applications', {
        scope: 'diagnostics:read',
      }),
      client.read<{ pods?: PodWithContainers[] }>('/api/diagnostics/namespaces/hub/pods', {
        scope: 'diagnostics:read',
      }),
      client.read<{ pods?: PodWithContainers[] }>('/api/diagnostics/namespaces/platform/pods', {
        scope: 'diagnostics:read',
      }),
    ]);

  const hubContext: HubResult<HubGitHubContext> = !reposRes.ok
    ? reposRes
    : reposRes.data?.hubContext
      ? { ok: true, data: reposRes.data.hubContext }
      : {
          ok: true,
          data: {
            fleetRepo: null,
            fleetUrl: null,
            platformRepo: null,
            platformUrl: null,
            issueFrom: 'hub',
            adoptWorkflow: {
              configured: false,
              repo: null,
              workflow: 'adopt-release.yml',
              ref: 'main',
              allowedInputs: [],
              unavailableReason: 'no-fleet',
            },
          },
        };

  const ctx = hubContext.ok ? hubContext.data : null;

  const [pullsRaw, issuesRaw, runsRaw, autoUpdateRaw, testbedLeases] = await Promise.all([
    ctx?.fleetRepo
      ? client.read<unknown>(
          `/api/repos/pulls-overview?repo=${encodeURIComponent(ctx.fleetRepo)}`,
          { scope: 'repos:read' },
        )
      : Promise.resolve(null),
    ctx?.platformRepo && ctx.issueFrom
      ? client.read<unknown>(
          `/api/repos/${encodeURIComponent(ctx.platformRepo)}/issues?state=open&from=${encodeURIComponent(ctx.issueFrom)}&per_page=25`,
          { scope: 'repos:read' },
        )
      : Promise.resolve(null),
    ctx?.adoptWorkflow.configured && ctx.adoptWorkflow.repo && hasHuman
      ? client.read<{ runs?: WorkflowRunRow[] }>('/api/hub/releases/adopt-runs?limit=10', {
          scope: 'releases:adopt',
        })
      : Promise.resolve(null),
    hasHuman
      ? client.read<unknown>('/api/hub/releases/auto-update', { scope: 'releases:adopt' })
      : Promise.resolve(null),
    hasHuman ? loadTestbedLeases(opts) : Promise.resolve(null),
  ]);

  const manifests: HubResult<ReleaseManifestRow[]> =
    manifestsRes.ok && !Array.isArray(manifestsRes.data)
      ? malformed('release manifests')
      : manifestsRes;
  const releases: HubResult<ReleaseRow[]> =
    releasesRes.ok && !Array.isArray(releasesRes.data) ? malformed('releases') : releasesRes;
  const argo: HubResult<ArgoAppExtended[]> = !argoRes.ok
    ? argoRes
    : Array.isArray(argoRes.data?.applications)
      ? { ok: true, data: argoRes.data.applications }
      : malformed('Argo applications');

  const fleetPulls: HubResult<FleetPullRow[]> | null = !pullsRaw
    ? null
    : !pullsRaw.ok
      ? pullsRaw
      : (() => {
          const norm = normalizePulls(pullsRaw.data);
          return norm ? { ok: true, data: norm } : malformed('fleet pull requests');
        })();

  const hubIssues: HubResult<HubIssueRow[]> | null = !issuesRaw
    ? null
    : !issuesRaw.ok
      ? issuesRaw
      : (() => {
          const norm = normalizeIssues(issuesRaw.data);
          return norm ? { ok: true, data: norm } : malformed('platform issues');
        })();

  const adoptRuns: HubResult<WorkflowRunRow[]> | null = !runsRaw
    ? null
    : !runsRaw.ok
      ? runsRaw
      : Array.isArray(runsRaw.data?.runs)
        ? { ok: true, data: runsRaw.data.runs }
        : malformed('workflow runs');

  const autoUpdate: HubResult<ReleaseAutoUpdatePolicy> | null = !autoUpdateRaw
    ? null
    : !autoUpdateRaw.ok
      ? autoUpdateRaw
      : (() => {
          const norm = normalizeAutoUpdatePolicy(autoUpdateRaw.data);
          return norm ? { ok: true, data: norm } : malformed('auto-update policy');
        })();

  const argoList = argo.ok ? argo.data : [];
  const releaseList = releases.ok ? releases.data : [];
  const manifestList = manifests.ok ? manifests.data : [];
  const hubPodGroups = [
    {
      namespace: 'hub',
      pods: hubPodsRes.ok && Array.isArray(hubPodsRes.data?.pods) ? hubPodsRes.data.pods : [],
    },
    {
      namespace: 'platform',
      pods:
        platformPodsRes.ok && Array.isArray(platformPodsRes.data?.pods)
          ? platformPodsRes.data.pods
          : [],
    },
  ];

  const deployedApps = buildDeployedAppComparisons(argoList, releaseList, manifestList);
  const deployedImages = buildDeployedImageComparisons(argoList, hubPodGroups, releaseList);
  const updatesAvailableCount =
    deployedApps.filter((a) => a.delta === 'update-available').length +
    deployedImages.filter((i) => i.delta === 'update-available').length;

  return {
    now: Date.now(),
    hubContext,
    manifests,
    releases,
    argo,
    deployedApps,
    deployedImages,
    updatesAvailableCount,
    fleetPulls,
    hubIssues,
    adoptRuns,
    autoUpdate,
    testbedLeases,
  };
}
