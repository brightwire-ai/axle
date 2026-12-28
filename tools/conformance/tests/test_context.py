"""Pod container matching: regular containers, native sidecars, and plain init containers.

A native sidecar is an init container with restartPolicy Always. Checks that exec into the
gateway sidecar (secrets-isolation, identity-tokens, objects-roundtrip) and the running-image
check (release-pins) have to see that container. A plain init container must not match.
"""

import os
import shutil
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from conformance.checks.cluster import _running_images  # noqa: E402
from conformance.checks.identity import _image_pin  # noqa: E402
from conformance.context import Context  # noqa: E402
from conformance.fleet import Fleet  # noqa: E402
from fakes import D1, D2, A, Scenario, registry  # noqa: E402

NS = f"spoke-{A}"
SELECTOR = "axle.dev/component=gateway"
SIDECAR_DIGEST = "sha256:" + "1" * 64


def _labels():
    return {"axle.dev/component": "gateway"}


def _pod(name, spec, status=None):
    return {
        "metadata": {"namespace": NS, "name": name, "labels": _labels()},
        "spec": spec,
        "status": status or {"phase": "Running"},
    }


def native_sidecar_spec(image=f"example/sidecar@{SIDECAR_DIGEST}"):
    """Gateway pod: sidecar is a native sidecar; the boot inits are plain."""
    return {
        "initContainers": [
            {"name": "unpack-pack", "image": "example/unpack:1"},
            {"name": "verify-pack", "image": "example/verify:1"},
            {"name": "compose-config", "image": "example/compose:1"},
            {"name": "sidecar", "image": image, "restartPolicy": "Always"},
        ],
        "containers": [
            {"name": "gateway", "image": "example/gateway:1"},
            {"name": "browser", "image": "example/browser:1"},
        ],
    }


def classic_sidecar_spec():
    """Gateway pod: sidecar is a regular container; the boot init is plain."""
    return {
        "initContainers": [{"name": "unpack-pack", "image": "example/unpack:1"}],
        "containers": [
            {"name": "gateway", "image": "example/gateway:1"},
            {"name": "sidecar", "image": f"example/sidecar@{SIDECAR_DIGEST}"},
        ],
    }


def plain_init_spec(restart_policy=None):
    """Gateway pod whose only sidecar is a plain init container."""
    init = {"name": "sidecar", "image": f"example/sidecar@{SIDECAR_DIGEST}"}
    if restart_policy is not None:
        init["restartPolicy"] = restart_policy
    return {
        "initContainers": [
            init,
            {
                "name": "unpack-pack",
                "image": "example/unpack:1",
                "restartPolicy": "Never",
            },
        ],
        "containers": [{"name": "gateway", "image": "example/gateway:1"}],
    }


def _running_status(name, image, image_id, ready):
    return {
        "name": name,
        "ready": ready,
        "image": image,
        "imageID": image_id,
        "state": {"running": {"startedAt": "2026-12-07T00:00:00Z"}},
    }


def _completed_init(name, image, image_id, ready):
    return {
        "name": name,
        "ready": ready,
        "image": image,
        "imageID": image_id,
        "state": {"terminated": {"exitCode": 0, "reason": "Completed"}},
    }


class FindPodTest(unittest.TestCase):
    def setUp(self):
        self.scenario = Scenario("gcp")
        self.addCleanup(shutil.rmtree, self.scenario.tmp, True)
        self.ctx = Context(
            provider="gcp",
            fleet=Fleet(self.scenario.fleet_root),
            runner=self.scenario,
            net=self.scenario,
            run_id="20261207T000000Z-abcdef",
            report_dir=self.scenario.report_dir,
            tenants=[A],
            env={},
        )

    def _set_pods(self, pods):
        self.scenario.objects["pod"] = pods

    def test_native_sidecar_matches_and_plain_inits_do_not(self):
        self._set_pods([_pod("gateway-native", native_sidecar_spec())])
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR, "sidecar"), "gateway-native")
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR, "gateway"), "gateway-native")
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR, "browser"), "gateway-native")
        for name in ("unpack-pack", "verify-pack", "compose-config"):
            self.assertIsNone(self.ctx.find_pod(NS, SELECTOR, name), name)

    def test_classic_sidecar_still_matches(self):
        self._set_pods([_pod("gateway-classic", classic_sidecar_spec())])
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR, "sidecar"), "gateway-classic")
        self.assertIsNone(self.ctx.find_pod(NS, SELECTOR, "unpack-pack"))

    def test_plain_init_container_does_not_match(self):
        self._set_pods(
            [
                _pod("gateway-init", plain_init_spec()),
                _pod("gateway-never", plain_init_spec("Never")),
                _pod("gateway-onfailure", plain_init_spec("OnFailure")),
            ]
        )
        self.assertIsNone(self.ctx.find_pod(NS, SELECTOR, "sidecar"))
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR, "gateway"), "gateway-init")

    def test_plain_init_pod_is_skipped_for_a_later_native_sidecar(self):
        self._set_pods(
            [
                _pod("gateway-init", plain_init_spec("Never")),
                _pod("gateway-native", native_sidecar_spec()),
            ]
        )
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR, "sidecar"), "gateway-native")

    def test_no_container_filter_returns_the_running_pod(self):
        self._set_pods([_pod("gateway-native", native_sidecar_spec())])
        self.assertEqual(self.ctx.find_pod(NS, SELECTOR), "gateway-native")


