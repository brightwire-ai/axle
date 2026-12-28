#!/usr/bin/env python3
"""Local half of tools/migrate/redact-memory-sweep.sh: scan an exported workspace tree, rewrite matches.

  scan    --tree DIR --gitleaks REPORT.json --matches OUT.json --report OUT.txt [--value-hashes OUT.txt]
          Runs the class-5 regex set (lib/redact.py PATTERNS) over every file in DIR, merges the gitleaks
          findings (JSON report written WITHOUT --redact so the span can be located; the report lives in
          the caller's shredded temp dir), and writes:
            matches.json  spans by file (offsets, rule, line, first 4 characters) -- no values
            report.txt    counts by rule, then one line per match: rule, file, line, first 4 characters
            value-hashes  optional: sha256 of every distinct matched value (for Secret Manager comparison)
  rewrite --tree DIR --matches MATCHES.json --out-tar CHANGED.tar --log-tsv LOG.tsv
          Replaces every span with `[redacted:<rule>]` (the value group only for key/value forms) and
          writes a tar of the changed files plus a `.sweep-manifest.json` first member with the sha256 of
          each original file (the in-pod importer refuses to overwrite a file that changed meanwhile) and
          the redaction-log lines (file, line, rule -- no values).

Nothing here prints a matched value; the only value-derived output is the first 4 characters (report) and
a sha256 (value-hashes, opt-in, kept in the temp dir).
"""

import hashlib
import io
import json
import os
import re
import sys
import tarfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from redact import PATTERNS, RULE_NAMES, RULE_VALUE_GROUP, is_text  # noqa: E402

