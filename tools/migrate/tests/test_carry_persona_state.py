"""Offline tests for tools/migrate/lib/carry_persona_state.py and carry-persona-state.sh.

    python3 -m unittest -v tools/migrate/tests/test_carry_persona_state.py

No cluster, no network. The fixtures mirror only the live directory and file NAMES of the hub gateway
state volume (post-B/pre-A and post-A shapes); every byte in them is synthetic. The wrapper tests put a
fake `kubectl` first on PATH; CARRY_TEST_BASH selects the bash that runs the wrapper (default: `bash`).
"""

import contextlib
import hashlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
MIGRATE = os.path.dirname(HERE)
LIB = os.path.join(MIGRATE, "lib")
WRAPPER = os.path.join(MIGRATE, "carry-persona-state.sh")
sys.path.insert(0, LIB)

import carry_persona_state as carry  # noqa: E402

MARKER = "PRIVACY-MARKER-4f1d9c2e7a"
LIVE_AFTER_B = "main,sonya-support,mateo-reliability,diego-deployment,miguel-model-ops"
LIVE_AFTER_A = LIVE_AFTER_B + ",engineering,reviewer"
PACK_IDENTITY = (
    "# IDENTITY.md\n\n- **Name:** Gabriela\n"
    "- **agentId:** `reviewer` (the hub's standard reviewer seat; was `governance` until hub pack 0.2.0)\n"
)
# Mirrors services/sidecar/src/specialists.js renderIdentity; update both together.
RUNTIME_IDENTITY = "# IDENTITY\n\n- Name: Accounting\n- agentId: `accounting`\n"
GENERIC_IDENTITY = (
    "# IDENTITY.md - Who Am I?\n\n- **Name:**\n- **Creature:**\n- **Vibe:**\n"
)
SIDECAR_HEADER = (
    "// Tenant-owned overlay (agents.local.json5). Written by the Axle sidecar from an approved request;\n"
    "// the operator base owns everything outside the overlay contract (PRD 10.5).\n"
)
JSON5_SEED = """// Hub agent team (overlay seed). Seeded from the hub pack on first boot only; the Control API
// edits this file afterwards. The base owns agents.defaults and ownership=explicit.
{
  entries: {
    main: { name: "Carlos — Chief of Staff" },
    "sonya-support": { name: "Sonya — Support" },
    governance: { name: 'Gabriela — Governance', description: "audit, policy: reviews" },
    reviewer: { name: "Gabriela — Reviewer", model: "litellm/gemini-2.5-pro", },
  },
}
"""
FROM_ARGS = ["--from", "governance", "--to", "reviewer"]


# ---- fixture helpers ----------------------------------------------------------------------------------------
def write(path, data, mode=0o640):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    with open(path, "wb") as f:
        f.write(data)
    os.chmod(path, mode)


def read(path):
    with open(path, "rb") as f:
        return f.read()


def sha(path):
    return hashlib.sha256(read(path)).hexdigest()


def tree_digest(top):
    """Paths, types, modes and contents (not mtimes) of everything under top."""
    h = hashlib.sha256()
    if not os.path.lexists(top):
        return "absent"
    for dirpath, dirnames, filenames in os.walk(top):
        dirnames.sort()
        rel = os.path.relpath(dirpath, top)
        h.update((f"D {rel} {stat.S_IMODE(os.lstat(dirpath).st_mode):o}\n").encode())
        names = sorted(
            filenames
            + [d for d in dirnames if os.path.islink(os.path.join(dirpath, d))]
        )
        for f in names:
            p = os.path.join(dirpath, f)
            st = os.lstat(p)
            rp = os.path.relpath(p, top)
            if stat.S_ISLNK(st.st_mode):
                h.update((f"L {rp} -> {os.readlink(p)}\n").encode())
            else:
                h.update((f"F {rp} {stat.S_IMODE(st.st_mode):o} {sha(p)}\n").encode())
    return h.hexdigest()


def roster_sidecar(ids):
    return (
        SIDECAR_HEADER
        + json.dumps({"entries": {i: {"name": i.title()} for i in ids}}, indent=2)
        + "\n"
    )


def build_fixture_a(root):
    """Post-B / pre-A: governance removed from the roster, reviewer seeded by the pack, not registered."""
    gw = os.path.join(root, "workspace", "governance")
    for name in ("AGENTS", "ENVIRONMENT", "IDENTITY", "MEMORY", "SOUL", "USER"):
        write(
            os.path.join(gw, name + ".md"),
            f"# {name}.md (governance)\n\n{MARKER} {name}\n",
            0o640,
        )
    write(
        os.path.join(gw, "memory", "2026-09-24.md"),
        f"# 2026-09-24\n\n- governance daily {MARKER}\n",
        0o600,
    )
    agent = os.path.join(root, "runtime", "agents", "governance", "agent")
    for name in (
        "openclaw-agent.sqlite",
        "openclaw-agent.sqlite-wal",
        "openclaw-agent.sqlite-shm",
        ".generation-lock.sqlite",
    ):
        write(
            os.path.join(agent, name),
            b"SQLite format 3\x00" + MARKER.encode() + b"\x00" * 64,
            0o600,
        )
    write(
        os.path.join(agent, "workshop-skills", "governance-reviews", "SKILL.md"),
        f"---\nname: governance-reviews\n---\n\n{MARKER} workshop skill body\n",
        0o644,
    )
    rv = os.path.join(root, "workspace", "reviewer")
    os.makedirs(os.path.join(rv, "memory"), mode=0o750)
    write(os.path.join(rv, "SOUL.md"), "# SOUL.md (pack 0.2.2 reviewer)\n")
    write(os.path.join(rv, "AGENTS.md"), "# AGENTS.md (pack 0.2.2 reviewer)\n")
    write(os.path.join(rv, "IDENTITY.md"), PACK_IDENTITY)
    write(os.path.join(rv, "MEMORY.md"), "# MEMORY.md (pack 0.2.2 reviewer)\n")
    write(os.path.join(rv, "ENVIRONMENT.md"), "# ENVIRONMENT.md (platform-owned)\n")
    write(
        os.path.join(root, "overlay", "agents.local.json5"),
        roster_sidecar(LIVE_AFTER_B.split(",")),
    )
    os.makedirs(os.path.join(root, "workspace", "main"), exist_ok=True)
    write(os.path.join(root, "workspace", "main", "SOUL.md"), "# main\n")


def build_fixture_b(root):
    """Post-A re-run: fixture (a) plus a registered reviewer that wrote its own USER.md and daily."""
    build_fixture_a(root)
    os.makedirs(os.path.join(root, "runtime", "agents", "reviewer", "agent"))
    write(
        os.path.join(
            root, "runtime", "agents", "reviewer", "agent", "openclaw-agent.sqlite"
        ),
        b"SQLite format 3\x00",
    )
    write(
        os.path.join(root, "workspace", "reviewer", "USER.md"),
        "# USER.md (reviewer's own)\n",
    )
    write(
        os.path.join(root, "workspace", "reviewer", "memory", "2026-09-24.md"),
        "# 2026-09-24\n\n- reviewer daily\n",
    )
    write(
        os.path.join(root, "overlay", "agents.local.json5"),
        roster_sidecar(LIVE_AFTER_A.split(",")),
    )


