#!/usr/bin/env python3
"""Carry a retired persona's workspace state into its successor seat (persona rename).

Break-glass and ticketed: a human operator runs it once per rename through
tools/migrate/carry-persona-state.sh, which streams this file into the gateway container
(`kubectl exec -i <pod> -c gateway -- python3 - ...`, uid 1000). Runbook: docs/runbooks/hub-agents.md,
"Persona rename: governance to reviewer (RS40)". Stdlib only, python >= 3.9.

Carry mode
  --from OLD --to NEW [--root DIR] [--apply] (--live-agents CSV | --no-live-check)
  [--skip-roster-check] [--expect-identity TEXT] [--date YYYY-MM-DD] [--max-file-bytes N]
  [--break-stale-lock]
Park mode (rollback only)
  --park ID [--root DIR] [--apply] (--live-agents CSV | --no-live-check)

Dry-run is the default in both modes. stdout is one JSON summary
{mode, from, to, root, apply, liveCheck, actions: [{op, src, dst, bytes, sha8}], counts, status};
diagnostics go to stderr. Neither ever carries file contents: only paths, sizes, sha256 prefixes and
counts. --no-live-check exists for the offline tests only and is reported in the summary.

Exit codes: 0 ok (including "no source" and "nothing to park"), 2 bad arguments or ids,
3 precondition failed, 4 unsafe path, 5 I/O failure (a write failed, a source could not be read, the
run was interrupted), 6 lock held.

Copy map (paths relative to --root, default /home/node/.openclaw):
  workspace/OLD/memory/**                       -> workspace/NEW/memory/**
  workspace/OLD/USER.md                         -> workspace/NEW/USER.md (only when absent) and the archive
  workspace/OLD/skills/**                       -> workspace/NEW/legacy-OLD/skills/**
  workspace/OLD/<other non-dot top-level entry> -> workspace/NEW/legacy-OLD/<name>
                                                   (README.md, conflicts, workshop-skills and root-extra are
                                                   reserved there and go to legacy-OLD/root-extra/<name>)
  runtime/agents/OLD/agent/workshop-skills/**   -> workspace/NEW/legacy-OLD/workshop-skills/**
Generated, each only when absent: legacy-OLD/README.md (provenance) and memory/legacy-OLD.md (recall note);
legacy-OLD/.carry-manifest.json ({dst: {src, src_sha256, dst_sha256}}) is written last.

Never carried: SQLite families (*.sqlite, *.sqlite-wal, *.sqlite-shm, *.sqlite3, *.db, *-journal, *-wal,
*-shm), ENVIRONMENT.md, dot-entries, symlinks (never followed), hard-linked or special files, files over
--max-file-bytes. Never written: workspace/NEW/{SOUL,AGENTS,IDENTITY,MEMORY}.md, workspace/NEW/skills/,
anything under runtime/, anything under OLD (sources are opened read-only and never unlinked, chmodded
or renamed).

Per-file rule (destination D, source S, manifest record R of an earlier run):
  D absent                                  -> copy
  D == S                                    -> adopt (record it) or keep (already recorded)
  R, D == R.dst, S != R.src                 -> refresh
  R, D != R.dst, S != R.src                 -> keep, report a conflict
  R, S == R.src                             -> keep
  no R, D != S                              -> keep D byte-for-byte; S goes to legacy-OLD/conflicts/<path>
                                               (op conflict-archived)
  workspace/NEW/USER.md                     -> only when absent (the source copy is in the archive anyway)
"""

import argparse
import datetime as dt
import errno
import fnmatch
import hashlib
import json
import os
import re
import signal
import stat
import sys
import time

ID_RE = re.compile(r"^[a-z][a-z0-9-]{0,30}$")
LIVE_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")

EXIT_OK = 0
EXIT_ARGS = 2
EXIT_PRECONDITION = 3
EXIT_UNSAFE = 4
EXIT_IO = 5
EXIT_LOCK = 6

DEFAULT_ROOT = "/home/node/.openclaw"
DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
EXCLUDE_GLOBS = (
    "*.sqlite",
    "*.sqlite-wal",
    "*.sqlite-shm",
    "*.sqlite3",
    "*.db",
    "*-journal",
    "*-wal",
    "*-shm",
)
EXCLUDE_NAMES = ("ENVIRONMENT.md",)
RESERVED_ARCHIVE_NAMES = ("README.md", "conflicts", "workshop-skills", "root-extra")
ROSTER_FILE = os.path.join("overlay", "agents.local.json5")
TMP_PREFIX = ".carry-tmp-"
LOCK_NAME = ".carry.lock"
MANIFEST_NAME = ".carry-manifest.json"
STALE_LOCK_SECONDS = 3600
DIR_MODE = 0o750
GENERATED_MODE = 0o640
SMALL_READ_LIMIT = 1024 * 1024

O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)


