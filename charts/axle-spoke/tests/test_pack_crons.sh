#!/usr/bin/env bash
# Pack-declared crons (plan C06; Fleet Operations Guide section 13): the chart renders ConfigMap
# `pack-crons` with the applier script and its settings; the applier converges the gateway's job set
# to the pack's `crons[]` by declarationKey (add, edit in place, re-enable a disabled declared job,
# prune stale keys under the pack prefix) with the cron-job-authoring shape
# (--session isolated --light-context --timeout-seconds --no-deliver).
# The applier is exercised here in dry-run mode against a sample pack and a sample `cron list --json`.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); work=$(mktemp -d); fx="${CHART_DIR}/tests/fixtures/pack-crons"

# 1. Rendering: on by default, in hub mode too, off with pack.crons.enabled=false.
render > "$out"
assert_grep '^  name: pack-crons$' "$out" "pack-crons ConfigMap rendered by default"
python3 - "$out" "$work" <<'PY'
import sys, yaml, json, os
out, work = sys.argv[1:3]
for d in yaml.safe_load_all(open(out)):
    if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pack-crons":
        assert "apply-crons.mjs" in d["data"], "applier script missing"
        assert "watch-specialist-crons.sh" in d["data"], "specialist-crons watch script missing"
        s = json.loads(d["data"]["settings.json"])
        assert s == {"enabled": True, "prune": True, "declarationPrefix": "axle.", "defaultModel": "litellm/default"}, s  # no platformCrons while mailCrmIngest is off
        open(os.path.join(work, "apply-crons.mjs"), "w").write(d["data"]["apply-crons.mjs"])
        open(os.path.join(work, "watch-specialist-crons.sh"), "w").write(d["data"]["watch-specialist-crons.sh"])
        break
else:
    sys.exit("pack-crons ConfigMap not found")
print("configmap shape ok")
PY
sh -n "$work/watch-specialist-crons.sh" || fail "watch-specialist-crons.sh is not valid sh"
# Watch invokes the existing applier only: no new grant/raw exec/source of the overlay file.
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_grep 'node "\$apply" --pack "\$pack" --settings "\$settings" --extra "\$extra"' "$work/watch-specialist-crons.sh" "watch uses exact applier flags"
grep -qE -- '--grant|source |\beval ' "$work/watch-specialist-crons.sh" && fail "watch must not add grant/source/eval"
render --set tenant.slug=hub --set hub.enabled=true --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com \
       --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project \
       --set sidecar.identity.workloadPool=example-project.svc.id.goog > "$out"
grep -B3 -A0 '^  name: pack-crons$' "$out" | grep -q 'kind: ConfigMap' || fail "pack-crons ConfigMap in hub mode"
python3 - "$out" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pack-crons":
        assert d["metadata"]["namespace"] == "hub", d["metadata"]["namespace"]; print("hub namespace ok"); break
else:
    sys.exit("pack-crons ConfigMap not found in hub mode")
PY
render --set pack.crons.enabled=false > "$out"
assert_not_grep '^  name: pack-crons$' "$out" "no ConfigMap when pack.crons.enabled=false"
render --set pack.crons.prune=false --set pack.crons.declarationPrefix=axle.example. > "$out"
assert_grep '"prune": *false' "$out" "prune toggle rendered"
assert_grep '"declarationPrefix": *"axle.example."' "$out" "prefix rendered"

# 1b. Pod wiring (card C06.1): the gateway container mounts the ConfigMap at /axle/pack-crons and a
#     postStart hook waits for the gateway to answer, then runs the applier against /axle/pack.yaml.
#     The hook never fails the container (a failed converge is logged, not a restart loop) and it is
#     absent, mount and volume included, when pack.crons.enabled=false.
render > "$out"
python3 - "$out" "$work" <<'PY'
import sys, yaml, os
out, work = sys.argv[1:3]
for d in yaml.safe_load_all(open(out)):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway":
        spec = d["spec"]["template"]["spec"]; break
else:
    sys.exit("gateway Deployment not found")
vols = {v["name"]: v for v in spec["volumes"]}
assert vols["pack-crons"]["configMap"]["name"] == "pack-crons", vols.get("pack-crons")
gw = next(c for c in spec["containers"] if c["name"] == "gateway")
m = next(m for m in gw["volumeMounts"] if m["name"] == "pack-crons")
assert m["mountPath"] == "/axle/pack-crons" and m.get("readOnly") is True, m
cmd = gw["lifecycle"]["postStart"]["exec"]["command"]
assert cmd[0] == "/bin/sh", cmd
script = cmd[-1]
for needle in ("/axle/pack-crons/apply-crons.mjs", "--pack /axle/pack.yaml", "--settings /axle/pack-crons/settings.json",
               "--extra", "specialist-crons.json", "/axle/pack-crons/watch-specialist-crons.sh",
               "PACK_CRONS_WATCH_APPLIED", "start_watch", "/tmp/pack-crons.log"):
    assert needle in script, f"hook lacks {needle}"
