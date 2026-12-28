"""Tests for collateral-spec.v1 validation and the structure-only hash (C03)."""

import copy
import unittest

from modules.pageforge.spec.collateral_spec import SpecError, structure_hash, validate


def good_spec():
    return {
        "spec": "collateral-spec.v1",
        "asset": "brochure",
        "template": "brochure/spread",
        "template_version": "0.0.1",
        "pages": 2,
        "regions": [
            {
                "id": "hero",
                "kind": "entry",
                "box": {"x": 12, "y": 12, "w": 140, "h": 60, "page": 1},
                "text": "One **message** for the page",
                "placeholder": True,
            },
            {
                "id": "body",
                "kind": "support",
                "box": {"x": 12, "y": 90, "w": 120, "h": 120, "page": 1},
                "text": "Supporting copy with *emphasis*.",
                "placeholder": True,
            },
            {
                "id": "flow",
                "kind": "diagram",
                "box": {"x": 20, "y": 30, "w": 170, "h": 100, "page": 2},
                "text": "",
                "placeholder": True,
            },
            {
                "id": "cta",
                "kind": "ask",
                "box": {"x": 20, "y": 200, "w": 170, "h": 40, "page": 2},
                "text": "Ask one thing",
                "placeholder": True,
            },
        ],
        "diagram": {
            "nodes": ["spoke", "hub"],
            "edges": [{"from": "spoke", "to": "hub", "label": "renders via"}],
        },
    }


class ValidateTests(unittest.TestCase):
    def test_good_spec_passes(self):
        validate(good_spec())

    def assert_rejected(self, mutate, needle):
        spec = good_spec()
        mutate(spec)
        with self.assertRaises(SpecError) as ctx:
            validate(spec)
        self.assertIn(needle, str(ctx.exception))

    def test_rejects_raw_html(self):
        self.assert_rejected(
            lambda s: s["regions"][0].__setitem__(
                "text", 'hi <div class="x">boxed</div>'
            ),
            "raw HTML",
        )

    def test_rejects_jsx_expression(self):
        self.assert_rejected(
            lambda s: s["regions"][0].__setitem__("text", "value is {props.value}"),
            "JSX/template expression",
        )

    def test_rejects_import(self):
        self.assert_rejected(
            lambda s: s["regions"][1].__setitem__("text", "import x from 'y'\nrest"),
            "import statement",
        )

    def test_rejects_hex_color(self):
        self.assert_rejected(
            lambda s: s["regions"][0].__setitem__("text", "make it #ff00ff please"),
            "hex color",
        )

    def test_rejects_unknown_block_kind(self):
        self.assert_rejected(
            lambda s: s["regions"][0].__setitem__("kind", "card-grid"),
            "kind must be one of",
        )

    def test_rejects_unknown_keys(self):
        self.assert_rejected(
            lambda s: s.__setitem__("css", "a"), "unknown top-level keys"
        )
        self.assert_rejected(
            lambda s: s["regions"][0].__setitem__("color", "gold"), "unknown keys"
        )

    def test_rejects_third_page(self):
        self.assert_rejected(lambda s: s.__setitem__("pages", 3), "pages must be 2")

    def test_rejects_undeclared_edge_endpoint(self):
        self.assert_rejected(
            lambda s: s["diagram"]["edges"].append({"from": "hub", "to": "ghost"}),
            "not a declared node",
        )

    def test_rejects_unsourced_stat_on_content_render(self):
        def mutate(s):
            s["regions"].append(
                {
                    "id": "big-number",
                    "kind": "stat",
                    "box": {"x": 150, "y": 90, "w": 40, "h": 40, "page": 1},
                    "text": "98%",
                    "placeholder": False,
                }
            )

        self.assert_rejected(mutate, "needs a source")


class StructureHashTests(unittest.TestCase):
    def test_copy_change_keeps_hash(self):
        a = good_spec()
        b = copy.deepcopy(a)
        b["regions"][0]["text"] = "Completely different headline copy"
        b["regions"][1]["placeholder"] = False
        b["diagram"]["edges"][0]["label"] = "different label"
        self.assertEqual(structure_hash(a), structure_hash(b))

    def test_region_order_does_not_matter(self):
        a = good_spec()
        b = copy.deepcopy(a)
        b["regions"].reverse()
        self.assertEqual(structure_hash(a), structure_hash(b))

    def test_box_change_changes_hash(self):
        a = good_spec()
        b = copy.deepcopy(a)
        b["regions"][0]["box"]["w"] = 141
        self.assertNotEqual(structure_hash(a), structure_hash(b))

    def test_topology_change_changes_hash(self):
        a = good_spec()
        b = copy.deepcopy(a)
        b["diagram"]["edges"][0] = {"from": "hub", "to": "spoke"}
        self.assertNotEqual(structure_hash(a), structure_hash(b))

    def test_template_version_changes_hash(self):
        a = good_spec()
        b = copy.deepcopy(a)
        b["template_version"] = "0.0.2"
        self.assertNotEqual(structure_hash(a), structure_hash(b))


if __name__ == "__main__":
    unittest.main()
