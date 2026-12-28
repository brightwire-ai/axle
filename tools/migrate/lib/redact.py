#!/usr/bin/env python3
"""Redact credential-shaped strings.

Used two ways:
  --stream            filter stdin -> stdout (log lines, rendered documents)
  --tree <dir>        rewrite every text file under <dir> in place (class 5 residue before archiving),
                      printing a JSON summary {files, redactions}
  --file <path>       rewrite one file in place

Patterns are deliberately broad: a false positive costs a placeholder in an archive nobody
should need to read verbatim; a miss would put a token in a bucket. Binary files are skipped.
"""

import json
import os
import re
import sys

PATTERNS = [
    # explicit key/value forms: token: "...", "password": "...", authorization=..., apiKey='...'
    (
        re.compile(
            r'(?i)((?:bot)?token|secret|passw(?:or)?d|api[_-]?key|authorization|bearer|credential|cookie|client[_-]?secret|private[_-]?key|access[_-]?key|refresh[_-]?token|session[_-]?id|x-api-key)(["\']?\s*[:=]\s*["\']?)([^"\'\s,}\]]{6,})'
        ),
        lambda m: f"{m.group(1)}{m.group(2)}<redacted:{len(m.group(3))}>",
    ),
    # well-known token shapes
    (
        re.compile(r"\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"),
        lambda m: f"<redacted:{m.group(1)}_token>",
    ),
    (
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
        lambda m: "<redacted:github_pat>",
    ),
    (
        re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b"),
        lambda m: "<redacted:slack_token>",
    ),
    (
        re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b"),
        lambda m: "<redacted:sk_token>",
    ),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"), lambda m: "<redacted:google_api_key>"),
    (
        re.compile(r"\bya29\.[0-9A-Za-z_-]{20,}\b"),
        lambda m: "<redacted:google_oauth_token>",
    ),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), lambda m: "<redacted:aws_access_key_id>"),
    (
        re.compile(
            r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"
        ),
        lambda m: "<redacted:jwt>",
    ),
    (
        re.compile(
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"
        ),
        lambda m: "<redacted:private_key_block>",
    ),
    (re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{16,}"), lambda m: "Bearer <redacted>"),
    # Mattermost / Planka / generic 26-32+ char opaque tokens after known env names
    (
        re.compile(
            r'\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|KEY))=([^\s"\']{8,})'
        ),
        lambda m: f"{m.group(1)}=<redacted:{len(m.group(2))}>",
    ),
    # URLs with embedded basic-auth credentials
    (re.compile(r"(://[^/\s:@]+):([^@\s/]+)@"), lambda m: f"{m.group(1)}:<redacted>@"),
]

# Rule names, one per PATTERNS entry in order (redact-memory-sweep.sh reports and rewrites by rule name;
# the value group is the capture group that holds the secret, 0 = the whole match).
RULE_NAMES = [
    "kv",
    "ghp_token",
    "github_pat",
    "slack_token",
    "sk_token",
    "google_api_key",
    "google_oauth_token",
    "aws_access_key_id",
    "jwt",
    "private_key_block",
    "bearer",
    "env_kv",
    "url_basic_auth",
]
RULE_VALUE_GROUP = {"kv": 3, "env_kv": 2, "url_basic_auth": 2}
assert len(RULE_NAMES) == len(PATTERNS)

TEXT_EXT = {
    ".md",
    ".txt",
    ".json",
    ".json5",
    ".jsonl",
    ".yaml",
    ".yml",
    ".log",
    ".sh",
    ".py",
    ".js",
    ".mjs",
    ".ts",
    ".html",
    ".csv",
    ".toml",
    ".ini",
    ".env",
    ".cfg",
    ".conf",
    "",
}


def redact_text(s: str):
    n = 0
    for rx, fn in PATTERNS:
        s, k = rx.subn(fn, s)
        n += k
    return s, n


def is_text(path: str) -> bool:
    ext = os.path.splitext(path)[1].lower()
    if ext not in TEXT_EXT:
        return False
    try:
        with open(path, "rb") as f:
            chunk = f.read(4096)
        return b"\0" not in chunk
    except OSError:
        return False


def redact_file(path: str) -> int:
    try:
        with open(path, encoding="utf-8", errors="surrogateescape") as f:
            s = f.read()
    except (OSError, UnicodeDecodeError):
        return 0
    out, n = redact_text(s)
    if n:
        with open(path, "w", encoding="utf-8", errors="surrogateescape") as f:
            f.write(out)
    return n


def main(argv):
    if not argv or argv[0] == "--stream":
        total = 0
        for line in sys.stdin:
            out, n = redact_text(line)
            total += n
            sys.stdout.write(out)
        return 0
    if argv[0] == "--file":
        n = redact_file(argv[1])
        print(json.dumps({"file": argv[1], "redactions": n}))
        return 0
    if argv[0] == "--tree":
        files = redactions = 0
        for root, _dirs, names in os.walk(argv[1]):
            for name in names:
                p = os.path.join(root, name)
                if os.path.islink(p) or not is_text(p):
                    continue
                files += 1
                redactions += redact_file(p)
        print(json.dumps({"tree": argv[1], "files": files, "redactions": redactions}))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
