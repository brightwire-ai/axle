# Hub agent capabilities: fix and debug lanes without a shell

| Field | Value |
|---|---|
| Status | draft (revised after P0; decisions D1–D4 recorded 2026-09-24) |
| Author | Claude Code, the coordinator seat, from Casey's direction of 2026-09-24 (hub chat, `@carlos-admin` thread on an earlier change) |
| Reviewer(s) | Gabriela — Governance (routine `docs/**`); Casey decides the open questions on the Planka EPIC card |
| PRD | none: program plan under `docs/prd/axle-platform-prd.md` 9.2–9.4 and 12.1; first instance `docs/plan/llm-proxy-management-plan.md` |
| Date | 2026-09-24 |
| Cost estimate | dev: ~60–120 USD LLM (coordinator seat, P0) + ~60–150 USD runner cards (P1) + ~1 Casey hour · run: ~0 USD/month (section 7) |

## 1. Summary

Hub personas cannot run bash, and the platform is built so that they never will (PRD 9.2 `tools.exec` disabled; ADR-001;
ADR-006 (3)). The cost of that decision showed up in two places on 2026-09-24: a routine model addition (an earlier change,
Grok 4.7) stalled on "a human must run `tools/llm-proxy-sync-keys.sh`", and every verification step of the migration
(pod health, Argo CD sync state, gateway logs) is a coordinator-seat step because no persona can see the cluster
(`your-org-fleet/docs/migration/cutover-brightwire.md`, hand-off state). Casey's direction: the hub agents must be
able to fix and debug the fleet; LiteLLM is fully theirs. This plan keeps the no-shell line and gives the personas
three **lanes** instead: a **fix lane** of typed mutations owned by the Control API (reconcilers, directives, request
kinds: merging the PR *is* the change), a **debug lane** of read-only diagnostics through the Control API (pods,
logs, events, Argo CD Applications, LiteLLM health, catalog, keys, probes), and a **test lane** where tests run where
code runs (runner Jobs and CI, typed probes for acceptance). The `script`-task runner the hub agent proposed on
2026-09-24 (allowlisted scripts cloned and executed with a cluster-reaching identity) is rejected for writes
(section 4.6) and folded into a P1 read-only `check` runner kind for the few diagnostics that need a process. P0 is
built in this repository (Control API + hub chart) and the LiteLLM reconciler is its first fix-lane instance.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Persona surfaces | Control API scoped tokens; coding runners (PRs); `tools.exec` disabled; Kubernetes "read-only: get, list, watch, logs on tenant and platform namespaces" is *granted on paper* but no route exposes pods or logs | `brightwire-ai/axle:docs/prd/axle-platform-prd.md` 9.2; `services/control-api/src/app.js` (route table: `telemetry`, `directives`, no pods/logs) |
| Hard limits | No kubectl, exec, shell or secret reads; personas act through the Control API and runner PRs; the hub gateway carries no Kubernetes token | ADR-006 (3); `docs/status/2026-09-21-phase6-hub-agents.md` |
| Control API cluster rights | ClusterRole `-directives` (get/patch ConfigMap `axle-directives`) and `-discovery` (namespaces, **pods** get/list/watch); Jobs in `runners`; no `pods/log`, no `events`, no Argo CD CRDs; chart test forbids create/update/delete verbs and secrets | `brightwire-ai/axle:charts/axle-hub/templates/control-api/rbac.yaml`; `charts/axle-hub/tests/test_control_api.sh` |
| Control API network | Egress to the API server, `llm-proxy:4000` (reviewer) and the governed gateway; ingress from spokes, hub and llm-proxy | `charts/axle-hub/templates/control-api/networkpolicy.yaml` |
| Control API -> LiteLLM | Reviewer key, spend read key, per-run runner keys through `LITELLM_ADMIN_KEY` (`runners.llm`, off in the fleet); `platform--control-api--LITELLM_ADMIN_KEY` does **not** exist in Secret Manager (names listed 2026-09-24; only `platform--llm-proxy--MASTER_KEY`) | `services/control-api/src/{runnerllm,spend,reviews}.js`; `your-org/fleet-repo:hub/values.yaml` `runners.llm.enabled: false` |
| Fleet policy reads | `policies/delegation.yaml` and `roster.yaml` read from fleet `main` through the GitHub App, cached 60 s | `services/control-api/src/requests.js` `loadDelegation`, `loadCanary` |
| Diagnostics today | `run-diagnostic` directive: the sidecar reports gateway health, PID, layer hashes, state tree sizes, backup and MCP JWT status — the *spoke's own view*, nothing about pods, restarts, Argo or the platform namespace | `services/sidecar/src/handlers.js` `diagnostic()`; guide section 11 |
| Runners | Kubernetes Job in `runners`, repo-scoped GitHub token, egress GitHub + registries + LiteLLM, **no cluster API access**; task kinds `edit` and `llm` (off) | PRD 9.3; `services/control-api/src/runners.js` |
| LiteLLM key sync | Bash script run by a human with the master key and a port-forward; header: "interim until the Control API owns key minting and allowlist reconciliation (PRD 12.1)" | `brightwire-ai/axle:tools/llm-proxy-sync-keys.sh`; `your-org/fleet-repo:policies/model-allowlist.yaml` header |
| Migration hand-off | "the hub agents have neither [cluster nor Terraform access] — do not attempt kubectl"; every verification is the coordinator's | `your-org/fleet-repo:docs/migration/cutover-brightwire.md` hand-off state |
| Merge classes | `charts/axle-hub/templates/control-api/**`, `services/control-api/src/{auth,scopes,tokens}.js` are **core** (human); `services/control-api/**` class B; `docs/**`, `tools/**` class A | `your-org/fleet-repo:policies/merge-classes.yaml` |
| Stage | ADR-006 Stage 1 (Shadow) | `docs/operations/fleet-operations-guide.md` line 3 |
| Escalation today | "Always coordinator seat: chart or image publication, a failing runner..., a code change"; a persona that needs cluster facts files a `support` request on tenant `hub` | guide section 12 |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does the PRD allow personas to read pods and logs? | Whether the debug lane is a policy change or an implementation gap | **Yes**: PRD 9.2 Kubernetes row grants read-only get/list/watch/logs on tenant and platform namespaces; ADR-006 (3) says the vehicle is the Control API, never kubectl. The gap is routes and one ClusterRole | answered |
| Q2 | Can the Control API already reach what the lane needs? | Size of the chart change (core path) | Pods get/list/watch: yes (`-discovery`). `pods/log`, `events`, `applications.argoproj.io`: **no**; one additional read-only ClusterRole; the chart test's "no write verbs, no secrets" assertion still passes | answered |
| Q3 | Can the Control API already reach LiteLLM as an admin? | Reconciler feasibility | Plumbing exists (`LITELLM_ADMIN_KEY`, in-cluster URL, egress allow) but the secret is not seeded and `runners.llm` is off; a LiteLLM key with the `proxy_admin` role (or the master key) must land in `platform--control-api--LITELLM_ADMIN_KEY` (human or coordinator seat, Secret Manager) | answered; seeding is a card step |
| Q4 | Do runners have or need cluster access? | The hub agent's `script` proposal | PRD 9.3: none, by design; a script that port-forwards and reads the master key would move a root credential into a Job any persona can request. Rejected for writes; a read-only `check` kind is P1 (4.6) | answered |
| Q5 | Which migration steps does the debug lane unblock? | Casey's "slow migration" | Verification and triage: Synced/Healthy per Application, pod restarts and last-state reasons, gateway and sidecar logs, Keycloak/LiteLLM pod health, Argo operation messages. Not unblocked (by design): Terraform applies, imports (`import-state.sh`), DNS, Secret Manager seeding | answered |
| Q6 | Do new scopes force a token re-mint? | Disruption | Scopes live on the token row; new routes also accept existing scopes (reads: `directives:diagnostic`, `cost:read`; reconcile and probe: `policy:propose`) so minted tokens work on day one, as the digest routes did with `telemetry:read`; a re-mint (hub token, coordinator seat) follows so the guide can name the new scopes | answered |
| Q7 | Can logs carry tenant content? | ADR-006 (3) "no tenant content in hub memory" | Gateway logs may carry message fragments. Mitigations: secret redaction on the way out, `tailLines` and byte caps, an audit event per read, and the guide rule that log text is read for diagnosis and never written to memory or chat. Whether spoke *gateway* container logs stay readable to hub personas is O1 | answered; O1 for Casey |
| Q8 | Where do typed mutations come from after LiteLLM? | P1 backlog | The "coordinator seat runs X" lines of `cutover-*.md`, `hub-cutover.md` and guide section 12: certificate apply (Terraform, stays human), state import (a `directive` candidate: the sidecar owns the state dir), Argo hard refresh / sync (a hub-scoped directive candidate), expected-hashes update after a pin (Control API PUT, already typed, hub-only) | answered; inventory is HC09 |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` 9.2, 9.3, 9.4, 12.1, 13.2–13.5 — surfaces, runner identity, Control API rights, resources.
- `brightwire-ai/axle:docs/adr/ADR-001-planes-and-identities.md`, `ADR-006-operating-model.md` — no shell, no kubectl, stages, break-glass.
- `brightwire-ai/axle:services/control-api/src/{app,auth,scopes,k8s,directives,requests,runners,runnerllm,spend,reviews,hooks,redact,config,server}.js`, `README.md`, `openapi.yaml` — what exists.
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/{rbac,networkpolicy,deployment,externalsecrets}.yaml`, `values.yaml`, `values.schema.json`, `tests/test_control_api.sh`.
- `brightwire-ai/axle:services/sidecar/src/handlers.js` (`diagnostic`), `tools/llm-proxy-sync-keys.sh`.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` sections 4, 11, 12, appendix A.
- `your-org/fleet-repo:hub/values.yaml`, `policies/{delegation,merge-classes,model-allowlist}.yaml`, `bootstrap/llm-proxy.yaml`, `bootstrap/values/llm-proxy.yaml`, `docs/migration/cutover-brightwire.md`, a pull request.
- `your-org/packs-repo:hub/skills/` (fleet-health, k8s-fault-tree, openclaw-diagnostics, incident-commander, model-perf-audit, cost-review) — the skills that will consume the new routes.
- Live (read-only, 2026-09-24): Argo `llm-proxy`, `hub`, `hub-agents` Synced/Healthy; control-api image `2380009b`; Secret Manager names matching `control-api--LITELLM` (none) and `llm-proxy--MASTER` (one).

### 3.3 Findings that change the plan

- The debug lane is an implementation gap, not a policy change: no ADR text needs weakening; ADR-006 gains a clarifying amendment naming the lanes (section 4.7).
- The chart change is small but core (one ClusterRole, env, schema): P0 is one core PR, merged by Casey, plus a class B fleet values PR.
- The LiteLLM admin secret does not exist: the reconciler ships behind `LLM_PROXY_SYNC_MODE` and the routes answer 503 until the secret lands (card step, section 5 HC03).
- The catalog file `bootstrap/values/llm-proxy.yaml` is a **core** merge class, so "adding a model" is a human merge today whatever the Control API does. Splitting the model list into its own values file is the LiteLLM plan's decision O-LP2 (`docs/plan/llm-proxy-management-plan.md` 4.4).

### 3.4 Exit

plan_ok — P0 is buildable from the existing Control API patterns; decisions D1–D4 were taken by Casey in chat on 2026-09-24 and are recorded below; O1–O3 are asked once on the EPIC card.

## 4. Target design

### 4.1 The three lanes

| Lane | What a persona does | Mechanism | Identity that acts | Record |
|---|---|---|---|---|
| **Fix** | Changes a declared state | Merge a fleet/pack PR (Argo reconciles); file or approve a typed **request**; issue a typed **directive**; trigger a **reconciler** the Control API owns (LiteLLM allowlist first) | Argo, the sidecar, or `control-api@` — never the persona's own | PR, `request.*`, `directive.*`, `<reconciler>.*` audit events |
| **Debug** | Reads cluster and platform state | `GET /api/diagnostics/*` (namespaces, pods, logs, events, Argo CD Applications), `GET /api/llm-proxy/*` (health, catalog, keys, allowlist), `POST /api/llm-proxy/probe`, telemetry and directives as today | `control-api@` KSA, read-only ClusterRole | `diagnostics.logs`, `llmproxy.probe` audit events |
| **Test** | Verifies a change | Unit/contract tests inside the runner Job or CI on the PR; acceptance as typed probes and reads (a probe completion, an Application Healthy, a pod Ready) | runner KSA (no cluster access), `control-api@` for probes | runner result, review verdict, audit |

What stays human at every stage is unchanged: IAM, Terraform, secrets and key rotation, admission and network policy,
delegation bounds, branch protection, cutover and DNS, data deletion (ADR-006 (3), guide section 12).

### 4.2 Debug lane: `GET /api/diagnostics/*` (P0, this repository)

Module `services/control-api/src/diagnostics.js`; Kubernetes reads through `KubeClient`; namespaces readable are
the tenant namespaces (roster) plus `DIAG_PLATFORM_NAMESPACES` (default `platform,argocd,runners`); anything else
404. Summaries, never raw objects: pods (phase, ready, restarts, container states and last-state reasons, owner,
selected labels; never env, volumes, command, annotations), logs (`tailLines` <= `DIAG_LOG_MAX_TAIL_LINES`,
`limitBytes` = `DIAG_LOG_MAX_BYTES`, `previous`, `sinceSeconds`; secret patterns redacted by `redact.js`; one
`diagnostics.logs` audit event per read on the tenant's stream, or `hub` for platform namespaces), events (sorted,
capped, messages redacted), Argo CD Applications (sync, health, operation state, conditions, the out-of-sync or
unhealthy resources only). Tenant aliases `GET /api/tenants/{slug}/{pods,pods/{pod}/logs,events}` so a spoke token
may read its own namespace through the sidecar proxy (spoke self-diagnosis for the tickets program).

Scope `diagnostics:read` (roles reliability, deployment, modelops, support, admin); routes also accept
`directives:diagnostic` so the tokens minted on 2026-09-23 work unchanged. Chart: one more read-only ClusterRole
(`pods/log` get; `events` get/list; `applications.argoproj.io` get/list) bound to the control-api KSA; values
`controlApi.diagnostics.{enabled, platformNamespaces, argocdNamespace, logMaxBytes, logMaxTailLines}`.

### 4.3 Fix lane, first instance: the LiteLLM allowlist reconciler (P0)

Specified in `docs/plan/llm-proxy-management-plan.md`. In one line: the Control API reads `policies/model-allowlist.yaml`
from fleet `main` (the `loadDelegation` pattern), compares the `default` tier with every managed key
(`tenant-*`, `hub-agents`; `reviewer` never) and applies the difference through the LiteLLM admin API; personas trigger or
dry-run it (`POST /api/llm-proxy/reconcile`) and the fleet may turn on the 5-minute loop (`LLM_PROXY_SYNC_MODE=auto`).
Merging the allowlist PR becomes the change; `tools/llm-proxy-sync-keys.sh` is retired.

### 4.4 Test lane

Code runners already have LiteLLM and registry egress: a runner brief may run the package's tests before it opens the PR
(the `llm` task kind's `verify` field; runner image contract). Acceptance of a fleet change is a debug-lane read
(`Application Synced/Healthy`, pod `Ready`, `probe.ok`) quoted by record id in the card report, replacing "coordinator runs
`test-spoke.sh`" for everything that is not an import or a Terraform apply. `test-spoke.sh`-shaped end-to-end checks
that need a process are the P1 `check` runner kind (4.6).

### 4.5 Routing the personas

| Role | New scopes | Uses |
|---|---|---|
| Carlos (admin) | all | everything below; approves reconcile runs within bounds |
| Mateo (reliability) | `diagnostics:read`, `llmproxy:read` | pods, logs, events, Argo state for incidents (guide section 11) |
| Diego (deployment) | `diagnostics:read`, `llmproxy:read` | pin promotion acceptance: Application Healthy, pod Ready |
| Miguel (modelops) | `diagnostics:read`, `llmproxy:read`, `llmproxy:reconcile` | owns LiteLLM: catalog PRs, reconcile, probes, cost |
| Sonya (support) | `diagnostics:read`, `llmproxy:read` | tenant-facing triage with facts |
| Gabriela (governance) | `llmproxy:read` | audits the catalog and key drift |
| reviewer | none | unchanged |

### 4.6 Rejected: `script`-task runners (the hub agent's 2026-09-24 proposal)

Rejected for anything that writes, for three reasons on the record: (1) the example script needs the LiteLLM master
key and a port-forward, which puts a root credential inside a Job any persona can request, against PRD 9.3 and the
`platform--llm-proxy--` deny in `secrets.js`; (2) "only merged scripts" is a weak gate once personas open PRs and the
reviewer approves routine paths, so `tools/**` would have to become a core path and every script edit a human review;
(3) a script has no schema, bounds, dry-run or typed audit, while everything else in the delegation model does. Kept
from the proposal: the runner namespace as the place for a process, as a **read-only `check` kind** (P1, HC08): a
catalog of named checks baked into the runner image by CI (never cloned at request time), a dedicated KSA with
only the reads each check needs (never the Control API's Argo refresh Role) and no secrets beyond a per-run Control API token, output captured
into the runner result and audit. Casey confirmed the rejection in chat on 2026-09-24 (D3).

### 4.8 P1 design: named read-only checks (HC08)

The first check is `spoke-preflight-v1`, replacing the read-only verification part of
`test-spoke.sh <slug> --fleet-doc` and `teams-verify.sh <slug>`. `POST /api/runners` accepts a
`check` task with `{name, slug, parameters}`; `name` must match a compiled catalog entry and
`parameters` must pass that entry's closed schema. There is no `scriptPath`, shell string, repository
ref, container override, or arbitrary command argument. The response returns the ordinary runner id.

The Control API launches a separate check image pinned by digest. CI builds it from reviewed source;
it contains named entry points, a catalog manifest and their tests. The Job has a dedicated KSA and
RBAC limited to the specific read verbs and tenant namespace it needs, with no Secret reads, `exec`,
write verbs, cloud IAM binding, GitHub installation token or LiteLLM credential. It cannot reuse the
coding runner's service account or the Control API's Roles: the latter now includes Argo Application
`patch`. A short-lived, single-run result token permits only posting this Job's result to the
Control API; the Control API binds the token to the runner id and expires it with the Job.

Each check has a tenant scope, timeout, concurrency limit and maximum output size. Structured
`PASS`/`FAIL`/`SKIP` findings contain check id, resource identity, reason and bounded evidence;
stdout/stderr are redacted and capped before persistence. The API audits requester, name, slug,
image digest, start/end, exit status, finding counts and truncation. The first implementation must
prove that a malformed parameter, unknown check, cross-tenant slug, image override, token replay,
Secret read and write attempt fail closed. Keep the existing coding runner unchanged. A separate
implementation PR and fleet enablement follow this design; no `check` Jobs are enabled by this text.

### 4.7 Governance text

ADR-006 (3) gains one amendment (this PR): the hard limit stands; "fix" means typed mutations and reconcilers,
"debug" means the Control API's read-only diagnostics lane, and no persona executes scripts, in the gateway or in a
runner. PRD 9.4 (Control API rights) is amended to name pods/log, events and Argo CD Applications reads. The guide's
section 4 (routes), section 11 (incident table: "first `GET .../pods` and `.../events`, then `run-diagnostic`") and
section 12 (fewer "always coordinator seat" rows) are Carlos's runner PR after the routes are live (HC06).

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| HC01 | Control API `diagnostics.js`: namespaces, pods, logs, events, Argo Applications; scope `diagnostics:read`; tenant aliases; tests; README + openapi | coordinator seat (this PR series) | — | `node --test` green; router tests prove 401/403/200 and the legacy scope; summaries carry no env/volumes; logs audited and redacted | P0, done in axle PR (P0) |
| HC02 | Hub chart: ClusterRole `-diagnostics` (read-only), `controlApi.diagnostics` + `controlApi.llmProxy` values, env, schema, chart test (3 ClusterRoles, still no write verbs) | coordinator seat | HC01 | `charts/axle-hub/tests/run.sh` green with helm; core path, Casey merges | P0, same PR |
| HC03 | Seed `platform--control-api--LITELLM_ADMIN_KEY` (a LiteLLM key with `proxy_admin` role, alias `control-api-admin`, or the master key as stopgap) | coordinator seat if the classifier allows, else Casey (card) | — | secret exists with one version; nothing printed | 10 min |
| HC04 | Build + pin: Cloud Build `services/control-api/cloudbuild.yaml` from `main`, fleet class B pin PR on `hub/values.yaml` `controlApi.image` | coordinator seat | HC01–HC02 merged | image digest signed; pin merged; Deployment rolled | 30 min |
| HC05 | Fleet values: `controlApi.diagnostics.enabled: true`, `controlApi.llmProxy: {enabled: true, syncMode: manual}` (auto after LP acceptance) | coordinator seat | HC04 (schema keys exist in the pinned chart) | class B PR merged; `GET /api/diagnostics/namespaces` answers for Carlos | 20 min |
| HC06 | Guide sections 4, 11, 12 + appendix A rows; PRD 9.4 rights line | Carlos (runner PR, `plan-document` skill) | HC05 live | reviewer approve, class A merge; every route in section 4 has a scope column | 1 card (~5–15 USD) |
| HC07 | Hub pack skills use the lane: `fleet-health`, `k8s-fault-tree`, `openclaw-diagnostics`, `incident-commander` call `/api/diagnostics/*` before `run-diagnostic`; `model-perf-audit`, `cost-review` use `/api/llm-proxy/*` | Carlos (runner PR to agent-packs, class A) | HC05 | pack validator green; one dry run per skill on the canary quoted in the card | 2 cards (~10–30 USD) |
| HC08 | `check` runner kind design + PRD 9.3 amendment: catalog image, read-only KSA, per-run token, result capture | coordinator seat | HC05; O3 yes | design in 4.8 and PRD 9.3; implementation follows separately | P1 |
| HC09 | Typed-ops inventory: every "coordinator seat runs X" in `cutover-*.md`, `hub-cutover.md`, guide section 12 classified as reconciler / directive / request / human | coordinator seat | — | section 8.1 records the boundaries and first three implementation candidates | P1 |
| HC10 | Argo CD `refresh` / `sync` as a hub directive (`POST /api/diagnostics/argocd/applications/{name}/refresh`, scope `directives:diagnostic`) | coordinator seat | O2 yes | patch of the `argocd.argoproj.io/refresh` annotation only; audited | P1 |
| HC11 | Token re-mint for the six personas so the new scopes are on the rows (hub token) | coordinator seat | HC05 | `GET /api/scopes` and each token's scopes list the new scopes; old tokens revoked | 20 min |
| HC12 | Status note `docs/status/2026-09-2x-hub-capabilities-p0.md`; delete `tools/llm-proxy-sync-keys.sh` after the LP plan's acceptance | coordinator seat | HC05, LP acceptance | note merged; script gone | 15 min |

## 6. Verification and acceptance

- P0 code: `cd services/control-api && node --test test/*.test.js` (all suites), `charts/axle-hub/tests/run.sh` with helm.
- Live, after HC05, as Carlos (`control_api_request`): `GET /api/diagnostics/namespaces` lists the eight spokes and the platform namespaces;
  `GET /api/diagnostics/argocd/applications?name=llm-proxy` shows `Synced`/`Healthy`; `GET /api/tenants/tenant-a-energy/pods` shows the gateway pod
  Ready with its container states; `GET .../pods/<pod>/logs?container=sidecar&tailLines=50` returns redacted lines and one `diagnostics.logs`
  audit row; a `reliability` token without `diagnostics:read` but with `directives:diagnostic` gets 200; the reviewer token gets 403.
- LiteLLM: the acceptance in `docs/plan/llm-proxy-management-plan.md` section 6 (dry-run shows the Grok 4.7 drift, apply clears it, probe answers).
- Migration use: the next cutover pre-flight (`cutover-<slug>.md`) lists which verification lines a persona did through the lane, with record ids.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | P0 ~60–120 USD (coordinator seat LLM, this session); P1 cards HC06/HC07/HC09 ~60–150 USD at measured 5–25 USD/card; Casey ~1 h (three merges, one decision set, secret seed if the seat cannot) | measured card costs (`docs/plan/control-api-provision-plan.md` section 7) | 1.5 x |
| Run cost | ~0: a few Kubernetes reads per incident; LiteLLM key listing every 5 min (`auto`) is metadata only; probes are 1-token completions, capped per hour | route design | — |
| Cost avoided | Coordinator-seat turns for "check the pods / run the sync script" (several per day during the migration); the human wait on every model addition | an earlier change thread | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Log text carries tenant content into a persona's context | medium / medium | caps, redaction, audit per read; guide rule: never persist log text; O1 lets Casey restrict spoke gateway containers |
| RBAC widening | low / low | read-only verbs only; chart test asserts no create/update/delete and no secrets; `DIAG_PLATFORM_NAMESPACES` is the whole platform allowlist |
| Reconciler blanks or widens keys | low / high | refuses an empty allowlist, touches managed aliases only, never `reviewer`, dry-run first, per-key audit; rollback = `syncMode: manual` and a revert PR on the allowlist |
| New scopes not on existing tokens | certain / low | legacy scopes accepted; HC11 re-mint |
| Argo CD API shape changes | low / low | summaries tolerate missing fields; one Application read per call |
| Personas over-read (hundreds of log calls) | low / low | tail/byte caps; audit shows the pattern; rate limits are a follow-up if seen |

Open questions for a human (Casey, EPIC card), asked once:

- **O1** — Spoke **gateway** container logs readable to hub personas (default **yes**, redacted, audited, per PRD 9.2), or sidecar container only?
- **O2** — Argo CD hard refresh as a hub directive (HC10): yes / no.
- **O3** — Read-only `check` runner kind (HC08): design now, or wait until a concrete check needs it.

Decisions already taken (Casey, hub chat and this session, 2026-09-24): **D1** LiteLLM allowlist reconciler owned by the Control API, script retired; **D2** read-only diagnostics lane through the Control API; **D3** no script-executing runners for writes; **D4** decisions live on the Planka EPIC card, the record in this plan and one ADR-006 amendment.

### 8.1 Migration command inventory (HC09)

The six tenant `cutover-*.md` files, `hub-cutover.md`, and the guide's sections 7 and 12 use
`coordinator seat runs X` for different trust classes. The repeated cutover sequence is represented
once here; tenant-specific hostnames and commands remain in each checklist. A named check can report
readiness, but it cannot authorize or perform a traffic cutover.

| Command or step | Lane | Next implementation boundary |
|---|---|---|
| `test-spoke.sh <slug> --fleet-doc`, Teams edge verification, Argo/pod/event checks, 60-minute health watch | named read-only check | `spoke-preflight-v1` (HC08); structured findings and bounded evidence, no credentials or state writes. Report publication is a separate reviewed PR. |
| `inventory.sh` and source-state comparison | named read-only check | Read only metadata and hashes through an approved export manifest; never mount a legacy credential in the Job. |
| `convert-overlay.py`, fleet hostname/HTTPRoute/Keycloak values, `import-modules.sh --pr` / `--unset --pr` declarative edits | coding runner PR | Existing repo-scoped runner, reviewed diff, CI and Argo; no cluster write identity. |
| `import-state.sh` final Axle memory delta | typed directive candidate | Sidecar-owned import of a pre-staged, signed manifest/hash, idle gate, backup, idempotency key, bounded restart and audit. Legacy export and source approval stay attended. |
| Module database restore or one-off import Jobs | typed reconciler candidate | Define a per-module data contract, backup and verification first; no generic Job or SQL endpoint. |
| Argo hard refresh | typed Control API action | HC10 delivers annotation-only, audited refresh; `sync` remains a separate future decision. |
| Chart/image publication and pin promotion | typed release workflow candidate | Build from merged main, signed digest, reviewed fleet pin, canary acceptance; no arbitrary registry push from a persona. |
| `export-state.sh`, SQL dumps, legacy `kubectl scale`, CronJob suspend, hub palace/session export and import | attended human/operator | Legacy credentials or bulk tenant data; the hub's 2026-09-21 one-off memory procedure is not a reusable runner task. |
| Terraform/certificates, DNS TTL and repoint, Azure Teams bot endpoint, Keycloak users, secret/IAM changes | human | External traffic or identity changes and rollback window; retain the cutover checklist and human approval. |

The first three follow-on implementations are `spoke-preflight-v1` (check runner), the bounded Axle
state-import directive, and module data-import reconciliation. They remove recurring coordinator
commands without giving an agent a shell or a path to legacy credentials. Each needs its own API
contract, negative security tests, canary and rollback before fleet enablement.

## 9. Sources

- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — 9.2 hub agent surfaces (Kubernetes read-only incl. logs; shell disabled), 9.3 runner identity, 9.4 Control API rights, 12.1 resources, 13.2–13.5 GitOps and break-glass
- `brightwire-ai/axle:docs/adr/ADR-001-planes-and-identities.md` — agents hold no Kubernetes write verbs
- `brightwire-ai/axle:docs/adr/ADR-006-operating-model.md` — stages, hard limits (3), who approves what (4), break-glass (5)
- `brightwire-ai/axle:services/control-api/src/app.js`, `scopes.js`, `k8s.js`, `directives.js`, `requests.js`, `runners.js`, `runnerllm.js`, `redact.js`, `config.js`, `server.js` — existing surface and patterns
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/rbac.yaml`, `networkpolicy.yaml`, `deployment.yaml`, `externalsecrets.yaml`; `charts/axle-hub/tests/test_control_api.sh` — cluster rights and their test
- `brightwire-ai/axle:services/sidecar/src/handlers.js` — `run-diagnostic` content
- `brightwire-ai/axle:tools/llm-proxy-sync-keys.sh` — the interim script and its header
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — sections 4, 11, 12, appendix A
- `your-org/fleet-repo:policies/merge-classes.yaml` — core / B / A paths
- `your-org/fleet-repo:policies/model-allowlist.yaml`, `bootstrap/llm-proxy.yaml`, `bootstrap/values/llm-proxy.yaml`, `hub/values.yaml` — LiteLLM catalog, Application, Control API values
- `your-org/fleet-repo:docs/migration/cutover-brightwire.md` — hand-off state: personas have no cluster access
- `your-org/fleet-repo#326` — feat: add grok-4.7 to model catalog and allowlist (the triggering case)
- `your-org/packs-repo:hub/skills/*` — skills that consume the routes

## Implementation status

- 2026-09-24 — plan drafted after P0 research; decisions D1–D4 from Casey (hub chat + coordinator session); P0 code opened as a separate core PR on `axle` (Control API diagnostics + LiteLLM routes, hub chart RBAC/env/schema).
