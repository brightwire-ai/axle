#!/usr/bin/env python3
"""Read-only verifier for the agent-db-migrate stamp and agent database schema (issue #2604).

Decides whether the agent databases under a runtime directory, together with any existing
migration stamp, prove that the migration completed at the release-specific target schema.

Invariants:
- Read-only. It never creates, rewrites or deletes a stamp, a database or a SQLite sidecar
  file, and it starts no subprocess.
- No-follow traversal. Every directory and file component (for runtime traversal, explicit
  stamp paths, and standalone path helpers) is opened with O_NOFOLLOW directory-relative
  descriptors so symlinks cannot redirect reads and checks operate on the opened descriptor
  rather than re-opening by path.
- A stamp is never trusted on its own. The databases are re-read on every call.
- Unknown, malformed or mismatched input yields a not-ok result or StampVerifyError, never
  "complete".
"""

import argparse
import errno
import json
import os
import re
import stat
import struct
import sys

AGENTS_DIR = "agents"
AGENT_SUBDIR = "agent"
AGENT_DB_NAME = "openclaw-agent.sqlite"
# The inventory pattern, relative to the runtime. find_agent_dbs walks these directories
# explicitly with no-follow descriptors instead of globbing, so an unreadable or symlinked
# directory raises instead of matching nothing or escaping the runtime.
AGENT_DB_GLOB = os.path.join(AGENTS_DIR, "*", AGENT_SUBDIR, AGENT_DB_NAME)

_SQLITE_HEADER_BYTES = 100
_SQLITE_MAGIC = b"SQLite format 3\x00"
_SQLITE_PAYLOAD_FRACTIONS = b"\x40\x20\x20"
_SQLITE_MIN_USABLE_PAGE_SIZE = 480
_SQLITE_MAX_PAGE_COUNT = 0xFFFFFFFE
_SQLITE_PENDING_BYTE = 0x40000000

STAMP_PREFIX = ".agent-db-migrated-"
MAX_STAMP_BYTES = 64 * 1024

SKIP_NO_AGENT_DBS = "no-agent-dbs"
SKIP_PRE_2026_10 = "pre-2026.10"

ACTION_COMPLETE = "complete"
ACTION_MIGRATE = "migrate"
ACTION_RECHECK_STAMP = "recheck-stamp"
ACTION_NO_AGENT_DBS = "no-agent-dbs"

_WAL_MAGIC_LE = 0x377F0682
_WAL_MAGIC_BE = 0x377F0683
_WAL_FORMAT_VERSION = 3007000
_WAL_HEADER_BYTES = 32
_WAL_FRAME_HEADER_BYTES = 24
_USER_VERSION_OFFSET = 60

_SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:-[A-Za-z0-9._-]+)?$")

_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
_O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
_O_PATH = getattr(os, "O_PATH", os.O_RDONLY)

_DIR_LIST_FLAGS = os.O_RDONLY | _O_DIRECTORY | _O_NOFOLLOW | _O_CLOEXEC
_DIR_TRAVERSE_FLAGS = _O_PATH | _O_DIRECTORY | _O_NOFOLLOW | _O_CLOEXEC
_FILE_OPEN_FLAGS = os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC | _O_NONBLOCK

# Stamp keys the init container writes; the CLI prints only these.
_STAMP_KEYS = (
    "openclawVersion",
    "schemaVersion",
    "dbCount",
    "skipped",
    "doctorExitCode",
    "migratedAt",
)


class StampVerifyError(Exception):
    """The stamp, a database or an argument is unusable, so nothing can be proven."""


def _is_int(value):
    """True for an int that is not a bool."""
    return type(value) is int


def _is_pre_2026_10(version):
    """True when version is a semantic OpenClaw release strictly before 2026.10.0."""
    match = _SEMVER_RE.match(version)
    if not match:
        return False
    return (int(match.group(1)), int(match.group(2)), int(match.group(3))) < (
        2026,
        10,
        0,
    )


def _label(path, runtime=None):
    """Return a path safe to print: relative to runtime, or the bare file name."""
    if runtime is not None:
        return os.path.relpath(path, runtime)
    stripped = path.rstrip(os.sep)
    if not stripped:
        return os.sep
    return os.path.basename(stripped)


def _strerror(exc):
    """Describe an OSError or ValueError without its file name, which may be absolute."""
    return getattr(exc, "strerror", None) or type(exc).__name__


def _symlink_error(kind, label):
    if kind == "agent DB":
        return StampVerifyError(f"refusing symlinked agent DB {label}")
    if kind == "stamp":
        return StampVerifyError(f"stamp {label} is a symlink")
    return StampVerifyError(f"{kind} {label} is not a regular file")


