{{/* PG_SSL_ALLOW_SELF_SIGNED (TLS without verification): database.allowSelfSignedTls, else true unless
     module.dbSslMode verifies; false lets node-postgres read PGSSLMODE (verify-full) and trust the
     default store plus NODE_EXTRA_CA_CERTS (database.sslCa). */}}
{{- define "twenty.allowSelfSignedTls" -}}
{{- $v := .Values.database.allowSelfSignedTls -}}
{{- if kindIs "invalid" $v }}{{ ne (include "module.dbVerify" .) "true" }}{{ else }}{{ $v }}{{ end -}}
{{- end -}}

{{/* Twenty application env shared by server, worker and the migration hook. */}}
{{- define "twenty.appEnv" -}}
{{- $full := include "module.fullname" . }}
- name: NODE_PORT
  value: {{ .Values.twenty.port | quote }}
- name: SERVER_URL
  value: {{ required "module.hostname or tenant.hostname is required" (include "module.baseUrl" .) | quote }}
{{ include "module.dbEnv" . }}
- name: PG_DATABASE_URL
  value: {{ printf "postgres://%s:$(PGPASSWORD)@%s:%v/%s" (include "module.dbUser" .) (include "module.dbHost" .) .Values.database.port (include "module.dbName" .) | quote }}
- name: PG_SSL_ALLOW_SELF_SIGNED
  value: {{ include "twenty.allowSelfSignedTls" . | quote }}
{{- with include "module.dbNodeCaEnv" . }}
{{ . }}
{{- end }}
{{- /* REDIS_URL stays redis://. Twenty speaks the Redis protocol; Valkey serves it on Service twenty-redis. */}}
- name: REDIS_URL
  value: {{ printf "redis://twenty-redis.%s.svc.cluster.local:%v" (include "module.namespace" .) .Values.redis.port | quote }}
- name: APP_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-secrets
      key: {{ .Values.twenty.appSecretKey }}
- name: ENCRYPTION_KEY
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-secrets
      key: {{ .Values.twenty.encryptionKeyKey | default .Values.twenty.appSecretKey }}
- name: STORAGE_TYPE
  value: {{ .Values.twenty.storage.type | quote }}
- name: STORAGE_LOCAL_PATH
  value: {{ .Values.twenty.storage.mountPath | quote }}
- name: IS_SIGN_UP_DISABLED
  value: {{ .Values.twenty.signUpDisabled | quote }}
- name: IS_MULTIWORKSPACE_ENABLED
  value: {{ .Values.twenty.multiWorkspace | quote }}
- name: DISABLE_CRON_JOBS_REGISTRATION
  value: "true"
{{ include "twenty.authEnv" . }}
{{ include "twenty.mailEnv" . }}
{{- with .Values.twenty.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/*
Sign-in methods (values twenty.auth; README "Sign-in methods"). Password stays on by
default; Google and Microsoft take their OAuth client from Secret module-twenty-auth
(ExternalSecret rendered only while a provider is enabled) and call back on the module
hostname. Environment values take precedence over Twenty's admin-panel config store.
*/}}
{{- define "twenty.authCallback" -}}
{{- .url | default (printf "%s/auth/%s/redirect" (include "module.baseUrl" .root) .provider) -}}
{{- end -}}

{{/* "true" when twenty.extraEnv already names .name (the chart then leaves that variable to extraEnv). */}}
{{- define "twenty.extraEnvHas" -}}
{{- $name := .name }}
{{- range .root.Values.twenty.extraEnv }}
{{- if and (kindIs "map" .) (eq (toString .name) $name) }}true{{ end }}
{{- end }}
{{- end -}}

