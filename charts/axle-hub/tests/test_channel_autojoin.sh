#!/usr/bin/env bash
# hubMattermost.channelAutoJoin: off renders nothing (byte-identical to the
# default), on renders a CronJob plus a namespace Role that can only exec.
source "$(dirname "$0")/lib.sh"
skip_without_helm

SCRIPT="${CHART_DIR}/files/chat/channel-autojoin.sh"
bash -n "$SCRIPT" || fail "channel-autojoin.sh does not parse"
! grep -nE 'users remove|channel (delete|archive)|team (delete|archive)|team users remove' "$SCRIPT" \
  || fail "reconciler script must not remove members or delete channels"

off=$(mktemp)
off_explicit=$(mktemp)
off_users=$(mktemp)
render > "$off"
render --set hubMattermost.channelAutoJoin.enabled=false > "$off_explicit"
render --set hubMattermost.channelAutoJoin.enabled=false \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant \
  --set hubMattermost.channelAutoJoin.includePrivate=true > "$off_users"
cmp -s "$off" "$off_explicit" || fail "enabled false is not byte-identical to the default render"
cmp -s "$off" "$off_users" || fail "setting users while disabled changed the render"
assert_not_grep 'mattermost-channel-autojoin' "$off" "disabled render"
assert_eq "$(grep -c '^kind: CronJob$' "$off" || true)" 0 "no CronJob while disabled"

on=$(mktemp)
render \
  --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant \
  --set hubMattermost.channelAutoJoin.includePrivate=true \
  --set hubMattermost.channelAutoJoin.schedule='*/10 * * * *' \
  --set 'hubMattermost.channelAutoJoin.network.apiServerCidrs[0]=172.16.0.0/28' \
  > "$on"

python3 - "$on" "$SCRIPT" <<'PY' || fail "channel auto-join manifests"
import sys, yaml
on, script_path = sys.argv[1], sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(on)) if d]
name = "mattermost-channel-autojoin"
by_kind = {}
for d in docs:
    if d.get("metadata", {}).get("name", "").endswith(name) or d["metadata"].get("name") == name:
        by_kind.setdefault(d["kind"], []).append(d)
    elif d["kind"] == "NetworkPolicy" and name in d["metadata"]["name"]:
        by_kind.setdefault("NetworkPolicy", []).append(d)

assert set(by_kind) == {"ServiceAccount", "Role", "RoleBinding", "ConfigMap", "NetworkPolicy", "CronJob"}, sorted(by_kind)
sa = by_kind["ServiceAccount"][0]
assert sa["metadata"]["namespace"] == "hub"
assert sa["automountServiceAccountToken"] is False

role = by_kind["Role"][0]
assert role["metadata"]["namespace"] == "hub"
assert role["rules"] == [
    {"apiGroups": [""], "resources": ["pods"], "verbs": ["get", "list"]},
    {"apiGroups": [""], "resources": ["pods/exec"], "verbs": ["create"]},
], role["rules"]
for rule in role["rules"]:
    assert "resourceNames" not in rule
blob = yaml.dump(role)
for forbidden in ("secrets", "pods/log", "deployments", "delete", "*"):
    assert forbidden not in blob, forbidden

binding = by_kind["RoleBinding"][0]
assert binding["roleRef"]["kind"] == "Role"
assert binding["roleRef"]["name"] == name
assert binding["subjects"] == [{
    "kind": "ServiceAccount", "name": name, "namespace": "hub",
}]

np = by_kind["NetworkPolicy"][0]
assert np["metadata"]["namespace"] == "hub"
assert np["spec"]["policyTypes"] == ["Egress"]
assert np["spec"]["podSelector"]["matchLabels"] == {"axle.dev/component": name}
assert np["spec"]["egress"] == [{
    "to": [{"ipBlock": {"cidr": "172.16.0.0/28"}}],
    "ports": [{"port": 443, "protocol": "TCP"}],
}]

cm = by_kind["ConfigMap"][0]
rendered = cm["data"]["channel-autojoin.sh"]
source = open(script_path).read()
assert rendered == source, "mounted script drifted from files/chat/channel-autojoin.sh"
assert "users remove" not in rendered

