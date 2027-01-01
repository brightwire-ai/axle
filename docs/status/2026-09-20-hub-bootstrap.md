# Status: Axle hub bootstrap on example-project-b (2026-09-20)

## What is live

| Layer | State |
|---|---|
| GCP project `example-project-b` | Phase 2 Terraform fully applied (org policies deferred; see below). Regional private Autopilot cluster `axle`, Cloud SQL `axle-pg` (Postgres 16, regional HA, PITR, TLS-only), KMS keys, 11 CMEK buckets, 24 least-privilege service accounts with Workload Identity bindings, Cloud DNS zone `axle.example.com` (delegated from the legacy zone), IAP-only workstation, budgets |
| Artifact Registry | `axle-charts` (Helm OCI) and `axle-images` in us-central1 |
| Argo CD | Upstream chart 8.3.0 (v3.1.0) in `argocd`; local admin until Keycloak; PVC health rule for Autopilot |
| `axle-platform` | Synced/Healthy: 8 ValidatingAdmissionPolicies (Deny), platform default-deny + 9 NetworkPolicies, namespaces platform/hub/runners/external-secrets |
| `external-secrets` | ESO 2.10.0 Synced/Healthy |
| `axle-argocd-bootstrap` | AppProjects per tenant, ApplicationSet over `spokes/*/values.yaml`, root app-of-apps |
| Edge (Phase 3 item 4) | Terraform `modules/edge`: global static IPv4 `axle-edge-ipv4` = 8.232.200.228, Certificate Manager DNS authorization + managed certificate `axle-edge-cert` (`axle.example.com`, `*.axle.example.com`) in map `axle-edge-certmap`; Cloud DNS `_acme-challenge` CNAME plus apex and wildcard A records. `Gateway/platform/axle-edge` (gke-l7-global-external-managed, https via certmap, http 301 redirect) from `axle-platform` with fleet values; tenant HTTPRoutes admitted by the `axle.dev/edge=true` namespace label |
| Registry credential | `argocd/argocd-registry-refresher` CronJob (axle-argocd-bootstrap, every 30 min, WI -> `argocd-registry-refresher@`, Artifact Registry reader) patches `repo-axle-charts` password; Role is get/patch on that one Secret |
| `spoke-canary` | Synced (all 27 objects): namespace with T1 labels, gateway/sidecar/external-secrets SAs, sidecar Role, per-tenant SecretStore **Valid** via WI, `gateway-tokens` synced from Secret Manager, 4 ConfigMaps, PVC, Deployment (0 replicas, no image yet), Service, HTTPRoute `canary.axle.example.com`, 6 NetworkPolicies |

## Acceptance drills (plan 5.3 / 7.3)

| Drill | Result |
|---|---|
| Drift revert: `kubectl delete validatingadmissionpolicy axle-image-digest-pinned` | Recreated by Argo selfHeal in **10 s** |
| Admission: tag-only image | Rejected by `axle-image-digest-pinned` |
| Admission: SA token automount | Rejected by `axle-no-sa-token-automount` |
| Admission: missing limits | Rejected by `axle-resource-limits` |
| Admission: Role with secrets write | Rejected by `axle-no-sensitive-write-roles` |
| Admission: ExternalSecret with another tenant's prefix | Rejected by `axle-externalsecret-prefix` |
| Admission: hostPath | Rejected by `axle-no-host-access` |
| Control: compliant digest-pinned Deployment | Accepted |

## Live findings folded into code

1. GCP IAM Conditions have no `matches()`. Integration secrets are server-first `int--<server>--<slug>--<KEY>` so each MCP grant is one `startsWith` (PRD 15 updated).
2. `roles/orgpolicy.policyAdmin` cannot be granted at project scope; project Owner cannot create org policies. `enable_org_policies=false` until `axle-bootstrap@` holds that role at the org or folder.
3. Argo `CreateNamespace=true` does not bypass the AppProject whitelist; tenant projects now whitelist the Namespace kind.
4. Autopilot mutates container resources at admission; Applications ignore that field (`ignoreDifferences` jq on resources).
5. `standard-rwo` binds on first consumer; PVC moved to the gateway's wave and Argo treats Pending PVCs as Healthy.
6. The spoke chart schema must admit the generator's `slug` and tenant-content keys carried in the four fleet value files.
7. gitleaks-action needs an org license; CI runs the gitleaks CLI container.

## Deferred / next

- Grant `roles/orgpolicy.policyAdmin` to `axle-bootstrap@example-project-b.iam.gserviceaccount.com` at the org, set `enable_org_policies=true`, apply.
- Argo CD's own namespace is not labelled `axle.dev/edge=true` (the chart lists `argocd` with `create: false`); label it when the Argo UI moves behind the Gateway.
- Switch operator impersonation from `axle-bootstrap@` to `terraform@`; remove the bootstrap grant when Cloud Build applies.
- Phase 3 items 5 to 11: Keycloak, LiteLLM, governed MCP gateway, Control API v1, sidecar v1, gateway image build (then set canary `gateway.replicas: 1`), hub chat.
- Argo OIDC points at `auth.axle.example.com` (not yet live); local admin in use.

---

## Update 2026-09-20 (evening): Phase 3 items 4, 5, 6, 10 and a minimal Phase 4 pack

### Live and verified

| Item | State |
|---|---|
| Org policies | 8 constraints enforced on the project after the org-level `orgpolicy.policyAdmin` grant; `gcloud iam service-accounts keys create` fails with `FAILED_PRECONDITION`. Runbook: `docs/runbooks/org-policy-admin-grant.md` |
| Edge (item 4) | Static IP `8.232.200.228`; Certificate Manager managed cert for `axle.example.com` + `*.axle.example.com` ACTIVE (Google Trust Services); `Gateway/platform/axle-edge` (gke-l7-global-external-managed) Programmed; HTTP 80 redirects to HTTPS; tenant namespaces attach via label `axle.dev/edge=true` |
| Keycloak (item 5) | keycloakx 7.3.2 / Keycloak 26.7.4 at `https://auth.axle.example.com`, Cloud SQL over TLS; realm `hub` (closed registration, brute-force, TOTP), group `hub-admins`, clients `argocd` and `pulse`; tenant realm `client-canary`; discovery endpoint 200 via the edge |
| LiteLLM (item 6) | litellm-helm 1.102.0, Vertex AI via Workload Identity only, no prompt logging, `store_model_in_db`; canary virtual key ($1 budget, `default` only) → chat 200, off-allowlist model 403, spend row tagged `tenant:canary`; key stored as version 2 of `tenant--canary--LLM_PROXY_KEY` and synced into the spoke |
| Gateway image (item 10) | OpenClaw 2026.9.5 on node 24, non-root, read-only-root friendly, cosign-signed with `axle/cosign`; legacy patches all disabled after assessment |
| spoke-base pack (minimal Phase 4) | Pack image with 8 sanitized skills, 3 plugins (+ policy-engine baked into the gateway image), overlay defaults, hashed `pack.yaml`; CI verifies hashes. Signature not yet produced (`pack.verify.signature.enabled=false`) |
| Canary gateway pod | `1/1 Running`; `openclaw --version` = 2026.9.5; `/axle/base/openclaw.json` not writable; overlay files seeded; effective tools deny `exec` and `process`; 5 plugins loaded incl. policy-engine; `https://canary.axle.example.com/` answers 403 from the gateway (token required) |
| Argo registry credential | Refreshed every 30 min by a WI-backed CronJob with a Role scoped to the one Secret |
| `axle-hub` chart | ClusterSecretStore `axle-platform` (WI, restricted to namespace platform), platform ExternalSecrets, Keycloak realm bootstrap Job, llm-proxy KSA |

### Live findings folded into code (in addition to the morning list)

8. Server-side apply reports CRD defaults as drift (HTTPRoute `matches`, `weight`, root Application `recurse`); fields are now explicit.
9. NodeLocal DNSCache (169.254.20.10) and the metadata server (169.254.169.254:80) must be allowed by the platform default-deny egress; added as chart values.
10. The Keycloak realm Job needs pod-scoped egress to the control-plane /28.
11. OpenClaw 2026.9.5 enforces a strict config schema; several legacy keys were dropped from the base config. `deployment-profile.profile` must be `managed-cloud`; `litellm-end-user` needs `allowConversationAccess`.
12. `XDG_CACHE_HOME` must live on a writable volume for a read-only root filesystem.
13. `.gitignore` `dist/` excluded plugin code from the image; plugin `dist/` trees are now tracked and asserted at build.

### Incidents

- A `kubectl get secret` listing printed the two Keycloak client secrets (base64) into an agent transcript. Both were regenerated immediately; pre-17:00Z values are burned.
- The first org-policy verification ran before propagation and created a key on `runner@`; it was deleted within a minute. Zero user-managed keys remain.
- The GKE auth plugin cache under the axle gcloud profile goes stale when the legacy profile is used concurrently; delete `~/.config/gcloud-axle/gke_gcloud_auth_plugin_cache` if kubectl returns Forbidden as `carlos-bot`.

### Remaining Phase 3

- Item 7: governed MCP gateway + first MCP servers (server-first `int--<server>--` secrets).
- Item 8: Control API v1 (from Fleet API; identity split; directives, requests, audit stream).
- Item 9: runtime sidecar v1 (canary runs with `sidecar.enabled=false`).
- Item 11: hub chat (Mattermost in `hub`).
- Follow-ups: `REVOKE CONNECT FROM PUBLIC` on `keycloak`/`litellm` databases and drop `cloudsqlsuperuser` from bootstrap users; wire Argo OIDC to `platform/keycloak-client-argocd` and disable local admin; pack signing (`pack.sig`); `axle-argocd-bootstrap` Degraded status; `litellm-end-user` plugin still carries legacy 10.128.x defaults (overridden, fail-open).

---

## Update 2026-09-20 (night): Phase 3 item 11 (hub chat), Argo CD UI + OIDC, database hardening

### Live and verified

| Item | State |
|---|---|
| Hub chat (item 11) | `hub-chat` Application: upstream `mattermost/mattermost` 2.8.1, Enterprise Edition **11.11.0** by digest in `hub`, unlicensed **Entry** tier (`SkuShortName=entry`). Database `mattermost` / user `mattermost` on `axle-pg` (TLS); DSN assembled by ESO from `platform--hub-chat--DB_PASSWORD`; boot keys `platform--hub-chat--{AT_REST_ENCRYPT_KEY,PUBLIC_LINK_SALT}`; data on PVC `mattermost-data` (standard-rwo, 10Gi). `https://chat.axle.example.com/api/v4/system/ping` 200 via the edge; client config: `EnableSignUpWithOpenId=true` ("Sign in with Brightwire SSO"), `EnableSignUpWithEmail=false`, `EnableSignInWithEmail/Username=false`, `RestrictCreationToDomains=brightwire.ai`, `EnableOpenServer=false`, `RequireEmailVerification=true`, `EnableMultifactorAuthentication=true`, `EnforceMultifactorAuthentication=true`, `EnableBotAccountCreation=true`; unauthenticated `POST /api/v4/users` → 501 `signup_email_disabled`; `/oauth/openid/login` → 302 to `auth.axle.example.com/realms/hub` (client `mattermost`) |
| `hub` namespace network | Default-deny both directions (axle-hub `chat.network`); allows: DNS, Mattermost → Cloud SQL /32:5432, Mattermost → Keycloak via the edge address `8.232.200.228/32:443`, edge LB ranges → 8065. Verified: product-notice fetch to the internet times out (now disabled), OIDC discovery through the edge works |
| Keycloak client `mattermost` | Created by the realm bootstrap Job with redirect `https://chat.axle.example.com/signup/openid/complete`; secret written to `hub/keycloak-client-mattermost` (Job Role/RoleBinding rendered in `hub`) |
| Argo CD UI | `https://argocd.axle.example.com` via HTTPRoute `argocd/argocd-server` (axle-argocd-bootstrap `ui.exposeViaEdge`) + HealthCheckPolicy `/healthz`; `argocd` namespace labelled `axle.dev/edge=true` declaratively (axle-platform `namespaces[argocd].labelOnly`, SSA partial manifest, never pruned). `/healthz` 200; `/auth/login` → 303 to Keycloak (`client_id=argocd`, groups claim requested); `/api/dex/...` 502 (Dex disabled, `dexConfig: null`) |
| Argo OIDC secret | `argocd-secret` key `oidc.keycloak.clientSecret` = `platform/keycloak-client-argocd.clientSecret`, copied with `kubectl get -o jsonpath | base64 -d | jq -Rs | kubectl patch` (never displayed; hash-verified). Operator step until the Control API owns it (Phase 3 item 8) |
| Bootstrap hub admin | Keycloak realm `hub` user `casey` (casey@brightwire.ai) in `hub-admins`, required actions `UPDATE_PASSWORD` + `CONFIGURE_TOTP`, temporary password only in Secret Manager `platform--keycloak--CASEY_TEMP_PASSWORD` (realm bootstrap `hubRealm.users[]`; one-time credential set, group membership converged on re-runs) |
| Database hardening | `docs/runbooks/sql-hardening.md` executed (one-off platform Job, digest-pinned `postgres:16-alpine`, no SA token, TLS, `postgres` password rotated into `platform--sql--POSTGRES_PASSWORD`): `REVOKE CONNECT ... FROM PUBLIC` on `keycloak`, `litellm`, `mattermost`, `control_api`; owners set to the service users; `cloudsqlsuperuser`, `CREATEROLE`, `CREATEDB` removed from `keycloak`/`litellm`/`mattermost`. Verified `has_database_privilege('public', db, 'CONNECT') = f` for all four. Job, ConfigMap, ExternalSecret and Secret deleted afterwards; Keycloak and LiteLLM healthy after the owner change |