assert "127.0.0.1:3737/healthz" in script, "hook waits on the gateway health endpoint"
assert "PACK_CRONS_HEALTH_TRIES:-60" in script and "PACK_CRONS_HEALTH_LIMIT:-160" in script, "health wait stays 180s, then through 480s"
assert "retrying in the background" in script, "a late healthz is retried, not abandoned at 180s"
assert "PACK_CRONS_WATCH_INTERVAL" in script or "watch-specialist-crons.sh" in script, "watch interval override path present"
assert script.rstrip().endswith("exit 0"), "hook must never fail the container"
# postStart returns before the health wait. Kubelet starts the next container only after it returns.
parent, _, tail = script.rpartition(") </dev/null >/dev/null 2>&1 &")
assert tail.strip() == "exit 0", tail
assert "until health_ok" in parent and "until health_ok" not in tail, "health wait must be inside the background job"
assert parent.lstrip().startswith("#") or parent.lstrip().startswith("(")
assert "\n(\n" in parent or parent.lstrip().startswith("(")
# The watch loop stays in the background job; the hook does not foreground it.
assert "start_watch" in script and script.count("exit 0") >= 1, "hook starts watch then exits"
assert "/bin/sh \"$watch\"" in script or "/bin/sh \"$watch\" </dev/null" in script or ' /bin/sh "$watch"' in script, "watch is launched via /bin/sh"
for c in spec["containers"]:
    if c["name"] != "gateway":
        # Helper containers carry a preStop drain hook (helperPreStop), never the pack-crons postStart or its mount.
        assert "postStart" not in c.get("lifecycle", {}) and not any(m["name"] == "pack-crons" for m in c.get("volumeMounts", [])), c["name"]
for c in spec.get("initContainers", []):
    assert not any(m["name"] == "pack-crons" for m in c.get("volumeMounts", [])), c["name"]
open(os.path.join(work, "hook.sh"), "w").write(script)
print("pod wiring ok")
PY
sh -n "$work/hook.sh" || fail "postStart hook is not valid sh"

# Late healthz: the foreground window returns and a background retry converges once the gateway answers.
# A window that never answers logs that jobs were not converged. Neither path fails the hook.
# PACK_CRONS_HEALTH_* shrinks the 180s/480s bounds so the test does not sleep.
python3 - "$work/hook.sh" "$work/hook-retry.sh" <<'PY'
import sys
src, dst = sys.argv[1:]
text = open(src).read().replace("/tmp/pack-crons.log", dst + ".log").replace("/tmp/memory-reindex.log", dst + ".reindex.log")
open(dst, "w").write(text)
PY
mkdir -p "$work/bin"
cat > "$work/bin/node" <<'SH'
#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$1" = "-e" ]; then
  n=0
  [ -f "$COUNT" ] && n=$(cat "$COUNT")
  n=$((n + 1))
  echo "$n" > "$COUNT"
  [ "$n" -ge "${HEALTH_OK_AT:-4}" ]
  exit $?
fi
echo apply >> "$APPLIED"
exit 0
SH
cat > "$work/bin/openclaw" <<'SH'
#!/bin/sh
exit 0
SH
chmod +x "$work/bin/node" "$work/bin/openclaw"
run_hook_retry() {
  rm -f "$work/hook-retry.sh.log" "$work/calls-retry" "$work/health-count" "$work/applied"
  PATH="$work/bin:$PATH" CALLS="$work/calls-retry" COUNT="$work/health-count" APPLIED="$work/applied" \
    PACK_CRONS_HEALTH_INTERVAL=0 PACK_CRONS_HEALTH_TRIES="$1" PACK_CRONS_HEALTH_LIMIT="$2" HEALTH_OK_AT="$3" \
    sh "$work/hook-retry.sh"
  for _ in $(seq 1 50); do
    [ -f "$work/hook-retry.sh.log" ] && grep -q "$4" "$work/hook-retry.sh.log" && return 0
    sleep 0.05
  done
  fail "hook retry did not log '$4' ($(cat "$work/hook-retry.sh.log" 2>/dev/null))"
}
run_hook_retry 2 5 4 "gateway answered"
grep -q "retrying in the background" "$work/hook-retry.sh.log" || fail "late healthz should retry in the background: $(cat "$work/hook-retry.sh.log")"
for _ in $(seq 1 50); do [ -s "$work/applied" ] && break; sleep 0.05; done
[ -s "$work/applied" ] || fail "background retry did not run the applier"
run_hook_retry 1 1 99 "jobs not converged"
[ ! -s "$work/applied" ] || fail "a healthz that never answers must not run the applier"
# The hook's own exit is 0 on both paths (run_hook_retry would have failed the script above if sh aborted).

render --set gateway.port=4000 --set gateway.probes.livenessPath=/livez > "$out"
assert_grep '127\.0\.0\.1:4000/livez' "$out" "hook follows gateway.port and the liveness path"
render --set pack.crons.enabled=false > "$out"
assert_not_grep 'pack-crons' "$out" "no mount, volume or hook when pack.crons.enabled=false"
assert_not_grep 'postStart' "$out" "no postStart hook when pack.crons.enabled=false"

# 2. The applier in dry-run: sample pack (two crons) against a sample job list.
#    The pod parses /axle/pack.yaml with OpenClaw's bundled `yaml` module; when no yaml module resolves
#    here the same manifest is fed as JSON (the applier accepts both), so the convergence logic is tested
#    either way and the YAML path is reported as skipped.
pack="$fx/pack.yaml"
if ! node -e "require('yaml')" >/dev/null 2>&1; then
  python3 -c 'import sys, yaml, json; json.dump(yaml.safe_load(open(sys.argv[1])), open(sys.argv[2], "w"))' "$pack" "$work/pack.json"
  pack="$work/pack.json"; echo "SKIP (yaml module): applier fed the manifest as JSON"
