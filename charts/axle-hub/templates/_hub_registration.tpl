{{/*
Effective tenant slices when hubRegistration.enabled and documents is non-empty.
Callers keep .Values unchanged when the flag is off or documents is empty, so a
hub that has not opted in renders the same output as before this template.
The allowlist is files/hub-registration.v1.json (schemas/hub-registration.v1.json).
*/}}
{{- define "axle-hub.hubRegistrationState" -}}
{{- $root := . -}}
{{- $allow := .Files.Get "files/hub-registration.v1.json" | fromJson -}}
{{- $docs := .Values.hubRegistration.documents | default dict -}}
{{- if not (kindIs "map" $docs) }}{{ fail "hubRegistration.documents must be a map of slug to registration" }}{{ end -}}
{{- $gw := deepCopy (.Values.governedGateway.tenants | default dict) -}}
{{- $roster := deepCopy (.Values.controlApi.tenants | default list) -}}
{{- $realms := deepCopy (.Values.keycloak.realmBootstrap.tenantRealms | default list) -}}
{{- $repos := deepCopy (.Values.runners.tenantContentRepos | default dict) -}}
{{- $mcp := dict -}}
{{- range $name, $s := (.Values.mcp.servers | default dict) -}}
{{- $_ := set $mcp $name (deepCopy ($s.tenants | default list)) -}}
{{- end -}}
{{- range $key, $doc := $docs -}}
{{- if not (kindIs "map" $doc) }}{{ fail (printf "hubRegistration.documents.%s must be a mapping" $key) }}{{ end -}}
{{- $slug := $doc.slug | default "" -}}
{{- if ne $key $slug }}{{ fail (printf "hubRegistration.documents.%s slug is %q" $key $slug) }}{{ end -}}
{{- if not (regexMatch $allow.slug $slug) }}{{ fail (printf "hubRegistration.documents.%s: slug must match %s" $slug $allow.slug) }}{{ end -}}
{{- if has $slug $allow.reservedSlugs }}{{ fail (printf "hubRegistration.documents.%s: slug is reserved" $slug) }}{{ end -}}
{{- range $k, $_ := $doc -}}
{{- if not (has $k $allow.rootKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown key %s" $slug $k) }}{{ end -}}
{{- if has $k $allow.forbiddenKeys }}{{ fail (printf "hubRegistration.documents.%s: key %s is not allowed" $slug $k) }}{{ end -}}
{{- end -}}
{{- with $doc.displayName -}}
{{- if or (not (kindIs "string" .)) (gt (len .) 80) }}{{ fail (printf "hubRegistration.documents.%s: displayName must be a short string" $slug) }}{{ end -}}
{{- end -}}
{{- with $doc.profile -}}
{{- if or (not (regexMatch $allow.profile .)) (not (has . (list "lite" "standard" "regulated"))) }}{{ fail (printf "hubRegistration.documents.%s: profile %q is not a profile name" $slug .) }}{{ end -}}
{{- end -}}
{{- if and (hasKey $doc "agents") (not (kindIs "invalid" $doc.agents)) -}}
{{- $agents := $doc.agents -}}
{{- if not (kindIs "slice" $agents) }}{{ fail (printf "hubRegistration.documents.%s: agents must be a list" $slug) }}{{ end -}}
{{- if eq (len $agents) 0 }}{{ fail (printf "hubRegistration.documents.%s: agents must be a non-empty list" $slug) }}{{ end -}}
{{- $seenAgents := dict -}}
{{- range $agent := $agents -}}
{{- if not (kindIs "map" $agent) }}{{ fail (printf "hubRegistration.documents.%s: agents entries must be mappings" $slug) }}{{ end -}}
{{- range $k, $_ := $agent -}}
{{- if not (has $k $allow.agentKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown agent key %s" $slug $k) }}{{ end -}}
{{- end -}}
{{- $aid := $agent.id | default "" -}}
{{- if or (not (kindIs "string" $aid)) (not (regexMatch $allow.persona $aid)) }}{{ fail (printf "hubRegistration.documents.%s: agent id %q is not a persona id" $slug $aid) }}{{ end -}}
{{- if hasKey $seenAgents $aid }}{{ fail (printf "hubRegistration.documents.%s: duplicate agent id %s" $slug $aid) }}{{ end -}}
{{- $_ := set $seenAgents $aid true -}}
{{- $role := $agent.role | default "" -}}
{{- if or (not (kindIs "string" $role)) (eq (trim $role) "") (gt (len $role) 120) }}{{ fail (printf "hubRegistration.documents.%s: agent %s role must be a short string" $slug $aid) }}{{ end -}}
{{- if and (hasKey $agent "tools") (not (kindIs "invalid" $agent.tools)) -}}
{{- $tools := $agent.tools -}}
{{- if kindIs "slice" $tools -}}
{{- range $t := $tools -}}
{{- if or (not (kindIs "string" $t)) (eq $t "") }}{{ fail (printf "hubRegistration.documents.%s: agent %s tools must be a list of strings" $slug $aid) }}{{ end -}}
{{- end -}}
{{- else if kindIs "map" $tools -}}
{{- $toolKeys := list "allow" "deny" -}}
{{- range $tk, $tv := $tools -}}
{{- if not (has $tk $toolKeys) }}{{ fail (printf "hubRegistration.documents.%s: agent %s tools unknown key %s" $slug $aid $tk) }}{{ end -}}
{{- if not (kindIs "slice" $tv) }}{{ fail (printf "hubRegistration.documents.%s: agent %s tools.%s must be a list of strings" $slug $aid $tk) }}{{ end -}}
{{- range $t := $tv -}}
{{- if or (not (kindIs "string" $t)) (eq $t "") }}{{ fail (printf "hubRegistration.documents.%s: agent %s tools.%s must be a list of strings" $slug $aid $tk) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- else -}}
{{- fail (printf "hubRegistration.documents.%s: agent %s tools must be a list or mapping" $slug $aid) -}}
{{- end -}}
{{- end -}}
{{- if and (hasKey $agent "model") (not (kindIs "invalid" $agent.model)) -}}
{{- $model := $agent.model -}}
{{- if kindIs "string" $model -}}
{{- if eq (trim $model) "" }}{{ fail (printf "hubRegistration.documents.%s: agent %s model must be non-empty" $slug $aid) }}{{ end -}}
{{- if not (regexMatch "^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*$" $model) }}{{ fail (printf "hubRegistration.documents.%s: agent %s model must be a provider/model reference" $slug $aid) }}{{ end -}}
{{- else if kindIs "map" $model -}}
{{- $modelKeys := list "primary" "fallbacks" -}}
{{- range $mk, $_ := $model -}}
{{- if not (has $mk $modelKeys) }}{{ fail (printf "hubRegistration.documents.%s: agent %s model unknown key %s" $slug $aid $mk) }}{{ end -}}
{{- end -}}
{{- $primary := $model.primary | default "" -}}
{{- if or (not (kindIs "string" $primary)) (eq (trim $primary) "") }}{{ fail (printf "hubRegistration.documents.%s: agent %s model.primary must be a string" $slug $aid) }}{{ end -}}
{{- if and (kindIs "string" $primary) (ne (trim $primary) "") (not (regexMatch "^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*$" $primary)) }}{{ fail (printf "hubRegistration.documents.%s: agent %s model.primary must be a provider/model reference" $slug $aid) }}{{ end -}}
{{- if hasKey $model "fallbacks" -}}
{{- if not (kindIs "slice" $model.fallbacks) }}{{ fail (printf "hubRegistration.documents.%s: agent %s model.fallbacks must be a list of strings" $slug $aid) }}{{ end -}}
{{- range $f := $model.fallbacks -}}
{{- if or (not (kindIs "string" $f)) (eq $f "") }}{{ fail (printf "hubRegistration.documents.%s: agent %s model.fallbacks must be a list of strings" $slug $aid) }}{{ end -}}
{{- if and (kindIs "string" $f) (ne $f "") (not (regexMatch "^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*$" $f)) }}{{ fail (printf "hubRegistration.documents.%s: agent %s model.fallbacks must be provider/model references" $slug $aid) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- else -}}
{{- fail (printf "hubRegistration.documents.%s: agent %s model must be a string or mapping" $slug $aid) -}}
{{- end -}}
{{- end -}}
{{- if and (hasKey $agent "skills") (not (kindIs "invalid" $agent.skills)) -}}
{{- if not (kindIs "slice" $agent.skills) }}{{ fail (printf "hubRegistration.documents.%s: agent %s skills must be a list of strings" $slug $aid) }}{{ end -}}
{{- range $s := $agent.skills -}}
{{- if or (not (kindIs "string" $s)) (eq $s "") }}{{ fail (printf "hubRegistration.documents.%s: agent %s skills must be a list of strings" $slug $aid) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- with $doc.pack -}}
{{- if not (kindIs "map" .) }}{{ fail (printf "hubRegistration.documents.%s: pack must be a mapping" $slug) }}{{ end -}}
{{- range $k, $_ := . -}}
{{- if not (has $k $allow.packKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown pack key %s" $slug $k) }}{{ end -}}
{{- end -}}
{{- with .name }}{{ if not (regexMatch $allow.packName .) }}{{ fail (printf "hubRegistration.documents.%s: pack.name is not a pack name" $slug) }}{{ end }}{{ end -}}
{{- with .version }}{{ if or (not (regexMatch $allow.packVersion .)) (not (regexMatch "^[0-9]+\\.[0-9]+\\.[0-9]+([-+][0-9A-Za-z.-]+)?$" .)) }}{{ fail (printf "hubRegistration.documents.%s: pack.version is not a version" $slug) }}{{ end }}{{ end -}}
{{- end -}}
{{- if $doc.gateway -}}
{{- if not (kindIs "map" $doc.gateway) }}{{ fail (printf "hubRegistration.documents.%s: gateway must be a mapping" $slug) }}{{ end -}}
{{- range $k, $_ := $doc.gateway -}}
{{- if not (has $k $allow.gatewayKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown gateway key %s" $slug $k) }}{{ end -}}
{{- if has $k $allow.forbiddenKeys }}{{ fail (printf "hubRegistration.documents.%s: gateway key %s is not allowed" $slug $k) }}{{ end -}}
{{- end -}}
{{- if ne ($doc.gateway.policySet | toString) ($allow.policySet | toString) }}{{ fail (printf "hubRegistration.documents.%s: policySet must be %s" $slug $allow.policySet) }}{{ end -}}
{{- $servers := $doc.gateway.servers | default list -}}
{{- if lt (len $servers) 1 }}{{ fail (printf "hubRegistration.documents.%s: gateway.servers must name a server" $slug) }}{{ end -}}
{{- range $server := $servers -}}
{{- if not (has $server $allow.servers) }}{{ fail (printf "hubRegistration.documents.%s: server %s is not on the non-business allowlist" $slug $server) }}{{ end -}}
{{- $live := index ($root.Values.mcp.servers | default dict) $server | default dict -}}
{{- if not $live.enabled }}{{ fail (printf "hubRegistration.documents.%s: mcp.servers.%s is not an enabled server" $slug $server) }}{{ end -}}
{{- if has $slug (index $mcp $server | default list) }}{{ fail (printf "hubRegistration.documents.%s: mcp.servers.%s.tenants already lists it" $slug $server) }}{{ end -}}
{{- end -}}
{{- range $persona := ($doc.gateway.personas | default list) -}}
{{- if not (regexMatch $allow.persona $persona) }}{{ fail (printf "hubRegistration.documents.%s: persona %q is not a persona id" $slug $persona) }}{{ end -}}
{{- end -}}
{{- with $doc.gateway.rateLimitPerMinute -}}
{{- if or (lt (int .) (int $allow.rateMin)) (gt (int .) (int $allow.rateMax)) }}{{ fail (printf "hubRegistration.documents.%s: rateLimitPerMinute is outside %v-%v" $slug $allow.rateMin $allow.rateMax) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- if hasKey $gw $slug }}{{ fail (printf "hubRegistration.documents.%s: governedGateway.tenants already has this slug" $slug) }}{{ end -}}
{{- range $roster -}}
{{- if and (kindIs "map" .) (eq .slug $slug) }}{{ fail (printf "hubRegistration.documents.%s: controlApi.tenants already lists it" $slug) }}{{ end -}}
{{- end -}}
{{- range $realms -}}
{{- if and (kindIs "map" .) (eq .slug $slug) }}{{ fail (printf "hubRegistration.documents.%s: tenantRealms already lists it" $slug) }}{{ end -}}
{{- end -}}
{{- if hasKey $repos $slug }}{{ fail (printf "hubRegistration.documents.%s: tenantContentRepos already has this slug" $slug) }}{{ end -}}
{{- with $doc.realm -}}
{{- if not (kindIs "map" .) }}{{ fail (printf "hubRegistration.documents.%s: realm must be a mapping" $slug) }}{{ end -}}
{{- range $k, $_ := . -}}
{{- if not (has $k $allow.realmKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown realm key %s" $slug $k) }}{{ end -}}
{{- end -}}
{{- range $client := (.clients | default list) -}}
{{- if not (has $client.clientId $allow.clients) }}{{ fail (printf "hubRegistration.documents.%s: client %s is not on the client allowlist" $slug $client.clientId) }}{{ end -}}
{{- range $k, $_ := $client -}}
{{- if not (has $k $allow.clientKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown client key %s" $slug $k) }}{{ end -}}
{{- end -}}
{{- range $uri := ($client.redirectUris | default list) -}}
{{- if not (regexMatch $allow.httpsUrl $uri) }}{{ fail (printf "hubRegistration.documents.%s: redirect URI must be https" $slug) }}{{ end -}}
{{- end -}}
{{- range $uri := ($client.webOrigins | default list) -}}
{{- if not (regexMatch $allow.httpsUrl $uri) }}{{ fail (printf "hubRegistration.documents.%s: web origin must be https" $slug) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- range $idp := (.identityProviders | default list) -}}
{{- range $k, $_ := $idp -}}
{{- if not (has $k $allow.idpKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown identity provider key %s" $slug $k) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- with $doc.contentRepos -}}
{{- range . -}}
{{- range $k, $_ := . -}}
{{- if not (has $k $allow.contentKeys) }}{{ fail (printf "hubRegistration.documents.%s: unknown contentRepos key %s" $slug $k) }}{{ end -}}
{{- end -}}
{{- if not (regexMatch $allow.repo (.repo | default "")) }}{{ fail (printf "hubRegistration.documents.%s: content repo must be owner/name" $slug) }}{{ end -}}
{{- range $op := (.ops | default list) -}}
{{- if not (has $op $allow.contentOps) }}{{ fail (printf "hubRegistration.documents.%s: content op %s is outside the allowlist" $slug $op) }}{{ end -}}
{{- end -}}
{{- if hasKey . "wikiReviewer" -}}
{{- $wr := .wikiReviewer -}}
{{- if or (not (kindIs "string" $wr)) (not (regexMatch $allow.persona $wr)) }}{{ fail (printf "hubRegistration.documents.%s: contentRepos.wikiReviewer %q is not a persona id" $slug $wr) }}{{ end -}}
{{- $allowsWiki := false -}}
{{- range $p := (.paths | default list) -}}
{{- if and (kindIs "string" $p) (or (eq $p "**") (eq $p "**/*.md") (eq $p "wiki/**") (hasPrefix "wiki/" $p)) -}}
{{- $allowsWiki = true -}}
{{- end -}}
{{- end -}}
{{- if not $allowsWiki }}{{ fail (printf "hubRegistration.documents.%s: contentRepos.wikiReviewer requires paths to allow wiki/**" $slug) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $row := dict "slug" $slug -}}
{{- with $doc.displayName }}{{ $_ := set $row "displayName" . }}{{ end -}}
{{- with $doc.profile }}{{ $_ := set $row "profile" . }}{{ end -}}
{{- with $doc.pack }}{{ with .name }}{{ $_ := set $row "packName" . }}{{ end }}{{ with .version }}{{ $_ := set $row "packVersion" . }}{{ end }}{{ end -}}
{{- if and (hasKey $doc "agents") (not (kindIs "invalid" $doc.agents)) }}{{ $_ := set $row "agents" (deepCopy $doc.agents) }}{{ end -}}
{{- if and $doc.realm (kindIs "slice" $doc.realm.clients) -}}
{{- $pulseUrl := "" -}}
{{- $pulseSeen := false -}}
{{- range $client := $doc.realm.clients -}}
{{- if and (kindIs "map" $client) (eq ($client.clientId | default "") "pulse") -}}
{{- $pulseSeen = true -}}
{{- $candidates := concat ($client.webOrigins | default list) ($client.redirectUris | default list) -}}
{{- range $cand := $candidates -}}
{{- if and (not $pulseUrl) (kindIs "string" $cand) (hasPrefix "https://" $cand) -}}
{{- $pulseUrl = regexFind "^https://[^/*?#]+" $cand -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $pulseUrl -}}
{{- $_ := set $row "pulseUrl" $pulseUrl -}}
{{- $_ := set $row "pulseEnabled" true -}}
{{- else if not $pulseSeen -}}
{{- $_ := set $row "pulseEnabled" false -}}
{{- end -}}
{{- end -}}
{{- $roster = append $roster $row -}}
{{- if $doc.gateway -}}
{{- $block := dict -}}
{{- if hasKey $doc.gateway "policySet" }}{{ $_ := set $block "policySet" $doc.gateway.policySet }}{{ end -}}
{{- if hasKey $doc.gateway "servers" }}{{ $_ := set $block "servers" $doc.gateway.servers }}{{ end -}}
{{- if hasKey $doc.gateway "personas" }}{{ $_ := set $block "personas" $doc.gateway.personas }}{{ end -}}
{{- if and (or (not (hasKey $block "personas")) (kindIs "invalid" (index $block "personas"))) (and (hasKey $doc "agents") (not (kindIs "invalid" $doc.agents))) -}}
{{- $derivedPersonas := list -}}
{{- range $agent := $doc.agents -}}
{{- $derivedPersonas = append $derivedPersonas $agent.id -}}
{{- end -}}
{{- $_ := set $block "personas" $derivedPersonas -}}
{{- end -}}
{{- if hasKey $doc.gateway "rateLimitPerMinute" }}{{ $_ := set $block "rateLimitPerMinute" $doc.gateway.rateLimitPerMinute }}{{ end -}}
{{- $_ := set $gw $slug $block -}}
{{- range $server := $doc.gateway.servers -}}
{{- $_ := set $mcp $server (append (index $mcp $server) $slug) -}}
{{- end -}}
{{- end -}}
{{- if $doc.realm -}}
{{- $realm := dict "slug" $slug -}}
{{- if hasKey $doc.realm "displayName" }}{{ $_ := set $realm "displayName" $doc.realm.displayName }}{{ end -}}
{{- if hasKey $doc.realm "groupMembers" }}{{ $_ := set $realm "groupMembers" $doc.realm.groupMembers }}{{ end -}}
{{- if hasKey $doc.realm "identityProviders" }}{{ $_ := set $realm "identityProviders" $doc.realm.identityProviders }}{{ end -}}
{{- if hasKey $doc.realm "clients" }}{{ $_ := set $realm "clients" $doc.realm.clients }}{{ end -}}
{{- $realms = append $realms $realm -}}
{{- end -}}
{{- if hasKey $doc "contentRepos" }}{{ $_ := set $repos $slug $doc.contentRepos }}{{ end -}}
{{- end -}}
{{- dict "gatewayTenants" $gw "roster" $roster "realms" $realms "contentRepos" $repos "mcpTenants" $mcp | toJson -}}
{{- end -}}
