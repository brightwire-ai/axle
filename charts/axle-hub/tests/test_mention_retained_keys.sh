#!/usr/bin/env bash
# mentionRouter.retainedSecretKeys keeps retired webhook keys in the mention-router
# ExternalSecret during a rollback soak, without mounting them on the control API.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
DIGEST=sha256:1111111111111111111111111111111111111111111111111111111111111111
base=(--set controlApi.enabled=true --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.5 --set keycloak.hostname=auth.example.test)
router=(--set chat.enabled=true --set chat.database.host=10.0.0.5 --set mentionRouter.enabled=true)
QUEUE_RULES='mentionRouter.rules=[{"name":"fixture","mention":"fixture-bot","route":{"type":"queue"}}]'
WEBHOOK_RULES='mentionRouter.rules=[{"name":"fixture","mention":"fixture-bot","route":{"type":"webhook","urlSecretKey":"RETIRED_HOOK_URL","authHeader":{"secretKey":"RETIRED_HOOK_AUTH"}}}]'
RETAINED='mentionRouter.retainedSecretKeys=["RETIRED_HOOK_URL","RETIRED_HOOK_AUTH"]'

cat > "$tmp/keys.py" <<'PY'
import sys, yaml
def load(path):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-mention-router"]
    assert len(es) <= 1, len(es)
    ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
    env = [e["name"] for c in ca["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])]
    return (es[0] if es else None), env
def keys(es):
    return [e["secretKey"] for e in es["spec"]["data"]]
def assert_owner_pruning_policy(es):
    assert es is not None, "expected control-api-mention-router ExternalSecret"
    target = es["spec"]["target"]
    assert target.get("creationPolicy") == "Owner", target
    assert target.get("deletionPolicy") == "Retain", target
    template = target.get("template") or {}
    assert template.get("mergePolicy") != "Merge", template
    assert not es["spec"].get("dataFrom"), es["spec"].get("dataFrom")
RETIRED = ["RETIRED_HOOK_URL", "RETIRED_HOOK_AUTH"]
CORE = {"MATTERMOST_OUTGOING_WEBHOOK_TOKEN", "MENTION_ROUTER_SIGNING_SECRET"}
PY
check() { PYTHONPATH="$tmp" python3 - "$@"; }

# Default []: the same ExternalSecret as a render that never names the value.
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" > "$tmp/queue.yaml"
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --set-json 'mentionRouter.retainedSecretKeys=[]' > "$tmp/queue-empty.yaml"
render "${base[@]}" > "$tmp/off.yaml"
render "${base[@]}" --set-json 'mentionRouter.retainedSecretKeys=[]' > "$tmp/off-empty.yaml"
check "$tmp/queue.yaml" "$tmp/queue-empty.yaml" "$tmp/off.yaml" "$tmp/off-empty.yaml" <<'PY'
import sys
from keys import *
q, _ = load(sys.argv[1]); qe, _ = load(sys.argv[2])
assert q == qe
assert set(keys(q)) == CORE, keys(q)
off, _ = load(sys.argv[3]); offe, _ = load(sys.argv[4])
assert off is None and offe is None
print("default retainedSecretKeys leaves the ExternalSecret unchanged")
PY
cmp -s "$tmp/queue.yaml" "$tmp/queue-empty.yaml" || fail "an explicit empty retainedSecretKeys changed the render"

# Queue-only soak: both retired keys stay in the ExternalSecret, with the usual
# remote key mapping, and neither is a control-api env var.
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --set-json "$RETAINED" > "$tmp/soak.yaml"
check "$tmp/soak.yaml" "$tmp/queue.yaml" <<'PY'
import sys
from keys import *
es, env = load(sys.argv[1])
assert_owner_pruning_policy(es)
assert set(keys(es)) == CORE | set(RETIRED), keys(es)
core_ref = next(e for e in es["spec"]["data"] if e["secretKey"] == "MENTION_ROUTER_SIGNING_SECRET")["remoteRef"]["key"]
for e in es["spec"]["data"]:
    if e["secretKey"] in RETIRED:
        assert e["remoteRef"]["key"] == core_ref.replace("MENTION_ROUTER_SIGNING_SECRET", e["secretKey"]), e
for k in RETIRED:
    assert k not in env, k
_, plain_env = load(sys.argv[2])
assert env == plain_env
print("queue-only soak keeps retired keys out of the deployment")
PY

# After the soak, [] again: the keys are gone.
check "$tmp/queue-empty.yaml" <<'PY'
import sys
from keys import *
es, env = load(sys.argv[1])
assert_owner_pruning_policy(es)
for k in RETIRED:
    assert k not in keys(es) and k not in env, k
print("emptying retainedSecretKeys removes the keys")
PY

# Before/after Owner-pruning check (mentionRouter.enabled=true):
# LEGACY_KEY is present during retention, then removed while creationPolicy stays Owner
# (without template.mergePolicy: Merge or dataFrom), so ESO replaces Secret.data on sync.
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --set-json 'mentionRouter.retainedSecretKeys=["LEGACY_KEY"]' > "$tmp/prune-before.yaml"
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --set-json 'mentionRouter.retainedSecretKeys=[]' > "$tmp/prune-after.yaml"
check "$tmp/prune-before.yaml" "$tmp/prune-after.yaml" <<'PY'
import sys
from keys import *
before_es, before_env = load(sys.argv[1])
after_es, after_env = load(sys.argv[2])
assert_owner_pruning_policy(before_es)
assert "LEGACY_KEY" in keys(before_es), keys(before_es)
assert "LEGACY_KEY" not in before_env, before_env
assert_owner_pruning_policy(after_es)
assert "LEGACY_KEY" not in keys(after_es), keys(after_es)
assert "LEGACY_KEY" not in after_env, after_env
assert set(keys(after_es)) == CORE, keys(after_es)
print("owner policy prunes retired keys when retainedSecretKeys is emptied")
PY

# A key an active route still names, also retained: one data entry each.
render "${base[@]}" "${router[@]}" --set-json "$WEBHOOK_RULES" --set-json "$RETAINED" > "$tmp/both.yaml"
check "$tmp/both.yaml" <<'PY'
import sys
from keys import *
es, env = load(sys.argv[1])
assert len(keys(es)) == len(set(keys(es))), keys(es)
assert set(keys(es)) == CORE | set(RETIRED), keys(es)
for k in RETIRED:
    assert env.count(k) == 1, (k, env.count(k))
print("retained and active keys are not duplicated")
PY

# Router off, assistant queue door webhook on: retained keys join the door keys.
render "${base[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"fixture":{"enabled":true,"responders":[{"name":"webhook","priority":1,"route":{"type":"webhook","urlSecretKey":"DOOR_URL"},"kinds":["turn"]}]}}' \
  --set-json "$RETAINED" > "$tmp/door.yaml"
# Router off and no door keys: the ExternalSecret renders for the retained keys alone.
render "${base[@]}" --set-json "$RETAINED" > "$tmp/only.yaml"
check "$tmp/door.yaml" "$tmp/only.yaml" "$tmp/off-empty.yaml" <<'PY'
import sys
from keys import *
es, env = load(sys.argv[1])
assert_owner_pruning_policy(es)
assert set(keys(es)) == {"MENTION_ROUTER_SIGNING_SECRET", "DOOR_URL"} | set(RETIRED), keys(es)
assert "DOOR_URL" in env
for k in RETIRED:
    assert k not in env, k
only_es, env = load(sys.argv[2])
assert_owner_pruning_policy(only_es)
assert keys(only_es) == RETIRED, keys(only_es)
for k in RETIRED + ["MENTION_ROUTER_ENABLED", "MENTION_ROUTER_SIGNING_SECRET"]:
    assert k not in env, k
print("retained keys render with the router off")
off_empty_es, _ = load(sys.argv[3])
assert off_empty_es is None, off_empty_es
print("router-off empty retainedSecretKeys omits the ExternalSecret (Owner GC deletes owned Secret)")
PY

# Malformed entries fail the render, with the router on or off.
must_fail() {
  local label=$1; shift
  if render "${base[@]}" "$@" > "$tmp/bad.yaml" 2> "$tmp/bad.err"; then
    fail "$label must not render"
  fi
  grep -q 'retainedSecretKeys' "$tmp/bad.err" || fail "$label: expected retainedSecretKeys in the error: $(cat "$tmp/bad.err")"
}
for bad in '["retired_hook_url"]' '["https://hooks.example.test/in"]' '["Bearer abc123"]' '["9KEY"]' '[""]' '[42]' \
  '["RETIRED_HOOK_URL","RETIRED_HOOK_URL"]' '"RETIRED_HOOK_URL"' '""' 'false' '0' '{}' 'null'; do
  must_fail "retainedSecretKeys=$bad (router off)" --set-json "mentionRouter.retainedSecretKeys=$bad"
  must_fail "retainedSecretKeys=$bad (router on)" "${router[@]}" --set-json "$QUEUE_RULES" --set-json "mentionRouter.retainedSecretKeys=$bad"
done

# The template check holds on its own when the values schema is skipped.
for bad in '""' 'false' '0' '{}' 'null' '"RETIRED_HOOK_URL"'; do
  must_fail "skip-schema retainedSecretKeys=$bad (router off)" --skip-schema-validation --set-json "mentionRouter.retainedSecretKeys=$bad"
  grep -q 'mentionRouter.retainedSecretKeys must be a list of Secret Manager key names' "$tmp/bad.err" \
    || fail "skip-schema retainedSecretKeys=$bad (router off): expected type validation message: $(cat "$tmp/bad.err")"
  must_fail "skip-schema retainedSecretKeys=$bad (router on)" "${router[@]}" --set-json "$QUEUE_RULES" --skip-schema-validation --set-json "mentionRouter.retainedSecretKeys=$bad"
  grep -q 'mentionRouter.retainedSecretKeys must be a list of Secret Manager key names' "$tmp/bad.err" \
    || fail "skip-schema retainedSecretKeys=$bad (router on): expected type validation message: $(cat "$tmp/bad.err")"
done
must_fail "skip-schema duplicate retainedSecretKeys (router off)" --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=["RETIRED_HOOK_URL","RETIRED_HOOK_URL"]'
must_fail "skip-schema duplicate retainedSecretKeys (router on)" "${router[@]}" --set-json "$QUEUE_RULES" --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=["RETIRED_HOOK_URL","RETIRED_HOOK_URL"]'
if render "${base[@]}" --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=["https://hooks.example.test/in"]' \
  > "$tmp/bad.yaml" 2> "$tmp/bad.err"; then
  fail "a literal URL must fail the template check with the router off"
fi
grep -q 'must be an env-style Secret Manager key name' "$tmp/bad.err" || fail "expected the template validation message: $(cat "$tmp/bad.err")"

# Absent key, [], and valid list still render cleanly with schema validation skipped.
render "${base[@]}" --skip-schema-validation > "$tmp/skip-off-absent.yaml"
render "${base[@]}" --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=[]' > "$tmp/skip-off-empty.yaml"
render "${base[@]}" --skip-schema-validation --set-json "$RETAINED" > "$tmp/skip-off-valid.yaml"
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --skip-schema-validation > "$tmp/skip-on-absent.yaml"
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=[]' > "$tmp/skip-on-empty.yaml"
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" --skip-schema-validation --set-json "$RETAINED" > "$tmp/skip-on-valid.yaml"
check "$tmp/skip-off-absent.yaml" "$tmp/skip-off-empty.yaml" "$tmp/skip-off-valid.yaml" \
  "$tmp/skip-on-absent.yaml" "$tmp/skip-on-empty.yaml" "$tmp/skip-on-valid.yaml" <<'PY'
import sys
from keys import *
off_abs, _ = load(sys.argv[1])
off_emp, _ = load(sys.argv[2])
off_val, _ = load(sys.argv[3])
on_abs, _ = load(sys.argv[4])
on_emp, _ = load(sys.argv[5])
on_val, _ = load(sys.argv[6])
assert off_abs is None and off_emp is None
assert keys(off_val) == RETIRED, keys(off_val)
assert set(keys(on_abs)) == CORE and set(keys(on_emp)) == CORE
assert set(keys(on_val)) == CORE | set(RETIRED), keys(on_val)
print("skip-schema absent, empty, and valid retainedSecretKeys render ok")
PY

# Both callers independently enforce the centralized axle-hub.mentionRetainedSecretKeys helper.
for bad in 'null' '""'; do
  must_fail "externalsecrets.yaml only retainedSecretKeys=$bad (router off)" \
    -s templates/control-api/externalsecrets.yaml --skip-schema-validation --set-json "mentionRouter.retainedSecretKeys=$bad"
  grep -q 'mentionRouter.retainedSecretKeys must be a list of Secret Manager key names' "$tmp/bad.err" \
    || fail "externalsecrets.yaml only retainedSecretKeys=$bad (router off): expected type validation message: $(cat "$tmp/bad.err")"
  must_fail "deployment.yaml only retainedSecretKeys=$bad (router on)" \
    "${router[@]}" --set-json "$QUEUE_RULES" -s templates/control-api/deployment.yaml --skip-schema-validation --set-json "mentionRouter.retainedSecretKeys=$bad"
  grep -q 'mentionRouter.retainedSecretKeys must be a list of Secret Manager key names' "$tmp/bad.err" \
    || fail "deployment.yaml only retainedSecretKeys=$bad (router on): expected type validation message: $(cat "$tmp/bad.err")"
done
must_fail "externalsecrets.yaml only duplicate retainedSecretKeys (router off)" \
  -s templates/control-api/externalsecrets.yaml --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=["RETIRED_HOOK_URL","RETIRED_HOOK_URL"]'
grep -q 'mentionRouter.retainedSecretKeys lists RETIRED_HOOK_URL twice' "$tmp/bad.err" \
  || fail "externalsecrets.yaml only duplicate retainedSecretKeys (router off): expected duplicate message: $(cat "$tmp/bad.err")"
must_fail "deployment.yaml only duplicate retainedSecretKeys (router on)" \
  "${router[@]}" --set-json "$QUEUE_RULES" -s templates/control-api/deployment.yaml --skip-schema-validation --set-json 'mentionRouter.retainedSecretKeys=["RETIRED_HOOK_URL","RETIRED_HOOK_URL"]'
grep -q 'mentionRouter.retainedSecretKeys lists RETIRED_HOOK_URL twice' "$tmp/bad.err" \
  || fail "deployment.yaml only duplicate retainedSecretKeys (router on): expected duplicate message: $(cat "$tmp/bad.err")"

# Retained keys overlapping active assistantQueue keys and core mention-router keys
# are deduplicated to one ExternalSecret data entry each via ($mrKeys | uniq).
AQ_DOOR='assistantQueue.doors={"aq-fixture":{"enabled":true,"responders":[{"name":"webhook","priority":1,"route":{"type":"webhook","urlSecretKey":"DOOR_URL"},"kinds":["turn"]}]}}'
render "${base[@]}" --set assistantQueue.enabled=true \
  --set-json "$AQ_DOOR" \
  --set-json 'mentionRouter.retainedSecretKeys=["DOOR_URL","RETIRED_HOOK_AUTH"]' > "$tmp/overlap-aq-off.yaml"
render "${base[@]}" "${router[@]}" --set-json "$QUEUE_RULES" \
  --set assistantQueue.enabled=true \
  --set-json "$AQ_DOOR" \
  --set-json 'mentionRouter.retainedSecretKeys=["DOOR_URL","MATTERMOST_OUTGOING_WEBHOOK_TOKEN","MENTION_ROUTER_SIGNING_SECRET","RETIRED_HOOK_AUTH"]' > "$tmp/overlap-core-aq-on.yaml"
check "$tmp/overlap-aq-off.yaml" "$tmp/overlap-core-aq-on.yaml" <<'PY'
import sys
from keys import *
off_es, off_env = load(sys.argv[1])
assert_owner_pruning_policy(off_es)
off_keys = keys(off_es)
assert len(off_keys) == len(set(off_keys)), off_keys
assert set(off_keys) == {"MENTION_ROUTER_SIGNING_SECRET", "DOOR_URL", "RETIRED_HOOK_AUTH"}, off_keys
assert off_env.count("DOOR_URL") == 1, off_env
assert "RETIRED_HOOK_AUTH" not in off_env, off_env

on_es, on_env = load(sys.argv[2])
assert_owner_pruning_policy(on_es)
on_keys = keys(on_es)
assert len(on_keys) == len(set(on_keys)), on_keys
assert set(on_keys) == CORE | {"DOOR_URL", "RETIRED_HOOK_AUTH"}, on_keys
for k in ("MENTION_ROUTER_WEBHOOK_TOKEN", "MENTION_ROUTER_SIGNING_SECRET", "DOOR_URL"):
    assert on_env.count(k) == 1, (k, on_env.count(k))
assert "MATTERMOST_OUTGOING_WEBHOOK_TOKEN" not in on_env, on_env
assert "RETIRED_HOOK_AUTH" not in on_env, on_env
print("retained keys overlapping assistantQueue and core router keys are deduplicated")
PY
pass
