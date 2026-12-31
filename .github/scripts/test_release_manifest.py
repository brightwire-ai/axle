"""Unit tests for release_manifest.py (plan unit A6). python3 -m unittest discover -s .github/scripts -p 'test_release_manifest.py'"""

import contextlib
import io
import json
import os
import sys
import tempfile
from pathlib import Path
from unittest import TestCase, main, mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import provenance  # noqa: E402
import release_manifest as rm  # noqa: E402

try:
    import jsonschema  # noqa: F401

    HAVE_JSONSCHEMA = True
except ImportError:
    HAVE_JSONSCHEMA = False

DIST = "ghcr.io/example-org/axle"
SRC = "us-docker.pkg.dev/example-project/axle-images"
REV = "2" * 40
D1, D2, D3 = ("sha256:" + c * 64 for c in "abc")
ENV = {
    "GITHUB_SHA": "1" * 40,
    "GITHUB_REPOSITORY": "example-org/axle",
    "GITHUB_RUN_ID": "42",
    "GITHUB_RUN_ATTEMPT": "1",
    "GITHUB_SERVER_URL": "https://github.com",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_WORKFLOW_REF": "example-org/axle/.github/workflows/build-images.yml@refs/heads/main",
}
BUNDLE = {"signature": "d", "provenance": "e", "sbom": "f"}


def run(*argv):
    buf = io.StringIO()
    with mock.patch.dict(os.environ, ENV), contextlib.redirect_stdout(buf):
        rm.main(list(argv))
    return json.loads(buf.getvalue())