def build_fixture_runtime(root):
    """A retired source and an already-live runtime successor, without a pack marker or bootstrap."""
    build_fixture_a(root)
    target = os.path.join(root, "workspace", "accounting")
    os.rename(os.path.join(root, "workspace", "reviewer"), target)
    write(os.path.join(target, "IDENTITY.md"), RUNTIME_IDENTITY)
    os.makedirs(os.path.join(root, "runtime", "agents", "accounting", "agent"))
    write(
        os.path.join(root, "overlay", "agents.local.json5"),
        roster_sidecar((LIVE_AFTER_B + ",accounting").split(",")),
    )


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = carry.main(argv)
    text = out.getvalue()
    summary = json.loads(text) if text.strip() else None
    return code, summary, text, err.getvalue()


class Base(unittest.TestCase):
    fixture = staticmethod(build_fixture_a)

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="carry-test-")
        self.root = os.path.join(self.tmp, "state")
        os.makedirs(self.root)
        self.fixture(self.root)
        self.ws = os.path.join(self.root, "workspace")
        self.rv = os.path.join(self.ws, "reviewer")
        self.gw = os.path.join(self.ws, "governance")
        self.legacy = os.path.join(self.rv, "legacy-governance")
        self.outputs = []

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def argv(self, *extra, live=LIVE_AFTER_B):
        a = ["--root", self.root] + FROM_ARGS + ["--date", "2026-09-24"]
        if live is not None:
            a += ["--live-agents", live]
        return a + list(extra)

    def run_carry(self, *extra, live=LIVE_AFTER_B):
        code, summary, out, err = run_main(self.argv(*extra, live=live))
        self.outputs.append(out + err)
        return code, summary, err

    def source_digest(self):
        return tree_digest(self.gw) + tree_digest(
            os.path.join(self.root, "runtime", "agents", "governance")
        )

    def ops(self, summary, op):
        return [a for a in summary["actions"] if a["op"] == op]

    def action_for(self, summary, dst_rel):
        hits = [a for a in summary["actions"] if a.get("dst") == dst_rel]
        self.assertEqual(len(hits), 1, f"one action for {dst_rel}: {hits!r}")
        return hits[0]


class TestRuntimeSuccessor(Base):
    fixture = staticmethod(build_fixture_runtime)

    def setUp(self):
        super().setUp()
        self.rv = os.path.join(self.ws, "accounting")
        self.legacy = os.path.join(self.rv, "legacy-governance")

    def argv(self, *extra, live=LIVE_AFTER_B):
        if live is not None:
            live += ",accounting"
        a = [
            "--root",
            self.root,
            "--from",
            "governance",
            "--to",
            "accounting",
            "--date",
            "2026-11-10",
        ]
        if live is not None:
            a += ["--live-agents", live]
        return a + list(extra)

    def assert_keep_adopt(self, summary):
        carried = {
            a["op"] for a in summary["actions"] if a["op"] not in ("skip", "retain")
        }
        self.assertTrue(carried)
        self.assertLessEqual(carried, {"keep", "adopt"})

    def test_runtime_carry_and_reconcile_preserve_carried_state(self):
        before = tree_digest(self.root)
        source = self.source_digest()
        code, summary, err = self.run_carry()
        self.assertEqual(code, 0, err)
        self.assertEqual(tree_digest(self.root), before)
        self.assertIn("copy", summary["counts"])
        code, summary, err = self.run_carry("--apply")
        self.assertEqual(code, 0, err)
        for name in ("AGENTS.md", "SOUL.md", "IDENTITY.md", "MEMORY.md", "USER.md"):
            self.assertEqual(
                read(os.path.join(self.legacy, name)), read(os.path.join(self.gw, name))
            )
        skill = os.path.join("workshop-skills", "governance-reviews", "SKILL.md")
        self.assertEqual(
            read(os.path.join(self.legacy, skill)),
            read(
                os.path.join(
                    self.root, "runtime", "agents", "governance", "agent", skill
                )
            ),
        )
        self.assertEqual(
            read(os.path.join(self.rv, "memory", "2026-09-24.md")),
            read(os.path.join(self.gw, "memory", "2026-09-24.md")),
        )
        self.assertEqual(
            read(os.path.join(self.rv, "USER.md")),
            read(os.path.join(self.gw, "USER.md")),
        )
        code, summary, err = self.run_carry()
        self.assertEqual(code, 0, err)
        self.assert_keep_adopt(summary)
        preserved = (
            tree_digest(os.path.join(self.rv, "memory")),
            read(os.path.join(self.rv, "USER.md")),
            tree_digest(self.legacy),
        )
        # Sidecar reconcile rewrites platform charter files, leaving carried user state alone.
        write(os.path.join(self.rv, "AGENTS.md"), "Fresh runtime instructions\n")
        write(os.path.join(self.rv, "SOUL.md"), "Fresh runtime soul\n")
        write(os.path.join(self.rv, "IDENTITY.md"), RUNTIME_IDENTITY)
        code, summary, err = self.run_carry()
        self.assertEqual(code, 0, err)
        self.assert_keep_adopt(summary)
        self.assertEqual(
            (
                tree_digest(os.path.join(self.rv, "memory")),
                read(os.path.join(self.rv, "USER.md")),
                tree_digest(self.legacy),
            ),
            preserved,
        )
        self.assertEqual(self.source_digest(), source)

    def test_runtime_name_only_identity_refused(self):
        write(
            os.path.join(self.rv, "IDENTITY.md"), "# IDENTITY\n\n- Name: Accounting\n"
        )
        before = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            self.assertEqual(self.run_carry(*extra)[0], 3)
        self.assertEqual(tree_digest(self.root), before)

    def test_runtime_bootstrap_refused(self):
        write(os.path.join(self.rv, "BOOTSTRAP.md"), "Bootstrap pending\n")
        before = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            self.assertEqual(self.run_carry(*extra)[0], 3)
        self.assertEqual(tree_digest(self.root), before)

    def test_runtime_source_in_live_or_overlay_roster_refused(self):
        before = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            self.assertEqual(
                self.run_carry(*extra, live=LIVE_AFTER_B + ",governance")[0], 3
            )
        self.assertEqual(tree_digest(self.root), before)
        write(
            os.path.join(self.root, "overlay", "agents.local.json5"),
            roster_sidecar((LIVE_AFTER_B + ",accounting,governance").split(",")),
        )
        before = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            self.assertEqual(self.run_carry(*extra)[0], 3)
        self.assertEqual(tree_digest(self.root), before)

    def test_runtime_same_date_collision_archived_with_reason_and_idempotent(self):
        daily = os.path.join("memory", "2026-11-10.md")
        predecessor = b"# 2026-11-10\nPredecessor categorisation fact.\n"
        successor = b"# 2026-11-10\nSuccessor month-end fact.\n"
        write(os.path.join(self.gw, daily), predecessor)
        write(os.path.join(self.rv, daily), successor)
        source = self.source_digest()
        code, summary, err = self.run_carry("--apply")
        self.assertEqual(code, 0, err)
        self.assertEqual(read(os.path.join(self.rv, daily)), successor)
        self.assertEqual(
            read(os.path.join(self.legacy, "conflicts", daily)), predecessor
        )
        action = self.action_for(
            summary,
            "workspace/accounting/legacy-governance/conflicts/memory/2026-11-10.md",
        )
        self.assertEqual(action["op"], "conflict-archived")
        self.assertTrue(action["reason"])
        self.assertEqual(action["kept"], "workspace/accounting/memory/2026-11-10.md")
        after = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            code, summary, err = self.run_carry(*extra)
            self.assertEqual(code, 0, err)
            self.assert_keep_adopt(summary)
            self.assertEqual(tree_digest(self.root), after)
        self.assertEqual(self.source_digest(), source)