### Live findings folded into code

14. Mattermost 10.11.24 without a license is E0: `EnableSignUpWithOpenId=false` (no SSO button) and `EnforceMultifactorAuthentication=false`. The free **Entry** mode with OpenID Connect and MFA enforcement exists from v11 (10.11 ESR is end-of-life since August 2026); the image is 11.11.0. Entry limits: 10,000-message history, 250 users; a Professional license lifts them.
15. The `mattermost/mattermost` chart has no container-level `securityContext`, no `automountServiceAccountToken`, and no data volume for the `local` file driver: pod-level context only, the `hub` `default` ServiceAccount is asserted token-less by axle-hub, and the PVC is mounted through `extraVolumes`.
16. Argo CD's repo-server caches a chart tgz per version for its lifetime; a re-pushed `0.0.0-dev` needs `rollout restart deploy/argocd-repo-server` plus a hard refresh.
17. Two agents pushing `0.0.0-dev` concurrently overwrite each other (the registry tag moved three times within 20 minutes). Dev pushes must come from merged `main`; a per-branch dev tag is the fix.
18. The GKE auth plugin cache went stale again mid-run (Forbidden as the legacy identity); `kubectl auth whoami` recovers once the cache regenerates.

### Deferred / next

- Flip `MM_TEAMSETTINGS_ENABLEUSERCREATION` to `"false"` (fleet `bootstrap/values/hub-chat.yaml`) once Casey has signed in through Keycloak (first OpenID login creates the account and becomes system admin); until then only Keycloak users of `brightwire.ai` can enter.
- Set `configs.cm.admin.enabled: "false"` in the fleet Argo override after Casey's first Keycloak login to Argo CD.
- Mattermost file store on GCS through S3 interop (bucket + HMAC key via Secret Manager) instead of the PVC; SMTP for notifications; system bot creation for the hub agents.
- Control API takes over Keycloak client/user provisioning and the Argo `oidc.keycloak.clientSecret` copy.
- `control_api` database owner stays `cloudsqlsuperuser` until the Control API role exists.

---

## Update 2026-09-20 (night): Phase 3 item 7, governed MCP gateway and the first MCP servers

### Live and verified

| Component | State |
|---|---|
| `platform/governed-gateway` | `axle-hub` chart `governedGateway.*`; image `axle-images/governed-gateway@sha256:18d08072bd1a94efaf156ae8af31806b2605b25a8d8dc7ce2532eb8795a4cf1f` (Cloud Build 72e02e05, cosign `axle/cosign`); KSA `governed-gateway` (WI); read-only root, no API token; policy ConfigMap from `services/mcp/<server>/tools.yaml` + fleet `policies/tool-policies/default.yaml` + `hub/values.yaml` tenants; tenant token hashes from `platform--governed-gateway--TENANT_TOKENS`; Ed25519 tenant-header signing key from `platform--governed-gateway--signing-key` |
| `platform/mcp-planka` | `axle-images/mcp-planka@sha256:d41c0d7cb777e853ce9d5063281d0062eff132a808054b8dfd19df6f4b522538` (build 6f542306, signed); KSA `mcp-planka`; `SecretStore/mcp-planka` **Valid** via WI as that KSA; `int--planka--canary--API_KEY` (placeholder) synced; placeholder upstream `planka.spoke-canary.svc:1337/api`; 10 tools (5 read, 4 write, 1 destructive) |
| `platform/mcp-outlook` | `axle-images/mcp-outlook@sha256:055848022ded98b974ae21484adb5125fc3ae086b902e5e3e785a9eee73c5520` (build 54ab10c5, signed); KSA `mcp-outlook`; `SecretStore/mcp-outlook` Valid; `int--outlook--canary--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}` (placeholders) synced; 9 tools (5 read, 3 write, `outlook_cancel_event` destructive); both servers verify the gateway signature (`verifyingGatewaySignature: true`) |
| Network | `axle-ingress-mcp-servers` (axle-platform) plus per-server `axle-ingress-mcp-<name>` admit only `app.kubernetes.io/name=governed-gateway`; spoke egress reaches only the gateway |
| Fleet | : `governedGateway` (canary -> `default`, planka+outlook, 120 rpm), `mcp.servers`, `policies/tool-policies/default.yaml` as a values fragment fed by `hubApplication.extraValueFiles` |

### Acceptance drills (plan 5.3, governed gateway row), run from `spoke-canary/deploy/gateway` with the pod's own `MCP_TOKEN`

| Drill | Result |
|---|---|
| (i) `read` tool `planka_status` via `/mcp/planka` | 200, tenant `canary` resolved from the token; audit `tier=read decision=allow` |
| (ii) same call with caller header `X-Axle-Tenant: other` | 200 as `canary`; header dropped and overwritten; audit `tenantHeaderIgnored: true` |
| (iii) `destructive` tool `planka_delete_card`, no approval | 403 `approval_required` (tenant, server, tool, tier, requestId); upstream not called; audit `deny:approval-required` |
| (iv) no token | 401; audit `deny:unauthenticated` |
| (v) direct `mcp-planka.platform.svc:8080` from the spoke | blocked (connect timeout) by NetworkPolicy on both sides |
| (vi) `outlook_list_calendars` with placeholder Entra creds | reaches mcp-outlook, tenant `canary` from the signed header, fails cleanly at the token endpoint (`AADSTS900021` inside an `isError` tool result); no crash; audit `tier=read allow` |
| tools/list | 200 (SSE), all planka tools listed with tiers in the manifest |

### v1 token mechanism and upgrade path

`services/control-api` was not in `main`. v1 authenticates the existing per-spoke MCP token (`tenant--<slug>--MCP_TOKEN`); the gateway holds only sha256 hashes (`platform--governed-gateway--TENANT_TOKENS`, written by hand for the canary; compared in constant time). Upgrade (item 8): the Control API mints/rotates tokens and writes hashes (ESO syncs, gateway hot-reloads), then signed JWTs verified with the signing key's public half; approvals recorded in the Control API replace the 403 `approval_required`; `governedGateway.auditSinkUrl` posts each audit record to the Control API for the tenant audit bucket (stdout/Cloud Logging only until then). Tenant wiring (`mcp.local.json5` pointing at `http://governed-gateway.platform.svc.cluster.local:8080/mcp/<server>` with the MCP token) is documented in `services/governed-gateway/README.md` and becomes Control API self-service.

### Live findings folded into code

14. Three agents publish `axle-hub:0.0.0-dev` concurrently; a push from one branch replaces the others' chart and breaks `hub` rendering against fleet values that need the missing keys (seen twice tonight). The registry copy was rebuilt from `main` merged locally with the open Control API branch; whoever merges next should re-push from `main`. Pin per-branch dev versions or serialize chart pushes.
15. `gke-gcloud-auth-plugin` under the axle gcloud profile stops impersonating `axle-bootstrap@` once its cache is cleared (identity becomes the raw bot user, Forbidden). `kubectl --token="$(gcloud auth print-access-token)"` works; the plugin cache finding above is not sufficient.
16. `axle-hub` ships `governedGateway.enabled: false` so the chart can be published ahead of fleet values; the fleet must set `enabled: true`. MCP pods only mount the gateway public-key ConfigMap when the gateway is enabled.
17. `charts/axle-argocd-bootstrap/tests/test_static.sh` failed on `main` after an earlier change: its `client-[a-z]+` pattern matched `keycloak-client-argocd` in the README.

### Remaining for item 7

- tools/list is proxied unfiltered; denied tools are refused at call time only. Filter the list per tenant policy (buffer + rewrite SSE) as a follow-up.
- Rate limit is process-local (one replica); move to a shared store before scaling the gateway.
- Remaining legacy servers (CRM, SharePoint, Teams, SerpAPI, ...) follow the same package shape; each needs `tools.yaml`, a manifest copy in `charts/axle-hub/files/mcp/`, and `int--<server>--<slug>--*` secrets.
- Real tenant integration credentials stay in the legacy project until migration; the canary runs on placeholders.

---

## Update 2026-09-20 (night): Phase 3 items 8 and 9, Control API v1 and runtime sidecar v1

### Live and verified

| Item | State |
|---|---|
| Control API v1 (item 8) | `services/control-api` (Node 24, `pg` only) at `control-api.platform.svc:8080`, KSA `platform/control-api` (WI to `control-api@`), image `control-api@sha256:dea0231fba8559c3641b29b3f59d06d9261b21b386da93f5d46b8a52ff288e49` (Cloud Build 2071e2fb, cosign `axle/cosign`). Postgres `control_api` on `axle-pg` over TLS (URL assembled in-process, password `platform--control-api--DB_PASSWORD`); hub token `platform--control-api--HUB_TOKEN`. Resources: tenants (roster seed), directives, telemetry + expected-hashes, audit, requests, tokens. Kubernetes rights: ClusterRole get/patch on ConfigMaps named `axle-directives` plus namespace/pod reads; no secrets or deployments verbs |
| Runtime sidecar v1 (item 9) | `services/sidecar` (zero-dependency Node 24) as the canary's `sidecar` container, image `sidecar@sha256:6ecac386519b4c9f1956f34d405a94e77a2499f522867cc9f4bdf1db4c5b187e` (Cloud Build 03966cdd, signed). Directive poll every 10 s, hash check and telemetry every 300 s, backup cron `0 */6 * * *`. Pod `2/2`, `ServiceAccount/sidecar`, shared PID namespace |
| Canary token | `tenant--canary--CONTROL_API_TOKEN` version 1 minted by `POST /api/tenants/canary/tokens` through the API's Workload Identity; synced into `gateway-tokens` and mounted only in the sidecar container |

### Acceptance (plan 5.3, Control API and sidecar rows)

| Test | Result |
|---|---|
| (i) `POST /api/tenants/canary/directives {run-diagnostic}` with the hub token | 201 `dispatched`; annotation `axle.dev/directive` on `spoke-canary/axle-directives` within 1 s; sidecar executed in 5 s, wrote `axle.dev/directive-result` + `data.last-result`, posted the result; channel cleared; `GET .../audit` shows `directive.created` (hub), `directive.dispatched`, `directive.done` with requester `hub`, reason, ticket `AXLE-P3-8`, result (gateway health, pid, hashes, pack 0.0.0-dev, OpenClaw 2026.9.5) |
| (ii) `restart` directive | Sidecar sent SIGUSR1 to the gateway PID through the shared PID namespace; OpenClaw logged `received SIGUSR1; restarting`, closed its admission fence (`drain=315000ms`), restarted in-process (PID 1 kept, container restart count 0), `ready` 5 s later; directive `done` in 10 s (`observedDown: true, healthyAfter: true`). Idle gate: OpenClaw's own work admission defers while turns are active; the sidecar's outer gate is health-only (`Gateway.waitForIdle`, TODO `sessions.list`) |
| (iii) tamper drill | `echo x >> /axle/pack/skills/...` from the sidecar and `/axle/skills/...` from the gateway both fail (read-only). Expected `skills` hash changed at 18:34:49Z through `PUT .../expected-hashes`; telemetry at 18:38:34Z reported `drift: true, mismatched: ["skills"]` (3 m 45 s) with audit `telemetry.drift.detected`; expected hashes reset afterwards |
| (iv) auth | No token: 401 on `/api/tenants`, `/api/tenants/canary/directives`, unknown paths; bad token 401. Canary token: 403 on `POST directives`, `POST tokens`, `GET /api/requests`, another tenant's route; 200 on its own telemetry; 401 after revocation |
| (v) backup to `gs://example-project-b-canary-backups/canary/` | **Blocked**: the sidecar's STS call fails (`fetch failed`). `*.googleapis.com` resolves to public front ends inside the cluster while the tenant baseline allows only the restricted VIP `199.36.153.4/30`. Proposed fix: private `googleapis.com` zone (needs-apply PR). Code path unit-tested; tar+upload untested live |
| Audit object stream | `objectUri: null` on every event: `control-api@` gets 403 on `objects.create` in `example-project-b-canary-audit` because its `storage.admin` grant is conditioned to the Bucket resource type. Postgres mirror complete. Proposed `storage.objectCreator` on Object resources (needs-apply PR) |

