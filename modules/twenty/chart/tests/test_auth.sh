#!/usr/bin/env bash
# Sign-in methods (twenty.auth): password default, Google/Microsoft env, optional auth Secret, IdP egress.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); render > "$out"
# Defaults: password on, providers off, no auth Secret or key reference, no IdP egress on the server.
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "no auth ExternalSecret while every provider is off"
assert_not_grep 'module-twenty-auth' "$out" "no reference to the auth Secret while providers are off"
assert_not_grep 'TWENTY_(GOOGLE|MICROSOFT)_CLIENT' "$out" "no provider key while providers are off"
assert_not_grep 'AUTH_(GOOGLE|MICROSOFT)_CALLBACK_URL' "$out" "no callback URL while providers are off"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "twenty"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["AUTH_PASSWORD_ENABLED"] == "true" and env["AUTH_GOOGLE_ENABLED"] == "false" and env["AUTH_MICROSOFT_ENABLED"] == "false", env
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-twenty-server-egress"][0]
cidrs = [b["ipBlock"]["cidr"] for r in np["spec"]["egress"] for b in r["to"] if "ipBlock" in b]
assert "199.36.153.4/30" not in cidrs and not any(c.startswith("20.190.") for c in cidrs), cidrs
print("defaults ok")
PY
# Google on: env + callback from the module hostname, keys from tenant--<slug>--TWENTY_GOOGLE_*, googleapis egress.
render --set twenty.auth.google.enabled=true > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "auth ExternalSecret with Google on"
assert_grep 'key: tenant--alpha--TWENTY_GOOGLE_CLIENT_ID' "$out" "Google client id remoteRef"
assert_grep 'key: tenant--alpha--TWENTY_GOOGLE_CLIENT_SECRET' "$out" "Google client secret remoteRef"
assert_not_grep 'TWENTY_MICROSOFT_CLIENT' "$out" "Microsoft keys stay out while only Google is on"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-twenty-auth"][0]
assert es["spec"]["target"]["deletionPolicy"] == "Delete" and es["spec"]["secretStoreRef"]["name"] == "gcp-secret-manager", es["spec"]
assert [d["secretKey"] for d in es["spec"]["data"]] == ["TWENTY_GOOGLE_CLIENT_ID", "TWENTY_GOOGLE_CLIENT_SECRET"]
for name in ("twenty", "worker"):
    dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "twenty"][0]
    env = {e["name"]: e for e in [c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == name][0]["env"]}
    assert env["AUTH_GOOGLE_ENABLED"]["value"] == "true", name
    assert env["AUTH_GOOGLE_CALLBACK_URL"]["value"] == "https://crm.alpha.spokes.example.com/auth/google/redirect", env["AUTH_GOOGLE_CALLBACK_URL"]
    ref = env["AUTH_GOOGLE_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]
    assert ref == {"name": "module-twenty-auth", "key": "TWENTY_GOOGLE_CLIENT_SECRET"}, ref
    assert "AUTH_MICROSOFT_CALLBACK_URL" not in env, name
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-twenty-server-egress"][0]
rules = [(sorted(b["ipBlock"]["cidr"] for b in r["to"] if "ipBlock" in b), sorted(p["port"] for p in r["ports"])) for r in np["spec"]["egress"]]
assert (["199.36.153.4/30"], [443]) in rules, rules
assert not any(c.startswith("20.190.") for cs, _ in rules for c in cs), rules
print("google ok")
PY
# Microsoft on with an explicit callback: Entra egress, common endpoint (no tenant id env).
render --set twenty.auth.microsoft.enabled=true --set twenty.auth.microsoft.callbackUrl=https://crm.example.org/auth/microsoft/redirect > "$out"
assert_grep 'key: tenant--alpha--TWENTY_MICROSOFT_CLIENT_ID' "$out" "Microsoft client id remoteRef"
assert_grep 'value: "https://crm.example.org/auth/microsoft/redirect"' "$out" "explicit Microsoft callback"
assert_grep 'cidr: 20.190.128.0/18' "$out" "Entra egress"
assert_not_grep 'cidr: 199.36.153.4/30\s*$' <(sed -n '/name: module-twenty-server-egress/,/^---/p' "$out") "no googleapis server egress while only Microsoft is on"
assert_not_grep 'TWENTY_GOOGLE_CLIENT' "$out" "Google keys stay out while only Microsoft is on"
assert_not_grep 'AUTH_MICROSOFT_TENANT_ID' "$out" "Twenty (v2.12-v2.73) hard-codes the common endpoint"
# Microsoft on with defaults: AUTH_MICROSOFT_APIS_CALLBACK_URL (Twenty v2.15-v2.73 refuses to boot without it) from the
# module hostname on server, worker and the migration hook; no APIs callback while Microsoft is off.
assert_not_grep 'AUTH_MICROSOFT_APIS_CALLBACK_URL' <(render) "no APIs callback while Microsoft is off"
render --set twenty.auth.microsoft.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
want = "https://crm.alpha.spokes.example.com/auth/microsoft-apis/get-access-token"
seen = 0
for d in docs:
    if d["kind"] not in ("Deployment", "Job"):
        continue
    for c in d["spec"]["template"]["spec"]["containers"]:
        env = [e for e in c.get("env") or [] if e["name"] == "AUTH_MICROSOFT_ENABLED"]
        if not env:
            continue
        apis = [e for e in c["env"] if e["name"] == "AUTH_MICROSOFT_APIS_CALLBACK_URL"]
        assert len(apis) == 1 and apis[0]["value"] == want, (d["metadata"]["name"], apis)
        seen += 1
assert seen >= 2, seen
print("microsoft apis callback default ok")
PY
render --set twenty.auth.microsoft.enabled=true --set twenty.auth.microsoft.apisCallbackUrl=https://crm.example.org/auth/microsoft-apis/get-access-token > "$out"
assert_grep 'value: "https://crm.example.org/auth/microsoft-apis/get-access-token"' "$out" "explicit Microsoft APIs callback"
# A spoke that pinned the APIs callback in twenty.extraEnv (the first Microsoft spokes) keeps one entry.
render --set twenty.auth.microsoft.enabled=true --set 'twenty.extraEnv[0].name=AUTH_MICROSOFT_APIS_CALLBACK_URL' \
  --set 'twenty.extraEnv[0].value=https://pinned.example.org/auth/microsoft-apis/get-access-token' > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "twenty"][0]
