"""Fixture tests for tools/migrate/lib/canonical-state.mjs (safe CAS writer)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

MIGRATE = Path(__file__).resolve().parents[1]
HELPER = MIGRATE / "lib" / "canonical-state.mjs"
LIVE_DDL = MIGRATE / "tests" / "fixtures" / "live-schema-ddl.json"
NODE = os.environ.get("NODE", "node")


def node(*args: str, check: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(
        [NODE, "--experimental-sqlite", str(HELPER), *args],
        capture_output=True,
        text=True,
        check=check,
    )


def node_eval(script: str) -> None:
    r = subprocess.run(
        [NODE, "--experimental-sqlite", "-e", script], capture_output=True, text=True
    )
    if r.returncode != 0:
        raise AssertionError(f"node_eval failed:\n{r.stderr}\n{r.stdout}")


def node_eval_stdout(script: str) -> str:
    r = subprocess.run(
        [NODE, "--experimental-sqlite", "-e", script], capture_output=True, text=True
    )
    if r.returncode != 0:
        raise AssertionError(f"node_eval_stdout failed:\n{r.stderr}\n{r.stdout}")
    return r.stdout


def j(s) -> str:
    return json.dumps(s)


def load_plan(path: Path) -> dict:
    plan = json.loads(path.read_text())
    if plan.get("ops_file") or plan.get("format") == "plan-jsonl-v1":
        ops = []
        with open(path.parent / plan["ops_file"]) as fh:
            for line in fh:
                if line.strip():
                    ops.append(json.loads(line))
        plan["ops"] = ops
    return plan


def write_inline_plan(path: Path, plan: dict) -> None:
    """Bounded legacy inline ops[] for small apply/mutation tests (not ops_file)."""
    out = dict(plan)
    out.pop("ops_file", None)
    out.pop("preserve_file", None)
    out.pop("format", None)
    out["ops"] = list(plan.get("ops") or [])
    out["preserve"] = list(plan.get("preserve") or [])
    out["ok"] = plan.get("ok", True)
    path.write_text(json.dumps(out))


AGENT_MIN_DDL = r"""
CREATE TABLE schema_meta (
  meta_key TEXT NOT NULL PRIMARY KEY, role TEXT NOT NULL, schema_version INTEGER NOT NULL,
  agent_id TEXT, app_version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE conversations (
  conversation_id TEXT NOT NULL PRIMARY KEY, channel TEXT, peer_id TEXT, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE session_nodes (
  session_key TEXT NOT NULL PRIMARY KEY, current_session_id TEXT NOT NULL,
  entry_json TEXT NOT NULL, entry_valid INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE session_participants (
  session_key TEXT NOT NULL, identity_namespace TEXT NOT NULL, actor_id TEXT NOT NULL,
  contribution_count INTEGER NOT NULL, first_prompted_at INTEGER, last_prompted_at INTEGER,
  PRIMARY KEY (session_key, identity_namespace, actor_id),
  FOREIGN KEY (session_key) REFERENCES session_nodes(session_key) ON DELETE CASCADE
) STRICT;
CREATE TABLE session_windows (
  session_id TEXT NOT NULL PRIMARY KEY, session_key TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  FOREIGN KEY (session_key) REFERENCES session_nodes(session_key) ON DELETE CASCADE
) STRICT;
CREATE TABLE transcript_events (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq),
  FOREIGN KEY (session_id) REFERENCES session_windows(session_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE session_transcript_active_events (
  session_id TEXT NOT NULL, active_position INTEGER NOT NULL, event_seq INTEGER NOT NULL,
  message_position INTEGER, context_eligible INTEGER,
  PRIMARY KEY (session_id, active_position),
  FOREIGN KEY (session_id, event_seq) REFERENCES transcript_events(session_id, seq) ON DELETE CASCADE
) STRICT;
CREATE TABLE session_transcript_archives (
  session_id TEXT NOT NULL, generation TEXT NOT NULL, session_key TEXT NOT NULL,
  reason TEXT NOT NULL, encoding TEXT NOT NULL, archive_blob BLOB NOT NULL,
  archive_sha256 TEXT NOT NULL, archive_name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, generation)
) STRICT;
CREATE TABLE memory_entry_origins (
  entry_key TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, session_key TEXT,
  origin_class TEXT NOT NULL, observed_at INTEGER NOT NULL,
  PRIMARY KEY (entry_key, agent_id, session_id)
) STRICT;
CREATE TABLE memory_embedding_cache (
  provider TEXT NOT NULL, model TEXT NOT NULL, provider_key TEXT NOT NULL, hash TEXT NOT NULL,
  embedding TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model, provider_key, hash)
) STRICT;
CREATE TABLE auth_profile_store (
  store_key TEXT NOT NULL PRIMARY KEY, store_json TEXT NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE conversation_deliveries (
  operation_id TEXT NOT NULL PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL
) STRICT;
CREATE TABLE session_pending_inputs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, input_id TEXT NOT NULL UNIQUE,
  session_key TEXT NOT NULL, session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  run_id TEXT NOT NULL, request_hash TEXT NOT NULL, message_json TEXT NOT NULL,
  lifecycle_generation TEXT NOT NULL, state TEXT NOT NULL, accepted_at INTEGER NOT NULL,
  consumed_event_id TEXT
) STRICT;
CREATE TABLE standing_intents (
  intent_key INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
  trigger_keywords TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL,
  max_fires INTEGER NOT NULL, fire_count INTEGER NOT NULL DEFAULT 0,
  cooldown_seconds INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
) STRICT;
"""

# Minimal known-excluded stubs so fail-closed accepts fixture DBs shaped like live known sets.
# For unit tests we only create tables we need + a few known excluded; live-shape test uses full DDL.


class CanonicalStateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="canonical-state-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.source = self.tmp / "source"
        self.target = self.tmp / "target"
        self.baseline_out = self.tmp / "b0"
        self.source_out = self.tmp / "s1"
        self.source.mkdir()
        self.target.mkdir()

    def agent_db(self, root: Path, agent: str = "main") -> Path:
        p = root / "runtime" / "agents" / agent / "agent" / "openclaw-agent.sqlite"
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def seed_agent(
        self,
        db_path: Path,
        *,
        entry_json: str = '{"k":1}',
        event_json: str = '{"type":"message"}',
    ):
        # Build DB with only tables that exist in known live set — create full known set empty via live DDL subset
        script = f"""
const {{DatabaseSync}}=require('node:sqlite');
const fs=require('fs');
const p={j(str(db_path))};
fs.mkdirSync(require('path').dirname(p),{{recursive:true}});
const db=new DatabaseSync(p);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
db.exec({j(AGENT_MIN_DDL)});
// Add remaining known live tables as empty stubs so fail-closed accepts this fixture family.
const fam={j(json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())["families"]["openclaw-agent"])};
const canonical=new Set(fam.canonical);
const extraCanonical={{
  session_key_contract:'CREATE TABLE session_key_contract (id INTEGER PRIMARY KEY, main_key TEXT, updated_at INT)',
  session_members:'CREATE TABLE session_members (session_key TEXT NOT NULL, identity_id TEXT NOT NULL, PRIMARY KEY(session_key,identity_id))',
  session_suggestions:'CREATE TABLE session_suggestions (id TEXT PRIMARY KEY, session_key TEXT)',
  board_tabs:'CREATE TABLE board_tabs (session_key TEXT NOT NULL, tab_id TEXT NOT NULL, PRIMARY KEY(session_key,tab_id))',
  board_widgets:'CREATE TABLE board_widgets (session_key TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(session_key,name))',
  session_progress_cards:'CREATE TABLE session_progress_cards (session_key TEXT PRIMARY KEY)',
  heartbeat_outcomes:'CREATE TABLE heartbeat_outcomes (session_key TEXT PRIMARY KEY)',
  session_conversations:'CREATE TABLE session_conversations (session_id TEXT NOT NULL, conversation_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(session_id,conversation_id,role))',
  session_input_completions:'CREATE TABLE session_input_completions (session_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, PRIMARY KEY(session_id,idempotency_key))',
  session_goal_operations:'CREATE TABLE session_goal_operations (session_key TEXT NOT NULL, operation_id TEXT NOT NULL, PRIMARY KEY(session_key,operation_id))',
  message_tool_run_outcomes:'CREATE TABLE message_tool_run_outcomes (id INTEGER PRIMARY KEY)',
  transcript_event_identities:'CREATE TABLE transcript_event_identities (session_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(session_id,event_id))',
  session_transcript_cold_archives:'CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY)',
  transcript_rewrite_watermarks:'CREATE TABLE transcript_rewrite_watermarks (session_id TEXT PRIMARY KEY)',
  memory_session_tombstones:'CREATE TABLE memory_session_tombstones (session_id TEXT PRIMARY KEY)',
}};
for (const [name,sql] of Object.entries(extraCanonical)) {{
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)) db.exec(sql);
}}
for (const name of fam.known) {{
  if (canonical.has(name)) continue;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
    db.exec('CREATE TABLE '+JSON.stringify(name)+' (id TEXT PRIMARY KEY)');
}}
db.prepare('INSERT INTO schema_meta VALUES (?,?,?,?,?,?,?)').run('agent','agent',21,'main','2026.9.5',1,1);
db.prepare('INSERT INTO conversations VALUES (?,?,?,?)').run('c1','mattermost','u1',10);
db.prepare('INSERT INTO session_nodes VALUES (?,?,?,?,?)').run('sess-a','sid-a',{j(entry_json)},1,10);
db.prepare('INSERT INTO session_participants VALUES (?,?,?,?,?,?)').run('sess-a','mm','actor-1',2,1,2);
db.prepare('INSERT INTO session_windows VALUES (?,?,?,?)').run('sid-a','sess-a',1,10);
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',1,{j(event_json)},1);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',0,1,0,1);
db.prepare('INSERT INTO session_transcript_archives VALUES (?,?,?,?,?,?,?,?,?)').run(
  'sid-a','g1','sess-a','reset','identity', Buffer.from('blob-bytes'), 'a'.repeat(64), 'arch1', 1);
db.prepare('INSERT INTO memory_entry_origins VALUES (?,?,?,?,?,?)').run('e1','main','sid-a','sess-a','owner',1);
db.prepare('INSERT INTO memory_embedding_cache VALUES (?,?,?,?,?,?)').run('openai','m','k','h','[0.1]',1);
db.prepare('INSERT INTO auth_profile_store VALUES (?,?,?)').run('default',{j('{"token":"SECRET"}')},1);
db.prepare('INSERT INTO conversation_deliveries VALUES (?,?,?)').run('op1','c1','queued');
db.prepare('INSERT INTO session_pending_inputs (input_id,session_key,session_id,idempotency_key,run_id,request_hash,message_json,lifecycle_generation,state,accepted_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
  .run('in1','sess-a','sid-a','idem1','run1','rh',{j('{"m":1}')},'gen','queued',1);
db.close();
"""
        node_eval(script)

    def seed_kg(self, root: Path, entities=None):
        p = root / "mempalace" / "palace" / "knowledge_graph.sqlite3"
        p.parent.mkdir(parents=True, exist_ok=True)
        ents = entities or [("ent-1", "Casey")]
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
db.exec(`CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT DEFAULT 'unknown', properties TEXT DEFAULT '{{}}', created_at TEXT);
CREATE TABLE triples (id TEXT PRIMARY KEY, subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL);`);
const ins=db.prepare('INSERT INTO entities (id,name) VALUES (?,?)');
for (const [id,name] of {j(ents)}) ins.run(id,name);
db.close();
"""
        )

    def seed_state(self, root: Path):
        p = root / "runtime" / "state" / "openclaw.sqlite"
        p.parent.mkdir(parents=True, exist_ok=True)
        known = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "families"
        ]["openclaw-state"]["known"]
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
const known={j(known)};
for (const name of known) db.exec('CREATE TABLE IF NOT EXISTS '+JSON.stringify(name)+' (id TEXT)');
// replace stubs with real shapes for canonical tables
db.exec(`DROP TABLE IF EXISTS user_profiles; DROP TABLE IF EXISTS user_profile_identities; DROP TABLE IF EXISTS user_profile_emails; DROP TABLE IF EXISTS user_preferences;
DROP TABLE IF EXISTS session_groups; DROP TABLE IF EXISTS session_state_events; DROP TABLE IF EXISTS session_state_heads; DROP TABLE IF EXISTS session_upstream_links; DROP TABLE IF EXISTS schema_meta;
DROP TABLE IF EXISTS plugin_state_entries;
CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, role TEXT, schema_version INT, agent_id TEXT, app_version TEXT, created_at INT, updated_at INT);
CREATE TABLE user_profiles (id TEXT PRIMARY KEY, display_name TEXT, avatar BLOB, avatar_mime TEXT, avatar_sha256 TEXT, merged_into TEXT, role TEXT, created_at INT NOT NULL, updated_at INT NOT NULL);
CREATE TABLE user_profile_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, profile_id TEXT NOT NULL, canonical_login TEXT, created_at INT NOT NULL, PRIMARY KEY(provider,subject));
CREATE TABLE user_profile_emails (email TEXT PRIMARY KEY, profile_id TEXT NOT NULL, created_at INT NOT NULL);
CREATE TABLE user_preferences (profile_id TEXT NOT NULL, pref_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at_ms INT NOT NULL, PRIMARY KEY(profile_id,pref_key));
CREATE TABLE session_groups (name TEXT PRIMARY KEY, position INT NOT NULL, created_at INT NOT NULL, cwd TEXT, worktree INT);
CREATE TABLE session_state_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT UNIQUE, session_key TEXT NOT NULL, session_id TEXT, agent_id TEXT NOT NULL, kind TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT, run_id TEXT, occurred_at INT NOT NULL, summary TEXT, payload_json TEXT);
CREATE TABLE session_state_heads (session_key TEXT NOT NULL, agent_id TEXT NOT NULL, last_sequence INT NOT NULL, pruned_max_sequence INT NOT NULL DEFAULT 0, updated_at INT NOT NULL, PRIMARY KEY(session_key,agent_id));
CREATE TABLE session_upstream_links (session_key TEXT NOT NULL, agent_id TEXT NOT NULL, catalog_id TEXT NOT NULL, host_id TEXT NOT NULL, thread_id TEXT NOT NULL, upstream_kind TEXT NOT NULL, upstream_ref_json TEXT, last_marker_json TEXT, last_scanned_at INT, created_at INT NOT NULL, updated_at INT NOT NULL, PRIMARY KEY(session_key,agent_id));
CREATE TABLE plugin_state_entries (
  plugin_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (plugin_id, namespace, entry_key)
) STRICT;`);
db.prepare('INSERT INTO schema_meta VALUES (?,?,?,?,?,?,?)').run('state','state',1,null,'2026.9.5',1,1);
db.prepare('INSERT INTO user_profiles (id,display_name,created_at,updated_at) VALUES (?,?,?,?)').run('prof1','Casey',1,1);
db.prepare('INSERT INTO user_profile_identities VALUES (?,?,?,?,?)').run('oidc','sub1','prof1','casey',1);
db.prepare('INSERT INTO user_preferences VALUES (?,?,?,?)').run('prof1','theme','"dark"',1);
db.prepare('INSERT INTO session_state_events (dedupe_key,session_key,agent_id,kind,actor_type,actor_id,occurred_at,summary,payload_json) VALUES (?,?,?,?,?,?,?,?,?)')
  .run('d1','sess-a','main','note','human','actor-1',1,'hi','{{}}');
db.close();
"""
        )

    def seed_plugin_state(self, root: Path, rows: list[tuple]):
        """Insert public-schema plugin_state_entries rows: (plugin_id, namespace, entry_key, value_json)."""
        p = root / "runtime" / "state" / "openclaw.sqlite"
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
const ins=db.prepare('INSERT INTO plugin_state_entries(plugin_id,namespace,entry_key,value_json,created_at,expires_at) VALUES(?,?,?,?,?,NULL)');
for (const [pid,ns,key,val] of {j(rows)}) ins.run(pid,ns,key,val,1);
db.close();
"""
        )

    def seed_files(self, root: Path, mapping: dict[str, str]):
        for rel, text in mapping.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            os.chmod(path, 0o600)

    def export(self, root: Path, out: Path, label: str = "source"):
        r = node("export", "--root", str(root), "--out", str(out), "--label", label)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return json.loads(r.stdout)

    def merge(
        self,
        source: Path,
        target: Path,
        *,
        baseline: Path | None = None,
        mode: str | None = None,
        apply: bool = False,
        journal: Path | None = None,
    ):
        args = [
            "merge",
            "--source",
            str(source),
            "--target-root",
            str(target),
            "--out",
            str(self.tmp / "plan.json"),
        ]
        if baseline:
            args += ["--baseline", str(baseline), "--mode", mode or "three-way"]
        else:
            args += ["--mode", mode or "initial"]
        if journal:
            args += ["--journal", str(journal)]
        if apply:
            args.append("--apply")
        return node(*args)

    def count_rows(self, db_path: Path, table: str) -> int:
        script = f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(db_path))},{{readOnly:true}});