### Restart mechanism

`sidecar.restart.mode=signal` (default): SIGUSR1 to the OpenClaw gateway process, which 2026.9.5 treats as an external restart request when `commands.restart` is true, with its own drain and in-process re-listen. Requires `shareProcessNamespace: true` on the pod (not hostPID). `pod-delete` fallback deletes the pod through the API and adds only the `pods` delete verb to the sidecar Role.

### Live findings folded into code

18. The tenant network baseline had no rule for the GKE control plane; the sidecar's directive poll timed out (Dataplane V2 evaluates egress against the DNAT'd master address). `network.apiServer.cidrs` renders `sidecar-egress-to-apiserver` only with the sidecar; the fleet sets `172.16.0.0/28`.
19. Pod readiness fronts the gateway Service: a sidecar `/readyz` that failed while the API server was unreachable took the pod to `1/2` and deadlocked the Argo sync carrying the network fix (`waiting for healthy state of apps/Deployment/gateway`; operation terminated by patching `operationState.phase=Terminating`). `/readyz` now means "boot baseline hashed".
20. A per-tenant RoleBinding to `platform/control-api` is rejected by `axle-rolebinding-subjects` (cross-namespace ServiceAccount). The Control API's write is a ClusterRole with `resourceNames: [axle-directives]` instead of a Role per tenant namespace.
21. Re-pushing a chart at the same version needs an `argocd-repo-server` restart plus a hard refresh; the repo-server keeps the pulled tarball. Concurrent branches publishing `0.0.0-dev` clobber each other (finding 14 again): the hub Application is temporarily on `axle-hub:0.0.0-dev.1`, the union of both branches, until a push from `main` restores `0.0.0-dev`.
22. GKE Workload Identity for the sidecar without the metadata server: projected token with audience `<project>.svc.id.goog`, STS audience `identitynamespace:<pool>:https://container.googleapis.com/v1/projects/<p>/locations/<l>/clusters/<c>`, then IAM Credentials `generateAccessToken` (`sidecar.identity.workloadPool`). The exchange itself is unverified live until finding (v) is resolved.

### Deferred / next

- Apply the needs-apply Terraform PR (audit object grant, private `googleapis.com` zone), then re-run (v) and confirm `objectUri` on audit events.
- Push `axle-hub:0.0.0-dev` from `main` once this PR merges and return the hub Application to `0.0.0-dev` in the fleet.
- Directives `rotate-tokens` (rejected in v1), gateway-level `pause`/`resume`, session-aware idle gate, hub-wide audit stream, `packs`/`policies`/`approvals`/`runners`/`releases`/`breakglass` resources, PR-opening for approved requests.
- Pin the Cloud SQL server CA (`DB_SSL_CA`) instead of `sslmode=require` semantics.

---

## Update 2026-09-20 (night): Phase 3 complete

All eleven Phase 3 items are live on `example-project-b`; every Argo Application is Synced and Healthy.

| Item | State |
|---|---|
| 7 Governed MCP gateway | Live with mcp-planka and mcp-outlook; tenant resolved from token only (forged tenant header ignored and flagged), risk tiers enforced (destructive → 403 approval-required), 401 without token, direct MCP access from a spoke blocked by NetworkPolicy, per-server SecretStores on `int--<server>--` prefixes, Ed25519-signed tenant header to upstreams. 93 unit tests |
| 8 Control API v1 | Token-only auth (fails closed), Postgres `control_api`, resources: tenants, directives (annotation on `axle-directives`), telemetry with server-side drift evaluation, audit (per-event GCS object in `example-project-b-<slug>-audit` + Postgres mirror), requests, tokens (hashed). ClusterRole limited to get/patch on ConfigMaps named `axle-directives` |
| 9 Sidecar v1 | Directive loop (exactly-once), 5-minute operator-layer hash check with drift reporting, cron backups to the tenant backup bucket via projected-token STS exchange, restart via SIGUSR1 to the OpenClaw process (shareProcessNamespace) with health-only idle gate (session-aware gate is a TODO) |
| 11 Hub chat | Mattermost 11.11.0 (Entry) at `chat.axle.example.com`: email signup off, brightwire.ai only, MFA enforced, OpenID via Keycloak |
| Argo UI | `argocd.axle.example.com` behind the edge; login redirects to Keycloak realm `hub`; local admin still enabled until Casey's first SSO login |
| Databases | PUBLIC CONNECT revoked on keycloak, litellm, mattermost, control_api; service users own their databases; superuser-equivalent grants removed; postgres password rotated into Secret Manager (`docs/runbooks/sql-hardening.md`) |
| Terraform | `roles/storage.objectCreator` for control-api@ on tenant `*-audit` objects; private Cloud DNS zone `googleapis.com` → restricted VIP for the VPC (`enable_googleapis_private_dns`) |

### Acceptance (plan 5.3 rows for items 7-9)

| Test | Result |
|---|---|
| Directive round trip (`run-diagnostic`) | Annotation < 1 s, executed in 5 s, audit shows requester `hub`, reason, ticket, result; audit objects present in `gs://example-project-b-canary-audit/audit/…` (4 objects after the Control API picked up the new grant) |
| Restart directive | SIGUSR1 accepted, drain fence closed, ready in 5 s, container restart count 0 |
| Drift | Writes to `/axle/skills` fail (read-only); wrong expected hash → `drift: true, mismatched: [skills]` in under 4 min |
| Auth | 401 unauthenticated; canary token 403 on hub routes and other tenants, 200 on its own, 401 after revoke |
| Backup | Manual `POST /backup/run` uploaded `state-<ts>.tar.gz` (overlay, workspace, memory, tenant-skills) to `gs://example-project-b-canary-backups/canary/` |

### Process fixes

- Branch protection now enforces required checks for administrators on `axle` and `your-org-fleet` (a failing check had previously been merged past by the app).
- Three agents pushing `0.0.0-dev` charts concurrently caused two transient hub-chart renders to break. Rule until the release train exists: dev charts are pushed only from merged `main`, one publisher at a time; unique dev versions come with Phase 1's release process.
- `charts/axle-argocd-bootstrap/tests/test_static.sh` false positive on `keycloak-client-argocd` fixed.

### Pending on Casey

- First SSO login at `https://chat.axle.example.com` with the temporary password in Secret Manager `platform--keycloak--CASEY_TEMP_PASSWORD` (forces password change + TOTP). After that: set `MM_TEAMSETTINGS_ENABLEUSERCREATION=false` and Argo `admin.enabled: "false"`.

### Next

- Phase 4: full `spoke-base` and `hub` packs with signing (`pack.sig`), policy-engine rulesets, department pack template; skill triage of the remaining legacy skills.
- Phase 5: remaining drills (budget stop, break-glass audit, module upgrade/rollback, pack tamper), first two modules (Planka, Twenty), Pulse framework image with the content split.
- Control API follow-ups: request → fleet PR application, JWT tenant tokens for the governed gateway, audit sink from the governed gateway, session-aware idle gate, rotate-tokens directive.
- Port remaining MCP servers (sharepoint, ms-teams, crm, …) once modules and tenant integrations exist.

---

## Update 2026-09-20 (late night): Phase 4 pack signing live; Phase 5 drills pack tamper, budget stop, break-glass

### Live and verified

| Item | State |
|---|---|
| Pack signing (S3, plan 6) | Cloud Build step `sign-manifest` runs `tools/sign-pack.sh` (cosign `sign-blob` over `pack.yaml` with KMS `axle/cosign`, EC_SIGN_P256_SHA256) and bakes the 96-byte base64 DER signature into the image at `/pack/pack.sig`; verified in the build with cosign and with `tools/verify-sig.js` (node `crypto.verify`), a tampered manifest copy must fail. Public key committed as `agent-packs/keys/cosign.pub` (fetched once with `gcloud kms keys versions get-public-key 1`); `pack.sig` is a gitignored build artefact. First signed pack: `packs/spoke-base@sha256:df82ccee8eeabd37934c76ad4603b8c0e976e3f06aa8485ee0e76a4c1d24821b` (agent-packs `3caed14`, build 18b80580, image also cosign-signed) |
| Signature verification on the canary | `pack.verify.signature.publicKey` (inline PEM) renders ConfigMap `pack-signing-key`, mounted at `/axle/keys` in `verify-pack`, which checks `pack.sig` with node `crypto.verify` (ECDSA P-256 / SHA-256, DER) **before** the hash check; no cosign binary and no IAM in the pod (the live gateway image has node but no cosign). Enabling without a key source fails the render. A follow-up fleet change turned it on with the public key and the signed digest; `axle-spoke:0.0.0-dev` re-pushed from merged `main` (chart digest `728aa092...`), repo-server restarted, hard refresh. Canary pod recreated: `verify-pack` logs `pack signature ok: pack.yaml verified against pack.sig with pack-signing-key/cosign.pub (ECDSA P-256)` then `pack verified: 31 files`; pod `2/2 Running` |
| Control API `breakglass` (PRD 12.1, 13.5) | (with a follow-up fix): `POST/GET /api/tenants/:slug/breakglass`, `GET .../:id`, `POST .../:id/revoke`; hub-only grant with identity email, ticket, reason, `durationMinutes` 1-60 (default 15), one active window per identity per tenant (409), sweeper marks `expired`; audit `breakglass.granted|revoked|expired` with the grant id as subject. **The API records and times the window only**; the elevation is a Terraform-managed IAM Condition on the requester's personal identity (not yet written; needs-apply follow-up). Image `control-api@sha256:0c8a1d39300aad2f7ba4cbb98848562ab1bbcd3c23b879d469f13e6294a36843` (build 4048be5c) |

### Drills (plan 7.3)

