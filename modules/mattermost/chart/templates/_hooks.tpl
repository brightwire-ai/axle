{{/*
Hook Job pod template shared by backup, restore and verify. Usage:
  include "module.hookPod" (dict "root" . "script" "backup.sh" "env" (list ...))
The database CA bundle (database.sslCa) is mounted at /etc/axle/db-ca when set.
Optional: "tmpSize" (emptyDir limit), "extraVolumeMounts" / "extraVolumes" (lists, e.g. a ConfigMap
of inputs mounted read-only).
Runs the module-tools image as the module ServiceAccount (Workload Identity:
metadata server on GKE, Entra federated token on AKS; no Kubernetes token), read-only root, non-root,
digest-pinned, limits set: admitted by every axle-platform policy.
*/}}
{{- define "module.hookPod" -}}
{{- $r := .root }}
{{- include "module.requireDigest" (dict "name" "tools.image" "image" $r.Values.tools.image) }}
metadata:
  labels:
    {{- include "module.labels" $r | nindent 4 }}
    {{- with include "module.identityPodLabels" $r }}{{ . | nindent 4 }}{{- end }}
    {{- include "module.hookLabels" $r | nindent 4 }}
    axle.dev/component: hook
spec:
  restartPolicy: Never
  serviceAccountName: {{ include "module.fullname" $r }}
  automountServiceAccountToken: false
  securityContext:
    {{- include "module.podSecurityContext" $r | nindent 4 }}
  {{- include "module.scheduling" $r | nindent 2 }}
  containers:
    - name: hook
      image: {{ $r.Values.tools.image | quote }}
      imagePullPolicy: IfNotPresent
      command: [/bin/bash, {{ printf "/scripts/%s" .script }}]
      securityContext:
        {{- include "module.containerSecurityContext" (dict "readOnly" true) | nindent 8 }}
      env:
        - name: HOME
          value: /tmp
        - name: MODULE_NAME
          value: {{ $r.Values.module.name | quote }}
        - name: MODULE_VERSION
          value: {{ $r.Chart.Version | quote }}
        - name: TENANT_SLUG
          value: {{ include "module.slug" $r | quote }}
        {{- with include "module.identityEnv" $r }}{{ . | nindent 8 }}{{- end }}
        {{- with .env }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      resources:
        {{- toYaml $r.Values.hooks.resources | nindent 8 }}
      volumeMounts:
        - name: scripts
          mountPath: /scripts
          readOnly: true
        - name: tmp
          mountPath: /tmp
        {{- with include "module.dbCaVolumeMount" $r }}{{ . | nindent 8 }}{{- end }}
        {{- with .extraVolumeMounts }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
  volumes:
    - name: scripts
      configMap:
        name: {{ include "module.fullname" $r }}-hooks
        defaultMode: 0555
    - name: tmp
      emptyDir:
        sizeLimit: {{ .tmpSize | default "2Gi" }}
    {{- with include "module.dbCaVolume" $r }}{{ . | nindent 4 }}{{- end }}
    {{- with .extraVolumes }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
{{- end -}}
