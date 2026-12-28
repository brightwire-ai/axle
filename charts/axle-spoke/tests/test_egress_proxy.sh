#!/usr/bin/env bash
# Tenant egress proxy (templates/egress-proxy.yaml): off by default; on, it renders Squid with the
# tenant allowlist, points the gateway's proxy env at it with NODE_USE_ENV_PROXY, admits only the
# gateway, and is the only pod with an internet route. egress.proxy.controlApi (default false) adds
# a plain-HTTP exception for platform.controlApi on the main proxy port only.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
common=(--set tenant.hostname=example.test)
cat > "$tmp/allow.yaml" <<'YAML'
egress:
  allowlist:
    - class: microsoft-teams
      hosts: [.botframework.com, .microsoftonline.com, smba.trafficmanager.net]
    - class: dup
      hosts: [.botframework.com]
YAML

out="$tmp/off.yaml"
render "${common[@]}" -f "$tmp/allow.yaml" > "$out"
! grep -q '^# Source: axle-spoke/templates/egress-proxy.yaml' "$out" || fail "proxy rendered while egress.proxy.enabled=false"
grep -q 'HTTPS_PROXY: "http://egress-proxy.platform.svc.cluster.local:3128"' "$out" || fail "default proxy env should stay on the platform URL"
! grep -q NODE_USE_ENV_PROXY "$out" || fail "NODE_USE_ENV_PROXY set while the tenant proxy is off"

out="$tmp/on.yaml"
render "${common[@]}" -f "$tmp/allow.yaml" --set egress.proxy.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
for k in [("ConfigMap","egress-proxy"),("Deployment","egress-proxy"),("Service","egress-proxy"),
          ("NetworkPolicy","egress-proxy-ingress"),("NetworkPolicy","egress-proxy-egress")]:
    assert k in by, f"missing {k}"
conf = by[("ConfigMap","egress-proxy")]["data"]["squid.conf"]
acl = [l.split()[-1] for l in conf.splitlines() if l.startswith("acl allowlist dstdomain")]
assert acl == [".botframework.com", ".microsoftonline.com", "smba.trafficmanager.net"], acl  # deduplicated, in order
assert conf.rstrip().endswith("http_access deny all"), "squid must end in deny all"
assert "http_access deny denied_dst" in conf and "169.254.0.0/16" in conf
env = by[("ConfigMap","gateway-env")]["data"]
ns = by[("Service","egress-proxy")]["metadata"]["namespace"]
assert env["HTTPS_PROXY"] == env["HTTP_PROXY"] == f"http://egress-proxy.{ns}.svc.cluster.local:3128", env["HTTPS_PROXY"]
assert env["NODE_USE_ENV_PROXY"] == "1"
base = json.loads(by[("ConfigMap","openclaw-base")]["data"]["openclaw.json"])
assert base["tools"]["web"]["fetch"]["useTrustedEnvProxy"] is True
assert "169.254.169.254" in env["NO_PROXY"] and ".svc.cluster.local" in env["NO_PROXY"]
assert "mattermost" not in env["NO_PROXY"], "channel off: no mattermost entry in NO_PROXY"
assert "AXLE_MATTERMOST_DIRECT_HOST" not in env, "channel off: no mattermost direct host"
dep = by[("Deployment","egress-proxy")]["spec"]["template"]["spec"]
c = dep["containers"][0]
assert "@sha256:" in c["image"], "proxy image must be digest-pinned"
assert set(c["resources"]["limits"]) >= {"cpu","memory"}, "limits required by admission"
sc = c["securityContext"]
assert sc["readOnlyRootFilesystem"] and not sc["allowPrivilegeEscalation"] and sc["runAsNonRoot"]
assert dep["automountServiceAccountToken"] is False
ing = by[("NetworkPolicy","egress-proxy-ingress")]["spec"]["ingress"][0]["from"][0]["podSelector"]["matchLabels"]
assert ing["axle.dev/component"] == "gateway", "only the gateway may use the proxy"
eg = by[("NetworkPolicy","egress-proxy-egress")]["spec"]["egress"][0]
assert eg["to"][0]["ipBlock"]["cidr"] == "0.0.0.0/0" and "10.0.0.0/8" in eg["to"][0]["ipBlock"]["except"]
assert sorted(p["port"] for p in eg["ports"]) == [80, 443]
gw = by[("NetworkPolicy","gateway-egress")]["spec"]["egress"]
assert any(any(t.get("podSelector",{}).get("matchLabels",{}).get("axle.dev/component")=="egress-proxy" and "namespaceSelector" not in t for t in r["to"]) for r in gw)
assert not any(any(t.get("podSelector",{}).get("matchLabels",{}).get("app.kubernetes.io/name")=="egress-proxy" for t in r["to"]) for r in gw), "platform proxy rule should be replaced"
# Only the proxy pod gets an ipBlock to the internet.
for d in docs:
    if d["kind"]=="NetworkPolicy" and d["metadata"]["name"]!="egress-proxy-egress":
        for r in d["spec"].get("egress",[]):
            for t in r.get("to",[]):
                assert t.get("ipBlock",{}).get("cidr")!="0.0.0.0/0", f"{d['metadata']['name']} opens the internet"