class ReleaseManifest(TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.n = 0

    def write(self, doc):
        self.n += 1
        p = self.tmp / f"{self.n}.json"
        p.write_text(json.dumps(doc))
        return str(p)

    def refs(self, repo, kinds=("signature", "provenance", "sbom")):
        """What sigstore_refs.sh prints for repo: one referrer manifest digest per bundle kind."""
        return self.write({k: f"{repo}@sha256:{BUNDLE[k] * 64}" for k in kinds})

    def image(self, name, d, *extra):
        return run(
            "image",
            "--name",
            name,
            "--digest",
            d,
            "--registry",
            DIST,
            "--refs",
            self.refs(f"{DIST}/{name}"),
            *extra,
        )

    def test_image_fragment_names_the_referrers(self):
        f = run(
            "image",
            "--name",
            "control-api",
            "--digest",
            D1,
            "--registry",
            DIST + "/",
            "--tag",
            "dev-abc1234",
            "--service",
            "control-api",
            "--refs",
            self.refs(f"{DIST}/control-api"),
        )
        e = f["entry"]
        self.assertEqual(f["kind"], "images")
        self.assertEqual(e["repository"], f"{DIST}/control-api")
        self.assertEqual(e["signature"], f"{DIST}/control-api@sha256:{'d' * 64}")
        self.assertEqual(
            e["provenance"],
            {"predicateType": rm.SLSA, "ref": f"{DIST}/control-api@sha256:{'e' * 64}"},
        )
        self.assertEqual(
            e["sbom"],
            {"predicateType": rm.SPDX, "ref": f"{DIST}/control-api@sha256:{'f' * 64}"},
        )
        self.assertEqual(
            (e["commit"], e["tag"], e["service"]),
            ("1" * 40, "dev-abc1234", "control-api"),
        )

    def test_image_needs_signature_and_provenance_in_its_own_repository(self):
        repo = f"{DIST}/gateway"
        for refs in (
            self.refs(repo, ("signature",)),
            self.refs(f"{DIST}/sidecar"),
            self.write({"signature": "ghcr.io/x@sha256:abc"}),
        ):
            with self.assertRaises(SystemExit, msg=refs):
                run(
                    "image",
                    "--name",
                    "gateway",
                    "--digest",
                    D1,
                    "--registry",
                    DIST,
                    "--refs",
                    refs,
                )
        sbomless = run(
            "image",
            "--name",
            "gateway",
            "--digest",
            D1,
            "--registry",
            DIST,
            "--refs",
            self.refs(repo, ("signature", "provenance")),
        )
        self.assertNotIn("sbom", sbomless["entry"])

    def test_merge_is_cumulative_by_name_and_validates(self):
        i1 = self.write(self.image("control-api", D1))
        i2 = self.write(self.image("sidecar", D2))
        c1 = self.write(
            run(
                "chart",
                "--name",
                "axle-spoke",
                "--version",
                "0.0.0-dev.20261022120000",
                "--digest",
                D3,
                "--registry",
                DIST,
                "--refs",
                self.refs(f"{DIST}/charts/axle-spoke", ("signature",)),
            )
        )
        first = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022120000",
            "--registry",
            DIST,
            i1,
            i2,
            c1,
        )
        self.assertEqual(
            [e["name"] for e in first["images"]], ["control-api", "sidecar"]
        )
        self.assertEqual(first["charts"][0]["repository"], f"{DIST}/charts/axle-spoke")
        self.assertEqual(
            first["source"]["runUrl"],
            "https://github.com/example-org/axle/actions/runs/42",
        )
        base = self.write(first)
        i3 = self.write(self.image("sidecar", D3))
        second = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022130000",
            "--registry",
            DIST,
            "--base",
            base,
            i3,
        )
        self.assertEqual(
            {e["name"]: e["digest"] for e in second["images"]},
            {"control-api": D1, "sidecar": D3},
        )
        self.assertEqual(second["charts"], first["charts"])
        self.assertEqual(second["packs"], [])
        run("validate", self.write(second))

    def test_fleet_template_digest_is_kept_across_a_merge(self):
        frag = self.write(
            run(
                "fleet-template",
                "--digest",
                D1,
                "--registry",
                DIST,
                "--version",
                "0.0.0-dev.20261022120000",
                "--commit",
                REV,
            )
        )
        first = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022120000",
            "--registry",
            DIST,
            frag,
        )
        self.assertEqual(first["fleetTemplate"]["digest"], D1)
        self.assertEqual(
            first["fleetTemplate"]["repository"],
            f"{DIST}/charts/axle-fleet-template",
        )
        self.assertNotIn("signature", first["fleetTemplate"])
        base = self.write(first)
        second = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022130000",
            "--registry",
            DIST,
            "--base",
            base,
        )
        self.assertEqual(second["fleetTemplate"]["digest"], D1)

    def test_missing_base_starts_empty(self):
        doc = run(
            "merge",
            "--version",
            "v1.2.3",
            "--registry",
            DIST,
            "--base",
            str(self.tmp / "absent.json"),
        )
        self.assertEqual((doc["images"], doc["charts"], doc["packs"]), ([], [], []))

    def test_rejects_bad_input(self):
        r = self.refs(f"{DIST}/x")
        for argv in (
            (
                "image",
                "--name",
                "x",
                "--digest",
                "sha256:abc",
                "--registry",
                DIST,
                "--refs",
                r,
            ),
            (
                "image",
                "--name",
                "x",
                "--digest",
                D1,
                "--registry",
                "https://ghcr.io/x",
                "--refs",
                r,
            ),
            (
                "image",
                "--name",
                "x",
                "--digest",
                D1,
                "--registry",
                "ghcr.io",
                "--refs",
                r,
            ),
            ("merge", "--version", "latest", "--registry", DIST),
        ):
            with self.assertRaises(SystemExit, msg=argv):
                run(*argv)
        other = self.write(
            run("merge", "--version", "v1.0.0", "--registry", "ghcr.io/other/axle")
        )
        with self.assertRaises(SystemExit):
            run("merge", "--version", "v1.0.1", "--registry", DIST, "--base", other)

    # Distributed packs and Cloud Build images (.github/scripts/distribute.sh): fragments carry the commit the artifact
    # was built from, packs carry their attestations, and re-merging the same fragments is a no-op on the entries.
    def pack(
        self,
        name,
        d,
        version="0.3.24",
        commit=REV,
        kinds=("signature", "provenance", "sbom"),
    ):
        return run(
            "pack",
            "--name",
            name,
            "--version",
            version,
            "--digest",
            d,
            "--commit",
            commit,
            "--registry",
            DIST,
            "--refs",
            self.refs(f"{DIST}/packs/{name}", kinds),
        )

    def test_pack_fragment(self):
        f = self.pack("tenants/example-tenant", D1)
        e = f["entry"]
        repo = f"{DIST}/packs/tenants/example-tenant"
        self.assertEqual(f["kind"], "packs")
        self.assertEqual(
            (e["name"], e["version"], e["repository"], e["digest"], e["commit"]),
            ("tenants/example-tenant", "0.3.24", repo, D1, REV),
        )
        self.assertEqual(
            (e.get("kind"), e.get("tenant"), e.get("customer")),
            ("tenant", "example-tenant", None),
        )
        self.assertEqual(e["signature"], f"{repo}@sha256:{'d' * 64}")
        self.assertEqual(
            e["provenance"],
            {"predicateType": rm.SLSA, "ref": f"{repo}@sha256:{'e' * 64}"},
        )
        self.assertEqual(
            e["sbom"], {"predicateType": rm.SPDX, "ref": f"{repo}@sha256:{'f' * 64}"}
        )
        signed_only = self.pack("hub", D2, kinds=("signature",))["entry"]
        self.assertNotIn("provenance", signed_only)
        self.assertNotIn("sbom", signed_only)

    def test_pack_kind_tenant_or_shared(self):
        # One customer's persona pack must not reach another customer's registry (EC import 2026-10-28 copied
        # tenants/tenant-a-energy): the manifest says which packs are a tenant's, and whose.
        self.assertEqual(
            {
                k: self.pack(n, D1)["entry"].get(k)
                for n in ["tenants/example-tenant"]
                for k in ("kind", "tenant")
            },
            {"kind": "tenant", "tenant": "example-tenant"},
        )
        for shared in ("hub", "spoke-base", "tenants", "tenants-extra"):
            self.assertEqual(rm.pack_kind(shared), {"kind": "shared"}, shared)
        # A three-segment name is customer-qualified: tenants/<customer>/<slug>.
        self.assertEqual(
            rm.pack_kind("tenants/tenant-a/operations"),
            {"kind": "tenant", "tenant": "operations", "customer": "tenant-a"},
        )
        self.assertEqual(
            rm.pack_kind("tenants/tenant-b/operations"),
            {"kind": "tenant", "tenant": "operations", "customer": "tenant-b"},
        )
        with self.assertRaises(SystemExit):
            rm.pack_kind("tenants/not_a.slug")
        with self.assertRaises(SystemExit):
            rm.pack_kind("tenants/tenant-a/not_a.slug")
        with self.assertRaises(SystemExit):
            rm.pack_kind("tenants/tenant-a/operations/extra")

    def test_customer_qualified_pack_fragment(self):
        e = self.pack("tenants/tenant-a/operations", D1)["entry"]
        self.assertEqual(
            (e["name"], e["kind"], e["tenant"], e["customer"]),
            ("tenants/tenant-a/operations", "tenant", "operations", "tenant-a"),
        )
        other = self.pack("tenants/tenant-b/operations", D2)["entry"]
        self.assertEqual(other["customer"], "tenant-b")
        self.assertEqual(other["tenant"], "operations")

    def test_merge_rejects_legacy_pack_when_slug_is_customer_qualified(self):
        with self.assertRaises(SystemExit) as raised:
            run(
                "merge",
                "--version",
                "v1.0.0",
                "--registry",
                DIST,
                self.write(self.pack("tenants/operations", D1)),
                self.write(self.pack("tenants/tenant-a/operations", D2)),
            )
        self.assertIn("tenants/operations", str(raised.exception))
        self.assertIn("customer-qualified", str(raised.exception))

    def test_merge_flags_three_segment_names_that_change_owner(self):
        err = io.StringIO()
        buf = io.StringIO()
        with (
            mock.patch.dict(os.environ, ENV),
            contextlib.redirect_stdout(buf),
            contextlib.redirect_stderr(err),
        ):
            rm.main(
                [
                    "merge",
                    "--version",
                    "v1.0.0",
                    "--registry",
                    DIST,
                    self.write(self.pack("tenants/tenant-a/operations", D1)),
                ]
            )
        doc = json.loads(buf.getvalue())
        self.assertEqual(doc["packs"][0]["tenant"], "operations")
        self.assertIn("tenants/tenant-a/operations", err.getvalue())
        self.assertIn("owner", err.getvalue())

    def test_merge_keeps_an_explicit_customer_on_a_legacy_pack(self):
        frag = self.pack("tenants/operations", D1)
        frag["entry"]["customer"] = "tenant-a"
        doc = run(
            "merge",
            "--version",
            "v1.0.0",
            "--registry",
            DIST,
            self.write(frag),
        )
        entry = doc["packs"][0]
        self.assertEqual(entry["name"], "tenants/operations")
        self.assertEqual(entry["customer"], "tenant-a")
        self.assertEqual(entry["tenant"], "operations")

    def test_merge_classifies_packs_of_an_older_manifest(self):
        base = run(
            "merge",
            "--version",
            "0.0.0-dev.20261026120000",
            "--registry",
            DIST,
            self.write(self.pack("hub", D1)),
            self.write(self.pack("tenants/tenant-a-energy", D2)),
        )
        for e in base["packs"]:
            e.pop("kind"), e.pop("tenant", None)
        doc = run(
            "merge",
            "--version",
            "0.0.0-dev.20261026130000",
            "--registry",
            DIST,
            "--base",
            self.write(base),
        )
        self.assertEqual(
            {e["name"]: (e["kind"], e.get("tenant")) for e in doc["packs"]},
            {
                "hub": ("shared", None),
                "tenants/tenant-a-energy": ("tenant", "tenant-a-energy"),
            },
        )

    def test_validate_pack_kind(self):
        doc = run(
            "merge",
            "--version",
            "v1.0.0",
            "--registry",
            DIST,
            self.write(self.pack("tenants/example-tenant", D1)),
        )
        no_slug = json.loads(json.dumps(doc))
        no_slug["packs"][0].pop("tenant")
        shared_slug = json.loads(json.dumps(doc))
        shared_slug["packs"][0]["kind"] = "shared"
        odd = json.loads(json.dumps(doc))
        odd["packs"][0]["kind"] = "public"
        legacy = json.loads(json.dumps(doc))
        legacy["packs"][0].pop("kind"), legacy["packs"][0].pop("tenant")
        run(
            "validate", self.write(legacy)
        )  # manifests written before the field stay valid
        qualified = run(
            "merge",
            "--version",
            "v1.0.0",
            "--registry",
            DIST,
            self.write(self.pack("tenants/tenant-a/operations", D1)),
        )
        run("validate", self.write(qualified))
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        shared_customer = json.loads(json.dumps(doc))
        shared_customer["packs"][0]["kind"] = "shared"
        shared_customer["packs"][0].pop("tenant")
        shared_customer["packs"][0]["customer"] = "tenant-a"
        for bad in (no_slug, shared_slug, odd, shared_customer):
            with self.assertRaises(SystemExit):
                run("validate", self.write(bad))

    def test_pack_fragment_refuses_bad_commit_version_and_foreign_refs(self):
        for kw in (
            {"commit": "abc"},
            {"commit": "G" * 40},
            {"version": "dev-1"},
            {"version": "0.0.0-dev.20261026120000+x"},
        ):
            with self.assertRaises(SystemExit, msg=kw):
                self.pack("hub", D1, **kw)
        with self.assertRaises(SystemExit):  # the signature of another repository
            run(
                "pack",
                "--name",
                "hub",
                "--version",
                "1.0.0",
                "--digest",
                D1,
                "--commit",
                REV,
                "--registry",
                DIST,
                "--refs",
                self.refs(f"{DIST}/packs/spoke-base", ("signature",)),
            )

    def test_image_commit_override(self):
        self.assertEqual(
            self.image("runner", D1, "--commit", REV)["entry"]["commit"], REV
        )
        self.assertEqual(self.image("runner", D1)["entry"]["commit"], ENV["GITHUB_SHA"])
        with self.assertRaises(SystemExit):
            self.image("runner", D1, "--commit", "deadbeef")

    def test_pack_fragments_merge_onto_images_and_charts_and_rerun_is_idempotent(self):
        c1 = self.write(
            run(
                "chart",
                "--name",
                "axle-spoke",
                "--version",
                "0.0.0-dev.20261026120000",
                "--digest",
                D3,
                "--registry",
                DIST,
                "--refs",
                self.refs(f"{DIST}/charts/axle-spoke", ("signature",)),
            )
        )
        base = self.write(
            run(
                "merge",
                "--version",
                "0.0.0-dev.20261026120000",
                "--registry",
                DIST,
                self.write(self.image("gateway", D1)),
                c1,
            )
        )
        frags = [
            self.write(self.pack("hub", D1)),
            self.write(self.pack("tenants/example-tenant", D2)),
            self.write(
                self.image("runner", D3, "--commit", REV, "--tag", "dev-2222222")
            ),
        ]
        first = run(
            "merge",
            "--version",
            "0.0.0-dev.20261026130000",
            "--registry",
            DIST,
            "--base",
            base,
            *frags,
        )
        self.assertEqual(
            [e["name"] for e in first["packs"]], ["hub", "tenants/example-tenant"]
        )
        self.assertEqual(
            [(e["name"], e["commit"]) for e in first["images"]],
            [("gateway", ENV["GITHUB_SHA"]), ("runner", REV)],
        )
        self.assertEqual([e["name"] for e in first["charts"]], ["axle-spoke"])
        again = run(
            "merge",
            "--version",
            "0.0.0-dev.20261026140000",
            "--registry",
            DIST,
            "--base",
            self.write(first),
            *frags,
        )
        for k in ("images", "charts", "packs"):
            self.assertEqual(again[k], first[k], k)
        newer = run(
            "merge",
            "--version",
            "0.0.0-dev.20261026150000",
            "--registry",
            DIST,
            "--base",
            self.write(again),
            self.write(self.pack("hub", D3, version="0.3.28")),
        )
        self.assertEqual(
            {e["name"]: (e["version"], e["digest"]) for e in newer["packs"]},
            {"hub": ("0.3.28", D3), "tenants/example-tenant": ("0.3.24", D2)},
        )
        run("validate", self.write(newer))

    def test_validate_catches_foreign_repository_and_duplicates(self):
        doc = run(
            "merge",
            "--version",
            "v1.0.0",
            "--registry",
            DIST,
            self.write(self.image("gateway", D1)),
        )
        doc["images"].append(dict(doc["images"][0]))
        with self.assertRaises(SystemExit):
            rm.validate(doc)
        doc["images"] = [dict(doc["images"][0], repository="ghcr.io/elsewhere/gateway")]
        with self.assertRaises(SystemExit):
            rm.validate(doc)

    def test_public_ghcr_host_match_ignores_case_and_trailing_dot(self):
        for host in ("GHCR.IO", "ghcr.io.", "Ghcr.Io."):
            self.assertTrue(rm.public_ghcr(f"{host}/example-org/axle"), host)
            with self.assertRaises(SystemExit) as err:
                run(
                    "image",
                    "--name",
                    "akaunting",
                    "--digest",
                    D1,
                    "--registry",
                    f"{host}/example-org/axle",
                    "--refs",
                    self.refs(f"{host}/example-org/axle/akaunting"),
                )
            self.assertIn("public ghcr.io", str(err.exception))
        self.assertFalse(rm.public_ghcr("us-docker.pkg.dev/example-project/axle"))

    def test_public_ghcr_refuses_akaunting_image_and_chart(self):
        private = "us-docker.pkg.dev/example-project/axle"
        with self.assertRaises(SystemExit) as image_err:
            self.image("akaunting", D1)
        self.assertIn("public ghcr.io", str(image_err.exception))
        with self.assertRaises(SystemExit) as chart_err:
            run(
                "chart",
                "--name",
                "module-akaunting",
                "--version",
                "0.1.0",
                "--digest",
                D2,
                "--registry",
                DIST,
                "--refs",
                self.refs(f"{DIST}/charts/module-akaunting", ("signature",)),
            )
        self.assertIn("public ghcr.io", str(chart_err.exception))
        with self.assertRaises(SystemExit) as mcp_err:
            self.image("mcp-akaunting", D3)
        self.assertIn("public ghcr.io", str(mcp_err.exception))
        private_image = run(
            "image",
            "--name",
            "akaunting",
            "--digest",
            D1,
            "--registry",
            private,
            "--refs",
            self.refs(f"{private}/akaunting"),
        )
        private_chart = run(
            "chart",
            "--name",
            "module-akaunting",
            "--version",
            "0.1.0",
            "--digest",
            D2,
            "--registry",
            private,
            "--refs",
            self.refs(f"{private}/charts/module-akaunting", ("signature",)),
        )
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022120000",
            "--registry",
            private,
            self.write(private_image),
            self.write(private_chart),
        )
        self.assertEqual([entry["name"] for entry in merged["images"]], ["akaunting"])
        self.assertEqual(
            [entry["name"] for entry in merged["charts"]], ["module-akaunting"]
        )

    def test_public_manifest_drops_carried_akaunting_entries(self):
        kept = self.write(self.image("control-api", D1))
        first = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022120000",
            "--registry",
            DIST,
            kept,
        )
        # mcp-akaunting can no longer be added to a public manifest, so carry it
        # forward the same way as an older akaunting entry.
        first["images"].append(
            {
                "name": "mcp-akaunting",
                "repository": f"{DIST}/mcp-akaunting",
                "digest": D2,
                "commit": "1" * 40,
                "signature": f"{DIST}/mcp-akaunting@sha256:" + "d" * 64,
                "provenance": {
                    "predicateType": rm.SLSA,
                    "ref": f"{DIST}/mcp-akaunting@sha256:" + "d" * 64,
                },
            }
        )
        signature = "sha256:" + "d" * 64
        first["images"].append(
            {
                "name": "akaunting",
                "repository": f"{DIST}/akaunting",
                "digest": D3,
                "commit": "1" * 40,
                "signature": f"{DIST}/akaunting@{signature}",
                "provenance": {
                    "predicateType": rm.SLSA,
                    "ref": f"{DIST}/akaunting@{signature}",
                },
            }
        )
        first["charts"].append(
            {
                "name": "module-akaunting",
                "version": "0.1.0",
                "repository": f"{DIST}/charts/module-akaunting",
                "digest": D3,
                "commit": "1" * 40,
                "signature": f"{DIST}/charts/module-akaunting@{signature}",
            }
        )
        second = run(
            "merge",
            "--version",
            "0.0.0-dev.20261022130000",
            "--registry",
            DIST,
            "--base",
            self.write(first),
        )
        self.assertEqual(
            [entry["name"] for entry in second["images"]],
            ["control-api"],
        )
        self.assertEqual(second["charts"], [])

    def test_is_blocked_subcommand_prints_boolean_and_exits_zero(self):
        cases = (
            ("chart", "module-akaunting", DIST, "true"),
            ("chart", "module-akaunting", "GHCR.IO/example-org/axle", "true"),
            ("chart", "module-akaunting", "ghcr.io./example-org/axle", "true"),
            ("chart", "module-akaunting", SRC, "false"),
            ("chart", "axle-hub", DIST, "false"),
            ("image", "akaunting", DIST, "true"),
            ("image", "mcp-akaunting", DIST, "true"),
            ("image", "team/akaunting", DIST, "true"),
            ("image", "akaunting", SRC, "false"),
            ("image", "control-api", DIST, "false"),
        )
        for kind, name, reg, expected in cases:
            with self.subTest(kind=kind, name=name, registry=reg):
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rm.main(
                        [
                            "is-blocked",
                            "--kind",
                            kind,
                            "--name",
                            name,
                            "--registry",
                            reg,
                        ]
                    )
                self.assertEqual(buf.getvalue().strip(), expected)


