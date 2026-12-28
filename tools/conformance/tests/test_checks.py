"""Every check against the fake cluster and network, on gcp and on azure: green, then one break at a time."""

import json
import os
import shutil
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fakes import (  # noqa: E402
    D2,
    KC,
    OPERATOR_TOKEN,
    REGISTRY_TOKEN,
    A,
    B,
    Scenario,
    pod,
    registry,
    to_yaml,
    write_fleet,
)

PROVIDERS = ("gcp", "azure")


class Base(unittest.TestCase):
    def scenario(self, provider):
        s = Scenario(provider)
        self.addCleanup(shutil.rmtree, s.tmp, True)
        return s

    def run_one(self, s, name, *extra, **kw):
        rc = s.run_main("--check", name, *extra, **kw)
        return rc, s.check(name)

    def assertStatus(self, c, status, *needles):
        text = "\n".join(c["evidence"]) + "\n" + c["summary"]
        self.assertEqual(c["status"], status, text)
        for n in needles:
            self.assertIn(n, text)


class GreenTest(Base):
    def test_every_check_passes_on_both_providers(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                self.assertEqual(s.run_main(), 0, s.stdout)
                self.assertEqual(
                    [c["status"] for c in s.report["checks"]], ["PASS"] * 18, s.stdout
                )
                self.assertEqual(
                    s.report["summary"], {"pass": 18, "fail": 0, "skip": 0, "ok": True}
                )
                self.assertTrue(
                    getattr(s, "deleted_namespace", "").startswith(
                        "spoke-conformance-"
                    ),
                    "scratch namespace deleted",
                )


class ArgoHealthTest(Base):
    def test_degraded_application_fails_with_its_message(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.apps = s.apps + [
                    {
                        "name": "spoke-x-planka",
                        "sync": {"status": "OutOfSync"},
                        "health": {
                            "status": "Degraded",
                            "message": "back-off restarting",
                        },
                        "operation": {"phase": "Failed", "message": "hook failed"},
                        "resources": [
                            {
                                "kind": "Job",
                                "name": "module-planka-backup",
                                "status": "Synced",
                                "health": "Degraded",
                            }
                        ],
                    }
                ]
                rc, c = self.run_one(s, "argo-health")
                self.assertEqual(rc, 1)
                self.assertStatus(
                    c,
                    "FAIL",
                    "spoke-x-planka: OutOfSync/Degraded op Failed",
                    "back-off restarting",
                    "Job/module-planka-backup",
                )

    def test_running_wave_is_waited_for(self):
        s = self.scenario("gcp")
        running = [
            dict(
                s.apps[0],
                operation={"phase": "Running"},
                health={"status": "Progressing"},
            )
        ]
        s.apps_sequence = [running, running]
        rc, c = self.run_one(s, "argo-health")
        self.assertEqual(rc, 0)
        self.assertStatus(c, "PASS", "2 applications Synced/Healthy")

    def test_without_hub_token_skips(self):
        s = self.scenario("gcp")
        s.secrets.pop("platform--control-api--HUB_TOKEN")
        rc, c = self.run_one(s, "argo-health")
        self.assertEqual(rc, 0)
        self.assertStatus(
            c,
            "SKIP",
            "platform--control-api--HUB_TOKEN could not be read from Secret Manager",
        )


class AdmissionTest(Base):
    def test_latest_accepted_fails(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.admission_on = False
                rc, c = self.run_one(s, "admission")
                self.assertStatus(
                    c, "FAIL", ":latest was ACCEPTED", "foreign.invalid was ACCEPTED"
                )

    def test_evidence_and_scratch_namespace_labels(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "admission")
        self.assertStatus(
            c,
            "PASS",
            ":latest rejected: axle: image tag placeholder",
            "foreign registry rejected",
            "control: a digest-pinned",
        )
        labels = s.scratch["metadata"]["labels"]
        self.assertEqual(
            labels["axle.dev/tenant"], s.scratch["metadata"]["name"][len("spoke-") :]
        )
        self.assertEqual(labels["axle.dev/managed-by"], "argo")
        dry = [x for x in s.calls if x[:3] == ["kubectl", "create", "--dry-run=server"]]
        self.assertEqual(len(dry), 3, "only server-side dry runs, nothing persisted")

    def test_azure_requires_allowed_registries(self):
        s = self.scenario("azure")
        write_fleet(
            s.fleet_root,
            "azure",
            extra_platform={"admission": {"imageDigest": {"allowedRegistries": []}}},
        )
        s.allowed = []
        _, c = self.run_one(s, "admission")
        self.assertStatus(c, "FAIL", "allowedRegistries is empty")

    def test_gcp_without_allowed_registries_notes(self):
        s = self.scenario("gcp")
        write_fleet(
            s.fleet_root,
            "gcp",
            extra_platform={"admission": {"imageDigest": {"allowedRegistries": []}}},
        )
        s.allowed = []
        _, c = self.run_one(s, "admission")
        self.assertStatus(c, "PASS", "foreign-registry rule is not rendered")

    def test_missing_policy_fails(self):
        s = self.scenario("gcp")
        s.objects["validatingadmissionpolicy"] = [
            v
            for v in s.objects["validatingadmissionpolicy"]
            if "resource-limits" not in v["metadata"]["name"]
        ]
        _, c = self.run_one(s, "admission")
        self.assertStatus(c, "FAIL", "*-resource-limits")

    def test_drills_self_heal(self):
        s = self.scenario("gcp")
        _, c = self.run_one(s, "admission", "--drills")
        self.assertStatus(c, "PASS", "recreated", ":latest after self-heal rejected")
        self.assertEqual(s.deleted_vap, "axle-platform-image-digest-pinned")

    def test_drills_no_self_heal_fails(self):
        s = self.scenario("azure")
        s.vap_self_heal = False
        _, c = self.run_one(s, "admission", "--drills")
        self.assertStatus(c, "FAIL", "was not recreated")

    def test_without_drills_nothing_is_deleted(self):
        s = self.scenario("gcp")
        self.run_one(s, "admission")
        self.assertFalse(
            any(
                x[:2] == ["kubectl", "delete"] and "validatingadmissionpolicy" in x
                for x in s.calls
            )
        )


class SecretsIsolationTest(Base):
    def test_cross_tenant_read_allowed_fails(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.secret_status = {f"tenant {B}": 200}
                _, c = self.run_one(s, "secrets-isolation")
                self.assertStatus(c, "FAIL", f"tenant {B} GATEWAY_AUTH_TOKEN: HTTP 200")

    def test_targets_per_provider(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "secrets-isolation")
        self.assertStatus(
            c, "PASS", "denied HTTP 403", "platform control-api HUB_TOKEN"
        )
        urls = {t["label"]: t["url"] for t in s.secret_targets}
        self.assertEqual(
            urls[f"tenant {B} GATEWAY_AUTH_TOKEN"],
            "https://kv-axt-t-bbbbbbbb.vault.azure.net/secrets/tenant--GATEWAY-AUTH-TOKEN?api-version=7.4",
        )
        self.assertEqual(
            urls["platform control-api HUB_TOKEN"],
            "https://kv-axt-platform.vault.azure.net/secrets/platform--control-api--HUB-TOKEN?api-version=7.4",
        )
        g = self.scenario("gcp")
        self.run_one(g, "secrets-isolation")
        urls = {t["label"]: t["url"] for t in g.secret_targets}
        self.assertEqual(
            urls[f"tenant {B} GATEWAY_AUTH_TOKEN"],
            f"https://secretmanager.googleapis.com/v1/projects/axle-test/secrets/tenant--{B}--GATEWAY_AUTH_TOKEN/versions/latest:access",
        )

    def test_store_without_conditions_and_admitted_external_secret_fail(self):
        s = self.scenario("gcp")
        s.objects["clustersecretstore"][0]["spec"].pop("conditions")
        s.cluster_store_admission = False
        _, c = self.run_one(s, "secrets-isolation")
        self.assertStatus(
            c, "FAIL", "has no spec.conditions", "was ACCEPTED in tenant namespace"
        )

    def test_store_selector_admitting_tenant_fails(self):
        s = self.scenario("azure")
        s.objects["clustersecretstore"][0]["spec"]["conditions"] = [
            {"namespaceRegexes": ["^spoke-"]}
        ]
        _, c = self.run_one(s, "secrets-isolation")
        self.assertStatus(c, "FAIL", f"conditions admit tenant namespace spoke-{A}")

    def test_no_token_fails(self):
        s = self.scenario("azure")
        s.identity_error[f"spoke-{A}/gateway-0"] = "entra token: 401"
        _, c = self.run_one(s, "secrets-isolation")
        self.assertStatus(
            c, "PASS"
        )  # the identity error knob covers token probes, not the secret probe
        s2 = self.scenario("gcp")
        s2.secret_status = {"platform": None}
        _, c2 = self.run_one(s2, "secrets-isolation")
        self.assertStatus(c2, "FAIL", "no answer")


class IdentityTokensTest(Base):
    def test_tokens_in_sidecar_and_control_api(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "identity-tokens")
                self.assertStatus(
                    c,
                    "PASS",
                    f"tenant {A} sidecar: objects token",
                    "hub control-api: secrets token",
                    "via node",
                )

    def test_setup_error_fails(self):
        s = self.scenario("azure")
        s.identity_error["platform/control-api-0"] = (
            "identity: azure.clientId is required when the provider is azure"
        )
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(c, "FAIL", "azure.clientId is required")

    def test_shell_helpers_used_when_curl_is_present(self):
        s = self.scenario("gcp")
        s.pods_with_curl = {(f"spoke-{A}", "gateway-0")}
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(c, "PASS", "via shell", "via node")
        script = s.shell_scripts[0]
        self.assertIn("axle_identity_token()", script)
        self.assertIn("axle_identity_token objects", script)
        self.assertIn("axle_identity_token secrets", script)

    def test_no_sidecar_pod_fails(self):
        s = self.scenario("gcp")
        s.objects["pod"] = [
            p for p in s.objects["pod"] if p["metadata"]["namespace"] != f"spoke-{A}"
        ]
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(
            c, "FAIL", f"no Running gateway pod with a sidecar container in spoke-{A}"
        )

    def test_tenant_mcp_jwt_in_tenant_and_hub_sidecars(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(
            c,
            "PASS",
            f"tenant {A} sidecar: tenant MCP JWT until 2026-10-30T18:00:00.000Z; the governed gateway "
            "authenticated it (tools/list /mcp/planka through the loopback proxy: HTTP 200)",
            "hub sidecar: tenant MCP JWT until",
        )
        self.assertEqual(s.mcp_jwt_probed, [f"spoke-{A}/gateway-0", "hub/gateway-0"])

    def test_control_api_without_signing_key_fails(self):
        # EC 2026-10-30: controlApi.tenantJwt off; the sidecar warned once a minute and every governed MCP server failed.
        s = self.scenario("azure")
        s.mcp_jwt[f"spoke-{A}/gateway-0"] = {
            "slug": A,
            "mcpJwt": {
                "enabled": True,
                "expiresAt": None,
                "fetchedAt": None,
                "lastError": {
                    "at": "2026-10-30T17:01:09Z",
                    "status": 503,
                    "error": f"control api POST /api/tenants/{A}/mcp-token -> 503: tenant JWT signing is not configured",
                },
            },
            "proxy": {
                "server": "planka",
                "status": 503,
                "code": -32010,
                "reason": "tenant token not yet available",
            },
        }
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(
            c,
            "FAIL",
            f"tenant {A} sidecar: no tenant MCP JWT: control api POST /api/tenants/{A}/mcp-token -> 503: "
            "tenant JWT signing is not configured (controlApi.tenantJwt.enabled",
            "ok: hub sidecar: tenant MCP JWT",
        )

    def test_gateway_refusing_the_jwt_fails(self):
        s = self.scenario("gcp")
        s.mcp_jwt["hub/gateway-0"] = {
            "slug": "hub",
            "mcpJwt": {
                "enabled": True,
                "expiresAt": "2026-10-30T18:00:00.000Z",
                "lastError": None,
            },
            "proxy": {
                "server": "planka",
                "status": 401,
                "code": -32001,
                "reason": "jwt-disabled",
            },
        }
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(
            c,
            "FAIL",
            "hub sidecar: the governed gateway refused the tenant MCP JWT on /mcp/planka: jwt-disabled "
            "(governedGateway.tenantJwt.enabled",
        )

    def test_proxy_that_cannot_reach_the_gateway_fails(self):
        s = self.scenario("gcp")
        s.mcp_jwt[f"spoke-{A}/gateway-0"] = {
            "slug": A,
            "mcpJwt": {
                "enabled": True,
                "expiresAt": "2026-10-30T18:00:00.000Z",
                "lastError": None,
            },
            "proxy": {
                "server": "planka",
                "status": 502,
                "code": -32011,
                "reason": "upstream timeout",
            },
        }
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(
            c,
            "FAIL",
            "the loopback JWT proxy did not reach the governed gateway on /mcp/planka: HTTP 502 upstream timeout",
        )

    def test_sidecar_that_does_not_mint_is_a_note(self):
        s = self.scenario("gcp")
        s.mcp_jwt[f"spoke-{A}/gateway-0"] = {"slug": A, "mcpJwt": {"enabled": False}}
        s.objects["pod"] = [
            p for p in s.objects["pod"] if p["metadata"]["namespace"] != "hub"
        ]
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(
            c,
            "PASS",
            f"note: tenant {A} sidecar: the sidecar does not mint tenant MCP JWTs",
            "note: hub sidecar tenant MCP JWT not tested: no Running gateway pod with a sidecar container in hub",
        )


class OldImageTest(Base):
    """Images built before A2/A3 have no identity/objects modules: those parts SKIP with the reason, never FAIL."""

    def test_identity_tokens_skip_old_sidecar_and_keep_control_api_pass(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.old_images = {(f"spoke-{A}", "gateway-0")}
                rc, c = self.run_one(s, "identity-tokens")
                self.assertEqual(rc, 0)
                self.assertStatus(
                    c,
                    "SKIP",
                    "image predates the A2/A3 contract (release sidecar@sha256:111111111111)",
                    "has no /app/src/identity.js",
                    "ok: hub control-api: objects token",
                    "ok: hub control-api: secrets token",
                )
                self.assertTrue(
                    c["summary"].startswith(
                        f"tenant {A} sidecar: image predates the A2/A3 contract"
                    )
                )
                probes = [
                    x
                    for x in s.calls
                    if x[-3:] == ["node", "--input-type=module", "-"]
                    and f"spoke-{A}" in x
                ]
                # Only the tenant MCP JWT probe, which reads the sidecar's /status and imports no image module.
                self.assertEqual(
                    len(probes),
                    s.mcp_jwt_probed.count(f"spoke-{A}/gateway-0"),
                    "no module probe is sent to an image without the modules",
                )

    def test_objects_and_secrets_isolation_skip(self):
        s = self.scenario("gcp")
        s.old_images = {
            (f"spoke-{A}", "gateway-0"),
            ("hub", "gateway-0"),
            ("platform", "control-api-0"),
        }
        rc, c = self.run_one(s, "objects-roundtrip")
        self.assertEqual(rc, 0)
        self.assertStatus(
            c,
            "SKIP",
            f"tenant {A} sidecar round trip: image predates",
            "hub sidecar round trip: image predates",
            "audit overwrite: image predates",
            "/app/src/cloud/objects/objects.js",
        )
        self.assertIn("(+2 more)", c["summary"])
        _, c2 = self.run_one(s, "secrets-isolation")
        self.assertStatus(
            c2,
            "SKIP",
            "ok: ClusterSecretStore axle-platform conditions do not admit",
            f"{A}'s sidecar identity against other tenants'",
        )

    def test_a_real_failure_still_fails_beside_a_skip(self):
        s = self.scenario("azure")
        s.old_images = {(f"spoke-{A}", "gateway-0")}
        s.identity_error["platform/control-api-0"] = "entra token: 401"
        _, c = self.run_one(s, "identity-tokens")
        self.assertStatus(c, "FAIL", "entra token: 401", "skip: tenant")


class ObjectsRoundtripTest(Base):
    def test_roundtrip_urls_and_audit(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "objects-roundtrip")
                self.assertStatus(
                    c, "PASS", "append-only overwrite (if-none-match): refused HTTP 412"
                )
                rid = s.report["runId"]
                if p == "azure":
                    self.assertEqual(
                        s.object_urls,
                        [
                            f"az://staxle/{A}-backups/conformance/{rid}.txt",
                            f"az://staxle/backups/conformance/{rid}.txt",
                        ],
                    )
                    self.assertIn("unconditional overwrite", "\n".join(c["evidence"]))
                else:
                    self.assertEqual(
                        s.object_urls,
                        [
                            f"gs://axle-test-{A}-backups/conformance/{rid}.txt",
                            f"gs://axle-test-hub-backups/conformance/{rid}.txt",
                        ],
                    )
                self.assertTrue(s.audit_url.startswith("gs://audit-hub/audit/"))

    def test_fresh_install_appends_an_audit_probe(self):
        # U17: no audit event yet; the check appends one probe event and round-trips its object.
        s = self.scenario("azure")
        s.audit_empty = True
        _, c = self.run_one(s, "objects-roundtrip")
        self.assertStatus(c, "PASS", "appended probe event to hub")
        self.assertEqual(
            [(slug, b["event"]) for slug, b in s.audit_posts],
            [("hub", "conformance.objects-probe")],
        )
        self.assertEqual(s.audit_url, "gs://audit-hub/audit/2026/10/27/probe.jsonl")
        s = self.scenario("azure")
        s.audit_empty, s.audit_probe_object = True, False
        _, c = self.run_one(s, "objects-roundtrip")
        self.assertStatus(
            c, "FAIL", "not even a probe event", "stored the event without an object"
        )

    def test_get_mismatch_fails(self):
        s = self.scenario("azure")
        s.object_fail["hub/gateway-0"] = "get"
        _, c = self.run_one(s, "objects-roundtrip")
        self.assertStatus(c, "FAIL", "hub sidecar", "get FAILED")

    def test_audit_overwrite_accepted_fails(self):
        s = self.scenario("gcp")
        s.audit_overwrite_accepted = True
        _, c = self.run_one(s, "objects-roundtrip")
        self.assertStatus(c, "FAIL", "append-only overwrite (if-none-match): ACCEPTED")


class EdgeTest(Base):
    def test_hostnames_from_fleet(self):
        s = self.scenario("gcp")
        _, c = self.run_one(s, "edge-certificates")
        self.assertStatus(
            c,
            "PASS",
            f"{A}-boards.example.test",
            "mcp.example.test",
            "HTTPRoute backends",
        )
        text = "\n".join(c["evidence"])
        self.assertNotIn("old.example.test", text)  # legacyHostnames are left out
        self.assertNotIn(
            "alb.azure.com", text
        )  # siteEdge.hostname is a CNAME target, not a served host
        self.assertNotIn(f"{A}-crm", text)  # disabled module

    def test_expiry_san_and_redirect_failures(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.tls_hosts[f"{A}.example.test"] = {
                    "ok": True,
                    "san": [f"{A}.example.test"],
                    "notAfter": "2026-10-30",
                    "daysLeft": 7.0,
                    "issuer": "x",
                    "version": "TLSv1.3",
                }
                s.tls_hosts["mcp.example.test"] = {
                    "ok": True,
                    "san": ["*.other.test"],
                    "notAfter": "2027",
                    "daysLeft": 80.0,
                    "issuer": "x",
                    "version": "TLSv1.3",
                }
                s.tls_hosts[KC] = {
                    "ok": False,
                    "error": "certificate verification failed: self-signed certificate",
                }
                s.redirects["hub-threads.example.test"] = (200, "")
                _, c = self.run_one(s, "edge-certificates")
                self.assertStatus(
                    c,
                    "FAIL",
                    "(7 days, need > 14)",
                    "does not cover the host",
                    "self-signed",
                    "no http->https redirect",
                )

    def test_wildcard_san_matches_one_label(self):
        s = self.scenario("gcp")
        s.tls_hosts[f"{A}.example.test"] = {
            "ok": True,
            "san": ["*.example.test"],
            "notAfter": "2027",
            "daysLeft": 80.0,
            "issuer": "x",
            "version": "TLSv1.3",
        }
        _, c = self.run_one(s, "edge-certificates")
        self.assertStatus(c, "PASS")

    def test_backend_without_health_check_policy(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.objects["httproute"].append(
                    {
                        "metadata": {"namespace": "platform", "name": "keycloak"},
                        "spec": {
                            "rules": [{"backendRefs": [{"name": "keycloak-http"}]}]
                        },
                    }
                )
                _, c = self.run_one(s, "edge-certificates")
                self.assertStatus(
                    c,
                    "FAIL",
                    "Service platform/keycloak-http is an HTTPRoute backend without a healthcheckpolic",
                )
                self.assertIn(
                    ["kubectl", "get", s._hcp_kind(), "-A", "-o", "json"], s.calls
                )

    def test_ngf_has_no_health_check_policy(self):
        s = self.scenario("azure")
        write_fleet(s.fleet_root, "azure", edge_flavor="ngf")
        _, c = self.run_one(s, "edge-certificates")
        self.assertStatus(
            c, "PASS", "ngf: NGINX Gateway Fabric has no HealthCheckPolicy"
        )


class KeycloakTest(Base):
    def test_realms_and_brokers(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "keycloak-brokering")
                self.assertStatus(
                    c,
                    "PASS",
                    f"client-{A}: brokers microsoft present",
                    "hub: discovery from outside",
                )
                text = "\n".join(c["evidence"])
                if p == "azure":
                    self.assertIn("(split-horizon), issuer equal", text)
                else:
                    self.assertIn("no split-horizon", text)

    def test_split_horizon_issuer_mismatch_fails_on_azure(self):
        s = self.scenario("azure")
        s.pod_issuer = "http://keycloak-http.platform.svc/realms/hub"
        _, c = self.run_one(s, "keycloak-brokering")
        self.assertStatus(c, "FAIL", "from a pod HTTP 200 issuer")

    def test_missing_broker_and_outside_issuer_mismatch(self):
        s = self.scenario("gcp")
        s.brokers[f"client-{A}"] = []
        s.issuers["hub"] = "https://wrong.example.test/realms/hub"
        _, c = self.run_one(s, "keycloak-brokering")
        self.assertStatus(
            c,
            "FAIL",
            "missing or disabled: microsoft",
            "issuer 'https://wrong.example.test/realms/hub'",
        )

    def test_login(self):
        s = self.scenario("azure")
        env = {
            "AXLE_CONFORMANCE_LOGIN_CLIENT_ID": "conformance",
            "AXLE_CONFORMANCE_LOGIN_USERNAME": "probe@example.test",
            "AXLE_CONFORMANCE_LOGIN_PASSWORD": "pw-value-123456",
        }
        _, c = self.run_one(s, "keycloak-brokering", "--login", env=env)
        self.assertStatus(c, "PASS", "--login: probe@example.test signed in to hub")
        s2 = self.scenario("gcp")
        s2.login_ok = False
        _, c2 = self.run_one(s2, "keycloak-brokering", "--login", env=env)
        self.assertStatus(c2, "FAIL", "invalid_grant")
        s3 = self.scenario("gcp")
        _, c3 = self.run_one(s3, "keycloak-brokering", "--login")
        self.assertStatus(c3, "PASS", "no test user declared")


class LitellmTest(Base):
    def test_completion_per_alias_with_tenant_key(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "litellm-probe-gate")
                self.assertStatus(
                    c,
                    "PASS",
                    f"default ({'azure' if p == 'azure' else 'vertex_ai'}): completion with the {A} key",
                )
                models = [
                    b["model"]
                    for m, u, h, b in s.requests
                    if u.endswith("/v1/chat/completions")
                ]
                self.assertEqual(
                    models, ["default", "simple"]
                )  # the embedding alias is not chatted
                pf = [x for x in s.calls if "port-forward" in x]
                self.assertEqual(
                    pf[0][:5],
                    ["kubectl", "-n", "platform", "port-forward", "svc/llm-proxy"],
                )

    def test_non_azure_provider_fails_on_azure(self):
        s = self.scenario("azure")
        s.models[1] = {"name": "simple", "provider": "anthropic"}
        s.spend["groups"].append(dict(s.spend["groups"][0], model="simple"))
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(
            c,
            "FAIL",
            "simple is served by provider anthropic, not Azure",
            "not Azure: anthropic",
        )

    def test_a_200_is_judged_by_its_body(self):
        s = self.scenario("gcp")
        s.allowlist = ["default", "simple", "reasoning", "broken", "stream"]
        s.models += [
            {"name": n, "provider": "vertex_ai"}
            for n in ("reasoning", "broken", "stream")
        ]
        s.completion_body = {
            "reasoning": json.dumps(
                {
                    "choices": [
                        {"message": {"content": None}, "finish_reason": "length"}
                    ],
                    "usage": {"total_tokens": 32},
                }
            ).encode(),
            "broken": json.dumps(
                {"error": {"message": "Vertex quota exceeded"}}
            ).encode(),
            "stream": b'data: {"choices":[]}\n\ndata: [DONE]\n',
        }
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(
            c,
            "FAIL",
            "ok: reasoning (vertex_ai): completion with the example-tenant key, HTTP 200, 32 tokens, empty text (finish_reason length)",
            "FAIL: broken (vertex_ai): HTTP 200 with an error body: Vertex quota exceeded",
            "FAIL: stream (vertex_ai): HTTP 200 but the body is not a JSON completion (text/event-stream: 'data:",
        )
        self.assertEqual(s.completion_max_tokens, 32)

    def test_not_ready_and_refused_completion(self):
        s = self.scenario("gcp")
        s.llm_health = {"ready": False, "live": True, "readiness": {"httpStatus": 503}}
        s.completion_status = {"simple": 400}
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(
            c, "FAIL", "ready False", "simple (vertex_ai): HTTP 400 model_error"
        )


class AzureCatalogTest(Base):
    """The probe gate on the Azure fleet catalog (plan unit A10): request by model_info.mode, the router by its tiers."""

    CATALOG = """proxy_config:
  model_list:
    - model_name: default
      litellm_params: {model: azure/gpt-6-sol}
      model_info: {mode: chat}
    - model_name: leaf
      litellm_params: {model: azure/gpt-5.6-luna}
      model_info: {mode: chat}
    - model_name: text-embedding-3-large
      litellm_params: {model: azure/text-embedding-3-large}
      model_info: {mode: embedding}
    - model_name: rerank
      litellm_params: {model: azure_ai/cohere-rerank-v4-fast}
      model_info: {mode: rerank}
    - model_name: transcribe
      litellm_params: {model: azure/gpt-4o-transcribe}
      model_info: {mode: audio_transcription}
    - model_name: auto
      litellm_params:
        model: auto_router/complexity_router
        complexity_router_config: {tiers: {SIMPLE: leaf, MEDIUM: default, COMPLEX: default}}
      model_info: {mode: chat}
"""

    def azure(self):
        s = self.scenario("azure")
        os.makedirs(os.path.join(s.fleet_root, "llm"), exist_ok=True)
        with open(os.path.join(s.fleet_root, "llm/models.yaml"), "w") as f:
            f.write(self.CATALOG)
        s.models = [
            {"name": "default", "provider": "azure", "upstream": "azure/gpt-5-mini"},
            {"name": "leaf", "provider": "azure", "upstream": "azure/gpt-5.6-luna"},
            {"name": "text-embedding-3-large", "provider": "azure"},
            {"name": "rerank", "provider": "azure_ai"},
            {"name": "transcribe", "provider": "azure"},
            {"name": "auto", "provider": "auto_router"},
        ]
        s.allowlist = [
            "default",
            "leaf",
            "text-embedding-3-large",
            "rerank",
            "transcribe",
            "auto",
        ]
        return s

    def test_modes_and_router(self):
        s = self.azure()
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(
            c,
            "PASS",
            "text-embedding-3-large (azure): embedding of 1536 dimensions",
            "rerank (azure_ai): 1 rerank scores",
            "transcribe (azure): audio_transcription not called",
            "auto (azure): completion",
        )
        chat = [
            b["model"]
            for m, u, h, b in s.requests
            if u.endswith("/v1/chat/completions")
        ]
        self.assertEqual(chat, ["default", "leaf", "auto"])
        emb = [b for m, u, h, b in s.requests if u.endswith("/v1/embeddings")]
        self.assertEqual(emb[0]["dimensions"], 1536)

    def test_spend_on_the_router_counts_as_its_tiers(self):
        # U17: spend logged under the router alias `auto` is served by its tiers (Azure), not by "auto_router".
        s = self.azure()
        s.spend["groups"].append(dict(s.spend["groups"][0], model="auto"))
        _, c = self.run_one(s, "spend-report")
        self.assertStatus(c, "PASS", "providers: azure")
        self.assertNotIn("auto_router", "\n".join(c["evidence"]))

    def test_probe_gate_spend_line_reads_routers_and_the_remainder(self):
        # U17: the probe gate's spend line counted 'auto' as auto_router and '(all)' as unknown.
        s = self.azure()
        s.spend["groups"] += [
            dict(s.spend["groups"][0], model="auto"),
            dict(s.spend["groups"][0], model="(all)"),
        ]
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(c, "PASS", "spend report (24h) providers: azure")

    def test_wrong_embedding_width_fails(self):
        s = self.azure()
        s.embed_dims = 3072
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(
            c,
            "FAIL",
            "text-embedding-3-large (azure): 3072 dimensions, rag-api needs 1536",
        )

    def test_router_over_a_non_azure_tier_fails(self):
        s = self.azure()
        s.models[1] = {"name": "leaf", "provider": "fireworks_ai"}
        _, c = self.run_one(s, "litellm-probe-gate")
        self.assertStatus(
            c, "FAIL", "auto is served by provider azure+fireworks_ai, not Azure"
        )


class OperatorPrincipalTest(Base):
    def test_accepts_the_operator_token(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "operator-principal")
                self.assertStatus(
                    c, "PASS", "operator token accepted", "audience control-api"
                )
                self.assertTrue(
                    any(
                        u.endswith("/api/tenants")
                        and h["authorization"] == f"Bearer {OPERATOR_TOKEN}"
                        for m, u, h, b in s.requests
                    )
                )

    def test_exchanged_token_audience_does_not_require_browser_audience(self):
        for provider in PROVIDERS:
            with self.subTest(provider=provider):
                s = self.scenario(provider)
                docs = write_fleet(s.fleet_root, provider)
                docs["hub/values.yaml"]["controlApi"]["operator"]["audience"] = [
                    "control-api"
                ]
                with open(
                    os.path.join(s.fleet_root, "hub/values.yaml"), "w", encoding="utf-8"
                ) as fh:
                    fh.write(to_yaml(docs["hub/values.yaml"]))
                _, c = self.run_one(s, "operator-principal")
                self.assertStatus(
                    c, "PASS", "operator token accepted", "audience control-api"
                )

    def test_browser_or_unrelated_audience_cannot_replace_backend_audience(self):
        for provider in PROVIDERS:
            for audience in (["mcp-axle"], ["another-service"], []):
                with self.subTest(provider=provider, audience=audience):
                    s = self.scenario(provider)
                    docs = write_fleet(s.fleet_root, provider)
                    docs["hub/values.yaml"]["controlApi"]["operator"]["audience"] = (
                        audience
                    )
                    with open(
                        os.path.join(s.fleet_root, "hub/values.yaml"),
                        "w",
                        encoding="utf-8",
                    ) as fh:
                        fh.write(to_yaml(docs["hub/values.yaml"]))
                    _, c = self.run_one(s, "operator-principal")
                    self.assertStatus(c, "FAIL", "missing control-api")

    def test_missing_operator_block_fails_before_the_probe(self):
        s = self.scenario("azure")
        write_fleet(s.fleet_root, "azure")
        path = os.path.join(s.fleet_root, "hub/values.yaml")
        with open(path, encoding="utf-8") as fh:
            text = fh.read().replace("enabled: true", "enabled: false", 1)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        _, c = self.run_one(s, "operator-principal")
        self.assertStatus(
            c, "FAIL", "controlApi.operator.enabled is not true", "401 invalid token"
        )

    def test_bare_401_names_the_missing_issuer(self):
        s = self.scenario("azure")
        s.operator_probe = (401, {"error": "invalid token"})
        _, c = self.run_one(s, "operator-principal")
        self.assertStatus(
            c,
            "FAIL",
            "401 invalid token with no reason",
            "OIDC_ISSUERS unset",
            "A 403 would mean",
        )

    def test_audience_401_is_not_a_missing_group(self):
        s = self.scenario("gcp")
        s.operator_probe = (401, {"error": "invalid token: audience not accepted"})
        _, c = self.run_one(s, "operator-principal")
        self.assertStatus(c, "FAIL", "audience not accepted", "missing group is 403")

    def test_403_names_the_entra_group(self):
        s = self.scenario("azure")
        s.operator_probe = (403, {"error": "human principal is in no hub-admin group"})
        _, c = self.run_one(s, "operator-principal")
        self.assertStatus(
            c,
            "FAIL",
            "403 human principal is in no hub-admin group",
            "axle-hub-admins",
            "not 401",
        )

    def test_without_a_token_skips_the_live_probe_when_values_are_good(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "operator-principal", env={"AXLE_OPERATOR_TOKEN": ""})
        self.assertStatus(
            c, "SKIP", "live probe needs an operator token", "axle-hub-admins"
        )
        self.assertFalse(any(u.endswith("/api/tenants") for m, u, h, b in s.requests))

    def test_github_actions_ignores_the_token(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "operator-principal", env={"GITHUB_ACTIONS": "true"})
        self.assertStatus(
            c, "SKIP", "live probe needs an operator token", "ignored in GitHub Actions"
        )

    def test_teams_mention_router_and_missing_chat_tools_fail(self):
        s = self.scenario("azure")
        write_fleet(s.fleet_root, "azure", chat_provider="teams")
        path = os.path.join(s.fleet_root, "hub/values.yaml")
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        text = text.replace(
            "mentionRouter:\n  enabled: false", "mentionRouter:\n  enabled: true", 1
        )
        text = text.replace(
            "tools:\n        enabled: true", "tools:\n        enabled: false", 1
        )
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        _, c = self.run_one(s, "operator-principal")
        self.assertStatus(
            c, "FAIL", "mentionRouter.enabled is true", "tools.enabled is not true"
        )

    def test_controller_off_is_a_note_not_a_failure(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "operator-principal")
        self.assertStatus(c, "PASS", "runners_list returns 503", "recorded choice")


class HubConversationTest(Base):
    def test_hub_and_tenant_turns(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "hub-conversation")
                self.assertStatus(
                    c,
                    "PASS",
                    "hub main: reply in the audit",
                    f"tenant {A} main: reply present on the mattermost thread",
                )
                self.assertEqual([b.get("slug") for b in s.conversations], [None, A])
                self.assertTrue(
                    all(
                        b["persona"] == "main"
                        and "This is a test, not a request" in b["message"]
                        for b in s.conversations
                    )
                )
                convs = [
                    h for m, u, h, b in s.requests if u.endswith("/api/conversations")
                ]
                self.assertTrue(
                    all(h["authorization"] == f"Bearer {OPERATOR_TOKEN}" for h in convs)
                )

    def test_without_operator_token_skips(self):
        s = self.scenario("gcp")
        _, c = self.run_one(s, "hub-conversation", env={"AXLE_OPERATOR_TOKEN": ""})
        self.assertEqual(c["status"], "SKIP")
        self.assertEqual(
            c["summary"],
            "needs an operator token: run the spoke-acceptance skill from a hub-admin session or pass AXLE_OPERATOR_TOKEN",
        )
        self.assertFalse(
            any(u.endswith("/api/conversations") for m, u, h, b in s.requests)
        )

    def test_operator_token_is_ignored_in_github_actions(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "hub-conversation", env={"GITHUB_ACTIONS": "true"})
        self.assertStatus(
            c, "SKIP", "needs an operator token", "ignored in GitHub Actions"
        )
        self.assertFalse(
            any(u.endswith("/api/conversations") for m, u, h, b in s.requests)
        )

    def test_report_says_a_person_runs_it(self):
        s = self.scenario("gcp")
        s.run_main("--check", "hub-conversation", env={"AXLE_OPERATOR_TOKEN": ""})
        self.assertEqual(len(s.report["notes"]), 1)
        self.assertIn(
            "hub-conversation is the check a person runs", s.report["notes"][0]
        )
        with open(os.path.join(s.report_dir, "report.md"), encoding="utf-8") as fh:
            self.assertIn("> hub-conversation is the check a person runs", fh.read())
        s.run_main("--profile", "weekly", "--check", "secrets-synced")
        self.assertEqual(s.report["notes"], [])

    def test_chat_provider_none_skips(self):
        s = self.scenario("azure")
        write_fleet(s.fleet_root, "azure", chat_provider="none")
        _, c = self.run_one(s, "hub-conversation")
        self.assertStatus(c, "SKIP", "controlApi.chat.provider is none")

    def test_wrong_reply_missing_thread_reply_and_failed_directive(self):
        s = self.scenario("azure")
        s.conversation_reply = "something else"
        _, c = self.run_one(s, "hub-conversation")
        self.assertStatus(c, "FAIL", "reply without the marker: 'something else'")
        s2 = self.scenario("gcp")
        s2.thread_has_reply = False
        _, c2 = self.run_one(s2, "hub-conversation")
        self.assertStatus(c2, "FAIL", "reply NOT present on the mattermost thread")
        s3 = self.scenario("gcp")
        s3.directive_event = "directive.failed"
        _, c3 = self.run_one(s3, "hub-conversation")
        self.assertStatus(c3, "FAIL", "directive.failed")

    def test_no_reply_within_time_box(self):
        s = self.scenario("gcp")
        s.directive_event = "never"
        _, c = self.run_one(s, "hub-conversation")
        self.assertStatus(c, "FAIL", "no directive.done within the time box")


class BackupRestoreTest(Base):
    def test_backup_then_verify_only_from_live_job(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.objects["job"].append(
                    {
                        "metadata": {
                            "namespace": f"spoke-{A}",
                            "name": "module-planka-backup",
                            "labels": {"axle.dev/hook": "backup"},
                        },
                        "spec": {"template": s.hook_template},
                    }
                )
                _, c = self.run_one(s, "backup-restore")
                self.assertStatus(
                    c,
                    "PASS",
                    "live Job",
                    "sha256 sidecar matches",
                    "plain dump lists 120 entries",
                    "is a --drills step",
                )
                jobs = {
                    j["metadata"]["name"]: j
                    for j in s.objects["job"]
                    if j["metadata"]["name"].startswith("conformance-")
                }
                self.assertEqual(
                    sorted(n.split("-")[1] for n in jobs), ["backup", "verify"]
                )
                tpl_labels = next(iter(jobs.values()))["spec"]["template"]["metadata"][
                    "labels"
                ]
                self.assertNotIn("controller-uid", tpl_labels)
                self.assertFalse(any(x[:2] == ["helm", "template"] for x in s.calls))

    def test_rendered_with_helm_when_the_hook_job_expired(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(c, "PASS", "rendered with helm")
        helm = next(x for x in s.calls if x[:2] == ["helm", "template"])
        self.assertIn("oci://axlecr.azurecr.io/axle/charts/module-planka", helm)
        self.assertIn("templates/hook-backup.yaml", helm)
        self.assertEqual(helm[2], "module-planka")
        # $fleet valueFiles come from the --fleet checkout (a missing one is ignored, as the Application asks), then the
        # inline values, then the parameters: Argo's precedence
        files = [helm[i + 1] for i, x in enumerate(helm) if x == "-f"]
        self.assertEqual(
            files[0], os.path.join(s.fleet_root, "spokes", A, "values.yaml")
        )
        self.assertTrue(files[1].endswith("values.yaml") and files[1] != files[0])
        self.assertNotIn("absent.yaml", " ".join(helm))
        self.assertEqual(helm[-2:], ["--set", f"tenant.slug={A}"])
        self.assertIn(
            f"valueFiles spokes/{A}/values.yaml from --fleet (the Application tracks https://github.com/example/fleet.git@main)",
            "\n".join(c["evidence"]),
        )

    def test_private_chart_registry_login_with_the_provider_token(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.helm_private = True
                _, c = self.run_one(s, "backup-restore")
                self.assertStatus(
                    c,
                    "PASS",
                    f"helm logged in to {'axlecr.azurecr.io' if p == 'azure' else 'europe-docker.pkg.dev'} with the {p} token",
                )
                login = next(
                    x for x in s.calls if x[:3] == ["helm", "registry", "login"]
                )
                self.assertEqual(
                    login[-3:],
                    [
                        "--username",
                        "00000000-0000-0000-0000-000000000000"
                        if p == "azure"
                        else "oauth2accesstoken",
                        "--password-stdin",
                    ],
                )
                self.assertFalse(
                    any(REGISTRY_TOKEN in " ".join(x) for x in s.calls),
                    "the registry token is never in argv",
                )
                self.assertEqual(s.helm_logins, {}, "logged out after the render")
                cfg = s.helm_logouts[0]
                self.assertFalse(
                    os.path.exists(os.path.dirname(cfg)),
                    "the throwaway registry config is deleted",
                )
                if p == "azure":
                    self.assertEqual(s.acr_login_name, "axlecr")
                with open(
                    os.path.join(s.report_dir, "run.log"), encoding="utf-8"
                ) as fh:
                    self.assertNotIn(REGISTRY_TOKEN, fh.read())

    def test_private_chart_registry_without_a_token_skips(self):
        s = self.scenario("gcp")
        s.helm_private = True
        s.registry_token_ok = False
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(
            c,
            "SKIP",
            "no live module-planka-backup Job in spoke-example-tenant (it expires 24 h after the module sync)",
            "refused helm: no gcp registry token",
        )
        self.assertFalse(
            any(
                j["metadata"]["name"].startswith("conformance-")
                for j in s.objects["job"]
            )
        )

    def test_live_hook_job_needs_no_helm(self):
        s = self.scenario("gcp")
        s.helm_private = True
        s.binaries.discard("helm")
        s.objects["job"].append(
            {
                "metadata": {
                    "namespace": f"spoke-{A}",
                    "name": "module-planka-backup",
                    "labels": {"axle.dev/hook": "backup"},
                },
                "spec": {"template": s.hook_template},
            }
        )
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(c, "PASS", "live Job")

    def test_a_broken_chart_render_still_fails(self):
        s = self.scenario("azure")
        s.helm_broken = True
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(c, "FAIL", "backup.bucket is required")

    def test_unresolvable_value_files_skip(self):
        for mutate, needle in (
            (lambda h: h.update(valueFiles=["$other/x.yaml"]), "names ref 'other'"),
            (
                lambda h: h.update(ignoreMissingValueFiles=False),
                "absent.yaml is not in the fleet checkout",
            ),
            (
                lambda h: h.update(valueFiles=["values-prod.yaml"]),
                "relative to the chart repository",
            ),
            (
                lambda h: h.update(valueFiles=["$fleet/../../etc/passwd"]),
                "leaves the fleet checkout",
            ),
        ):
            with self.subTest(needle=needle):
                s = self.scenario("gcp")
                mutate(s.objects["application"][0]["spec"]["sources"][0]["helm"])
                _, c = self.run_one(s, "backup-restore")
                self.assertStatus(c, "SKIP", needle)

    def test_chart_older_than_the_conformance_release_skips(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.objects["configmap"][0]["data"] = {
                    "restore.sh": "old script",
                    "backup.sh": "old backup",
                }
                rc, c = self.run_one(s, "backup-restore")
                self.assertEqual(rc, 0)
                self.assertStatus(
                    c,
                    "SKIP",
                    "ok: backup gs://b/planka/pre-upgrade-x.sql.gz (2048 bytes, 42 tables",
                )
                self.assertEqual(
                    c["summary"],
                    "module chart predates the conformance release (module-planka@1.2.3): the deployed hooks lack "
                    "restore.sh --verify-only and the backup.sh .sha256 sidecar; the restore is not verified",
                )
                self.assertFalse(
                    any(
                        j["metadata"]["name"].startswith("conformance-verify")
                        for j in s.objects["job"]
                    ),
                    "the old restore.sh never runs",
                )

    def test_sidecar_alone_missing_also_skips(self):
        s = self.scenario("gcp")
        s.objects["configmap"][0]["data"]["backup.sh"] = "old backup"
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(
            c, "SKIP", "the deployed hooks lack the backup.sh .sha256 sidecar"
        )

    def test_verify_failure_on_a_current_chart_still_fails(self):
        s = self.scenario("azure")
        s.job_outcomes["verify"] = (
            False,
            ["[module-restore] ERROR: sha256 of gs://b/x is aa, its .sha256 says bb"],
        )
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(
            c, "FAIL", "restore.sh --verify-only failed", "its .sha256 says bb"
        )

    def test_checksum_mismatch_and_failed_backup(self):
        s = self.scenario("gcp")
        s.job_outcomes["verify"] = (
            True,
            [
                json.dumps(
                    {
                        "verified": True,
                        "sha256": "cd" * 32,
                        "format": "plain",
                        "entries": 3,
                    }
                )
            ],
        )
        _, c = self.run_one(s, "backup-restore")
        self.assertStatus(c, "FAIL", "verify-only read sha256 cdcdcdcdcdcd")
        s2 = self.scenario("azure")
        s2.job_outcomes["backup"] = (False, ["[module-backup] ERROR: upload failed"])
        _, c2 = self.run_one(s2, "backup-restore")
        self.assertStatus(c2, "FAIL", "backup Job failed", "upload failed")

    def test_drills_restore_into_scratch_database(self):
        s = self.scenario("azure")
        _, c = self.run_one(s, "backup-restore", "--drills")
        self.assertStatus(
            c,
            "PASS",
            "--drills: restored into planka_conf_x (42 tables, backup had 42)",
        )
        job = next(
            j
            for j in s.objects["job"]
            if j["metadata"]["name"].startswith("conformance-restore-")
        )
        script = job["spec"]["template"]["spec"]["containers"][0]["command"][2]
        self.assertIn('scratch="${orig}_conf_', script)
        self.assertIn('[ "$scratch" != "$orig" ] || exit 3', script)
        self.assertIn("DROP DATABASE", script)

    def test_no_planka_tenant_skips(self):
        s = self.scenario("gcp")
        _, c = self.run_one(s, "backup-restore", tenants=())
        self.assertEqual(c["status"], "PASS")  # the canary has planka
        os.remove(os.path.join(s.fleet_root, "spokes", A, "modules.yaml"))
        _, c2 = self.run_one(s, "backup-restore")
        self.assertStatus(c2, "SKIP", "planka module enabled")


class SpendReportTest(Base):
    def test_shape_tenants_providers(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                _, c = self.run_one(s, "spend-report")
                self.assertStatus(
                    c,
                    "PASS",
                    "24h window (aggregate): 2 tenants, 2 groups, shape v1",
                    "roster tenants in the report: 2/2",
                )
                # the upstream id without its provider prefix maps through the catalog
                self.assertNotIn("without a catalog provider", "\n".join(c["evidence"]))

    def test_missing_field_missing_tenant_foreign_provider(self):
        s = self.scenario("azure")
        del s.spend["groups"][0]["keyAlias"]
        s.spend["tenants"] = s.spend["tenants"][:1]
        s.models[0] = {"name": "default", "provider": "openai"}
        _, c = self.run_one(s, "spend-report")
        self.assertStatus(
            c,
            "FAIL",
            "groups: 1 of 2 missing or mistyped keyAlias (str) (first: 0)",
            f"missing {B}",
            "not Azure: openai",
            "models without a catalog provider: gpt-5-mini",
        )

    def test_remainder_without_a_model_is_not_a_provider(self):
        # U17: the aggregate's '(all)' remainder row has no model, so no provider; it is noted, not failed.
        s = self.scenario("azure")
        s.spend["groups"].append(dict(s.spend["groups"][0], model="(all)"))
        _, c = self.run_one(s, "spend-report")
        self.assertStatus(c, "PASS", "without a per-model breakdown ((all))")
        self.assertNotIn("unknown", c["summary"])

    def test_gcp_providers_are_information(self):
        s = self.scenario("gcp")
        s.models[0] = {"name": "default", "provider": "anthropic"}
        _, c = self.run_one(s, "spend-report")
        self.assertStatus(c, "PASS", "providers: anthropic")

    def test_failed_unmapped_attempt_is_not_a_provider_violation(self):
        s = self.scenario("azure")
        s.spend["groups"].append(
            {
                "tenant": A,
                "keyAlias": f"tenant-{A}",
                "model": "rerank",
                "persona": "unattributed",
                "spendUsd": 0,
                "requests": 1,
                "tokens": 0,
                "failedRequests": 1,
                "successfulRequests": 0,
            }
        )
        _, c = self.run_one(s, "spend-report")
        self.assertStatus(
            c, "PASS", "failed unmapped attempts with no spend and no tokens"
        )
        self.assertNotIn("not Azure: unknown", "\n".join(c["evidence"]))

    def test_successful_unknown_provider_still_fails(self):
        s = self.scenario("azure")
        s.spend["groups"].append(
            {
                "tenant": A,
                "keyAlias": f"tenant-{A}",
                "model": "rerank",
                "persona": "unattributed",
                "spendUsd": 0,
                "requests": 1,
                "tokens": 0,
                "failedRequests": 0,
                "successfulRequests": 1,
            }
        )
        _, c = self.run_one(s, "spend-report")
        self.assertStatus(c, "FAIL", "not Azure: unknown")


class ReleasePinsTest(Base):
    def test_drift_and_foreign_registry(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                reg = registry(p)
                s.objects["pod"].append(
                    pod(
                        f"spoke-{B}",
                        "drift-0",
                        {},
                        ["gateway"],
                        {"gateway": f"{reg}/gateway@{D2}"},
                        {"gateway": D2},
                    )
                )
                s.objects["pod"].append(
                    pod(
                        "platform",
                        "stray-0",
                        {},
                        ["x"],
                        {"x": "docker.io/library/nginx:1.27"},
                    )
                )
                _, c = self.run_one(s, "release-pins")
                self.assertStatus(
                    c,
                    "FAIL",
                    f"spoke-{B}/drift-0:gateway runs {reg}/gateway@sha256:2222",
                    "platform/stray-0:x image docker.io/library/nginx is not under allowedRegistries",
                )

    def test_no_pins_skips(self):
        s = self.scenario("gcp")
        for rel in (
            "hub/values.yaml",
            "hub/agents-values.yaml",
            f"spokes/{A}/values.yaml",
            f"spokes/{B}/values.yaml",
        ):
            with open(os.path.join(s.fleet_root, rel), "w") as fh:
                fh.write("slug: hub\n" if "agents" in rel else "domain: example.test\n")
        _, c = self.run_one(s, "release-pins")
        self.assertStatus(c, "SKIP", "pins no image by digest")


class SecretsSyncedTest(Base):
    def test_not_ready(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.objects["externalsecret"].append(
                    {
                        "metadata": {"namespace": f"spoke-{B}", "name": "llm"},
                        "status": {
                            "conditions": [
                                {
                                    "type": "Ready",
                                    "status": "False",
                                    "reason": "SecretSyncedError",
                                    "message": "could not get secret data from provider",
                                }
                            ]
                        },
                    }
                )
                _, c = self.run_one(s, "secrets-synced")
                self.assertStatus(
                    c,
                    "FAIL",
                    f"externalsecret spoke-{B}/llm: SecretSyncedError could not get secret data",
                )

    def test_secret_deleted_is_not_a_silent_ready(self):
        s = self.scenario("azure")
        s.objects["externalsecret"].append(
            {
                "metadata": {"namespace": "platform", "name": "optional-key"},
                "status": {
                    "conditions": [
                        {"type": "Ready", "status": "True", "reason": "SecretDeleted"}
                    ]
                },
            }
        )
        _, noted = self.run_one(s, "secrets-synced")
        self.assertStatus(noted, "PASS", "credential absent, integration not proven")
        s.objects["externalsecret"].append(
            {
                "metadata": {
                    "namespace": "platform",
                    "name": "hub-sharepoint",
                    "labels": {"axle.dev/credential-required": "true"},
                },
                "status": {
                    "conditions": [
                        {"type": "Ready", "status": "True", "reason": "SecretDeleted"}
                    ]
                },
            }
        )
        _, required = self.run_one(s, "secrets-synced")
        self.assertStatus(
            required,
            "FAIL",
            "hub-sharepoint: SecretDeleted; required credential is absent",
        )


class TenantAcceptanceTest(Base):
    def test_sections_folded_in(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                s.test_spoke_rows.append(("LiteLLM tenant key", "FAIL", "HTTP 401"))
                _, c = self.run_one(s, "tenant-acceptance")
                self.assertStatus(
                    c,
                    "FAIL",
                    f"{A} LiteLLM tenant key: HTTP 401",
                    "PASS 1, FAIL 1, SKIP 1",
                )
                call = next(x for x in s.calls if x[0] == "bash")
                self.assertEqual(
                    call[2:9],
                    [
                        A,
                        "--provider",
                        p,
                        "--fleet-dir",
                        s.fleet_root,
                        "--skip-recall",
                        "--report",
                    ],
                )
                self.assertEqual(s.test_spoke_env["AXLE_CLOUD_PROVIDER"], p)
                if p == "azure":
                    self.assertEqual(s.test_spoke_env["AXLE_AZURE_PREFIX"], "axt")

    def test_defaults_to_the_roster_canary(self):
        s = self.scenario("gcp")
        _, c = self.run_one(s, "tenant-acceptance", tenants=())
        self.assertStatus(c, "PASS", f"{A}: test-spoke.sh PASS 1")
        self.assertEqual(next(x for x in s.calls if x[0] == "bash")[2], A)


if __name__ == "__main__":
    unittest.main()


class AxleMcpTest(Base):
    def test_served_passes_on_both_providers(self):
        for provider in PROVIDERS:
            s = self.scenario(provider)
            rc, c = self.run_one(s, "axle-mcp")
            self.assertEqual(rc, 0)
            self.assertStatus(
                c,
                "PASS",
                "resource https://mcp.example.test/mcp",
                f"authorization server https://{KC}/realms/hub",
                "401, WWW-Authenticate",
            )

    def test_not_served_fails(self):
        s = self.scenario("azure")
        s.mcp_served = False
        rc, c = self.run_one(s, "axle-mcp")
        self.assertNotEqual(rc, 0)
        self.assertStatus(c, "FAIL", "answered 404", "not served on this host")

    def test_hub_without_the_server_skips(self):
        s = self.scenario("azure")
        hub = os.path.join(s.fleet_root, "hub", "values.yaml")
        with open(hub, encoding="utf-8") as fh:
            text = fh.read()
        with open(hub, "w", encoding="utf-8") as fh:
            fh.write(
                text.replace(
                    "mcpAxle:\n  enabled: true\n", "mcpAxle:\n  enabled: false\n", 1
                )
            )
        rc, c = self.run_one(s, "axle-mcp")
        self.assertEqual(rc, 0)
        self.assertStatus(c, "SKIP", "mcpAxle.enabled is not true")


class GatewaySigningTest(Base):
    """#1210: on Azure the governed gateway started with "signing":false and every MCP server with
    verifyingGatewaySignature:false, so the servers trusted unsigned tenant headers behind NetworkPolicy alone."""

    def test_signing_gateway_and_verifying_servers_pass(self):
        for p in PROVIDERS:
            with self.subTest(provider=p):
                s = self.scenario(p)
                rc, c = self.run_one(s, "gateway-signing")
                self.assertEqual(rc, 0)
                self.assertStatus(
                    c,
                    "PASS",
                    'started with "signing":true',
                    "mcp-planka: verifyingGatewaySignature:true",
                    "mcp-outlook: verifyingGatewaySignature:true",
                    "2 MCP server(s) verify",
                )

    def test_a_server_started_without_verification_fails(self):
        s = self.scenario("azure")
        s.deploy_logs["mcp-outlook"] = (
            '{"type":"mcp.start","server":"outlook","verifyingGatewaySignature":false}\n'
        )
        rc, c = self.run_one(s, "gateway-signing")
        self.assertEqual(rc, 1)
        self.assertStatus(
            c,
            "FAIL",
            "mcp-outlook: verifyingGatewaySignature:false",
            "publicKeyFromStore",
            "MCP servers trusting unsigned tenant headers: mcp-outlook",
        )
        self.assertNotIn(
            "mcp-planka: verifyingGatewaySignature:false", "\n".join(c["evidence"])
        )

    def test_the_azure_hub_before_the_fix_fails(self):
        # EC 2026-10-30: no signing key mounted, no public key mounted, both startup lines false.
        s = self.scenario("azure")
        for d in s.objects["deployment"]:
            d["spec"]["template"]["spec"]["containers"][0]["env"] = [
                {"name": "PORT", "value": "8080"}
            ]
        s.deploy_logs["governed-gateway"] = (
            '{"type":"axle.gateway","level":"info","msg":"listening","signing":false}\n'
        )
        for n in ("planka", "outlook"):
            s.deploy_logs[f"mcp-{n}"] = (
                f'{{"type":"mcp.start","server":"{n}","verifyingGatewaySignature":false}}\n'
            )
        rc, c = self.run_one(s, "gateway-signing")
        self.assertEqual(rc, 1)
        self.assertStatus(
            c,
            "FAIL",
            "no SIGNING_KEY_FILE",
            'started with "signing":false',
            "not mounted (no AXLE_TENANT_PUBLIC_KEY_FILE)",
            "mcp-outlook, mcp-planka",
        )

    def test_rotated_logs_fall_back_to_the_spec(self):
        s = self.scenario("gcp")
        s.deploy_logs = {}
        rc, c = self.run_one(s, "gateway-signing")
        self.assertEqual(rc, 0)
        self.assertStatus(
            c,
            "PASS",
            "no startup line",
            "mcp-planka: public key mounted (no start line",
        )
        s = self.scenario("gcp")
        s.deploy_logs = {}
        s.objects["deployment"][1]["spec"]["template"]["spec"]["containers"][0][
            "env"
        ] = []
        rc, c = self.run_one(s, "gateway-signing")
        self.assertStatus(
            c, "FAIL", "mcp-planka: verifyingGatewaySignature:(no start line)"
        )

    def test_no_governed_gateway_skips(self):
        s = self.scenario("gcp")
        s.objects["deployment"] = []
        rc, c = self.run_one(s, "gateway-signing")
        self.assertEqual(rc, 0)
        self.assertStatus(c, "SKIP", "no governed-gateway Deployment")
