# Azure VNet-attached publish runner

On Azure installations, the storage account keeps `networkRuleSet.defaultAction: Deny`, `shared_access_key_enabled: false`, and container-scoped RBAC (`terraform/azure/modules/storage`). The GitHub Actions `content-publisher` identity is shared across tenant content repositories and federated with `include_claim_keys: ["repo"]`, so granting it `Microsoft.Storage/storageAccounts/write` to add ephemeral runner IPs would expose control-plane edits on the entire shared storage account and still fail on the `standard` profile where `public_network_access_enabled` is `false`.

Instead, Axle runs **only** the `publish` and `publish-preview` jobs on ephemeral, non-root Actions Runner Controller (ARC) pods inside the AKS VNet (`publish-runner`), while keeping `secrets` and `validate` (including all pull-request checks) on GitHub-hosted `ubuntu-latest`.

## Why this shape

- **Least privilege:** `content-publisher` stays data-plane only (`Storage Blob Data Contributor` on tenant `dashboards` and `docs` containers).
- **Works on `small` and `standard`:** Pods resolve `<account>.blob.core.windows.net` to the blob Private Endpoint (`privatelink.blob.core.windows.net`). No public storage firewall rules are mutated, so there is no propagation wait, concurrent PUT race, or Terraform drift.
- **No PR code in-cluster:** Only `push` / tag publish jobs target `${{ vars.AZURE_PUBLISH_RUNNER || 'ubuntu-latest' }}`. Pull-request jobs (`secrets`, `validate`) remain on `ubuntu-latest`.
- **Fail-closed pod isolation:** `arc-runners` enforces Pod Security `restricted` and default-deny egress allowing only DNS, the explicit blob Private Endpoint `/32` on TCP 443, and public internet TCP 443 excluding IMDS (`169.254.0.0/16`) and RFC1918 ranges.

## 1. Enable namespaces and NetworkPolicies (`axle-platform`)

In the fleet repository's `bootstrap/values/axle-platform.yaml`, enable `publishRunner` with the cluster API service CIDR and the blob Private Endpoint IP(s):

```yaml
publishRunner:
  enabled: true
  systemNamespace: arc-systems
  runnerNamespace: arc-runners
  network:
    apiServerCidrs:
      - 172.16.0.1/32
      # Include the live `kubernetes` Endpoints IP /32 too when it differs from ClusterIP.
    storagePrivateEndpointCidrs:
      - 10.0.18.7/32
```

Sync `axle-platform` before deploying ARC so the namespaces and default-deny policies exist first.

In `bootstrap/values/axle-argocd-bootstrap.yaml`, include `arc-systems` and `arc-runners` alongside the existing namespaces under `hubProject.destinations` so Argo CD `AppProject/axle-hub` permits syncing the `publish-runner-github-app` ExternalSecret into `arc-runners`:

```yaml
hubProject:
  destinations:
    - platform
    - hub
    - runners
    - render
    - external-secrets
    - argocd
    - arc-systems
    - arc-runners
```

## 2. Provision a dedicated runner GitHub App

### Option A: 1-click wizard in Hub Pulse (`/admin/github`)

Open Hub Pulse at `/admin/github` as a `hub-admin` and use the **Azure publish runner GitHub App** wizard:

1. **Create private GitHub App:** Enter your GitHub organization and pick either repo-scoped (`administration: write`, `metadata: read`) or org-scoped (`organization_self_hosted_runners: write`, `metadata: read`). Use **repo-scoped** when `githubConfigUrl` is a repository URL — especially on GitHub Free organizations, where custom org runner groups cannot restrict an org-level runner to a single repository. Hub Pulse posts a private App manifest to GitHub using a signed, single-use CSRF `state` and a `redirect_url` derived strictly from `PULSE_PUBLIC_URL`.
2. **Server-side credential storage:** On callback, Control API converts the manifest code directly with GitHub and writes `platform--publish-runner--GITHUB-APP-ID` and `platform--publish-runner--GITHUB-APP-PRIVATE-KEY` to the platform Key Vault. The private key PEM never enters the browser, Hub Pulse response bodies, logs, or audit events.
3. **Install & discover:** Click **Install GitHub App** to install it only on the content repositories that publish to Azure Blob (for example `example-org/example-tenant-content`). On return (or via **Discover & save Installation ID**), Control API queries `GET /app/installations` with an App JWT and stores `platform--publish-runner--GITHUB-APP-INSTALL-ID`.
4. **Fleet opt-in PR:** Use the **Platform capabilities & opt-ins** card on the same page to propose the `hub/values.yaml` PR setting `cloud.azure.publishRunner` and adding `arc-systems` and `arc-runners` to `platformSecrets.extraNamespaces`.

### Option B: Manual setup (fallback)

Create a dedicated least-privilege GitHub App in your GitHub organization (separate from the Control API and Argo CD Apps):

- **Repository permissions:** `Administration: Read & write` (for repository-scoped runners) and `Metadata: Read`.
  - If installing at organization scope instead, grant organization permission `Self-hosted runners: Read & write`.
- **Install scope:** Only the content repositories that publish to Azure Blob (for example `example-org/example-tenant-content`).

Store the credentials in the platform Key Vault:

- `platform--publish-runner--GITHUB-APP-ID`
- `platform--publish-runner--GITHUB-APP-INSTALL-ID`
- `platform--publish-runner--GITHUB-APP-PRIVATE-KEY`