class DistributionProvenance(TestCase):
    def predicate(self, *argv):
        env = dict(ENV, GITHUB_EVENT_NAME="workflow_dispatch")
        buf = io.StringIO()
        with mock.patch.dict(os.environ, env), contextlib.redirect_stdout(buf):
            provenance.main(list(argv))
        return json.loads(buf.getvalue())

    def test_build_provenance_unchanged(self):
        p = self.predicate(
            "--service", "sidecar", "--image", f"{DIST}/sidecar", "--digest", D1
        )
        self.assertEqual(
            p["buildDefinition"]["buildType"],
            "https://github.com/brightwire-ai/axle/.github/workflows/build-images.yml@v1",
        )
        self.assertEqual(len(p["buildDefinition"]["resolvedDependencies"]), 1)

    def test_distribution_copy_names_the_source(self):
        src = f"{SRC}/packs/hub@{D1}"
        p = self.predicate(
            "--service",
            "hub",
            "--image",
            f"{DIST}/packs/hub",
            "--digest",
            D1,
            "--source",
            src,
            "--source-revision",
            REV,
            "--source-repo",
            "https://github.com/example-org/axle/tree/main/services/runner",
        )
        bd = p["buildDefinition"]
        self.assertTrue(bd["buildType"].endswith("build-images.yml#distribute@v1"))
        self.assertEqual(bd["externalParameters"]["source"], src)
        self.assertEqual(
            bd["resolvedDependencies"][0],
            {"uri": f"oci://{SRC}/packs/hub", "digest": {"sha256": "a" * 64}},
        )
        self.assertEqual(
            bd["resolvedDependencies"][1],
            {
                "uri": "git+https://github.com/example-org/axle",
                "digest": {"gitCommit": REV},
            },
        )
        self.assertEqual(
            p["runDetails"]["byproducts"],
            [{"name": f"{DIST}/packs/hub", "digest": {"sha256": "a" * 64}}],
        )

    def test_distribution_copy_refuses_a_changed_digest(self):
        for argv in (
            ("--source", f"{SRC}/hub@{D2}"),
            ("--source", "hub"),
            ("--source", f"{SRC}/hub@{D1}", "--source-revision", "abc"),
        ):
            with self.assertRaises(SystemExit, msg=argv):
                self.predicate(
                    "--service", "hub", "--image", f"{DIST}/hub", "--digest", D1, *argv
                )

    def test_chart_provenance_predicate_and_manifest_attestations(self):
        chart_env = {
            **ENV,
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_WORKFLOW_REF": "example-org/axle/.github/workflows/publish-charts.yml@refs/heads/main",
        }
        buf = io.StringIO()
        with mock.patch.dict(os.environ, chart_env), contextlib.redirect_stdout(buf):
            provenance.main(
                [
                    "--chart",
                    "axle-hub",
                    "--image",
                    f"{DIST}/charts/axle-hub",
                    "--digest",
                    D1,
                ]
            )
        pred = json.loads(buf.getvalue())
        self.assertTrue(
            pred["buildDefinition"]["buildType"].endswith("publish-charts.yml@v1")
        )
        self.assertEqual(
            pred["buildDefinition"]["externalParameters"]["chart"], "axle-hub"
        )

        tmp = Path(tempfile.mkdtemp())
        hub_refs = tmp / "hub-refs.json"
        hub_refs.write_text(
            json.dumps(
                {k: f"{DIST}/charts/axle-hub@sha256:{BUNDLE[k] * 64}" for k in BUNDLE}
            )
        )
        frag = run(
            "chart",
            "--name",
            "axle-hub",
            "--version",
            "0.0.0-dev.20261208120000",
            "--digest",
            D1,
            "--registry",
            DIST,
            "--refs",
            str(hub_refs),
        )
        entry = frag["entry"]
        self.assertEqual(entry["provenance"]["predicateType"], rm.SLSA)
        self.assertEqual(entry["sbom"]["predicateType"], rm.SPDX)

        # Backwards compatible: legacy chart fragment with signature only still validates
        spoke_refs = tmp / "spoke-refs.json"
        spoke_refs.write_text(
            json.dumps(
                {
                    "signature": f"{DIST}/charts/axle-spoke@sha256:{BUNDLE['signature'] * 64}"
                }
            )
        )
        legacy = run(
            "chart",
            "--name",
            "axle-spoke",
            "--version",
            "0.0.0-dev.20261208120000",
            "--digest",
            D2,
            "--registry",
            DIST,
            "--refs",
            str(spoke_refs),
        )
        self.assertNotIn("provenance", legacy["entry"])
        f1 = tmp / "frag-hub.json"
        f2 = tmp / "frag-spoke.json"
        f1.write_text(json.dumps(frag))
        f2.write_text(json.dumps(legacy))
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261208120000",
            "--registry",
            DIST,
            str(f1),
            str(f2),
        )
        self.assertEqual(len(merged["charts"]), 2)


