"""In-process unit tests for fleetlib.render and fleetlib.inputs.

Generator tests already exercise the happy-path render through new-fleet.py.
These cases lock values defaults (including gateway signing), input validation,
and the InputError paths the fixture render never takes.
"""

from __future__ import annotations

import copy
import json
import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
from fleetlib import inputs, render, yamlio  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
INPUTS, ANSWERS, PINS = (
    FIX / "fleet-inputs.example.json",
    FIX / "fleet-install.example.yaml",
    FIX / "fleet-pins.example.yaml",
)
SCHEMA = ROOT / "schemas" / "fleet-install-answers.v1.json"
RELEASE = "v0.0.0-example"
DIGEST = "sha256:" + "a" * 64


def load_bundle():
    outputs = inputs.load_outputs(str(INPUTS))
    answers = inputs.load_answers(str(ANSWERS), str(SCHEMA))
    pins = inputs.load_pins(str(PINS), outputs["acr_login_server"])
    return outputs, answers, pins


def make_ctx(outputs=None, answers=None, pins=None, release=RELEASE):
    base_o, base_a, base_p = load_bundle()
    return render.Ctx(
        outputs if outputs is not None else base_o,
        answers if answers is not None else base_a,
        pins if pins is not None else base_p,
        release,
        "0.0.0-test",
    )