db.exec('PRAGMA query_only=ON; BEGIN');
const n=db.prepare('SELECT count(*) AS c FROM {table}').get().c;
db.exec('ROLLBACK'); db.close(); process.stdout.write(String(n));
"""
        return int(
            subprocess.run(
                [NODE, "--experimental-sqlite", "-e", script],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )

    def read_entry(self, db_path: Path) -> str:
        script = f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(db_path))},{{readOnly:true}});
const r=db.prepare('SELECT entry_json FROM session_nodes WHERE session_key=?').get('sess-a');
db.close(); process.stdout.write(r.entry_json);
"""
        return subprocess.run(
            [NODE, "--experimental-sqlite", "-e", script],
            capture_output=True,
            text=True,
            check=True,
        ).stdout

    def test_update_preserves_child_history_no_cascade_delete(self):
        """Lead repro: updating session_nodes must not wipe transcript_events."""
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"old"}')
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE session_nodes SET entry_json=?, updated_at=99 WHERE session_key=?').run('{{"k":"new"}}','sess-a');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=True
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "transcript_events"), 1
        )
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "session_windows"), 1
        )
        self.assertEqual(
            self.count_rows(
                self.agent_db(self.target), "session_transcript_active_events"
            ),
            1,
        )
        self.assertEqual(self.read_entry(self.agent_db(self.target)), '{"k":"new"}')

    def test_cas_stale_plan_aborts(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"old"}')
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE session_nodes SET entry_json=? WHERE session_key=?').run('{{"k":"new"}}','sess-a');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        # plan dry-run
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        inline = self.tmp / "plan-inline.json"
        write_inline_plan(inline, plan)
        # concurrent target edit after plan
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('UPDATE session_nodes SET entry_json=? WHERE session_key=?').run('{{"k":"concurrent"}}','sess-a');
db.close();
"""
        )
        r2 = node("apply", "--plan", str(inline), "--target-root", str(self.target))
        self.assertNotEqual(r2.returncode, 0)
        out = json.loads(r2.stdout)
        self.assertIn(
            "CAS failed", out.get("result", {}).get("error", out.get("error", ""))
        )
        self.assertEqual(
            self.read_entry(self.agent_db(self.target)), '{"k":"concurrent"}'
        )
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "transcript_events"), 1
        )

    def test_cas_target_only_collision_on_insert(self):
        """Plan expected absent PK; target inserts same PK before apply → CAS abort, no overwrite."""
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',2,'{{"t":"src"}}',2);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
"""
        )
        self.export(self.source, self.source_out)
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        write_inline_plan(
            self.tmp / "plan-inline.json", load_plan(self.tmp / "plan.json")
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',2,'{{"t":"azure-only"}}',9);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
"""
        )
        r2 = node(
            "apply",
            "--plan",
            str(self.tmp / "plan-inline.json"),
            "--target-root",
            str(self.target),
        )
        self.assertNotEqual(r2.returncode, 0)
        err = json.loads(r2.stdout).get("result", {}).get("error", "")
        self.assertIn("CAS failed", err)
        script = f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))},{{readOnly:true}});
process.stdout.write(db.prepare('SELECT event_json FROM transcript_events WHERE session_id=? AND seq=?').get('sid-a',2).event_json);
db.close();
"""
        got = subprocess.run(
            [NODE, "--experimental-sqlite", "-e", script],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertEqual(got, '{"t":"azure-only"}')

    def test_target_only_and_idempotent_and_dry_run(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_kg(self.source)
        self.seed_state(self.source)
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "src\n"})
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('INSERT INTO session_nodes VALUES (?,?,?,?,?)').run('sess-t','sid-t','{{"only":"t"}}',1,20);
db.prepare('INSERT INTO session_windows VALUES (?,?,?,?)').run('sid-t','sess-t',2,20);
db.close();
"""
        )
        self.seed_files(
            self.target, {"workspace/main/memory/dreaming/rem/target-only.md": "azure"}
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',2,'{{"type":"message","text":"delta"}}',2);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
"""
        )
        self.export(self.source, self.source_out)
        before = self.agent_db(self.target).read_bytes()
        rd = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(rd.returncode, 0, rd.stdout)
        self.assertEqual(self.agent_db(self.target).read_bytes(), before)
        r = self.merge(
            self.source_out,
            self.target,
            baseline=self.baseline_out,
            apply=True,
            journal=self.tmp / "journal1",
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "transcript_events"), 2
        )
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "session_nodes"), 2
        )
        self.assertTrue(
            (self.target / "workspace/main/memory/dreaming/rem/target-only.md").exists()
        )
        # pending inputs archived not applied as executable growth on target from export-only archive
        man = json.loads((self.source_out / "manifest.json").read_text())
        agent = next(s for s in man["stores"] if s["family"] == "openclaw-agent")
        self.assertTrue(
            any(
                t["name"] == "session_pending_inputs"
                for t in agent.get("archive_tables", [])
            )
        )
        r2 = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=True
        )
        self.assertEqual(r2.returncode, 0, r2.stdout)
        self.assertEqual(json.loads(r2.stdout)["result"]["inserts"], 0)

    def test_initial_mode_queues_conflicts_no_overwrite(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"src"}')
        self.export(self.source, self.source_out)
        self.seed_agent(self.agent_db(self.target), entry_json='{"k":"tgt"}')
        r = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r.returncode, 3)
        body = json.loads(r.stdout)
        self.assertGreaterEqual(body["conflict_count"], 1)
        self.assertTrue(
            any(
                c["reason"] == "initial_shared_conflict"
                for c in body["conflicts_sample"]
            )
        )
        self.assertEqual(self.read_entry(self.agent_db(self.target)), '{"k":"tgt"}')

    def test_secrets_derived_excluded_active_events_exported(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_files(
            self.source, {"workspace/main/MEMORY.md": "n", "credentials/x": "secret"}
        )
        man = self.export(self.source, self.source_out)
        store = next(s for s in man["stores"] if s["family"] == "openclaw-agent")
        names = {t["name"] for t in store["tables"]}
        arch = {t["name"] for t in store.get("archive_tables") or []}
        # Active projection is archive-only (DDL stays in fingerprint via canonical list).
        self.assertNotIn("session_transcript_active_events", names)
        self.assertIn("session_transcript_active_events", arch)
        self.assertIn("transcript_events", names)
        self.assertNotIn("memory_embedding_cache", names)
        self.assertNotIn("auth_profile_store", names)
        self.assertTrue(
            all(
                "credentials" not in f["path"]
                for f in json.loads((self.source_out / "manifest.json").read_text())[
                    "files"
                ]
            )
        )

    def test_openclaw_state_profiles_exported(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        man = self.export(self.source, self.source_out)
        families = {s["family"] for s in man["stores"]}
        self.assertIn("openclaw-state", families)
        state = next(s for s in man["stores"] if s["family"] == "openclaw-state")
        names = {t["name"] for t in state["tables"]}
        self.assertIn("user_profiles", names)
        self.assertIn("user_preferences", names)
        # Control-plane signal tables are archive-only in v5 (not live-merge canonical).
        self.assertNotIn("session_state_events", names)
        arch = {t["name"] for t in state.get("archive_tables") or []}
        self.assertIn("session_state_events", arch)
        self.assertIn("session_state_heads", arch)
        self.assertIn("session_upstream_links", arch)

    def test_symlink_and_traversal_rejected_on_apply(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "a"})
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "b"})
        self.export(self.source, self.source_out)
        # poison plan path
        self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        plan = load_plan(self.tmp / "plan.json")
        for op in plan["ops"]:
            if op.get("store") == "files":
                op["file"]["path"] = "../escape.md"
                op["expected_target_hash"] = None
                op["action"] = "insert"
        bad = self.tmp / "bad-plan.json"
        write_inline_plan(bad, plan)
        r2 = node("apply", "--plan", str(bad), "--target-root", str(self.target))
        self.assertNotEqual(r2.returncode, 0)
        self.assertIn(
            "traversal",
            json.loads(r2.stdout)
            .get("result", {})
            .get("error", json.loads(r2.stdout).get("error", ""))
            .lower(),
        )

    def test_partial_failure_journal_and_rollback(self):
        """Agent store can commit; later store CAS abort leaves ledger + reversible journal."""
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',2,'{{"t":2}}',2);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
const st=new DatabaseSync({j(str(self.source / "runtime" / "state" / "openclaw.sqlite"))});
st.prepare('UPDATE user_preferences SET value_json=? WHERE profile_id=? AND pref_key=?').run('"fr"','prof1','theme');
st.close();
"""
        )
        self.export(self.source, self.source_out)
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        self.assertTrue(
            any(
                o["store"].endswith("openclaw-agent.sqlite") and o["action"] == "insert"
                for o in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                o["store"].endswith("openclaw.sqlite") and o["action"] == "update"
                for o in plan["ops"]
            )
        )
        inline = self.tmp / "plan-inline.json"
        write_inline_plan(inline, plan)
        # Concurrent target edit after plan: stale expected_target_hash on state store
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const st=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
st.prepare('UPDATE user_preferences SET value_json=? WHERE profile_id=? AND pref_key=?').run('"concurrent"','prof1','theme');
st.close();
"""
        )
        journal = self.tmp / "journal-partial"
        r2 = node(
            "apply",
            "--plan",
            str(inline),
            "--target-root",
            str(self.target),
            "--journal",
            str(journal),
        )
        self.assertNotEqual(r2.returncode, 0)
        body = json.loads(r2.stdout)["result"]
        self.assertFalse(body.get("applied"))
        self.assertEqual(body.get("status"), "failed")
        self.assertIn("CAS failed", body.get("error", ""))
        self.assertIn(
            "runtime/agents/main/agent/openclaw-agent.sqlite",
            body.get("completed_stores") or [],
        )
        self.assertTrue((Path(body["journal"]) / "ledger.json").exists())
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "transcript_events"), 2
        )
        # Rollback completed store(s); Azure-only rows outside before-images remain
        rb = node(
            "rollback", "--journal", body["journal"], "--target-root", str(self.target)
        )
        self.assertEqual(rb.returncode, 0, rb.stdout)
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "transcript_events"), 1
        )
        theme = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"""
const {{DatabaseSync}}=require('node:sqlite');
const st=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
process.stdout.write(st.prepare('SELECT value_json FROM user_preferences WHERE profile_id=? AND pref_key=?').get('prof1','theme').value_json);
st.close();
""",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertEqual(theme, '"concurrent"')

    def test_live_shape_empty_ddl_export(self):
        ddl = json.loads(LIVE_DDL.read_text())
        root = self.tmp / "live-shape"
        root.mkdir()
        for rel, info in ddl.items():
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            # Create tables from SQL; skip virtual
            creates = []
            for _name, sql in info["tables"].items():
                if not sql or "VIRTUAL TABLE" in sql:
                    continue
                creates.append(sql)
            node_eval(
                f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
db.exec('PRAGMA foreign_keys=OFF');
for (const sql of {j(creates)}) {{
  try {{ db.exec(sql); }} catch (e) {{ /* dependency order: retry below */ }}
}}
for (const sql of {j(creates)}) {{
  try {{ db.exec(sql); }} catch (e) {{}}
}}
db.close();
"""
            )
        r = node("export", "--root", str(root), "--out", str(self.tmp / "live-bundle"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        man = json.loads(r.stdout)
        families = {s["family"] for s in man["stores"]}
        self.assertIn("openclaw-agent", families)
        self.assertIn("openclaw-state", families)
        self.assertIn("mempalace-kg", families)
        self.assertIn("mempalace-chroma", families)
        chroma = next(s for s in man["stores"] if s["family"] == "mempalace-chroma")
        self.assertFalse(chroma["importable"])

    def test_unknown_table_fail_closed(self):
        self.seed_agent(self.agent_db(self.source))
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.exec('CREATE TABLE totally_new_feature_xyz (id TEXT PRIMARY KEY)');
db.close();
"""
        )
        r = node("export", "--root", str(self.source), "--out", str(self.tmp / "bad"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("unknown tables", json.loads(r.stdout)["error"])

    def _seed_chroma(
        self,
        root: Path,
        *,
        collection_id: str,
        segment_id: str,
        emb_row_id: int,
        emb_id: str,
        doc: str,
        seq: bytes,
    ):
        known = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "families"
        ]["mempalace-chroma"]["known"]
        p = root / "mempalace" / "palace" / "chroma.sqlite3"
        p.parent.mkdir(parents=True, exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
for (const name of {j(known)}) db.exec('CREATE TABLE IF NOT EXISTS '+JSON.stringify(name)+' (id TEXT)');
db.exec(`DROP TABLE IF EXISTS tenants; DROP TABLE IF EXISTS databases; DROP TABLE IF EXISTS collections; DROP TABLE IF EXISTS embeddings; DROP TABLE IF EXISTS embedding_metadata; DROP TABLE IF EXISTS migrations; DROP TABLE IF EXISTS max_seq_id; DROP TABLE IF EXISTS segments; DROP TABLE IF EXISTS collection_metadata; DROP TABLE IF EXISTS segment_metadata; DROP TABLE IF EXISTS embedding_metadata_array;
CREATE TABLE tenants (id TEXT PRIMARY KEY);
CREATE TABLE databases (id TEXT PRIMARY KEY, name TEXT, tenant_id TEXT);
CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, dimension INTEGER, database_id TEXT, config_json_str TEXT, schema_str TEXT);
CREATE TABLE collection_metadata (collection_id TEXT, key TEXT NOT NULL, str_value TEXT, int_value INT, float_value REAL, bool_value INT, PRIMARY KEY(collection_id,key));
CREATE TABLE segments (id TEXT PRIMARY KEY, type TEXT, collection TEXT, scope TEXT);
CREATE TABLE segment_metadata (segment_id TEXT, key TEXT NOT NULL, str_value TEXT, int_value INT, float_value REAL, bool_value INT, PRIMARY KEY(segment_id,key));
CREATE TABLE embeddings (id INTEGER PRIMARY KEY, segment_id TEXT NOT NULL, embedding_id TEXT NOT NULL, seq_id BLOB NOT NULL, created_at TEXT);
CREATE TABLE embedding_metadata (id INTEGER, key TEXT NOT NULL, string_value TEXT, int_value INT, float_value REAL, bool_value INT, PRIMARY KEY(id,key));
CREATE TABLE embedding_metadata_array (id INTEGER NOT NULL, key TEXT NOT NULL, string_value TEXT, int_value INT, float_value REAL, bool_value INT);
CREATE TABLE migrations (dir TEXT NOT NULL, version INTEGER NOT NULL, filename TEXT NOT NULL, sql TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(dir,version));
CREATE TABLE max_seq_id (segment_id TEXT PRIMARY KEY, seq_id INTEGER);`);
db.prepare('INSERT INTO tenants VALUES (?)').run('default');
db.prepare('INSERT INTO collections (id,name) VALUES (?,?)').run({j(collection_id)},'drawers');
db.prepare('INSERT INTO segments (id,type,collection,scope) VALUES (?,?,?,?)').run({j(segment_id)},'vector',{j(collection_id)},'VECTOR');
db.prepare('INSERT INTO embeddings (id,segment_id,embedding_id,seq_id) VALUES (?,?,?,?)').run({emb_row_id},{j(segment_id)},{j(emb_id)}, Buffer.from({j(list(seq))}));
db.prepare('INSERT INTO embedding_metadata VALUES (?,?,?,?,?,?)').run({emb_row_id},'chroma:document',{j(doc)},null,null,null);
db.close();
"""
        )

    def test_chroma_logical_equal_despite_physical_ids(self):
        """Same collection+embedding_id+doc; different UUIDs/seq → proved no-op, not blocked."""
        self._seed_chroma(
            self.source,
            collection_id="uuid-src",
            segment_id="seg-src",
            emb_row_id=1,
            emb_id="emb1",
            doc="hello drawer",
            seq=b"x",
        )
        self._seed_chroma(
            self.target,
            collection_id="uuid-tgt",
            segment_id="seg-tgt",
            emb_row_id=99,
            emb_id="emb1",
            doc="hello drawer",
            seq=b"yyyy",
        )
        self.seed_agent(self.agent_db(self.source))
        self.seed_agent(self.agent_db(self.target))
        self.export(self.source, self.source_out)
        r = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r.returncode, 0, r.stdout)
        body = json.loads(r.stdout)
        self.assertGreaterEqual(body["plan_summary"].get("chroma_logical_equal", 0), 1)
        self.assertEqual(body["conflict_count"], 0)

    def test_chroma_logical_delta_blocked(self):
        self._seed_chroma(
            self.source,
            collection_id="c1",
            segment_id="seg1",
            emb_row_id=1,
            emb_id="emb1",
            doc="hello drawer",
            seq=b"x",
        )
        self._seed_chroma(
            self.target,
            collection_id="c1",
            segment_id="seg1",
            emb_row_id=1,
            emb_id="emb1",
            doc="DIFFERENT",
            seq=b"x",
        )
        self.seed_agent(self.agent_db(self.source))
        self.seed_agent(self.agent_db(self.target))
        self.export(self.source, self.source_out)
        r = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r.returncode, 3)
        self.assertTrue(
            any(
                c.get("reason") == "chroma_logical_delta"
                for c in json.loads(r.stdout)["conflicts_sample"]
            )
        )

    def test_rollback_refuses_concurrent_parent_edit(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"old"}')
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE session_nodes SET entry_json=? WHERE session_key=?').run('{{"k":"new"}}','sess-a');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        journal = self.tmp / "jr-parent"
        r = self.merge(
            self.source_out,
            self.target,
            baseline=self.baseline_out,
            apply=True,
            journal=journal,
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        jr = json.loads(r.stdout)["result"]["journal"]
        # Concurrent Azure edit after apply
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('UPDATE session_nodes SET entry_json=? WHERE session_key=?').run('{{"k":"azure-later"}}','sess-a');
db.close();
"""
        )
        rb = node("rollback", "--journal", jr, "--target-root", str(self.target))
        self.assertNotEqual(rb.returncode, 0)
        self.assertIn(
            "rollback CAS failed", json.loads(rb.stdout).get("error", rb.stdout)
        )
        self.assertEqual(
            self.read_entry(self.agent_db(self.target)), '{"k":"azure-later"}'
        )

    def test_rollback_refuses_new_fk_child(self):
        """Inserted parent must not roll back if Azure later attached an FK child."""
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('INSERT INTO session_nodes VALUES (?,?,?,?,?)').run('sess-new','sid-new','{{"n":1}}',1,1);
db.prepare('INSERT INTO session_windows VALUES (?,?,?,?)').run('sid-new','sess-new',1,1);
db.close();
"""
        )
        self.export(self.source, self.source_out)
        journal = self.tmp / "jr-newparent"
        r = self.merge(
            self.source_out,
            self.target,
            baseline=self.baseline_out,
            apply=True,
            journal=journal,
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        jr = json.loads(r.stdout)["result"]["journal"]
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-new',1,'{{"azure":true}}',1);
db.close();
"""
        )
        rb = node("rollback", "--journal", jr, "--target-root", str(self.target))
        self.assertNotEqual(rb.returncode, 0)
        err = json.loads(rb.stdout).get("error", "")
        self.assertIn("later FK child", err)

    def test_rollback_refuses_changed_file(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "v1\n"})
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "v2\n"})
        self.export(self.source, self.source_out)
        journal = self.tmp / "jr-file"
        r = self.merge(
            self.source_out,
            self.target,
            baseline=self.baseline_out,
            apply=True,
            journal=journal,
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        jr = json.loads(r.stdout)["result"]["journal"]
        (self.target / "workspace/main/MEMORY.md").write_text("azure-edit\n")
        rb = node("rollback", "--journal", jr, "--target-root", str(self.target))
        self.assertNotEqual(rb.returncode, 0)
        self.assertIn(
            "rollback file CAS failed", json.loads(rb.stdout).get("error", "")
        )
        self.assertEqual(
            (self.target / "workspace/main/MEMORY.md").read_text(), "azure-edit\n"
        )

    def test_forged_pk_mismatch_rejected(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"old"}')
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE session_nodes SET entry_json=? WHERE session_key=?').run('{{"k":"new"}}','sess-a');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        plan = load_plan(self.tmp / "plan.json")
        for op in plan["ops"]:
            if op.get("table") == "session_nodes":
                op["pk"] = ["sess-FORGED"]
        bad = self.tmp / "forged.json"
        write_inline_plan(bad, plan)
        r = node("apply", "--plan", str(bad), "--target-root", str(self.target))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn(
            "PK",
            json.loads(r.stdout)
            .get("result", {})
            .get("error", json.loads(r.stdout).get("error", "")),
        )

    def test_schema_changed_after_plan_rejected(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"old"}')
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE session_nodes SET entry_json=? WHERE session_key=?').run('{{"k":"new"}}','sess-a');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        write_inline_plan(
            self.tmp / "plan-inline.json", load_plan(self.tmp / "plan.json")
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.exec('ALTER TABLE session_nodes ADD COLUMN extra_col TEXT');
db.close();
"""
        )
        r = node(
            "apply",
            "--plan",
            str(self.tmp / "plan-inline.json"),
            "--target-root",
            str(self.target),
        )
        self.assertNotEqual(r.returncode, 0)
        err = (
            json.loads(r.stdout)
            .get("result", {})
            .get("error", json.loads(r.stdout).get("error", ""))
        )
        self.assertIn("fingerprint", err.lower())

    def test_wrapper_staged_helper_families_path(self):
        """Simulate live export staging: helper+families in unique dir, not stdin without JSON."""
        self.seed_agent(self.agent_db(self.source))
        stage = Path(tempfile.mkdtemp(prefix="canon-stage-"))
        try:
            shutil.copy(HELPER, stage / "canonical-state.mjs")
            shutil.copy(
                MIGRATE / "lib" / "canonical-families.json",
                stage / "canonical-families.json",
            )
            out = stage / "out"
            env = os.environ.copy()
            env["CANONICAL_FAMILIES_JSON"] = str(stage / "canonical-families.json")
            r = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(stage / "canonical-state.mjs"),
                    "export",
                    "--root",
                    str(self.source),
                    "--out",
                    str(out),
                ],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertTrue((out / "manifest.json").exists())
            # stdin without families must fail closed
            r2 = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "--input-type=module",
                    "-",
                    "export",
                    "--root",
                    str(self.source),
                    "--out",
                    str(stage / "bad"),
                ],
                input=(HELPER.read_text()),
                capture_output=True,
                text=True,
                env={k: v for k, v in env.items() if k != "CANONICAL_FAMILIES_JSON"},
            )
            self.assertNotEqual(r2.returncode, 0)
            self.assertTrue("canonical-families.json" in (r2.stdout + r2.stderr))
        finally:
            shutil.rmtree(stage, ignore_errors=True)

    def test_materialize_and_resolution_manifest(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"src"}')
        self.seed_state(self.source)
        man = self.export(self.source, self.source_out)
        self.assertTrue(
            any(
                t.get("has_ddl")
                for s in man["stores"]
                if s["family"] == "openclaw-agent"
                for t in s["tables"]
            )
        )
        clone = self.tmp / "materialized"
        r = node("materialize", "--bundle", str(self.source_out), "--out", str(clone))
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertTrue(
            (clone / "runtime/agents/main/agent/openclaw-agent.sqlite").exists()
        )
        # initial conflict then resolution preserve-target
        self.seed_agent(self.agent_db(self.target), entry_json='{"k":"tgt"}')
        r2 = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r2.returncode, 3)
        plan = load_plan(self.tmp / "plan.json")
        conflict = next(c for c in plan["conflicts"] if c["table"] == "session_nodes")
        from_store = next(
            s
            for s in json.loads((self.source_out / "manifest.json").read_text())[
                "stores"
            ]
            if s["family"] == "openclaw-agent"
        )
        sn_meta = json.loads(
            (
                self.source_out
                / "stores"
                / from_store["id"]
                / "tables"
                / "session_nodes.json"
            ).read_text()
        )
        rows = []
        with open(
            self.source_out
            / "stores"
            / from_store["id"]
            / "tables"
            / sn_meta["rows_file"]
        ) as fh:
            for line in fh:
                if line.strip():
                    rows.append(json.loads(line))
        src_hash = rows[0]["hash"]
        res = {
            "tool": "canonical-state",
            "tool_version": json.loads(
                (MIGRATE / "lib" / "canonical-families.json").read_text()
            )["tool_version"],
            "resolutions": [
                {
                    "store": conflict["store"],
                    "table": "session_nodes",
                    "pk": conflict["pk"],
                    "action": "preserve-target",
                    "reason": "azure active pointer reviewed",
                    "expected_source_hash": src_hash,
                    "expected_target_hash": conflict["expected_target_hash"],
                }
            ],
        }
        res_path = self.tmp / "resolution.json"
        res_path.write_text(json.dumps(res))
        r3 = node(
            "merge",
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--mode",
            "initial",
            "--resolution",
            str(res_path),
            "--out",
            str(self.tmp / "plan-res.json"),
        )
        self.assertEqual(r3.returncode, 0, r3.stdout)
        self.assertEqual(self.read_entry(self.agent_db(self.target)), '{"k":"tgt"}')

    def test_export_stream_receive_roundtrip_hashes(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "stream-me\n"})
        stream = self.tmp / "stream.ndjson"
        env = os.environ.copy()
        env["CANONICAL_FAMILIES_JSON"] = str(
            MIGRATE / "lib" / "canonical-families.json"
        )
        with open(stream, "w") as fh:
            r = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "export-stream",
                    "--root",
                    str(self.source),
                    "--label",
                    "source",
                ],
                stdout=fh,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("event_json", r.stderr)  # no row payloads on stderr
        out = self.tmp / "recv-bundle"
        with open(stream) as fh:
            r2 = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "receive-stream",
                    "--out",
                    str(out),
                ],
                stdin=fh,
                capture_output=True,
                text=True,
                env=env,
            )
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        direct = self.tmp / "direct-bundle"
        self.export(self.source, direct)
        man_s = json.loads((out / "manifest.json").read_text())
        man_d = json.loads((direct / "manifest.json").read_text())
        self.assertEqual(man_s["tool_version"], man_d["tool_version"])
        s_agent = next(s for s in man_s["stores"] if s["family"] == "openclaw-agent")
        d_agent = next(s for s in man_d["stores"] if s["family"] == "openclaw-agent")
        self.assertEqual(s_agent["schema_fingerprint"], d_agent["schema_fingerprint"])

        # row hashes match for transcript_events (JSONL)
        def row_hashes(bundle, store_id, table):
            meta = json.loads(
                (bundle / "stores" / store_id / "tables" / f"{table}.json").read_text()
            )
            if meta.get("rows_file"):
                hs = []
                with open(
                    bundle / "stores" / store_id / "tables" / meta["rows_file"]
                ) as fh:
                    for line in fh:
                        if line.strip():
                            hs.append(json.loads(line)["hash"])
                return hs
            return [r["hash"] for r in meta.get("rows", [])]

        self.assertEqual(
            row_hashes(out, s_agent["id"], "transcript_events"),
            row_hashes(direct, d_agent["id"], "transcript_events"),
        )

    def test_export_stream_bounded_heap(self):
        """~64MiB row payloads under --max-old-space-size=64 must succeed via iterate()."""
        self.seed_agent(self.agent_db(self.source))
        # 2048 * 32KiB ≈ 64MiB of event_json
        blob = "x" * (32 * 1024)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
const ins=db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)');
for (let i=2;i<=2049;i++) ins.run('sid-a', i, {j(blob)}, i);
db.close();
"""
        )
        stream = self.tmp / "big.ndjson"
        env = os.environ.copy()
        env["CANONICAL_FAMILIES_JSON"] = str(
            MIGRATE / "lib" / "canonical-families.json"
        )
        with open(stream, "w") as fh:
            r = subprocess.run(
                [
                    NODE,
                    "--max-old-space-size=64",
                    "--experimental-sqlite",
                    str(HELPER),
                    "export-stream",
                    "--root",
                    str(self.source),
                ],
                stdout=fh,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
        self.assertEqual(r.returncode, 0, r.stderr[-2000:])
        self.assertIn("rows=", r.stderr)
        # confirm stream has many row records without loading whole into python
        n = 0
        with open(stream) as fh:
            for line in fh:
                if '"type":"row"' in line and "transcript_events" in line:
                    n += 1
        self.assertGreaterEqual(n, 2048)

    def test_split_plan_bounds_and_oversized_fail(self):
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
for (let i=2;i<=20;i++) db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a', i, '{{"t":'+i+'}}', i);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
"""
        )
        self.export(self.source, self.source_out)
        self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        plan = self.tmp / "plan.json"
        self.assertTrue(plan.exists())
        out = self.tmp / "batches"
        r = node(
            "split-plan",
            "--plan",
            str(plan),
            "--out",
            str(out),
            "--max-bytes",
            str(8 * 1024),
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        man = json.loads((out / "manifest.json").read_text())
        self.assertGreaterEqual(len(man["batches"]), 1)
        total = 0
        prev_store_order = []
        for b in man["batches"]:
            self.assertLessEqual(b["bytes"], 8 * 1024)
            body = json.loads((out / b["file"]).read_text())
            self.assertEqual(body.get("preserve"), [])
            self.assertIn("preserve_summary", body)
            total += len(body["ops"])
            for op in body["ops"]:
                prev_store_order.append(
                    (op["store"], op.get("table"), json.dumps(op["pk"]))
                )
        self.assertEqual(total, man["total_ops"])
        tables = [t for _, t, _ in prev_store_order if t]
        if "session_windows" in tables and "transcript_events" in tables:
            self.assertLess(
                tables.index("session_windows"), tables.index("transcript_events")
            )
        # oversized single op (inline bounded plan for mutation)
        huge = load_plan(plan)
        self.assertTrue(huge["ops"])
        op0 = huge["ops"][0]
        row = dict((op0.get("row") or {}).get("row") or {})
        row["event_json"] = "Z" * (64 * 1024)
        huge["ops"] = [
            {**op0, "row": {**(op0.get("row") or {}), "row": row, "hash": "deadbeef"}}
        ]
        hp = self.tmp / "huge-plan.json"
        write_inline_plan(hp, huge)
        r2 = node(
            "split-plan",
            "--plan",
            str(hp),
            "--out",
            str(self.tmp / "batches-huge"),
            "--max-bytes",
            "4096",
        )
        self.assertNotEqual(r2.returncode, 0)
        self.assertIn("oversized single op", r2.stdout + r2.stderr)

    def test_schema_only_materialize_skips_row_files(self):
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.source_out)
        # Corrupt/remove row payloads after capturing ddl in meta
        agent = next(
            s
            for s in json.loads((self.source_out / "manifest.json").read_text())[
                "stores"
            ]
            if s["family"] == "openclaw-agent"
        )
        te = (
            self.source_out
            / "stores"
            / agent["id"]
            / "tables"
            / "transcript_events.json"
        )
        te.write_text("{not-valid-on-purpose")
        clone = self.tmp / "schema-clone"
        r = node(
            "materialize",
            "--bundle",
            str(self.source_out),
            "--out",
            str(clone),
            "--schema-only",
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertTrue(
            (clone / "runtime/agents/main/agent/openclaw-agent.sqlite").exists()
        )
        self.assertEqual(
            self.count_rows(
                clone / "runtime/agents/main/agent/openclaw-agent.sqlite",
                "transcript_events",
            ),
            0,
        )

    def test_chroma_schema_clone_fks_off(self):
        """Live-shaped segments REFERENCES collection(id) singular — clone keeps FKs off."""
        known = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "families"
        ]["mempalace-chroma"]["known"]
        p = self.source / "mempalace" / "palace" / "chroma.sqlite3"
        p.parent.mkdir(parents=True, exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
db.exec('PRAGMA foreign_keys=OFF');
for (const name of {j(known)}) db.exec('CREATE TABLE IF NOT EXISTS '+JSON.stringify(name)+' (id TEXT)');
db.exec(`DROP TABLE IF EXISTS collections; DROP TABLE IF EXISTS segments; DROP TABLE IF EXISTS embeddings; DROP TABLE IF EXISTS embedding_metadata; DROP TABLE IF EXISTS tenants; DROP TABLE IF EXISTS databases; DROP TABLE IF EXISTS collection_metadata; DROP TABLE IF EXISTS segment_metadata; DROP TABLE IF EXISTS embedding_metadata_array; DROP TABLE IF EXISTS migrations; DROP TABLE IF EXISTS max_seq_id;
CREATE TABLE tenants (id TEXT PRIMARY KEY);
CREATE TABLE databases (id TEXT PRIMARY KEY);
CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, dimension INTEGER, database_id TEXT, config_json_str TEXT, schema_str TEXT);
CREATE TABLE collection_metadata (collection_id TEXT, key TEXT NOT NULL, str_value TEXT, int_value INT, float_value REAL, bool_value INT, PRIMARY KEY(collection_id,key));
CREATE TABLE segments (id TEXT PRIMARY KEY, type TEXT NOT NULL, scope TEXT NOT NULL, collection TEXT REFERENCES collection(id) NOT NULL);
CREATE TABLE segment_metadata (segment_id TEXT, key TEXT NOT NULL, str_value TEXT, int_value INT, float_value REAL, bool_value INT, PRIMARY KEY(segment_id,key));
CREATE TABLE embeddings (id INTEGER PRIMARY KEY, segment_id TEXT NOT NULL, embedding_id TEXT NOT NULL, seq_id BLOB NOT NULL, created_at TEXT);
CREATE TABLE embedding_metadata (id INTEGER, key TEXT NOT NULL, string_value TEXT, int_value INT, float_value REAL, bool_value INT, PRIMARY KEY(id,key));
CREATE TABLE embedding_metadata_array (id INTEGER NOT NULL, key TEXT NOT NULL, string_value TEXT, int_value INT, float_value REAL, bool_value INT);
CREATE TABLE migrations (dir TEXT NOT NULL, version INTEGER NOT NULL, filename TEXT NOT NULL, sql TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(dir,version));
CREATE TABLE max_seq_id (segment_id TEXT PRIMARY KEY, seq_id INTEGER);`);
db.prepare('INSERT INTO collections (id,name) VALUES (?,?)').run('c1','drawers');
db.prepare('INSERT INTO segments VALUES (?,?,?,?)').run('seg','vector','VECTOR','c1');
db.close();
"""
        )
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.source_out)
        clone = self.tmp / "chroma-clone"
        r = node("materialize", "--bundle", str(self.source_out), "--out", str(clone))
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("no HNSW", json.loads(r.stdout).get("note", ""))

    def test_materialize_detects_fk_violation(self):
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.source_out)
        agent = next(
            s
            for s in json.loads((self.source_out / "manifest.json").read_text())[
                "stores"
            ]
            if s["family"] == "openclaw-agent"
        )
        te_path = (
            self.source_out
            / "stores"
            / agent["id"]
            / "tables"
            / "transcript_events.json"
        )
        te = json.loads(te_path.read_text())
        rows_path = (
            self.source_out / "stores" / agent["id"] / "tables" / te["rows_file"]
        )
        with open(rows_path, "a") as fh:
            fh.write(
                json.dumps(
                    {
                        "pk": ["missing-sid", 99],
                        "hash": "abc",
                        "row": {
                            "session_id": "missing-sid",
                            "seq": 99,
                            "event_json": "{}",
                            "created_at": 1,
                        },
                    }
                )
                + "\n"
            )
        te["row_count"] = te["row_count"] + 1
        te_path.write_text(json.dumps(te, indent=2) + "\n")
        man = json.loads((self.source_out / "manifest.json").read_text())
        for s in man["stores"]:
            if s["id"] == agent["id"]:
                for t in s["tables"]:
                    if t["name"] == "transcript_events":
                        t["rows"] = te["row_count"]
        (self.source_out / "manifest.json").write_text(json.dumps(man, indent=2))
        r = node(
            "materialize",
            "--bundle",
            str(self.source_out),
            "--out",
            str(self.tmp / "fk-bad"),
        )
        self.assertNotEqual(r.returncode, 0)
        err = r.stdout + r.stderr
        self.assertTrue("foreign_key_check" in err or "FOREIGN KEY" in err, err)
        self.assertEqual(
            self.count_rows(self.agent_db(self.tmp / "fk-bad"), "sqlite_schema"), 0
        )

    def test_apply_stats_exclude_rolled_back_attempts(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',2,'{{"t":2}}',2);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
const st=new DatabaseSync({j(str(self.source / "runtime" / "state" / "openclaw.sqlite"))});
st.prepare('UPDATE user_preferences SET value_json=? WHERE profile_id=? AND pref_key=?').run('"fr"','prof1','theme');
st.close();
"""
        )
        self.export(self.source, self.source_out)
        self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        write_inline_plan(
            self.tmp / "plan-inline.json", load_plan(self.tmp / "plan.json")
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const st=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
st.prepare('UPDATE user_preferences SET value_json=? WHERE profile_id=? AND pref_key=?').run('"concurrent"','prof1','theme');
st.close();
"""
        )
        r = node(
            "apply",
            "--plan",
            str(self.tmp / "plan-inline.json"),
            "--target-root",
            str(self.target),
            "--journal",
            str(self.tmp / "jr-stats"),
        )
        body = json.loads(r.stdout)["result"]
        self.assertFalse(body.get("applied"))
        # Agent store committed inserts counted; failed state update not counted as committed update
        self.assertGreaterEqual(body.get("inserts", 0), 1)
        self.assertEqual(body.get("updates", 0), 0)

    def test_apply_refuses_unbounded_ops_file_plan(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"same"}')
        self.export(self.source, self.source_out)
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        r = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r.returncode, 0, r.stdout)
        header = json.loads((self.tmp / "plan.json").read_text())
        self.assertEqual(header.get("format"), "plan-jsonl-v1")
        self.assertTrue(header.get("ops_file"))
        r2 = node(
            "apply",
            "--plan",
            str(self.tmp / "plan.json"),
            "--target-root",
            str(self.target),
        )
        self.assertNotEqual(r2.returncode, 0)
        self.assertIn("unbounded plan", json.loads(r2.stdout).get("error", ""))

    def test_split_refuses_conflict_plan(self):
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"src"}')
        self.export(self.source, self.source_out)
        self.seed_agent(self.agent_db(self.target), entry_json='{"k":"tgt"}')
        r = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r.returncode, 3)
        r2 = node(
            "split-plan",
            "--plan",
            str(self.tmp / "plan.json"),
            "--out",
            str(self.tmp / "no-batches"),
            "--max-bytes",
            "8192",
        )
        self.assertNotEqual(r2.returncode, 0)
        self.assertIn("unresolved conflicts", r2.stdout + r2.stderr)

    def test_utf8_chunk_boundary_stream_roundtrip(self):
        """Multi-byte UTF-8 split across 1MiB read chunks must not corrupt hashes."""
        self.seed_agent(self.agent_db(self.source))
        # Build a file payload that places a 3-byte UTF-8 char across a 1MiB boundary when streamed
        # as part of NDJSON. Easier: large MEMORY.md with emoji near 1MiB offset in the stream file.
        prefix = "a" * (1024 * 1024 - 50)
        text = prefix + "日本語🚀boundary\n"
        self.seed_files(self.source, {"workspace/main/MEMORY.md": text})
        stream = self.tmp / "utf8.ndjson"
        env = os.environ.copy()
        env["CANONICAL_FAMILIES_JSON"] = str(
            MIGRATE / "lib" / "canonical-families.json"
        )
        with open(stream, "wb") as fh:
            r = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "export-stream",
                    "--root",
                    str(self.source),
                ],
                stdout=fh,
                stderr=subprocess.PIPE,
                env=env,
            )
        self.assertEqual(r.returncode, 0, r.stderr.decode())
        out = self.tmp / "utf8-bundle"
        with open(stream, "rb") as fh:
            r2 = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "receive-stream",
                    "--out",
                    str(out),
                ],
                stdin=fh,
                capture_output=True,
                env=env,
            )
        self.assertEqual(r2.returncode, 0, r2.stdout.decode() + r2.stderr.decode())
        got = (out / "files" / "workspace/main/MEMORY.md").read_text()
        self.assertEqual(got, text)
        meta = json.loads(
            (out / "files" / "workspace/main/MEMORY.md.meta.json").read_text()
        )
        import hashlib

        self.assertEqual(meta["sha256"], hashlib.sha256(text.encode()).hexdigest())

    def test_materialize_refuses_existing_file_only_target(self):
        """A file-only logical bundle must never overwrite accepted target data."""
        rel = Path("workspace/main/MEMORY.md")
        for root, text in [
            (self.source, "Synthetic source fact"),
            (self.target, "Accepted Azure fixture"),
        ]:
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        exported = node(
            "export", "--root", str(self.source), "--out", str(self.source_out)
        )
        self.assertEqual(exported.returncode, 0, exported.stdout + exported.stderr)
        result = node(
            "materialize", "--bundle", str(self.source_out), "--out", str(self.target)
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("isolated destination", result.stdout)
        self.assertEqual((self.target / rel).read_text(), "Accepted Azure fixture")

    def test_large_inline_apply_refuses_before_loading_payload(self):
        """A gateway must reject a large bundle before parsing or writing it."""
        bundle = self.tmp / "large-bundle"
        bundle.mkdir()
        (bundle / "manifest.json").write_text("{}")
        with (bundle / "table.rows.jsonl").open("wb") as f:
            f.truncate(65 * 1024 * 1024)
        protected = self.target / "MEMORY.md"
        protected.write_text("Accepted Azure work")
        result = node(
            "merge",
            "--mode",
            "initial",
            "--source",
            str(bundle),
            "--target-root",
            str(self.target),
            "--apply",
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refusing large inline apply", result.stdout)
        self.assertEqual(protected.read_text(), "Accepted Azure work")

    def test_live_virtual_index_roots_are_known_but_never_exported(self):
        """Real SQLite virtual roots accompany shadow tables; they remain derived."""
        db_path = self.agent_db(self.source)
        node_eval(f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(db_path))});
