#!/usr/bin/env bash
# Flag off matches a render with no registration. Flag on, after moving a
# qualifying spoke into a registration, matches the inline render byte for byte.
source "$(dirname "$0")/lib.sh"
skip_without_helm

REPO="$(cd "${CHART_DIR}/../.." && pwd)"
work=$(mktemp -d)
PUB=$'-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqaff4WwR5q1uo+18+k7lm+huZVtWKcRog/m3KwNOG0I=\n-----END PUBLIC KEY-----'
IMG=registry.example.com/axle/mcp@sha256:0000000000000000000000000000000000000000000000000000000000000000

python3 - "$work" <<PY
import sys
from pathlib import Path
sys.path.insert(0, "${REPO}/tools/fleet")
sys.path.insert(0, "${REPO}/fleet-template/ci")
from fleetlib.hub_registration import apply_documents, split_spoke
import yaml

pub = """${PUB}"""
img = "${IMG}"
inline = {
    "gcp": {"projectId": "example-project", "cluster": {"name": "example-cluster", "location": "example-region"}},
    "domain": "example.test",
    "governedGateway": {
        "enabled": True,
        "serviceAccount": {"gsaEmail": "governed-gateway@example-project.iam.gserviceaccount.com"},
        "signing": {"enabled": True, "publicKey": pub},
        "tenants": {
            "example": {
                "policySet": "default",
                "servers": ["planka"],
                "personas": ["main"],
                "rateLimitPerMinute": 120,
            }
        },
    },
    "mcp": {
        "servers": {
            "planka": {
                "enabled": True,
                "image": img,
                "gsaEmail": "mcp-planka@example-project.iam.gserviceaccount.com",
                "tenants": ["example"],
            }
        }
    },
    "controlApi": {
        "tenants": [{
            "slug": "example",
            "displayName": "Example",
            "profile": "standard",
            "packName": "spoke-base",
            "packVersion": "0.1.0",
        }]
    },
    "keycloak": {
        "realmBootstrap": {
            "tenantRealms": [{
                "slug": "example",
                "displayName": "Example",
                "clients": [{
                    "clientId": "planka",
                    "redirectUris": ["https://boards.example.test/*"],
                    "webOrigins": ["https://boards.example.test"],
                }],
            }]
        }
    },
    "runners": {
        "tenantContentRepos": {
            "example": [{
                "repo": "example-org/example-content",
                "paths": ["wiki/**"],
                "ops": ["write"],
                "wikiReviewer": "product-lead",
            }]
        }
    },
}
stripped, doc = split_spoke(inline, "example")
assert apply_documents(stripped, [doc]) == inline
out = Path(sys.argv[1])
def dump(path, data):
    path.write_text(yaml.safe_dump(data, sort_keys=False))
dump(out / "inline.yaml", inline)
dump(out / "stripped.yaml", stripped)
dump(out / "registration.yaml", {
    "hubRegistration": {"enabled": True, "documents": {"example": doc}},
})
dump(out / "ignored.yaml", {
    "hubRegistration": {
        "enabled": False,
        "documents": {
            "example": {
                "slug": "example",
                "gateway": {"policySet": "default", "servers": ["serpapi"], "personas": ["other"]},
            }
        },
    }
})
PY

inline=$(mktemp)
stripped=$(mktemp)
render -f "$work/inline.yaml" > "$inline"
render -f "$work/stripped.yaml" -f "$work/registration.yaml" > "$stripped"
if ! cmp -s "$inline" "$stripped"; then
  diff -u "$inline" "$stripped" | head -n 120 >&2
  fail "registration render differs from the inline render"
fi

ignored=$(mktemp)
render -f "$work/inline.yaml" -f "$work/ignored.yaml" > "$ignored"
cmp -s "$inline" "$ignored" || fail "flag off must ignore registration documents"

# The roster ConfigMap and RUNNER_TENANT_REPOS live in the control-api templates.
api=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
)
api_inline=$(mktemp)
api_reg=$(mktemp)
render -f "$work/inline.yaml" "${api[@]}" > "$api_inline"
render -f "$work/stripped.yaml" -f "$work/registration.yaml" "${api[@]}" > "$api_reg"
if ! cmp -s "$api_inline" "$api_reg"; then
  diff -u "$api_inline" "$api_reg" | head -n 120 >&2
  fail "control-api roster or content repos differ after registration"
fi

