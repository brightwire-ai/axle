#!/usr/bin/env bash
# Runs without helm: layering law and template hygiene.
source "$(dirname "$0")/lib.sh"

# 1. Core knows no tenants, hostnames or projects.
PATTERN='client-canary|civil'.'glyph|[a-z0-9-]+\.brightwire\.ai|projects/[0-9]{6,}|\b[0-9]{12}\b'
if grep -rnE --exclude-dir=tests -e "$PATTERN" "${CHART_DIR}"; then
  fail "tenant or environment identifiers found in chart"
fi

# 2. Balanced Go template braces and no tabs in templates. The bootstrap script
#    embeds JSON whose `}}` is not a template delimiter, so it is only tab-checked
#    (test_render.sh proves it renders).
while IFS= read -r f; do
  ! grep -qP '\t' "$f" || fail "tab character in $f"
  case "$f" in *realm-bootstrap-configmap.yaml) continue ;; esac
  open=$(grep -o '{{' "$f" | wc -l); close=$(grep -o '}}' "$f" | wc -l)
  assert_eq "$open" "$close" "unbalanced {{ }} in $f"
done < <(find "${CHART_DIR}/templates" -type f)

# 3. Every image default is digest-pinned; no :latest anywhere.
! grep -rnE ':latest' "${CHART_DIR}/values.yaml" "${CHART_DIR}/templates" || fail ":latest image reference"
grep -E '^\s+image: .*@sha256:[0-9a-f]{64}$' "${CHART_DIR}/values.yaml" | grep -c '' | grep -qE '^9$' || fail "expected 9 digest-pinned image defaults in values.yaml (realm bootstrap, control-api, governed gateway, runner, runner egress proxy, chat hooks, mcp-axle, render, gotenberg, mcp-akaunting)"

# 4. values.schema.json is valid JSON, forbids unknown top-level keys, and pins prompt logging off.
python3 - "${CHART_DIR}/values.schema.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
assert s["additionalProperties"] is False
assert s["properties"]["llmProxy"]["properties"]["promptLogging"]["const"] is False
assert s["properties"]["platformSecrets"]["properties"]["prefix"]["const"] == "platform--"
PY

