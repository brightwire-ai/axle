import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { agentLivenessResult } from './agent-liveness.js';
import { Backup } from './backup.js';
import { writeBootPhase } from './bootstamp.js';
import { codingTurnRoute, verifyRunnerWithControlApi } from './coding-turn.js';
import { loadConfig } from './config.js';
import { ControlApiClient } from './controlapi.js';
import { ControlApiProxy, readBodyCapped } from './controlproxy.js';
import { cronMatches, minuteKey, parseCron } from './cron.js';
import { DirectiveLoop } from './directives.js';
import { Gateway, GatewayRpc } from './gateway.js';
import { createHandlers } from './handlers.js';
import { diffHashes, hashLayers } from './hash.js';
import { HubChatTurn } from './hubchat-turn.js';
import { createIdentity } from './identity.js';
import { ActivitySampler, createIdleSamplerProbe, idleStatusResponse } from './idle.js';
import { imageArtifact } from './image-artifact.js';
import { KubeClient } from './k8s.js';
import { log } from './log.js';
import { McpProxy, PersonaJwtCache, TenantJwtRotator } from './mcpjwt.js';
import { MemorySearch } from './memorysearch.js';
import { createModelAuthLane, ModelAuthReporter } from './modelauth.js';
import { ModelChainReconciler } from './modelchain.js';
import { createObjects } from './objects/objects.js';
import { observeOpenclawVersion } from './openclaw-version.js';
import {
  gatewayAdmissionProbe,
  holdOverlayWritesWhileGatewayAdmits,
  setOverlayAdmissionGate,
} from './overlay-admission.js';
import { RagStatus } from './ragstatus.js';
import { Renderer } from './render.js';
import { reconcileSpecialists } from './specialists.js';
import { buildTelemetryBody, TelemetryLoop } from './telemetry-loop.js';
import { scanTemplates, websiteModuleInstructions } from './templates.js';
import { TurnTokenStore } from './turn-tokens.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function timeoutMsFromEnv(name, dflt) {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