print("egress proxy render ok")
PY

# controlApi off (the default, and an explicit false) is byte-identical to the main proxy render:
# same squid.conf, same config checksum, no control-api exception.
render "${common[@]}" -f "$tmp/allow.yaml" --set egress.proxy.enabled=true --set egress.proxy.controlApi=false > "$tmp/off-explicit.yaml"
cmp -s "$out" "$tmp/off-explicit.yaml" || fail "controlApi=false render is not byte-identical to the default"
! grep -q ctrlapi "$out" || fail "controlApi off render mentions ctrlapi"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
conf = by[("ConfigMap","egress-proxy")]["data"]["squid.conf"]
# Captured from the chart on main for this fixture, before egress.proxy.controlApi existed.
main_conf = """\
# Generated by axle-spoke from egress.allowlist; edit the fleet allowlist, not this file.
http_port 3128
pid_filename /tmp/squid.pid
coredump_dir /tmp
netdb_filename none
pinger_enable off
cache deny all
cache_mem 8 MB
access_log stdio:/dev/stdout
cache_log /dev/stderr
cache_store_log none
logfile_rotate 0
shutdown_lifetime 3 seconds
visible_hostname egress-proxy.spoke-example
forwarded_for delete
via off
acl ssl_ports port 443
acl safe_ports port 80 443
acl CONNECT method CONNECT
acl denied_dst dst 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8
acl allowlist dstdomain .botframework.com
acl allowlist dstdomain .microsoftonline.com
acl allowlist dstdomain smba.trafficmanager.net
http_access deny !safe_ports
http_access deny CONNECT !ssl_ports
http_access deny denied_dst
http_access allow allowlist
http_access deny all
"""
assert conf == main_conf, "controlApi off squid.conf is not byte-identical to main"
checksum = by[("Deployment","egress-proxy")]["spec"]["template"]["metadata"]["annotations"]["checksum/config"]
assert checksum == "74a140289bdb0a084422f344399f95e3dd9267fef3dd3fb91be7380bd6bcda13", checksum
eg = by[("NetworkPolicy","egress-proxy-egress")]["spec"]["egress"]
assert len(eg) == 1, "controlApi off must not add an egress rule"
assert conf.rstrip().endswith("http_access deny all")
print("controlApi off matches main")
PY