class CarryError(Exception):
    """A refusal or failure with its exit code. Messages carry paths and ids only, never contents."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def diag(msg):
    sys.stderr.write(f"carry: {msg}\n")
    sys.stderr.flush()


def utc_now():
    return dt.datetime.now(dt.UTC)


def is_within(path, base):
    path = os.path.realpath(path)
    base = os.path.realpath(base)
    return path == base or path.startswith(base.rstrip(os.sep) + os.sep)


def lexical_rel(path, base):
    """Relative path of `path` under `base` after normalisation, or None when it escapes."""
    rel = os.path.relpath(os.path.normpath(path), os.path.normpath(base))
    if rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
        return None
    return rel


def check_chain(base, path, what):
    """Every existing component from `base` (inclusive) down to `path` must be real, not a symlink.

    Intermediate components must be directories. Raises CarryError(4) on a symlink or an escape.
    """
    rel = lexical_rel(path, base)
    if rel is None:
        raise CarryError(EXIT_UNSAFE, f"{what}: {path} escapes {base}")
    comps = [os.path.normpath(base)]
    if rel != os.curdir:
        for part in rel.split(os.sep):
            comps.append(os.path.join(comps[-1], part))
    for i, comp in enumerate(comps):
        if os.path.islink(comp):
            raise CarryError(EXIT_UNSAFE, f"{what}: symlink on path component {comp}")
        if not os.path.lexists(comp):
            return
        if i < len(comps) - 1 and not os.path.isdir(comp):
            raise CarryError(EXIT_PRECONDITION, f"{what}: {comp} is not a directory")


def _open_ro(path):
    try:
        return os.open(path, os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise CarryError(EXIT_UNSAFE, f"{path} turned into a symlink") from e
        raise CarryError(EXIT_IO, f"cannot read {path} ({e.strerror})") from e


def sha256_of(path, limit=None, expect_ino=None):
    """-> (sha256 hex, size). Read-only open that never follows a symlink."""
    fd = _open_ro(path)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise CarryError(EXIT_UNSAFE, f"{path} is not a regular file")
        if expect_ino is not None and (st.st_dev, st.st_ino) != expect_ino:
            raise CarryError(EXIT_UNSAFE, f"{path} changed while it was being read")
        h = hashlib.sha256()
        n = 0
        while True:
            try:
                b = os.read(fd, 1 << 20)
            except OSError as e:
                raise CarryError(EXIT_IO, f"cannot read {path} ({e.strerror})") from e
            if not b:
                break
            n += len(b)
            if limit is not None and n > limit:
                raise CarryError(
                    EXIT_IO, f"{path} grew past --max-file-bytes during the run"
                )
            h.update(b)
        return h.hexdigest(), n
    finally:
        os.close(fd)


def read_bytes(path, limit, expect_ino=None):
    fd = _open_ro(path)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise CarryError(EXIT_UNSAFE, f"{path} is not a regular file")
        if expect_ino is not None and (st.st_dev, st.st_ino) != expect_ino:
            raise CarryError(EXIT_UNSAFE, f"{path} changed while it was being read")
        chunks = []
        n = 0
        while True:
            try:
                b = os.read(fd, 1 << 20)
            except OSError as e:
                raise CarryError(EXIT_IO, f"cannot read {path} ({e.strerror})") from e
            if not b:
                break
            n += len(b)
            if n > limit:
                raise CarryError(EXIT_IO, f"{path} is larger than {limit} bytes")
            chunks.append(b)
        return b"".join(chunks)
    finally:
        os.close(fd)


def fsync_dir(d):
    try:
        fd = os.open(d, os.O_RDONLY | O_CLOEXEC)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


# ---- roster (overlay/agents.local.json5) --------------------------------------------------------------
# Two formats exist on a gateway: the sidecar writes "// header" lines plus plain JSON; the pack seed is
# JSON5 (bare keys, trailing commas). Strip // comment lines and try JSON; else a string-aware regex
# normalisation of the JSON5 seed. Anything else fails closed.
_J5_COMMENTS = re.compile(
    r'"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'|//[^\n]*|/\*.*?\*/', re.S
)
_J5_TOKENS = re.compile(
    r'"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'|[A-Za-z_$][A-Za-z0-9_$]*(?=\s*:)|,(?=\s*[\]}])'
)


def _json5_fallback(text):
    def drop_comments(m):
        t = m.group(0)
        return "" if t.startswith("/") else t

    def fix(m):
        t = m.group(0)
        if t.startswith('"'):
            return t
        if t.startswith("'"):
            inner = t[1:-1].replace("\\'", "'")
            inner = re.sub(r'(?<!\\)"', '\\"', inner)
            return '"' + inner + '"'
        if t == ",":
            return ""
        return '"' + t + '"'

    return _J5_TOKENS.sub(fix, _J5_COMMENTS.sub(drop_comments, text))


def parse_roster_text(text):
    """-> set of agent ids named by an agents.local.json5 document (entries keys, or a legacy list)."""
    stripped = "\n".join(
        line for line in text.splitlines() if not line.lstrip().startswith("//")
    )
    try:
        doc = json.loads(stripped)
    except ValueError:
        try:
            doc = json.loads(_json5_fallback(text))
        except ValueError as exc:
            raise CarryError(
                EXIT_PRECONDITION,
                "roster file is neither JSON nor the JSON5 seed format",
            ) from exc
    if not isinstance(doc, dict):
        raise CarryError(EXIT_PRECONDITION, "roster file is not an object")
    ids = set()
    entries = doc.get("entries")
    if isinstance(entries, dict):
        ids.update(entries.keys())
    elif entries is not None:
        raise CarryError(EXIT_PRECONDITION, "roster file: entries is not an object")
    legacy_list = doc.get("list")
    if isinstance(legacy_list, list):
        for e in legacy_list:
            if isinstance(e, dict) and isinstance(e.get("id"), str):
                ids.add(e["id"])
    return ids


def roster_ids(root):
    path = os.path.join(root, ROSTER_FILE)
    if os.path.islink(path):
        raise CarryError(EXIT_UNSAFE, f"roster file {ROSTER_FILE} is a symlink")
    if not os.path.isfile(path):
        raise CarryError(EXIT_PRECONDITION, f"roster file {ROSTER_FILE} not found")
    return parse_roster_text(
        read_bytes(path, SMALL_READ_LIMIT).decode("utf-8", errors="replace")
    )


def parse_live(csv):
    if csv is None:
        return None
    ids = [x.strip() for x in csv.split(",") if x.strip()]
    for x in ids:
        if not LIVE_ID_RE.match(x):
            raise CarryError(
                EXIT_ARGS, "--live-agents holds an id that is not an agent id"
            )
    return sorted(set(ids))


def action(op, src=None, dst=None, nbytes=None, sha=None, **extra):
    a = {
        "op": op,
        "src": src,
        "dst": dst,
        "bytes": nbytes,
        "sha8": sha[:8] if sha else None,
    }
    for k, v in extra.items():
        if v is not None:
            a[k] = v
    return a


class Item:
    __slots__ = ("src_root", "src", "ino", "mode", "dst", "policy", "sha", "size")

    def __init__(self, src_root, src, st, dst, policy):
        self.src_root = src_root
        self.src = src
        self.ino = (st.st_dev, st.st_ino)
        self.mode = stat.S_IMODE(st.st_mode) & 0o777
        self.dst = dst
        self.policy = policy
        self.sha = None
        self.size = None


class Write:
    __slots__ = ("kind", "src", "ino", "dst", "sha", "mode", "data", "key", "record")

    def __init__(
        self,
        kind,
        dst,
        key,
        record,
        src=None,
        ino=None,
        sha=None,
        mode=GENERATED_MODE,
        data=None,
    ):
        self.kind = kind
        self.dst = dst
        self.key = key
        self.record = record
        self.src = src
        self.ino = ino
        self.sha = sha
        self.mode = mode
        self.data = data


class Carry:
    def __init__(self, args):
        self.args = args
        self.root = os.path.abspath(args.root)
        self.frm = args.from_id
        self.to = args.to_id
        self.ws_root = os.path.join(self.root, "workspace")
        self.src_ws = os.path.join(self.ws_root, self.frm)
        self.src_agent = os.path.join(self.root, "runtime", "agents", self.frm, "agent")
        self.dst_ws = os.path.join(self.ws_root, self.to)
        self.legacy_name = "legacy-" + self.frm
        self.legacy = os.path.join(self.dst_ws, self.legacy_name)
        self.lock_path = os.path.join(self.legacy, LOCK_NAME)
        self.manifest_path = os.path.join(self.legacy, MANIFEST_NAME)
        self.max_bytes = args.max_file_bytes
        self.lock_held = False
        self.warned = set()  # (path, reason) already reported: --apply plans twice
        self.actions = []
        self.manifest = {}
        self.manifest_bytes = None

    # ---- paths -------------------------------------------------------------------------------
    def rel(self, p):
        return os.path.relpath(p, self.root)

    def drel(self, p):
        return os.path.relpath(p, self.dst_ws)

    def check_dst(self, path):
        """Destinations: only workspace/NEW/{memory/**, USER.md, legacy-OLD/**}; no symlink on the way."""
        rel = lexical_rel(path, self.dst_ws)
        if rel is None or rel == os.curdir:
            raise CarryError(
                EXIT_UNSAFE, f"destination {path} escapes workspace/{self.to}"
            )
        top = rel.split(os.sep)[0]
        if not (rel == "USER.md" or top == "memory" or top == self.legacy_name):
            raise CarryError(EXIT_UNSAFE, f"destination {rel} is outside the carry map")
        check_chain(self.ws_root, os.path.join(self.dst_ws, rel), "destination")
        probe = os.path.join(self.dst_ws, rel)
        while not os.path.lexists(probe):
            probe = os.path.dirname(probe)
        if not is_within(probe, self.dst_ws):
            raise CarryError(
                EXIT_UNSAFE, f"destination {rel} resolves outside workspace/{self.to}"
            )

    def check_src(self, src_root, path):
        if not is_within(path, src_root):
            raise CarryError(
                EXIT_UNSAFE,
                f"source {self.rel(path)} resolves outside {self.rel(src_root)}",
            )

    def conflict_path(self, dst):
        rel = self.drel(dst)
        if rel.split(os.sep)[0] == self.legacy_name:
            rel = os.path.relpath(dst, self.legacy)
        return os.path.join(self.legacy, "conflicts", rel)

    # ---- preconditions (read-only) ---------------------------------------------------------------
    def roots_safe(self):
        if not os.path.isdir(self.ws_root) or os.path.islink(self.ws_root):
            raise CarryError(
                EXIT_PRECONDITION, f"no workspace/ directory under {self.root}"
            )
        check_chain(self.ws_root, self.src_ws, "source workspace")
        check_chain(self.ws_root, self.dst_ws, "target workspace")
        runtime = os.path.join(self.root, "runtime")
        if os.path.islink(runtime):
            raise CarryError(EXIT_UNSAFE, "runtime/ is a symlink")
        check_chain(runtime, self.src_agent, "source agent directory")

    def preconditions(self, live):
        if not os.path.isdir(self.dst_ws):
            raise CarryError(
                EXIT_PRECONDITION,
                f"workspace/{self.to} does not exist: the pack-pin boot must seed it first",
            )
        ident = os.path.join(self.dst_ws, "IDENTITY.md")
        if os.path.islink(ident):
            raise CarryError(
                EXIT_UNSAFE, f"workspace/{self.to}/IDENTITY.md is a symlink"
            )
        if not os.path.isfile(ident):
            raise CarryError(
                EXIT_PRECONDITION, f"workspace/{self.to} is not seeded (no IDENTITY.md)"
            )
        marker = self.args.expect_identity.encode("utf-8")
        if marker not in read_bytes(ident, SMALL_READ_LIMIT):
            raise CarryError(
                EXIT_PRECONDITION,
                f"workspace/{self.to}/IDENTITY.md lacks the pack identity marker (not the pack seat)",
            )
        if os.path.lexists(os.path.join(self.dst_ws, "BOOTSTRAP.md")):
            raise CarryError(
                EXIT_PRECONDITION,
                f"workspace/{self.to}/BOOTSTRAP.md exists: OpenClaw treated the seat as brand new",
            )
        if live is not None and self.frm in live:
            raise CarryError(
                EXIT_PRECONDITION,
                f"the live agents list still names {self.frm}: remove it from the roster first",
            )
        if not self.args.skip_roster_check and self.frm in roster_ids(self.root):
            raise CarryError(EXIT_PRECONDITION, f"{ROSTER_FILE} still lists {self.frm}")

    def has_source(self):
        return os.path.isdir(self.src_ws) or os.path.isdir(self.src_agent)

    # ---- lock ------------------------------------------------------------------------------------
    def lock_age(self):
        if not os.path.lexists(self.lock_path):
            return None
        if os.path.islink(self.lock_path):
            raise CarryError(
                EXIT_UNSAFE, f"lock {self.rel(self.lock_path)} is a symlink"
            )
        age = time.time() - os.lstat(self.lock_path).st_mtime
        try:
            parts = read_bytes(self.lock_path, 4096).decode("ascii", "replace").split()
            t = dt.datetime.strptime(parts[1], "%Y-%m-%dT%H:%M:%SZ").replace(
                tzinfo=dt.UTC
            )
            age = min(age, (utc_now() - t).total_seconds())
        except (CarryError, IndexError, ValueError):
            pass
        return age

    def check_lock(self):
        """Read-only. -> None (no lock) or 'stale' (breakable); raises CarryError(6) when held."""
        age = self.lock_age()
        if age is None:
            return None
        if self.args.break_stale_lock and age > STALE_LOCK_SECONDS:
            return "stale"
        hint = (
            ""
            if self.args.break_stale_lock
            else "; --break-stale-lock removes a lock older than 1 hour"
        )
        raise CarryError(
            EXIT_LOCK,
            f"lock {self.rel(self.lock_path)} is held (age {int(age)}s){hint}",
        )

    def acquire_lock(self):
        self.ensure_dir(self.legacy)
        self.check_dst(self.lock_path)
        for attempt in (1, 2):
            try:
                fd = os.open(
                    self.lock_path,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                    0o640,
                )
            except FileExistsError as exc:
                age = self.lock_age()
                if (
                    attempt == 1
                    and self.args.break_stale_lock
                    and age is not None
                    and age > STALE_LOCK_SECONDS
                ):
                    os.unlink(self.lock_path)
                    self.actions.append(
                        action(
                            "break-lock",
                            dst=self.rel(self.lock_path),
                            reason=f"stale lock (age {int(age)}s) removed",
                        )
                    )
                    continue
                raise CarryError(
                    EXIT_LOCK, f"lock {self.rel(self.lock_path)} is held"
                ) from exc
            self.lock_held = True
            try:
                stamp = f"{os.getpid()} {utc_now().strftime('%Y-%m-%dT%H:%M:%SZ')}\n"
                os.write(fd, stamp.encode("ascii"))
                os.fsync(fd)
            finally:
                os.close(fd)
            return

    def release_lock(self):
        if self.lock_held:
            self.lock_held = False
            try:
                os.unlink(self.lock_path)
            except OSError as e:
                diag(
                    f"could not remove the lock {self.rel(self.lock_path)} ({e.strerror})"
                )

    # ---- tmp sweep ----------------------------------------------------------------------------------
    def sweep(self, apply):
        found = []
        for dirpath, dirnames, filenames in os.walk(self.dst_ws):
            dirnames.sort()
            for f in sorted(filenames):
                if f.startswith(TMP_PREFIX):
                    p = os.path.join(dirpath, f)
                    found.append(
                        action(
                            "sweep",
                            dst=self.rel(p),
                            reason="leftover tmp file of an interrupted run",
                        )
                    )
                    if apply:
                        os.unlink(p)
        return found

    # ---- manifest ---------------------------------------------------------------------------------
    def load_manifest(self):
        if os.path.islink(self.manifest_path):
            raise CarryError(
                EXIT_UNSAFE, f"manifest {self.rel(self.manifest_path)} is a symlink"
            )
        if not os.path.lexists(self.manifest_path):
            self.manifest, self.manifest_bytes = {}, None
            return
        raw = read_bytes(self.manifest_path, 64 * 1024 * 1024)
        try:
            doc = json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            raise CarryError(
                EXIT_PRECONDITION,
                f"manifest {self.rel(self.manifest_path)} is unreadable: move it aside and re-run",
            ) from exc
        if not isinstance(doc, dict) or not all(
            isinstance(v, dict) for v in doc.values()
        ):
            raise CarryError(
                EXIT_PRECONDITION,
                f"manifest {self.rel(self.manifest_path)} has an unexpected shape",
            )
        self.manifest, self.manifest_bytes = doc, raw

    # ---- enumeration (read-only) ----------------------------------------------------------------------
    def reject_reason(self, name, st):
        if name in EXCLUDE_NAMES:
            return "excluded: platform-owned, regenerated at boot"
        if any(fnmatch.fnmatchcase(name, g) for g in EXCLUDE_GLOBS):
            return "excluded: SQLite family (owner-bound store)"
        if not stat.S_ISREG(st.st_mode):
            return "not a regular file"
        if st.st_nlink > 1:
            return "hard link (not carried)"
        if st.st_size > self.max_bytes:
            return f"larger than --max-file-bytes ({self.max_bytes})"
        return None

    def skip(self, path, reason, st=None):
        self.actions.append(
            action(
                "skip",
                src=self.rel(path),
                nbytes=(st.st_size if st is not None else None),
                reason=reason,
            )
        )
        if (
            reason != "dot-entry"
            and not reason.startswith("excluded")
            and (path, reason) not in self.warned
        ):
            self.warned.add((path, reason))
            diag(f"WARN: skipped {self.rel(path)}: {reason}")

    def walk(self, src_root, src_dir, dst_dir, policy, items):
        try:
            names = sorted(os.listdir(src_dir))
        except OSError as e:
            raise CarryError(
                EXIT_IO, f"cannot list {self.rel(src_dir)} ({e.strerror})"
            ) from e
        for name in names:
            s = os.path.join(src_dir, name)
            st = os.lstat(s)
            if name.startswith("."):
                self.skip(s, "dot-entry")
                continue
            if stat.S_ISLNK(st.st_mode):
                self.skip(s, "symlink (not followed)")
                continue
            self.check_src(src_root, s)
            if stat.S_ISDIR(st.st_mode):
                self.walk(src_root, s, os.path.join(dst_dir, name), policy, items)
                continue
            reason = self.reject_reason(name, st)
            if reason:
                self.skip(s, reason, st)
                continue
            items.append(Item(src_root, s, st, os.path.join(dst_dir, name), policy))

    def enumerate(self):
        items = []
        if os.path.isdir(self.src_ws):
            for name in sorted(os.listdir(self.src_ws)):
                s = os.path.join(self.src_ws, name)
                st = os.lstat(s)
                if name.startswith("."):
                    self.skip(s, "dot-entry")
                    continue
                if stat.S_ISLNK(st.st_mode):
                    self.skip(s, "symlink (not followed)")
                    continue
                self.check_src(self.src_ws, s)
                isdir = stat.S_ISDIR(st.st_mode)
                if name == "memory" and isdir:
                    self.walk(
                        self.src_ws,
                        s,
                        os.path.join(self.dst_ws, "memory"),
                        "three-way",
                        items,
                    )
                    continue
                if name == "skills" and isdir:
                    self.walk(
                        self.src_ws,
                        s,
                        os.path.join(self.legacy, "skills"),
                        "three-way",
                        items,
                    )
                    continue
                if name in RESERVED_ARCHIVE_NAMES:
                    target = os.path.join(self.legacy, "root-extra", name)
                else:
                    target = os.path.join(self.legacy, name)
                if isdir:
                    self.walk(self.src_ws, s, target, "three-way", items)
                    continue
                reason = self.reject_reason(name, st)
                if reason:
                    self.skip(s, reason, st)
                    continue
                items.append(Item(self.src_ws, s, st, target, "three-way"))
                if name == "USER.md":
                    items.append(
                        Item(
                            self.src_ws,
                            s,
                            st,
                            os.path.join(self.dst_ws, "USER.md"),
                            "if-absent",
                        )
                    )
        if os.path.isdir(self.src_agent):
            self.actions.append(
                action(
                    "retain",
                    src=self.rel(self.src_agent),
                    reason="owner-bound agent store (SQLite, sessions) stays in place",
                )
            )
            wk = os.path.join(self.src_agent, "workshop-skills")
            if os.path.islink(wk):
                self.skip(wk, "symlink (not followed)")
            elif os.path.isdir(wk):
                self.walk(
                    self.src_agent,
                    wk,
                    os.path.join(self.legacy, "workshop-skills"),
                    "three-way",
                    items,
                )
        return items

    # ---- decisions (read-only) --------------------------------------------------------------------
    def record_for(self, key, src_key):
        rec = self.manifest.get(key)
        if rec is None or rec.get("src") != src_key:
            return None
        return rec

    def decide(self, it, writes):
        src_key = self.rel(it.src)
        dst_key = self.drel(it.dst)
        S = it.sha
        base = dict(src=src_key, dst=self.rel(it.dst), nbytes=it.size, sha=S)
        new_rec = {"src": src_key, "src_sha256": S, "dst_sha256": S}
        rec = self.record_for(dst_key, src_key)

        def write_to(dst, key):
            writes.append(
                Write(
                    "file",
                    dst,
                    key,
                    new_rec,
                    src=it.src,
                    ino=it.ino,
                    sha=S,
                    mode=it.mode,
                )
            )

        if not os.path.lexists(it.dst):
            write_to(it.dst, dst_key)
            return action("copy", **base)
        if not stat.S_ISREG(os.lstat(it.dst).st_mode):
            return action(
                "conflict", reason="destination is not a regular file; kept", **base
            )
        D = sha256_of(it.dst)[0]
        if it.policy == "if-absent":
            if D == S:
                if rec and rec.get("src_sha256") == S and rec.get("dst_sha256") == D:
                    return action("keep", reason="already carried", **base)
                writes.append(Write("record", it.dst, dst_key, new_rec))
                return action(
                    "adopt", reason="destination already holds the source bytes", **base
                )
            return action(
                "keep",
                reason=f"destination exists (copied only when absent); source archived at {self.legacy_name}/USER.md",
                **base,
            )
        if D == S:
            if rec and rec.get("src_sha256") == S and rec.get("dst_sha256") == D:
                return action("keep", reason="already carried", **base)
            writes.append(Write("record", it.dst, dst_key, new_rec))
            return action(
                "adopt", reason="destination already holds the source bytes", **base
            )
        if rec is not None:
            src_changed = rec.get("src_sha256") != S
            if src_changed and D == rec.get("dst_sha256"):
                write_to(it.dst, dst_key)
                return action(
                    "refresh",
                    reason="source changed; destination untouched since the carry",
                    **base,
                )
            if src_changed:
                return action(
                    "conflict",
                    reason="destination edited since the carry and the source changed; kept",
                    **base,
                )
            return action("keep", reason="source unchanged since the carry", **base)
        return self.decide_conflict_copy(it, base, new_rec, writes)

    def decide_conflict_copy(self, it, base, new_rec, writes):
        cdst = self.conflict_path(it.dst)
        self.check_dst(cdst)
        ckey = self.drel(cdst)
        crec = self.record_for(ckey, base["src"])
        S = it.sha
        cbase = dict(base, dst=self.rel(cdst), kept=base["dst"])
        if not os.path.lexists(cdst):
            writes.append(
                Write(
                    "file",
                    cdst,
                    ckey,
                    new_rec,
                    src=it.src,
                    ino=it.ino,
                    sha=S,
                    mode=it.mode,
                )
            )
            return action(
                "conflict-archived",
                reason="destination differs and has no carry record; kept byte-for-byte",
                **cbase,
            )
        if not stat.S_ISREG(os.lstat(cdst).st_mode):
            return action(
                "conflict",
                reason="conflict archive path is not a regular file; kept",
                **cbase,
            )
        C = sha256_of(cdst)[0]
        if C == S:
            if crec and crec.get("src_sha256") == S and crec.get("dst_sha256") == C:
                return action(
                    "keep",
                    reason="destination kept; source archived earlier",
                    src=base["src"],
                    dst=base["dst"],
                    nbytes=base["nbytes"],
                    sha=S,
                    archive=self.rel(cdst),
                )
            writes.append(Write("record", cdst, ckey, new_rec))
            return action(
                "adopt",
                reason="conflict archive already holds the source bytes",
                **cbase,
            )
        if crec and C == crec.get("dst_sha256") and crec.get("src_sha256") != S:
            writes.append(
                Write(
                    "file",
                    cdst,
                    ckey,
                    new_rec,
                    src=it.src,
                    ino=it.ino,
                    sha=S,
                    mode=it.mode,
                )
            )
            return action(
                "conflict-archived",
                reason="source changed; conflict archive refreshed",
                **cbase,
            )
        return action(
            "conflict",
            reason="destination and its conflict archive both differ from the source; kept",
            **cbase,
        )

    # ---- generated files ------------------------------------------------------------------------------
    # `parts` (from plan_generated) is the set of first path components under legacy-<from>/ that this run
    # archives; both generated files describe only what is actually there.
    @staticmethod
    def top_level_parts(parts):
        """The archived top-level files of the former workspace (its charter files)."""
        return set(parts) - {"skills", "workshop-skills", "conflicts", "root-extra"}

    def readme_text(self, n_files, workshop, parts):
        f, t, d = self.frm, self.to, self.args.date
        what = []
        if self.top_level_parts(parts):
            what.append(
                "the former workspace's top-level files (charter files such as SOUL.md, AGENTS.md,"
                " IDENTITY.md, MEMORY.md, USER.md), verbatim"
            )
        if "skills" in parts:
            what.append("its workspace skills under `skills/`")
        if workshop:
            what.append("its agent-learned Workshop skills under `workshop-skills/`")
        if "conflicts" in parts:
            what.append(
                "under `conflicts/`, source files whose destination already held different bytes (the"
                " destination was kept)"
            )
        if "root-extra" in parts:
            what.append(
                "under `root-extra/`, top-level entries whose names are reserved in this directory"
            )
        lines = [
            f"# {self.legacy_name}: archive of the former `{f}` persona",
            "",
            f"- Former agent id: `{f}`. This seat (`{t}`) took over its duties. The files below were carried on {d}",
            "  by `tools/migrate/carry-persona-state.sh` (persona rename; runbook `docs/runbooks/hub-agents.md`).",
            (f"- Archived here ({n_files} files at carry time): {'; '.join(what)}.")
            if what
            else "- Archived here: nothing (no file of the former persona needed archiving).",
            "- Why it is not loaded: OpenClaw reads bootstrap files from the workspace root only, skills from `skills/`",
            "  and its Workshop store only, and memory search indexes `MEMORY.md`, `memory/` and the configured extra",
            "  paths only. Nothing here is current instruction; read it on demand as history.",
            f"- Workshop skills archived: {', '.join(f'`{w}`' for w in workshop) if workshop else 'none'}. They stay archived until a human reviews them and promotes them through",
            "  the pack repository.",
            "- Not carried: the former agent's SQLite agent store (sessions, transcripts, memory index, standing",
            f"  intents), which OpenClaw binds to its owner id and which stays in `runtime/agents/{f}/`;",
            "  `ENVIRONMENT.md` (platform-owned, regenerated at boot); MemPalace (one shared palace, reachable from",
            "  this seat as before).",
            f"- The sources (`workspace/{f}/`, `runtime/agents/{f}/`) were left untouched. `.carry-manifest.json` records",
            "  the sha256 of every carried file.",
            "",
        ]
        return "\n".join(lines).encode("utf-8")

    def recall_text(self, workshop, parts):
        f, t, d = self.frm, self.to, self.args.date
        held = []
        if self.top_level_parts(parts) or "root-extra" in parts:
            held.append("the former charter files")
        if "skills" in parts:
            held.append("workspace skills")
        if workshop:
            held.append("Workshop skills")
        if "conflicts" in parts:
            held.append(
                "the former persona's versions of files this seat already had (`conflicts/`)"
            )
        if held:
            clause = (
                ", ".join(held[:-1]) + " and " + held[-1] if len(held) > 1 else held[0]
            )
            archive = [
                f"- Archive: `{self.legacy_name}/` in this workspace (start with `{self.legacy_name}/README.md`): {clause}.",
                "  Archived, not loaded: history, not current instructions.",
            ]
        else:
            archive = [
                f"- Archive: `{self.legacy_name}/` in this workspace holds only its README: nothing was archived."
            ]
        lines = (
            [
                f"# Former persona `{f}` (carried {d})",
                "",
                f"- This seat (`{t}`) replaced the persona with agent id `{f}`; its state was carried here on {d}.",
            ]
            + archive
            + [
                (
                    "- The archived Workshop skill(s) {} await human review and promotion through the pack repository;"
                    " do not install them yourself.".format(
                        ", ".join(f"`{w}`" for w in workshop)
                    )
                )
                if workshop
                else "- No Workshop skill was archived.",
                f"- Session history, transcripts and standing intents stay in the retained `{f}` agent store;",
                "  they were not carried.",
                "",
            ]
        )
        return "\n".join(lines).encode("utf-8")

    def plan_generated(self, items, writes):
        workshop_root = os.path.join(self.legacy, "workshop-skills")
        workshop = sorted(
            {
                os.path.relpath(it.dst, workshop_root).split(os.sep)[0]
                for it in items
                if lexical_rel(it.dst, workshop_root) not in (None, os.curdir)
            }
        )
        taken = {os.path.normpath(it.dst) for it in items}
        archive_dsts = [
            it.dst for it in items if lexical_rel(it.dst, self.legacy) is not None
        ]
        archive_dsts += [
            w.dst
            for w in writes
            if w.kind == "file" and lexical_rel(w.dst, self.legacy) is not None
        ]
        parts = {os.path.relpath(p, self.legacy).split(os.sep)[0] for p in archive_dsts}
        archived = len(set(archive_dsts))
        for path, data in (
            (
                os.path.join(self.legacy, "README.md"),
                self.readme_text(archived, workshop, parts),
            ),
            (
                os.path.join(self.dst_ws, "memory", f"{self.legacy_name}.md"),
                self.recall_text(workshop, parts),
            ),
        ):
            self.check_dst(path)
            if os.path.normpath(path) in taken:
                self.actions.append(
                    action(
                        "keep",
                        dst=self.rel(path),
                        reason="path taken by a carried file",
                    )
                )
                continue
            if os.path.lexists(path):
                self.actions.append(
                    action("keep", dst=self.rel(path), reason="generated file exists")
                )
                continue
            sha = hashlib.sha256(data).hexdigest()
            rec = {"src": "(generated)", "src_sha256": None, "dst_sha256": sha}
            writes.append(
                Write("generated", path, self.drel(path), rec, data=data, sha=sha)
            )
            self.actions.append(
                action("generate", dst=self.rel(path), nbytes=len(data), sha=sha)
            )

    def plan(self):
        """Read-only: decisions for every source file. -> list of Write."""
        self.actions = [a for a in self.actions if a["op"] in ("break-lock", "sweep")]
        self.load_manifest()
        items = self.enumerate()
        writes = []
        for it in items:
            self.check_dst(it.dst)
            it.sha, it.size = sha256_of(it.src, limit=self.max_bytes, expect_ino=it.ino)
            self.actions.append(self.decide(it, writes))
        self.plan_generated(items, writes)
        return writes

    # ---- writes ---------------------------------------------------------------------------------------
    def ensure_dir(self, d):
        if os.path.normpath(d) == os.path.normpath(self.dst_ws):
            check_chain(self.ws_root, self.dst_ws, "target workspace")
            if not os.path.isdir(self.dst_ws):
                raise CarryError(
                    EXIT_PRECONDITION, f"workspace/{self.to} is not a directory"
                )
            return
        self.check_dst(d)
        missing = []
        cur = d
        while not os.path.lexists(cur):
            missing.append(cur)
            cur = os.path.dirname(cur)
        if os.path.islink(cur) or not os.path.isdir(cur):
            raise CarryError(EXIT_UNSAFE, f"{self.rel(cur)} is not a directory")
        for m in reversed(missing):
            os.mkdir(m, DIR_MODE)
            os.chmod(m, DIR_MODE)

    def atomic_write(self, dst, data, mode):
        self.check_dst(dst)
        d, name = os.path.split(dst)
        tmp = os.path.join(d, f"{TMP_PREFIX}{os.getpid()}-{name[:100]}")
        fd = os.open(
            tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600
        )
        try:
            view = memoryview(data)
            off = 0
            while off < len(data):
                off += os.write(fd, view[off:])
            os.fchmod(fd, mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, dst)
        fsync_dir(d)

    def execute(self, writes):
        manifest = dict(self.manifest)
        for w in writes:
            try:
                if w.kind == "file":
                    data = read_bytes(w.src, self.max_bytes, expect_ino=w.ino)
                    if hashlib.sha256(data).hexdigest() != w.sha:
                        raise CarryError(
                            EXIT_IO, f"source {self.rel(w.src)} changed during the run"
                        )
                    self.ensure_dir(os.path.dirname(w.dst))
                    self.atomic_write(w.dst, data, w.mode)
                elif w.kind == "generated":
                    self.ensure_dir(os.path.dirname(w.dst))
                    self.atomic_write(w.dst, w.data, GENERATED_MODE)
            except OSError as e:
                raise CarryError(
                    EXIT_IO,
                    f"write failed at {self.rel(w.dst)} ({e.strerror or e.__class__.__name__}); no manifest written, re-run to complete",
                ) from e
            manifest[w.key] = w.record
        body = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
        if body != self.manifest_bytes:
            try:
                self.atomic_write(self.manifest_path, body, GENERATED_MODE)
            except OSError as e:
                raise CarryError(
                    EXIT_IO, f"manifest write failed ({e.strerror}); re-run to complete"
                ) from e
            self.actions.append(
                action(
                    "manifest",
                    dst=self.rel(self.manifest_path),
                    nbytes=len(body),
                    sha=hashlib.sha256(body).hexdigest(),
                    entries=len(manifest),
                )
            )

    # ---- run ------------------------------------------------------------------------------------------
    def run(self, live, summary):
        apply = self.args.apply
        self.roots_safe()
        self.preconditions(live)
        if not self.has_source():
            summary["status"] = "no-source"
            self.actions.append(
                action(
                    "no-source",
                    src=self.rel(self.src_ws),
                    reason=f"neither workspace/{self.frm} nor runtime/agents/{self.frm}/agent exists; nothing to carry",
                )
            )
            diag("no source: nothing to carry")
            return EXIT_OK
        stale = self.check_lock()
        writes = (
            self.plan()
        )  # read-only pass: every refusal happens before the first write
        if not apply:
            if stale:
                self.actions.insert(
                    0,
                    action(
                        "break-lock",
                        dst=self.rel(self.lock_path),
                        reason="stale lock would be removed",
                    ),
                )
            self.actions[0:0] = self.sweep(apply=False)
            return EXIT_OK
        try:
            self.acquire_lock()
            self.actions.extend(self.sweep(apply=True))
            writes = self.plan()  # re-plan under the lock
            self.execute(writes)
        except OSError as e:
            raise CarryError(
                EXIT_IO, f"I/O failure ({e.strerror or e.__class__.__name__})"
            ) from e
        finally:
            self.release_lock()
        return EXIT_OK


# ---- park mode --------------------------------------------------------------------------------------------
def run_park(args, live, summary, actions):
    root = os.path.abspath(args.root)
    pid = args.park
    ws_root = os.path.join(root, "workspace")
    ws = os.path.join(ws_root, pid)
    rel = lambda p: os.path.relpath(p, root)  # noqa: E731
    if not os.path.isdir(ws_root) or os.path.islink(ws_root):
        raise CarryError(EXIT_PRECONDITION, f"no workspace/ directory under {root}")
    check_chain(ws_root, ws, "park target")
    if not os.path.lexists(ws):
        summary["status"] = "nothing-to-park"
        actions.append(
            action("no-target", src=rel(ws), reason=f"workspace/{pid} does not exist")
        )
        return EXIT_OK
    if not os.path.isdir(ws):
        raise CarryError(EXIT_PRECONDITION, f"workspace/{pid} is not a directory")
    if live is not None and pid in live:
        raise CarryError(
            EXIT_PRECONDITION,
            f"the live agents list names {pid}: park is only for a never-registered seat",
        )
    if pid in roster_ids(root):
        raise CarryError(
            EXIT_PRECONDITION,
            f"{ROSTER_FILE} lists {pid}: park is only for a never-registered seat",
        )
    if os.path.lexists(os.path.join(root, "runtime", "agents", pid)):
        raise CarryError(
            EXIT_PRECONDITION,
            f"runtime/agents/{pid} exists: the seat was registered once; park is only for a never-registered seat",
        )
    for name in sorted(os.listdir(ws)):
        if name.startswith("legacy-") and os.path.lexists(
            os.path.join(ws, name, LOCK_NAME)
        ):
            raise CarryError(
                EXIT_LOCK,
                f"a carry lock is held in workspace/{pid}/{name}; once it is older than 1 hour, the carry"
                " with --apply --break-stale-lock removes it and completes the carry",
            )
    dst = os.path.join(
        ws_root, ".parked-{}-{}".format(pid, utc_now().strftime("%Y%m%dT%H%M%SZ"))
    )
    if os.path.lexists(dst):
        raise CarryError(
            EXIT_PRECONDITION, f"{rel(dst)} already exists; re-run in a second"
        )
    actions.append(
        action(
            "park",
            src=rel(ws),
            dst=rel(dst),
            reason=f"renamed aside (never deleted); the next boot re-seeds workspace/{pid} from the pack",
        )
    )
    if args.apply:
        try:
            os.rename(ws, dst)
        except OSError as e:
            raise CarryError(EXIT_IO, f"rename failed ({e.strerror})") from e
        fsync_dir(ws_root)
    return EXIT_OK


# ---- entry point --------------------------------------------------------------------------------------------
def build_parser():
    p = argparse.ArgumentParser(
        prog="carry_persona_state.py",
        allow_abbrev=False,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        description="Carry a retired persona's workspace state into its successor seat, or park a "
        "never-registered seat workspace (rollback). Dry-run unless --apply.",
        epilog="Exit codes: 0 ok, 2 bad arguments or ids, 3 precondition failed, 4 unsafe path, "
        "5 I/O failure, 6 lock held.",
    )
    p.add_argument(
        "--from", dest="from_id", metavar="ID", help="retired agent id (carry mode)"
    )
    p.add_argument(
        "--to", dest="to_id", metavar="ID", help="successor agent id (carry mode)"
    )
    p.add_argument(
        "--park",
        metavar="ID",
        help="park mode: rename a never-registered workspace/<ID> aside",
    )
    p.add_argument(
        "--root", default=DEFAULT_ROOT, help="OpenClaw state root (default %(default)s)"
    )
    p.add_argument("--apply", action="store_true", help="write (default: dry-run)")
    g = p.add_mutually_exclusive_group()
    g.add_argument(
        "--live-agents",
        metavar="CSV",
        help="ids from `openclaw agents list --json` (the wrapper supplies it)",
    )
    g.add_argument(
        "--no-live-check",
        action="store_true",
        help="skip the live roster guard (offline tests only)",
    )
    p.add_argument(
        "--skip-roster-check",
        action="store_true",
        help="carry mode: skip the overlay roster file guard",
    )
    p.add_argument(
        "--expect-identity",
        metavar="TEXT",
        help="IDENTITY.md marker (default: the backticked target id)",
    )
    p.add_argument(
        "--date",
        metavar="YYYY-MM-DD",
        help="date written into the generated files (default: today, UTC)",
    )
    p.add_argument(
        "--max-file-bytes", type=int, default=DEFAULT_MAX_FILE_BYTES, metavar="N"
    )
    p.add_argument(
        "--break-stale-lock",
        action="store_true",
        help="remove a carry lock older than 1 hour",
    )
    return p


def parse_args(argv):
    """-> argparse.Namespace (validated). Raises CarryError(2) on bad ids or combinations."""
    try:
        args = build_parser().parse_args(argv)
    except SystemExit as e:
        raise CarryError(
            int(e.code or 0), "argument error" if e.code else "help"
        ) from e
    if args.park is not None:
        if args.from_id is not None or args.to_id is not None:
            raise CarryError(EXIT_ARGS, "--park cannot be combined with --from/--to")
        if args.skip_roster_check or args.expect_identity or args.break_stale_lock:
            raise CarryError(
                EXIT_ARGS,
                "--skip-roster-check, --expect-identity and --break-stale-lock are carry-mode flags",
            )
        if not ID_RE.match(args.park):
            raise CarryError(EXIT_ARGS, "--park must match ^[a-z][a-z0-9-]{0,30}$")
        args.mode = "park"
    else:
        if args.from_id is None or args.to_id is None:
            raise CarryError(
                EXIT_ARGS, "carry mode needs --from and --to (or use --park)"
            )
        for flag, v in (("--from", args.from_id), ("--to", args.to_id)):
            if not ID_RE.match(v):
                raise CarryError(
                    EXIT_ARGS, f"{flag} must match ^[a-z][a-z0-9-]{{0,30}}$"
                )
        if args.from_id == args.to_id:
            raise CarryError(EXIT_ARGS, "--from and --to must differ")
        args.mode = "carry"
    if args.live_agents is None and not args.no_live_check:
        raise CarryError(
            EXIT_ARGS,
            "--live-agents CSV is required (--no-live-check is for offline tests only)",
        )
    if args.date is None:
        args.date = utc_now().strftime("%Y-%m-%d")
    elif not DATE_RE.match(args.date):
        raise CarryError(EXIT_ARGS, "--date must be YYYY-MM-DD")
    else:
        try:
            dt.datetime.strptime(args.date, "%Y-%m-%d")
        except ValueError as exc:
            raise CarryError(EXIT_ARGS, "--date is not a calendar date") from exc
    if args.max_file_bytes <= 0:
        raise CarryError(EXIT_ARGS, "--max-file-bytes must be positive")
    if args.mode == "carry" and args.expect_identity is None:
        args.expect_identity = f"`{args.to_id}`"
    if args.mode == "carry" and not args.expect_identity:
        raise CarryError(EXIT_ARGS, "--expect-identity must not be empty")
    return args


def _raise_interrupted(signum, _frame):
    raise CarryError(EXIT_IO, f"interrupted by signal {signum}; re-run to complete")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else list(argv)
    try:
        args = parse_args(argv)
    except CarryError as e:
        if e.code != 0:
            diag(f"ERROR: {e}")
        return e.code
    live = None
    summary = {
        "mode": args.mode,
        "from": args.from_id,
        "to": args.to_id,
        "root": args.root,
        "apply": bool(args.apply),
    }
    if args.mode == "park":
        summary["park"] = args.park
    actions = []
    summary["liveCheck"] = {
        "checked": False,
        "note": "--no-live-check (offline tests only)",
    }
    code = EXIT_OK
    carry = None
    previous = {}
    for sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            previous[sig] = signal.signal(sig, _raise_interrupted)
        except (ValueError, OSError):
            pass
    try:
        live = parse_live(args.live_agents)
        if live is not None:
            summary["liveCheck"] = {"checked": True, "agents": live}
        else:
            diag(
                "WARN: --no-live-check: the live roster guard is off (offline tests only)"
            )
        if args.mode == "carry":
            summary["rosterCheck"] = (
                "skipped (--skip-roster-check)"
                if args.skip_roster_check
                else ROSTER_FILE
            )
            carry = Carry(args)
            code = carry.run(live, summary)
            actions = carry.actions
        else:
            code = run_park(args, live, summary, actions)
        summary.setdefault("status", "ok")
    except CarryError as e:
        code = e.code
        summary["status"] = "error"
        summary["exitCode"] = e.code
        summary["error"] = str(e)
        diag(f"ERROR: {e}")
        if carry is not None:
            actions = carry.actions
    except KeyboardInterrupt:
        code = EXIT_IO
        summary.update(
            status="error", exitCode=EXIT_IO, error="interrupted; re-run to complete"
        )
        diag("ERROR: interrupted")
        if carry is not None:
            carry.release_lock()
            actions = carry.actions
    except OSError as e:
        # strerror and the path only; never the message of a decoder or parser (it can quote bytes).
        code = EXIT_IO
        where = (
            os.path.relpath(e.filename, os.path.abspath(args.root))
            if getattr(e, "filename", None)
            else "-"
        )
        summary.update(
            status="error",
            exitCode=EXIT_IO,
            error=f"I/O failure at {where} ({e.strerror})",
        )
        diag(f"ERROR: I/O failure at {where} ({e.strerror})")
        if carry is not None:
            carry.release_lock()
            actions = carry.actions
    except Exception as e:  # noqa: BLE001 - report the class only: a message could quote file bytes
        code = EXIT_IO
        summary.update(
            status="error",
            exitCode=EXIT_IO,
            error=f"unexpected {e.__class__.__name__}; nothing further written",
        )
        diag(f"ERROR: unexpected {e.__class__.__name__}")
        if carry is not None:
            carry.release_lock()
            actions = carry.actions
    finally:
        for sig, handler in previous.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass
    counts = {}
    for a in actions:
        counts[a["op"]] = counts.get(a["op"], 0) + 1
    summary["actions"] = actions
    summary["counts"] = counts
    sys.stdout.write(json.dumps(summary, sort_keys=False) + "\n")
    sys.stdout.flush()
    return code


if __name__ == "__main__":
    sys.exit(main())
