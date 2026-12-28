#!/usr/bin/env python3
r"""sanitize-dump.py --in <dump.sql.gz> --out <clean.sql.gz> [--mysql] [--null-column <table>:<column>]...
                 [--retarget-vector <table>:<column>:<dimensions>]... [--drop-create-extension]

Makes a legacy database export replayable by a module restore hook, which runs `psql
-v ON_ERROR_STOP=1` (or `mariadb`) as the module role inside the tenant namespace after
dropping the schema. Two export paths feed it: `pg_dump --no-owner --no-privileges` from
export-modules.sh (already clean) and `gcloud sql export sql` (pg_dump 16.10+/17.6+ output:
`\restrict`/`\unrestrict` guards, `GRANT ALL ON SCHEMA public TO cloudsqlsuperuser`, and for
MySQL `CREATE DATABASE` + `USE <legacy name>`). A dump of an Azure Flexible Server carries the
same shape with GRANTs to `azure_pg_admin`; the GRANT/REVOKE rule below drops both, and the
documenso restore guard refuses either when unsanitized (plan unit A5).

Statement lines removed (outside COPY data blocks only, so post or card text is never touched):
  psql meta-commands (\restrict, \unrestrict, \connect), CREATE/ALTER/DROP DATABASE,
  ALTER ... OWNER TO, GRANT, REVOKE, ALTER DEFAULT PRIVILEGES, SET SESSION AUTHORIZATION,
  SET ROLE, CREATE/ALTER/DROP ROLE, COMMENT ON EXTENSION (owner-only), SET transaction_timeout
  (pg17 parameter unknown to a pg16 server).
  MySQL: CREATE DATABASE, USE, GTID_PURGED / SQL_LOG_BIN session settings, DEFINER= clauses.
Kept on purpose: CREATE EXTENSION IF NOT EXISTS (a no-op where the extension exists: the restore hook keeps
extensions), CREATE SCHEMA, all data.

--drop-create-extension also removes CREATE EXTENSION lines. For an Azure Flexible Server target: it refuses
CREATE EXTENSION to every role outside azure_pg_admin, IF NOT EXISTS and an installed extension included ("vector
isn't a trusted extension", rag-api on Azure), and the provisioning Job has created the module's extensions as
the admin already.

--null-column <table>:<column> replaces that column with NULL in the table's COPY data. Used for
rag-api: `public.chunks:embedding` keeps the chunk text but never imports vectors produced by a
different embedding model (README 5: re-embed instead of copying vectors).

--retarget-vector <table>:<column>:<N> rewrites that column's `vector(M)` type in the table's CREATE TABLE to
`vector(N)`. Only together with --null-column on the same column (every value is NULL, so no vector of the old
dimension reaches the table). Used for rag-api when the target embeds at another dimension (Azure:
text-embedding-3-large at 1,536): the rag-api schema hook refuses a `chunks.embedding` whose dimension differs
from EMBEDDING_DIMENSIONS, so a restored vector(768) table would fail the very sync that restores it.

Prints one JSON line of counters to stderr; never prints dump content.
"""

import argparse
import gzip
import json
import re
import sys

PG_DROP = [
    ("meta", re.compile(r"^\\(restrict|unrestrict|connect|c)(\s|$)")),
    ("database", re.compile(r"^(CREATE|ALTER|DROP) DATABASE\b")),
    ("owner", re.compile(r"^ALTER .* OWNER TO ")),
    ("grant", re.compile(r"^(GRANT|REVOKE) ")),
    ("default_privileges", re.compile(r"^ALTER DEFAULT PRIVILEGES\b")),
    ("session_auth", re.compile(r"^SET (SESSION AUTHORIZATION|ROLE)\b")),
    ("role", re.compile(r"^(CREATE|ALTER|DROP) ROLE\b")),
    ("comment_extension", re.compile(r"^COMMENT ON EXTENSION\b")),
    ("transaction_timeout", re.compile(r"^SET transaction_timeout\b")),
]
MYSQL_DROP = [
    ("database", re.compile(r"^(CREATE|ALTER|DROP) DATABASE\b", re.I)),
    ("use", re.compile(r"^USE\s", re.I)),
    (
        "gtid",
        re.compile(
            r"^(/\*!\d+ )?SET @@(GLOBAL\.GTID_PURGED|SESSION\.SQL_LOG_BIN)|^SET @MYSQLDUMP_TEMP_LOG_BIN",
            re.I,
        ),
    ),
]
MYSQL_DEFINER = re.compile(
    r"/\*!\d+ DEFINER=`[^`]*`@`[^`]*`\s*(SQL SECURITY DEFINER\s*)?\*/|DEFINER=`[^`]*`@`[^`]*`\s*"
)
COPY_RE = re.compile(r"^COPY (\S+) \((.*)\) FROM stdin;$")
CREATE_TABLE_RE = re.compile(r"^CREATE TABLE (\S+) \($")