# ---- T1 - T5 --------------------------------------------------------------------------------------------------
class TestCarryBasics(Base):
    def test_t1_dry_run_writes_nothing(self):
        before = tree_digest(self.root)
        code, s, _ = self.run_carry()
        self.assertEqual(code, 0)
        self.assertEqual(tree_digest(self.root), before)
        self.assertFalse(s["apply"])
        self.assertEqual(s["mode"], "carry")
        self.assertEqual(s["status"], "ok")
        self.assertTrue(s["liveCheck"]["checked"])
        planned = {(a["op"], a["dst"]) for a in s["actions"]}
        for dst in (
            "workspace/reviewer/memory/2026-09-24.md",
            "workspace/reviewer/USER.md",
            "workspace/reviewer/legacy-governance/SOUL.md",
            "workspace/reviewer/legacy-governance/workshop-skills/governance-reviews/SKILL.md",
        ):
            self.assertIn(("copy", dst), planned)
        self.assertIn(
            ("generate", "workspace/reviewer/legacy-governance/README.md"), planned
        )
        self.assertIn(
            ("generate", "workspace/reviewer/memory/legacy-governance.md"), planned
        )
        self.assertFalse(os.path.exists(self.legacy))

    def test_t2_apply_fixture_a(self):
        seed = {
            n: read(os.path.join(self.rv, n))
            for n in ("SOUL.md", "AGENTS.md", "IDENTITY.md", "MEMORY.md")
        }
        src_before = self.source_digest()
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0, s)
        self.assertTrue(s["apply"])
        for n, data in seed.items():
            self.assertEqual(read(os.path.join(self.rv, n)), data, n)
        for n in ("AGENTS.md", "IDENTITY.md", "MEMORY.md", "SOUL.md", "USER.md"):
            self.assertEqual(
                read(os.path.join(self.legacy, n)), read(os.path.join(self.gw, n)), n
            )
        for n in ("README.md", ".carry-manifest.json"):
            self.assertTrue(os.path.isfile(os.path.join(self.legacy, n)), n)
        skill = os.path.join("workshop-skills", "governance-reviews", "SKILL.md")
        self.assertEqual(
            read(os.path.join(self.legacy, skill)),
            read(
                os.path.join(
                    self.root, "runtime", "agents", "governance", "agent", skill
                )
            ),
        )
        self.assertFalse(os.path.lexists(os.path.join(self.legacy, "ENVIRONMENT.md")))
        self.assertEqual(
            read(os.path.join(self.rv, "memory", "2026-09-24.md")),
            read(os.path.join(self.gw, "memory", "2026-09-24.md")),
        )
        self.assertTrue(
            os.path.isfile(os.path.join(self.rv, "memory", "legacy-governance.md"))
        )
        self.assertEqual(
            read(os.path.join(self.rv, "USER.md")),
            read(os.path.join(self.gw, "USER.md")),
        )
        self.assertFalse(os.path.lexists(os.path.join(self.rv, "skills")))
        for dirpath, _d, files in os.walk(self.rv):
            for f in files:
                self.assertNotRegex(
                    f, r"(\.sqlite|-wal$|-shm$|-journal$)", os.path.join(dirpath, f)
                )
                self.assertFalse(f.startswith(".carry-tmp-"), f)
        self.assertFalse(os.path.lexists(os.path.join(self.legacy, ".carry.lock")))
        self.assertFalse(
            os.path.lexists(os.path.join(self.root, "runtime", "agents", "reviewer"))
        )
        self.assertEqual(self.source_digest(), src_before)
        # modes: source mode kept, new directories 0750
        self.assertEqual(
            stat.S_IMODE(
                os.stat(os.path.join(self.rv, "memory", "2026-09-24.md")).st_mode
            ),
            0o600,
        )
        self.assertEqual(
            stat.S_IMODE(os.stat(os.path.join(self.legacy, skill)).st_mode), 0o644
        )
        self.assertEqual(stat.S_IMODE(os.stat(self.legacy).st_mode), 0o750)
        manifest = json.loads(read(os.path.join(self.legacy, ".carry-manifest.json")))
        self.assertEqual(
            manifest["memory/2026-09-24.md"]["src"],
            "workspace/governance/memory/2026-09-24.md",
        )
        self.assertEqual(
            manifest["memory/2026-09-24.md"]["dst_sha256"],
            sha(os.path.join(self.rv, "memory", "2026-09-24.md")),
        )
        self.assertIn(
            "legacy-governance/workshop-skills/governance-reviews/SKILL.md", manifest
        )
        recall = read(os.path.join(self.rv, "memory", "legacy-governance.md")).decode()
        self.assertIn("`governance`", recall)
        self.assertIn("legacy-governance/", recall)
        self.assertIn("governance-reviews", recall)
        self.assertIn("human review", recall)
        self.assertFalse(os.path.lexists(os.path.join(self.gw, "skills")))
        self.assertNotIn(
            "workspace skills", recall
        )  # the source has no skills/: none archived
        self.assertIn("the former charter files and Workshop skills.", recall)
        self.assertNotIn("No Workshop skill", recall)
        readme = read(os.path.join(self.legacy, "README.md")).decode()
        for needle in (
            "`governance`",
            "2026-09-24",
            "not loaded",
            "SQLite",
            "ENVIRONMENT.md",
            "MemPalace",
            "charter files",
            "`workshop-skills/`",
        ):
            self.assertIn(needle, readme)
        self.assertNotIn("workspace skills", readme)

    def test_t3_second_apply_is_a_no_op(self):
        self.assertEqual(self.run_carry("--apply")[0], 0)
        after_first = tree_digest(self.root)
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0)
        self.assertEqual(s["counts"].get("copy", 0), 0)
        self.assertEqual(s["counts"].get("refresh", 0), 0)
        self.assertEqual(s["counts"].get("conflict-archived", 0), 0)
        self.assertEqual(s["counts"].get("generate", 0), 0)
        self.assertEqual(s["counts"].get("manifest", 0), 0)
        self.assertEqual(tree_digest(self.root), after_first)
        # the dry-run re-check reports only keep / adopt for carried files
        code, s, _ = self.run_carry()
        carried = {a["op"] for a in s["actions"] if a["op"] not in ("skip", "retain")}
        self.assertLessEqual(carried, {"keep", "adopt"})

    def test_t4_three_way_rule_with_manifest(self):
        write(
            os.path.join(self.gw, "memory", "2026-09-23.md"),
            f"- older daily {MARKER}\n",
        )
        self.assertEqual(self.run_carry("--apply")[0], 0)
        # source daily changes, destination untouched -> refresh
        write(
            os.path.join(self.gw, "memory", "2026-09-24.md"),
            f"- governance daily, amended {MARKER}\n",
            0o600,
        )
        # destination edited by the agent and the source also changed -> keep + conflict
        edited = b"- reviewer edited this daily\n"
        write(os.path.join(self.rv, "memory", "2026-09-23.md"), edited)
        write(
            os.path.join(self.gw, "memory", "2026-09-23.md"),
            f"- older daily, amended {MARKER}\n",
        )
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0)
        self.assertEqual(
            self.action_for(s, "workspace/reviewer/memory/2026-09-24.md")["op"],
            "refresh",
        )
        self.assertEqual(
            read(os.path.join(self.rv, "memory", "2026-09-24.md")),
            read(os.path.join(self.gw, "memory", "2026-09-24.md")),
        )
        self.assertEqual(
            self.action_for(s, "workspace/reviewer/memory/2026-09-23.md")["op"],
            "conflict",
        )
        self.assertEqual(read(os.path.join(self.rv, "memory", "2026-09-23.md")), edited)
        manifest = json.loads(read(os.path.join(self.legacy, ".carry-manifest.json")))
        self.assertEqual(
            manifest["memory/2026-09-24.md"]["src_sha256"],
            sha(os.path.join(self.gw, "memory", "2026-09-24.md")),
        )

    def test_t5_no_source(self):
        shutil.rmtree(self.gw)
        shutil.rmtree(os.path.join(self.root, "runtime", "agents", "governance"))
        before = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            code, s, err = self.run_carry(*extra)
            self.assertEqual(code, 0)
            self.assertEqual(s["status"], "no-source")
            self.assertEqual([a["op"] for a in s["actions"]], ["no-source"])
            self.assertIn("no source", err)
        self.assertEqual(tree_digest(self.root), before)


