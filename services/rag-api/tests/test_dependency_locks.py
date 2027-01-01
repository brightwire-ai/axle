"""The image and test installs must use consistent, fully hashed locks."""

import re
from importlib import metadata
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PIN = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?==([^\s;]+)(.*)$")
HASH = re.compile(r"--hash=sha256:[0-9a-f]{64}")


def normalize(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def read_lock(text):
    locked = {}
    for raw in text.replace("\\\n", " ").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        match = PIN.match(line)
        assert match, f"Not an exact pin: {line}"
        name = normalize(match.group(1))
        rest = match.group(3).strip()
        assert HASH.search(rest), f"Missing SHA-256 hash: {name}"
        assert not HASH.sub("", rest).strip(), f"Unexpected requirement options: {name}"
        assert name not in locked, f"Duplicate package: {name}"
        locked[name] = (match.group(2), frozenset(HASH.findall(rest)))
    assert locked, "Empty lockfile"
    return locked


def read_input(name):
    direct = []
    for raw in (ROOT / name).read_text().splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line == "-r requirements.in":
            direct.extend(read_input("requirements.in"))
            continue
        match = PIN.match(line)
        assert match and not match.group(3).strip(), f"Unexpected input: {line}"
        direct.append((normalize(match.group(1)), match.group(2)))
    return direct


def lock(name):
    return read_lock((ROOT / name).read_text())


@pytest.mark.parametrize(
    ("source", "compiled"),
    [
        ("requirements.in", "requirements.txt"),
        ("requirements-dev.in", "requirements-dev.txt"),
    ],
)
def test_locks_match_direct_dependencies(source, compiled):
    locked = lock(compiled)
    for name, version in read_input(source):
        assert name in locked, f"{name} is missing from {compiled}"
        assert locked[name][0] == version, f"Regenerate {compiled}: {name} changed"


def test_dev_lock_extends_runtime_lock():
    runtime = lock("requirements.txt")
    dev = lock("requirements-dev.txt")
    for name, value in runtime.items():
        assert dev.get(name) == value, f"Runtime and test locks differ: {name}"
    assert "pytest" not in runtime
    assert "httpx" not in runtime


def test_docker_and_test_manifest_require_hashes():
    docker = (ROOT / "Dockerfile").read_text()
    installs = [line for line in docker.splitlines() if "pip install" in line]
    assert len(installs) == 2
    for line in installs:
        assert "--require-hashes" in line, line
        assert "--only-binary=:all:" in line, line
    build = (ROOT / "build.yaml").read_text()
    installs = [line for line in build.splitlines() if "pip install" in line]
    assert len(installs) == 1
    assert "--require-hashes" in installs[0]
    assert "--only-binary=:all:" in installs[0]


@pytest.mark.parametrize(
    "content",
    [
        "",
        "fastapi==1.0\n",
        "fastapi>=1.0 --hash=sha256:" + "0" * 64 + "\n",
        "fastapi==1.0 --hash=md5:" + "0" * 32 + "\n",
        "--extra-index-url https://example.com/simple\n",
    ],
)
def test_incomplete_locks_are_rejected(content):
    with pytest.raises(AssertionError):
        read_lock(content)


def test_installed_dependencies_match_lock():
    for name, (version, _) in lock("requirements-dev.txt").items():
        assert metadata.version(name) == version, name