| Drill | Method | Observed |
|---|---|---|
| Pack tamper | The mounted pack is read-only (Phase 3 showed writes fail), so tampering was staged as images: two variants built from the signed digest and pushed under evidence tags `packs/spoke-base:drill-pack-tamper-skill-only` (`@sha256:df23e05d990ad4ec0389d39c76f936409071c63c0531c24e4a30da76895bc959`, one line appended to `skills/agent-collab/SKILL.md`, `pack.yaml` untouched) and `:drill-pack-tamper-rehashed` (`@sha256:e13093bd14cf454aa8a80f636187f78e84cf1644e46b176e40c9f048059dd9d5`, same edit plus `pack.yaml` re-hashed to match, `pack.sig` left stale). Rather than pointing the Argo-managed Deployment at them (ApplicationSet + selfHeal would fight a patch), each ran as a Job in `spoke-canary` built from the live Deployment's `unpack-pack` and `verify-pack` container specs (same script, same security context, same `pack-signing-key` mount), admitted by all policies | skill-only: exit **1**, log `pack signature ok: ...` then `pack verification failed: skills/agent-collab/SKILL.md`. rehashed: exit **1**, log `pack verification failed: pack.sig does not match pack.yaml under the configured public key`. Recorded as audit `drill.pack-tamper.verified`. Jobs deleted; evidence tags kept. Gap: an init-container failure never reaches the sidecar (the pod does not start), so the Control API learns of it only through the hub-recorded event; a pod-status watch is a follow-up |
| Budget stop | LiteLLM master key (Secret Manager, shell variable) over port-forward to `platform/llm-proxy:4000`; canary key `tenant-canary` (spend 0.0000776, `max_budget` 1.0). `/key/update` `max_budget=0.00001`; chat completion with the canary key; restore `max_budget=1.0` | First call after the change: HTTP **429**, `{"type":"budget_exceeded","code":"429","message":"Budget has been exceeded! Key=tenant-canary ... Current cost: 7.76e-05, Max budget: 1e-05"}` (the plan expected 400; LiteLLM 1.102 returns 429). After restore: 200. `/spend/logs` rows for the key carry tags `tenant:canary`. Recorded as audit `drill.budget-stop.completed`. **Gap**: no alert reaches the hub; LiteLLM's budget alerting webhook is not wired to the Control API (Phase 5 follow-up) |
| Break-glass audit | `POST /api/tenants/canary/breakglass` `{identity: casey@brightwire.ai, ticket: AXLE-P5-BREAKGLASS, durationMinutes: 5}` with the hub token; kubectl change to `spoke-canary/Service/gateway`; watch Argo; record drift; wait for expiry | Grant `b1e819a3-f781-42ab-9d8f-9b849dc7f1dd` -> **201** (`grantedAt 19:54:51Z`, `expiresAt 19:59:51Z`), audit `breakglass.granted` with object `gs://example-project-b-canary-audit/audit/2026/09/20/...jsonl`; duplicate grant -> **409** `identity already holds active grant ...`. First attempt used an added annotation `axle.dev/drill=breakglass`: Argo stayed `Synced` for 6 minutes because `ServerSideApply=true` diffs only Argo-managed fields (finding 23); annotation removed by hand. Second attempt changed the Argo-managed label `axle.dev/component: gateway -> drill-breakglass`: Argo `OutOfSync` within 2 s, automated sync `19:54:53Z -> 19:55:16Z`, label back to `gateway` **27 s** after the edit. Audit `breakglass.drift.observed` recorded against the grant id. Expiry: grant `status: expired`, `endedAt = expiresAt 19:59:51Z`, `endedBy control-api`; audit `breakglass.expired` at **20:00:17Z** (26 s after the window, sweep interval 30 s). Stream for the grant: `breakglass.granted` -> `breakglass.drift.observed` -> `breakglass.expired`, each with a GCS audit object |

### Live findings folded into code

23. Argo CD with `ServerSideApply=true` reverts only fields it manages: an annotation added by kubectl is not drift, a changed Argo-managed label is. Break-glass detection therefore needs the Kubernetes audit log (or a field-manager watch), not Argo alone; the drill scripts must mutate managed fields.
24. The first live `POST .../breakglass` returned 500: Postgres `inconsistent types deduced for parameter $8` (one parameter used as integer and as text). Unit tests over a fake pool cannot catch pg type inference; fixed in an earlier change.
25. Moving the canary to the signed pack changed the `base` operator-layer hash (`axle-tenant.json` carries the pack digest), so the sidecar reported `telemetry.drift.detected` `mismatched: [base]` until the hub re-set expected hashes. Legitimate pack/base changes need the expected-hashes update in the same change.
26. LiteLLM's budget stop is HTTP 429 `budget_exceeded`, not 400.
27. Branch protection now requires branches to be up to date: a PR that passed CI but fell behind `main` (mergeStateStatus `BEHIND`) needs `gh pr update-branch` and a fresh CI run before `gh pr merge` succeeds.

### Incidents

- A wasted Cloud Build (`eeabf353`, cancelled) was submitted from `main` before had actually merged; the image would have lacked the breakglass routes. Builds must follow a verified merge (`git log` shows the squash commit).
- One malformed audit event exists in the canary stream: `breakglass.drift.observed` with subject `"null"` (19:37:52Z), recorded when the first grant attempt had failed with 500. Audit is append-only; it stays as an artefact of the failed run.

### Deferred / next

