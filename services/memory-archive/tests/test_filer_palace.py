"""Optional: file a fixture run into a temp palace through the real hub.

Skipped unless the `mempalace` CLI is on PATH (it is in the memory-archive
image; the plain pytest container does not install it). This is the MP19.2
acceptance shape: `mempalace serve` is the single writer on a temp palace, the
filer mines the staged run by forwarding to it (HOME carries the registry
`serve` keeps, exactly as the filer container's HOME does in the gateway pod),
verification searches the same hub over loopback HTTP, and every manifest row
comes back `verified: true` (test_filer.py covers the pass logic with fakes).
"""

import os
import shutil
import socket
import subprocess
import time

import pytest
from conftest import NOW, public_thread
from memory_archive.exporter import run_export
from memory_archive.filer import run_filing
from memory_archive.palace import MineForward, PalaceHub
from memory_archive.storage import open_output

TOKEN = "hub-chat-archive-filer-test"


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _run(binary, args, env):
    return subprocess.run([binary] + args, capture_output=True, text=True, env=env)


def test_fixture_run_files_through_a_served_palace(tmp_path):
    binary = shutil.which("mempalace")
    if binary is None:
        pytest.skip(
            "mempalace CLI not on PATH (present in the image, optional for the pytest run)"
        )

    staging = tmp_path / "staging"
    run_export(public_thread(), str(staging), now_ms=NOW, runid="R1")
    manifest = staging / "R1" / "manifest.jsonl"
    old = time.time() - 3600  # the manifest must look stable to the filer
    os.utime(manifest, (old, old))
    rows = open_output(str(staging)).read_manifest("R1")
    assert rows and rows[0]["rootId"] == "root1"

    home = tmp_path / "home"
    (home / "config").mkdir(parents=True)
    palace = home / "palace"
    palace.mkdir()
    tmpdir = tmp_path / "tmp"
    tmpdir.mkdir()
    env = dict(
        os.environ,
        HOME=str(home),
        TMPDIR=str(tmpdir),
        HF_HUB_OFFLINE="1",
        ANONYMIZED_TELEMETRY="False",
        MEMPALACE_PALACE_PATH=str(palace),
        MEMPALACE_CONFIG_DIR=str(home / "config"),
    )
    if (
        _run(
            binary, ["--palace", str(palace), "set-embedder", "--model", "minilm"], env
        ).returncode
        != 0
    ):
        pytest.skip("mempalace set-embedder unavailable")

    port = _free_port()
    # `--palace` goes AFTER `serve`: 3.11.0's serve subparser declares its own
    # --palace (default none) and overwrites the global option, so the global
    # form silently serves <MEMPALACE_CONFIG_DIR>/palace, an empty palace (hub
    # fix 2026-11-16, runbook agent-memory.md "serve and --palace"). The pod's
    # mempalace-hub container uses this argv plus the MEMPALACE_PALACE_PATH
    # backstop; the test mirrors it so the served palace is the one the filer
    # targets, and the registry under HOME points at it.
    serve = subprocess.Popen(
        [
            binary,
            "serve",
            "--palace",
            str(palace),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
        ],
        env=dict(env, MEMPALACE_MCP_HTTP_TOKEN=TOKEN),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.time() + 60
        while True:
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=1):
                    break
            except OSError as exc:
                if time.time() > deadline:
                    raise AssertionError(
                        "mempalace serve did not listen within 60s"
                    ) from exc
                time.sleep(0.5)

        out = open_output(str(staging))
        hub = PalaceHub(f"http://127.0.0.1:{port}/mcp", TOKEN)
        mine = MineForward(str(home), mempalace_bin=binary)
        summary = run_filing(out, hub, mine, str(tmp_path / "work"))

        assert summary["filed"] == 1, summary
        record = out.read_filed()[-1]
        assert record["complete"] is True
        assert record["rows"] >= 1 and record["verified"] == record["rows"]
        assert record["wing"] == "hub-chat" and record["agent"] == "hub-chat-archive"
        # Every row verified, so the staged run directory was deleted.
        assert not (staging / "R1").exists()
        # The drawer is searchable in the wing: a phrase from the thread returns it.
        hits = hub.search("Sunday 04:00 UTC works", "hub-chat")
        assert hits, "the filed thread is searchable in wing hub-chat"
    finally:
        serve.terminate()
        try:
            serve.wait(timeout=30)
        except subprocess.TimeoutExpired:
            serve.kill()
            serve.wait(timeout=10)