class ImageAndStatusTest(unittest.TestCase):
    def setUp(self):
        self.scenario = Scenario("gcp")
        self.addCleanup(shutil.rmtree, self.scenario.tmp, True)
        self.ctx = Context(
            provider="gcp",
            fleet=Fleet(self.scenario.fleet_root),
            runner=self.scenario,
            net=self.scenario,
            run_id="20261207T000000Z-abcdef",
            report_dir=self.scenario.report_dir,
            tenants=[A],
            env={},
        )
        self.reg = registry("gcp")

    def test_image_pin_reads_a_native_sidecar_and_ignores_a_plain_init(self):
        native = _pod("gateway-native", native_sidecar_spec(f"{self.reg}/sidecar@{D1}"))
        plain = _pod("gateway-init", plain_init_spec())
        self.scenario.objects["pod"] = [native, plain]
        self.assertEqual(
            _image_pin(self.ctx, NS, "gateway-native", "sidecar"),
            "sidecar@sha256:111111111111",
        )
        self.assertEqual(_image_pin(self.ctx, NS, "gateway-init", "sidecar"), "?")
        classic = _pod("gateway-classic", classic_sidecar_spec())
        classic["spec"]["containers"][1]["image"] = f"{self.reg}/sidecar@{D1}"
        self.scenario.objects["pod"].append(classic)
        self.assertEqual(
            _image_pin(self.ctx, NS, "gateway-classic", "sidecar"),
            "sidecar@sha256:111111111111",
        )

    def test_running_images_include_native_sidecar_status_not_a_ready_init(self):
        side_image = f"{self.reg}/sidecar@{D2}"
        gate_image = f"{self.reg}/gateway@{D1}"
        init_image = "docker.io/library/busybox:1.36"
        init_id = "docker.io/library/busybox@sha256:" + "a" * 64
        pod = _pod(
            "gateway-native",
            {
                "initContainers": [
                    {"name": "unpack-pack", "image": init_image},
                    {
                        "name": "sidecar",
                        "image": side_image,
                        "restartPolicy": "Always",
                    },
                ],
                "containers": [{"name": "gateway", "image": gate_image}],
            },
            {
                "phase": "Running",
                "initContainerStatuses": [
                    _completed_init("unpack-pack", init_image, init_id, ready=True),
                    _running_status(
                        "sidecar", side_image, f"{self.reg}/sidecar@{D2}", ready=False
                    ),
                ],
                "containerStatuses": [
                    _running_status(
                        "gateway", gate_image, f"{self.reg}/gateway@{D1}", ready=False
                    )
                ],
            },
        )
        classic = _pod(
            "gateway-classic",
            classic_sidecar_spec(),
            {
                "phase": "Running",
                "initContainerStatuses": [
                    _completed_init(
                        "unpack-pack",
                        init_image,
                        init_id,
                        ready=True,
                    )
                ],
                "containerStatuses": [
                    _running_status(
                        "gateway",
                        "example/gateway:1",
                        f"example/gateway@{D1}",
                        ready=True,
                    ),
                    _running_status(
                        "sidecar",
                        f"example/sidecar@{D1}",
                        f"example/sidecar@{D1}",
                        ready=True,
                    ),
                ],
            },
        )
        self.scenario.objects["pod"] = [pod, classic]
        rows = _running_images(self.ctx, [NS])
        by_pod = {}
        for ns, name, container, image, digest in rows:
            self.assertEqual(ns, NS)
            by_pod.setdefault(name, {})[container] = (image, digest)
        self.assertEqual(set(by_pod["gateway-native"]), {"gateway", "sidecar"})
        self.assertEqual(by_pod["gateway-native"]["sidecar"], (side_image, D2))
        self.assertEqual(by_pod["gateway-native"]["gateway"][1], D1)
        self.assertNotIn("unpack-pack", by_pod["gateway-native"])
        self.assertEqual(set(by_pod["gateway-classic"]), {"gateway", "sidecar"})
        self.assertNotIn("unpack-pack", by_pod["gateway-classic"])
        self.assertNotIn(init_image, [image for _, _, _, image, _ in rows])