- Terraform: IAM Condition template for break-glass (`request.time < expiresAt` on the requester's personal identity), consumed from the Control API grant; needs-apply PR.
- Alerting: LiteLLM budget webhook -> Control API telemetry (`budget.exceeded` audit + hub chat notification); pod-status watch so a failed `verify-pack` reaches the audit stream without a hub actor.
- Drill scripts under `axle/tests/drills/` (the runs above were manual; the plan wants them scripted) and the Exec-denied / Cross-tenant three-way read scripted runs.
- Module drills (Planka, Twenty) after the module framework lands.
- Rotate `keys/cosign.pub` procedure: add `cosign-v<N>.pub`, sign packs with the new version, switch fleet `publicKey`, retire the old file.

## Update 2026-09-21: Pulse framework image with the tenant-content split (PRD 22.1)

| Item | State |
|---|---|
| Framework image | `services/pulse` from the legacy Pulse: 175 files removed from the spoke build (hub trees `app/fleet`, `app/api/fleet`, billing, model router/matrix, coding seats, plugins, feed, MCP observability; every Kubernetes / Secret Manager writer: `lib/k8s-client.ts`, `lib/secret-store.ts`, `lib/spoke-models-config.ts`, `app/api/{secrets,k8s,diagnostics,runtime,admin/restart}`; tenant material: `public/kiosk/*` (3 bundles), `public/docs-site`, slug lists, tenant hostnames, tenant brand fixtures). API routes 71 -> 23 (+8 new: `/api/readyz`, `/kiosk/[...path]`, `/api/admin/{tenant,audit,requests,actions}`), pages 17 -> 10. No `PULSE_MODE`. Node 24, non-root, read-only root, cosign-signed (`services/pulse/cloudbuild.yaml`, layering step fails the build if a forbidden path returns) |
| Content validation | `schemas/pulse-dashboard.v1.json`, `pulse-dataset.v1.json`, `pulse-config.json` published; the image validates runtime config at startup (fail closed), dashboards and manifests at load and before persist (ajv) |
| Control API client | `lib/control-api.ts`: tenant read model, audit, requests (`persona|integration|channel|budget|skill-promotion|support`); former in-cluster actions answer `501 Coming via the Control API`. Token: `tenant--<slug>--CONTROL_API_TOKEN` through `pulse-secrets` |
| Chart | `charts/axle-spoke` pulse: `ServiceAccount/pulse` with WI annotation and the sidecar's projected-token STS credential (`pulse-gcp-credential`), `/api/healthz` + `/api/readyz` probes, GKE `HealthCheckPolicy`, Keycloak egress rule (`platform.keycloak.egressCidrs`), `docsBucket`, default realm `client-<slug>`; hostname convention `<slug>-pulse.<domain>` (the wildcard cert is single-level) |
| Keycloak | realm `client-canary`: client `pulse` (redirect `https://canary-pulse.axle.example.com/*`), default `groups` scope, groups `pulse-admins`/`pulse-viewers`, user `canary-admin` (in `pulse-admins`, `UPDATE_PASSWORD` at first login). Created from the operator session with the realm-bootstrap REST sequence; client secret in `tenant--canary--PULSE_OIDC_CLIENT_SECRET`, temp password in `tenant--canary--ADMIN_TEMP_PASSWORD` (mirrored as `platform--keycloak--CANARY_ADMIN_TEMP_PASSWORD` for the bootstrap Job pattern). `tenant--canary--PULSE_AUTH_SECRET` random. Control API is the future owner |
| Tenant content repo | `your-org/content-repo` (private): `brand/` placeholders, `kiosk/` (empty, README), `datasets/example.yaml`, `dashboards/overview.json` (`pulse.dashboard.v1`, KPI + markdown), CI (gitleaks CLI, ajv validation against the axle schemas by raw URL with vendored fallback, structure check, publish on merge via GitHub OIDC WIF -> `content-publisher@`), branch protection (checks required, admins enforced, linear history). Sample brand and dashboard published once from the operator session to `gs://example-project-b-canary-dashboards/{brand,dashboards/shared/general/overview.json}` |
| Needs apply (Terraform) | `identities`: WI binding `tenant-<slug>/pulse`; new `content-publisher@` GSA with WIF binding for `attribute.repository == brightwire-ai/<slug>-content` and `roles/storage.objectAdmin` on each tenant's dashboards and docs buckets. Until applied: Pulse cannot obtain the tenant identity (dashboards list returns an STS/impersonation 403; health, sign-in redirect and the admin console work), and content CI's publish job fails at auth |

Findings:

23. Shared working tree race: the modules agent's `git checkout main` + commit (fdde3cd) in `/home/casey/axle` swept this slice's uncommitted files into its commit. This branch was rebuilt from `origin/main` in a separate worktree (`git worktree add`); agents working concurrently in one checkout should each use a worktree.
24. `google-auth-library` cannot be reached from a client component: the kiosk renderer and the admin panel import pure modules (`lib/kiosk-paths.ts`, `lib/control-api-types.ts`); Turbopack fails the build otherwise.
25. `axle-no-sa-token-automount` admits projected ServiceAccount tokens only in the `sidecar` container of a pod running as `ServiceAccount/sidecar` (`needsApi -> serviceAccountName == "sidecar"`, `tokenMountersOutsideSidecar == 0`), so the Pulse pod's audience-scoped token for the STS exchange was denied (`spoke-canary` sync stuck at Missing until set `pulse.identity.enabled: false`). The chart default is now off. Proposal for the policy (not applied; never loosened from this slice): admit a projected token whose `audience` is the workload pool / WIF provider (not the API server) in a container named `pulse` of a pod running as `ServiceAccount/pulse`. The WI binding gives Pulse the tenant identity without the metadata server. Live state of the canary console: pod Running, health 200, `/` redirects to sign-in, SSO to realm `client-canary`; dashboards need both follow-ups.
26. Second live finding: with the identity off, the Google auth library probed the GCE metadata server, which the tenant network baseline drops silently; every page touching a bucket (brand kit in the layout, kiosk, dashboards) hung until the edge answered 504 while health, the sign-in redirect and API 401s worked. Fixed in (bucket access requires an explicit credential source, brand loader skips the bucket without identity and races a 4 s timeout, `METADATA_SERVER_DETECTION=none`), image `pulse-spoke@sha256:e2350b52738d959c78762d9ef577b23057d87a11d500fd5e1ad6c6c2dc9e2bf8` (Cloud Build `e6b84cf1`, cosign).

Verification 2026-09-21 (`https://canary-pulse.axle.example.com`, chart `axle-spoke:0.0.0-dev.20260921005554`, pod `pulse` Running 1/1 as `ServiceAccount/pulse`, no SA token): `/api/healthz` 200; `/api/readyz` 200 `{"ready":true,"warnings":["tenant identity not configured (bucket-backed features unavailable)"]}`; `/` 307 -> `/auth/signin`; the SSO button posts to `/api/auth/signin/keycloak` -> 302 to `auth.axle.example.com/realms/client-canary/protocol/openid-connect/auth?client_id=pulse&...` and the Keycloak login form for realm `client-canary` renders (200); `/api/dashboards/list` without a session 401 JSON; `/kiosk/<id>/index.html` 502 with the identity error (expected until finding 25's follow-ups); `/pageforge` and `/public/...` 404 (flags off); PWA manifest name `Canary` from the ConfigMap (the bucket brand kit needs the identity). Interactive login as `canary-admin` (temp password in `tenant--canary--ADMIN_TEMP_PASSWORD`, password change forced) left for Casey. Argo shows `HTTPRoute/pulse` OutOfSync while the live spec equals the rendered one and both routes carry the same field managers (cosmetic; the agent gateway's route is Synced); to be looked at with the argocd CLI. `canary-content` CI on `main`: gitleaks and schema validation pass, the publish job fails at the WIF exchange as expected until an earlier change is applied.

---

## Update 2026-09-21 (early): Phase 3 follow-ups closed (request application, tenant JWTs, budget webhook, idle gate, Playbooks, dev chart versioning)

### Live and verified

| Item | State |
|---|---|
| 1 Requests → application (PRD 12.3, 14.1) | `POST /api/requests/:id/approve` applies: `budget` / `module-optin` / `policy` open a PR on `request/<slug>/<id>` through the your-org-agent GitHub App (installation token minted in-process from `platform--control-api--GITHUB_APP_*`), PR body carries request id, requester, approval record; a 60 s poller flips `approved → applied` on merge. `persona` issues `apply-overlay-patch` to the sidecar. Delegated bounds from fleet `policies/delegation.yaml` (budget ≤ +25 % and ≤ 500 USD against the current fleet value, personas within the pack limit, modules planka/twenty; `policy` never delegated); outside them the request moves to `needs-human` and the call answers 409; `approver: {kind: human, identity, ticket}` bypasses and is recorded (`decidedBy: human:<email>`). Image `control-api@sha256:13311d4fedf0f1673daf138d295f370a0e54ccaa30d74dde82017789d087301d` (build abfed6ec) |
| 2 Tenant JWTs, dual-mode gateway auth | Dedicated Ed25519 key `platform--control-api--TENANT_JWT_SIGNING_KEY` (public half `…TENANT_JWT_PUBLIC_KEY`, ESO → `governed-gateway-tenant-jwt-public-key`). `POST /api/tenants/:slug/mcp-token` mints a 1 h EdDSA JWT (`iss axle-control-api`, `aud axle-governed-gateway`, `sub tenant:<slug>`, `slug`; `ttlSeconds` may shorten). Governed gateway `governed-gateway@sha256:eb33c3218dd36adbe101846df30cd85e1a05d752628d6c3cbb122d4003604e5c` (build 6332507d) accepts hash-map tokens or JWTs and audits `authMode: hash|jwt` (+`authReason` on 401). Sidecar mints for its own slug every 50 min into the pod's `tokens/mcp-token.jwt` (0600, gateway mounts it read-only) and runs a loopback proxy `127.0.0.1:8090/mcp/<server>` that injects the current JWT |
| 3 LiteLLM budget webhook → Control API → hub chat | `general_settings.alerting: [webhook]`, `alert_types: [budget_alerts]`, env `WEBHOOK_URL` from Secret `llm-proxy-webhook` (ESO template `…/api/hooks/litellm?secret={{ .WEBHOOK_SECRET }}` from `platform--llm-proxy--WEBHOOK_SECRET`; LiteLLM sends no auth header, so the secret rides in the URL and is compared in constant time). Control API records `budget.exceeded` / `budget.alert` on the tenant resolved from `key_alias tenant-<slug>`; bot `axle-control` (created as a user and converted with `mmctl --local user convert --bot`; token in `platform--control-api--MATTERMOST_BOT_TOKEN`) posts to `brightwire/town-square`. Ingress allow llm-proxy → control-api rendered by axle-hub |
| 4 Session-aware idle gate | Sidecar connects to the OpenClaw WebSocket RPC on loopback (protocol 4, `client.id gateway-client`/`mode backend`, pod `GATEWAY_AUTH_TOKEN`, scope `operator.read`), polls `sessions.list` (`hasActiveRun`, `activeRunIds`, `status`) and `status.tasks.byStatus` every 5 s; restarts when both are zero or on `params.idleWaitSeconds` (default 600). Sidecar `sidecar@sha256:f8ad666f0b2f57e67dec53b938dc81fbd8311f0a641a4cbeeb824f3341336d4c` (build 4aad3870) |
| 5 Playbooks | Root cause: the 10.11 image had auto-installed Playbooks **1.41.1** into the file store; on 11.11.0 with `AUTOMATICPREPACKAGEDPLUGINS=false` the server kept syncing that copy and never upgraded (prepackaged processing installs only plugins whose `PluginStates` entry is enabled and newer). Fix: `AUTOMATICPREPACKAGEDPLUGINS=true` + explicit `PLUGINSTATES` (Playbooks on, calls/nps/ai/boards off) + one-time `mmctl --local plugin delete playbooks`. Live: Playbooks **2.11.1** enabled, `/api/v4/plugins/webapp` lists it, bundle `/static/plugins/playbooks/playbooks_28e4e2c2bac3bfd5_bundle.js` → **200** (5.5 MB) through the edge. The advertised `bundle_path` is the server's legacy `/static/<id>/…` form (404 as published); the v11 web client rewrites it to `/static/plugins/…` (webapp `plugins/index.ts`) |
| 6 Dev chart versioning | `make push-dev` (`ci/push-dev.sh`, `docs/runbooks/chart-publishing.md`): every chart published once as `0.0.0-dev.<UTC ts>` and the fleet pinned by PR (`versions.yaml`, bootstrap values/Applications). Used live: `axle-spoke:0.0.0-dev.20260921013907` (`sha256:db6f4da5…`) → (plus the canary `chartVersion` pin). No repo-server restart needed. Existing `0.0.0-dev` pins were not migrated here (the modules agent moved the canary and bootstrap pins to timestamped versions in parallel) |

### Acceptance

| Test | Result |
|---|---|
| Budget request (tenant token, 150 → 180) → hub approve | 200 `approved`, `decidedBy hub-agent:hub`, delegation `increase 20.0% within 25%`; fleet PR by `app/your-org-agent` on `request/canary/488b1510…` editing only `monthlyUsd: 150 → 180`, body with request id / requester / approval; merged 01:43:15Z → request `applied` at 01:44:09Z (`mergeCommit 4aba9d6f`); audit `request.created → approved → pr.opened → applied` |
| Budget request 150 → 300 (+100 %) → hub approve | **409** `delegation.budget.maxIncreasePercent`, request `needs-human`, no PR |
| Persona request (`ops`) → hub approve | directive `apply-overlay-patch` done in 11 s: overlay `agents.local.json5` written (2 entries, limit 5), OpenClaw `[reload] config hot reload applied (agents.entries.ops)` < 1 s, `agents.list` → `main, ops`; `openclaw agents list` shows `- ops (Ops Desk)`; request `applied` 12 s later |
| JWT: tool call | `planka_status` with the sidecar's JWT → **200**, audit `authMode: jwt`; via the loopback proxy with no caller token → **200** |
| JWT: expired | 60 s JWT valid at t+0 (200), **401** `jwt-expired` at t+62 s |
| JWT: other slug | JWT for tenant `drill` from the canary pod → **403** `policy_denied` for tenant `drill` (never `canary`); tampered signature → **401** `jwt-signature` |
| Budget-stop drill | `max_budget 1e-05` → chat **429** `budget_exceeded`; webhook → audit `budget.exceeded` (`gs://example-project-b-canary-audit/audit/2026/09/21/…30482630…jsonl`, `keyAlias tenant-canary`, spend 0.0135294) → town-square post `:rotating_light: budget.exceeded for tenant canary …`; `max_budget` restored to 1.0 |
| Restart with an active run | two chained 1200-word turns (16.7 s + 11.7 s); directive `restart` `idleWaitSeconds 240` → idle gate waited **30.2 s, 7 polls**, `source sessions.list`, then SIGUSR1 in-process restart, `healthyAfter true`, container restarts 0 |

### Live findings folded into code

28. GitHub App JWTs and installation tokens need no SDK: RS256 with `node:crypto`, token cached until `expires_at`. Cloud Build from a service directory needs `--service-account cloud-build@…` (default compute SA has no source-bucket access); `governed-gateway/cloudbuild.yaml` is submitted from the repo root.
29. LiteLLM 1.102 webhook alerting posts only `Content-type`; the shared secret must ride in the URL (from Secret Manager through the ESO template). `alert_types: [budget_alerts]` keeps LLM-failure noise out.
30. `mmctl --local bot create` is refused in local mode; `user create` + `user convert --bot` + `token generate` works. The first `token generate --json` output is an array.
31. OpenClaw 2026.9.5: a roster with more than one agent needs `agents.ownership="explicit"` (base, now set by the spoke chart) or one `default: true` entry; the running gateway skips an invalid hot reload but the next restart refuses to boot on it. `agents.list` reflects hot reloads within seconds; `health.agents` keeps the boot roster. Heartbeats stay disabled in a multi-agent config until `agents.defaults.heartbeat.agentId` is set.
32. The gateway's WebSocket RPC accepts loopback backend clients (`client.id gateway-client`, `mode backend`) with the shared token and no device identity; `sessions.list` carries `hasActiveRun`.
33. The Control API's YAML subset must read block scalars: `spokes/<slug>/values.yaml` carries the pack public key as `publicKey: |`.

### Incidents

- The first approved persona request (`af55aaea`) wrote a second agent while the base lacked `agents.ownership`; the hot reload was skipped as invalid and the restart drill that followed boot-looped the gateway (restart-loop breaker, CrashLoopBackOff, 6 container restarts) until the overlay was restored by hand from the sidecar's `.prev` copy. Fixes: base `agents.ownership=explicit`, roster rule checked before writing, and a transactional apply that rolls back and fails when the running roster does not show the change. The request row stays `applied` (audit is append-only); the persona was re-applied as `4315a077`.
- One uncaptured Mattermost bot token was revoked immediately; only the second one exists (`token list` shows 1).

### Deferred / next

- Retire the hash-map MCP token per tenant once every spoke runs the JWT sidecar; filter `tools/list` per tenant; approvals consulted by the gateway.
- Artifact Registry cleanup policy for `0.0.0-dev.*` tags older than 14 days (Terraform, needs-apply). Migrate the remaining `0.0.0-dev` pins to `make push-dev`.
- Control API: `DELETE /api/tenants/:slug` (the JWT drill left a `drill` tenant row); request re-apply / un-apply transitions; webhook `spend_tracked` is recorded as `budget.spend` only when LiteLLM sends it (customers).
- OpenClaw multi-agent heartbeat owner (`agents.defaults.heartbeat.agentId`) in the base once personas are routine.
- Mattermost: GCS file store, SMTP; Playbooks bundle path finding is upstream behaviour, no action.

---

## Update 2026-09-21 (morning): Pulse tenant identity live, content publishing via WIF, declared tenant client

Closes the two follow-ups of finding 25 after was applied (WI binding `spoke-canary/pulse` -> `tenant-canary@`, GSA `content-publisher@` with the GitHub WIF binding and `objectAdmin` on the canary dashboards/docs buckets).

| Item | State |
|---|---|
| Pulse identity mode | **GKE Workload Identity through the metadata server**, not the projected-token STS chain. `pulse.identity.mode: metadata` (default when `enabled`) sets `PULSE_IDENTITY_MODE=metadata` and `METADATA_SERVER_DETECTION=assume-present`, mounts no Kubernetes ServiceAccount token, and adds one egress rule to `169.254.169.254:80` in the pulse NetworkPolicy (pod selector `axle.dev/component=pulse`). `axle-no-sa-token-automount` is untouched and the gateway pod's policies still carry no metadata route. `mode: projected-token` keeps the sidecar chain for clusters without the GKE metadata server (still denied by the policy; proposal in finding 25 stands, no longer needed for GKE). Service `lib/gcs.ts` `identityMode`; `/api/readyz` reports `identity: <mode>`, never a principal. Image `pulse-spoke@sha256:d8fbb5adb2a2f35a0ad865d90a9f7ec4866833bed961d7fabc785b1ba1a0ff24` (Cloud Build `c60c6fd7`, cosign), chart `axle-spoke:0.0.0-dev.20260921022045` (`make push-dev`) (`chartVersion`, `pulse.identity.enabled: true`) |
| Content publishing | `canary-content` publish job succeeds through GitHub OIDC -> WIF (`github-actions/providers/github-oidc`, attribute condition `repository_owner == brightwire-ai`, SA binding on `attribute.repository == your-org/content-repo`) -> `content-publisher@`. Re-run of the failed run `35550725583` published brand and `overview.json` at 02:12Z; a follow-up `canary-content` change (budget KPI 150 -> 180) merged and published at 02:23Z |
| Tenant Keycloak client | declares `tenantRealms[canary].clients[pulse]` (redirect `https://canary-pulse.axle.example.com/*`) next to `planka` and `twenty`; the realm-bootstrap Job re-applies settings on the existing client and reads, never rotates, its secret (GET `client-secret`), writing `platform/tenant--canary--keycloak-client-pulse` |
| Needs apply | : Artifact Registry under Terraform (`modules/registry`, imports of `axle-images` and `axle-charts`, cleanup policies: untagged and `0.0.0-dev.*` / `drill-*` older than 14 days deleted, `v*` / `main-*` / cosign `sha256-*` and the 5 newest versions kept, dry-run first). `dev-<sha>` image tags are what the fleet pins by digest today and are left alone. No residual identity work: the applied binding suffices for the metadata mode |

Verification 2026-09-21 02:45-02:55Z (`https://canary-pulse.axle.example.com`, chart `axle-spoke:0.0.0-dev.20260921022045`, image `pulse-spoke@sha256:d8fbb5ad…`): pod `pulse-cfd54f9f7-vjc99` Running 1/1 as `ServiceAccount/pulse`, `automountServiceAccountToken: false`, volumes `tmp` + `next-cache` only, env `PULSE_IDENTITY_MODE=metadata`, `METADATA_SERVER_DETECTION=assume-present`; NetworkPolicy `pulse` egress `199.36.153.4/30`, `169.254.169.254/32`, `8.232.200.228/32`. In the pod, `GET http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/email` -> `tenant-canary@example-project-b.iam.gserviceaccount.com`; the same request from the gateway container times out (policy unchanged). `/api/readyz` 200 `{"ready":true,"identity":"metadata","warnings":[]}`; `/api/dashboards/list` without a session 401; the sign-in page carries the bucket brand kit (all six `brand.json` colours and both SVG logos inline, from `gs://example-project-b-canary-dashboards/brand/`), so the dashboards bucket is read with the tenant identity; `/kiosk/<id>/index.html` 404 (no bundle) instead of the former 502 identity error. `gs://example-project-b-canary-dashboards/dashboards/shared/general/overview.json` is the CI-published sample (budget KPI 180). A signed-in `/api/dashboards/list` needs `canary-admin`'s first login (finding 36), left for Casey. Realm bootstrap Job `keycloak-realm-bootstrap` (hub PostSync after): `client client-canary/pulse converged; secret written`, `planka`, `twenty` likewise; `platform/tenant--canary--keycloak-client-pulse` `clientSecret` hashes equal to `tenant--canary--PULSE_OIDC_CLIENT_SECRET` (compared as SHA-256, never displayed): no rotation. Argo `spoke-canary` Healthy with the known cosmetic `HTTPRoute/pulse` OutOfSync only.

Findings:

34. GKE Workload Identity needs no Kubernetes ServiceAccount token: the pod's KSA is identified by the metadata server from the pod IP, so a pod with `automountServiceAccountToken: false` and no projected volume still gets the bound GSA. The admission policy that keeps API tokens out of tenant pods and the identity of the Pulse pod are therefore independent; the only control needed is the per-pod NetworkPolicy route to `169.254.169.254:80`, which the tenant baseline denies for every other pod (the gateway pod included).
35. `METADATA_SERVER_DETECTION=none` in the image (finding 26) also disables the metadata path when it is wanted; the chart overrides it to `assume-present` in metadata mode so the auth library neither probes nor waits.
36. The Keycloak `UPDATE_PASSWORD` required action makes a fully headless first login impossible by design: posting valid `canary-admin` credentials answers 302 to `login-actions/required-action` and the update-password form (`password-new`, `password-confirm`); the flow was verified up to that form without changing the password.
37. Argo sync race on a chart bump plus values change in one fleet commit: the `spokes` ApplicationSet updates the Application's chart `targetRevision` a reconcile later than the auto-sync that fires on the fleet commit, so the first operation pinned the old chart (`0.0.0-dev.20260921013907`) against values that already carried `pulse.identity.mode` and failed schema validation (`Additional property mode is not allowed`), then retried five times with the stale revision (`retry.limit: 5`, up to 10 min backoff) while the spec already pointed at the new chart. Terminating the operation (`kubectl -n argocd patch application spoke-canary --type json -p '[{"op":"remove","path":"/operation"}]'`, the `argocd app terminate-op` equivalent) let auto-sync start cleanly. The rollout also produced ~2 min of edge 503 `unconditional drop overload` while the new pod's NEG endpoint was attached. Both are worth a runbook note; a chart bump that adds schema keys should ideally land one commit before the values that use them.
38. Artifact Registry inventory: 19 of 21 image tags are `dev-<sha>` and those are the manifests the fleet pins by digest, so a "delete dev tags after 14 days" policy must not match `dev-`; only `0.0.0-dev.*` (packs, charts) and `drill-*` are swept, and cosign signature tags must be kept explicitly or verification of kept images breaks.

### Casey walkthrough (`canary-admin`)

1. Open `https://canary-pulse.axle.example.com/` -> 307 to `/auth/signin`; the SSO button posts to `/api/auth/signin/keycloak` -> Keycloak realm `client-canary` login form.
2. Username `canary-admin`, temporary password from Secret Manager `tenant--canary--ADMIN_TEMP_PASSWORD` (`gcloud secrets versions access latest --secret tenant--canary--ADMIN_TEMP_PASSWORD --project example-project-b`; never paste it anywhere else).
3. Keycloak forces a new password (`UPDATE_PASSWORD`), then redirects to `/api/auth/callback/keycloak` -> session cookie -> `/`. Group `pulse-admins` grants `pulse-admin`.
4. **Dashboards** lists `general / Canary overview` (published by `canary-content` CI; the budget KPI reads 180 USD); the brand kit (name, colours, logo) comes from `gs://example-project-b-canary-dashboards/brand/`.

---

## Update 2026-09-21 (early morning): Phase 5 modules — module package type, Planka and Twenty on the canary, module drills

### Live and verified

| Item | State |
|---|---|
| Module framework (PRD 14.2 M1-M8, plan 7.2) | (with follow-up fixes for backup hook wave, `/app/logs`, Cloud SQL TLS for the Planka process, and verify via `/api/bootstrap`): `schemas/module.schema.json`, `schemas/data-contract.schema.json`; `modules/<name>/{module.yaml,data-contract.yaml,chart/,migrations/,verify/}`; `services/module-tools` hook image (`module-tools@sha256:fd093958cd34e9332fc6d9d2f68117fa65fcad5677065acf8e2baa056f34f9a7`, Cloud Build fa0368dd, cosign-signed); runbook `docs/runbooks/module-authoring.md`; drills `tests/drills/module-upgrade-rollback.sh`, `module-disable-retain.sh` |
| Composition | `charts/axle-argocd-bootstrap` **`ApplicationSet/spoke-modules`**: matrix of the git files generator over `spokes/*/modules.yaml` and a list generator with `elementsYaml: {{ dig "modules" (list) . | toJson }}`, so each entry of the file's `modules:` list becomes `Application/spoke-<slug>-<name>` (project `spoke-<slug>`, destination `spoke-<slug>`, chart `module-<name>` from the chart registry at `moduleApplicationSet.versions.<name>` unless the entry pins `version`, values = the spoke's `values.yaml` + the entry's `values`, parameters `tenant.slug`, `module.enabled`, `module.state`, `module.retainDataUntil`). Verified live: `spoke-canary-planka` and `spoke-canary-twenty` generated within a minute of |
| `spoke-canary-twenty` | chart `module-twenty 0.0.0-dev.20260921011216` (Twenty `twentycrm/twenty@sha256:3d798734...` v2.12.0, redis 7.4-alpine, oauth2-proxy v7.12.0), **Synced/Healthy**, hooks backup -> migrate (6m33s, `database:init:prod` + `upgrade` on the empty `twenty_canary`) -> rollout (server + oauth2-proxy sidecar, worker, redis) -> verify **Complete**: `/healthz` 200, `GET /` 302 to `https://auth.axle.example.com/realms/client-canary/protocol/openid-connect/auth`. Public: `https://canary-crm.axle.example.com/` -> 302 to the realm `client-canary` (client `twenty`, PKCE S256). Tool surface: pending the `mcp-crm` port (`twenty-api:3000` exposed, verify skips the check) |
| `spoke-canary-planka` | chart `module-planka 0.0.0-dev.20260921022151` (Planka `ghcr.io/plankanban/planka@sha256:19b507ae...` 2.1.1, read-only root), **Synced/Healthy**; hooks backup -> migrate (`node db/init.js`, 5-7 s) -> rollout -> verify **Complete**: `GET /` 200, `GET /api/bootstrap` 200 (planka 2.1.1) with `oidc.authorizationUrl` on `https://auth.axle.example.com/realms/client-canary` (client `planka`, not enforced so the local admin can mint API keys), governed gateway `tools/list` returns the 10 planka tools for the tenant token. Public: `https://canary-boards.axle.example.com/` 200. **Agent tool surface end to end (M8)**: a Planka user API key for the local admin stored as `int--planka--canary--API_KEY` v3, `mcp-planka` restarted, `planka_list_projects` through `governed-gateway:8080/mcp/planka` with the canary MCP token -> HTTP 200 with the tenant's projects (platform -> tenant path via `toTenantNamespaces` + the module ingress policy) |
| SSO wiring | `axle-hub` realm bootstrap (hub Application `0.0.0-dev.20260921004850`) converged realm `client-canary` clients `planka` and `twenty` and wrote `platform/tenant--canary--keycloak-client-{planka,twenty}`; `Role/tenant-client-secrets-canary` grants `spoke-canary/external-secrets` `get` on exactly those; the module charts' kubernetes-provider `SecretStore/module-<name>-hub` synced them into the tenant namespace (`ExternalSecret/module-<name>-oidc` SecretSynced). No Keycloak credential and no secret-writing Role in the tenant namespace |
| Data | `planka_canary`, `twenty_canary` on `axle-pg` (role = owner, `REVOKE CONNECT FROM PUBLIC`, no `cloudsqlsuperuser`, `NOCREATEROLE NOCREATEDB`; Twenty extensions `uuid-ossp`, `pg_trgm`, `vector`, `postgres_fdw` pre-created as `postgres`); Secret Manager `tenant--canary--{PLANKA_DB_PASSWORD,PLANKA_SECRET_KEY,PLANKA_ADMIN_PASSWORD,TWENTY_DB_PASSWORD,TWENTY_APP_SECRET,TWENTY_OAUTH2_COOKIE_SECRET}`; PVCs `planka-data` 2Gi, `twenty-local-storage` 10Gi (`Prune=false`); first backups `gs://example-project-b-canary-backups/canary/modules/{planka,twenty}/pre-upgrade-20260921T0116*.sql.gz` written by the hook Jobs as KSA `module-<name>` through Workload Identity (metadata server), no credential in the image or the chart |
| Chart publishing | moved to the timestamped dev flow (runbook update): `axle-argocd-bootstrap`, `axle-spoke`, `axle-hub`, `module-planka`, `module-twenty` = `0.0.0-dev.20260921004850`, `module-planka`/`module-twenty` `0.0.0-dev.20260921011216`, `module-planka` `0.0.0-dev.20260921012951`, `0.0.0-dev.20260921014520`, `0.0.0-dev.20260921020051`, `0.0.0-dev.20260921022151` (live). Each fix was one axle PR, one publish, one fleet pin PR, all CI-gated. `ci/push-dev.sh` now publishes module charts from `modules/<name>/chart` and pins `versions.yaml modules.<name>` + `moduleApplicationSet.versions.<name>` |

### Drills (plan 7.3)

| Drill | Method | Observed |
|---|---|---|
| Module upgrade and rollback (Planka) | Baseline `spoke-canary-planka` at N = `0.0.0-dev.20260921022151`, Synced/Healthy. Data through the Planka API with the tenant API key: project `drill-upgrade-20260921T023011Z`, board `upgrade-drill-board` (`9000000000000001006`), list, card `card before upgrade` (`9000000000000001007`). Fleet upgrade PR (merged 02:36:56Z): entry `version: 0.0.0-dev.20260921022157` (N+1, identical chart content published as a second build) plus `values.verify.forceFail: true`. Rollback: fleet rollback PR (merged 02:49:31Z) reverting `modules.yaml` | Argo picked the pin up at 02:37:37Z. Sync at N+1: backup hook **Complete** (`pre-upgrade-20260921T024549Z.sql.gz`, 34 tables; the dump contains the drill project/board/card names, 4 matches), migration hook **Complete** (`db/init.js` with the N+1 chart), rollout to the N+1 ReplicaSet, PostSync verify **Failed** on the forced check after the three real checks passed. Argo retried twice (`retry.limit: 2`; each retry re-ran backup + migrate: `pre-upgrade-20260921T023756Z`, `...024059Z`, `...024549Z`) and left the Application `phase=Failed`, `Sync=Synced`, `Health=Healthy` **at N+1** (Argo does not revert git; the failed verify is the signal). Rollback by fleet revert: Argo synced N at 02:50:40Z (73 s after merge), verify green (`commissioned: all checks green`), `GET /api/cards/9000000000000001007` -> 200 `card before upgrade`, board still has its list and card. No restore needed (migration was idempotent); the pre-upgrade dump proved restorable content. Recorded as audit `drill.module-upgrade-rollback.completed` (`8285f47c`). **Pass** |
| Module disable and retain (Planka; the plan names Twenty, Planka was used because its API lets the data check be exact) | Baseline at N (Synced/Healthy, 1 pod, PVC, 3 ExternalSecrets, 3 Secrets, HTTPRoute). Fleet disable PR (merged 02:52:34Z): `enabled: false`. Fleet re-enable PR (merged 02:56:34Z): `enabled: true`. Data check = the upgrade drill's card through the Planka API | Disabled state reached 02:55:59Z: **pods 0, Deployment `replicas: 0`, HTTPRoute removed**, no hook Jobs re-run; **retained**: PVC `planka-data` Bound 2Gi, 3 ExternalSecrets + 3 Secrets, database `planka_canary` on `axle-pg`, Secret Manager entries; public hostname answered 503 (route gone, LB still draining). Application stayed `Synced/Healthy`. Re-enable: sync ran backup -> migrate -> rollout -> verify (`commissioned: all checks green`), `Synced/Healthy` at 03:00:04Z; the edge took ~2.5 min to re-program the host (404 until 03:02:54Z), then `GET /api/cards/9000000000000001007` -> 200 `card before upgrade`, board with 3 lists and 1 card. No deletion path was exercised: `state: uninstall` without `retainDataUntil` fails the render (chart test), the platform deletion Job is not implemented. Recorded as audit `drill.module-disable-retain.completed`. **Pass** (with the note that the plan names Twenty; its data check would need a workspace and login, so Planka carried the drill) |


### Live findings folded into code

28. A **PreSync** hook cannot be the module's first backup: on the first install the ServiceAccount, hook ConfigMap and database Secret are Sync-phase resources, so the Job never got a pod (`serviceaccount "module-planka" not found`) and the sync hung until the Job deadline. The backup is a **Sync hook in wave -3** (after identity/secrets in waves -10..-5, before restore -2, migration -1, rollout 0); Argo still stops before the rollout when it fails.
29. Planka 2.1.1 under `readOnlyRootFilesystem` needs a writable `/app/logs` (winston file transport `mkdir`) besides `/app/.tmp` and `/tmp`.
30. Planka's Sails datastore (`machinepack-postgresql`) parses only host/port/user/database out of `DATABASE_URL` and drops the query string, so `?sslmode=no-verify` never reached pg (was a no-op); `KNEX_REJECT_UNAUTHORIZED_SSL_CERTIFICATE=false` covers the knex migrations only (the migration hook succeeded while the app lifted with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` against Cloud SQL's Google-CA certificate). node-postgres reads `PGSSLMODE` when the client config has no `ssl`: `no-verify` keeps TLS on without verification (verified from the pod: `pg_stat_ssl.ssl=true`), `require` verifies and fails. The Planka and migration containers get `database.appSslMode=no-verify`; the libpq hook Jobs keep `require`.
31. The edge certificate covers `axle.example.com` and `*.axle.example.com` only; `boards.canary.axle.example.com` would fail TLS. Module hostnames are `canary-boards` / `canary-crm` until per-tenant wildcard SANs exist (needs-apply below).
32. Argo `ApplicationSet` list generator `elementsYaml` fed from a git files generator param works for fan-out per module; a hung sync operation can be ended with a merge patch `status.operationState.phase: Terminating` (what `argocd app terminate-op` does) so the next pin is picked up without waiting for hook deadlines.
33. Twenty's `upgrade` command path takes ~6.5 min on an empty database on Autopilot (node scale-up included); `hooks.activeDeadlineSeconds` is 1500 for that module.

