"""Output prefix: a local directory or a gs:// staging prefix.

The layout under the prefix is:

    state.json                  high-water mark {last_create, last_root}
    drops.jsonl                 one {rootId, channel, rule} per dropped thread
    filed.jsonl                 one filing record per run pass (the filer)
    <RUNID>/<CHANNEL>/<ROOTID>.jsonl   one exported thread per file
    <RUNID>/manifest.jsonl      one entry per surviving file; the filer adds
                                filedAt and verified to each row

A gs:// prefix is staged in a local temp directory (redaction and the gitleaks
scan run on local files), then committed by upload; a failed commit leaves the
prefix's state untouched, so the run is retried.

The filer (memory_archive/filer.py) reads the same prefix: it lists run
directories, reads and rewrites each run's manifest, appends to filed.jsonl and
deletes a run directory once every row is verified.
"""

import hashlib
import json
import shutil
import tempfile
from pathlib import Path

STATE_FILE = "state.json"
DROPS_FILE = "drops.jsonl"
FILED_FILE = "filed.jsonl"
MANIFEST_FILE = "manifest.jsonl"


def _read_jsonl(text):
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def _write_jsonl(rows):
    return "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)


def validate_run_id(runid):
    """A run id is one path segment: not empty, not `.` or `..`, and no separators."""
    if not isinstance(runid, str) or not runid or runid in (".", ".."):
        raise ValueError("invalid run id")
    if "/" in runid or "\\" in runid or "\x00" in runid:
        raise ValueError("invalid run id")
    return runid


def resolve_under(root, *parts):
    """Join `parts` under `root` and reject a result that resolves outside it."""
    root_r = Path(root).resolve()
    candidate = root_r.joinpath(*parts).resolve()
    if candidate != root_r and root_r not in candidate.parents:
        raise ValueError("path resolves outside the allowed directory")
    return candidate


def manifest_target(run_dir, runid, file_field):
    """Resolve a manifest `file` entry inside `run_dir`.

    Absolute entries, and entries that resolve outside the run directory after
    `..` is applied, are rejected.
    """
    validate_run_id(runid)
    if not isinstance(file_field, str) or not file_field.strip():
        raise ValueError("manifest file entry is missing")
    raw = file_field.strip()
    if raw.startswith(("/", "\\")) or Path(raw).is_absolute() or "\x00" in raw:
        raise ValueError("manifest file entry is absolute")
    normalized = raw.replace("\\", "/")
    first, _, rest = normalized.partition("/")
    rel = rest if first == runid and rest else normalized
    if not rel or rel in (".", ".."):
        raise ValueError("manifest file entry is invalid")
    return resolve_under(run_dir, *Path(rel).parts)


def file_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_manifest_files(run_dir, runid, rows):
    """Check every manifest row names a file inside `run_dir` whose sha256 matches."""
    verified = []
    for row in rows:
        target = manifest_target(run_dir, runid, row.get("file"))
        if not target.is_file():
            raise FileNotFoundError(f"staged run {runid} is missing files")
        expected = row.get("sha256")
        if not isinstance(expected, str) or not expected:
            raise ValueError("manifest sha256 is missing")
        actual = file_sha256(target)
        if actual != expected.lower():
            raise ValueError("manifest sha256 mismatch")
        verified.append(target)
    return verified


class StagedRun:
    """A run directory staged on local disk."""

    def __init__(self, directory):
        self.dir = Path(directory)

    def write(self, rel_path, text):
        path = self.dir / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def read_bytes(self, rel_path):
        return (self.dir / rel_path).read_bytes()

    def remove(self, rel_path):
        (self.dir / rel_path).unlink()

    def files(self):
        return [
            p.relative_to(self.dir).as_posix()
            for p in sorted(self.dir.rglob("*"))
            if p.is_file()
        ]


class LocalOutput:
    def __init__(self, root):
        self.root = Path(root)

    def read_state(self):
        path = self.root / STATE_FILE
        if not path.exists():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def stage(self, runid):
        self.root.mkdir(parents=True, exist_ok=True)
        directory = self.root / runid
        directory.mkdir()  # a reused runid must not silently merge runs
        return StagedRun(directory)

    def commit(self, staged):
        pass  # the files are already at their final place

    def discard(self, staged):
        shutil.rmtree(staged.dir, ignore_errors=True)

    def write_state(self, state):
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / STATE_FILE).write_text(json.dumps(state) + "\n", encoding="utf-8")

    def append_drops(self, records):
        self.root.mkdir(parents=True, exist_ok=True)
        with (self.root / DROPS_FILE).open("a", encoding="utf-8") as f:
            for record in records:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")

    # ---- filer surface (memory_archive/filer.py) ----

    def list_runs(self):
        """Run directories under the prefix that hold a manifest, oldest name
        first (run ids are UTC timestamps, so the order is the export order)."""
        if not self.root.exists():
            return []
        return sorted(
            d.name
            for d in self.root.iterdir()
            if d.is_dir() and (d / MANIFEST_FILE).is_file()
        )

    def read_manifest(self, runid):
        path = self.root / runid / MANIFEST_FILE
        if not path.is_file():
            return None
        return _read_jsonl(path.read_text(encoding="utf-8"))

    def write_manifest(self, runid, rows):
        path = self.root / runid / MANIFEST_FILE
        path.write_text(_write_jsonl(rows), encoding="utf-8")

    def run_age_seconds(self, runid, now_s):
        """Seconds since the manifest was last written; None while the run has
        no manifest (the export is still uploading, or it failed)."""
        path = self.root / runid / MANIFEST_FILE
        if not path.is_file():
            return None
        return max(0.0, now_s - path.stat().st_mtime)

    def read_filed(self):
        path = self.root / FILED_FILE
        if not path.is_file():
            return []
        return _read_jsonl(path.read_text(encoding="utf-8"))

    def append_filed(self, record):
        self.root.mkdir(parents=True, exist_ok=True)
        with (self.root / FILED_FILE).open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def materialize(self, runid, rows, dest):
        """The run's local directory holding one <CHANNEL>/ subdirectory per
        manifest row's file. Local output: the staged directory itself (nothing
        to copy). gs:// output: rows are downloaded into dest (a directory the
        filer owns, shared with the palace writer's container in the pod)."""
        validate_run_id(runid)
        run_dir = resolve_under(self.root, runid)
        verify_manifest_files(run_dir, runid, rows)
        return run_dir

    def delete_run(self, runid):
        validate_run_id(runid)
        path = self.root / runid
        if path.is_symlink():
            raise ValueError("run id is a symlink")
        target = resolve_under(self.root, runid)
        if target == self.root.resolve():
            raise ValueError("run id resolves outside the staging root")
        shutil.rmtree(target, ignore_errors=True)


