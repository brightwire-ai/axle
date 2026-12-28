"""Optional: mine one exported fixture into a temp palace with the real
`mempalace` CLI and assert the drawer landed in wing `hub-chat`, room = the
channel name.

Skipped unless `mempalace` is on PATH (it is in the memory-archive image; the
plain pytest container does not install it). MP19.1 forwards `mine` to the
HTTP hub in the pod; this test uses `--direct` against a throwaway palace,
the same shape as the P0 spike reproduce steps.
"""

import shutil
import subprocess

import pytest
from conftest import NOW, public_thread
from memory_archive.exporter import run_export


def _run(binary, args):
    return subprocess.run([binary, "--palace"] + args, capture_output=True, text=True)


def test_fixture_mines_into_a_hub_chat_drawer(tmp_path):
    binary = shutil.which("mempalace")
    if binary is None:
        pytest.skip(
            "mempalace CLI not on PATH (present in the image, optional for the pytest run)"
        )

    out = tmp_path / "out"
    run_export(public_thread(), str(out), now_ms=NOW, runid="R1")

    palace = tmp_path / "palace"
    palace.mkdir()
    embedder = _run(binary, [str(palace), "set-embedder", "--model", "minilm"])
    if embedder.returncode != 0:
        pytest.skip(
            f"mempalace set-embedder unavailable: {embedder.stderr.strip()[:200]}"
        )

    fixture = out / "R1" / "town-square" / "root1.jsonl"
    mined = _run(
        binary,
        [
            str(palace),
            "mine",
            str(fixture),
            "--mode",
            "convos",
            "--wing",
            "hub-chat",
            "--direct",
        ],
    )
    assert mined.returncode == 0, mined.stderr.strip()[-500:]

    # A drawer was filed: the palace tree (a directory) carries the wing, the
    # room (channel name) and the thread text.
    blob = b""
    for path in sorted(palace.rglob("*")):
        if path.is_file() and path.stat().st_size < 50 * 1024 * 1024:
            blob += path.read_bytes()
    assert b"hub-chat" in blob
    assert b"town-square" in blob
    assert b"shall we move the archive job to Sunday?" in blob
