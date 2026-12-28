#!/usr/bin/env bash
# Spoke documents (spoke project workflow PRD D16, plan C24): `documents.provider` (gdrive | sharepoint | repo | none)
# and `documents.location` reach compose-config as ENVIRONMENT.md builtins (DOCUMENTS_PROVIDER, DOCUMENTS_LOCATION),
# and the provider selects which governed document server the per-persona MCP clients see (policy render):
# gdrive -> `gdrive-<persona>` entries, sharepoint -> `sharepoint-<persona>`, repo and none -> neither (repo documents are
# markdown files written through coding-runner PRs, no MCP server). mcp-sharepoint itself is unchanged.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
assert_grep '"DOCUMENTS_PROVIDER": "none"' "$out" "no document system by default"
assert_grep '"DOCUMENTS_LOCATION": "\(not configured\)"' "$out" "location placeholder when unset"

render --set documents.provider=gdrive --set documents.location=https://drive.google.com/drive/folders/1AbC_dEf-9 > "$out"
assert_grep '"DOCUMENTS_PROVIDER": "gdrive"' "$out" "gdrive provider rendered"
assert_grep '"DOCUMENTS_LOCATION": "https://drive.google.com/drive/folders/1AbC_dEf-9"' "$out" "Drive folder link rendered"

render --set documents.provider=sharepoint --set documents.location=https://example.sharepoint.com/sites/ops > "$out"
assert_grep '"DOCUMENTS_PROVIDER": "sharepoint"' "$out" "sharepoint provider rendered"

render --set documents.provider=repo --set documents.location=https://github.com/example-org/platform/tree/main/docs > "$out"
assert_grep '"DOCUMENTS_PROVIDER": "repo"' "$out" "repo provider rendered"
assert_grep '"DOCUMENTS_LOCATION": "https://github.com/example-org/platform/tree/main/docs"' "$out" "repo folder URL rendered"

# Persona MCP clients: the provider adds its server to gateway.mcpPersonaClients.servers (no duplicates, nothing else).
for provider in gdrive sharepoint repo none; do
  render --set documents.provider=$provider --set gateway.mcpPersonaClients.enabled=true \
    --set 'gateway.mcpPersonaClients.personas[0]=sophia-marketing' --set 'gateway.mcpPersonaClients.personas[1]=main' > "$out"
  extract_base_config "$out" "$cfg"
  python3 - "$cfg" "$provider" <<'PY'
import sys, json
c = json.load(open(sys.argv[1])); provider = sys.argv[2]; srv = c["mcp"]["servers"]
personas = ["sophia-marketing", "main"]
for p in personas:
    assert f"planka-{p}" in srv, "planka entries stay"
    for s in ("gdrive", "sharepoint"):
        present = f"{s}-{p}" in srv
        assert present == (s == provider), f"provider={provider}: {s}-{p} present={present}"
        if present:
            e = srv[f"{s}-{p}"]
            assert e["url"].endswith(f"/mcp/{s}"), e
            assert e["headers"] == {"X-Axle-Persona": p}, e
doc_entries = [k for k in srv if k.startswith("gdrive-") or k.startswith("sharepoint-")]
assert len(doc_entries) == (0 if provider in ("none", "repo") else len(personas)), doc_entries
assert not any(k.startswith("repo-") for k in srv), "repo is not an MCP server"
print(f"provider={provider}: persona clients see {doc_entries or 'no document server'}")
PY
done

# Listing the server explicitly as well does not duplicate it; the provider never removes an explicit server.
render --set documents.provider=gdrive --set gateway.mcpPersonaClients.enabled=true \
  --set 'gateway.mcpPersonaClients.personas[0]=main' --set 'gateway.mcpPersonaClients.servers[0]=planka' --set 'gateway.mcpPersonaClients.servers[1]=gdrive' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import sys, json
c = json.load(open(sys.argv[1])); srv = c["mcp"]["servers"]
assert sorted(k for k in srv if k.endswith("-main")) == ["gdrive-main", "planka-main"], sorted(srv)
print("explicit server list + provider: one entry each")
PY

# Schema guards.
! render --set documents.provider=dropbox >/dev/null 2>&1 || fail "schema accepted an unknown documents.provider"
! render --set documents.location=not-a-url >/dev/null 2>&1 || fail "schema accepted a non-https documents.location"
! render --set documents.rogue=1 >/dev/null 2>&1 || fail "schema accepted an unknown documents key"
pass