if render -f "$work/stripped.yaml" --set hubRegistration.enabled=true \
  --set 'hubRegistration.documents.example.slug=example' \
  --set 'hubRegistration.documents.example.gateway.policySet=default' \
  --set 'hubRegistration.documents.example.gateway.servers[0]=gmail' \
  >"$work/bad.yaml" 2>"$work/bad.err"; then
  fail "a business MCP server must fail the render"
fi
grep -q 'must be one of' "$work/bad.err" || fail "the render error should reject the server ($(cat "$work/bad.err"))"

if render -f "$work/stripped.yaml" --set hubRegistration.enabled=true \
  --set 'hubRegistration.documents.example.slug=example' \
  --set 'hubRegistration.documents.example.contentRepos[0].repo=example-org/example-site' \
  --set 'hubRegistration.documents.example.contentRepos[0].paths[0]=site/**' \
  --set 'hubRegistration.documents.example.contentRepos[0].ops[0]=write' \
  --set 'hubRegistration.documents.example.contentRepos[0].wikiReviewer=product-lead' \
  >"$work/bad-wiki.yaml" 2>"$work/bad-wiki.err"; then
  fail "wikiReviewer on non-wiki paths must fail the render"
fi
grep -q 'requires paths to allow wiki/\*\*' "$work/bad-wiki.err" || fail "the render error should reject wikiReviewer on non-wiki paths ($(cat "$work/bad-wiki.err"))"

# #2165: spoke registration with pulse client renders pulseUrl; without pulse client renders pulseEnabled: false.
pulse_reg="$work/pulse-reg-rendered.yaml"
cat >"$work/pulse-reg.yaml" <<YAML
hubRegistration:
  enabled: true
  documents:
    example:
      slug: example
      profile: standard
      realm:
        clients:
          - clientId: pulse
            webOrigins:
              - https://example-pulse.example.test
            redirectUris:
              - https://example-pulse.example.test/*
    nopulse:
      slug: nopulse
      profile: lite
      realm:
        clients:
          - clientId: control-api
YAML
render -f "$work/stripped.yaml" -f "$work/pulse-reg.yaml" "${api[@]}" > "$pulse_reg"
python3 - "$pulse_reg" <<'PY' || fail "roster pulseUrl/pulseEnabled check failed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-roster")
roster = {t["slug"]: t for t in yaml.safe_load(cm["data"]["roster.yaml"])["tenants"]}
assert roster["example"]["pulseUrl"] == "https://example-pulse.example.test", roster["example"]
assert roster["example"]["pulseEnabled"] is True, roster["example"]
assert roster["nopulse"]["pulseEnabled"] is False, roster["nopulse"]
assert "pulseUrl" not in roster["nopulse"], roster["nopulse"]
PY

# #2207: a spoke realm registration without explicit identityProviders includes the platform Google IdP
# when keycloak.realmBootstrap.identityProviderCredentials.google.secretName is set, and omits it when
# identityProviders is explicitly [] or the Google credential secretName is empty.
python3 - "$stripped" <<'PY'
import json, sys, yaml

def get_realm(rendered_yaml, slug):
    for d in yaml.safe_load_all(rendered_yaml):
        if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}):
            realms = json.loads(d["data"]["realms.json"])["tenantRealms"]
            return next(r for r in realms if r.get("slug") == slug)
    raise AssertionError("realms.json not found")

r = get_realm(open(sys.argv[1]).read(), "example")
idps = r.get("identityProviders") or []
assert len(idps) == 1 and idps[0]["providerId"] == "google" and idps[0]["alias"] == "google" and idps[0]["enabled"] is True, r
PY

no_idp_reg=$(mktemp)
python3 - "$work/registration.yaml" "$work/registration-empty-idp.yaml" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1]))
doc["hubRegistration"]["documents"]["example"]["realm"]["identityProviders"] = []
open(sys.argv[2], "w").write(yaml.safe_dump(doc, sort_keys=False))
PY
render -f "$work/stripped.yaml" -f "$work/registration-empty-idp.yaml" > "$no_idp_reg"
python3 - "$no_idp_reg" <<'PY'
import json, sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}):
        realms = json.loads(d["data"]["realms.json"])["tenantRealms"]
        r = next(x for x in realms if x.get("slug") == "example")
        assert "identityProviders" not in r, f"explicit empty identityProviders should stay empty: {r}"
        break
else:
    raise AssertionError("realms.json not found")
PY

no_google_secret=$(mktemp)
render -f "$work/stripped.yaml" -f "$work/registration.yaml" \
  --set 'keycloak.realmBootstrap.identityProviderCredentials.google=null' > "$no_google_secret"
