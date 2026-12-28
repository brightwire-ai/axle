"""Planner tests plus a native PostgreSQL 16 fixture for module-row-delta.

Books/Akaunting SQL is reviewed here. Executing it needs a local mysql or
mariadb client and server, which this workspace does not have. The Books
fixture SQL is tests/fixtures/module-row-delta-books.sql.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / "lib" / "module-row-delta.mjs"
SCHEMA = Path(__file__).resolve().parent / "fixtures" / "module-row-delta-planka.sql"
BOOKS_SQL = Path(__file__).resolve().parent / "fixtures" / "module-row-delta-books.sql"
SHELL = ROOT / "module-row-delta.sh"
NODE = os.environ.get("NODE", "node")

CARD_NEW = "1902616395129029962"
CARD_SHARED = "1873039077578638466"
CARD_AZURE = "1910429712233006455"
CARD_USER = "1902644128605275472"
COMMENT_NEW = "1902617112019469644"
TS = "2026-11-18 12:00:00+00"
LATER = "2026-11-19 15:00:00+00"
QUOTE_PAYLOAD = (
    "keep $ins_1$ $dry_1$ $upd_1$ $ins_2$ $dry_2$ $guard$; "
    "UPDATE DELETE "
    'it\'s "quoted" back\\slash café Δ'
)


def node_eval(script: str) -> str:
    env = os.environ.copy()
    env["MODULE_DELTA_AS_LIB"] = "1"
    r = subprocess.run(
        [NODE, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    if r.returncode != 0:
        raise AssertionError(f"node_eval failed\n{r.stderr}\n{r.stdout}")
    return r.stdout.strip()


def helper(*args: str, env: dict | None = None) -> subprocess.CompletedProcess:
    e = os.environ.copy()
    if env:
        e.update(env)
    return subprocess.run(
        [NODE, str(HELPER), *args], capture_output=True, text=True, env=e, check=False
    )


class PlannerTests(unittest.TestCase):
    def test_bigint_field_is_not_rounded(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const text = '{{"id": {CARD_NEW}, "list_id": 1000, "name": "snow"}}';
            const id = _test.extractJsonField(text, 'id');
            const rounded = String(Number('{CARD_NEW}'));
            console.log(JSON.stringify({{ id: id.value, kind: id.kind, rounded, distinct: id.value !== rounded }}));
            """
        )
        got = json.loads(out)
        self.assertEqual(got["id"], CARD_NEW)
        self.assertEqual(got["kind"], "number")
        self.assertTrue(got["distinct"])

    def test_scientific_notation_and_newest_are_refused(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            let sci = '';
            try {{ _test.extractJsonField('{{"id": 1e21}}', 'id'); }} catch (e) {{ sci = e.message; }}
            let newest = '';
            try {{
              _test.planMerge({{
                moduleName: 'planka', engine: 'postgres', columns: {{}},
                sourceRows: [], targetRows: [], resolutions: [{{ table: 'card', id: '1', choose: 'newest', row_sha256: '{"ab" * 32}' }}],
              }});
            }} catch (e) {{ newest = e.message; }}
            console.log(JSON.stringify({{ sci, newest }}));
            """
        )
        got = json.loads(out)
        self.assertIn("scientific_notation_refused", got["sci"])
        self.assertIn("timestamp_choice_refused", got["newest"])

    def test_three_way_and_books_target_only(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const row = (table, id, body, fks=[]) => ({{
              table, id, row_text: body, row_sha256: _test.sha256(body), full_digest: 'd'+id, fks,
            }});
            const company = row('companies', '1', '{{"id":"1","name":"Tenant D"}}');
            const contact = row('contacts', '1', '{{"id":"1","name":"Ada"}}');
            const contact2 = row('contacts', '2', '{{"id":"2","name":"Azure only"}}');
            const doc = row('documents', '1', '{{"id":"1","document_number":"INV-1"}}');
            const doc2 = row('documents', '2', '{{"id":"2","document_number":"INV-2"}}');
            const itemOk = row('document_items', '9', '{{"id":"9","document_id":"1","name":"line"}}',
              [{{ column: 'document_id', ref_table: 'documents', ref_id: '1' }}]);
            const itemMissing = row('document_items', '8', '{{"id":"8","document_id":"99","name":"orphan"}}',
              [{{ column: 'document_id', ref_table: 'documents', ref_id: '99' }}]);
            const changedSrc = row('contacts', '1', '{{"id":"1","name":"Ada source"}}');
            const changedTgt = row('contacts', '1', '{{"id":"1","name":"Ada azure"}}');
            const baseContact = row('contacts', '1', '{{"id":"1","name":"Ada base"}}');
            const columns = {{
              companies: [{{ name: 'id', not_null: true }}],
              contacts: [{{ name: 'id', not_null: true }}],
              documents: [{{ name: 'id', not_null: true }}],
              document_items: [{{ name: 'id', not_null: true }}, {{ name: 'document_id', not_null: true }}],
            }};
            const initial = _test.planMerge({{
              moduleName: 'books', engine: 'mysql', columns,
              sourceRows: [company, contact, doc, itemOk, itemMissing],
              targetRows: [company, contact, contact2, doc, doc2],
            }});
            const both = _test.planMerge({{
              moduleName: 'books', engine: 'mysql', columns,
              sourceRows: [changedSrc], targetRows: [changedTgt], baseRows: [baseContact],
            }});
            const onlySource = _test.planMerge({{
              moduleName: 'books', engine: 'mysql', columns,
              sourceRows: [changedSrc], targetRows: [baseContact], baseRows: [baseContact],
            }});
            const keep = _test.planMerge({{
              moduleName: 'books', engine: 'mysql', columns,
              sourceRows: [changedSrc], targetRows: [changedTgt],
              resolutions: [{{ table: 'contacts', id: '1', choose: 'target', row_sha256: changedTgt.row_sha256 }}],
            }});
            const ops = initial.plan.ops.map(o => o.op + ':' + o.table + ':' + o.id + ':' + (o.reason||''));
            console.log(JSON.stringify({{
              ok: initial.plan.ok,
              ops,
              both: both.plan.conflicts.map(c => c.reason),
              update: onlySource.plan.ops.filter(o => o.op === 'update').map(o => o.reason),
              keep: keep.plan.ops.filter(o => o.table === 'contacts' && o.id === '1').map(o => o.op + ':' + o.reason),
              archiveHasBody: initial.archive.some(a => a.row_text && a.row_text.includes('orphan')),
              planHasBody: JSON.stringify(initial.plan).includes('orphan'),
            }}));
            """
        )
        got = json.loads(out)
        self.assertFalse(got["ok"])
        self.assertIn("noop:companies:1:exact_match", got["ops"])
        self.assertIn("noop:contacts:1:exact_match", got["ops"])
        self.assertIn("preserve:contacts:2:target_only", got["ops"])
        self.assertIn("preserve:documents:2:target_only", got["ops"])
        self.assertIn("insert:document_items:9:source_only", got["ops"])
        self.assertTrue(
            any(
                op.startswith("conflict:document_items:8:missing_dependency")
                for op in got["ops"]
            )
        )
        self.assertNotIn("update:contacts:2", " ".join(got["ops"]))
        self.assertEqual(got["both"], ["concurrent_divergence"])
        self.assertEqual(got["update"], ["three_way_source"])
        self.assertEqual(got["keep"], ["preserve:explicit_keep_target"])
        self.assertTrue(got["archiveHasBody"])
        self.assertFalse(got["planHasBody"])

    def test_nullable_cycle_is_deferred_not_guessed(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const card = '{{"id": 1, "cover_attachment_id": 2}}';
            const att = '{{"id": 2, "card_id": 1}}';
            const row = (table, id, body, fks) => ({{ table, id, row_text: body, row_sha256: _test.sha256(body), full_digest: 'd', fks }});
            const merged = _test.planMerge({{
              moduleName: 'planka', engine: 'postgres',
              columns: {{
                card: [{{ name: 'id', not_null: true, generated: '' }}, {{ name: 'cover_attachment_id', not_null: false, generated: '' }}],
                attachment: [{{ name: 'id', not_null: true, generated: '' }}, {{ name: 'card_id', not_null: true, generated: '' }}],
              }},
              sourceRows: [
                row('card', '1', card, [{{ column: 'cover_attachment_id', ref_table: 'attachment', ref_id: '2' }}]),
                row('attachment', '2', att, [{{ column: 'card_id', ref_table: 'card', ref_id: '1' }}]),
              ],
              targetRows: [],
            }});
            console.log(JSON.stringify({{
              ok: merged.plan.ok,
              order: merged.plan.insert_order,
              ops: merged.plan.ops.map(o => o.op + ':' + o.table + ':' + o.reason),
            }}));
            """
        )
        got = json.loads(out)
        self.assertTrue(got["ok"])
        self.assertEqual(
            got["order"],
            [{"table": "card", "id": "1"}, {"table": "attachment", "id": "2"}],
        )
        self.assertTrue(any(op.startswith("defer_update:card:") for op in got["ops"]))

    def test_sql_refuses_delete_and_keeps_exact_id(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const id = '{CARD_NEW}';
            const text = '{{"id": ' + id + ', "name": "n"}}';
            const sourceByKey = new Map([['card\\0' + id, text]]);
            const plan = {{
              dry_run: false, module: 'planka', excluded_digests: {{}},
              counts: {{ preserve: 0, noop: 0 }},
              ops: [{{ op: 'insert', table: 'card', id, reason: 'source_only', source_row_sha256: _test.sha256(text) }}],
            }};
            const sql = _test.buildPgApplyScript({{
              alg: 'sha256', plan, sourceByKey, targetByKey: new Map(),
              columns: {{ card: [{{ name: 'id', not_null: true, generated: '' }}, {{ name: 'name', not_null: true, generated: '' }}] }},
            }});
            const rounded = String(Number(id));
            const books = _test.buildBooksApplyScript({{
              plan: {{ dry_run: true, ops: [{{ op: 'preserve', table: 'contacts', id: '2' }}] }},
              classification: {{ present: {{ contacts: 'ak_contacts' }} }},
              columns: {{ contacts: [{{ name: 'id', type: 'bigint', ordinal: 1, not_null: true }}, {{ name: 'name', type: 'varchar', ordinal: 2, not_null: true }}] }},
              desired: new Map(),
              targetRows: [{{ table: 'contacts', id: '2', row_text: '{{"id":"2","name":"Azure only"}}', full_digest: 'abc' }}],
            }});
            console.log(JSON.stringify({{
              hasId: sql.includes(id),
              hasRounded: rounded !== id && sql.includes(rounded),
              hasDelete: /\\bDELETE\\b/i.test(sql) || /\\bTRUNCATE\\b/i.test(sql),
              hasCas: sql.includes('IS NOT DISTINCT FROM') && sql.includes('NOT EXISTS'),
              insertsId: sql.includes('INSERT INTO public."card" ("id"'),
              booksNoBusinessWrite: !books.includes('INSERT INTO `ak_') && !books.includes('UPDATE `ak_') && !/\\bDELETE\\b/i.test(books),
              booksGuard: books.includes('CHECK (ok = 1)') && books.includes('FOR UPDATE') && !books.includes('1/0'),
              booksKeeps2: books.includes("'2'") && books.includes('ak_contacts'),
              booksCanonNullsPassword: _test.mysqlCanonicalExpr([
                {{ name: 'id', logical_table: 'users' }},
                {{ name: 'password', logical_table: 'users' }},
              ]).includes("':null'"),
              jsonNullSafe: _test.mysqlJsonValue('note').includes("JSON_TYPE") && _test.mysqlJsonValue('note').includes("WHEN 'NULL' THEN NULL"),
            }}));
            """
        )
        got = json.loads(out)
        self.assertTrue(got["hasId"])
        self.assertFalse(got["hasRounded"])
        self.assertFalse(got["hasDelete"])
        self.assertTrue(got["hasCas"])
        self.assertTrue(got["insertsId"])
        self.assertTrue(got["booksNoBusinessWrite"])
        self.assertTrue(got["booksGuard"])
        self.assertTrue(got["booksKeeps2"])
        self.assertTrue(got["booksCanonNullsPassword"])
        self.assertTrue(got["jsonNullSafe"])

    def test_outer_dollar_tag_leaves_the_body_unchanged(self):
        script = """
            import { _test } from '__HELPER__';
            const payload = __PAYLOAD__;
            const raw = 'DO $ins_1$\\n' + payload + '\\n$ins_1$;';
            const sealed = _test.sealOuterDollar(raw);
            const tag = sealed.match(/^\\s*DO\\s+(\\$[A-Za-z0-9_]*\\$)/)[1];
            const start = sealed.indexOf(tag) + tag.length;
            const end = sealed.lastIndexOf(tag);
            const body = sealed.slice(start, end);
            let deleteBare = '';
            try { _test.assertSqlSafe(['DELETE FROM card']); } catch (e) { deleteBare = e.message; }
            let deleteDo = '';
            try { _test.assertSqlSafe(['DO $t$\\nDELETE FROM card;\\n$t$;']); } catch (e) { deleteDo = e.message; }
            let literal = 'ok';
            try { _test.assertSqlSafe(['DO $t$\\nPERFORM $q$DELETE$q$;\\n$t$;']); } catch (e) { literal = e.message; }
            const columns = { card: [{ name: 'id', not_null: true, generated: '' }, { name: 'name', not_null: true, generated: '' }] };
            function generated(dry, op, baseText) {
              const plan = {
                dry_run: dry, module: 'planka', excluded_digests: {},
                counts: { preserve: 0, noop: 0 },
                ops: [{ op, table: 'card', id: '1' }],
              };
              const sourceByKey = new Map([['card\\0' + '1', payload]]);
              const targetByKey = new Map(baseText == null ? [] : [['card\\0' + '1', { table: 'card', id: '1', row_text: baseText, full_digest: 'abc' }]]);
              return _test.buildPgApplyScript({ alg: 'sha256', plan, sourceByKey, targetByKey, columns });
            }
            function checked(sql) {
              const parts = _test.splitSqlScript(sql);
              const allowed = /^(begin|set\\s+local|lock\\s+table|do\\s+\\$|create\\s+temp\\s+table\\s+mrd_status|insert\\s+into\\s+mrd_status|select\\s+coalesce|commit)\\b/i;
              return {
                allowed: parts.every((part) => allowed.test(part.trim())),
                outer: parts.every((part) => {
                  const found = /^\\s*DO\\s+(\\$[A-Za-z0-9_]*\\$)/.exec(part);
                  if (!found) return true;
                  const mark = found[1];
                  const from = found.index + found[0].length;
                  const close = part.lastIndexOf(mark);
                  return close > from && !part.slice(from, close).includes(mark);
                }),
                sentinel: sql.includes("table_name <> '__none__'"),
                payload: sql.includes(payload),
              };
            }
            const live = generated(false, 'insert', null);
            const dry = generated(true, 'insert', null);
            const upd = generated(false, 'update', '{"name":"old"}');
            console.log(JSON.stringify({
              bodyExact: body === '\\n' + payload + '\\n',
              tagMoved: tag !== '$ins_1$',
              tagUses: sealed.split(tag).length - 1,
              payloadUses: sealed.split('$ins_1$').length - 1,
              deleteBare, deleteDo, literal,
              live: checked(live), dry: checked(dry), upd: checked(upd),
              liveNoIns: !/DO\\s+\\$ins_1\\$/.test(live),
              dryNoDry: !/DO\\s+\\$dry_1\\$/.test(dry),
              updNoUpd: !/DO\\s+\\$upd_1\\$/.test(upd),
            }));
            """
        script = script.replace("__HELPER__", HELPER.as_posix()).replace(
            "__PAYLOAD__", json.dumps(QUOTE_PAYLOAD)
        )
        got = json.loads(node_eval(script))
        self.assertTrue(got["bodyExact"])
        self.assertTrue(got["tagMoved"])
        self.assertEqual(got["tagUses"], 2)
        self.assertEqual(got["payloadUses"], 1)
        self.assertIn("unsafe_sql", got["deleteBare"])
        self.assertIn("unsafe_sql", got["deleteDo"])
        self.assertEqual(got["literal"], "ok")
        for kind in ("live", "dry", "upd"):
            self.assertTrue(got[kind]["allowed"], kind)
            self.assertTrue(got[kind]["outer"], kind)
            self.assertTrue(got[kind]["sentinel"], kind)
            self.assertTrue(got[kind]["payload"], kind)
        self.assertTrue(got["liveNoIns"])
        self.assertTrue(got["dryNoDry"])
        self.assertTrue(got["updNoUpd"])

    def test_books_prefix_classification(self):
        out = node_eval(
            f"""
            import {{ _test }} from '{HELPER.as_posix()}';
            const known = ['ak_companies','ak_contacts','ak_documents','ak_transactions','ak_sessions'];
            const ok = _test.classifyBooksTables(known);
            const withUsers = _test.classifyBooksTables(known.concat(['ak_user_companies']));
            let extra = '';
            try {{ _test.classifyBooksTables(known.concat(['ak_mystery'])); }} catch (e) {{ extra = e.message; }}
            let ambiguous = '';
            try {{ _test.classifyBooksTables(['companies','ak_companies','ak_contacts','ak_documents','ak_transactions']); }} catch (e) {{ ambiguous = e.message; }}
            const full = (p) => [p + 'companies', p + 'contacts', p + 'documents', p + 'transactions', p + 'user_companies'];
            let two = '';
            try {{ _test.classifyBooksTables(full('ak_').concat(full('zz_'))); }} catch (e) {{ two = e.message; }}
            const live = ['accounts','categories','companies','contact_persons','contacts','currencies','dashboards','document_histories','document_item_taxes','document_items','document_totals','documents','email_templates','failed_jobs','firewall_ips','firewall_logs','item_taxes','items','jobs','media','mediables','migrations','module_histories','modules','notifications','password_resets','permissions','personal_access_tokens','reconciliations','recurring','reports','role_permissions','roles','sessions','settings','taxes','transaction_taxes','transactions','transfers','user_companies','user_dashboards','user_invitations','user_permissions','user_roles','users','widgets'];
            const liveClass = _test.classifyBooksTables(live.map((name) => 'et1_' + name));
            let composite = '';
            try {{ _test.assertBooksPrimaryKey('reports', ['company_id', 'id']); }} catch (e) {{ composite = e.message; }}
            let mediables = 'ok';
            try {{ _test.assertBooksPrimaryKey('mediables', ['media_id', 'mediable_type', 'mediable_id', 'tag']); }} catch (e) {{ mediables = e.message; }}
            console.log(JSON.stringify({{
              prefix: ok.prefix,
              contacts: ok.present.contacts,
              userCompanies: withUsers.present.user_companies,
              extra,
              ambiguous,
              two,
              liveCount: Object.keys(liveClass.present).length,
              contactPersons: liveClass.present.contact_persons,
              composite,
              mediables,
              defaultGenerated: _test.mysqlColumnGenerated('DEFAULT_GENERATED'),
              virtualGenerated: _test.mysqlColumnGenerated('VIRTUAL GENERATED'),
            }}));
            """
        )
        got = json.loads(out)
        self.assertEqual(got["prefix"], "ak_")
        self.assertEqual(got["contacts"], "ak_contacts")
        self.assertEqual(got["userCompanies"], "ak_user_companies")
        self.assertIn("unclassified_tables", got["extra"])
        self.assertIn("ambiguous_prefix", got["ambiguous"])
        self.assertIn("ambiguous_prefix:2", got["two"])
        self.assertEqual(got["liveCount"], 46)
        self.assertEqual(got["contactPersons"], "et1_contact_persons")
        self.assertIn("unsupported_pk", got["composite"])
        self.assertEqual(got["mediables"], "ok")
        self.assertEqual(got["defaultGenerated"], "")
        self.assertEqual(got["virtualGenerated"], "s")
        src = HELPER.read_text()
        self.assertIn("ORDER BY row_digest", src)
        self.assertNotIn("ORDER BY t.id", src)
        self.assertNotIn('CAST(${bt("id")} AS CHAR), CHAR(0)', src)
        text = BOOKS_SQL.read_text()
        self.assertIn("id 2 is Azure-only", text)
        upper = text.upper()
        self.assertNotIn("DELETE ", upper)
        self.assertNotIn("DROP TABLE", upper)
        self.assertIn("CREATE TABLE ak_contacts", text)
        self.assertIn("CREATE TABLE ak_sessions", text)
        self.assertIn("CREATE TABLE ak_user_companies", text)
        self.assertIn('"index" integer PRIMARY KEY', SCHEMA.read_text())
        self.assertIn("migration_time timestamptz", SCHEMA.read_text())

    def test_shell_help_and_books_fixture_has_no_destructive_sql(self):
        r = subprocess.run(["bash", "-n", str(SHELL)], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = subprocess.run([str(SHELL), "help"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        usage = json.loads(r.stdout)
        self.assertIn("dry-run", json.dumps(usage["defaults"]))
        self.assertTrue(any("notification" in item for item in usage["refuses"]))


def _free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def _psql(env: dict, sql: str, db: str | None = None) -> subprocess.CompletedProcess:
    e = os.environ.copy()
    e.update(env)
    if db:
        e["PGDATABASE"] = db
    return subprocess.run(
        ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-q"],
        input=sql,
        capture_output=True,
        text=True,
        env=e,
        check=False,
    )


def _parents(password: str) -> str:
    return f"""
INSERT INTO user_account (id, email, name, password, created_at, updated_at)
VALUES (100, 'ada@example.com', 'Ada', '{password}', '{TS}', '{TS}');
INSERT INTO project (id, name, created_at, updated_at) VALUES (10, 'Matters', '{TS}', '{TS}');
INSERT INTO board (id, project_id, position, name, created_at, updated_at)
VALUES (100, 10, 1, 'Board', '{TS}', '{TS}');
INSERT INTO list (id, board_id, position, name, created_at, updated_at)
VALUES (1000, 100, 1, 'Doing', '{TS}', '{TS}');
INSERT INTO label (id, board_id, position, name, color) VALUES (2000, 100, 1, 'Red', 'red');
"""


def _card(
    cid: str,
    list_id: str,
    name: str,
    description: str,
    updated: str,
    creator: str = "100",
) -> str:
    return f"""
INSERT INTO card (id, board_id, list_id, creator_user_id, position, name, description, created_at, updated_at)
VALUES ({cid}, 100, {list_id}, {creator}, 1, '{name}', '{description}', '{TS}', '{updated}');
"""


class NativePgTests(unittest.TestCase):
    cluster = None

    @classmethod
    def setUpClass(cls):
        if (
            not shutil.which("initdb")
            or not shutil.which("pg_ctl")
            or not shutil.which("psql")
        ):
            if os.environ.get("MODULE_DELTA_REQUIRE_NATIVE") == "1":
                raise AssertionError("PostgreSQL 16 client tools are required")
            raise unittest.SkipTest("PostgreSQL 16 client tools are not installed")
        cls.tmp = tempfile.TemporaryDirectory(prefix="mrd-pg16-")
        data = Path(cls.tmp.name) / "data"
        port = _free_port()
        init = subprocess.run(
            [
                "initdb",
                "-D",
                str(data),
                "--username=mrd",
                "--auth=trust",
                "--encoding=UTF8",
                "--locale=C",
                "--no-sync",
            ],
            capture_output=True,
            text=True,
        )
        if init.returncode != 0:
            raise AssertionError(init.stderr[-2000:])
        log = Path(cls.tmp.name) / "pg.log"
        start = subprocess.run(
            [
                "pg_ctl",
                "-D",
                str(data),
                "-l",
                str(log),
                "-w",
                "-o",
                f"-k {cls.tmp.name} -p {port} -c listen_addresses=127.0.0.1",
                "start",
            ],
            capture_output=True,
            text=True,
        )
        if start.returncode != 0:
            tail = log.read_text()[-2000:] if log.exists() else ""
            raise AssertionError(f"{start.stderr}\n{tail}")
        cls.cluster = {"data": data, "port": port, "log": log}
        env = cls._env()
        made = _psql(env, "CREATE DATABASE mrd_fixture_db;", db="postgres")
        if made.returncode != 0:
            raise AssertionError(made.stderr)

    @classmethod
    def tearDownClass(cls):
        if cls.cluster:
            subprocess.run(
                ["pg_ctl", "-D", str(cls.cluster["data"]), "-w", "-m", "fast", "stop"],
                capture_output=True,
            )
        if getattr(cls, "tmp", None):
            cls.tmp.cleanup()

    @classmethod
    def _env(cls):
        return {
            "PGHOST": "127.0.0.1",
            "PGPORT": str(cls.cluster["port"]),
            "PGUSER": "mrd",
            "PGDATABASE": "mrd_fixture_db",
        }

    def _url(self) -> str:
        env = self._env()
        return f"postgresql://mrd@127.0.0.1:{env['PGPORT']}/mrd_fixture_db"

    def _reset(self):
        sql = "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;\n"
        sql += SCHEMA.read_text()
        r = _psql(self._env(), sql)
        if r.returncode != 0:
            raise AssertionError(r.stderr[-2000:])

    def _load(self, sql: str):
        r = _psql(self._env(), sql)
        if r.returncode != 0:
            raise AssertionError(r.stderr[-2000:])

    def _q(self, sql: str) -> str:
        r = subprocess.run(
            ["psql", "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"],
            input=sql,
            capture_output=True,
            text=True,
            env={**os.environ, **self._env()},
            check=False,
        )
        if r.returncode != 0:
            raise AssertionError(r.stderr[-2000:])
        return r.stdout.strip()

    def _export(self, directory: Path, role: str):
        r = helper(
            "export",
            "--module",
            "planka",
            "--role",
            role,
            "--out",
            str(directory),
            env={"DATABASE_URL": self._url()},
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def _plan(self, source: Path, target: Path, out: Path, **extra):
        args = [
            "plan",
            "--module",
            "planka",
            "--source",
            str(source),
            "--target",
            str(target),
            "--out",
            str(out),
        ]
        for key, value in extra.items():
            args.extend(["--" + key.replace("_", "-"), str(value)])
        r = helper(*args)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout), json.loads(out.read_text())

    def _apply(
        self,
        source: Path,
        target: Path,
        plan: Path,
        yes: bool = False,
        resolutions: Path | None = None,
        base: Path | None = None,
        identity_map: Path | None = None,
    ):
        args = [
            "apply",
            "--module",
            "planka",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
        ]
        if resolutions:
            args.extend(["--resolutions", str(resolutions)])
        if identity_map:
            args.extend(["--identity-map", str(identity_map)])
        if base:
            args.extend(["--base", str(base)])
        if yes:
            args.append("--yes")
        return helper(*args, env={"DATABASE_URL": self._url()})

    def _bundle_text(self, directory: Path) -> str:
        return "\n".join(p.read_text() for p in directory.iterdir() if p.is_file())

    def test_insert_preserve_replay_and_exact_bigint(self):
        self._reset()
        common = (
            _parents("target-secret-hash")
            + _card("42", "1000", "Same", "same", TS)
            + _card(CARD_SHARED, "1000", "Shared", "same-shared", TS)
        )
        common += _card(CARD_AZURE, "1000", "Azure only", "keep-me", TS)
        common += f"""
INSERT INTO comment (id, card_id, user_id, text, created_at, updated_at)
VALUES (500, 42, 100, 'equal', '{TS}', '{TS}');
INSERT INTO action (id, card_id, type, data) VALUES (7, 42, 'move', 'target-action');
INSERT INTO session (id, user_id, access_token) VALUES (8, 100, 'session-token-value');
INSERT INTO notification (id, user_id, data) VALUES (9, 100, 'target-notice');
"""
        self._load(common)
        work = Path(self.tmp.name) / "happy"
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(
            f"""
DELETE FROM card WHERE id = {CARD_AZURE};
INSERT INTO list (id, board_id, position, name, created_at, updated_at)
VALUES (3000, 100, 2, 'Source list', '{TS}', '{TS}');
"""
            + _card(CARD_NEW, "3000", "Source card", "from-gke", LATER)
            + f"""
INSERT INTO comment (id, card_id, user_id, text, created_at, updated_at)
VALUES ({COMMENT_NEW}, {CARD_NEW}, 100, 'source comment', '{TS}', '{LATER}');
UPDATE action SET data = 'source-action' WHERE id = 7;
UPDATE session SET access_token = 'source-session-token' WHERE id = 8;
UPDATE notification SET data = 'source-notice' WHERE id = 9;
UPDATE user_account SET password = 'source-secret-hash' WHERE id = 100;
"""
        )
        source_dir = work / "source"
        self._export(source_dir, "source")
        self._reset()
        self._load(common)
        blob = self._bundle_text(source_dir) + self._bundle_text(target_dir)
        self.assertNotIn("target-secret-hash", blob)
        self.assertNotIn("source-secret-hash", blob)
        self.assertNotIn("session-token-value", blob)
        self.assertNotIn("source-session-token", blob)
        card = json.loads(
            [
                line
                for line in (source_dir / "card.jsonl").read_text().splitlines()
                if CARD_NEW in line
            ][0]
        )
        self.assertEqual(card["id"], CARD_NEW)
        self.assertNotEqual(card["id"], str(int(float(CARD_NEW))))
        summary, plan = self._plan(source_dir, target_dir, work / "plan.json")
        self.assertTrue(summary["ok"], plan["conflicts"])
        self.assertEqual(plan["mode"], "initial")
        order = [(op["table"], op["id"]) for op in plan["insert_order"]]
        self.assertLess(order.index(("list", "3000")), order.index(("card", CARD_NEW)))
        self.assertLess(
            order.index(("card", CARD_NEW)), order.index(("comment", COMMENT_NEW))
        )
        self.assertTrue(
            any(op["op"] == "preserve" and op["id"] == CARD_AZURE for op in plan["ops"])
        )
        self.assertNotIn(CARD_NEW, json.dumps(plan.get("conflicts")))
        dry = self._apply(source_dir, target_dir, work / "plan.json", yes=False)
        self.assertEqual(dry.returncode, 0, dry.stderr)
        dry_body = json.loads(dry.stdout)
        self.assertTrue(dry_body["dry_run"])
        self.assertGreater(dry_body["counts"]["would_insert"], 0)
        self.assertEqual(
            self._q(f"SELECT count(*) FROM card WHERE id = {CARD_NEW}"), "0"
        )
        live = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertEqual(live.returncode, 0, live.stderr)
        body = json.loads(live.stdout)
        self.assertGreater(body["counts"]["inserted"], 0)
        self.assertEqual(
            self._q(f"SELECT id::text FROM card WHERE id = {CARD_NEW}"), CARD_NEW
        )
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_NEW}"), "from-gke"
        )
        self.assertEqual(
            self._q(f"SELECT text FROM comment WHERE id = {COMMENT_NEW}"),
            "source comment",
        )
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_AZURE}"), "keep-me"
        )
        self.assertEqual(
            self._q("SELECT data FROM action WHERE id = 7"), "target-action"
        )
        self.assertEqual(
            self._q(
                "SELECT access_token = 'session-token-value' FROM session WHERE id = 8"
            ),
            "t",
        )
        self.assertEqual(
            self._q(
                "SELECT password = 'target-secret-hash' FROM user_account WHERE id = 100"
            ),
            "t",
        )
        azure_digest = self._q(
            "SET TIME ZONE 'UTC'; "
            "SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') "
            f"FROM card t WHERE id = {CARD_AZURE}"
        )
        saved = json.loads(
            [
                line
                for line in (target_dir / "card.jsonl").read_text().splitlines()
                if f'"{CARD_AZURE}"' in line
            ][0]
        )
        self.assertEqual(azure_digest, saved["full_digest"])
        replay = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        again = json.loads(replay.stdout)
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(again["counts"]["updated"], 0)
        self.assertTrue(again["zero_insert_replay"])
        self.assertEqual(
            self._q(f"SELECT count(*) FROM card WHERE id = {CARD_NEW}"), "1"
        )

    def test_initial_conflict_ignores_newer_timestamp_until_hash(self):
        self._reset()
        self._load(
            _parents("target-secret-hash") + _card("42", "1000", "Same", "same", TS)
        )
        self._load(
            _card(CARD_SHARED, "1000", "Shared", "target-text", TS)
            + _card(CARD_AZURE, "1000", "Azure only", "keep-me", TS)
        )
        work = Path(self.tmp.name) / "conflict"
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(
            f"UPDATE card SET description = 'source-text', updated_at = '{LATER}' WHERE id = {CARD_SHARED};"
        )
        source_dir = work / "source"
        self._export(source_dir, "source")
        self._reset()
        self._load(
            _parents("target-secret-hash") + _card("42", "1000", "Same", "same", TS)
        )
        self._load(
            _card(CARD_SHARED, "1000", "Shared", "target-text", TS)
            + _card(CARD_AZURE, "1000", "Azure only", "keep-me", TS)
        )
        summary, plan = self._plan(source_dir, target_dir, work / "plan.json")
        self.assertFalse(summary["ok"])
        self.assertEqual(plan["conflicts"][0]["reason"], "initial_shared_divergence")
        self.assertTrue((work / "plan.conflicts.jsonl").exists())
        archived = work / "plan.conflicts.jsonl"
        self.assertIn("source-text", archived.read_text())
        self.assertNotIn("source-text", (work / "plan.json").read_text())
        refused = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("plan_has_conflicts", refused.stderr)
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_SHARED}"),
            "target-text",
        )
        src = json.loads(
            [
                line
                for line in (source_dir / "card.jsonl").read_text().splitlines()
                if CARD_SHARED in line
            ][0]
        )
        bad = work / "bad.json"
        bad.write_text(
            json.dumps(
                {
                    "tool": "module-row-delta",
                    "resolutions": [
                        {
                            "table": "card",
                            "id": CARD_SHARED,
                            "choose": "source",
                            "row_sha256": "0" * 64,
                        }
                    ],
                }
            )
        )
        bad_summary, _ = self._plan(
            source_dir, target_dir, work / "bad-plan.json", resolutions=bad
        )
        self.assertFalse(bad_summary["ok"])
        good = work / "good.json"
        good.write_text(
            json.dumps(
                {
                    "tool": "module-row-delta",
                    "resolutions": [
                        {
                            "table": "card",
                            "id": CARD_SHARED,
                            "choose": "source",
                            "row_sha256": src["row_sha256"],
                        }
                    ],
                }
            )
        )
        good_summary, good_plan = self._plan(
            source_dir, target_dir, work / "good-plan.json", resolutions=good
        )
        self.assertTrue(good_summary["ok"], good_plan["conflicts"])
        applied = self._apply(
            source_dir, target_dir, work / "good-plan.json", yes=True, resolutions=good
        )
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_SHARED}"),
            "source-text",
        )
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_AZURE}"), "keep-me"
        )
        self.assertEqual(
            self._q(
                "SELECT password = 'target-secret-hash' FROM user_account WHERE id = 100"
            ),
            "t",
        )

    def test_credential_user_and_missing_parent_conflict(self):
        self._reset()
        self._load(
            _parents("target-secret-hash") + _card("42", "1000", "Same", "same", TS)
        )
        work = Path(self.tmp.name) / "dep"
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(_card(CARD_USER, "1000", "Needs user", "x", TS, creator="100"))
        self._load(f"""
INSERT INTO user_account (id, email, name, password, created_at, updated_at)
VALUES (101, 'new@example.com', 'New', 'source-secret-hash', '{TS}', '{TS}');
UPDATE card SET creator_user_id = 101 WHERE id = {CARD_USER};
""")
        source_dir = work / "source"
        self._export(source_dir, "source")
        self.assertNotIn("source-secret-hash", self._bundle_text(source_dir))
        summary, plan = self._plan(source_dir, target_dir, work / "plan.json")
        reasons = {(c["table"], c["id"]): c["reason"] for c in plan["conflicts"]}
        self.assertTrue(
            any(
                op["op"] == "refused"
                and op["table"] == "user_account"
                and op["id"] == "101"
                and op["reason"] == "refusing_auth_state_copy"
                for op in plan["ops"]
            )
        )
        self.assertEqual(reasons[("card", CARD_USER)], "unknown_author")
        self.assertFalse(summary["ok"])

    def test_identity_map_keeps_azure_auth_and_webhook(self):
        self._reset()
        target_sql = _parents("target-secret-hash") + _card(
            "42", "1000", "Same", "same", TS
        )
        target_sql += """
INSERT INTO webhook (id, url, access_token) VALUES (70, 'https://azure.example/hook', 'azure-hook-secret');
INSERT INTO identity_provider_user (id, user_id, provider, subject) VALUES (3, 100, 'azure-ad', 'azure-subject');
"""
        self._load(target_sql)
        work = Path(self.tmp.name) / "auth"
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(_card(CARD_USER, "1000", "Mapped", "body", LATER, creator="100"))
        self._load(f"""
INSERT INTO user_account (id, email, name, password, created_at, updated_at)
VALUES (101, 'new@example.com', 'New', 'source-secret-hash', '{TS}', '{TS}');
UPDATE card SET creator_user_id = 101 WHERE id = {CARD_USER};
INSERT INTO webhook (id, url, access_token) VALUES (71, 'https://source.example/hook-secret-path', 'source-hook-secret');
INSERT INTO identity_provider_user (id, user_id, provider, subject) VALUES (4, 101, 'google', 'source-subject');
UPDATE user_account SET name = 'Source Ada' WHERE id = 100;
""")
        source_dir = work / "source"
        self._export(source_dir, "source")
        blob = self._bundle_text(source_dir) + self._bundle_text(target_dir)
        self.assertNotIn("hook-secret-path", blob)
        self.assertNotIn("source-hook-secret", blob)
        self.assertNotIn("azure-hook-secret", blob)
        self.assertNotIn("source-subject", blob)
        self._reset()
        self._load(target_sql)
        summary, plan = self._plan(source_dir, target_dir, work / "plan.json")
        self.assertFalse(summary["ok"])
        self.assertTrue(
            any(
                op["reason"] == "unknown_author" and op["id"] == CARD_USER
                for op in plan["conflicts"]
            )
        )
        self.assertNotIn("hook-secret-path", (work / "plan.json").read_text())
        refused = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(
            self._q("SELECT count(*) FROM user_account WHERE id = 101"), "0"
        )
        self.assertEqual(self._q("SELECT count(*) FROM webhook WHERE id = 71"), "0")
        ident = work / "map.json"
        ident.write_text(
            json.dumps(
                {
                    "tool": "module-row-delta",
                    "mappings": [
                        {
                            "table": "user_account",
                            "source_id": "101",
                            "target_id": "100",
                        }
                    ],
                }
            )
        )
        mapped, mapped_plan = self._plan(
            source_dir, target_dir, work / "mapped.json", identity_map=ident
        )
        self.assertTrue(mapped["ok"], mapped_plan["conflicts"])
        self.assertTrue(
            any(
                op["op"] == "refused" and op["table"] == "webhook" and op["id"] == "71"
                for op in mapped_plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "preserve"
                and op["table"] == "user_account"
                and op["reason"] == "auth_state_preserved"
                for op in mapped_plan["ops"]
            )
        )
        applied = self._apply(
            source_dir, target_dir, work / "mapped.json", yes=True, identity_map=ident
        )
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(
            self._q(f"SELECT creator_user_id::text FROM card WHERE id = {CARD_USER}"),
            "100",
        )
        self.assertEqual(
            self._q("SELECT count(*) FROM user_account WHERE id = 101"), "0"
        )
        self.assertEqual(self._q("SELECT count(*) FROM webhook WHERE id = 71"), "0")
        self.assertEqual(
            self._q("SELECT count(*) FROM identity_provider_user WHERE id = 4"), "0"
        )
        self.assertEqual(
            self._q("SELECT url FROM webhook WHERE id = 70"),
            "https://azure.example/hook",
        )
        self.assertEqual(
            self._q("SELECT subject FROM identity_provider_user WHERE id = 3"),
            "azure-subject",
        )
        self.assertEqual(self._q("SELECT name FROM user_account WHERE id = 100"), "Ada")
        self.assertEqual(
            self._q(
                "SELECT password = 'target-secret-hash' FROM user_account WHERE id = 100"
            ),
            "t",
        )

    def test_concurrent_target_write_aborts_and_preserves_it(self):
        self._reset()
        self._load(
            _parents("target-secret-hash")
            + _card("42", "1000", "Same", "same", TS)
            + _card(CARD_AZURE, "1000", "Azure only", "keep-me", TS)
        )
        work = Path(self.tmp.name) / "race"
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(_card(CARD_NEW, "1000", "Source card", "from-gke", LATER))
        source_dir = work / "source"
        self._export(source_dir, "source")
        summary, _ = self._plan(source_dir, target_dir, work / "plan.json")
        self.assertTrue(summary["ok"])
        self._reset()
        self._load(
            _parents("target-secret-hash")
            + _card("42", "1000", "Same", "same", TS)
            + _card(CARD_AZURE, "1000", "Azure only", "keep-me", TS)
        )
        self._load(
            f"UPDATE card SET description = 'concurrent-azure' WHERE id = {CARD_AZURE};"
        )
        applied = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertNotEqual(applied.returncode, 0)
        self.assertIn("baseline_drift", applied.stderr)
        self.assertEqual(
            self._q(f"SELECT count(*) FROM card WHERE id = {CARD_NEW}"), "0"
        )
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_AZURE}"),
            "concurrent-azure",
        )

    def test_three_way_update_and_concurrent_conflict(self):
        self._reset()
        self._load(
            _parents("target-secret-hash")
            + _card(CARD_SHARED, "1000", "Shared", "base-text", TS)
        )
        work = Path(self.tmp.name) / "three"
        base_dir = work / "base"
        self._export(base_dir, "base")
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(
            f"UPDATE card SET description = 'source-text', updated_at = '{LATER}' WHERE id = {CARD_SHARED};"
        )
        source_dir = work / "source"
        self._export(source_dir, "source")
        summary, plan = self._plan(
            source_dir, target_dir, work / "plan.json", base=base_dir
        )
        self.assertTrue(summary["ok"], plan["conflicts"])
        self.assertEqual(plan["mode"], "three-way")
        self.assertTrue(
            any(
                op["op"] == "update" and op["reason"] == "three_way_source"
                for op in plan["ops"]
            )
        )
        self._reset()
        self._load(
            _parents("target-secret-hash")
            + _card(CARD_SHARED, "1000", "Shared", "base-text", TS)
        )
        applied = self._apply(
            source_dir, target_dir, work / "plan.json", yes=True, base=base_dir
        )
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_SHARED}"),
            "source-text",
        )

        self._reset()
        self._load(
            _parents("target-secret-hash")
            + _card(CARD_SHARED, "1000", "Shared", "base-text", TS)
        )
        base_dir = work / "base2"
        self._export(base_dir, "base")
        self._load(
            f"UPDATE card SET description = 'target-text', updated_at = '{LATER}' WHERE id = {CARD_SHARED};"
        )
        target_dir = work / "target2"
        self._export(target_dir, "target")
        self._load(
            f"UPDATE card SET description = 'source-text', updated_at = '2026-11-20 00:00:00+00' WHERE id = {CARD_SHARED};"
        )
        source_dir = work / "source2"
        self._export(source_dir, "source")
        summary, plan = self._plan(
            source_dir, target_dir, work / "plan2.json", base=base_dir
        )
        self.assertFalse(summary["ok"])
        self.assertEqual(plan["conflicts"][0]["reason"], "concurrent_divergence")
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_SHARED}"),
            "source-text",
        )
        # The live row is the source text because this connection updated it after the target export.
        # Re-load the target image and prove apply does not run.
        self._load(
            f"UPDATE card SET description = 'target-text' WHERE id = {CARD_SHARED};"
        )
        refused = self._apply(
            source_dir, target_dir, work / "plan2.json", yes=True, base=base_dir
        )
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_SHARED}"),
            "target-text",
        )

    def test_trigger_and_unknown_table_fail_closed(self):
        self._reset()
        self._load(_parents("target-secret-hash"))
        self._load("""
CREATE FUNCTION mrd_forbid() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER mrd_trg BEFORE INSERT ON card FOR EACH ROW EXECUTE FUNCTION mrd_forbid();
""")
        work = Path(self.tmp.name) / "trig"
        r = helper(
            "export",
            "--module",
            "planka",
            "--role",
            "source",
            "--out",
            str(work / "out"),
            env={"DATABASE_URL": self._url()},
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("trigger_fail_closed", r.stderr)
        self.assertFalse((work / "out" / "manifest.json").exists())
        self._load("DROP TRIGGER mrd_trg ON card;")
        self._load("CREATE TABLE mystery (id bigint PRIMARY KEY);")
        r = helper(
            "export",
            "--module",
            "planka",
            "--role",
            "source",
            "--out",
            str(work / "mystery"),
            env={"DATABASE_URL": self._url()},
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("unclassified_tables", r.stderr)
        self.assertFalse((work / "mystery" / "manifest.json").exists())

    def test_excluded_rows_keep_count_without_an_id(self):
        self._reset()
        shape = """
ALTER TABLE notification_service DROP CONSTRAINT notification_service_pkey;
ALTER TABLE notification_service DROP COLUMN id;
INSERT INTO notification_service (name) VALUES ('opaque-mail'), ('opaque-mail');
INSERT INTO migration (id, name, batch, migration_time) VALUES
  (1, 'opaque-migration-name', 1, '2026-11-18 12:00:00+00'),
  (2, 'opaque-migration-name', 1, '2026-11-18 12:00:00+00');
INSERT INTO migration_lock ("index", is_locked) VALUES (1, 0);
INSERT INTO session (id, user_id, access_token) VALUES (8, 100, 'session-token-value');
"""
        self._load(_parents("target-secret-hash") + shape)
        work = Path(self.tmp.name) / "excl"
        target_dir = work / "target"
        self._export(target_dir, "target")
        self._load(_card(CARD_NEW, "1000", "Source card", "from-gke", LATER))
        source_dir = work / "source"
        self._export(source_dir, "source")
        blob = self._bundle_text(source_dir) + self._bundle_text(target_dir)
        self.assertNotIn("opaque-mail", blob)
        self.assertNotIn("opaque-migration-name", blob)
        self.assertNotIn("session-token-value", blob)
        self.assertNotIn("target-secret-hash", blob)
        manifest = json.loads((target_dir / "manifest.json").read_text())
        digest = self._q(
            "SET TIME ZONE 'UTC'; "
            "SELECT encode(sha256(convert_to(coalesce(("
            "SELECT string_agg(row_digest, E'\\n' ORDER BY row_digest) FROM ("
            "SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS row_digest "
            "FROM notification_service t) s), '') , 'UTF8')), 'hex');"
        )
        self.assertEqual(
            manifest["excluded_digests"]["notification_service"]["count"], 2
        )
        self.assertEqual(
            manifest["excluded_digests"]["notification_service"]["digest"], digest
        )
        self.assertEqual(manifest["excluded_digests"]["migration_lock"]["count"], 1)
        self.assertEqual(manifest["excluded_digests"]["migration"]["count"], 2)
        one = self._q(
            "BEGIN; "
            "DELETE FROM notification_service WHERE ctid = (SELECT ctid FROM notification_service LIMIT 1); "
            "SELECT encode(sha256(convert_to(coalesce(("
            "SELECT string_agg(row_digest, E'\\n' ORDER BY row_digest) FROM ("
            "SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS row_digest "
            "FROM notification_service t) s), '') , 'UTF8')), 'hex'); "
            "ROLLBACK;"
        )
        self.assertNotEqual(one, digest)
        self.assertEqual(self._q("SELECT count(*) FROM notification_service"), "2")
        summary, _ = self._plan(source_dir, target_dir, work / "plan.json")
        self.assertTrue(summary["ok"])
        emitted = helper(
            "emit-apply",
            "--module",
            "planka",
            "--yes",
            "--source",
            str(source_dir),
            "--target",
            str(target_dir),
            "--plan",
            str(work / "plan.json"),
            "--out",
            str(work / "apply.sql"),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        sql = (work / "apply.sql").read_text()
        for tag in (
            "$ex_migration_lock$",
            "$ex2_migration_lock$",
            "$ex_notification_service$",
        ):
            body = sql.split(tag)[1].split(tag)[0]
            self.assertIn("ORDER BY row_digest", body)
            self.assertNotIn("t.id", body)
            self.assertNotIn("string_agg(DISTINCT", body)
            self.assertNotIn("SELECT DISTINCT", body)
        self._reset()
        self._load(_parents("target-secret-hash") + shape)
        self._load('UPDATE migration_lock SET is_locked = 1 WHERE "index" = 1;')
        raced = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertNotEqual(raced.returncode, 0)
        self.assertIn("baseline_drift", raced.stderr)
        self.assertNotIn("opaque-migration-name", raced.stdout + raced.stderr)
        self.assertNotIn("opaque-mail", raced.stdout + raced.stderr)
        self.assertEqual(
            self._q('SELECT is_locked FROM migration_lock WHERE "index" = 1'), "1"
        )
        self.assertEqual(
            self._q(f"SELECT count(*) FROM card WHERE id = {CARD_NEW}"), "0"
        )
        self.assertEqual(self._q("SELECT count(*) FROM notification_service"), "2")
        self._load('UPDATE migration_lock SET is_locked = 0 WHERE "index" = 1;')
        live = self._apply(source_dir, target_dir, work / "plan.json", yes=True)
        self.assertEqual(live.returncode, 0, live.stderr)
        self.assertTrue(json.loads(live.stdout)["preservation_ok"])
        self.assertEqual(
            self._q('SELECT is_locked FROM migration_lock WHERE "index" = 1'), "0"
        )
        self.assertEqual(
            self._q("SELECT name FROM migration WHERE id = 1"), "opaque-migration-name"
        )
        self.assertEqual(
            self._q(
                "SELECT count(*) FROM notification_service WHERE name = 'opaque-mail'"
            ),
            "2",
        )
        self.assertEqual(
            self._q(f"SELECT description FROM card WHERE id = {CARD_NEW}"), "from-gke"
        )
        self.assertEqual(
            self._q(
                "SELECT access_token = 'session-token-value' FROM session WHERE id = 8"
            ),
            "t",
        )

    def _remote_apply(
        self,
        source: Path,
        target: Path,
        plan: Path,
        yes: bool = False,
        base: Path | None = None,
    ):
        args = [
            "remote-apply",
            "--module",
            "planka",
            "--role",
            "target",
            "--runner",
            "local",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
        ]
        if base:
            args.extend(["--base", str(base)])
        if yes:
            args.append("--yes")
        prefix = Path(self.tmp.name) / "pgmod"
        if not (prefix / "node_modules" / "pg").exists():
            installed = subprocess.run(
                ["npm", "install", "--prefix", str(prefix), "pg@8", "--silent"],
                capture_output=True,
                text=True,
                check=False,
            )
            if installed.returncode != 0:
                raise AssertionError(installed.stderr[-500:])
        return helper(
            *args, env={"DATABASE_URL": self._url(), "MRD_PG_PREFIX": str(prefix)}
        )

    def _assert_apply_sql(self, sql: str):
        script = """
            import { _test } from '__HELPER__';
            const sql = __SQL__;
            const parts = _test.splitSqlScript(sql);
            const allowed = /^(begin|set\\s+local|lock\\s+table|do\\s+\\$|create\\s+temp\\s+table\\s+mrd_status|insert\\s+into\\s+mrd_status|select\\s+coalesce|commit)\\b/i;
            const bad = parts.filter((part) => !allowed.test(part.trim())).map((part) => part.trim().slice(0, 80));
            const open = parts.filter((part) => {
              const found = /^\\s*DO\\s+(\\$[A-Za-z0-9_]*\\$)/.exec(part);
              if (!found) return false;
              const mark = found[1];
              const from = found.index + found[0].length;
              const close = part.lastIndexOf(mark);
              return close <= from || part.slice(from, close).includes(mark);
            }).length;
            console.log(JSON.stringify({ bad, open, sentinel: sql.includes("table_name <> '__none__'") }));
            """
        script = script.replace("__HELPER__", HELPER.as_posix()).replace(
            "__SQL__", json.dumps(sql)
        )
        got = json.loads(node_eval(script))
        self.assertEqual(got["bad"], [])
        self.assertEqual(got["open"], 0)
        self.assertTrue(got["sentinel"])
        for marker in (
            "$ins_1$",
            "$dry_1$",
            "$upd_1$",
            "$ins_2$",
            "$dry_2$",
            "$guard$",
            "UPDATE DELETE",
            "café",
            "Δ",
        ):
            self.assertIn(marker, sql)
        self.assertIn('\\"quoted\\"', sql)
        self.assertIn("back\\\\slash", sql)
        self.assertNotIn("DELETE FROM", sql)

    def _utf8_hex(self, expr: str) -> str:
        return self._q(f"SELECT encode(convert_to({expr}, 'UTF8'), 'hex')")

    def test_dollar_quote_payload_survives_apply_and_node_transport(self):
        self.assertNotIn("$mrdrow$", QUOTE_PAYLOAD)
        card_id = "424242"
        comment_id = "424243"
        quoted = f"$mrdrow${QUOTE_PAYLOAD}$mrdrow$"
        plain = _parents("target-secret-hash") + _card(
            "42", "1000", "Same", "plain", TS
        )
        self._reset()
        self._load(plain)
        work = Path(self.tmp.name) / "quote-ins"
        target = work / "target"
        self._export(target, "target")
        self._load(f"""
INSERT INTO card (id, board_id, list_id, creator_user_id, position, name, description, created_at, updated_at)
VALUES ({card_id}, 100, 1000, 100, 1, {quoted}, {quoted}, '{TS}', '{LATER}');
INSERT INTO comment (id, card_id, user_id, text, created_at, updated_at)
VALUES ({comment_id}, {card_id}, 100, {quoted}, '{TS}', '{LATER}');
""")
        source = work / "source"
        self._export(source, "source")
        card_row = json.loads(
            [
                line
                for line in (source / "card.jsonl").read_text().splitlines()
                if card_id in line
            ][0]
        )
        comment_row = json.loads(
            [
                line
                for line in (source / "comment.jsonl").read_text().splitlines()
                if comment_id in line
            ][0]
        )
        self.assertEqual(json.loads(card_row["row_text"])["name"], QUOTE_PAYLOAD)
        self.assertEqual(json.loads(card_row["row_text"])["description"], QUOTE_PAYLOAD)
        self.assertEqual(json.loads(comment_row["row_text"])["text"], QUOTE_PAYLOAD)
        self._reset()
        self._load(plain)
        summary, plan = self._plan(source, target, work / "plan.json")
        self.assertTrue(summary["ok"], plan["conflicts"])
        self.assertTrue(
            any(
                op["op"] == "insert" and op["table"] == "card" and op["id"] == card_id
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "insert"
                and op["table"] == "comment"
                and op["id"] == comment_id
                for op in plan["ops"]
            )
        )
        dry_sql = work / "dry.sql"
        emitted = helper(
            "emit-apply",
            "--module",
            "planka",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(work / "plan.json"),
            "--out",
            str(dry_sql),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        dry_text = dry_sql.read_text()
        self._assert_apply_sql(dry_text)
        self.assertIn(card_row["row_text"], dry_text)
        self.assertIn(comment_row["row_text"], dry_text)
        self.assertNotRegex(dry_text, r"DO\s+\$dry_1\$")
        self.assertNotRegex(dry_text, r"DO\s+\$dry_2\$")
        live_sql = work / "live.sql"
        emitted = helper(
            "emit-apply",
            "--module",
            "planka",
            "--yes",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(work / "plan.json"),
            "--out",
            str(live_sql),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        live_text = live_sql.read_text()
        self._assert_apply_sql(live_text)
        self.assertIn(card_row["row_text"], live_text)
        self.assertIn(comment_row["row_text"], live_text)
        self.assertNotRegex(live_text, r"DO\s+\$ins_1\$")
        self.assertNotRegex(live_text, r"DO\s+\$ins_2\$")
        dry = self._apply(source, target, work / "plan.json")
        self.assertEqual(dry.returncode, 0, dry.stderr)
        dry_body = json.loads(dry.stdout)
        self.assertTrue(dry_body["dry_run"])
        self.assertGreater(dry_body["counts"]["would_insert"], 0)
        self.assertEqual(
            self._q(f"SELECT count(*) FROM card WHERE id = {card_id}"), "0"
        )
        self.assertEqual(self._q("SELECT description FROM card WHERE id = 42"), "plain")
        live = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(live.returncode, 0, live.stderr)
        body = json.loads(live.stdout)
        self.assertFalse(body["dry_run"])
        self.assertTrue(body["preservation_ok"])
        self.assertGreater(body["counts"]["inserted"], 0)
        payload_hex = QUOTE_PAYLOAD.encode().hex()
        self.assertEqual(
            self._utf8_hex(f"(SELECT name FROM card WHERE id = {card_id})"), payload_hex
        )
        self.assertEqual(
            self._utf8_hex(f"(SELECT description FROM card WHERE id = {card_id})"),
            payload_hex,
        )
        self.assertEqual(
            self._utf8_hex(f"(SELECT text FROM comment WHERE id = {comment_id})"),
            payload_hex,
        )
        self.assertEqual(self._q("SELECT description FROM card WHERE id = 42"), "plain")
        self.assertEqual(
            self._q("SELECT password FROM user_account WHERE id = 100"),
            "target-secret-hash",
        )
        replay = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        again = json.loads(replay.stdout)
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(again["counts"]["updated"], 0)
        self.assertTrue(again["preservation_ok"])

        self._reset()
        self._load(plain)
        upd = Path(self.tmp.name) / "quote-upd"
        base = upd / "base"
        target = upd / "target"
        self._export(base, "base")
        self._export(target, "target")
        self._load(
            f"UPDATE card SET description = {quoted}, updated_at = '{LATER}' WHERE id = 42;"
        )
        source = upd / "source"
        self._export(source, "source")
        updated = next(
            json.loads(line)
            for line in (source / "card.jsonl").read_text().splitlines()
            if line and json.loads(line)["id"] == "42"
        )
        self.assertEqual(json.loads(updated["row_text"])["description"], QUOTE_PAYLOAD)
        self.assertEqual(json.loads(updated["row_text"])["name"], "Same")
        self._reset()
        self._load(plain)
        summary, plan = self._plan(source, target, upd / "plan.json", base=base)
        self.assertTrue(summary["ok"], plan["conflicts"])
        self.assertTrue(
            any(
                op["op"] == "update" and op["table"] == "card" and op["id"] == "42"
                for op in plan["ops"]
            )
        )
        self.assertFalse(any(op["op"] == "insert" for op in plan["ops"]))
        emitted = helper(
            "emit-apply",
            "--module",
            "planka",
            "--yes",
            "--base",
            str(base),
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(upd / "plan.json"),
            "--out",
            str(upd / "apply.sql"),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        upd_sql = (upd / "apply.sql").read_text()
        self._assert_apply_sql(upd_sql)
        self.assertIn(updated["row_text"], upd_sql)
        self.assertNotRegex(upd_sql, r"DO\s+\$upd_1\$")
        self.assertIn('UPDATE public."card"', upd_sql)
        dry = self._remote_apply(source, target, upd / "plan.json", base=base)
        self.assertEqual(dry.returncode, 0, dry.stderr)
        dry_body = json.loads(dry.stdout)
        self.assertTrue(dry_body["dry_run"])
        self.assertGreater(dry_body["counts"]["would_update"], 0)
        self.assertEqual(self._q("SELECT description FROM card WHERE id = 42"), "plain")
        live = self._remote_apply(
            source, target, upd / "plan.json", yes=True, base=base
        )
        self.assertEqual(live.returncode, 0, live.stderr)
        live_body = json.loads(live.stdout)
        self.assertFalse(live_body["dry_run"])
        self.assertTrue(live_body["preservation_ok"])
        self.assertGreater(live_body["counts"]["updated"], 0)
        self.assertEqual(
            self._utf8_hex("(SELECT description FROM card WHERE id = 42)"), payload_hex
        )
        self.assertEqual(self._q("SELECT name FROM card WHERE id = 42"), "Same")
        self.assertEqual(
            self._q("SELECT password FROM user_account WHERE id = 100"),
            "target-secret-hash",
        )
        replay = self._remote_apply(
            source, target, upd / "plan.json", yes=True, base=base
        )
        self.assertEqual(replay.returncode, 0, replay.stderr)
        again = json.loads(replay.stdout)
        self.assertEqual(again["counts"]["updated"], 0)
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertTrue(again["preservation_ok"])
        self._load("UPDATE card SET description = 'moved-target' WHERE id = 42;")
        raced = self._remote_apply(
            source, target, upd / "plan.json", yes=True, base=base
        )
        self.assertNotEqual(raced.returncode, 0)
        self.assertIn("cas_conflict", raced.stdout + raced.stderr)
        self.assertNotIn(QUOTE_PAYLOAD, raced.stdout + raced.stderr)
        self.assertEqual(
            self._q("SELECT description FROM card WHERE id = 42"), "moved-target"
        )


if __name__ == "__main__":
    unittest.main()