### Needs-apply proposals (Terraform, not applied)

- `terraform/gcp/modules/edge`: add per-tenant wildcard SANs `*.<slug>.axle.example.com` (one Certificate Manager DNS authorization per tenant, `_acme-challenge.<slug>` CNAME, certificate map entries) so module hostnames can be `boards.<tenant hostname>` / `crm.<tenant hostname>` as the PRD reads. Until then modules use `<slug>-<prefix>.axle.example.com`.
- Artifact Registry cleanup policy for `0.0.0-dev.*` chart tags, now that module charts are published on the same flow.
- Backup bucket lifecycle rule for `<slug>/modules/*/pre-upgrade-*.sql.gz` (90 days) per the module data contracts.

### Deferred / next

- Twenty agent tool surface: port the legacy `mcp-crm` to `services/mcp/crm` (tools.yaml with tiers), register for the canary, set `verify.checkToolSurface: true`.
- Platform deletion Job for `state: uninstall` after `retainDataUntil` (final backup, DROP DATABASE, PVC, integration secret).
- Control API: own database/role provisioning and Keycloak module clients (`tenant--<slug>--*` in Secret Manager) so the hand-off Role in `platform` can go; record module commissioning (M10) as an audit event automatically (the verify Job has no Control API token; today the operator records `module.*` events).
- Sidecar backup `backupInclude` to cover module PVCs (`planka-data`, `twenty-local-storage`).
- Fleet CI: check `spokes/*/modules.yaml` against the spoke schema `$defs.moduleEntry` and that entry versions exist in the registry.

