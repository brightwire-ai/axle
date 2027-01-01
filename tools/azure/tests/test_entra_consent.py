"""Entra consent manifest: flags, least privilege, and a read-only verifier.

A permission added to terraform/azure/modules/entra/main.tf fails
test_template_permission_without_a_manifest_row until that permission is a
catalog row the generator emits.
"""

import contextlib
import importlib.util
import io
import json
import os
import re
import shlex
import tempfile
import unittest
import unittest.mock
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
TOOL = Path(__file__).resolve().parents[1] / "entra_consent.py"
ENTRA = ROOT / "terraform/azure/modules/entra/main.tf"

spec = importlib.util.spec_from_file_location("entra_consent", TOOL)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

PERMISSION = re.compile(
    r"^(?:openid|profile|email|offline_access|[A-Z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+)$"
)


def selection(**overrides):
    base = {
        "release": "0.0.0-test",
        "profile": "standard",
        "hub_teams_bot_enabled": True,
        "hub_teams_channel_admin": False,
        "hub_sharepoint_enabled": False,
        "hub_sharepoint_sites": [],
        "rag_item_acl_enabled": False,
        "meeting_transcripts_enabled": False,
        "tenants": {},
    }
    base.update(overrides)
    return base


def full_tenant(**overrides):
    base = {
        "tenants": {
            "spoke-a": {
                "hostname": "spoke-a.example.invalid",
                "graph": True,
                "teams_bot": True,
                "realm_broker": True,
                "twenty": True,
                "mail": True,
                "mail_mailboxes": ["person@example.invalid"],
                "graph_mailboxes": ["agent@example.invalid"],
                "sharepoint_sites": [
                    {"site": "example.invalid:/sites/library", "role": "write"}
                ],
            }
        }
    }
    base.update(overrides)
    return selection(**base)


def names(manifest, identity, kind=None):
    rows = [row for row in manifest["permissions"] if row["identity"] == identity]
    if kind:
        rows = [row for row in rows if row["type"] == kind]
    return {row["name"] for row in rows}


def quoted_permissions(block):
    return [
        item for item in re.findall(r'"([^"]+)"', block) if PERMISSION.fullmatch(item)
    ]


def named_permission_lists(text):
    found = {}
    for match in re.finditer(r"(?m)^  ([A-Za-z0-9_]+)\s*=\s*\[(.*?)\]", text, re.S):
        items = quoted_permissions(match.group(2))
        if items:
            found[match.group(1)] = items
    return found


def assignment_lists(text):
    found = []
    for kind, block in re.findall(
        r"\b(roles|consent_roles|scopes)\s*=\s*\[([^\]]*)\]", text
    ):
        items = quoted_permissions(block)
        if items:
            found.append((kind, items))
    return found


def matching_grants(manifest):
    identities = {}
    for row in manifest["permissions"]:
        bucket = identities.setdefault(
            row["identity"],
            {"appRoleAssignments": [], "delegatedScopes": []},
        )
        if row["type"] == "application":
            bucket["appRoleAssignments"].append(
                {
                    "resourceAppId": row["resourceAppId"],
                    "appRoleId": row["permissionId"],
                }
            )
        else:
            bucket["delegatedScopes"].append(row["name"])
    return {
        "identities": identities,
        "siteGrants": [
            {"identity": row["identity"], "site": row["site"], "role": row["role"]}
            for row in manifest["siteGrants"]
        ],
    }