fi
run_applier() { node "$work/apply-crons.mjs" --pack "$pack" --jobs "$fx/jobs.json" --dry-run "$@"; }
plan=$(run_applier) || fail "applier exited non-zero: $plan"
echo "$plan" > "$work/plan.txt"

# nightly-review exists under its key with a different schedule: edited in place, never added twice.
assert_grep '^openclaw cron edit j1 ' "$work/plan.txt" "existing declaration is edited by id"
assert_not_grep 'cron add .*axle\.example\.nightly' "$work/plan.txt" "existing declaration is not added again"
line=$(grep '^openclaw cron edit j1 ' "$work/plan.txt")
for flag in "--name nightly-review" "--agent main" "--cron '0 2 \* \* \*'" "--tz UTC" "--session isolated" "--light-context" "--timeout-seconds 600" "--no-deliver" "--tools 'control_api_request,rag/\*'" "--model litellm/default"; do
  echo "$line" | grep -qE -- "$flag" || fail "edit line lacks $flag: $line"
done
echo "$line" | grep -q -- "--description '\[\[owner:main\]\] \[\[necessity:review\]\] \[\[cost_center:example\]\] Nightly review" || fail "owner/necessity/cost_center tags on the description: $line"
echo "$line" | grep -q "post one summary comment" || fail "multi-line message carried: $line"
# tick is new: added with its declaration key and the interval schedule.
line=$(grep '^openclaw cron add ' "$work/plan.txt" | grep 'axle\.example\.tick') || fail "tick is added"
for flag in "--name tick" "--declaration-key axle.example.tick" "--agent main" "--every 30m" "--session isolated" "--light-context" "--timeout-seconds 300" "--no-deliver"; do
  echo "$line" | grep -qE -- "$flag" || fail "add line lacks $flag: $line"
done
echo "$line" | grep -qE -- "--cron|--tools|--model" && fail "add line carries flags the cron did not declare: $line"
# Stale key under the pack prefix is pruned; foreign keys and hand-made jobs without a key are untouched.
assert_grep '^openclaw cron remove j2$' "$work/plan.txt" "stale axle.example.old-job pruned"
assert_not_grep 'remove hb-1' "$work/plan.txt" "heartbeat untouched"
assert_not_grep 'remove hand-1' "$work/plan.txt" "hand-made job without a declaration key untouched"
assert_eq "$(grep -c '^openclaw cron ' "$work/plan.txt")" "3" "exactly one edit, one add, one remove"
# --no-prune keeps the stale job; a narrower prefix limits pruning to that family.
run_applier --no-prune > "$work/plan2.txt"
assert_not_grep 'cron remove' "$work/plan2.txt" "no prune when disabled"
run_applier --prefix axle.other. > "$work/plan3.txt"
assert_not_grep 'cron remove' "$work/plan3.txt" "prune only under the configured prefix"
# Idempotence: a job list that already matches produces no commands.
python3 - "$fx/jobs.json" "$work/converged.json" <<'PY'
import sys, json
d = json.load(open(sys.argv[1]))
d["jobs"] = [j for j in d["jobs"] if j.get("declarationKey") != "axle.example.old-job"]
for j in d["jobs"]:
    if j.get("declarationKey") == "axle.example.nightly":
        j["schedule"] = {"kind": "cron", "expr": "0 2 * * *", "tz": "UTC"}
        j["payload"] = {"kind": "agentTurn", "message": "Run the nightly review skill for the last 24 hours and post one summary comment\non the EPIC card.",
                        "timeoutSeconds": 600, "lightContext": True, "toolsAllow": ["control_api_request", "rag/*"], "model": "litellm/default"}
        j["delivery"] = {"mode": "none"}
        j["description"] = "[[owner:main]] [[necessity:review]] [[cost_center:example]] Nightly review of yesterday's cards."
d["jobs"].append({"id": "j3", "declarationKey": "axle.example.tick", "agentId": "main", "name": "tick",
                  "schedule": {"kind": "every", "everyMs": 1800000}, "sessionTarget": "isolated",
                  "payload": {"kind": "agentTurn", "message": "Check the board for cards without a report in the last hour.", "timeoutSeconds": 300, "lightContext": True},
                  "delivery": {"mode": "none"}, "description": "[[owner:main]] [[necessity:ops]] [[cost_center:example]]"})
json.dump(d, open(sys.argv[2], "w"))
PY
node "$work/apply-crons.mjs" --pack "$pack" --jobs "$work/converged.json" --dry-run > "$work/plan4.txt" || fail "converged run failed"
assert_eq "$(grep -c '^openclaw cron ' "$work/plan4.txt" || true)" "0" "a converged job set produces no commands"
# A declared job OpenClaw has disabled is enabled, even when the rest of the shape already matches.
# cron edit does not flip that bit. An undeclared disabled job (heartbeat) is left disabled.
# A disabled stale key under the prefix is pruned, not enabled.
python3 - "$work/converged.json" "$work/disabled.json" <<'PY'
import sys, json
d = json.load(open(sys.argv[1]))
for j in d["jobs"]:
    if j.get("declarationKey") == "axle.example.nightly":
        j["enabled"] = False
d["jobs"].append({"id": "hb-off", "declarationKey": "heartbeat:main", "enabled": False, "name": "Heartbeat (main)",
                  "schedule": {"kind": "every", "everyMs": 1800000}})