cj = by_kind["CronJob"][0]
assert cj["metadata"]["namespace"] == "hub"
assert cj["spec"]["schedule"] == "*/10 * * * *"
assert cj["spec"]["concurrencyPolicy"] == "Forbid"
pod = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]
assert pod["serviceAccountName"] == name
assert pod["automountServiceAccountToken"] is True
assert pod["restartPolicy"] == "Never"
assert pod["securityContext"]["runAsNonRoot"] is True
assert pod["securityContext"]["runAsUser"] == 1000
assert pod["securityContext"]["seccompProfile"]["type"] == "RuntimeDefault"
labels = cj["spec"]["jobTemplate"]["spec"]["template"]["metadata"]["labels"]
assert labels["axle.dev/component"] == name
assert labels.get("app.kubernetes.io/name") != "mattermost"
c = pod["containers"][0]
assert c["securityContext"]["readOnlyRootFilesystem"] is True
assert c["securityContext"]["allowPrivilegeEscalation"] is False
assert c["securityContext"]["capabilities"]["drop"] == ["ALL"]
assert c["image"] == "docker.io/alpine/k8s:1.37.0@sha256:b421c2e9419edb98db39b6ab641669f4db7bb2acf354f22450c6b7e7176d1ff4"
env = {e["name"]: e["value"] for e in c["env"]}
assert env["MM_NAMESPACE"] == "hub"
assert env["MM_POD_SELECTOR"] == "app.kubernetes.io/name=mattermost"
assert env["MM_CONTAINER"] == "mattermost"
assert env["MM_USERS"] == "hub-admin-assistant"
assert env["MM_INCLUDE_PRIVATE"] == "true"
assert env["HOME"] == "/tmp"
assert c["resources"]["limits"]["memory"]
print("channel auto-join: CronJob, exec-only Role, API egress, restricted pod")
PY

# Persona hub accounts are members of the same channels, without a duplicate
# when the username is already listed.
persona=$(mktemp)
render \
  --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant \
  --set hubMattermost.channelAutoJoin.users[1]=carlos-admin \
  --set hubMattermost.channelAutoJoin.includePrivate=true \
  --set 'hubMattermost.channelAutoJoin.network.apiServerCidrs[0]=172.16.0.0/28' \
  --set-json 'hubMattermost.personaAccounts=[{"persona":"main","username":"carlos-admin","secretComponent":"hub-agents","secretKey":"MM_BOT_TOKEN_MAIN"}]' \
  > "$persona"
python3 - "$persona" <<'PY' || fail "persona username merged into autojoin"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cj = next(d for d in docs if d["kind"] == "CronJob")
env = {e["name"]: e["value"] for e in cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MM_USERS"] == "hub-admin-assistant,carlos-admin", env["MM_USERS"]
print("persona username merged into autojoin")
PY

priv=$(mktemp)
render \
  --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant \
  --set hubMattermost.channelAutoJoin.includePrivate=false \
  --set 'hubMattermost.channelAutoJoin.network.apiServerCidrs[0]=172.16.0.0/28' \
  > "$priv"
grep -q 'value: "false"' "$priv" || fail "includePrivate false did not render"
! render --set hubMattermost.channelAutoJoin.enabled=true >/dev/null 2>"$on.err" \
  || fail "enabled with no users and no API cidr must fail"
grep -q 'users must name at least one' "$on.err" || fail "missing users should fail the render ($(cat "$on.err"))"
! render --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant >/dev/null 2>"$on.err" \
  || fail "enabled without apiServerCidrs must fail"
grep -q 'apiServerCidrs is required' "$on.err" || fail "missing cidr should fail the render"
! render --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]='Admin User' \
  --set 'hubMattermost.channelAutoJoin.network.apiServerCidrs[0]=172.16.0.0/28' >/dev/null 2>&1 \
  || fail "username with a space must fail"

if [ -n "${KUBECONFORM}" ]; then
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$on" || fail "kubeconform"
fi