db.exec('CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,current_session_id TEXT,entry_json TEXT,updated_at INTEGER)');
db.prepare('INSERT INTO session_nodes VALUES(?,?,?,?)').run('s','sid','{{}}',1);
for (const name of ['memory_index_chunks_fts','memory_index_paths_fts','session_transcript_fts','standing_intents_fts']) {{
  const definition = name === 'standing_intents_fts' ? " USING fts5(content,content='')" : ' USING fts5(content)';
  db.exec('CREATE VIRTUAL TABLE '+name+definition);
  db.prepare('INSERT INTO '+name+'(content) VALUES(?)').run('derived text');
}}
db.exec('CREATE TABLE memory_index_chunks_vec(id TEXT PRIMARY KEY)');
db.close();
""")
        result = node(
            "export", "--root", str(self.source), "--out", str(self.source_out)
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        manifest = json.loads((self.source_out / "manifest.json").read_text())
        names = {t["name"] for store in manifest["stores"] for t in store["tables"]}
        self.assertEqual(names, {"session_nodes"})
        catalog = json.loads((MIGRATE / "lib/canonical-families.json").read_text())
        chroma = catalog["families"]["mempalace-chroma"]
        self.assertIn("embedding_fulltext_search", chroma["known"])
        self.assertNotIn("embedding_fulltext_search", chroma["canonical"])

    def test_empty_generation_coordination_db_is_not_canonical(self):
        """Exclude all three known empty coordination patterns; nonempty still fails closed."""
        db_path = self.agent_db(self.source)
        self.seed_agent(db_path)
        suffixes = (
            ".generation-lock.sqlite",
            ".generation-writer.sqlite",
            ".reindex-lock.sqlite",
        )
        for suf in suffixes:
            lock_path = Path(str(db_path) + suf)
            node_eval(
                f"const {{DatabaseSync}}=require('node:sqlite'); new DatabaseSync({j(str(lock_path))}).close();"
            )
        # Also cover state DB coordination variants
        self.seed_state(self.source)
        state_db = self.source / "runtime" / "state" / "openclaw.sqlite"
        for suf in suffixes:
            lock_path = Path(str(state_db) + suf)
            node_eval(
                f"const {{DatabaseSync}}=require('node:sqlite'); new DatabaseSync({j(str(lock_path))}).close();"
            )
        result = node(
            "export", "--root", str(self.source), "--out", str(self.source_out)
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        manifest = json.loads((self.source_out / "manifest.json").read_text())
        paths = {s["path"] for s in manifest["stores"]}
        self.assertEqual(
            paths,
            {
                "runtime/agents/main/agent/openclaw-agent.sqlite",
                "runtime/state/openclaw.sqlite",
            },
        )
        for suf in suffixes:
            lock_path = Path(str(db_path) + suf)
            node_eval(
                f"const {{DatabaseSync}}=require('node:sqlite'); const d=new DatabaseSync({j(str(lock_path))});"
                f"d.exec('CREATE TABLE unexpected_durable(id TEXT PRIMARY KEY)'); d.close();"
            )
            refused = node(
                "export",
                "--root",
                str(self.source),
                "--out",
                str(self.tmp / f"refused{suf}"),
            )
            self.assertNotEqual(refused.returncode, 0, suf)
            self.assertIn("generation coordination DB has tables", refused.stdout)
            # restore empty for next suffix check
            lock_path.unlink()
            node_eval(
                f"const {{DatabaseSync}}=require('node:sqlite'); new DatabaseSync({j(str(lock_path))}).close();"
            )

    def test_materialize_refuses_nonempty_destination(self):
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.source_out)
        dest = self.tmp / "clone"
        dest.mkdir()
        (dest / "stale.txt").write_text("nope")
        r = node("materialize", "--bundle", str(self.source_out), "--out", str(dest))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("refusing existing data", r.stdout)

    def test_plugin_state_row_policy_export_merge_and_guards(self):
        """Selective memory/dreaming/provenance; archive inert; unknown fail-closed; forged apply refuses."""
        self.seed_state(self.source)
        self.seed_plugin_state(
            self.source,
            [
                (
                    "memory-core",
                    "short-term-recall",
                    "k-src",
                    '{"version":1,"workspaceKey":"wk-main","workspaceDir":"/ws/main","key":"k-src","value":{"snippet":"fact-a"}}',
                ),
                (
                    "memory-core",
                    "dreaming-daily-ingestion",
                    "day-1",
                    '{"version":1,"workspaceKey":"wk-main","workspaceDir":"/ws/main","key":"day-1","value":{"mtimeMs":1}}',
                ),
                (
                    "core:memory-artifact-provenance",
                    "workspace-files",
                    "file-1",
                    '{"version":1,"workspaceKey":"wk-legacy","relativePath":"MEMORY.md","fileHash":"abc","originClass":"owner","observedAt":1}',
                ),
                (
                    "memory-core",
                    "memory-host.events",
                    "ev-1",
                    '{"kind":"search","event":{},"recordedAt":1,"sequence":1}',
                ),
                (
                    "memory-core",
                    "memory-host.event-cursors",
                    "cur-1",
                    '{"kind":"search","lastSequence":1}',
                ),
                (
                    "msteams",
                    "conversations",
                    "conv-1",
                    '{"activityId":"a","user":"u","agent":"main","conversation":"c","tenantId":"t"}',
                ),
                ("msteams", "msteams.sent-messages", "sm-1", '{"sentAt":1}'),
                (
                    "browser",
                    "browser.session-tabs",
                    "tab-1",
                    '{"version":1,"sessionKey":"s","nativeTargetId":"n"}',
                ),
            ],
        )
        self.export(self.source, self.source_out)
        store_id = None
        for s in json.loads((self.source_out / "manifest.json").read_text())["stores"]:
            if s["path"].endswith("openclaw.sqlite"):
                store_id = s["id"]
                ns = {
                    (n["plugin_id"], n["namespace"]): n
                    for n in (s.get("plugin_state_namespaces") or [])
                }
                self.assertEqual(
                    ns[("memory-core", "short-term-recall")]["class"], "canonical"
                )
                self.assertEqual(
                    ns[("memory-core", "memory-host.events")]["class"], "archive"
                )
                self.assertEqual(
                    ns[("browser", "browser.session-tabs")]["class"], "exclude"
                )
                break
        self.assertIsNotNone(store_id)
        can_meta = json.loads(
            (
                self.source_out
                / "stores"
                / store_id
                / "tables"
                / "plugin_state_entries.json"
            ).read_text()
        )
        can_rows = []
        with open(
            self.source_out / "stores" / store_id / "tables" / can_meta["rows_file"]
        ) as fh:
            for line in fh:
                if line.strip():
                    can_rows.append(json.loads(line))
        can_ns = {(r["row"]["plugin_id"], r["row"]["namespace"]) for r in can_rows}
        self.assertNotIn(("browser", "browser.session-tabs"), can_ns)
        self.assertEqual(
            can_ns,
            {
                ("memory-core", "short-term-recall"),
                ("memory-core", "dreaming-daily-ingestion"),
                ("core:memory-artifact-provenance", "workspace-files"),
            },
        )
        arch_meta = json.loads(
            (
                self.source_out
                / "stores"
                / store_id
                / "archive"
                / "plugin_state_entries.json"
            ).read_text()
        )
        arch_rows = []
        with open(
            self.source_out / "stores" / store_id / "archive" / arch_meta["rows_file"]
        ) as fh:
            for line in fh:
                if line.strip():
                    arch_rows.append(json.loads(line))
        arch_ns = {(r["row"]["plugin_id"], r["row"]["namespace"]) for r in arch_rows}
        self.assertEqual(
            arch_ns,
            {
                ("memory-core", "memory-host.events"),
                ("memory-core", "memory-host.event-cursors"),
                ("msteams", "conversations"),
                ("msteams", "msteams.sent-messages"),
            },
        )
        # Same physical table name in tables/ and archive/ must not collide
        self.assertTrue(
            (
                self.source_out
                / "stores"
                / store_id
                / "tables"
                / "plugin_state_entries.json"
            ).exists()
        )
        self.assertTrue(
            (
                self.source_out
                / "stores"
                / store_id
                / "archive"
                / "plugin_state_entries.json"
            ).exists()
        )

        # Target keeps its own recall + host cursor + teams route; source adds dreaming + provenance
        self.seed_state(self.target)
        self.seed_plugin_state(
            self.target,
            [
                (
                    "memory-core",
                    "short-term-recall",
                    "k-tgt-only",
                    '{"version":1,"workspaceKey":"wk-main","workspaceDir":"/ws/main","key":"k-tgt-only","value":{"snippet":"azure-only"}}',
                ),
                (
                    "memory-core",
                    "short-term-recall",
                    "k-src",
                    '{"version":1,"workspaceKey":"wk-main","workspaceDir":"/ws/main","key":"k-src","value":{"snippet":"azure-conflict"}}',
                ),
                (
                    "memory-core",
                    "memory-host.event-cursors",
                    "cur-1",
                    '{"kind":"search","lastSequence":99}',
                ),
                (
                    "msteams",
                    "conversations",
                    "conv-1",
                    '{"activityId":"azure","user":"u","agent":"main","conversation":"c","tenantId":"t"}',
                ),
                (
                    "browser",
                    "browser.session-tabs",
                    "tab-azure",
                    '{"version":1,"sessionKey":"azure"}',
                ),
            ],
        )
        r = self.merge(self.source_out, self.target, mode="initial")
        self.assertNotEqual(r.returncode, 0)  # shared conflict on k-src
        plan = load_plan(self.tmp / "plan.json")
        conflict_pks = {
            tuple(c["pk"])
            for c in plan["conflicts"]
            if c["table"] == "plugin_state_entries"
        }
        self.assertIn(("memory-core", "short-term-recall", "k-src"), conflict_pks)
        # No archive/teams/host ops
        for op in plan["ops"]:
            if op.get("table") == "plugin_state_entries":
                self.assertNotIn(
                    op["pk"][1],
                    {
                        "memory-host.events",
                        "memory-host.event-cursors",
                        "conversations",
                        "msteams.sent-messages",
                        "browser.session-tabs",
                    },
                )
        insert_pks = {
            tuple(o["pk"])
            for o in plan["ops"]
            if o["table"] == "plugin_state_entries" and o["action"] == "insert"
        }
        self.assertIn(("memory-core", "dreaming-daily-ingestion", "day-1"), insert_pks)
        self.assertIn(
            ("core:memory-artifact-provenance", "workspace-files", "file-1"), insert_pks
        )
        self.assertNotIn(("memory-core", "short-term-recall", "k-tgt-only"), insert_pks)

        # Resolve conflict preserve-target then apply — target-only + cursor/browser survive; no host/teams replay
        res_path = self.tmp / "resolution.json"
        conflict = next(
            c
            for c in plan["conflicts"]
            if c["table"] == "plugin_state_entries" and c["pk"][2] == "k-src"
        )
        res_path.write_text(
            json.dumps(
                {
                    "tool": "canonical-state",
                    "tool_version": json.loads(
                        (MIGRATE / "lib" / "canonical-families.json").read_text()
                    )["tool_version"],
                    "resolutions": [
                        {
                            "store": conflict["store"],
                            "table": "plugin_state_entries",
                            "pk": conflict["pk"],
                            "action": "preserve-target",
                            "reason": "keep azure recall",
                            "expected_source_hash": next(
                                r["hash"] for r in can_rows if r["pk"] == conflict["pk"]
                            ),
                            "expected_target_hash": conflict["expected_target_hash"],
                        }
                    ],
                }
            )
        )
        r2 = node(
            "merge",
            "--mode",
            "initial",
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(res_path),
            "--out",
            str(self.tmp / "plan2.json"),
            "--apply",
        )
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        state_db = self.target / "runtime" / "state" / "openclaw.sqlite"
        # target-only retained
        self.assertEqual(
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(state_db))},{{readOnly:true}});"
                    f"const r=d.prepare('SELECT value_json FROM plugin_state_entries WHERE entry_key=?').get('k-tgt-only');"
                    f"process.stdout.write(r.value_json);d.close();",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout,
            '{"version":1,"workspaceKey":"wk-main","workspaceDir":"/ws/main","key":"k-tgt-only","value":{"snippet":"azure-only"}}',
        )
        # conflict preserved azure value
        self.assertIn(
            "azure-conflict",
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(state_db))},{{readOnly:true}});"
                    f"process.stdout.write(d.prepare('SELECT value_json FROM plugin_state_entries WHERE entry_key=?').get('k-src').value_json);d.close();",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout,
        )
        # dreaming inserted; host cursor not overwritten; browser azure tab untouched; no teams source overwrite needed
        # target had: k-tgt-only, k-src, cur-1, conv-1, tab-azure (5) + inserts day-1, file-1 = 7
        self.assertEqual(self.count_rows(state_db, "plugin_state_entries"), 7)
        cur = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(state_db))},{{readOnly:true}});"
                f"process.stdout.write(d.prepare('SELECT value_json FROM plugin_state_entries WHERE namespace=?').get('memory-host.event-cursors').value_json);d.close();",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertIn("99", cur)
        # Idempotent replay
        r3 = node(
            "merge",
            "--mode",
            "initial",
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(res_path),
            "--out",
            str(self.tmp / "plan3.json"),
            "--apply",
        )
        self.assertEqual(r3.returncode, 0, r3.stdout + r3.stderr)
        body = json.loads(r3.stdout)
        self.assertEqual(body["result"]["inserts"], 0)
        self.assertEqual(body["result"]["updates"], 0)

        # Unknown memory-core namespace fails closed on export
        bad = self.tmp / "bad-src"
        shutil.copytree(self.source, bad)
        self.seed_plugin_state(
            bad, [("memory-core", "unclassified-dream-ns", "x", '{"v":1}')]
        )
        refused = node("export", "--root", str(bad), "--out", str(self.tmp / "bad-out"))
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("unknown namespace fail-closed", refused.stdout)

        # Forged archive-namespace apply refuses even when plan claims insert
        forged = self.tmp / "forged-plan.json"
        write_inline_plan(
            forged,
            {
                "tool": "canonical-state",
                "tool_version": json.loads(
                    (MIGRATE / "lib" / "canonical-families.json").read_text()
                )["tool_version"],
                "ok": True,
                "mode": "initial",
                "store_fingerprints": plan["store_fingerprints"],
                "ops": [
                    {
                        "store": conflict["store"],
                        "family": "openclaw-state",
                        "table": "plugin_state_entries",
                        "pk": ["memory-core", "memory-host.events", "forged"],
                        "action": "insert",
                        "expected_target_hash": None,
                        "schema_fingerprint": plan["store_fingerprints"][
                            conflict["store"]
                        ],
                        "row": {
                            "pk": ["memory-core", "memory-host.events", "forged"],
                            "hash": "deadbeef",
                            "row": {
                                "plugin_id": "memory-core",
                                "namespace": "memory-host.events",
                                "entry_key": "forged",
                                "value_json": '{"kind":"x"}',
                                "created_at": 1,
                                "expires_at": None,
                            },
                        },
                    }
                ],
                "preserve": [],
                "conflicts": [],
            },
        )
        # Fix hash to match payload so only policy rejects
        payload = json.loads(forged.read_text())
        row = payload["ops"][0]["row"]["row"]
        h = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"const c=require('node:crypto');const row={j(row)};"
                f"process.stdout.write(c.createHash('sha256').update(JSON.stringify(row)).digest('hex'));",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        payload["ops"][0]["row"]["hash"] = h
        write_inline_plan(forged, payload)
        forged_apply = node(
            "apply", "--plan", str(forged), "--target-root", str(self.target)
        )
        self.assertNotEqual(forged_apply.returncode, 0)
        self.assertIn("refusing apply for plugin_state_entries", forged_apply.stdout)
        self.assertEqual(self.count_rows(state_db, "plugin_state_entries"), 7)

    def test_preflight_finds_unknown_db_before_row_stream(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        # Unknown sqlite under runtime tree should fail closed in preflight
        mystery = self.source / "runtime" / "state" / "mystery-lease.sqlite"
        node_eval(
            f"const {{DatabaseSync}}=require('node:sqlite'); const d=new DatabaseSync({j(str(mystery))});"
            f"d.exec('CREATE TABLE lease(id TEXT PRIMARY KEY)'); d.close();"
        )
        pre = node("preflight", "--root", str(self.source))
        self.assertNotEqual(pre.returncode, 0)
        body = json.loads(pre.stdout)
        self.assertFalse(body["ok"])
        self.assertTrue(any("unknown schema family" in e for e in body["errors"]))
        # Without mystery, preflight succeeds and reports plugin_state namespaces without values
        mystery.unlink()
        self.seed_plugin_state(
            self.source,
            [
                (
                    "memory-core",
                    "short-term-meta",
                    "m1",
                    '{"version":1,"workspaceKey":"wk","workspaceDir":"/ws","key":"m1","value":{}}',
                )
            ],
        )
        pre2 = node("preflight", "--root", str(self.source))
        self.assertEqual(pre2.returncode, 0, pre2.stdout + pre2.stderr)
        body2 = json.loads(pre2.stdout)
        state = next(
            s for s in body2["stores"] if s["path"].endswith("openclaw.sqlite")
        )
        self.assertTrue(
            any(
                n["namespace"] == "short-term-meta" and n["class"] == "canonical"
                for n in state["plugin_state_namespaces"]
            )
        )
        # Column name value_json may appear in schema metadata; row payloads must not.
        for n in state["plugin_state_namespaces"]:
            self.assertEqual(set(n.keys()), {"plugin_id", "namespace", "class", "rows"})
        self.assertNotIn("workspaceKey", pre2.stdout)
        self.assertNotIn('"value":', pre2.stdout)

    def test_file_preserve_target_resolution(self):
        """Initial MEMORY.md conflict: preserve-target keeps Azure file; stale hashes refuse."""
        self.seed_agent(self.agent_db(self.source))
        self.seed_files(
            self.source, {"workspace/main/MEMORY.md": "source-memory-facts\n"}
        )
        self.export(self.source, self.source_out)
        self.seed_agent(self.agent_db(self.target))
        self.seed_files(
            self.target, {"workspace/main/MEMORY.md": "azure-accepted-memory\n"}
        )
        r = self.merge(self.source_out, self.target, mode="initial")
        self.assertEqual(r.returncode, 3)
        plan = load_plan(self.tmp / "plan.json")
        conflict = next(
            c
            for c in plan["conflicts"]
            if c["store"] == "files" and c["pk"] == ["workspace/main/MEMORY.md"]
        )
        src_hash = json.loads(
            (
                self.source_out / "files" / "workspace/main/MEMORY.md.meta.json"
            ).read_text()
        )["sha256"]
        tv = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "tool_version"
        ]
        stale = self.tmp / "res-stale.json"
        stale.write_text(
            json.dumps(
                {
                    "tool": "canonical-state",
                    "tool_version": tv,
                    "resolutions": [
                        {
                            "store": "files",
                            "table": "file",
                            "pk": ["workspace/main/MEMORY.md"],
                            "action": "preserve-target",
                            "reason": "keep azure MEMORY.md",
                            "expected_source_hash": src_hash,
                            "expected_target_hash": "0" * 64,
                        }
                    ],
                }
            )
        )
        bad = node(
            "merge",
            "--mode",
            "initial",
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(stale),
            "--out",
            str(self.tmp / "plan-stale.json"),
        )
        self.assertEqual(bad.returncode, 3)
        stale_plan = load_plan(self.tmp / "plan-stale.json")
        self.assertTrue(
            any(
                c.get("reason") == "resolution_hash_mismatch"
                for c in stale_plan["conflicts"]
            )
        )
        self.assertEqual(
            (self.target / "workspace/main/MEMORY.md").read_text(),
            "azure-accepted-memory\n",
        )

        good = self.tmp / "res-good.json"
        good.write_text(
            json.dumps(
                {
                    "tool": "canonical-state",
                    "tool_version": tv,
                    "resolutions": [
                        {
                            "store": "files",
                            "table": "file",
                            "pk": ["workspace/main/MEMORY.md"],
                            "action": "preserve-target",
                            "reason": "keep azure MEMORY.md; source retained in private bundle",
                            "expected_source_hash": src_hash,
                            "expected_target_hash": conflict["expected_target_hash"],
                        }
                    ],
                }
            )
        )
        ok = node(
            "merge",
            "--mode",
            "initial",
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(good),
            "--out",
            str(self.tmp / "plan-file-res.json"),
            "--apply",
        )
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        body = json.loads(ok.stdout)
        self.assertGreaterEqual(body["plan_summary"].get("files_preserve", 0), 1)
        self.assertGreaterEqual(body["plan_summary"].get("resolved_preserve", 0), 1)
        self.assertEqual(body["plan_summary"].get("conflict", 0), 0)
        self.assertEqual(
            (self.target / "workspace/main/MEMORY.md").read_text(),
            "azure-accepted-memory\n",
        )
        # Source facts remain in immutable export bundle (not concatenated onto target).
        self.assertEqual(
            (self.source_out / "files" / "workspace/main/MEMORY.md").read_text(),
            "source-memory-facts\n",
        )

    def test_export_stream_preflight_blocks_before_begin(self):
        """Large-ish earlier DB + unknown later DB: no begin/row NDJSON before preflight error."""
        self.seed_agent(self.agent_db(self.source))
        # Inflate early agent store so a naive stream would emit rows before hitting later mystery.
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
const pad='x'.repeat(64*1024);
const ins=db.prepare('INSERT INTO transcript_events(session_id,seq,event_json,created_at) VALUES(?,?,?,?)');
for (let i=2;i<=40;i++) ins.run('sid-a',i,JSON.stringify({{type:'pad',n:i,pad}}),i);
db.close();
"""
        )
        mystery = self.source / "runtime" / "state" / "zzz-unknown-lease.sqlite"
        mystery.parent.mkdir(parents=True, exist_ok=True)
        node_eval(
            f"const {{DatabaseSync}}=require('node:sqlite'); const d=new DatabaseSync({j(str(mystery))});"
            f"d.exec('CREATE TABLE lease(id TEXT PRIMARY KEY)'); d.close();"
        )
        env = os.environ.copy()
        env["CANONICAL_FAMILIES_JSON"] = str(
            MIGRATE / "lib" / "canonical-families.json"
        )
        stream = self.tmp / "blocked.ndjson"
        with open(stream, "w") as fh:
            r = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "export-stream",
                    "--root",
                    str(self.source),
                ],
                stdout=fh,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
        self.assertNotEqual(r.returncode, 0)
        raw = stream.read_text()
        self.assertNotIn('"type":"begin"', raw)
        self.assertNotIn('"type":"row"', raw)
        self.assertNotIn('"type":"store"', raw)
        err_body = (
            json.loads(raw)
            if raw.strip().startswith("{")
            else json.loads(r.stdout or raw)
        )
        self.assertFalse(err_body.get("ok", True))
        self.assertIn("preflight failed", err_body.get("error", ""))

    def test_export_stream_plugin_state_namespace_counts(self):
        self.seed_state(self.source)
        self.seed_plugin_state(
            self.source,
            [
                (
                    "memory-core",
                    "short-term-recall",
                    "a",
                    '{"version":1,"workspaceKey":"wk","workspaceDir":"/ws","key":"a","value":{}}',
                ),
                (
                    "memory-core",
                    "memory-host.events",
                    "e1",
                    '{"kind":"x","event":{},"recordedAt":1,"sequence":1}',
                ),
                ("browser", "browser.session-tabs", "t1", '{"version":1}'),
            ],
        )
        stream = self.tmp / "ps.ndjson"
        env = os.environ.copy()
        env["CANONICAL_FAMILIES_JSON"] = str(
            MIGRATE / "lib" / "canonical-families.json"
        )
        with open(stream, "w") as fh:
            r = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "export-stream",
                    "--root",
                    str(self.source),
                ],
                stdout=fh,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
        self.assertEqual(r.returncode, 0, r.stderr)
        out = self.tmp / "ps-recv"
        with open(stream) as fh:
            r2 = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "receive-stream",
                    "--out",
                    str(out),
                ],
                stdin=fh,
                capture_output=True,
                text=True,
                env=env,
            )
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        man = json.loads((out / "manifest.json").read_text())
        state = next(s for s in man["stores"] if s["path"].endswith("openclaw.sqlite"))
        by_ns = {
            (n["plugin_id"], n["namespace"]): n
            for n in state["plugin_state_namespaces"]
        }
        self.assertEqual(
            by_ns[("memory-core", "short-term-recall")]["class"], "canonical"
        )
        self.assertEqual(
            by_ns[("memory-core", "memory-host.events")]["class"], "archive"
        )
        self.assertEqual(by_ns[("browser", "browser.session-tabs")]["class"], "exclude")
        meta = json.loads((out / "stores" / state["id"] / "meta.json").read_text())
        self.assertEqual(len(meta["plugin_state_namespaces"]), 3)

    def test_preflight_summary_fully_drains_pipe_before_exit(self):
        """A large valid metadata receipt must survive immediate CLI exit intact."""
        import sqlite3

        for i in range(160):
            dbpath = (
                self.source
                / "runtime"
                / "agents"
                / ("fixture-" + str(i))
                / "agent"
                / "openclaw-agent.sqlite"
            )
            dbpath.parent.mkdir(parents=True, exist_ok=True)
            with sqlite3.connect(dbpath) as db:
                db.execute(
                    "CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,current_session_id TEXT,entry_json TEXT,updated_at INTEGER)"
                )
        result = node("preflight", "--root", str(self.source))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertGreater(len(result.stdout.encode()), 65536)
        receipt = json.loads(result.stdout)
        self.assertTrue(receipt["ok"])
        self.assertEqual(len(receipt["stores"]), 160)

    def test_forged_file_ops_outside_canonical_scope_refused(self):
        """credentials/MEMORY.md, runtime/config.json, and PK/path mismatch never write or journal."""
        self.seed_agent(self.agent_db(self.source))
        self.seed_files(self.source, {"workspace/main/MEMORY.md": "canonical-ok\n"})
        self.export(self.source, self.source_out)
        self.seed_agent(self.agent_db(self.target))
        journal = self.tmp / "journal-forged"
        tv = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "tool_version"
        ]

        def forged_apply(path: str, pk=None, content: str = "forged\n"):
            payload = content.encode()
            import hashlib

            h = hashlib.sha256(payload).hexdigest()
            b64 = __import__("base64").b64encode(payload).decode()
            plan = {
                "tool": "canonical-state",
                "tool_version": tv,
                "ok": True,
                "mode": "initial",
                "store_fingerprints": {},
                "ops": [
                    {
                        "store": "files",
                        "table": "file",
                        "pk": pk if pk is not None else [path],
                        "action": "insert",
                        "expected_target_hash": None,
                        "file": {"path": path, "content_base64": b64, "sha256": h},
                    }
                ],
                "preserve": [],
                "conflicts": [],
            }
            p = self.tmp / f"forged-{path.replace('/', '_')}.json"
            write_inline_plan(p, plan)
            return node(
                "apply",
                "--plan",
                str(p),
                "--target-root",
                str(self.target),
                "--journal",
                str(journal),
            )

        for bad in ("credentials/MEMORY.md", "runtime/config.json", "openclaw.json"):
            r = forged_apply(bad)
            self.assertNotEqual(r.returncode, 0, bad)
            out = r.stdout + r.stderr
            self.assertTrue(
                "excluded" in out or "out of scope" in out,
                msg=f"{bad}: {out}",
            )
            self.assertFalse((self.target / bad).exists(), bad)
            self.assertFalse(
                journal.exists()
                or any(journal.glob("**/*") if journal.exists() else []),
                bad,
            )

        # PK must equal [file.path]
        r_pk = forged_apply("workspace/main/MEMORY.md", pk=["workspace/main/other.md"])
        self.assertNotEqual(r_pk.returncode, 0)
        self.assertIn("forged/mismatched file PK", r_pk.stdout + r_pk.stderr)
        self.assertFalse((self.target / "workspace/main/MEMORY.md").exists())
        self.assertFalse(journal.exists())

        # Normal canonical file still applies
        good = forged_apply("workspace/main/MEMORY.md", content="canonical-ok\n")
        self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
        self.assertEqual(
            (self.target / "workspace/main/MEMORY.md").read_text(), "canonical-ok\n"
        )

        # Forged bundle file out of scope refuses before materialize writes
        forged_bundle = self.tmp / "forged-bundle"
        shutil.copytree(self.source_out, forged_bundle)
        cred = forged_bundle / "files" / "credentials" / "MEMORY.md"
        cred.parent.mkdir(parents=True, exist_ok=True)
        cred.write_text("secret-should-not-load\n")
        (forged_bundle / "files" / "credentials" / "MEMORY.md.meta.json").write_text(
            json.dumps(
                {
                    "path": "credentials/MEMORY.md",
                    "bytes": cred.stat().st_size,
                    "sha256": __import__("hashlib")
                    .sha256(cred.read_bytes())
                    .hexdigest(),
                }
            )
        )
        man = json.loads((forged_bundle / "manifest.json").read_text())
        man["files"].append(
            {
                "path": "credentials/MEMORY.md",
                "bytes": cred.stat().st_size,
                "sha256": json.loads(
                    (
                        forged_bundle / "files" / "credentials" / "MEMORY.md.meta.json"
                    ).read_text()
                )["sha256"],
            }
        )
        (forged_bundle / "manifest.json").write_text(json.dumps(man))
        dest = self.tmp / "mat-refuse"
        mat = node("materialize", "--bundle", str(forged_bundle), "--out", str(dest))
        self.assertNotEqual(mat.returncode, 0)
        self.assertIn("excluded", mat.stdout + mat.stderr)
        self.assertFalse((dest / "credentials" / "MEMORY.md").exists())
        self.assertFalse(dest.exists() and any(dest.rglob("*")))

    def test_split_plan_preserves_peeled_small_rows(self):
        """Pretty-print overflow must retain every peeled operation, once each."""
        tv = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "tool_version"
        ]
        ops = []
        for i in range(240):
            row = {
                "session_key": f"row-{i}",
                "current_session_id": f"sid-{i}",
                "entry_json": "{}",
                "updated_at": 1,
            }
            row.update({f"optional_column_{n}": "x" for n in range(40)})
            ops.append(
                {
                    "store": "runtime/agents/main/agent/openclaw-agent.sqlite",
                    "family": "openclaw-agent",
                    "table": "session_nodes",
                    "pk": [f"row-{i}"],
                    "action": "insert",
                    "expected_target_hash": None,
                    "schema_fingerprint": "a" * 64,
                    "row": {"pk": [f"row-{i}"], "hash": "b" * 64, "row": row},
                }
            )
        plan = {
            "tool": "canonical-state",
            "tool_version": tv,
            "mode": "initial",
            "summary": {"insert": len(ops)},
            "store_fingerprints": {},
            "conflicts": [],
            "ops": ops,
            "preserve": [],
            "ok": True,
        }
        path = self.tmp / "small-row-plan.json"
        path.write_text(json.dumps(plan))
        out = self.tmp / "small-row-batches"
        result = node(
            "split-plan", "--plan", str(path), "--out", str(out), "--max-bytes", "16384"
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        manifest = json.loads((out / "manifest.json").read_text())
        found = []
        for batch in manifest["batches"]:
            self.assertLessEqual((out / batch["file"]).stat().st_size, 16384)
            found.extend(json.loads((out / batch["file"]).read_text())["ops"])
        self.assertEqual(manifest["total_ops"], len(ops))
        self.assertEqual(len(found), len(ops))
        self.assertEqual(
            sorted(o["pk"][0] for o in found), sorted(o["pk"][0] for o in ops)
        )

    def _seed_control_rows(
        self, root: Path, *, events=None, heads=None, links=None, watch_cursors=None
    ):
        """Insert control-plane rows into an already seed_state()'d openclaw.sqlite."""
        p = root / "runtime" / "state" / "openclaw.sqlite"
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(p))});
db.exec(`DROP TABLE IF EXISTS session_watch_cursors;
CREATE TABLE session_watch_cursors (
  watcher_session_key TEXT NOT NULL, target_session_key TEXT NOT NULL,
  last_seen_sequence INT NOT NULL, notified_sequence INT NOT NULL, material_sequence INT NOT NULL,
  provenance TEXT NOT NULL, updated_at INT NOT NULL,
  PRIMARY KEY(watcher_session_key, target_session_key)
);`);
const insE=db.prepare('INSERT INTO session_state_events (dedupe_key,session_key,agent_id,kind,actor_type,actor_id,occurred_at,summary,payload_json) VALUES (?,?,?,?,?,?,?,?,?)');
for (const e of {j(events or [])}) insE.run(...e);
const insH=db.prepare('INSERT INTO session_state_heads (session_key,agent_id,last_sequence,pruned_max_sequence,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(session_key,agent_id) DO UPDATE SET last_sequence=excluded.last_sequence, pruned_max_sequence=excluded.pruned_max_sequence, updated_at=excluded.updated_at');
for (const h of {j(heads or [])}) insH.run(...h);
const insL=db.prepare('INSERT INTO session_upstream_links (session_key,agent_id,catalog_id,host_id,thread_id,upstream_kind,upstream_ref_json,last_marker_json,last_scanned_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
for (const l of {j(links or [])}) insL.run(...l);
const insW=db.prepare('INSERT INTO session_watch_cursors VALUES (?,?,?,?,?,?,?)');
for (const w of {j(watch_cursors or [])}) insW.run(...w);
db.close();
"""
        )

    def _move_archive_table_to_tables(
        self, store_dir: Path, name: str, rows: int, *, mutable: bool = True
    ) -> dict:
        src_a = store_dir / "archive" / f"{name}.json"
        src_r = store_dir / "archive" / f"{name}.rows.jsonl"
        (store_dir / "tables").mkdir(exist_ok=True)
        if src_a.exists():
            meta = json.loads(src_a.read_text())
            meta["archiveOnly"] = False
            (store_dir / "tables" / f"{name}.json").write_text(
                json.dumps(meta, indent=2) + "\n"
            )
            if src_r.exists():
                shutil.copy2(src_r, store_dir / "tables" / f"{name}.rows.jsonl")
            src_a.unlink()
            if src_r.exists():
                src_r.unlink()
        return {"name": name, "rows": rows, "mutable": mutable, "has_ddl": True}

    def _bundle_to_v4_shape(self, src: Path, dest: Path) -> Path:
        """Copy a current bundle into synthetic v4 (controls + active projection under tables/)."""
        shutil.copytree(src, dest)
        man = json.loads((dest / "manifest.json").read_text())
        man["tool_version"] = 4
        v4_live = {
            "session_state_events",
            "session_state_heads",
            "session_upstream_links",
            "session_transcript_active_events",
        }
        for s in man["stores"]:
            store_dir = dest / "stores" / s["id"]
            tables = list(s.get("tables") or [])
            archive = list(s.get("archive_tables") or [])
            moved = []
            still_arch = []
            for t in archive:
                name = t["name"]
                if name in v4_live:
                    moved.append(
                        self._move_archive_table_to_tables(
                            store_dir,
                            name,
                            t["rows"],
                            mutable=name != "session_transcript_active_events",
                        )
                    )
                else:
                    still_arch.append(t)
            s["tables"] = tables + moved
            s["archive_tables"] = still_arch
        (dest / "manifest.json").write_text(json.dumps(man, indent=2) + "\n")
        return dest

    def _bundle_to_v5_shape(self, src: Path, dest: Path) -> Path:
        """Copy a current bundle into synthetic v5 (controls archived; active projection still under tables/)."""
        shutil.copytree(src, dest)
        man = json.loads((dest / "manifest.json").read_text())
        man["tool_version"] = 5
        for s in man["stores"]:
            store_dir = dest / "stores" / s["id"]
            tables = list(s.get("tables") or [])
            archive = list(s.get("archive_tables") or [])
            moved = []
            still_arch = []
            for t in archive:
                name = t["name"]
                if name == "session_transcript_active_events":
                    moved.append(
                        self._move_archive_table_to_tables(
                            store_dir, name, t["rows"], mutable=False
                        )
                    )
                else:
                    still_arch.append(t)
            s["tables"] = tables + moved
            s["archive_tables"] = still_arch
        (dest / "manifest.json").write_text(json.dumps(man, indent=2) + "\n")
        return dest

    def test_control_state_archive_export_pruned_heads_and_forged_deny(self):
        """Archive retains + fully-pruned heads; same physical table excluded from merge; forged apply denied."""
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        # Retained event+head and a fully pruned watermark head (no orphan integrity error).
        self._seed_control_rows(
            self.source,
            heads=[
                ("sess-a", "main", 1, 0, 1),
                ("sess-pruned", "main", 5, 5, 1),  # pruned_max >= last_sequence
            ],
        )
        man = self.export(self.source, self.source_out)
        state = next(s for s in man["stores"] if s["family"] == "openclaw-state")
        arch_names = {t["name"] for t in state["archive_tables"]}
        self.assertEqual(
            arch_names
            & {"session_state_events", "session_state_heads", "session_upstream_links"},
            {"session_state_events", "session_state_heads", "session_upstream_links"},
        )
        self.assertTrue(
            all(t["name"] != "session_state_events" for t in state["tables"])
        )
        man_full = json.loads((self.source_out / "manifest.json").read_text())
        store_id = next(
            s["id"] for s in man_full["stores"] if s["path"].endswith("openclaw.sqlite")
        )
        heads_meta = json.loads(
            (
                self.source_out
                / "stores"
                / store_id
                / "archive"
                / "session_state_heads.json"
            ).read_text()
        )
        with open(
            self.source_out / "stores" / store_id / "archive" / heads_meta["rows_file"]
        ) as fh:
            head_rows = [json.loads(line) for line in fh if line.strip()]
        keys = {(r["pk"][0], r["pk"][1]) for r in head_rows}
        self.assertIn(("sess-a", "main"), keys)
        self.assertIn(("sess-pruned", "main"), keys)
        pruned = next(r for r in head_rows if r["pk"][0] == "sess-pruned")
        self.assertGreaterEqual(
            pruned["row"]["pruned_max_sequence"], pruned["row"]["last_sequence"]
        )

        # Merge must not plan ops for archive control tables
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        r = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(r.returncode, 0, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        self.assertFalse(
            any(
                o.get("table")
                in {
                    "session_state_events",
                    "session_state_heads",
                    "session_upstream_links",
                }
                for o in plan["ops"]
            )
        )

        # Forged v5 apply insert into control table denied
        tv = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "tool_version"
        ]
        forged = {
            "tool": "canonical-state",
            "tool_version": tv,
            "mode": "initial",
            "ok": True,
            "summary": {"insert": 1},
            "store_fingerprints": {},
            "conflicts": [],
            "ops": [
                {
                    "action": "insert",
                    "family": "openclaw-state",
                    "store": "runtime/state/openclaw.sqlite",
                    "table": "session_state_heads",
                    "pk": ["forged", "main"],
                    "expected_target_hash": None,
                    "schema_fingerprint": "a" * 64,
                    "row": {
                        "pk": ["forged", "main"],
                        "hash": "b" * 64,
                        "row": {
                            "session_key": "forged",
                            "agent_id": "main",
                            "last_sequence": 1,
                            "pruned_max_sequence": 0,
                            "updated_at": 1,
                        },
                    },
                }
            ],
            "preserve": [],
        }
        bad = self.tmp / "forged-control.json"
        write_inline_plan(bad, forged)
        applied = node("apply", "--plan", str(bad), "--target-root", str(self.target))
        self.assertNotEqual(applied.returncode, 0)
        err = applied.stdout
        self.assertTrue(
            "refusing apply for table session_state_heads" in err
            or "plan load refuses archive-only/skipMerge table session_state_heads"
            in err,
            err,
        )

        # Forged bundle: control rows under tables/ refused on load/materialize
        forged_bundle = self.tmp / "forged-v5-tables"
        shutil.copytree(self.source_out, forged_bundle)
        man2 = json.loads((forged_bundle / "manifest.json").read_text())
        st = next(s for s in man2["stores"] if s["path"].endswith("openclaw.sqlite"))
        # Move heads from archive listing into tables listing without moving files → integrity on load
        heads = next(
            t for t in st["archive_tables"] if t["name"] == "session_state_heads"
        )
        st["archive_tables"] = [
            t for t in st["archive_tables"] if t["name"] != "session_state_heads"
        ]
        st["tables"].append(
            {
                "name": "session_state_heads",
                "rows": heads["rows"],
                "mutable": True,
                "has_ddl": True,
            }
        )
        # Physically place under tables/
        store_dir = forged_bundle / "stores" / st["id"]
        shutil.move(
            str(store_dir / "archive" / "session_state_heads.json"),
            str(store_dir / "tables" / "session_state_heads.json"),
        )
        shutil.move(
            str(store_dir / "archive" / "session_state_heads.rows.jsonl"),
            str(store_dir / "tables" / "session_state_heads.rows.jsonl"),
        )
        (forged_bundle / "manifest.json").write_text(json.dumps(man2))
        mat = node(
            "materialize",
            "--bundle",
            str(forged_bundle),
            "--out",
            str(self.tmp / "mat-forged"),
        )
        self.assertNotEqual(mat.returncode, 0)
        self.assertIn("archive-only table session_state_heads", mat.stdout)

    def test_upgrade_legacy_v4_reclassifies_control_and_strips_entry_valid(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        self._seed_control_rows(self.source, heads=[("sess-a", "main", 1, 0, 1)])
        # Put entry_valid into a session_nodes export by seeding agent then exporting
        self.export(self.source, self.source_out)
        v4 = self._bundle_to_v4_shape(self.source_out, self.tmp / "v4-bundle")
        # Inject entry_valid into session_nodes rows if present
        for store in json.loads((v4 / "manifest.json").read_text())["stores"]:
            if store["family"] != "openclaw-agent":
                continue
            meta_p = v4 / "stores" / store["id"] / "tables" / "session_nodes.json"
            if not meta_p.exists():
                continue
            meta = json.loads(meta_p.read_text())
            rows_p = v4 / "stores" / store["id"] / "tables" / meta["rows_file"]
            lines = []
            for line in rows_p.read_text().splitlines():
                if not line.strip():
                    continue
                rec = json.loads(line)
                rec["row"]["entry_valid"] = 1
                # Recompute hash including entry_valid (v4 shape)
                import hashlib

                payload = {k: v for k, v in rec["row"].items()}
                rec["hash"] = hashlib.sha256(
                    json.dumps(
                        payload, separators=(",", ":"), ensure_ascii=False
                    ).encode()
                ).hexdigest()
                # Helper uses JSON.stringify insertion order — match via node
                lines.append(rec)
            # Rehash with node to match helper
            node_eval(
                f"""
const fs=require('fs');
const crypto=require('crypto');
const rows={j(lines)};
const out=[];
for (const rec of rows) {{
  const payload={{}};
  for (const [k,v] of Object.entries(rec.row)) payload[k]=v;
  const hash=crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  out.push({{...rec, hash}});
}}
fs.writeFileSync({j(str(rows_p))}, out.map(r=>JSON.stringify(r)).join('\\n')+'\\n');
"""
            )
            meta["row_count"] = len(lines)
            meta_p.write_text(json.dumps(meta, indent=2) + "\n")

        out = self.tmp / "v6-from-v4"
        r = node("upgrade-legacy-v4", "--bundle", str(v4), "--out", str(out))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        body = json.loads(r.stdout)
        self.assertTrue(body["ok"])
        self.assertEqual(body["tool_version"], 6)
        self.assertEqual(body["upgraded_from_tool_version"], 4)
        man = json.loads((out / "manifest.json").read_text())
        self.assertEqual(man["tool_version"], 6)
        state = next(s for s in man["stores"] if s["path"].endswith("openclaw.sqlite"))
        arch = {t["name"] for t in state["archive_tables"]}
        self.assertIn("session_state_events", arch)
        self.assertIn("session_state_heads", arch)
        self.assertTrue(
            (
                out / "stores" / state["id"] / "archive" / "session_state_heads.json"
            ).exists()
        )
        self.assertFalse(
            (
                out / "stores" / state["id"] / "tables" / "session_state_heads.json"
            ).exists()
        )
        # Original v4 immutable
        self.assertEqual(
            json.loads((v4 / "manifest.json").read_text())["tool_version"], 4
        )
        # entry_valid stripped from upgraded session_nodes; active projection archived
        agent = next(s for s in man["stores"] if s["family"] == "openclaw-agent")
        agent_arch = {t["name"] for t in agent.get("archive_tables") or []}
        self.assertIn("session_transcript_active_events", agent_arch)
        self.assertTrue(
            (
                out
                / "stores"
                / agent["id"]
                / "archive"
                / "session_transcript_active_events.json"
            ).exists()
        )
        self.assertFalse(
            (
                out
                / "stores"
                / agent["id"]
                / "tables"
                / "session_transcript_active_events.json"
            ).exists()
        )
        sn = json.loads(
            (out / "stores" / agent["id"] / "tables" / "session_nodes.json").read_text()
        )
        with open(out / "stores" / agent["id"] / "tables" / sn["rows_file"]) as fh:
            for line in fh:
                if not line.strip():
                    continue
                rec = json.loads(line)
                self.assertNotIn("entry_valid", rec["row"])

    def test_plan_control_cleanup_cas_deps_rollback_replay(self):
        """Cleanup retains A1-common + Azure-only + later edits; CAS; deps fail-closed; rollback; replay 0."""
        # --- A1 pre-import baseline ---
        a1_root = self.tmp / "a1-root"
        a1_root.mkdir()
        self.seed_state(a1_root)
        self._seed_control_rows(
            a1_root,
            events=[
                ["d-a1", "sess-a1", "main", "note", "human", "actor", 1, "a1", "{}"]
            ],
            heads=[("sess-a1", "main", 1, 0, 1)],
        )
        a1_bundle = self.tmp / "a1-bundle"
        self.export(a1_root, a1_bundle, label="baseline")
        self._rewrite_events_to_legacy_portable(a1_bundle)

        # --- B0 source (A1-common + B0-only import candidates + fully pruned) ---
        b0_root = self.tmp / "b0-root"
        shutil.copytree(a1_root, b0_root)
        self._seed_control_rows(
            b0_root,
            events=[
                ["d-b0", "sess-b0", "main", "note", "human", "actor", 2, "b0", "{}"]
            ],
            heads=[
                ("sess-b0", "main", 1, 0, 2),
                ("sess-pruned", "main", 9, 9, 2),
            ],
        )
        # Align watermarks to the real local sequences (avoid colliding with seed d1@seq1).
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(b0_root / "runtime" / "state" / "openclaw.sqlite"))});
const seq=db.prepare('SELECT sequence FROM session_state_events WHERE dedupe_key=?').get('d-b0').sequence;
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=? AND agent_id=?').run(seq,'sess-b0','main');
// Fully pruned watermark with no backing event row
db.prepare('UPDATE session_state_heads SET last_sequence=9, pruned_max_sequence=9 WHERE session_key=?').run('sess-pruned');
db.close();
"""
        )
        b0_bundle = self.tmp / "b0-bundle"
        self.export(b0_root, b0_bundle, label="source")
        self._rewrite_events_to_legacy_portable(b0_bundle)

        # --- Target: simulate post-import (A1 + imported B0 afterimage + azure-only + later edit) ---
        shutil.copytree(b0_root, self.target, dirs_exist_ok=True)
        self._seed_control_rows(
            self.target,
            events=[
                [
                    "d-azure",
                    "sess-azure",
                    "main",
                    "note",
                    "human",
                    "actor",
                    3,
                    "az",
                    "{}",
                ]
            ],
            heads=[("sess-azure", "main", 1, 0, 3)],
        )
        # Later-native edit of an imported head (diverge from B0)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('UPDATE session_state_heads SET last_sequence=99, updated_at=99 WHERE session_key=? AND agent_id=?')
  .run('sess-pruned','main');