d["jobs"].append({"id": "stale-off", "declarationKey": "axle.example.old-job", "enabled": False, "agentId": "main",
                  "name": "old-job", "schedule": {"kind": "cron", "expr": "0 4 * * *", "tz": "UTC"}})
json.dump(d, open(sys.argv[2], "w"))
PY
node "$work/apply-crons.mjs" --pack "$pack" --jobs "$work/disabled.json" --dry-run > "$work/plan-en.txt" || fail "disabled declared job run failed"
assert_grep '^openclaw cron enable j1$' "$work/plan-en.txt" "a disabled declared job is enabled"
assert_not_grep 'enable hb-off' "$work/plan-en.txt" "an undeclared disabled job is not enabled"
assert_grep '^openclaw cron remove stale-off$' "$work/plan-en.txt" "a disabled stale key is pruned"
assert_not_grep 'enable stale-off' "$work/plan-en.txt" "a stale key is not enabled"
# A declared job that is disabled and also drifted is edited, then enabled.
python3 - "$fx/jobs.json" "$work/disabled-drift.json" <<'PY'
import sys, json
d = json.load(open(sys.argv[1]))
for j in d["jobs"]:
    if j.get("declarationKey") == "axle.example.nightly":
        j["enabled"] = False
json.dump(d, open(sys.argv[2], "w"))
PY
node "$work/apply-crons.mjs" --pack "$pack" --jobs "$work/disabled-drift.json" --dry-run --no-prune > "$work/plan-en2.txt" || fail "disabled drifted job run failed"
assert_grep '^openclaw cron edit j1 ' "$work/plan-en2.txt" "a drifted disabled job is still edited"
assert_grep '^openclaw cron enable j1$' "$work/plan-en2.txt" "a drifted disabled job is enabled after the edit"
# Explicitly enabled (and a missing enabled bit, covered above) produces no enable command.
python3 - "$work/converged.json" "$work/enabled.json" <<'PY'
import sys, json
d = json.load(open(sys.argv[1]))
for j in d["jobs"]:
    j["enabled"] = True
json.dump(d, open(sys.argv[2], "w"))
PY
node "$work/apply-crons.mjs" --pack "$pack" --jobs "$work/enabled.json" --dry-run > "$work/plan-en3.txt" || fail "already-enabled run failed"
assert_not_grep 'cron enable' "$work/plan-en3.txt" "an enabled declared job is not enabled again"
# A pack without crons is a no-op (spoke-base today) and does not prune foreign keys.
python3 -c 'import json,sys; json.dump({"name":"bare","personas":[{"id":"main"}]}, open(sys.argv[1],"w"))' "$work/bare.json"
node "$work/apply-crons.mjs" --pack "$work/bare.json" --jobs "$fx/jobs.json" --dry-run --prefix axle.bare. > "$work/plan5.txt" || fail "bare pack run failed"
assert_eq "$(grep -c '^openclaw cron ' "$work/plan5.txt" || true)" "0" "a pack without crons changes nothing"
# 3. pack.crons.defaultModel (Casey 2026-10-01: scheduled work on the best open-source Fireworks model): declared jobs
#    without a model and other isolated jobs without a payload model get it; main-session jobs, jobs with a model and
#    OpenClaw's system-owned skill-collection-review:* jobs are left alone; a refused edit there is soft.
render --set pack.crons.defaultModel=litellm/kimi-k3-high > "$out"
assert_grep '"defaultModel": *"litellm/kimi-k3-high"' "$out" "defaultModel rendered into settings.json"
cat > "$work/jobs-dm.json" <<'J'
{"jobs": [
 {"id": "iso-1", "name": "dreaming", "declarationKey": "memory-core:memory-dreaming-promotion", "sessionTarget": "isolated", "payload": {"kind": "agentTurn"}},
 {"id": "iso-2", "name": "has-model", "sessionTarget": "isolated", "payload": {"kind": "agentTurn", "model": "litellm/default"}},
 {"id": "sys-1", "name": "skill-collection-review-main", "declarationKey": "skill-collection-review:main", "sessionTarget": "isolated", "payload": {}},
 {"id": "main-1", "name": "heartbeat-main", "sessionTarget": "main", "payload": {}}
]}
J
plan=$(node "$work/apply-crons.mjs" --pack "$pack" --jobs "$work/jobs-dm.json" --dry-run --no-prune --default-model litellm/kimi-k3-high) || fail "applier with default model: $plan"
echo "$plan" > "$work/plan-dm.txt"
assert_grep '^openclaw cron edit iso-1 --model litellm/kimi-k3-high$' "$work/plan-dm.txt" "isolated job without a model gets the default"
assert_not_grep 'iso-2|sys-1|main-1' "$work/plan-dm.txt" "jobs with a model, system-owned and main-session jobs untouched"
grep '^openclaw cron add ' "$work/plan-dm.txt" | grep 'axle\.example\.tick' | grep -q -- '--model litellm/kimi-k3-high' || fail "a declared job without a model is added with the default"
grep 'nightly' "$work/plan-dm.txt" | grep -q -- '--model litellm/default' || fail "a declared job keeps its own model over the default"

# 4. Platform crons (values mailCrmIngest; skill mail-crm-ingest): one job rendered into settings.platformCrons,
#    applied next to the pack's crons, its mode enforced by the tool allowlist (dry-run: CRM read only; apply
#    adds create/update/note; delete never), delivery announced to the configured channel. Off by default:
#    settings.json then has no platformCrons key (asserted in section 1).
render --set mailCrmIngest.enabled=true --set mailCrmIngest.provider=outlook --set mailCrmIngest.cron='20 2 * * *' \
       --set mailCrmIngest.tz=America/Chicago --set mailCrmIngest.deliver=mattermost:channel:abc123 \
       --set mailCrmIngest.account=sales_bot > "$out"
