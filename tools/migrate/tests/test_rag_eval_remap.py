import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "remap", Path(__file__).resolve().parents[1] / "lib/rag-eval-remap.py"
)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Remap(unittest.TestCase):
    def test_path_mapping_and_connector_missing(self):
        qs = [
            {"id": 1, "expected_source": "gs://docs/a"},
            {"id": 2, "expected_source": "gdrive://missing"},
        ]
        updates, missing = m.plan(
            qs, {"az://st/docs/a"}, set(), [("gs://docs/", "az://st/docs/")]
        )
        self.assertEqual(updates, [(1, "az://st/docs/a")])
        self.assertEqual(
            missing, [{"id": 2, "source": "gdrive://missing", "name": None}]
        )

    def test_missing_mapped_target_is_refused(self):
        self.assertEqual(
            m.plan(
                [{"id": 1, "expected_source": "gs://docs/missing"}],
                set(),
                set(),
                [("gs://docs/", "az://st/docs/")],
            )[0],
            [],
        )
        self.assertEqual(
            len(
                m.plan(
                    [{"id": 1, "expected_source": "gs://docs/missing"}],
                    set(),
                    set(),
                    [("gs://docs/", "az://st/docs/")],
                )[1]
            ),
            1,
        )

    def test_idempotent_and_name_only_gold(self):
        qs = [
            {"id": 1, "expected_source": "az://st/docs/a"},
            {"id": 2, "expected_doc_name": "b"},
        ]
        self.assertEqual(
            m.plan(qs, {"az://st/docs/a"}, {"b"}, [("gs://docs/", "az://st/docs/")]),
            ([], []),
        )

    def test_prefix_boundary(self):
        self.assertEqual(
            m.plan(
                [{"id": 1, "expected_source": "gs://docs-other/a"}],
                {"gs://docs-other/a"},
                set(),
                [("gs://docs/", "az://st/docs/")],
            ),
            ([], []),
        )

    def test_gate_refuses_empty_stale_error_and_regression(self):
        good = dict(n=22, stale=0, errors=0, mrr=0.7973)
        self.assertTrue(m.passes(good, 0.797))
        for bad in [
            dict(n=0),
            dict(stale=1),
            dict(errors=1),
            dict(mrr=None),
            dict(mrr=0.7969),
        ]:
            self.assertFalse(m.passes({**good, **bad}, 0.797))


if __name__ == "__main__":
    unittest.main()