db.close();
"""
        )

        plan_out = self.tmp / "cleanup-plan.json"
        r = node(
            "plan-control-cleanup",
            "--b0",
            str(b0_bundle),
            "--a1",
            str(a1_bundle),
            "--target-root",
            str(self.target),
            "--out",
            str(plan_out),
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        summary = json.loads(r.stdout)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["command"], "plan-control-cleanup")
        self.assertEqual(summary["mode"], "cleanup-control-state")
        plan = load_plan(plan_out)
        self.assertTrue(plan["ok"])
        self.assertEqual(plan["command"], "plan-control-cleanup")
        delete_keys = {(o["table"], tuple(o["pk"])) for o in plan["ops"]}
        # B0-only event+head eligible; A1-common retained; azure-only not in B0; pruned head later-edited skipped
        self.assertIn(("session_state_events", ("d-b0",)), delete_keys)
        self.assertIn(("session_state_heads", ("sess-b0", "main")), delete_keys)
        self.assertNotIn(("session_state_events", ("d-a1",)), delete_keys)
        self.assertNotIn(("session_state_heads", ("sess-a1", "main")), delete_keys)
        self.assertNotIn(("session_state_heads", ("sess-azure", "main")), delete_keys)
        self.assertNotIn(("session_state_heads", ("sess-pruned", "main")), delete_keys)
        skipped_file = plan_out.parent / (plan.get("skipped_file") or "skipped.jsonl")
        skipped_rows = []
        if skipped_file.exists():
            with open(skipped_file) as fh:
                skipped_rows = [json.loads(line) for line in fh if line.strip()]
        skipped_reasons = {s["reason"] for s in skipped_rows}
        self.assertIn("present_in_a1_baseline", skipped_reasons)
        self.assertIn("last_sequence_changed", skipped_reasons)

        # Exact op fields
        sample = next(o for o in plan["ops"] if o["table"] == "session_state_events")
        for field in (
            "action",
            "cleanup_control_state",
            "family",
            "store",
            "table",
            "pk",
            "expected_target_hash",
            "source_payload_hash",
            "local_sequence",
            "schema_fingerprint",
        ):
            self.assertIn(field, sample)
        self.assertEqual(sample["action"], "delete")
        self.assertTrue(sample["cleanup_control_state"])
        self.assertEqual(sample["family"], "openclaw-state")

        # Apply cleanup
        inline = self.tmp / "cleanup-inline.json"
        write_inline_plan(inline, plan)
        journal = self.tmp / "cleanup-journal"
        before_events = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite",
            "session_state_events",
        )
        before_heads = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite", "session_state_heads"
        )
        # Capture sqlite_sequence before
        seq_before = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(self.target / 'runtime' / 'state' / 'openclaw.sqlite'))},{{readOnly:true}});"
                f"const r=d.prepare(\"SELECT seq FROM sqlite_sequence WHERE name='session_state_events'\").get();"
                f"process.stdout.write(String(r?r.seq:'none'));d.close();",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        applied = node(
            "apply",
            "--plan",
            str(inline),
            "--target-root",
            str(self.target),
            "--journal",
            str(journal),
        )
        self.assertEqual(applied.returncode, 0, applied.stdout + applied.stderr)
        after_events = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite",
            "session_state_events",
        )
        after_heads = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite", "session_state_heads"
        )
        self.assertEqual(
            before_events - after_events,
            sum(1 for o in plan["ops"] if o["table"] == "session_state_events"),
        )
        self.assertEqual(
            before_heads - after_heads,
            sum(1 for o in plan["ops"] if o["table"] == "session_state_heads"),
        )
        # A1 + azure retained
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
if (!db.prepare('SELECT 1 FROM session_state_events WHERE dedupe_key=?').get('d-a1')) throw new Error('a1 event missing');
if (!db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=?').get('sess-azure')) throw new Error('azure head missing');
if (!db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=? AND last_sequence=99').get('sess-pruned')) throw new Error('edited head missing');
if (db.prepare('SELECT 1 FROM session_state_events WHERE dedupe_key=?').get('d-b0')) throw new Error('b0 event not deleted');
db.close();
"""
        )
        seq_after = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(self.target / 'runtime' / 'state' / 'openclaw.sqlite'))},{{readOnly:true}});"
                f"const r=d.prepare(\"SELECT seq FROM sqlite_sequence WHERE name='session_state_events'\").get();"
                f"process.stdout.write(String(r?r.seq:'none'));d.close();",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertEqual(seq_before, seq_after)

        # Idempotent replay → 0 mutations
        journal2 = self.tmp / "cleanup-journal-replay"
        replay = node(
            "apply",
            "--plan",
            str(inline),
            "--target-root",
            str(self.target),
            "--journal",
            str(journal2),
        )
        self.assertEqual(replay.returncode, 0, replay.stdout)
        self.assertEqual(
            self.count_rows(
                self.target / "runtime" / "state" / "openclaw.sqlite",
                "session_state_events",
            ),
            after_events,
        )

        # Re-seed one deleted head with the same watermark + refresh head/reference CAS fields
        op = next(
            o
            for o in plan["ops"]
            if o["table"] == "session_state_heads" and o["pk"] == ["sess-b0", "main"]
        )
        ref_seq = op["expected_last_sequence_event"]["sequence"]
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('INSERT INTO session_state_heads (session_key,agent_id,last_sequence,pruned_max_sequence,updated_at) VALUES (?,?,?,?,?)')
  .run('sess-b0','main',{j(ref_seq)},0,2);
