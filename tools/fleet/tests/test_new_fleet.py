"""tools/fleet (plan unit A16): YAML io, generated blocks, input contracts and generator re-runs."""

import importlib.util
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
from fleetlib import blocks, inputs, render, yamlio  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
INPUTS, ANSWERS, PINS = (
    FIX / "fleet-inputs.example.json",
    FIX / "fleet-install.example.yaml",
    FIX / "fleet-pins.example.yaml",
)
GEN = HERE.parent / "new-fleet.py"
RELEASE = "v0.0.0-example"


def run(dest, *extra, inputs_path=INPUTS, answers_path=ANSWERS, pins_path=PINS):
    args = [
        sys.executable,
        str(GEN),
        str(dest),
        "--inputs",
        str(inputs_path),
        "--answers",
        str(answers_path),
        "--release",
        RELEASE,
        "--pins",
        str(pins_path),
        "--new-spokes",
        *extra,
    ]
    return subprocess.run(args, capture_output=True, text=True)


PLANKA_BINDING = {
    "email": "admin@example.test",
    "subject": "operator-subject",
    "plankaUserId": "1000000000000000001",
}


def load_new_fleet_module():
    spec = importlib.util.spec_from_file_location("axle_new_fleet_under_test", GEN)
    if spec is None or spec.loader is None:
        raise AssertionError(f"could not load {GEN}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def install_block(path: pathlib.Path) -> dict:
    return yamlio.loads(blocks.body_of(path.read_text(), "install")) or {}


def outside_block(path: pathlib.Path) -> dict:
    text = path.read_text()
    lines = text.split("\n")
    for _, begin, end, _ in reversed(blocks.parse(text, str(path))):
        del lines[begin : end + 1]
    return yamlio.loads("\n".join(lines)) or {}


def write_install(path: pathlib.Path, data: dict) -> None:
    text = path.read_text()
    filled, found = blocks.fill(text, {"install": yamlio.dumps(data)}, str(path))
    if "install" not in found:
        raise AssertionError(f"{path} has no install block")
    path.write_text(filled)


class YamlTest(unittest.TestCase):
    def test_round_trip(self):
        data = {
            "a": 1,
            "b": "1.10",
            "c": "yes",
            "d": None,
            "e": True,
            "f": [],
            "g": {},
            "h": "x: y",
            "i": "$fleet/x",
            "j": [
                {"name": "x", "values": {"k": [1, "two", {"z": "sha256:" + "a" * 64}]}}
            ],
            "k": "multi\nline\n",
            "l": "https://example.test/a",
            "m": "#hash",
            "n": "0123",
            "o": "-dash",
            "p": "a #b",
            "q": "2.10",
        }
        self.assertEqual(yamlio.loads(yamlio.dumps(data)), data)

    def test_reads_the_pins_fixture_and_flow_style(self):
        pins = yamlio.load_file(str(PINS))
        self.assertTrue(pins["axle"]["registry"].endswith("/axle/charts"))
        self.assertEqual(
            yamlio.loads("a: {b: [1, 'x y'], c: \"q\"}  # c\n"),
            {"a": {"b": [1, "x y"], "c": "q"}},
        )
        self.assertEqual(
            yamlio.loads("k: |\n  one\n  two\nn: 1\n"), {"k": "one\ntwo\n", "n": 1}
        )

    def test_refuses_duplicate_keys(self):
        with self.assertRaises(yamlio.YamlError):
            yamlio.loads("a: 1\na: 2\n")


class BlocksTest(unittest.TestCase):
    SKEL = "head: 1\n# >>> axle-generated: g\n# <<< axle-generated: g\nspec:\n  # >>> axle-generated: n\n  # <<< axle-generated: n\n"

    def test_fill_indents_to_the_marker(self):
        text, filled = blocks.fill(self.SKEL, {"g": "x: 1\n", "n": "y:\n  - 2\n"})
        self.assertEqual(filled, {"g", "n"})
        self.assertIn("# >>> axle-generated: g\nx: 1\n# <<< axle-generated: g", text)
        self.assertIn(
            "  # >>> axle-generated: n\n  y:\n    - 2\n  # <<< axle-generated: n", text
        )

    def test_merge_keeps_everything_outside_the_blocks(self):
        first, _ = blocks.merge(
            None, self.SKEL, {"g": "x: 1\n", "n": "y: 1\n"}, "f", set()
        )
        edited = first.replace("head: 1", "head: 2  # mine") + "tail: mine\n"
        again, notes = blocks.merge(
            edited, self.SKEL, {"g": "x: 9\n", "n": "y: 1\n"}, "f", {"g", "n"}
        )
        self.assertIn("head: 2  # mine", again)
        self.assertIn("tail: mine", again)
        self.assertIn("x: 9", again)
        self.assertEqual(notes, [])

    def test_adopted_block_is_left_alone_and_a_new_top_level_block_is_appended(self):
        first, _ = blocks.merge(
            None, self.SKEL, {"g": "x: 1\n", "n": "y: 1\n"}, "f", set()
        )
        adopted = first.replace("# >>> axle-generated: g\n", "").replace(
            "# <<< axle-generated: g\n", ""
        )
        again, notes = blocks.merge(
            adopted, self.SKEL, {"g": "x: 2\n", "n": "y: 1\n"}, "f", {"g", "n"}
        )
        self.assertIn("x: 1", again)
        self.assertNotIn("x: 2", again)
        self.assertTrue(any("adopted" in n for n in notes))
        again, notes = blocks.merge(
            adopted, self.SKEL, {"g": "x: 2\n", "n": "y: 1\n"}, "f", {"n"}
        )
        self.assertTrue(
            again.endswith("# >>> axle-generated: g\nx: 2\n# <<< axle-generated: g\n")
        )

    def test_unbalanced_or_nested_markers_are_refused(self):
        for bad in (
            "# >>> axle-generated: a\n",
            "# <<< axle-generated: a\n",
            "# >>> axle-generated: a\n# >>> axle-generated: b\n# <<< axle-generated: b\n# <<< axle-generated: a\n",
        ):
            with self.assertRaises(blocks.BlockError):
                blocks.parse(bad)

    def test_a_new_nested_block_is_inserted_where_the_template_has_it(self):
        skel = "list:\n  - a\n  # >>> axle-generated: n\n  # <<< axle-generated: n\n  - after\n"
        text, notes = blocks.merge(
            "list:\n  - a\n  - after\n", skel, {"n": "- inserted\n"}, "f", set()
        )
        self.assertIn(
            "  - a\n  # >>> axle-generated: n\n  - inserted\n  # <<< axle-generated: n\n  - after\n",
            text,
        )
        self.assertTrue(any("inserted with its markers" in note for note in notes))

    def test_a_new_nested_block_whose_place_is_gone_is_refused(self):
        skel = "list:\n  - only-in-template\n  # >>> axle-generated: n\n  # <<< axle-generated: n\n"
        with self.assertRaises(blocks.BlockError) as caught:
            blocks.merge("other: 1\n", skel, {"n": "- inserted\n"}, "f", set())
        self.assertIn("parent missing or edited", str(caught.exception))

    def test_an_adopted_nested_block_is_not_brought_back(self):
        skel = "list:\n  - a\n  # >>> axle-generated: n\n  # <<< axle-generated: n\n"
        text, notes = blocks.merge(
            "list:\n  - a\n", skel, {"n": "- inserted\n"}, "f", {"n"}
        )
        self.assertNotIn("inserted", text)
        self.assertTrue(any("adopted" in note for note in notes))

    def test_substitute_only_known_names(self):
        self.assertEqual(
            blocks.substitute("${A} ${B} ${{ github.sha }} ${lower}", {"A": "x"}),
            "x ${B} ${{ github.sha }} ${lower}",
        )


class InputsTest(unittest.TestCase):
    def test_known_outputs_equal_the_terraform_root(self):
        tf = (ROOT / "terraform/azure/envs/_template/outputs.tf").read_text()
        self.assertEqual(
            set(re.findall(r'^output "([a-z0-9_]+)"', tf, re.M)), inputs.KNOWN_OUTPUTS
        )
        self.assertLessEqual(inputs.REQUIRED_OUTPUTS, inputs.KNOWN_OUTPUTS)

    def test_per_tenant_content_publisher_outputs_are_known_and_not_required(self):
        # Same treatment as github_federated_subjects: known operator outputs, not read by the generator.
        # Hub cloud.azure.clientIds.contentPublisher still comes from identity_client_ids.
        for name in (
            "content_publisher_client_ids",
            "content_publisher_principal_ids",
            "content_publisher_tenant_subjects",
        ):
            self.assertIn(name, inputs.KNOWN_OUTPUTS)
            self.assertNotIn(name, inputs.REQUIRED_OUTPUTS)

        def mutate(d):
            d["content_publisher_client_ids"] = {
                "sensitive": False,
                "type": ["object", {}],
                "value": {
                    "example-tenant": "00000210-0000-4000-8000-000000000210",
                    "hub": "00000211-0000-4000-8000-000000000211",
                },
            }
            d["content_publisher_principal_ids"] = {
                "sensitive": False,
                "type": ["object", {}],
                "value": {
                    "example-tenant": "00000210-0000-4000-8000-000000000210",
                    "hub": "00000211-0000-4000-8000-000000000211",
                },
            }
            d["content_publisher_tenant_subjects"] = {
                "sensitive": False,
                "type": ["object", {}],
                "value": {
                    "cp-example-tenant/example-tenant-content": "repo:example-org/example-tenant-content"
                },
            }

        out = inputs.load_outputs(str(self.edited(mutate)))
        self.assertEqual(
            out["content_publisher_client_ids"]["example-tenant"],
            "00000210-0000-4000-8000-000000000210",
        )
        self.assertEqual(
            out["identity_client_ids"]["content-publisher"],
            "00000200-0000-4000-8000-000000000200",
        )

    def test_argo_cd_pin_equals_the_bootstrap_chart_annotation(self):
        chart = (ROOT / "charts/axle-argocd-bootstrap/Chart.yaml").read_text()
        want = re.search(r'axle.dev/argocd-chart-version: "([^"]+)"', chart)[1]
        self.assertEqual(render.UPSTREAM["argo-cd"]["version"], want)

    def test_litellm_pin_and_digest_match_1_108_35(self):
        self.assertEqual(render.UPSTREAM["litellm-helm"]["version"], "1.108.35")
        values = (ROOT / "fleet-template/bootstrap/values/llm-proxy.yaml").read_text()
        repo = re.search(r"^image:\n(?:  .*\n)*?  repository:\s*(\S+)", values, re.M)
        tag = re.search(r'^image:\n(?:  .*\n)*?  tag:\s*"([^"]+)"', values, re.M)
        self.assertIsNotNone(repo, "llm-proxy.yaml must pin image.repository")
        self.assertIsNotNone(tag, "llm-proxy.yaml must pin image.tag")
        self.assertEqual(repo[1], "ghcr.io/berriai/litellm")
        self.assertEqual(
            tag[1],
            "1.108.35@sha256:131a01b2ca3ae85d279c5d99b5e97de4aceaee3167d15de8fd344baef80d3556",
        )

    def edited(self, mutate):
        d = json.loads(INPUTS.read_text())
        mutate(d)
        p = pathlib.Path(tempfile.mkdtemp(), "fleet-inputs.json")
        p.write_text(json.dumps(d))
        return p

    def test_unknown_and_missing_outputs_are_named(self):
        def mutate(d):
            d["shiny_new_output"] = {"sensitive": False, "type": "string", "value": "x"}
            del d["postgres_fqdn"]
            del d["acr_login_server"]

        with self.assertRaises(inputs.InputError) as e:
            inputs.load_outputs(str(self.edited(mutate)))
        msg = str(e.exception)
        self.assertIn("unknown output(s) shiny_new_output", msg)
        self.assertIn("missing output(s) acr_login_server, postgres_fqdn", msg)

    def test_null_outputs_left_out_by_terraform_are_read_as_null(self):
        # Real `terraform output -json` omits null outputs: an ngf edge without MySQL has no agc_* or mysql_* keys.
        def mutate(d):
            for k in (
                "agc_id",
                "agc_frontend_name",
                "agc_subnet_cidr",
                "edge_hostname",
                "mysql_fqdn",
                "mysql_subnet_cidr",
                "mysql_ca_bundle",
            ):
                d.pop(k, None)

        out = inputs.load_outputs(str(self.edited(mutate)))
        self.assertIsNone(out["agc_id"])
        self.assertIsNone(out["mysql_fqdn"])

    def test_edge_outputs_follow_the_flavour(self):
        def mutate(d):
            d["edge_type"]["value"] = "agc"

        with self.assertRaises(inputs.InputError) as e:
            inputs.load_outputs(str(self.edited(mutate)))
        self.assertIn(
            "edge_type agc needs output(s) agc_id, agc_frontend_name, agc_subnet_cidr",
            str(e.exception),
        )

    def test_cloudflare_pre_cutover_solver_and_secret(self):
        answers = yamlio.loads(ANSWERS.read_text())
        answers["acme"]["cloudflare"] = {"dnsZones": ["example.org"]}
        answers["acme"]["siteCustomDomains"] = ["example.org", "www.example.org"]
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        dest = work / "fleet"
        answer_file = work / "cloudflare.yaml"
        answer_file.write_text(yamlio.dumps(answers))
        self.addCleanup(lambda: answer_file.unlink(missing_ok=True))
        result = run(dest, answers_path=answer_file)
        self.assertEqual(result.returncode, 0, result.stderr)
        platform = yamlio.loads(
            (dest / "bootstrap/values/axle-platform.yaml").read_text()
        )
        solver = platform["edge"]["certManager"]["cloudflare"]
        self.assertEqual(solver["dnsZones"], ["example.org"])
        self.assertEqual(
            platform["edge"]["siteCustomDomains"], ["example.org", "www.example.org"]
        )
        hub = yamlio.loads((dest / "hub/values.yaml").read_text())
        self.assertIn("cert-manager", hub["platformSecrets"]["extraNamespaces"])
        self.assertEqual(
            hub["controlApi"]["secretProvision"],
            {"enabled": True, "platformNames": ["platform--cert-manager--*"]},
        )
        self.assertNotIn(
            "cert-manager-cloudflare",
            [s["name"] for s in hub["platformSecrets"]["secrets"]],
        )
        secret = yamlio.loads(
            (dest / "bootstrap/external-site-tls-credential.yaml").read_text()
        )
        self.assertEqual(secret["metadata"]["namespace"], "cert-manager")
        self.assertEqual(
            secret["spec"]["data"],
            [
                {
                    "secretKey": "api-token",
                    "remoteRef": {
                        "key": "platform--cert-manager--CLOUDFLARE-API-TOKEN"
                    },
                }
            ],
        )
        bootstrap = yamlio.loads(
            (dest / "bootstrap/values/axle-argocd-bootstrap.yaml").read_text()
        )
        self.assertNotIn(
            "cert-manager", bootstrap.get("hubProject", {}).get("destinations", [])
        )

    def test_answers_schema_errors_are_listed(self):
        p = pathlib.Path(tempfile.mkdtemp(), "install.yaml")
        p.write_text(
            "schemaVersion: 1\ngithub: {org: example-org}\nrelease: latest\nadmin: {group: hub-admins}\n"
            "acme: {email: ops@example.test}\nchat: {provider: slack}\ntenants: [{slug: X, displayName: x, extra: 1}]\n"
        )
        with self.assertRaises(inputs.InputError) as e:
            inputs.load_answers(
                str(p), str(ROOT / "schemas/fleet-install-answers.v1.json")
            )
        msg = str(e.exception)
        for want in (
            "answers.github: missing fleetRepo",
            "answers.release: 'latest' does not match",
            "answers.chat.provider: must be one of teams, none",
            "answers.tenants[0]: unknown key extra",
            "answers.tenants[0].slug: 'X' does not match",
        ):
            self.assertIn(want, msg)

    def test_pins_must_name_this_registry(self):
        with self.assertRaises(inputs.InputError) as e:
            inputs.load_pins(str(PINS), "otheracr.azurecr.io")
        self.assertIn(
            "this installation's charts live at otheracr.azurecr.io/axle/charts",
            str(e.exception),
        )


class GeneratorTest(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)

    def test_replay_keeps_names_and_drops_secret_values(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        raw = json.loads(INPUTS.read_text())
        raw["postgres_admin_login"]["value"] = "sk-do-not-record-this-token"
        raw["postgres_ca_bundle"]["value"] = (
            "-----BEGIN PRIVATE KEY-----\nAAAASECRETKEY\n-----END PRIVATE KEY-----\n"
        )
        raw["foundry_api_key_secret_name"] = {
            "sensitive": True,
            "type": "string",
            "value": "super-secret-api-key-value",
        }
        inputs = work / "inputs.json"
        inputs.write_text(json.dumps(raw))
        answers = yamlio.loads(ANSWERS.read_text())
        answers["tenants"][0]["displayName"] = "sk-do-not-record-this-answer"
        answers_path = work / "answers.yaml"
        answers_path.write_text(yamlio.dumps(answers))
        dest = work / "fleet"
        proc = run(dest, inputs_path=inputs, answers_path=answers_path)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        replay = "\n".join(
            p.read_text() for p in (dest / ".axle-replay").iterdir() if p.is_file()
        )
        for secret in (
            "sk-do-not-record-this-token",
            "sk-do-not-record-this-answer",
            "AAAASECRETKEY",
            "super-secret-api-key-value",
            "BEGIN PRIVATE KEY",
        ):
            self.assertNotIn(secret, replay)
        recorded = json.loads((dest / ".axle-replay/inputs.json").read_text())
        self.assertEqual(
            recorded["postgres_admin_password_secret_name"]["value"],
            "platform--postgres--ADMIN-PASSWORD",
        )
        self.assertIsNone(recorded["foundry_api_key_secret_name"]["value"])
        self.assertIn("acrax1example.azurecr.io", replay)
        self.assertIn("example-tenant", replay)

    def test_second_run_is_a_no_op(self):
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = run(self.dir, "--check")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("no change", r.stdout)

    def test_rerun_changes_only_generated_blocks(self):
        self.assertEqual(run(self.dir).returncode, 0)
        hub = self.dir / "hub/values.yaml"
        hub.write_text(
            hub.read_text().replace("monthlyUsd: 1000", "monthlyUsd: 1234  # ours")
        )
        d = json.loads(INPUTS.read_text())
        d["postgres_fqdn"]["value"] = "psql-other.postgres.database.azure.com"
        changed = pathlib.Path(self.dir.parent, "inputs.json")
        changed.write_text(json.dumps(d))
        r = run(self.dir, "--check", inputs_path=changed)
        self.assertEqual(r.returncode, 1)
        r = run(self.dir, inputs_path=changed)
        self.assertEqual(r.returncode, 0, r.stderr)
        text = hub.read_text()
        self.assertIn("monthlyUsd: 1234  # ours", text)
        self.assertIn("host: psql-other.postgres.database.azure.com", text)
        self.assertNotIn(
            "psql-ax1.postgres",
            (self.dir / "bootstrap/values/keycloak.yaml").read_text(),
        )
        self.assertEqual(run(self.dir, "--check", inputs_path=changed).returncode, 0)

    def test_owned_files_are_restored(self):
        self.assertEqual(run(self.dir).returncode, 0)
        ci = self.dir / ".github/workflows/ci.yml"
        ci.write_text("tampered\n")
        self.assertEqual(run(self.dir).returncode, 0)
        self.assertIn("name: ci", ci.read_text())

    def test_adopted_block_stays_adopted_after_multiple_runs(self):
        self.assertEqual(run(self.dir).returncode, 0)
        path = self.dir / "spokes/example-tenant/modules.yaml"
        original = (
            path.read_text()
            .replace("# >>> axle-generated: modules\n", "")
            .replace("# <<< axle-generated: modules\n", "")
        )
        path.write_text(original)
        for _ in range(3):
            result = run(self.dir)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(path.read_text(), original)
        self.assertEqual(run(self.dir, "--check").returncode, 0)

    def test_missing_binding_names_the_terraform_input(self):
        a = ANSWERS.read_text().replace(
            "modules: [planka, rag-api]", "modules: [planka, twenty]"
        )
        p = pathlib.Path(self.dir.parent, "install.yaml")
        p.write_text(a)
        r = run(self.dir, answers_path=p)
        self.assertEqual(r.returncode, 2)
        self.assertIn(
            "workload_identity_bindings has no spoke-example-tenant/module-twenty "
            "(add twenty to the Terraform tenant_module_names)",
            r.stderr,
        )

    def test_spoke_takes_its_tenant_pack_when_the_release_has_one(self):
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))[
                "pack"
            ]["name"],
            "spoke-base",
        )
        pins = PINS.read_text().replace(
            "packs:\n",
            'packs:\n  tenants/example-tenant:\n    version: "0.3.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/tenants/example-tenant@sha256:"
            + "f" * 64
            + "\n",
            1,
        )
        p = pathlib.Path(self.dir.parent, "pins.yaml")
        p.write_text(pins)
        r = run(self.dir, pins_path=p)
        self.assertEqual(r.returncode, 0, r.stderr)
        pack = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))[
            "pack"
        ]
        self.assertEqual(pack["name"], "tenant-example-tenant")
        self.assertIn("/axle/packs/tenants/example-tenant@sha256:", pack["image"])

    def test_spoke_with_rag_api_gets_the_rag_memory_server(self):
        # The fixture tenant runs rag-api: its gateway renders mcp.servers.rag (otherwise rag__rag_search is unknown).
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        gw = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))[
            "gateway"
        ]
        self.assertEqual(gw["memory"]["rag"], {"enabled": True})
        self.assertEqual(
            gw["memory"]["search"]["model"], "text-embedding-3-large"
        )  # the Azure index model stays
        a = ANSWERS.read_text().replace(
            "modules: [planka, rag-api]", "modules: [planka]"
        )
        p = pathlib.Path(self.dir.parent, "install.yaml")
        p.write_text(a)
        r = run(self.dir, answers_path=p)
        self.assertEqual(r.returncode, 0, r.stderr)
        gw = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))[
            "gateway"
        ]
        self.assertNotIn("rag", gw.get("memory") or {})

    def test_spoke_boards_admins_match_the_tenant_realm(self):
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        realm = hub["keycloak"]["realmBootstrap"]["tenantRealms"][0]
        modules = yamlio.load_file(
            str(self.dir / "spokes/example-tenant/modules.yaml")
        )["modules"]
        boards = next(m["values"] for m in modules if m["name"] == "planka")
        self.assertEqual(
            boards["humanAdmins"],
            {
                "enabled": True,
                "humans": [{"email": e} for e in realm["groupMembers"]["spoke-admins"]],
            },
        )
        answers = yamlio.load_file(str(ANSWERS))
        answers["admin"]["emails"] = []
        path = self.dir.parent / "no-admins.yaml"
        path.write_text(yamlio.dumps(answers))
        r = run(self.dir, answers_path=path)
        self.assertEqual(r.returncode, 0, r.stderr)
        modules = yamlio.load_file(
            str(self.dir / "spokes/example-tenant/modules.yaml")
        )["modules"]
        self.assertNotIn(
            "humanAdmins", next(m["values"] for m in modules if m["name"] == "planka")
        )

    def test_a_served_tenant_gets_a_planka_client(self):
        # mcp-planka serves the tenant only when Terraform grants it. The client is what makes planka-main a real tool (#1223).
        d = json.loads(INPUTS.read_text())
        d["mcp_server_tenants"]["value"] = {"planka": ["example-tenant"]}
        inputs = self.dir.parent / "inputs.json"
        inputs.write_text(json.dumps(d))
        r = run(self.dir, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        gw = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))[
            "gateway"
        ]
        self.assertEqual(
            gw["mcpPersonaClients"],
            {"enabled": True, "servers": ["planka"], "personas": ["main"]},
        )
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        gw = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))[
            "gateway"
        ]
        self.assertNotIn("mcpPersonaClients", gw)

    def test_gateways_load_the_control_api_plugin(self):
        # control_api_request (hub and tenant packs) comes from the pack's control-api plugin, which the chart default
        # pack.plugins leaves out: without it every seat's allowlist names an unknown tool.
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        for f in ("spokes/example-tenant/values.yaml", "hub/agents-values.yaml"):
            plugins = yamlio.load_file(str(self.dir / f))["pack"]["plugins"]
            self.assertIn("control-api", plugins, f)
            # The list replaces the chart default, so the default's three plugins stay.
            for p in (
                "litellm-end-user",
                "outbound-identity-guard",
                "deployment-profile",
            ):
                self.assertIn(p, plugins, f)
            # artifact-outbox is chart-owned. A generated fleet must not list it here and must not
            # grow a plugins override that would replace the chart allow list.
            self.assertNotIn("artifact-outbox", plugins, f)
            gw = yamlio.load_file(str(self.dir / f)).get("gateway") or {}
            self.assertNotIn("plugins", (gw.get("baseConfigOverrides") or {}))

    def test_versions_lists_only_this_fleets_tenant_packs(self):
        # A template's release-pins.yaml names every tenant pack of the release; versions.yaml keeps the shared packs
        # and the fleet's own, the packs import-release.sh --tenants copies (e.g. tenants/other-tenant).
        extra = "".join(
            f'  tenants/{t}:\n    version: "0.3.0"\n    image: acrax1example.azurecr.io/axle/packs/tenants/{t}@sha256:{c * 64}\n'
            for t, c in (("example-tenant", "f"), ("other-tenant", "a"))
        )
        p = pathlib.Path(self.dir.parent, "pins.yaml")
        p.write_text(PINS.read_text().replace("packs:\n", "packs:\n" + extra, 1))
        r = run(self.dir, pins_path=p)
        self.assertEqual(r.returncode, 0, r.stderr)
        packs = yamlio.load_file(str(self.dir / "versions.yaml"))["packs"]
        self.assertEqual(
            sorted(packs),
            ["hub", "hub-customer", "spoke-base", "tenants/example-tenant"],
        )
        self.assertNotIn(
            "other-tenant", "".join(f.read_text() for f in self.dir.rglob("*.yaml"))
        )

    def test_release_must_match_the_answers(self):
        r = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(self.dir),
                "--inputs",
                str(INPUTS),
                "--answers",
                str(ANSWERS),
                "--release",
                "v9.9.9",
                "--pins",
                str(PINS),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 2)
        self.assertIn(
            "--release v9.9.9 differs from the answers' release v0.0.0-example",
            r.stderr,
        )

    def test_agc_split_horizon_keeps_auth_only(self):
        raw = json.loads(INPUTS.read_text())
        raw["edge_type"]["value"] = "agc"
        raw["agc_id"] = {
            "sensitive": False,
            "type": "string",
            "value": "/subscriptions/x/alb/agc-ax1",
        }
        raw["agc_frontend_name"] = {
            "sensitive": False,
            "type": "string",
            "value": "fe-ax1",
        }
        raw["agc_subnet_cidr"] = {
            "sensitive": False,
            "type": "string",
            "value": "10.40.32.0/24",
        }
        raw["workload_identity_bindings"]["value"][
            "azure-alb-system/alb-controller-sa"
        ] = "11111111-1111-1111-1111-111111111112"
        inp = pathlib.Path(tempfile.mkdtemp()) / "inputs.json"
        self.addCleanup(shutil.rmtree, inp.parent, True)
        inp.write_text(json.dumps(raw))
        dest = inp.parent / "fleet"
        result = run(dest, inputs_path=inp)
        self.assertEqual(result.returncode, 0, result.stderr)
        platform = yamlio.load_file(str(dest / "bootstrap/values/axle-platform.yaml"))
        self.assertEqual(
            platform["edge"]["splitHorizon"]["hosts"],
            [
                {
                    "name": "auth.axle.example.test",
                    "target": "keycloak-http.platform.svc.cluster.local",
                }
            ],
        )

    def test_generated_values_carry_the_outputs(self):
        self.assertEqual(run(self.dir).returncode, 0)
        platform = yamlio.load_file(
            str(self.dir / "bootstrap/values/axle-platform.yaml")
        )
        self.assertIn(
            {"cidr": "10.40.18.0/24", "ports": [443]},
            platform["platformNetwork"]["egress"]["extraCidrs"],
        )
        # ngf splitHorizon points auth at Keycloak AND hub/tenant Pulse hostnames at the in-cluster NGF Service.
        self.assertEqual(
            platform["edge"]["splitHorizon"]["hosts"],
            [
                {
                    "name": "auth.axle.example.test",
                    "target": "keycloak-http.platform.svc.cluster.local",
                },
                {
                    "name": "hub-pulse.axle.example.test",
                    "target": "axle-edge-nginx.platform.svc.cluster.local",
                },
                {
                    "name": "example-tenant-pulse.axle.example.test",
                    "target": "axle-edge-nginx.platform.svc.cluster.local",
                },
            ],
        )
        allowed = platform["admission"]["imageDigest"]["allowedRegistries"]
        self.assertEqual(allowed[0], "acrax1example.azurecr.io/axle")
        for p in (
            "quay.io/keycloak",
            "ghcr.io/berriai",
            "ghcr.io/nginx/nginx-gateway-fabric",
            "docker.io/alpine",
        ):
            self.assertIn(p, allowed)  # U17: the platform namespace's upstream images
        boot = yamlio.load_file(
            str(self.dir / "bootstrap/values/axle-argocd-bootstrap.yaml")
        )
        self.assertEqual(
            boot["charts"]["registry"], "acrax1example.azurecr.io/axle/charts"
        )
        self.assertEqual(
            boot["fleet"]["repoURL"], "https://github.com/example-org/example-fleet.git"
        )
        self.assertEqual(
            boot["tenants"],
            [{"slug": "example-tenant", "description": "Example Tenant"}],
        )
        spoke = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))
        wib = {k: v["value"] for k, v in json.loads(INPUTS.read_text()).items()}[
            "workload_identity_bindings"
        ]
        self.assertEqual(
            spoke["tenant"]["azure"]["clientId"], wib["spoke-example-tenant/sidecar"]
        )
        self.assertEqual(
            spoke["sidecar"]["backupBucket"], "az://stax1example/example-tenant-backups"
        )
        # Plan unit A1c: the hub boards run as their own identities, never the hub gateway's.
        boards = yamlio.load_file(str(self.dir / "bootstrap/values/hub-boards.yaml"))
        self.assertEqual(
            boards["tenant"]["azure"]["clientId"], wib["hub/module-planka"]
        )
        self.assertEqual(
            boards["identities"]["serviceAccount"],
            {
                "name": "hub-boards-secrets",
                "azureClientId": wib["hub/hub-boards-secrets"],
            },
        )
        self.assertEqual(
            boards["tools"]["image"],
            "acrax1example.azurecr.io/axle/module-tools@sha256:" + "9" * 64,
        )  # U17: not the placeholder
        app = (self.dir / "bootstrap/hub-sidecar-egress.yaml").read_text()
        self.assertIn("repoURL: https://github.com/example-org/example-fleet.git", app)
        self.assertNotIn("${", (self.dir / ".github/CODEOWNERS").read_text())
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        self.assertEqual(
            hub["controlApi"]["fleet"],
            {
                "enabled": True,
                "repo": "example-org/example-fleet",
                "baseBranch": "main",
            },
        )
        # The hub seats' repo_* tools read the fleet repo through the Control API (empty allowlist = every call 503).
        # Content repos are <org>/<slug>-content. Sweep is report-only. Hub memory is on. Site review needs the map.
        self.assertEqual(
            hub["controlApi"]["repos"]["allowlist"],
            ["example-fleet", "example-org/example-tenant-content"],
        )
        self.assertEqual(
            hub["controlApi"]["sweep"]["tenants"],
            {
                "hub": {"enabled": True, "mode": "report"},
                "example-tenant": {"enabled": True, "mode": "report"},
            },
        )
        self.assertEqual(hub["controlApi"]["hubMemory"], {"enabled": True})
        self.assertEqual(
            hub["runners"]["tenantContentRepos"],
            {"example-tenant": "example-org/example-tenant-content"},
        )
        policy = (self.dir / "policies/hub-admin.yaml").read_text()
        policy_doc = yamlio.loads(policy)
        identity = policy_doc["identity"]
        self.assertEqual(identity["hub_admin_principal"], "admin@example.test")
        # PR #2555 comments out deprecated identity.assistant_principal in
        # fleet-template/policies/hub-admin.yaml. Mirror the template's parsed
        # state so this test stays green until #2555 merges and enforces
        # absence once it lands.
        template_identity = yamlio.load_file(
            ROOT / "fleet-template/policies/hub-admin.yaml"
        )["identity"]
        if "assistant_principal" in template_identity:
            self.assertEqual(
                identity.get("assistant_principal"),
                template_identity["assistant_principal"],
            )
        else:
            self.assertNotIn("assistant_principal", identity)
        # #1168: a generated Azure hub serves the Axle MCP on mcp.<zone> with the pinned image and the realm's exchange client.
        self.assertEqual(hub["mcpAxle"]["enabled"], True)
        self.assertEqual(hub["mcpAxle"]["hostname"], "mcp." + hub["domain"])
        self.assertEqual(
            hub["mcpAxle"]["image"],
            "acrax1example.azurecr.io/axle/mcp-axle@sha256:" + "6" * 64,
        )
        # ngf fixture: the chart admits the NGF data-plane pod by its Gateway label (agc renders edgeCidrs instead).
        self.assertEqual(
            hub["mcpAxle"]["network"],
            {"edgePodLabels": {"gateway.networking.k8s.io/gateway-name": "axle-edge"}},
        )
        # The Control API accepts the exchanged hub-admin token from the hub realm (without it every Axle MCP call is 401).
        self.assertEqual(
            hub["controlApi"]["operator"],
            {
                "enabled": True,
                "realms": [{"binding": "hub", "realm": "hub"}],
                "audience": ["mcp-axle", "control-api"],
                "groupRoles": {"hub-admins": "hub-admin"},
                "mfa": {"required": False},
            },
        )
        # Read-only Axle MCP runners. The controller is the install answer (default off) and is written either way.
        self.assertEqual(hub["hubRunners"], {"enabled": True, "allowWrites": False})
        self.assertEqual(
            hub["runners"],
            {
                "enabled": False,
                "tenantContentRepos": {
                    "example-tenant": "example-org/example-tenant-content"
                },
            },
        )
        self.assertEqual(hub["mentionRouter"], {"enabled": False})
        mcp_client = next(
            x
            for x in hub["keycloak"]["realmBootstrap"]["hubRealm"]["clients"]
            if x["clientId"] == "mcp-axle"
        )
        self.assertEqual(
            mcp_client,
            {
                "clientId": "mcp-axle",
                "secretName": "keycloak-client-mcp-axle",
                "serviceAccount": True,
                "tokenExchange": True,
                "audiences": ["control-api"],
                "redirectUris": [],
            },
        )
        # U17: tenants' audit objects in <slug>-audit, the hub's own in the hub container `audit`.
        self.assertEqual(
            hub["controlApi"]["audit"],
            {
                "bucketTemplate": "az://stax1example/{slug}-audit",
                "hubBucket": "az://stax1example/audit",
            },
        )
        # U17: rag-api's indexer and parse images come from the release, not the chart's placeholder registry.
        rag = next(
            e
            for e in yamlio.load_file(
                str(self.dir / "spokes/example-tenant/modules.yaml")
            )["modules"]
            if e["name"] == "rag-api"
        )
        self.assertEqual(
            rag["values"]["indexerImage"],
            "acrax1example.azurecr.io/axle/rag-indexer@sha256:" + "1" * 63 + "2",
        )
        self.assertEqual(
            rag["values"]["parseImage"],
            "acrax1example.azurecr.io/axle/parse@sha256:" + "1" * 63 + "3",
        )
        # U17: tenant pods reach storage and vaults through the private-endpoint subnet and Entra through its ranges.
        self.assertEqual(
            spoke["network"]["azureApis"]["cidrs"],
            ["10.40.18.0/24", "20.190.128.0/18", "40.126.0.0/18"],
        )
        # Hub Pulse roles come from the hub realm's groups, not the tenant-realm defaults (otherwise every hub
        # admin signed in as a viewer); the Teams package download needs the Integrations tab.
        hub_pulse_file = yamlio.load_file(str(self.dir / "hub/pulse-values.yaml"))
        hub_pulse = hub_pulse_file["pulse"]["config"]
        admin_group = hub["keycloak"]["realmBootstrap"]["hubRealm"]["groups"][0]
        self.assertEqual(hub_pulse["adminGroup"], admin_group)
        self.assertEqual(hub_pulse["viewerGroup"], "hub-viewers")
        self.assertIn(
            "hub-viewers", hub["keycloak"]["realmBootstrap"]["hubRealm"]["groups"]
        )
        self.assertEqual(
            hub_pulse["featureFlags"],
            {"integrations": True, "dashboards": True, "dashboardsV2": True},
        )
        pulse_doc = hub_pulse_file["pulse"]
        self.assertEqual(pulse_doc["profile"], "hub")
        self.assertEqual(pulse_doc["identity"], {"enabled": True})
        self.assertEqual(
            pulse_doc["secrets"]["controlApiRemoteKey"], "CONTROL_API_TOKEN_PULSE"
        )
        self.assertEqual(hub_pulse["modules"], ["fleet", "spend", "hub-admin"])
        self.assertEqual(set(hub_pulse["serviceUrls"]), {"boards", "identity", "argo"})
        self.assertIn("{slug}", hub_pulse["tenantLinks"]["pulse"])
        self.assertIn("{slug}", hub_pulse["tenantLinks"]["boards"])
        # Default Hub dataset producers back the built-in ops/fleet-health and finance/cost-command dashboards;
        # pin their manifest columns verbatim to docs/templates/datasets/{fleet-health,fleet-spend}/manifest.json.
        producers = hub_pulse_file["datasets"]["producers"]
        self.assertEqual(
            [p["name"] for p in producers], ["fleet-health", "fleet-spend"]
        )
        expected_producers = {
            "fleet-health": ("22 * * * *", "/api/fleet/status?shape=rows"),
            "fleet-spend": ("27 * * * *", "/api/fleet/spend?since=30d&shape=rows"),
        }
        for p in producers:
            name = p["name"]
            want_schedule, want_path = expected_producers[name]
            self.assertEqual(p["kind"], "rows")
            self.assertEqual(p["schedule"], want_schedule)
            self.assertEqual(p["source"], {"controlApi": {"path": want_path}})
            template_manifest = json.loads(
                (ROOT / "docs/templates/datasets" / name / "manifest.json").read_text()
            )
            m = p["manifest"]
            self.assertEqual(m["schema"], "pulse.dataset.v1")
            self.assertEqual(m["name"], name)
            self.assertEqual(m["title"], template_manifest["title"])
            self.assertEqual(m["format"], "parquet")
            self.assertEqual(m["refresh"], {"cadence": "hourly"})
            self.assertIs(m["publicSafe"], False)
            self.assertEqual(m["columns"], template_manifest["columns"])
        # The hub Pulse identity reads the hub `dashboards` and `datasets` containers only; a docs bucket would turn on
        # a Wiki over the gateway's `docs` container it has no role on. Spokes keep their docs bucket.
        self.assertEqual(
            sorted(k for k in hub_pulse if k.endswith("Bucket")),
            ["dashboardsBucket", "datasetsBucket"],
        )
        spoke_pulse = yamlio.load_file(
            str(self.dir / "spokes/example-tenant/pulse-values.yaml")
        )["pulse"]["config"]
        self.assertTrue(spoke_pulse["docsBucket"].endswith("/example-tenant-docs"))
        # A spoke without Teams keeps the chart's defaults (no Integrations tab).
        self.assertNotIn(
            "featureFlags",
            yamlio.load_file(str(self.dir / "spokes/example-tenant/pulse-values.yaml"))[
                "pulse"
            ]["config"],
        )

    def test_runner_controller_is_an_install_answer(self):
        # Omitted stays off and is still written, so the 503 is a recorded choice.
        self.assertEqual(run(self.dir).returncode, 0)
        runners_off = yamlio.load_file(str(self.dir / "hub/values.yaml"))["runners"]
        self.assertEqual(runners_off["enabled"], False)
        self.assertEqual(
            runners_off["tenantContentRepos"],
            {"example-tenant": "example-org/example-tenant-content"},
        )
        answers = self.dir.parent / "install.yaml"
        answers.write_text(
            ANSWERS.read_text().replace(
                "runners:\n  controller: false\n", "runners:\n  controller: true\n"
            )
        )
        r = run(self.dir, answers_path=answers)
        self.assertEqual(r.returncode, 0, r.stderr)
        runners = yamlio.load_file(str(self.dir / "hub/values.yaml"))["runners"]
        self.assertEqual(runners["enabled"], True)
        self.assertTrue(
            runners["image"].endswith("@" + "sha256:" + "7" * 64), runners["image"]
        )
        self.assertEqual(runners["allowedRepos"], ["example-org/example-fleet"])
        self.assertEqual(
            yamlio.load_file(str(self.dir / "hub/values.yaml"))["hubRunners"][
                "allowWrites"
            ],
            False,
        )
        # A release with no runner image cannot turn the controller on.
        p = self.dir.parent / "pins.yaml"
        p.write_text(re.sub(r"\n  runner:.*\n", "\n", PINS.read_text()))
        r = run(self.dir, answers_path=answers, pins_path=p)
        self.assertEqual(r.returncode, 2)
        self.assertIn("release pins carry no image runner", r.stderr)

    def test_azure_api_cidrs_without_entra_ranges_are_refused(self):
        d = json.loads(INPUTS.read_text())
        d["azure_api_cidrs"]["value"] = ["10.40.18.0/24"]
        p = pathlib.Path(self.dir.parent, "inputs.json")
        p.write_text(json.dumps(d))
        r = run(self.dir, inputs_path=p)
        self.assertEqual(r.returncode, 2)
        self.assertIn(
            "output azure_api_cidrs must hold the private-endpoint subnet and the Entra ID ranges",
            r.stderr,
        )


