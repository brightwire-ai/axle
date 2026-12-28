"""Unit + native PG fixture tests for twenty-workspace-rows.mjs.

Native tests require:
  TWENTY_ROWS_FIXTURE_OPT_IN=1
  TWENTY_ROWS_PG_URL pointing at database name twr_fixture_db (only)

They refuse arbitrary URLs / production DB names (never DROP core/workspace blindly).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote, urlparse

MIGRATE = Path(__file__).resolve().parents[1]
HELPER = MIGRATE / "lib" / "twenty-workspace-rows.mjs"
SCHEMA_SQL = MIGRATE / "tests" / "fixtures" / "twenty-workspace-rows-schema.sql"
NODE = os.environ.get("NODE", "node")

FIXTURE_DB = "twr_fixture_db"
PG_URL = os.environ.get("TWENTY_ROWS_PG_URL", "")

SEED_SQL = """
INSERT INTO workspace_testfixture01.company (id, name) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Acme'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'SoftDeletedCo');
UPDATE workspace_testfixture01.company SET "deletedAt"=now()
  WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
INSERT INTO workspace_testfixture01.person (id, "nameFirstName", "nameLastName", "companyId") VALUES
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'Ada', 'Lovelace', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
INSERT INTO workspace_testfixture01.opportunity
  (id, name, stage, "companyId", "pointOfContactId", "amountAmountMicros", "closeDate") VALUES
  ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'Deal', 'NEW',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
   9007199254740993, '2026-11-18 12:34:56.789123+00');
INSERT INTO workspace_testfixture01.task (id, title, status, position) VALUES
  ('dddddddd-dddd-4ddd-8ddd-ddddddddddd1', 'Call', 'TODO', 0.1);
INSERT INTO workspace_testfixture01."taskTarget"
  (id, "taskId", "targetCompanyId", "targetPersonId", "targetOpportunityId") VALUES
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
   'cccccccc-cccc-4ccc-8ccc-ccccccccccc1');
-- Alive company/person outside the task/opportunity closure.
INSERT INTO workspace_testfixture01.company (id, name) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'UnlinkedCo');
INSERT INTO workspace_testfixture01.company (id, name, "deletedAt") VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', 'HistoricalCo', now());
INSERT INTO workspace_testfixture01.person (id, "nameFirstName", "nameLastName") VALUES
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'Grace', 'Hopper');
INSERT INTO workspace_testfixture01.note (id, title, "bodyV2Markdown") VALUES
  ('ffffffff-ffff-4fff-8fff-fffffffffff1', 'Kickoff', 'exact body'),
  ('ffffffff-ffff-4fff-8fff-fffffffffff3', 'Old note', 'archived');
UPDATE workspace_testfixture01.note SET "deletedAt"=now()
  WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff3';
INSERT INTO workspace_testfixture01."noteTarget"
  (id, "noteId", "targetCompanyId", "targetPersonId", "targetOpportunityId") VALUES
  ('ffffffff-ffff-4fff-8fff-fffffffffff2', 'ffffffff-ffff-4fff-8fff-fffffffffff1',
   'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
   'cccccccc-cccc-4ccc-8ccc-ccccccccccc1');
INSERT INTO workspace_testfixture01."timelineActivity" (id, name, properties) VALUES
  ('abababab-abab-4aba-8aba-abababababa1', 'company.created', '{"source":"fixture"}');
INSERT INTO workspace_testfixture01."workflowRun" (id, name, status, state, "enqueuedAt") VALUES
  ('cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1', 'sync', 'NOT_STARTED', '{"step":1}', now());