class HubAndSpokeValuesTest(unittest.TestCase):
    def setUp(self):
        self.ctx = make_ctx()
        self.tenant = self.ctx.tenants[0]

    def test_hub_values_enable_signing_and_tenant_jwts(self):
        hub = render.hub_values(self.ctx)
        self.assertEqual(
            hub["governedGateway"]["signing"],
            {"enabled": True, "publicKeyFromStore": True},
        )
        self.assertEqual(hub["controlApi"]["tenantJwt"], {"enabled": True})
        self.assertEqual(hub["governedGateway"]["tenantJwt"], {"enabled": True})
        self.assertEqual(hub["runners"]["enabled"], False)
        self.assertEqual(hub["hubRunners"], {"enabled": True, "allowWrites": False})
        self.assertEqual(hub["controlApi"]["operator"]["mfa"], {"required": False})
        names = {s["name"] for s in hub["platformSecrets"]["secrets"]}
        self.assertIn("governed-gateway-signing-key", names)
        self.assertEqual(hub["render"]["jwtPublicKeyFromStore"], True)

    def test_hub_values_leave_mcp_out_when_the_fleet_owns_it(self):
        self.ctx.hub_owned = {"mcp": {"servers": {}}}
        hub = render.hub_values(self.ctx)
        self.assertNotIn("mcp", hub)
        self.assertEqual(
            hub["governedGateway"]["signing"],
            {"enabled": True, "publicKeyFromStore": True},
        )

    def test_runner_controller_on_writes_explicit_off_flags(self):
        answers = copy.deepcopy(self.ctx.a)
        answers["runners"] = {"controller": True}
        ctx = make_ctx(answers=answers)
        runners = render.runner_controller(ctx)
        self.assertTrue(runners["enabled"])
        self.assertEqual(runners["allowedRepos"], ["example-org/example-fleet"])
        for flag in (
            "forceDraft",
            "policyFailClosed",
            "childScope",
            "briefIsData",
            "egressAllowlist",
            "spendCeiling",
            "packageMirrorOnly",
            "auditRecord",
        ):
            self.assertIs(runners[flag], False, flag)

    def test_spoke_values_defaults_and_optional_images(self):
        spoke = render.spoke_values(self.ctx, self.tenant)
        self.assertEqual(spoke["cloud"], {"provider": "azure"})
        self.assertEqual(spoke["storage"]["className"], render.AZURE_STORAGE_CLASS)
        self.assertEqual(
            spoke["budgets"],
            {
                "monthlyUsd": 200,
                "softAlertPercent": 80,
                "hardStop": False,
                "maxPersonas": 5,
            },
        )
        self.assertEqual(spoke["signedAdoptionRelease"], RELEASE)
        self.assertNotIn("browser", spoke["images"])
        self.assertNotIn("ragMcp", spoke["images"])

        pins = copy.deepcopy(self.ctx.p)
        pins["images"]["browser"] = f"acrax1example.azurecr.io/axle/browser@{DIGEST}"
        pins["images"]["rag-mcp"] = f"acrax1example.azurecr.io/axle/rag-mcp@{DIGEST}"
        ctx = make_ctx(pins=pins)
        images = render.spoke_images(ctx)
        self.assertEqual(images["browser"], pins["images"]["browser"])
        self.assertEqual(images["ragMcp"], pins["images"]["rag-mcp"])

    def test_platform_keycloak_and_proxy_values_render(self):
        platform = render.platform_values(self.ctx)
        self.assertEqual(platform["cloud"], {"provider": "azure"})
        self.assertEqual(platform["edge"]["flavor"], "ngf")
        self.assertIn("ngf", platform["edge"])
        self.assertEqual(
            platform["admission"]["imageDigest"]["allowedRegistries"][0],
            "acrax1example.azurecr.io/axle",
        )
        mysql = [
            c
            for c in platform["platformNetwork"]["egress"]["extraCidrs"]
            if 3306 in c["ports"]
        ]
        self.assertEqual(mysql, [{"cidr": "10.40.17.0/24", "ports": [3306]}])

        secrets = render.external_secrets_values(self.ctx)
        self.assertEqual(
            secrets["serviceAccount"]["annotations"][
                "azure.workload.identity/tenant-id"
            ],
            self.ctx.o["tenant_id"],
        )
        keycloak = render.keycloak_values(self.ctx)
        self.assertEqual(keycloak["database"]["hostname"], self.ctx.o["postgres_fqdn"])
        self.assertIn("https://auth.axle.example.test", keycloak["extraEnv"])
        proxy = render.llm_proxy_values(self.ctx)
        self.assertEqual(proxy["db"]["endpoint"], self.ctx.o["postgres_fqdn"])
        boards = render.hub_boards_values(self.ctx)
        self.assertEqual(boards["storage"]["className"], render.AZURE_STORAGE_CLASS)
        self.assertTrue(boards["sso"]["enabled"])
        pulse = render.hub_pulse_values(self.ctx)
        self.assertEqual(pulse["pulse"]["profile"], "hub")

    def test_hub_pack_falls_back_when_the_release_has_none(self):
        pins = copy.deepcopy(self.ctx.p)
        pins["packs"] = {"spoke-base": pins["packs"]["spoke-base"]}
        ctx = make_ctx(pins=pins)
        self.assertEqual(render.hub_pack(ctx), ("hub", None))
        self.assertEqual(render.hub_seats(ctx), ["main"])