---

## Update 2026-09-21: Phase 5 complete; Casey's first logins

- **All eight Phase 5 drills passed** (plan 7.3): drift revert, admission rejections, cross-tenant secret denial, pack tamper (both variants), budget stop (429 + hub Mattermost alert), break-glass audit (Argo revert of a managed field in 27 s), module upgrade with forced verify failure and git revert (data intact; Argo does not self-revert git, the fleet revert PR is the rollback), module disable/retain (Planka data intact after re-enable).
- **Modules live on the canary:** Planka (`canary-boards.axle.example.com`) and Twenty CRM (`canary-crm.axle.example.com`), composed by `ApplicationSet/spoke-modules` from `spokes/<slug>/modules.yaml`, with Sync-wave backup/migrate/verify hooks and per-tenant Keycloak clients declared in `hub/values.yaml tenantRealms`.
- **Pulse live and used by Casey** at `canary-pulse.axle.example.com` (metadata-server Workload Identity, brand and dashboards from the tenant bucket, content published from `your-org/content-repo` via GitHub OIDC).
- **Casey signed in** to hub Mattermost (team `brightwire`) and Argo CD via Keycloak SSO; Mattermost user creation closed; Argo local admin disabled and its bootstrap secret deleted.
- **Terraform applied:** Pulse WI binding, `content-publisher@` GSA with per-repo WIF and bucket grants, `registry` module owning `axle-images`/`axle-charts` (imported) with cleanup policies in dry-run.
- **Single pin rule:** the canary no longer overrides `chartVersion`; `versions.yaml` is the only chart pin (timestamped dev versions via `make push-dev`).
- **Skill triage** merged: `docs/plan/skill-triage-2026-09-20.md` (37 keep / 65 rewrite / 63 drop; 8 decisions for Casey).

### Open needs-apply
- Edge certificate: per-tenant wildcard SANs (`*.<slug>.axle.example.com`) so module hosts can be `boards.<tenant>`; today hosts are `<slug>-boards`. **Authored in (see "Terraform proposals" below); needs apply.**
- Backup bucket lifecycle for `modules/*/pre-upgrade-*` dumps. **Authored in an earlier change; needs apply.**
- Registry cleanup: flip `registry_cleanup_dry_run=false` after reviewing the dry-run report. **Reviewed below; recommendation: flip (tfvars line only, no code change).**

### Next
- Phase 4 full packs (`spoke-base`, `hub`, department template) once Casey answers the 8 triage decisions.
- Phase 6: hub pack with Carlos and specialists as PR authors; reviewer agent; runners.
- Migration plan (separate, private) and the first tenant move (Brightwire).
- Control API: DB/role/Keycloak-client provisioning ownership; uninstall deletion Job; mcp-crm port; retire hash-map MCP tokens.

---

## Update 2026-09-21: Terraform proposals (edge tenant certificates, backup lifecycle, registry dry-run review)

Authored and planned only; nothing applied. Plans were run from the workstation against the live state with `-target`.

### 1. Per-tenant wildcard certificates (`modules/edge/tenants.tf`)

For each slug in `tenant_slugs`, without touching the live `axle-edge-cert` (apex + `*.axle.example.com`, ACTIVE, expires 2026-12-19): a DNS authorization for `<slug>.axle.example.com`, certificate `axle-edge-tenant-<slug>` for `<slug>.axle.example.com` + `*.<slug>.axle.example.com`, two entries in the existing `axle-edge-certmap` (the Gateway annotation is unchanged), the `_acme-challenge.<slug>` CNAME, and A records `<slug>` and `*.<slug>` to `8.232.200.228`. Root wires `tenant_slugs` into `module.edge`; new output `edge_tenant_certificates` (name, id, domains, state).

`terraform plan -target=module.edge`: **7 to add, 0 to change, 0 to destroy** (canary: certificate, dns_authorization, map_entry x2, record_set x3). The shared certificate and its entries are not in the plan.

Two findings while verifying "the `*` record already covers `<slug>`":

- It does today, but not after this change: the `_acme-challenge.<slug>.axle.example.com` CNAME makes `<slug>.axle.example.com` an empty non-terminal, and RFC 4592 wildcards do not match existing names (the answer would be NODATA). Hence an explicit `<slug>` A record.
- The exact-host map entry `canary.axle.example.com` lists the shared certificate as a fallback behind the tenant certificate, so the host (served today through the `*.axle.example.com` entry) keeps a valid certificate while `axle-edge-tenant-canary` is PROVISIONING.

After apply: poll `terraform output edge_tenant_certificates` until `state = ACTIVE`; then module hostnames may move to `boards.<slug>.axle.example.com` (fleet values + Keycloak redirect URI), the `<slug>-boards` convention keeps working.

### 2. Backups lifecycle (`modules/storage`)

New variable `backup_retention_days` (default 30; root passes it through). On every tenant `backups` bucket a Delete rule for LIVE objects with prefix `<slug>/modules/` or `<slug>/state-` older than the retention; on `hub-backups` the same with `hub/modules/`, `hub/state-`. `with_state = "LIVE"` means the rule only makes an object noncurrent; the existing versioning rules (10 newer versions / 90 days noncurrent on tenant buckets, 10 newer versions on hub) remain the only path to permanent deletion. Module data contracts say "prune older than 90 days": set `backup_retention_days = 90` in tfvars if that is the intended reading (the default follows the task, 30).

`terraform plan -target=module.storage`: **0 to add, 2 to change, 0 to destroy** (`google_storage_bucket.hub["backups"]` and `google_storage_bucket.tenant["canary/backups"]` updated in place, one `lifecycle_rule` each). The previously observed `google_kms_crypto_key_iam_member.gcs[*]` replacement did **not** appear; a baseline plan on `main` before the change was "No changes".

### 3. Registry cleanup dry-run review

Cloud Logging has no cleanup entries yet (`protoPayload.methodName:"Cleanup"` and `DeleteVersion` on `artifactregistry.googleapis.com`, 7 days, both empty): the policies were applied at 03:15Z today and every artifact in both repositories was pushed on 2026-09-20/21, so nothing is older than the 14-day retention. Evaluated by hand from `gcloud artifacts docker images list --include-tags` against the policies (keep `v*`/`main-*`/`sha256-*` tags, keep 5 most recent versions per package, delete `0.0.0-dev.*`/`drill-*` tags and untagged manifests older than 14 days; keep wins):

| Package | Versions | Would be deleted (once > 14 d, outside newest 5) | Kept |
|---|---|---|---|
| `axle-images/*` `dev-<sha>` tags (control-api, gateway, governed-gateway, mcp-*, module-tools, sidecar, pulse-spoke) | 20 | none (`dev-` is not a delete prefix) | all, incl. fleet pins `13311d4f`, `924f7e96`, `f8ad666f`, `eb33c321`, `d41c0d7c`, `05584802`, `fd093958` |
| `axle-images/pulse-spoke` `main-*` | 2 | none | `main-0a104cc` (`d8fbb5ad`, fleet pin), `main-f990680` |
| `axle-images/*` `sha256-*.sig` | 22 | none | all (keep rule) |
| `axle-images/packs/spoke-base` `0.0.0-dev` | 1 | none (`0.0.0-dev` has no trailing dot, not matched by `0.0.0-dev.`) | `df82ccee` (fleet pin) + its `.sig` |
| `axle-images/packs/spoke-base` `drill-pack-tamper-*` | 2 | both from 2026-10-04 (drill evidence tags; `drill-` is a delete prefix by design) | until then |
| `axle-images/packs/spoke-base` untagged | 6 | `4cdf8208`, `86466faf` (superseded `0.0.0-dev` pushes); the four pushed with the drill tags at 19:21Z fall with them | the newest 5 per package until superseded |
| `axle-charts/*` untagged (overwritten `0.0.0-dev` pushes) | 51 | all from 2026-10-04/05 except the newest 5 per package | none pinned; the fleet pins tags |
| `axle-charts/*` `0.0.0-dev` (no timestamp) | 4 | none | `axle-platform` pin `0.0.0-dev` |
| `axle-charts/*` `0.0.0-dev.<ts>` | 21 | from 2026-10-05 when outside the newest 5 of the package | today every fleet pin is within the newest 5: bootstrap/hub `…004850`, spoke `…032029`, planka `…022151`, twenty `…011216` |