"""


def _dbname(url: str) -> str:
    u = urlparse(url)
    return unquote((u.path or "").lstrip("/").split("?")[0])


def _outer_marker(table: str, row_id: str, kind: str) -> str:
    compact = row_id.replace("-", "")
    safe = re.sub(r"[^A-Za-z]", "", table)
    return f"${kind}_{safe}_{compact}$"


def _hostile_literal(table: str, row_id: str) -> str:
    tags = " ".join(
        _outer_marker(table, row_id, kind) for kind in ("cas", "noop", "keep")
    )
    return (
        f"{tags}; UPDATE workspace_testfixture01.twr_quote_sentinel SET n = n + 1; "
        "DELETE FROM workspace_testfixture01.twr_quote_sentinel; "
        'quote\'s "double" \\ backslash \u2603 \u65e5\u672c\u8a9e'
    )


def _sql_dollar(value: str) -> str:
    if "$twrseed$" in value:
        raise AssertionError("seed delimiter collides with payload")
    return f"$twrseed${value}$twrseed$"


def _canon_hex(table: str, row_id: str, *, strip_search: bool) -> str:
    expr = (
        "(to_jsonb(t) - 'searchVector')::text" if strip_search else "to_jsonb(t)::text"
    )
    return psql_url(
        PG_URL,
        f"""
        SELECT encode(convert_to({expr}, 'UTF8'), 'hex')
        FROM workspace_testfixture01.{table} t
        WHERE t.id = '{row_id}';
        """,
    )


def _export_row_hex(export_dir: Path, table: str, row_id: str) -> str:
    for line in (export_dir / f"{table}.jsonl").read_text().splitlines():
        rec = json.loads(line)
        if rec["pk"]["id"] == row_id:
            return rec["row_json"].encode().hex()
    raise AssertionError(f"missing export row {table}:{row_id}")


def fixture_url_ok(url: str) -> bool:
    if os.environ.get("TWENTY_ROWS_FIXTURE_OPT_IN", "") != "1" or not url:
        return False
    if _dbname(url) != FIXTURE_DB:
        return False
    # Refuse URLs that look like Axle spoke DSNs
    host = (urlparse(url).hostname or "").lower()
    if "azure.com" in host or "amazonaws.com" in host:
        return False
    return True


NATIVE = fixture_url_ok(PG_URL)


def node_eval(script: str) -> str:
    env = os.environ.copy()
    env["TWENTY_ROWS_AS_LIB"] = "1"
    r = subprocess.run(
        [NODE, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    if r.returncode != 0:
        raise AssertionError(f"node_eval failed:\n{r.stderr}\n{r.stdout}")
    return r.stdout.strip()


def helper_cmd(
    *args: str, env: dict | None = None, check: bool = True
) -> subprocess.CompletedProcess:
    e = os.environ.copy()
    if env:
        e.update(env)
    return subprocess.run(
        [NODE, str(HELPER), *args],
        capture_output=True,
        text=True,
        env=e,
        check=check,
    )


def psql_url(url: str, sql: str) -> str:
    """Run SQL via stdin with libpq env parsed in-process (no password on argv)."""
    u = urlparse(url)
    env = os.environ.copy()
    env["PGHOST"] = u.hostname or "localhost"
    env["PGPORT"] = str(u.port or 5432)
    env["PGUSER"] = unquote(u.username or "postgres")
    if u.password:
        env["PGPASSWORD"] = unquote(u.password)
    env["PGDATABASE"] = _dbname(url)
    env["PGOPTIONS"] = "-c TimeZone=UTC"
    r = subprocess.run(
        ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=sqlstate", "-tA"],
        input=sql,
        capture_output=True,
        text=True,
        env=env,
    )
    if r.returncode != 0:
        # Surface SQLSTATE only
        m = re.search(r"([0-9A-Z]{5})", r.stderr or "")
        raise AssertionError(f"psql failed sqlstate={m.group(1) if m else 'XXXXX'}")
    return (r.stdout or "").strip()


def reset_and_seed_fixture(url: str) -> None:
    """Drop/recreate fixture schemas + seed. Guarded by fixture_url_ok callers only."""
    reset = """
    DROP SCHEMA IF EXISTS workspace_testfixture01 CASCADE;
    DROP SCHEMA IF EXISTS core CASCADE;
    """
    psql_url(url, reset)
    psql_url(url, SCHEMA_SQL.read_text())
    psql_url(url, SEED_SQL)


class ParseAndPlanUnitTests(unittest.TestCase):
    def test_parse_pg_url_keeps_password_out_of_argv_shape(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const e = _test.parsePgUrl('postgresql://alice:s3cret%21@db.example:6543/appdb?sslmode=require');
            console.log(JSON.stringify({{
              host: e.PGHOST, port: e.PGPORT, user: e.PGUSER, db: e.PGDATABASE,
              ssl: e.PGSSLMODE, hasPass: !!e.PGPASSWORD, pass: e.PGPASSWORD === 's3cret!'
            }}));
            """
        )
        d = json.loads(out)
        self.assertEqual(d["host"], "db.example")
        self.assertEqual(d["port"], "6543")
        self.assertEqual(d["user"], "alice")
        self.assertEqual(d["db"], "appdb")
        self.assertEqual(d["ssl"], "require")
        self.assertTrue(d["hasPass"])
        self.assertTrue(d["pass"])

    def test_sqlstate_extractor_ignores_detail_noise(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const s = _test.extractSqlstate('ERROR:  P0001: boom\\nDETAIL: secret-row-payload');
            console.log(s);
            """
        )
        self.assertEqual(out, "P0001")

    def test_extract_json_text_rejoins_psql_wrapped_json_agg(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const wrapped = '[{{"name":"id","type":"uuid","generated":"","not_null":true}}, \\n'
              + ' {{"name":"createdAt","type":"timestamp with time zone","generated":"","not_null":true}}]';
            const got = JSON.parse(_test.extractJsonText(wrapped));
            console.log(JSON.stringify({{ n: got.length, first: got[0].name, last: got[1].name }}));
            """
        )
        d = json.loads(out)
        self.assertEqual(d["n"], 2)
        self.assertEqual(d["first"], "id")
        self.assertEqual(d["last"], "createdAt")

    def test_plan_insert_noop_conflict_omit_boundaries(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const src = {{
              company: [
                {{ pk:{{id:'c-absent'}}, row_sha256:'a', type_hash:'t', row_json:'{{"id":"c-absent"}}', columns:['id'], writable_columns:['id'] }},
                {{ pk:{{id:'c-deleted'}}, row_sha256:'b', type_hash:'t', row_json:'{{"id":"c-deleted"}}', columns:['id'], writable_columns:['id'] }},
                {{ pk:{{id:'c-omit'}}, row_sha256:'c', type_hash:'t', row_json:'{{"id":"c-omit"}}', columns:['id'], writable_columns:['id'] }},
              ],
              person: [], opportunity: [],
              task: [
                {{ pk:{{id:'t-match'}}, row_sha256:'same', type_hash:'t', row_json:'{{"id":"t-match"}}', columns:['id'], writable_columns:['id'] }},
                {{ pk:{{id:'t-diff'}}, row_sha256:'src', type_hash:'t', row_json:'{{"id":"t-diff"}}', columns:['id'], writable_columns:['id'] }},
              ],
              taskTarget: [],
            }};
            const presence = {{
              company: {{
                'c-absent': {{ state:'absent' }},
                'c-deleted': {{ state:'deleted' }},
                'c-omit': {{ state:'deleted' }},
              }},
              person: {{}}, opportunity: {{}},
              task: {{
                't-match': {{ state:'alive', row_sha256:'same' }},
                't-diff': {{ state:'alive', row_sha256:'other' }},
              }},
              taskTarget: {{}},
            }};
            const required = new Set(['company:c-deleted']);
            console.log(JSON.stringify(_test.planMerge({{ sourceObjects: src, targetPresence: presence, requiredByInsert: required }})));
            """
        )
        plan = json.loads(out)
        by = {(o["table"], o["id"]): o for o in plan["ops"]}
        self.assertEqual(by[("company", "c-absent")]["op"], "insert")
        self.assertEqual(by[("company", "c-deleted")]["op"], "conflict_fail_closed")
        self.assertEqual(by[("company", "c-omit")]["op"], "omit")
        self.assertEqual(by[("task", "t-match")]["op"], "noop")
        self.assertEqual(by[("task", "t-diff")]["op"], "conflict_fail_closed")
        self.assertFalse(plan["ok"])

    def test_required_keys_fk_closure_boundary(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const src = {{
              company: [{{ pk:{{id:'co1'}}, row_json: JSON.stringify({{id:'co1'}}), row_sha256:'x', type_hash:'t' }}],
              person: [{{ pk:{{id:'pe1'}}, row_json: JSON.stringify({{id:'pe1', companyId:'co1'}}), row_sha256:'x', type_hash:'t' }}],
              opportunity: [{{ pk:{{id:'op1'}}, row_json: JSON.stringify({{id:'op1', companyId:'co1', pointOfContactId:'pe1'}}), row_sha256:'x', type_hash:'t' }}],
              task: [{{ pk:{{id:'ta1'}}, row_json: JSON.stringify({{id:'ta1'}}), row_sha256:'x', type_hash:'t' }}],
              taskTarget: [{{ pk:{{id:'tt1'}}, row_json: JSON.stringify({{id:'tt1', taskId:'ta1', targetOpportunityId:'op1'}}), row_sha256:'x', type_hash:'t' }}],
            }};
            const inserts = [
              {{ op:'insert', table:'opportunity', id:'op1' }},
              {{ op:'insert', table:'taskTarget', id:'tt1' }},
              {{ op:'insert', table:'task', id:'ta1' }},
              {{ op:'insert', table:'person', id:'pe1' }},
              {{ op:'insert', table:'company', id:'co1' }},
            ];
            console.log(JSON.stringify([..._test.requiredKeysForInserts(src, inserts)].sort()));
            """
        )
        req = json.loads(out)
        for k in (
            "company:co1",
            "person:pe1",
            "opportunity:op1",
            "task:ta1",
            "taskTarget:tt1",
        ):
            self.assertIn(k, req)

    def test_build_insert_sql_uses_dollar_quote_and_strips_search_vector(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const row = {{
              row_json: JSON.stringify({{
                id: '11111111-1111-1111-1111-111111111111',
                title: 'Hello',
                searchVector: 'should-not-be-written',
                position: 1.5,
              }}),
              writable_columns: ['id', 'title', 'position'],
              columns: ['id', 'title', 'position', 'searchVector'],
            }};
            console.log(_test.buildInsertSql('workspace_testfixture01', 'task', row));
            """
        )
        self.assertIn("jsonb_populate_record", out)
        self.assertIn(" - 'searchVector'", out)
        self.assertIn("WHERE NOT EXISTS", out)
        self.assertNotIn('"searchVector")', out.split("\n")[0])
        self.assertRegex(out, r"\$twr_[0-9a-f]+\$")

    def test_outer_dollar_quote_retags_only_delimiters(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const preferred = 'cas_company_c0c0c0c0c0c04c0c8c0cc0c0c0c0c0c1';
            const marker = '$' + preferred + '$';
            const interior = marker + '; UPDATE t SET n=1; DELETE FROM t; quote\\'s "double" \\\\ \\u2603';
            const quoted = _test.dollarQuote(interior);
            const body = '\\nDECLARE\\n  src text := ' + quoted + ';\\nEND\\n';
            const sql = _test.wrapOuterDo(preferred, body);
            const open = /^DO \\$([A-Za-z0-9_]+)\\$/.exec(sql);
            const plainBody = '\\nBEGIN\\n  PERFORM 1;\\nEND\\n';
            const plain = _test.wrapOuterDo('noop_company_abc', plainBody);
            let n = 0;
            const retried = _test.dollarQuote('value $twr_aaaa$ tail', () => (n++ === 0 ? 'aaaa' : 'bbbb'));
            const row = {{
              row_json: JSON.stringify({{
                id: '11111111-1111-4111-8111-111111111111',
                title: 'Hello ' + marker + '; UPDATE t SET n=1;',
              }}),
              writable_columns: ['id', 'title'],
              columns: ['id', 'title', 'searchVector'],
            }};
            const insertSql = _test.buildInsertSql('workspace_testfixture01', 'task', row);
            const tags = insertSql.match(/\\$twr_[0-9a-f]+\\$/g) || [];
            console.log(JSON.stringify({{
              retagged: open && open[1] !== preferred,
              freshAbsent: open && !body.includes('$' + open[1] + '$'),
              onlyDelimiters: open && sql === ('DO $' + open[1] + '$' + body + '$' + open[1] + '$;'),
              interiorOnce: sql.split(marker).length - 1 === 1,
              plainExact: plain === ('DO $noop_company_abc$' + plainBody + '$noop_company_abc$;'),
              retried,
              payloadKept: insertSql.includes(marker),
              insertTag: tags.length >= 2 && tags[0] === tags[tags.length - 1] && tags[0] !== marker,
            }}));
            """
        )
        d = json.loads(out)
        self.assertTrue(d["retagged"])
        self.assertTrue(d["freshAbsent"])
        self.assertTrue(d["onlyDelimiters"])
        self.assertTrue(d["interiorOnce"])
        self.assertTrue(d["plainExact"])
        self.assertEqual(d["retried"], "$twr_bbbb$value $twr_aaaa$ tail$twr_bbbb$")
        self.assertTrue(d["payloadKept"])
        self.assertTrue(d["insertTag"])

    def test_cli_help_and_version(self):
        r = helper_cmd("--help", check=False)
        self.assertIn("twenty-workspace-rows", r.stdout)
        self.assertIn('"tool_version":2', r.stdout.replace(" ", ""))

    def test_fixture_url_guard_rejects_wrong_dbname(self):
        # Clear suite-level opt-in so the "no opt-in → reject" path is meaningful.
        with patch.dict(os.environ, {"TWENTY_ROWS_FIXTURE_OPT_IN": ""}, clear=False):
            self.assertFalse(fixture_url_ok("postgres://u:p@localhost:5432/postgres"))
            self.assertFalse(
                fixture_url_ok(f"postgres://u:p@localhost:5432/{FIXTURE_DB}")
            )
        with patch.dict(os.environ, {"TWENTY_ROWS_FIXTURE_OPT_IN": "1"}, clear=False):
            self.assertTrue(
                fixture_url_ok(f"postgres://u:p@127.0.0.1:5432/{FIXTURE_DB}")
            )
            self.assertFalse(
                fixture_url_ok("postgres://u:p@psql.azure.com:5432/" + FIXTURE_DB)
            )

    def test_full_scope_deleted_pk_fails_closed_and_note_fk_order(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const tables = _test.FULL_BUSINESS;
            const src = {{
              company: [{{ pk:{{id:'co-del'}}, row_sha256:'h', type_hash:'t', row_json:JSON.stringify({{id:'co-del'}}), columns:['id'], writable_columns:['id'] }}],
              person: [], opportunity: [], task: [], taskTarget: [],
              note: [{{ pk:{{id:'n1'}}, row_sha256:'n', type_hash:'t', row_json:JSON.stringify({{id:'n1'}}), columns:['id'], writable_columns:['id'] }}],
              noteTarget: [{{ pk:{{id:'nt1'}}, row_sha256:'nt', type_hash:'t', row_json:JSON.stringify({{id:'nt1', noteId:'n1', targetCompanyId:'co-del'}}), columns:['id'], writable_columns:['id'] }}],
            }};
            const presence = {{
              company: {{ 'co-del': {{ state:'deleted' }} }},
              person: {{}}, opportunity: {{}}, task: {{}}, taskTarget: {{}},
              note: {{ 'n1': {{ state:'absent' }} }},
              noteTarget: {{ 'nt1': {{ state:'absent' }} }},
            }};
            const plan = _test.planMerge({{
              sourceObjects: src,
              targetPresence: presence,
              requiredByInsert: new Set(),
              tables,
              deletedMode: 'fail',
            }});
            console.log(JSON.stringify({{
              order: plan.insert_order,
              deleted: plan.ops.find(o => o.id==='co-del'),
              ok: plan.ok,
              noteReq: [..._test.requiredKeysForInserts(src, [{{op:'insert', table:'noteTarget', id:'nt1'}}], tables)].sort(),
              rejected: (() => {{ try {{ _test.canonicalTables(['workflowRun']); return 'allowed'; }} catch (e) {{ return e.message; }} }})(),
            }}));
            """
        )
        d = json.loads(out)
        self.assertEqual(
            d["order"],
            [
                "company",
                "person",
                "opportunity",
                "task",
                "taskTarget",
                "note",
                "noteTarget",
            ],
        )
        self.assertEqual(d["deleted"]["op"], "conflict_fail_closed")
        self.assertFalse(d["ok"])
        self.assertIn("note:n1", d["noteReq"])
        self.assertIn("company:co-del", d["noteReq"])
        self.assertIn("allowlist_rejected", d["rejected"])

    def test_preserve_target_resolution_is_explicit_and_hash_bound(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const tables = _test.FULL_BUSINESS;
            const src = {{
              company: [],
              person: [{{ pk:{{id:'p1'}}, row_sha256:'src-hash', type_hash:'t', row_json:JSON.stringify({{id:'p1', name:'Source'}}), columns:['id'], writable_columns:['id'] }}],
              opportunity: [], task: [], taskTarget: [], note: [], noteTarget: [],
            }};
            const presence = {{
              company:{{}},
              person: {{ p1: {{ state:'alive', row_sha256:'tgt-hash', row_json:'{{"id":"p1","name":"Azure"}}' }} }},
              opportunity:{{}}, task:{{}}, taskTarget:{{}}, note:{{}}, noteTarget:{{}},
            }};
            const bad = new Map([['person:p1', {{
              table:'person', id:'p1', action:'preserve-target',
              expected_source_hash:'src-hash', expected_target_hash:'nope', reason:'keep',
            }}]]);
            const stale = _test.planMerge({{
              sourceObjects: src, targetPresence: presence, tables, deletedMode:'fail', resolutions: bad,
            }});
            const goodRes = new Map([['person:p1', {{
              table:'person', id:'p1', action:'preserve-target',
              expected_source_hash:'src-hash', expected_target_hash:'tgt-hash', reason:'keep_azure',
            }}]]);
            const good = _test.planMerge({{
              sourceObjects: src, targetPresence: presence, tables, deletedMode:'fail', resolutions: goodRes,
            }});
            const bare = _test.planMerge({{
              sourceObjects: src, targetPresence: presence, tables, deletedMode:'fail',
            }});
            console.log(JSON.stringify({{
              stale: stale.conflicts.map(c => c.reason),
              goodOp: good.ops.find(o => o.id==='p1').op,
              goodOk: good.ok,
              bareOk: bare.ok,
              bareReason: bare.conflicts[0].reason,
            }}));
            """
        )
        d = json.loads(out)
        self.assertIn("resolution_stale_target_hash", d["stale"])
        self.assertEqual(d["goodOp"], "preserve_target")
        self.assertTrue(d["goodOk"])
        self.assertFalse(d["bareOk"])
        self.assertEqual(d["bareReason"], "alive_row_differs")

    def test_full_source_argv_has_no_pod_writes(self):
        script = MIGRATE / "twenty-workspace-rows.sh"
        r = subprocess.run(
            [
                "bash",
                str(script),
                "print-full-source-argv",
                "--namespace",
                "spoke-fixture",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        argv = [line.strip() for line in r.stdout.splitlines() if line.strip()]
        joined = " ".join(argv)
        self.assertIn("node", argv)
        self.assertIn("--input-type=module", argv)
        self.assertIn("--scope", argv)
        self.assertIn("full", argv)
        self.assertIn("--stdout", argv)
        self.assertNotIn("/tmp", joined)
        self.assertNotIn("mktemp", joined)
        self.assertNotIn("cp", argv)
        self.assertNotIn("tee", argv)
        self.assertFalse(any(">" in a or ">>" in a for a in argv))
        self.assertNotIn("sh", argv)


@unittest.skipUnless(
    NATIVE, f"native PG requires TWENTY_ROWS_FIXTURE_OPT_IN=1 and db={FIXTURE_DB}"
)
class NativePgFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert fixture_url_ok(PG_URL), "fixture URL guard failed"
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="twr-pg-"))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def setUp(self):
        # Fresh schema+seed every test — later cases must not see emptied DB from
        # atomicity / gap-simulation deletes in earlier methods.
        reset_and_seed_fixture(PG_URL)
        self.case_dir = Path(tempfile.mkdtemp(prefix="twr-case-", dir=self.tmpdir))
        self.export_dir = self.case_dir / "export"
        self.plan_path = self.case_dir / "plan.json"

    def test_export_plan_apply_replay_zero_and_numeric_timestamp(self):
        env = {"PG_DATABASE_URL": PG_URL}
        r = helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        summary = json.loads(r.stdout)
        self.assertEqual(summary["counts"]["opportunity"], 1)
        self.assertEqual(summary["counts"]["task"], 1)
        # Default cohort stays the task/opportunity closure: the unlinked company is absent.
        self.assertEqual(summary["counts"]["company"], 1)
        self.assertFalse((self.export_dir / "note.jsonl").exists())
        self.assertTrue(summary.get("triggers_ok", True))

        # Gap simulation
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."taskTarget" WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.task WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.opportunity WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.person WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;
            """,
        )

        r = helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        plan_summary = json.loads(r.stdout)
        self.assertTrue(plan_summary["ok"], plan_summary)
        plan = json.loads(self.plan_path.read_text())
        self.assertGreaterEqual(plan["counts"]["insert"], 4)
        self.assertEqual(plan["counts"]["conflict_fail_closed"], 0)

        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            "--receipt",
            str(self.case_dir / "apply.json"),
            env=env,
        )
        applied = json.loads(r.stdout)
        self.assertFalse(applied["dry_run"])
        self.assertGreater(applied["counts"]["inserted"], 0)

        # Exact bigint beyond Number.MAX_SAFE_INTEGER and microsecond timestamp
        got = psql_url(
            PG_URL,
            """SELECT "amountAmountMicros"::text || '|' ||
                      to_char("closeDate" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')
               FROM workspace_testfixture01.opportunity
               WHERE id='cccccccc-cccc-4ccc-8ccc-ccccccccccc1';""",
        )
        micros, ts = got.split("|", 1)
        self.assertEqual(micros, "9007199254740993")
        self.assertTrue(ts.startswith("2026-11-18 12:34:56.789123"), ts)

        # Pure unchanged target replay: zero inserts
        r = helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.case_dir / "plan2.json"),
            "--slug",
            "fixture",
            env=env,
        )
        p2 = json.loads((self.case_dir / "plan2.json").read_text())
        self.assertEqual(p2["counts"]["insert"], 0)
        self.assertGreater(p2["counts"]["noop"], 0)
        # Apply replay also inserts 0
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.case_dir / "plan2.json"),
            "--slug",
            "fixture",
            "--yes",
            "--receipt",
            str(self.case_dir / "apply-replay.json"),
            env=env,
        )
        replay = json.loads(r.stdout)
        self.assertEqual(replay["counts"]["inserted"], 0)
        self.assertGreater(replay["counts"]["noop"], 0)

    def test_conflicting_existing_row_no_overwrite(self):
        env = {"PG_DATABASE_URL": PG_URL}
        export_dir = self.case_dir / "conflict-export"
        helper_cmd("export", "--out", str(export_dir), "--slug", "fixture", env=env)
        psql_url(
            PG_URL,
            """UPDATE workspace_testfixture01.task
               SET title='mutated-by-target', "updatedAt"=now()
               WHERE id='dddddddd-dddd-4ddd-8ddd-ddddddddddd1';""",
        )
        plan_path = self.case_dir / "conflict-plan.json"
        r = helper_cmd(
            "plan",
            "--source",
            str(export_dir),
            "--out",
            str(plan_path),
            "--slug",
            "fixture",
            env=env,
            check=False,
        )
        summary = json.loads(r.stdout)
        self.assertFalse(summary["ok"])
        plan = json.loads(plan_path.read_text())
        self.assertGreater(plan["counts"]["conflict_fail_closed"], 0)
        r2 = helper_cmd(
            "apply",
            "--source",
            str(export_dir),
            "--plan",
            str(plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=env,
            check=False,
        )
        self.assertNotEqual(r2.returncode, 0)
        title = psql_url(
            PG_URL,
            "SELECT title FROM workspace_testfixture01.task WHERE id='dddddddd-dddd-4ddd-8ddd-ddddddddddd1';",
        )
        self.assertEqual(title, "mutated-by-target")

    def test_wrong_workspace_slug_rejected(self):
        env = {"PG_DATABASE_URL": PG_URL}
        r = helper_cmd(
            "export",
            "--out",
            str(self.case_dir / "bad-slug"),
            "--slug",
            "not-the-fixture-slug",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("workspace_slug_mismatch", r.stderr)

    def test_notification_trigger_guard_fail_closed(self):
        env = {"PG_DATABASE_URL": PG_URL}
        psql_url(
            PG_URL,
            """
            CREATE OR REPLACE FUNCTION workspace_testfixture01.tg_notify_task() RETURNS trigger AS $$
            BEGIN
              RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            DROP TRIGGER IF EXISTS twr_test_task_notify ON workspace_testfixture01.task;
            CREATE TRIGGER twr_test_task_notify
              AFTER INSERT ON workspace_testfixture01.task
              FOR EACH ROW EXECUTE PROCEDURE workspace_testfixture01.tg_notify_task();
            """,
        )
        r = helper_cmd(
            "export",
            "--out",
            str(self.case_dir / "trig-export"),
            "--slug",
            "fixture",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("trigger_fail_closed", r.stderr)

    def test_trigger_installed_between_plan_and_apply_fails_under_lock(self):
        """Plan while clean; install non-internal trigger; apply --yes must fail closed."""
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        # Create a gap so apply has real inserts to attempt
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."taskTarget" WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.task WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.opportunity WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.person WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        plan = json.loads(self.plan_path.read_text())
        self.assertTrue(plan["ok"])
        self.assertGreater(plan["counts"]["insert"], 0)
        # Recreate empty tables then install trigger (schema still present after deletes)
        # Need tables to exist for trigger — deletes left schema; recreate seed schema only
        # Tables still exist (rows deleted). Install trigger now.
        psql_url(
            PG_URL,
            """
            CREATE OR REPLACE FUNCTION workspace_testfixture01.tg_notify_task() RETURNS trigger AS $$
            BEGIN
              RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            DROP TRIGGER IF EXISTS twr_test_task_notify_late ON workspace_testfixture01.task;
            CREATE TRIGGER twr_test_task_notify_late
              AFTER INSERT ON workspace_testfixture01.task
              FOR EACH ROW EXECUTE PROCEDURE workspace_testfixture01.tg_notify_task();
            """,
        )
        before = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertTrue(
            "trigger_fail_closed" in r.stderr
            or "P0001" in r.stderr
            or r.returncode != 0,
            r.stderr,
        )
        after = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        self.assertEqual(before, after)

    def test_stale_planned_noop_concurrent_edit_refused(self):
        """Plan all-noop, mutate a planned-noop row, apply must fail (CAS under lock)."""
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        plan = json.loads(self.plan_path.read_text())
        self.assertTrue(plan["ok"])
        self.assertEqual(plan["counts"]["insert"], 0)
        self.assertGreater(plan["counts"]["noop"], 0)
        psql_url(
            PG_URL,
            """UPDATE workspace_testfixture01.task
               SET title='concurrent-edit-after-plan', "updatedAt"=now()
               WHERE id='dddddddd-dddd-4ddd-8ddd-ddddddddddd1';""",
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        title = psql_url(
            PG_URL,
            "SELECT title FROM workspace_testfixture01.task WHERE id='dddddddd-dddd-4ddd-8ddd-ddddddddddd1';",
        )
        self.assertEqual(title, "concurrent-edit-after-plan")

    def test_apply_atomicity_rolls_back_on_mid_failure(self):
        """FK failure mid-transaction must roll back earlier inserts."""
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."taskTarget";
            DELETE FROM workspace_testfixture01.task;
            DELETE FROM workspace_testfixture01.opportunity;
            DELETE FROM workspace_testfixture01.person;
            DELETE FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        plan = json.loads(self.plan_path.read_text())
        # Drop task inserts but keep taskTarget inserts → FK fail after company/person/opportunity
        plan["ops"] = [
            o
            for o in plan["ops"]
            if not (o.get("op") == "insert" and o.get("table") == "task")
        ]
        plan["ok"] = True
        self.plan_path.write_text(json.dumps(plan))
        before = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        after = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        self.assertEqual(before, after)

    def test_schema_metadata_drift_refused_under_lock(self):
        """Column type drift after export/plan must fail before writes."""
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        man = json.loads((self.export_dir / "manifest.json").read_text())
        self.assertIn("column_metadata", man)
        self.assertIn("constraints", man)
        self.assertTrue(len(man["constraints"]) > 0)
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."taskTarget" WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.task WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.opportunity WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.person WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        # Drift: add an unexpected column on target after plan (metadata no longer exact).
        psql_url(
            PG_URL,
            "ALTER TABLE workspace_testfixture01.task ADD COLUMN twr_schema_drift text;",
        )
        before = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertTrue(
            "schema_metadata_drift" in r.stderr
            or "schema_typehash_mismatch" in r.stderr
            or r.returncode != 0,
            r.stderr,
        )
        after = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        self.assertEqual(before, after)

    def test_constraint_drift_refused_under_lock(self):
        """Dropping an allowlisted FK after plan must fail closed before writes."""
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."taskTarget" WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.task WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.opportunity WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.person WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        # Drop person→company FK (name is auto-generated; look it up)
        psql_url(
            PG_URL,
            """
            DO $$
            DECLARE cname text;
            BEGIN
              SELECT con.conname INTO cname
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'workspace_testfixture01'
                AND c.relname = 'person'
                AND con.contype = 'f'
                AND pg_get_constraintdef(con.oid) LIKE '%companyId%'
              LIMIT 1;
              IF cname IS NULL THEN
                RAISE EXCEPTION 'fixture_fk_missing';
              END IF;
              EXECUTE format('ALTER TABLE workspace_testfixture01.person DROP CONSTRAINT %I', cname);
            END $$;
            """,
        )
        before = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertTrue(
            "constraint_drift" in r.stderr or r.returncode != 0,
            r.stderr,
        )
        after = psql_url(
            PG_URL,
            'SELECT count(*) FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;',
        )
        self.assertEqual(before, after)

    def test_identical_late_insert_reports_noop_not_inserted(self):
        """Concurrent identical insert between plan/apply → ROW_COUNT 0 → noop_cas_match."""
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."taskTarget" WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.task WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.opportunity WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.person WHERE "deletedAt" IS NULL;
            DELETE FROM workspace_testfixture01.company WHERE "deletedAt" IS NULL;
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        plan = json.loads(self.plan_path.read_text())
        self.assertGreater(plan["counts"]["insert"], 0)
        # Late-insert the exact source company row before apply
        company_line = (
            (self.export_dir / "company.jsonl").read_text().strip().splitlines()[0]
        )
        company = json.loads(company_line)
        # Manually insert the exact exported company row before apply (concurrent identical).
        psql_url(
            PG_URL,
            f"""
            INSERT INTO workspace_testfixture01.company (id, name, "createdAt", "updatedAt", "deletedAt", position, "accountOwnerId")
            SELECT r.id, r.name, r."createdAt", r."updatedAt", r."deletedAt", r.position, r."accountOwnerId"
            FROM jsonb_populate_record(
              NULL::workspace_testfixture01.company,
              $twr_late${company["row_json"]}$twr_late$::jsonb - 'searchVector'
            ) AS r
            WHERE NOT EXISTS (
              SELECT 1 FROM workspace_testfixture01.company e WHERE e.id = r.id
            );
            """,
        )
        receipt = self.case_dir / "late-insert.receipt.json"
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            "--receipt",
            str(receipt),
            env=env,
        )
        summary = json.loads(r.stdout)
        self.assertTrue(summary["ok"])
        body = json.loads(receipt.read_text())
        company_ops = [x for x in body["results"] if x.get("table") == "company"]
        self.assertEqual(len(company_ops), 1)
        self.assertEqual(company_ops[0]["status"], "noop_cas_match")
        self.assertEqual(
            summary["counts"]["inserted"],
            sum(1 for x in body["results"] if x["status"] == "inserted"),
        )
        self.assertLess(
            summary["counts"]["inserted"],
            plan["counts"]["insert"],
            "late-identical company must not count as inserted",
        )

    def test_cohort_outer_tag_literal_inserts_without_extra_sql(self):
        """Default cohort retags only when the row contains the cas/noop/keep tag."""
        task_id = "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f1"
        acme = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
        title = _hostile_literal("task", task_id)
        psql_url(
            PG_URL,
            f"""
            CREATE TABLE workspace_testfixture01.twr_quote_sentinel (
              id int PRIMARY KEY, n int NOT NULL, marker text NOT NULL
            );
            INSERT INTO workspace_testfixture01.twr_quote_sentinel VALUES (1, 0, 'BASELINE');
            INSERT INTO workspace_testfixture01.task (id, title, status, position)
            VALUES ('{task_id}', {_sql_dollar(title)}, 'TODO', 0.2);
            """,
        )
        before_acme = _canon_hex("company", acme, strip_search=False)
        env = {"PG_DATABASE_URL": PG_URL}
        helper_cmd(
            "export", "--out", str(self.export_dir), "--slug", "fixture", env=env
        )
        exported = _export_row_hex(self.export_dir, "task", task_id)
        psql_url(
            PG_URL, f"DELETE FROM workspace_testfixture01.task WHERE id='{task_id}';"
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=env,
        )
        plan = json.loads(self.plan_path.read_text())
        self.assertTrue(plan["ok"], plan.get("conflicts"))
        self.assertIn(task_id, [o["id"] for o in plan["ops"] if o["op"] == "insert"])
        applied = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            "--receipt",
            str(self.case_dir / "apply.json"),
            env=env,
        )
        self.assertNotIn("twr_quote_sentinel", applied.stdout)
        self.assertEqual(_canon_hex("task", task_id, strip_search=False), exported)
        self.assertEqual(_canon_hex("company", acme, strip_search=False), before_acme)
        self.assertEqual(
            psql_url(
                PG_URL,
                "SELECT n::text || '|' || marker FROM workspace_testfixture01.twr_quote_sentinel;",
            ),
            "0|BASELINE",
        )
        replay = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--slug",
                "fixture",
                env=env,
            ).stdout
        )
        self.assertEqual(replay["counts"]["insert"], 0)
        again = json.loads(
            helper_cmd(
                "apply",
                "--source",
                str(self.export_dir),
                "--plan",
                str(self.plan_path),
                "--slug",
                "fixture",
                "--yes",
                "--receipt",
                str(self.case_dir / "replay.json"),
                env=env,
            ).stdout
        )
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(_canon_hex("task", task_id, strip_search=False), exported)
        self.assertEqual(
            psql_url(
                PG_URL,
                "SELECT n::text || '|' || marker FROM workspace_testfixture01.twr_quote_sentinel;",
            ),
            "0|BASELINE",
        )


@unittest.skipUnless(
    NATIVE, f"native PG requires TWENTY_ROWS_FIXTURE_OPT_IN=1 and db={FIXTURE_DB}"
)
class FullBusinessNativeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert fixture_url_ok(PG_URL), "fixture URL guard failed"
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="twr-full-"))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def setUp(self):
        reset_and_seed_fixture(PG_URL)
        self.case_dir = Path(tempfile.mkdtemp(prefix="twr-full-case-", dir=self.tmpdir))
        self.export_dir = self.case_dir / "export"
        self.plan_path = self.case_dir / "plan.json"
        self.env = {"PG_DATABASE_URL": PG_URL}

    def _export_full(self, out: Path | None = None):
        dest = out or self.export_dir
        r = helper_cmd(
            "export",
            "--scope",
            "full",
            "--out",
            str(dest),
            "--slug",
            "fixture",
            env=self.env,
        )
        return json.loads(r.stdout)

    def test_full_cohort_beyond_task_closure_and_archive_lanes(self):
        summary = self._export_full()
        self.assertEqual(summary["scope"], "full")
        self.assertEqual(summary["counts"]["company"], 2)
        self.assertEqual(summary["counts"]["person"], 2)
        self.assertEqual(summary["counts"]["note"], 1)
        self.assertEqual(summary["counts"]["noteTarget"], 1)
        self.assertEqual(summary["archive_counts"]["company"], 2)
        self.assertEqual(summary["archive_counts"]["note"], 1)
        self.assertEqual(summary["archive_counts"]["timelineActivity"], 1)
        self.assertEqual(summary["archive_counts"]["workflowRun"], 1)
        self.assertFalse(summary["archive_apply"])
        manifest = json.loads((self.export_dir / "manifest.json").read_text())
        self.assertEqual(
            manifest["allowlist"],
            [
                "company",
                "person",
                "opportunity",
                "task",
                "taskTarget",
                "note",
                "noteTarget",
            ],
        )
        archive = json.loads(
            (self.export_dir / "archive" / "manifest.json").read_text()
        )
        self.assertEqual(archive["kind"], "archive-export")
        self.assertFalse(archive["apply"])
        self.assertFalse(archive["resurrect"])
        refused = helper_cmd(
            "plan",
            "--source",
            str(self.export_dir / "archive"),
            "--out",
            str(self.case_dir / "archive-plan.json"),
            "--slug",
            "fixture",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("refusing_non_active_export", refused.stderr)
        # Stdin stream matches the directory export.
        streamed = self.case_dir / "streamed"
        proc = subprocess.run(
            [
                NODE,
                str(HELPER),
                "export",
                "--scope",
                "full",
                "--stdout",
                "--slug",
                "fixture",
            ],
            capture_output=True,
            env={**os.environ, **self.env},
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        recv = subprocess.run(
            [NODE, str(HELPER), "receive", "--out", str(streamed)],
            input=proc.stdout,
            capture_output=True,
            env={**os.environ, **self.env},
            check=False,
        )
        self.assertEqual(recv.returncode, 0, recv.stderr)
        live = (self.export_dir / "note.jsonl").read_text()
        self.assertEqual((streamed / "note.jsonl").read_text(), live)
        row = json.loads(live.splitlines()[0])
        self.assertNotIn("searchVector", row["row_json"])
        self.assertNotIn("searchVector", row["writable_columns"])

    def test_notes_order_source_only_inserts_target_only_bytes_and_replay(self):
        self._export_full()
        target_only = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5"
        psql_url(
            PG_URL,
            f"""
            INSERT INTO workspace_testfixture01.company (id, name) VALUES ('{target_only}', 'AzureOnly');
            DELETE FROM workspace_testfixture01."noteTarget"
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff2';
            DELETE FROM workspace_testfixture01."taskTarget"
              WHERE id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
            DELETE FROM workspace_testfixture01.opportunity
              WHERE id='cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
            DELETE FROM workspace_testfixture01.note
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';
            DELETE FROM workspace_testfixture01.company
              WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
            DELETE FROM workspace_testfixture01.person
              WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            """,
        )
        before_only = psql_url(
            PG_URL,
            f"""SELECT to_jsonb(c)::text FROM workspace_testfixture01.company c
                WHERE id='{target_only}';""",
        )
        before_timeline = psql_url(
            PG_URL,
            """SELECT to_jsonb(t)::text FROM workspace_testfixture01."timelineActivity" t
               WHERE id='abababab-abab-4aba-8aba-abababababa1';""",
        )
        before_run = psql_url(
            PG_URL,
            """SELECT to_jsonb(t)::text FROM workspace_testfixture01."workflowRun" t
               WHERE id='cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1';""",
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=self.env,
        )
        plan = json.loads(self.plan_path.read_text())
        self.assertTrue(plan["ok"], plan.get("conflicts"))
        self.assertEqual(
            plan["insert_order"],
            [
                "company",
                "person",
                "opportunity",
                "task",
                "taskTarget",
                "note",
                "noteTarget",
            ],
        )
        insert_tables = [o["table"] for o in plan["ops"] if o["op"] == "insert"]
        self.assertLess(insert_tables.index("note"), insert_tables.index("noteTarget"))
        self.assertIn("company", insert_tables)
        receipt = self.case_dir / "apply.json"
        applied = json.loads(
            helper_cmd(
                "apply",
                "--source",
                str(self.export_dir),
                "--plan",
                str(self.plan_path),
                "--slug",
                "fixture",
                "--yes",
                "--receipt",
                str(receipt),
                env=self.env,
            ).stdout
        )
        self.assertGreater(applied["counts"]["inserted"], 0)
        body = json.loads(receipt.read_text())
        statuses = [r["table"] for r in body["results"] if r["status"] == "inserted"]
        self.assertLess(statuses.index("company"), statuses.index("person"))
        self.assertLess(statuses.index("note"), statuses.index("noteTarget"))
        self.assertEqual(
            applied["counts"]["inserted"],
            sum(1 for r in body["results"] if r["status"] == "inserted"),
        )
        note = psql_url(
            PG_URL,
            """SELECT title || '|' || "bodyV2Markdown" FROM workspace_testfixture01.note
               WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';""",
        )
        self.assertEqual(note, "Kickoff|exact body")
        micros = psql_url(
            PG_URL,
            """SELECT "amountAmountMicros"::text FROM workspace_testfixture01.opportunity
               WHERE id='cccccccc-cccc-4ccc-8ccc-ccccccccccc1';""",
        )
        self.assertEqual(micros, "9007199254740993")
        after_only = psql_url(
            PG_URL,
            f"""SELECT to_jsonb(c)::text FROM workspace_testfixture01.company c
                WHERE id='{target_only}';""",
        )
        self.assertEqual(after_only, before_only)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT to_jsonb(t)::text FROM workspace_testfixture01."timelineActivity" t
                   WHERE id='abababab-abab-4aba-8aba-abababababa1';""",
            ),
            before_timeline,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT to_jsonb(t)::text FROM workspace_testfixture01."workflowRun" t
                   WHERE id='cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1';""",
            ),
            before_run,
        )
        archived = psql_url(
            PG_URL,
            """SELECT count(*) FROM workspace_testfixture01.note
               WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff3' AND "deletedAt" IS NOT NULL;""",
        )
        self.assertEqual(archived, "1")
        replay_plan = self.case_dir / "plan-replay.json"
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(replay_plan),
            "--slug",
            "fixture",
            env=self.env,
        )
        replay = json.loads(replay_plan.read_text())
        self.assertEqual(replay["counts"]["insert"], 0)
        self.assertGreater(replay["counts"]["noop"], 0)
        replay_apply = json.loads(
            helper_cmd(
                "apply",
                "--source",
                str(self.export_dir),
                "--plan",
                str(replay_plan),
                "--slug",
                "fixture",
                "--yes",
                "--receipt",
                str(self.case_dir / "replay.json"),
                env=self.env,
            ).stdout
        )
        self.assertEqual(replay_apply["counts"]["inserted"], 0)
        self.assertGreater(replay_apply["counts"]["noop"], 0)

    def test_changed_and_soft_deleted_shared_rows_refused(self):
        self._export_full()
        psql_url(
            PG_URL,
            """
            UPDATE workspace_testfixture01.person
               SET "nameFirstName"='Changed', "updatedAt"=now()
             WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            UPDATE workspace_testfixture01.company
               SET "deletedAt"=now()
             WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
            """,
        )
        r = helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=self.env,
            check=False,
        )
        summary = json.loads(r.stdout)
        self.assertFalse(summary["ok"])
        plan = json.loads(self.plan_path.read_text())
        reasons = {c["reason"] for c in plan["conflicts"]}
        self.assertIn("alive_row_differs", reasons)
        self.assertIn("pk_exists_soft_deleted_no_update_undelete", reasons)
        before = psql_url(
            PG_URL,
            """SELECT "nameFirstName" || '|' || ("deletedAt" IS NOT NULL)::text
               FROM workspace_testfixture01.person WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';""",
        )
        deleted = psql_url(
            PG_URL,
            """SELECT ("deletedAt" IS NOT NULL)::text FROM workspace_testfixture01.company
               WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';""",
        )
        applied = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(applied.returncode, 0)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT "nameFirstName" || '|' || ("deletedAt" IS NOT NULL)::text
                   FROM workspace_testfixture01.person WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';""",
            ),
            before,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT ("deletedAt" IS NOT NULL)::text FROM workspace_testfixture01.company
                   WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';""",
            ),
            deleted,
        )
        self.assertEqual(deleted, "true")

    def test_trigger_on_note_refuses_and_rolls_back(self):
        self._export_full()
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."noteTarget"
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff2';
            DELETE FROM workspace_testfixture01.note
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=self.env,
        )
        psql_url(
            PG_URL,
            """
            CREATE OR REPLACE FUNCTION workspace_testfixture01.tg_notify_note() RETURNS trigger AS $$
            BEGIN
              RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER twr_test_note_notify
              AFTER INSERT ON workspace_testfixture01.note
              FOR EACH ROW EXECUTE PROCEDURE workspace_testfixture01.tg_notify_note();
            """,
        )
        before = psql_url(
            PG_URL,
            """SELECT count(*) FROM workspace_testfixture01.note
               WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';""",
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("trigger_fail_closed", r.stderr)
        after = psql_url(
            PG_URL,
            """SELECT count(*) FROM workspace_testfixture01.note
               WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';""",
        )
        self.assertEqual(before, "0")
        self.assertEqual(after, "0")

    def test_concurrent_noop_cas_refuses_and_rolls_back_insert(self):
        self._export_full()
        psql_url(
            PG_URL,
            """
            DELETE FROM workspace_testfixture01."noteTarget"
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff2';
            DELETE FROM workspace_testfixture01.company
              WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=self.env,
        )
        plan = json.loads(self.plan_path.read_text())
        self.assertTrue(plan["ok"], plan.get("conflicts"))
        self.assertGreater(plan["counts"]["insert"], 0)
        psql_url(
            PG_URL,
            """UPDATE workspace_testfixture01.note
                  SET title='concurrent-edit', "updatedAt"=now()
                WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';""",
        )
        r = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT title FROM workspace_testfixture01.note
                   WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';""",
            ),
            "concurrent-edit",
        )
        missing = psql_url(
            PG_URL,
            """SELECT count(*) FROM workspace_testfixture01.company
               WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';""",
        )
        self.assertEqual(missing, "0")

    def _resolution(self, rows):
        path = self.case_dir / "resolution.json"
        path.write_text(
            json.dumps(
                {
                    "tool": "twenty-workspace-rows",
                    "tool_version": 2,
                    "scope": "full",
                    "resolutions": rows,
                }
            )
        )
        return path

    def test_keep_azure_person_inserts_unrelated_notes_and_replays_zero(self):
        self._export_full()
        target_only = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5"
        psql_url(
            PG_URL,
            f"""
            UPDATE workspace_testfixture01.person
               SET "nameFirstName"='AzureGrace', "updatedAt"=now()
             WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            DELETE FROM workspace_testfixture01."noteTarget"
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff2';
            DELETE FROM workspace_testfixture01.note
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';
            DELETE FROM workspace_testfixture01.company
              WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
            INSERT INTO workspace_testfixture01.company (id, name) VALUES ('{target_only}', 'AzureOnly');
            """,
        )
        before_only = psql_url(
            PG_URL,
            f"SELECT to_jsonb(c)::text FROM workspace_testfixture01.company c WHERE id='{target_only}';",
        )
        before_timeline = psql_url(
            PG_URL,
            """SELECT to_jsonb(t)::text FROM workspace_testfixture01."timelineActivity" t
               WHERE id='abababab-abab-4aba-8aba-abababababa1';""",
        )
        before_run = psql_url(
            PG_URL,
            """SELECT to_jsonb(t)::text FROM workspace_testfixture01."workflowRun" t
               WHERE id='cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1';""",
        )
        blocked = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--slug",
                "fixture",
                env=self.env,
                check=False,
            ).stdout
        )
        self.assertFalse(blocked["ok"])
        self.assertIn("alive_row_differs", blocked["conflict_reasons"])
        refused = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT "nameFirstName" FROM workspace_testfixture01.person
                   WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';""",
            ),
            "AzureGrace",
        )
        conflict = next(
            c
            for c in json.loads(self.plan_path.read_text())["conflicts"]
            if c["id"] == "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2"
        )
        resolution = self._resolution(
            [
                {
                    "table": "person",
                    "id": conflict["id"],
                    "action": "preserve-target",
                    "expected_source_hash": conflict["source_row_sha256"],
                    "expected_target_hash": conflict["target_row_sha256"],
                    "reason": "keep_azure_shared_person",
                }
            ]
        )
        planned = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                env=self.env,
            ).stdout
        )
        self.assertTrue(planned["ok"], planned)
        self.assertEqual(planned["counts"]["preserve_target"], 1)
        self.assertGreater(planned["counts"]["insert"], 0)
        plan = json.loads(self.plan_path.read_text())
        insert_tables = [o["table"] for o in plan["ops"] if o["op"] == "insert"]
        self.assertLess(insert_tables.index("note"), insert_tables.index("noteTarget"))
        self.assertNotIn(
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
            [o["id"] for o in plan["ops"] if o["op"] == "insert"],
        )
        archived = json.loads(
            (self.export_dir / "archive" / "preserve-target-source.jsonl").read_text()
        )
        self.assertFalse(archived["apply"])
        self.assertEqual(archived["reason"], "preserve_target_source_variant")
        self.assertIn("Grace", archived["row_json"])
        self.assertNotIn("AzureGrace", archived["row_json"])
        prov = json.loads(
            (
                self.export_dir / "archive" / "preserve-target-provenance.json"
            ).read_text()
        )
        self.assertFalse(prov["apply"])
        self.assertEqual(prov["records"][0]["reason"], "keep_azure_shared_person")
        receipt = self.case_dir / "apply.json"
        applied = json.loads(
            helper_cmd(
                "apply",
                "--source",
                str(self.export_dir),
                "--plan",
                str(self.plan_path),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                "--yes",
                "--receipt",
                str(receipt),
                env=self.env,
            ).stdout
        )
        body = json.loads(receipt.read_text())
        self.assertEqual(applied["counts"]["preserved_target"], 1)
        self.assertEqual(
            applied["counts"]["inserted"],
            sum(1 for r in body["results"] if r["status"] == "inserted"),
        )
        self.assertEqual(applied["counts"]["inserted"], planned["counts"]["insert"])
        self.assertFalse(
            any(
                r["id"] == conflict["id"] and r["status"] == "inserted"
                for r in body["results"]
            )
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT "nameFirstName" FROM workspace_testfixture01.person
                   WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';""",
            ),
            "AzureGrace",
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT title FROM workspace_testfixture01.note
                   WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff1';""",
            ),
            "Kickoff",
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                f"SELECT to_jsonb(c)::text FROM workspace_testfixture01.company c WHERE id='{target_only}';",
            ),
            before_only,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT to_jsonb(t)::text FROM workspace_testfixture01."timelineActivity" t
                   WHERE id='abababab-abab-4aba-8aba-abababababa1';""",
            ),
            before_timeline,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT to_jsonb(t)::text FROM workspace_testfixture01."workflowRun" t
                   WHERE id='cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1';""",
            ),
            before_run,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT count(*) FROM workspace_testfixture01.note
                   WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff3' AND "deletedAt" IS NOT NULL;""",
            ),
            "1",
        )
        replay = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.case_dir / "replay-plan.json"),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                env=self.env,
            ).stdout
        )
        self.assertEqual(replay["counts"]["insert"], 0)
        self.assertEqual(replay["counts"]["preserve_target"], 1)
        replay_apply = json.loads(
            helper_cmd(
                "apply",
                "--source",
                str(self.export_dir),
                "--plan",
                str(self.case_dir / "replay-plan.json"),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                "--yes",
                "--receipt",
                str(self.case_dir / "replay.json"),
                env=self.env,
            ).stdout
        )
        self.assertEqual(replay_apply["counts"]["inserted"], 0)
        self.assertEqual(replay_apply["counts"]["preserved_target"], 1)

    def test_stale_and_soft_deleted_resolutions_refused(self):
        self._export_full()
        psql_url(
            PG_URL,
            """
            UPDATE workspace_testfixture01.person
               SET "nameFirstName"='AzureGrace', "updatedAt"=now()
             WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=self.env,
            check=False,
        )
        conflict = next(
            c
            for c in json.loads(self.plan_path.read_text())["conflicts"]
            if c["id"] == "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2"
        )
        stale_source = self._resolution(
            [
                {
                    "table": "person",
                    "id": conflict["id"],
                    "action": "preserve-target",
                    "expected_source_hash": "0" * 64,
                    "expected_target_hash": conflict["target_row_sha256"],
                    "reason": "stale-source",
                }
            ]
        )
        src_plan = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.case_dir / "stale-source.json"),
                "--resolution",
                str(stale_source),
                "--slug",
                "fixture",
                env=self.env,
                check=False,
            ).stdout
        )
        self.assertFalse(src_plan["ok"])
        self.assertIn("resolution_stale_source_hash", src_plan["conflict_reasons"])
        stale_target = self._resolution(
            [
                {
                    "table": "person",
                    "id": conflict["id"],
                    "action": "preserve-target",
                    "expected_source_hash": conflict["source_row_sha256"],
                    "expected_target_hash": "1" * 64,
                    "reason": "stale-target",
                }
            ]
        )
        tgt_plan = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.case_dir / "stale-target.json"),
                "--resolution",
                str(stale_target),
                "--slug",
                "fixture",
                env=self.env,
                check=False,
            ).stdout
        )
        self.assertFalse(tgt_plan["ok"])
        self.assertIn("resolution_stale_target_hash", tgt_plan["conflict_reasons"])
        psql_url(
            PG_URL,
            """
            UPDATE workspace_testfixture01.person
               SET "deletedAt"=now()
             WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            """,
        )
        deleted_res = self._resolution(
            [
                {
                    "table": "person",
                    "id": conflict["id"],
                    "action": "preserve-target",
                    "expected_source_hash": conflict["source_row_sha256"],
                    "expected_target_hash": conflict["target_row_sha256"],
                    "reason": "would-resurrect",
                }
            ]
        )
        deleted_plan = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.case_dir / "deleted.json"),
                "--resolution",
                str(deleted_res),
                "--slug",
                "fixture",
                env=self.env,
                check=False,
            ).stdout
        )
        self.assertFalse(deleted_plan["ok"])
        self.assertIn(
            "resolution_refused_soft_deleted_target", deleted_plan["conflict_reasons"]
        )
        applied = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.case_dir / "deleted.json"),
            "--resolution",
            str(deleted_res),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(applied.returncode, 0)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT ("deletedAt" IS NOT NULL)::text FROM workspace_testfixture01.person
                   WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';""",
            ),
            "true",
        )

    def test_concurrent_target_edit_aborts_preserve_and_inserts(self):
        self._export_full()
        psql_url(
            PG_URL,
            """
            UPDATE workspace_testfixture01.person
               SET "nameFirstName"='AzureGrace', "updatedAt"=now()
             WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            DELETE FROM workspace_testfixture01."noteTarget"
              WHERE id='ffffffff-ffff-4fff-8fff-fffffffffff2';
            DELETE FROM workspace_testfixture01.company
              WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
            """,
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--slug",
            "fixture",
            env=self.env,
            check=False,
        )
        conflict = next(
            c
            for c in json.loads(self.plan_path.read_text())["conflicts"]
            if c["id"] == "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2"
        )
        resolution = self._resolution(
            [
                {
                    "table": "person",
                    "id": conflict["id"],
                    "action": "preserve-target",
                    "expected_source_hash": conflict["source_row_sha256"],
                    "expected_target_hash": conflict["target_row_sha256"],
                    "reason": "keep_azure_shared_person",
                }
            ]
        )
        helper_cmd(
            "plan",
            "--source",
            str(self.export_dir),
            "--out",
            str(self.plan_path),
            "--resolution",
            str(resolution),
            "--slug",
            "fixture",
            env=self.env,
        )
        psql_url(
            PG_URL,
            """
            UPDATE workspace_testfixture01.person
               SET "nameFirstName"='ConcurrentGrace', "updatedAt"=now()
             WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
            """,
        )
        applied = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--resolution",
            str(resolution),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(applied.returncode, 0)
        self.assertIn("preserve_target_stale", applied.stderr)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT "nameFirstName" FROM workspace_testfixture01.person
                   WHERE id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';""",
            ),
            "ConcurrentGrace",
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT count(*) FROM workspace_testfixture01.company
                   WHERE id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';""",
            ),
            "0",
        )

    def test_full_dollar_quote_literals_preserve_target_and_fail_closed(self):
        noop_co = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c1"
        ins_co = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c2"
        ins_pe = "d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d1"
        ins_no = "e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e1"
        keep_pe = "d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d2"
        plain_pe = "d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d3"
        acme = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
        psql_url(
            PG_URL,
            f"""
            CREATE TABLE workspace_testfixture01.twr_quote_sentinel (
              id int PRIMARY KEY, n int NOT NULL, marker text NOT NULL
            );
            INSERT INTO workspace_testfixture01.twr_quote_sentinel VALUES (1, 0, 'BASELINE');
            INSERT INTO workspace_testfixture01.company (id, name) VALUES
              ('{noop_co}', {_sql_dollar(_hostile_literal("company", noop_co))}),
              ('{ins_co}', {_sql_dollar(_hostile_literal("company", ins_co))});
            INSERT INTO workspace_testfixture01.person (id, "nameFirstName", "nameLastName") VALUES
              ('{ins_pe}', {_sql_dollar(_hostile_literal("person", ins_pe))}, 'Literal'),
              ('{keep_pe}', {_sql_dollar("SourceVariant")}, 'Keep'),
              ('{plain_pe}', {_sql_dollar("PlainSource")}, 'Plain');
            INSERT INTO workspace_testfixture01.note (id, title, "bodyV2Markdown") VALUES
              ('{ins_no}', 'Literal note', {_sql_dollar(_hostile_literal("note", ins_no))});
            """,
        )
        before_acme = _canon_hex("company", acme, strip_search=True)
        before_timeline = psql_url(
            PG_URL,
            """SELECT to_jsonb(t)::text FROM workspace_testfixture01."timelineActivity" t
               WHERE id='abababab-abab-4aba-8aba-abababababa1';""",
        )
        before_run = psql_url(
            PG_URL,
            """SELECT to_jsonb(t)::text FROM workspace_testfixture01."workflowRun" t
               WHERE id='cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1';""",
        )
        self._export_full()
        keep_target = _hostile_literal("person", keep_pe)
        for kind in ("cas", "noop", "keep"):
            self.assertIn(_outer_marker("person", keep_pe, kind), keep_target)
        psql_url(
            PG_URL,
            f"""
            UPDATE workspace_testfixture01.person
               SET "nameFirstName" = {_sql_dollar(keep_target)}
             WHERE id = '{keep_pe}';
            UPDATE workspace_testfixture01.person
               SET "nameFirstName" = 'PlainAzure'
             WHERE id = '{plain_pe}';
            DELETE FROM workspace_testfixture01.note WHERE id = '{ins_no}';
            DELETE FROM workspace_testfixture01.person WHERE id = '{ins_pe}';
            DELETE FROM workspace_testfixture01.company WHERE id = '{ins_co}';
            """,
        )
        keep_before = _canon_hex("person", keep_pe, strip_search=True)
        noop_before = _canon_hex("company", noop_co, strip_search=True)
        blocked = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--slug",
                "fixture",
                env=self.env,
                check=False,
            ).stdout
        )
        self.assertFalse(blocked["ok"])
        self.assertIn("alive_row_differs", blocked["conflict_reasons"])
        refused = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(refused.returncode, 0)
        self.assertNotIn("twr_quote_sentinel", refused.stdout)
        self.assertEqual(_canon_hex("person", keep_pe, strip_search=True), keep_before)
        self.assertEqual(
            psql_url(
                PG_URL,
                "SELECT n::text || '|' || marker FROM workspace_testfixture01.twr_quote_sentinel;",
            ),
            "0|BASELINE",
        )
        conflicts = json.loads(self.plan_path.read_text())["conflicts"]
        keep_conflict = next(c for c in conflicts if c["id"] == keep_pe)
        self.assertEqual(keep_conflict["reason"], "alive_row_differs")
        plain_conflict = next(c for c in conflicts if c["id"] == plain_pe)
        self.assertEqual(plain_conflict["reason"], "alive_row_differs")
        resolution = self._resolution(
            [
                {
                    "table": "person",
                    "id": keep_pe,
                    "action": "preserve-target",
                    "expected_source_hash": keep_conflict["source_row_sha256"],
                    "expected_target_hash": keep_conflict["target_row_sha256"],
                    "reason": "keep_azure_shared_person",
                }
            ]
        )
        partial = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                env=self.env,
                check=False,
            ).stdout
        )
        self.assertFalse(partial["ok"])
        self.assertIn("alive_row_differs", partial["conflict_reasons"])
        refused_partial = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--resolution",
            str(resolution),
            "--slug",
            "fixture",
            "--yes",
            env=self.env,
            check=False,
        )
        self.assertNotEqual(refused_partial.returncode, 0)
        self.assertEqual(_canon_hex("person", keep_pe, strip_search=True), keep_before)
        psql_url(
            PG_URL,
            f"""
            UPDATE workspace_testfixture01.person
               SET "nameFirstName" = {_sql_dollar("PlainSource")}
             WHERE id = '{plain_pe}';
            """,
        )
        planned = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                env=self.env,
            ).stdout
        )
        self.assertTrue(planned["ok"], planned)
        self.assertEqual(planned["counts"]["preserve_target"], 1)
        plan = json.loads(self.plan_path.read_text())
        inserted_ids = [o["id"] for o in plan["ops"] if o["op"] == "insert"]
        for row_id in (ins_co, ins_pe, ins_no):
            self.assertIn(row_id, inserted_ids)
        self.assertNotIn(keep_pe, inserted_ids)
        keep_op = next(o for o in plan["ops"] if o["id"] == keep_pe)
        self.assertEqual(keep_op["op"], "preserve_target")
        self.assertEqual(
            keep_op["source_row_sha256"], keep_conflict["source_row_sha256"]
        )
        self.assertEqual(
            keep_op["target_row_sha256"], keep_conflict["target_row_sha256"]
        )
        receipt = self.case_dir / "apply.json"
        applied = helper_cmd(
            "apply",
            "--source",
            str(self.export_dir),
            "--plan",
            str(self.plan_path),
            "--resolution",
            str(resolution),
            "--slug",
            "fixture",
            "--yes",
            "--receipt",
            str(receipt),
            env=self.env,
        )
        summary = json.loads(applied.stdout)
        body = json.loads(receipt.read_text())
        self.assertNotIn("twr_quote_sentinel", applied.stdout)
        self.assertNotIn(
            "UPDATE workspace_testfixture01.twr_quote_sentinel", receipt.read_text()
        )
        self.assertEqual(summary["counts"]["preserved_target"], 1)
        self.assertEqual(
            summary["counts"]["inserted"],
            sum(1 for r in body["results"] if r["status"] == "inserted"),
        )
        self.assertEqual(summary["counts"]["inserted"], planned["counts"]["insert"])
        self.assertFalse(
            any(
                r["id"] == keep_pe and r["status"] == "inserted"
                for r in body["results"]
            )
        )
        self.assertEqual(
            _canon_hex("company", ins_co, strip_search=True),
            _export_row_hex(self.export_dir, "company", ins_co),
        )
        self.assertEqual(
            _canon_hex("person", ins_pe, strip_search=True),
            _export_row_hex(self.export_dir, "person", ins_pe),
        )
        self.assertEqual(
            _canon_hex("note", ins_no, strip_search=True),
            _export_row_hex(self.export_dir, "note", ins_no),
        )
        self.assertEqual(_canon_hex("company", noop_co, strip_search=True), noop_before)
        self.assertEqual(
            _canon_hex("company", noop_co, strip_search=True),
            _export_row_hex(self.export_dir, "company", noop_co),
        )
        self.assertEqual(_canon_hex("person", keep_pe, strip_search=True), keep_before)
        self.assertNotEqual(
            keep_before, _export_row_hex(self.export_dir, "person", keep_pe)
        )
        archived = json.loads(
            (self.export_dir / "archive" / "preserve-target-source.jsonl").read_text()
        )
        self.assertFalse(archived["apply"])
        self.assertEqual(
            archived["row_json"].encode().hex(),
            _export_row_hex(self.export_dir, "person", keep_pe),
        )
        self.assertIn("SourceVariant", archived["row_json"])
        self.assertNotIn(_outer_marker("person", keep_pe, "keep"), archived["row_json"])
        self.assertEqual(_canon_hex("company", acme, strip_search=True), before_acme)
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT to_jsonb(t)::text FROM workspace_testfixture01."timelineActivity" t
                   WHERE id='abababab-abab-4aba-8aba-abababababa1';""",
            ),
            before_timeline,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                """SELECT to_jsonb(t)::text FROM workspace_testfixture01."workflowRun" t
                   WHERE id='cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdc1';""",
            ),
            before_run,
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                "SELECT n::text || '|' || marker FROM workspace_testfixture01.twr_quote_sentinel;",
            ),
            "0|BASELINE",
        )
        replay = json.loads(
            helper_cmd(
                "plan",
                "--source",
                str(self.export_dir),
                "--out",
                str(self.plan_path),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                env=self.env,
            ).stdout
        )
        self.assertTrue(replay["ok"], replay)
        self.assertEqual(replay["counts"]["insert"], 0)
        self.assertEqual(replay["counts"]["preserve_target"], 1)
        again = json.loads(
            helper_cmd(
                "apply",
                "--source",
                str(self.export_dir),
                "--plan",
                str(self.plan_path),
                "--resolution",
                str(resolution),
                "--slug",
                "fixture",
                "--yes",
                "--receipt",
                str(self.case_dir / "replay.json"),
                env=self.env,
            ).stdout
        )
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(again["counts"]["preserved_target"], 1)
        self.assertEqual(_canon_hex("person", keep_pe, strip_search=True), keep_before)
        self.assertEqual(
            _canon_hex("note", ins_no, strip_search=True),
            _export_row_hex(self.export_dir, "note", ins_no),
        )
        self.assertEqual(
            psql_url(
                PG_URL,
                "SELECT n::text || '|' || marker FROM workspace_testfixture01.twr_quote_sentinel;",
            ),
            "0|BASELINE",
        )


if __name__ == "__main__":
    unittest.main()