class CtxValidationTest(unittest.TestCase):
    def setUp(self):
        self.outputs, self.answers, self.pins = load_bundle()

    def test_profile_and_hostname_must_match_terraform(self):
        answers = copy.deepcopy(self.answers)
        answers["profile"] = "standard"
        with self.assertRaises(inputs.InputError) as caught:
            make_ctx(answers=answers)
        self.assertIn("answers profile standard differs", str(caught.exception))

        answers = copy.deepcopy(self.answers)
        answers["hostnames"] = {"auth": "login.example.test"}
        with self.assertRaises(inputs.InputError) as caught:
            make_ctx(answers=answers)
        self.assertIn(
            "answers hostnames.auth login.example.test differs", str(caught.exception)
        )

    def test_missing_tenant_vault_chart_image_and_container(self):
        outputs = copy.deepcopy(self.outputs)
        outputs["tenant_key_vault_uris"] = {}
        with self.assertRaises(inputs.InputError) as caught:
            make_ctx(outputs=outputs)
        self.assertIn("example-tenant have no Key Vault", str(caught.exception))

        pins = copy.deepcopy(self.pins)
        del pins["axle"]["charts"]["axle-hub"]
        with self.assertRaises(inputs.InputError) as caught:
            make_ctx(pins=pins)
        self.assertIn("the release pins carry no chart axle-hub", str(caught.exception))

        ctx = make_ctx()
        pins = copy.deepcopy(ctx.p)
        del pins["images"]["gateway"]
        ctx = make_ctx(pins=pins)
        with self.assertRaises(inputs.InputError) as caught:
            render.spoke_images(ctx)
        self.assertIn("the release pins carry no image gateway", str(caught.exception))

        pins = copy.deepcopy(self.pins)
        del pins["modules"]["planka"]
        ctx = make_ctx(pins=pins)
        with self.assertRaises(inputs.InputError) as caught:
            ctx.module_version("planka")
        self.assertIn(
            "the release pins carry no module chart module-planka",
            str(caught.exception),
        )

        outputs = copy.deepcopy(self.outputs)
        del outputs["tenant_container_names"]["example-tenant"]["backups"]
        ctx = make_ctx(outputs=outputs)
        with self.assertRaises(inputs.InputError) as caught:
            ctx.container("example-tenant", "backups")
        self.assertIn(
            "output tenant_container_names has no example-tenant.backups",
            str(caught.exception),
        )

        outputs = copy.deepcopy(self.outputs)
        del outputs["hub_container_names"]["backups"]
        ctx = make_ctx(outputs=outputs)
        with self.assertRaises(inputs.InputError) as caught:
            ctx.hub_container("backups")
        self.assertIn(
            "output hub_container_names has no backups", str(caught.exception)
        )

    def test_missing_bindings_name_the_terraform_input(self):
        ctx = make_ctx()
        with self.assertRaises(inputs.InputError) as caught:
            ctx.wib("spoke-example-tenant", "module-twenty")
        self.assertIn(
            "add twenty to the Terraform tenant_module_names", str(caught.exception)
        )
        with self.assertRaises(inputs.InputError) as caught:
            ctx.wib("platform", "mcp-outlook")
        self.assertIn("add outlook to the Terraform mcp_servers", str(caught.exception))


