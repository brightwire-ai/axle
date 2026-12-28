#!/usr/bin/env bash
# Gateway browser (gateway.browser): a headless Chromium container in the gateway pod that OpenClaw's
# browser tool attaches to over loopback CDP, with page loads through the tenant egress proxy's browse
# port. Off unless the tenant proxy is on and images.browser is pinned. webAccess defaults to
# allowlist (no bare `http_access allow browse_port`). open is an explicit opt-in. browseAllowlist
# adds exact hosts on the browse port only.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
img=registry.example.com/axle/browser@sha256:1111111111111111111111111111111111111111111111111111111111111111
cat > "$tmp/v.yaml" <<YAML
tenant: {hostname: example.test}
egress:
  allowlist:
    - class: microsoft-teams
      hosts: [.botframework.com]
YAML

check() { # <rendered> <expect on|off> [webAccess]
  python3 - "$@" <<'PY'
import sys, json, yaml
path, want = sys.argv[1], sys.argv[2]
access = sys.argv[3] if len(sys.argv) > 3 else "open"
docs = [d for d in yaml.safe_load_all(open(path)) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
names = [c["name"] for c in pod["containers"]]
if want == "off":
    assert cfg["browser"] == {"enabled": False}, cfg["browser"]
    assert "browser" not in cfg["plugins"]["allow"] and "browser" not in cfg["plugins"]["entries"]
    assert "browser" not in names, names
    px = by.get(("ConfigMap", "egress-proxy"))
    assert px is None or "browse" not in px["data"]["squid.conf"]
    sys.exit(0)
b = cfg["browser"]
assert b["enabled"] is True and b["defaultProfile"] == "openclaw" and b["evaluateEnabled"] is True
assert b["profiles"] == {"openclaw": {"cdpUrl": "http://127.0.0.1:9222", "attachOnly": True}}, b["profiles"]
assert "ssrfPolicy" not in b, "SSRF policy must stay strict (no private-network allowance)"
assert "browser" in cfg["plugins"]["allow"] and cfg["plugins"]["entries"]["browser"] == {"enabled": True}
c = next(c for c in pod["containers"] if c["name"] == "browser")
assert "@sha256:" in c["image"]
hook = c.get("lifecycle", {}).get("preStop", {}).get("exec", {}).get("command", [])
assert hook and "/dev/tcp/127.0.0.1/3737" in hook[-1], "browser preStop must wait on the gateway port (rollout mid-turn)"
env = {e["name"]: e["value"] for e in c["env"]}
ns = by[("Service", "egress-proxy")]["metadata"]["namespace"]
assert env["BROWSER_PROXY_SERVER"] == f"http://egress-proxy.{ns}.svc.cluster.local:3129", env
assert env["BROWSER_CDP_PORT"] == "9222"
assert "ports" not in c, "DevTools must not be exposed on the pod IP"
sc = c["securityContext"]
assert sc["readOnlyRootFilesystem"] and not sc["allowPrivilegeEscalation"] and sc["runAsNonRoot"] and sc["capabilities"]["drop"] == ["ALL"]
assert set(c["resources"]["limits"]) >= {"cpu", "memory"}, "limits required by admission"
assert c["livenessProbe"]["exec"]["command"][-1] == "exec 3<>/dev/tcp/127.0.0.1/9222"
vols = {v["name"]: v for v in pod["volumes"]}
assert vols["browser-shm"]["emptyDir"]["medium"] == "Memory" and "sizeLimit" in vols["browser-tmp"]["emptyDir"]
assert {m["mountPath"] for m in c["volumeMounts"]} == {"/tmp", "/dev/shm"}
conf = by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"]
lines = conf.splitlines()
assert "http_port 3129 name=browse" in [l.strip() for l in lines]
svc = {p["name"]: p["port"] for p in by[("Service", "egress-proxy")]["spec"]["ports"]}
assert svc == {"proxy": 3128, "browse": 3129}, svc
ing = by[("NetworkPolicy", "egress-proxy-ingress")]["spec"]["ingress"][0]
assert sorted(p["port"] for p in ing["ports"]) == [3128, 3129]
gw = by[("NetworkPolicy", "gateway-egress")]["spec"]["egress"]
assert any(3129 in [p["port"] for p in r.get("ports", [])] for r in gw), "gateway pod must reach the browse port"
body = [l.strip() for l in lines]
deny = body.index("http_access deny denied_dst")
if access == "open":
    allow = body.index("http_access allow browse_port")
    assert deny < allow, "private ranges must be refused before the browse port is opened"
    assert body.index("http_access deny CONNECT !ssl_ports") < allow and body.index("http_access deny !safe_ports") < allow
else:
    assert "http_access allow browse_port" not in body, "allowlist mode must not open the browse port"
assert body[-1] == "http_access deny all"
PY
}

render -f "$tmp/v.yaml" > "$tmp/r.yaml"; check "$tmp/r.yaml" off                                   # proxy off
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true > "$tmp/r.yaml"; check "$tmp/r.yaml" off    # no image
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img --set gateway.browser.enabled=false > "$tmp/r.yaml"; check "$tmp/r.yaml" off
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img > "$tmp/r.yaml"; check "$tmp/r.yaml" on allowlist
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img --set gateway.browser.webAccess=allowlist > "$tmp/r.yaml"; check "$tmp/r.yaml" on allowlist
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img --set gateway.browser.webAccess=open > "$tmp/r.yaml"; check "$tmp/r.yaml" on open
# MS11 hub-admin Pulse render: in allowlist mode the browse port also admits this tenant's own Pulse host (only it,
# after the private-range denies); open mode needs no extra rule; without Pulse nothing changes.
pulse_acl() { # <rendered> <expect own_pulse yes|no>
  python3 - "$@" <<'PY'
import sys, yaml
path, want = sys.argv[1], sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(path)) if d]
conf = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "egress-proxy")["data"]["squid.conf"]
body = [l.strip() for l in conf.splitlines()]
if want == "no":
    assert not any("own_pulse" in l for l in body), conf
    sys.exit(0)