# Reconciler behavior, with kubectl and mmctl stubbed. Proves the skip rules,
# idempotence, and that logs carry counts only.
mock_dir=$(mktemp -d)
mock_log="$mock_dir/log"
mock="$mock_dir/kubectl"
cat > "$mock" <<'PY'
#!/usr/bin/env python3
import json, os, sys
root = os.environ["MOCK_DIR"]
log = open(os.path.join(root, "log"), "a")
log.write(" ".join(sys.argv[1:]) + "\n")
log.close()
if "remove" in sys.argv or "delete" in sys.argv or "archive" in sys.argv:
    sys.stderr.write("refusing a remove\n")
    sys.exit(99)
args = sys.argv[1:]
if args[:1] == ["get"]:
    sys.stdout.write(open(os.path.join(root, "pods.json")).read())
    sys.exit(0)
if "--" not in args:
    sys.exit(2)
mm = args[args.index("--") + 1:]
if mm[:3] != ["mmctl", "--local", "--json"]:
    sys.stderr.write("unexpected mmctl invocation\n")
    sys.exit(2)
rest = mm[3:]
state_path = os.path.join(root, "state.json")
state = json.load(open(state_path))

def save():
    json.dump(state, open(state_path, "w"))

def user(name):
    for u in state["users"]:
        if u["username"] == name or u["id"] == name:
            return u
    return None

# MOCK_JSON=pretty is indented mmctl output. MOCK_AS_ARRAY=1 wraps each
# reply in one JSON array. MOCK_WARN=1 prints non-JSON lines, including a
# line that starts with "{" but is not JSON, around the values.
def write_json_stream(items):
    style = os.environ.get("MOCK_JSON", "compact")
    as_array = os.environ.get("MOCK_AS_ARRAY", "0") == "1"
    warn = os.environ.get("MOCK_WARN", "0") == "1"
    if warn:
        sys.stdout.write("warning: mmctl local mode {not-a-value}\n")
        sys.stdout.write("{not json}\n")
    if as_array:
        text = json.dumps(items, indent=2) if style == "pretty" else json.dumps(items)
        sys.stdout.write(text + "\n")
        return
    for v in items:
        text = json.dumps(v, indent=2) if style == "pretty" else json.dumps(v)
        sys.stdout.write(text + "\n")
        if warn:
            sys.stdout.write("note: non-json chatter\n")

if rest[:2] == ["user", "search"] and len(rest) == 3:
    u = user(rest[2])
    if not u:
        sys.stderr.write("can't find user\n")
        sys.exit(1)
    write_json_stream([u])
    sys.exit(0)
if rest == ["team", "list"]:
    write_json_stream(state["teams"])
    sys.exit(0)
if rest[:2] == ["channel", "list"] and len(rest) == 3:
    tid = rest[2]
    write_json_stream([ch for ch in state["channels"] if ch["team_id"] == tid])
    sys.exit(0)
if rest[:3] == ["channel", "users", "list"] and rest[-1:] == ["--all"]:
    cid = rest[3]
    members = []
    for m in state["members"]:
        if m["channel"] == cid:
            u = user(m["user"])
            members.append({"id": u["id"], "username": u["username"], "email": u["email"], "roles": u["roles"]})
    write_json_stream(members)
    sys.exit(0)
if rest[:3] == ["channel", "users", "add"] and len(rest) == 5:
    cid, uname = rest[3], rest[4]
    ch = next(c for c in state["channels"] if c["id"] == cid)
    on_team = any(m["team"] == ch["team_id"] and m["user"] == uname for m in state["team_members"])
    if not on_team:
        sys.stderr.write('unable to add "%s" to "%s". Error: app.team.get_member.missing.app_error\n' % (uname, ch["name"]))
        sys.exit(1)
    if any(m["channel"] == cid and m["user"] == uname for m in state["members"]):
        sys.stderr.write('unable to add "%s" to "%s". Error: store.sql_channel.save_member.exists.app_error: already exists\n' % (uname, ch["name"]))
        sys.exit(1)
    state["members"].append({"channel": cid, "user": uname})
    save()
    sys.exit(0)
if rest[:3] == ["team", "users", "add"] and len(rest) == 5:
    tid, uname = rest[3], rest[4]
    if not any(m["team"] == tid and m["user"] == uname for m in state["team_members"]):
        state["team_members"].append({"team": tid, "user": uname})
        save()
    sys.exit(0)
sys.stderr.write("unhandled mmctl: %s\n" % rest)
sys.exit(2)
PY
chmod 0755 "$mock"