class CatalogAndFoundryTest(unittest.TestCase):
    def setUp(self):
        self.outputs, self.answers, self.pins = load_bundle()

    def test_mode_classifies_speech_and_image_deployments(self):
        self.assertEqual(render._mode({"model_name": "tts-1"}), "audio_speech")
        self.assertEqual(
            render._mode({"model_name": "dall-e-image"}), "image_generation"
        )
        self.assertEqual(
            render._mode({"model_name": "whisper-1"}), "audio_transcription"
        )
        self.assertEqual(
            render._mode({"model_format": "Cohere", "model_name": "embed-v3"}),
            "rerank",
        )

    def test_answers_llm_default_must_name_a_deployment(self):
        answers = copy.deepcopy(self.answers)
        answers["llm"] = {"default": "missing-model"}
        ctx = make_ctx(answers=answers)
        with self.assertRaises(inputs.InputError) as caught:
            render.foundry_inputs(ctx)
        self.assertIn(
            "answers llm.default missing-model is not a Foundry deployment",
            str(caught.exception),
        )

    def test_pre_a10_root_picks_the_first_chat_and_embed_deployments(self):
        outputs = copy.deepcopy(self.outputs)
        outputs["foundry_deployments"] = None
        outputs["foundry_roles"] = {}
        ctx = make_ctx(outputs=outputs)
        deps, roles = render.foundry_inputs(ctx)
        self.assertEqual(roles["default"], "gpt-6-sol")
        self.assertEqual(roles["embed"], "text-embedding-3-large")
        self.assertEqual(deps["gpt-6-sol"]["model_format"], "OpenAI")

    def test_non_openai_deployment_needs_the_services_endpoint(self):
        outputs = copy.deepcopy(self.outputs)
        outputs["foundry_services_endpoint"] = None
        outputs["foundry_deployments"]["claude-sonnet"] = {
            "auth": "entra",
            "model_format": "Anthropic",
            "model_name": "claude-sonnet",
        }
        outputs["foundry_roles"]["reviewer"] = "claude-sonnet"
        ctx = make_ctx(outputs=outputs)
        with self.assertRaises(inputs.InputError) as caught:
            render.catalog(ctx)
        self.assertIn("needs output foundry_services_endpoint", str(caught.exception))

    def test_empty_catalog_and_missing_default_role_are_refused(self):
        outputs = copy.deepcopy(self.outputs)
        outputs["foundry_deployment_names"] = {}
        outputs["foundry_deployments"] = {}
        outputs["foundry_roles"] = {}
        ctx = make_ctx(outputs=outputs)
        with self.assertRaises(inputs.InputError) as caught:
            render.models_values(ctx)
        self.assertIn("foundry_deployment_names is empty", str(caught.exception))

        outputs = copy.deepcopy(self.outputs)
        outputs["foundry_roles"] = {"embed": "text-embedding-3-large"}
        ctx = make_ctx(outputs=outputs)
        with self.assertRaises(inputs.InputError) as caught:
            render.models_values(ctx)
        self.assertIn("no `default` role", str(caught.exception))

    def test_gateway_models_skip_roles_the_catalog_does_not_serve(self):
        # foundry_inputs fills missing chat roles from default, so omit default
        # to leave leaf/compactor unset and exercise the skip branches.
        outputs = copy.deepcopy(self.outputs)
        outputs["foundry_roles"] = {"embed": "text-embedding-3-large"}
        ctx = make_ctx(outputs=outputs)
        models = render.gateway_models(ctx)
        menu = {m["id"] for m in models["models"]["catalog"]}
        self.assertNotIn("default", menu)
        self.assertNotIn("leaf", menu)
        self.assertNotIn("compactor", menu)
        self.assertNotIn("auto", menu)
        self.assertEqual(models["memory"]["search"]["model"], "text-embedding-3-large")
        self.assertEqual(render.profile_compaction(ctx), {})


class ModuleAndTeamsErrorTest(unittest.TestCase):
    def setUp(self):
        self.outputs, self.answers, self.pins = load_bundle()
        self.tenant = copy.deepcopy(self.answers["tenants"][0])

    def _with_module(self, module, extra_wib=None, extra_images=None, outputs=None):
        outputs = copy.deepcopy(outputs if outputs is not None else self.outputs)
        pins = copy.deepcopy(self.pins)
        answers = copy.deepcopy(self.answers)
        tenant = copy.deepcopy(self.tenant)
        tenant["modules"] = [module]
        answers["tenants"] = [tenant]
        wib = outputs.setdefault("workload_identity_bindings", {})
        wib[f"spoke-example-tenant/module-{module}"] = (
            extra_wib or "00000199-0000-4000-8000-000000000199"
        )
        if extra_images:
            pins["images"].update(extra_images)
        pins["modules"][module] = (
            pins["modules"].get(module) or "0.0.0-dev.20261023120000"
        )
        return make_ctx(outputs=outputs, answers=answers, pins=pins), tenant

    def test_akaunting_without_mysql_is_refused(self):
        outputs = copy.deepcopy(self.outputs)
        outputs["mysql_fqdn"] = None
        ctx, tenant = self._with_module("akaunting", outputs=outputs)
        with self.assertRaises(inputs.InputError) as caught:
            render.module_entry(ctx, tenant, "akaunting")
        self.assertIn("mysql_fqdn is null", str(caught.exception))

    def test_akaunting_docs_site_and_twenty_values(self):
        ctx, tenant = self._with_module("akaunting")
        akaunting = render.module_entry(ctx, tenant, "akaunting")["values"]
        self.assertEqual(akaunting["database"]["host"], self.outputs["mysql_fqdn"])
        self.assertEqual(akaunting["network"]["database"]["ports"], [3306])

        ctx, tenant = self._with_module(
            "docs",
            extra_images={
                "docs-builder": f"acrax1example.azurecr.io/axle/docs-builder@{DIGEST}"
            },
        )
        docs = render.module_entry(ctx, tenant, "docs")["values"]
        self.assertEqual(
            docs["docs"]["bucket"], "az://stax1example/example-tenant-docs"
        )
        self.assertIn("docs-builder@", docs["builder"]["image"])

        ctx, tenant = self._with_module("site")
        site = render.module_entry(ctx, tenant, "site")["values"]
        self.assertEqual(
            site["site"]["bucket"], "az://stax1example/example-tenant-docs"
        )
        self.assertNotIn("builder", site)

        outputs = copy.deepcopy(self.outputs)
        outputs["entra_application_client_ids"]["example-tenant/twenty"] = (
            "00000403-0000-4000-8000-000000000403"
        )
        ctx, tenant = self._with_module("twenty", outputs=outputs)
        twenty = render.module_entry(ctx, tenant, "twenty")["values"]
        self.assertTrue(twenty["twenty"]["auth"]["microsoft"]["enabled"])
        self.assertIn(
            "example-tenant-crm.axle.example.test",
            twenty["twenty"]["extraEnv"][0]["value"],
        )

    def test_teams_access_policy_refuses_a_non_mapping(self):
        ctx = make_ctx()
        ctx.spoke_blocks = {
            "example-tenant": {"gateway": {"baseConfigOverrides": "nope"}}
        }
        with self.assertRaises(inputs.InputError) as caught:
            render.spoke_teams_access_policy(ctx, "example-tenant")
        self.assertIn("is not a mapping", str(caught.exception))

    def test_mempalace_default_leaves_a_non_mapping_alone(self):
        gateway = {"memory": {"mempalace": "stdio"}}
        render._apply_hub_mempalace_default(gateway)
        self.assertEqual(gateway["memory"]["mempalace"], "stdio")


