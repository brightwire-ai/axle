"""TG01: a tool-grant diff is class a; one extra line, a deny removal, or a new server is not.

Repository names come from .axle-fleet.yaml (the install answers the generator recorded) and the canary from
roster.yaml, so the test runs unchanged in every fleet generated from the template. Pack-repository cases are
skipped when the installation names no packs repository; canary cases when the roster has no canary yet.
"""

import pathlib
import sys
import unittest

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import tool_grant_class as tg  # noqa: E402

_meta = (yaml.safe_load((ROOT / ".axle-fleet.yaml").read_text()) or {}).get(
    "generated"
) or {}
_github = _meta.get("github") or {}
_roster = yaml.safe_load((ROOT / "roster.yaml").read_text()) or {}
FLEET = f"{_github.get('org')}/{_github.get('fleetRepo')}"
PACKS = (
    f"{_github.get('org')}/{_github['packsRepo']}" if _github.get("packsRepo") else None
)
CANARY_SLUG = _roster.get("canary")
# A spoke that is not the canary (a made-up one when the roster has no other).
TENANT = next(
    (s for s in _roster.get("order") or [] if s != CANARY_SLUG),
    f"{CANARY_SLUG or 'example'}-other",
)
PACK = f"tenants/{TENANT}/pack.yaml"
SPOKE = f"spokes/{TENANT}/values.yaml"
CANARY = (
    f"spokes/{CANARY_SLUG}/values.yaml" if CANARY_SLUG else None
)  # roster canary (ADR-007)
LABEL = ["tool-grant"]

HUMAN = [
    "new MCP server or build",
    "adding a tenant to an MCP",
    "gateway or network changes",
    "new secrets",
    "deny removals",
    "write or destructive tiers",
    "any diff that mixes in anything else",
]


def digest(char: str) -> str:
    return char * 64


def pack_image(char: str) -> str:
    return f"registry.example/axle-images/packs/tenants/{TENANT}@sha256:{digest(char)}"


PACK_DIFF = [
    "+# 0.1.31: tool-grant fireflies for main",
    "-version: 0.1.30",
    "+version: 0.1.31",
    "+    - fireflies/*",
]

PIN_DIFF = [
    "-  version: 0.1.30",
    "+  version: 0.1.31",
    "-  image: " + pack_image("a"),
    "+  image: " + pack_image("b"),
]


class ToolGrantClassTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.policy = tg.load_yaml(tg.MERGE_CLASSES)
        cls.delegation = tg.load_yaml(tg.DELEGATION)["delegation"]

    def classify(self, repo, files, hunks, labels=()):
        return tg.merge_class(repo, files, hunks, labels, self.policy)

    def test_delegation_is_the_connected_mcp_grant(self):
        grant = self.delegation["integration"]["tool-grant"]
        self.assertIn("integration", self.delegation["agentApprovable"])
        self.assertNotIn("tool-grant", self.delegation["agentApprovable"])
        self.assertIs(self.delegation["integration"]["alreadyConnectedHubMcp"], True)
        self.assertEqual(grant["label"], "tool-grant")
        self.assertEqual(grant["needsHuman"], HUMAN)
        self.assertEqual(self.delegation["pack-pin"]["targets"], ["canary"])
        pulls = {(item["repo"], tuple(item["paths"])) for item in grant["pulls"] or []}
        rules = {
            (entry["repos"][0], tuple(entry["paths"]))
            for entry in self.policy["depth0"]
            if entry.get("pattern") == "tool-grant"
        }
        self.assertEqual(pulls, rules)

    def test_applier_pack_path_is_the_one_the_rule_matches(self):
        self.assertTrue(tg.matches_any(PACK, ["tenants/*/pack.yaml"]))
        self.assertFalse(tg.matches_any(PACK, ["*/pack.yaml"]))
        if PACKS:
            self.assertEqual(tg.class_of(PACKS, [PACK], self.policy), "b")
        self.assertEqual(tg.class_of(FLEET, [SPOKE], self.policy), "b")
        if CANARY:
            self.assertEqual(tg.class_of(FLEET, [CANARY], self.policy), "a")
        self.assertEqual(
            tg.class_of(FLEET, ["policies/merge-classes.yaml"], self.policy), "core"
        )
        self.assertEqual(
            tg.class_of(FLEET, ["policies/model-allowlist.yaml"], self.policy), "b"
        )

    def test_department_skills_and_eval_fixtures_are_class_a(self):
        skill = "departments/finance/skills/mercury-books-sync/SKILL.md"
        fixture = "departments/finance/fixtures/mercury-books-sync.eval.yaml"
        if PACKS:
            self.assertEqual(tg.class_of(PACKS, [skill], self.policy), "a")
        if PACKS:
            self.assertEqual(tg.class_of(PACKS, [fixture], self.policy), "a")
        if PACKS:
            self.assertEqual(tg.class_of(PACKS, [skill, fixture], self.policy), "a")
        if PACKS:
            self.assertEqual(
                tg.class_of(
                    PACKS, ["spoke-base/skills/wiki-upkeep/SKILL.md"], self.policy
                ),
                "a",
            )
        if PACKS:
            self.assertEqual(
                tg.class_of(
                    PACKS, ["departments/finance/fixtures/other.json"], self.policy
                ),
                "b",
            )
        if PACKS:
            self.assertEqual(
                tg.class_of(PACKS, [".github/workflows/ci.yml"], self.policy), "core"
            )
        if PACKS:
            self.assertEqual(
                tg.class_of(PACKS, [".github/skills/x/SKILL.md"], self.policy), "core"
            )

    def test_qualifying_pack_allow_is_class_a(self):
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], PACK_DIFF, LABEL), "a")
        named = PACK_DIFF[:-1] + [
            "+    - fireflies/get_transcript",
            "+    - fireflies/list_transcripts",
        ]
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], named, LABEL), "a")
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], PACK_DIFF, []), "b")
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, [PACK], PACK_DIFF, ["Tool-Grant"]), "b"
            )

    def test_qualifying_spoke_pin_is_class_a(self):
        self.assertEqual(self.classify(FLEET, [SPOKE], PIN_DIFF, LABEL), "a")
        if CANARY:
            self.assertEqual(self.classify(FLEET, [CANARY], PIN_DIFF, LABEL), "a")
        self.assertEqual(self.classify(FLEET, [SPOKE], PIN_DIFF, []), "b")
        if CANARY:
            self.assertEqual(self.classify(FLEET, [CANARY], PIN_DIFF, []), "a")
        # An earlier change pins the catalog version. The canary spoke is 0.3.0 while pack.yaml is 0.3.1,
        # so the grant pin is 0.3.0 -> 0.3.2, not a single patch bump of the spoke.
        lagged = [
            "-  version: 0.3.0",
            "+  version: 0.3.2",
            "-  image: " + pack_image("a").replace(f"/{TENANT}@", f"/{CANARY_SLUG}@"),
            "+  image: " + pack_image("b").replace(f"/{TENANT}@", f"/{CANARY_SLUG}@"),
        ]
        if CANARY:
            self.assertEqual(self.classify(FLEET, [CANARY], lagged, LABEL), "a")
        named = [
            "+# 0.1.1: tool-grant fireflies for main",
            "-version: 0.1.0",
            "+version: 0.1.1",
            "+    - fireflies/get_transcripts",
        ]
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, ["tenants/canary/pack.yaml"], named, LABEL), "a"
            )

    def test_one_extra_line_is_not_class_a(self):
        extra = PACK_DIFF + ["+    description: slipped"]
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], extra, LABEL), "b")
        pin = PIN_DIFF + ["+  refreshPersonaPolicy: true"]
        self.assertEqual(self.classify(FLEET, [SPOKE], pin, LABEL), "b")
        if CANARY:
            self.assertEqual(self.classify(FLEET, [CANARY], pin, LABEL), "b")
        if PACKS:
            self.assertEqual(
                self.classify(
                    PACKS, [PACK, f"tenants/{TENANT}/README.md"], PACK_DIFF, LABEL
                ),
                "b",
            )

    def test_deny_removal_is_not_class_a(self):
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, [PACK], PACK_DIFF + ["-    - exec"], LABEL), "b"
            )
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, [PACK], ["-    - planka_delete_card"], LABEL), "b"
            )

    def test_new_server_is_not_class_a(self):
        block = ["+    newmcp:", "+      enabled: true", f"+      tenants: [{TENANT}]"]
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], block, LABEL), "b")
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, [PACK], PACK_DIFF + block, LABEL), "b"
            )
        client = [f"tenants/{TENANT}/defaults/mcp.local.json5"]
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, client, ['+    "newmcp": {}'], LABEL), "b"
            )
        added = [f"-      tenants: [{TENANT}]", f"+      tenants: [{TENANT}, other]"]
        self.assertEqual(self.classify(FLEET, ["hub/values.yaml"], added, LABEL), "b")

    def test_tier_gateway_secret_and_other_image_stay_human(self):
        tier = ["-      write: ask", "+      write: allow"]
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], tier, LABEL), "b")
        if PACKS:
            self.assertEqual(
                self.classify(
                    PACKS, [PACK], PACK_DIFF + ["+      destructive: allow"], LABEL
                ),
                "b",
            )
        self.assertNotEqual(
            self.classify(FLEET, [SPOKE], ["+    secret: new-api-key"], LABEL), "a"
        )
        gateway = [
            "-  image: registry.example/gateway@sha256:" + digest("a"),
            "+  image: registry.example/gateway@sha256:" + digest("b"),
            "-  version: 0.1.30",
            "+  version: 0.1.31",
        ]
        self.assertEqual(self.classify(FLEET, [SPOKE], gateway, LABEL), "b")
        self.assertEqual(
            self.classify(FLEET, ["hub/values.yaml"], PIN_DIFF, LABEL), "b"
        )
        self.assertEqual(
            self.classify(FLEET, ["policies/delegation.yaml"], PACK_DIFF, LABEL), "core"
        )

    def test_two_servers_or_a_minor_bump_is_not_class_a(self):
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, [PACK], PACK_DIFF + ["+    - gmail/*"], LABEL), "b"
            )
        jumped = [line.replace("0.1.31", "0.2.0") for line in PACK_DIFF]
        if PACKS:
            self.assertEqual(self.classify(PACKS, [PACK], jumped, LABEL), "b")
        if PACKS:
            self.assertEqual(
                self.classify(PACKS, ["hub/pack.yaml"], PACK_DIFF, LABEL), "b"
            )


if __name__ == "__main__":
    unittest.main()