class GenerateTest(unittest.TestCase):
    def test_disabled_features_request_nothing(self):
        manifest = mod.generate(
            selection(hub_teams_bot_enabled=False, rag_item_acl_enabled=False)
        )
        identities = {row["identity"] for row in manifest["permissions"]}
        self.assertEqual(identities, {"hub-broker"})
        self.assertFalse(manifest["siteGrants"])
        self.assertFalse(
            any(row["name"] == "Files.Read.All" for row in manifest["permissions"])
        )
        self.assertFalse(
            any(row["name"] == "Channel.Create" for row in manifest["permissions"])
        )

    def test_rag_verifier_is_its_own_identity(self):
        manifest = mod.generate(
            selection(
                hub_teams_bot_enabled=False,
                rag_item_acl_enabled=True,
                hub_sharepoint_enabled=True,
                hub_sharepoint_sites=[
                    {"site": "example.invalid:/sites/hub", "role": "read"}
                ],
                tenants={
                    "spoke-a": {
                        "graph": False,
                        "teams_bot": False,
                        "realm_broker": False,
                    },
                    "spoke-b": {
                        "graph": False,
                        "teams_bot": False,
                        "realm_broker": False,
                        "rag_item_acl_enabled": False,
                    },
                },
            )
        )
        rag = [
            row
            for row in manifest["permissions"]
            if row["identity"] == "spoke-a/rag-item-acl"
        ]
        self.assertEqual(
            {row["name"] for row in rag},
            {"Files.Read.All", "GroupMember.Read.All"},
        )
        self.assertFalse(names(manifest, "spoke-b/rag-item-acl"))
        self.assertFalse(names(manifest, "rag-item-acl"))
        self.assertTrue(all(row["type"] == "application" for row in rag))
        self.assertTrue(all(row["scope"] == "tenant" for row in rag))
        self.assertTrue(all(row["adminConsent"] for row in rag))
        self.assertTrue(all(row["purpose"] for row in rag))
        sharepoint = names(manifest, "hub-sharepoint")
        self.assertEqual(sharepoint, {"Sites.Selected"})
        self.assertEqual(
            {row["identity"] for row in manifest["siteGrants"]},
            {"hub-sharepoint"},
        )
        self.assertNotIn(
            "spoke-a/rag-item-acl",
            {row["identity"] for row in manifest["siteGrants"]},
        )
        text = mod.checklist(manifest)
        self.assertIn("independent of the hub SharePoint reader", text)
        self.assertIn("not consented by Terraform", text)
        self.assertIn("does not delete", text)
        self.assertIn("shared rag-item-acl", text)
        self.assertNotIn("not created by the entra module", text)
        self.assertIn("01d4889c-1287-42c6-ac1f-5d1e02578ef6", text)
        self.assertIn("98830695-27a2-44f7-8c18-0c3ebc9698f6", text)

    def test_channel_admin_is_omitted_until_enabled(self):
        off = names(mod.generate(selection()), "hub-bot")
        self.assertEqual(
            off,
            {
                "Team.ReadBasic.All",
                "Channel.ReadBasic.All",
                "ChannelMessage.Read.All",
            },
        )
        on = names(mod.generate(selection(hub_teams_channel_admin=True)), "hub-bot")
        self.assertEqual(
            on - off,
            {"Channel.Create", "ChannelMember.ReadWrite.All", "TeamMember.Read.All"},
        )

    def test_channel_admin_without_the_hub_bot_is_rejected(self):
        with self.assertRaises(mod.SelectionError):
            mod.generate(
                selection(hub_teams_bot_enabled=False, hub_teams_channel_admin=True)
            )

    def test_profile_does_not_change_permissions(self):
        small = mod.generate(selection(profile="small"))
        standard = mod.generate(selection(profile="standard"))
        self.assertEqual(small["permissions"], standard["permissions"])
        self.assertEqual(small["profile"], "small")
        self.assertNotEqual(small["profile"], standard["profile"])

    def test_generate_is_stable_and_copies_no_mailbox(self):
        first = mod.generate(full_tenant())
        second = mod.generate(full_tenant())
        self.assertEqual(first, second)
        encoded = mod.dumps(first)
        self.assertNotIn("person@example.invalid", encoded)
        self.assertNotIn("agent@example.invalid", encoded)
        self.assertNotIn("spoke-a.example.invalid", encoded)
        self.assertEqual(names(first, "spoke-a/mail"), set())
        self.assertEqual(
            [
                row["permission"]
                for row in first["followUps"]
                if row["identity"] == "spoke-a/mail"
            ],
            ["Mail.Send"],
        )
        graph_follow = [
            row["permission"]
            for row in first["followUps"]
            if row["identity"] == "spoke-a/graph"
            and row["kind"] == "exchange-application-rbac"
        ]
        self.assertEqual(graph_follow, ["Calendars.ReadWrite", "Mail.ReadWrite"])
        self.assertNotIn("Calendars.ReadWrite", names(first, "spoke-a/graph"))
        self.assertNotIn("Mail.ReadWrite", names(first, "spoke-a/graph"))
        self.assertNotIn("OnlineMeetings.Read.All", names(first, "spoke-a/graph"))
        self.assertNotIn("Chat.Read.All", names(first, "spoke-a/bot"))
        self.assertNotIn("Files.Read.All", names(first, "spoke-a/bot"))
        self.assertFalse(
            any(row["name"] == "Mail.Send" for row in first["permissions"])
        )

    def test_graph_roles_can_only_narrow(self):
        with self.assertRaises(mod.SelectionError):
            mod.generate(
                selection(
                    tenants={
                        "spoke-a": {
                            "graph": True,
                            "graph_roles": ["Directory.Read.All"],
                            "realm_broker": False,
                        }
                    }
                )
            )
        narrowed = mod.generate(
            selection(
                hub_teams_bot_enabled=False,
                tenants={
                    "spoke-a": {
                        "graph": True,
                        "graph_roles": ["Sites.Selected"],
                        "realm_broker": False,
                    }
                },
            )
        )
        self.assertEqual(names(narrowed, "spoke-a/graph"), {"Sites.Selected"})
        self.assertFalse(
            [
                row
                for row in narrowed["followUps"]
                if row["identity"] == "spoke-a/graph"
                and row["kind"] == "exchange-application-rbac"
            ]
        )

    def test_wider_roles_are_not_in_the_default_manifest(self):
        manifest = mod.generate(full_tenant())
        present = {row["name"] for row in manifest["permissions"]}
        for refused in (
            "Directory.Read.All",
            "Group.Read.All",
            "Sites.Read.All",
            "Sites.ReadWrite.All",
            "Sites.FullControl.All",
            "Mail.Send",
        ):
            self.assertNotIn(refused, present)
        self.assertFalse(
            any(name.startswith("Chat.") for name in names(manifest, "spoke-a/graph"))
        )

    def test_every_application_row_has_the_review_columns(self):
        manifest = mod.generate(full_tenant())
        for row in manifest["permissions"]:
            for field in (
                "identity",
                "api",
                "name",
                "permissionId",
                "type",
                "purpose",
                "scope",
                "adminConsent",
                "feature",
            ):
                self.assertTrue(row.get(field) not in (None, ""), field)
            self.assertIn(row["type"], {"application", "delegated"})
            self.assertTrue(mod.GUID.fullmatch(row["permissionId"]))
        self.assertIs(manifest["grantPolicy"]["thisToolGrants"], False)
        self.assertEqual(manifest["grantPolicy"]["verifier"], "read-only")

    def test_flags_off_remove_grants_without_adding_any(self):
        off = mod.generate(full_tenant())
        on = mod.generate(
            full_tenant(
                meeting_transcripts_enabled=True,
                hub_sharepoint_enabled=True,
                hub_sharepoint_sites=[
                    {"site": "example.invalid:/sites/hub", "role": "read"}
                ],
                rag_item_acl_enabled=True,
                tenants={
                    "spoke-a": {
                        "hostname": "spoke-a.example.invalid",
                        "graph": True,
                        "teams_bot": True,
                        "bot_files_read_all_enabled": True,
                        "bot_chat_read_all_enabled": True,
                        "realm_broker": True,
                        "twenty": True,
                        "mail": True,
                        "mail_mailboxes": ["person@example.invalid"],
                        "sharepoint_sites": [
                            {
                                "site": "example.invalid:/sites/library",
                                "role": "write",
                            }
                        ],
                    }
                },
            )
        )
        off_names = {row["name"] for row in off["permissions"]}
        on_names = {row["name"] for row in on["permissions"]}
        self.assertLessEqual(off_names, on_names)
        self.assertEqual(
            on_names - off_names,
            {
                "OnlineMeetings.Read.All",
                "OnlineMeetingTranscript.Read.All",
                "Files.Read.All",
                "Chat.Read.All",
                "GroupMember.Read.All",
            },
        )
        self.assertEqual(
            names(on, "spoke-a/bot"),
            names(off, "spoke-a/bot") | {"Files.Read.All", "Chat.Read.All"},
        )
        self.assertNotIn("Mail.ReadWrite", on_names)
        self.assertNotIn("Calendars.ReadWrite", on_names)

    def test_template_permission_without_a_manifest_row(self):
        text = ENTRA.read_text(encoding="utf-8")
        named = named_permission_lists(text)
        assigned = assignment_lists(text)
        manifest = mod.generate(full_tenant())
        enabled = mod.generate(
            full_tenant(
                meeting_transcripts_enabled=True,
                hub_sharepoint_enabled=True,
                rag_item_acl_enabled=True,
                tenants={
                    "spoke-a": {
                        **full_tenant()["tenants"]["spoke-a"],
                        "bot_files_read_all_enabled": True,
                        "bot_chat_read_all_enabled": True,
                    }
                },
            )
        )
        problems = []
        known = {
            "base_graph_roles",
            "meeting_graph_roles",
            "exchange_scoped_graph_roles",
            "spoke_bot_base_roles",
            "spoke_bot_files_roles",
            "spoke_bot_chat_roles",
            "hub_sharepoint_roles",
            "rag_verifier_roles",
            "hub_bot_graph_roles",
        }
        unknown = set(named) - known
        if unknown:
            problems.append(f"unclassified permission list: {sorted(unknown)}")
        graph = set(named.get("base_graph_roles", []))
        meeting = set(named.get("meeting_graph_roles", []))
        exchange = set(named.get("exchange_scoped_graph_roles", []))
        bot = set(named.get("spoke_bot_base_roles", []))
        bot_files = set(named.get("spoke_bot_files_roles", []))
        bot_chat = set(named.get("spoke_bot_chat_roles", []))
        hub = set(named.get("hub_bot_graph_roles", []))
        sharepoint = set(named.get("hub_sharepoint_roles", []))
        rag = set(named.get("rag_verifier_roles", []))
        if names(manifest, "spoke-a/graph", "application") != graph:
            problems.append("spoke graph roles drifted from base_graph_roles")
        if names(enabled, "spoke-a/graph", "application") != graph | meeting:
            problems.append("meeting roles are not behind meeting_transcripts_enabled")
        if names(manifest, "spoke-a/bot", "application") != bot:
            problems.append("spoke bot base roles drifted")
        if names(enabled, "spoke-a/bot", "application") != bot | bot_files | bot_chat:
            problems.append("bot file and chat roles are not behind their flags")
        if names(manifest, "hub-bot", "application") != hub:
            problems.append("hub bot roles drifted from hub_bot_graph_roles")
        if names(enabled, "hub-sharepoint") != sharepoint:
            problems.append("hub SharePoint roles drifted")
        if names(enabled, "spoke-a/rag-item-acl") != rag:
            problems.append("RAG verifier roles drifted")
        if names(manifest, "hub-sharepoint") or names(manifest, "spoke-a/rag-item-acl"):
            problems.append("disabled hub SharePoint or RAG verifier requested a role")
        follow = {
            row["permission"]
            for row in manifest["followUps"]
            if row["requestedConsent"] is False
        }
        if exchange - follow:
            problems.append(
                f"exchange-scoped roles are not follow-ups: {sorted(exchange - follow)}"
            )
        if exchange & {row["name"] for row in manifest["permissions"]}:
            problems.append("an exchange-scoped role was added as Graph consent")
        declared = set()
        for kind, items in assigned:
            if kind == "roles":
                declared |= set(items)
        if declared - follow:
            problems.append(
                f"declared but not a follow-up: {sorted(declared - follow)}"
            )
        if declared & {row["name"] for row in enabled["permissions"]}:
            problems.append("a declared-only role was added as Graph consent")
        scope_lists = [items for kind, items in assigned if kind == "scopes"]
        expected_scopes = {
            "hub-broker": None,
            "spoke-a/broker": None,
            "spoke-a/twenty": None,
        }
        for items in scope_lists:
            item_set = set(items)
            if "offline_access" in item_set:
                identity = "spoke-a/twenty"
            elif item_set == {"User.Read"}:
                identity = "spoke-a/broker"
            elif item_set == {"openid", "profile", "email", "User.Read"}:
                identity = "hub-broker"
            else:
                problems.append(f"scopes {items} have no manifest identity")
                continue
            if expected_scopes[identity] not in (None, item_set):
                problems.append(f"{identity} scopes changed")
            expected_scopes[identity] = item_set
            if names(manifest, identity, "delegated") != item_set:
                problems.append(f"{identity} delegated rows drifted")
        if any(value is None for value in expected_scopes.values()):
            problems.append(f"missing scope list: {expected_scopes}")
        covered = {row["name"] for row in enabled["permissions"]} | {
            row["permission"] for row in enabled["followUps"]
        }
        template_names = set()
        for items in named.values():
            template_names |= set(items)
        for _kind, items in assigned:
            template_names |= set(items)
        missing = template_names - covered
        if missing:
            problems.append(
                f"template permission without a manifest row: {sorted(missing)}"
            )
        self.assertEqual(problems, [])

    def test_selection_rejects_identifiers_and_secrets(self):
        with self.assertRaises(mod.SelectionError):
            mod.generate(selection(tenant_id="00000000-0000-4000-8000-000000000000"))
        with self.assertRaises(mod.SelectionError):
            mod.generate(
                selection(
                    tenants={"spoke-a": {"graph": True, "client_secret": "secret"}}
                )
            )