def _open_dir_nofollow(
    parent_fd,
    name,
    label,
    *,
    flags,
    allow_missing=True,
    allow_non_dir=False,
    err_prefix="cannot list directory",
    symlink_prefix="refusing symlinked directory",
    missing_error=None,
    non_dir_error=None,
):
    """Open a child directory relative to parent_fd without following symlinks.

    On Linux, openat with O_DIRECTORY | O_NOFOLLOW returns ENOTDIR for a symlink, so ENOTDIR
    is disambiguated with fstatat/lstat on the same parent_fd.
    """
    symlink_msg = f"{symlink_prefix} {label}" if label else symlink_prefix
    try:
        fd = os.open(name, flags, dir_fd=parent_fd)
    except FileNotFoundError as exc:
        if allow_missing:
            return None
        raise StampVerifyError(
            missing_error or f"{err_prefix}: {_strerror(exc)}"
        ) from None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise StampVerifyError(symlink_msg) from None
        if exc.errno == errno.ENOTDIR:
            try:
                st = os.lstat(name, dir_fd=parent_fd)
            except FileNotFoundError:
                if allow_missing:
                    return None
                raise StampVerifyError(
                    missing_error or f"{err_prefix}: {_strerror(exc)}"
                ) from None
            except OSError as l_exc:
                raise StampVerifyError(f"{err_prefix}: {_strerror(l_exc)}") from None
            if stat.S_ISLNK(st.st_mode):
                raise StampVerifyError(symlink_msg) from None
            if stat.S_ISDIR(st.st_mode):
                raise StampVerifyError(
                    f"{err_prefix}: path changed during traversal"
                ) from None
            if allow_non_dir:
                return None
            raise StampVerifyError(
                non_dir_error or f"{err_prefix}: {_strerror(exc)}"
            ) from None
        raise StampVerifyError(f"{err_prefix}: {_strerror(exc)}") from None
    except ValueError as exc:
        raise StampVerifyError(f"{err_prefix}: {_strerror(exc)}") from None
    try:
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            os.close(fd)
            if allow_non_dir:
                return None
            raise StampVerifyError(non_dir_error or f"{err_prefix}: Not a directory")
    except OSError as exc:
        os.close(fd)
        raise StampVerifyError(f"{err_prefix}: {_strerror(exc)}") from None
    return fd


def _open_dir_path_nofollow(
    dir_path,
    *,
    final_flags,
    allow_missing=False,
    err_prefix,
    symlink_prefix,
    missing_error=None,
    non_dir_error=None,
):
    """Walk every component of dir_path with O_NOFOLLOW and return the open directory fd.

    Preserves '..' components instead of normalizing them so a symlink before '..' is still
    inspected and rejected. Error messages never include dir_path or ancestor names.
    """
    if dir_path.startswith("/"):
        start = "/"
        raw_parts = dir_path.lstrip("/").split("/")
    else:
        start = "."
        raw_parts = dir_path.split("/")
    parts = [part for part in raw_parts if part and part != "."]
    start_flags = (final_flags if not parts else _DIR_TRAVERSE_FLAGS) & ~_O_NOFOLLOW
    try:
        cur_fd = os.open(start, start_flags)
    except FileNotFoundError as exc:
        if allow_missing:
            return None
        raise StampVerifyError(
            missing_error or f"{err_prefix}: {_strerror(exc)}"
        ) from None
    except (OSError, ValueError) as exc:
        raise StampVerifyError(f"{err_prefix}: {_strerror(exc)}") from None
    try:
        if not parts:
            try:
                if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
                    raise StampVerifyError(
                        non_dir_error or f"{err_prefix}: Not a directory"
                    )
            except OSError as exc:
                raise StampVerifyError(f"{err_prefix}: {_strerror(exc)}") from None
            result_fd = cur_fd
            cur_fd = None
            return result_fd
        last_idx = len(parts) - 1
        for idx, part in enumerate(parts):
            step_flags = final_flags if idx == last_idx else _DIR_TRAVERSE_FLAGS
            next_fd = _open_dir_nofollow(
                cur_fd,
                part,
                "",
                flags=step_flags,
                allow_missing=allow_missing,
                allow_non_dir=False,
                err_prefix=err_prefix,
                symlink_prefix=symlink_prefix,
                missing_error=missing_error,
                non_dir_error=non_dir_error,
            )
            if next_fd is None:
                return None
            old_fd = cur_fd
            cur_fd = next_fd
            os.close(old_fd)
        result_fd = cur_fd
        cur_fd = None
        return result_fd
    finally:
        if cur_fd is not None:
            os.close(cur_fd)


def _open_runtime_dir(runtime):
    """Open the runtime directory itself, refusing symlinks at every path component."""
    if not isinstance(runtime, str) or not runtime or "\0" in runtime:
        raise StampVerifyError("runtime must be a non-empty path")
    return _open_dir_path_nofollow(
        runtime,
        final_flags=_DIR_LIST_FLAGS,
        allow_missing=False,
        err_prefix="cannot open runtime directory",
        symlink_prefix="refusing symlinked runtime directory",
        missing_error="runtime directory does not exist",
        non_dir_error="runtime directory does not exist",
    )