PLACEHOLDER_RX = [
    re.compile(
        r"(?i)redacted|example|placeholder|changeme|your[_-]?(?:token|key|secret|password)"
    ),
    re.compile(r"^\\?\$"),  # $VAR ${VAR} $(cmd) \$x: shell expansion, not a value
    re.compile(r"^[<{\[]"),  # <token> {PLACEHOLDER} {{tmpl}} [see x]
    re.compile(r"^op://"),  # 1Password reference (a pointer, not a value)
    re.compile(r"^[A-Z][A-Z0-9_]{5,}$"),  # an environment variable NAME
    re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*\("),  # a function call in a code snippet
    re.compile(
        r"^(?:unused|your|dummy|sample|fake|test[-_]|xxx|todo|tbd|none|null|n/a)", re.I
    ),
    re.compile(r"^--?[a-z]"),  # a CLI flag
    re.compile(
        r"^(?:tenant|int|platform|hub|axle)--[a-z0-9-]+--[A-Z0-9_]+$"
    ),  # Secret Manager names
    re.compile(r"^projects/[^/]+/secrets/"),
    re.compile(r"^(?:/|\./|~/|\.\./)"),  # file paths
    re.compile(r"^https?://[^@]*$"),  # URLs without embedded credentials
    re.compile(r"^[*x.#_-]+$", re.I),  # *** xxxx ....
    re.compile(
        r"^(?:required|optional|unknown|missing|unset|absent|rotated|expired|revoked|pending|present|"
        r"undefined|nullish|string|boolean|number|object|literal|omitted|removed|deleted|disabled|enabled|"
        r"default|generated|auto-?generated|sealed|encrypted|hashed|masked|hidden|secret|token|password|"
        r"passwd|credentials?|bearer|basic|oauth2?|none|null|true|false)[.,;:)]*$",
        re.I,
    ),
]


def is_placeholder(v: str) -> bool:
    v = v.strip().strip("`*_\"'")
    if len(v) < 6:
        return True
    return any(rx.search(v) for rx in PLACEHOLDER_RX)


def walk(tree):
    for root, dirs, names in os.walk(tree):
        dirs[:] = sorted(
            d
            for d in dirs
            if d not in ("node_modules", ".git", "__pycache__", ".cache")
        )
        for n in sorted(names):
            p = os.path.join(root, n)
            if os.path.islink(p) or n == ".sweep-manifest.json":
                continue
            yield p


def line_of(text, off):
    return text.count("\n", 0, off) + 1


def class5_spans(text):
    out = []
    for (rx, _fn), name in zip(PATTERNS, RULE_NAMES, strict=False):
        g = RULE_VALUE_GROUP.get(name, 0)
        for m in rx.finditer(text):
            s, e = m.span(g)
            if s == e:
                continue
            if (
                name == "bearer"
            ):  # span is "Bearer <token>": keep the scheme, redact the token
                s += (
                    len(text[s:e]) - len(text[s:e].split(None, 1)[1])
                    if " " in text[s:e]
                    else 0
                )
            s, e = trim(text, s, e)
            val = text[s:e]
            if is_placeholder(val) or (name == "kv" and is_reference(text, s)):
                continue
            out.append({"start": s, "end": e, "rule": name, "value": val})
    return out


def trim(text, s, e):
    """Shrink a span so markdown/quote decoration (`value`, **value**, "value") stays outside it."""
    while s < e and text[s] in "`*\"'":
        s += 1
    while e > s and text[e - 1] in "`*\"'.,;:)":
        e -= 1
    return s, e


REFERENCE_RX = re.compile(
    r"(?i)(1password|op://|secret manager|vault item|item id|item name|secret name)[^\n]{0,30}$"
)
BUILD_TAG_RX = re.compile(r"^v?\d{8}[-_.T]|^v?\d+\.\d+\.\d+(?:[-+.]|$)|^sha256[:-]")


def is_reference(text, s):
    """A generic key/value match right after '1Password:' or 'Secret Manager:' names where a value lives."""
    return bool(REFERENCE_RX.search(text[max(0, s - 60) : s]))


def gitleaks_spans(text, findings):
    """findings: gitleaks report entries for one file; locate each Secret on its reported line(s)."""
    out = []
    lines = text.split("\n")
    starts = [0]
    for line in lines[:-1]:
        starts.append(starts[-1] + len(line) + 1)
    for f in findings:
        sec = f.get("Secret") or ""
        if not sec or sec == "REDACTED" or is_placeholder(sec):
            continue
        a = max(1, int(f.get("StartLine", 1))) - 1
        b = min(len(lines), int(f.get("EndLine", a + 1)))
        region_start = starts[min(a, len(starts) - 1)]
        region_end = (
            starts[b - 1] + len(lines[b - 1]) if b - 1 < len(lines) else len(text)
        )
        idx = text.find(sec, region_start, region_end)
        if idx < 0:
            idx = text.find(sec)
        if idx < 0:
            continue
        s0, e0 = trim(text, idx, idx + len(sec))
        sec = text[s0:e0]
        if (
            not sec
            or is_placeholder(sec)
            or BUILD_TAG_RX.match(sec)
            or is_reference(text, s0)
        ):
            continue
        idx = s0
        out.append(
            {
                "start": idx,
                "end": idx + len(sec),
                "rule": "gitleaks:" + f.get("RuleID", "unknown"),
                "value": sec,
            }
        )
    return out


def merge(spans):
    """Sort, drop spans nested in / overlapping an earlier (class-5 first) span."""
    spans.sort(
        key=lambda s: (
            s["start"],
            -(s["end"] - s["start"]),
            s["rule"].startswith("gitleaks:"),
        )
    )
    out = []
    for s in spans:
        if out and s["start"] < out[-1]["end"]:
            if s["end"] > out[-1]["end"] and not s["rule"].startswith("gitleaks:"):
                out[-1]["end"] = s["end"]
            continue
        out.append(s)
    return out


def cmd_scan(a):
    tree = os.path.abspath(a["--tree"])
    gl = {}
    if a.get("--gitleaks") and os.path.exists(a["--gitleaks"]):
        try:
            for f in json.load(open(a["--gitleaks"])) or []:
                gl.setdefault(os.path.normpath(f["File"]), []).append(f)
        except json.JSONDecodeError:
            pass
    matches = {}
    counts = {}
    lines_out = []
    hashes = {}
    files_scanned = 0
    for p in walk(tree):
        if not is_text(p):
            continue
        files_scanned += 1
        text = open(p, encoding="utf-8", errors="surrogateescape").read()
        rel = os.path.relpath(p, tree)
        spans = class5_spans(text)
        # gitleaks reports the path as seen inside its container (/scan/<rel>) or absolute on the host
        for k, fs in gl.items():
            if k.endswith("/" + rel) or k == rel or k == p:
                spans += gitleaks_spans(text, fs)
        spans = merge(spans)
        if not spans:
            continue
        rows = []
        for s in spans:
            ln = line_of(text, s["start"])
            val = s["value"]
            rows.append(
                {
                    "start": s["start"],
                    "end": s["end"],
                    "rule": s["rule"],
                    "line": ln,
                    "first4": val[:4],
                }
            )
            counts[s["rule"]] = counts.get(s["rule"], 0) + 1
            lines_out.append(f"{s['rule']}\t{rel}\t{ln}\t{val[:4]}")
            h = hashlib.sha256(val.encode("utf-8", "surrogateescape")).hexdigest()
            hashes.setdefault(h, []).append(f"{rel}:{ln} ({s['rule']})")
        matches[rel] = {
            "sha256": hashlib.sha256(
                text.encode("utf-8", "surrogateescape")
            ).hexdigest(),
            "spans": rows,
        }
    json.dump(
        {"tree": tree, "files_scanned": files_scanned, "files": matches},
        open(a["--matches"], "w"),
        indent=1,
    )
    total = sum(counts.values())
    with open(a["--report"], "w") as r:
        r.write(
            f"files scanned: {files_scanned}\nfiles with matches: {len(matches)}\nmatches: {total}\n\nby rule:\n"
        )
        for k, v in sorted(counts.items(), key=lambda kv: -kv[1]):
            r.write(f"  {v:5d}  {k}\n")
        r.write("\nmatches (rule, file, line, first 4 chars):\n")
        r.write("\n".join(lines_out) + ("\n" if lines_out else ""))
    if a.get("--value-hashes"):
        with open(a["--value-hashes"], "w") as h:
            for k, where in hashes.items():
                h.write(k + "\t" + "; ".join(where) + "\n")
        os.chmod(a["--value-hashes"], 0o600)
    print(
        json.dumps(
            {
                "files_scanned": files_scanned,
                "files_with_matches": len(matches),
                "matches": total,
                "by_rule": counts,
            }
        )
    )


def cmd_rewrite(a):
    tree = os.path.abspath(a["--tree"])
    m = json.load(open(a["--matches"]))
    manifest = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "files": {},
        "log": [],
    }
    changed = []
    files_out = []
    for rel, info in sorted(m["files"].items()):
        p = os.path.join(tree, rel)
        text = open(p, encoding="utf-8", errors="surrogateescape").read()
        if (
            hashlib.sha256(text.encode("utf-8", "surrogateescape")).hexdigest()
            != info["sha256"]
        ):
            continue
        new = text
        for s in sorted(info["spans"], key=lambda s: -s["start"]):
            new = new[: s["start"]] + f"[redacted:{s['rule']}]" + new[s["end"] :]
            manifest["log"].append({"file": rel, "line": s["line"], "rule": s["rule"]})
        if new == text:
            continue
        st = os.stat(p)
        manifest["files"][rel] = {
            "sha256": info["sha256"],
            "mode": st.st_mode & 0o777,
            "redactions": len(info["spans"]),
        }
        files_out.append(
            (rel, new.encode("utf-8", "surrogateescape"), st.st_mode & 0o777)
        )
        changed.append(rel)
    with tarfile.open(a["--out-tar"], mode="w") as tf:
        data = json.dumps(manifest).encode()
        ti = tarfile.TarInfo(".sweep-manifest.json")
        ti.size = len(data)
        ti.mode = 0o600
        ti.mtime = int(time.time())
        tf.addfile(ti, io.BytesIO(data))
        for rel, data, mode in files_out:
            ti = tarfile.TarInfo(rel)
            ti.size = len(data)
            ti.mode = mode
            ti.mtime = int(time.time())
            ti.uid = ti.gid = 1000
            tf.addfile(ti, io.BytesIO(data))
    with open(a["--log-tsv"], "a") as lg:
        for e in manifest["log"]:
            lg.write(
                f"{manifest['generatedAt']}\t{e['file']}\t{e['line']}\t{e['rule']}\n"
            )
    print(
        json.dumps({"files_changed": len(changed), "redactions": len(manifest["log"])})
    )


def main(argv):
    if not argv or argv[0] not in ("scan", "rewrite"):
        print(__doc__)
        return 2
    a = {}
    it = iter(argv[1:])
    for k in it:
        a[k] = next(it)
    return {"scan": cmd_scan, "rewrite": cmd_rewrite}[argv[0]](a) or 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