class AzureCatalogTest(unittest.TestCase):
    """llm/models.yaml and the model values on Azure (plan unit A10)."""

    def render(self, mutate=None, answers=None):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        d = json.loads(INPUTS.read_text())
        if mutate:
            mutate(d)
        (work / "inputs.json").write_text(json.dumps(d))
        a = work / "install.yaml"
        a.write_text(answers if answers is not None else ANSWERS.read_text())
        r = run(work / "fleet", inputs_path=work / "inputs.json", answers_path=a)
        return r, work / "fleet"

    def load(self, fleet, rel):
        return yamlio.load_file(str(fleet / rel))

    def test_every_role_alias_resolves_to_azure(self):
        r, fleet = self.render()
        self.assertEqual(r.returncode, 0, r.stderr)
        cat = self.load(fleet, "llm/models.yaml")["proxy_config"]
        by = {m["model_name"]: m for m in cat["model_list"]}
        for alias in (
            "default",
            "coder",
            "vision",
            "oss-max",
            "planner",
            "reviewer",
            "judge",
            "leaf",
            "compactor",
            "embed",
            "transcribe",
            "text-embedding-3-large",
            "gemini-2.5-pro",
            "gemini-2.5-flash",
            "auto",
        ):
            self.assertIn(alias, by)
        for m in cat["model_list"]:
            self.assertRegex(
                m["litellm_params"]["model"], r"^(azure/|auto_router/)", m["model_name"]
            )
            if m["litellm_params"]["model"].startswith("azure/"):
                self.assertEqual(
                    m["litellm_params"]["api_base"], "https://ai-ax1.openai.azure.com/"
                )
                self.assertNotIn(
                    "api_key", m["litellm_params"]
                )  # keyless: the llm-proxy workload identity
        self.assertEqual(by["default"]["litellm_params"]["model"], "azure/gpt-6-sol")
        self.assertIs(by["default"]["litellm_params"]["store"], False)
        self.assertEqual(by["planner"]["litellm_params"]["reasoning_effort"], "high")
        self.assertEqual(by["leaf"]["litellm_params"]["model"], "azure/gpt-5.6-luna")
        self.assertNotIn("store", by["embed"]["litellm_params"])
        self.assertEqual(by["embed"]["model_info"]["mode"], "embedding")
        self.assertEqual(
            by["gemini-2.5-pro"]["model_info"]["bw_compat_for"], "reviewer"
        )
        self.assertEqual(
            by["auto"]["litellm_params"]["complexity_router_config"]["tiers"],
            {
                "SIMPLE": "leaf",
                "MEDIUM": "default",
                "COMPLEX": "planner",
                "REASONING": "planner",
            },
        )
        chains = {
            k: v for f in cat["router_settings"]["fallbacks"] for k, v in f.items()
        }
        self.assertEqual(chains["default"], ["gpt-5.6-terra", "leaf"])
        self.assertEqual(
            chains["planner"], ["gpt-5.6-terra"]
        )  # `default` shares planner's deployment: no rung
        for alias, rungs in chains.items():
            deps = [by[n]["model_info"]["bw_deployment"] for n in [alias, *rungs]]
            self.assertEqual(
                len(deps),
                len(set(deps)),
                f"{alias}: a rung on the same deployment shares its quota",
            )
        allow = self.load(fleet, "policies/model-allowlist.yaml")["models"]["default"]
        self.assertEqual(allow, [m["model_name"] for m in cat["model_list"]])
        spoke = self.load(fleet, "spokes/example-tenant/values.yaml")
        self.assertEqual(
            spoke["gateway"]["memory"]["search"]["model"], "text-embedding-3-large"
        )
        self.assertEqual(
            spoke["profiles"]["standard"]["runtime"]["compactionModel"],
            "litellm/compactor",
        )
        self.assertIn(
            "gemini-2.5-pro", [m["id"] for m in spoke["gateway"]["models"]["catalog"]]
        )
        agents = self.load(fleet, "hub/agents-values.yaml")
        self.assertEqual(
            agents["gateway"]["memory"]["search"]["model"], "text-embedding-3-large"
        )
        rag = [
            m
            for m in self.load(fleet, "spokes/example-tenant/modules.yaml")["modules"]
            if m["name"] == "rag-api"
        ][0]["values"]
        self.assertEqual(
            rag["embedding"],
            {
                "model": "text-embedding-3-large",
                "dimensions": 1536,
                "sendDimensions": True,
            },
        )
        self.assertEqual(rag["rerank"], {"provider": "none", "model": "rerank"})
        self.assertEqual(rag["eval"], {"seedModel": "leaf"})
        keys = [
            x
            for x in self.load(fleet, "hub/values.yaml")["platformSecrets"]["secrets"]
            if x["name"] == "llm-proxy-keys"
        ][0]
        self.assertEqual(
            [k["key"] for k in keys["data"]], ["LITELLM_MASTER_KEY", "LITELLM_SALT_KEY"]
        )

    def test_partner_models_and_the_key_fallback(self):
        def mutate(d):
            deps = d["foundry_deployments"]["value"]
            deps["cohere-rerank-v4-fast"] = {
                "auth": "key",
                "capacity": 1,
                "model_format": "Cohere",
                "model_name": "Cohere-rerank-v4.0-fast",
                "model_version": "1",
                "sku_name": "GlobalStandard",
            }
            deps["claude-opus-5"] = {
                "auth": "entra",
                "capacity": 50,
                "model_format": "Anthropic",
                "model_name": "claude-opus-5",
                "model_version": "2",
                "sku_name": "DataZoneStandard",
            }
            d["foundry_roles"]["value"].update(
                {"rerank": "cohere-rerank-v4-fast", "planner": "claude-opus-5"}
            )
            d["foundry_api_key_secret_name"]["value"] = (
                "platform--llm-proxy--FOUNDRY-API-KEY"
            )

        r, fleet = self.render(mutate)
        self.assertEqual(r.returncode, 0, r.stderr)
        by = {
            m["model_name"]: m
            for m in self.load(fleet, "llm/models.yaml")["proxy_config"]["model_list"]
        }
        self.assertEqual(
            by["rerank"]["litellm_params"],
            {
                "model": "azure_ai/cohere-rerank-v4-fast",
                "api_base": "https://ai-ax1.services.ai.azure.com/providers/cohere/v2/rerank",
                "api_key": "os.environ/FOUNDRY_API_KEY",
            },
        )
        self.assertEqual(
            by["planner"]["litellm_params"],
            {
                "model": "azure_ai/claude-opus-5",
                "api_base": "https://ai-ax1.services.ai.azure.com/anthropic",
                "azure_scope": "https://ai.azure.com/.default",
            },
        )
        self.assertEqual(by["planner"]["model_info"]["bw_role"], "planner")
        self.assertEqual(
            by["auto"]["litellm_params"]["complexity_router_config"]["tiers"][
                "COMPLEX"
            ],
            "planner",
        )
        rag = [
            m
            for m in self.load(fleet, "spokes/example-tenant/modules.yaml")["modules"]
            if m["name"] == "rag-api"
        ][0]["values"]
        self.assertEqual(rag["rerank"], {"provider": "litellm", "model": "rerank"})
        keys = [
            x
            for x in self.load(fleet, "hub/values.yaml")["platformSecrets"]["secrets"]
            if x["name"] == "llm-proxy-keys"
        ][0]
        self.assertIn(
            {"key": "FOUNDRY_API_KEY", "remoteKey": "FOUNDRY_API_KEY"}, keys["data"]
        )

    def test_a_terraform_root_before_a10_still_renders(self):
        def mutate(d):
            for k in (
                "foundry_deployments",
                "foundry_roles",
                "foundry_services_endpoint",
                "foundry_api_key_secret_name",
            ):
                del d[k]
            d["foundry_deployment_names"]["value"] = {
                "gpt-default": "gpt-default",
                "embed": "embed",
            }

        r, fleet = self.render(
            mutate,
            ANSWERS.read_text().replace(
                "tenants:", "llm:\n  default: gpt-default\n  embedding: embed\ntenants:"
            ),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        by = {
            m["model_name"]: m
            for m in self.load(fleet, "llm/models.yaml")["proxy_config"]["model_list"]
        }
        self.assertEqual(by["default"]["litellm_params"]["model"], "azure/gpt-default")
        self.assertEqual(
            by["text-embedding-3-large"]["litellm_params"]["model"], "azure/embed"
        )
        for alias in (
            "leaf",
            "compactor",
            "reviewer",
            "gemini-2.5-pro",
            "gemini-2.5-flash",
            "auto",
        ):
            self.assertIn(
                alias, by
            )  # missing chat roles ride on default: no pack calls an alias the proxy lacks
        self.assertEqual(by["reviewer"]["litellm_params"]["model"], "azure/gpt-default")
        menu = {
            m["id"]: m
            for m in self.load(fleet, "spokes/example-tenant/values.yaml")["gateway"][
                "models"
            ]["catalog"]
        }
        self.assertEqual(
            menu["default"]["contextWindow"], 200000
        )  # unknown model: the conservative window

    def test_bootstrap_catalog_runs_on_default_quota_models(self):
        def dep(model, version, sku, cap):
            return {
                "auth": "entra",
                "capacity": cap,
                "model_format": "OpenAI",
                "model_name": model,
                "model_version": version,
                "sku_name": sku,
            }

        def mutate(d):
            d["foundry_deployments"]["value"] = {
                "gpt-5.4-mini": dep(
                    "gpt-5.4-mini", "2026-03-17", "DataZoneStandard", 200
                ),
                "gpt-4.1": dep("gpt-4.1", "2025-04-14", "Standard", 50),
                "gpt-4.1-mini": dep("gpt-4.1-mini", "2025-04-14", "Standard", 200),
                "text-embedding-3-large": dep(
                    "text-embedding-3-large", "1", "Standard", 350
                ),
                "gpt-4o-transcribe": dep(
                    "gpt-4o-transcribe", "2025-03-20", "DataZoneStandard", 400
                ),
            }
            d["foundry_deployment_names"]["value"] = {
                k: k for k in d["foundry_deployments"]["value"]
            }
            d["foundry_roles"]["value"] = {
                r: "gpt-5.4-mini"
                for r in (
                    "default",
                    "coder",
                    "vision",
                    "oss-max",
                    "planner",
                    "reviewer",
                    "judge",
                )
            } | {
                "fallback": "gpt-4.1",
                "leaf": "gpt-4.1-mini",
                "compactor": "gpt-4.1-mini",
                "embed": "text-embedding-3-large",
                "transcribe": "gpt-4o-transcribe",
            }

        r, fleet = self.render(mutate)
        self.assertEqual(r.returncode, 0, r.stderr)
        cat = self.load(fleet, "llm/models.yaml")["proxy_config"]
        by = {m["model_name"]: m for m in cat["model_list"]}
        self.assertNotIn("fallback", by)  # a hint for the chains, not an alias
        self.assertEqual(by["default"]["litellm_params"]["model"], "azure/gpt-5.4-mini")
        self.assertEqual(by["planner"]["litellm_params"]["reasoning_effort"], "high")
        self.assertEqual(by["leaf"]["litellm_params"]["model"], "azure/gpt-4.1-mini")
        self.assertNotIn(
            "reasoning_effort", by["leaf"]["litellm_params"]
        )  # gpt-4.1-mini is not a reasoning model
        chains = {
            k: v for f in cat["router_settings"]["fallbacks"] for k, v in f.items()
        }
        self.assertEqual(chains["default"], ["gpt-4.1", "leaf"])
        self.assertEqual(chains["reviewer"], ["gpt-4.1"])
        menu = {
            m["id"]: m
            for m in self.load(fleet, "spokes/example-tenant/values.yaml")["gateway"][
                "models"
            ]["catalog"]
        }
        self.assertEqual(
            (menu["default"]["contextWindow"], menu["leaf"]["contextWindow"]),
            (272000, 1047576),
        )

    def test_a_role_on_a_missing_deployment_is_refused(self):
        def mutate(d):
            d["foundry_roles"]["value"]["planner"] = "gpt-9"

        r, _ = self.render(mutate)
        self.assertEqual(r.returncode, 2)
        self.assertIn(
            "foundry_roles names deployments that foundry_deployments lacks: planner -> gpt-9",
            r.stderr,
        )


class TenantSsoClientsTest(unittest.TestCase):
    """Akaunting and twenty had no tenant realm client, so their OIDC ExternalSecrets never resolved."""

    def test_every_default_sso_module_has_a_realm_client(self):
        import yaml

        want = {}
        for f in sorted((ROOT / "modules").glob("*/module.yaml")):

            def find(o, k):
                if isinstance(o, dict):
                    if k in o:
                        return o[k]
                    for v in o.values():
                        r = find(v, k)
                        if r is not None:
                            return r
                return None

            sso = find(yaml.safe_load(f.read_text()), "sso") or {}
            if sso.get("mode") in (None, "none"):
                continue
            chart = yaml.safe_load((f.parent / "chart" / "values.yaml").read_text())
            if not (chart.get("sso") or {}).get("enabled"):
                continue
            want[f.parent.name] = sso["redirectPath"]
        # Modules present in this checkout. A callback entry may be absent only
        # when its module is listed in tools/oss/exclude-prefixes.txt (a module
        # deliberately kept out of this tree); any other missing module fails.
        excluded_modules = set()
        prefixes_file = ROOT / "tools" / "oss" / "exclude-prefixes.txt"
        if prefixes_file.is_file():
            for raw in prefixes_file.read_text(encoding="utf-8").splitlines():
                line = raw.strip()
                if line.startswith("modules/") and not line.startswith("#"):
                    excluded_modules.add(line[len("modules/") :].strip("/"))
        shipped = {
            name: paths
            for name, paths in render.TENANT_SSO_CALLBACKS.items()
            if (ROOT / "modules" / name / "module.yaml").is_file()
            or name not in excluded_modules
        }
        self.assertEqual(sorted(want), sorted(shipped))
        for m, path in want.items():
            self.assertIn(path, render.TENANT_SSO_CALLBACKS[m], m)
            self.assertIn(m, render.MODULE_HOST, m)

    def test_tenant_realm_lists_the_clients_of_its_modules(self):
        class C:
            domain = "axle.example.com"
            admin_emails = []
            o = {"tenant_id": "t"}

            def module_host(self, slug, m):
                return f"{slug}-{render.MODULE_HOST[m]}.{self.domain}"

        realm = render.tenant_realm(
            C(),
            {
                "slug": "acme",
                "displayName": "Acme",
                "modules": ["akaunting", "twenty", "site", "rag-api"],
            },
        )
        by = {c["clientId"]: c for c in realm["clients"]}
        self.assertEqual(sorted(by), ["akaunting", "control-api", "pulse", "twenty"])
        self.assertEqual(
            by["akaunting"]["redirectUris"],
            [
                "https://acme-books.axle.example.com/oauth2/callback",
                "https://acme-books.axle.example.com/auth/keycloak/callback",
            ],
        )
        self.assertEqual(
            by["twenty"]["redirectUris"],
            ["https://acme-crm.axle.example.com/oauth2/callback"],
        )

    def test_spoke_pulse_links_every_module_surface(self):
        """Only boards was linked, so spoke Pulse showed CRM and Books as not enabled while both ran."""

        class C:
            domain = "axle.example.com"

            def module_host(self, slug, m):
                return f"{slug}-{render.MODULE_HOST[m]}.{self.domain}"

            def tenant_host(self, t):
                return t.get("hostname") or f"{t['slug']}.{self.domain}"

            def container(self, slug, kind):
                return f"az://st/{slug}-{kind}"

        t = {
            "slug": "acme",
            "displayName": "Acme",
            "modules": ["planka", "twenty", "rag-api", "docs", "site", "akaunting"],
        }
        cfg = render.spoke_pulse_values(C(), t)["pulse"]["config"]
        self.assertEqual(
            cfg["serviceUrls"],
            {
                "boards": "https://acme-boards.axle.example.com",
                "crm": "https://acme-crm.axle.example.com",
                "books": "https://acme-books.axle.example.com",
                "docs": "https://acme-docs.axle.example.com",
                "site": "https://www.acme.axle.example.com",
            },
        )
        # Every id is a console link-out, never a Pulse setting (<ID>_URL must not shadow KEYCLOAK_URL and the like).
        for sid in cfg["serviceUrls"]:
            self.assertNotIn(
                sid.upper(), ("KEYCLOAK", "CONTROL_API", "AUTH", "PULSE_PUBLIC")
            )
        # No web module, no link-outs.
        self.assertNotIn(
            "serviceUrls",
            render.spoke_pulse_values(C(), {"slug": "acme", "modules": ["rag-api"]})[
                "pulse"
            ]["config"],
        )


class HubPackTest(unittest.TestCase):
    """A generated hub runs the customer hub pack (hub-customer: main, engineering,
    reviewer, role names) when the release pins carry it, else the seven-seat `hub` pack; the Control API's tenant
    `hub` names the same pack."""

    HUB_CUSTOMER = re.compile(
        r"  # The customer hub pack.*?\n  hub-customer:\n    version: .*?\n    image: .*?\n",
        re.S,
    )

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)

    def packs(self, pins_path=PINS):
        r = run(self.dir, pins_path=pins_path)
        self.assertEqual(r.returncode, 0, r.stderr)
        agents = yamlio.load_file(str(self.dir / "hub/agents-values.yaml"))["pack"]
        tenants = yamlio.load_file(str(self.dir / "hub/values.yaml"))["controlApi"][
            "tenants"
        ]
        return agents, next(t for t in tenants if t["slug"] == "hub")

    def test_release_with_the_customer_hub_pack_takes_it(self):
        pack, hub = self.packs()
        pins = yamlio.load_file(str(PINS))["packs"]["hub-customer"]
        self.assertEqual(
            {k: pack[k] for k in ("name", "version", "image")},
            {"name": "hub-customer", "version": "0.1.0", "image": pins["image"]},
        )
        self.assertEqual(pack["plugins"], list(render.PACK_PLUGINS))
        self.assertTrue(pack["refreshPersonaPolicy"])
        self.assertIn("/axle/packs/hub-customer@sha256:", pack["image"])
        self.assertEqual(hub["packName"], "hub-customer")
        self.assertIn(
            "hub-customer", yamlio.load_file(str(self.dir / "versions.yaml"))["packs"]
        )

    def test_release_without_it_keeps_the_hub_pack(self):
        text = PINS.read_text()
        self.assertRegex(text, self.HUB_CUSTOMER)
        p = self.dir.parent / "pins.yaml"
        p.write_text(self.HUB_CUSTOMER.sub("", text, count=1))
        pack, hub = self.packs(pins_path=p)
        self.assertEqual(pack["name"], "hub")
        self.assertNotIn("refreshPersonaPolicy", pack)
        self.assertIn("/axle/packs/hub@sha256:", pack["image"])
        self.assertEqual(hub["packName"], "hub")
        self.assertNotIn(
            "hub-customer", (self.dir / "hub/agents-values.yaml").read_text()
        )

    def test_rerun_moves_an_existing_fleet_when_its_release_carries_the_pack(self):
        # A fleet generated from a release without hub-customer, regenerated after the release that adds it.
        p = self.dir.parent / "pins.yaml"
        p.write_text(self.HUB_CUSTOMER.sub("", PINS.read_text(), count=1))
        self.assertEqual(self.packs(pins_path=p)[0]["name"], "hub")
        pack, hub = self.packs()
        self.assertEqual(
            (pack["name"], hub["packName"]), ("hub-customer", "hub-customer")
        )