def _listdir_fd(dir_fd, label):
    """Return directory entries from an already-open directory descriptor."""
    try:
        return os.listdir(dir_fd)
    except (OSError, ValueError) as exc:
        raise StampVerifyError(
            f"cannot list directory {label}: {_strerror(exc)}"
        ) from None


def _open_file_at(dir_fd, name, *, kind, label, missing_ok=False):
    """Open a regular file relative to dir_fd with O_NOFOLLOW and verify it via fstat."""
    try:
        fd = os.open(name, _FILE_OPEN_FLAGS, dir_fd=dir_fd)
    except FileNotFoundError:
        if missing_ok:
            return None, None
        raise StampVerifyError(f"{kind} {label} does not exist") from None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise _symlink_error(kind, label) from None
        if exc.errno in (errno.EISDIR, errno.ENXIO):
            raise StampVerifyError(f"{kind} {label} is not a regular file") from None
        if exc.errno == errno.EACCES:
            try:
                st = os.lstat(name, dir_fd=dir_fd)
            except OSError as l_exc:
                raise StampVerifyError(
                    f"cannot stat {kind} {label}: {_strerror(l_exc)}"
                ) from None
            if stat.S_ISLNK(st.st_mode):
                raise _symlink_error(kind, label) from None
            if not stat.S_ISREG(st.st_mode):
                raise StampVerifyError(
                    f"{kind} {label} is not a regular file"
                ) from None
            raise StampVerifyError(
                f"unreadable {kind} {label}: {_strerror(exc)}"
            ) from None
        raise StampVerifyError(
            f"cannot stat {kind} {label}: {_strerror(exc)}"
        ) from None
    except ValueError as exc:
        raise StampVerifyError(
            f"cannot stat {kind} {label}: {_strerror(exc)}"
        ) from None

    try:
        st = os.fstat(fd)
    except OSError as exc:
        os.close(fd)
        raise StampVerifyError(
            f"cannot stat {kind} {label}: {_strerror(exc)}"
        ) from None
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise StampVerifyError(f"{kind} {label} is not a regular file")
    return fd, st


def _open_parent_dir(path, *, kind, label, missing_ok=False):
    """Open the immediate parent directory of a standalone path with no-follow traversal."""
    parent, base = os.path.split(path)
    if not base or base in (".", ".."):
        raise StampVerifyError(f"{kind} {label} is not a regular file")
    parent_fd = _open_dir_path_nofollow(
        parent or ".",
        final_flags=_DIR_TRAVERSE_FLAGS,
        allow_missing=missing_ok,
        err_prefix=f"cannot stat {kind} {label}",
        symlink_prefix=f"cannot stat {kind} {label}: refusing symlinked parent directory",
        missing_error=f"{kind} {label} does not exist",
    )
    return parent_fd, base


def _iter_agent_db_dirs(runtime_fd):
    """Yield (rel_db_path, rel_agent_dir, agent_fd) for candidate DBs under runtime_fd.

    Every directory component is opened with O_NOFOLLOW and O_DIRECTORY; symlinks fail closed.
    """
    agents_fd = _open_dir_nofollow(
        runtime_fd,
        AGENTS_DIR,
        AGENTS_DIR,
        flags=_DIR_LIST_FLAGS,
        allow_missing=True,
        allow_non_dir=True,
        err_prefix=f"cannot list directory {AGENTS_DIR}",
    )
    if agents_fd is None:
        return
    try:
        agent_ids = _listdir_fd(agents_fd, AGENTS_DIR)
        for agent_id in sorted(agent_ids):
            if agent_id.startswith("."):
                continue
            id_label = os.path.join(AGENTS_DIR, agent_id)
            id_fd = _open_dir_nofollow(
                agents_fd,
                agent_id,
                id_label,
                flags=_DIR_LIST_FLAGS,
                allow_missing=True,
                allow_non_dir=True,
                err_prefix=f"cannot list directory {id_label}",
            )
            if id_fd is None:
                continue
            try:
                id_entries = _listdir_fd(id_fd, id_label)
                if AGENT_SUBDIR not in id_entries:
                    continue
                agent_label = os.path.join(id_label, AGENT_SUBDIR)
                agent_fd = _open_dir_nofollow(
                    id_fd,
                    AGENT_SUBDIR,
                    agent_label,
                    flags=_DIR_LIST_FLAGS,
                    allow_missing=True,
                    allow_non_dir=True,
                    err_prefix=f"cannot list directory {agent_label}",
                )
                if agent_fd is None:
                    continue
                try:
                    agent_entries = _listdir_fd(agent_fd, agent_label)
                    if AGENT_DB_NAME not in agent_entries:
                        continue
                    yield (
                        os.path.join(agent_label, AGENT_DB_NAME),
                        agent_label,
                        agent_fd,
                    )
                finally:
                    os.close(agent_fd)
            finally:
                os.close(id_fd)
    finally:
        os.close(agents_fd)