# controlApi on: plain HTTP to platform.controlApi on the main proxy port, before both denies.
# safe_ports, deniedCidrs, and the allowlist stay as they are. Never a CONNECT allow.
render "${common[@]}" -f "$tmp/allow.yaml" --set egress.proxy.enabled=true --set egress.proxy.controlApi=true > "$tmp/ctrl.yaml"
python3 - "$tmp/ctrl.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
conf = by[("ConfigMap","egress-proxy")]["data"]["squid.conf"]
body = [l.strip() for l in conf.splitlines() if l.strip()]
allow = "http_access allow !CONNECT main_port ctrlapi_host ctrlapi_port"
assert body.count(allow) == 1, body
ai = body.index(allow)
assert ai < body.index("http_access deny !safe_ports"), "allow must precede the safe_ports deny"
assert ai < body.index("http_access deny denied_dst"), "allow must precede the denied_dst deny"
assert body[-1] == "http_access deny all"
assert not any(l.startswith("http_access allow CONNECT") for l in body), "no CONNECT allow"
assert "browse" not in body[ai] and "3129" not in body[ai]
assert "acl ctrlapi_host dstdomain control-api.platform.svc.cluster.local" in body
assert "acl ctrlapi_port port 8080" in body
assert "acl main_port localport 3128" in body
assert "acl safe_ports port 80 443" in body
assert "acl denied_dst dst 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8" in body
acl = [l.split()[-1] for l in body if l.startswith("acl allowlist dstdomain")]
assert acl == [".botframework.com", ".microsoftonline.com", "smba.trafficmanager.net"], acl
rules = by[("NetworkPolicy","egress-proxy-egress")]["spec"]["egress"]
assert len(rules) == 2, rules
public, ctrl = rules
assert public["to"][0]["ipBlock"]["cidr"] == "0.0.0.0/0" and "10.0.0.0/8" in public["to"][0]["ipBlock"]["except"]
assert sorted(p["port"] for p in public["ports"]) == [80, 443]
peer = ctrl["to"][0]
assert peer["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "platform"
assert peer["podSelector"]["matchLabels"] == {"app.kubernetes.io/name": "control-api"}
assert ctrl["ports"] == [{"port": 8080, "protocol": "TCP"}]
off = "74a140289bdb0a084422f344399f95e3dd9267fef3dd3fb91be7380bd6bcda13"
checksum = by[("Deployment","egress-proxy")]["spec"]["template"]["metadata"]["annotations"]["checksum/config"]
assert checksum != off, "turning controlApi on must change the config checksum"
print("controlApi on ok")
PY

# Host, port, namespace, and pod labels come from values. The browser proxy port is not an allow.
img=registry.example.com/axle/browser@sha256:1111111111111111111111111111111111111111111111111111111111111111
cat > "$tmp/ctrl.yaml" <<'YAML'
platform:
  namespace: plat
  controlApi:
    url: http://control-api.example.svc:8080
    port: 9090
    podLabels:
      axle.dev/extra: "yes"
egress:
  proxy:
    enabled: true
    controlApi: true
    port: 4000
YAML
render "${common[@]}" -f "$tmp/allow.yaml" -f "$tmp/ctrl.yaml" --set images.browser="$img" --set gateway.browser.webAccess=open > "$tmp/ctrl-custom.yaml"
python3 - "$tmp/ctrl-custom.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
conf = by[("ConfigMap","egress-proxy")]["data"]["squid.conf"]
body = [l.strip() for l in conf.splitlines() if l.strip()]
allow = "http_access allow !CONNECT main_port ctrlapi_host ctrlapi_port"
ai = body.index(allow)
assert ai < body.index("http_access deny !safe_ports") and ai < body.index("http_access deny denied_dst")
assert body.index("http_access allow browse_port") > body.index("http_access deny denied_dst")
assert "browse" not in body[ai] and "3129" not in body[ai] and "4000" not in body[ai]
assert "acl ctrlapi_host dstdomain control-api.example.svc" in body
assert "acl ctrlapi_port port 9090" in body
assert "acl main_port localport 4000" in body
assert "http_port 3129 name=browse" in body
assert body[-1] == "http_access deny all"
assert not any(l.startswith("http_access allow CONNECT") for l in body)
peer = by[("NetworkPolicy","egress-proxy-egress")]["spec"]["egress"][1]["to"][0]
assert peer["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "plat"
labels = peer["podSelector"]["matchLabels"]
assert labels["app.kubernetes.io/name"] == "control-api" and labels["axle.dev/extra"] == "yes", labels
ports = by[("NetworkPolicy","egress-proxy-egress")]["spec"]["egress"][1]["ports"]
assert ports == [{"port": 9090, "protocol": "TCP"}]
assert all(p["port"] != 3129 for p in ports)
print("controlApi values and browser port ok")
PY

if render "${common[@]}" -f "$tmp/allow.yaml" --set egress.proxy.enabled=true --set egress.proxy.controlApi=true --set platform.controlApi.url=http:// >/dev/null 2>"$tmp/err"; then
  fail "controlApi with a host-less URL should fail"
fi
grep -q "requires platform.controlApi.url to include a host" "$tmp/err" || fail "unexpected error: $(cat "$tmp/err")"

# Enabled with an empty allowlist is a render error, not an open proxy.
if render "${common[@]}" --set egress.proxy.enabled=true >/dev/null 2>"$tmp/err"; then fail "empty allowlist should fail"; fi
grep -q "needs at least one host" "$tmp/err" || fail "unexpected error: $(cat "$tmp/err")"
# The default applies to the platform route (including hub agents), but an
# operator can opt out. The chart requires a valid platform proxy URL.
for mode in platform hub off; do
  args=()
  case "$mode" in
    hub) args+=(--set hub.enabled=true --set tenant.slug=hub);;
    off) args+=(--set gateway.baseConfigOverrides.tools.web.fetch.useTrustedEnvProxy=false);;
  esac
  render "${common[@]}" "${args[@]}" > "$tmp/$mode.yaml"
  extract_base_config "$tmp/$mode.yaml" "$tmp/$mode.json"
  python3 - "$tmp/$mode.json" "$mode" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