SEAT_TOKEN_KEYS = [
    "CONTROL_API_TOKEN_MAIN",
    "CONTROL_API_TOKEN_ENGINEERING",
    "CONTROL_API_TOKEN_REVIEWER",
]


class HubRosterTest(unittest.TestCase):
    """An earlier follow-up: a hub on hub-customer runs main, engineering and reviewer. The governed gateway admits the
    three seats (plus coding-agent), the hub boards mint a Planka identity per seat, the gateway gets a planka-<seat>
    client and a Control API token per seat, and the install step hub-keys.sh learns the seats and their roles. The
    `hub` pack keeps what the generator rendered before (main only)."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)

    def generate(self, pins_path=PINS):
        r = run(self.dir, pins_path=pins_path)
        self.assertEqual(r.returncode, 0, r.stderr)

        def load(f):
            return yamlio.load_file(str(self.dir / f))

        return (
            load("hub/values.yaml"),
            load("hub/agents-values.yaml"),
            load("bootstrap/values/hub-boards.yaml"),
            load(".axle-fleet.yaml")["generated"]["install"],
        )

    def test_hub_customer_seats_everywhere(self):
        hub, agents, boards, install = self.generate()
        seats = ["main", "engineering", "reviewer"]
        gg = hub["governedGateway"]["tenants"]
        self.assertEqual(gg["hub"]["personas"], seats + ["coding-agent"])
        self.assertEqual(
            gg["example-tenant"]["personas"],
            ["main", "coding-agent"],
            "a spoke's roster is its own pack's",
        )
        self.assertEqual(boards["identities"]["personas"], seats)
        self.assertEqual(agents["secrets"]["extra"], SEAT_TOKEN_KEYS)
        self.assertEqual(
            agents["gateway"]["extraEnv"],
            [
                {
                    "name": f"AXLE_{k}",
                    "valueFrom": {
                        "secretKeyRef": {
                            "name": "gateway-tokens",
                            "key": k,
                            "optional": True,
                        }
                    },
                }
                for k in SEAT_TOKEN_KEYS
            ],
        )
        self.assertEqual(
            agents["gateway"]["mcpPersonaClients"],
            {"enabled": True, "servers": ["planka"], "personas": seats},
        )
        self.assertEqual(
            install["hubSeats"],
            ["main:admin", "engineering:reliability", "reviewer:governance"],
        )
        # Ticket wakes and seat activation go to main (hub-customer owns support-triage and seat-activation on main),
        # not the chart defaults sonya-support and diego-deployment.
        self.assertEqual(
            hub["controlApi"]["hubSeats"], {"triage": "main", "deployment": "main"}
        )

    def test_hub_pack_keeps_main_only(self):
        p = self.dir.parent / "pins.yaml"
        p.write_text(HubPackTest.HUB_CUSTOMER.sub("", PINS.read_text(), count=1))
        hub, agents, boards, install = self.generate(pins_path=p)
        self.assertEqual(
            hub["governedGateway"]["tenants"]["hub"]["personas"],
            ["main", "coding-agent"],
        )
        self.assertEqual(boards["identities"]["personas"], ["main"])
        self.assertNotIn("extra", agents["secrets"])
        self.assertNotIn("extraEnv", agents["gateway"])
        self.assertNotIn("mcpPersonaClients", agents["gateway"])
        self.assertEqual(install["hubSeats"], [])
        self.assertNotIn(
            "hubSeats",
            hub["controlApi"],
            "the seven-seat hub pack keeps the chart's seats",
        )

    def test_no_planka_on_the_hub_leaves_the_seat_clients_out(self):
        d = json.loads(INPUTS.read_text())
        d["workload_identity_bindings"]["value"] = {
            k: v
            for k, v in d["workload_identity_bindings"]["value"].items()
            if k != "platform/mcp-planka"
        }
        inputs = self.dir.parent / "inputs.json"
        inputs.write_text(json.dumps(d))
        r = run(self.dir, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        agents = yamlio.load_file(str(self.dir / "hub/agents-values.yaml"))
        self.assertNotIn("mcpPersonaClients", agents["gateway"])
        spoke_gw = yamlio.load_file(
            str(self.dir / "spokes/example-tenant/values.yaml")
        )["gateway"]
        self.assertNotIn("mcpPersonaClients", spoke_gw)
        self.assertEqual(agents["secrets"]["extra"], SEAT_TOKEN_KEYS)

    def test_hub_agents_values_defaults_to_http_mempalace(self):
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        agents = yamlio.load_file(str(self.dir / "hub/agents-values.yaml"))
        self.assertEqual(
            agents["gateway"]["memory"]["mempalace"],
            {"enabled": True, "transport": "http"},
        )

    def test_apply_hub_mempalace_default_preserves_explicit_settings(self):
        explicit = {
            "memory": {
                "mempalace": {
                    "enabled": False,
                    "transport": "stdio",
                    "tokenKey": "CUSTOM_MP_TOKEN",
                }
            }
        }
        render._apply_hub_mempalace_default(explicit)
        self.assertEqual(
            explicit["memory"]["mempalace"],
            {
                "enabled": False,
                "transport": "stdio",
                "tokenKey": "CUSTOM_MP_TOKEN",
            },
        )
        partial = {"memory": {"mempalace": {"tokenKey": "CUSTOM_MP_TOKEN"}}}
        render._apply_hub_mempalace_default(partial)
        self.assertEqual(
            partial["memory"]["mempalace"],
            {
                "tokenKey": "CUSTOM_MP_TOKEN",
                "enabled": True,
                "transport": "http",
            },
        )
        empty = {}
        render._apply_hub_mempalace_default(empty)
        self.assertEqual(
            empty["memory"]["mempalace"],
            {"enabled": True, "transport": "http"},
        )


class HubPackPlaceholdersTest(unittest.TestCase):
    """An earlier follow-up: the hub pack's {KEY} placeholders come from what the generator knows. HUB_OPERATOR
    defaults to the org, FLEET_REPO is the fleet, AXLE_REPO, PACKS_REPO and DOCS_REPO come from the answers'
    hubPack block (PACKS_REPO also from github.packsRepo); a key nothing names is left out. Both hub packs."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)

    def placeholders(self, answers_text=None, pins_path=PINS):
        answers = ANSWERS
        if answers_text is not None:
            answers = self.dir.parent / "install.yaml"
            answers.write_text(answers_text)
        r = run(self.dir, answers_path=answers, pins_path=pins_path)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return yamlio.load_file(str(self.dir / "hub/agents-values.yaml"))["pack"][
            "placeholders"
        ]

    def test_defaults_from_the_answers(self):
        self.assertEqual(
            self.placeholders(),
            {"HUB_OPERATOR": "example-org", "FLEET_REPO": "example-org/example-fleet"},
        )

    def test_hub_pack_block_names_the_operator_and_repositories(self):
        text = ANSWERS.read_text() + (
            "hubPack:\n  operator: Example Operator\n  axleRepo: example-vendor/axle\n"
            "  packsRepo: example-vendor/agent-packs\n  docsRepo: example-vendor/axle-docs\n"
        )
        expected = {
            "HUB_OPERATOR": "Example Operator",
            "AXLE_REPO": "example-vendor/axle",
            "FLEET_REPO": "example-org/example-fleet",
            "PACKS_REPO": "example-vendor/agent-packs",
            "DOCS_REPO": "example-vendor/axle-docs",
        }
        self.assertEqual(self.placeholders(text), expected)
        # The `hub` pack (a release without hub-customer) gets the same facts.
        p = self.dir.parent / "pins.yaml"
        p.write_text(HubPackTest.HUB_CUSTOMER.sub("", PINS.read_text(), count=1))
        self.assertEqual(self.placeholders(text, pins_path=p), expected)

    def test_packs_repo_falls_back_to_the_answers_github_packs_repo(self):
        text = ANSWERS.read_text().replace(
            "  fleetRepo: example-fleet\n",
            "  fleetRepo: example-fleet\n  packsRepo: example-packs\n",
        )
        self.assertEqual(
            self.placeholders(text)["PACKS_REPO"], "example-org/example-packs"
        )

    def test_a_malformed_repository_is_refused(self):
        answers = self.dir.parent / "install.yaml"
        answers.write_text(ANSWERS.read_text() + "hubPack:\n  axleRepo: axle\n")
        r = run(self.dir, answers_path=answers)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("hubPack.axleRepo", r.stdout + r.stderr)