def find_agent_dbs(runtime):
    """Return the sorted paths matching AGENT_DB_GLOB under runtime.

    Every directory component (including runtime itself) is opened with no-follow semantics,
    and a symlink at any component or at the database path is refused. A directory that exists
    but cannot be listed raises, so an unreadable inventory is never reported as an empty one.
    """
    runtime_fd = _open_runtime_dir(runtime)
    try:
        paths = []
        for rel_db_path, _rel_agent_dir, agent_fd in _iter_agent_db_dirs(runtime_fd):
            try:
                st = os.lstat(AGENT_DB_NAME, dir_fd=agent_fd)
            except FileNotFoundError:
                continue
            except (OSError, ValueError) as exc:
                raise StampVerifyError(
                    f"cannot stat {rel_db_path}: {_strerror(exc)}"
                ) from None
            if stat.S_ISLNK(st.st_mode):
                raise StampVerifyError(f"refusing symlinked agent DB {rel_db_path}")
            paths.append(os.path.join(runtime, rel_db_path))
    finally:
        os.close(runtime_fd)
    # Sorted agent ids do not give sorted paths when one id is a prefix of another.
    return sorted(paths)


def _wal_checksum(words, s0, s1):
    for i in range(0, len(words), 2):
        s0 = (s0 + words[i] + s1) & 0xFFFFFFFF
        s1 = (s1 + words[i + 1] + s0) & 0xFFFFFFFF
    return s0, s1


def _parse_sqlite_header(
    header,
    label,
    *,
    expected_page_size=None,
    expected_reserved=None,
    expected_encoding=None,
):
    """Validate a 100-byte SQLite database header and return key fields."""
    if len(header) < _SQLITE_HEADER_BYTES:
        raise StampVerifyError(f"{label}: truncated SQLite header")
    if header[:16] != _SQLITE_MAGIC:
        raise StampVerifyError(f"{label}: file is not a SQLite database")
    raw_ps = struct.unpack(">H", header[16:18])[0]
    page_size = 65536 if raw_ps == 1 else raw_ps
    if page_size < 512 or page_size > 65536 or page_size & (page_size - 1):
        raise StampVerifyError(f"{label}: invalid SQLite page size {raw_ps}")
    if expected_page_size is not None and page_size != expected_page_size:
        raise StampVerifyError(
            f"{label}: page size {page_size} does not match expected {expected_page_size}"
        )
    if header[18] not in (1, 2) or header[19] not in (1, 2):
        raise StampVerifyError(
            f"{label}: unsupported SQLite format version ({header[18]}, {header[19]})"
        )
    reserved_space = header[20]
    if page_size - reserved_space < _SQLITE_MIN_USABLE_PAGE_SIZE:
        raise StampVerifyError(
            f"{label}: invalid SQLite reserved space {reserved_space}"
        )
    if expected_reserved is not None and reserved_space != expected_reserved:
        raise StampVerifyError(
            f"{label}: reserved space {reserved_space} does not match expected "
            f"{expected_reserved}"
        )
    if header[21:24] != _SQLITE_PAYLOAD_FRACTIONS:
        raise StampVerifyError(f"{label}: invalid SQLite payload fractions")
    change_counter = struct.unpack(">I", header[24:28])[0]
    hdr_db_size = struct.unpack(">I", header[28:32])[0]
    text_encoding = struct.unpack(">I", header[56:60])[0]
    if text_encoding not in (0, 1, 2, 3):
        raise StampVerifyError(f"{label}: invalid SQLite text encoding {text_encoding}")
    if expected_encoding is not None and text_encoding != expected_encoding:
        raise StampVerifyError(
            f"{label}: text encoding {text_encoding} does not match expected "
            f"{expected_encoding}"
        )
    user_version = struct.unpack(
        ">i", header[_USER_VERSION_OFFSET : _USER_VERSION_OFFSET + 4]
    )[0]
    version_valid_for = struct.unpack(">I", header[92:96])[0]
    return (
        page_size,
        user_version,
        change_counter,
        hdr_db_size,
        version_valid_for,
        reserved_space,
        text_encoding,
    )


