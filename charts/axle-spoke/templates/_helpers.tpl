{{/*
Common helpers for axle-spoke.
*/}}

{{- define "axle-spoke.slug" -}}
{{- required "tenant.slug is required (injected by the ApplicationSet)" .Values.tenant.slug -}}
{{- end -}}

{{/* Profile: tenant.profile wins; top-level profile is the fleet-file fallback. */}}
{{- define "axle-spoke.profile" -}}
{{- $p := .Values.tenant.profile | default .Values.profile | default "standard" -}}
{{- if not (hasKey .Values.profiles $p) -}}
{{- fail (printf "unknown profile %q; expected one of %s" $p (keys .Values.profiles | sortAlpha | join ", ")) -}}
{{- end -}}
{{- $p -}}
{{- end -}}

{{- define "axle-spoke.profileValues" -}}
{{- index .Values.profiles (include "axle-spoke.profile" .) | toYaml -}}
{{- end -}}

{{/*
Gateway memory limit as bytes. OpenClaw's session sqlite workers count toward this cgroup, and the
process RSS (not the V8 heap) is what the kubelet OOM-kills.
*/}}
{{- define "axle-spoke.gatewayMemoryLimitBytes" -}}
{{- $profile := include "axle-spoke.profileValues" . | fromYaml -}}
{{- $mem := $profile.resources.gateway.limits.memory | toString | lower -}}
{{- $num := regexReplaceAll "[^0-9.]" $mem "" -}}
{{- if not $num -}}
{{- fail (printf "gateway memory limit %q is not a quantity" $mem) -}}
{{- end -}}
{{- $unit := regexReplaceAll "[0-9.]" $mem "" -}}
{{- $mult := 1 -}}
{{- if eq $unit "ki" -}}{{- $mult = 1024 -}}
{{- else if eq $unit "mi" -}}{{- $mult = 1048576 -}}
{{- else if eq $unit "gi" -}}{{- $mult = 1073741824 -}}
{{- else if eq $unit "ti" -}}{{- $mult = 1099511627776 -}}
{{- else if or (eq $unit "") (eq $unit "b") -}}{{- $mult = 1 -}}
{{- else if eq $unit "k" -}}{{- $mult = 1000 -}}
{{- else if eq $unit "m" -}}{{- $mult = 1000000 -}}
{{- else if eq $unit "g" -}}{{- $mult = 1000000000 -}}
{{- else -}}{{- fail (printf "gateway memory limit %q has an unknown unit" $mem) -}}
{{- end -}}
{{- printf "%.0f" (mulf ($num | float64) (float64 $mult)) -}}
{{- end -}}

{{/*
session.maintenance.maxDiskBytes. OpenClaw's unset default is 10Gi. That store is loaded by
sqlite workers into process RSS, which sits outside the main-thread heap the diagnostics log.
Cap at one eighth of the gateway limit, and never outside 256Mi..2Gi, so a 16Gi hub cannot
grow a 10Gi session store under a 16Gi cgroup. runtime.sessionMaxDiskBytes overrides the formula.
The chart renders session.maintenance.mode warn: OpenClaw 2026.9.5 enforce deletes existing
transcript archives and historical sessions when usage is already over this cap. Warn logs the
overage and leaves files in place. Hub and spokes use the same maintenance block.
*/}}
{{- define "axle-spoke.sessionMaxDiskBytes" -}}
{{- $profile := include "axle-spoke.profileValues" . | fromYaml -}}
{{- $override := int ($profile.runtime.sessionMaxDiskBytes | default 0) -}}
{{- if gt $override 0 -}}
{{- $override -}}
{{- else -}}
{{- $limit := int (include "axle-spoke.gatewayMemoryLimitBytes" .) -}}
{{- $cap := div $limit 8 -}}
{{- if lt $cap 268435456 -}}{{- $cap = 268435456 -}}{{- end -}}
{{- if gt $cap 2147483648 -}}{{- $cap = 2147483648 -}}{{- end -}}
{{- $cap -}}
{{- end -}}
{{- end -}}

{{/* Namespace: spoke-<slug>; in hub mode the slug itself (the platform-owned `hub` namespace). */}}
{{- define "axle-spoke.namespace" -}}
{{- if .Values.hub.enabled -}}
{{- include "axle-spoke.slug" . -}}
{{- else -}}
{{- printf "%s%s" .Values.tenant.namespacePrefix (include "axle-spoke.slug" .) -}}
{{- end -}}
{{- end -}}

{{/* ServiceAccount the pod runs as. Spoke: `sidecar` when the sidecar is enabled (the only SA that may
     hold a projected API token), else `gateway`. Hub mode: always `gateway` (KSA hub/gateway is the
     identity Terraform binds to the hub gateway GSA); the token is still mounted only in the sidecar. */}}
{{- define "axle-spoke.podServiceAccount" -}}
{{- if .Values.hub.enabled -}}gateway{{- else if .Values.sidecar.enabled -}}sidecar{{- else -}}gateway{{- end -}}
{{- end -}}