T=a0000000000000000000000001
TARCH=b0000000000000000000000002
C_PUB=c1000000000000000000000001
C_HAS=c2000000000000000000000002
C_PRIV=c3000000000000000000000003
C_DM=c4000000000000000000000004
C_ARCH=c5000000000000000000000005
C_PARCH=c6000000000000000000000006
C_GM=c7000000000000000000000007
cat > "$mock_dir/pods.json" <<'JSON'
{"items":[
  {"metadata":{"name":"mattermost-notready"},"status":{"phase":"Running","containerStatuses":[{"name":"mattermost","ready":false}]}},
  {"metadata":{"name":"mattermost-7f8c9d"},"status":{"phase":"Running","containerStatuses":[{"name":"mattermost","ready":true}]}}
]}
JSON
python3 - "$mock_dir/state.json" "$T" "$TARCH" "$C_PUB" "$C_HAS" "$C_PRIV" "$C_DM" "$C_ARCH" "$C_PARCH" "$C_GM" <<'PY'
import json, sys
path, T, TARCH, C_PUB, C_HAS, C_PRIV, C_DM, C_ARCH, C_PARCH, C_GM = sys.argv[1:]
def ch(i, name, typ, delete_at, team):
    return {"id": i, "name": name, "display_name": name, "type": typ, "delete_at": delete_at,
            "team_id": team, "header": 'SECRET-HEADER {do-not-split} "q"', "purpose": "secret purpose"}
state = {
  "users": [
    {"id": "u1000000000000000000000001", "username": "hub-admin-assistant", "email": "assistant@example.test",
     "delete_at": 0, "roles": "system_user", "Deactivated": False},
    {"id": "u2000000000000000000000002", "username": "future-user", "email": "future@example.test",
     "delete_at": 0, "roles": "system_user", "Deactivated": False},
  ],
  "teams": [
    {"id": T, "name": "brightwire", "delete_at": 0},
    {"id": TARCH, "name": "retired-team", "delete_at": 9},
  ],
  "channels": [
    ch(C_PUB, "town-square", "O", 0, T),
    ch(C_HAS, "hub-ops", "O", 0, T),
    ch(C_PRIV, "secret-channel-name", "P", 0, T),
    ch(C_DM, "dm-casey", "D", 0, T),
    ch(C_GM, "group-message", "G", 0, T),
    ch(C_ARCH, "old-public", "O", 100, T),
    ch(C_PARCH, "old-private", "P", 50, T),
  ],
  "members": [{"channel": C_HAS, "user": "hub-admin-assistant"}],
  "team_members": [{"team": T, "user": "hub-admin-assistant"}],
}
json.dump(state, open(path, "w"))
PY

run_join() {
  local users=$1 private=$2 out=$3
  : > "$mock_log"
  set +e
  env KUBECTL="$mock" MOCK_DIR="$mock_dir" \
    MOCK_JSON="${MOCK_JSON:-compact}" \
    MOCK_AS_ARRAY="${MOCK_AS_ARRAY:-0}" \
    MOCK_WARN="${MOCK_WARN:-0}" \
    MM_NAMESPACE=hub MM_POD_SELECTOR='app.kubernetes.io/name=mattermost' MM_CONTAINER=mattermost \
    MM_USERS="$users" MM_INCLUDE_PRIVATE="$private" \
    bash "$SCRIPT" > "$out" 2>"$out.err"
  local rc=$?
  set -e
  return "$rc"
}

# Fresh membership: one user already in one public channel, not in the other.
reset_membership() {
  python3 - "$mock_dir/state.json" <<'PY'
import json, sys
p = sys.argv[1]
state = json.load(open(p))
for u in state["users"]:
    u["delete_at"] = 0
    u["Deactivated"] = False
state["members"] = [{"channel": "c2000000000000000000000002", "user": "hub-admin-assistant"}]
state["team_members"] = [{"team": "a0000000000000000000000001", "user": "hub-admin-assistant"}]
json.dump(state, open(p, "w"))
PY
}

out=$(mktemp)
run_join 'hub-admin-assistant,future-user' true "$out"
assert_eq "$(cat "$out")" \
  "channel-autojoin teams=1 teams_skipped_archived=1 channels_considered=3 channels_skipped_archived=2 channels_skipped_direct=2 channels_skipped_private=0 channels_skipped_other=0 users=2 memberships_present=1 memberships_added=5 memberships_failed=0" \
  "first reconcile counts"