actual = c.get("tools", {}).get("web", {}).get("fetch", {}).get("useTrustedEnvProxy")
expected = {"platform": True, "hub": True, "off": False}[sys.argv[2]]
assert actual is expected, (sys.argv[2], actual)
PY
done
# Mattermost WebSocket bypass (2026-11-06): with the channel on, NO_PROXY names the exact
# baseUrl host so the event stream's ws upgrade bypasses the tenant Squid (whose CONNECT is
# 443-only and whose allowlist never admits the private module Service), while HTTP(S)_PROXY
# stays on Squid for external providers. The proxy itself is unchanged: no new http_access
# allow, still no CONNECT allow.
render "${common[@]}" -f "$tmp/allow.yaml" --set egress.proxy.enabled=true --set gateway.channels.mattermost.enabled=true > "$tmp/mm.yaml"
python3 - "$tmp/mm.yaml" <<'PY'
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
env = by[("ConfigMap","gateway-env")]["data"]
ns = by[("Service","egress-proxy")]["metadata"]["namespace"]
assert env["HTTP_PROXY"] == env["HTTPS_PROXY"] == f"http://egress-proxy.{ns}.svc.cluster.local:3128", env["HTTPS_PROXY"]
assert env["NODE_USE_ENV_PROXY"] == "1"
# The default baseUrl is http://mattermost.<ns>.svc:<port>, and the exact Service host is
# listed beside the suffix entries, so the bypass holds even for exact-match NO_PROXY readers.
assert env["NO_PROXY"] == f"localhost,127.0.0.1,.svc,.svc.cluster.local,.platform,169.254.169.254,metadata.google.internal,mattermost.{ns}.svc", env["NO_PROXY"]
assert env["AXLE_MATTERMOST_DIRECT_HOST"] == f"mattermost.{ns}.svc", env.get("AXLE_MATTERMOST_DIRECT_HOST")
assert "," not in env["AXLE_MATTERMOST_DIRECT_HOST"] and not env["AXLE_MATTERMOST_DIRECT_HOST"].startswith(".")
base = json.loads(by[("ConfigMap","openclaw-base")]["data"]["openclaw.json"])
assert base["channels"]["mattermost"]["baseUrl"] == f"http://mattermost.{ns}.svc:8065", base["channels"]["mattermost"]["baseUrl"]
conf = by[("ConfigMap","egress-proxy")]["data"]["squid.conf"]
body = [l.strip() for l in conf.splitlines() if l.strip()]
assert body[-1] == "http_access deny all"
assert not any(l.startswith("http_access allow") and "mattermost" in l for l in body), "bypass is client-side; Squid gains no allow"
assert not any(l.startswith("http_access allow CONNECT") for l in body), "no CONNECT allow"
print("mattermost ws bypass (default baseUrl) ok")
PY

# A fleet baseUrl host form the suffix entries do not cover (the Service's short
# svc.namespace form, or any internal override) is listed exactly, so the bypass does
# not depend on suffix matching or on the fleet writing a .svc form.
render "${common[@]}" -f "$tmp/allow.yaml" --set egress.proxy.enabled=true \
  --set gateway.channels.mattermost.enabled=true \
  --set gateway.channels.mattermost.baseUrl=http://mattermost.spoke-example:8065 > "$tmp/mm-host.yaml"
python3 - "$tmp/mm-host.yaml" <<'PY'
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
env = by[("ConfigMap","gateway-env")]["data"]
ns = by[("Service","egress-proxy")]["metadata"]["namespace"]
base = json.loads(by[("ConfigMap","openclaw-base")]["data"]["openclaw.json"])
assert base["channels"]["mattermost"]["baseUrl"] == f"http://mattermost.{ns}:8065", base["channels"]["mattermost"]["baseUrl"]
entries = env["NO_PROXY"].split(",")
assert f"mattermost.{ns}" in entries, env["NO_PROXY"]
assert env["AXLE_MATTERMOST_DIRECT_HOST"] == f"mattermost.{ns}", env.get("AXLE_MATTERMOST_DIRECT_HOST")
assert ".svc" in entries and ".svc.cluster.local" in entries and "metadata.google.internal" in entries
assert env["HTTP_PROXY"] == env["HTTPS_PROXY"] == f"http://egress-proxy.{ns}.svc.cluster.local:3128"
print("mattermost ws bypass (fleet host form) ok")
PY

# The platform-proxy route (tenant proxy off) gets the same bypass entry.
render "${common[@]}" -f "$tmp/allow.yaml" --set gateway.channels.mattermost.enabled=true > "$tmp/mm-platform.yaml"
python3 - "$tmp/mm-platform.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
gw = by[("ConfigMap","gateway-env")]
ns = gw["metadata"]["namespace"]
env = gw["data"]
entries = env["NO_PROXY"].split(",")
assert f"mattermost.{ns}.svc" in entries, env["NO_PROXY"]
assert env["AXLE_MATTERMOST_DIRECT_HOST"] == f"mattermost.{ns}.svc", env.get("AXLE_MATTERMOST_DIRECT_HOST")
assert env["HTTPS_PROXY"] == "http://egress-proxy.platform.svc.cluster.local:3128", env["HTTPS_PROXY"]
print("mattermost ws bypass (platform proxy route) ok")
PY

pass "egress proxy"