python3 - "$no_google_secret" <<'PY'
import json, sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}):
        realms = json.loads(d["data"]["realms.json"])["tenantRealms"]
        r = next(x for x in realms if x.get("slug") == "example")
        assert "identityProviders" not in r, f"empty google.secretName must not inject google IdP: {r}"
        break
else:
    raise AssertionError("realms.json not found")
PY
rm -f "$no_idp_reg" "$no_google_secret"

# Core agent roster declared in hubRegistration.documents.<slug>.agents renders into
# control-api-roster ConfigMap with derived personas, and split_spoke/apply_documents
# round-trips byte-identically with agents present.
python3 - "$work" <<PY
import sys
from pathlib import Path
sys.path.insert(0, "${REPO}/tools/fleet")
sys.path.insert(0, "${REPO}/fleet-template/ci")
from fleetlib.hub_registration import apply_documents, split_spoke
import yaml

pub = """${PUB}"""
img = "${IMG}"
agents = [
    {
        "id": "main",
        "role": "Primary Assistant",
        "tools": ["read", "write"],
        "model": "litellm/default",
        "skills": ["docs"],
    },
    {
        "id": "reviewer",
        "role": "Code Reviewer",
        "tools": {"allow": ["read"], "deny": ["exec"]},
        "model": {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]},
    },
]
inline = {
    "gcp": {"projectId": "example-project", "cluster": {"name": "example-cluster", "location": "example-region"}},
    "domain": "example.test",
    "governedGateway": {
        "enabled": True,
        "serviceAccount": {"gsaEmail": "governed-gateway@example-project.iam.gserviceaccount.com"},
        "signing": {"enabled": True, "publicKey": pub},
        "tenants": {
            "example": {
                "policySet": "default",
                "servers": ["planka"],
                "personas": ["main", "reviewer"],
                "rateLimitPerMinute": 120,
            }
        },
    },
    "mcp": {
        "servers": {
            "planka": {
                "enabled": True,
                "image": img,
                "gsaEmail": "mcp-planka@example-project.iam.gserviceaccount.com",
                "tenants": ["example"],
            }
        }
    },
    "controlApi": {
        "tenants": [{
            "slug": "example",
            "displayName": "Example",
            "profile": "standard",
            "packName": "spoke-base",
            "packVersion": "0.1.0",
            "agents": agents,
        }]
    },
}
stripped, doc = split_spoke(inline, "example")
assert doc["agents"] == agents, doc
assert apply_documents(stripped, [doc]) == inline
out = Path(sys.argv[1])
(out / "agents-inline.yaml").write_text(yaml.safe_dump(inline, sort_keys=False))
(out / "agents-stripped.yaml").write_text(yaml.safe_dump(stripped, sort_keys=False))
(out / "agents-reg.yaml").write_text(yaml.safe_dump({
    "hubRegistration": {"enabled": True, "documents": {"example": doc}},
}, sort_keys=False))
doc_no_personas = dict(doc, gateway={"policySet": "default", "servers": ["planka"]})
(out / "agents-reg-derived.yaml").write_text(yaml.safe_dump({
    "hubRegistration": {"enabled": True, "documents": {"example": doc_no_personas}},
}, sort_keys=False))
PY
agents_inline=$(mktemp)
agents_reg=$(mktemp)
agents_derived=$(mktemp)
render -f "$work/agents-inline.yaml" "${api[@]}" > "$agents_inline"
render -f "$work/agents-stripped.yaml" -f "$work/agents-reg.yaml" "${api[@]}" > "$agents_reg"
if ! cmp -s "$agents_inline" "$agents_reg"; then
  diff -u "$agents_inline" "$agents_reg" | head -n 120 >&2
  fail "control-api roster render with agents differs between inline and registration"
fi
render -f "$work/agents-stripped.yaml" -f "$work/agents-reg-derived.yaml" "${api[@]}" > "$agents_derived"
python3 - "$agents_derived" <<'PY' || fail "control-api-roster agents/personas assertion failed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-roster")
roster = {t["slug"]: t for t in yaml.safe_load(cm["data"]["roster.yaml"])["tenants"]}
row = roster["example"]
assert row["personas"] == ["main", "reviewer"], row
assert row["agents"] == [
    {
        "id": "main",
        "role": "Primary Assistant",
        "tools": ["read", "write"],
        "model": "litellm/default",
        "skills": ["docs"],
    },
    {
        "id": "reviewer",
        "role": "Code Reviewer",
        "tools": {"allow": ["read"], "deny": ["exec"]},
        "model": {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]},
    },
], row
PY
rm -f "$agents_inline" "$agents_reg" "$agents_derived"
pass
