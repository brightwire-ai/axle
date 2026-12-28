{{/* Parse sidecar (native sidecar: init container with restartPolicy Always) for Job pods, and the
     indexer env that points at it. Rendered only when indexer.parse.enabled. */}}
{{- define "rag.parseSidecar" -}}
{{- $px := .Values.indexer.parse -}}
{{- if $px.enabled }}
{{- if lt (int $px.maxBytes) 1024 }}{{ fail "indexer.parse.maxBytes must be >= 1024" }}{{- end }}
initContainers:
  - name: parse
    image: {{ .Values.parseImage | quote }}
    imagePullPolicy: IfNotPresent
    restartPolicy: Always
    securityContext:
      {{- include "module.containerSecurityContext" (dict "readOnly" true) | nindent 6 }}
    env:
      - name: HOME
        value: /tmp
      - name: PARSE_HOST
        value: 127.0.0.1
      - name: PARSE_PORT
        value: {{ $px.port | quote }}
      - name: PARSE_MAX_BYTES
        value: {{ int64 $px.maxBytes | quote }}
      - name: PARSE_MAX_PAGES
        value: {{ $px.maxPages | quote }}
      - name: PARSE_TIMEOUT_S
        value: {{ $px.timeoutSeconds | quote }}
    # exec, not httpGet: the server listens on the pod's loopback only, and an httpGet probe with
    # host 127.0.0.1 targets the node's loopback (a 404 from whatever the node serves there).
    startupProbe:
      exec:
        command: ["python", "-c", "import json, sys, urllib.request; sys.exit(0 if json.load(urllib.request.urlopen('http://127.0.0.1:{{ $px.port }}/healthz', timeout=2)).get('ok') else 1)"]
      periodSeconds: 3
      timeoutSeconds: 3
      failureThreshold: 100
    resources:
      {{- toYaml $px.resources | nindent 6 }}
    volumeMounts:
      - name: parse-tmp
        mountPath: /tmp
{{- end }}
{{- end -}}

{{- define "rag.parseEnv" -}}
{{- if .Values.indexer.parse.enabled }}
- name: PARSE_URL
  value: {{ printf "http://127.0.0.1:%d" (int .Values.indexer.parse.port) | quote }}
- name: PARSE_MAX_BYTES
  value: {{ int64 .Values.indexer.parse.maxBytes | quote }}
{{- end }}
{{- end -}}

{{- define "rag.parseVolume" -}}
{{- if .Values.indexer.parse.enabled }}
- name: parse-tmp
  emptyDir:
    sizeLimit: 1Gi
{{- end }}
{{- end -}}

{{/* rag-api application env shared by the Deployment and the migration hook. */}}
{{- define "rag.appEnv" -}}
{{- $full := include "module.fullname" . }}
- name: PORT
  value: {{ .Values.ragApi.port | quote }}
- name: RAG_TENANT_SLUG
  value: {{ include "module.slug" . | quote }}
{{ include "module.dbEnv" . }}
- name: PGCONNECT_TIMEOUT
  value: "10"
- name: RAG_API_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-secrets
      key: {{ .Values.ragApi.tokenKey }}
- name: EMBEDDING_BASE_URL
  value: {{ .Values.embedding.baseUrl | default (printf "%s/v1" (.Values.platform.llmProxy.url | trimSuffix "/")) | quote }}
- name: EMBEDDING_API_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-secrets
      key: {{ .Values.embedding.llmProxyKeyKey }}
- name: EMBEDDING_MODEL
  value: {{ .Values.embedding.model | quote }}
- name: EMBEDDING_DIMENSIONS
  value: {{ .Values.embedding.dimensions | quote }}
- name: EMBEDDING_SEND_DIMENSIONS
  value: {{ ternary "1" "0" .Values.embedding.sendDimensions | quote }}
- name: EMBEDDING_TASK_TYPES
  value: {{ ternary "1" "0" .Values.embedding.taskTypes | quote }}
- name: RAG_SEARCH_MODE_DEFAULT
  value: {{ .Values.search.defaultMode | quote }}
- name: RAG_SEARCH_CANDIDATES
  value: {{ .Values.search.candidates | quote }}
- name: RAG_SEARCH_PER_DOCUMENT
  value: {{ .Values.search.perDocument | quote }}
- name: RAG_RRF_WEIGHT_LEXICAL
  value: {{ .Values.search.rrfWeightLexical | quote }}
- name: RAG_OPT_IN_COLLECTIONS
  value: {{ join "," .Values.search.optInCollections | quote }}
- name: RAG_RERANK_PROVIDER
  value: {{ .Values.rerank.provider | quote }}