[ ! -s "$out.err" ] || fail "reconciler wrote stderr: $(cat "$out.err")"
for leak in town-square secret-channel-name SECRET-HEADER dm-casey group-message old-public old-private assistant@example.test retired-team not-a-value; do
  grep -q "$leak" "$out" && fail "log leaked $leak"
done
python3 - "$mock_dir/state.json" "$C_PUB" "$C_HAS" "$C_PRIV" "$C_DM" "$C_GM" "$C_ARCH" "$C_PARCH" <<'PY' || fail "membership state"
import json, sys
state = json.load(open(sys.argv[1]))
pub, has, priv, dm, gm, arch, parch = sys.argv[2:]
members = {(m["channel"], m["user"]) for m in state["members"]}
users = {"hub-admin-assistant", "future-user"}
for cid in (pub, has, priv):
    for u in users:
        assert (cid, u) in members, (cid, u)
for cid in (dm, gm, arch, parch):
    assert not any(m["channel"] == cid and m["user"] in users for m in state["members"]), cid
assert any(m["team"] == "a0000000000000000000000001" and m["user"] == "future-user" for m in state["team_members"])
print("membership: public and private added, direct and archived untouched")
PY
grep -q 'mattermost-notready' "$mock_log" && fail "exec targeted the not-ready pod"
grep -q 'mattermost-7f8c9d' "$mock_log" || fail "exec did not target the ready pod"
grep -E '(^| )remove( |$)' "$mock_log" && fail "a remove command was issued"

run_join 'hub-admin-assistant,future-user' true "$out"
assert_eq "$(cat "$out")" \
  "channel-autojoin teams=1 teams_skipped_archived=1 channels_considered=3 channels_skipped_archived=2 channels_skipped_direct=2 channels_skipped_private=0 channels_skipped_other=0 users=2 memberships_present=6 memberships_added=0 memberships_failed=0" \
  "second reconcile is a no-op"
grep -q 'channel users add' "$mock_log" && fail "second run added a member"
grep -q 'team users add' "$mock_log" && fail "second run changed team membership"

# Private channels stay untouched when includePrivate is false. Fresh state.
python3 - "$mock_dir/state.json" <<'PY'
import json, sys
p = sys.argv[1]
state = json.load(open(p))
state["members"] = [{"channel": "c2000000000000000000000002", "user": "hub-admin-assistant"}]
state["team_members"] = [{"team": "a0000000000000000000000001", "user": "hub-admin-assistant"}]
json.dump(state, open(p, "w"))
PY
run_join hub-admin-assistant false "$out"
assert_eq "$(cat "$out")" \
  "channel-autojoin teams=1 teams_skipped_archived=1 channels_considered=2 channels_skipped_archived=2 channels_skipped_direct=2 channels_skipped_private=1 channels_skipped_other=0 users=1 memberships_present=1 memberships_added=1 memberships_failed=0" \
  "includePrivate false counts"
python3 - "$mock_dir/state.json" <<'PY' || fail "private channel was joined"
import json, sys
state = json.load(open(sys.argv[1]))
assert not any(m["channel"] == "c3000000000000000000000003" for m in state["members"])
assert any(m["channel"] == "c1000000000000000000000001" and m["user"] == "hub-admin-assistant" for m in state["members"])
PY