class VerifyTest(unittest.TestCase):
    def test_matching_grants_are_stable_across_reruns(self):
        manifest = mod.generate(
            selection(
                hub_sharepoint_enabled=True,
                hub_sharepoint_sites=[
                    {"site": "example.invalid:/sites/hub", "role": "read"}
                ],
            )
        )
        grants = matching_grants(manifest)
        before = json.dumps(grants, sort_keys=True)
        first = mod.compare(manifest, grants)
        second = mod.compare(manifest, grants)
        self.assertFalse(first["drift"])
        self.assertEqual(first, second)
        self.assertEqual(first["wouldAdd"], {})
        self.assertEqual(json.dumps(grants, sort_keys=True), before)
        self.assertFalse(first["rerunAddsGrants"])

    def test_missing_grant_is_reported_and_not_added(self):
        manifest = mod.generate(selection())
        grants = matching_grants(manifest)
        hub = grants["identities"]["hub-bot"]["appRoleAssignments"]
        removed = hub.pop()
        before = json.dumps(grants, sort_keys=True)
        report = mod.compare(manifest, grants)
        self.assertTrue(report["drift"])
        added = report["wouldAdd"]["hub-bot"]
        self.assertEqual(added[0]["permissionId"], removed["appRoleId"])
        self.assertEqual(json.dumps(grants, sort_keys=True), before)
        self.assertNotIn(removed, grants["identities"]["hub-bot"]["appRoleAssignments"])

    def test_unexpected_grant_is_flagged_and_left_in_place(self):
        manifest = mod.generate(selection())
        grants = matching_grants(manifest)
        extra = {
            "resourceAppId": mod.GRAPH_APP_ID,
            "appRoleId": "7ab1d382-f21e-4acd-a863-ba3e13f7da61",
        }
        grants["identities"]["hub-bot"]["appRoleAssignments"].append(dict(extra))
        report = mod.compare(manifest, grants)
        self.assertTrue(report["drift"])
        self.assertEqual(
            report["unexpected"]["hub-bot"][0]["permissionId"],
            extra["appRoleId"],
        )
        self.assertIn(extra, grants["identities"]["hub-bot"]["appRoleAssignments"])

    def test_a_role_without_a_resource_api_is_not_treated_as_graph(self):
        manifest = mod.generate(selection())
        grants = matching_grants(manifest)
        role = grants["identities"]["hub-bot"]["appRoleAssignments"][0]
        role.pop("resourceAppId")
        report = mod.compare(manifest, grants)
        self.assertTrue(report["drift"])
        self.assertIsNone(report["unexpected"]["hub-bot"][0]["resourceAppId"])
        self.assertIn(
            role["appRoleId"],
            {row["permissionId"] for row in report["wouldAdd"]["hub-bot"]},
        )

    def test_per_user_and_non_graph_delegated_grants_do_not_count(self):
        manifest = mod.generate(selection(hub_teams_bot_enabled=False))
        grants = matching_grants(manifest)
        user_read = next(
            row["name"]
            for row in manifest["permissions"]
            if row["identity"] == "hub-broker" and row["name"] == "User.Read"
        )
        grants["identities"]["hub-broker"].pop("delegatedScopes")
        grants["identities"]["hub-broker"]["delegatedGrants"] = [
            {
                "resourceAppId": mod.GRAPH_APP_ID,
                "consentType": "AllPrincipals",
                "scopes": ["openid", "profile", "email"],
            },
            {
                "resourceAppId": mod.GRAPH_APP_ID,
                "consentType": "Principal",
                "scopes": [user_read],
            },
            {
                "resourceAppId": "00000000-0000-4000-8000-000000000099",
                "consentType": "AllPrincipals",
                "scopes": ["other"],
            },
        ]
        report = mod.compare(manifest, grants)
        self.assertTrue(report["drift"])
        added = {row["name"] for row in report["wouldAdd"]["hub-broker"]}
        self.assertEqual(added, {"User.Read"})
        kinds = report["unexpected"]["hub-broker"]
        self.assertEqual(
            {item["consentType"] for item in kinds},
            {"Principal", "AllPrincipals"},
        )
        self.assertIn(
            "00000000-0000-4000-8000-000000000099",
            {item["resourceAppId"] for item in kinds},
        )

    def test_unchecked_site_grants_do_not_pass(self):
        manifest = mod.generate(
            selection(
                hub_sharepoint_enabled=True,
                hub_sharepoint_sites=[
                    {"site": "example.invalid:/sites/hub", "role": "read"}
                ],
            )
        )
        grants = matching_grants(manifest)
        del grants["siteGrants"]
        report = mod.compare(manifest, grants)
        self.assertTrue(report["drift"])
        self.assertIn("siteGrants", report["notChecked"])

    def test_preview_lists_every_row_for_a_clean_install(self):
        manifest = mod.generate(selection())
        report = mod.compare(manifest, {"identities": {}, "siteGrants": []})
        self.assertEqual(set(report["wouldAdd"]), {"hub-bot", "hub-broker"})
        self.assertEqual(
            {row["name"] for row in report["wouldAdd"]["hub-bot"]},
            names(manifest, "hub-bot"),
        )