def parse_null_columns(specs):
    out = {}
    for s in specs or []:
        table, _, column = s.partition(":")
        if not table or not column:
            sys.exit(f"--null-column needs <table>:<column>, got {s!r}")
        out.setdefault(table, set()).add(column)
    return out


def parse_retarget(specs, null_cols):
    out = {}
    for s in specs or []:
        parts = s.rsplit(":", 1)
        table, _, column = parts[0].partition(":") if len(parts) == 2 else ("", "", "")
        if (
            not table
            or not column
            or not parts[1].isdigit()
            or not 0 < int(parts[1]) <= 16000
        ):
            sys.exit(
                f"--retarget-vector needs <table>:<column>:<dimensions>, got {s!r}"
            )
        if column not in (
            null_cols.get(table) or null_cols.get(table.split(".", 1)[-1]) or set()
        ):
            sys.exit(
                f"--retarget-vector {s!r} needs --null-column {table}:{column} (vectors of the old dimension would not load)"
            )
        out.setdefault(table, {})[column] = int(parts[1])
    return out


def table_spec(specs, table):
    return specs.get(table) or specs.get(table.split(".", 1)[-1]) or {}


def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--in", dest="src", required=True)
    ap.add_argument("--out", dest="dst", required=True)
    ap.add_argument("--mysql", action="store_true")
    ap.add_argument("--null-column", action="append", default=[])
    ap.add_argument("--retarget-vector", action="append", default=[])
    ap.add_argument("--drop-create-extension", action="store_true")
    a = ap.parse_args()
    null_cols = parse_null_columns(a.null_column)
    retarget = parse_retarget(a.retarget_vector, null_cols)
    rules = (
        MYSQL_DROP
        if a.mysql
        else PG_DROP
        + (
            [("create_extension", re.compile(r"^CREATE EXTENSION\b"))]
            if a.drop_create_extension
            else []
        )
    )
    stats = {"lines": 0, "removed": {}, "nulled_rows": 0, "copy_blocks": 0}
    if retarget:
        stats["retargeted"] = []
    in_copy = False
    null_idx = []
    in_table = None
    with (
        gzip.open(
            a.src, "rt", encoding="utf-8", errors="surrogateescape", newline=""
        ) as fin,
        gzip.open(
            a.dst,
            "wt",
            encoding="utf-8",
            errors="surrogateescape",
            newline="",
            compresslevel=6,
        ) as fout,
    ):
        for line in fin:
            stats["lines"] += 1
            if in_copy:
                if line.rstrip("\r\n") == "\\.":
                    in_copy = False
                    null_idx = []
                elif null_idx:
                    fields = line.rstrip("\n").split("\t")
                    for i in null_idx:
                        if i < len(fields):
                            fields[i] = "\\N"
                    line = "\t".join(fields) + "\n"
                    stats["nulled_rows"] += 1
                fout.write(line)
                continue
            if not a.mysql and retarget:
                bare = line.rstrip("\r\n")
                m = CREATE_TABLE_RE.match(bare)
                if m:
                    in_table = table_spec(retarget, m.group(1)) or None
                elif in_table is not None and bare.startswith(");"):
                    in_table = None
                elif in_table:
                    for column, dims in in_table.items():
                        rx = re.compile(
                            r'^(\s+"?'
                            + re.escape(column)
                            + r'"?\s+(?:public\.)?vector)\((\d+)\)'
                        )
                        mm = rx.match(line)
                        if mm:
                            line = rx.sub(
                                lambda x, dims=dims: f"{x.group(1)}({dims})",
                                line,
                                count=1,
                            )
                            stats["retargeted"].append(
                                f"{column}:{mm.group(2)}->{dims}"
                            )
            if not a.mysql:
                m = COPY_RE.match(line.rstrip("\r\n"))
                if m:
                    in_copy = True
                    stats["copy_blocks"] += 1
                    table = m.group(1)
                    cols = [c.strip().strip('"') for c in m.group(2).split(",")]
                    wanted = (
                        null_cols.get(table)
                        or null_cols.get(table.split(".", 1)[-1])
                        or set()
                    )
                    null_idx = [i for i, c in enumerate(cols) if c in wanted]
                    fout.write(line)
                    continue
            dropped = None
            for name, rx in rules:
                if rx.search(line):
                    dropped = name
                    break
            if dropped:
                stats["removed"][dropped] = stats["removed"].get(dropped, 0) + 1
                continue
            if a.mysql and "DEFINER=" in line:
                line, n = MYSQL_DEFINER.subn("", line)
                if n:
                    stats["removed"]["definer"] = stats["removed"].get("definer", 0) + n
            fout.write(line)
    print(
        json.dumps({"type": "sanitize-dump", "src": a.src, "dst": a.dst, **stats}),
        file=sys.stderr,
    )
    if retarget and len(stats["retargeted"]) != sum(len(v) for v in retarget.values()):
        print(
            f"sanitize-dump: --retarget-vector matched {len(stats['retargeted'])} column definition(s), expected "
            f"{sum(len(v) for v in retarget.values())}",
            file=sys.stderr,
        )
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