class HubTeamsTest(unittest.TestCase):
    """Hub on Teams (2026-10-29): answers chat.provider teams wires the Control API's hub chat and the hub gateway's
    msteams channel, bot credential, binding, egress and HUB_CHAT_URL; a hub without a bot is refused."""

    IDS = {
        "serviceUrl": "https://smba.trafficmanager.net/amer/",
        "opsConversationId": "19:ops@thread.tacv2",
        "alertsConversationId": "19:alerts@thread.tacv2",
        "teamId": "33333333-3333-3333-3333-333333333333",
    }
    KEYS = ["HUB_MSTEAMS_APP_ID", "HUB_MSTEAMS_APP_PASSWORD", "HUB_MSTEAMS_TENANT_ID"]

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)
        self.answers = self.dir.parent / "install.yaml"
        teams = "chat:\n  provider: teams\n  teams:\n" + "".join(
            f"    {k}: {v}\n" for k, v in self.IDS.items()
        )
        text = ANSWERS.read_text()
        assert "chat:\n  provider: none\n" in text
        self.answers.write_text(text.replace("chat:\n  provider: none\n", teams))
        self.inputs = self.dir.parent / "inputs.json"
        d = json.loads(INPUTS.read_text())
        d["hub_teams_manifest_inputs"]["value"] = {
            "botId": "b0",
            "validDomains": ["hub.axle.example.com"],
        }
        self.inputs.write_text(json.dumps(d))

    def test_hub_on_teams_is_wired(self):
        r = run(self.dir, answers_path=self.answers, inputs_path=self.inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        chat = hub["controlApi"]["chat"]
        self.assertEqual(chat["provider"], "teams")
        self.assertEqual({k: chat["teams"][k] for k in self.IDS}, self.IDS)
        self.assertEqual(
            chat["teams"]["tools"], {"enabled": True, "allowWrites": False}
        )
        self.assertEqual(hub["hubRunners"], {"enabled": True, "allowWrites": False})
        self.assertEqual(hub["mentionRouter"], {"enabled": False})
        a = yamlio.load_file(str(self.dir / "hub/agents-values.yaml"))
        self.assertEqual(chat["teams"]["hubHostname"], a["tenant"]["hostname"])
        self.assertEqual(
            a["secrets"]["extra"],
            SEAT_TOKEN_KEYS
            + [
                {"key": k, "name": "platform--hub-msteams--" + k[len("HUB_MSTEAMS_") :]}
                for k in self.KEYS
            ],
        )
        self.assertEqual(a["gateway"]["channels"], {"msteams": {"enabled": True}})
        ms = a["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        self.assertEqual(
            (ms["appId"], ms["appPassword"], ms["tenantId"]),
            (
                "${HUB_MSTEAMS_APP_ID}",
                "${HUB_MSTEAMS_APP_PASSWORD}",
                "${HUB_MSTEAMS_TENANT_ID}",
            ),
        )
        self.assertEqual((ms["replyStyle"], ms["requireMention"]), ("thread", True))
        self.assertEqual(
            a["gateway"]["baseConfigOverrides"]["bindings"],
            [{"type": "route", "agentId": "main", "match": {"channel": "msteams"}}],
        )
        self.assertEqual(
            [
                (e["name"], e["valueFrom"]["secretKeyRef"])
                for e in a["gateway"]["extraEnv"]
            ],
            [
                (f"AXLE_{k}", {"name": "gateway-tokens", "key": k, "optional": True})
                for k in SEAT_TOKEN_KEYS
            ]
            + [(k, {"name": "gateway-tokens", "key": k}) for k in self.KEYS],
        )
        self.assertEqual(a["egress"]["proxy"], {"enabled": True, "controlApi": True})
        self.assertEqual(
            a["egress"]["allowlist"][-1],
            {
                "class": "microsoft-teams",
                "hosts": [".botframework.com", "smba.trafficmanager.net"],
            },
        )
        self.assertEqual(
            a["pack"]["placeholders"]["HUB_CHAT_URL"],
            "https://teams.microsoft.com/l/channel/19%3Aops%40thread.tacv2/ops?groupId=33333333-3333-3333-3333-333333333333&tenantId="
            + json.loads(INPUTS.read_text())["tenant_id"]["value"],
        )

    def test_chat_none_leaves_the_hub_gateway_alone(self):
        self.assertEqual(run(self.dir).returncode, 0)
        a = yamlio.load_file(str(self.dir / "hub/agents-values.yaml"))
        for key in ("channels", "baseConfigOverrides"):
            self.assertNotIn(key, a["gateway"])
        # Only the hub seats' Control API tokens (HubRosterTest); nothing of Teams.
        self.assertEqual(a["secrets"]["extra"], SEAT_TOKEN_KEYS)
        self.assertEqual(
            [e["name"] for e in a["gateway"]["extraEnv"]],
            [f"AXLE_{k}" for k in SEAT_TOKEN_KEYS],
        )
        # chat.provider none still needs the hub Squid. Azure has no platform egress proxy (#1206).
        self.assertEqual(a["egress"]["proxy"], {"enabled": True, "controlApi": True})
        self.assertEqual(
            a["egress"]["allowlist"],
            [
                {
                    "class": "source-control",
                    "hosts": [".github.com", ".githubusercontent.com"],
                }
            ],
        )
        self.assertNotIn("HUB_CHAT_URL", a["pack"]["placeholders"])

    def test_teams_hub_without_a_bot_is_refused(self):
        r = run(self.dir, answers_path=self.answers)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("hub_teams_bot_enabled = true", r.stdout + r.stderr)


class SpokeTeamsTest(unittest.TestCase):
    """U17: a tenant answering teams: true gets the msteams channel, its bot credentials and the Bot Framework egress."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)
        self.answers = self.dir.parent / "install.yaml"
        self.answers.write_text(
            ANSWERS.read_text().replace(
                "    modules: [planka, rag-api]\n",
                "    modules: [planka, rag-api]\n    teams: true\n",
            )
        )

    def inputs_with(self, bots):
        d = json.loads(INPUTS.read_text())
        d["teams_manifest_inputs"]["value"] = bots
        p = self.dir.parent / "inputs.json"
        p.write_text(json.dumps(d))
        return p

    def test_teams_tenant_is_wired(self):
        r = run(
            self.dir,
            answers_path=self.answers,
            inputs_path=self.inputs_with(
                {"example-tenant": {"botId": "b0", "validDomains": ["x"]}}
            ),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        v = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))
        keys = [
            "TENANT_MSTEAMS_APP_ID",
            "TENANT_MSTEAMS_APP_PASSWORD",
            "TENANT_MSTEAMS_TENANT_ID",
        ]
        self.assertEqual(v["secrets"]["extra"], keys)
        self.assertEqual(v["gateway"]["channels"], {"msteams": {"enabled": True}})
        ms = v["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        self.assertFalse(ms["graphMediaFallback"])
        self.assertEqual(
            (
                ms["requireMention"],
                ms["replyStyle"],
                ms["dmPolicy"],
                ms["allowFrom"],
                ms["groupPolicy"],
                ms["groupAllowFrom"],
            ),
            (True, "thread", "open", ["*"], "open", ["*"]),
        )
        self.assertNotIn("bindings", v["gateway"]["baseConfigOverrides"])
        self.assertEqual(
            [
                (e["name"], e["valueFrom"]["secretKeyRef"])
                for e in v["gateway"]["extraEnv"]
            ],
            [(k, {"name": "gateway-tokens", "key": k}) for k in keys],
        )
        egress = yamlio.load_file(
            str(self.dir / "spokes/example-tenant/egress-allowlist.yaml")
        )["egress"]["allowlist"]
        self.assertEqual(
            egress[-1],
            {
                "class": "microsoft-teams",
                "hosts": [".botframework.com", "smba.trafficmanager.net"],
            },
        )
        self.assertEqual(
            [c["class"] for c in egress],
            ["microsoft-graph", "source-control", "microsoft-teams"],
        )
        # The spoke's Pulse shows Admin -> Integrations, where the Teams package is downloaded (runbook step 3).
        pulse = yamlio.load_file(
            str(self.dir / "spokes/example-tenant/pulse-values.yaml")
        )["pulse"]["config"]
        self.assertEqual(pulse["featureFlags"], {"integrations": True})

    def test_media_fallback_needs_both_bot_reads(self):
        bots = {"example-tenant": {"botId": "b0", "validDomains": ["x"]}}
        for files, chat, expected in (
            (False, False, False),
            (True, False, False),
            (False, True, False),
            (True, True, True),
        ):
            raw = json.loads(INPUTS.read_text())
            raw["teams_manifest_inputs"]["value"] = bots
            raw["entra_spoke_bot_read_flags"] = {
                "sensitive": False,
                "type": ["object", {}],
                "value": {
                    "example-tenant": {
                        "bot_files_read_all_enabled": files,
                        "bot_chat_read_all_enabled": chat,
                    }
                },
            }
            path = self.dir.parent / "inputs-flags.json"
            path.write_text(json.dumps(raw))
            r = run(self.dir, answers_path=self.answers, inputs_path=path)
            self.assertEqual(r.returncode, 0, r.stderr)
            v = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))
            self.assertEqual(
                v["gateway"]["baseConfigOverrides"]["channels"]["msteams"][
                    "graphMediaFallback"
                ],
                expected,
                f"files={files} chat={chat}",
            )

    def test_no_teams_leaves_the_block_empty(self):
        self.assertEqual(run(self.dir).returncode, 0)
        text = (self.dir / "spokes/example-tenant/egress-allowlist.yaml").read_text()
        self.assertIn(
            "    # >>> axle-generated: teams\n    # <<< axle-generated: teams\n", text
        )
        v = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))
        self.assertNotIn("channels", v["gateway"])
        self.assertNotIn("baseConfigOverrides", v["gateway"])
        self.assertNotIn("extra", v["secrets"])

    def test_every_spoke_enables_core_seat_agent_to_agent(self):
        expected = {
            "agentToAgent": {
                "enabled": True,
                "allow": ["main", "engineering", "reviewer"],
            },
            "sessionsVisibility": "all",
        }
        self.assertEqual(run(self.dir).returncode, 0)
        v = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))
        self.assertEqual(v["gateway"]["agents"], expected)
        r = run(
            self.dir,
            answers_path=self.answers,
            inputs_path=self.inputs_with(
                {"example-tenant": {"botId": "b0", "validDomains": ["x"]}}
            ),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        v = yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))
        self.assertEqual(v["gateway"]["agents"], expected)

    def _teams_inputs(self):
        return self.inputs_with(
            {"example-tenant": {"botId": "b0", "validDomains": ["x"]}}
        )

    def _spoke_values(self):
        return yamlio.load_file(str(self.dir / "spokes/example-tenant/values.yaml"))

    def _msteams_base(self, values):
        return (
            ((values.get("gateway") or {}).get("baseConfigOverrides") or {}).get(
                "channels"
            )
            or {}
        ).get("msteams") or {}

    def test_brand_new_teams_spoke_gets_open_dm_and_group_defaults(self):
        r = run(self.dir, answers_path=self.answers, inputs_path=self._teams_inputs())
        self.assertEqual(r.returncode, 0, r.stderr)
        ms = self._msteams_base(self._spoke_values())
        self.assertEqual(
            (
                ms["dmPolicy"],
                ms["allowFrom"],
                ms["groupPolicy"],
                ms["groupAllowFrom"],
            ),
            ("open", ["*"], "open", ["*"]),
        )
        r = run(self.dir, answers_path=self.answers, inputs_path=self._teams_inputs())
        self.assertEqual(r.returncode, 0, r.stderr)
        ms = self._msteams_base(self._spoke_values())
        self.assertEqual(ms["dmPolicy"], "open")
        self.assertEqual(ms["allowFrom"], ["*"])

    def test_rerender_keeps_an_existing_restrictive_teams_overlay(self):
        # Existing and converted spokes keep a flat overlay policy: re-render must
        # not write the open defaults that would override pairing or allowlist.
        inputs = self._teams_inputs()
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        values_path = self.dir / "spokes/example-tenant/values.yaml"
        values = install_block(values_path)
        ms = values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertIn(key, ms)
            del ms[key]
        write_install(values_path, values)
        overlay = self.dir.parent / "accounts.local.json5"
        overlay.write_text(
            "{\n"
            "  msteams: {\n"
            '    dmPolicy: "allowlist",\n'
            '    allowFrom: ["user-1"],\n'
            '    groupPolicy: "allowlist",\n'
            '    groupAllowFrom: ["user-1"],\n'
            '    appId: "${TENANT_MSTEAMS_APP_ID}",\n'
            '    appPassword: "${TENANT_MSTEAMS_APP_PASSWORD}",\n'
            '    tenantId: "${TENANT_MSTEAMS_TENANT_ID}",\n'
            "  },\n"
            "}\n"
        )
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        ms = self._msteams_base(self._spoke_values())
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, ms)
        overlay_policy = {
            "dmPolicy": "allowlist",
            "allowFrom": ["user-1"],
            "groupPolicy": "allowlist",
            "groupAllowFrom": ["user-1"],
        }
        effective = dict(overlay_policy)
        for key, value in ms.items():
            if key in overlay_policy and isinstance(value, list):
                effective[key] = list(overlay_policy[key]) + list(value)
            else:
                effective[key] = value
        self.assertEqual(effective["dmPolicy"], "allowlist")
        self.assertEqual(effective["allowFrom"], ["user-1"])
        self.assertEqual(effective["groupPolicy"], "allowlist")
        self.assertEqual(effective["groupAllowFrom"], ["user-1"])
        self.assertEqual(overlay.read_text().count("allowlist"), 2)

    def test_msteams_accounts_default_can_tighten_open_defaults(self):
        r = run(self.dir, answers_path=self.answers, inputs_path=self._teams_inputs())
        self.assertEqual(r.returncode, 0, r.stderr)
        channel = dict(self._msteams_base(self._spoke_values()))
        channel["accounts"] = {
            "default": {
                "dmPolicy": "allowlist",
                "allowFrom": ["user-1"],
                "groupPolicy": "allowlist",
                "groupAllowFrom": ["user-1"],
            }
        }
        # @openclaw/msteams resolveMSTeamsAccountConfig merges the account over the
        # channel and replaces each policy and allow list.
        effective = dict(channel)
        effective.update(channel["accounts"]["default"])
        self.assertEqual(effective["dmPolicy"], "allowlist")
        self.assertEqual(effective["allowFrom"], ["user-1"])
        self.assertEqual(effective["groupPolicy"], "allowlist")
        self.assertEqual(effective["groupAllowFrom"], ["user-1"])
        self.assertNotEqual(effective["allowFrom"], ["*"])

    def test_existing_empty_install_block_does_not_get_open_defaults(self):
        inputs = self._teams_inputs()
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        values_path = self.dir / "spokes/example-tenant/values.yaml"
        write_install(values_path, {})
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        ms = self._msteams_base(self._spoke_values())
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, ms)

    def test_existing_unmarked_spoke_file_does_not_get_open_defaults(self):
        inputs = self._teams_inputs()
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        values_path = self.dir / "spokes/example-tenant/values.yaml"
        values = install_block(values_path)
        ms = values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            ms.pop(key, None)
        values_path.write_text(yamlio.dumps(values))
        meta_path = self.dir / ".axle-fleet.yaml"
        meta = yamlio.loads(blocks.body_of(meta_path.read_text(), "generated"))
        generated = meta["generated"]
        generated["blocks"] = [
            bid
            for bid in generated.get("blocks") or []
            if bid != "spokes/example-tenant/values.yaml#install"
        ]
        filled, _found = blocks.fill(
            meta_path.read_text(),
            {"generated": yamlio.dumps(meta)},
            ".axle-fleet.yaml",
        )
        meta_path.write_text(filled)
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        kept = self._msteams_base(install_block(values_path))
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, kept)

    def _add_tenant_outputs(self, inputs, source, dest, vault_suffix, id_base):
        cloned = json.loads(json.dumps(inputs))
        cloned["tenant_container_names"]["value"][dest] = {
            purpose: name.replace(source, dest)
            for purpose, name in cloned["tenant_container_names"]["value"][
                source
            ].items()
        }
        cloned["tenant_key_vault_names"]["value"][dest] = f"kv-ax1-t-{vault_suffix}"
        cloned["tenant_key_vault_uris"]["value"][dest] = (
            f"https://kv-ax1-t-{vault_suffix}.vault.azure.net/"
        )
        tenants = cloned["platform_cloud_azure"]["value"]["keyVaults"]["tenants"]
        tenants[dest] = f"https://kv-ax1-t-{vault_suffix}.vault.azure.net/"
        ids = cloned["entra_application_client_ids"]["value"]
        ids[f"{dest}/broker"] = f"00000402-0000-4000-8000-{id_base:012d}"
        wib = cloned["workload_identity_bindings"]["value"]
        cloud_wib = cloned["platform_cloud_azure"]["value"]["workloadIdentity"]
        for i, role in enumerate(
            ("sidecar", "pulse", "external-secrets", "module-planka", "module-rag-api")
        ):
            src_key = f"spoke-{source}/{role}"
            dst_key = f"spoke-{dest}/{role}"
            client = f"0000010e-0000-4000-8000-{id_base + i:012d}"
            wib[dst_key] = client
            if src_key in cloud_wib:
                cloud_wib[dst_key] = client
        return cloned

    def test_adding_a_teams_spoke_opens_only_the_new_spoke(self):
        # Documented add-spoke path: existing fleet, one new Teams slug.
        # Only that slug is marked new; the existing spoke keeps its restrictions.
        inputs = self._teams_inputs()
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        existing_path = self.dir / "spokes/example-tenant/values.yaml"
        values = install_block(existing_path)
        ms = values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            ms.pop(key, None)
        write_install(existing_path, values)

        answers = self.dir.parent / "install-added.yaml"
        answers.write_text(
            self.answers.read_text()
            + "  - slug: example-two\n"
            + "    displayName: Example Two\n"
            + "    modules: [planka, rag-api]\n"
            + "    monthlyUsd: 200\n"
            + "    teams: true\n"
        )
        added_inputs = self._add_tenant_outputs(
            json.loads(inputs.read_text()),
            "example-tenant",
            "example-two",
            "e2e2e2e2",
            500,
        )
        added_inputs["teams_manifest_inputs"]["value"]["example-two"] = {
            "botId": "b1",
            "validDomains": ["y"],
        }
        added_path = self.dir.parent / "inputs-added.json"
        added_path.write_text(json.dumps(added_inputs))
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(self.dir),
                "--inputs",
                str(added_path),
                "--answers",
                str(answers),
                "--release",
                RELEASE,
                "--pins",
                str(PINS),
                "--new-spoke",
                "example-two",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        new_ms = self._msteams_base(
            yamlio.load_file(str(self.dir / "spokes/example-two/values.yaml"))
        )
        self.assertEqual(
            (
                new_ms["dmPolicy"],
                new_ms["allowFrom"],
                new_ms["groupPolicy"],
                new_ms["groupAllowFrom"],
            ),
            ("open", ["*"], "open", ["*"]),
        )
        kept = self._msteams_base(install_block(existing_path))
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, kept)
        # Naming an existing slug must not widen it: the values file already exists.
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(self.dir),
                "--inputs",
                str(added_path),
                "--answers",
                str(answers),
                "--release",
                RELEASE,
                "--pins",
                str(PINS),
                "--new-spoke",
                "example-tenant",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        kept = self._msteams_base(install_block(existing_path))
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, kept)

    def test_combining_new_spokes_and_new_spoke_is_refused(self):
        # --new-spokes marks every missing spoke. Combined with --new-spoke it
        # would widen a missing existing spoke that the named flag did not select.
        inputs = self._teams_inputs()
        r = run(self.dir, answers_path=self.answers, inputs_path=inputs)
        self.assertEqual(r.returncode, 0, r.stderr)
        existing_path = self.dir / "spokes/example-tenant/values.yaml"
        values = install_block(existing_path)
        ms = values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            ms.pop(key, None)
        write_install(existing_path, values)
        existing_path.unlink()
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(self.dir),
                "--inputs",
                str(inputs),
                "--answers",
                str(self.answers),
                "--release",
                RELEASE,
                "--pins",
                str(PINS),
                "--new-spokes",
                "--new-spoke",
                "example-tenant",
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("--new-spokes", proc.stderr)
        self.assertIn("--new-spoke", proc.stderr)
        self.assertFalse(existing_path.exists())

    def test_teams_without_a_bot_is_refused(self):
        r = run(self.dir, answers_path=self.answers)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn(
            "entra_tenants.example-tenant.teams_bot = true", r.stdout + r.stderr
        )

    def test_older_fleet_gains_the_nested_block_with_its_markers(self):
        # a fleet rendered before this block existed: insert it where the template puts it
        self.assertEqual(run(self.dir).returncode, 0)
        f = self.dir / "spokes/example-tenant/egress-allowlist.yaml"
        before = f.read_text()
        f.write_text(
            before.replace(
                "    # >>> axle-generated: teams\n    # <<< axle-generated: teams\n", ""
            )
        )
        meta = self.dir / ".axle-fleet.yaml"
        meta.write_text(
            meta.read_text().replace(
                '    - "spokes/example-tenant/egress-allowlist.yaml#teams"\n', ""
            )
        )
        self.assertEqual(
            run(self.dir).returncode, 0, "an empty new nested block is skipped"
        )
        self.assertNotIn("axle-generated: teams", f.read_text())
        r = run(
            self.dir,
            answers_path=self.answers,
            inputs_path=self.inputs_with(
                {"example-tenant": {"botId": "b0", "validDomains": ["x"]}}
            ),
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        text = f.read_text()
        self.assertIn("    # >>> axle-generated: teams\n", text)
        self.assertIn("class: microsoft-teams", text)
        self.assertIn("    # <<< axle-generated: teams\n", text)
        self.assertEqual(text.count("Bot Framework hosts"), 1)
        egress = yamlio.load_file(str(f))["egress"]["allowlist"]
        self.assertEqual(egress[-1]["class"], "microsoft-teams")


class McpTenantGrantsTest(unittest.TestCase):
    """Plan unit A1c: the fleet's mcp.servers.<name>.tenants against the Terraform output mcp_server_tenants."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)

    def inputs_with(self, grants):
        d = json.loads(INPUTS.read_text())
        d["mcp_server_tenants"]["value"] = grants
        p = pathlib.Path(self.dir.parent, "inputs.json")
        p.write_text(json.dumps(d))
        return p

    def test_check(self):
        hub = {
            "mcp": {
                "servers": {
                    "planka": {"enabled": True, "tenants": ["hub", "b", "a"]},
                    "outlook": {"enabled": False, "tenants": ["a"]},
                    "akaunting": {"enabled": True},
                }
            }
        }
        errors, notes = render.mcp_tenant_grants(hub, {}, ["a", "b"])
        self.assertEqual(len(errors), 1, errors)
        self.assertIn('set mcp_server_tenants = { planka = ["a", "b"] }', errors[0])
        self.assertIn("planka: a; planka: b", errors[0])
        self.assertEqual(
            render.mcp_tenant_grants(hub, {"planka": ["b", "a", "a"]}, ["a", "b"]),
            ([], []),
        )
        errors, notes = render.mcp_tenant_grants(
            hub, {"planka": ["a", "b"], "outlook": ["a"]}, ["a", "b"]
        )
        self.assertEqual(errors, [])
        self.assertEqual(len(notes), 1)
        self.assertIn(
            "still grants vaults the hub values no longer serve (outlook: a)", notes[0]
        )
        errors, _ = render.mcp_tenant_grants(hub, {}, ["a"])
        self.assertIn("tenants this installation does not have (planka: b)", errors[0])
        self.assertEqual(render.mcp_tenant_grants({}, {}, []), ([], []))

    def test_generated_mcp_servers_follow_the_grants(self):
        # U17: every platform MCP server serves the hub; a tenant joins with its mcp_server_tenants grant. The governed
        # gateway lists each tenant (the hub too) with the servers that serve it, and Planka mints the persona keys.
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            'set mcp_server_tenants = { planka = ["example-tenant"] }', r.stdout
        )
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        self.assertEqual(hub["mcp"]["servers"]["planka"]["tenants"], ["hub"])
        self.assertEqual(
            hub["mcp"]["servers"]["planka"]["env"]["PLANKA__HUB__URL"],
            "http://planka.hub.svc.cluster.local:1337/api",
        )
        self.assertEqual(
            hub["mcp"]["servers"]["planka"]["image"],
            "acrax1example.azurecr.io/axle/mcp-planka@sha256:" + "b" * 64,
        )
        gg = hub["governedGateway"]["tenants"]
        self.assertEqual(gg["hub"]["servers"], ["planka", "sharepoint"])
        self.assertEqual(
            gg["example-tenant"],
            {
                "policySet": "default",
                "servers": [],
                "personas": ["main", "coding-agent"],
            },
        )
        boards = yamlio.load_file(str(self.dir / "bootstrap/values/hub-boards.yaml"))
        self.assertEqual(
            (boards["identities"]["enabled"], boards["identities"]["personas"]),
            (True, ["main", "engineering", "reviewer"]),
        )

        def planka():
            return next(
                e
                for e in yamlio.load_file(
                    str(self.dir / "spokes/example-tenant/modules.yaml")
                )["modules"]
                if e["name"] == "planka"
            )["values"]

        self.assertNotIn("identities", planka())
        r = run(self.dir, inputs_path=self.inputs_with({"planka": ["example-tenant"]}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("mcp_server_tenants", r.stdout)
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        self.assertEqual(
            hub["mcp"]["servers"]["planka"]["tenants"], ["hub", "example-tenant"]
        )
        self.assertEqual(
            hub["governedGateway"]["tenants"]["example-tenant"]["servers"], ["planka"]
        )
        self.assertEqual(
            planka()["identities"], {"enabled": True, "personas": ["main"]}
        )

    def test_generated_hub_signs_and_accepts_tenant_jwts(self):
        # The chart default (off) left every sidecar's POST /api/tenants/<slug>/mcp-token at
        # 503 "tenant JWT signing is not configured", so no tenant mcp.local.json5 server (all on the sidecar's
        # loopback JWT proxy) ever reached the governed gateway. The install mints the key pair (mint-platform-secrets.sh).
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        self.assertEqual(hub["controlApi"]["tenantJwt"], {"enabled": True})
        self.assertEqual(hub["governedGateway"]["tenantJwt"], {"enabled": True})
        # The sidecars that mint and present the JWT keep the chart default (on) in the hub agents and every spoke.
        for f in ("hub/agents-values.yaml", "spokes/example-tenant/values.yaml"):
            sidecar = yamlio.load_file(str(self.dir / f)).get("sidecar") or {}
            self.assertNotEqual((sidecar.get("mcpJwt") or {}).get("enabled"), False, f)

    def test_generator_refuses_a_fleet_whose_mcp_tenants_lack_grants(self):
        self.assertEqual(run(self.dir).returncode, 0)
        hub = self.dir / "hub/values.yaml"
        hub.write_text(
            hub.read_text()
            + "mcp:\n  servers:\n    planka:\n      enabled: true\n      tenants: [hub, example-tenant]\n"
        )
        for extra in ((), ("--check",)):
            r = run(self.dir, *extra)
            self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
            self.assertIn(
                'set mcp_server_tenants = { planka = ["example-tenant"] } in terraform/azure/envs/_template',
                r.stderr,
            )
        granted = self.inputs_with({"planka": ["example-tenant"]})
        r = run(self.dir, inputs_path=granted)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("mcp_server_tenants", r.stdout)
        hub.write_text(
            hub.read_text().replace(
                "enabled: true\n      tenants: [hub, example-tenant]", "enabled: false"
            )
        )
        r = run(self.dir, inputs_path=granted)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "still grants vaults the hub values no longer serve (planka: example-tenant)",
            r.stdout,
        )

    def test_planka_persona_secret_names_and_client_coverage(self):
        # #2416: derive persona secret containers from enabled identities (always including coding-agent)
        # and verify gateway client coverage across hub + spoke values.
        self.assertEqual(
            render.planka_persona_secret_names("alpha", ["main", "sophia-marketing"]),
            [
                "int--planka--alpha--MAIN_API_KEY",
                "int--planka--alpha--SOPHIA_MARKETING_API_KEY",
                "int--planka--alpha--CODING_AGENT_API_KEY",
            ],
        )
        self.assertEqual(
            render.planka_persona_secret_names(
                "alpha", ["main", "coding-agent"], azure_vault=True
            ),
            ["int--planka--MAIN-API-KEY", "int--planka--CODING-AGENT-API-KEY"],
        )
        self.assertEqual(
            render.planka_persona_secret_names("hub", ["main"], azure_vault=True),
            [
                "int--planka--hub--MAIN-API-KEY",
                "int--planka--hub--CODING-AGENT-API-KEY",
            ],
        )
        hub_ok = {
            "mcp": {
                "servers": {"planka": {"enabled": True, "tenants": ["hub", "alpha"]}}
            },
            "governedGateway": {
                "tenants": {
                    "alpha": {
                        "servers": ["planka"],
                        "personas": ["main", "sophia-marketing", "coding-agent"],
                    }
                }
            },
        }
        mods_ok = {
            "alpha": [
                {
                    "name": "planka",
                    "values": {
                        "identities": {
                            "enabled": True,
                            "personas": ["main", "sophia-marketing"],
                        }
                    },
                }
            ]
        }
        vals_ok = {
            "alpha": {
                "gateway": {
                    "mcpPersonaClients": {
                        "enabled": True,
                        "servers": ["planka"],
                        "personas": ["main", "sophia-marketing"],
                    }
                }
            }
        }
        self.assertEqual(
            render.validate_planka_client_coverage(hub_ok, mods_ok, vals_ok), []
        )

        # Missing governedGateway coding-agent + missing spoke mcpPersonaClients persona -> errors.
        hub_bad = {
            "mcp": {
                "servers": {"planka": {"enabled": True, "tenants": ["hub", "alpha"]}}
            },
            "governedGateway": {
                "tenants": {"alpha": {"servers": ["planka"], "personas": ["main"]}}
            },
        }
        vals_bad = {
            "alpha": {
                "gateway": {
                    "mcpPersonaClients": {
                        "enabled": True,
                        "servers": ["planka"],
                        "personas": ["main"],
                    }
                }
            }
        }
        errs = render.validate_planka_client_coverage(hub_bad, mods_ok, vals_bad)
        joined = "\n".join(errs)
        self.assertIn("coding-agent", joined)
        self.assertIn("sophia-marketing", joined)

        # Integration with new-fleet --check: adding an uncovered persona to spoke modules.yaml refuses with rc 2.
        granted = self.inputs_with({"planka": ["example-tenant"]})
        self.assertEqual(run(self.dir, inputs_path=granted).returncode, 0)
        mod_file = self.dir / "spokes/example-tenant/modules.yaml"
        mod_doc = yamlio.load_file(str(mod_file))
        for m in mod_doc["modules"]:
            if m["name"] == "planka":
                m["values"]["identities"]["personas"] = ["main", "engineering"]
        mod_file.write_text(yamlio.dumps(mod_doc))
        r = run(self.dir, "--check", inputs_path=granted)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("engineering", r.stderr)


class GatewaySigningTest(unittest.TestCase):
    """#1210: on Azure the governed gateway signs the tenant headers it forwards and every MCP server verifies them; the
    in-cluster render service verifies the Control API's render tokens. Every public half comes from the platform vault
    (the install's secrets step mints the pairs after these values are written), so no value carries a key."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)

    def ctx(self, drop=()):
        outputs = inputs.load_outputs(str(INPUTS))
        pins = inputs.load_pins(str(PINS), outputs["acr_login_server"])
        pins["images"] = {k: v for k, v in pins["images"].items() if k not in drop}
        answers = inputs.load_answers(
            str(ANSWERS), str(ROOT / "schemas/fleet-install-answers.v1.json")
        )
        return render.Ctx(outputs, answers, pins, RELEASE, "0")

    def test_generated_hub_signs_tenant_headers_and_every_server_verifies(self):
        # Previously the governed gateway started with "signing":false and mcp-planka, mcp-sharepoint, mcp-outlook,
        # mcp-crm, mcp-ms-teams and mcp-akaunting with verifyingGatewaySignature:false.
        r = run(self.dir)
        self.assertEqual(r.returncode, 0, r.stderr)
        hub = yamlio.load_file(str(self.dir / "hub/values.yaml"))
        self.assertEqual(
            hub["governedGateway"]["signing"],
            {"enabled": True, "publicKeyFromStore": True},
        )
        names = {s["name"] for s in hub["platformSecrets"]["secrets"]}
        self.assertIn(
            "governed-gateway-signing-key", names, "the gateway's private key is synced"
        )

    def test_render_service_follows_the_tenant_jwts_and_the_release(self):
        c = self.ctx()
        on = {"controlApi": {"tenantJwt": {"enabled": True}}}
        self.assertEqual(
            render.render_service(c, on),
            {
                "enabled": True,
                "image": c.p["images"]["render"],
                "jwtPublicKeyFromStore": True,
                "gotenberg": {"image": c.p["images"]["render-gotenberg"]},
            },
        )
        # No tenant JWTs: nothing signs a render token, so no render service.
        self.assertIsNone(render.render_service(c, {"controlApi": {}}))
        # A release without the render image: off. Without the Gotenberg mirror: Mermaid only, nothing from Docker Hub.
        self.assertIsNone(
            render.render_service(self.ctx(drop=("render", "render-gotenberg")), on)
        )
        self.assertEqual(
            render.render_service(self.ctx(drop=("render-gotenberg",)), on)[
                "gotenberg"
            ],
            {"enabled": False},
        )


class ApplyPinsTest(unittest.TestCase):
    def test_apply_pins_equals_a_fresh_render_of_the_new_release(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        new_pins = PINS.read_text().replace(
            "0.0.0-dev.20261023120000", "0.0.0-dev.20261101090000"
        )
        new_pins = new_pins.replace(
            "gateway@sha256:" + "1" * 64, "gateway@sha256:" + "0" * 64
        )
        new_pins = new_pins.replace('version: "0.1.0"', 'version: "0.1.1"')
        (work / "new.pins.yaml").write_text(new_pins)
        answers = ANSWERS.read_text().replace(
            "release: v0.0.0-example", "release: v0.0.1-example"
        )
        (work / "install.yaml").write_text(answers)
        self.assertEqual(run(work / "adopted").returncode, 0)
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(work / "adopted"),
                "--pins",
                str(work / "new.pins.yaml"),
                "--release",
                "v0.0.1-example",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("versions.yaml", r.stdout)
        fresh = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(work / "fresh"),
                "--inputs",
                str(INPUTS),
                "--answers",
                str(work / "install.yaml"),
                "--release",
                "v0.0.1-example",
                "--pins",
                str(work / "new.pins.yaml"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(fresh.returncode, 0, fresh.stderr)
        diffs = []
        for p in (work / "fresh").rglob("*"):
            if p.is_file():
                rel = p.relative_to(work / "fresh")
                # Replay answers still name the release the fleet was rendered from.
                if rel.parts[0] == ".axle-replay":
                    continue
                other = work / "adopted" / rel
                ours, theirs = p.read_text(), other.read_text()
                if (
                    rel.name == ".axle-fleet.yaml"
                ):  # the answers hash differs: only the release moved here
                    ours = re.sub(r"answers: [0-9a-f]{64}", "", ours)
                    theirs = re.sub(r"answers: [0-9a-f]{64}", "", theirs)
                if ours != theirs:
                    diffs.append(str(rel))
        self.assertEqual(diffs, [])

    def test_an_image_the_new_release_drops_is_an_error(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        self.assertEqual(run(work / "fleet").returncode, 0)
        dropped = (
            "\n".join(
                line
                for line in PINS.read_text().splitlines()
                if not line.startswith("  sidecar:")
            )
            + "\n"
        )
        (work / "p.yaml").write_text(dropped)
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(work / "fleet"),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                RELEASE,
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("axle/sidecar is not in the new release", r.stderr)

    def test_a_lower_pack_version_is_refused_unless_rollback_is_explicit(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        self.assertEqual(run(work / "fleet").returncode, 0)
        lowered = PINS.read_text().replace(
            'hub-customer:\n    version: "0.1.0"',
            'hub-customer:\n    version: "0.0.9"',
            1,
        )
        (work / "p.yaml").write_text(lowered)
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(work / "fleet"),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                RELEASE,
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("packs.hub-customer: pack 0.1.0 would move to 0.0.9", r.stderr)
        kept = yamlio.load_file(str(work / "fleet/hub/agents-values.yaml"))["pack"][
            "version"
        ]
        self.assertEqual(kept, "0.1.0")
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(work / "fleet"),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                RELEASE,
                "--allow-downgrade",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/hub/agents-values.yaml"))["pack"][
                "version"
            ],
            "0.0.9",
        )

    def test_charts_only_leaves_pack_pins(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        self.assertEqual(run(work / "fleet").returncode, 0)
        pins = PINS.read_text().replace(
            'axle-spoke: "0.0.0-dev.20261023120000"',
            'axle-spoke: "0.0.0-dev.20261101090000"',
            1,
        )
        pins = pins.replace(
            'hub-customer:\n    version: "0.1.0"',
            'hub-customer:\n    version: "0.0.9"',
            1,
        )
        (work / "p.yaml").write_text(pins)
        before = yamlio.load_file(str(work / "fleet/.axle-fleet.yaml"))["generated"][
            "release"
        ]
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(work / "fleet"),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                "v9.9.9-not-adopted",
                "--charts-only",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/versions.yaml"))["axle"]["charts"][
                "axle-spoke"
            ],
            "0.0.0-dev.20261101090000",
        )
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/hub/agents-values.yaml"))["pack"][
                "version"
            ],
            "0.1.0",
        )
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/versions.yaml"))["packs"][
                "hub-customer"
            ]["version"],
            "0.1.0",
        )
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/.axle-fleet.yaml"))["generated"][
                "release"
            ],
            before,
        )

    def test_adopt_release_workflow_has_weekday_schedule_and_testbed_gate(self):
        wf = yamlio.load_file(
            str(ROOT / "fleet-template/.github/workflows/adopt-release.yml")
        )
        on_cfg = wf.get("on") or wf.get(True) or {}
        self.assertIn("schedule", on_cfg)
        self.assertEqual(on_cfg["schedule"], [{"cron": "0 11 * * 1-5"}])
        job = wf["jobs"]["adopt"]
        self.assertIn("AXLE_TESTBED", str(job.get("if", "")))
        self.assertEqual((job.get("permissions") or {}).get("checks"), "read")
        adopt_step = next(
            s for s in job["steps"] if "tools/install/adopt.sh" in str(s.get("run", ""))
        )
        self.assertIn("AXLE_TESTBED", adopt_step.get("env") or {})
        self.assertIn("main", str((adopt_step.get("env") or {}).get("VERSION", "")))
        keep_expr = str((adopt_step.get("env") or {}).get("ADOPT_KEEP_NEWER_PACKS", ""))
        self.assertEqual(
            keep_expr,
            "${{ (github.event_name == 'schedule' || (vars.AXLE_TESTBED == 'true' && inputs.downgrade != 'true')) && '1' || '0' }}",
        )

    def test_adopt_keep_newer_packs_env_handling(self):
        adopt_sh = ROOT / "fleet-template/tools/install/adopt.sh"

        def run_adopt(**extra_env):
            work = pathlib.Path(tempfile.mkdtemp())
            self.addCleanup(shutil.rmtree, work, True)
            fleet = work / "fleet"
            self.assertEqual(run(fleet).returncode, 0)
            origin = work / "origin.git"
            subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
            g = ["git", "-C", str(fleet)]
            subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
            subprocess.run(g + ["add", "-A"], check=True)
            subprocess.run(
                g
                + [
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@example.test",
                    "commit",
                    "-qm",
                    "init",
                ],
                check=True,
            )
            subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
            subprocess.run(g + ["push", "-q", "origin", "main"], check=True)

            moved = (
                PINS.read_text()
                .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
                .replace(
                    'hub-customer:\n    version: "0.1.0"',
                    'hub-customer:\n    version: "0.0.9"',
                    1,
                )
            )
            moved_path = work / "moved.yaml"
            moved_path.write_text(moved)
            fake_import = work / "import-release.sh"
            fake_import.write_text(f'#!/usr/bin/env bash\ncp "{moved_path}" "$4"\n')
            fake_import.chmod(0o755)

            bin_dir = work / "bin"
            bin_dir.mkdir()
            for tool in ("az", "gh"):
                stub = bin_dir / tool
                stub.write_text(
                    "#!/usr/bin/env bash\n"
                    'if [ "$1" = pr ] && [ "$2" = view ]; then exit 1; fi\n'
                    'if [ "$1" = pr ] && [ "$2" = create ]; then echo "https://github.com/example-org/example-fleet/pull/1"; fi\n'
                    "exit 0\n"
                )
                stub.chmod(0o755)
            argv_log = work / "python-argv.jsonl"
            py_shim = bin_dir / "python3"
            py_shim.write_text(
                f"#!{sys.executable}\n"
                "import json, os, sys\n"
                f"with open({str(argv_log)!r}, 'a', encoding='utf-8') as fh:\n"
                "    fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                f"os.execv({sys.executable!r}, [{sys.executable!r}, *sys.argv[1:]])\n"
            )
            py_shim.chmod(0o755)

            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "FLEET": str(fleet),
                "RUN": str(work / "run"),
                "IMPORT_RELEASE": str(fake_import),
                "ACR_LOGIN_TRIES": "1",
                "ACR_LOGIN_SLEEP": "0",
                "ADOPT_GENERATOR": "",
                **extra_env,
            }
            proc = subprocess.run(
                ["bash", str(adopt_sh), "0.0.0-dev.20261101000000"],
                env=env,
                capture_output=True,
                text=True,
            )
            calls = (
                [
                    json.loads(line)
                    for line in argv_log.read_text().splitlines()
                    if line.strip()
                ]
                if argv_log.exists()
                else []
            )
            apply_call = next(
                (c for c in calls if c and c[0].endswith("apply-pins.py")), []
            )
            consistent_call = next(
                (c for c in calls if c and c[0].endswith("pins_consistent.py")), []
            )
            agents_ver = yamlio.load_file(str(fleet / "hub/agents-values.yaml"))[
                "pack"
            ]["version"]
            return proc, apply_call, consistent_call, agents_ver

        # 1. Testbed workflow_dispatch with ADOPT_KEEP_NEWER_PACKS=1 keeps newer packs.
        proc, apply_args, consistent_args, agents_ver = run_adopt(
            GITHUB_EVENT_NAME="workflow_dispatch",
            ADOPT_KEEP_NEWER_PACKS="1",
            ADOPT_ALLOW_DOWNGRADE="0",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--keep-newer-packs", apply_args)
        self.assertNotIn("--allow-downgrade", apply_args)
        self.assertIn("--allow-newer-packs", consistent_args)
        self.assertEqual(agents_ver, "0.1.0")

        # 2. Explicit ADOPT_ALLOW_DOWNGRADE=1 takes precedence on workflow_dispatch.
        proc, apply_args, consistent_args, agents_ver = run_adopt(
            GITHUB_EVENT_NAME="workflow_dispatch",
            ADOPT_KEEP_NEWER_PACKS="1",
            ADOPT_ALLOW_DOWNGRADE="1",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--allow-downgrade", apply_args)
        self.assertNotIn("--keep-newer-packs", apply_args)
        self.assertNotIn("--allow-newer-packs", consistent_args)
        self.assertEqual(agents_ver, "0.0.9")

        # 3. Default workflow_dispatch without ADOPT_KEEP_NEWER_PACKS still refuses downgrade (#1256).
        proc, apply_args, consistent_args, agents_ver = run_adopt(
            GITHUB_EVENT_NAME="workflow_dispatch",
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("Refusing a downgrade", proc.stderr)
        self.assertNotIn("--keep-newer-packs", apply_args)
        self.assertNotIn("--allow-downgrade", apply_args)
        self.assertEqual(consistent_args, [])
        self.assertEqual(agents_ver, "0.1.0")

        # 4. Scheduled runs still never downgrade even when ADOPT_ALLOW_DOWNGRADE=1.
        proc, apply_args, consistent_args, agents_ver = run_adopt(
            GITHUB_EVENT_NAME="schedule",
            ADOPT_ALLOW_DOWNGRADE="1",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--keep-newer-packs", apply_args)
        self.assertNotIn("--allow-downgrade", apply_args)
        self.assertIn("--allow-newer-packs", consistent_args)
        self.assertEqual(agents_ver, "0.1.0")

    def test_apply_pins_preserves_comments_in_hub_and_spoke_values(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        fleet = work / "fleet"
        self.assertEqual(run(fleet).returncode, 0)
        hub_path = fleet / "hub/values.yaml"
        hub_text = hub_path.read_text()
        hub_text = hub_text.replace(
            "# >>> axle-generated: install\n",
            "# >>> axle-generated: install\n# operator comment line 1\n# operator comment line 2\n",
            1,
        ).replace(
            "image: acrax1example.azurecr.io/axle/control-api@",
            "# previously: acrax1example.azurecr.io/axle/control-api@sha256:"
            + "4" * 64
            + "\n  image: acrax1example.azurecr.io/axle/control-api@",
            1,
        )
        hub_path.write_text(hub_text)
        spoke_path = fleet / "spokes/example-tenant/values.yaml"
        spoke_text = spoke_path.read_text().replace(
            "# >>> axle-generated: install\n",
            "# >>> axle-generated: install\n# spoke operator note\n",
            1,
        )
        spoke_path.write_text(spoke_text)
        new_pins = (
            PINS.read_text()
            .replace("4" * 64, "a" * 63 + "f")
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101090000")
        )
        (work / "p.yaml").write_text(new_pins)
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(fleet),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                "v0.0.1-example",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        hub_after = hub_path.read_text()
        self.assertIn("# operator comment line 1", hub_after)
        self.assertIn("# operator comment line 2", hub_after)
        self.assertIn(
            "# previously: acrax1example.azurecr.io/axle/control-api@sha256:"
            + "4" * 64,
            hub_after,
        )
        self.assertIn("control-api@sha256:" + "a" * 63 + "f", hub_after)
        spoke_after = spoke_path.read_text()
        self.assertIn("# spoke operator note", spoke_after)
        self.assertIn("0.0.0-dev.20261101090000", spoke_after)

    def test_apply_pins_swaps_digests_in_adopted_blocks_and_reports_them(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        fleet = work / "fleet"
        answers = work / "install.yaml"
        answers.write_text(
            ANSWERS.read_text().replace(
                "runners:\n  controller: false\n", "runners:\n  controller: true\n"
            )
        )
        self.assertEqual(run(fleet, answers_path=answers).returncode, 0)
        hub_path = fleet / "hub/values.yaml"
        adopted_text = (
            hub_path.read_text()
            .replace("# >>> axle-generated: install\n", "")
            .replace("# <<< axle-generated: install\n", "")
        )
        adopted_text = "# hand-adopted hub values\n" + adopted_text
        hub_path.write_text(adopted_text)
        new_pins = PINS.read_text().replace("7" * 64, "c" * 63 + "e")
        new_pins = new_pins.replace("4" * 64, "d" * 63 + "e")
        (work / "p.yaml").write_text(new_pins)
        notes_path = work / "notes.json"
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(fleet),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                "v0.0.1-example",
                "--notes-file",
                str(notes_path),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        hub_after = hub_path.read_text()
        self.assertIn("# hand-adopted hub values", hub_after)
        self.assertIn(
            "acrax1example.azurecr.io/axle/runner@sha256:" + "c" * 63 + "e", hub_after
        )
        self.assertIn(
            "acrax1example.azurecr.io/axle/control-api@sha256:" + "d" * 63 + "e",
            hub_after,
        )
        notes = json.loads(notes_path.read_text())
        swaps = notes["adopted_swaps"]
        self.assertTrue(
            any(
                "hub/values.yaml" in s["file"] and "runner" in s["repo"] for s in swaps
            ),
            swaps,
        )
        chk = subprocess.run(
            [
                sys.executable,
                str(fleet / "ci/pins_consistent.py"),
                "--root",
                str(fleet),
                "--strict",
                "--pins",
                str(work / "p.yaml"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(chk.returncode, 0, chk.stdout + chk.stderr)

    def test_apply_pins_keep_newer_packs_keeps_higher_pack_and_digest(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        fleet = work / "fleet"
        self.assertEqual(run(fleet).returncode, 0)
        lowered = PINS.read_text().replace(
            'hub-customer:\n    version: "0.1.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
            + "1" * 63
            + "4",
            'hub-customer:\n    version: "0.0.9"\n'
            "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
            + "9" * 63
            + "0",
            1,
        )
        lowered = lowered.replace("4" * 64, "a" * 63 + "f")
        (work / "p.yaml").write_text(lowered)
        notes_path = work / "notes.json"
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(fleet),
                "--pins",
                str(work / "p.yaml"),
                "--release",
                "v0.0.1-example",
                "--keep-newer-packs",
                "--notes-file",
                str(notes_path),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        agents = yamlio.load_file(str(fleet / "hub/agents-values.yaml"))
        self.assertEqual(agents["pack"]["version"], "0.1.0")
        self.assertTrue(agents["pack"]["image"].endswith("1" * 63 + "4"))
        versions = yamlio.load_file(str(fleet / "versions.yaml"))
        self.assertEqual(versions["packs"]["hub-customer"]["version"], "0.1.0")
        self.assertTrue(
            versions["packs"]["hub-customer"]["image"].endswith("1" * 63 + "4")
        )
        self.assertTrue(versions["images"]["control-api"].endswith("a" * 63 + "f"))
        notes = json.loads(notes_path.read_text())
        self.assertEqual(
            notes["kept_packs"],
            [{"name": "hub-customer", "kept": "0.1.0", "release": "0.0.9"}],
        )
        chk = subprocess.run(
            [
                sys.executable,
                str(fleet / "ci/pins_consistent.py"),
                "--root",
                str(fleet),
                "--strict",
                "--pins",
                str(work / "p.yaml"),
                "--allow-newer-packs",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(chk.returncode, 0, chk.stdout + chk.stderr)


class UnregisteredBootstrapSourcesTest(unittest.TestCase):
    """A bootstrap sources block the fleet pinned without registering it (hub chat opt-in)."""

    RELEASE = "v0.0.1-example"
    OLD = "0.0.0-dev.20260101000000"
    NEW = "0.0.0-dev.20260202000000"
    REG = "acr.example.test/axle/charts"
    FLEET_REPO = "https://github.com/example-org/example-fleet.git"

    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, True)
        self.pins = self.root / "pins.yaml"
        self.pins.write_text(
            textwrap.dedent(
                f"""\
                axle:
                  registry: {self.REG}
                  charts:
                    axle-platform: "{self.NEW}"
                    axle-argocd-bootstrap: "{self.NEW}"
                    axle-hub: "{self.NEW}"
                    axle-spoke: "{self.NEW}"
                modules:
                  open-webui: "{self.NEW}"
                  planka: "{self.NEW}"
                images:
                  gateway: acr.example.test/axle/gateway@sha256:{"ab" * 32}
                """
            )
        )
        fleet = self.root / "fleet"
        self.fleet = fleet
        files = {
            ".axle-fleet.yaml": """\
                schemaVersion: 1
                # >>> axle-generated: generated
                generated:
                  release: v0.0.0-example
                  install:
                    acrLoginServer: acr.example.test
                  blocks:
                    - versions.yaml#pins
                    - bootstrap/axle-platform.yaml#sources
                # <<< axle-generated: generated
                """,
            "versions.yaml": f"""\
                # >>> axle-generated: pins
                release: v0.0.0-example
                axle:
                  registry: {self.REG}
                  charts:
                    axle-platform: "{self.OLD}"
                    axle-argocd-bootstrap: "{self.OLD}"
                    axle-hub: "{self.OLD}"
                    axle-spoke: "{self.OLD}"
                modules:
                  open-webui: "{self.OLD}"
                  planka: "{self.OLD}"
                images: {{}}
                packs: {{}}
                upstream: {{}}
                # <<< axle-generated: pins
                """,
            "bootstrap/axle-platform.yaml": f"""\
                apiVersion: argoproj.io/v1alpha1
                kind: Application
                metadata:
                  name: axle-platform
                spec:
                  project: axle
                  kept: outside-registered
                  # >>> axle-generated: sources
                  sources:
                    - repoURL: {self.REG}
                      chart: axle-platform
                      targetRevision: "{self.OLD}"
                      helm:
                        releaseName: axle-platform
                        valueFiles:
                          - $fleet/bootstrap/values/axle-platform.yaml
                    - repoURL: {self.FLEET_REPO}
                      targetRevision: main
                      ref: fleet
                  # <<< axle-generated: sources
                  destination:
                    server: https://kubernetes.default.svc
                    namespace: platform
                """,
            "bootstrap/hub-chat.yaml": f"""\
                apiVersion: argoproj.io/v1alpha1
                kind: Application
                metadata:
                  name: hub-chat
                spec:
                  project: axle-hub
                  kept: outside-hub-chat
                  # >>> axle-generated: sources
                  sources:
                    - repoURL: {self.REG}
                      chart: module-open-webui
                      targetRevision: "{self.OLD}"
                      helm:
                        releaseName: module-open-webui
                        valueFiles:
                          - $fleet/bootstrap/values/hub-chat.yaml
                    - repoURL: {self.FLEET_REPO}
                      targetRevision: main
                      ref: fleet
                  # <<< axle-generated: sources
                  destination:
                    server: https://kubernetes.default.svc
                    namespace: hub
                """,
            "bootstrap/hub-chat-opt-in.yaml": f"""\
                apiVersion: argoproj.io/v1alpha1
                kind: Application
                metadata:
                  name: hub-chat-opt-in
                spec:
                  project: axle-hub
                  # >>> axle-generated: sources
                  # sources:
                  #   - repoURL: {self.REG}
                  #     chart: module-open-webui
                  #     targetRevision: "{self.OLD}"
                  #   - repoURL: {self.FLEET_REPO}
                  #     targetRevision: main
                  #     ref: fleet
                  # <<< axle-generated: sources
                  destination:
                    server: https://kubernetes.default.svc
                    namespace: hub
                """,
            "bootstrap/no-sources.yaml": """\
                apiVersion: argoproj.io/v1alpha1
                kind: Application
                metadata:
                  name: no-sources
                spec:
                  project: axle-hub
                  destination:
                    server: https://kubernetes.default.svc
                    namespace: hub
                """,
            "bootstrap/hand-pinned.yaml": f"""\
                apiVersion: argoproj.io/v1alpha1
                kind: Application
                metadata:
                  name: hand-pinned
                spec:
                  sources:
                    - repoURL: {self.REG}
                      chart: module-planka
                      targetRevision: "{self.NEW}"
                  kept: no-block
                """,
            "bootstrap/values/axle-argocd-bootstrap.yaml": f"""\
                charts:
                  registry: {self.REG}
                  spoke:
                    version: "{self.NEW}"
                  hub:
                    version: "{self.NEW}"
                moduleApplicationSet:
                  versions:
                    open-webui: "{self.NEW}"
                    planka: "{self.NEW}"
                """,
            "hub/values.yaml": """\
                runners:
                  image: registry.example.test/runner:old
                """,
        }
        for rel, text in files.items():
            path = fleet / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(textwrap.dedent(text))
        self.before = {rel: (fleet / rel).read_text() for rel in files}

    def apply(self):
        return subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(self.fleet),
                "--pins",
                str(self.pins),
                "--release",
                self.RELEASE,
            ],
            capture_output=True,
            text=True,
        )

    def revision(self, rel, chart):
        body = blocks.body_of((self.fleet / rel).read_text(), "sources")
        data = yamlio.loads(body)
        for src in data["sources"]:
            if src.get("chart") == chart:
                return src["targetRevision"]
        raise AssertionError(f"{rel} has no chart {chart}")

    def outside(self, rel, bid):
        text = (self.fleet / rel).read_text()
        lines = text.split("\n")
        for found, begin, end, _indent in blocks.parse(text, rel):
            if found == bid:
                return lines[: begin + 1] + lines[end:]
        raise AssertionError(f"{rel} has no {bid} block")

    def test_registered_sources_block_is_rewritten(self):
        r = self.apply()
        self.assertEqual(r.returncode, 0, r.stderr)
        rel = "bootstrap/axle-platform.yaml"
        self.assertEqual(self.revision(rel, "axle-platform"), self.NEW)
        body = yamlio.loads(blocks.body_of((self.fleet / rel).read_text(), "sources"))
        fleet_src = next(src for src in body["sources"] if src.get("ref") == "fleet")
        self.assertEqual(fleet_src["targetRevision"], "main")
        self.assertEqual(
            self.outside(rel, "sources"),
            self.outside_text(self.before[rel], "sources"),
        )

    def test_unregistered_pinned_sources_block_is_rewritten(self):
        r = self.apply()
        self.assertEqual(r.returncode, 0, r.stderr)
        rel = "bootstrap/hub-chat.yaml"
        self.assertEqual(self.revision(rel, "module-open-webui"), self.NEW)
        body = yamlio.loads(blocks.body_of((self.fleet / rel).read_text(), "sources"))
        fleet_src = next(src for src in body["sources"] if src.get("ref") == "fleet")
        self.assertEqual(fleet_src["repoURL"], self.FLEET_REPO)
        self.assertEqual(
            self.outside(rel, "sources"),
            self.outside_text(self.before[rel], "sources"),
        )
        self.assertEqual(
            (self.fleet / "bootstrap/hand-pinned.yaml").read_text(),
            self.before["bootstrap/hand-pinned.yaml"],
        )
        self.assertEqual(
            (self.fleet / "bootstrap/no-sources.yaml").read_text(),
            self.before["bootstrap/no-sources.yaml"],
        )
        listed = yamlio.load_file(str(self.fleet / ".axle-fleet.yaml"))["generated"][
            "blocks"
        ]
        self.assertNotIn("bootstrap/hub-chat.yaml#sources", listed)

    def test_commented_out_sources_block_stays_untouched(self):
        r = self.apply()
        self.assertEqual(r.returncode, 0, r.stderr)
        rel = "bootstrap/hub-chat-opt-in.yaml"
        self.assertEqual((self.fleet / rel).read_text(), self.before[rel])
        self.assertIn(f'targetRevision: "{self.OLD}"', (self.fleet / rel).read_text())
        self.assertEqual(
            (self.fleet / "hub/values.yaml").read_text(),
            self.before["hub/values.yaml"],
        )

    def test_pins_consistent_passes_after_apply_pins(self):
        r = self.apply()
        self.assertEqual(r.returncode, 0, r.stderr)
        check = subprocess.run(
            [
                sys.executable,
                str(ROOT / "fleet-template" / "ci" / "pins_consistent.py"),
                "--root",
                str(self.fleet),
                "--strict",
                "--pins",
                str(self.pins),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(check.returncode, 0, check.stdout + check.stderr)
        self.assertIn("pins-consistent ok", check.stdout)

    def outside_text(self, text, bid):
        lines = text.split("\n")
        for found, begin, end, _indent in blocks.parse(text):
            if found == bid:
                return lines[: begin + 1] + lines[end:]
        raise AssertionError(f"no {bid} block")


class PackTest(unittest.TestCase):
    def test_packed_template_generates_with_its_own_pins(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        pins = yamlio.load_file(str(PINS))
        dist = "dist.example.test/axle"
        acr = pins["axle"]["registry"][: -len("/charts")]
        digest = "sha256:" + "f" * 64
        manifest = {
            "schemaVersion": 1,
            "version": "0.0.0-dev.20261023120000",
            "commit": "0" * 40,
            "registry": dist,
            "charts": [
                {
                    "name": n,
                    "version": v,
                    "repository": f"{dist}/charts/{n}",
                    "digest": digest,
                }
                for n, v in pins["axle"]["charts"].items()
            ]
            + [
                {
                    "name": f"module-{n}",
                    "version": v,
                    "repository": f"{dist}/charts/module-{n}",
                    "digest": digest,
                }
                for n, v in pins["modules"].items()
            ],
            "images": [
                {
                    "name": n,
                    "repository": dist + ref[len(acr) :].split("@")[0],
                    "digest": ref.split("@")[1],
                }
                for n, ref in pins["images"].items()
            ],
            "packs": [
                {
                    "name": n,
                    "version": p["version"],
                    "repository": dist + p["image"][len(acr) :].split("@")[0],
                    "digest": p["image"].split("@")[1],
                }
                for n, p in pins["packs"].items()
            ],
        }
        (work / "release.json").write_text(json.dumps(manifest))
        r = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "pack-template.py"),
                "v0.0.0-example",
                str(work / "out"),
                "--release-json",
                str(work / "release.json"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        tgz = work / "out" / "axle-fleet-template-v0.0.0-example.tgz"
        again = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "pack-template.py"),
                "v0.0.0-example",
                str(work / "out2"),
                "--release-json",
                str(work / "release.json"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            r.stdout.split()[1],
            again.stdout.split()[1],
            "the archive is not reproducible",
        )
        import tarfile

        with tarfile.open(tgz) as t:
            t.extractall(work / "x", filter="data")
        meta = yamlio.load_file(str(work / "x/fleet-template/.axle-fleet.yaml"))
        self.assertEqual(meta["template"]["version"], "v0.0.0-example")
        dest = work / "fleet"
        r = subprocess.run(
            [
                sys.executable,
                str(work / "x/tools/fleet/new-fleet.py"),
                str(dest),
                "--inputs",
                str(INPUTS),
                "--answers",
                str(ANSWERS),
                "--release",
                RELEASE,
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        v = yamlio.load_file(str(dest / "versions.yaml"))
        self.assertEqual(v["images"], pins["images"])
        self.assertEqual(v["axle"]["registry"], pins["axle"]["registry"])
        self.assertEqual(
            yamlio.load_file(str(dest / ".axle-fleet.yaml"))["generated"][
                "templateVersion"
            ],
            "v0.0.0-example",
        )
        self.assertFalse((dest / "release-pins.yaml").exists())


class EphemeralTest(unittest.TestCase):
    def test_ci_ephemeral_renders_without_models_on_a_branch(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        d = json.loads(INPUTS.read_text())
        d["profile"]["value"]["name"] = "ci-ephemeral"
        for k in ("foundry_deployment_names", "foundry_deployments", "foundry_roles"):
            d[k]["value"] = {}
        (work / "inputs.json").write_text(json.dumps(d))
        a = (
            ANSWERS.read_text()
            .replace("profile: small", "profile: ci-ephemeral")
            .replace(
                "  fleetRepo: example-fleet\n",
                "  fleetRepo: example-fleet\n  fleetRevision: ci/axc001\n",
            )
        )
        (work / "install.yaml").write_text(a)
        r = run(
            work / "fleet",
            inputs_path=work / "inputs.json",
            answers_path=work / "install.yaml",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "targetRevision: ci/axc001",
            (work / "fleet/bootstrap/axle-platform.yaml").read_text(),
        )
        self.assertIn(
            "targetRevision: ci/axc001",
            (work / "fleet/bootstrap/hub-sidecar-egress.yaml").read_text(),
        )
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/hub/values.yaml"))["controlApi"][
                "fleet"
            ]["baseBranch"],
            "ci/axc001",
        )
        self.assertEqual(
            yamlio.load_file(str(work / "fleet/llm/models.yaml")),
            {"proxy_config": {"model_list": []}},
        )
        # Any other profile still needs a model.
        r = run(work / "other", inputs_path=work / "inputs.json", answers_path=ANSWERS)
        self.assertEqual(r.returncode, 2)


class WorkflowPinsTest(unittest.TestCase):
    """Workflows this unit adds or changes pin every action by full SHA with its version comment."""

    FILES = [
        ".github/workflows/install-test.yml",
        ".github/workflows/release.yml",
        "fleet-template/.github/workflows/ci.yml",
        "fleet-template/.github/workflows/install.yml",
        "fleet-template/.github/workflows/adopt-release.yml",
    ]

    def test_actions_are_pinned(self):
        bad = []
        for f in self.FILES:
            p = ROOT / f
            if not p.exists():
                continue
            for n, line in enumerate(p.read_text().splitlines(), 1):
                m = re.search(r"uses:\s*(\S+)(.*)$", line)
                if (
                    m
                    and not re.fullmatch(r"[^@\s]+@[0-9a-f]{40}", m.group(1))
                    or (m and not re.match(r"\s+# v\d", m.group(2)))
                ):
                    bad.append(f"{f}:{n}: {line.strip()}")
        self.assertEqual(bad, [])


class McpReadsTest(unittest.TestCase):
    def test_apply_fills_only_missing_settings_and_policy_placeholders(self):
        legacy_text = (
            "hub:\n"
            "  chat_provider: mattermost  # or teams\n"
            "identity:\n"
            "  hub_admin_principal: admin@example.com\n"
            "  assistant_principal: assistant@example.com\n"
        )
        legacy_out = render.fill_hub_admin_policy(
            legacy_text, chat="teams", admin_email="a@b.co"
        )
        legacy_doc = yamlio.loads(legacy_out)
        self.assertIn(
            "chat_provider: teams  # answers chat.provider is teams", legacy_out
        )
        self.assertEqual(legacy_doc["hub"]["chat_provider"], "teams")
        self.assertEqual(legacy_doc["identity"]["hub_admin_principal"], "a@b.co")
        self.assertEqual(
            legacy_doc["identity"]["assistant_principal"], "assistant@example.com"
        )
        self.assertIn(
            "mattermost",
            render.fill_hub_admin_policy(legacy_text, chat="none", admin_email=""),
        )
        default_text = (
            "hub:\n"
            "  chat_provider: mattermost  # or teams\n"
            "identity:\n"
            "  # assistant_principal: assistant@example.com\n"
            "  hub_admin_principal: admin@example.com\n"
        )
        default_out = render.fill_hub_admin_policy(
            default_text, chat="teams", admin_email="a@b.co"
        )
        default_doc = yamlio.loads(default_out)
        self.assertEqual(default_doc["hub"]["chat_provider"], "teams")
        self.assertEqual(default_doc["identity"]["hub_admin_principal"], "a@b.co")
        self.assertNotIn("assistant_principal", default_doc["identity"])
        self.assertIn("  # assistant_principal: assistant@example.com\n", default_out)
        hub = {
            "controlApi": {
                "fleet": {"repo": "acme/fleet"},
                "tenants": [{"slug": "hub"}, {"slug": "west"}],
                "repos": {"allowlist": ["fleet"]},
                "sweep": {"tenants": {"west": {"enabled": True, "mode": "act"}}},
                "hubMemory": {"enabled": False},
            },
            "runners": {
                "enabled": False,
                "tenantContentRepos": {"west": "other/west-docs"},
            },
        }
        self.assertTrue(render.apply_mcp_reads(hub))
        self.assertEqual(
            hub["controlApi"]["repos"]["allowlist"], ["fleet", "acme/west-content"]
        )
        self.assertEqual(hub["controlApi"]["sweep"]["tenants"]["west"]["mode"], "act")
        self.assertEqual(
            hub["controlApi"]["sweep"]["tenants"]["hub"],
            {"enabled": True, "mode": "report"},
        )
        self.assertIs(hub["controlApi"]["hubMemory"]["enabled"], False)
        self.assertEqual(
            hub["runners"]["tenantContentRepos"]["west"], "other/west-docs"
        )
        self.assertFalse(render.apply_mcp_reads(hub))


class GraphPermissionsRenderTest(unittest.TestCase):
    """Terraform graph_permissions renders hub (all apps) and spoke (scoped apps) files without secrets."""

    def test_hub_and_spoke_graph_permissions_render(self):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, True)
        raw = json.loads(INPUTS.read_text())
        raw["graph_permissions"] = {
            "type": "object",
            "value": {
                "tenantId": raw["tenant_id"]["value"],
                "adminConsentEnabled": False,
                "apps": {
                    "hub-bot": {
                        "key": "hub-bot",
                        "tenant": None,
                        "displayName": "Axle hub bot",
                        "appId": "11111111-1111-1111-1111-111111111111",
                        "servicePrincipalObjectId": "22222222-2222-2222-2222-222222222222",
                        "applicationRoles": [
                            {
                                "name": "Team.ReadBasic.All",
                                "id": "2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e",
                            }
                        ],
                        "delegatedScopes": [],
                        "followUps": [],
                    },
                    "example-tenant/bot": {
                        "key": "example-tenant/bot",
                        "tenant": "example-tenant",
                        "displayName": "Axle Teams bot (example-tenant)",
                        "appId": "33333333-3333-3333-3333-333333333333",
                        "servicePrincipalObjectId": "44444444-4444-4444-4444-444444444444",
                        "applicationRoles": [
                            {
                                "name": "ChannelMessage.Read.All",
                                "id": "7b2449af-6ccd-4f4d-9f78-e550c193f0d1",
                            }
                        ],
                        "delegatedScopes": [],
                        "followUps": [],
                    },
                    "example-tenant/rag-item-acl": {
                        "key": "example-tenant/rag-item-acl",
                        "tenant": "example-tenant",
                        "displayName": "Axle RAG verifier (example-tenant)",
                        "appId": "55555555-5555-5555-5555-555555555555",
                        "servicePrincipalObjectId": "66666666-6666-6666-6666-666666666666",
                        "applicationRoles": [
                            {
                                "name": "Files.Read.All",
                                "id": "01d4889c-1287-42c6-ac1f-5d1e02578ef6",
                            },
                            {
                                "name": "GroupMember.Read.All",
                                "id": "98830695-27a2-44f7-8c18-0c3ebc9698f6",
                            },
                        ],
                        "delegatedScopes": [],
                        "followUps": [],
                    },
                },
            },
        }
        inp = work / "inputs.json"
        inp.write_text(json.dumps(raw))
        r = run(work / "fleet", inputs_path=inp)
        self.assertEqual(r.returncode, 0, r.stderr)
        hub = yamlio.load_file(str(work / "fleet/hub/graph-permissions.yaml"))
        spoke = yamlio.load_file(
            str(work / "fleet/spokes/example-tenant/graph-permissions.yaml")
        )
        self.assertEqual(
            [a["key"] for a in hub["apps"]],
            ["example-tenant/bot", "example-tenant/rag-item-acl", "hub-bot"],
        )
        self.assertEqual(
            [a["key"] for a in spoke["apps"]],
            ["example-tenant/bot", "example-tenant/rag-item-acl"],
        )
        rag = spoke["apps"][1]
        self.assertEqual(
            [role["name"] for role in rag["applicationRoles"]],
            ["Files.Read.All", "GroupMember.Read.All"],
        )
        self.assertIs(hub["adminConsentEnabled"], False)


class PlankaOperatorValuesTest(unittest.TestCase):
    """Operator Planka settings survive a re-render and can live outside the block."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, self.dir.parent, True)
        result = run(self.dir)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.hub = self.dir / "hub/values.yaml"
        self.boards = self.dir / "bootstrap/values/hub-boards.yaml"

    def test_fresh_render_puts_generated_keys_inside_the_install_block(self):
        hub = install_block(self.hub)
        self.assertEqual(hub["hubPlanka"], {"enabled": True})
        boards = install_block(self.boards)
        self.assertEqual(
            boards["humanAdmins"],
            {"enabled": True, "humans": [{"email": "admin@example.test"}]},
        )
        self.assertNotIn("projects", boards)
        self.assertNotIn("hubPlanka", outside_block(self.hub))
        self.assertNotIn("humanAdmins", outside_block(self.boards))
        self.assertNotIn("projects", outside_block(self.boards))

    def test_rerender_keeps_operator_fields_inside_the_block(self):
        hub = install_block(self.hub)
        hub["hubPlanka"] = {
            "enabled": False,
            "allowWrites": True,
            "humanWrites": True,
            "admins": [PLANKA_BINDING],
            "projects": ["Platform"],
        }
        write_install(self.hub, hub)
        boards = install_block(self.boards)
        boards["humanAdmins"]["apiKeys"] = True
        boards["humanAdmins"]["createMissing"] = True
        boards["projects"] = {
            "enabled": True,
            "items": [{"name": "Platform", "managers": ["main"]}],
        }
        write_install(self.boards, boards)
        result = run(self.dir)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            install_block(self.hub)["hubPlanka"],
            {
                "enabled": False,
                "allowWrites": True,
                "humanWrites": True,
                "admins": [PLANKA_BINDING],
                "projects": ["Platform"],
            },
        )
        boards = install_block(self.boards)
        self.assertEqual(
            boards["humanAdmins"],
            {
                "enabled": True,
                "humans": [{"email": "admin@example.test"}],
                "apiKeys": True,
                "createMissing": True,
            },
        )
        self.assertEqual(
            boards["projects"],
            {"enabled": True, "items": [{"name": "Platform", "managers": ["main"]}]},
        )
        answers = yamlio.loads(ANSWERS.read_text())
        answers["admin"]["emails"] = ["second@example.test"]
        path = self.dir.parent / "answers.yaml"
        path.write_text(yamlio.dumps(answers))
        result = run(self.dir, answers_path=path)
        self.assertEqual(result.returncode, 0, result.stderr)
        boards = install_block(self.boards)
        self.assertEqual(
            boards["humanAdmins"]["humans"], [{"email": "second@example.test"}]
        )
        self.assertIs(boards["humanAdmins"]["apiKeys"], True)
        self.assertEqual(
            install_block(self.hub)["hubPlanka"]["admins"], [PLANKA_BINDING]
        )
        result = run(self.dir, "--check", answers_path=path)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_rerender_preserves_publish_runner_settings_inside_the_block(self):
        # Fresh render leaves publishRunner unset and only generated platformSecrets.
        fresh = install_block(self.hub)
        self.assertNotIn("publishRunner", fresh["cloud"]["azure"])
        fresh_extra = list(fresh["platformSecrets"]["extraNamespaces"])
        fresh_secret_names = [s["name"] for s in fresh["platformSecrets"]["secrets"]]
        self.assertNotIn("arc-systems", fresh_extra)
        self.assertNotIn("arc-runners", fresh_extra)
        self.assertNotIn("publish-runner-github-app", fresh_secret_names)

        # Operator enables publishRunner, adds ARC namespaces, and maps the runner secret.
        runner_secret = {
            "name": "publish-runner-github-app",
            "namespace": "arc-runners",
            "component": "publish-runner",
            "data": [
                {"key": "github_app_id", "remoteKey": "GITHUB_APP_ID"},
                {
                    "key": "github_app_installation_id",
                    "remoteKey": "GITHUB_APP_INSTALL_ID",
                },
                {
                    "key": "github_app_private_key",
                    "remoteKey": "GITHUB_APP_PRIVATE_KEY",
                },
            ],
            "literals": {},
        }
        hub = install_block(self.hub)
        hub["cloud"]["azure"]["publishRunner"] = "axle-publish-runner"
        hub["platformSecrets"]["extraNamespaces"].extend(
            ["arc-systems", "arc-runners", "hub"]
        )
        hub["platformSecrets"]["secrets"].append(runner_secret)
        write_install(self.hub, hub)

        result = run(self.dir)
        self.assertEqual(result.returncode, 0, result.stderr)
        after = install_block(self.hub)
        self.assertEqual(
            after["cloud"]["azure"]["publishRunner"], "axle-publish-runner"
        )
        self.assertEqual(
            after["platformSecrets"]["extraNamespaces"],
            fresh_extra + ["arc-systems", "arc-runners"],
        )
        after_names = [s["name"] for s in after["platformSecrets"]["secrets"]]
        self.assertEqual(
            after_names,
            fresh_secret_names + ["publish-runner-github-app"],
        )
        self.assertEqual(after["platformSecrets"]["secrets"][-1], runner_secret)

        check = run(self.dir, "--check")
        self.assertEqual(check.returncode, 0, check.stdout + check.stderr)

    def test_keys_outside_the_block_are_not_rendered_inside_it(self):
        end = "# <<< axle-generated: install\n"
        hub_text = self.hub.read_text()
        self.assertIn(end, hub_text)
        self.hub.write_text(
            hub_text.replace(
                end,
                end
                + "hubPlanka:\n"
                + "  enabled: true\n"
                + "  allowWrites: true\n"
                + "  humanWrites: true\n"
                + "  admins:\n"
                + "    - email: admin@example.test\n"
                + "      subject: operator-subject\n"
                + '      plankaUserId: "1000000000000000001"\n',
                1,
            )
        )
        boards_text = self.boards.read_text()
        self.assertIn(end, boards_text)
        self.boards.write_text(
            boards_text.replace(
                end,
                end
                + "humanAdmins:\n"
                + "  enabled: true\n"
                + "  humans:\n"
                + "    - email: kept@example.test\n"
                + "  apiKeys: true\n"
                + "projects:\n"
                + "  enabled: true\n"
                + "  items:\n"
                + "    - name: Platform\n"
                + "      managers: [main]\n",
                1,
            )
        )
        result = run(self.dir)
        self.assertEqual(result.returncode, 0, result.stderr)
        yamlio.load_file(str(self.hub))
        yamlio.load_file(str(self.boards))
        self.assertNotIn("hubPlanka", install_block(self.hub))
        boards_block = install_block(self.boards)
        self.assertNotIn("humanAdmins", boards_block)
        self.assertNotIn("projects", boards_block)
        hub = yamlio.load_file(str(self.hub))
        self.assertEqual(hub["hubPlanka"]["admins"], [PLANKA_BINDING])
        self.assertIs(hub["hubPlanka"]["allowWrites"], True)
        self.assertIs(hub["hubPlanka"]["humanWrites"], True)
        self.assertIs(hub["hubPlanka"]["enabled"], True)
        boards = yamlio.load_file(str(self.boards))
        self.assertEqual(
            boards["humanAdmins"]["humans"], [{"email": "kept@example.test"}]
        )
        self.assertIs(boards["humanAdmins"]["apiKeys"], True)
        self.assertEqual(boards["projects"]["items"][0]["name"], "Platform")
        answers = yamlio.loads(ANSWERS.read_text())
        answers["admin"]["emails"] = ["second@example.test"]
        path = self.dir.parent / "answers.yaml"
        path.write_text(yamlio.dumps(answers))
        result = run(self.dir, answers_path=path)
        self.assertEqual(result.returncode, 0, result.stderr)
        boards = yamlio.load_file(str(self.boards))
        self.assertEqual(
            boards["humanAdmins"]["humans"], [{"email": "kept@example.test"}]
        )
        self.assertNotIn("humanAdmins", install_block(self.boards))
        self.assertNotIn("hubPlanka", install_block(self.hub))

    def test_malformed_install_marker_raises_input_error_fail_closed(self):
        new_fleet = load_new_fleet_module()
        # Normal: adopted file (no install block markers at all) returns {}.
        adopted = self.dir.parent / "adopted.yaml"
        adopted.write_text("hubPlanka:\n  enabled: true\n")
        self.assertEqual(new_fleet.fleet_block(str(adopted), "install"), {})
        self.assertEqual(
            new_fleet.fleet_block(str(self.dir.parent / "missing.yaml"), "install"), {}
        )

        # Malformed/unclosed install block marker in hub/values.yaml must fail closed.
        hub = install_block(self.hub)
        hub["hubPlanka"] = {
            "enabled": True,
            "allowWrites": True,
            "humanWrites": True,
            "admins": [PLANKA_BINDING],
        }
        write_install(self.hub, hub)
        broken_hub = self.hub.read_text().replace("# <<< axle-generated: install\n", "")
        self.hub.write_text(broken_hub)
        with self.assertRaises(inputs.InputError) as caught:
            new_fleet.fleet_block(str(self.hub), "install")
        self.assertIn("never closed", str(caught.exception))
        result = run(self.dir)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("never closed", result.stderr)
        self.assertEqual(self.hub.read_text(), broken_hub)

        # Restore hub and verify malformed/unclosed marker in bootstrap/values/hub-boards.yaml fails closed too.
        self.hub.write_text(broken_hub + "# <<< axle-generated: install\n")
        boards = install_block(self.boards)
        boards["humanAdmins"]["apiKeys"] = True
        write_install(self.boards, boards)
        broken_boards = self.boards.read_text().replace(
            "# <<< axle-generated: install\n", ""
        )
        self.boards.write_text(broken_boards)
        with self.assertRaises(inputs.InputError) as caught_boards:
            new_fleet.fleet_block(str(self.boards), "install")
        self.assertIn("never closed", str(caught_boards.exception))
        result = run(self.dir)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("never closed", result.stderr)
        self.assertEqual(self.boards.read_text(), broken_boards)