async function main() {
  const cfg = loadConfig();
  const namespace = cfg.pod.namespace || readFileSync(cfg.k8s.namespacePath, 'utf8').trim();
  const kube = new KubeClient({
    apiServer: cfg.k8s.apiServer,
    tokenPath: cfg.k8s.tokenPath,
    namespace,
  });
  const controlApi = new ControlApiClient({
    baseUrl: cfg.controlApiUrl,
    token: cfg.controlApiToken,
    slug: cfg.slug,
  });
  const rpc = new GatewayRpc({
    url: cfg.gatewayUrl,
    token: cfg.gatewayToken,
    clientVersion: `sidecar/${cfg.packVersion || 'dev'}`,
    stateDir: cfg.stateDir,
    gatewayVersionFile: cfg.gatewayVersionFile,
  });
  const gateway = new Gateway({
    url: cfg.gatewayUrl,
    processMatch: cfg.restart.processMatch,
    rpc: rpc.enabled ? rpc : null,
  });
  rpc.findGatewayPid = () => gateway.findPid();
  // Cloud identity (identity.js): the tenant GSA through STS on GCP, Entra Workload Identity on Azure.
  let identity = null;
  try {
    identity = createIdentity({ cloud: cfg.cloud, gcpCredentialsPath: cfg.gcpCredentialsPath });
  } catch (err) {
    log.warn('cloud identity unavailable', { error: err.message });
  }

  const state = {
    baselineHashes: null,
    expectedHashes: null,
    lastHashes: null,
    drift: null,
    paused: false,
    pausedBy: null,
    lastRestart: null,
    lastTelemetryAt: null,
    lastTelemetryError: null,
  };
  // Object storage (objects/objects.js, plan unit A3): Cloud Storage or Blob by the backup prefix's URL scheme.
  const objects = identity
    ? createObjects({
        token: (scope) => identity.token(scope),
        blobEndpoint: cfg.cloud.azure.blobEndpoint || undefined,
      })
    : null;
  const backup = objects ? new Backup({ config: cfg, objects, controlApi, slug: cfg.slug }) : null;
  // Tenant MCP JWT: hourly rotation into the shared tokens tree plus a loopback
  // proxy that injects it (see mcpjwt.js for why OpenClaw cannot re-read it).
  const mcpJwt =
    cfg.mcp.jwtEnabled && controlApi.enabled
      ? new TenantJwtRotator({
          controlApi,
          tokensDir: cfg.tokensDir,
          refreshSeconds: cfg.mcp.refreshSeconds,
        })
      : null;
  const personaJwtCache =
    cfg.mcp.jwtEnabled && cfg.mcp.personaJwtEnabled && controlApi.enabled
      ? new PersonaJwtCache({ controlApi })
      : null;
  const turnTokens = new TurnTokenStore();
  turnTokens.start();
  const mcpProxy =
    mcpJwt && cfg.mcp.proxyPort > 0 && cfg.mcp.governedGatewayUrl
      ? new McpProxy({
          port: cfg.mcp.proxyPort,
          upstream: cfg.mcp.governedGatewayUrl,
          tokenSource: () => mcpJwt.token(),
          personaJwtCache,
          personaJwtEnabled: cfg.mcp.personaJwtEnabled,
          slug: cfg.slug,
          turnTokens,
        })
      : null;
  // Loopback Control API proxy for the gateway's personas (spoke wiki upkeep): the tenant's own
  // runners/reviews/requests tree only; the gateway container never sees the token (controlproxy.js).
  const controlProxy =
    cfg.controlProxy.enabled && controlApi.enabled
      ? new ControlApiProxy({
          baseUrl: cfg.controlApiUrl,
          token: cfg.controlApiToken,
          slug: cfg.slug,
          resources: cfg.controlProxy.resources,
          dispatchGrants: cfg.controlProxy.dispatchGrants,
          disableLegacyGithub: cfg.controlProxy.disableLegacyGithub,
        })
      : null;
  const ragStatus = new RagStatus({
    url: cfg.rag.statusUrl,
    token: cfg.rag.token,
    timeoutMs: cfg.rag.timeoutMs,
  });
  // Page renders for the Control API's site render tool (render.js): the pod's browser over CDP, dev site
  // in-cluster, production over the public host. Reachable only by the Control API (sidecar-ingress netpol).
  const renderer = new Renderer({ cdpUrl: cfg.browser.cdpUrl, namespace });
  // Hub admin assistant memory search (memorysearch.js): read-only, wing fixed, Control API caller only.
  const memorySearch = new MemorySearch(cfg.memory);
  // Hub Chat -> Hub Agent streaming turns (hubchat-turn.js): hub mode only, opt-in, Control API caller only.
  const hubChatTurn = new HubChatTurn({
    enabled: cfg.hubChat.enabled,
    slug: cfg.slug,
    rpc: rpc.enabled ? rpc : null,
    turnTokens,
    maxTimeoutSeconds: cfg.hubChat.maxTimeoutSeconds,
    graceSeconds: cfg.hubChat.graceSeconds,
  });
  const idleSampler = new ActivitySampler();
  const handlers = createHandlers({
    config: cfg,
    gateway,
    kube,
    state,
    backup,
    controlApi,
    mcpJwt,
    controlProxy,
    idleSampler,
  });
  const directives = new DirectiveLoop({
    kube,
    controlApi,
    config: { ...cfg, pod: cfg.pod },
    handlers,
  });
  // Model-auth lane + status reporter (Model sign-ins MS02): concurrent with the serial lane above.
  // Subscription model chains (MS10): reconciled on every status tick, applied to the overlay while idle.
  const modelChain = cfg.modelAuth.enabled
    ? new ModelChainReconciler({
        rpc,
        gateway,
        controlApi,
        overlayDir: cfg.overlayDir,
        baseDir: cfg.layers.base,
        ...cfg.modelAuth.autoChain,
      })
    : null;
  const modelAuthReporter = cfg.modelAuth.enabled
    ? new ModelAuthReporter({
        rpc,
        controlApi,
        chainer: modelChain,
        egressProxyUrl: cfg.modelAuth.egressProxyUrl,
        intervalSeconds: cfg.modelAuth.statusSeconds,
      })
    : null;
  const modelAuthLane = cfg.modelAuth.enabled
    ? createModelAuthLane({
        kube,
        controlApi,
        config: { ...cfg, pod: cfg.pod },
        rpc,
        reporter: modelAuthReporter,
      })
    : null;

  // Boot baseline: the operator layer as verified by init-verify-pack at pod start.
  const first = await hashLayers(cfg.layers);
  state.baselineHashes = first.hashes;
  state.lastHashes = first.hashes;
  log.info('sidecar starting', {
    slug: cfg.slug,
    profile: cfg.profile,
    packVersion: cfg.packVersion,
    namespace,
    restartMode: cfg.restart.mode,
    controlApi: controlApi.enabled ? cfg.controlApiUrl : 'disabled (no token)',
    backupBucket: cfg.backup.bucket || null,
    identity: identity?.describe() || null,
    modelAuth: modelAuthLane ? cfg.modelAuth.directiveAnnotation : null,
    layers: first.files,
    gatewayRpc: rpc.enabled,
    render: renderer.enabled ? cfg.browser.cdpUrl : null,
    mcpJwt: Boolean(mcpJwt),
    personaJwt: Boolean(personaJwtCache),
    mcpProxy: mcpProxy ? cfg.mcp.proxyPort : null,
    controlProxy: controlProxy ? cfg.controlProxy.resources : null,
    ragStatus: ragStatus.enabled ? cfg.rag.statusUrl : null,
  });

  function observeRuntime(health = null) {
    return observeOpenclawVersion({
      gateway,
      health,
      versionFile: cfg.gatewayVersionFile,
      chartVersion: cfg.chartOpenclawVersion,
      supportedRange: cfg.supportedOpenclawRange,
    });
  }

  // (b) hash check + telemetry
  async function collectTelemetry() {
    const { hashes, files } = await hashLayers(cfg.layers);
    state.lastHashes = hashes;
    if (controlApi.enabled) {
      try {
        state.expectedHashes = await controlApi.getExpectedHashes();
      } catch (err) {
        log.warn('expected hashes fetch failed', { error: err.message });
      }
    }
    const baselineMismatch = diffHashes(state.baselineHashes, hashes);
    const expectedMismatch = diffHashes(state.expectedHashes, hashes);
    const drift = baselineMismatch.length > 0 || expectedMismatch.length > 0;
    if (drift !== state.drift)
      log.warn('drift status changed', { drift, baselineMismatch, expectedMismatch });
    state.drift = drift;
    const h = await gateway.health();
    const runtime = await observeRuntime(h);
    const documents = await ragStatus.documents();
    // Runtime specialist template catalog from the mounted pack (templates.js): bounded, never throws.
    const specialistTemplates = await scanTemplates(cfg.layers.skills);
    return buildTelemetryBody({
      cfg,
      health: h,
      runtime,
      drift,
      hashes,
      files,
      baselineMismatch,
      expectedMismatch,
      state,
      backup,
      mcpJwt,
      directives,
      modelAuthLane,
      modelAuthReporter,
      documents,
      specialistTemplates,
    });
  }

  async function postTelemetry(body) {
    if (!controlApi.enabled) return true;
    try {
      await controlApi.postTelemetry(body);
      state.lastTelemetryAt = new Date().toISOString();
      state.lastTelemetryError = null;
      if (cfg.websiteModuleEnabled) {
        try {
          const instructions = await websiteModuleInstructions(cfg.layers.skills);
          state.websiteModule = await controlApi.call(
            'POST',
            `/api/tenants/${cfg.slug}/module-specialists/site`,
            { instructions },
          );
        } catch (err) {
          state.websiteModule = { status: 'blocked', httpStatus: err.status || null };
          log.warn('website module specialist not ready', {
            status: err.status,
            error: err.message,
          });
        }
      }
      return true;
    } catch (err) {
      state.lastTelemetryError = { at: new Date().toISOString(), error: err.message };
      log.warn('telemetry post failed', { error: err.message, status: err.status });
      return false;
    }
  }

  // (c) backups on schedule
  const schedule = parseCron(cfg.backup.schedule);
  let lastRunMinute = null;
  async function backupTick() {
    if (!backup?.enabled) return;
    const now = new Date();
    const key = minuteKey(now);
    if (key === lastRunMinute || !cronMatches(schedule, now)) return;
    lastRunMinute = key;
    await backup.runOnce('schedule').catch(() => {});
  }

  // Status surface (no secrets). /healthz: process up; /readyz: the boot baseline
  // has been hashed. Pod readiness gates the gateway Service too, so the
  // sidecar must never take the gateway offline because the hub or the API
  // server is unreachable: channel health is reported in /status and telemetry.
  const sendOn = (req, res, code, body) => {
    if (res.headersSent || res.writableEnded) return;
    const data = JSON.stringify(body);
    const headers = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(data),
      'cache-control': 'no-store',
    };
    if (code === 413) headers.connection = 'close';
    res.writeHead(code, headers);
    res.end(data);
    if (code === 413) {
      const close = () => {
        if (!req.destroyed) req.destroy();
      };
      if (res.writableFinished) close();
      else res.once('finish', close);
    }
  };
  const handleRequest = async (req, res) => {
    const send = (code, body) => sendOn(req, res, code, body);
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return send(400, { error: 'bad request target' });
    }
    if (url.pathname === '/healthz') return send(200, { ok: true });
    if (url.pathname === '/idle-status' && (req.method === 'GET' || req.method === 'HEAD')) {
      // Loopback only: the gateway container's preStop reads this. Not a cluster route.
      const out = await idleStatusResponse({
        remoteAddress: req.socket.remoteAddress,
        method: 'GET',
        gateway,
        sampler: idleSampler,
      });
      return send(out.status, out.body);
    }
    if (url.pathname === '/agent-liveness' && req.method === 'GET') {
      // State-database read for the control-api heartbeat. No session contents, no model turn.
      const out = await agentLivenessResult(rpc, url.searchParams.get('agent') || 'main');
      return send(out.status, out.body);
    }
    if (url.pathname === '/readyz')
      return send(state.baselineHashes ? 200 : 503, {
        ready: Boolean(state.baselineHashes),
        directiveChannel: directives.lastPollOk ? 'ok' : 'unreachable',
        lastPollError: directives.lastPollError,
      });
    if (url.pathname === '/status') {
      const runtime = await observeRuntime();
      return send(200, {
        slug: cfg.slug,
        // Older sidecars omit this. The Control API treats a missing field as
        // no /coding-turn support, so a claim stays on the LiteLLM coder alias.
        codingTurn: true,
        profile: cfg.profile,
        packVersion: cfg.packVersion,
        openclawVersion: runtime.observedVersion,
        observedOpenclawVersion: runtime.observedVersion,
        chartOpenclawVersion: runtime.chartVersion || '',
        openclawVersionSource: runtime.source,
        openclawRuntime: runtime,
        pod: cfg.pod.name,
        paused: state.paused,
        drift: state.drift,
        hashes: state.lastHashes,
        expectedHashes: state.expectedHashes,
        baselineHashes: state.baselineHashes,
        directives: {
          current: directives.current,
          history: directives.history,
          lastPollOk: directives.lastPollOk,
          lastPollError: directives.lastPollError,
        },
        modelAuth: modelAuthLane
          ? {
              current: modelAuthLane.current,
              history: modelAuthLane.history,
              lastPollOk: modelAuthLane.lastPollOk,
              lastPollError: modelAuthLane.lastPollError,
              status: modelAuthReporter.last,
              statusError: modelAuthReporter.lastError,
              chain: modelChain
                ? { enabled: modelChain.enabled, last: modelChain.last }
                : { enabled: false },
            }
          : { enabled: false },
        websiteModule: cfg.websiteModuleEnabled
          ? state.websiteModule || { status: 'waiting' }
          : { status: 'disabled' },
        telemetry: {
          lastAt: state.lastTelemetryAt,
          lastError: state.lastTelemetryError,
          controlApi: controlApi.enabled,
        },
        backup: backup
          ? { enabled: backup.enabled, schedule: cfg.backup.schedule, ...backup.status }
          : { enabled: false },
        restart: { mode: cfg.restart.mode, last: state.lastRestart },
        mcpJwt: mcpJwt ? mcpJwt.status : { enabled: false },
        personaJwt: personaJwtCache ? personaJwtCache.status : { enabled: false },
        mcpProxy: mcpProxy
          ? { port: cfg.mcp.proxyPort, upstream: cfg.mcp.governedGatewayUrl, ...mcpProxy.stats }
          : null,
        controlProxy: controlProxy
          ? {
              resources: controlProxy.resources,
              disableLegacyGithub: controlProxy.disableLegacyGithub,
              ...controlProxy.stats,
            }
          : { enabled: false },
        render: { enabled: renderer.enabled, ...renderer.stats },
        memorySearch: {
          enabled: memorySearch.enabled,
          transport: memorySearch.transport,
          ...memorySearch.stats,
        },
        hubChat: {
          enabled: hubChatTurn.active,
          ...hubChatTurn.stats,
        },
      });
    }
    if (url.pathname === '/image-artifact' && req.method === 'POST') {
      const out = await imageArtifact(req, {
        slug: cfg.slug,
        stateDir: cfg.stateDir,
        overlayDir: cfg.overlayDir,
        publicKey: process.env.AXLE_IMAGE_GEN_PUBLIC_KEY || '',
      });
      return send(out.status, out.body);
    }
    if (url.pathname === '/coding-turn' && req.method === 'POST') {
      const out = await codingTurnRoute({
        headers: req.headers,
        readBody: async () => {
          const raw = await readBodyCapped(req, 8 * 1024 * 1024);
          if (raw == null) {
            const err = new Error('coding turn body is too large');
            err.status = 413;
            throw err;
          }
          try {
            return raw ? JSON.parse(raw) : {};
          } catch {
            const err = new Error('coding turn body must be JSON');
            err.status = 400;
            throw err;
          }
        },
        ctx: {
          slug: cfg.slug,
          verify: ({ token, runnerId }) =>
            verifyRunnerWithControlApi({
              baseUrl: cfg.controlApiUrl,
              fetchImpl: globalThis.fetch,
              token,
              runnerId,
            }),
          gatewayUrl: cfg.gatewayUrl,
          gatewayToken: cfg.gatewayToken,
          fetchImpl: globalThis.fetch,
        },
      });
      return send(out.status, out.body);
    }
    if (url.pathname === '/render' && (req.method === 'GET' || req.method === 'POST')) {
      // GET ?url=&width=&height=&fullPage= or a JSON body with the same keys. The reply carries the PNG as base64.
      let input = Object.fromEntries(url.searchParams);
      if (req.method === 'POST') {
        try {
          const raw = await readBodyCapped(req, 4096);
          if (raw == null) return send(413, { error: 'body exceeds 4096 bytes' });
          input = { ...input, ...(raw ? JSON.parse(raw) : {}) };
        } catch (err) {
          return send(400, { error: `bad render body: ${err.message}` });
        }
      }
      const out = await renderer.render(input);
      return send(out.status, out.body);
    }
    if (url.pathname === '/memory/search') {
      const out = await memorySearch.handle(req, url);
      return send(out.status, out.body);
    }
    if (url.pathname === '/memory/kg') {
      const out = await memorySearch.handleKg(req, url);
      return send(out.status, out.body);
    }
    if (url.pathname === '/hub-chat/turn') {
      await hubChatTurn.handle(req, res, { readBody: readBodyCapped });
      return;
    }
    if (ControlApiProxy.matches(url)) {
      if (!controlProxy) return send(503, { error: 'control api proxy disabled' });
      const out = await controlProxy.handle(req, url, readBodyCapped);
      return send(out.status, out.body);
    }
    if (
      url.pathname === '/backup/run' &&
      req.method === 'POST' &&
      req.socket.remoteAddress?.startsWith('127.')
    ) {
      // Loopback-only manual trigger for drills (kubectl exec ... curl -XPOST 127.0.0.1:9090/backup/run).
      try {
        return send(200, await backup.runOnce('manual'));
      } catch (err) {
        return send(500, { error: err.message });
      }
    }
    send(404, { error: 'not found' });
  };
  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log.warn('sidecar request failed', {
        error: String(err?.message || err).slice(0, 200),
      });
      try {
        if (!res.headersSent) sendOn(req, res, 500, { error: 'internal error' });
        else if (!res.writableEnded) res.end();
      } catch {
        // The client is already gone.
      }
    });
  });
  // requestTimeout 0 keeps a slow coding-turn upload from being cut off at the
  // Node default of 300s. The turn deadline stays on the upstream abort signal.
  // keepAliveTimeout matches the Control API and the MCP proxy (65s);
  // headersTimeout must stay above keepAliveTimeout.
  server.requestTimeout = timeoutMsFromEnv('AXLE_REQUEST_TIMEOUT_MS', 0);
  server.keepAliveTimeout = timeoutMsFromEnv('AXLE_KEEPALIVE_TIMEOUT_MS', 65_000);
  server.headersTimeout = timeoutMsFromEnv('AXLE_HEADERS_TIMEOUT_MS', 70_000);
  if (server.headersTimeout !== 0 && server.keepAliveTimeout >= server.headersTimeout) {
    server.headersTimeout = server.keepAliveTimeout + 1_000;
  }
  server.listen(cfg.listenPort, '0.0.0.0', () =>
    log.info('sidecar listening', { port: cfg.listenPort }),
  );
  idleSampler.start(createIdleSamplerProbe({ gateway, logger: log }));

  // pending before any overlay projection, ready after it (including a failed
  // reconcile). The gateway waits on this emptyDir file before exec'ing OpenClaw.
  // After that, included overlay writes wait until the gateway process is not
  // inside admission (/healthz down), bounded by overlayAdmissionTimeoutSeconds.
  // Past that deadline the write fails closed and the included file stays
  // unchanged. The MCP JWT is not an included file.
  setOverlayAdmissionGate(() =>
    holdOverlayWritesWhileGatewayAdmits(gatewayAdmissionProbe(gateway), {
      timeoutMs: cfg.overlayAdmissionTimeoutSeconds * 1000,
    }),
  );
  const bootSyncDir = process.env.AXLE_BOOT_SYNC_DIR || '';
  await writeBootPhase(bootSyncDir, 'pending').catch((err) =>
    log.warn('boot stamp pending failed', { error: err.message }),
  );

  // Project the specialist registry before the model chain runs, so a boot that
  // stripped subagents.model is repaired before the next sign-in tick.
  let baseConfig = null;
  let agentFloor = { enabled: false };
  try {
    baseConfig = JSON.parse(await readFile(join(cfg.layers.base, 'openclaw.json'), 'utf8'));
  } catch {
    /* base is optional for the projection */
  }
  try {
    agentFloor = JSON.parse(
      await readFile(join(cfg.layers.base, 'agent-to-agent.floor.json'), 'utf8'),
    );
  } catch {
    /* floor is written by the chart; absent keeps the last allow file */
  }
  await reconcileSpecialists({
    controlApi,
    overlayDir: cfg.overlayDir,
    packDir: dirname(cfg.layers.pack),
    workspaceDir: join(cfg.stateDir, 'workspace'),
    baseConfig,
    floor: agentFloor,
    mcpProxyPort: cfg.mcp.proxyPort,
    firecrawl: cfg.firecrawlTools,
    stripExclusiveTools: cfg.stripExclusiveTools === true,
    dropClaimedBaseClients: cfg.dropClaimedBaseClients === true,
    specialistRedirects: cfg.specialistRedirects === true,
    // A route already in bindings.local.json5 is kept without a check; only a new binding needs the gateway.
    verifyChannel: async (ch) =>
      gateway?.rpc?.enabled && typeof gateway.rpc.channelSeen === 'function'
        ? gateway.rpc.channelSeen(ch.provider, ch.id)
        : null,
  }).catch((err) => log.warn('specialist reconcile failed', { error: err.message }));
  await writeBootPhase(bootSyncDir, 'ready').catch((err) =>
    log.warn('boot stamp ready failed', { error: err.message }),
  );

  // Loops. Telemetry starts immediately and refreshes on startup settle transitions so the hub
  // never lingers on a stale down/unknown startup report until the 300s steady-state interval.
  const telemetryLoop = new TelemetryLoop({
    collect: collectTelemetry,
    post: postTelemetry,
    intervalMs: cfg.hashCheckIntervalSeconds * 1000,
    startupPollMs: cfg.startupTelemetryPollSeconds * 1000,
    startupWindowMs: cfg.overlayAdmissionTimeoutSeconds * 1000,
    onError: (err) => log.warn('telemetry failed', { error: err.message }),
  });
  telemetryLoop
    .start()
    .catch((err) => log.warn('initial telemetry failed', { error: err.message }));
  const backupTimer = setInterval(() => backupTick().catch(() => {}), 30_000);
  directives.run().catch((err) => {
    log.error('directive loop crashed', { error: err.message });
    process.exit(1);
  });
  // The model-auth lane and reporter never take the sidecar down: a crash is logged and the lane stops.
  if (modelAuthLane)
    modelAuthLane
      .run()
      .catch((err) => log.error('model-auth lane crashed', { error: err.message }));
  if (modelAuthReporter)
    modelAuthReporter
      .run()
      .catch((err) => log.error('model-auth status reporter crashed', { error: err.message }));
  if (mcpJwt)
    mcpJwt.run().catch((err) => log.error('mcp jwt loop crashed', { error: err.message }));
  if (mcpProxy)
    mcpProxy
      .listen()
      .then((a) =>
        log.info('mcp proxy listening', {
          address: a?.address,
          port: a?.port,
          upstream: cfg.mcp.governedGatewayUrl,
        }),
      )
      .catch((err) => log.error('mcp proxy failed to listen', { error: err.message }));

  const shutdown = (signal) => {
    log.info('sidecar stopping', { signal });
    directives.stop();
    idleSampler.stop();
    modelAuthLane?.stop();
    modelAuthReporter?.stop();
    mcpJwt?.stop();
    turnTokens.stop();
    turnTokens.clear();
    mcpProxy?.close().catch(() => {});
    telemetryLoop.stop();
    clearInterval(backupTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  await sleep(0);
}

main().catch((err) => {
  log.error('fatal', { error: err.message, stack: err.stack });
  process.exit(1);
});