class CommandsTest(unittest.TestCase):
    def test_commands_print_reviewed_lines_and_do_not_run_them(self):
        manifest = mod.generate(
            full_tenant(
                meeting_transcripts_enabled=True,
                rag_item_acl_enabled=True,
                tenants={
                    "spoke-a": {
                        **full_tenant()["tenants"]["spoke-a"],
                        "bot_chat_read_all_enabled": True,
                        "bot_files_read_all_enabled": True,
                    }
                },
            )
        )
        text = mod.consent_commands(manifest)
        self.assertIn("does not execute", text)
        self.assertIn("az account show --query tenantId --output tsv", text)
        self.assertIn("az rest --method POST", text)
        self.assertIn("2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e", text)
        self.assertIn("6b7d71aa-70aa-4810-a8d9-5d9fb2830017", text)
        self.assertNotIn("e2a3a72e-5f79-4c64-b1b1-878b674786c9", text)
        self.assertNotIn("ef54d2bf-783f-4e0f-bca1-3210c0444d99", text)
        self.assertNotIn("agent@example.invalid", text)
        self.assertNotIn("adminconsent", text)
        self.assertEqual(text, mod.consent_commands(manifest))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            az_path = root / "az"
            marker = root / "az-was-run"
            az_path.write_text(
                "#!/bin/sh\ntouch " + shlex.quote(str(marker)) + "\n",
                encoding="utf-8",
            )
            az_path.chmod(0o755)
            manifest_path = root / "manifest.json"
            manifest_path.write_text(mod.dumps(manifest), encoding="utf-8")
            env = dict(os.environ)
            env["PATH"] = str(root) + os.pathsep + env.get("PATH", "")
            with unittest.mock.patch.dict(os.environ, env, clear=True):
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    code = mod.main(["commands", "--manifest", str(manifest_path)])
            self.assertEqual(code, 0)
            self.assertFalse(marker.exists())
            self.assertIn("az rest --method POST", stdout.getvalue())

    def test_commands_reject_a_non_guid_principal(self):
        manifest = mod.generate(selection(hub_teams_bot_enabled=False))
        with self.assertRaises(mod.SelectionError):
            mod.consent_commands(manifest, {"hub-broker": "not-a-guid"})


