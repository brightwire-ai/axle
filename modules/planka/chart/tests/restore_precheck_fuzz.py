#!/usr/bin/env python3
"""Compare restore precheck decisions with PostgreSQL transaction behavior."""

import os
import random
import subprocess
import sys

SCAN = sys.argv[1]
PSQL = ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-q"]
if os.environ.get("PGHOST"):
    PSQL.extend(["-h", os.environ["PGHOST"], "-p", os.environ.get("PGPORT", "5432")])

SAFE = [
    "SELECT 1;",
    "SELECT 'COMMIT';",
    "SELECT E'foo\\'bar';",
    "SELECT 'it''s';",
    "SELECT $tag$COMMIT;$tag$;",
    "-- COMMIT;\nSELECT 1;",
    "/* COMMIT; */ SELECT 1;",
    "CREATE TABLE fuzz_ok(id int);",
    "SET standard_conforming_strings = on;",
    "SELECT pg_catalog.set_config('search_path', '', false);",
]
TXN = ["COMMIT;", "commit;", "BEGIN;", "ROLLBACK;", "END;", "SELECT 1; COMMIT;"]
META = ["\\echo hi", "SELECT 1; \\! true"]
SETTING = [
    "SET standard_conforming_strings = off;",
    "RESET standard_conforming_strings;",
    "RESET ALL;",
    "SET standard_conforming_strings TO DEFAULT;",
    "SET LOCAL standard_conforming_strings = on;",
    "SET SESSION standard_conforming_strings = off;",
    'SET "standard_conforming_strings" = off;',
    "SET /*c*/ standard_conforming_strings = off;",
    "SELECT set_config('standard_conforming_strings', 'off', false);",
    "SELECT pg_catalog.set_config('standard_conforming_strings', 'on', false);",
    "SELECT set_config(name, 'off', false);",
    "ALTER ROLE app SET standard_conforming_strings = off;",
]
GUARD = ["\\restrict abc\nCOMMIT;", "SELECT 1;\n\\unrestrict abc\nCOMMIT;"]


def scan(sql, meta):
    proc = subprocess.run(
        ["awk", "-v", f"detect_meta={meta}", "-f", SCAN],
        input=sql.encode(),
        capture_output=True,
        check=False,
    )
    return proc.returncode


def early_commit(sql):
    for statement in (
        "DROP DATABASE IF EXISTS fuzz_probe;",
        "CREATE DATABASE fuzz_probe;",
    ):
        subprocess.run(
            PSQL + ["-d", "postgres", "-c", statement],
            check=True,
            capture_output=True,
        )
    wrapper = (
        "CREATE TABLE fuzz_marker(step text);\n"
        "BEGIN;\n"
        "INSERT INTO fuzz_marker VALUES ('start');\n" + sql + "\nROLLBACK;\n"
    )
    subprocess.run(
        PSQL + ["-d", "fuzz_probe"],
        input=wrapper.encode(),
        capture_output=True,
        check=False,
    )
    left = subprocess.run(
        PSQL + ["-d", "fuzz_probe", "-tAc", "SELECT count(*) FROM fuzz_marker;"],
        capture_output=True,
        check=False,
        text=True,
    )
    return left.stdout.strip() == "1"


def main():
    rng = random.Random(390)
    failures = []
    for _ in range(40):
        parts = [rng.choice(SAFE) for _ in range(rng.randint(1, 3))]
        kind = rng.choice(["safe", "txn", "meta", "setting", "guard"])
        if kind == "txn":
            parts.append(rng.choice(TXN))
        elif kind == "meta":
            parts.append(rng.choice(META))
        elif kind == "setting":
            parts.append(rng.choice(SETTING))
        elif kind == "guard":
            parts.append(rng.choice(GUARD))
        sql = "\n".join(parts) + "\n"
        decision = scan(sql, 1 if kind == "meta" else 0)
        committed = early_commit(sql) if kind not in ("meta", "guard") else False
        if committed and decision == 0:
            failures.append(f"accepted early commit: {sql!r}")
        if kind == "safe" and not committed and decision != 0:
            failures.append(f"rejected one-transaction script: {sql!r} exit {decision}")
        if kind == "txn" and decision == 0:
            failures.append(f"accepted transaction statement: {sql!r}")
        if kind == "meta" and decision == 0:
            failures.append(f"accepted client command: {sql!r}")
        if kind == "setting" and decision == 0:
            failures.append(f"accepted setting change: {sql!r}")
        if kind == "guard" and decision == 0:
            failures.append(f"accepted leftover guard: {sql!r}")
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print("fuzz ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