apis = [e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if e["name"] == "AUTH_MICROSOFT_APIS_CALLBACK_URL"]
assert apis == [{"name": "AUTH_MICROSOFT_APIS_CALLBACK_URL", "value": "https://pinned.example.org/auth/microsoft-apis/get-access-token"}], apis
print("extraEnv APIs callback wins, no duplicate")
PY
# Misplaced sign-in settings fail the render: top-level auth.<provider>, unknown keys under twenty.auth.
if err=$(render --set auth.microsoft.enabled=true 2>&1); then fail "top-level auth.microsoft rendered"; fi
grep -q 'belong under twenty.auth.microsoft' <<<"$err" || fail "top-level auth.microsoft error message: $err"
if render --set twenty.auth.microsoft.clientID=X >/dev/null 2>&1; then fail "schema accepted twenty.auth.microsoft.clientID"; fi
if render --set twenty.auth.azure.enabled=true >/dev/null 2>&1; then fail "schema accepted twenty.auth.azure"; fi
# Password off is allowed once a provider is on (the gate stays oauth2-proxy either way).
render --set twenty.auth.google.enabled=true --set twenty.auth.password.enabled=false > "$out"
grep -A1 'name: AUTH_PASSWORD_ENABLED' "$out" | grep -q 'value: "false"' || fail "AUTH_PASSWORD_ENABLED not propagated"
# Both on: one ExternalSecret carries all four keys.
render --set twenty.auth.google.enabled=true --set twenty.auth.microsoft.enabled=true > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "one auth ExternalSecret for both providers"
assert_eq "$(grep -cE 'secretKey: TWENTY_(GOOGLE|MICROSOFT)_CLIENT_(ID|SECRET)$' "$out")" 4 "four provider keys"
rm -f "$out"
pass