def require_images(*argv):
    buf = io.StringIO()
    err = io.StringIO()
    with (
        mock.patch.dict(os.environ, ENV),
        contextlib.redirect_stdout(buf),
        contextlib.redirect_stderr(err),
    ):
        rm.main(["require-images", *argv])
    return buf.getvalue(), err.getvalue()


class ReleaseRequireImages(TestCase):
    """A signed manifest must not drop an expected image that has no prior digest."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.n = 0
        self.frags = self.tmp / "frags"
        self.frags.mkdir()

    def write(self, doc, directory=None):
        self.n += 1
        dest = Path(directory) if directory is not None else self.tmp
        p = dest / f"{self.n}.json"
        p.write_text(json.dumps(doc))
        return str(p)

    def refs(self, repo, kinds=("signature", "provenance", "sbom")):
        return self.write({k: f"{repo}@sha256:{BUNDLE[k] * 64}" for k in kinds})

    def image_frag(self, name, digest, service=""):
        extra = ["--service", service] if service else []
        frag = run(
            "image",
            "--name",
            name,
            "--digest",
            digest,
            "--registry",
            DIST,
            "--refs",
            self.refs(f"{DIST}/{name}"),
            *extra,
        )
        return self.write(frag, self.frags)

    def prior_manifest(self, *images):
        frags = [
            self.image_frag(name, digest, service) for name, digest, service in images
        ]
        # prior fragments were written into frags/; move them aside as a base manifest
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261222120000",
            "--registry",
            DIST,
            *frags,
        )
        for path in frags:
            Path(path).unlink()
        return self.write(merged)

    def test_merge_omits_a_new_image_when_its_fragment_is_missing(self):
        # Current cumulative merge keeps prior names and never invents a new one.
        # That is the silent drop #2763 hit when runner-python failed to publish.
        base = self.prior_manifest(("control-api", D1, "control-api"))
        kept = self.image_frag("control-api", D2, "control-api")
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261222161655",
            "--registry",
            DIST,
            "--base",
            base,
            kept,
        )
        self.assertEqual([e["name"] for e in merged["images"]], ["control-api"])
        self.assertNotIn("runner-python", [e["name"] for e in merged["images"]])

    def test_failed_new_image_with_no_prior_digest_is_refused(self):
        base = self.prior_manifest(("control-api", D1, "control-api"))
        self.image_frag("control-api", D2, "control-api")
        with self.assertRaises(SystemExit) as caught:
            require_images(
                "--fragments",
                str(self.frags),
                "--base",
                base,
                "--services",
                json.dumps({"service": ["control-api", "runner-python"]}),
            )
        self.assertIn("runner-python", str(caught.exception))
        self.assertIn("no prior digest", str(caught.exception))

    def test_complete_expected_set_succeeds(self):
        base = self.prior_manifest(("control-api", D1, "control-api"))
        self.image_frag("control-api", D2, "control-api")
        self.image_frag("runner-python", D3, "runner-python")
        out, _ = require_images(
            "--fragments",
            str(self.frags),
            "--base",
            base,
            "--services",
            json.dumps({"service": ["control-api", "runner-python"]}),
        )
        self.assertIn("runner-python", out)
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261222170000",
            "--registry",
            DIST,
            "--base",
            base,
            *[str(p) for p in sorted(self.frags.glob("*.json"))],
        )
        require_images(
            "--fragments",
            str(self.frags),
            "--base",
            base,
            "--merged",
            self.write(merged),
            "--services",
            "control-api,runner-python",
        )
        self.assertEqual(
            {e["name"] for e in merged["images"]},
            {"control-api", "runner-python"},
        )

    def test_untouched_service_keeps_its_prior_digest(self):
        # Publishing only sidecar must not require a fresh runner-python fragment.
        base = self.prior_manifest(
            ("sidecar", D1, "sidecar"),
            ("runner-python", D2, "runner-python"),
        )
        self.image_frag("sidecar", D3, "sidecar")
        require_images(
            "--fragments",
            str(self.frags),
            "--base",
            base,
            "--services",
            json.dumps({"service": ["sidecar"]}),
        )
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261222180000",
            "--registry",
            DIST,
            "--base",
            base,
            *[str(p) for p in sorted(self.frags.glob("*.json"))],
        )
        self.assertEqual(
            {e["name"]: e["digest"] for e in merged["images"]},
            {"runner-python": D2, "sidecar": D3},
        )

    def test_failed_existing_image_may_keep_its_prior_digest_on_push(self):
        base = self.prior_manifest(("sidecar", D1, "sidecar"))
        require_images(
            "--fragments",
            str(self.frags),
            "--base",
            base,
            "--services",
            "sidecar",
        )

    def test_explicit_dispatch_service_must_publish_even_with_a_prior_digest(self):
        base = self.prior_manifest(("sidecar", D1, "sidecar"))
        with self.assertRaises(SystemExit) as caught:
            require_images(
                "--fragments",
                str(self.frags),
                "--base",
                base,
                "--services",
                "sidecar",
                "--require-fresh",
                "sidecar",
            )
        self.assertIn("sidecar", str(caught.exception))
        self.assertIn("workflow_dispatch", str(caught.exception))

    def test_dispatch_all_keeps_prior_digest_when_an_existing_image_fails(self):
        # workflow_dispatch service=all is a full rebuild, not one named service.
        # A failed existing image may keep its prior digest; a new image may not.
        import build_plan
        import yaml

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            build_plan.main(["--event", "workflow_dispatch", "--service", "all"])
        matrix = json.loads(buf.getvalue())
        services = matrix["service"]
        self.assertIn("runner-python", services)
        self.assertIn("sidecar", services)
        root = Path(__file__).resolve().parents[2]
        images = []
        for key in services:
            doc = yaml.safe_load(
                (root / "services" / key / "build.yaml").read_text(encoding="utf-8")
            )
            images.append((doc["image"], D1, key))
        base = self.prior_manifest(*images)
        for name, _digest, service in images:
            if service != "sidecar":
                self.image_frag(name, D3, service)
        require_images(
            "--fragments",
            str(self.frags),
            "--base",
            base,
            "--services",
            json.dumps(matrix),
            "--require-fresh",
            "all",
        )

    def test_merged_manifest_must_still_name_every_expected_image(self):
        base = self.prior_manifest(("control-api", D1, "control-api"))
        self.image_frag("control-api", D2, "control-api")
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261222190000",
            "--registry",
            DIST,
            "--base",
            base,
            *[str(p) for p in sorted(self.frags.glob("*.json"))],
        )
        with self.assertRaises(SystemExit) as caught:
            require_images(
                "--fragments",
                str(self.frags),
                "--base",
                base,
                "--merged",
                self.write(merged),
                "--services",
                json.dumps({"service": ["control-api", "runner-python"]}),
            )
        self.assertIn("runner-python", str(caught.exception))


class ReleaseWorkflowRequireImages(TestCase):
    def test_release_job_passes_the_planned_services_into_publish(self):
        workflow = (
            Path(__file__).resolve().parents[2]
            / ".github"
            / "workflows"
            / "build-images.yml"
        ).read_text(encoding="utf-8")
        publish = (
            Path(__file__).resolve().parents[2]
            / ".github"
            / "scripts"
            / "release_publish.sh"
        ).read_text(encoding="utf-8")
        self.assertIn("EXPECTED_SERVICES:", workflow)
        self.assertIn("needs.plan.outputs.matrix", workflow)
        self.assertIn("REQUIRE_FRESH_SERVICE:", workflow)
        self.assertIn("require-images", publish)
        self.assertIn("jsonschema==4.23.0 pyyaml==6.0.2", workflow)
        release = workflow.split("  release:\n", 1)[1]
        self.assertIn("EXPECTED_SERVICES:", release)
        self.assertIn("needs.plan.outputs.matrix", release)
        self.assertIn(
            "github.event_name == 'workflow_dispatch' && inputs.service != 'all' && inputs.service || ''",
            release,
        )
        self.assertIn("pyyaml==6.0.2", release)


class ReleasePublishShellIntegrationTest(TestCase):
    """Exercise release_publish.sh end-to-end with stubbed registry/signing CLIs."""

    def setUp(self):
        import stat
        import subprocess

        self._stat = stat
        self._subprocess = subprocess
        self.tmp = Path(tempfile.mkdtemp())
        self.n = 0
        self.frags = self.tmp / "frags"
        self.frags.mkdir()
        self.runner_temp = self.tmp / "runner-temp"
        self.runner_temp.mkdir()
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        self.stub_log = self.tmp / "stub.log"
        self.stub_log.write_text("", encoding="utf-8")
        self.base_file = self.tmp / "base-release.json"
        self.summary_file = self.tmp / "summary.md"
        self.publish_script = Path(__file__).resolve().parent / "release_publish.sh"
        self._write_stub(
            "crane",
            """#!/usr/bin/env bash
