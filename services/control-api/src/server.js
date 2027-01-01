import { createServer } from 'node:http';
import { AgentHeartbeat, PgHeartbeatStore } from './agent-heartbeat.js';
import { AgentGitTokenBroker, AgentProfileCatalog } from './agent-profiles.js';
import { Announcements, announcementDestinationLoader } from './announcements.js';
import { AntigravityBridge } from './antigravity-bridge.js';
import {
  buildRouter,
  createHandler,
  createPlanEnvelopeHook,
  createPlanWorkflowResultHook,
  createReleaseIntakeHook,
  createTeamsAdminIntakeHook,
  createWorkflowTokenHook,
} from './app.js';
import { BuiltArtefactRegister } from './artefact-register.js';
import { HubAgentChat } from './assistant/hub-agents.js';
import { AssistantTurns, TurnStore } from './assistant/turns.js';
import { AssistantRateLimiter, PgAssistantRateStore } from './assistant-rate.js';
import { AssistantScheduler } from './assistant-scheduler.js';
import { AssistantSessions } from './assistant-sessions.js';
import {
  AssistantSettings,
  NeedsAdminCoordinator,
  PgAssistantSettingsStore,
} from './assistant-settings.js';
import { AuditStream } from './audit.js';
import { createAuthenticator } from './auth.js';
import { Automations } from './automations.js';
import { parseTenantAutoMerge } from './automerge.js';
import { blockerLoopLoader } from './blocker.js';
import { Breakglass } from './breakglass.js';
import { BuildAcceptance } from './build-acceptance.js';
import { reportSubagentDirective } from './card-dispatch.js';
import { CardEventVisibility } from './card-event-visibility.js';
import { MattermostNotifier, mattermostCall } from './chat.js';
import { ChatIdentities, PgChatIdentitiesStore } from './chat-identities.js';
import { CheckFixLoop } from './checkfix.js';
import { createIdentity, createObjectStore, createSecretsProvider } from './cloud/index.js';
import { createCloudPowerRunner } from './cloud/power-runner.js';
import { SpokeCodingTurn } from './coding-route.js';
import { GatewayCodingTurn } from './coding-turn.js';
import { assistantWorkQueueConfig, ConfigError, loadConfig } from './config.js';
import {
  Conversations,
  chatSpokeLoader,
  hubNoticeTargetLoader,
  mattermostUsernameLoader,
  spokeIdentityLoader,
  spokePersonaLoader,
} from './conversations.js';
import { TenantDatasets } from './datasets.js';
import { createPool, migrate, waitForDb } from './db.js';
import {
  DelegatedFollowupService,
  PgDelegatedFollowupStore,
  RECONCILE_DEFAULT_INTERVAL_SECONDS,
} from './delegated-followup.js';
import { DeploymentGitHubAppService } from './deployment-github-app.js';
import { Diagnostics } from './diagnostics.js';
import { Digest } from './digest.js';
import { Directives, runTurnModel } from './directives.js';
import { Docs } from './docs.js';
import { enqueueEmailTurn, loadEmailTurnConfig } from './email-turn.js';
import { EventMissed } from './event-missed.js';
import { FastPath } from './fastpath.js';
import { FirecrawlProxy } from './firecrawl.js';
import { DEFAULT_API_PREFIX, isDeprecatedFirecrawlPrefix } from './firecrawl-contract.js';
import { FirecrawlScheduler } from './firecrawl-schedule.js';
import { parseReleaseTargets } from './fleet.js';
import { FleetProjects } from './fleetprojects.js';
import { FleetSpend } from './fleetspend.js';
import { FleetStatus } from './fleetstatus.js';
import { Foundry } from './foundry.js';
import { GatewayAlerts } from './gateway-alerts.js';
import { GcpClient } from './gcp.js';
import { GitHubClient } from './github.js';
import { GitHubExtensions } from './github-extensions.js';
import { GithubGovernanceService } from './github-governance.js';
import { addGithubHookRoutes, GithubHookAdmin, scheduleHookRepair } from './github-hook.js';
import { GithubActionsVerifier } from './github-oidc.js';
import {
  addGithubSpokeRoutingRoutes,
  GithubSpokeRouter,
  PgGithubSpokeRoutingStore,
  PgLinkedWorkOwnershipLookup,
} from './github-spoke-routing.js';
import { GraphPermissions } from './graph-permissions.js';
import { createCloudProbe, HaaAccess } from './haa-access.js';
import { buildGithubHooks } from './hooks/github.js';
import { createPlankaHook, parsePlankaWebhookSecrets } from './hooks/planka.js';
import { createLitellmHook } from './hooks.js';
import { HubAdminPolicy } from './hub-admin-policy.js';
import { HubAdminDirectory } from './hub-admins.js';
import { HubChatTools, HubTeams } from './hub-chat.js';
import { HubMattermost } from './hub-mattermost.js';
import { HubMemory } from './hub-memory.js';
import { HubMfaReset, KeycloakAdmin, keycloakAdminFromEnv } from './hub-mfa-reset.js';
import { HubPlanka } from './hub-planka.js';
import { HubRunners } from './hub-runners.js';
import { HubTicketsBoardReconciler } from './hub-tickets-board.js';
import { createHubChat } from './hubchat/index.js';
import { TeamsBotClient } from './hubchat/teams.js';
import { MercuryProbe } from './integration-probe.js';
import { PgIssueCallerLinkStore } from './issue-caller-links.js';
import { IssueOwnershipCoordinator } from './issue-ownership.js';
import { IssueWatcher, PgIssueWatchStore } from './issue-watch.js';
import { TenantJwtSigner } from './jwt.js';
import { KubeClient } from './k8s.js';
import { KitCatalog } from './kit-catalog.js';
import { Lessons } from './lessons.js';
import { BudgetReconciler } from './llmbudget.js';
import { LlmKeyProvision } from './llmkeyprovision.js';
import { LlmKeys } from './llmkeys.js';
import { LlmProxy } from './llmproxy.js';
import { log, setLogLevel } from './log.js';
import { MaintainerHandoffs } from './maintainer-handoffs.js';
import { startMentionListener } from './mention-listener.js';
import { MentionLoopGuard } from './mention-loop-guard.js';
import { MentionQueue, MentionQueueApi } from './mention-queue.js';
import { createMentionHook } from './mention-router.js';
import { MergePermissionsService } from './merge-permissions.js';
import { ModelAuthStatus, parseVerificationHosts } from './modelauth.js';
import { ObserverConsent } from './observer-consent.js';
import { OidcVerifier } from './oidc.js';
import { createOutlookMailboxProbes, OutlookAgentMailbox } from './outlook-agent-mailbox.js';
import { PageforgeService } from './pageforge.js';
import { personaAliasMaps } from './persona-alias.js';
import {
  createIndependentAuditSink,
  createServerExecutors,
  PgPlansStore,
  PlansService,
} from './plans.js';
import { PlatformCapabilitiesService } from './platform-capabilities.js';
import { createPlatformEdgeVerifier } from './platform-repos.js';
import { ProductIssueDecisions } from './product-issue-decisions.js';
import { ProjectDriverCoverage } from './project-driver-coverage.js';
import {
  DriverQuestionStore,
  driverQuestionTransport,
  ProjectDriverQuestions,
} from './project-driver-questions.js';
import { ProjectDriverSlots } from './project-driver-slot.js';
import { ProjectDriverWakes } from './project-driver-wakes.js';
import { PublishRunnerAppService } from './publish-runner-app.js';
import { PulseRender } from './pulserender.js';
import { RefusedBuildRequests } from './refused-requests.js';
import { ReleaseAutoUpdate } from './release-auto-update.js';
import {
  parseGithubWorkflows,
  parseReleasesIngest,
  parseReleasesSources,
  parseReleasesTriggers,
  parseReleasesWorkflows,
  Releases,
} from './releases.js';
import { RemoteMcp } from './remote-mcp.js';
import { RemoteMcpOAuth } from './remote-mcp-oauth.js';
import { RenderService } from './renderservice.js';
import { RunnerReporter } from './reporting.js';
import { Repos } from './repos.js';
import { Requests } from './requests.js';
import { parseAutoMerge, Reviews } from './reviews.js';
import {
  PgRunnerNotificationStore,
  RUNNER_NOTIFICATIONS_MAX_RECONCILE_INTERVAL_MS,
  RunnerNotifications,
} from './runner-notifications.js';
import { LitellmKeys } from './runnerllm.js';
import {
  parseRepoPolicies,
  parseTenantPolicies,
  parseTenantRepos,
  Runners,
  tenantAutoMergeOverrides,
  tenantReadyRepos,
  tenantWikiReviewers,
} from './runners.js';
import { ScopeDrift } from './scopedrift.js';
import { parseProvisionPolicy, Secrets } from './secrets.js';
import { SfSignalsRecorder } from './sf-signals.js';
import { SitePromote } from './sitepromote.js';
import { SiteProvisioner } from './siteprovision.js';
import {
  parseSitePublish,
  parseSitePublishGate,
  SitePublishVerifier,
  TeamsGraph,
} from './sitepublish.js';
import { SiteRender } from './siterender.js';
import { SiteReview } from './sitereview.js';
import { TenantSource } from './source.js';
import {
  PlankaSeatAdminClient,
  PlankaSeats,
  parsePlankaSeatsConfig,
  seatSeatingClient,
} from './specialist-planka-seats.js';
import {
  PgSpecialistRepo,
  readSpokeEntitlement,
  Specialists,
  specialistDirectiveFollowup,
} from './specialists.js';
import { SpendClient } from './spend.js';
import { SpendAggregate } from './spendaggregate.js';
import { SpokeDecommissionPreview } from './spoke-decommission-preview.js';
import { SpokeHandoffs } from './spoke-handoffs.js';
import { SpokeIssueFiling } from './spoke-issue.js';
import { StaleDraftSweeper } from './stale-drafts.js';
import { GatewayToolClient, parseSweepTenants, parseThresholds, Sweep } from './sweep.js';
import { BotFrameworkVerifier, TeamsAdminIntake } from './teams-admin-intake.js';
import { TeamsPackage } from './teamspackage.js';
import { Telemetry } from './telemetry.js';
import { Tenants } from './tenants.js';
import { TestbedLeases } from './testbed-leases.js';
import { TESTBED_VERIFY_LABEL, TestbedVerificationRunner } from './testbed-verification.js';
import { createMattermostPoster, PgThreadBindings } from './thread-loop.js';
import { TicketFollowup } from './ticket-followup.js';
import { Tokens } from './tokens.js';
import { parseWorkflowTokenGrants, WorkflowTokenBroker } from './workflow-token.js';
import { WorkspaceBindings } from './workspace-bindings.js';