python3 - "$out" "$work/settings-mci.json" <<'PY'
import sys, yaml, json
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pack-crons":
        s = json.loads(d["data"]["settings.json"]); break
else:
    sys.exit("pack-crons ConfigMap not found")
(job,) = s["platformCrons"]
assert job["declarationKey"] == "axle.platform.mail-crm-ingest" and job["agent"] == "main", job
assert "outlook__outlook_list_mailboxes" in job["tools"] and "crm__crm_query_records" in job["tools"], job["tools"]
assert not any(t.startswith("gmail__") for t in job["tools"]), job["tools"]
assert not any(w in t for t in job["tools"] for w in ("create", "update", "delete")), "dry-run has no CRM writes: %s" % job["tools"]
assert "mode dry-run" in job["message"] and "outlook_list_mailboxes" in job["message"], job["message"]
json.dump(s, open(sys.argv[2], "w"))
print("platform cron (dry-run) ok")
PY
plan=$(node "$work/apply-crons.mjs" --pack "$work/bare.json" --settings "$work/settings-mci.json" --jobs "$fx/jobs.json" --dry-run) || fail "applier with platform crons: $plan"
line=$(echo "$plan" | grep '^openclaw cron add ' | grep 'axle\.platform\.mail-crm-ingest') || fail "platform cron is added: $plan"
for flag in "--agent main" "--cron '20 2 \* \* \*'" "--tz America/Chicago" "--announce --channel mattermost --to channel:abc123 --best-effort-deliver" "--account sales_bot"; do
  echo "$line" | grep -qE -- "$flag" || fail "platform cron add lacks $flag: $line"
done
echo "$line" | grep -q -- "--no-deliver" && fail "announced job must not carry --no-deliver: $line"
render --set mailCrmIngest.enabled=true --set mailCrmIngest.mode=apply > "$out"
python3 - "$out" <<'PY'
import sys, yaml, json
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pack-crons":
        (job,) = json.loads(d["data"]["settings.json"])["platformCrons"]; break
t = job["tools"]
assert {"gmail__gmail_list_mailboxes", "crm__crm_create_record", "crm__crm_update_record", "crm__crm_create_note"} <= set(t), t
assert not any("delete" in x for x in t), t
assert "deliver" not in job, job
assert "ONBOARDING" in job["message"] and "backfillFrom" in job["message"], "apply runs carry the onboarding instruction"
print("platform cron (apply) ok")
PY
render --set mailCrmIngest.enabled=true --set mailCrmIngest.provider=imap > /dev/null 2>&1 && fail "schema refuses an unknown provider"
render --set mailCrmIngest.enabled=true --set mailCrmIngest.backfillFrom=yesterday > /dev/null 2>&1 && fail "schema refuses a free-text backfillFrom"
render --set mailCrmIngest.enabled=true --set mailCrmIngest.backfillFrom=2024-01-31 > "$out" || fail "a date backfillFrom renders"
assert_grep 'backfillFrom' "$out" "backfillFrom reaches the settings file step"
render --set mailCrmIngest.enabled=true --set-json 'mailCrmIngest.ignore={"domains":["Not A Domain"]}' > /dev/null 2>&1 && fail "schema refuses an invalid ignore domain"
render --set mailCrmIngest.enabled=true --set-json 'mailCrmIngest.ignore={"domains":["example.com"],"emails":["a@example.com"],"companies":["Acme"]}' > "$out" || fail "valid ignore lists render"
assert_grep 'mail-crm-ingest.settings.json' "$out" "compose-config writes the settings file"

# 4b. mailCrmIngest.settingsOnly: execute the rendered compose-config Mail->CRM snippet (not a
#     mirrored copy) against a temp state tree. Postures: default (no file, no cron), settingsOnly
#     dry-run (file, no cron), enabled (file + cron); also removal when disabled and dry-run enforce.
python3 - "$CHART_DIR" "${HELM}" <<'PY'
import json, os, stat, subprocess, sys, tempfile, textwrap, yaml

CHART, HELM = sys.argv[1], sys.argv[2]
MARKER = "# Mail -> CRM ingest settings"
END = 'print("compose-config ok")'
SETTINGS = "mail-crm-ingest.settings.json"

def render(*sets):
    cmd = [HELM, "template", "test-release", CHART, *sets]
    return subprocess.check_output(cmd, text=True)

def pack_crons(rendered):
    for d in yaml.safe_load_all(rendered):
        if d and d.get("kind") == "ConfigMap" and d["metadata"]["name"] == "pack-crons":
            return json.loads(d["data"]["settings.json"])
    raise SystemExit("pack-crons ConfigMap not found")

def extract_mci_snippet(rendered):
    dep = next(d for d in yaml.safe_load_all(rendered) if d and d.get("kind") == "Deployment" and d["metadata"]["name"] == "gateway")
    script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
    if MARKER not in script or END not in script:
        raise SystemExit("compose-config missing Mail->CRM markers")
    block = script.split(MARKER, 1)[1].split(END, 1)[0]
    return textwrap.dedent(MARKER + block)