# ---- T6 - T8 --------------------------------------------------------------------------------------------------
class TestGuards(Base):
    def assert_refused(self, code_expected, *extra, live=LIVE_AFTER_B):
        before = tree_digest(self.root)
        code, s, err = self.run_carry("--apply", *extra, live=live)
        self.assertEqual(code, code_expected, (s, err))
        self.assertEqual(tree_digest(self.root), before)
        if s is not None:
            self.assertEqual(s["status"], "error")
            self.assertEqual(s["exitCode"], code_expected)
        return s

    def test_t6_target_not_seeded(self):
        shutil.rmtree(self.rv)
        self.assert_refused(3)

    def test_t6_target_without_identity(self):
        os.unlink(os.path.join(self.rv, "IDENTITY.md"))
        self.assert_refused(3)

    def test_t6_identity_without_marker(self):
        write(os.path.join(self.rv, "IDENTITY.md"), GENERIC_IDENTITY)
        self.assert_refused(3)

    def test_t6_expect_identity_override(self):
        write(os.path.join(self.rv, "IDENTITY.md"), GENERIC_IDENTITY)
        code, _s, _ = self.run_carry("--expect-identity", "**Creature:**")
        self.assertEqual(code, 0)

    def test_t6_bootstrap_present(self):
        write(os.path.join(self.rv, "BOOTSTRAP.md"), "# BOOTSTRAP.md\n")
        self.assert_refused(3)

    def test_t6_roster_file_lists_from(self):
        write(
            os.path.join(self.root, "overlay", "agents.local.json5"),
            roster_sidecar(LIVE_AFTER_B.split(",") + ["governance"]),
        )
        s = self.assert_refused(3)
        self.assertIn("agents.local.json5", s["error"])
        # --skip-roster-check lifts only the file guard
        code, _s, _ = self.run_carry("--skip-roster-check")
        self.assertEqual(code, 0)
        self.assert_refused(3, "--skip-roster-check", live=LIVE_AFTER_B + ",governance")

    def test_t6_live_list_names_from(self):
        s = self.assert_refused(3, live=LIVE_AFTER_B + ",governance")
        self.assertIn("live agents list", s["error"])

    def test_t6_roster_file_missing_or_garbled(self):
        os.unlink(os.path.join(self.root, "overlay", "agents.local.json5"))
        self.assert_refused(3)
        write(
            os.path.join(self.root, "overlay", "agents.local.json5"),
            "{ entries: { main: ",
        )
        self.assert_refused(3)

    def test_t6_both_overlay_formats_parse(self):
        self.assertEqual(
            carry.parse_roster_text(JSON5_SEED),
            {"main", "sonya-support", "governance", "reviewer"},
        )
        self.assertEqual(
            carry.parse_roster_text(roster_sidecar(["main", "reviewer"])),
            {"main", "reviewer"},
        )
        self.assertEqual(
            carry.parse_roster_text('{"list": [{"id": "main"}, {"id": "governance"}]}'),
            {"main", "governance"},
        )
        # the JSON5 seed naming governance refuses; without it the carry passes
        write(os.path.join(self.root, "overlay", "agents.local.json5"), JSON5_SEED)
        self.assert_refused(3)
        write(
            os.path.join(self.root, "overlay", "agents.local.json5"),
            JSON5_SEED.replace(
                "    governance: { name: 'Gabriela — Governance', description: \"audit, policy: reviews\" },\n",
                "",
            ),
        )
        self.assertEqual(self.run_carry()[0], 0)

    def test_live_check_required(self):
        code, _s, _o, _e = run_main(["--root", self.root] + FROM_ARGS)
        self.assertEqual(code, 2)
        code, s, err = self.run_carry(live=None)
        self.assertEqual(code, 2)
        code, s, err = self.run_carry("--no-live-check", live=None)
        self.assertEqual(code, 0)
        self.assertFalse(s["liveCheck"]["checked"])
        self.assertIn("no-live-check", err)

    def test_t7_bad_ids(self):
        before = tree_digest(self.root)
        cases = (
            ["--from", "../x", "--to", "reviewer"],
            ["--from", "governance", "--to", "../x"],
            ["--from", "Governance", "--to", "reviewer"],
            ["--from", "reviewer", "--to", "reviewer"],
            ["--park", "../x"],
            ["--park", "Reviewer"],
            ["--park", "reviewer", "--from", "governance"],
            ["--from", "governance"],
            ["--from", "governance", "--to", "reviewer", "--date", "2026-13-01"],
        )
        for ids in cases:
            code, _s, _o, _e = run_main(
                ["--root", self.root, "--no-live-check", "--apply"] + ids
            )
            self.assertEqual(code, 2, ids)
        self.assertEqual(tree_digest(self.root), before)

    def test_t8_source_symlink_not_followed(self):
        os.symlink("/etc/passwd", os.path.join(self.gw, "memory", "passwd.md"))
        os.symlink("/etc", os.path.join(self.gw, "etc-dir"))
        code, s, err = self.run_carry("--apply")
        self.assertEqual(code, 0)
        skipped = {a["src"]: a["reason"] for a in self.ops(s, "skip")}
        self.assertIn("symlink", skipped["workspace/governance/memory/passwd.md"])
        self.assertIn("symlink", skipped["workspace/governance/etc-dir"])
        self.assertFalse(os.path.lexists(os.path.join(self.rv, "memory", "passwd.md")))
        self.assertFalse(os.path.lexists(os.path.join(self.legacy, "etc-dir")))
        self.assertIn("symlink", err)

    def test_t8_destination_symlink_refused(self):
        outside = os.path.join(self.tmp, "outside")
        os.makedirs(outside)
        os.rmdir(os.path.join(self.rv, "memory"))
        os.symlink(outside, os.path.join(self.rv, "memory"))
        before = tree_digest(self.root)
        for extra in ((), ("--apply",)):
            code, s, _ = self.run_carry(*extra)
            self.assertEqual(code, 4, s)
        self.assertEqual(os.listdir(outside), [])
        self.assertEqual(tree_digest(self.root), before)

    def test_t8_target_workspace_symlink_refused(self):
        real = os.path.join(self.tmp, "real-reviewer")
        shutil.move(self.rv, real)
        os.symlink(real, self.rv)
        self.assertEqual(self.run_carry("--apply")[0], 4)

    def test_t8_escape_via_dotdot_refused(self):
        c = carry.Carry(carry.parse_args(self.argv()))
        for bad in (
            os.path.join(c.dst_ws, "memory", "..", "..", "governance", "SOUL.md"),
            os.path.join(c.dst_ws, "..", "..", "etc", "passwd"),
            os.path.join(c.dst_ws, "SOUL.md"),
            os.path.join(c.dst_ws, "skills", "x", "SKILL.md"),
            os.path.join(self.root, "runtime", "agents", "reviewer", "agent", "x"),
        ):
            with self.assertRaises(carry.CarryError) as cm:
                c.check_dst(bad)
            self.assertEqual(cm.exception.code, 4, bad)
        c.check_dst(os.path.join(c.dst_ws, "memory", "2026-09-24.md"))
        c.check_dst(os.path.join(c.dst_ws, "legacy-governance", "SOUL.md"))