def _wal_user_version_fd(wal_fd, name, *, main_page_size, main_reserved, main_encoding):
    """Return user_version from the last committed page-1 frame of an open WAL fd, or None.

    Takes ownership of wal_fd. A read-only SQLite connection to a WAL database creates or
    rewrites the -shm file, so the WAL is scanned directly with SQLite recovery rules:
    frames count while their salts match the header and the running checksum holds, and only
    up to the last commit frame. A WAL whose header checksum holds but whose format version,
    page size, frame page numbers, commit database size, or page-1 header are incompatible
    with the main database raises StampVerifyError.
    """
    with os.fdopen(wal_fd, "rb") as fh:
        header = fh.read(_WAL_HEADER_BYTES)
        if len(header) < _WAL_HEADER_BYTES:
            return None
        magic, fmt, page_size, _seq, salt1, salt2, ck1, ck2 = struct.unpack(
            ">8I", header
        )
        if magic not in (_WAL_MAGIC_LE, _WAL_MAGIC_BE):
            return None
        order = ">" if magic == _WAL_MAGIC_BE else "<"
        s0, s1 = _wal_checksum(struct.unpack(f"{order}6I", header[:24]), 0, 0)
        if (s0, s1) != (ck1, ck2):
            return None
        # Once the header checksum holds, SQLite treats the header as live and refuses
        # unknown format versions or incompatible page sizes.
        if fmt != _WAL_FORMAT_VERSION:
            raise StampVerifyError(
                f"agent DB sidecar {name} has unsupported WAL format version {fmt}"
            )
        if page_size != main_page_size:
            raise StampVerifyError(
                f"agent DB sidecar {name} has WAL page size {page_size}, "
                f"expected {main_page_size}"
            )
        page_words = f"{order}{page_size // 4}I"
        lock_byte_page = (_SQLITE_PENDING_BYTE // page_size) + 1
        committed = None
        pending_p1 = None
        while True:
            frame = fh.read(_WAL_FRAME_HEADER_BYTES)
            if len(frame) < _WAL_FRAME_HEADER_BYTES:
                break
            page = fh.read(page_size)
            if len(page) < page_size:
                break
            pgno, commit_size, f_salt1, f_salt2, f_ck1, f_ck2 = struct.unpack(
                ">6I", frame
            )
            if (f_salt1, f_salt2) != (salt1, salt2):
                break
            s0, s1 = _wal_checksum(struct.unpack(f"{order}2I", frame[:8]), s0, s1)
            s0, s1 = _wal_checksum(struct.unpack(page_words, page), s0, s1)
            if (s0, s1) != (f_ck1, f_ck2):
                break
            if pgno == 0 or pgno > _SQLITE_MAX_PAGE_COUNT or pgno == lock_byte_page:
                raise StampVerifyError(
                    f"agent DB sidecar {name} has invalid WAL frame page number {pgno}"
                )
            if pgno == 1:
                pending_p1 = page
            if commit_size != 0:
                if commit_size > _SQLITE_MAX_PAGE_COUNT:
                    raise StampVerifyError(
                        f"agent DB sidecar {name} has invalid WAL commit database size "
                        f"{commit_size}"
                    )
                if pgno > commit_size:
                    raise StampVerifyError(
                        f"agent DB sidecar {name} has commit frame page {pgno} beyond "
                        f"commit database size {commit_size}"
                    )
                if pending_p1 is not None:
                    _p1_ps, p1_uv, p1_chg, p1_dbsz, p1_vvf, _p1_res, _p1_enc = (
                        _parse_sqlite_header(
                            pending_p1,
                            f"agent DB sidecar {name} page 1",
                            expected_page_size=page_size,
                            expected_reserved=main_reserved,
                            expected_encoding=main_encoding or None,
                        )
                    )
                    if p1_dbsz != 0 and p1_chg == p1_vvf and p1_dbsz != commit_size:
                        raise StampVerifyError(
                            f"agent DB sidecar {name} page 1 database size {p1_dbsz} "
                            f"differs from commit database size {commit_size}"
                        )
                    committed = p1_uv
                    pending_p1 = None
        return committed


def _read_user_version_at(dir_fd, db_name, label):
    """Read PRAGMA user_version from db_name inside dir_fd without following symlinks."""
    db_fd, st = _open_file_at(
        dir_fd, db_name, kind="agent DB", label=label, missing_ok=False
    )
    wal_fd = None
    try:
        j_fd, j_st = _open_file_at(
            dir_fd,
            db_name + "-journal",
            kind="agent DB sidecar",
            label=f"{label}-journal",
            missing_ok=True,
        )
        if j_fd is not None:
            os.close(j_fd)
            if j_st.st_size > 0:
                raise StampVerifyError(
                    f"agent DB {label} has a rollback journal and needs recovery; "
                    "cannot verify read-only"
                )

        wal_fd, wal_st = _open_file_at(
            dir_fd,
            db_name + "-wal",
            kind="agent DB sidecar",
            label=f"{label}-wal",
            missing_ok=True,
        )
        has_wal = wal_fd is not None and wal_st.st_size > 0

        if st.st_size < _SQLITE_HEADER_BYTES:
            if has_wal:
                # SQLite treats a main file shorter than its header as empty and ignores the
                # WAL next to it, so the WAL proves nothing here.
                raise StampVerifyError(
                    f"agent DB {label} is empty or shorter than the SQLite header but has a "
                    "non-empty -wal sidecar; cannot verify"
                )
            if st.st_size == 0:
                return 0
            raise StampVerifyError(
                f"unreadable agent DB {label}: truncated SQLite header ({st.st_size} bytes)"
            )

        try:
            header = os.pread(db_fd, _SQLITE_HEADER_BYTES, 0)
        except OSError as exc:
            raise StampVerifyError(
                f"unreadable agent DB {label}: {_strerror(exc)}"
            ) from None
        (
            main_page_size,
            version,
            chg,
            hdr_db_size,
            vvf,
            main_reserved,
            main_encoding,
        ) = _parse_sqlite_header(header, f"unreadable agent DB {label}")
        if st.st_size < main_page_size or st.st_size % main_page_size != 0:
            raise StampVerifyError(
                f"unreadable agent DB {label}: file size {st.st_size} is not a whole "
                f"multiple of page size {main_page_size}"
            )
        if has_wal and header[18:20] != b"\x02\x02":
            raise StampVerifyError(
                f"unreadable agent DB {label}: non-WAL database has a "
                "non-empty -wal sidecar"
            )
        main_pages = st.st_size // main_page_size
        if not has_wal and hdr_db_size != 0 and chg == vvf and hdr_db_size > main_pages:
            raise StampVerifyError(
                f"unreadable agent DB {label}: header database size {hdr_db_size} exceeds "
                f"file size {main_pages} pages"
            )

        if has_wal:
            fd_to_scan = wal_fd
            wal_fd = None
            try:
                wal_version = _wal_user_version_fd(
                    fd_to_scan,
                    f"{label}-wal",
                    main_page_size=main_page_size,
                    main_reserved=main_reserved,
                    main_encoding=main_encoding,
                )
            except (OSError, ValueError) as exc:
                raise StampVerifyError(
                    f"unreadable agent DB sidecar {label}-wal: {_strerror(exc)}"
                ) from None
            if wal_version is not None:
                version = wal_version
        return version
    finally:
        if wal_fd is not None:
            os.close(wal_fd)
        os.close(db_fd)


def read_user_version(path):
    """Return PRAGMA user_version of the database at path without writing anything.

    The database and its sidecars are opened directly with O_NOFOLLOW relative to the parent
    directory descriptor, avoiding symlink redirection and path-reopen races. The main file's
    100-byte SQLite header is validated directly, and committed transactions still in a -wal
    file are validated against the main database before reading user_version. A database with
    a hot rollback journal needs recovery and is refused.
    """
    if not isinstance(path, str) or not path:
        raise StampVerifyError("agent DB path must be a non-empty path")
    name = _label(path)
    if "\0" in path:
        raise StampVerifyError(f"cannot stat agent DB {name}: embedded null byte")
    parent_fd, base = _open_parent_dir(
        path, kind="agent DB", label=name, missing_ok=False
    )
    try:
        return _read_user_version_at(parent_fd, base, name)
    finally:
        os.close(parent_fd)


def _read_stamp_from_dir_fd(dir_fd, name, label):
    """Read and validate a stamp file from an already-open directory descriptor."""
    fd, _st = _open_file_at(dir_fd, name, kind="stamp", label=label, missing_ok=True)
    if fd is None:
        return None
    try:
        with os.fdopen(fd, "rb") as fh:
            raw = fh.read(MAX_STAMP_BYTES + 1)
    except (OSError, ValueError) as exc:
        raise StampVerifyError(f"unreadable stamp {label}: {_strerror(exc)}") from None
    if len(raw) > MAX_STAMP_BYTES:
        raise StampVerifyError(f"stamp {label} is larger than {MAX_STAMP_BYTES} bytes")
    try:
        record = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        raise StampVerifyError(f"stamp {label} is not valid JSON") from None
    if not isinstance(record, dict):
        raise StampVerifyError(f"stamp {label} is not a JSON object")
    version = record.get("openclawVersion")
    if not isinstance(version, str) or not version.strip():
        raise StampVerifyError(
            f"stamp {label} has a missing or invalid openclawVersion"
        )
    return record


def _read_stamp_under_runtime(runtime_fd, rel_parts, label):
    """Walk every component under runtime_fd with O_NOFOLLOW and read the stamp file."""
    cur_fd = runtime_fd
    owns_cur = False
    cur_label = ""
    try:
        for part in rel_parts[:-1]:
            cur_label = os.path.join(cur_label, part) if cur_label else part
            next_fd = _open_dir_nofollow(
                cur_fd,
                part,
                cur_label,
                flags=_DIR_TRAVERSE_FLAGS,
                allow_missing=True,
                allow_non_dir=False,
                err_prefix=f"cannot stat stamp {label}",
                symlink_prefix=f"cannot stat stamp {label}: refusing symlinked directory",
            )
            if next_fd is None:
                return None
            if owns_cur:
                os.close(cur_fd)
            cur_fd = next_fd
            owns_cur = True
        return _read_stamp_from_dir_fd(cur_fd, rel_parts[-1], label)
    finally:
        if owns_cur:
            os.close(cur_fd)


def read_stamp(stamp_path):
    """Return the stamp record as a dict, or None when no stamp exists. Malformed stamps raise."""
    if not isinstance(stamp_path, str) or not stamp_path:
        raise StampVerifyError("stamp_path must be a non-empty path")
    name = _label(stamp_path)
    if "\0" in stamp_path:
        raise StampVerifyError(f"cannot stat stamp {name}: embedded null byte")
    parent_fd, base = _open_parent_dir(
        stamp_path, kind="stamp", label=name, missing_ok=True
    )
    if parent_fd is None:
        return None
    try:
        return _read_stamp_from_dir_fd(parent_fd, base, name)
    finally:
        os.close(parent_fd)


def _stamp_problems(stamp, *, openclaw_version, expected_schema, db_count):
    """Return the reasons a stamp is inconsistent with the request and the inventory."""
    problems = []
    if stamp["openclawVersion"] != openclaw_version:
        problems.append(
            f"stamp is for openclaw {stamp['openclawVersion']!r}, not {openclaw_version!r}"
        )
    check_schema = True
    if "skipped" in stamp:
        skipped = stamp["skipped"]
        if skipped == SKIP_NO_AGENT_DBS:
            if db_count > 0:
                problems.append(
                    f"stamp records skipped={SKIP_NO_AGENT_DBS} but {db_count} agent DB(s) exist now"
                )
            check_schema = "schemaVersion" in stamp
        elif skipped == SKIP_PRE_2026_10:
            if not _is_pre_2026_10(openclaw_version):
                problems.append(
                    f"stamp records skipped={SKIP_PRE_2026_10} for non-pre-2026.10 "
                    f"openclaw {openclaw_version!r}"
                )
        else:
            problems.append(f"stamp records unknown skipped value {skipped!r}")
            check_schema = False
    if check_schema:
        schema = stamp.get("schemaVersion")
        if not _is_int(schema):
            problems.append("stamp has a missing or non-integer schemaVersion")
        elif schema != expected_schema:
            problems.append(
                f"stamp schemaVersion {schema} differs from expected {expected_schema}"
            )
    if "dbCount" in stamp and stamp["dbCount"] != db_count:
        problems.append(
            f"stamp dbCount {stamp['dbCount']} differs from {db_count} agent DB(s) found"
        )
    return problems


def verify_agent_db_state(
    runtime, *, openclaw_version, expected_schema, stamp_path=None, allow_empty=False
):
    """Decide whether the databases and any stamp prove completion at expected_schema.

    Returns {"ok", "action", "reason", "dbCount", "versions", "stamp"}. The keys of "versions"
    are database paths relative to runtime. See the ACTION_* constants for "action".
    """
    if not isinstance(openclaw_version, str) or not openclaw_version.strip():
        raise StampVerifyError("openclaw_version must be a non-empty string")
    if "/" in openclaw_version or "\0" in openclaw_version:
        raise StampVerifyError("openclaw_version must not contain a path separator")
    if not _is_int(expected_schema) or expected_schema <= 0:
        raise StampVerifyError("expected_schema must be a positive integer")
    if stamp_path is not None and (not isinstance(stamp_path, str) or not stamp_path):
        raise StampVerifyError("stamp_path must be a non-empty path")

    runtime_fd = _open_runtime_dir(runtime)
    try:
        if stamp_path is None:
            stamp_name = f"{STAMP_PREFIX}{openclaw_version}"
            stamp = _read_stamp_under_runtime(
                runtime_fd, ["state", stamp_name], stamp_name
            )
            stamp_label = stamp_name
        else:
            stamp_label = _label(stamp_path)
            stamp = read_stamp(stamp_path)

        if (
            stamp is not None
            and "dbCount" in stamp
            and (not _is_int(stamp["dbCount"]) or stamp["dbCount"] < 0)
        ):
            raise StampVerifyError(f"stamp {stamp_label} has an invalid dbCount")

        versions = {}
        for rel_db_path, rel_agent_dir, agent_fd in _iter_agent_db_dirs(runtime_fd):
            try:
                versions[rel_db_path] = _read_user_version_at(
                    agent_fd, AGENT_DB_NAME, AGENT_DB_NAME
                )
            except StampVerifyError as exc:
                raise StampVerifyError(f"{rel_agent_dir}: {exc}") from None
    finally:
        os.close(runtime_fd)

    versions = dict(sorted(versions.items()))
    db_count = len(versions)

    def result(ok, action, reason):
        return {
            "ok": ok,
            "action": action,
            "reason": reason,
            "dbCount": db_count,
            "versions": versions,
            "stamp": stamp,
        }

    if not versions:
        if stamp is not None:
            problems = _stamp_problems(
                stamp,
                openclaw_version=openclaw_version,
                expected_schema=expected_schema,
                db_count=db_count,
            )
            if problems:
                return result(False, ACTION_RECHECK_STAMP, "; ".join(problems))
        reason = "no agent DBs found; an empty inventory does not prove a later-restored DB is migrated"
        if stamp is not None:
            reason += " (existing stamp does not prove completion)"
        return result(allow_empty is True, ACTION_NO_AGENT_DBS, reason)

    stale = {rel: ver for rel, ver in versions.items() if ver != expected_schema}
    stale_reason = ""
    if stale:
        detail = ", ".join(f"{rel}=v{ver}" for rel, ver in sorted(stale.items()))
        stale_reason = (
            f"{len(stale)} of {db_count} agent DB(s) not at schema v{expected_schema}: "
            f"{detail}"
        )

    if stamp is None:
        if stale:
            return result(False, ACTION_MIGRATE, stale_reason)
        return result(
            True,
            ACTION_COMPLETE,
            f"{db_count} agent DB(s) at schema v{expected_schema}; no stamp",
        )

    problems = [stale_reason] if stale else []
    problems += _stamp_problems(
        stamp,
        openclaw_version=openclaw_version,
        expected_schema=expected_schema,
        db_count=db_count,
    )
    if problems:
        return result(False, ACTION_RECHECK_STAMP, "; ".join(problems))
    return result(
        True,
        ACTION_COMPLETE,
        f"{db_count} agent DB(s) at schema v{expected_schema}; stamp consistent",
    )


def doctor_exit_acceptable(exit_code, verification):
    """Return whether a doctor exit code may be accepted given a verification result.

    Exit 0 needs an ok verification. Exit 1 (doctor finds no service manager in a container)
    needs a complete verification. A signal or any other code is never acceptable.
    """
    if not _is_int(exit_code) or not isinstance(verification, dict):
        return False
    ok = verification.get("ok") is True
    if exit_code == 0:
        return ok
    if exit_code == 1:
        return ok and verification.get("action") == ACTION_COMPLETE
    return False


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(3, f"{self.prog}: error: {message}\n")


def _printable(result):
    """Copy a result for printing, keeping only the known scalar stamp fields."""
    out = dict(result)
    if out["stamp"] is not None:
        out["stamp"] = {
            key: value
            for key, value in out["stamp"].items()
            if key in _STAMP_KEYS
            and (value is None or isinstance(value, (str, int, float, bool)))
        }
    return out


def main(argv=None):
    """CLI entry point: exit 0 when ok, 2 when not ok, 3 on an error."""
    parser = _Parser(prog="stamp_verify", description=__doc__.splitlines()[0])
    parser.add_argument(
        "--runtime", required=True, help="OpenClaw runtime state directory"
    )
    parser.add_argument(
        "--openclaw-version", required=True, help="running OpenClaw version"
    )
    parser.add_argument(
        "--expected-schema", required=True, type=int, help="target PRAGMA user_version"
    )
    parser.add_argument(
        "--stamp",
        default=None,
        help="stamp path (default: state/.agent-db-migrated-<version>)",
    )
    parser.add_argument(
        "--allow-empty", action="store_true", help="accept a runtime with no agent DBs"
    )
    parser.add_argument("--json", action="store_true", help="print the result as JSON")
    args = parser.parse_args(argv)
    try:
        result = verify_agent_db_state(
            args.runtime,
            openclaw_version=args.openclaw_version,
            expected_schema=args.expected_schema,
            stamp_path=args.stamp,
            allow_empty=args.allow_empty,
        )
    except StampVerifyError as exc:
        print(f"stamp_verify: error: {exc}", file=sys.stderr)
        return 3
    except OSError as exc:
        # Last resort: never print a traceback or the absolute path an OSError carries.
        print(f"stamp_verify: error: {_strerror(exc)}", file=sys.stderr)
        return 3
    if args.json:
        print(json.dumps(_printable(result), indent=2, sort_keys=True))
    else:
        stamp_state = "present" if result["stamp"] is not None else "absent"
        print(
            f"stamp_verify: action={result['action']} ok={str(result['ok']).lower()} "
            f"dbCount={result['dbCount']} stamp={stamp_state}: {result['reason']}"
        )
        for rel, ver in sorted(result["versions"].items()):
            print(f"stamp_verify:   {rel}=v{ver}")
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    sys.exit(main())