# 5. MCP package manifests in the chart are byte-identical to the package sources
#    (services/mcp/<name>/tools.yaml is the contract; the chart carries a copy).
for f in "${CHART_DIR}"/files/mcp/*/tools.yaml; do
  name=$(basename "$(dirname "$f")")
  src="${CHART_DIR}/../../services/mcp/${name}/tools.yaml"
  [ -f "$src" ] || fail "no package source for chart manifest ${name}"
  cmp -s "$f" "$src" || fail "files/mcp/${name}/tools.yaml differs from services/mcp/${name}/tools.yaml"
  grep -qE '^\s+- name: ' "$f" || fail "manifest ${name} lists no tools"
  # Every tool entry is followed by a tier line with a PRD 14.1 tier.
  python3 - "$f" <<'PY2'
import re, sys
text = open(sys.argv[1]).read()
tools = re.findall(r"^\s+- name: (\S+)\n\s+tier: (\S+)$", text, re.M)
names = re.findall(r"^\s+- name: (\S+)$", text, re.M)
assert len(tools) == len(names) and tools, "every tool needs a tier"
assert all(t in {"read", "write", "destructive", "financial", "identity"} for _, t in tools), "unknown tier"
PY2
done

# 5b. Tools that reach people declare exactly which arguments say who (argument guards, D7). This
#     table is where those declarations are reviewed: a manifest tool that declares effects must be
#     listed, and a listed tool must declare exactly these argument names, so a rename or a dropped
#     cc fails here (each service's manifest test checks the names against its registered input
#     schema). A listed tool not in its manifest yet (teams_add_channel_member) counts from the day
#     it is added. A draft reaches no one until a person sends it, so outlook_create_draft must NOT
#     declare recipients: a guard applies to every tool that declares its kind, and an internal-only
#     rule would refuse the external drafts the tool exists for. Teams chats and DMs stay private: no
#     ms-teams tool name mentions chat, and no ms-teams source calls a chat endpoint
#     (/chats, /me/chats, getAllMessages) or names a Chat.* / ChatMessage.* / ChatMember.* permission.
python3 - "${CHART_DIR}/files/mcp" "${CHART_DIR}/../../services/mcp/ms-teams/src" <<'PY3'
import os, re, sys, yaml
root, teams_src = sys.argv[1], sys.argv[2]
want = {
    ("gmail", "gmail_send"): {"recipients": {"to", "cc", "bcc"}, "from": {"mailbox"}},
    ("outlook", "outlook_send_mail"): {"recipients": {"to", "cc", "bcc"}, "from": {"from"}},
    ("outlook", "outlook_create_event"): {"recipients": {"attendees"}},
    ("outlook", "outlook_update_event"): {"recipients": {"attendees"}},
    ("mail", "mail_send"): {"recipients": {"to", "cc"}},
    ("mail", "mail_send_reply"): {"recipients": {"to", "cc"}},
    ("ms-teams", "teams_add_member"): {"principals": {"user"}},
    ("ms-teams", "teams_add_channel_member"): {"principals": {"user"}},
    ("ms-teams", "teams_create_team"): {"principals": {"owners"}},
    ("ms-teams", "teams_create_channel"): {"principals": {"members"}},
    ("sharepoint", "sharepoint_create_link"): {"sharingScope": {"scope"}},
    ("sharepoint", "sharepoint_create_site"): {"principals": {"owner", "owners", "members"}},
    ("gdrive", "gdrive_share"): {"principals": {"recipients"}},
    ("sharepoint", "sharepoint_share_internal"): {"principals": {"recipients"}},
    ("github", "github_get_tree"): {"repository": {"repo"}},
    ("github", "github_get_file"): {"repository": {"repo"}},
    ("github", "github_search_code"): {"repository": {"repo"}},
    ("github", "github_list_issues"): {"repository": {"repo"}},
    ("github", "github_get_issue"): {"repository": {"repo"}},
    ("github", "github_list_comments"): {"repository": {"repo"}},
    ("github", "github_get_comment"): {"repository": {"repo"}},
    ("github", "github_list_pulls"): {"repository": {"repo"}},
    ("github", "github_get_pull"): {"repository": {"repo"}},
    ("github", "github_get_pull_diff"): {"repository": {"repo"}},
    ("github", "github_file_issue"): {"repository": {"repo"}},
    ("github", "github_create_comment"): {"repository": {"repo"}},
    ("github", "github_update_comment"): {"repository": {"repo"}},
    ("github", "github_manage_labels"): {"repository": {"repo"}},
    ("github", "github_pull_draft_ready"): {"repository": {"repo"}},
    ("github", "github_pull_review"): {"repository": {"repo"}},
    ("github", "github_delete_comment"): {"repository": {"repo"}},
    ("github", "github_pull_merge"): {"repository": {"repo"}},
    ("github", "github_close_issue"): {"repository": {"repo"}},
    ("github", "github_close_pull"): {"repository": {"repo"}},
}
forbid = {("outlook", "outlook_create_draft"): {"recipients"}}
for server in sorted(os.listdir(root)):
    manifest = yaml.safe_load(open(os.path.join(root, server, "tools.yaml")))
    for tool in manifest["spec"]["tools"]:
        name, key = tool["name"], (server, tool["name"])
        got = {k: {v} if isinstance(v, str) else set(v) for k, v in (tool.get("effects") or {}).items()}
        for kind in forbid.get(key, set()):
            assert kind not in got, f"{server}/{name} must not declare {kind}: it reaches no one, and a guard on {kind} would refuse it"
        if key in want:
            assert got == want[key], f"{server}/{name} declares effects {got}, expected exactly {want[key]}"
        else:
            assert not got, f"{server}/{name} declares effects {sorted(got)}: list it in test_static.sh 5b"
        if server == "ms-teams":
            assert "chat" not in name.lower(), f"{name}: Teams chats and DMs stay private (no chat tools)"
chat_call = re.compile(r"/chats\b|[\"'`]chats/|getallmessages", re.I)
chat_perm = re.compile(r"\bChat(Message|Member)?\.[A-Z]")
for base, dirs, files in os.walk(teams_src):
    dirs[:] = [d for d in dirs if d != "test"]
    for f in (f for f in files if f.endswith(".ts")):
        for n, line in enumerate(open(os.path.join(base, f)), 1):
            assert not (chat_call.search(line) or chat_perm.search(line)), f"ms-teams src/{f}:{n}: Teams chats and DMs stay private: {line.strip()[:100]}"
print("tools that reach people declare exactly their effects; no Teams chat access")
PY3

# 6. Chat hook scripts are byte-identical to the Mattermost module's (the module owns the
#    restore/authlink contract; this chart carries copies for the hub chat server).
for n in restore authlink identity-token; do
  cmp -s "${CHART_DIR}/files/chat/${n}.sh" "${CHART_DIR}/../../modules/mattermost/chart/files/${n}.sh" \
    || fail "files/chat/${n}.sh differs from modules/mattermost/chart/files/${n}.sh"
done
bash -n "${CHART_DIR}/files/chat/restore-once.sh" || fail "restore-once.sh does not parse"
grep -q 'bash /scripts/restore.sh' "${CHART_DIR}/files/chat/restore-once.sh" || fail "restore-once.sh must delegate to the module restore script"

# 7. The bootstrap script never prints a credential.
! grep -nE 'echo .*(PASSWORD|secret\b|TOKEN)' "${CHART_DIR}/templates/keycloak/realm-bootstrap-configmap.yaml" || fail "bootstrap script echoes a credential"
pass