{{/*
Misplaced sign-in settings (an auth.microsoft block in the wrong place synced
silently and the CRM showed no Microsoft button). The chart reads twenty.auth only, so a
top-level auth.<provider> in the module values is always a mistake. The fleet CI guard
(your-org-fleet ci/twenty_auth_guard.py) covers the same block under other modules.
*/}}
{{- define "twenty.validateAuth" -}}
{{- $top := .Values.auth }}
{{- if kindIs "map" $top }}
{{- range $p := list "password" "google" "microsoft" }}
{{- if hasKey $top $p }}
{{- fail (printf "module-twenty: auth.%s is not read; Twenty sign-in settings belong under twenty.auth.%s (modules/twenty/README.md \"Sign-in methods\")" $p $p) }}
{{- end }}
{{- end }}
{{- end }}
{{- end -}}

{{- define "twenty.authEnv" -}}
{{- include "twenty.validateAuth" . }}
{{- $a := .Values.twenty.auth }}
{{- $full := include "module.fullname" . }}
- name: AUTH_PASSWORD_ENABLED
  value: {{ $a.password.enabled | quote }}
- name: AUTH_GOOGLE_ENABLED
  value: {{ $a.google.enabled | quote }}
{{- if $a.google.enabled }}
- name: AUTH_GOOGLE_CALLBACK_URL
  value: {{ include "twenty.authCallback" (dict "root" . "provider" "google" "url" $a.google.callbackUrl) | quote }}
- name: AUTH_GOOGLE_CLIENT_ID
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-auth
      key: {{ $a.google.clientIdKey }}
- name: AUTH_GOOGLE_CLIENT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-auth
      key: {{ $a.google.clientSecretKey }}
{{- end }}
- name: AUTH_MICROSOFT_ENABLED
  value: {{ $a.microsoft.enabled | quote }}
{{- if $a.microsoft.enabled }}
- name: AUTH_MICROSOFT_CALLBACK_URL
  value: {{ include "twenty.authCallback" (dict "root" . "provider" "microsoft" "url" $a.microsoft.callbackUrl) | quote }}
{{- if not (include "twenty.extraEnvHas" (dict "root" . "name" "AUTH_MICROSOFT_APIS_CALLBACK_URL")) }}
- name: AUTH_MICROSOFT_APIS_CALLBACK_URL
  value: {{ $a.microsoft.apisCallbackUrl | default (printf "%s/auth/microsoft-apis/get-access-token" (include "module.baseUrl" .)) | quote }}
{{- end }}
- name: AUTH_MICROSOFT_CLIENT_ID
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-auth
      key: {{ $a.microsoft.clientIdKey }}
- name: AUTH_MICROSOFT_CLIENT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-auth
      key: {{ $a.microsoft.clientSecretKey }}
{{- end }}
{{- end -}}

{{/*
Outbound mail (values mail.*, docs/runbooks/platform-mail.md): SMTP through the
platform relay from Secret module-twenty-mail, else Twenty's LOGGER driver
(mails land in the server log and nothing leaves the namespace).
*/}}
{{- define "twenty.mailEnv" -}}
{{- $full := include "module.fullname" . }}
{{- if .Values.mail.enabled }}
- name: EMAIL_DRIVER
  value: SMTP
{{- range $env, $key := dict "EMAIL_SMTP_HOST" "SMTP_HOST" "EMAIL_SMTP_PORT" "SMTP_PORT" "EMAIL_SMTP_USER" "SMTP_USERNAME" "EMAIL_SMTP_PASSWORD" "SMTP_PASSWORD" "EMAIL_FROM_ADDRESS" "SMTP_FROM" }}
- name: {{ $env }}
  valueFrom:
    secretKeyRef:
      name: {{ $full }}-mail
      key: {{ $key }}
{{- end }}
- name: EMAIL_SMTP_NO_TLS
  value: {{ .Values.mail.noTls | quote }}
- name: EMAIL_FROM_NAME
  value: {{ .Values.mail.fromName | default .Values.tenant.displayName | default "CRM" | quote }}
{{- else }}
- name: EMAIL_DRIVER
  value: LOGGER
{{- end }}
{{- end -}}