class FetchTest(unittest.TestCase):
    def test_client_refuses_anything_but_a_graph_read(self):
        calls = []

        def transport(url):
            calls.append(url)
            raise AssertionError(url)

        client = mod.GraphReadClient(transport)
        for url in (
            "https://graph.microsoft.com/v1.0/servicePrincipals/x/appRoleAssignedTo",
            "https://login.microsoftonline.com/common/adminconsent?client_id=x",
            "http://graph.microsoft.com/v1.0/servicePrincipals/"
            "00000000-0000-4000-8000-000000000001",
            "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?$search=x",
        ):
            with self.assertRaises(mod.ReadOnlyError):
                client.get_json(url)
        self.assertEqual(calls, [])

    def test_fetch_reads_assignments_and_does_not_write(self):
        sp = "00000000-0000-4000-8000-000000000001"
        other = "00000000-0000-4000-8000-000000000003"
        resource = "00000000-0000-4000-8000-000000000002"
        other_resource = "00000000-0000-4000-8000-000000000004"
        calls = []

        def query(url):
            parsed = urllib.parse.urlparse(url)
            self.assertNotIn(" ", url)
            return parsed.path, urllib.parse.parse_qs(parsed.query)

        def transport(url):
            calls.append(url)
            path, params = query(url)
            if path.endswith("/appRoleAssignments"):
                self.assertEqual(params["$select"], ["appRoleId,resourceId"])
                return {
                    "value": [
                        {
                            "appRoleId": "2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e",
                            "resourceId": resource,
                        }
                    ]
                }
            if path.endswith("/oauth2PermissionGrants"):
                filt = params["$filter"][0]
                self.assertNotIn(" ", url)
                self.assertIn("consentType", params["$select"][0])
                if other in filt:
                    return {
                        "value": [
                            {
                                "consentType": "AllPrincipals",
                                "scope": "User.Read",
                                "resourceId": resource,
                            }
                        ]
                    }
                return {
                    "value": [
                        {
                            "consentType": "AllPrincipals",
                            "scope": "User.Read openid",
                            "resourceId": resource,
                        },
                        {
                            "consentType": "Principal",
                            "scope": "email",
                            "resourceId": resource,
                        },
                        {
                            "consentType": "AllPrincipals",
                            "scope": "other",
                            "resourceId": other_resource,
                        },
                    ]
                }
            if path.endswith(f"/{resource}"):
                return {"appId": mod.GRAPH_APP_ID}
            if path.endswith(f"/{other_resource}"):
                return {"appId": "00000002-0000-0000-c000-000000000000"}
            raise AssertionError(url)

        client = mod.GraphReadClient(transport)
        fetched = mod.fetch_effective(client, {"hub-bot": sp, "hub-broker": other})
        self.assertEqual(
            fetched["identities"]["hub-bot"]["appRoleAssignments"],
            [
                {
                    "resourceAppId": mod.GRAPH_APP_ID,
                    "appRoleId": "2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e",
                }
            ],
        )
        grants = fetched["identities"]["hub-bot"]["delegatedGrants"]
        self.assertEqual(grants[0]["consentType"], "AllPrincipals")
        self.assertEqual(grants[0]["scopes"], ["User.Read", "openid"])
        self.assertEqual(grants[1]["consentType"], "Principal")
        self.assertEqual(
            grants[2]["resourceAppId"], "00000002-0000-0000-c000-000000000000"
        )
        resource_reads = [
            url for url in calls if url.rsplit("?", 1)[0].endswith(f"/{resource}")
        ]
        self.assertEqual(len(resource_reads), 1)
        self.assertTrue(
            all(url.startswith("https://graph.microsoft.com/") for url in calls)
        )
        self.assertNotIn("siteGrants", fetched)

    def test_module_exposes_get_only(self):
        text = TOOL.read_text(encoding="utf-8")
        methods = set(re.findall(r'method\s*=\s*["\']([A-Z]+)["\']', text))
        self.assertEqual(methods, {"GET"})
        for banned in (
            "adminconsent",
            "grant_type",
            "appRoleAssignedTo",
            "subprocess",
            "os.system",
        ):
            self.assertNotIn(banned, text)


