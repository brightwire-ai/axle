import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_catalog_guard import validate

APP = "spec:\n  sources:\n    - helm:\n        valueFiles:\n          - $fleet/bootstrap/values/llm-proxy.yaml\n          - $fleet/llm/models.yaml\n"
OLD = "proxy_config:\n  model_list:\n    - model_name: gemini-a\n      litellm_params: {model: vertex_ai/gemini-a, vertex_project: example}\n"
NEW = "proxy_config:\n  model_list:\n    - model_name: gemini-a\n      litellm_params: {model: vertex_ai/gemini-a, vertex_project: example}\n    - model_name: gemini-b\n      litellm_params: {model: vertex_ai/gemini-b, vertex_project: example}\n"
ALLOW_A = "models:\n  default: [gemini-a]\n"
ALLOW_B = "models:\n  default: [gemini-a, gemini-b]\n"


class CatalogGuardTest(unittest.TestCase):
    def fixtures(self):
        base = {
            "bootstrap/values/llm-proxy.yaml": "proxy_config:\n  router_settings: {}\n",
            "llm/models.yaml": OLD,
            "policies/model-allowlist.yaml": ALLOW_A,
            "bootstrap/llm-proxy.yaml": APP,
        }
        return base, dict(base)

    def test_split_preserves_catalog(self):
        base, head = self.fixtures()
        base["llm/models.yaml"] = None
        base["bootstrap/values/llm-proxy.yaml"] = OLD
        self.assertIn(
            "preserved 1 models",
            validate(
                base, head, {"llm/models.yaml", "bootstrap/values/llm-proxy.yaml"}, ""
            ),
        )
        head["llm/models.yaml"] = NEW
        with self.assertRaisesRegex(ValueError, "changed model entries"):
            validate(base, head, {"llm/models.yaml"}, "")

    def test_additive_existing_provider(self):
        base, head = self.fixtures()
        head["llm/models.yaml"] = NEW
        head["policies/model-allowlist.yaml"] = ALLOW_B
        self.assertIn(
            "1 model",
            validate(
                base,
                head,
                {"llm/models.yaml", "policies/model-allowlist.yaml"},
                "+    - model_name: gemini-b",
            ),
        )

    def test_addition_cannot_change_provider_project(self):
        base, head = self.fixtures()
        head["llm/models.yaml"] = NEW.replace(
            "vertex_project: example}\n", "vertex_project: other}\n", 1
        )
        with self.assertRaisesRegex(ValueError, "changed an existing model"):
            validate(base, head, {"llm/models.yaml"}, "+    - model_name: gemini-b")
        head["llm/models.yaml"] = NEW.replace(
            "gemini-b, vertex_project: example", "gemini-b, vertex_project: other"
        )
        with self.assertRaisesRegex(ValueError, "changed provider parameter"):
            validate(base, head, {"llm/models.yaml"}, "+    - model_name: gemini-b")

    def test_tenant_tier_cannot_add_hidden_model(self):
        base, head = self.fixtures()
        head["llm/models.yaml"] = NEW.replace(
            "vertex_project: example}\n", "vertex_project: example}\n", 1
        ).replace(
            "      litellm_params: {model: vertex_ai/gemini-b, vertex_project: example}\n",
            "      litellm_params: {model: vertex_ai/gemini-b, vertex_project: example}\n      model_info: {tenant_visible: false}\n",
        )
        head["policies/model-allowlist.yaml"] = ALLOW_B
        with self.assertRaisesRegex(ValueError, "tenant-hidden"):
            validate(
                base,
                head,
                {"llm/models.yaml", "policies/model-allowlist.yaml"},
                "+    - model_name: gemini-b",
            )

    def test_fallbacks_must_name_catalog_entries(self):
        base, head = self.fixtures()
        head["llm/models.yaml"] = (
            NEW + "  router_settings:\n    fallbacks:\n      - gemini-b: [gemini-a]\n"
        )
        self.assertIn(
            "fallback changes require class B",
            validate(base, head, {"llm/models.yaml"}, "+      - gemini-b: [gemini-a]"),
        )
        head["llm/models.yaml"] = (
            NEW + "  router_settings:\n    fallbacks:\n      - gemini-b: [gemini-z]\n"
        )
        with self.assertRaisesRegex(ValueError, "outside the catalog: gemini-z"):
            validate(base, head, {"llm/models.yaml"}, "")
        head["llm/models.yaml"] = NEW + "  router_settings:\n    num_retries: 2\n"
        with self.assertRaisesRegex(ValueError, "may carry only fallbacks"):
            validate(base, head, {"llm/models.yaml"}, "")

    def test_unchanged_fallbacks_keep_an_addition_additive(self):
        base, head = self.fixtures()
        rs = "  router_settings:\n    fallbacks:\n      - gemini-a: [gemini-a2]\n"
        a2 = "    - model_name: gemini-a2\n      litellm_params: {model: vertex_ai/gemini-a2, vertex_project: example}\n"
        base["llm/models.yaml"] = OLD + a2 + rs
        head["llm/models.yaml"] = (
            NEW.replace("    - model_name: gemini-b", a2 + "    - model_name: gemini-b")
            + rs
        )
        head["policies/model-allowlist.yaml"] = ALLOW_B
        self.assertIn(
            "additive catalog change: 1 model",
            validate(
                base,
                head,
                {"llm/models.yaml", "policies/model-allowlist.yaml"},
                "+    - model_name: gemini-b",
            ),
        )


if __name__ == "__main__":
    unittest.main()