async function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      log.error(
        `configuration error: ${err.message} (refusing to start; there is no dev-mode fallback)`,
      );
      process.exit(2);
    }
    throw err;
  }
  setLogLevel(cfg.logLevel);

  const pool = createPool(cfg.db);
  await waitForDb(pool);
  await migrate(pool);

  // Identity provider (src/cloud/identity.js, plan unit A2): every cloud bearer token, metadata server on GCP and
  // Entra Workload Identity on Azure. The GcpClient (Pub/Sub, Cloud Build until unit A7) takes its tokens from it on
  // GCP; object storage (plan unit A3) is the objects interface over the same identity (Cloud Storage or Blob by
  // object URL scheme).
  const identity = createIdentity({ cloud: cfg.cloud });
  const gcp = cfg.gcpProject
    ? new GcpClient({ project: cfg.gcpProject, tokenSource: () => identity.token('objects') })
    : null;
  const objects = createObjectStore({ cloud: cfg.cloud, gcpProject: cfg.gcpProject, identity });
  // Secrets provider over logical names (src/cloud): the GcpClient itself on GCP, Key Vault on Azure. The classes
  // below still call it `gcp` (its Secret Manager method names are the contract); release events stay on
  // GcpClient until unit A7.
  const tenants = new Tenants(pool);
  const secretStore = createSecretsProvider({
    cloud: cfg.cloud,
    gcp,
    identity,
    tenantSlugs: async () => (await tenants.list()).map((t) => t.slug),
    hubSlug: cfg.hub.tenantSlug,
  });
  const kube = cfg.k8s.enabled ? new KubeClient(cfg.k8s) : null;
  const audit = new AuditStream({
    pool,
    objects,
    bucketTemplate: cfg.auditBucketTemplate,
    hubBucket: cfg.auditHubBucket,
  });
  const workspaceBindings = new WorkspaceBindings(pool);
  const directives = new Directives({
    pool,
    kube,
    audit,
    k8sConfig: cfg.k8s,
    timeoutSeconds: cfg.directives.timeoutSeconds,
    tenants,
    modelAuth: {
      timeoutSeconds: cfg.directives.modelAuthTimeoutSeconds,
      verificationHosts: parseVerificationHosts(cfg.directives.modelAuthVerificationHosts),
    },
  });
  const telemetry = new Telemetry({ pool, audit });
  const github =
    cfg.github.appId && cfg.github.installationId && cfg.github.privateKeyPem
      ? new GitHubClient({
          appId: cfg.github.appId,
          installationId: cfg.github.installationId,
          privateKeyPem: cfg.github.privateKeyPem,
          apiBase: cfg.github.apiBase,
        })
      : null;
  // Model sign-in status store; github + fleet open the picker's draft fleet PR (C90.1).
  const modelAuth = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    github,
    fleet: cfg.fleet,
    hubSlug: cfg.hub.tenantSlug,
    codingHarness: cfg.runners.llm.harness,
    coderCommand: cfg.runners.llm.coderCommand,
    runnerModel: cfg.runners.llm.model,
    spokeWrites: cfg.directives.modelAuthSpokeWrites,
    expectIndependentReview: Boolean(
      cfg.reviews?.requireIndependentVerification && cfg.reviews?.reviewAllSources,
    ),
  });
  // Hub chat (plan unit A11, src/hubchat): controlApi.chat.provider picks Mattermost (default), Teams (the hub bot)
  // or none. `chat` is the HubNotifier on the ops target (town-square on Mattermost) for every service below; gateway
  // alerts use the alerts target.
  const hubChat = createHubChat({ cfg, pool });
  log.info('hub chat', { provider: hubChat.provider });
  const chat = hubChat.notifier('ops');
  const gatewayAlerts =
    hubChat.alertsConfigured && kube
      ? new GatewayAlerts({
          kube,
          tenants,
          audit,
          notifier: hubChat.notifier('alerts'),
          namespacePrefix: cfg.k8s.namespacePrefix,
        })
      : null;
  const conversations = new Conversations({
    pool,
    audit,
    directives,
    hubSlug: cfg.hub.tenantSlug,
    chat: cfg.chat,
    notifier: chat,
    // The transport carries the Mattermost assistant token (the secret mattermost_post uses; no fallback to the hub
    // admin PAT) and the hub personas' own Mattermost bots, or the Teams hub bot.
    hubChat: hubChat.transport,
    spokePersonas: spokePersonaLoader({ github, repo: cfg.fleet.repo, base: cfg.fleet.base }),
    runtimeSpecialists: (slug) => specialists.repo.list(slug),
    // hub_conversation mode chat (HA02): a spoke is chat-capable when spokes/<slug>/values.yaml turns on
    // gateway.channels.mattermost and its hubAgent; bot usernames default to the persona id, overridable in
    // spokes/<slug>/values.yaml gateway.channels.mattermost.hubAgent.personaBots.
    chatSpokes: chatSpokeLoader({ github, repo: cfg.fleet.repo, base: cfg.fleet.base }),
    mattermostUsernames: mattermostUsernameLoader({
      github,
      repo: cfg.fleet.repo,
      base: cfg.fleet.base,
    }),
    // Teams hub notices (HA08): spokes/<slug>/values.yaml gateway.channels.msteams.hubNotices { enabled, target }.
    hubNoticeTarget: hubNoticeTargetLoader({ github, repo: cfg.fleet.repo, base: cfg.fleet.base }),
    // D4.3: spokes/<slug>/values.yaml hubAgentIdentity. Missing or not ready refuses before transport.
    spokeIdentities: spokeIdentityLoader({ github, repo: cfg.fleet.repo, base: cfg.fleet.base }),
  });
  // Axle channel announcements (HA10): spokes/<slug>/values.yaml Teams hubNotices.target, else the Mattermost Hub Agent.
  const announcements = new Announcements({
    directives,
    audit,
    tenants,
    hubSlug: cfg.hub.tenantSlug,
    destination: announcementDestinationLoader({
      github,
      repo: cfg.fleet.repo,
      base: cfg.fleet.base,
    }),
  });
  const listedPersonaAccounts = String(process.env.HUB_PERSONA_MM_ACCOUNTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const loadedPersonaAccounts = cfg.hubMattermost.personaAccounts.map((a) => a.persona);
  const missingPersonaAccounts = listedPersonaAccounts.filter(
    (p) => !loadedPersonaAccounts.includes(p),
  );
  if (missingPersonaAccounts.length) {
    log.warn('persona hub account token missing; those replies relay', {
      personas: missingPersonaAccounts,
    });
  }
  directives.onComplete = (directive) => conversations.onDirectiveComplete(directive);
  const tenantJwt = cfg.tenantJwt.privateKeyPem
    ? new TenantJwtSigner({
        privateKeyPem: cfg.tenantJwt.privateKeyPem,
        ttlSeconds: cfg.tenantJwt.ttlSeconds,
      })
    : null;
  let provisionPolicy = null;
  try {
    provisionPolicy = parseProvisionPolicy(cfg.secretProvision.policy);
  } catch (err) {
    log.error(`configuration error: ${err.message} (refusing to start)`);
    process.exit(2);
  }
  const secrets = new Secrets({
    gcp: secretStore,
    audit,
    tenants,
    github,
    fleet: cfg.fleet,
    policy: provisionPolicy,
    hubSlug: cfg.hub.tenantSlug,
  });
  let releases;
  try {
    releases = new Releases({
      pool,
      audit,
      gcp,
      github,
      config: {
        ...cfg.releases,
        ingest: parseReleasesIngest(cfg.releases.ingest),
        sources: parseReleasesSources(cfg.releases.sources),
        triggers: parseReleasesTriggers(cfg.releases.triggers),
        workflows: parseReleasesWorkflows(cfg.releases.workflows),
        githubWorkflows: parseGithubWorkflows(cfg.releases.github.workflows),
      },
      hubSlug: cfg.hub.tenantSlug,
    });
  } catch (err) {
    log.error(`configuration error: ${err.message} (refusing to start)`);
    process.exit(2);
  }
  let releaseTargets = {};
  try {
    releaseTargets = parseReleaseTargets(cfg.releases.targets);
  } catch (err) {
    log.error(`configuration error: ${err.message} (refusing to start)`);
    process.exit(2);
  }
  const assistantSettings = new AssistantSettings({
    store: new PgAssistantSettingsStore(pool),
    audit,
    deploymentId: cfg.hub.tenantSlug || 'hub',
    legacyAutoMode:
      cfg.assistantAutoModeLegacyFallback !== false && cfg.ticketEscalation === 'assistant',
  });
  try {
    const resolved = await assistantSettings.getEffective();
    log.info('assistant auto mode resolved', {
      source: resolved.source,
      needsAdminAutoMode: resolved.needsAdminAutoMode,
      legacyFallback: cfg.assistantAutoModeLegacyFallback !== false,
    });
  } catch (err) {
    log.warn('assistant auto mode resolve failed', { error: err.message });
  }
  const requests = new Requests({
    pool,
    audit,
    github,
    fleet: cfg.fleet,
    directives,
    chat: chat.enabled ? chat : null,
    siteRepos: parseTenantRepos(cfg.runners.tenantRepos),
    releases,
    secrets,
    releaseTargets,
    packsRepo: releases.config.sources?.pack || '',
    hubSlug: cfg.hub.tenantSlug,
    assistantSettings,
    deploymentId: cfg.hub.tenantSlug || 'hub',
    blockerLoop: blockerLoopLoader({ github, repo: cfg.fleet.repo, base: cfg.fleet.base }),
    // Ticket/blocker wake seat and seat-activation executor (controlApi.hubSeats). The roster is the hub's unrevoked
    // hub-agent tokens; a configured seat it does not list falls back to main (a hub-customer gateway has no sonya-support).
    hubSeats: cfg.hub.seats,
    hubRoster: () => conversations.knownHubPersonas(),
    humanEscalation: cfg.assistantKit.humanEscalation,
    ticketEscalation: cfg.ticketEscalation,
    ticketExclusions: {
      excludeIds: cfg.ticketFollowup.excludeIds,
      excludeSlugs: cfg.ticketFollowup.excludeSlugs,
    },
  });
  // Per-seat Planka identity (D13): off unless configured; refuses to start on a half configuration.
  let plankaSeatsCfg = null;
  try {
    plankaSeatsCfg = parsePlankaSeatsConfig(cfg.specialistPlankaSeats);
  } catch (err) {
    log.error(`configuration error: ${err.message} (refusing to start)`);
    process.exit(2);
  }
  // Board membership goes through the governed gateway as the seating persona (default `main`, whose own Planka key a
  // fresh install has even without a tenant key); never a new shared write key.
  const seatSeating = plankaSeatsCfg
    ? seatSeatingClient({
        GatewayToolClient,
        url: cfg.sweep.gatewayUrl,
        tenantJwt,
        persona: plankaSeatsCfg.seatingPersona,
      })
    : null;
  const plankaSeats =
    plankaSeatsCfg && seatSeating && secretStore
      ? new PlankaSeats({
          admin: new PlankaSeatAdminClient({
            credsDir: plankaSeatsCfg.adminDir,
            urlTemplate: plankaSeatsCfg.urlTemplate,
          }),
          seating: seatSeating,
          store: secretStore,
          audit,
          tenants: plankaSeatsCfg.tenants,
          emailDomain: plankaSeatsCfg.emailDomain,
        })
      : null;
  if (plankaSeatsCfg && !plankaSeats)
    log.warn(
      'per-seat Planka identity is on but the tenant JWT signer or the secret store is missing; seats stay off',
    );
  const specialists = new Specialists({
    repo: new PgSpecialistRepo(pool),
    audit,
    directives,
    plankaSeats,
    // Template authority: the catalog this spoke's sidecar read from its mounted pack (telemetry).
    templates: (slug) => telemetry.templateCatalog(slug),
    entitlement: async (slug) => {
      const tenant = await tenants.get(slug);
      let text = '';
      let hubText = '';
      let modulesText = '';
      if (github && cfg.fleet?.repo) {
        const ref = cfg.fleet.base || 'main';
        try {
          const file = await github.getFile(cfg.fleet.repo, `spokes/${slug}/values.yaml`, ref);
          text = file?.text || '';
        } catch (err) {
          log.warn('specialist entitlement fleet read failed', { slug, error: err.message });
        }
        try {
          const hub = await github.getFile(cfg.fleet.repo, 'hub/values.yaml', ref);
          hubText = hub?.text || '';
        } catch (err) {
          log.warn('specialist entitlement hub read failed', { slug, error: err.message });
        }
      }
      if (github && cfg.fleet?.repo) {
        try {
          const file = await github.getFile(
            cfg.fleet.repo,
            `spokes/${slug}/modules.yaml`,
            cfg.fleet.base || 'main',
          );
          modulesText = file?.text || '';
        } catch {
          /* An unreadable module file never authorizes provisioning. */
        }
      }
      return readSpokeEntitlement(text, tenant?.budgets || {}, { hubText, slug, modulesText });
    },
  });
  // Production publish and rollback are site-publish. A runtime specialist must not file one.
  requests.runtimeSpecialist = (slug, persona) => specialists.repo.get(slug, persona);
  if (plankaSeats) {
    // Restart safety: finish seats a previous process left mid-way. Never blocks startup.
    specialists
      .resumePlankaSeats(plankaSeatsCfg.tenants)
      .then((done) => {
        if (done.length) log.info('specialist planka seats resumed', { seats: done });
      })
      .catch((err) => log.warn('specialist planka seat resume failed', { error: err.message }));
  }
  let sitePublishConfig = {};
  let sitePublishGate = 'tenant-user';
  try {
    sitePublishConfig = parseSitePublish(cfg.sitePublish);
    sitePublishGate = parseSitePublishGate(cfg.sitePublishGate);
  } catch (err) {
    log.error(`configuration error: ${err.message} (refusing to start)`);
    process.exit(2);
  }
  const hubRealm = cfg.oidc.enabled
    ? (cfg.oidc.issuers || []).find((i) => i.binding === 'hub')
    : null;
  requests.sitePublish = new SitePublishVerifier({
    config: sitePublishConfig,
    gateDefault: sitePublishGate,
    github,
    graph: new TeamsGraph({ gcp: secretStore }),
    siteRepos: requests.siteRepos,
    hub: hubRealm ? { issuer: hubRealm.issuer, jwksUrl: hubRealm.jwksUrl } : null,
    countApplied: async (slug, since) =>
      (await requests.list({ slug, status: 'applied', limit: 500 })).filter(
        (x) => x.kind === 'site-publish' && Date.parse(x.appliedAt) >= since,
      ).length,
  });
  const buildAcceptance = new BuildAcceptance({
    pool,
    audit,
    pulseTokens: requests.sitePublish?.pulseTokens || null,
    approversByTenant: sitePublishConfig,
  });
  // Site-review read model (WR04): manifests from the tenant docs bucket, the content repo through the GitHub App.
  const sitereview = new SiteReview({
    objects,
    github,
    audit,
    requests,
    siteRepos: requests.siteRepos,
    sitePublish: sitePublishConfig,
    bucketTemplate: objects ? cfg.siteBucketTemplate : '',
    pulseUrlTemplate: cfg.pulseRender.pulseUrlTemplate,
  });
  // Deterministic promote-current-dev (sitepromote.js): start returns the exact-SHA promotion pull request
  // without the check wait; continue checks the gate once, merges when it is green, and files exactly one
  // needs-human site-publish for the merge sha. The body-less call still waits inline.
  const sitePromote = new SitePromote({
    github,
    requests,
    siteRepos: requests.siteRepos,
    devBuild: (slug) => sitereview.devBuild(slug),
    audit,
  });
  // A site-publish request created or moved drops the cached site-review status (RO02): Pulse sees the new state at once.
  requests.onSiteChange = (slug) => sitereview.invalidateStatus(slug);
  const siterender = new SiteRender({
    ...cfg.siteRender,
    audit,
    namespaceOf: (slug) => diagnostics.namespaceForSlug(slug),
    prodUrlOf: async (slug) =>
      sitereview.enabled ? (await sitereview.status(slug))?.prod?.url || null : null,
  });
  const renders = new RenderService({
    url: cfg.render.url,
    timeoutMs: cfg.render.timeoutMs,
    auth: cfg.render.auth,
    audience: cfg.render.audience,
    coldStartRetries: cfg.render.coldStartRetries,
    signer: tenantJwt,
    audit,
  });
  const breakglass = new Breakglass({ pool, audit });
  // Lessons (fleet self-improvement PRD F1): mirrored from support requests, read by the digest.
  const lessons = new Lessons({ pool, audit });
  requests.lessons = lessons;
  // Scope drift (P1e): a hub persona's live token against the role table, as a lesson. Read-only.
  const scopeDrift = new ScopeDrift({ audit, lessons, hubSlug: cfg.hub.tenantSlug });
  const tokens = new Tokens({
    pool,
    audit,
    gcp: secretStore,
    secretTemplate: cfg.tenantTokenSecretTemplate,
    tenants,
    hubSlug: cfg.hub.tenantSlug,
    hubAgentSecretTemplate: cfg.hubAgentTokenSecretTemplate,
  });
  const reviewerGithub =
    github &&
    cfg.reviewerGithub.appId &&
    cfg.reviewerGithub.installationId &&
    cfg.reviewerGithub.privateKeyPem
      ? new GitHubClient({
          appId: cfg.reviewerGithub.appId,
          installationId: cfg.reviewerGithub.installationId,
          privateKeyPem: cfg.reviewerGithub.privateKeyPem,
          userAgent: 'axle-control-api-reviewer',
        })
      : null;
  // Tenant auto-merge (plan C61, lane Q13): paths default to the tenant routine paths; `off` disables.
  // Per-tenant RUNNER_TENANT_REPOS entries may override autoMerge for their repository.
  const tenantAutoMerge = parseTenantAutoMerge(cfg.reviews.tenantAutoMerge, {
    paths: cfg.reviews.tenantPaths,
  });
  const tenantPolicies = parseTenantPolicies(cfg.runners.tenantRepos, {
    paths: cfg.runners.tenantPaths,
    ops: cfg.runners.tenantOps,
  });
  const pageforge = new PageforgeService({
    objects,
    bucketTemplate: cfg.siteBucketTemplate,
    pulseUrlTemplate: cfg.pulseRender.pulseUrlTemplate,
    renders,
    audit,
  });
  const pulserender = new PulseRender({
    sidecarUrlTemplate: cfg.siteRender.sidecarUrlTemplate,
    timeoutMs: cfg.siteRender.timeoutMs,
    pulseUrlTemplate: cfg.pulseRender.pulseUrlTemplate,
    github,
    tenantPolicies,
    maxFileBytes: cfg.repos.maxFileBytes,
    audit,
    namespaceOf: (slug) => diagnostics.namespaceForSlug(slug),
  });
  // `fleet` carries policies/merge-classes.yaml: a behind head is classified before it is updated, and a
  // red (b / core) pull request is left to a human (reviews.js updateBehindBranch).
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      ...cfg.reviews,
      llmProxyAdminKey: cfg.llmProxy.adminKey,
      codingModel: cfg.runners.llm.model,
      autoMerge: parseAutoMerge(cfg.reviews.autoMerge),
      tenantAutoMerge,
      tenantAutoMergeOverrides: tenantAutoMergeOverrides(tenantPolicies),
      tenantReadyRepos: tenantReadyRepos(tenantPolicies),
      tenantWikiReviewers: tenantWikiReviewers(tenantPolicies),
      tenantPolicies,
      hubSlug: cfg.hub.tenantSlug,
      sweepRepos: cfg.runners.allowedRepos,
      fleet: { ...cfg.fleet, mergeClassesPath: cfg.repos.mergeClassesPath },
      mergeHumanLogins: cfg.repos.mergeHumanLogins,
      mergeReviewerLogins: cfg.repos.mergeReviewerLogins,
      runnerAuthor: cfg.runners.author,
      softwareFactory: cfg.softwareFactory,
      modelAuth,
    },
    lessons,
    directives,
    chat: chat.enabled ? chat : null,
  });
  // Tenant-key Planka reads (no persona). Card dispatch and the C72 Human Review check use it.
  // A report that cannot see its card is an audited refusal. This path does not add a board member.
  const plankaCards = tenantJwt
    ? new GatewayToolClient({ url: cfg.sweep.gatewayUrl, tenantJwt, server: 'planka' })
    : null;
  // Failure cards are written as the runner report persona. That persona is the board
  // editor on Builds. The tenant Planka key can read a board it is not a member of, and
  // Planka then answers 404 List not found on planka_create_card.
  const artefactRegister = new BuiltArtefactRegister({
    pool,
    audit,
    github,
    tenantPolicies,
    plankaClient: plankaCards,
    plankaPersona: cfg.runners.reportPersona,
  });
  const refusedRequests = new RefusedBuildRequests({
    pool,
    audit,
  });
  // Runner -> card reports as coding-agent (plan C63): the same gateway path as the sweep, with the persona header.
  const reporter = new RunnerReporter({
    client:
      tenantJwt && cfg.runners.cardReports
        ? new GatewayToolClient({
            url: cfg.sweep.gatewayUrl,
            tenantJwt,
            persona: cfg.runners.reportPersona,
          })
        : null,
    audit,
    persona: cfg.runners.reportPersona,
  });
  // llm runner tasks (plan C62): per-run LiteLLM keys through the admin API; null when the admin key is absent.
  const llmKeys =
    cfg.runners.llm.enabled && cfg.runners.llm.adminKey
      ? new LitellmKeys({ url: cfg.runners.llm.proxyUrl, adminKey: cfg.runners.llm.adminKey })
      : null;
  const codingGateway = new GatewayCodingTurn({
    url: cfg.runners.codingGateway?.url || '',
    token: cfg.runners.codingGateway?.token || '',
    timeoutMs: cfg.runners.codingGateway?.timeoutMs,
  });
  const spokeCoding = new SpokeCodingTurn({
    sidecarUrlTemplate: cfg.siteRender?.sidecarUrlTemplate || '',
    timeoutMs: cfg.runners.codingGateway?.timeoutMs,
    namespaceOf: (slug) =>
      diagnostics?.namespaceForSlug ? diagnostics.namespaceForSlug(slug) : `spoke-${slug}`,
  });
  // Pulse and claim read GatewayCodingTurn.enabled and SpokeCodingTurn.enabled.
  // A token without a URL is not a ready hub gateway.
  modelAuth.codingGateway = codingGateway;
  modelAuth.spokeCoding = spokeCoding;
  // Write-time canonical GitHub issue ownership lock (#2408, #2461, #2575). Off unless RUNNER_ISSUE_OWNERSHIP_ENABLED=true.
  const issueOwnership = cfg.runners.issueOwnership?.enabled
    ? new IssueOwnershipCoordinator({
        pool,
        github,
        cards: plankaCards,
        audit,
        claimTtlMs: cfg.runners.issueOwnership.claimTtlSeconds * 1000,
        reservationTtlSeconds: cfg.runners.issueOwnership.reservationTtlSeconds,
        tenants: cfg.runners.issueOwnership.tenants,
        boards: cfg.runners.issueOwnership.boards,
      })
    : null;
  const delegatedFollowup = new DelegatedFollowupService({
    store: new PgDelegatedFollowupStore(pool),
    github,
    audit,
    hubSlug: cfg.hub.tenantSlug,
    onOwnerRoute: async ({ link, event }) => {
      const targetAgent = link.ownerAgent || cfg.hub?.seats?.triage || 'main';
      if (!directives || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(targetAgent)) return;
      const prRef = event.repo && event.prNumber ? `${event.repo}#${event.prNumber}` : '';
      const message = [
        `Delegated work follow-up (${event.transitionKind}) for ${prRef || `card ${link.cardId}`}.`,
        event.blocker ? `Blocker: ${event.blocker}` : '',
        event.nextAction ? `Next action: ${event.nextAction}` : '',
        'Do not mark intentionally-idle waiting on reviewer. Do not grant write permissions or auto-spend.',
      ]
        .filter(Boolean)
        .join('\n');
      await directives.create(
        cfg.hub.tenantSlug,
        {
          type: 'run-turn',
          reason:
            `delegated follow-up ${event.transitionKind} on ${prRef || link.cardId || link.id}`.slice(
              0,
              500,
            ),
          ticket: link.cardId || prRef || link.id,
          params: {
            agent: targetAgent,
            cardId: link.cardId || `pr-${event.prNumber || link.id}`,
            boardId: '',
            rule: 'REPORT',
            message,
            timeoutSeconds: Math.min(cfg.sweep.turnTimeoutSeconds || 300, 600),
            tools: ['planka_get_card', 'planka_list_comments', 'planka_create_comment'],
            model: cfg.sweep.turnModel || 'default',
            correlationId: `followup:${event.id}`,
          },
        },
        { requester: 'control-api' },
      );
    },
  });
  reviews.delegatedFollowup = delegatedFollowup;
  const runnerThreadBindings = new PgThreadBindings({ pool });
  const runnerThreadPoster =
    cfg.chat.url && cfg.chat.token
      ? createMattermostPoster({
          url: cfg.chat.url,
          token: cfg.chat.token,
          team: cfg.chat.team,
        })
      : null;
  let runners;
  const runnerNotifications = new RunnerNotifications({
    store: new PgRunnerNotificationStore(pool),
    directives,
    audit,
    hubSlug: cfg.hub.tenantSlug,
    plankaClient: reporter.client || plankaCards,
    reportPersona: cfg.runners.reportPersona,
    turnModel: cfg.sweep.turnModel || runTurnModel(),
    turnTimeoutSeconds: Math.min(cfg.sweep.turnTimeoutSeconds || 300, 600),
    runnerLookup: (id) => runners.get(id),
    originResolver: async ({ slug, cardId, runnerId }) => {
      if (cardId) {
        const bindings = await runnerThreadBindings.forCard(cardId).catch(() => []);
        if (bindings.length) {
          const b = bindings[0];
          return {
            originChannel: cfg.hubChat.provider === 'teams' ? 'teams' : 'mattermost',
            originThreadId: b.rootId || '',
            originConversationId: b.channelId || b.channelName || '',
          };
        }
      }
      if (slug === cfg.hub.tenantSlug) {
        const links = runnerId
          ? await delegatedFollowup.store.findLinksByRunner(cfg.hub.tenantSlug, runnerId)
          : cardId
            ? await delegatedFollowup.store.findLinksByCard(cfg.hub.tenantSlug, cardId)
            : [];
        if (links.length) {
          const l = links[0];
          return {
            originChannel: l.door || 'openwebui',
            originConversationId: l.conversationId || '',
            originPrincipalSubject: l.principalSubject || '',
            originPrincipalEmail: l.principalEmail || '',
            ownerPersona: l.ownerAgent || '',
          };
        }
      }
      return null;
    },
    deliverConversation: async ({
      subscription,
      message,
      terminalState,
      terminalError,
      terminalPrUrl,
    }) => {
      const channel = subscription.originChannel || '';
      if (channel === 'openwebui' || (subscription.originPrincipalSubject && delegatedFollowup)) {
        const statusForFollowup =
          terminalState === 'completed'
            ? 'succeeded'
            : terminalState === 'timed_out'
              ? 'timed-out'
              : terminalState;
        const out = await delegatedFollowup.handleRunnerReport({
          slug: subscription.slug,
          runnerId: subscription.runnerId,
          cardId: subscription.cardId,
          status: statusForFollowup,
          pr: terminalPrUrl ? { url: terminalPrUrl } : null,
          error: terminalError || '',
        });
        if (out?.matched > 0) return { ok: true };
      }
      if (
        subscription.originThreadId &&
        (channel === 'mattermost' || (!channel && cfg.hubChat.provider === 'mattermost')) &&
        runnerThreadPoster
      ) {
        const res = await runnerThreadPoster({
          channelId: subscription.originConversationId || '',
          rootId: subscription.originThreadId,
          message,
        });
        return res.ok
          ? { ok: true, postId: res.id || '' }
          : { ok: false, error: res.reason || 'mattermost post failed' };
      }
      if (
        (channel === 'teams' || (!channel && cfg.hubChat.provider === 'teams')) &&
        typeof hubChat.transport?.postInThread === 'function' &&
        (subscription.originConversationId || subscription.originThreadId)
      ) {
        const res = await hubChat.transport.postInThread({
          channelId: subscription.originConversationId || '',
          threadId: subscription.originThreadId || '',
          message,
        });
        return res?.ok
          ? { ok: true, postId: res.postId || '' }
          : { ok: false, error: res?.reason || 'teams post failed' };
      }
      if (
        chat?.enabled &&
        (channel === 'hub-chat' || channel || subscription.originConversationId)
      ) {
        const res = await chat.post(message, {
          runner: subscription.runnerId,
          cardId: subscription.cardId || undefined,
          terminal: true,
        });
        return res?.ok === false
          ? { ok: false, error: res.reason || 'hub chat post failed' }
          : { ok: true, postId: res?.postId || '' };
      }
      if (
        channel ||
        subscription.originThreadId ||
        subscription.originConversationId ||
        subscription.originPrincipalSubject
      ) {
        return { ok: false, error: 'no configured delivery transport for origin channel' };
      }
      return { ok: true, skipped: 'no_origin' };
    },
  });
  runners = new Runners({
    pool,
    kube,
    audit,
    github,
    chat: chat.enabled ? chat : null,
    reviews,
    reporter,
    llmKeys,
    directives,
    codingGateway,
    modelAuth,
    spokeCoding,
    buildAcceptance,
    issueOwnership,
    requests,
    delegatedFollowup,
    runnerNotifications,
    // C72: tenant-key Planka reads, so the hub topology owns check can see Human Review without a persona key.
    cards: plankaCards,
    // SharePoint media fetch: same tenant JWT the gateway turns into X-Axle-Tenant + signature. No new credential.
    sharepoint: tenantJwt
      ? new GatewayToolClient({
          url: cfg.sweep.gatewayUrl,
          tenantJwt,
          server: 'sharepoint',
          timeoutMs: 60_000,
        })
      : null,
    config: {
      ...cfg.runners,
      repoPolicies: parseRepoPolicies(cfg.runners.repoPolicies),
      tenantRepos: parseTenantRepos(cfg.runners.tenantRepos),
      tenantPolicies,
      hubSlug: cfg.hub.tenantSlug,
      softwareFactory: cfg.softwareFactory,
    },
  });
  // Machine-enforced check-fix loop (WT units 5 & 7; Spoke Build Lane L219 / PL F11).
  // Inert until RUNNER_CHECKFIX_ENABLED=true.
  const checkfix = new CheckFixLoop({
    pool,
    audit,
    github,
    reviews,
    runners,
    config: {
      ...cfg.runners.checkfix,
      hubSlug: cfg.hub.tenantSlug,
    },
  });
  const previousOnComplete = directives.onComplete;
  directives.onComplete = async (directive) => {
    await previousOnComplete?.(directive);
    await reportSubagentDirective(directive, {
      client: reporter.client,
      persona: reporter.persona,
      audit,
      loadScope: (runId) => reporter.loadScope?.(runId),
      revokeScope: (runId) => reporter.revokeScope?.(runId),
    });
    if (directive?.type === 'run-subagent') {
      const params = directive.params || {};
      const raw = directive.result;
      const result = raw && typeof raw === 'object' ? raw : {};
      let state = '';
      if (directive.status === 'done' && result.status === 'succeeded') state = 'succeeded';
      else if (directive.status === 'failed') state = 'failed';
      else if (directive.status === 'timed-out' || result.status === 'timed-out') {
        state = 'timed-out';
      }
      if (state) {
        await runners.deliverCardResult({
          runId: params.runId,
          slug: directive.slug,
          cardId: params.cardId,
          state,
          reply: typeof result.reply === 'string' ? result.reply : '',
        });
      }
    }
    await runners.noteResultOutcome(directive);
    await specialistDirectiveFollowup(directive, { specialists, directives });
  };
  // module-optin site (WR17): cookie secret, one fleet PR, seed brief, CI PR, Argo poll (siteprovision.js).
  requests.siteProvision = new SiteProvisioner({
    secrets,
    runners,
    github,
    kube,
    audit,
    chat: chat.enabled ? chat : null,
    fleet: cfg.fleet,
    argocdNamespace: cfg.diagnostics.argocdNamespace,
    cloudProvider: cfg.cloud.provider,
    edge: cfg.siteEdge,
    siteBucketTemplate: cfg.siteBucketTemplate,
    contentPublisher: {
      tenantId: cfg.cloud.azure.tenantId,
      clientId: cfg.cloud.azure.contentPublisherClientId,
      subscriptionId: cfg.cloud.azure.subscriptionId,
      publishRunner: cfg.cloud.azure.publishRunner,
    },
  });
  // Spoke source reads use the same tenant policies and GitHub App as runners. No job, no token mint.
  const tenantSource = new TenantSource({
    github,
    audit,
    config: {
      tenantPolicies: runners.cfg.tenantPolicies,
      maxFileBytes: cfg.repos.maxFileBytes,
      githubAppSlug: cfg.github.appSlug,
    },
  });
  const tenantDatasets = new TenantDatasets({
    github,
    audit,
    config: { tenantPolicies: runners.cfg.tenantPolicies, maxFileBytes: cfg.repos.maxFileBytes },
  });
  // Stale-draft PR sweeper (PRC2): deterministic, daily, no model. Card reports ride the runner report
  // persona's gateway client (the same governed path as plan C63).
  const staleDrafts = new StaleDraftSweeper({
    github,
    pool,
    audit,
    cards:
      tenantJwt && cfg.runners.cardReports
        ? new GatewayToolClient({
            url: cfg.sweep.gatewayUrl,
            tenantJwt,
            persona: cfg.runners.reportPersona,
          })
        : null,
    config: { ...cfg.staleDrafts, hubSlug: cfg.hub.tenantSlug },
  });
  const digest = new Digest({
    github,
    pool,
    audit,
    config: {
      ...cfg.digest,
      hubSlug: cfg.hub.tenantSlug,
      specialistAuditIngestConfigured: Boolean(cfg.gatewayAuditToken),
    },
    chat: chat.enabled ? chat : null,
    lessons,
    staleDrafts,
  });
  const tenantContentRepos = Object.fromEntries(
    Object.entries(tenantPolicies).map(([slug, entries]) => [
      slug,
      entries.map((entry) => entry.repo),
    ]),
  );
  const issueCallerLinks = new PgIssueCallerLinkStore(pool);
  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    issueCallerLinks,
    recordedApprovals: (repo, number, opts) => reviews.recordedApprovals(repo, number, opts),
    runnerDispatchers: (repo, number, headRef) => runners.dispatchersForPull(repo, number, headRef),
    config: {
      ...cfg.repos,
      tenantContentRepos,
      hubSlug: cfg.hub.tenantSlug,
      fleet: cfg.fleet,
      requireIndependentVerification: cfg.reviews.requireIndependentVerification === true,
      reviewAllSources: cfg.reviews.reviewAllSources === true,
      runnerAuthor: cfg.runners.author,
      githubAppSlug: cfg.github.appSlug,
      deploymentTier: cfg.observerTokens.deploymentTier,
      platformTestbedCallers: cfg.testbedVerification.platformTestbedCallers,
    },
  });
  // Forwarded spoke writes refuse a caller that names a spoke hosted on this hub.
  repos.spokeTenantExists = async (slug) => Boolean(await tenants.get(slug));
  // Intersect stale-draft sweep scope with REPOS_ALLOWLIST when configured (fail closed).
  staleDrafts.repoAllowlist = repos.rules.length ? repos.rules : null;
  const githubExtensions = new GitHubExtensions({
    github,
    repos,
    audit,
    config: cfg.githubPlatformExtensions,
  });
  // Customer-edge docs_read of the platform repo. The local App 404s; the hub reads it.
  const docs = new Docs({
    github,
    config: cfg.digest,
    platformRepo: (fullName) => repos.docsDelegate(fullName),
  });
  // Spoke platform-repo access (card 1906931252812842192): a plain spoke agent files and reads
  // through the fleet App. Filing is on unless SPOKE_ISSUE_ENABLED is off or the slug is opted out.
  // Hub agents and hub admin assistants use repos_issue_create and the repos read routes (spoke-issue.js, repos.js).
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests,
    tenants,
    config: cfg.repos.spokeIssue,
  });
  // Dedicated GitHub App for product director issue decisions (issue #1665); never shared with Repos.
  const productDecisionGithub =
    cfg.repos.productDecision.appId &&
    cfg.repos.productDecision.installationId &&
    cfg.repos.productDecision.privateKeyPem
      ? new GitHubClient({
          appId: cfg.repos.productDecision.appId,
          installationId: cfg.repos.productDecision.installationId,
          privateKeyPem: cfg.repos.productDecision.privateKeyPem,
          apiBase: cfg.github.apiBase,
          userAgent: 'axle-control-api-product-decision',
        })
      : null;
  const productDecisions = new ProductIssueDecisions({
    github: productDecisionGithub,
    audit,
    tenants,
    config: {
      org: cfg.repos.org,
      repo: cfg.repos.spokeIssue.repo.includes('/')
        ? cfg.repos.spokeIssue.repo
        : cfg.repos.org
          ? `${cfg.repos.org}/${cfg.repos.spokeIssue.repo}`
          : cfg.repos.spokeDefaults?.platformRepo || cfg.repos.spokeIssue.repo,
      hubSlug: cfg.hub.tenantSlug,
      tenant: cfg.repos.productDecision.tenant,
      persona: cfg.repos.productDecision.persona,
      dailyCap: cfg.repos.productDecision.dailyCap,
    },
  });
  // Hub Firecrawl proxy. Disabled config still constructs so the routes answer 503
  // with the flag reason instead of "not configured".
  const firecrawl = new FirecrawlProxy({ config: cfg.firecrawl, audit });
  const firecrawlScheduler = new FirecrawlScheduler({ proxy: firecrawl });
  // Diagnostics lane (hub-agent capabilities plan 4.2): read-only pods, logs, events, Argo CD state for
  // personas; needs the Kubernetes client. Null -> the routes answer 503.
  const diagnostics =
    cfg.diagnostics.enabled && kube
      ? new Diagnostics({
          kube,
          tenants,
          audit,
          config: {
            ...cfg.diagnostics,
            namespacePrefix: cfg.k8s.namespacePrefix,
            hubSlug: cfg.hub.tenantSlug,
          },
        })
      : null;
  const spokeDecommissionPreview = new SpokeDecommissionPreview({
    enabled: cfg.spokeDecommissionPreview.enabled,
    hubSlug: cfg.hub.tenantSlug,
    tenants,
    diagnostics,
    namespacePrefix: cfg.k8s.namespacePrefix,
  });
  // Hub Pulse Secrets page (PULSE-SECRETS.1): expected-name sources for the metadata inventory. Open requests, and
  // ExternalSecret remoteRef keys in the diagnostics namespace allowlist (needs externalsecrets list in the cluster
  // role; without it the inventory answers `unavailable.externalSecrets`).
  secrets.requests = requests;
  secrets.kube = kube;
  secrets.namespaceSource = diagnostics ? () => diagnostics.namespaces() : null;
  // Tenant window spend from LiteLLM spend logs (plan C23, D7): the route and the sweep's spend source.
  // Unconfigured (no LITELLM_SPEND_KEY): route 503, sweep spend null (its two spend rules stay quiet).
  const spend = new SpendClient(cfg.spend);
  // Deterministic project sweep (plan C20): no model; tenant JWTs minted here.
  const sweepThresholds = parseThresholds(cfg.sweep.thresholds);
  const sweepTenants = parseSweepTenants(cfg.sweep.tenants, {
    mode: cfg.sweep.mode,
    thresholds: sweepThresholds,
  });
  // Planka name -> persona id. The hub slug gets the chief-of-staff builtin (carlos -> main) even when
  // SWEEP_PERSONA_ALIASES is unset, so an image-only roll wakes that account. Configured keys override.
  const personaAliases = personaAliasMaps(Object.keys(sweepTenants), {
    configured: cfg.sweep.personaAliases || {},
    hubSlug: cfg.hub.tenantSlug,
  });
  // The model both issuers put in a run-turn (RUN_TURN_MODEL within the allowlist; fails at boot otherwise).
  // Default is the `agent` sentinel so the persona's chain runs. RUN_TURN_AGENT_CHAIN=0 pins litellm/default.
  const turn = { model: runTurnModel() };
  const sweep = new Sweep({
    pool,
    audit,
    tenantJwt,
    gatewayUrl: cfg.sweep.gatewayUrl,
    directives,
    lessons,
    github,
    repos,
    softwareFactory: cfg.softwareFactory,
    config: {
      ...cfg.sweep,
      thresholds: sweepThresholds,
      tenants: sweepTenants,
      turn,
      personaAliases,
      humanEscalation: cfg.assistantKit.humanEscalation,
    },
    spend: spend.enabled ? (slug, sinceIso) => spend.spendForSweep(slug, sinceIso) : null,
    // One card-only retry. The body is the card URL; runner state rides beside it and never includes the brief.
    recover: ({ slug, card, previous }) =>
      runners.dispatchCard(
        { card },
        { kind: 'hub-agent', slug, persona: 'control-api' },
        { slug, previous, route: slug === cfg.hub.tenantSlug ? 'hub' : 'tenant' },
      ),
  });
  // Fast path (plan C22): the 5-minute mention / report / human-comment check over the sweep's tenants and
  // modes, sharing the sweep's gateway client; act mode issues the bounded run-turn through `directives`.
  const fastpath = new FastPath({
    pool,
    audit,
    client: sweep.client,
    directives,
    github,
    delegatedFollowup,
    config: {
      ...cfg.fastpath,
      mode: cfg.sweep.mode,
      tenants: sweepTenants,
      turn,
      personaAliases,
      hubSlug: cfg.hub.tenantSlug,
    },
  });
  const assistantSessions = new AssistantSessions({
    signer: tenantJwt,
    pool,
    hubId: cfg.assistantSession.hubId,
    writeCap: cfg.assistantSession.writeCap,
    audit,
    slug: cfg.hub.tenantSlug,
  });
  const hubPlankaClient = tenantJwt
    ? new GatewayToolClient({ url: cfg.sweep.gatewayUrl, tenantJwt, server: 'planka' })
    : null;
  const hubPlanka = new HubPlanka({
    slug: cfg.hub.tenantSlug,
    config: cfg.hubPlanka,
    audit,
    client: hubPlankaClient,
    // Same client, but writes pass { human } and mint a different audience. Null
    // while HUB_PLANKA_HUMAN_WRITES is off, so a write cannot use the hub tenant token.
    humanClient: cfg.hubPlanka.humanWrites ? hubPlankaClient : null,
    assistantSessions,
    issueOwnership,
  });
  // Hub Mattermost on Axle MCP. Writes use HUB_MATTERMOST_ASSISTANT_TOKEN and
  // fail closed when it is unset. Reads use that token when set, otherwise
  // hub_chat_credentials via Conversations. Chat url/team reuse the hub
  // Mattermost notifier config. Bot token is never passed.
  // mentionGuard is attached after the mention queue exists. The loop guard is
  // shared with the mention router so both directions use one count.
  const mentionLoopGuard = new MentionLoopGuard({ config: cfg.mentionRouter });
  // Hub admin policy (PRD hub-admin-kit F7, F9). Off unless HUB_ADMIN_POLICY_ENABLED; then the reply check applies.
  const hubAdminPolicy = new HubAdminPolicy({
    github,
    config: cfg.hubAdminPolicy,
    audit,
    slug: cfg.hub.tenantSlug,
  });
  sweep.policy = hubAdminPolicy.enabled ? hubAdminPolicy : null;
  // When hub-admin policy is configured, stale-draft sweep intersects policy.pr_cleanup fail-closed.
  staleDrafts.policy = cfg.hubAdminPolicy.enabled ? hubAdminPolicy : null;
  hubPlanka.eventVisibility = new CardEventVisibility({
    pool,
    slug: cfg.hub.tenantSlug,
    gateway: (name, args) => hubPlanka.gateway(name, args),
    policy: hubAdminPolicy,
    agents: [
      ...Object.keys(personaAliases[cfg.hub.tenantSlug] || {}),
      'main',
      'engineering',
      'reviewer',
      'coding-agent',
      'coding_agent',
      'hub-admin-assistant',
      'sonya-support',
      'mateo-reliability',
      'diego-deployment',
      'miguel-model-ops',
    ],
  });
  // Hub memory notes (PRD hub-admin-kit 6.10.2). Off unless HUB_MEMORY_ENABLED; callers as operator_policy.
  // Search (6.10 Reader, HAK-M3) reaches the hub sidecar's /memory/search through SIDECAR_URL_TEMPLATE.
  const hubMemory = new HubMemory({
    pool,
    audit,
    config: { ...cfg.hubMemory, callers: cfg.hubAdminPolicy.callers },
    slug: cfg.hub.tenantSlug,
    assistantSessions,
    palace: {
      sidecarUrlTemplate: cfg.siteRender.sidecarUrlTemplate,
      namespaceOf: async (slug) =>
        diagnostics
          ? diagnostics.namespaceForSlug(slug)
          : Diagnostics.tenantNamespace(
              (await tenants.get(slug)) || { slug },
              cfg.k8s.namespacePrefix,
            ),
    },
  });
  // Terminal hub coding runs file one memory fact. The runner token is not a hub-admin caller.
  runners.hubMemory = hubMemory;
  const hubMattermost = new HubMattermost({
    slug: cfg.hub.tenantSlug,
    config: {
      ...cfg.hubMattermost,
      url: cfg.chat.url,
      team: cfg.chat.team,
    },
    audit,
    credentials: conversations,
    loopGuard: mentionLoopGuard,
    decisionGuard: hubAdminPolicy.enabled ? hubAdminPolicy : null,
    assistantSessions,
  });
  // Hub runners on Axle MCP: the Runners service with the human principal; flags default off.
  const hubRunners = new HubRunners({
    slug: cfg.hub.tenantSlug,
    config: cfg.hubRunners,
    audit,
    runners,
  });
  const plankaSecrets = parsePlankaWebhookSecrets(
    cfg.plankaWebhook.secrets,
    cfg.plankaWebhook.secret,
  );
  const foundry = new Foundry({
    config: cfg.foundry,
    audit,
    hubSlug: cfg.hub.tenantSlug,
    tokenSource: cfg.foundry.enabled ? () => identity.token('management') : async () => '',
  });
  log.info('foundry reads', {
    enabled: foundry.enabled,
    location: cfg.foundry.location || null,
  });
  // LiteLLM management (docs/plan/llm-proxy-management-plan.md; PRD 12.1 policies): typed reads, the
  // allowlist reconciler and the probe. The allowlist comes from the fleet repo on `main` through the GitHub App.
  const llmproxy = new LlmProxy({
    github,
    audit,
    config: {
      ...cfg.llmProxy,
      fleet: {
        repo: cfg.fleet.repo,
        base: cfg.fleet.base,
        allowlistPath: cfg.llmProxy.allowlistPath,
      },
      hubSlug: cfg.hub.tenantSlug,
    },
  });
  const llmkeyprovision = new LlmKeyProvision({
    llmproxy,
    github,
    gcp: secretStore,
    tenants,
    secrets,
    audit,
    fleet: cfg.fleet,
    hubSlug: cfg.hub.tenantSlug,
  });
  // Budget reconcile (docs/prd/budget-control-plane.md phase 1): fleet budgets -> LiteLLM teams / key caps,
  // spoke-cap thresholds to audit + hub chat. The only LiteLLM budget writer; off unless LLM_BUDGET_SYNC_MODE says so.
  const llmbudget = new BudgetReconciler({
    llmproxy,
    github,
    audit,
    chat: chat.enabled ? chat : null,
    config: {
      ...cfg.llmProxy.budgets,
      fleet: {
        repo: cfg.fleet.repo,
        base: cfg.fleet.base,
        spokesPath: cfg.llmProxy.budgets.spokesPath,
        hubValuesPath: cfg.llmProxy.budgets.hubValuesPath,
      },
      excludeAliases: cfg.llmProxy.excludeAliases,
      hubSlug: cfg.hub.tenantSlug,
    },
  });

  const seeded = await tenants.seedFromRoster(cfg.roster.path);
  log.info('roster seeded', { tenants: seeded, path: cfg.roster.path || null });

  const queueConfig = assistantWorkQueueConfig(cfg.mentionRouter, cfg.assistantQueue);
  const serviceAccountCallers = queueConfig.enabled
    ? (queueConfig.queue?.callers || []).filter((c) => c.kind === 'service-account')
    : [];
  const serviceAccountCallersSource = cfg.mentionRouter.enabled
    ? 'MENTION_ROUTER_QUEUE_CALLERS'
    : 'ASSISTANT_QUEUE_CALLERS';
  // IT operator human principal (ADR-010 (1), OP03): only with OIDC_ISSUERS set; otherwise every JWT is refused.
  const oidc = cfg.oidc.enabled
    ? new OidcVerifier({
        config: { ...cfg.oidc, serviceAccountCallers, serviceAccountCallersSource },
      })
    : null;
  if (oidc)
    log.info('human principal enabled', {
      issuers: oidc.issuers,
      audiences: cfg.oidc.audiences,
      mfaRequired: cfg.oidc.mfaRequired,
      groups: Object.keys(cfg.oidc.groupRoles),
    });
  const authenticator = createAuthenticator({
    hubToken: cfg.hubToken,
    gatewayAuditToken: cfg.gatewayAuditToken,
    mcpGithubToken: cfg.mcpGithubToken,
    mcpPlankaToken: cfg.mcpPlankaToken,
    mcpPageforgeToken: cfg.mcpPageforgeToken,
    lookupTenantToken: (h) => tokens.lookup(h),
    lookupRunnerToken: runners.enabled ? (h) => runners.lookupBootstrap(h) : null,
    oidc,
    verifyPlatformEdge: createPlatformEdgeVerifier({ callers: cfg.repos.platformCallers }),
    verifyAssistantSession: (token) => assistantSessions.verify(token),
    observerTokensEnabled: cfg.observerTokens.enabled,
    partnerTelemetryEnabled: cfg.partnerTelemetry.enabled,
  });
  const teamspackage = new TeamsPackage({
    github,
    gcp: secretStore,
    audit,
    fleet: cfg.fleet,
    hub: { slug: cfg.hub.tenantSlug, hostname: cfg.hub.hostname },
  });
  const graphPermissions = new GraphPermissions({
    github,
    graphClient: hubChat.teamsClient,
    fleet: cfg.fleet,
    hub: { slug: cfg.hub.tenantSlug },
  });
  const haaAccess = new HaaAccess({
    cloud: cfg.cloud.provider,
    project: cfg.gcpProject,
    subscriptionId: cfg.cloud.azure.subscriptionId,
    tenantId: cfg.cloud.azure.tenantId,
    principal: cfg.haaAccess.principal,
    principalKind: cfg.haaAccess.principalKind,
    tiers: cfg.haaAccess.tiers,
    ignoredTiers: cfg.haaAccess.ignoredTiers,
    clusterScope: cfg.haaAccess.clusterScope,
    hubSlug: cfg.hub.tenantSlug,
    probe: createCloudProbe({ identity }),
  });
  // Hub fleet read models (hub Pulse plan section 3, 4.5; HP03): joins of the read models above, no new client.
  const hubSlug = cfg.hub.tenantSlug;
  const fleetStatus = new FleetStatus({
    tenants,
    telemetry,
    docs,
    diagnostics,
    llmproxy,
    config: {
      fleetRepo: cfg.fleet.repo,
      fleetBase: cfg.fleet.base,
      hubSlug,
      namespacePrefix: cfg.k8s.namespacePrefix,
    },
  });
  // Software Factory Phase 4 (plan unit S401, SF decision 35, N1/N4):
  // Hub-only production signal recorder. Inert when softwareFactory.signals is
  // false; adds no new always-on background workload or database table.
  const sfSignals = new SfSignalsRecorder({
    softwareFactory: cfg.softwareFactory,
    audit,
    hubSlug,
  });
  // Fleet spend: LiteLLM daily aggregates with the admin key (exact, ~100 ms); the spend logs only as a fallback.
  const spendAggregate = new SpendAggregate({ url: cfg.llmProxy.url, key: cfg.llmProxy.adminKey });
  runners.spend = spend;
  runners.spendAggregate = spendAggregate;
  runners.tenants = tenants;
  const fleetSpend = new FleetSpend({
    spend,
    aggregate: spendAggregate,
    tenants,
    llmproxy,
    llmbudget,
    config: { hubSlug },
  });
  const fleetProjects = new FleetProjects({ sweep, runners });
  const llmkeys = new LlmKeys({ llmproxy, tenants, config: { hubSlug } });
  const mentionQueue = new MentionQueue({
    pool,
    maxPending: queueConfig.queue.maxPending,
    retentionHours: queueConfig.queue.retentionHours,
  });
  // Parked approves enqueue on this store, the same enqueue the mention router uses.
  // Assistant-owned card reports use it too: the mention hook sweep POSTs axle.work.v1.
  requests.mentionQueue = mentionQueue;
  fastpath.mentionQueue = mentionQueue;
  sweep.mentionQueue = mentionQueue;
  delegatedFollowup.turnLookup = (turnId) => mentionQueue.locateFull({ id: turnId });
  sweep.assistantSettings = assistantSettings;
  const needsAdmin = new NeedsAdminCoordinator({
    assistantSettings,
    mentionQueue,
    requests,
    audit,
    chat: chat.enabled ? chat : null,
    deploymentId: cfg.hub.tenantSlug || 'hub',
    excludeIds: cfg.ticketFollowup.excludeIds,
    excludeSlugs: cfg.ticketFollowup.excludeSlugs,
  });
  fastpath.needsAdmin = needsAdmin;
  sweep.needsAdmin = needsAdmin;
  const issueWatcher = new IssueWatcher({
    store: new PgIssueWatchStore(pool),
    repos,
    directives,
    mentionQueue,
    audit,
    tokens,
    hubSlug: cfg.hub.tenantSlug,
    hubSeats: cfg.hubSeats,
    config: {
      ...cfg.issueWatch,
      prWakesEnabled: cfg.githubWebhook.prWakesEnabled,
      prAllowlist: cfg.githubWebhook.repos,
    },
  });
  sweep.issueWatcher = issueWatcher;
  sweep.cfg.assistantRoute = cfg.fastpath.assistantRoute;
  sweep.cfg.hubSlug = cfg.hub.tenantSlug;
  sweep.cfg.threadLoop = cfg.threadLoop;
  if (cfg.threadLoop.enabled) {
    sweep.threadBindings = new PgThreadBindings({ pool });
    if (cfg.chat.url && cfg.chat.token) {
      sweep.threadPoster = createMattermostPoster({
        url: cfg.chat.url,
        token: cfg.chat.token,
        team: cfg.chat.team,
      });
    }
    hubMattermost.threadBindings = sweep.threadBindings;
  }
  const driverQuestions = new ProjectDriverQuestions({
    store: new DriverQuestionStore(pool),
    claims: mentionQueue,
    planka: hubPlanka,
    policy: hubAdminPolicy,
    audit,
    slug: hubSlug,
    cardBaseUrl: cfg.fastpath.cardBaseUrl,
    bindings: sweep.threadBindings,
    enabled:
      cfg.assistantScheduler.enabled &&
      cfg.assistantScheduler.mode === 'live' &&
      hubChat.provider === 'mattermost',
    transport: driverQuestionTransport({
      url: cfg.chat.url,
      token: cfg.hubMattermost.assistantToken || cfg.chat.token,
      team: cfg.chat.team,
    }),
  });
  hubPlanka.driverQuestions = driverQuestions;
  const questionPump = setInterval(
    () => driverQuestions.flush().catch(() => log.warn('driver question delivery unavailable')),
    10_000,
  );
  questionPump.unref();
  const driverCoverage = new ProjectDriverCoverage({
    planka: hubPlanka,
    policy: hubAdminPolicy,
    audit,
    pool,
    questions: driverQuestions,
    slug: hubSlug,
  });
  const driverSlots = new ProjectDriverSlots({
    coverage: driverCoverage,
    questions: driverQuestions,
    github,
    repos: cfg.digest.repos,
    queue: mentionQueue,
    audit,
    slug: hubSlug,
  });
  assistantSessions.lookupRow = (rowId) => mentionQueue.locate({ id: rowId });
  const assistantRateLimiter = new AssistantRateLimiter({
    store: new PgAssistantRateStore(pool),
  });
  const hubAdminDirectory = cfg.hubDirectory?.enabled
    ? new HubAdminDirectory({
        baseUrl: cfg.hubDirectory.baseUrl,
        realm: cfg.hubDirectory.realm,
        clientId: cfg.hubDirectory.clientId,
        clientSecret: cfg.hubDirectory.clientSecret,
        hubAdminsGroup: cfg.hubDirectory.hubAdminsGroup,
      })
    : null;
  const chatIdentities = hubAdminDirectory
    ? new ChatIdentities({
        store: new PgChatIdentitiesStore(pool),
        directory: hubAdminDirectory,
        realm: cfg.hubDirectory.realm,
        allowedEntraTenantId: cfg.hubDirectory.allowedEntraTenantId,
        mattermostBindings: cfg.hubDirectory.mattermostBindings,
        mattermostUser:
          cfg.chat.url && cfg.chat.token
            ? async (userId) => {
                const res = await mattermostCall({
                  url: cfg.chat.url,
                  token: cfg.chat.token,
                  method: 'GET',
                  path: `/users/${encodeURIComponent(userId)}`,
                });
                return res.ok ? res.body : null;
              }
            : null,
        audit,
        slug: hubSlug,
      })
    : null;
  const mentionQueueApi = new MentionQueueApi({
    store: mentionQueue,
    driverQuestions,
    driverSlots,
    driverCoverage,
    assistantSessions,
    assistantSettings,
    deploymentId: cfg.hub.tenantSlug || 'hub',
    chatIdentities,
    hubAdminPolicy,
    config: queueConfig,
    audit,
    hubSlug,
    hubChatProvider: hubChat.provider,
    // Eyes on claim is the Hub Admin Assistant when that token is set, otherwise the hub bot.
    mattermost: {
      url: cfg.chat.url,
      assistantToken: cfg.hubMattermost.assistantToken,
      token: cfg.chat.token,
    },
  });
  hubMattermost.mentionGuard = mentionQueueApi;
  // hub_chat_* (plan unit A11, AX5): HubMattermost on a Mattermost hub, the Teams hub bot otherwise,
  // with server-selected admin bot reply identity when teamsAdminIntake is configured.
  const teamsAdminBot =
    hubChat.provider === 'teams' &&
    cfg.teamsAdminIntake.enabled &&
    cfg.teamsAdminIntake.appId &&
    cfg.teamsAdminIntake.appSecret
      ? new HubTeams({
          client: new TeamsBotClient({
            appId: cfg.teamsAdminIntake.appId,
            appPassword: cfg.teamsAdminIntake.appSecret,
            tenantId: cfg.teamsAdminIntake.tenantId,
            authorityHost: cfg.hubChat.teams.authorityHost,
            graphUrl: cfg.hubChat.teams.graphUrl,
          }),
          targets: hubChat.targets,
          teams: cfg.hubChat.teams,
        })
      : null;
  const hubChatTools = new HubChatTools({
    slug: cfg.hub.tenantSlug,
    provider: hubChat.provider,
    mattermost: hubMattermost,
    teams: hubChat.teamsClient
      ? new HubTeams({
          client: hubChat.teamsClient,
          targets: hubChat.targets,
          teams: cfg.hubChat.teams,
        })
      : null,
    adminBot: teamsAdminBot,
    mentionQueue: mentionQueueApi,
    config: cfg.hubChat.tools,
    audit,
    assistantSessions,
  });
  const loadedEmailTurns = loadEmailTurnConfig(process.env);
  if (loadedEmailTurns.error) {
    log.error('invalid email-turn configuration; intake disabled', {
      error: loadedEmailTurns.error,
    });
  } else if (loadedEmailTurns.receiverBindings && !loadedEmailTurns.consumerBound) {
    log.warn(
      'EMAIL_TURN_BINDINGS is set but no email-turn consumer is bound; intake stays disabled',
    );
  } else if (!loadedEmailTurns.receiverBindings && process.env.EMAIL_TURN_CONSUMER === 'sidecar') {
    log.warn('EMAIL_TURN_CONSUMER is set but EMAIL_TURN_BINDINGS is empty; intake stays disabled');
  }
  const requireAllOutlookActivation =
    process.env.OUTLOOK_AGENT_MAILBOX_REQUIRE_ACTIVATION === 'true';
  const emailTurns = {
    bindings: loadedEmailTurns.bindings,
    consumerBound: loadedEmailTurns.consumerBound,
    enqueue: (...args) => enqueueEmailTurn(pool, audit, ...args),
    checkActivation: (slug, mailboxId, binding) =>
      outlookAgentMailbox.assertEmailTurnAllowed(slug, mailboxId, {
        allowUnmanaged: !requireAllOutlookActivation && binding?.requireActivation !== true,
      }),
  };
  const outlookProbes = createOutlookMailboxProbes(process.env);
  for (const err of outlookProbes.errors) {
    log.warn('invalid Outlook agent mailbox probe configuration; probe disabled', { error: err });
  }
  const outlookAgentMailbox = new OutlookAgentMailbox({
    pool,
    audit,
    github,
    graphClient: hubChat.teamsClient,
    exchangeProbe: outlookProbes.exchangeProbe,
    subscriptionProbe: outlookProbes.subscriptionProbe,
    replyPathProbe: outlookProbes.replyPathProbe,
    roundTripVerifier: outlookProbes.roundTripVerifier,
    fleet: cfg.fleet,
    emailTurns,
  });
  const mercury = new MercuryProbe({
    secrets,
    gateway: tenantJwt
      ? new GatewayToolClient({ url: cfg.sweep.gatewayUrl, tenantJwt, server: 'mercury' })
      : null,
    audit,
  });
  const planWorkflowVerifier = cfg.assistantKit.plansEnabled
    ? new GithubActionsVerifier({
        audience: cfg.assistantKit.workflowOidcAudience,
        jwksUrl: cfg.releases.github.jwksUrl,
      })
    : null;
  const plans = (() => {
    if (!cfg.assistantKit.plansEnabled) return null;
    const store = new PgPlansStore(pool);
    const power =
      cfg.cloud?.provider === 'azure' && cfg.cloudPower?.workflowId
        ? createCloudPowerRunner({
            workflowId: cfg.cloudPower.workflowId,
            tokenSource: () => identity.token('management'),
          })
        : null;
    const executors = createServerExecutors({
      kube,
      github,
      releases,
      power,
      argocdNamespace: cfg.diagnostics?.argocdNamespace || 'argocd',
      classifyMergeClass: repos?.enabled
        ? async (repo, files) => {
            const policy = await repos.mergePolicy();
            const { mergeClassOf } = await import('./repomerge.js');
            return mergeClassOf(repo, files, policy);
          }
        : null,
    });
    const independentAuditSink = cfg.assistantKit.independentAuditSinkUrl
      ? createIndependentAuditSink({
          url: cfg.assistantKit.independentAuditSinkUrl,
          token: cfg.assistantKit.independentAuditSinkToken,
        })
      : null;
    const svc = new PlansService({
      store,
      executors,
      resolvePolicy: async () => {
        if (!hubAdminPolicy?.enabled) {
          return { valid: false, error: 'hub admin policy is not enabled' };
        }
        return hubAdminPolicy.resolveForPlans();
      },
      chatIdentities,
      assistantSessions,
      audit,
      independentAuditSink,
      mentionQueue,
      hub: hubSlug,
      power,
    });
    if (power) {
      svc.reconcileInstalledPower().catch((err) => {
        log.warn('cloud power reconcile failed', { error: err.message });
      });
    }
    setInterval(() => {
      svc.drainOutbox().catch((err) => {
        log.warn('assistant plans outbox drain failed', { error: err.message });
      });
      svc.drainAuditOutbox().catch((err) => {
        log.warn('assistant plans audit outbox drain failed', { error: err.message });
      });
    }, 5000).unref();
    return svc;
  })();
  const spokeHandoffs = new SpokeHandoffs({
    pool,
    directives,
    planka: hubPlanka?.planka || null,
    audit,
    cfg: cfg.spokeHandoffs,
    hubSlug: cfg.hub.tenantSlug,
  });
  const automations = new Automations({
    pool,
    tenants,
    audit,
    config: cfg.automations,
    hubSlug: cfg.hub.tenantSlug,
  });
  const remoteMcpOAuth = new RemoteMcpOAuth({
    pool,
    tenants,
    gcp: secretStore,
    audit,
    config: cfg.remoteMcp,
  });
  const remoteMcp = new RemoteMcp({
    pool,
    gcp: secretStore,
    audit,
    tenants,
    config: cfg.remoteMcp,
    hubSlug: cfg.hub.tenantSlug,
    resolveOAuthToken: (row, raw) => remoteMcpOAuth.resolveFreshToken(row, raw),
  });
  const observerConsent = new ObserverConsent({
    pool,
    tokens,
    audit,
    config: cfg.observerTokens,
  });
  const maintainerHandoffs = new MaintainerHandoffs({
    pool,
    mentionQueue: queueConfig.enabled ? mentionQueue : null,
    directives,
    audit,
    cfg: cfg.observerTokens,
    hubSlug: cfg.hub.tenantSlug,
  });
  const testbedLeases = new TestbedLeases({
    pool,
    audit,
    deploymentTier: cfg.observerTokens.deploymentTier,
    enabled: cfg.observerTokens.testbedLeaseEnabled,
    hubSlug: cfg.hub.tenantSlug,
  });
  const releaseAutoUpdate = new ReleaseAutoUpdate({
    pool,
    audit,
    releases,
    repos,
    deploymentTier: cfg.observerTokens.deploymentTier,
    hubSlug: cfg.hub.tenantSlug,
  });
  const testbedVerification = new TestbedVerificationRunner({
    enabled: cfg.testbedVerification.enabled,
    deploymentTier: cfg.observerTokens.deploymentTier,
    hubSlug: cfg.hub.tenantSlug,
    platformRepo:
      cfg.repos?.spokeDefaults?.platformRepo ||
      cfg.repos?.issueAllowlist?.[0] ||
      'example-org/example-platform',
    releaseAutoUpdate,
    diagnostics,
    repos,
    releases,
    audit,
    minIntervalMs: cfg.testbedVerification.intervalSeconds * 1000,
  });
  const keycloakAdmin = keycloakAdminFromEnv(process.env);
  const router = buildRouter({
    emailTurns,
    mercury,
    tenants,
    workspaceBindings,
    directives,
    telemetry,
    requests,
    tokens,
    observerTokensEnabled: cfg.observerTokens.enabled,
    partnerTelemetryEnabled: cfg.partnerTelemetry.enabled,
    observerHandoffEnabled: cfg.observerTokens.handoffEnabled,
    observerDeploymentTier: cfg.observerTokens.deploymentTier,
    observerTestbedVerifyEnabled: cfg.observerTokens.testbedVerifyEnabled,
    observerTestbedLeaseEnabled: cfg.observerTokens.testbedLeaseEnabled,
    observerAllowWorkflowDispatch: cfg.observerTokens.allowWorkflowDispatch,
    observerAllowRepoWrites: cfg.observerTokens.allowRepoWrites,
    observerConsent,
    maintainerHandoffs,
    testbedLeases,
    testbedVerification,
    audit,
    breakglass,
    tenantJwt,
    runners,
    issueOwnership,
    reviews,
    checkfix,
    digest,
    docs,
    repos,
    githubExtensions,
    spokeIssue,
    productDecisions,
    spokeLegacyGithubOptOut: cfg.repos.spokeIssue.legacyControlApiOptOut,
    spokeHandoffs,
    automations,
    remoteMcp,
    remoteMcpOAuth,
    firecrawl,
    sweep,
    spend,
    spendAggregate,
    fastpath,
    secrets,
    releases,
    releaseAutoUpdate,
    diagnostics,
    spokeDecommissionPreview,
    llmproxy,
    foundry,
    llmbudget,
    llmkeyprovision,
    sitereview,
    siterender,
    teamspackage,
    graphPermissions,
    outlookAgentMailbox,
    haaAccess,
    conversations,
    hubPlanka,
    hubMattermost,
    hubChat: hubChatTools,
    hubRunners,
    mentionQueue: mentionQueueApi,
    assistantSessions,
    chatIdentities,
    plans,
    kitCatalog: new KitCatalog({
      overlayDocs: docs,
      overlayRepo: cfg.hubAdminPolicy.repo,
    }),
    ...(() => {
      const agentProfiles = new AgentProfileCatalog({
        enabled: cfg.agentProfiles.enabled,
        gitPushEnabled: cfg.agentProfiles.gitPushEnabled,
      });
      return {
        agentProfiles,
        antigravityBridge: new AntigravityBridge({
          enabled: cfg.antigravityBridge.enabled,
          maintenanceSpokeSlug: cfg.antigravityBridge.maintenanceSpokeSlug,
          allowedRepos: cfg.antigravityBridge.allowedRepos,
          webhookUrl: cfg.antigravityBridge.webhookUrl,
          webhookSecret: cfg.antigravityBridge.webhookSecret,
          agentProfiles,
          issueOwnership,
          audit,
        }),
      };
    })(),
    agentGitTokens: new AgentGitTokenBroker({
      enabled: cfg.agentProfiles.gitPushEnabled,
      allowedRepos: cfg.agentProfiles.allowedRepos,
      maxMintsPerHour: cfg.agentProfiles.maxMintsPerHour,
      github,
      audit,
    }),
    mergePermissions: new MergePermissionsService({
      loadMergePolicy: repos?.enabled ? () => repos.mergePolicy() : null,
      loadAdminPolicy: hubAdminPolicy?.enabled ? () => hubAdminPolicy.load() : null,
      github,
      fleetRepo: cfg.hubAdminPolicy.repo,
      audit,
      hubSlug,
    }),
    githubGovernance: new GithubGovernanceService({
      enabled: cfg.githubGovernance.enabled,
      trackedRepos: cfg.githubGovernance.trackedRepos,
      spokeRepos: tenantContentRepos,
      policyRepo: cfg.githubGovernance.policyRepo,
      policyPath: cfg.githubGovernance.policyPath,
      ownerEmails: cfg.githubGovernance.ownerEmails,
      spokeOptInSlugs: cfg.githubGovernance.spokeOptInSlugs,
      stalledHours: cfg.githubGovernance.stalledHours,
      github,
      audit,
      hubSlug,
    }),
    platformCapabilities: new PlatformCapabilitiesService({
      config: cfg,
      github,
      fleetRepo: cfg.fleet.repo,
      fleetBase: cfg.fleet.base,
      audit,
      hubSlug,
    }),
    publishRunnerApp: new PublishRunnerAppService({
      secretStore,
      config: cfg,
      fleetRepo: cfg.fleet.repo,
      audit,
      hubSlug,
    }),
    deploymentGitHubApp: new DeploymentGitHubAppService({
      secretStore,
      config: cfg,
      fleetRepo: cfg.fleet.repo,
      audit,
      hubSlug,
      apiBase: cfg.github.apiBase,
    }),
    assistantTurns: new AssistantTurns({
      config: cfg.assistantQueue,
      store: new TurnStore({ queue: mentionQueue }),
      audit,
      hubSlug,
      modelAuth,
      delegatedFollowup,
    }),
    delegatedFollowup,
    runnerNotifications,
    hubAgentChat: new HubAgentChat({
      config: cfg.assistantQueue,
      pool,
      audit,
      hubSlug,
      tenantJwt,
      sidecarUrlTemplate: cfg.siteRender.sidecarUrlTemplate,
      namespaceOf: async (slug) =>
        diagnostics
          ? diagnostics.namespaceForSlug(slug)
          : Diagnostics.tenantNamespace(
              (await tenants.get(slug)) || { slug },
              cfg.k8s.namespacePrefix,
            ),
    }),
    assistantQueue: cfg.assistantQueue,
    hubAdminPolicy,
    hubMemory,
    hubMfaReset: new HubMfaReset({
      audit,
      hubSlug: cfg.hub.tenantSlug,
      keycloak: keycloakAdmin.configured
        ? new KeycloakAdmin(keycloakAdmin)
        : { configured: false, group: keycloakAdmin.group },
    }),
    lessons,
    siteDevBuild: (slug) => sitereview.devBuild(slug),
    sitePromote,
    fleetStatus,
    fleetSpend,
    fleetProjects,
    llmkeys,
    modelAuth,
    hubSlug,
    pulserender,
    pageforge,
    renders,
    renderTenants: cfg.render.tenants,
    renderDailyCap: cfg.render.dailyCap,
    hubPulsePersona: cfg.pulseRender.hubPulsePersona,
    announcements,
    cloudProvider: cfg.cloud.provider,
    tenantSource,
    tenantDatasets,
    specialists,
    specialistAuditIngestConfigured: Boolean(cfg.gatewayAuditToken),
    softwareFactory: cfg.softwareFactory,
    buildAcceptance,
    issueWatcher,
    artefactRegister,
    refusedRequests,
    assistantSettings,
  });
  const mentionHook = createMentionHook({
    config: cfg.mentionRouter,
    queueConfig,
    audit,
    hubSlug: cfg.hub.tenantSlug,
    mattermost: { url: cfg.chat.url, token: cfg.chat.token },
    wakePersona: (input) => conversations.wakeMention(input),
    queue: mentionQueue,
    loopGuard: mentionLoopGuard,
    chatIdentities,
    rateLimiter: assistantRateLimiter,
    assistantSettings,
    deploymentId: cfg.hub.tenantSlug || 'hub',
  });
  const mentionListener = startMentionListener({
    config: cfg.mentionRouter,
    mattermost: { url: cfg.chat.url, token: cfg.chat.token },
    hook: mentionHook,
  });
  // Release intake (plan unit A7): GitHub Actions tokens are verified only where RELEASES_INGEST names github.
  const releaseWorkflowVerifier = releases.workflowIntakeEnabled
    ? new GithubActionsVerifier({
        audience: cfg.releases.github.audience,
        jwksUrl: cfg.releases.github.jwksUrl,
      })
    : null;
  if (releaseWorkflowVerifier)
    log.info('release workflow intake on', {
      audience: cfg.releases.github.audience,
      workflows: releases.config.githubWorkflows,
    });
  const workflowTokenGrants = parseWorkflowTokenGrants(cfg.workflowTokens.grants);
  const workflowTokenVerifier = workflowTokenGrants.length
    ? new GithubActionsVerifier({
        audience: cfg.workflowTokens.audience,
        jwksUrl: cfg.workflowTokens.jwksUrl,
      })
    : null;
  const workflowTokens = new WorkflowTokenBroker({
    github,
    audit,
    pool,
    grants: workflowTokenGrants,
    installationOwner: cfg.workflowTokens.installationOwner,
  });
  if (
    Object.keys(releases.config.triggers).length &&
    !Object.keys(releases.config.workflows).length
  ) {
    log.warn(
      'RELEASES_TRIGGERS drives POST /api/releases/build; deprecated, set RELEASES_WORKFLOWS (plan unit A7)',
    );
  }
  const githubSpokeRouter = new GithubSpokeRouter({
    config: cfg.githubSpokeRouting,
    store: new PgGithubSpokeRoutingStore(pool),
    github,
    directives,
    issueOwnership,
    ownershipLookup: new PgLinkedWorkOwnershipLookup(pool),
    audit,
    hubSlug,
    botLogin: cfg.githubWebhook.botLogin,
  });
  const onCompleteBeforeSpokeRouting = directives.onComplete;
  directives.onComplete = async (directive) => {
    await onCompleteBeforeSpokeRouting?.(directive);
    await githubSpokeRouter.onDirectiveComplete(directive);
  };
  const rawGithubHooks = buildGithubHooks({
    secret: cfg.githubWebhook.secret,
    previousSecret: cfg.githubWebhook.previous,
    mode: cfg.githubWebhook.mode,
    allowlist: cfg.githubWebhook.repos,
    botLogin: cfg.githubWebhook.botLogin,
    resolveBotLogin: github ? () => github.botLogin() : null,
    prWakesEnabled: cfg.githubWebhook.prWakesEnabled,
    issueWatcher,
    spokeRouter: githubSpokeRouter,
    onPullRequest: async (parsed, meta) => {
      const follow = await delegatedFollowup.handlePullRequestWebhook(parsed);
      if (issueWatcher && typeof issueWatcher.checkPullRequest === 'function') {
        const watched = await issueWatcher.checkPullRequest(parsed, meta);
        return {
          ...watched,
          woke: Boolean(watched?.woke || follow?.woke),
          checked: Boolean(watched?.checked || follow?.checked),
        };
      }
      return follow;
    },
    onPullRequestReview: (parsed) => delegatedFollowup.handleReviewWebhook(parsed),
    audit,
    hubSlug,
    replayWindowSeconds: cfg.githubWebhook.replayWindowSeconds,
  });
  const githubHooks = Object.fromEntries(
    Object.entries(rawGithubHooks).map(([path, baseHandler]) => {
      const wrapped = async (ctx) => {
        const res = await baseHandler(ctx);
        // baseHandler throws 401 on missing/invalid HMAC and 503 when disabled,
        // so reaching here guarantees the GitHub webhook signature was verified.
        if (
          cfg.testbedVerification.webhookWakeEnabled &&
          res?.status === 202 &&
          !res?.body?.duplicate &&
          !res?.body?.ignored &&
          String(ctx?.headers?.['x-github-event'] || '')
            .trim()
            .toLowerCase() === 'issues' &&
          String(ctx?.body?.action || '')
            .trim()
            .toLowerCase() === 'labeled' &&
          String(ctx?.body?.label?.name || '')
            .trim()
            .toLowerCase() === TESTBED_VERIFY_LABEL
        ) {
          testbedVerification
            .maybeSweep({ force: true, trigger: 'webhook' })
            .catch((err) =>
              log.warn('testbed verification webhook wake failed', { error: err.message }),
            );
        }
        return res;
      };
      if (typeof baseHandler.metrics === 'function') {
        wrapped.metrics = () => baseHandler.metrics();
      }
      return [path, wrapped];
    }),
  );
  const githubHookAdmin = new GithubHookAdmin({
    github,
    webhook: githubHooks['/api/github/webhooks'],
    config: cfg.githubWebhook,
    issueFollow: cfg.sweep.issueFollow,
  });
  addGithubHookRoutes(router, githubHookAdmin);
  addGithubSpokeRoutingRoutes(router, githubSpokeRouter);
  const handler = createHandler({
    router,
    authenticator,
    confirmationAuth:
      process.env.CONFIRM_OIDC_ISSUER && process.env.CONFIRM_OIDC_CLIENT_ID
        ? { issuer: process.env.CONFIRM_OIDC_ISSUER, clientId: process.env.CONFIRM_OIDC_CLIENT_ID }
        : null,
    hooks: {
      '/api/hooks/litellm': createLitellmHook({
        secret: cfg.litellmWebhookSecret,
        audit,
        chat: chat.enabled ? chat : null,
        tenants,
      }),
      '/api/hooks/mattermost': mentionHook,
      '/api/releases/intake': createReleaseIntakeHook({
        releases,
        authenticator,
        verifier: releaseWorkflowVerifier,
      }),
      '/api/github/workflow-token': createWorkflowTokenHook({
        workflowTokens,
        verifier: workflowTokenVerifier,
        audit,
      }),
      '/api/hub/plans/:id/envelope': createPlanEnvelopeHook({
        plans,
        verifier: planWorkflowVerifier,
      }),
      '/api/hub/plans/:id/workflow-result': createPlanWorkflowResultHook({
        plans,
        verifier: planWorkflowVerifier,
      }),
      '/api/hub/teams/admin-intake': createTeamsAdminIntakeHook({
        intake: cfg.teamsAdminIntake.enabled
          ? new TeamsAdminIntake({
              enabled: true,
              appId: cfg.teamsAdminIntake.appId,
              tenantId: cfg.teamsAdminIntake.tenantId,
              allow: cfg.teamsAdminIntake.allow,
              rule: cfg.teamsAdminIntake.rule,
              verifier: new BotFrameworkVerifier({
                appId: cfg.teamsAdminIntake.appId,
                jwksUrl: cfg.teamsAdminIntake.jwksUrl,
              }),
              store: mentionQueue,
              chatIdentities,
              rateLimiter: assistantRateLimiter,
              plans,
              audit,
              hubSlug,
            })
          : null,
      }),
      '/api/tenants/:slug/hooks/planka': createPlankaHook({
        secrets: plankaSecrets,
        audit,
        tenants,
        fastpath,
        replayWindowSeconds: cfg.plankaWebhook.replayWindowSeconds,
      }),
      ...githubHooks,
    },
    readiness: async () => {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
  });

  // Hub admin routine scheduler (PRD hub-admin-kit 6.3, ADR-015): off unless ASSISTANT_SCHEDULER_ENABLED; shadow by
  // default. Live mode enqueues routine rows on the mention queue; the mention hook sweep POSTs webhook responders.
  const assistantScheduler = new AssistantScheduler({
    docs,
    policy: hubAdminPolicy.enabled ? hubAdminPolicy : null,
    queue: mentionQueue,
    audit,
    notifier: chat,
    rules: cfg.mentionRouter.rules || [],
    config: {
      ...cfg.assistantScheduler,
      useKitRoutines: cfg.assistantKit.enabled,
    },
    hubSlug: cfg.hub.tenantSlug,
  });
  assistantScheduler.driverSlots = driverSlots;
  const projectDriverWakes = new ProjectDriverWakes({
    github,
    hubPlanka,
    queue: mentionQueue,
    policy: hubAdminPolicy,
    repos: cfg.digest.repos,
    audit,
    slug: cfg.hub.tenantSlug,
  });
  if (cfg.assistantScheduler.enabled) {
    if (!assistantScheduler.enabled)
      log.warn(
        'assistant scheduler is on but the hub admin policy or the docs proxy is not configured',
      );
    else {
      log.info('assistant scheduler on', {
        mode: assistantScheduler.config.mode,
        rule: assistantScheduler.config.rule,
        repo: assistantScheduler.config.repo,
      });
      assistantScheduler.checkRoutinesPath();
    }
    const scheduler = setInterval(() => {
      projectDriverWakes
        .tick()
        .catch((err) =>
          log.warn('project driver event observation failed', { error: err.message }),
        );
      assistantScheduler
        .tick()
        .catch((err) => log.warn('assistant scheduler failed', { error: err.message }));
    }, 60_000);
    scheduler.unref();
  }
  const eventMissed = new EventMissed({
    queue: mentionQueue,
    audit,
    client: sweep.client,
    notifier: chat,
    rules: cfg.mentionRouter.rules || [],
    hubSlug,
    cardBaseUrl: cfg.fastpath.cardBaseUrl,
    enabled: cfg.fastpath.assistantRoute === 'live',
  });
  if (firecrawl.enabled && isDeprecatedFirecrawlPrefix(cfg.firecrawl.apiPrefix)) {
    log.warn(
      'firecrawl api prefix is deprecated; migrate hubFirecrawl.apiPrefix / FIRECRAWL_API_PREFIX to /v2',
      {
        apiPrefix: cfg.firecrawl.apiPrefix,
        recommendedApiPrefix: DEFAULT_API_PREFIX,
      },
    );
  }
  if (firecrawl.enabled && cfg.firecrawl.scheduleEnabled !== false) {
    log.info('firecrawl schedule sweep on', { concurrency: cfg.firecrawl.scheduleConcurrency });
    const crawlTimer = setInterval(() => {
      firecrawlScheduler
        .tick()
        .catch((err) => log.warn('firecrawl schedule tick failed', { error: err.message }));
    }, 60_000);
    crawlTimer.unref();
  }
  const sweeper = setInterval(() => {
    directives.sweep().catch((err) => log.warn('sweep failed', { error: err.message }));
    breakglass.sweep().catch((err) => log.warn('breakglass sweep failed', { error: err.message }));
    lessons.expire().catch((err) => log.warn('lesson expiry failed', { error: err.message }));
    mentionQueue
      .retain()
      .catch((err) => log.warn('mention queue retention failed', { error: err.message }));
    mentionHook
      .sweep?.()
      .then(() => eventMissed.sweep())
      .catch((err) => log.warn('mention responder sweep failed', { error: err.message }));
    lessons
      .settleMerged({
        github,
        releases,
        fleetRepo: cfg.fleet.repo,
        fleetBase: cfg.fleet.base,
        canary: () => requests.loadCanary(),
      })
      .catch((err) => log.warn('lesson settle failed', { error: err.message }));

    scopeDrift
      .check()
      .then((out) => lessons.retireCleared(out?.clean || []))
      .catch((err) => log.warn('scope drift check failed', { error: err.message }));
    if (runners.enabled)
      runners.sweep().catch((err) => log.warn('runner sweep failed', { error: err.message }));
    releaseAutoUpdate
      .maybeSweep()
      .catch((err) => log.warn('release auto-update sweep failed', { error: err.message }));
    if (cfg.testbedVerification.enabled) {
      testbedVerification
        .maybeSweep({ trigger: 'poll' })
        .catch((err) => log.warn('testbed verification sweep failed', { error: err.message }));
    }
    if (sfSignals.enabled) {
      const from = new Date(Date.now() - sfSignals.dedupeWindowMs).toISOString();
      Promise.all([
        fleetStatus.status().catch(() => null),
        audit.list(hubSlug, { event: 'gateway.restarted', from, limit: 50 }).catch(() => []),
        audit.list(hubSlug, { event: 'rollout.snag', from, limit: 50 }).catch(() => []),
      ])
        .then(([status, restarts, snags]) =>
          sfSignals.ingest({
            fleetStatus: status,
            gatewayAlerts: restarts,
            rollouts: snags,
          }),
        )
        .catch((err) => log.warn('sf signals ingest failed', { error: err.message }));
    }
  }, cfg.directives.sweepIntervalSeconds * 1000);
  sweeper.unref();
  if (sweep.enabled) {
    const sweeper2 = setInterval(() => {
      sweep.run().catch((err) => log.warn('project sweep failed', { error: err.message }));
    }, cfg.sweep.intervalSeconds * 1000);
    sweeper2.unref();
  }
  if (fastpath.enabled) {
    const fast = setInterval(() => {
      fastpath.run().catch((err) => log.warn('fast path failed', { error: err.message }));
    }, cfg.fastpath.intervalSeconds * 1000);
    fast.unref();
  }
  const delegatedFollowupReconciler = setInterval(() => {
    delegatedFollowup
      .reconcile()
      .catch((err) => log.warn('delegated followup reconcile failed', { error: err.message }));
  }, RECONCILE_DEFAULT_INTERVAL_SECONDS * 1000);
  delegatedFollowupReconciler.unref();
  const runnerNotificationsIntervalMs = Math.min(
    (cfg.runners.notificationsReconcileSeconds || 30) * 1000,
    RUNNER_NOTIFICATIONS_MAX_RECONCILE_INTERVAL_MS,
  );
  runnerNotifications
    .reconcile()
    .catch((err) =>
      log.warn('runner notifications startup reconcile failed', { error: err.message }),
    );
  const runnerNotificationsReconciler = setInterval(() => {
    runnerNotifications
      .reconcile()
      .catch((err) => log.warn('runner notifications reconcile failed', { error: err.message }));
  }, runnerNotificationsIntervalMs);
  runnerNotificationsReconciler.unref();
  const requestPoller = setInterval(() => {
    reviews
      .sweepOpenPulls()
      .catch((err) => log.warn('review sweep failed', { error: err.message }));
    reviews
      .sweepTenantReady()
      .catch((err) => log.warn('tenant ready sweep failed', { error: err.message }));
    requests.poll().catch((err) => log.warn('request poll failed', { error: err.message }));
  }, cfg.requests.pollSeconds * 1000);
  requestPoller.unref();
  if (sitereview.enabled) {
    // The dev-site clock: record site.dev-built from the bucket on an interval, at the manifest's builtAt.
    setInterval(() => {
      sitereview
        .watchDevBuilds()
        .catch((err) => log.warn('site dev watch failed', { error: err.message }));
    }, cfg.siteDevWatchSeconds * 1000).unref();
    log.info('site dev watch on', { seconds: cfg.siteDevWatchSeconds });
  }
  // Hub ticket follow-up timer (docs/plan/hub-ticket-loop-plan.md, issue #2403): quiet open tickets
  // get a bounded follow-up wake, then one hub-admin-assistant escalation; routine Needs Admin
  // (needs-human) rows get bounded reminders; optional Hub tickets Planka mirror reconciliation.
  const hubTicketsBoard = new HubTicketsBoardReconciler({
    gateway: hubPlankaClient,
    requests,
    audit,
    slug: cfg.hub.tenantSlug,
    boardId: cfg.ticketBoard.boardId,
    listIds: cfg.ticketBoard.listIds,
    ensureLists: cfg.ticketBoard.ensureLists,
    excludeIds: cfg.ticketFollowup.excludeIds,
    excludeSlugs: cfg.ticketFollowup.excludeSlugs,
    needsAdmin,
  });
  const ticketFollowup = new TicketFollowup({
    requests,
    audit,
    boardReconciler: hubTicketsBoard.enabled ? hubTicketsBoard : null,
    assistantSettings,
    deploymentId: cfg.hub.tenantSlug || 'hub',
    config: cfg.ticketFollowup,
  });
  if (ticketFollowup.enabled) {
    log.info('ticket follow-up on', {
      idleHours: cfg.ticketFollowup.idleHours,
      maxFollowups: cfg.ticketFollowup.maxFollowups,
    });
    ticketFollowup.start();
  }
  if (staleDrafts.enabled) {
    const staleDraftSweeper = setInterval(() => {
      staleDrafts
        .run()
        .catch((err) => log.warn('stale-draft sweep failed', { error: err.message }));
    }, cfg.staleDrafts.intervalSeconds * 1000);
    staleDraftSweeper.unref();
  } else if (cfg.staleDrafts.enabled && !cfg.staleDrafts.repos.length) {
    log.warn(
      'stale-draft sweeper enabled without explicit STALE_DRAFT_REPOS; refusing to run (fail closed)',
    );
  }
  if (releases.ingestEnabled) {
    const releasePoller = setInterval(() => {
      releases.poll().catch((err) => log.warn('release poll failed', { error: err.message }));
    }, cfg.releases.pollSeconds * 1000);
    releasePoller.unref();
    log.info('release ingest on', {
      mode: releases.config.ingest,
      subscription: cfg.releases.subscription,
      buildServiceAccount: cfg.releases.buildServiceAccount,
    });
  }
  if (llmproxy.autoSync) {
    // Replaces tools/llm-proxy-sync-keys.sh: every tick puts the fleet allowlist tier back on the managed keys.
    setInterval(() => llmproxy.poll(), cfg.llmProxy.syncSeconds * 1000).unref();
    log.info('llm-proxy allowlist sync on', {
      tier: cfg.llmProxy.tier,
      syncSeconds: cfg.llmProxy.syncSeconds,
      managedAliases: cfg.llmProxy.managedAliases,
      excludeAliases: cfg.llmProxy.excludeAliases,
    });
  }
  if (llmbudget.autoSync) {
    setInterval(() => llmbudget.poll(), cfg.llmProxy.budgets.syncSeconds * 1000).unref();
    log.info('llm-proxy budget sync on', {
      syncSeconds: cfg.llmProxy.budgets.syncSeconds,
      hubValuesPath: cfg.llmProxy.budgets.hubValuesPath,
      hubServiceKeys: Object.keys(cfg.llmProxy.budgets.hubServiceKeys || {}),
    });
  }
  if (gatewayAlerts?.enabled) {
    setInterval(() => {
      gatewayAlerts
        .tick()
        .catch((err) => log.warn('gateway alert scan failed', { error: err.message }));
    }, cfg.chat.alertsIntervalSeconds * 1000).unref();
    log.info('gateway restart alerts on', {
      channel: cfg.chat.alertsChannel,
      intervalSeconds: cfg.chat.alertsIntervalSeconds,
    });
  }
  const heartbeatNotifier = cfg.agentHeartbeat.enabled
    ? cfg.hubChat.provider === 'mattermost'
      ? new MattermostNotifier({
          url: cfg.chat.url,
          token: cfg.chat.token,
          team: cfg.chat.team,
          channel: cfg.agentHeartbeat.channel,
        })
      : hubChat.notifier('ops')
    : null;
  const agentHeartbeat = cfg.agentHeartbeat.enabled
    ? new AgentHeartbeat({
        tenants,
        store: new PgHeartbeatStore(pool),
        audit,
        queue: mentionQueue,
        notifier: heartbeatNotifier,
        config: cfg.agentHeartbeat,
        namespacePrefix: cfg.k8s.namespacePrefix,
        sidecarUrlTemplate: cfg.siteRender.sidecarUrlTemplate,
      })
    : null;
  if (agentHeartbeat) {
    const probe = () =>
      agentHeartbeat
        .tick()
        .catch((err) => log.warn('agent heartbeat probe failed', { error: err.message }));
    const guard = () =>
      agentHeartbeat
        .watch()
        .catch((err) => log.warn('agent heartbeat watch failed', { error: err.message }));
    probe();
    setInterval(probe, cfg.agentHeartbeat.intervalSeconds * 1000).unref();
    setInterval(guard, cfg.agentHeartbeat.watchIntervalSeconds * 1000).unref();
    log.info('agent heartbeat on', {
      intervalSeconds: cfg.agentHeartbeat.intervalSeconds,
      failureThreshold: cfg.agentHeartbeat.failureThreshold,
      staleAfterSeconds: cfg.agentHeartbeat.staleAfterSeconds,
      channel: cfg.agentHeartbeat.channel,
      agent: cfg.agentHeartbeat.agent,
    });
  }

  if (issueWatcher.enabled) {
    issueWatcher.start();
    log.info('issue watch on', {
      intervalSeconds: cfg.issueWatch.intervalSeconds,
      coalesceSeconds: cfg.issueWatch.coalesceSeconds,
      maxWakesPerDay: cfg.issueWatch.maxWakesPerDay,
      discoveryEnabled: cfg.issueWatch.discoveryEnabled,
    });
  }

  const server = createServer(handler);
  server.keepAliveTimeout = 65_000;
  server.listen(cfg.port, '0.0.0.0', () => {
    scheduleHookRepair(githubHookAdmin, {
      enabled: cfg.githubWebhook.repairOnStart,
      logger: log,
    });
    log.info('control api listening', {
      port: cfg.port,
      k8s: Boolean(kube),
      auditBucketTemplate: cfg.auditBucketTemplate || null,
      gcpProject: cfg.gcpProject || null,
      fleetPr: Boolean(github && cfg.fleet.repo),
      fleetRepo: cfg.fleet.repo || null,
      chat: chat.enabled,
      gatewayAlerts: Boolean(gatewayAlerts?.enabled),
      agentHeartbeat: Boolean(agentHeartbeat),
      tenantJwt: Boolean(tenantJwt),
      render: renders.enabled,
      litellmWebhook: Boolean(cfg.litellmWebhookSecret),
      hubTenant: cfg.hub.tenantSlug,
      runners: runners.enabled,
      runnerCheckFix: checkfix.enabled,
      runnerCardReports: reporter.enabled,
      runnerLlmTasks: Boolean(llmKeys),
      runnerNamespace: runners.enabled ? cfg.runners.namespace : null,
      runnerAllowedRepos: cfg.runners.allowedRepos,
      reviewerAuto: reviews.autoEnabled,
      reviewerModel: cfg.reviews.model,
      digest: digest.enabled,
      digestRepos: cfg.digest.repos,
      staleDraftSweeper: staleDrafts.enabled,
      staleDraftDryRun: cfg.staleDrafts.dryRun,
      staleDraftRepos: cfg.staleDrafts.repos,
      repos: repos.enabled,
      reposAllowlist: cfg.repos.allowlist,
      issueWatch: issueWatcher.enabled,
      diagnostics: Boolean(diagnostics),
      diagnosticsPlatformNamespaces: diagnostics ? cfg.diagnostics.platformNamespaces : null,
      sweep: sweep.enabled,
      sweepTenants: sweep.tenantSlugs,
      sweepIntervalSeconds: cfg.sweep.intervalSeconds,
      spend: spend.enabled,
      spendLogsPath: spend.enabled ? cfg.spend.logsPath : null,
      fastpath: fastpath.enabled,
      fastpathIntervalSeconds: cfg.fastpath.intervalSeconds,
      plankaWebhook: plankaSecrets.configured,
      githubWebhook: Boolean(cfg.githubWebhook.secret),
      githubSpokeRouting: githubSpokeRouter.enabled,
      githubSpokeRoutingDryRun: githubSpokeRouter.dryRun,
      mentionListener: Boolean(cfg.mentionRouter.listener),
      llmProxy: llmproxy.enabled,
      llmProxySync: cfg.llmProxy.syncMode,
      llmBudgetSync: llmbudget.enabled ? cfg.llmProxy.budgets.syncMode : 'unconfigured',
      sfSignals: sfSignals.enabled,
    });
  });

  const shutdown = (signal) => {
    log.info('shutting down', { signal });
    clearInterval(delegatedFollowupReconciler);
    clearInterval(runnerNotificationsReconciler);
    ticketFollowup.stop();
    issueWatcher.stop();
    mentionListener.stop();
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  log.error('fatal', { error: err.message, stack: err.stack });
  process.exit(1);
});