printf 'crane %s\\n' "$*" >> "$STUB_LOG"
if [ "${1:-}" = "digest" ]; then
  if [[ "${2:-}" == *:main ]] && [ ! -f "$BASE_FIXTURE" ]; then
    echo "MANIFEST_UNKNOWN: not found" >&2
    exit 1
  fi
  printf '%s\\n' "$STUB_DIGEST"
  exit 0
fi
exit 0
""",
        )
        self._write_stub(
            "oras",
            """#!/usr/bin/env bash
printf 'oras %s\\n' "$*" >> "$STUB_LOG"
if [ "${1:-}" = "pull" ]; then
  cp "$BASE_FIXTURE" ./release.json
  exit 0
fi
exit 0
""",
        )
        self._write_stub(
            "cosign",
            """#!/usr/bin/env bash
printf 'cosign %s\\n' "$*" >> "$STUB_LOG"
exit 0
""",
        )

    def _write_stub(self, name, body):
        path = self.bin / name
        path.write_text(body, encoding="utf-8")
        path.chmod(self._stat.S_IRWXU)

    def write(self, doc, directory=None):
        self.n += 1
        dest = Path(directory) if directory is not None else self.tmp
        p = dest / f"{self.n}.json"
        p.write_text(json.dumps(doc), encoding="utf-8")
        return str(p)

    def refs(self, repo, kinds=("signature", "provenance", "sbom")):
        return self.write({k: f"{repo}@sha256:{BUNDLE[k] * 64}" for k in kinds})

    def image_frag(self, name, digest, service=""):
        extra = ["--service", service] if service else []
        frag = run(
            "image",
            "--name",
            name,
            "--digest",
            digest,
            "--registry",
            DIST,
            "--refs",
            self.refs(f"{DIST}/{name}"),
            *extra,
        )
        return self.write(frag, self.frags)

    def write_base(self, *images):
        frags = [
            self.image_frag(name, digest, service) for name, digest, service in images
        ]
        merged = run(
            "merge",
            "--version",
            "0.0.0-dev.20261222120000",
            "--registry",
            DIST,
            *frags,
        )
        for path in frags:
            Path(path).unlink()
        self.base_file.write_text(json.dumps(merged), encoding="utf-8")

    def run_publish(self, expected_services, require_fresh=""):
        env = dict(os.environ)
        env.update(
            {
                "PATH": f"{self.bin}:{env.get('PATH', '')}",
                "DIST": DIST,
                "KEY": "dummy-key",
                "VERSION": "0.0.0-dev.20261223120000",
                "RELEASE_SCOPE": "private",
                "RUNNER_TEMP": str(self.runner_temp),
                "GITHUB_STEP_SUMMARY": str(self.summary_file),
                **ENV,
                "VERIFY_ATTEMPTS": "1",
                "VERIFY_DELAY": "0",
                "COSIGN_RETRY_ATTEMPTS": "1",
                "COSIGN_RETRY_DELAY": "0",
                "STUB_LOG": str(self.stub_log),
                "STUB_DIGEST": D3,
                "BASE_FIXTURE": str(self.base_file),
                "EXPECTED_SERVICES": expected_services,
                "REQUIRE_FRESH_SERVICE": require_fresh,
            }
        )
        env.pop("GH_TOKEN", None)
        proc = self._subprocess.run(
            ["bash", str(self.publish_script), str(self.frags)],
            env=env,
            text=True,
            capture_output=True,
        )
        return proc, self.stub_log.read_text(encoding="utf-8")

    def test_release_publish_fails_before_push_when_new_expected_image_missing(self):
        self.write_base(("control-api", D1, "control-api"))
        self.image_frag("control-api", D2, "control-api")
        proc, calls = self.run_publish(
            json.dumps({"service": ["control-api", "runner-python"]})
        )
        self.assertNotEqual(proc.returncode, 0)
        combined = proc.stdout + proc.stderr
        self.assertIn("runner-python", combined)
        self.assertIn("no prior digest", combined)
        self.assertNotIn("oras push", calls)
        self.assertNotIn("cosign sign", calls)

    def test_release_publish_fails_before_push_when_require_fresh_service_missing(self):
        self.write_base(
            ("control-api", D1, "control-api"),
            ("runner-python", D2, "runner-python"),
        )
        self.image_frag("control-api", D3, "control-api")
        proc, calls = self.run_publish(
            json.dumps({"service": ["control-api", "runner-python"]}),
            require_fresh="runner-python",
        )
        self.assertNotEqual(proc.returncode, 0)
        combined = proc.stdout + proc.stderr
        self.assertIn("runner-python", combined)
        self.assertNotIn("oras push", calls)
        self.assertNotIn("cosign sign", calls)

    def test_release_publish_succeeds_when_expected_images_complete(self):
        self.write_base(("control-api", D1, "control-api"))
        self.image_frag("control-api", D2, "control-api")
        self.image_frag("runner-python", D3, "runner-python")
        proc, calls = self.run_publish(
            json.dumps({"service": ["control-api", "runner-python"]}),
            require_fresh="runner-python",
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        self.assertIn("oras push", calls)
        self.assertIn("cosign sign", calls)
        self.assertIn("crane tag", calls)
        published = json.loads((self.runner_temp / "release.json").read_text())
        self.assertEqual(
            {e["name"] for e in published["images"]},
            {"control-api", "runner-python"},
        )

    def test_release_publish_dispatch_all_falls_back_for_existing_image(self):
        self.write_base(
            ("control-api", D1, "control-api"),
            ("sidecar", D2, "sidecar"),
        )
        self.image_frag("control-api", D3, "control-api")
        proc, calls = self.run_publish(
            json.dumps({"service": ["control-api", "sidecar"]}),
            require_fresh="all",
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        self.assertIn("oras push", calls)
        published = json.loads((self.runner_temp / "release.json").read_text())
        self.assertEqual(
            {e["name"]: e["digest"] for e in published["images"]},
            {"control-api": D3, "sidecar": D2},
        )


if __name__ == "__main__":
    main()