# ---- T9 - T11, T16 ----------------------------------------------------------------------------------------------
class TestPostA(Base):
    fixture = staticmethod(build_fixture_b)

    def test_t9_existing_user_md_kept_and_archived(self):
        mine = read(os.path.join(self.rv, "USER.md"))
        code, s, _ = self.run_carry("--apply", live=LIVE_AFTER_A)
        self.assertEqual(code, 0, s)
        self.assertEqual(read(os.path.join(self.rv, "USER.md")), mine)
        self.assertEqual(self.action_for(s, "workspace/reviewer/USER.md")["op"], "keep")
        self.assertEqual(
            read(os.path.join(self.legacy, "USER.md")),
            read(os.path.join(self.gw, "USER.md")),
        )
        self.assertFalse(
            os.path.lexists(os.path.join(self.legacy, "conflicts", "USER.md"))
        )

    def test_t16_first_run_conflict_archived(self):
        mine = read(os.path.join(self.rv, "memory", "2026-09-24.md"))
        code, s, _ = self.run_carry("--apply", live=LIVE_AFTER_A)
        self.assertEqual(code, 0)
        self.assertEqual(read(os.path.join(self.rv, "memory", "2026-09-24.md")), mine)
        conflict = os.path.join(self.legacy, "conflicts", "memory", "2026-09-24.md")
        self.assertEqual(
            read(conflict), read(os.path.join(self.gw, "memory", "2026-09-24.md"))
        )
        a = self.action_for(
            s, "workspace/reviewer/legacy-governance/conflicts/memory/2026-09-24.md"
        )
        self.assertEqual(a["op"], "conflict-archived")
        self.assertEqual(a["kept"], "workspace/reviewer/memory/2026-09-24.md")
        self.assertIn(
            "`conflicts/`",
            read(os.path.join(self.rv, "memory", "legacy-governance.md")).decode(),
        )
        # re-run: no further writes, the kept destination reported as keep
        after = tree_digest(self.root)
        code, s, _ = self.run_carry("--apply", live=LIVE_AFTER_A)
        self.assertEqual(code, 0)
        self.assertEqual(
            self.action_for(s, "workspace/reviewer/memory/2026-09-24.md")["op"], "keep"
        )
        self.assertEqual(
            s["counts"].get("conflict-archived", 0) + s["counts"].get("copy", 0), 0
        )
        self.assertEqual(tree_digest(self.root), after)


class TestLimitsAndPrivacy(Base):
    def test_t10_size_cap(self):
        write(os.path.join(self.gw, "memory", "big.md"), ("x" * 5000) + MARKER)
        code, s, err = self.run_carry("--apply", "--max-file-bytes", "4096")
        self.assertEqual(code, 0)
        skip = [
            a
            for a in self.ops(s, "skip")
            if a["src"] == "workspace/governance/memory/big.md"
        ]
        self.assertEqual(len(skip), 1)
        self.assertIn("max-file-bytes", skip[0]["reason"])
        self.assertIn("WARN", err)
        self.assertEqual(
            err.count("skipped workspace/governance/memory/big.md"), 1, err
        )  # --apply plans twice
        self.assertFalse(os.path.lexists(os.path.join(self.rv, "memory", "big.md")))

    def test_excluded_and_dot_entries(self):
        write(os.path.join(self.gw, "notes.sqlite"), "x")
        write(os.path.join(self.gw, "memory", "index.db-journal"), "x")
        write(os.path.join(self.gw, ".openclaw", "workspace-state.json"), "{}")
        write(
            os.path.join(self.gw, "skills", "local-skill", "SKILL.md"),
            "---\nname: local-skill\n---\n",
        )
        write(os.path.join(self.gw, "README.md"), "# a source README\n")
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0)
        skipped = {a["src"]: a["reason"] for a in self.ops(s, "skip")}
        self.assertIn("SQLite", skipped["workspace/governance/notes.sqlite"])
        self.assertIn("SQLite", skipped["workspace/governance/memory/index.db-journal"])
        self.assertEqual(skipped["workspace/governance/.openclaw"], "dot-entry")
        self.assertIn("platform-owned", skipped["workspace/governance/ENVIRONMENT.md"])
        self.assertTrue(
            os.path.isfile(
                os.path.join(self.legacy, "skills", "local-skill", "SKILL.md")
            )
        )
        self.assertFalse(os.path.lexists(os.path.join(self.rv, "skills")))
        self.assertTrue(
            os.path.isfile(os.path.join(self.legacy, "root-extra", "README.md"))
        )
        self.assertNotEqual(
            read(os.path.join(self.legacy, "README.md")),
            read(os.path.join(self.gw, "README.md")),
        )

    def generated(self):
        return (
            read(os.path.join(self.rv, "memory", "legacy-governance.md")).decode(),
            read(os.path.join(self.legacy, "README.md")).decode(),
        )

    def test_generated_notes_workspace_skills_without_workshop(self):
        write(
            os.path.join(self.gw, "skills", "local-skill", "SKILL.md"),
            "---\nname: local-skill\n---\n",
        )
        shutil.rmtree(
            os.path.join(
                self.root, "runtime", "agents", "governance", "agent", "workshop-skills"
            )
        )
        self.assertEqual(self.run_carry("--apply")[0], 0)
        recall, readme = self.generated()
        self.assertIn("the former charter files and workspace skills.", recall)
        self.assertNotIn("Workshop skills", recall)
        self.assertIn("No Workshop skill was archived.", recall)
        self.assertIn("its workspace skills under `skills/`", readme)
        self.assertNotIn("`workshop-skills/`", readme)
        self.assertIn("Workshop skills archived: none.", readme)

    def test_generated_notes_nothing_archived(self):
        for name in os.listdir(self.gw):
            if name != "memory":
                os.unlink(os.path.join(self.gw, name))
        shutil.rmtree(os.path.join(self.root, "runtime", "agents", "governance"))
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0, s)
        self.assertTrue(
            os.path.isfile(os.path.join(self.rv, "memory", "2026-09-24.md"))
        )
        recall, readme = self.generated()
        self.assertIn("holds only its README: nothing was archived.", recall)
        for word in ("charter files", "workspace skills", "Workshop skills"):
            self.assertNotIn(word, recall)
        self.assertIn("Archived here: nothing", readme)
        self.assertNotIn("charter files", readme)

    def test_hard_link_not_carried(self):
        os.link(
            os.path.join(self.gw, "SOUL.md"),
            os.path.join(self.gw, "memory", "linked.md"),
        )
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0)
        self.assertFalse(os.path.lexists(os.path.join(self.rv, "memory", "linked.md")))

    def test_t11_no_contents_on_output(self):
        write(os.path.join(self.gw, "memory", "big.md"), ("y" * 5000) + MARKER)
        self.run_carry()
        self.run_carry("--apply", "--max-file-bytes", "4096")
        self.run_carry("--apply")
        write(os.path.join(self.gw, "memory", "2026-09-24.md"), f"changed {MARKER}\n")
        write(os.path.join(self.rv, "memory", "2026-09-24.md"), f"edited {MARKER}\n")
        self.run_carry("--apply")
        self.run_carry("--apply", live=LIVE_AFTER_B + ",governance")
        self.outputs.append(
            "".join(
                run_main(
                    [
                        "--root",
                        self.root,
                        "--park",
                        "engineering",
                        "--live-agents",
                        LIVE_AFTER_B,
                    ]
                )[2:]
            )
        )
        joined = "\n".join(self.outputs)
        self.assertGreater(len(joined), 1000)
        self.assertNotIn(MARKER, joined)