def prepare_tree(tmp):
    state = os.path.join(tmp, "state")
    personas = os.path.join(tmp, "pack", "defaults", "personas")
    for pid in ("main", "engineering"):
        os.makedirs(os.path.join(personas, pid), mode=0o750)
    os.makedirs(os.path.join(state, "workspace", "personas", "imported-one"), mode=0o750)
    return state, personas

def settings_paths(state):
    ws = os.path.join(state, "workspace")
    return [
        os.path.join(ws, SETTINGS),
        os.path.join(ws, "main", SETTINGS),
        os.path.join(ws, "engineering", SETTINGS),
        os.path.join(ws, "personas", "imported-one", SETTINGS),
    ]

def run_snippet(snippet, state, personas):
    preamble = (
        "import json, os, sys\n"
        f"state = {state!r}\n"
        f"personas = {personas!r}\n"
        "def pack_isdir(path):\n"
        "    return os.path.isdir(path) and not os.path.islink(path)\n"
        "def pack_listdir(path):\n"
        "    if not pack_isdir(path):\n"
        "        return []\n"
        "    return sorted(os.listdir(path))\n"
    )
    r = subprocess.run([sys.executable, "-c", preamble + "\n" + snippet], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"snippet failed:\n{r.stderr or r.stdout}")
    return r.stdout

def assert_no_settings(state):
    for p in settings_paths(state):
        assert not os.path.exists(p), f"unexpected settings file: {p}"

def assert_settings(state, *, provider, mode):
    paths = settings_paths(state)
    for p in paths:
        assert os.path.isfile(p), f"missing settings: {p}"
        mode_bits = stat.S_IMODE(os.stat(p).st_mode)
        assert mode_bits == 0o640, f"{p} mode {oct(mode_bits)} != 0o640"
        doc = json.load(open(p, encoding="utf-8"))
        assert doc.get("provider") == provider and doc.get("mode") == mode, (p, doc)
        assert "_note" in doc and doc.get("agent") == "main", doc
    assert len({open(p, encoding="utf-8").read() for p in paths}) == 1

# --- default: no cron, execute snippet => no settings (and removes leftovers) ---
rendered = render()
s = pack_crons(rendered)
assert "platformCrons" not in s, s
snippet = extract_mci_snippet(rendered)
tmp = tempfile.mkdtemp(); state, personas = prepare_tree(tmp)
# Plant stale files that disabled posture must remove.
for p in settings_paths(state):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write('{"stale":true}\n'); os.chmod(p, 0o640)
run_snippet(snippet, state, personas)
assert_no_settings(state)
print("default: no platform cron; executed snippet removes settings ok")

# --- settingsOnly dry-run: file seeded, no cron ---
rendered = render("--set", "mailCrmIngest.settingsOnly=true", "--set", "mailCrmIngest.provider=outlook", "--set", "mailCrmIngest.mode=dry-run")
s = pack_crons(rendered)
assert "platformCrons" not in s, s
snippet = extract_mci_snippet(rendered)
tmp = tempfile.mkdtemp(); state, personas = prepare_tree(tmp)
run_snippet(snippet, state, personas)
assert_settings(state, provider="outlook", mode="dry-run")
print("settingsOnly dry-run: executed snippet seeds workspaces, no platform cron ok")

# --- enabled apply: file seeded + platform cron ---
rendered = render("--set", "mailCrmIngest.enabled=true", "--set", "mailCrmIngest.provider=gmail", "--set", "mailCrmIngest.mode=apply")
s = pack_crons(rendered)
(job,) = s["platformCrons"]
assert job["declarationKey"] == "axle.platform.mail-crm-ingest", job
assert "crm__crm_create_note" in job["tools"], job["tools"]
snippet = extract_mci_snippet(rendered)
tmp = tempfile.mkdtemp(); state, personas = prepare_tree(tmp)
run_snippet(snippet, state, personas)
assert_settings(state, provider="gmail", mode="apply")
print("enabled apply: executed snippet seeds settings + platform cron ok")

# --- removal after settingsOnly: re-run default snippet clears files ---
rendered_default = render()
run_snippet(extract_mci_snippet(rendered_default), state, personas)
assert_no_settings(state)
print("disabled after seed: executed snippet removes settings ok")

# --- settingsOnly + mode apply rejected ---
err = subprocess.run([HELM, "template", "test-release", CHART,
                      "--set", "mailCrmIngest.settingsOnly=true", "--set", "mailCrmIngest.mode=apply"],
                     capture_output=True, text=True)
assert err.returncode != 0, "settingsOnly + mode apply must fail"
assert "mailCrmIngest.settingsOnly requires mode: dry-run" in (err.stderr + err.stdout)
print("settingsOnly+apply rejected ok")