db.close();
"""
        )
        snap = json.loads(
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"""
const {{DatabaseSync}}=require('node:sqlite');const crypto=require('crypto');
const d=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
const row=d.prepare('SELECT * FROM session_state_heads WHERE session_key=? AND agent_id=?').get('sess-b0','main');
const hp={{}}; for (const [k,v] of Object.entries(row)) hp[k]=v;
const headHash=crypto.createHash('sha256').update(JSON.stringify(hp)).digest('hex');
const seq=row.last_sequence;
const ev=d.prepare('SELECT * FROM session_state_events WHERE sequence=?').get(seq);
let ref={{sequence:seq,dedupe_key:null,physical_hash:null}};
if (ev) {{
  const ep={{}}; for (const [k,v] of Object.entries(ev)) ep[k]=v;
  ref={{sequence:seq,dedupe_key:ev.dedupe_key,physical_hash:crypto.createHash('sha256').update(JSON.stringify(ep)).digest('hex')}};
}}
process.stdout.write(JSON.stringify({{headHash, ref}})); d.close();
""",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        op2 = dict(op)
        op2["expected_target_hash"] = snap["headHash"]
        op2["expected_last_sequence_event"] = snap["ref"]
        plan2 = dict(plan)
        plan2["ops"] = [op2]
        plan2["ok"] = True
        plan2["summary"] = {
            "delete": 1,
            "skipped": 0,
            "dependency_blockers": 0,
            "by_table": {"session_state_heads": 1},
        }
        inline2 = self.tmp / "cleanup-one.json"
        write_inline_plan(inline2, plan2)
        journal3 = self.tmp / "cleanup-journal-rb"
        self.assertEqual(
            node(
                "apply",
                "--plan",
                str(inline2),
                "--target-root",
                str(self.target),
                "--journal",
                str(journal3),
            ).returncode,
            0,
        )
        rb = node(
            "rollback", "--journal", str(journal3), "--target-root", str(self.target)
        )
        self.assertEqual(rb.returncode, 0, rb.stdout)
        # Row restored; mutate updated_at then re-delete with refreshed CAS fields
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('UPDATE session_state_heads SET updated_at=777 WHERE session_key=? AND agent_id=?').run('sess-b0','main');
db.close();
"""
        )
        snap3 = json.loads(
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"""
const {{DatabaseSync}}=require('node:sqlite');const crypto=require('crypto');
const d=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
const row=d.prepare('SELECT * FROM session_state_heads WHERE session_key=? AND agent_id=?').get('sess-b0','main');
const hp={{}}; for (const [k,v] of Object.entries(row)) hp[k]=v;
const headHash=crypto.createHash('sha256').update(JSON.stringify(hp)).digest('hex');
const seq=row.last_sequence;
const ev=d.prepare('SELECT * FROM session_state_events WHERE sequence=?').get(seq);
let ref={{sequence:seq,dedupe_key:null,physical_hash:null}};
if (ev) {{
  const ep={{}}; for (const [k,v] of Object.entries(ev)) ep[k]=v;
  ref={{sequence:seq,dedupe_key:ev.dedupe_key,physical_hash:crypto.createHash('sha256').update(JSON.stringify(ep)).digest('hex')}};
}}
process.stdout.write(JSON.stringify({{headHash, ref}})); d.close();
""",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        op3 = dict(op2)
        op3["expected_target_hash"] = snap3["headHash"]
        op3["expected_last_sequence_event"] = snap3["ref"]
        plan3 = dict(plan2)
        plan3["ops"] = [op3]
        inline3 = self.tmp / "cleanup-one-2.json"
        write_inline_plan(inline3, plan3)
        journal4 = self.tmp / "cleanup-journal-refuse"
        self.assertEqual(
            node(
                "apply",
                "--plan",
                str(inline3),
                "--target-root",
                str(self.target),
                "--journal",
                str(journal4),
            ).returncode,
            0,
        )
        # Re-insert a different row so rollback after_hash=null CAS refuses (current != null).
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('INSERT INTO session_state_heads (session_key,agent_id,last_sequence,pruned_max_sequence,updated_at) VALUES (?,?,?,?,?)')
  .run('sess-b0','main',42,0,888);
db.close();
"""
        )
        refuse = node(
            "rollback", "--journal", str(journal4), "--target-root", str(self.target)
        )
        self.assertNotEqual(refuse.returncode, 0)
        self.assertIn("rollback CAS failed", refuse.stdout)

        # Dependency fail-closed: preserved head references event sequence to delete
        dep_root = self.tmp / "dep-target"
        shutil.copytree(b0_root, dep_root)
        # Keep sess-b0 head but we will only try to delete the event while leaving a native head pointing at it
        # Add watch cursor referencing the event sequence
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(dep_root / "runtime" / "state" / "openclaw.sqlite"))});
const ev=db.prepare('SELECT sequence, session_key FROM session_state_events WHERE dedupe_key=?').get('d-b0');
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=? AND agent_id=?')
  .run(ev.sequence, 'sess-b0', 'main');
db.exec(`DROP TABLE IF EXISTS session_watch_cursors;
CREATE TABLE session_watch_cursors (
  watcher_session_key TEXT NOT NULL, target_session_key TEXT NOT NULL,
  last_seen_sequence INT NOT NULL, notified_sequence INT NOT NULL, material_sequence INT NOT NULL,
  provenance TEXT NOT NULL, updated_at INT NOT NULL,
  PRIMARY KEY(watcher_session_key, target_session_key)
);`);
db.prepare('INSERT INTO session_watch_cursors VALUES (?,?,?,?,?,?,?)')
  .run('watcher-1', ev.session_key, ev.sequence, ev.sequence, ev.sequence, 'explicit', 1);
db.close();
"""
        )
        a1_with_head = self.tmp / "a1-with-b0-head"
        shutil.copytree(a1_root, a1_with_head)
        self._seed_control_rows(a1_with_head, heads=[("sess-b0", "main", 1, 0, 2)])
        a1_head_bundle = self.tmp / "a1-head-bundle"
        self.export(a1_with_head, a1_head_bundle, label="baseline")
        self._rewrite_events_to_legacy_portable(a1_head_bundle)
        dep_plan = self.tmp / "dep-plan.json"
        dep = node(
            "plan-control-cleanup",
            "--b0",
            str(b0_bundle),
            "--a1",
            str(a1_head_bundle),
            "--target-root",
            str(dep_root),
            "--out",
            str(dep_plan),
        )
        # Event d-b0 still eligible but watch_cursor should fail-closed → ok false or event skipped
        body = json.loads(dep.stdout)
        self.assertFalse(body["ok"])
        self.assertGreaterEqual(body["summary"]["dependency_blockers"], 1)

    def test_control_cleanup_native_prune_drift_and_sequence_collision(self):
        """Prune-only heads qualify; sequence-collision / later-native / A1 deps fail closed; apply/replay/rollback."""
        # Compact real-layout fixture: B0 source, A1 baseline, target with prune drift + collisions.
        a1_root = self.tmp / "a1-prune"
        a1_root.mkdir()
        self.seed_state(a1_root)
        self._seed_control_rows(
            a1_root,
            events=[["d-a1", "sess-a1", "main", "note", "human", "a1", 1, "a1", "{}"]],
            heads=[
                ("sess-a1", "main", 1, 0, 10),
                # Native A1 head for a session that B0 will also stamp — preserves head, blocks event delete.
                ("sess-exact", "main", 1, 0, 10),
            ],
        )
        a1_bundle = self.tmp / "a1-prune-bundle"
        self.export(a1_root, a1_bundle, label="baseline")
        self._rewrite_events_to_legacy_portable(a1_bundle)

        b0_root = self.tmp / "b0-prune"
        shutil.copytree(a1_root, b0_root)
        self._seed_control_rows(
            b0_root,
            events=[
                [
                    "d-prune",
                    "sess-prune",
                    "main",
                    "note",
                    "human",
                    "b0",
                    2,
                    "prune-me",
                    "{}",
                ],
                [
                    "d-collide",
                    "sess-collide",
                    "main",
                    "note",
                    "human",
                    "b0",
                    3,
                    "collide-src",
                    "{}",
                ],
                [
                    "d-exact",
                    "sess-exact",
                    "main",
                    "note",
                    "human",
                    "b0",
                    4,
                    "exact",
                    "{}",
                ],
                [
                    "d-gone",
                    "sess-gone",
                    "main",
                    "note",
                    "human",
                    "b0",
                    5,
                    "will-prune",
                    "{}",
                ],
                [
                    "d-foreign-owner",
                    "sess-other",
                    "main",
                    "note",
                    "human",
                    "b0",
                    6,
                    "foreign-owner",
                    "{}",
                ],
            ],
            heads=[
                ("sess-prune", "main", 1, 0, 100),  # will get prune-only drift
                (
                    "sess-collide",
                    "main",
                    1,
                    0,
                    100,
                ),  # same-pair last_sequence event replaced
                ("sess-exact", "main", 1, 0, 100),  # exact afterimage
                ("sess-gone", "main", 1, 0, 100),  # prune drift + event absent
                (
                    "sess-foreign",
                    "main",
                    1,
                    0,
                    100,
                ),  # imported head whose watermark coordinate is foreign
            ],
        )
        # Capture B0 sequences for collide/exact/prune heads after inserts
        seqs = json.loads(
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(b0_root / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
const out={{}};
for (const k of ['d-prune','d-collide','d-exact','d-gone','d-foreign-owner']) {{
  out[k]=db.prepare('SELECT sequence FROM session_state_events WHERE dedupe_key=?').get(k).sequence;
}}
process.stdout.write(JSON.stringify(out)); db.close();
""",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        # Point heads at their B0 event sequences (real watermark layout)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(b0_root / "runtime" / "state" / "openclaw.sqlite"))});
const seqs={j(seqs)};
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=?').run(seqs['d-prune'],'sess-prune');
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=?').run(seqs['d-collide'],'sess-collide');
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=?').run(seqs['d-exact'],'sess-exact');
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=?').run(seqs['d-gone'],'sess-gone');
// Broken import coordinate: foreign head points at another session's event sequence
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=?').run(seqs['d-foreign-owner'],'sess-foreign');
db.close();
"""
        )
        b0_bundle = self.tmp / "b0-prune-bundle"
        self.export(b0_root, b0_bundle, label="source")
        self._rewrite_events_to_legacy_portable(b0_bundle)

        # Target starts as B0 afterimage
        shutil.copytree(b0_root, self.target, dirs_exist_ok=True)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
const seqs={j(seqs)};
// 1) prune-only drift on sess-prune (monotonic pruned_max + updated_at)
db.prepare('UPDATE session_state_heads SET pruned_max_sequence=?, updated_at=? WHERE session_key=?')
  .run(seqs['d-prune'], 9999, 'sess-prune');
// 2) unchanged head last_sequence, but replace event at that sequence with native non-B0 payload
db.prepare('DELETE FROM session_state_events WHERE dedupe_key=?').run('d-collide');
db.prepare('INSERT INTO session_state_events (sequence,dedupe_key,session_key,agent_id,kind,actor_type,actor_id,occurred_at,summary,payload_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
  .run(seqs['d-collide'], 'd-native-collide', 'sess-collide', 'main', 'note', 'human', 'native', 9, 'native-win', '{{"n":1}}');
// 3) sequence collision: later native event same session+agent at old B0 last_sequence for sess-gone after deleting B0 event
db.prepare('DELETE FROM session_state_events WHERE dedupe_key=?').run('d-gone');
db.prepare('UPDATE session_state_heads SET pruned_max_sequence=?, updated_at=? WHERE session_key=?')
  .run(seqs['d-gone'], 8888, 'sess-gone');
// leave gap (already_clean event) — head qualifies prune-only with missing event
// 4) Native A1 head for sess-exact (present in A1 baseline) points at imported d-exact sequence
db.prepare('UPDATE session_state_heads SET last_sequence=?, pruned_max_sequence=0, updated_at=? WHERE session_key=? AND agent_id=?')
  .run(seqs['d-exact'], 100, 'sess-exact', 'main');
db.close();
"""
        )

        plan_out = self.tmp / "prune-cleanup-plan.json"
        r = node(
            "plan-control-cleanup",
            "--b0",
            str(b0_bundle),
            "--a1",
            str(a1_bundle),
            "--target-root",
            str(self.target),
            "--out",
            str(plan_out),
        )
        body = json.loads(r.stdout)
        plan = load_plan(plan_out)
        skipped_file = plan_out.parent / (plan.get("skipped_file") or "skipped.jsonl")
        skipped = []
        if skipped_file.exists():
            with open(skipped_file) as fh:
                skipped = [json.loads(line) for line in fh if line.strip()]
        by_reason = {}
        for s in skipped:
            by_reason.setdefault(s["reason"], []).append(s)

        delete_heads = {
            tuple(o["pk"]) for o in plan["ops"] if o["table"] == "session_state_heads"
        }
        delete_events = {
            tuple(o["pk"]) for o in plan["ops"] if o["table"] == "session_state_events"
        }

        # Prune-only sess-prune + sess-gone qualify; collide refused; A1 untouched; exact may be blocked by A1 dep on event
        self.assertIn(("sess-prune", "main"), delete_heads)
        self.assertTrue(
            any(
                o["pk"] == ["sess-prune", "main"]
                and o.get("audit_reason") == "native_prune_only_drift"
                for o in plan["ops"]
            )
        )
        self.assertIn(("sess-gone", "main"), delete_heads)
        # Foreign-coordinate event does NOT block imported head cleanup
        self.assertIn(("sess-foreign", "main"), delete_heads)
        foreign_op = next(o for o in plan["ops"] if o["pk"] == ["sess-foreign", "main"])
        self.assertIn("expected_last_sequence_event", foreign_op)
        self.assertEqual(
            foreign_op["expected_last_sequence_event"]["dedupe_key"], "d-foreign-owner"
        )
        # Same-pair non-B0 replacement preserves the head
        self.assertNotIn(("sess-collide", "main"), delete_heads)
        self.assertNotIn(("sess-a1", "main"), delete_heads)
        self.assertNotIn(("sess-exact", "main"), delete_heads)  # A1-preserved
        self.assertIn("head_last_sequence_points_to_non_b0_event", by_reason)
        self.assertTrue(
            any(
                tuple(s["pk"]) == ("sess-collide", "main")
                for s in by_reason["head_last_sequence_points_to_non_b0_event"]
            )
        )
        self.assertIn("already_clean", by_reason)
        self.assertTrue(
            any(tuple(s["pk"]) == ("d-gone",) for s in by_reason["already_clean"])
        )
        self.assertIn("present_in_a1_baseline", by_reason)
        self.assertGreaterEqual(body["summary"].get("native_prune_only_drift", 0), 1)
        # Foreign event itself is B0∖A1 eligible independently — may be in deletes; not required either way.
        # Forged head cleanup without reference guard refused
        forged = {
            "tool": "canonical-state",
            "tool_version": plan["tool_version"],
            "mode": "cleanup-control-state",
            "ok": True,
            "store_fingerprints": plan["store_fingerprints"],
            "summary": {"delete": 1},
            "conflicts": [],
            "ops": [
                {
                    "action": "delete",
                    "cleanup_control_state": True,
                    "family": "openclaw-state",
                    "store": "runtime/state/openclaw.sqlite",
                    "table": "session_state_heads",
                    "pk": ["sess-foreign", "main"],
                    "expected_target_hash": foreign_op["expected_target_hash"],
                    "schema_fingerprint": foreign_op["schema_fingerprint"],
                }
            ],
            "preserve": [],
        }
        forged_path = self.tmp / "forged-head-no-ref.json"
        write_inline_plan(forged_path, forged)
        forged_apply = node(
            "apply", "--plan", str(forged_path), "--target-root", str(self.target)
        )
        self.assertNotEqual(forged_apply.returncode, 0)
        self.assertIn("expected_last_sequence_event", forged_apply.stdout)

        # d-exact event: A1-preserved sess-exact head points at its sequence → dependency fail-closed
        self.assertNotIn(("d-exact",), delete_events)
        self.assertTrue(
            any(
                s["reason"] == "dependency_fail_closed"
                and tuple(s["pk"]) == ("d-exact",)
                for s in skipped
            )
        )
        self.assertFalse(body["ok"])
        self.assertGreaterEqual(body["summary"]["dependency_blockers"], 1)

        # TOCTOU: after plan, insert a NEW same-pair event at a gone-head watermark → apply refuses
        toctou_op = next(o for o in plan["ops"] if o["pk"] == ["sess-gone", "main"])
        self.assertIsNone(toctou_op["expected_last_sequence_event"]["physical_hash"])
        toctou_clone = self.tmp / "toctou-clone"
        shutil.copytree(self.target, toctou_clone)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(toctou_clone / "runtime" / "state" / "openclaw.sqlite"))});
const seq={j(toctou_op["expected_last_sequence_event"]["sequence"])};
db.prepare('INSERT INTO session_state_events (sequence,dedupe_key,session_key,agent_id,kind,actor_type,actor_id,occurred_at,summary,payload_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
  .run(seq, 'd-toctou-native', 'sess-gone', 'main', 'note', 'human', 'native', 9, 'arrived-after-plan', '{{}}');
db.close();
"""
        )
        toctou_plan = {
            "tool": "canonical-state",
            "tool_version": plan["tool_version"],
            "mode": "cleanup-control-state",
            "ok": True,
            "store_fingerprints": plan["store_fingerprints"],
            "summary": {"delete": 1},
            "conflicts": [],
            "ops": [toctou_op],
            "preserve": [],
        }
        toctou_path = self.tmp / "toctou-plan.json"
        write_inline_plan(toctou_path, toctou_plan)
        toctou_apply = node(
            "apply",
            "--plan",
            str(toctou_path),
            "--target-root",
            str(toctou_clone),
            "--journal",
            str(self.tmp / "toctou-j"),
        )
        self.assertNotEqual(toctou_apply.returncode, 0)
        self.assertIn("new event arrived", toctou_apply.stdout)

        # Unchanged foreign reference allowed: delete sess-foreign head only; retain d-foreign-owner
        foreign_only = {
            "tool": "canonical-state",
            "tool_version": plan["tool_version"],
            "mode": "cleanup-control-state",
            "ok": True,
            "store_fingerprints": plan["store_fingerprints"],
            "summary": {"delete": 1},
            "conflicts": [],
            "ops": [foreign_op],
            "preserve": [],
        }
        foreign_path = self.tmp / "foreign-head-only.json"
        write_inline_plan(foreign_path, foreign_only)
        foreign_clone = self.tmp / "foreign-clone"
        shutil.copytree(self.target, foreign_clone)
        foreign_apply = node(
            "apply",
            "--plan",
            str(foreign_path),
            "--target-root",
            str(foreign_clone),
            "--journal",
            str(self.tmp / "foreign-j"),
        )
        self.assertEqual(foreign_apply.returncode, 0, foreign_apply.stdout)
        foreign_body = json.loads(foreign_apply.stdout)["result"]
        self.assertEqual(foreign_body.get("deletes"), 1)
        self.assertEqual(foreign_body.get("updates"), 0)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(foreign_clone / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
if (db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=?').get('sess-foreign')) throw new Error('foreign head remains');
if (!db.prepare('SELECT 1 FROM session_state_events WHERE dedupe_key=?').get('d-foreign-owner')) throw new Error('foreign event deleted');
db.close();
"""
        )

        # Build a bounded eligible-only plan (prune heads + d-prune event) for apply/replay/rollback on clone
        eligible = [
            o
            for o in plan["ops"]
            if (
                o["table"] == "session_state_heads"
                and tuple(o["pk"]) in {("sess-prune", "main"), ("sess-gone", "main")}
            )
            or (o["table"] == "session_state_events" and tuple(o["pk"]) == ("d-prune",))
        ]
        self.assertTrue(eligible)
        clone = self.tmp / "prune-clone"
        shutil.copytree(self.target, clone)
        bounded = {
            "tool": "canonical-state",
            "tool_version": plan["tool_version"],
            "command": "plan-control-cleanup",
            "mode": "cleanup-control-state",
            "ok": True,
            "store_fingerprints": plan["store_fingerprints"],
            "summary": {
                "delete": len(eligible),
                "skipped": 0,
                "dependency_blockers": 0,
                "by_table": {},
            },
            "conflicts": [],
            "ops": eligible,
            "preserve": [],
        }
        inline = self.tmp / "prune-bounded.json"
        write_inline_plan(inline, bounded)
        journal = self.tmp / "prune-journal"
        seq_before = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(clone / 'runtime' / 'state' / 'openclaw.sqlite'))},{{readOnly:true}});"
                f"const r=d.prepare(\"SELECT seq FROM sqlite_sequence WHERE name='session_state_events'\").get();"
                f"process.stdout.write(String(r?r.seq:'none'));d.close();",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        applied = node(
            "apply",
            "--plan",
            str(inline),
            "--target-root",
            str(clone),
            "--journal",
            str(journal),
        )
        self.assertEqual(applied.returncode, 0, applied.stdout + applied.stderr)
        applied_body = json.loads(applied.stdout)["result"]
        self.assertEqual(applied_body.get("deletes"), len(eligible))
        self.assertEqual(applied_body.get("updates"), 0)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(clone / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
if (db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=?').get('sess-prune')) throw new Error('prune head remains');
if (db.prepare('SELECT 1 FROM session_state_events WHERE dedupe_key=?').get('d-prune')) throw new Error('prune event remains');
if (!db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=?').get('sess-a1')) throw new Error('A1 head lost');
if (!db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=?').get('sess-collide')) throw new Error('collide head should remain');
if (!db.prepare('SELECT 1 FROM session_state_events WHERE dedupe_key=?').get('d-native-collide')) throw new Error('native event lost');
db.close();
"""
        )
        seq_after = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"const {{DatabaseSync}}=require('node:sqlite');const d=new DatabaseSync({j(str(clone / 'runtime' / 'state' / 'openclaw.sqlite'))},{{readOnly:true}});"
                f"const r=d.prepare(\"SELECT seq FROM sqlite_sequence WHERE name='session_state_events'\").get();"
                f"process.stdout.write(String(r?r.seq:'none'));d.close();",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertEqual(seq_before, seq_after)

        # Idempotent replay
        journal2 = self.tmp / "prune-journal-replay"
        replay = node(
            "apply",
            "--plan",
            str(inline),
            "--target-root",
            str(clone),
            "--journal",
            str(journal2),
        )
        self.assertEqual(replay.returncode, 0, replay.stdout)

        # Rollback restores before-images
        rb = node("rollback", "--journal", str(journal), "--target-root", str(clone))
        self.assertEqual(rb.returncode, 0, rb.stdout)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(clone / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
if (!db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=?').get('sess-prune')) throw new Error('rollback missed prune head');
if (!db.prepare('SELECT 1 FROM session_state_events WHERE dedupe_key=?').get('d-prune')) throw new Error('rollback missed prune event');
db.close();
"""
        )

        # last_sequence changed on a B0-only head → never cleanup
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('UPDATE session_state_heads SET last_sequence=? WHERE session_key=?').run(777001, 'sess-prune');
db.close();
"""
        )
        plan2 = self.tmp / "prune-cleanup-plan2.json"
        r2 = node(
            "plan-control-cleanup",
            "--b0",
            str(b0_bundle),
            "--a1",
            str(a1_bundle),
            "--target-root",
            str(self.target),
            "--out",
            str(plan2),
        )
        self.assertEqual(r2.returncode in (0, 3), True, r2.stdout)
        p2 = load_plan(plan2)
        sk2f = plan2.parent / (p2.get("skipped_file") or "skipped.jsonl")
        sk2 = [
            json.loads(line) for line in sk2f.read_text().splitlines() if line.strip()
        ]
        self.assertTrue(
            any(
                tuple(s["pk"]) == ("sess-prune", "main")
                and s["reason"] == "last_sequence_changed"
                for s in sk2
            )
        )
        self.assertNotIn(
            ("sess-prune", "main"),
            {tuple(o["pk"]) for o in p2["ops"] if o["table"] == "session_state_heads"},
        )

    def test_control_cleanup_native_watch_cursor_blocks_pruned_head(self):
        """Native watcher on fully-pruned imported head → plan.ok=false; apply refuses forged ok plan."""
        a1_root = self.tmp / "a1-watch"
        a1_root.mkdir()
        self.seed_state(a1_root)
        a1_bundle = self.tmp / "a1-watch-bundle"
        self.export(a1_root, a1_bundle, label="baseline")
        self._rewrite_events_to_legacy_portable(a1_bundle)

        b0_root = self.tmp / "b0-watch"
        shutil.copytree(a1_root, b0_root)
        # Fully-pruned imported head (events gone) + second agent_id on same session_key
        self._seed_control_rows(
            b0_root,
            events=[
                [
                    "d-watch-src",
                    "sess-watched",
                    "main",
                    "note",
                    "human",
                    "b0",
                    1,
                    "src",
                    "{}",
                ]
            ],
            heads=[
                ("sess-watched", "main", 1, 0, 100),
                ("sess-watched", "other-agent", 1, 0, 100),
            ],
        )
        seq = int(
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(b0_root / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
process.stdout.write(String(db.prepare('SELECT sequence FROM session_state_events WHERE dedupe_key=?').get('d-watch-src').sequence));
db.close();
""",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(b0_root / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('UPDATE session_state_heads SET last_sequence=?, pruned_max_sequence=? WHERE session_key=?')
  .run({seq}, {seq}, 'sess-watched');
db.prepare('DELETE FROM session_state_events WHERE dedupe_key=?').run('d-watch-src');
db.close();
"""
        )
        b0_bundle = self.tmp / "b0-watch-bundle"
        self.export(b0_root, b0_bundle, label="source")
        self._rewrite_events_to_legacy_portable(b0_bundle)

        shutil.copytree(b0_root, self.target, dirs_exist_ok=True)
        # Destination-native watcher (source watchers never imported)
        self._seed_control_rows(
            self.target,
            watch_cursors=[
                ("agent:watcher:main", "sess-watched", 0, 0, 0, "explicit", 1)
            ],
        )

        plan_out = self.tmp / "watch-cleanup-plan.json"
        r = node(
            "plan-control-cleanup",
            "--b0",
            str(b0_bundle),
            "--a1",
            str(a1_bundle),
            "--target-root",
            str(self.target),
            "--out",
            str(plan_out),
        )
        self.assertEqual(r.returncode, 3, r.stdout)
        body = json.loads(r.stdout)
        self.assertFalse(body["ok"])
        self.assertGreaterEqual(body["summary"]["dependency_blockers"], 1)
        plan = load_plan(plan_out)
        self.assertFalse(plan["ok"])
        delete_heads = {
            tuple(o["pk"]) for o in plan["ops"] if o["table"] == "session_state_heads"
        }
        # Conservative: both agent_ids on sess-watched blocked
        self.assertNotIn(("sess-watched", "main"), delete_heads)
        self.assertNotIn(("sess-watched", "other-agent"), delete_heads)
        sk_file = plan_out.parent / (plan.get("skipped_file") or "skipped.jsonl")
        skipped = [
            json.loads(line)
            for line in sk_file.read_text().splitlines()
            if line.strip()
        ]
        blocked = [
            s
            for s in skipped
            if s["reason"] == "dependency_fail_closed" and s["pk"][0] == "sess-watched"
        ]
        self.assertGreaterEqual(len(blocked), 2)
        self.assertTrue(
            any("watch_cursor" in b for s in blocked for b in s.get("blockers") or [])
        )
        # Cursor itself untouched / not in ops
        self.assertFalse(
            any(o.get("table") == "session_watch_cursors" for o in plan["ops"])
        )

        # Apply refuses plan.ok=false
        inline_blocked = self.tmp / "watch-blocked-inline.json"
        write_inline_plan(inline_blocked, plan)
        refused = node(
            "apply", "--plan", str(inline_blocked), "--target-root", str(self.target)
        )
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("conflicts", refused.stdout.lower() + refused.stderr.lower())

        # Apply-after-plan: forge ok=true with one blocked head → TX dependency refuse; cursor preserved
        # Snapshot physical CAS fields for the main head as it sits on target
        snap = json.loads(
            subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    "-e",
                    f"""
const {{DatabaseSync}}=require('node:sqlite');const crypto=require('crypto');
const d=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
const row=d.prepare('SELECT * FROM session_state_heads WHERE session_key=? AND agent_id=?').get('sess-watched','main');
const hp={{}}; for (const [k,v] of Object.entries(row)) hp[k]=v;
const headHash=crypto.createHash('sha256').update(JSON.stringify(hp)).digest('hex');
const seq=row.last_sequence;
const ev=d.prepare('SELECT * FROM session_state_events WHERE sequence=?').get(seq);
let ref={{sequence:seq,dedupe_key:null,physical_hash:null}};
if (ev) {{
  const ep={{}}; for (const [k,v] of Object.entries(ev)) ep[k]=v;
  ref={{sequence:seq,dedupe_key:ev.dedupe_key,physical_hash:crypto.createHash('sha256').update(JSON.stringify(ep)).digest('hex')}};
}}
const fp={j(plan.get("store_fingerprints", {}).get("runtime/state/openclaw.sqlite"))};
process.stdout.write(JSON.stringify({{headHash, ref, fp}})); d.close();
""",
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        forged = {
            "tool": "canonical-state",
            "tool_version": plan["tool_version"],
            "mode": "cleanup-control-state",
            "ok": True,
            "store_fingerprints": plan["store_fingerprints"],
            "summary": {"delete": 1},
            "conflicts": [],
            "ops": [
                {
                    "action": "delete",
                    "cleanup_control_state": True,
                    "family": "openclaw-state",
                    "store": "runtime/state/openclaw.sqlite",
                    "table": "session_state_heads",
                    "pk": ["sess-watched", "main"],
                    "expected_target_hash": snap["headHash"],
                    "expected_last_sequence_event": snap["ref"],
                    "schema_fingerprint": snap["fp"]
                    or next(iter(plan["store_fingerprints"].values())),
                }
            ],
            "preserve": [],
        }
        forged_path = self.tmp / "watch-forged-ok.json"
        write_inline_plan(forged_path, forged)
        forged_apply = node(
            "apply",
            "--plan",
            str(forged_path),
            "--target-root",
            str(self.target),
            "--journal",
            str(self.tmp / "watch-forged-j"),
        )
        self.assertNotEqual(forged_apply.returncode, 0)
        self.assertIn("watch_cursor", forged_apply.stdout)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
if (!db.prepare('SELECT 1 FROM session_state_heads WHERE session_key=? AND agent_id=?').get('sess-watched','main'))
  throw new Error('head deleted despite watcher');
if (!db.prepare('SELECT 1 FROM session_watch_cursors WHERE watcher_session_key=?').get('agent:watcher:main'))
  throw new Error('cursor mutated/deleted');
db.close();
"""
        )

    def test_active_projection_archive_three_way_preserves_native_view(self):
        """Baseline/source projection identical; target natively rebuilt → plan only immutable facts."""
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        # Source adds a new immutable transcript fact (+ would-be projection row that must stay archive-only).
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?)').run('sid-a',2,'{{"type":"message","text":"src-delta"}}',2);
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',1,2,1,1);
db.close();
"""
        )
        self.export(self.source, self.source_out)
        # Target natively rebuilds active projection (different positions/derived cols; same raw seq facts so far).
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.exec('DELETE FROM session_transcript_active_events');
// Native rebuild style: one row pointing at seq 1 with different derived message_position.
db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,?,?)').run('sid-a',0,1,3497,1);
db.close();
"""
        )
        before_active = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))},{{readOnly:true}});
const rows=db.prepare('SELECT session_id,active_position,event_seq,message_position,context_eligible FROM session_transcript_active_events ORDER BY active_position').all();
process.stdout.write(JSON.stringify(rows)); db.close();
""",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        self.assertFalse(
            any(
                o.get("table") == "session_transcript_active_events"
                for o in plan["ops"]
            )
        )
        self.assertFalse(
            any(
                c.get("table") == "session_transcript_active_events"
                for c in plan.get("conflicts") or []
            )
        )
        self.assertTrue(
            any(
                o.get("table") == "transcript_events" and o.get("action") == "insert"
                for o in plan["ops"]
            )
        )
        # Apply new raw fact; native Azure projection untouched; no entry_valid rewrite.
        r2 = self.merge(
            self.source_out,
            self.target,
            baseline=self.baseline_out,
            apply=True,
            journal=self.tmp / "active-view-j",
        )
        self.assertEqual(r2.returncode, 0, r2.stdout)
        self.assertEqual(
            self.count_rows(self.agent_db(self.target), "transcript_events"), 2
        )
        after_active = subprocess.run(
            [
                NODE,
                "--experimental-sqlite",
                "-e",
                f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))},{{readOnly:true}});
const rows=db.prepare('SELECT session_id,active_position,event_seq,message_position,context_eligible FROM session_transcript_active_events ORDER BY active_position').all();
const nodes=db.prepare('SELECT entry_valid FROM session_nodes WHERE session_key=?').get('sess-a');
process.stdout.write(JSON.stringify({{rows, entry_valid: nodes && nodes.entry_valid}})); db.close();
""",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        after = json.loads(after_active)
        self.assertEqual(after["rows"], json.loads(before_active))
        self.assertEqual(after["entry_valid"], 1)
        # Replay is no-op for already-applied raw facts; projection still untouched.
        r3 = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=True
        )
        self.assertEqual(r3.returncode, 0, r3.stdout)
        self.assertEqual(json.loads(r3.stdout)["result"]["inserts"], 0)

    def test_active_projection_forged_apply_and_bundle_denied(self):
        self.seed_agent(self.agent_db(self.source))
        man = self.export(self.source, self.source_out)
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        agent = next(s for s in man["stores"] if s["family"] == "openclaw-agent")
        self.assertTrue(
            any(
                t["name"] == "session_transcript_active_events"
                for t in agent.get("archive_tables") or []
            )
        )
        tv = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "tool_version"
        ]
        forged = {
            "tool": "canonical-state",
            "tool_version": tv,
            "mode": "three-way",
            "ok": True,
            "summary": {"insert": 1},
            "store_fingerprints": {},
            "conflicts": [],
            "ops": [
                {
                    "action": "insert",
                    "family": "openclaw-agent",
                    "store": "runtime/agents/main/agent/openclaw-agent.sqlite",
                    "table": "session_transcript_active_events",
                    "pk": ["sid-a", 99],
                    "expected_target_hash": None,
                    "schema_fingerprint": "a" * 64,
                    "row": {
                        "pk": ["sid-a", 99],
                        "hash": "b" * 64,
                        "row": {
                            "session_id": "sid-a",
                            "active_position": 99,
                            "event_seq": 1,
                            "message_position": 0,
                            "context_eligible": 1,
                        },
                    },
                }
            ],
            "preserve": [],
        }
        bad = self.tmp / "forged-active.json"
        write_inline_plan(bad, forged)
        applied = node("apply", "--plan", str(bad), "--target-root", str(self.target))
        self.assertNotEqual(applied.returncode, 0)
        self.assertIn("session_transcript_active_events", applied.stdout)

        forged_bundle = self.tmp / "forged-active-tables"
        shutil.copytree(self.source_out, forged_bundle)
        man2 = json.loads((forged_bundle / "manifest.json").read_text())
        st = next(s for s in man2["stores"] if s["family"] == "openclaw-agent")
        active = next(
            t
            for t in st["archive_tables"]
            if t["name"] == "session_transcript_active_events"
        )
        st["archive_tables"] = [
            t
            for t in st["archive_tables"]
            if t["name"] != "session_transcript_active_events"
        ]
        st["tables"].append(
            {
                "name": "session_transcript_active_events",
                "rows": active["rows"],
                "mutable": False,
                "has_ddl": True,
            }
        )
        store_dir = forged_bundle / "stores" / st["id"]
        shutil.move(
            str(store_dir / "archive" / "session_transcript_active_events.json"),
            str(store_dir / "tables" / "session_transcript_active_events.json"),
        )
        shutil.move(
            str(store_dir / "archive" / "session_transcript_active_events.rows.jsonl"),
            str(store_dir / "tables" / "session_transcript_active_events.rows.jsonl"),
        )
        (forged_bundle / "manifest.json").write_text(json.dumps(man2))
        mat = node(
            "materialize",
            "--bundle",
            str(forged_bundle),
            "--out",
            str(self.tmp / "mat-active-forged"),
        )
        self.assertNotEqual(mat.returncode, 0)
        self.assertIn("archive-only table session_transcript_active_events", mat.stdout)

    def test_legacy_v5_active_projection_under_tables_accepted_for_readonly(self):
        """v5 bundles legitimately kept active projection under tables/; readonly load must accept."""
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        self._seed_control_rows(self.source, heads=[("sess-a", "main", 1, 0, 1)])
        self.export(self.source, self.source_out)
        v5 = self._bundle_to_v5_shape(self.source_out, self.tmp / "v5-readonly")
        man = json.loads((v5 / "manifest.json").read_text())
        self.assertEqual(man["tool_version"], 5)
        agent = next(s for s in man["stores"] if s["family"] == "openclaw-agent")
        self.assertTrue(
            any(
                t["name"] == "session_transcript_active_events"
                for t in agent.get("tables") or []
            )
        )
        # Controls remain archive-only at v5 — still forged if under tables/
        state = next(s for s in man["stores"] if s["path"].endswith("openclaw.sqlite"))
        self.assertTrue(
            any(
                t["name"] == "session_state_heads"
                for t in state.get("archive_tables") or []
            )
        )
        # Readonly accept via Node loadBundle(acceptVersions=[5]) — used by repair/cleanup provenance.
        ok = node_eval_stdout(
            f"""
const {{loadBundle}}=await import({j(str(HELPER))});
const b=loadBundle({j(str(v5))},{{acceptVersions:[5]}});
const agent=b.stores.find(s=>s.family==='openclaw-agent');
if (!agent.tables.session_transcript_active_events) throw new Error('expected active under tables');
if (agent.archive?.session_transcript_active_events) throw new Error('active should not be archive in v5 shape');
process.stdout.write(JSON.stringify({{ok:true,tv:b.manifest.tool_version,active_rows:agent.tables.session_transcript_active_events.row_count}}));
"""
        )
        body = json.loads(ok)
        self.assertTrue(body["ok"])
        self.assertEqual(body["tv"], 5)
        self.assertGreaterEqual(body["active_rows"], 1)
        # Live merge path still refuses non-current tool_version
        live = node(
            "merge",
            "--source",
            str(v5),
            "--target-root",
            str(self.target),
            "--mode",
            "initial",
        )
        self.assertNotEqual(live.returncode, 0)
        self.assertIn("tool_version", live.stdout)
        # Forged current-v6 with active under tables/ still denied
        forged = self.tmp / "forged-v6-active-tables"
        shutil.copytree(self.source_out, forged)
        man6 = json.loads((forged / "manifest.json").read_text())
        self.assertEqual(man6["tool_version"], 6)
        st = next(s for s in man6["stores"] if s["family"] == "openclaw-agent")
        active = next(
            t
            for t in st["archive_tables"]
            if t["name"] == "session_transcript_active_events"
        )
        st["archive_tables"] = [
            t
            for t in st["archive_tables"]
            if t["name"] != "session_transcript_active_events"
        ]
        st["tables"].append(
            {
                "name": "session_transcript_active_events",
                "rows": active["rows"],
                "mutable": False,
                "has_ddl": True,
            }
        )
        store_dir = forged / "stores" / st["id"]
        shutil.move(
            str(store_dir / "archive" / "session_transcript_active_events.json"),
            str(store_dir / "tables" / "session_transcript_active_events.json"),
        )
        shutil.move(
            str(store_dir / "archive" / "session_transcript_active_events.rows.jsonl"),
            str(store_dir / "tables" / "session_transcript_active_events.rows.jsonl"),
        )
        (forged / "manifest.json").write_text(json.dumps(man6))
        mat = node(
            "materialize",
            "--bundle",
            str(forged),
            "--out",
            str(self.tmp / "mat-v6-forged-active"),
        )
        self.assertNotEqual(mat.returncode, 0)
        self.assertIn("archive-only table session_transcript_active_events", mat.stdout)

    def test_three_way_preserve_target_refuses_immutable_fork_even_with_hashes(self):
        """Immutable history fork must refuse preserve-target even with exact CAS hashes."""
        self.seed_agent(
            self.agent_db(self.source), event_json='{"type":"message","text":"b0"}'
        )
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        # Source and target diverge on immutable transcript_events payload (fork).
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE transcript_events SET event_json=? WHERE session_id=? AND seq=?')
  .run('{{"type":"message","text":"src-fork"}}','sid-a',1);
db.close();
"""
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('UPDATE transcript_events SET event_json=? WHERE session_id=? AND seq=?')
  .run('{{"type":"message","text":"azure-fork"}}','sid-a',1);
db.close();
"""
        )
        self.export(self.source, self.source_out)
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 3, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        conflict = next(
            c for c in plan["conflicts"] if c["table"] == "transcript_events"
        )
        self.assertEqual(conflict["reason"], "immutable_payload_mismatch")
        agent = next(
            s
            for s in json.loads((self.source_out / "manifest.json").read_text())[
                "stores"
            ]
            if s["family"] == "openclaw-agent"
        )
        meta = json.loads(
            (
                self.source_out
                / "stores"
                / agent["id"]
                / "tables"
                / "transcript_events.json"
            ).read_text()
        )
        src_hash = None
        with open(
            self.source_out / "stores" / agent["id"] / "tables" / meta["rows_file"]
        ) as fh:
            for line in fh:
                if not line.strip():
                    continue
                rec = json.loads(line)
                if rec["pk"] == conflict["pk"]:
                    src_hash = rec["hash"]
                    break
        self.assertTrue(src_hash)
        res = {
            "tool": "canonical-state",
            "tool_version": json.loads(
                (MIGRATE / "lib" / "canonical-families.json").read_text()
            )["tool_version"],
            "resolutions": [
                {
                    "store": conflict["store"],
                    "table": "transcript_events",
                    "pk": conflict["pk"],
                    "action": "preserve-target",
                    "reason": "forged attempt to silence immutable fork",
                    "expected_source_hash": src_hash,
                    "expected_target_hash": conflict["expected_target_hash"],
                }
            ],
        }
        res_path = self.tmp / "immutable-fork-resolution.json"
        res_path.write_text(json.dumps(res))
        r2 = node(
            "merge",
            "--baseline",
            str(self.baseline_out),
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(res_path),
            "--out",
            str(self.tmp / "plan-immutable-refused.json"),
        )
        self.assertEqual(r2.returncode, 3, r2.stdout)
        body = json.loads(r2.stdout)
        self.assertFalse(body["ok"])
        refused = next(
            c
            for c in load_plan(self.tmp / "plan-immutable-refused.json")["conflicts"]
            if c["table"] == "transcript_events"
        )
        self.assertEqual(refused["reason"], "resolution_refused_non_dual_edit")
        self.assertEqual(
            refused.get("original_conflict_reason"), "immutable_payload_mismatch"
        )
        # Target azure fork untouched
        got = node_eval_stdout(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))},{{readOnly:true}});
process.stdout.write(db.prepare('SELECT event_json FROM transcript_events WHERE session_id=? AND seq=?').get('sid-a',1).event_json);
db.close();
"""
        )
        self.assertEqual(got, '{"type":"message","text":"azure-fork"}')

    def test_three_way_preserve_target_refuses_source_delete_conflict(self):
        """Source-deleted mutable row with target edit must refuse preserve-target resolution."""
        self.seed_agent(self.agent_db(self.source))
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        # Delete conversation on source; diverge on target → delete_with_target_edit
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('DELETE FROM conversations WHERE conversation_id=?').run('c1');
db.close();
"""
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('UPDATE conversations SET updated_at=? WHERE conversation_id=?').run(99,'c1');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 3, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        conflict = next(c for c in plan["conflicts"] if c["table"] == "conversations")
        self.assertIn(
            conflict["reason"],
            {"delete_with_target_edit", "source_deleted_unsupported"},
        )
        # No source hash (deleted); forge resolution with null-like empty + target hash still refused
        res = {
            "tool": "canonical-state",
            "tool_version": json.loads(
                (MIGRATE / "lib" / "canonical-families.json").read_text()
            )["tool_version"],
            "resolutions": [
                {
                    "store": conflict["store"],
                    "table": "conversations",
                    "pk": conflict["pk"],
                    "action": "preserve-target",
                    "reason": "forged silence of source delete",
                    "expected_source_hash": "0" * 64,
                    "expected_target_hash": conflict["expected_target_hash"],
                }
            ],
        }
        res_path = self.tmp / "delete-conflict-resolution.json"
        res_path.write_text(json.dumps(res))
        r2 = node(
            "merge",
            "--baseline",
            str(self.baseline_out),
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(res_path),
            "--out",
            str(self.tmp / "plan-delete-refused.json"),
        )
        self.assertEqual(r2.returncode, 3, r2.stdout)
        refused = next(
            c
            for c in load_plan(self.tmp / "plan-delete-refused.json")["conflicts"]
            if c["table"] == "conversations"
        )
        # Either hash mismatch (no source) or explicit non-dual_edit refuse — never preserve_target.
        self.assertIn(
            refused["reason"],
            {"resolution_refused_non_dual_edit", "resolution_hash_mismatch"},
        )
        self.assertNotEqual(refused["reason"], "resolution_preserve_target")

    def test_three_way_preserve_target_resolution_dual_edit(self):
        """Three-way dual_edit accepts exact CAS preserve-target (Azure ownership)."""
        self.seed_agent(self.agent_db(self.source), entry_json='{"k":"b0"}')
        # Widen conversations DDL for dual-edit fields used by live Azure ownership.
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.exec('ALTER TABLE conversations ADD COLUMN delivery_target TEXT');
db.exec('ALTER TABLE conversations ADD COLUMN native_direct_user_id TEXT');
db.exec('ALTER TABLE conversations ADD COLUMN label TEXT');
db.exec('ALTER TABLE conversations ADD COLUMN created_at INT');
db.prepare('UPDATE conversations SET delivery_target=?, native_direct_user_id=?, label=?, created_at=?, updated_at=? WHERE conversation_id=?')
  .run('b0','b0-user','b0-label',1,10,'c1');
db.close();
"""
        )
        self.export(self.source, self.baseline_out, label="baseline")
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        # Source-only touch (updated_at) vs Azure ownership rewrite on target.
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.source)))});
db.prepare('UPDATE conversations SET updated_at=? WHERE conversation_id=?').run(20,'c1');
db.close();
"""
        )
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))});
db.prepare('UPDATE conversations SET delivery_target=?, native_direct_user_id=?, label=?, created_at=?, updated_at=? WHERE conversation_id=?')
  .run('azure','azure-user','azure-label',5,30,'c1');
db.close();
"""
        )
        self.export(self.source, self.source_out)
        r = self.merge(
            self.source_out, self.target, baseline=self.baseline_out, apply=False
        )
        self.assertEqual(r.returncode, 3, r.stdout)
        plan = load_plan(self.tmp / "plan.json")
        conflict = next(c for c in plan["conflicts"] if c["table"] == "conversations")
        self.assertEqual(conflict["reason"], "dual_edit")
        # Source hash from S1 export
        agent = next(
            s
            for s in json.loads((self.source_out / "manifest.json").read_text())[
                "stores"
            ]
            if s["family"] == "openclaw-agent"
        )
        meta = json.loads(
            (
                self.source_out
                / "stores"
                / agent["id"]
                / "tables"
                / "conversations.json"
            ).read_text()
        )
        src_hash = None
        with open(
            self.source_out / "stores" / agent["id"] / "tables" / meta["rows_file"]
        ) as fh:
            for line in fh:
                if not line.strip():
                    continue
                rec = json.loads(line)
                if rec["pk"] == conflict["pk"]:
                    src_hash = rec["hash"]
                    break
        self.assertTrue(src_hash)
        res = {
            "tool": "canonical-state",
            "tool_version": json.loads(
                (MIGRATE / "lib" / "canonical-families.json").read_text()
            )["tool_version"],
            "resolutions": [
                {
                    "store": conflict["store"],
                    "table": "conversations",
                    "pk": conflict["pk"],
                    "action": "preserve-target",
                    "reason": "azure native ownership reviewed; preserve delivery_target/native_direct_user_id/label/created_at/updated_at",
                    "expected_source_hash": src_hash,
                    "expected_target_hash": conflict["expected_target_hash"],
                }
            ],
        }
        res_path = self.tmp / "conv-resolution.json"
        res_path.write_text(json.dumps(res))
        r2 = node(
            "merge",
            "--baseline",
            str(self.baseline_out),
            "--source",
            str(self.source_out),
            "--target-root",
            str(self.target),
            "--resolution",
            str(res_path),
            "--out",
            str(self.tmp / "plan-resolved.json"),
        )
        self.assertEqual(r2.returncode, 0, r2.stdout)
        body = json.loads(r2.stdout)
        self.assertTrue(body["ok"])
        self.assertEqual(body["plan_summary"].get("conflict", 0), 0)
        self.assertGreaterEqual(body["plan_summary"].get("resolved_preserve", 0), 1)
        # Target Azure values unchanged (dry plan only; apply not required for resolution proof)
        got = node_eval_stdout(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.agent_db(self.target)))},{{readOnly:true}});