# ---- T13 - T15 ------------------------------------------------------------------------------------------------
class TestRecoveryAndLock(Base):
    def test_t13_interrupted_run_recovers(self):
        real_replace = os.replace
        calls = {"n": 0}

        def flaky(src, dst):
            calls["n"] += 1
            if calls["n"] == 3:
                raise OSError(28, "No space left on device")
            return real_replace(src, dst)

        src_before = self.source_digest()
        with mock.patch.object(carry.os, "replace", side_effect=flaky):
            code, s, err = self.run_carry("--apply")
        self.assertEqual(code, 5, err)
        self.assertEqual(s["status"], "error")
        self.assertFalse(
            os.path.lexists(os.path.join(self.legacy, ".carry-manifest.json"))
        )
        self.assertFalse(os.path.lexists(os.path.join(self.legacy, ".carry.lock")))
        leftovers = [
            f
            for _d, _s, fs in os.walk(self.rv)
            for f in fs
            if f.startswith(".carry-tmp-")
        ]
        self.assertEqual(len(leftovers), 1)
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(code, 0, s)
        self.assertEqual(s["counts"].get("sweep"), 1)
        self.assertEqual(s["counts"].get("adopt"), 2)
        leftovers = [
            f
            for _d, _s, fs in os.walk(self.rv)
            for f in fs
            if f.startswith(".carry-tmp-")
        ]
        self.assertEqual(leftovers, [])
        manifest = json.loads(read(os.path.join(self.legacy, ".carry-manifest.json")))
        for key in (
            "legacy-governance/AGENTS.md",
            "legacy-governance/IDENTITY.md",
            "legacy-governance/MEMORY.md",
            "legacy-governance/SOUL.md",
            "legacy-governance/USER.md",
            "USER.md",
            "memory/2026-09-24.md",
            "legacy-governance/workshop-skills/governance-reviews/SKILL.md",
            "legacy-governance/README.md",
            "memory/legacy-governance.md",
        ):
            self.assertIn(key, manifest)
        self.assertEqual(self.source_digest(), src_before)
        code, s, _ = self.run_carry("--apply")
        self.assertEqual(s["counts"].get("copy", 0) + s["counts"].get("refresh", 0), 0)

    def test_t14_lock_held(self):
        os.makedirs(self.legacy, mode=0o750)
        lock = os.path.join(self.legacy, ".carry.lock")
        write(
            lock, "4242 {}\n".format(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        )
        before = tree_digest(self.root)
        for extra in (("--apply",), (), ("--apply", "--break-stale-lock")):
            code, s, _ = self.run_carry(*extra)
            self.assertEqual(code, 6, extra)
        self.assertEqual(tree_digest(self.root), before)
        # older than 1 hour: only --break-stale-lock removes it
        old = time.time() - 2 * 3600
        write(
            lock,
            "4242 {}\n".format(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(old))),
        )
        os.utime(lock, (old, old))
        self.assertEqual(self.run_carry("--apply")[0], 6)
        code, s, _ = self.run_carry("--break-stale-lock")
        self.assertEqual(code, 0)
        self.assertEqual(s["counts"].get("break-lock"), 1)
        self.assertTrue(os.path.exists(lock))
        code, s, _ = self.run_carry("--apply", "--break-stale-lock")
        self.assertEqual(code, 0, s)
        self.assertEqual(s["counts"].get("break-lock"), 1)
        self.assertFalse(os.path.lexists(lock))
        self.assertTrue(
            os.path.isfile(os.path.join(self.legacy, ".carry-manifest.json"))
        )

    def test_t15_park(self):
        base = ["--root", self.root, "--park", "reviewer"]
        # refused: live list names reviewer, roster file names reviewer, runtime/agents/reviewer exists
        before = tree_digest(self.root)
        self.assertEqual(
            run_main(base + ["--apply", "--live-agents", LIVE_AFTER_A])[0], 3
        )
        write(
            os.path.join(self.root, "overlay", "agents.local.json5"),
            roster_sidecar(LIVE_AFTER_A.split(",")),
        )
        self.assertEqual(
            run_main(base + ["--apply", "--live-agents", LIVE_AFTER_B])[0], 3
        )
        write(
            os.path.join(self.root, "overlay", "agents.local.json5"),
            roster_sidecar(LIVE_AFTER_B.split(",")),
        )
        os.makedirs(os.path.join(self.root, "runtime", "agents", "reviewer", "agent"))
        before = tree_digest(self.root)
        self.assertEqual(
            run_main(base + ["--apply", "--live-agents", LIVE_AFTER_B])[0], 3
        )
        self.assertEqual(tree_digest(self.root), before)
        shutil.rmtree(os.path.join(self.root, "runtime", "agents", "reviewer"))
        # carry first so the parked tree also holds carried files
        self.assertEqual(self.run_carry("--apply")[0], 0)
        before_ws = tree_digest(self.rv)
        before = tree_digest(self.root)
        code, s, out, _ = run_main(base + ["--live-agents", LIVE_AFTER_B])
        self.assertEqual(code, 0)
        self.assertEqual(s["mode"], "park")
        self.assertEqual(s["park"], "reviewer")
        self.assertEqual(self.ops(s, "park")[0]["src"], "workspace/reviewer")
        self.assertRegex(
            self.ops(s, "park")[0]["dst"], r"^workspace/\.parked-reviewer-\d{8}T\d{6}Z$"
        )
        self.assertEqual(tree_digest(self.root), before)
        code, s, out, _ = run_main(base + ["--apply", "--live-agents", LIVE_AFTER_B])
        self.assertEqual(code, 0)
        self.assertFalse(os.path.lexists(self.rv))
        parked = [d for d in os.listdir(self.ws) if d.startswith(".parked-reviewer-")]
        self.assertEqual(len(parked), 1)
        self.assertEqual(tree_digest(os.path.join(self.ws, parked[0])), before_ws)
        self.assertTrue(os.path.isdir(self.gw))
        # nothing left to park: exit 0
        code, s, out, _ = run_main(base + ["--apply", "--live-agents", LIVE_AFTER_B])
        self.assertEqual(code, 0)
        self.assertEqual(s["status"], "nothing-to-park")

    def test_park_refuses_while_carry_lock_held(self):
        os.makedirs(self.legacy, mode=0o750)
        write(os.path.join(self.legacy, ".carry.lock"), "1 2026-09-24T00:00:00Z\n")
        code, _s, _o, _e = run_main(
            [
                "--root",
                self.root,
                "--park",
                "reviewer",
                "--apply",
                "--live-agents",
                LIVE_AFTER_B,
            ]
        )
        self.assertEqual(code, 6)
        self.assertTrue(os.path.isdir(self.rv))