class McpReadsAndPlankaCoverageTest(unittest.TestCase):
    def test_apply_mcp_reads_repairs_missing_maps_and_rejects_non_dicts(self):
        self.assertFalse(render.apply_mcp_reads(["not", "a", "dict"]))
        hub = {}
        self.assertTrue(render.apply_mcp_reads(hub))
        self.assertEqual(hub["controlApi"]["repos"]["allowlist"], [])
        self.assertEqual(
            hub["controlApi"]["sweep"]["tenants"]["hub"],
            {"enabled": True, "mode": "report"},
        )
        self.assertEqual(hub["controlApi"]["hubMemory"], {"enabled": True})

        hub = {
            "controlApi": {
                "fleet": {"repo": "example-org/example-fleet"},
                "tenants": [
                    "skip",
                    {"slug": "hub"},
                    {"slug": "west"},
                    {"slug": "west"},
                    {"slug": ""},
                ],
                "hubMemory": {},
            }
        }
        self.assertTrue(render.apply_mcp_reads(hub))
        self.assertEqual(
            hub["controlApi"]["repos"]["allowlist"],
            ["example-fleet", "example-org/west-content"],
        )
        self.assertTrue(hub["controlApi"]["hubMemory"]["enabled"])
        self.assertEqual(
            render._fleet_repo_parts({"controlApi": {"fleet": {"repo": "nopath"}}}),
            ("", ""),
        )
        self.assertEqual(
            render._spoke_slugs(
                {"controlApi": {"tenants": [{"slug": "hub"}, {"slug": "west"}]}}
            ),
            ["west"],
        )

    def test_planka_expected_personas_and_coverage_errors(self):
        self.assertEqual(
            render.planka_expected_personas(["skip", {"name": "docs"}]), []
        )
        self.assertEqual(
            render.planka_expected_personas(
                [{"name": "planka", "enabled": False, "values": {}}]
            ),
            [],
        )
        self.assertEqual(
            render.planka_expected_personas(
                [{"name": "planka", "values": {"module": {"enabled": False}}}]
            ),
            [],
        )
        self.assertEqual(
            render.planka_expected_personas(
                [{"name": "planka", "values": {"identities": {"enabled": False}}}]
            ),
            [],
        )
        self.assertEqual(
            render.planka_expected_personas(
                [
                    {
                        "name": "planka",
                        "values": {
                            "identities": {
                                "enabled": True,
                                "personas": ["main", "", "main"],
                            }
                        },
                    }
                ]
            ),
            ["main", "coding-agent"],
        )

        modules = {
            "west": [
                {
                    "name": "planka",
                    "values": {"identities": {"enabled": True, "personas": ["main"]}},
                }
            ]
        }
        errors = render.validate_planka_client_coverage({}, modules, {"west": {}})
        joined = "\n".join(errors)
        self.assertIn("mcp.servers.planka does not serve 'west'", joined)
        self.assertIn("governedGateway.tenants.west.servers omits 'planka'", joined)
        self.assertIn("gateway.mcpPersonaClients must enable 'planka'", joined)

        hub = {
            "mcp": {"servers": {"planka": {"enabled": True, "tenants": ["west"]}}},
            "governedGateway": {
                "tenants": {
                    "west": {"servers": ["planka"], "personas": ["coding-agent"]}
                }
            },
        }
        values = {
            "west": {
                "gateway": {
                    "mcpPersonaClients": {
                        "enabled": True,
                        "servers": ["planka"],
                        "personas": ["reviewer"],
                    }
                }
            }
        }
        errors = render.validate_planka_client_coverage(hub, modules, values)
        joined = "\n".join(errors)
        self.assertIn("omits enabled Planka identities: main", joined)
        self.assertIn(
            "gateway.mcpPersonaClients.personas omits Planka identities: main", joined
        )
        self.assertIn("are not covered by hub/values.yaml", joined)

    def test_preserve_publish_runner_skips_malformed_secret_entries(self):
        ctx = make_ctx()
        ctx.hub_block = {
            "cloud": {"azure": {"publishRunner": "  publisher  "}},
            "platformSecrets": {
                "extraNamespaces": ["hub", " arc-runners ", 3, ""],
                "secrets": [
                    "skip",
                    {"name": ""},
                    {"name": "custom-secret", "data": []},
                    {"name": "keycloak-db"},
                ],
            },
        }
        hub = render.hub_values(ctx)
        self.assertEqual(hub["cloud"]["azure"]["publishRunner"], "publisher")
        self.assertIn("arc-runners", hub["platformSecrets"]["extraNamespaces"])
        names = [s["name"] for s in hub["platformSecrets"]["secrets"]]
        self.assertIn("custom-secret", names)
        self.assertEqual(names.count("keycloak-db"), 1)

    def test_graph_permissions_skip_non_mapping_apps(self):
        outputs = copy.deepcopy(load_bundle()[0])
        outputs["graph_permissions"] = {
            "tenantId": outputs["tenant_id"],
            "apps": {"broken": "nope", "hub-bot": {"displayName": "Hub bot"}},
        }
        ctx = make_ctx(outputs=outputs)
        doc = render.hub_graph_permissions(ctx)
        self.assertEqual([a["key"] for a in doc["apps"]], ["hub-bot"])
        self.assertEqual(doc["apps"][0]["displayName"], "Hub bot")