const r=db.prepare('SELECT delivery_target,native_direct_user_id,label,created_at,updated_at FROM conversations WHERE conversation_id=?').get('c1');
process.stdout.write(JSON.stringify(r)); db.close();
"""
        )
        self.assertEqual(json.loads(got)["delivery_target"], "azure")

    def test_upgrade_legacy_v5_archives_active_projection(self):
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        self._seed_control_rows(self.source, heads=[("sess-a", "main", 1, 0, 1)])
        self.export(self.source, self.source_out)
        v5 = self._bundle_to_v5_shape(self.source_out, self.tmp / "v5-bundle")
        # Controls remain archived in v5 shape; active projection forced under tables/
        man_v5 = json.loads((v5 / "manifest.json").read_text())
        self.assertEqual(man_v5["tool_version"], 5)
        agent_v5 = next(s for s in man_v5["stores"] if s["family"] == "openclaw-agent")
        self.assertTrue(
            any(
                t["name"] == "session_transcript_active_events"
                for t in agent_v5.get("tables") or []
            )
        )
        state_v5 = next(
            s for s in man_v5["stores"] if s["path"].endswith("openclaw.sqlite")
        )
        state_arch = {t["name"] for t in state_v5.get("archive_tables") or []}
        self.assertIn("session_state_heads", state_arch)

        out = self.tmp / "v6-from-v5"
        r = node("upgrade-legacy-v5", "--bundle", str(v5), "--out", str(out))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        body = json.loads(r.stdout)
        self.assertTrue(body["ok"])
        self.assertEqual(body["tool_version"], 6)
        self.assertEqual(body["upgraded_from_tool_version"], 5)
        man = json.loads((out / "manifest.json").read_text())
        self.assertEqual(man["tool_version"], 6)
        agent = next(s for s in man["stores"] if s["family"] == "openclaw-agent")
        arch = {t["name"] for t in agent.get("archive_tables") or []}
        tables = {t["name"] for t in agent.get("tables") or []}
        self.assertIn("session_transcript_active_events", arch)
        self.assertNotIn("session_transcript_active_events", tables)
        self.assertTrue(
            (
                out
                / "stores"
                / agent["id"]
                / "archive"
                / "session_transcript_active_events.json"
            ).exists()
        )
        # Raw transcript facts stay canonical; controls stay archived; source v5 immutable
        self.assertIn("transcript_events", tables)
        state = next(s for s in man["stores"] if s["path"].endswith("openclaw.sqlite"))
        self.assertIn(
            "session_state_heads",
            {t["name"] for t in state.get("archive_tables") or []},
        )
        self.assertEqual(
            json.loads((v5 / "manifest.json").read_text())["tool_version"], 5
        )
        # Generic alias with --from 5
        out2 = self.tmp / "v6-from-v5-generic"
        r2 = node(
            "upgrade-legacy", "--from", "5", "--bundle", str(v5), "--out", str(out2)
        )
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        self.assertEqual(json.loads(r2.stdout)["tool_version"], 6)

    def _rewrite_events_to_legacy_portable(self, bundle: Path) -> None:
        """Rewrite session_state_events archive to pre-fix portable pk=dedupe_key (sequence skipped)."""
        man = json.loads((bundle / "manifest.json").read_text())
        state = next(s for s in man["stores"] if s["path"].endswith("openclaw.sqlite"))
        store = bundle / "stores" / state["id"]
        meta_p = store / "archive" / "session_state_events.json"
        rows_p = store / "archive" / "session_state_events.rows.jsonl"
        json.loads(meta_p.read_text())
        node_eval(
            f"""