class GcsOutput:
    def __init__(self, spec):
        _bucket, _, prefix = spec[len("gs://") :].partition("/")
        if not _bucket:
            raise ValueError(f"gs:// output needs a bucket: {spec}")
        self.bucket_name = _bucket
        self.prefix = prefix.strip("/")
        self._runid = None

    def _client(self):
        from google.cloud import storage  # deferred: only gs:// outputs need it

        return storage.Client()

    def _blob(self, rel_path):
        key = f"{self.prefix}/{rel_path}" if self.prefix else rel_path
        return self._client().bucket(self.bucket_name).blob(key)

    def read_state(self):
        blob = self._blob(STATE_FILE)
        if not blob.exists():
            return None
        return json.loads(blob.download_as_text())

    def stage(self, runid):
        self._runid = runid
        return StagedRun(Path(tempfile.mkdtemp(prefix="memory-archive-")))

    def commit(self, staged):
        for rel_path in staged.files():
            self._blob(f"{self._runid}/{rel_path}").upload_from_filename(
                staged.dir / rel_path
            )

    def discard(self, staged):
        shutil.rmtree(staged.dir, ignore_errors=True)

    def write_state(self, state):
        self._blob(STATE_FILE).upload_from_string(json.dumps(state) + "\n")

    def append_drops(self, records):
        blob = self._blob(DROPS_FILE)
        text = blob.download_as_text() if blob.exists() else ""
        text += "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records)
        blob.upload_from_string(text)

    # ---- filer surface (memory_archive/filer.py) ----

    def _run_blob(self, runid, rel_path):
        return self._blob(f"{runid}/{rel_path}")

    def list_runs(self):
        """Run prefixes under the staging prefix (a manifest check happens per
        run in read_manifest; a prefix without one is an incomplete export)."""
        prefix = f"{self.prefix}/" if self.prefix else ""
        runs = []
        iterator = (
            self._client()
            .bucket(self.bucket_name)
            .list_blobs(prefix=prefix, delimiter="/")
        )
        for _ in iterator:
            pass  # the prefixes appear once the page iterator is exhausted
        for p in iterator.prefixes:
            name = p[len(prefix) :].strip("/")
            if name:
                runs.append(name)
        return sorted(runs)

    def read_manifest(self, runid):
        blob = self._run_blob(runid, MANIFEST_FILE)
        if not blob.exists():
            return None
        return _read_jsonl(blob.download_as_text())

    def write_manifest(self, runid, rows):
        self._run_blob(runid, MANIFEST_FILE).upload_from_string(_write_jsonl(rows))

    def run_age_seconds(self, runid, now_s):
        blob = self._run_blob(runid, MANIFEST_FILE)
        if not blob.exists() or blob.updated is None:
            return None
        return max(0.0, now_s - blob.updated.timestamp())

    def read_filed(self):
        blob = self._blob(FILED_FILE)
        if not blob.exists():
            return []
        return _read_jsonl(blob.download_as_text())

    def append_filed(self, record):
        blob = self._blob(FILED_FILE)
        text = blob.download_as_text() if blob.exists() else ""
        blob.upload_from_string(text + json.dumps(record, ensure_ascii=False) + "\n")

    def materialize(self, runid, rows, dest):
        """Download the run's thread files into dest/<runid>/ and return that
        directory (dest is the filer's shared staging dir in the pod, so the
        palace writer's container sees the same paths)."""
        validate_run_id(runid)
        run_dir = resolve_under(dest, runid)
        run_dir.mkdir(parents=True, exist_ok=True)
        for row in rows:
            target = manifest_target(run_dir, runid, row.get("file"))
            rel = target.relative_to(run_dir.resolve()).as_posix()
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                self._run_blob(runid, rel).download_to_filename(target)
            except Exception as exc:
                raise FileNotFoundError(
                    f"staged run {runid} is missing files: {exc}"
                ) from exc
        verify_manifest_files(run_dir, runid, rows)
        return run_dir

    def delete_run(self, runid):
        prefix = f"{self.prefix}/{runid}/" if self.prefix else f"{runid}/"
        bucket = self._client().bucket(self.bucket_name)
        for blob in list(bucket.list_blobs(prefix=prefix)):
            blob.delete()


def open_output(spec):
    if spec.startswith("gs://"):
        return GcsOutput(spec)
    return LocalOutput(spec)