PRIVATE_ENV = "SCRUB_DENYLIST"


def private_patterns(env=None):
    """SCRUB_DENYLIST expressions (format: tools/oss/scan.sh), or None when it is unset or empty.

    Real customer names are never checked in; CI passes them in through the secret of the same name.
    A set value with no expression or an invalid one raises ValueError naming the line number only.
    """
    raw = (os.environ if env is None else env).get(PRIVATE_ENV, "")
    if not raw.strip():
        return None
    compiled = []
    for number, line in enumerate(raw.replace("\r", "").split("\n"), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        try:
            compiled.append(re.compile(line, re.I))
        except re.error:
            raise ValueError(
                f"{PRIVATE_ENV} line {number} is not a valid expression"
            ) from None
    if not compiled:
        raise ValueError(f"{PRIVATE_ENV} has no expression")
    return tuple(compiled)


def private_hits(bases, patterns, rel_to):
    """path:line: for every file name or line under bases that matches; never the matched text."""
    hits = []
    for base in bases:
        for p in sorted(base.rglob("*")):
            if not p.is_file() or "__pycache__" in p.parts:
                continue
            rel = p.relative_to(rel_to).as_posix()
            if any(expr.search(rel) for expr in patterns):
                hits.append(f"{rel}:1:")
            for n, line in enumerate(p.read_text(errors="replace").splitlines(), 1):
                if any(expr.search(line) for expr in patterns):
                    hits.append(f"{rel}:{n}:")
    return hits


class LayeringTest(unittest.TestCase):
    """No customer or Brightwire value in the template, the generator or its fixtures (layering law).

    PATTERN holds placeholders only. Real names come from SCRUB_DENYLIST when it is set (CI secret);
    without it (pull request CI never receives the secret; .github/workflows/real-names.yml runs this
    test with it) the real-name test is skipped with a reason instead of claiming that check ran.
    """

    PATTERN = re.compile(
        r"brightwire(?!-release\.pub)|example-project-b|us-central1-docker\.pkg\.dev|iam\.gserviceaccount\.com|10\.117\.|8\.232\.|"
        r"clean-casey|tenant-[a-f]-energy",
        re.I,
    )

    def test_template_and_fixtures_are_neutral(self):
        hits = []
        for base in (ROOT / "fleet-template", HERE.parent, FIX):
            for p in base.rglob("*"):
                if (
                    p.is_file()
                    and "__pycache__" not in p.parts
                    and p.resolve() != pathlib.Path(__file__).resolve()
                ):
                    for n, line in enumerate(
                        p.read_text(errors="replace").splitlines(), 1
                    ):
                        if self.PATTERN.search(line):
                            hits.append(
                                f"{p.relative_to(ROOT)}:{n}: {line.strip()[:100]}"
                            )
        self.assertEqual(hits, [])

    def test_template_and_fixtures_have_no_private_names(self):
        patterns = private_patterns()
        if patterns is None:
            self.skipTest(
                f"{PRIVATE_ENV} is not set (pull request CI never receives it; .github/workflows/real-names.yml runs this check): "
                "the real-name check did not run; only the placeholder pattern was checked"
            )
        hits = private_hits((ROOT / "fleet-template", HERE.parent, FIX), patterns, ROOT)
        # path:line: only, so a failure never prints the private text.
        self.assertEqual(hits, [], "lines above match an entry in " + PRIVATE_ENV)


class PrivateDenylistTest(unittest.TestCase):
    """Both paths of the real-name check, with fake values only."""

    def test_unset_or_empty_means_not_run(self):
        self.assertIsNone(private_patterns({}))
        self.assertIsNone(private_patterns({PRIVATE_ENV: ""}))
        self.assertIsNone(private_patterns({PRIVATE_ENV: "  \n"}))

    def test_set_value_finds_paths_and_lines_without_the_text(self):
        patterns = private_patterns(
            {PRIVATE_ENV: "# comment\n\nfakepilot-co\r\nzz-other-fake\n"}
        )
        self.assertEqual(len(patterns), 2)
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "t").mkdir()
            (root / "t" / "clean.yaml").write_text("tenant: example-tenant\n")
            (root / "t" / "hit.yaml").write_text("a: 1\nhost: FakePilot-Co.example\n")
            (root / "t" / "fakepilot-co.txt").write_text("nothing\n")
            hits = private_hits((root / "t",), patterns, root)
        self.assertEqual(hits, ["t/fakepilot-co.txt:1:", "t/hit.yaml:2:"])
        self.assertFalse(any("FakePilot" in h or "host" in h for h in hits))

    def test_set_but_unusable_fails_without_echoing(self):
        with self.assertRaises(ValueError) as no_expr:
            private_patterns({PRIVATE_ENV: "# only a comment\n"})
        self.assertIn("no expression", str(no_expr.exception))
        with self.assertRaises(ValueError) as bad:
            private_patterns({PRIVATE_ENV: "ok-fake\nfake-(unclosed"})
        self.assertIn("line 2", str(bad.exception))
        self.assertNotIn("unclosed", str(bad.exception))


if __name__ == "__main__":
    unittest.main()