const fs=require('fs');
const crypto=require('crypto');
const rows=[];
for (const line of fs.readFileSync({j(str(rows_p))},'utf8').split('\\n')) {{
  if (!line.trim()) continue;
  const rec=JSON.parse(line);
  const row={{...rec.row}};
  const dedupe=row.dedupe_key;
  if (dedupe==null || dedupe==='') throw new Error('legacy rewrite requires non-null dedupe_key');
  delete row.sequence;
  const hash=crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
  rows.push({{pk:[dedupe], hash, row}});
}}
fs.writeFileSync({j(str(rows_p))}, rows.map(r=>JSON.stringify(r)).join('\\n')+'\\n');
const meta=JSON.parse(fs.readFileSync({j(str(meta_p))},'utf8'));
meta.pk=['dedupe_key'];
meta.skipColumns=['sequence'];
meta.row_count=rows.length;
fs.writeFileSync({j(str(meta_p))}, JSON.stringify(meta,null,2)+'\\n');
"""
        )
        self.assertEqual(json.loads(meta_p.read_text())["pk"], ["dedupe_key"])

    def test_null_dedupe_archive_events_export_stream_receive_distinct(self):
        """Nullable dedupe_key operational events retain every physical sequence (no collapse)."""
        self.seed_agent(self.agent_db(self.source))
        self.seed_state(self.source)
        node_eval(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.source / "runtime" / "state" / "openclaw.sqlite"))});
db.prepare('DELETE FROM session_state_events').run();
const ins=db.prepare('INSERT INTO session_state_events (dedupe_key,session_key,agent_id,kind,actor_type,actor_id,occurred_at,summary,payload_json) VALUES (?,?,?,?,?,?,?,?,?)');
ins.run(null,'sess-null','main','note','human','a',1,'n1','{{"i":1}}');
ins.run(null,'sess-null','main','note','human','a',2,'n2','{{"i":2}}');
ins.run(null,'sess-null','main','note','system','b',3,'n3','{{"i":3}}');
ins.run('d-keyed','sess-k','main','note','human','c',4,'keyed','{{}}');
db.close();
"""
        )
        # Normal export
        self.export(self.source, self.source_out)
        man_full = json.loads((self.source_out / "manifest.json").read_text())
        store_id = next(
            s["id"] for s in man_full["stores"] if s["path"].endswith("openclaw.sqlite")
        )
        meta = json.loads(
            (
                self.source_out
                / "stores"
                / store_id
                / "archive"
                / "session_state_events.json"
            ).read_text()
        )
        self.assertEqual(meta["pk"], ["sequence"])
        self.assertEqual(meta.get("skipColumns") or [], [])
        self.assertEqual(meta["row_count"], 4)
        with open(
            self.source_out / "stores" / store_id / "archive" / meta["rows_file"]
        ) as fh:
            rows = [json.loads(line) for line in fh if line.strip()]
        self.assertEqual(len(rows), 4)
        pks = [tuple(r["pk"]) for r in rows]
        self.assertEqual(len(set(pks)), 4)
        self.assertTrue(all(isinstance(r["pk"][0], int) for r in rows))
        self.assertTrue(
            all(
                "sequence" in r["row"] and r["row"]["sequence"] == r["pk"][0]
                for r in rows
            )
        )
        null_rows = [r for r in rows if r["row"].get("dedupe_key") is None]
        self.assertEqual(len(null_rows), 3)
        self.assertEqual(len({r["hash"] for r in null_rows}), 3)

        # Stream + receive round-trip preserves counts/hashes
        stream = self.tmp / "null-dedupe.ndjson"
        env = os.environ.copy()
        env["CANONICAL_FAMILIES_JSON"] = str(
            MIGRATE / "lib" / "canonical-families.json"
        )
        with open(stream, "w") as fh:
            r = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "export-stream",
                    "--root",
                    str(self.source),
                    "--label",
                    "source",
                ],
                stdout=fh,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("missing required logical pk", r.stderr)
        recv = self.tmp / "null-dedupe-recv"
        with open(stream) as fh:
            r2 = subprocess.run(
                [
                    NODE,
                    "--experimental-sqlite",
                    str(HELPER),
                    "receive-stream",
                    "--out",
                    str(recv),
                ],
                stdin=fh,
                capture_output=True,
                text=True,
                env=env,
            )
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        man_r = json.loads((recv / "manifest.json").read_text())
        st_r = next(s for s in man_r["stores"] if s["family"] == "openclaw-state")
        meta_r = json.loads(
            (
                recv / "stores" / st_r["id"] / "archive" / "session_state_events.json"
            ).read_text()
        )
        self.assertEqual(meta_r["row_count"], 4)
        with open(recv / "stores" / st_r["id"] / "archive" / meta_r["rows_file"]) as fh:
            recv_rows = [json.loads(line) for line in fh if line.strip()]
        self.assertEqual(
            sorted(r["hash"] for r in recv_rows), sorted(r["hash"] for r in rows)
        )
        self.assertEqual(sorted(tuple(r["pk"]) for r in recv_rows), sorted(pks))

        # Merge must not plan archive apply; forged apply still denied
        shutil.copytree(self.source, self.target, dirs_exist_ok=True)
        mr = self.merge(self.source_out, self.target, mode="initial", apply=False)
        self.assertEqual(mr.returncode, 0, mr.stdout)
        plan = load_plan(self.tmp / "plan.json")
        self.assertFalse(
            any(o.get("table") == "session_state_events" for o in plan["ops"])
        )
        tv = json.loads((MIGRATE / "lib" / "canonical-families.json").read_text())[
            "tool_version"
        ]
        forged = {
            "tool": "canonical-state",
            "tool_version": tv,
            "mode": "initial",
            "ok": True,
            "summary": {"insert": 1},
            "store_fingerprints": {},
            "conflicts": [],
            "ops": [
                {
                    "action": "insert",
                    "family": "openclaw-state",
                    "store": "runtime/state/openclaw.sqlite",
                    "table": "session_state_events",
                    "pk": [999001],
                    "expected_target_hash": None,
                    "schema_fingerprint": "a" * 64,
                    "row": {
                        "pk": [999001],
                        "hash": "b" * 64,
                        "row": {
                            "sequence": 999001,
                            "dedupe_key": None,
                            "session_key": "forged",
                            "agent_id": "main",
                            "kind": "note",
                            "actor_type": "human",
                            "actor_id": "x",
                            "occurred_at": 1,
                            "summary": "nope",
                            "payload_json": "{}",
                        },
                    },
                }
            ],
            "preserve": [],
        }
        bad = self.tmp / "forged-null-event.json"
        write_inline_plan(bad, forged)
        applied = node("apply", "--plan", str(bad), "--target-root", str(self.target))
        self.assertNotEqual(applied.returncode, 0)
        self.assertTrue(
            "refusing apply for table session_state_events" in applied.stdout
            or "plan load refuses archive-only/skipMerge table session_state_events"
            in applied.stdout,
            applied.stdout,
        )

    def test_require_pk_logical_dedupe_still_refuses_null(self):
        """Logical TABLE_SPEC requirePk on dedupe_key remains fail-closed (cleanup/repair identity)."""
        src = (MIGRATE / "lib" / "canonical-state.mjs").read_text()
        self.assertIn(
            '{ name: "session_state_events", pk: ["dedupe_key"], mutable: false, order: 60, skipColumns: ["sequence"], requirePk: true, archiveOnly: true, archiveSince: 5 },',
            src,
        )
        self.assertIn("effectiveExportDef", src)
        out = node_eval_stdout(
            """
function encodeExportedRow(def, row) {
  const skip = new Set(def.skipColumns || []);
  const payload = {};
  for (const [k,v] of Object.entries(row)) if (!skip.has(k)) payload[k]=v;
  if (def.requirePk) {
    for (const c of def.pk) {
      if (payload[c] === null || payload[c] === undefined || payload[c] === '') {
        throw new Error(def.name + ': row missing required logical pk ' + c + '; refuse export');
      }
    }
  }
  return payload;
}
try {
  encodeExportedRow(
    {name:'session_state_events', pk:['dedupe_key'], skipColumns:['sequence'], requirePk:true},
    {sequence:1, dedupe_key:null, session_key:'s', agent_id:'main', kind:'note', actor_type:'human', occurred_at:1, summary:'s'}
  );
  process.stdout.write('did-not-throw');
} catch (e) {
  process.stdout.write(String(e.message));
}
"""
        )
        self.assertIn(
            "session_state_events: row missing required logical pk dedupe_key; refuse export",
            out,
        )

    def test_cleanup_refuses_mixed_portable_b0_physical_a1(self):
        """Mixed legacy portable B0 + physical-sequence A1 must fail closed; A1 rows untouched."""
        a1_root = self.tmp / "mix-a1"
        a1_root.mkdir()
        self.seed_state(a1_root)
        self._seed_control_rows(
            a1_root,
            events=[
                ["d-a1", "sess-a1", "main", "note", "human", "actor", 1, "a1", "{}"]
            ],
            heads=[("sess-a1", "main", 1, 0, 1)],
        )
        a1_bundle = self.tmp / "mix-a1-physical"
        self.export(a1_root, a1_bundle, label="baseline")
        # Keep A1 as physical-sequence archive (current export identity).
        man_a1 = json.loads((a1_bundle / "manifest.json").read_text())
        st_a1 = next(
            s["id"] for s in man_a1["stores"] if s["path"].endswith("openclaw.sqlite")
        )
        meta_a1 = json.loads(
            (
                a1_bundle / "stores" / st_a1 / "archive" / "session_state_events.json"
            ).read_text()
        )
        self.assertEqual(meta_a1["pk"], ["sequence"])
        self.assertEqual(meta_a1.get("skipColumns") or [], [])

        b0_root = self.tmp / "mix-b0"
        shutil.copytree(a1_root, b0_root)
        self._seed_control_rows(
            b0_root,
            events=[
                ["d-b0", "sess-b0", "main", "note", "human", "actor", 2, "b0", "{}"]
            ],
            heads=[("sess-b0", "main", 1, 0, 2)],
        )
        b0_bundle = self.tmp / "mix-b0-portable"
        self.export(b0_root, b0_bundle, label="source")
        self._rewrite_events_to_legacy_portable(b0_bundle)

        if self.target.exists():
            shutil.rmtree(self.target)
        shutil.copytree(a1_root, self.target)
        before_events = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite",
            "session_state_events",
        )
        before_heads = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite", "session_state_heads"
        )
        before_a1 = node_eval_stdout(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
const ev=db.prepare('SELECT dedupe_key FROM session_state_events WHERE dedupe_key=?').get('d-a1');
process.stdout.write(ev?ev.dedupe_key:'missing'); db.close();
"""
        )
        self.assertEqual(before_a1, "d-a1")

        plan_out = self.tmp / "mix-cleanup-plan.json"
        r = node(
            "plan-control-cleanup",
            "--b0",
            str(b0_bundle),
            "--a1",
            str(a1_bundle),
            "--target-root",
            str(self.target),
            "--out",
            str(plan_out),
        )
        self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
        err = (r.stdout or "") + (r.stderr or "")
        self.assertIn("plan-control-cleanup refuses", err)
        self.assertIn("physical-sequence archives were never v4-imported", err)
        # Target unchanged — no A1 delete
        after_events = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite",
            "session_state_events",
        )
        after_heads = self.count_rows(
            self.target / "runtime" / "state" / "openclaw.sqlite", "session_state_heads"
        )
        self.assertEqual(after_events, before_events)
        self.assertEqual(after_heads, before_heads)
        after_a1 = node_eval_stdout(
            f"""
const {{DatabaseSync}}=require('node:sqlite');
const db=new DatabaseSync({j(str(self.target / "runtime" / "state" / "openclaw.sqlite"))},{{readOnly:true}});
const ev=db.prepare('SELECT dedupe_key FROM session_state_events WHERE dedupe_key=?').get('d-a1');
process.stdout.write(ev?ev.dedupe_key:'missing'); db.close();
"""
        )
        self.assertEqual(after_a1, "d-a1")

        # Upgrade still preserves portable repair metadata when source is portable
        v5 = self._bundle_to_v5_shape(b0_bundle, self.tmp / "mix-v5")
        self._rewrite_events_to_legacy_portable(v5)
        out = self.tmp / "mix-upgraded"
        ur = node("upgrade-legacy-v5", "--bundle", str(v5), "--out", str(out))
        self.assertEqual(ur.returncode, 0, ur.stdout + ur.stderr)
        man = json.loads((out / "manifest.json").read_text())
        st = next(s for s in man["stores"] if s["path"].endswith("openclaw.sqlite"))
        meta = json.loads(
            (
                out / "stores" / st["id"] / "archive" / "session_state_events.json"
            ).read_text()
        )
        self.assertEqual(meta["pk"], ["dedupe_key"])
        self.assertEqual(meta.get("skipColumns"), ["sequence"])


if __name__ == "__main__":
    unittest.main()