# ---- T12: the wrapper over a fake kubectl -------------------------------------------------------------------------
FAKE_KUBECTL = r"""#!@PYTHON@
import hashlib, json, os, subprocess, sys
argv = sys.argv[1:]
rec = {"argv": argv, "KUBECONFIG": os.environ.get("KUBECONFIG"), "CLOUDSDK_CONFIG": os.environ.get("CLOUDSDK_CONFIG")}
mode = os.environ.get("FAKE_MODE", "")
def log(r):
    with open(os.environ["FAKE_LOG"], "a") as f:
        f.write(json.dumps(r) + "\n")
if "get" in argv and "pod" in argv:
    log(rec)
    sys.stdout.write(open(os.environ["FAKE_PODS"]).read())
    sys.exit(0)
if "exec" in argv and "--" in argv:
    cmd = argv[argv.index("--") + 1:]
    if cmd[:4] == ["openclaw", "agents", "list", "--json"]:
        log(rec)
        if mode == "agents-noise":
            sys.stdout.write("[plugins] loaded 3 plugins\n")
        sys.stdout.write(open(os.environ["FAKE_AGENTS"]).read())
        sys.exit(0)
    if cmd[:2] == ["python3", "-"]:
        data = sys.stdin.buffer.read()
        rec["stdin_sha256"] = hashlib.sha256(data).hexdigest()
        log(rec)
        p = subprocess.run([os.environ["FAKE_PYTHON"], "-"] + cmd[2:] + ["--root", os.environ["FAKE_ROOT"]],
                           input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out = p.stdout
        if mode == "empty":
            out = b""
        elif mode == "mismatch-to":
            s = json.loads(out)
            s["to"] = "engineering"
            out = (json.dumps(s) + "\n").encode()
        if mode == "stderr-noise":
            sys.stderr.write("Defaulted container \"gateway\" out of: gateway, sidecar\nwarning: noise token=EXAMPLEzzzzzzzzzz\n")
        sys.stderr.buffer.write(p.stderr)
        sys.stdout.buffer.write(out)
        sys.exit(p.returncode)
log(rec)
sys.stderr.write("fake kubectl: unexpected call\n")
sys.exit(99)
"""

POD = "hub-agents-gateway-7c9f8d6b5-x2k4q"


def pods_doc(*pods):
    return {
        "items": [
            {
                "metadata": {"name": n},
                "status": {"phase": ph, "conditions": [{"type": "Ready", "status": r}]},
            }
            for n, ph, r in pods
        ]
    }