# Pretty-printed mmctl stdout (the live --json shape), with warning lines and
# with list replies as one array. hub-ops already has hub-admin-assistant;
# town-square does not.
assert_shaped_run() {
  local label=$1
  reset_membership
  run_join 'hub-admin-assistant,future-user' true "$out"
  assert_eq "$(cat "$out")" \
    "channel-autojoin teams=1 teams_skipped_archived=1 channels_considered=3 channels_skipped_archived=2 channels_skipped_direct=2 channels_skipped_private=0 channels_skipped_other=0 users=2 memberships_present=1 memberships_added=5 memberships_failed=0" \
    "first reconcile ($label)"
  [ ! -s "$out.err" ] || fail "reconciler wrote stderr ($label): $(cat "$out.err")"
  for leak in town-square secret-channel-name SECRET-HEADER dm-casey group-message old-public old-private assistant@example.test retired-team not-a-value '{not json}'; do
    grep -qF -- "$leak" "$out" && fail "log leaked $leak ($label)"
  done
  python3 - "$mock_dir/state.json" "$C_PUB" "$C_HAS" "$C_PRIV" "$C_DM" "$C_GM" "$C_ARCH" "$C_PARCH" <<'PY' || fail "membership state ($label)"
import json, sys
state = json.load(open(sys.argv[1]))
pub, has, priv, dm, gm, arch, parch = sys.argv[2:]
members = {(m["channel"], m["user"]) for m in state["members"]}
users = {"hub-admin-assistant", "future-user"}
for cid in (pub, has, priv):
    for u in users:
        assert (cid, u) in members, (cid, u)
for cid in (dm, gm, arch, parch):
    assert not any(m["channel"] == cid and m["user"] in users for m in state["members"]), cid
assert any(m["team"] == "a0000000000000000000000001" and m["user"] == "future-user" for m in state["team_members"])
print("membership ok")
PY
  run_join 'hub-admin-assistant,future-user' true "$out"
  assert_eq "$(cat "$out")" \
    "channel-autojoin teams=1 teams_skipped_archived=1 channels_considered=3 channels_skipped_archived=2 channels_skipped_direct=2 channels_skipped_private=0 channels_skipped_other=0 users=2 memberships_present=6 memberships_added=0 memberships_failed=0" \
    "second reconcile ($label)"
  grep -q 'channel users add' "$mock_log" && fail "second run added a member ($label)"
  reset_membership
  run_join hub-admin-assistant false "$out"
  assert_eq "$(cat "$out")" \
    "channel-autojoin teams=1 teams_skipped_archived=1 channels_considered=2 channels_skipped_archived=2 channels_skipped_direct=2 channels_skipped_private=1 channels_skipped_other=0 users=1 memberships_present=1 memberships_added=1 memberships_failed=0" \
    "includePrivate false ($label)"
  python3 - "$mock_dir/state.json" <<'PY' || fail "private channel was joined ($label)"
import json, sys
state = json.load(open(sys.argv[1]))
assert not any(m["channel"] == "c3000000000000000000000003" for m in state["members"])
assert not any(m["channel"] == "c4000000000000000000000004" for m in state["members"])
assert not any(m["channel"] == "c7000000000000000000000007" for m in state["members"])
assert any(m["channel"] == "c1000000000000000000000001" and m["user"] == "hub-admin-assistant" for m in state["members"])
PY
}

MOCK_JSON=pretty MOCK_AS_ARRAY=0 MOCK_WARN=1
assert_shaped_run "pretty values"
MOCK_JSON=pretty MOCK_AS_ARRAY=1 MOCK_WARN=1
assert_shaped_run "pretty array"
unset MOCK_JSON MOCK_AS_ARRAY MOCK_WARN

# A missing pod and a deactivated user fail closed and do not write a membership line that names a channel.
printf '%s' '{"items":[]}' > "$mock_dir/pods.json"
run_join hub-admin-assistant true "$out" && fail "missing pod must fail"
grep -q 'stage=pod-select' "$out" || fail "pod-select error ($(cat "$out"))"
grep -q 'secret-channel-name' "$out" && fail "pod-select log named a channel"

cat > "$mock_dir/pods.json" <<'JSON'
{"items":[{"metadata":{"name":"mattermost-7f8c9d"},"status":{"phase":"Running","containerStatuses":[{"name":"mattermost","ready":true}]}}]}
JSON
python3 - "$mock_dir/state.json" <<'PY'
import json, sys
p = sys.argv[1]
state = json.load(open(p))
for u in state["users"]:
    if u["username"] == "hub-admin-assistant":
        u["delete_at"] = 5
        u["Deactivated"] = True
json.dump(state, open(p, "w"))
PY
run_join hub-admin-assistant true "$out" && fail "deactivated user must fail"
grep -q 'stage=user-lookup' "$out" || fail "user-lookup error ($(cat "$out"))"
grep -q 'secret-channel-name\|town-square' "$out" && fail "user-lookup log named a channel"

pass