assert "acl own_pulse dstdomain acme-pulse.example.test" in body, conf
allow = body.index("http_access allow browse_port own_pulse")
assert body.index("http_access deny denied_dst") < allow < body.index("http_access deny all"), conf
assert "http_access allow browse_port" not in body, "allowlist mode still does not open the browse port"
PY
}
pulse_on=(--set pulse.enabled=true --set pulse.hostname=acme-pulse.example.test)
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img --set gateway.browser.webAccess=allowlist "${pulse_on[@]}" > "$tmp/r.yaml"; pulse_acl "$tmp/r.yaml" yes || fail "allowlist browse port reaches own Pulse"
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img "${pulse_on[@]}" > "$tmp/r.yaml"; pulse_acl "$tmp/r.yaml" yes || fail "default allowlist browse port reaches own Pulse"
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img --set gateway.browser.webAccess=open "${pulse_on[@]}" > "$tmp/r.yaml"; pulse_acl "$tmp/r.yaml" no || fail "open mode needs no own_pulse rule"
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img --set gateway.browser.webAccess=allowlist > "$tmp/r.yaml"; pulse_acl "$tmp/r.yaml" no || fail "no Pulse, no own_pulse rule"
# browseAllowlist is admitted on the browse port only. It does not join egress.allowlist, so the
# gateway proxy port (3128) still ends at `http_access allow allowlist`.
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser=$img \
  --set gateway.browser.webAccess=allowlist \
  --set gateway.browser.browseAllowlist[0]=example.com \
  --set gateway.browser.browseAllowlist[1]=docs.example.com \
  "${pulse_on[@]}" > "$tmp/r.yaml"
python3 - "$tmp/r.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
conf = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "egress-proxy")["data"]["squid.conf"]
body = [l.strip() for l in conf.splitlines() if l.strip()]
allow = [l.split()[-1] for l in body if l.startswith("acl allowlist dstdomain")]
assert allow == [".botframework.com"], allow
assert "acl browse_extra dstdomain example.com" in body, conf
assert "acl browse_extra dstdomain docs.example.com" in body, conf
extra = body.index("http_access allow browse_port browse_extra")
assert body.index("http_access deny denied_dst") < extra < body.index("http_access deny all"), conf
assert "http_access allow browse_port" not in body, "browseAllowlist must not open the browse port"
assert "http_access allow browse_extra" not in body, "browse extra hosts must require the browse port"
assert "http_access allow browse_port own_pulse" in body
assert not any(l.startswith("http_access allow") and "example.com" in l and "browse_port" not in l for l in body), conf
print("browseAllowlist is browse-port only")
PY
for bad in '*.example.com' '.example.com' '1.2.3.4' 'https://example.com' 'localhost' 'example.com:443'; do
  if render -f "$tmp/v.yaml" --set egress.proxy.enabled=true --set "gateway.browser.browseAllowlist[0]=$bad" >/dev/null 2>"$tmp/err"; then
    fail "browseAllowlist '$bad' must be refused"
  fi
  grep -q browseAllowlist "$tmp/err" || fail "unexpected error for browseAllowlist '$bad': $(cat "$tmp/err")"