class TestWrapperTransport(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="carry-wrap-")
        self.root = os.path.join(self.tmp, "state")
        os.makedirs(self.root)
        build_fixture_a(self.root)
        self.bin = os.path.join(self.tmp, "bin")
        os.makedirs(self.bin)
        k = os.path.join(self.bin, "kubectl")
        with open(k, "w") as f:
            f.write(FAKE_KUBECTL.replace("@PYTHON@", sys.executable))
        os.chmod(k, 0o755)
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.home)
        self.gcloud = os.path.join(self.tmp, "gcloud-caller")
        os.makedirs(self.gcloud)
        self.kubeconfig = os.path.join(self.tmp, "axle-kubeconfig")
        write(self.kubeconfig, "apiVersion: v1\nkind: Config\n")
        self.migrate = os.path.join(self.tmp, "migrate")
        self.log = os.path.join(self.tmp, "kubectl.log")
        self.pods = os.path.join(self.tmp, "pods.json")
        write(self.pods, json.dumps(pods_doc((POD, "Running", "True"))))
        self.agents = os.path.join(self.tmp, "agents.json")
        self.set_agents(LIVE_AFTER_B.split(","))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def set_agents(self, ids):
        write(
            self.agents,
            json.dumps(
                [{"id": i, "name": i.title(), "workspace": "/w/" + i} for i in ids],
                indent=2,
            ),
        )

    def env(self, **extra):
        env = {
            k: v
            for k, v in os.environ.items()
            if k
            not in (
                "AXLE_CLOUDSDK_CONFIG",
                "CLOUDSDK_CONFIG",
                "KUBECONFIG",
                "AXLE_KUBECONFIG",
                "MIGRATE_HOME",
                "LEGACY_KUBECONFIG",
                "FAKE_MODE",
            )
        }
        env.update(
            PATH=self.bin + os.pathsep + env.get("PATH", "/usr/bin:/bin"),
            HOME=self.home,
            CLOUDSDK_CONFIG=self.gcloud,
            AXLE_KUBECONFIG=self.kubeconfig,
            MIGRATE_HOME=self.migrate,
            FAKE_LOG=self.log,
            FAKE_ROOT=self.root,
            FAKE_PODS=self.pods,
            FAKE_AGENTS=self.agents,
            FAKE_PYTHON=sys.executable,
        )
        env.update(extra)
        return env

    def wrapper(self, *args, **env):
        bash = os.environ.get("CARRY_TEST_BASH", "bash")
        p = subprocess.run(
            [bash, WRAPPER] + list(args),
            env=self.env(**env),
            capture_output=True,
            timeout=120,
        )
        return p.returncode, p.stdout.decode(), p.stderr.decode()

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return [json.loads(line) for line in f if line.strip()]

    def summaries(self):
        d = os.path.join(self.migrate, "hub", "carry")
        return sorted(os.listdir(d)) if os.path.isdir(d) else []

    def test_t12_dry_run_argv_and_identity(self):
        rc, out, err = self.wrapper("hub", "--from", "governance", "--to", "reviewer")
        self.assertEqual(rc, 0, err)
        calls = self.calls()
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0]["argv"][:3], ["-n", "hub", "get"])
        self.assertEqual(
            calls[1]["argv"],
            [
                "-n",
                "hub",
                "exec",
                POD,
                "-c",
                "gateway",
                "--",
                "openclaw",
                "agents",
                "list",
                "--json",
            ],
        )
        self.assertEqual(
            calls[2]["argv"],
            [
                "-n",
                "hub",
                "exec",
                "-i",
                POD,
                "-c",
                "gateway",
                "--",
                "python3",
                "-",
                "--from",
                "governance",
                "--to",
                "reviewer",
                "--live-agents",
                ",".join(sorted(LIVE_AFTER_B.split(","))),
            ],
        )
        with open(os.path.join(LIB, "carry_persona_state.py"), "rb") as f:
            self.assertEqual(
                calls[2]["stdin_sha256"], hashlib.sha256(f.read()).hexdigest()
            )
        for c in calls:
            self.assertEqual(c["KUBECONFIG"], self.kubeconfig)
            self.assertEqual(c["CLOUDSDK_CONFIG"], self.gcloud)
            self.assertNotIn("gcloud-axle", c["CLOUDSDK_CONFIG"])
        self.assertEqual(len(self.summaries()), 1)
        with open(os.path.join(self.migrate, "hub", "carry", self.summaries()[0])) as f:
            s = json.load(f)
        self.assertEqual(
            (s["mode"], s["from"], s["to"], s["apply"]),
            ("carry", "governance", "reviewer", False),
        )
        self.assertFalse(
            os.path.lexists(
                os.path.join(self.root, "workspace", "reviewer", "legacy-governance")
            )
        )
        self.assertIn("dry-run only", err)

    def test_t12_apply_passed_only_when_given(self):
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", "--apply"
        )
        self.assertEqual(rc, 0, err)
        call = self.calls()[2]["argv"]
        self.assertEqual(call[-1], "--apply")
        self.assertEqual(call.count("--apply"), 1)
        self.assertTrue(
            os.path.isfile(
                os.path.join(
                    self.root,
                    "workspace",
                    "reviewer",
                    "legacy-governance",
                    ".carry-manifest.json",
                )
            )
        )
        rc, _out, err = self.wrapper("hub", "--from", "governance", "--to", "reviewer")
        self.assertEqual(rc, 0, err)
        self.assertNotIn("--apply", self.calls()[-1]["argv"])

    def test_t12_axle_cloudsdk_config_wins_and_spoke_namespace(self):
        own = os.path.join(self.tmp, "gcloud-axle-own")
        os.makedirs(own)
        rc, _out, err = self.wrapper(
            "alpha-one",
            "--from",
            "governance",
            "--to",
            "reviewer",
            AXLE_CLOUDSDK_CONFIG=own,
        )
        self.assertEqual(rc, 0, err)
        for c in self.calls():
            self.assertEqual(c["argv"][:2], ["-n", "spoke-alpha-one"])
            self.assertEqual(c["CLOUDSDK_CONFIG"], own)

    def test_t12_missing_gcloud_config_refused(self):
        env = self.env()
        del env["CLOUDSDK_CONFIG"]
        bash = os.environ.get("CARRY_TEST_BASH", "bash")
        p = subprocess.run(
            [bash, WRAPPER, "hub", "--from", "governance", "--to", "reviewer"],
            env=env,
            capture_output=True,
            timeout=60,
        )
        self.assertEqual(p.returncode, 2)
        self.assertIn(".config/gcloud", p.stderr.decode())
        self.assertEqual(self.calls(), [])

    def test_t12_stderr_noise_still_parses(self):
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", FAKE_MODE="stderr-noise"
        )
        self.assertEqual(rc, 0, err)
        self.assertIn("Defaulted container", err)
        self.assertNotIn("EXAMPLEzzzzzzzzzz", err)  # stderr passes through redact
        self.assertEqual(len(self.summaries()), 1)

    def test_t12_agents_list_log_lines_filtered(self):
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", FAKE_MODE="agents-noise"
        )
        self.assertEqual(rc, 0, err)

    def test_t12_empty_stdout_fails(self):
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", FAKE_MODE="empty"
        )
        self.assertNotEqual(rc, 0)
        self.assertIn("printed nothing", err)
        self.assertEqual(self.summaries(), [])

    def test_t12_mismatched_summary_fails(self):
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", FAKE_MODE="mismatch-to"
        )
        self.assertNotEqual(rc, 0)
        self.assertIn("does not match", err)
        self.assertEqual(self.summaries(), [])

    def test_t12_live_roster_names_from_refused(self):
        self.set_agents(LIVE_AFTER_B.split(",") + ["governance"])
        before = tree_digest(self.root)
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", "--apply"
        )
        self.assertEqual(rc, 3, err)
        self.assertEqual(len(self.calls()), 2)  # no exec -i
        self.assertEqual(tree_digest(self.root), before)

    def test_t12_agents_list_not_an_array_refused(self):
        write(self.agents, json.dumps({"agents": []}))
        rc, _out, _err = self.wrapper("hub", "--from", "governance", "--to", "reviewer")
        self.assertNotEqual(rc, 0)
        self.assertEqual(len(self.calls()), 2)

    def test_t12_needs_exactly_one_ready_pod(self):
        for doc in (
            pods_doc(),
            pods_doc((POD, "Running", "False")),
            pods_doc((POD, "Running", "True"), (POD + "b", "Running", "True")),
            pods_doc((POD, "Running", "True"), (POD + "b", "Pending", "False")),
        ):
            write(self.pods, json.dumps(doc))
            open(self.log, "w").close()
            rc, _out, _err = self.wrapper(
                "hub", "--from", "governance", "--to", "reviewer"
            )
            self.assertNotEqual(rc, 0, doc)
            self.assertEqual(len(self.calls()), 1, doc)

    def test_t12_script_exit_code_propagates(self):
        write(os.path.join(self.root, "workspace", "reviewer", "BOOTSTRAP.md"), "x")
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", "--apply"
        )
        self.assertEqual(rc, 3, err)
        self.assertEqual(len(self.summaries()), 1)

    def test_t12_break_stale_lock_via_wrapper(self):
        legacy = os.path.join(self.root, "workspace", "reviewer", "legacy-governance")
        lock = os.path.join(legacy, ".carry.lock")
        manifest = os.path.join(legacy, ".carry-manifest.json")
        old = time.time() - 2 * 3600  # a carry SIGKILLed two hours ago
        write(
            lock,
            "4242 {}\n".format(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(old))),
        )
        os.utime(lock, (old, old))
        # without the flag: exit 6, the flag is not passed, nothing written, the hint names the flag
        rc, _out, err = self.wrapper(
            "hub", "--from", "governance", "--to", "reviewer", "--apply"
        )
        self.assertEqual(rc, 6, err)
        self.assertNotIn("--break-stale-lock", self.calls()[-1]["argv"])
        self.assertIn("--apply --break-stale-lock", err)
        self.assertTrue(os.path.exists(lock))
        self.assertFalse(os.path.lexists(manifest))
        # park is blocked by the same lock
        rc, _out, err = self.wrapper("hub", "--park", "reviewer", "--apply")
        self.assertEqual(rc, 6, err)
        self.assertIn("--break-stale-lock", err)
        self.assertTrue(os.path.isdir(os.path.join(self.root, "workspace", "reviewer")))
        # with the flag: passed through, the stale lock removed and the carry completed
        rc, _out, err = self.wrapper(
            "hub",
            "--from",
            "governance",
            "--to",
            "reviewer",
            "--apply",
            "--break-stale-lock",
        )
        self.assertEqual(rc, 0, err)
        argv = self.calls()[-1]["argv"]
        self.assertEqual(argv[-2:], ["--apply", "--break-stale-lock"])
        self.assertEqual(argv.count("--break-stale-lock"), 1)
        self.assertFalse(os.path.lexists(lock))
        self.assertTrue(os.path.isfile(manifest))
        with open(
            os.path.join(self.migrate, "hub", "carry", self.summaries()[-1])
        ) as f:
            self.assertEqual(json.load(f)["counts"].get("break-lock"), 1)
        # a young lock is not broken, flag or not
        write(
            lock, "4243 {}\n".format(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        )
        rc, _out, err = self.wrapper(
            "hub",
            "--from",
            "governance",
            "--to",
            "reviewer",
            "--apply",
            "--break-stale-lock",
        )
        self.assertEqual(rc, 6, err)
        self.assertTrue(os.path.exists(lock))

    def test_t12_park_via_wrapper(self):
        rc, _out, err = self.wrapper("hub", "--park", "engineering")
        self.assertEqual(rc, 0, err)
        self.assertEqual(
            self.calls()[2]["argv"][8:],
            [
                "python3",
                "-",
                "--park",
                "engineering",
                "--live-agents",
                ",".join(sorted(LIVE_AFTER_B.split(","))),
            ],
        )

    def test_t12_usage(self):
        for args, want in (
            (["--help"], 0),
            (["hub", "--help"], 0),
            ([], 2),
            (["hub"], 2),
            (["hub", "--from", "governance"], 2),
            (["hub", "--from", "Gov", "--to", "reviewer"], 2),
            (["hub", "--from", "reviewer", "--to", "reviewer"], 2),
            (["hub", "--park", "reviewer", "--from", "governance"], 2),
            (["hub", "--bogus"], 2),
            (["hub", "--park", "reviewer", "--break-stale-lock"], 2),
        ):
            rc, out, err = self.wrapper(*args)
            self.assertEqual(rc, want, (args, err))
        self.assertIn("Break-glass", self.wrapper("--help")[1])
        self.assertIn("--break-stale-lock", self.wrapper("--help")[1])
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