# --- enabled supersedes settingsOnly for cron ---
rendered = render("--set", "mailCrmIngest.enabled=true", "--set", "mailCrmIngest.settingsOnly=true", "--set", "mailCrmIngest.mode=apply")
(job,) = pack_crons(rendered)["platformCrons"]
assert job["declarationKey"] == "axle.platform.mail-crm-ingest"
assert "crm__crm_create_note" in job["tools"]
print("enabled+settingsOnly+apply: platform cron kept ok")
PY
# 5. Specialist-crons watch (U9 boot race): bounded integration against the rendered watch script with a
#    stub applier. Late file creation, update, empty-list retirement -> exactly one apply per new hash;
#    unchanged polls do not re-apply; failed apply retries; missing/invalid fail-closed (no prune apply).
watch="$work/watch-specialist-crons.sh"
extra="$work/specialist-crons.json"
alog="$work/watch.log"
acalls="$work/apply-calls"
afail="$work/apply-fail"
rm -f "$extra" "$alog" "$acalls" "$afail"
cat > "$work/fake-apply.cjs" <<'JS'
const fs = require("fs");
const calls = process.env.APPLY_CALLS;
fs.appendFileSync(calls, process.argv.slice(2).join(" ") + "\n");
if (process.env.APPLY_STDOUT) process.stdout.write(process.env.APPLY_STDOUT);
const fail = process.env.APPLY_FAIL;
if (fail && fs.existsSync(fail)) {
  const n = Number(fs.readFileSync(fail, "utf8") || "0");
  fs.writeFileSync(fail, String(n + 1));
  if (n < Number(process.env.APPLY_FAIL_TIMES || "1")) process.exit(1);
}
process.exit(0);
JS
run_watch() {
  PACK_CRONS_EXTRA="$extra" PACK_CRONS_LOG="$alog" PACK_CRONS_APPLY="$work/fake-apply.cjs" \
    PACK_CRONS_PACK=/axle/pack.yaml PACK_CRONS_SETTINGS=/axle/pack-crons/settings.json \
    PACK_CRONS_WATCH_INTERVAL="${1:-0.05}" PACK_CRONS_WATCH_APPLIED="${2-}" APPLY_CALLS="$acalls" \
    APPLY_FAIL="$afail" APPLY_FAIL_TIMES="${3:-1}" \
    PACK_CRONS_MIRROR="${PACK_CRONS_MIRROR-}" PACK_CRONS_LOG_CAP="${PACK_CRONS_LOG_CAP:-65536}" \
    PACK_CRONS_MIRROR_CAP="${PACK_CRONS_MIRROR_CAP:-8192}" PACK_CRONS_WATCH_CHUNK="$work/watch.chunk" \
    /bin/sh "$watch" </dev/null >/dev/null 2>&1 &
  echo $! > "$work/watch.pid"
}
stop_watch() {
  if [ -f "$work/watch.pid" ]; then
    kill "$(cat "$work/watch.pid")" 2>/dev/null || true
    wait "$(cat "$work/watch.pid")" 2>/dev/null || true
    rm -f "$work/watch.pid"
  fi
}
trap 'stop_watch' EXIT
wait_calls() {
  local want=$1
  for _ in $(seq 1 80); do
    [ -f "$acalls" ] && [ "$(wc -l < "$acalls" | tr -d ' ')" -ge "$want" ] && return 0
    sleep 0.05
  done
  fail "expected >= $want apply calls, got ($(cat "$acalls" 2>/dev/null))"
}
assert_calls() {
  assert_eq "$(wc -l < "$acalls" | tr -d ' ')" "$1" "$2"
  # read returns 1 at EOF; keep set -e from aborting the test on a normal end-of-file.
  while IFS= read -r line || [ -n "$line" ]; do
    echo "$line" | grep -q -- '--pack /axle/pack.yaml' || fail "apply missing --pack: $line"
    echo "$line" | grep -q -- '--settings /axle/pack-crons/settings.json' || fail "apply missing --settings: $line"
    echo "$line" | grep -q -- "--extra $extra" || fail "apply missing --extra: $line"
    if echo "$line" | grep -qE -- '--grant| --source |raw.exec'; then fail "unexpected grant/source on apply: $line"; fi
  done < "$acalls"
}

# missing -> fail-closed (no apply), even with empty seed
rm -f "$extra" "$acalls" "$alog"
run_watch 0.05 ""
sleep 0.25
stop_watch
[ ! -s "$acalls" ] || fail "missing file must not apply: $(cat "$acalls")"
grep -q 'fail-closed' "$alog" || fail "missing file should log fail-closed"
# seeded missing (post pack-only converge) stays quiet until the file appears
rm -f "$acalls" "$alog"
run_watch 0.05 "missing"
sleep 0.2
stop_watch
[ ! -s "$acalls" ] || fail "seeded-missing steady state must not apply: $(cat "$acalls")"
if [ -f "$alog" ] && grep -q 'fail-closed' "$alog"; then fail "seeded-missing steady state must stay quiet"; fi

# invalid JSON -> fail-closed
rm -f "$acalls" "$alog"
printf '{not json' > "$extra"
run_watch 0.05 ""
sleep 0.25
stop_watch
[ ! -s "$acalls" ] || fail "invalid file must not apply: $(cat "$acalls")"
grep -q 'fail-closed' "$alog" || fail "invalid file should log fail-closed"

# late 4-job file creation (seeded as missing, like a successful pack-only initial converge)
rm -f "$acalls" "$alog"
rm -f "$extra"
run_watch 0.05 "missing"
sleep 0.15
[ ! -s "$acalls" ] || fail "seeded-missing must not apply before the file appears"
cat > "$extra" <<'JSON'
[
  {"declarationKey":"axle.specialist.accounting.books-daily","name":"books-daily","agent":"accounting","every":"1d","timeoutSeconds":600,"message":"daily"},
  {"declarationKey":"axle.specialist.accounting.books-weekly","name":"books-weekly","agent":"accounting","cron":"0 3 * * 1","timeoutSeconds":600,"message":"weekly"},
  {"declarationKey":"axle.specialist.accounting.held-items","name":"held-items","agent":"accounting","cron":"0 4 * * 1","timeoutSeconds":900,"message":"held"},
  {"declarationKey":"axle.specialist.accounting.month-end","name":"month-end","agent":"accounting","cron":"0 5 1 * *","timeoutSeconds":1200,"message":"month"}
]
JSON
wait_calls 1
sleep 0.2
assert_calls 1 "late 4-job file triggers exactly one apply"