class InputsValidationTest(unittest.TestCase):
    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.work, True))

    def write(self, name, text):
        path = self.work / name
        path.write_text(text)
        return path

    def test_outputs_file_errors(self):
        missing = self.work / "missing.json"
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(missing))
        self.assertIn("not readable as JSON", str(caught.exception))

        path = self.write("array.json", "[]\n")
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(path))
        self.assertIn("expected a JSON object", str(caught.exception))

        raw = json.loads(INPUTS.read_text())
        raw["postgres_fqdn"]["value"] = None
        path = self.write("null.json", json.dumps(raw))
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(path))
        self.assertIn("postgres_fqdn are null", str(caught.exception))

        raw = json.loads(INPUTS.read_text())
        raw["edge_type"]["value"] = "alb"
        path = self.write("edge.json", json.dumps(raw))
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(path))
        self.assertIn("edge_type must be agc or ngf", str(caught.exception))

        raw = json.loads(INPUTS.read_text())
        raw["name_prefix"]["value"] = "A"
        path = self.write("prefix.json", json.dumps(raw))
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(path))
        self.assertIn("is not a Terraform name_prefix", str(caught.exception))

    def test_answers_duplicate_canary_and_teams_requirements(self):
        answers = yamlio.loads(ANSWERS.read_text())
        answers["tenants"].append(copy.deepcopy(answers["tenants"][0]))
        path = self.write("dup.yaml", yamlio.dumps(answers))
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_answers(str(path), str(SCHEMA))
        self.assertIn(
            "tenant slug(s) listed twice: example-tenant", str(caught.exception)
        )

        answers = yamlio.loads(ANSWERS.read_text())
        answers["canary"] = "other-tenant"
        path = self.write("canary.yaml", yamlio.dumps(answers))
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_answers(str(path), str(SCHEMA))
        self.assertIn(
            "canary other-tenant is not one of the tenants", str(caught.exception)
        )

        answers = yamlio.loads(ANSWERS.read_text())
        answers["chat"] = {
            "provider": "teams",
            "teams": {"serviceUrl": "https://example.test"},
        }
        path = self.write("teams.yaml", yamlio.dumps(answers))
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_answers(str(path), str(SCHEMA))
        self.assertIn(
            "chat.provider teams needs chat.teams.serviceUrl", str(caught.exception)
        )

        missing = self.work / "no-answers.yaml"
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_answers(str(missing), str(SCHEMA))
        self.assertIn(str(missing), str(caught.exception))

    def test_schema_type_const_min_items_and_unique_items(self):
        schema = {
            "type": "object",
            "required": ["name"],
            "properties": {
                "name": {"type": "string", "minLength": 1},
                "flag": {"const": True},
                "kind": {"enum": ["a", "b"]},
                "tags": {
                    "type": "array",
                    "minItems": 1,
                    "uniqueItems": True,
                    "items": {"type": "string"},
                },
            },
            "additionalProperties": False,
        }
        errs = inputs.validate(
            {"name": "", "flag": False, "kind": "c", "tags": [], "extra": 1},
            schema,
        )
        joined = "\n".join(errs)
        self.assertIn("answers.name: must not be empty", joined)
        self.assertIn("answers.flag: must be True", joined)
        self.assertIn("answers.kind: must be one of a, b", joined)
        self.assertIn("answers.tags: needs at least 1 item(s)", joined)
        self.assertIn("answers: unknown key extra", joined)
        self.assertIn(
            "answers.tags: items must be unique",
            "\n".join(inputs.validate({"name": "ok", "tags": ["x", "x"]}, schema)),
        )
        self.assertEqual(
            inputs.validate("nope", {"$ref": "#/components/x"}),
            ["answers: unsupported $ref #/components/x"],
        )
        self.assertEqual(
            inputs.validate(1, {"type": "string"}),
            ["answers: expected string"],
        )

    def test_pins_file_errors(self):
        missing = self.work / "missing-pins.yaml"
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_pins(str(missing), "acrax1example.azurecr.io")
        self.assertIn(str(missing), str(caught.exception))

        path = self.write("not-pins.yaml", "modules: {}\n")
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_pins(str(path), "acrax1example.azurecr.io")
        self.assertIn("not a pins file", str(caught.exception))

        text = PINS.read_text().replace(
            "gateway: acrax1example.azurecr.io/axle/gateway@sha256:" + "1" * 64,
            "gateway: acrax1example.azurecr.io/axle/gateway:latest",
        )
        path = self.write("bad-digest.yaml", text)
        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_pins(str(path), "acrax1example.azurecr.io")
        self.assertIn("images.gateway is not a digest reference", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
