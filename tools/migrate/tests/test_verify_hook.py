import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "verify_hook", Path(__file__).parents[1] / "lib/verify-hook.py"
)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def app(
    phase="Succeeded",
    hook="Succeeded",
    name="module-rag-api-verify",
    namespace="spoke-alpha",
):
    return {
        "metadata": {"name": "spoke-alpha-rag-api"},
        "spec": {"destination": {"namespace": "spoke-alpha"}},
        "status": {
            "sync": {"status": "Synced"},
            "health": {"status": "Healthy"},
            "operationState": {
                "phase": phase,
                "finishedAt": "2026-10-01T00:00:00Z",
                "syncResult": {
                    "resources": [
                        {
                            "kind": "Job",
                            "name": name,
                            "namespace": namespace,
                            "hookType": "PostSync",
                            "hookPhase": hook,
                        }
                    ]
                },
            },
        },
    }


class HookEvidence(unittest.TestCase):
    def test_expired_success_is_accepted_only_with_current_healthy_application(self):
        self.assertEqual(
            m.verify(app(), None, "module-rag-api-verify"),
            "Complete (Argo PostSync, Job expired)",
        )
        for kind in ["sync", "health"]:
            a = app()
            a["status"][kind]["status"] = "Unknown"
            self.assertNotIn("Complete", m.verify(a, None, "module-rag-api-verify"))

    def test_failed_unfinished_missing_wrong_namespace_or_name_is_not_success(self):
        for a in [
            app(phase="Failed"),
            app(phase="Running"),
            app(hook="Failed"),
            app(hook="Running"),
            app(name="other"),
            app(namespace="spoke-other"),
            {},
        ]:
            self.assertNotIn("Complete", m.verify(a, None, "module-rag-api-verify"))

    def test_present_job_takes_precedence_over_old_success(self):
        failed = {"status": {"conditions": [{"type": "Failed", "status": "True"}]}}
        running = {"status": {"active": 1}}
        passed = {"status": {"conditions": [{"type": "Complete", "status": "True"}]}}
        self.assertEqual(m.verify(app(), failed, "module-rag-api-verify"), "Failed")
        self.assertEqual(m.verify(app(), running, "module-rag-api-verify"), "Pending")
        self.assertEqual(m.verify(app(), passed, "module-rag-api-verify"), "Complete")
        self.assertNotIn(
            "Complete", m.verify(app(), {"lookup_error": True}, "module-rag-api-verify")
        )


if __name__ == "__main__":
    unittest.main()