{{/* ExternalSecret store reference: the per-namespace SecretStore this chart creates, or in hub mode the
     platform ClusterSecretStore (axle-hub platformSecrets.storeName) that admits the hub namespace. */}}
{{- define "axle-spoke.secretStoreRef" -}}
{{- if .Values.hub.enabled -}}
kind: ClusterSecretStore
name: {{ .Values.hub.clusterSecretStore }}
{{- else -}}
kind: SecretStore
name: {{ .Values.secrets.storeName }}
{{- end -}}
{{- end -}}

{{- define "axle-spoke.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.Version | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
axle.dev/layer: core
{{ .Values.tenant.labelKeys.tenant }}: {{ include "axle-spoke.slug" . | quote }}
{{ .Values.tenant.labelKeys.profile }}: {{ include "axle-spoke.profile" . | quote }}
{{- end -}}

{{/* Selector labels for a component. Usage: include "axle-spoke.selector" (dict "root" . "component" "gateway") */}}
{{- define "axle-spoke.selector" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
axle.dev/component: {{ .component }}
{{- end -}}

{{/* Logical secret name for a tenant-scoped secret (PRD T5): tenant--<slug>--<KEY>; hub mode uses the platform prefix. */}}
{{- define "axle-spoke.logicalSecretName" -}}
{{- if .root.Values.hub.enabled -}}
{{- printf "%s%s" .root.Values.hub.secretPrefix .name -}}
{{- else -}}
{{- printf "tenant--%s--%s" (include "axle-spoke.slug" .root) .name -}}
{{- end -}}
{{- end -}}

{{/* Key Vault secret name for a logical name (plan unit A1): the slug segment is dropped (tenancy is the vault)
     and the KEY is written with dashes; slugs, servers and groups never contain underscores, so the mapping is
     exact both ways (services/control-api/src/cloud/names.js is the reference implementation). */}}
{{- define "axle-spoke.kvName" -}}
{{- $n := . -}}
{{- $n = regexReplaceAll "^tenant--[a-z0-9-]+--" $n "tenant--" -}}
{{- $n = regexReplaceAll "^int--([a-z0-9-]+)--[a-z0-9-]+--" $n "int--${1}--" -}}
{{- $n | replace "_" "-" -}}
{{- end -}}

{{/* Cloud provider (plan units A1/A2): cloud.provider, else the older secrets.provider alias, else gcp. Takes the root. */}}
{{- define "axle-spoke.cloudProvider" -}}
{{- $p := .Values.cloud.provider | default .Values.secrets.provider | default "gcp" -}}
{{- if not (has $p (list "gcp" "azure")) -}}{{- fail (printf "cloud.provider must be gcp or azure, got %q" $p) -}}{{- end -}}
{{- $p -}}
{{- end -}}

{{/* ExternalSecret remoteRef.key for a tenant-scoped secret: the Secret Manager name on gcp, the Key Vault name on azure. */}}
{{- define "axle-spoke.secretRef" -}}
{{- $logical := include "axle-spoke.logicalSecretName" . -}}
{{- if eq (include "axle-spoke.cloudProvider" .root) "azure" -}}
{{- include "axle-spoke.kvName" $logical -}}
{{- else -}}
{{- $logical -}}
{{- end -}}
{{- end -}}

{{/* "true" when Keycloak is reached in-cluster (plan unit A9, split-horizon DNS): platform.keycloak.inCluster, null =
     cloud.provider azure. Takes the root. */}}
{{- define "axle-spoke.keycloakInCluster" -}}
{{- $v := .Values.platform.keycloak.inCluster -}}
{{- if kindIs "invalid" $v }}{{ $v = eq (include "axle-spoke.cloudProvider" .) "azure" }}{{ end -}}
{{- if $v }}true{{ end -}}
{{- end -}}

{{/* Egress rule to the Keycloak pods on the https port (plan unit A9). Takes the root. */}}
{{- define "axle-spoke.keycloakEgress" -}}
{{- $k := .Values.platform.keycloak -}}
- to:
    {{- include "axle-spoke.nsPeer" (dict "namespace" ($k.namespace | default .Values.platform.namespace) "podLabels" $k.podLabels) | nindent 4 }}
  ports:
    - port: {{ $k.httpsPort }}
      protocol: TCP
{{- end -}}

{{/* "true" when Pulse's public hostname resolves to the in-cluster NGF edge Service (split-horizon DNS):
     pulse.inCluster, null = cloud.provider azure and edge.flavor ngf. Takes the root. */}}
{{- define "axle-spoke.pulseInCluster" -}}
{{- $v := .Values.pulse.inCluster -}}
{{- if kindIs "invalid" $v }}{{ $v = and (eq (include "axle-spoke.cloudProvider" .) "azure") (eq (include "axle.edge.flavor" .) "ngf") }}{{ end -}}
{{- if $v }}true{{ end -}}
{{- end -}}

{{/* NetworkPolicy peer: pods in a namespace selected by kubernetes.io/metadata.name. */}}
{{- define "axle-spoke.nsPeer" -}}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: {{ .namespace | quote }}
{{- with .podLabels }}
  podSelector:
    matchLabels:
      {{- toYaml . | nindent 6 }}
{{- end }}
{{- end -}}

{{/* Container securityContext shared by every container in the tenant namespace (S11). */}}
{{- define "axle-spoke.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
privileged: false
capabilities:
  drop:
    - ALL
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "axle-spoke.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Sync-wave annotation. */}}
{{- define "axle-spoke.wave" -}}
argocd.argoproj.io/sync-wave: {{ . | quote }}
{{- end -}}

{{/* Overlay file names owned by the tenant (PRD 10.5). */}}
{{- define "axle-spoke.overlayFiles" -}}
- agents.local.json5
- accounts.local.json5
- bindings.local.json5
- mcp.local.json5
{{- end -}}

{{- define "axle-spoke.statePath" -}}/home/node/.openclaw{{- end -}}
{{- define "axle-spoke.overlayPath" -}}/home/node/.openclaw/overlay{{- end -}}

{{/* Validate images are digest-pinned at render time; admission would reject them later. */}}
{{- define "axle-spoke.requireDigest" -}}
{{- if not (regexMatch "@sha256:[a-fA-F0-9]{64}$" .image) -}}
{{- fail (printf "%s must be pinned by digest (@sha256:<64 hex>), got %q" .name .image) -}}
{{- end -}}
{{- end -}}

{{/* Sidecar Google identity: "gke" (workloadPool), "wif" (workloadIdentityProvider) or "" (none; always "" on azure,
     where the workload-identity webhook projects the Entra token and no Google credential renders). */}}
{{- define "axle-spoke.sidecarIdentityMode" -}}
{{- if eq (include "axle-spoke.cloudProvider" .) "azure" }}{{ else if .Values.sidecar.identity.workloadPool }}gke{{ else if .Values.sidecar.identity.workloadIdentityProvider }}wif{{ end -}}
{{- end -}}

{{/* Audience the projected KSA token is minted for. */}}
{{- define "axle-spoke.sidecarTokenAudience" -}}
{{- if .Values.sidecar.identity.workloadPool }}{{ .Values.sidecar.identity.workloadPool }}{{ else }}{{ .Values.sidecar.identity.workloadIdentityProvider }}{{ end -}}
{{- end -}}

{{/* STS audience for the token exchange (GKE: identitynamespace:<pool>:<cluster resource>). */}}
{{- define "axle-spoke.sidecarStsAudience" -}}
{{- $id := .Values.sidecar.identity -}}
{{- if $id.workloadPool -}}
{{- $c := .Values.secrets.cluster -}}
{{- printf "identitynamespace:%s:https://container.googleapis.com/v1/projects/%s/locations/%s/clusters/%s" $id.workloadPool (required "secrets.cluster.projectId is required for sidecar.identity.workloadPool" $c.projectId) (required "secrets.cluster.location is required" $c.location) (required "secrets.cluster.name is required" $c.name) -}}
{{- else -}}
{{- $id.workloadIdentityProvider -}}
{{- end -}}
{{- end -}}

{{/* Pack skill groups to load: pack.groups when set, else the profile's packGroups (PRD 14 agent pack groups). */}}
{{- define "axle-spoke.packGroups" -}}
{{- $profile := include "axle-spoke.profileValues" . | fromYaml -}}
{{- $groups := .Values.pack.groups | default list -}}
{{- if not $groups }}{{ $groups = $profile.packGroups | default list }}{{ end -}}
{{- range $groups }}{{ if not (regexMatch "^[a-z][a-z0-9-]{0,40}$" .) }}{{ fail (printf "pack group id %q must match ^[a-z][a-z0-9-]{0,40}$" .) }}{{ end }}{{ end -}}
{{- $groups | toJson -}}
{{- end -}}

{{/* Gateway browser (gateway.browser): "true" when the Chromium container runs. It needs the tenant
     egress proxy (its only route to the web) and a pinned images.browser; either missing leaves the
     browser off rather than rendering a pod that cannot pull or cannot load pages. */}}
{{- define "axle-spoke.browserEnabled" -}}
{{- if and .Values.gateway.browser.enabled .Values.egress.proxy.enabled .Values.images.browser -}}true{{- end -}}
{{- end -}}

{{/* In-cluster dev site URL for the agents' browser (WR16), "" when there is none: the site module is opted
     in (modules list entry `site` or legacy map `modules.site.enabled`), its dev target is on and its dev nginx
     pod is agent-reachable (entry values agentTools.enabled, else sso.enabled, as in modules/site). Service
     site-dev-nginx on the entry's nginx.port (module default 8080), modules/site/chart/templates/service.yaml. */}}
{{- define "axle-spoke.sitePreviewUrl" -}}
{{- $entry := dict -}}
{{- $on := false -}}
{{- if kindIs "slice" .Values.modules -}}
{{- range .Values.modules -}}
{{- if and (kindIs "map" .) (eq (toString .name) "site") -}}
{{- $entry = . -}}
{{- $on = and (dig "enabled" true .) (ne (toString (dig "state" "" .)) "uninstall") -}}
{{- end -}}
{{- end -}}
{{- else if kindIs "map" .Values.modules -}}
{{- with .Values.modules.site }}{{ $on = .enabled | default false }}{{ end -}}
{{- end -}}
{{- $agents := dig "values" "agentTools" "enabled" "" $entry -}}
{{- if not (kindIs "bool" $agents) }}{{ $agents = dig "values" "sso" "enabled" true $entry }}{{ end -}}
{{- if and $on $agents (dig "values" "site" "dev" "enabled" true $entry) -}}
{{- printf "http://site-dev-nginx.%s.svc.cluster.local:%d/" (include "axle-spoke.namespace" .) (int (dig "values" "nginx" "port" 8080 $entry)) -}}
{{- end -}}
{{- end -}}

{{/* Chromium --proxy-bypass-list for the gateway browser (WR16): gateway.browser.proxyBypass, default this
     namespace's Services (*.<ns>.svc.cluster.local), always followed by <-loopback> so loopback (the gateway's own
     ports, DevTools) stays on the proxy, which refuses it. Entries are DNS names or *.suffix patterns with a dot;
     <local>, localhost, IP literals and bare * are refused: they would send loopback or arbitrary hosts direct. */}}
{{- define "axle-spoke.browserProxyBypass" -}}
{{- $v := .Values.gateway.browser.proxyBypass | default (printf "*.%s.svc.cluster.local" (include "axle-spoke.namespace" .)) -}}
{{- range splitList ";" $v -}}
{{- if or (not (regexMatch "^(\\*\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)+$" .)) (regexMatch "^[0-9.]+$" .) -}}
{{- fail (printf "gateway.browser.proxyBypass: %q must be a DNS name or *.suffix (no <local>, localhost, IP literals or bare *)" .) -}}
{{- end -}}
{{- end -}}
{{- printf "%s;<-loopback>" $v -}}
{{- end -}}

{{/*
axle-spoke.helperPreStop: preStop hook for the gateway pod's helper containers (browser, sidecar). On a rollout the
kubelet signals every container at once; the gateway drains in-flight turns for up to its stop policy (~330s under
OpenClaw 2026.9.5) but a helper that exits at SIGTERM takes the browser (CDP), the per-persona MCP proxy (:8090) and the
Control API proxy (:9090) away from a turn that is still running (Tenant D, 2026-09-29 19:25Z: an earlier release
rolled the pod mid-turn; the assistant lost its browser work and could not file a ticket). The hook holds the helper
while the gateway still accepts connections, bounded below the pod's grace period, so the pod never outlives it.
*/}}
{{- define "axle-spoke.helperPreStop" -}}
{{- $budget := sub (int .Values.gateway.terminationGracePeriodSeconds) 20 -}}
lifecycle:
  preStop:
    exec:
      command:
        - bash
        - -c
        - |
          i=0
          while (exec 3<>/dev/tcp/127.0.0.1/{{ int .Values.gateway.port }}) 2>/dev/null; do
            i=$((i + 2))
            [ "$i" -ge {{ $budget }} ] && exit 0
            sleep 2
          done
          exit 0
{{- end }}

{{/* An enabled site module includes its default website specialist. */}}
{{- define "axle-spoke.websiteModuleEnabled" -}}
{{- $on := false -}}
{{- if kindIs "slice" .Values.modules -}}
{{- range .Values.modules -}}
{{- if and (eq .name "site") (.enabled | default false) (ne (.state | default "") "uninstall") -}}
{{- $on = true -}}
{{- end -}}
{{- end -}}
{{- else if kindIs "map" .Values.modules -}}
{{- with .Values.modules.site -}}
{{- $on = and (.enabled | default false) (ne (.state | default "") "uninstall") -}}
{{- end -}}
{{- end -}}
{{- $on -}}
{{- end -}}

{{/*
Python helper shared by compose-config and agent-db-migrate initContainers (issue #2155).
Safely sweeps orphaned <state>/runtime/tmp/openclaw-<uid>/openclaw-sqlite-readonly-v2-<id>
directories before the gateway container starts, enforcing realpath containment strictly inside
runtime/tmp, never following symlinks, handling read-only subdirectories and absent paths
gracefully, and logging concise count + bytes reclaimed without filenames or tenant data.
Requires os, shutil, and stat imported in the enclosing Python script.
*/}}
{{- define "axle-spoke.sweepOrphanedSqliteReadonlyTmp" -}}
def _sweep_orphaned_sqlite_readonly_v2(runtime_tmp_dir, label):
    if not runtime_tmp_dir or os.path.islink(runtime_tmp_dir) or not os.path.isdir(runtime_tmp_dir):
        return 0, 0
    root_real = os.path.realpath(runtime_tmp_dir)
    if not root_real or root_real == os.sep:
        return 0, 0
    root_prefix = root_real.rstrip(os.sep) + os.sep
    swept = 0
    reclaimed_bytes = 0
    failed = 0
    try:
        oc_entries = sorted(os.listdir(runtime_tmp_dir))
    except (FileNotFoundError, PermissionError):
        return 0, 0
    for oc_name in oc_entries:
        if not oc_name.startswith("openclaw-"):
            continue
        oc_path = os.path.join(runtime_tmp_dir, oc_name)
        if os.path.islink(oc_path) or not os.path.isdir(oc_path):
            continue
        oc_real = os.path.realpath(oc_path)
        if not oc_real.startswith(root_prefix):
            continue
        oc_prefix = oc_real.rstrip(os.sep) + os.sep
        try:
            cand_entries = sorted(os.listdir(oc_path))
        except (FileNotFoundError, PermissionError):
            continue
        for entry in cand_entries:
            if not entry.startswith("openclaw-sqlite-readonly-v2-"):
                continue
            cand = os.path.join(oc_path, entry)
            if os.path.islink(cand) or not os.path.isdir(cand):
                continue
            cand_real = os.path.realpath(cand)
            if not cand_real.startswith(oc_prefix):
                continue
            cand_prefix = cand_real.rstrip(os.sep) + os.sep
            try:
                cand_st = os.lstat(cand)
                if not stat.S_ISLNK(cand_st.st_mode) and stat.S_ISDIR(cand_st.st_mode):
                    if (stat.S_IMODE(cand_st.st_mode) & 0o700) != 0o700:
                        os.chmod(cand, stat.S_IMODE(cand_st.st_mode) | 0o700)
            except OSError:
                pass
            dir_bytes = 0
            for walk_root, walk_dirs, walk_files in os.walk(cand, topdown=True, followlinks=False):
                safe_dirs = []
                for dname in walk_dirs:
                    dpath = os.path.join(walk_root, dname)
                    if os.path.islink(dpath):
                        continue
                    dreal = os.path.realpath(dpath)
                    if not dreal.startswith(cand_prefix):
                        continue
                    try:
                        dst = os.lstat(dpath)
                        if not stat.S_ISLNK(dst.st_mode) and stat.S_ISDIR(dst.st_mode):
                            if (stat.S_IMODE(dst.st_mode) & 0o700) != 0o700:
                                os.chmod(dpath, stat.S_IMODE(dst.st_mode) | 0o700)
                            safe_dirs.append(dname)
                    except OSError:
                        pass
                walk_dirs[:] = safe_dirs
                for fname in walk_files:
                    fpath = os.path.join(walk_root, fname)
                    try:
                        fst = os.lstat(fpath)
                        if stat.S_ISREG(fst.st_mode):
                            dir_bytes += fst.st_size
                    except OSError:
                        pass
            try:
                shutil.rmtree(cand)
            except FileNotFoundError:
                continue
            except OSError:
                failed += 1
                continue
            swept += 1
            reclaimed_bytes += dir_bytes
    if swept:
        print(
            f"{label}: swept {swept} stale openclaw-sqlite-readonly-v2-* dir(s), "
            f"reclaimed {reclaimed_bytes} bytes ({reclaimed_bytes / (1024 * 1024):.1f} MiB)"
        )
    if failed:
        print(f"{label}: WARNING: failed to sweep {failed} stale openclaw-sqlite-readonly-v2-* dir(s)")
    return swept, reclaimed_bytes
{{- end -}}

{{/*
Validate spoke tenantMcpServers. Empty is the default. A registration is refused
when a tool has no risk tier, egress is undeclared, the status smoke tool is
missing, the image is not digest-pinned, or the signature reference is empty.
A remote URL must use https, carry no credentials, and not name a private host.
Credential values are not accepted. Registration does not add egress or secrets.
Placed before the RAG test-caller helper so later chart pull requests can still
append definitions at the end of this file.
*/}}
{{- define "axle-spoke.validateTenantMcpServers" -}}
{{- $seen := dict }}
{{- $builtin := list "akaunting" "aws" "cloudflare" "crm" "drawio" "fireflies" "gdrive" "github" "gmail" "image-gen" "mail" "mattermost" "mempalace" "mempalace-legacy" "mercury" "ms-teams" "outlook" "pageforge" "planka" "rag" "rag-api" "serpapi" "sharepoint" "sign" "youtube" }}
{{- $allowedHosts := list }}
{{- range ((.Values.egress | default dict).allowlist | default list) }}
{{- range (.hosts | default list) }}{{ $allowedHosts = append $allowedHosts (lower (toString .)) }}{{ end }}
{{- end }}
{{- $tokenKeys := list "userToken" "accessToken" "refreshToken" "bearerToken" "token" "clientSecret" "password" "credential" "credentials" }}
{{- range $i, $s := (.Values.tenantMcpServers | default list) }}
{{- $name := $s.name | default "" | toString }}
{{- if not (regexMatch "^[a-z][a-z0-9-]{1,30}[a-z0-9]$" $name) }}
{{- fail (printf "tenantMcpServers[%d].name must be a lowercase slug" $i) }}
{{- end }}
{{- range $builtin }}
{{- if or (eq $name .) (hasPrefix (printf "%s-" .) $name) }}
{{- fail (printf "tenantMcpServers.%s collides with a built-in MCP server" $name) }}
{{- end }}
{{- end }}
{{- if hasKey $seen $name }}{{ fail (printf "tenantMcpServers name %q is repeated" $name) }}{{ end }}
{{- $_ := set $seen $name true }}
{{- $image := $s.image | default "" | toString }}
{{- if not (regexMatch "^[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$" $image) }}
{{- fail (printf "tenantMcpServers.%s.image must be pinned by sha256 digest" $name) }}
{{- end }}
{{- $sig := $s.signatureRef | default "" | toString }}
{{- if not $sig }}{{ fail (printf "tenantMcpServers.%s.signature reference is required" $name) }}{{ end }}
{{- $digest := regexReplaceAll "^.*@sha256:([a-f0-9]{64})$" $image "${1}" }}
{{- if not (contains $digest (lower $sig)) }}
{{- fail (printf "tenantMcpServers.%s.signature reference must name the image digest" $name) }}
{{- end }}
{{- $mode := $s.identityMode | default "service" | toString }}
{{- if not (has $mode (list "service" "delegated-user")) }}
{{- fail (printf "tenantMcpServers.%s.identityMode must be service or delegated-user" $name) }}
{{- end }}
{{- range $tokenKeys }}
{{- if hasKey $s . }}{{ fail (printf "tenantMcpServers.%s must not store a user token or credential value" $name) }}{{ end }}
{{- end }}
{{- if not (hasKey $s "egress") }}{{ fail (printf "tenantMcpServers.%s declared egress is required" $name) }}{{ end }}
{{- if not (kindIs "slice" $s.egress) }}{{ fail (printf "tenantMcpServers.%s.egress must be a list" $name) }}{{ end }}
{{- range $s.egress }}
{{- if not (kindIs "map" .) }}{{ fail (printf "tenantMcpServers.%s.egress entries must be mappings" $name) }}{{ end }}
{{- if not (hasKey . "hosts") }}{{ fail (printf "tenantMcpServers.%s.egress must declare hosts" $name) }}{{ end }}
{{- range (.hosts | default list) }}
{{- $host := lower (toString .) }}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$" $host) }}
{{- fail (printf "tenantMcpServers.%s.egress host must be a DNS hostname" $name) }}
{{- end }}
{{- $ok := false }}
{{- range $allowedHosts }}
{{- if hasPrefix "." . }}
{{- $base := trimPrefix "." . }}
{{- if or (eq $host $base) (hasSuffix . $host) }}{{ $ok = true }}{{ end }}
{{- else if eq $host . }}{{ $ok = true }}{{ end }}
{{- end }}
{{- if not $ok }}
{{- fail (printf "tenantMcpServers.%s.egress host %s is not on the spoke allowlist" $name $host) }}
{{- end }}
{{- end }}
{{- end }}
{{- $tools := $s.tools | default list }}
{{- if not $tools }}{{ fail (printf "tenantMcpServers.%s.tools with a risk tier are required" $name) }}{{ end }}
{{- $smoke := printf "%s_status" $name }}
{{- $haveSmoke := false }}
{{- range $tools }}
{{- $tool := .name | default "" | toString }}
{{- if not $tool }}{{ fail (printf "tenantMcpServers.%s tool name is required" $name) }}{{ end }}
{{- $tier := .tier | default "" | toString }}
{{- if not (has $tier (list "read" "write" "destructive")) }}
{{- fail (printf "tenantMcpServers.%s tool %q has no risk tier" $name $tool) }}
{{- end }}
{{- if and (eq $tool $smoke) (eq $tier "read") }}{{ $haveSmoke = true }}{{ end }}
{{- end }}
{{- if not $haveSmoke }}
{{- fail (printf "tenantMcpServers.%s status smoke tool %s (tier read) is required" $name $smoke) }}
{{- end }}
{{- $url := $s.url | default "" | toString }}
{{- if $url }}
{{- if not (hasPrefix "https://" $url) }}
{{- fail (printf "tenantMcpServers.%s.url must use https://" $name) }}
{{- end }}
{{- if regexMatch "https://[^/]*@" $url }}
{{- fail (printf "tenantMcpServers.%s.url must not include embedded credentials" $name) }}
{{- end }}
{{- $host := "" }}
{{- if regexMatch "^https://\\[[^]]+\\]" $url }}
{{- $host = regexReplaceAll "^https://\\[([^]]+)\\].*" $url "${1}" | lower }}
{{- else }}
{{- $host = regexReplaceAll "^https://([^/:]+).*" $url "${1}" | lower }}
{{- end }}
{{- if or (eq $host "localhost") (eq $host "metadata") (hasSuffix ".local" $host) (hasSuffix ".internal" $host) (hasSuffix ".localhost" $host) (hasSuffix ".svc" $host) (hasSuffix ".cluster.local" $host) }}
{{- fail (printf "tenantMcpServers.%s.url host is blocked (internal or loopback address)" $name) }}
{{- end }}
{{- if regexMatch "^(127\\.|10\\.|0\\.|169\\.254\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.)" $host }}
{{- fail (printf "tenantMcpServers.%s.url IP address is private or reserved" $name) }}
{{- end }}
{{- if or (eq $host "::1") (eq $host "::") (hasPrefix "fc" $host) (hasPrefix "fd" $host) (regexMatch "^fe[89ab]" $host) (hasPrefix "ff" $host) (hasPrefix "::ffff:" $host) }}
{{- fail (printf "tenantMcpServers.%s.url IP address is private or reserved" $name) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/* Validate opt-in isolated RAG test caller (gateway.memory.rag.testCaller, GitHub issue #2757).
     Fails closed on incomplete, colliding, non-HTTP, non-Service, or port-mismatched configurations. */}}
{{- define "axle-spoke.validateRagTestCaller" -}}
{{- $rag := .Values.gateway.memory.rag -}}
{{- $tc := $rag.testCaller | default dict -}}
{{- if $tc.enabled -}}
{{- if not $rag.enabled -}}
{{- fail "gateway.memory.rag.testCaller requires gateway.memory.rag.enabled=true" -}}
{{- end -}}
{{- if ne ($rag.transport | default "stdio") "http" -}}
{{- fail "gateway.memory.rag.testCaller requires gateway.memory.rag.transport=http (stdio carries no verified actor)" -}}
{{- end -}}
{{- if or (not $tc.name) (eq $tc.name "rag-api") (not (regexMatch "^rag-[a-z0-9][a-z0-9-]{0,36}$" $tc.name)) -}}
{{- fail "gateway.memory.rag.testCaller.name must use the reserved 'rag-' prefix (e.g. 'rag-test') and must not be 'rag' or 'rag-api'" -}}
{{- end -}}
{{- $ns := lower (include "axle-spoke.namespace" .) -}}
{{- $testNs := lower ($tc.namespace | default $ns) -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" $testNs) -}}
{{- fail (printf "gateway.memory.rag.testCaller.namespace %q must be a valid DNS-1123 label" $testNs) -}}
{{- end -}}
{{- if not $tc.url -}}
{{- fail "gateway.memory.rag.testCaller.url is required when gateway.memory.rag.testCaller.enabled=true" -}}
{{- end -}}
{{- $testUrlLower := lower $tc.url -}}
{{- if not (or (hasPrefix "http://" $testUrlLower) (hasPrefix "https://" $testUrlLower)) -}}
{{- fail "gateway.memory.rag.testCaller.url must use an http:// or https:// scheme" -}}
{{- end -}}
{{- $testParsed := urlParse $tc.url -}}
{{- $testScheme := lower ($testParsed.scheme | default "") -}}
{{- $testHostPort := $testParsed.host | default "" -}}
{{- if $testParsed.userinfo -}}
{{- fail "gateway.memory.rag.testCaller.url must include a valid host without embedded credentials" -}}
{{- end -}}
{{- if or $testParsed.query $testParsed.fragment -}}
{{- fail "gateway.memory.rag.testCaller.url must not include a query string or fragment" -}}
{{- end -}}
{{- if hasPrefix "[" $testHostPort -}}
{{- fail "gateway.memory.rag.testCaller.url host must not be an IP literal; use the dedicated Service DNS name" -}}
{{- end -}}
{{- $testHost := "" -}}
{{- $testPort := "" -}}
{{- if regexMatch "^[A-Za-z0-9._-]+(:[0-9]+)?$" $testHostPort -}}
{{- $testPort = trimPrefix ":" (regexFind ":[0-9]+$" $testHostPort) -}}
{{- $testHost = lower (trimSuffix "." (regexReplaceAll ":[0-9]+$" $testHostPort "")) -}}
{{- end -}}
{{- if not $testHost -}}
{{- fail "gateway.memory.rag.testCaller.url must include a valid host without embedded credentials" -}}
{{- end -}}
{{- if not $testPort -}}
{{- $testPort = ternary "443" "80" (eq $testScheme "https") -}}
{{- end -}}
{{- if not (regexMatch "^[1-9][0-9]*$" $testPort) -}}
{{- fail (printf "gateway.memory.rag.testCaller.url port %q must be an integer between 1 and 65535" $testPort) -}}
{{- end -}}
{{- $testPortNum := int $testPort -}}
{{- if or (lt $testPortNum 1) (gt $testPortNum 65535) -}}
{{- fail (printf "gateway.memory.rag.testCaller.url port %d must be between 1 and 65535" $testPortNum) -}}
{{- end -}}
{{- if regexMatch "^([0-9]+(\\.[0-9]+)*|0x[0-9a-f]+)$" $testHost -}}
{{- fail (printf "gateway.memory.rag.testCaller.url host %q must not be an IP literal; use the dedicated Service DNS name" $testHost) -}}
{{- end -}}
{{- if or (eq $testHost "localhost") (hasPrefix "localhost." $testHost) (hasSuffix ".localhost" $testHost) -}}
{{- fail (printf "gateway.memory.rag.testCaller.url host %q must not be a loopback name; use the dedicated Service DNS name" $testHost) -}}
{{- end -}}
{{- if or (eq $testHost "rag-api") (hasPrefix "rag-api." $testHost) -}}
{{- fail (printf "gateway.memory.rag.testCaller.url host %q must not target the production rag-api Service" $testHost) -}}
{{- end -}}
{{- $tcName := lower $tc.name -}}
{{- $allowedHosts := list (printf "%s.%s" $tcName $testNs) (printf "%s.%s.svc" $tcName $testNs) (printf "%s.%s.svc.cluster.local" $tcName $testNs) -}}
{{- if eq $testNs $ns -}}
{{- $allowedHosts = prepend $allowedHosts $tcName -}}
{{- end -}}
{{- if not (has $testHost $allowedHosts) -}}
{{- fail (printf "gateway.memory.rag.testCaller.url host %q must match the dedicated Service %q in namespace %q (%s)" $testHost $tcName $testNs (join ", " $allowedHosts)) -}}
{{- end -}}
{{- $tcPortRaw := toString ($tc.port | default "") -}}
{{- if not (regexMatch "^[1-9][0-9]*$" $tcPortRaw) -}}
{{- fail (printf "gateway.memory.rag.testCaller.port %q must be an integer between 1 and 65535" $tcPortRaw) -}}
{{- end -}}
{{- $tcPort := int $tcPortRaw -}}
{{- if or (lt $tcPort 1) (gt $tcPort 65535) -}}
{{- fail (printf "gateway.memory.rag.testCaller.port %d must be between 1 and 65535" $tcPort) -}}
{{- end -}}
{{- if ne $testPortNum $tcPort -}}
{{- fail (printf "gateway.memory.rag.testCaller.url port %d must equal gateway.memory.rag.testCaller.port (%d)" $testPortNum $tcPort) -}}
{{- end -}}
{{- $prodUrlRaw := $rag.url | default (printf "http://rag-api.%s.svc:%d" $ns (int $rag.port)) -}}
{{- $prodParsed := urlParse $prodUrlRaw -}}
{{- $prodScheme := lower ($prodParsed.scheme | default "") -}}
{{- $prodHostPort := $prodParsed.host | default "" -}}
{{- $prodHost := "" -}}
{{- $prodPort := "" -}}
{{- if hasPrefix "[" $prodHostPort -}}
{{- if regexMatch "^\\[[^\\[\\]]+\\](:[0-9]+)?$" $prodHostPort -}}
{{- $prodPort = trimPrefix ":" (regexFind ":[0-9]+$" $prodHostPort) -}}
{{- $prodHost = lower (trimSuffix "]" (trimPrefix "[" (regexReplaceAll ":[0-9]+$" $prodHostPort ""))) -}}
{{- end -}}
{{- else if regexMatch "^[^:\\[\\]]+(:[0-9]+)?$" $prodHostPort -}}
{{- $prodPort = trimPrefix ":" (regexFind ":[0-9]+$" $prodHostPort) -}}
{{- $prodHost = lower (trimSuffix "." (regexReplaceAll ":[0-9]+$" $prodHostPort "")) -}}
{{- end -}}
{{- if not $prodPort -}}
{{- $prodPort = ternary "443" "80" (eq $prodScheme "https") -}}
{{- end -}}
{{- $testCanon := trimSuffix (printf ".%s" $ns) (trimSuffix ".svc" (trimSuffix ".svc.cluster.local" $testHost)) -}}
{{- $prodCanon := trimSuffix (printf ".%s" $ns) (trimSuffix ".svc" (trimSuffix ".svc.cluster.local" $prodHost)) -}}
{{- if and $prodHost (eq $testCanon $prodCanon) (eq $testPort $prodPort) -}}
{{- fail "gateway.memory.rag.testCaller.url must differ from the production RAG URL host/port" -}}
{{- end -}}
{{- if or (not $tc.tokenKey) (eq $tc.tokenKey $rag.tokenKey) -}}
{{- fail "gateway.memory.rag.testCaller.tokenKey must differ from gateway.memory.rag.tokenKey" -}}
{{- end -}}
{{- if eq (len ($tc.allowedActors | default list)) 0 -}}
{{- fail "gateway.memory.rag.testCaller.allowedActors must contain at least one verified actor UUID" -}}
{{- end -}}
{{- $tcPodLabels := $tc.podLabels | default dict -}}
{{- if eq (len $tcPodLabels) 0 -}}
{{- fail "gateway.memory.rag.testCaller.podLabels must be non-empty for isolated egress" -}}
{{- end -}}
{{- if and (hasKey $tcPodLabels "axle.dev/component") (eq (lower (toString (index $tcPodLabels "axle.dev/component"))) "rag-api") -}}
{{- fail "gateway.memory.rag.testCaller.podLabels must not target the production rag-api component label (axle.dev/component=rag-api)" -}}
{{- end -}}
{{- $tcComp := index $tcPodLabels "axle.dev/component" -}}
{{- if or (not (hasKey $tcPodLabels "axle.dev/component")) (not (kindIs "string" $tcComp)) (ne (toString $tcComp) "rag-api-test") -}}
{{- fail "gateway.memory.rag.testCaller.podLabels must include the reserved isolated label axle.dev/component=rag-api-test" -}}
{{- end -}}
{{- $prodPodLabels := $rag.podLabels | default dict -}}
{{- if gt (len $prodPodLabels) 0 -}}
{{- $matchesProdLabels := true -}}
{{- range $k, $v := $tcPodLabels -}}
{{- if or (not (hasKey $prodPodLabels $k)) (ne (toString (index $prodPodLabels $k)) (toString $v)) -}}
{{- $matchesProdLabels = false -}}
{{- end -}}
{{- end -}}
{{- if $matchesProdLabels -}}
{{- fail "gateway.memory.rag.testCaller.podLabels must not match gateway.memory.rag.podLabels" -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