done
if render -f "$tmp/v.yaml" --set images.browser=registry.example.com/axle/browser:latest >/dev/null 2>"$tmp/err"; then fail "unpinned browser image accepted"; fi
if render -f "$tmp/v.yaml" --set gateway.browser.webAccess=everything >/dev/null 2>"$tmp/err"; then fail "unknown webAccess accepted"; fi
# WR16 agent preview path. The browser container goes direct (not through Squid, which refuses private
# addresses) to this namespace's Services, loopback stays proxied; gateway-egress gains one rule to pods
# labelled axle.dev/agent-reachable="true" in this namespace (any TCP port) only while the browser runs;
# the Squid allowlist is unchanged. With the site module on (dev target, agent-reachable), openclaw.json
# admits exactly the dev nginx host in the browser SSRF policy and ENVIRONMENT.md's Website line names it.
preview() { # <rendered> <browser on|off> <site url|-> [bypass]
  python3 - "$@" <<'PY'
import sys, json, yaml
path, browser, url = sys.argv[1], sys.argv[2], sys.argv[3]
docs = [d for d in yaml.safe_load_all(open(path)) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
ns = by[("Deployment", "gateway")]["metadata"]["namespace"]
bypass = sys.argv[4] if len(sys.argv) > 4 else f"*.{ns}.svc.cluster.local"
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
gw = by[("NetworkPolicy", "gateway-egress")]["spec"]["egress"]
rule = {"to": [{"podSelector": {"matchLabels": {"axle.dev/agent-reachable": "true"}}}], "ports": [{"protocol": "TCP"}]}
agent_rules = [r for r in gw if any("axle.dev/agent-reachable" in t.get("podSelector", {}).get("matchLabels", {}) for t in r.get("to", []))]
cc = next(c for c in pod["initContainers"] if c["name"] == "compose-config")["args"][0]
host = url.split("/")[2].split(":")[0] if url != "-" else None
assert f'"SITE_PREVIEW_URL": {json.dumps("" if url == "-" else url)}' in cc, "SITE_PREVIEW_URL builtin"
sidecar_env = {e["name"]: e.get("value") for e in next(c for c in pod["containers"] + pod.get("initContainers", []) if c["name"] == "sidecar")["env"]}
if browser == "off":
    assert agent_rules == [], "no agent-reachable egress without the browser"
    assert cfg["browser"] == {"enabled": False}
    assert "AXLE_BROWSER_CDP_URL" not in sidecar_env, "no render endpoint without the browser"
    sys.exit(0)
assert agent_rules == [rule], agent_rules
c = next(c for c in pod["containers"] if c["name"] == "browser")
env = {e["name"]: e["value"] for e in c["env"]}
assert env["BROWSER_EXTRA_ARGS"] == f"--proxy-bypass-list={bypass};<-loopback>", env
# The sidecar renders pages for the Control API's site render tool over the same DevTools endpoint.
assert sidecar_env["AXLE_BROWSER_CDP_URL"] == f"http://127.0.0.1:{env['BROWSER_CDP_PORT']}", sidecar_env.get("AXLE_BROWSER_CDP_URL")
b = cfg["browser"]
if host:
    assert b["ssrfPolicy"] == {"allowedHostnames": [host]}, b.get("ssrfPolicy")
else:
    assert "ssrfPolicy" not in b, "SSRF policy stays strict without the site preview"
PY
}
squid() { python3 -c "import sys,yaml; print([d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d['kind']=='ConfigMap' and d['metadata']['name']=='egress-proxy'][0]['data']['squid.conf'])" "$1"; }
on=(-f "$tmp/v.yaml" --set egress.proxy.enabled=true --set images.browser="$img")
site_url() { echo "http://site-dev-nginx.$1.svc.cluster.local:${2:-8080}/"; }
ns=$(render "${on[@]}" | python3 -c "import sys,yaml; print([d for d in yaml.safe_load_all(sys.stdin) if d and d['kind']=='Deployment' and d['metadata']['name']=='gateway'][0]['metadata']['namespace'])")
render "${on[@]}" > "$tmp/r.yaml"; preview "$tmp/r.yaml" on - || fail "browser on, no site module"
squid "$tmp/r.yaml" > "$tmp/squid.base"
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true > "$tmp/r.yaml"; preview "$tmp/r.yaml" off - || fail "browser off"
cat > "$tmp/site.yaml" <<YAML
modules:
  - name: planka
    enabled: true
  - name: site
    enabled: true
    values:
      site: {bucket: example-docs}
YAML
render "${on[@]}" -f "$tmp/site.yaml" > "$tmp/r.yaml"; preview "$tmp/r.yaml" on "$(site_url "$ns")" || fail "site module (list form)"
squid "$tmp/r.yaml" > "$tmp/squid.site"
cmp -s "$tmp/squid.base" "$tmp/squid.site" || fail "public allowlist must not change with the site preview"
! grep -q 'svc.cluster.local' "$tmp/squid.site" || fail "no cluster names in the Squid allowlist"
render -f "$tmp/v.yaml" --set egress.proxy.enabled=true -f "$tmp/site.yaml" > "$tmp/r.yaml"; preview "$tmp/r.yaml" off "$(site_url "$ns")" || fail "site module, browser off"
render "${on[@]}" --set modules.site.enabled=true > "$tmp/r.yaml"; preview "$tmp/r.yaml" on "$(site_url "$ns")" || fail "site module (map form)"
render "${on[@]}" --set modules.site.enabled=false > "$tmp/r.yaml"; preview "$tmp/r.yaml" on - || fail "site module disabled (map form)"
for v in 'enabled: false' 'values: {site: {dev: {enabled: false}}}' 'values: {agentTools: {enabled: false}}' 'values: {sso: {enabled: false}}'; do
  printf 'modules:\n  - name: site\n    %s\n' "$v" > "$tmp/s2.yaml"
  render "${on[@]}" -f "$tmp/s2.yaml" > "$tmp/r.yaml"; preview "$tmp/r.yaml" on - || fail "no agent preview with site entry '$v'"
done
printf 'modules:\n  - name: site\n    values: {nginx: {port: 9090}, sso: {enabled: false}, agentTools: {enabled: true}}\n' > "$tmp/s2.yaml"
render "${on[@]}" -f "$tmp/s2.yaml" > "$tmp/r.yaml"; preview "$tmp/r.yaml" on "$(site_url "$ns" 9090)" || fail "entry nginx.port and explicit agentTools"
render "${on[@]}" --set 'gateway.browser.proxyBypass=*.other.svc.cluster.local' > "$tmp/r.yaml"; preview "$tmp/r.yaml" on - '*.other.svc.cluster.local' || fail "custom proxyBypass"
for bad in '<local>' 'localhost' '*' '127.0.0.1' '*.a.svc.cluster.local;<-loopback>' '*.a.svc.cluster.local *.b'; do
  ! render "${on[@]}" --set "gateway.browser.proxyBypass=$bad" >/dev/null 2>&1 || fail "proxyBypass '$bad' must be refused"
done
# ENVIRONMENT.md: the Website line gains the in-cluster preview URL only when the site module is on.
render "${on[@]}" -f "$tmp/site.yaml" > "$tmp/r.yaml"
python3 - "$tmp/r.yaml" "$(site_url "$ns")" <<'PY'
import json, os, subprocess, sys, tempfile, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
body = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
def run(url_builtin, tpl):
    tmp = tempfile.mkdtemp(); state = os.path.join(tmp, "state"); defaults = os.path.join(tmp, "pack", "defaults")
    tpl_dir = os.path.join(tmp, "pack", "templates"); base = os.path.join(tmp, "base.json")
    b = body.replace('"/axle/base/openclaw.json"', json.dumps(base)).replace('"/home/node/.openclaw"', json.dumps(state)) \
            .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay"))) \
            .replace('"/axle/pack/defaults"', json.dumps(defaults)) \
            .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(tmp, "chroma"))) \
            .replace('"/home/node/.cache"', json.dumps(os.path.join(tmp, "home-cache"))) \
            .replace('os.path.join("/axle/pack", "templates", "ENVIRONMENT.md")', json.dumps(os.path.join(tpl_dir, "ENVIRONMENT.md")))
    if url_builtin is not None:
        b = b.replace('"SITE_PREVIEW_URL": ' + json.dumps(sys.argv[2]), '"SITE_PREVIEW_URL": ' + json.dumps(url_builtin))
    for d in (os.path.join(defaults, "personas", "main"), os.path.join(state, "overlay"), os.path.join(tmp, "home-cache"), tpl_dir):
        os.makedirs(d, exist_ok=True)
    cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]
    open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
    open(os.path.join(tpl_dir, "ENVIRONMENT.md"), "w").write(tpl)
    subprocess.run([sys.executable, "-c", b], check=True, stdout=subprocess.DEVNULL)
    return open(os.path.join(state, "workspace", "main", "ENVIRONMENT.md")).read()
tpl = "# ENVIRONMENT.md\n- Website: dev https://site-dev.{TENANT_HOSTNAME}/ (SSO), prod https://www.{TENANT_HOSTNAME}/\n- Other: x\n"
got = run(None, tpl)
want = f"# ENVIRONMENT.md\n- Website: dev https://site-dev.example.test/ (SSO), prod https://www.example.test/; preview (agents): {sys.argv[2]}\n- Other: x\n"
assert got == want, got
assert run("", tpl) == tpl.replace("{TENANT_HOSTNAME}", "example.test"), "no site module: line unchanged"
tpl2 = "# ENVIRONMENT.md\n- Website: dev (preview (agents): {SITE_PREVIEW_URL})\n"
assert run(None, tpl2) == f"# ENVIRONMENT.md\n- Website: dev (preview (agents): {sys.argv[2]})\n", "a pack that places the URL itself is not doubled"
print("environment notice: Website line carries the agent preview URL")
PY
pass "gateway browser"