class CliTest(unittest.TestCase):
    def test_generate_preview_and_verify(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            selection_path = root / "selection.json"
            manifest_path = root / "manifest.json"
            checklist_path = root / "checklist.md"
            grants_path = root / "grants.json"
            selection_path.write_text(json.dumps(selection()), encoding="utf-8")
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                code = mod.main(
                    [
                        "generate",
                        "--selection",
                        str(selection_path),
                        "--manifest",
                        str(manifest_path),
                        "--checklist",
                        str(checklist_path),
                    ]
                )
            self.assertEqual(code, 0)
            again = manifest_path.read_text(encoding="utf-8")
            with contextlib.redirect_stdout(stdout):
                second = mod.main(
                    [
                        "generate",
                        "--selection",
                        str(selection_path),
                        "--manifest",
                        str(manifest_path),
                        "--checklist",
                        str(checklist_path),
                    ]
                )
            self.assertEqual(second, 0)
            self.assertEqual(manifest_path.read_text(encoding="utf-8"), again)
            self.assertIn("Hub Teams bot", checklist_path.read_text(encoding="utf-8"))
            manifest = json.loads(again)
            grants_path.write_text(
                json.dumps(matching_grants(manifest)), encoding="utf-8"
            )
            with contextlib.redirect_stdout(stdout):
                clean = mod.main(
                    [
                        "verify",
                        "--manifest",
                        str(manifest_path),
                        "--grants",
                        str(grants_path),
                    ]
                )
            self.assertEqual(clean, 0)
            grants = json.loads(grants_path.read_text(encoding="utf-8"))
            grants["identities"]["hub-bot"]["appRoleAssignments"].pop()
            grants_path.write_text(json.dumps(grants), encoding="utf-8")
            before = grants_path.read_text(encoding="utf-8")
            with contextlib.redirect_stdout(stdout):
                drifted = mod.main(
                    [
                        "verify",
                        "--manifest",
                        str(manifest_path),
                        "--grants",
                        str(grants_path),
                    ]
                )
            self.assertEqual(drifted, 1)
            self.assertEqual(grants_path.read_text(encoding="utf-8"), before)

    def test_fetch_command_does_not_read_a_manifest(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = mod.main(
                ["fetch", "--principals", "missing.json", "--out", "out.json"]
            )
        self.assertEqual(code, 2)
        text = stderr.getvalue()
        self.assertNotIn("AttributeError", text)
        self.assertIn("ENTRA_CONSENT_READ_TOKEN", text)

    def test_fetch_command_encodes_the_filter(self):
        sp = "00000000-0000-4000-8000-000000000001"
        resource = "00000000-0000-4000-8000-000000000002"
        seen = []

        def opener(request, timeout=30):
            seen.append(request.full_url)
            self.assertEqual(request.get_method(), "GET")
            self.assertNotIn(" ", request.full_url)
            parsed = urllib.parse.urlparse(request.full_url)
            params = urllib.parse.parse_qs(parsed.query)
            if parsed.path.endswith("/oauth2PermissionGrants"):
                self.assertEqual(params["$filter"], [f"clientId eq '{sp}'"])
                body = {
                    "value": [
                        {
                            "consentType": "AllPrincipals",
                            "scope": "User.Read",
                            "resourceId": resource,
                        }
                    ]
                }
            elif parsed.path.endswith(f"/{resource}"):
                body = {"appId": mod.GRAPH_APP_ID}
            else:
                body = {"value": []}
            payload = json.dumps(body).encode()

            class Response:
                def read(self, _n):
                    return payload

                def __enter__(self):
                    return self

                def __exit__(self, *_args):
                    return False

            return Response()

        with tempfile.TemporaryDirectory() as tmp:
            principals = Path(tmp) / "principals.json"
            out = Path(tmp) / "effective.json"
            principals.write_text(json.dumps({"hub-broker": sp}), encoding="utf-8")
            stderr = io.StringIO()
            with (
                contextlib.redirect_stderr(stderr),
                unittest.mock.patch.dict(
                    os.environ, {"ENTRA_CONSENT_READ_TOKEN": "read-token-value"}
                ),
                unittest.mock.patch.object(mod, "urlopen", opener),
            ):
                code = mod.main(
                    ["fetch", "--principals", str(principals), "--out", str(out)]
                )
            self.assertEqual(code, 0, stderr.getvalue())
            saved = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(
                saved["identities"]["hub-broker"]["delegatedGrants"][0]["consentType"],
                "AllPrincipals",
            )
            self.assertTrue(seen)
            self.assertTrue(all(" " not in url for url in seen))

    def test_urllib_get_hides_the_token_on_401_and_403(self):
        token = "read-token-value"

        def opener(request, timeout=30):
            code = 401 if request.full_url.endswith("401") else 403
            raise urllib.error.HTTPError(
                request.full_url,
                code,
                "denied",
                hdrs={"Content-Type": "application/json"},
                fp=io.BytesIO(f'{{"error":"{token}"}}'.encode()),
            )

        with unittest.mock.patch.object(mod, "urlopen", opener):
            for code in (401, 403):
                with self.assertRaises(mod.ReadOnlyError) as caught:
                    mod.urllib_get(f"https://graph.microsoft.com/v1.0/x{code}", token)
                message = str(caught.exception)
                self.assertIn(f"HTTP {code}", message)
                self.assertNotIn(token, message)
                self.assertIn("[redacted]", message)

    def test_urllib_get_refuses_a_url_with_a_space(self):
        with self.assertRaises(mod.ReadOnlyError) as caught:
            mod.urllib_get(
                "https://graph.microsoft.com/v1.0/oauth2PermissionGrants"
                "?$filter=clientId eq '00000000-0000-4000-8000-000000000001'",
                "read-token-value",
            )
        self.assertIn("refused", str(caught.exception))

    def test_urllib_get_drops_authorization_on_cross_origin_redirect(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        token = "entra-redirect-token-0123456789"
        seen = []

        class Capture(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_GET(self):
                seen.append(self.headers.get("Authorization"))
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        capture = ThreadingHTTPServer(("127.0.0.1", 0), Capture)
        threading.Thread(target=capture.serve_forever, daemon=True).start()
        self.addCleanup(capture.shutdown)
        self.addCleanup(capture.server_close)
        target = f"http://127.0.0.1:{capture.server_address[1]}/capture"

        class Redirect(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", target)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                self.send_response(302)
                self.send_header("Location", target)
                self.send_header("Content-Length", "0")
                self.end_headers()

        origin = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        threading.Thread(target=origin.serve_forever, daemon=True).start()
        self.addCleanup(origin.shutdown)
        self.addCleanup(origin.server_close)
        origin_url = f"http://127.0.0.1:{origin.server_address[1]}/start"

        body = mod.urllib_get(origin_url, token, timeout=5)
        self.assertEqual(body, {"ok": True})
        self.assertEqual(seen, [None])

        seen.clear()
        req = urllib.request.Request(
            origin_url,
            data=b"{}",
            method="POST",
            headers={"Authorization": f"Bearer {token}"},
        )
        with mod.urlopen(req, timeout=5) as response:
            response.read()
        self.assertEqual(seen, [None])


if __name__ == "__main__":
    unittest.main()