# update -> exactly one more apply; unchanged polls do not mutate
cat > "$extra" <<'JSON'
[
  {"declarationKey":"axle.specialist.accounting.books-daily","name":"books-daily","agent":"accounting","every":"12h","timeoutSeconds":600,"message":"daily-updated"}
]
JSON
wait_calls 2
sleep 0.25
assert_calls 2 "update triggers exactly one more apply (unchanged polls quiet)"

# valid empty list (retirement) -> one more apply
printf '[]\n' > "$extra"
wait_calls 3
sleep 0.2
assert_calls 3 "empty list retirement triggers exactly one apply"

# failed apply retries until success; hash not marked done on failure
stop_watch
rm -f "$acalls" "$alog"
echo 0 > "$afail"
printf '[{"declarationKey":"axle.specialist.accounting.retry","name":"retry","agent":"accounting","every":"1h","timeoutSeconds":300,"message":"retry"}]\n' > "$extra"
# APPLY_FAIL_TIMES=1 -> first call fails, second succeeds (exactly two applies).
run_watch 0.05 "" 1
wait_calls 2
sleep 0.15
assert_calls 2 "failed apply retries until success"
grep -q 'will retry' "$alog" || fail "failed apply should log retry"
stop_watch
rm -f "$afail"

# object form {crons:[...]} is valid; wrong shape is invalid/fail-closed
rm -f "$acalls" "$alog"
printf '{"crons":[]}\n' > "$extra"
run_watch 0.05 "missing"
wait_calls 1
stop_watch
assert_calls 1 "{crons:[]} empty retirement applies once"
rm -f "$acalls" "$alog"
printf '{"jobs":[]}\n' > "$extra"
run_watch 0.05 ""
sleep 0.25
stop_watch
[ ! -s "$acalls" ] || fail "wrong-shape object must fail-closed: $(cat "$acalls")"

# Mirror sink (PACK_CRONS_MIRROR): watch must not replay historical log / large sentinel; output stays
# bounded across repeated failures and two subsequent hash changes. Abstract sink so macOS without
# /proc still asserts (production uses /proc/1/fd/1 when MIRROR is unset).
msink="$work/mirror.sink"
sentinel="SENTINEL_INITIAL_$(python3 -c 'print("Z"*6000)')"
rm -f "$acalls" "$msink" "$afail"
# Authoritative log already has a large historical payload (simulates prior postStart output).
{ printf '%s\n' "$sentinel"; printf 'pack-crons: historical one-shot converge payload\n'; } > "$alog"
echo 0 > "$afail"
printf '[{"declarationKey":"axle.specialist.accounting.m1","name":"m1","agent":"accounting","every":"1h","timeoutSeconds":300,"message":"m1"}]\n' > "$extra"
PACK_CRONS_MIRROR="$msink" PACK_CRONS_LOG_CAP=4096 PACK_CRONS_MIRROR_CAP=1024 \
  APPLY_STDOUT="apply-chunk-m1-not-sentinel\n" run_watch 0.05 "" 5
# Several failed retries (hash not marked done).
wait_calls 3
sleep 0.2
# Clear fail so the next polls can succeed, then two hash changes.
rm -f "$afail"
wait_calls 4
printf '[{"declarationKey":"axle.specialist.accounting.m2","name":"m2","agent":"accounting","every":"2h","timeoutSeconds":300,"message":"m2"}]\n' > "$extra"
wait_calls 5
printf '[]\n' > "$extra"
wait_calls 6
sleep 0.15
stop_watch
# No replay of the pre-seeded sentinel / historical payload into the mirror sink.
if grep -q 'SENTINEL_INITIAL_' "$msink" 2>/dev/null; then fail "mirror replayed historical sentinel: $(wc -c <"$msink") bytes"; fi
if grep -q 'historical one-shot' "$msink" 2>/dev/null; then fail "mirror replayed historical postStart line"; fi
grep -q 'changed; converging' "$msink" || fail "mirror should include new change status"
grep -q 'will retry' "$msink" || fail "mirror should include retry status (not full history)"
# Bound: mirror stays well under 2x sentinel and under a fixed quiet-probe-friendly ceiling.
msize=$(wc -c <"$msink" | tr -d ' ')
[ "$msize" -lt 8000 ] || fail "mirror sink unbounded ($msize bytes)"
# Authoritative log still exists and is rotated to the test cap (4096), not grown without bound.
[ -f "$alog" ] || fail "authoritative log missing"
lsize=$(wc -c <"$alog" | tr -d ' ')
[ "$lsize" -le 4096 ] || fail "authoritative log exceeded rotate cap ($lsize > 4096)"
# state_of hashes the same bytes it parsed (m1->m2->[] above); helper must read the file once.
assert_grep 'buf = fs.readFileSync\(path\)' "$watch" "state_of single bounded read"
assert_grep 'createHash\("sha256"\)\.update\(buf\)' "$watch" "state_of hashes same buffer"
assert_eq "$(grep -c 'readFileSync(path)' "$watch" | tr -d ' ')" "1" "state_of must not double-read path"

rm -rf "$work"
pass