- name: RAG_RERANK_MODEL
  value: {{ .Values.rerank.model | quote }}
- name: RAG_RERANK_DEFAULT
  value: {{ ternary "1" "0" .Values.rerank.default | quote }}
- name: RAG_RERANK_TIMEOUT_S
  value: {{ .Values.rerank.timeoutSeconds | quote }}
- name: RAG_EVAL_SEED_MODEL
  value: {{ .Values.eval.seedModel | quote }}
{{- $itemAclMode := "off" }}
{{- $itemAclTtl := "60" }}
{{- with .Values.itemAcl }}
{{- $itemAclMode = (.mode | default "off") }}
{{- $itemAclTtl = (.ttlSeconds | default "60") }}
{{- end }}
- name: RAG_ITEM_ACL
  value: {{ $itemAclMode | quote }}
- name: RAG_ITEM_ACL_TTL_S
  value: {{ $itemAclTtl | quote }}
{{- $itemAclSource := "unavailable" }}
{{- with .Values.itemAcl }}
{{- $itemAclSource = lower (.source | default "unavailable" | toString) }}
{{- end }}
{{- if not (has $itemAclSource (list "unavailable" "graph")) }}
{{- fail "itemAcl.source must be unavailable or graph" }}
{{- end }}
- name: RAG_ITEM_ACL_SOURCE
  value: {{ $itemAclSource | quote }}
- name: RAG_DB_POOL_MIN
  value: {{ .Values.ragApi.pool.min | quote }}
- name: RAG_DB_POOL_MAX
  value: {{ .Values.ragApi.pool.max | quote }}
- name: RAG_DB_POOL_TIMEOUT
  value: {{ .Values.ragApi.pool.timeoutSeconds | quote }}
{{- with .Values.ragApi.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/* Graph item-permission credential. Rendered only on the rag-api Deployment, not the indexer or migrate hook. */}}
{{- define "rag.itemAclGraphMode" -}}
{{- $source := "unavailable" -}}
{{- $mode := "" -}}
{{- with .Values.itemAcl -}}
{{- $source = lower (.source | default "unavailable" | toString) -}}
{{- $graph := .graph | default dict -}}
{{- $mode = lower ($graph.proxy | default "" | toString) -}}
{{- end -}}
{{- if and (eq $source "graph") $mode -}}
{{- if not (or (eq $mode "tenant") (eq $mode "platform")) -}}
{{- fail "itemAcl.graph.proxy must be tenant, platform, or empty" -}}
{{- end -}}
{{- $mode -}}
{{- end -}}
{{- end -}}

{{- define "rag.itemAclGraphProxy" -}}
{{- $mode := include "rag.itemAclGraphMode" . | trim -}}
{{- if eq $mode "tenant" -}}
{{- $egress := .Values.egress | default dict -}}
{{- $px := index $egress "proxy" | default dict -}}
{{- printf "http://egress-proxy.%s.svc.cluster.local:%v" (include "module.namespace" .) ($px.port | default 3128) -}}
{{- else if eq $mode "platform" -}}
{{- $plat := .Values.platform | default dict -}}
{{- $ep := index $plat "egressProxy" | default dict -}}
{{- $ep.url | default "http://egress-proxy.platform.svc.cluster.local:3128" -}}
{{- end -}}
{{- end -}}

{{- define "rag.itemAclGraphEnv" -}}
{{- $source := "unavailable" }}
{{- $graph := dict }}
{{- with .Values.itemAcl }}
{{- $source = lower (.source | default "unavailable" | toString) }}
{{- $graph = .graph | default dict }}
{{- end }}
{{- if eq $source "graph" }}
{{- $proxy := include "rag.itemAclGraphProxy" . | trim }}
{{- $full := include "module.fullname" . }}
- name: RAG_ITEM_ACL_GRAPH_TENANT_ID
  value: {{ $graph.tenantId | default "" | quote }}
- name: RAG_ITEM_ACL_GRAPH_CLIENT_ID
  value: {{ $graph.clientId | default "" | quote }}
- name: RAG_ITEM_ACL_GRAPH_TIMEOUT_S
  value: {{ $graph.timeoutSeconds | default "5" | quote }}
- name: RAG_ITEM_ACL_GRAPH_CLIENT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-secrets
      key: {{ $graph.clientSecretKey | default "RAG_ITEM_ACL_GRAPH_CLIENT_SECRET" | quote }}
{{- if $proxy }}
- name: RAG_ITEM_ACL_GRAPH_PROXY
  value: {{ $proxy | quote }}
{{- end }}
{{- end }}
{{- end -}}