def _as_native_sidecar(pod):
    """Move a classic sidecar container into initContainers with restartPolicy Always."""
    spec = pod["spec"]
    containers = spec.get("containers") or []
    side = next(c for c in containers if c.get("name") == "sidecar")
    spec["containers"] = [c for c in containers if c.get("name") != "sidecar"]
    spec["initContainers"] = [
        {"name": "unpack-pack", "image": "example/unpack:1"},
        {"name": "verify-pack", "image": "example/verify:1"},
        {"name": "compose-config", "image": "example/compose:1"},
        {**side, "restartPolicy": "Always"},
    ]
    status = pod.setdefault("status", {})
    statuses = status.get("containerStatuses") or []
    side_st = [st for st in statuses if st.get("name") == "sidecar"]
    for st in side_st:
        st["ready"] = True
        st["state"] = {"running": {"startedAt": "2026-12-07T00:00:00Z"}}
    status["containerStatuses"] = [st for st in statuses if st.get("name") != "sidecar"]
    status["initContainerStatuses"] = [
        _completed_init(
            "unpack-pack",
            "example/unpack:1",
            "example/unpack@sha256:" + "b" * 64,
            ready=True,
        ),
        _completed_init(
            "verify-pack",
            "example/verify:1",
            "example/verify@sha256:" + "c" * 64,
            ready=False,
        ),
        _completed_init(
            "compose-config",
            "example/compose:1",
            "example/compose@sha256:" + "d" * 64,
            ready=True,
        ),
        *side_st,
    ]
    return pod


class NativeSidecarChecksTest(unittest.TestCase):
    def test_sidecar_checks_exec_the_native_sidecar(self):
        s = Scenario("gcp")
        self.addCleanup(shutil.rmtree, s.tmp, True)
        for pod in s.objects["pod"]:
            if (pod["metadata"].get("labels") or {}).get(
                "axle.dev/component"
            ) == "gateway":
                _as_native_sidecar(pod)
        rc = s.run_main(
            "--check",
            "secrets-isolation",
            "--check",
            "identity-tokens",
            "--check",
            "objects-roundtrip",
        )
        self.assertEqual(rc, 0, s.stdout)
        for name in ("secrets-isolation", "identity-tokens", "objects-roundtrip"):
            check = s.check(name)
            text = "\n".join(check["evidence"]) + "\n" + check["summary"]
            self.assertEqual(check["status"], "PASS", text)
            self.assertNotIn("no Running gateway pod with a sidecar container", text)
        execs = [
            call for call in s.calls if call[:2] == ["kubectl", "exec"] and "-c" in call
        ]
        self.assertTrue(execs)
        for call in execs:
            if call[call.index("-n") + 2].startswith("gateway-"):
                self.assertEqual(call[call.index("-c") + 1], "sidecar")

    def test_release_pins_counts_a_native_sidecar_and_skips_a_plain_init(self):
        s = Scenario("gcp")
        self.addCleanup(shutil.rmtree, s.tmp, True)
        reg = registry("gcp")
        init_image = "docker.io/library/busybox:1.36"
        s.objects["pod"].append(
            _pod(
                "gateway-native",
                {
                    "initContainers": [
                        {"name": "unpack-pack", "image": init_image},
                        {
                            "name": "sidecar",
                            "image": f"{reg}/sidecar@{D2}",
                            "restartPolicy": "Always",
                        },
                    ],
                    "containers": [
                        {"name": "gateway", "image": f"{reg}/gateway@{D1}"},
                    ],
                },
                {
                    "phase": "Running",
                    "initContainerStatuses": [
                        _completed_init(
                            "unpack-pack",
                            init_image,
                            "docker.io/library/busybox@sha256:" + "a" * 64,
                            ready=True,
                        ),
                        _running_status(
                            "sidecar",
                            f"{reg}/sidecar@{D2}",
                            f"{reg}/sidecar@{D2}",
                            ready=True,
                        ),
                    ],
                    "containerStatuses": [
                        _running_status(
                            "gateway",
                            f"{reg}/gateway@{D1}",
                            f"{reg}/gateway@{D1}",
                            ready=True,
                        )
                    ],
                },
            )
        )
        rc = s.run_main("--check", "release-pins")
        check = s.check("release-pins")
        text = "\n".join(check["evidence"]) + "\n" + check["summary"]
        self.assertEqual(rc, 1, text)
        self.assertEqual(check["status"], "FAIL", text)
        self.assertIn(
            f"{NS}/gateway-native:sidecar runs {reg}/sidecar@sha256:2222", text
        )
        self.assertNotIn("unpack-pack", text)
        self.assertNotIn("busybox", text)