In `hub/values.yaml`, add `arc-systems` and `arc-runners` to `platformSecrets.extraNamespaces` and map those three entries to a Kubernetes Secret (for example `publish-runner-github-app`) in namespace **`arc-runners`** (where `gha-runner-scale-set` `0.15.1` reads `githubConfigSecret`) with keys `github_app_id`, `github_app_installation_id`, and `github_app_private_key`.

## 3. Deploy ARC controller and runner scale set

Pin both upstream charts in `versions.yaml`:

```yaml
upstream:
  gha-runner-scale-set: 0.15.1
  gha-runner-scale-set-controller: 0.15.1
```

Register the anonymous Helm OCI repository Secret in `bootstrap/` (for example `repo-ghcr-actions.yaml`, matching other public OCI charts) with `type: helm`, `url: ghcr.io/actions/actions-runner-controller-charts`, and `enableOCI: "true"`.

Create two Argo CD Applications in the fleet repository pinned to `0.15.1`:

1. Controller chart: `oci://ghcr.io/actions/actions-runner-controller-charts/gha-runner-scale-set-controller` (`0.15.1`) into namespace `arc-systems`.
2. Scale set chart: `oci://ghcr.io/actions/actions-runner-controller-charts/gha-runner-scale-set` (`0.15.1`) into namespace `arc-runners` (controller namespace `arc-systems`), pinning the `publish-runner` image digest copied into your ACR (`services/publish-runner`).

Because `actions/runner` writes `run-helper.sh` and `.runner` into `/home/runner` under `ACTIONS_RUNNER_INPUT_JITCONFIG`, copy `/home/runner` into a writable `emptyDir` via an `initContainer` so `readOnlyRootFilesystem: true` stays enforced on both containers. Use `--preserve=mode` (without timestamps) to avoid `utimensat` permission errors on the root-owned `emptyDir` mountpoint:

```yaml
githubConfigUrl: https://github.com/example-org/example-tenant-content
githubConfigSecret: publish-runner-github-app
runnerScaleSetName: axle-publish-runner
minRunners: 0
maxRunners: 3
controllerServiceAccount:
  namespace: arc-systems
  name: arc-gha-rs-controller
template:
  spec:
    automountServiceAccountToken: false
    securityContext:
      runAsNonRoot: true
      runAsUser: 1001
      runAsGroup: 1001
      fsGroup: 1001
      seccompProfile:
        type: RuntimeDefault
    initContainers:
      - name: copy-runner
        image: acrexample00000000.azurecr.io/axle/publish-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000
        command:
          - sh
          - -c
          - cp -R --no-dereference --preserve=mode /home/runner/* /home/runner/.[!.]* /runner-home/
        securityContext:
          allowPrivilegeEscalation: false
          readOnlyRootFilesystem: true
          capabilities:
            drop: ["ALL"]
        resources:
          requests:
            cpu: 100m
            memory: 128Mi
          limits:
            cpu: 500m
            memory: 512Mi
        volumeMounts:
          - name: runner-home
            mountPath: /runner-home
    containers:
      - name: runner
        image: acrexample00000000.azurecr.io/axle/publish-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000
        command: ["/home/runner/run.sh"]
        env:
          - name: HOME
            value: /tmp
          - name: AZURE_CONFIG_DIR
            value: /tmp/.azure
        securityContext:
          allowPrivilegeEscalation: false
          readOnlyRootFilesystem: true
          capabilities:
            drop: ["ALL"]
        resources:
          requests:
            cpu: 250m
            memory: 512Mi
          limits:
            cpu: "1"
            memory: 1Gi
        volumeMounts:
          - name: runner-home
            mountPath: /home/runner
          - name: tmp
            mountPath: /tmp
    volumes:
      - name: runner-home
        emptyDir:
          sizeLimit: 2Gi
      - name: tmp
        emptyDir:
          sizeLimit: 1Gi
```

## 4. Wire `AZURE_PUBLISH_RUNNER`

In `hub/values.yaml`:

```yaml
cloud:
  azure:
    publishRunner: axle-publish-runner
```

New site opt-ins automatically write the `AZURE_PUBLISH_RUNNER` repository variable on the content repository (alongside `AZURE_CONTENT_PUBLISHER_CLIENT_ID`, `AZURE_TENANT_ID`, and `AZURE_SUBSCRIPTION_ID`). For existing content repositories, set the repository variable once:

```sh
gh variable set AZURE_PUBLISH_RUNNER --repo example-org/example-tenant-content --body axle-publish-runner
```

And ensure `publish` and `publish-preview` in `.github/workflows/publish.yml` use:

```yaml
runs-on: ${{ vars.AZURE_PUBLISH_RUNNER || 'ubuntu-latest' }}
```

## 5. Verification

- Confirm `stexample00000000` still reports `networkRuleSet.defaultAction: Deny`.
- Confirm pull-request checks (`secrets`, `validate`) execute on `ubuntu-latest`.
- Confirm `publish` (`main` / `site-v*`) and `publish-preview` (`site-preview/<slug>`) execute on `axle-publish-runner`, authenticate via `azure/login` OIDC as `content-publisher`, and complete `az storage blob sync` cleanly.
- Confirm a runner pod cannot reach IMDS (`169.254.169.254`), Key Vault private endpoints, or Postgres subnets.
