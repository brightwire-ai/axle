// Environment contract with charts/axle-spoke (templates/deployment-gateway.yaml).
// Every value is operator-owned; the sidecar never reads tenant overlay content.

import { join } from 'node:path';
import { hubAgentConfig } from './chatturn.js';
import { isObjectUrl } from './objects/url.js';
import { DEFAULT_SUPPORTED_OPENCLAW_RANGE } from './openclaw-version.js';

function codingModelOf(env) {
  const m = env.AXLE_CODING_MODEL || 'litellm/default';
  if (!m.startsWith('litellm/')) throw new Error('AXLE_CODING_MODEL must be a litellm/ alias');
  return m;
}

function intOr(env, name, dflt) {
  const v = env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

export function loadConfig(env = process.env) {
  const slug = env.AXLE_TENANT_SLUG;
  if (!slug) throw new Error('AXLE_TENANT_SLUG is required');
  const controlApiUrl = (env.AXLE_CONTROL_API_URL || '').replace(/\/$/, '');
  if (!controlApiUrl) throw new Error('AXLE_CONTROL_API_URL is required');
  const restartMode = env.AXLE_RESTART_MODE || 'signal';
  if (!['signal', 'pod-delete'].includes(restartMode))
    throw new Error('AXLE_RESTART_MODE must be signal or pod-delete');
  const cloudProvider = (env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase();
  if (!['gcp', 'azure'].includes(cloudProvider))
    throw new Error('AXLE_CLOUD_PROVIDER must be gcp or azure');
  const cloud = {
    provider: cloudProvider,
    azure: {
      tenantId: env.AZURE_TENANT_ID || '',
      clientId: env.AZURE_CLIENT_ID || '',
      federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE || '',
      authorityHost: env.AZURE_AUTHORITY_HOST || 'https://login.microsoftonline.com',
      // Blob endpoint template for az:// object URLs ({account} replaced); empty = https://{account}.blob.core.windows.net.
      blobEndpoint: env.AZURE_BLOB_ENDPOINT || '',
    },
  };
  if (env.AXLE_BACKUP_BUCKET && !isObjectUrl(env.AXLE_BACKUP_BUCKET))
    throw new Error('AXLE_BACKUP_BUCKET must be an object URL (gs://, az://) or a bucket name');
  if (cloudProvider === 'azure') {
    for (const [k, v] of Object.entries({
      AZURE_TENANT_ID: cloud.azure.tenantId,
      AZURE_CLIENT_ID: cloud.azure.clientId,
      AZURE_FEDERATED_TOKEN_FILE: cloud.azure.federatedTokenFile,
    })) {
      if (!v) throw new Error(`${k} is required when AXLE_CLOUD_PROVIDER=azure`);
    }
  }
  const chartOpenclawVersion = env.AXLE_CHART_OPENCLAW_VERSION || env.AXLE_OPENCLAW_VERSION || '';
  const bootSyncDir = env.AXLE_BOOT_SYNC_DIR || '';
  const gatewayVersionFile =
    env.AXLE_GATEWAY_VERSION_FILE || (bootSyncDir ? join(bootSyncDir, 'gateway-version.json') : '');
  const supportedOpenclawRange =
    env.AXLE_SUPPORTED_OPENCLAW_RANGE || DEFAULT_SUPPORTED_OPENCLAW_RANGE;
  return {
    slug,
    profile: env.AXLE_PROFILE || '',
    packVersion: env.AXLE_PACK_VERSION || '',
    // Chart-declared OpenClaw version (`.Chart.AppVersion`). Never substituted as the observed
    // running gateway version; kept on `openclawVersion` too for backward-compatible config callers.
    chartOpenclawVersion,
    openclawVersion: chartOpenclawVersion,
    bootSyncDir,
    gatewayVersionFile,
    supportedOpenclawRange,
    startupTelemetryPollSeconds: Math.min(
      60,
      Math.max(1, intOr(env, 'AXLE_STARTUP_TELEMETRY_POLL_SECONDS', 5)),
    ),
    controlApiUrl,
    // Tenant Control API token (Secret gateway-tokens/CONTROL_API_TOKEN). Empty
    // means the sidecar runs blind: local checks continue, nothing is reported.
    controlApiToken: env.AXLE_CONTROL_API_TOKEN || '',
    gatewayUrl: (env.AXLE_GATEWAY_URL || 'http://127.0.0.1:3737').replace(/\/$/, ''),
    gatewayToken: env.AXLE_GATEWAY_TOKEN || '',
    listenPort: intOr(env, 'AXLE_LISTEN_PORT', 9090),
    directivesConfigMap: env.AXLE_DIRECTIVES_CONFIGMAP || 'axle-directives',
    directiveAnnotation: env.AXLE_DIRECTIVE_ANNOTATION || 'axle.dev/directive',
    resultAnnotation: env.AXLE_DIRECTIVE_RESULT_ANNOTATION || 'axle.dev/directive-result',
    directivePollSeconds: intOr(env, 'AXLE_DIRECTIVE_POLL_SECONDS', 10),
    // Model-auth lane (Model sign-ins MS02): its own annotation pair on the same ConfigMap, polled
    // concurrently with the serial lane; status reporter interval; sign-in cap (Control API lane
    // timeout is 1200 s, the gateway's own login cap 25 min).
    modelAuth: {
      enabled: (env.AXLE_MODEL_AUTH_ENABLED ?? 'true') !== 'false',
      directiveAnnotation:
        env.AXLE_MODEL_AUTH_DIRECTIVE_ANNOTATION || 'axle.dev/model-auth-directive',
      resultAnnotation:
        env.AXLE_MODEL_AUTH_RESULT_ANNOTATION || 'axle.dev/model-auth-directive-result',
      statusSeconds: Math.max(30, intOr(env, 'AXLE_MODEL_AUTH_STATUS_SECONDS', 300)),
      // The tenant egress proxy the gateway's provider calls leave through. The status
      // report asks it whether each served subscription family's hosts are admitted. Empty: no probe.
      egressProxyUrl: env.AXLE_EGRESS_PROXY_URL || '',
      loginTimeoutSeconds: Math.min(
        1080,
        Math.max(60, intOr(env, 'AXLE_MODEL_AUTH_LOGIN_TIMEOUT_SECONDS', 900)),
      ),
      // Subscription model chains (MS10, modelchain.js): signed-in subscription models go to the front of
      // each eligible seat's chain and come off again on sign-out. xaiToolCap 0 turns the tool check off;
      // xaiWhenToolsUnknown decides for a seat whose tool count the gateway cannot report yet.
      autoChain: {
        enabled: (env.AXLE_MODEL_AUTH_AUTO_CHAIN ?? 'true') !== 'false',
        models: {
          xai: env.AXLE_SUBSCRIPTION_MODEL_XAI || 'xai/grok-4.7',
          openai: env.AXLE_SUBSCRIPTION_MODEL_OPENAI || 'openai/gpt-5.6-sol',
        },
        xaiToolCap: Math.max(0, intOr(env, 'AXLE_MODEL_AUTH_XAI_TOOL_CAP', 350)),
        xaiWhenToolsUnknown:
          env.AXLE_MODEL_AUTH_XAI_WHEN_TOOLS_UNKNOWN === 'exclude' ? 'exclude' : 'include',
        codingModel: codingModelOf(env),
        codingAgents: String(env.AXLE_CODING_AGENTS || 'engineering')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        // Planning seats named here keep the chain exactly as written. Empty (unset) names none.
        keepAsWritten: String(env.AXLE_MODEL_AUTH_CHAIN_KEEP_AS_WRITTEN || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        idleWaitSeconds: Math.min(
          120,
          Math.max(0, intOr(env, 'AXLE_MODEL_AUTH_CHAIN_IDLE_WAIT_SECONDS', 20)),
        ),
        // MS10.2: a provider leaves a chain only after this many status answers in a row without it; after
        // maxDeferrals busy ticks the (hot-reload) patch is applied anyway.
        dropAfterTicks: Math.min(
          12,
          Math.max(1, intOr(env, 'AXLE_MODEL_AUTH_CHAIN_DROP_AFTER_TICKS', 3)),
        ),
        maxDeferrals: Math.min(
          48,
          Math.max(0, intOr(env, 'AXLE_MODEL_AUTH_CHAIN_MAX_DEFERRALS', 6)),
        ),
        // Tool-cap monitor: every seat's warm tool count at most once per toolMonitorSeconds; over toolCap = warn + audit.
        toolCap: Math.max(0, intOr(env, 'AXLE_TOOL_CAP', 350)),
        toolMonitorSeconds: Math.min(
          86400,
          Math.max(0, intOr(env, 'AXLE_TOOL_MONITOR_SECONDS', 3600)),
        ),
      },
      // Subscription model probe (modelprobe.js, probe plan OP01): one bounded tool-less, no-deliver
      // turn on the provider's configured subscription model (autoChain.models above — the probe
      // names no model of its own), run after each openai sign-in and on demand as a
      // model-auth-probe directive. minIntervalSeconds floors the spacing between probes;
      // validityHours is how long a served record stays fresh for the chain gate (OP02).
      probe: {
        enabled: (env.AXLE_MODEL_AUTH_PROBE_ENABLED ?? 'false') === 'true',
        timeoutSeconds: Math.min(
          600,
          Math.max(10, intOr(env, 'AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS', 120)),
        ),
        minIntervalSeconds: Math.min(
          86400,
          Math.max(60, intOr(env, 'AXLE_MODEL_AUTH_PROBE_MIN_INTERVAL_SECONDS', 3600)),
        ),
        validityHours: Math.min(
          168,
          Math.max(1, intOr(env, 'AXLE_MODEL_AUTH_PROBE_VALIDITY_HOURS', 12)),
        ),
      },
    },
    websiteModuleEnabled: env.AXLE_WEBSITE_MODULE_ENABLED === 'true',
    layers: {
      base: env.AXLE_BASE_DIR || '/axle/base',
      policy: env.AXLE_POLICY_DIR || '/axle/policy',
      skills: `${env.AXLE_PACK_DIR || '/axle/pack'}/skills`,
      plugins: `${env.AXLE_PACK_DIR || '/axle/pack'}/plugins`,
      pack: `${env.AXLE_PACK_DIR || '/axle/pack'}/pack.yaml`,
    },
    stateDir: env.AXLE_STATE_DIR || '/state',
    // Writable trees of the state PVC (separate mounts; the rest of /state is read-only).
    overlayDir: env.AXLE_OVERLAY_DIR || `${env.AXLE_STATE_DIR || '/state'}/overlay`,
    // Bounded wait for OpenClaw gateway startup admission (config-guard) before refusing
    // included overlay writes. Matches the gateway startupProbe budget (5s * 60 = 300s).
    overlayAdmissionTimeoutSeconds: Math.min(
      900,
      Math.max(1, intOr(env, 'AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS', 300)),
    ),
    tokensDir: env.AXLE_TOKENS_DIR || `${env.AXLE_STATE_DIR || '/state'}/tokens`,
    tenantMetaPath: env.AXLE_TENANT_META || '/axle/base/axle-tenant.json',
    mcp: {
      // Tenant JWT rotation for the governed gateway; needs the Control API token.
      jwtEnabled: (env.AXLE_MCP_JWT_ENABLED ?? 'true') !== 'false',
      // Per-persona Ed25519 JWT exchange (RS31); default off until fleet rolls out.
      personaJwtEnabled: (env.AXLE_MCP_PERSONA_JWT_ENABLED ?? 'false') === 'true',
      refreshSeconds: Math.max(60, intOr(env, 'AXLE_MCP_JWT_REFRESH_SECONDS', 3000)),
      governedGatewayUrl: (env.AXLE_GOVERNED_GATEWAY_URL || '').replace(/\/$/, ''),
      // Loopback proxy injecting the current JWT; 0 disables.
      proxyPort: intOr(env, 'AXLE_MCP_PROXY_PORT', 8090),
    },
    // Loopback Control API proxy for the gateway's personas (controlproxy.js): GET/POST on this
    // tenant's own `/api/tenants/<slug>/<resource>` tree for the listed resources; default on. `spend` is the
    // tenant window spend read model (GET /api/tenants/<slug>/spend, plan C23). `site-review` is the website
    // build read model (GET only; the proxy refuses POST). It is not in the always-appended list, so a spoke
    // can drop it by omitting it from AXLE_CONTROL_PROXY_RESOURCES. `source` is the content-repo file read
    // (GET /api/tenants/<slug>/source, GET only). `site-render` is the page raster
    // (GET /api/tenants/<slug>/site-render, GET only). Both are always appended, like pods, so a stale
    // resources list still forwards them after this image. `render` is the diagram raster
    // (POST /api/tenants/<slug>/render/diagram only, plan P2-2; the proxy refuses GET and every other
    // render path, and the Control API still gates tenants on its render.tenants allowlist). It is
    // always appended too. The render callback is GET /render on this
    // process, not another trip through the proxy. `site-promote` is POST {sha} only,
    // opens a pull request at exactly that preview commit, and never merges or publishes. `hub-issue`
    // is spoke issue filing on the platform repo (POST files one issue, GET reads this spoke's filed
    // issues; on unless SPOKE_ISSUE_ENABLED is off or the slug is in SPOKE_ISSUE_OPT_OUT). `hub-repo`
    // reads the allowlisted repos (GET) and forwards only the coordination writes (comment
    // create, edit, and delete, and labels). Issue close and reopen are not
    // forwarded. Pushes, refs, pull-request
    // create, update, and merge, reviews, and repository settings stay refused. Neither is
    // force-appended: a spoke that lists its own AXLE_CONTROL_PROXY_RESOURCES without them keeps
    // that resource off locally. `dashboards` is GET /dashboards/render and GET /dashboards/preview
    // only; the proxy refuses every other method and subpath. It is not force-appended: a spoke
    // that lists its own resources without `dashboards` keeps those reads off. `datasets` is
    // GET /datasets, GET /datasets/<name>, and GET/POST /datasets/preview only (read-only and
    // dry-run preview; publish, merge, and direct writes stay refused). It is not force-appended:
    // a spoke that lists its own resources without `datasets` keeps those routes off. `pulls` is
    // GET-only for tenant pull-request lookup, diffs, files, and checks; POST, PATCH, and DELETE
    // stay refused. It is not force-appended: a spoke that lists its own resources without `pulls`
    // keeps those routes off. The spoke holds no GitHub credential.
    controlProxy: {
      enabled: (env.AXLE_CONTROL_PROXY_ENABLED ?? 'true') !== 'false',
      resources: [
        ...new Set([
          ...(
            env.AXLE_CONTROL_PROXY_RESOURCES ||
            'runners,reviews,requests,spend,site-review,source,site-render,specialists,render,pageforge,site-promote,hub-issue,hub-repo,web,builds,dashboards,datasets,pulls'
          )
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          'pods',
          'events',
          'directives',
          'applications',
          'source',
          'site-render',
          'specialists',
          'render',
          'site-promote',
          'builds',
        ]),
      ].filter((r) => r !== 'dispatch-grants'),
      // Card dispatch grants (#1709) trust the gateway plugin's in-process `x-axle-agent` stamp.
      // A profile with exec on runs commands in the gateway container, which can reach this
      // loopback port without the plugin, so the chart sets this to false there and dispatch
      // that needs a grant fails closed.
      dispatchGrants: (env.AXLE_CONTROL_PROXY_DISPATCH_GRANTS ?? 'true') !== 'false',
      // Opt-in disable gate for legacy raw control_api_request /hub-repo and /hub-issue paths
      // (brightwire-ai/axle#2358). Default false keeps un-migrated spokes working until cutover
      // to governed github_* MCP tools (mcp-github).
      disableLegacyGithub: env.AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB === 'true',
    },
    // Hub Firecrawl tool names on every specialist seat. Off until the hub service
    // is on (AXLE_FIRECRAWL_TOOLS=true). The Control API still refuses the call
    // when FIRECRAWL_ENABLED is not true.
    firecrawlTools: env.AXLE_FIRECRAWL_TOOLS === 'true',
    // Cohort Engine (PRD F4): strip claimed exclusive domain tools from main, pack personas,
    // and non-owner sibling seats; optionally drop exclusive-all base MCP clients. Both default off.
    stripExclusiveTools: env.AXLE_STRIP_EXCLUSIVE_TOOLS === 'true',
    dropClaimedBaseClients: env.AXLE_DROP_CLAIMED_BASE_CLIENTS === 'true',
    // Same switch as policy-engine specialistRedirects (SC05). Default false keeps claimed write
    // tools denied on non-owners (fail-closed) when the redirect hook is off.
    specialistRedirects: env.AXLE_SPECIALIST_REDIRECTS === 'true',
    backup: {
      bucket: env.AXLE_BACKUP_BUCKET || '',
      schedule: env.AXLE_BACKUP_SCHEDULE || '0 */6 * * *',
      include: (env.AXLE_BACKUP_INCLUDE || 'overlay,workspace,memory,tenant-skills')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      tmpDir: env.TMPDIR || '/tmp',
      // Upload chunk (MiB, multiple of 0.25): the archive streams to GCS (resumable session) or Blob (one block
      // per chunk) in chunks of this size, the only memory the backup holds; nothing is staged on disk.
      chunkBytes: Math.max(1, intOr(env, 'AXLE_BACKUP_CHUNK_MIB', 8)) * 1024 * 1024,
    },
    hashCheckIntervalSeconds: Math.max(30, intOr(env, 'AXLE_HASH_CHECK_INTERVAL', 300)),
    restart: {
      mode: restartMode,
      // Idle gate: how long to wait for the gateway to report idle before
      // restarting anyway (0 = do not wait). See gateway.js waitForIdle.
      idleWaitSeconds: intOr(env, 'AXLE_RESTART_IDLE_WAIT_SECONDS', 600),
      processMatch: env.AXLE_GATEWAY_PROCESS_MATCH || 'openclaw gateway',
      gracePeriodSeconds: intOr(env, 'AXLE_RESTART_GRACE_SECONDS', 300),
    },
    pod: { name: env.POD_NAME || '', namespace: env.POD_NAMESPACE || '' },
    k8s: {
      apiServer: env.KUBERNETES_SERVICE_HOST
        ? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT || '443'}`
        : 'https://kubernetes.default.svc',
      tokenPath: env.K8S_TOKEN_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/token',
      namespacePath:
        env.K8S_NAMESPACE_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/namespace',
    },
    gcpCredentialsPath: env.GOOGLE_APPLICATION_CREDENTIALS || '',
    // Cloud identity provider (identity.js, plan unit A2): `gcp` = the projected-token STS exchange or the
    // metadata server (gcpCredentialsPath), `azure` = Entra Workload Identity with the AZURE_* variables the
    // workload-identity webhook injects. Object storage (objects/objects.js) follows the backup prefix's scheme.
    cloud,
    // The pod's browser sidecar (gateway.browser) DevTools endpoint; set by the chart when the browser is
    // enabled. Drives `GET /render` (render.js) for the Control API's site render tool; empty = 503.
    browser: {
      cdpUrl: (env.AXLE_BROWSER_CDP_URL || '').replace(/\/$/, ''),
    },
    // Spoke Hub Agent bot (plan HA01/HA04, chart gateway.channels.mattermost.hubAgent): the chat-turn directive posts
    // as this bot on the spoke Mattermost. Empty token = chat-turn is rejected (fail closed). Never logged.
    hubAgent: hubAgentConfig(env),
    // Hub admin assistant memory search (memorysearch.js, PRD hub-admin-kit 6.10 Reader): the loopback MemPalace HTTP
    // hub. Answers 503 `palace hub not enabled` unless transport is http and the hub URL and bearer are set. The
    // chart renders these with gateway.memory.mempalace.transport: http (MP09.3, deployment-gateway.yaml).
    memory: {
      transport: env.MEMPALACE_TRANSPORT || 'stdio',
      hubUrl: env.MEMPALACE_HUB_URL || '',
      token: env.MEMPALACE_HUB_TOKEN || '',
      labelsPath: env.MEMPALACE_LABELS_PATH || '',
      timeoutMs: Math.max(1000, intOr(env, 'MEMPALACE_SEARCH_TIMEOUT_MS', 15000)),
    },
    // Tenant rag-api GET /status -> telemetry body.documents (ragstatus.js); off when unset.
    rag: {
      statusUrl: env.RAG_STATUS_URL || '',
      token: env.RAG_API_TOKEN || (env.RAG_TOKEN_ENV ? env[env.RAG_TOKEN_ENV] || '' : ''),
      timeoutMs: Math.max(500, intOr(env, 'RAG_STATUS_TIMEOUT_MS', 3000)),
    },
    // Hub Chat -> Hub Agent streaming turns (hubchat-turn.js): off by default, hub mode only.
    hubChat: {
      enabled: env.AXLE_HUB_CHAT_ENABLED === 'true',
      maxTimeoutSeconds: Math.min(
        900,
        Math.max(10, intOr(env, 'AXLE_HUB_CHAT_MAX_TIMEOUT_SECONDS', 600)),
      ),
      graceSeconds: Math.min(120, Math.max(5, intOr(env, 'AXLE_HUB_CHAT_GRACE_SECONDS', 30))),
    },
    // Bounded agent turns (handlers.js run-turn). Opt-in below lets GITHUB_EVENT turns treat the
    // persona's pack policy as the enforced bound when the installed gateway lacks per-turn tool
    // allowlist enforcement (pack tools.allow may be wider than the role's read-only list). Default off.
    runTurn: {
      githubEventAllowPackPolicyEnforcement:
        env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT === 'true',
    },
  };
}