No fleet-pinned image digest (`versions.yaml`, `hub/values.yaml`, `spokes/canary/*`, `bootstrap/values/*`) is removable: each carries a `dev-*`/`main-*`/`0.0.0-dev` tag that no delete rule matches. **Recommendation: flip dry-run.** tfvars line (git-ignored, not in any PR): `registry_cleanup_dry_run = false`, then `terraform plan -target=module.registry` (2 in-place updates expected). One structural caveat: chart pins are version tags, not digests, and `0.0.0-dev.<ts>` pins are protected only by the newest-5 rule; a pinned chart version older than 14 days that has been superseded five times would be deleted (Argo keeps serving from the repo-server cache until a restart). Before 2026-10-05 either move chart pins to a release channel (`v*`), add a fleet CI check that every pinned version exists, or raise `keep_recent_versions`.

---

## Update 2026-09-21: Pulse four-item menu; Chat (Open WebUI) and Threads (Mattermost) modules on the canary

### Live and verified

| Item | State |
|---|---|
| Pulse menu | (with a follow-up update): the primary navigation is exactly **Chat, Threads, Boards, CRM** in that order, driven by `pulse.config.serviceUrls` (`chat`, `threads`, `boards`, `crm`; module names `open-webui`, `mattermost`, `planka`, `twenty` accepted as aliases). An item without a URL renders **disabled with a "not enabled" hint** instead of disappearing; Dashboards (flag) and Admin follow after a divider; other ids stay under More. Landing page shows the same four cards first. Model in `services/pulse/lib/nav.ts` (pure, 7 unit tests); the layout passes the state to the Sidebar so the server HTML already carries `data-nav-state="enabled|disabled"` per item. `schemas/pulse-config.json` documents the four keys. Images `pulse-spoke@sha256:bdc5fd76…` (Cloud Build `b5d76197`) then `@sha256:49fe0cee…` (`a87318e6`), cosign-signed |
| `modules/open-webui` (Chat) | Open WebUI **v0.11.3** `ghcr.io/open-webui/open-webui@sha256:41daa0cf…` (latest stable; the legacy ran v0.9.6) as uid 1000 with a **read-only root** (verified in Docker before the chart: start-up logs caught EROFS lines while re-copying bundled favicons into `open_webui/static`, cosmetic; `/tmp` and the data PVC are the only writable paths). Postgres `openwebui_canary` over TLS, PVC `open-webui-data` 5Gi, native OIDC (client `open-webui`, callback `/oauth/oidc/callback`, signup and login form off, first SSO user is admin), **LiteLLM as the only backend with a dedicated tenant key** `tenant--canary--OPENWEBUI_LLM_KEY` (alias `tenant-canary-chat`, `metadata.tenant=canary`, models `[default]`, 50 USD / 30 d; LiteLLM `tags` are Enterprise-only and were dropped), offline mode, `ENABLE_PERSISTENT_CONFIG=false`, NetworkPolicies (edge in; `llm-proxy:4000`, Keycloak edge address, Cloud SQL out), HTTPRoute + `GCPBackendPolicy timeoutSec 3600` for streaming. No migrate hook (alembic in-process under `Recreate`, `lifecycle.upgrade.migration.kind: none`). Chart `module-open-webui 0.0.0-dev.20260921041528` (`sha256:79874665…`) |
| `modules/mattermost` (Threads) | Mattermost Enterprise Edition **11.11.0** by digest (the hub chat's digest, Entry tier: OpenID + MFA enforcement) as uid 2000 with a read-only root (config store in the database via `MM_CONFIG`; emptyDirs for config/logs/plugins/client plugins/tmp/var-tmp), Postgres `mattermost_canary`, PVC `mattermost-data` 10Gi, OpenID client `mattermost` in realm `client-canary` (callback `/signup/openid/complete`), e-mail/username sign-in and sign-up off, account creation only through SSO and only for `brightwire.ai`, open server off, **MFA enforced**, local mode for `mmctl`, prepackaged plugins only, ingress from the tenant gateway pods, HTTPRoute + `GCPBackendPolicy 3600` for WebSockets. Chart `module-mattermost 0.0.0-dev.20260921041528` (`sha256:4ef0ba97…`) |
| Composition | (realm clients `open-webui`, `mattermost` under `tenantRealms[canary]`, version placeholders, Pulse boards/crm URLs), followed by changes for `make push-dev` pin, `modules.yaml` opt-in, backup hooks off (see below), and chat/threads URLs, image, and `secrets.extra`. `spoke-canary-open-webui` and `spoke-canary-mattermost` **Synced/Healthy**, PostSync verify **green**: Open WebUI `/health` and `/health/db` 200, `/api/config` advertises the `oidc` provider only with signup/login form off, LiteLLM `/v1/models` -> 200 `["default"]` with the tenant chat key; Mattermost ping `{"status":"OK"}`, `EnableSignUpWithOpenId=true`, e-mail sign-in off, `EnforceMultifactorAuthentication=true` |
| Public | `https://canary-chat.axle.example.com/` 200, `/oauth/oidc/login` 302 -> `auth.axle.example.com/realms/client-canary/protocol/openid-connect/auth?client_id=open-webui&redirect_uri=…/oauth/oidc/callback`; `https://canary-threads.axle.example.com/api/v4/system/ping` 200, `/login` 200 with the OpenID button (`Sign in with SSO`), `/oauth/openid/login` 302 -> the same realm with `client_id=mattermost`. The edge needed ~3.5 min to program the two new hosts |
| Data and secrets | Cloud SQL users/databases `openwebui_canary`, `mattermost_canary` (hardening Job re-run: owner = module role, `REVOKE CONNECT FROM PUBLIC`, no `cloudsqlsuperuser`, `NOCREATEROLE NOCREATEDB`); Secret Manager `tenant--canary--{OPENWEBUI_DB_PASSWORD,OPENWEBUI_SECRET_KEY,OPENWEBUI_LLM_KEY,MATTERMOST_DB_PASSWORD,MATTERMOST_AT_REST_KEY,MATTERMOST_PUBLIC_LINK_SALT,MATTERMOST_BOT_TOKEN}`; hub Secrets `platform/tenant--canary--keycloak-client-{open-webui,mattermost}` written by the realm bootstrap Job after |
| Gateway ↔ Mattermost | Bot `axle-agent` created in the tenant Mattermost (`mmctl --local user create` + `user convert --bot` + `token generate`; the domain restriction applies to local-mode creation too, so the bot's address is under `brightwire.ai`); token in `tenant--canary--MATTERMOST_BOT_TOKEN`, synced into the gateway Secret by `secrets.extra`. `charts/axle-spoke` gained the gateway egress rule to the module pods behind `gateway.channels.mattermost.enabled` (not yet published). **The channel is not enabled**: the live `spoke-base` pack image ships only `litellm-end-user`, `outbound-identity-guard` and `deployment-profile` under `/axle/plugins`, no `@openclaw/mattermost`, so `channels.mattermost.enabled: true` would have nothing to load. Enabling it is: pack release with the plugin, `axle-spoke` publish, then fleet `values.yaml` (`enabled: true`, account with `baseUrl http://mattermost.spoke-canary.svc:8065` and `botToken ${MATTERMOST_BOT_TOKEN}`), and the bot added to a team |

Verification 2026-09-21 05:20Z after : `canary-pulse` `/api/readyz` 200 `{"ready":true,"identity":"metadata"}`; the sign-in HTML (server render, pod on `pulse-spoke@sha256:49fe0cee…`) carries, in order, `data-nav-item="chat|threads|boards|crm"` all `data-nav-state="enabled"` with hrefs `https://canary-chat|canary-threads|canary-boards|canary-crm.axle.example.com`, then `dashboards`, `admin`; `window.__PULSE.serviceUrls` has the four keys. `spoke-canary-open-webui` and `spoke-canary-mattermost` Synced/Healthy, verify hooks Complete; `canary-chat` `/health` 200 and `/oauth/oidc/login` 302 to realm `client-canary` (`client_id=open-webui`); `canary-threads` ping 200, client config `EnableSignUpWithOpenId=true`, `EnforceMultifactorAuthentication=true`, `/oauth/openid/login` 302 to the realm (`client_id=mattermost`); `canary-boards` 200; `canary-crm` 302 to the realm (`client_id=twenty`). Bot `axle-agent` present in the re-created Mattermost (database intact), one token; `gateway-tokens` now carries `MATTERMOST_BOT_TOKEN`; gateway logs mention Mattermost only through `outbound-identity-guard` (channel off).

### Live findings folded into code

39. Module KSAs need their Workload Identity binding **before** the first sync: `module-open-webui` / `module-mattermost` dumped their databases fine, then the metadata-server token request answered **403** and the backup hook failed the sync (twice, with Argo's sync-timeout retries). The binding is Terraform (`tenant_module_names`), so it is a needs-apply; the fleet carries `backup.enabled: false` for both entries until then. Adding a module now means: tfvars first, apply, then the opt-in.
40. Open WebUI v0.11 runs under a read-only root as a non-root user without patches; the image defaults to uid 0 only by build arg. Its start-up copies the bundled favicons into `open_webui/static` and logs (caught) EROFS errors; `static/` also holds `assets/`, `fonts/`, `swagger-ui/`, so it cannot be an emptyDir.
41. LiteLLM `key/generate` with `tags` answers 403 "Enterprise users only"; `metadata` and `key_alias` carry the attribution instead.
42. The spoke `modules.yaml` list is loaded into `axle-spoke` as values (`PULSE_MODULES` renders from the legacy map shape, so the list form yields no module ids; Pulse only uses `serviceUrls`, harmless).
43. **Removing a `modules.yaml` entry deletes the module's data.** Earlier fleet changes (rag-api/docs modules, new pack), branched from an older main, overwrote on merge: the `open-webui`/`mattermost` pins went back to `0.0.0-dev`, both `modules.yaml` entries vanished and the Pulse image reverted. The `spoke-modules` ApplicationSet then deleted `Application/spoke-canary-open-webui` and `-mattermost`, and because the Application template carries `resources-finalizer.argocd.argoproj.io`, the deletion cascaded to every object **including the `Prune=false` PVCs** (`preserveResourcesOnDeletion: true` on the ApplicationSet does not override an explicit finalizer). Cloud SQL databases and Secret Manager entries were untouched, the PVCs held only fresh data, and a follow-up change re-added the entries. Two follow-ups: drop the finalizer from the module Application template (or make `preserveResourcesOnDeletion` real) so an accidental entry removal is recoverable, and have fleet CI refuse a PR whose merge would remove a `modules.yaml` entry or move a pin backwards. Concurrent fleet authors must rebase on `main` before merging; `gh pr update-branch` only works when GitHub reports BEHIND, not when the branch was force-pushed over a stale base.

### Needs-apply proposals (Terraform, not applied)

- : `tenant_module_names = ["planka", "twenty", "open-webui", "mattermost"]` -> WI bindings `spoke-canary/module-open-webui`, `spoke-canary/module-mattermost` -> `tenant-canary@`. After the apply: fleet PR flipping `backup.enabled` back on for both entries (or deleting the override).

### Deferred / next

- ApplicationSet `spoke-modules`: remove the resources finalizer from the module Application template (finding 43); fleet CI guard against entry removal / pin regression.
- Pack: ship `@openclaw/mattermost` in `spoke-base`; publish `axle-spoke` with the gateway egress rule; then enable the channel on the canary and add `axle-agent` to the tenant team.
- Casey's first logins: Chat (first SSO user becomes the Open WebUI admin) and Threads (first OpenID login becomes system admin; creates the team). After that, decide whether Mattermost `userCreation` stays on (needed for every new SSO user) or moves to invite-only.
- Sidecar `backupInclude` for `open-webui-data` and `mattermost-data`; `mcp-crm` port; embeddings model on the tenant key if knowledge uploads are wanted (RAG embeddings go through LiteLLM).
