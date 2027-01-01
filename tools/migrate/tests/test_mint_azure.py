"""mint-tenant-secrets.sh --provider azure against stub az/psql/mysql/kubectl/curl (plan unit A5).

No cloud and no database: every external command is a stub on PATH that records its arguments (never the
values) and answers like the real tool. gcloud is a stub that fails, so any gcloud call breaks the run.
"""

import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

MINT = Path(__file__).parents[1] / "mint-tenant-secrets.sh"

STUBS = {
    # Key Vault: one directory per vault, one file per secret; the call log carries names and tags only.
    "az": r"""#!/usr/bin/env bash
vault=""; name=""; file=""; query=""; tags=()
args=("$@"); i=3
while [ $i -lt ${#args[@]} ]; do
  case "${args[$i]}" in
    --vault-name) vault=${args[$((i+1))]}; i=$((i+2)) ;;
    --name) name=${args[$((i+1))]}; i=$((i+2)) ;;
    --file) file=${args[$((i+1))]}; i=$((i+2)) ;;
    --query) query=${args[$((i+1))]}; i=$((i+2)) ;;
    --tags) i=$((i+1)); while [ $i -lt ${#args[@]} ] && [[ "${args[$i]}" != --* ]]; do tags+=("${args[$i]}"); i=$((i+1)); done ;;
    *) i=$((i+1)) ;;
  esac
done
echo "az $1 $2 $3 vault=$vault name=$name tags=${tags[*]}" >> "$STUB_LOG"
f="$KV_STORE/$vault/$name"
case "$3" in
  show) [ -f "$f" ] || exit 3; if [ "$query" = value ]; then cat "$f"; echo; else echo "https://$vault.vault.azure.net/secrets/$name/1"; fi ;;
  set) mkdir -p "$KV_STORE/$vault"; cp "$file" "$f" ;;
esac
""",
    "psql": r"""#!/usr/bin/env bash
in=""; [ -t 0 ] || in=$(cat)
echo "psql host=$PGHOST user=$PGUSER db=$PGDATABASE sslmode=$PGSSLMODE root=$PGSSLROOTCERT pw=${PGPASSWORD:+set} args=$* stdin=$(sed -E "s/PASSWORD '[^']*'/PASSWORD '***'/" <<<"$in" | tr '\n' ' ')" >> "$STUB_LOG"
case "$*" in *pg_database*) echo postgres ;; *pg_roles*) printf 'azure_pg_admin\naxleadmin\n' ;; esac
""",
    "mysql": r"""#!/usr/bin/env bash
in=""; [ -t 0 ] || in=$(cat)
echo "mysql pw=${MYSQL_PWD:+set} args=$* stdin=$(sed -E "s/BY '[^']*'/BY '***'/" <<<"$in" | tr '\n' ' ')" >> "$STUB_LOG"
case "$*" in *require_secure_transport*) echo 1 ;; esac
""",
    "kubectl": '#!/usr/bin/env bash\necho "kubectl $*" >> "$STUB_LOG"\nexec sleep 30\n',
    "curl": r"""#!/usr/bin/env bash
out=""; url=""; prev=""
for a in "$@"; do [ "$prev" = -o ] && out=$a; case "$a" in http*) url=$a ;; esac; prev=$a; done
echo "curl $url" >> "$STUB_LOG"
case "$url" in
  */key/generate) echo '{"key":"sk-stub"}' > "$out" ;;
  */tokens) echo '{"id":"t1","secretName":"tenant--alpha--CONTROL_API_TOKEN"}' > "$out" ;;
  *) echo '{}' > "$out" ;;
esac
printf 200
""",
    "gcloud": '#!/usr/bin/env bash\necho "gcloud $*" >> "$STUB_LOG"\nexit 99\n',
    "sleep": '#!/usr/bin/env bash\n[ "${1:-}" = 30 ] && exec /bin/sleep 30\nexit 0\n',
}


class MintAzure(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        bin_ = self.tmp / "bin"
        bin_.mkdir()
        for name, body in STUBS.items():
            (bin_ / name).write_text(body)
            (bin_ / name).chmod(stat.S_IRWXU)
        if not shutil.which("sha256sum"):
            (bin_ / "sha256sum").write_text(
                '#!/usr/bin/env bash\nexec shasum -a 256 "$@"\n'
            )
            (bin_ / "sha256sum").chmod(stat.S_IRWXU)
        store = self.tmp / "kv"
        for name, value in {
            "platform--postgres--ADMIN-PASSWORD": "pg-admin",
            "platform--mysql--ADMIN-PASSWORD": "my-admin",
            "platform--llm-proxy--MASTER-KEY": "mk",
            "platform--control-api--HUB-TOKEN": "hub",
            "platform--governed-gateway--TENANT-TOKENS": "{}",
        }.items():
            (store / "kv-ax1-platform").mkdir(parents=True, exist_ok=True)
            (store / "kv-ax1-platform" / name).write_text(value)
        (self.tmp / "ca.pem").write_text(
            "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
        )
        self.log = self.tmp / "calls.log"
        self.store = store
        self.env = {
            **os.environ,
            "PATH": f"{bin_}:{os.environ['PATH']}",
            "STUB_LOG": str(self.log),
            "KV_STORE": str(store),
            "MIGRATE_HOME": str(self.tmp / "migrate"),
            "FLEET_DIR": str(self.tmp / "fleet"),
            "AXLE_AZURE_PREFIX": "ax1",
            "AXLE_PG_HOST": "psql-ax1-platform-0a1b2c3d.postgres.database.azure.com",
            "AXLE_MYSQL_HOST": "mysql-ax1-0a1b2c3d.mysql.database.azure.com",
            "AXLE_DB_CA": str(self.tmp / "ca.pem"),
        }

    def run_mint(self, *extra):
        return subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "azure",
                "--modules",
                "planka,akaunting",
                "--budget",
                "50",
                "--models",
                "default",
                "--display",
                "Alpha",
                *extra,
            ],
            env=self.env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=120,
        )

    def test_roles_databases_and_secrets_without_gcloud(self):
        r = self.run_mint()
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        calls = self.log.read_text()
        self.assertNotIn("gcloud", calls)
        # Postgres: admin endpoint, verified TLS, role and database, password only on stdin.
        self.assertIn(
            "psql host=psql-ax1-platform-0a1b2c3d.postgres.database.azure.com user=axleadmin db=postgres sslmode=verify-full",
            calls,
        )
        self.assertIn(f"root={self.tmp / 'ca.pem'} pw=set", calls)
        self.assertIn(
            """CREATE ROLE "planka_alpha" WITH LOGIN PASSWORD '***';""", calls
        )
        self.assertIn('CREATE DATABASE "planka_alpha"', calls)
        self.assertNotIn("twenty_alpha", calls, "only opted-in modules")
        # MySQL: verified identity, '<user>'@'%' REQUIRE SSL, grants on its own database only.
        self.assertIn("--ssl-mode=VERIFY_IDENTITY", calls)
        self.assertIn(
            """CREATE USER 'akaunting_alpha'@'%' IDENTIFIED BY '***' REQUIRE SSL;""",
            calls,
        )
        self.assertIn(
            "GRANT ALL PRIVILEGES ON `akaunting_alpha`.* TO 'akaunting_alpha'@'%'",
            calls,
        )
        # Secrets land in the tenant vault under the A1 names, tagged with the logical name.
        vaults = [
            p.name for p in self.store.iterdir() if p.name.startswith("kv-ax1-t-")
        ]
        self.assertEqual(len(vaults), 1, vaults)
        names = {p.name for p in (self.store / vaults[0]).iterdir()}
        for n in [
            "tenant--PLANKA-DB-PASSWORD",
            "tenant--AKAUNTING-DB-PASSWORD",
            "tenant--MCP-TOKEN",
            "tenant--LLM-PROXY-KEY",
        ]:
            self.assertIn(n, names)
        self.assertEqual(
            len((self.store / vaults[0] / "tenant--PLANKA-DB-PASSWORD").read_text()), 40
        )
        self.assertIn(
            "tags=axle-name=tenant--alpha--PLANKA_DB_PASSWORD axle-managed-by=bootstrap axle-tenant=alpha axle-module=planka",
            calls,
        )
        self.assertIn(
            "alpha",
            (
                self.store
                / "kv-ax1-platform"
                / "platform--governed-gateway--TENANT-TOKENS"
            ).read_text(),
        )
        # Re-running keeps every existing secret and role password.
        self.log.write_text("")
        r = self.run_mint()
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        self.assertNotIn("CREATE ROLE", self.log.read_text())
        self.assertNotIn(
            "az keyvault secret set", self.log.read_text().replace("TENANT-TOKENS", "")
        )

    def test_skip_databases_needs_no_database_and_keeps_tokens_off_argv(self):
        # The fleet install's tenants step (plan unit A16d): Terraform owns the databases, gen-sql-prepare.py --roles the roles.
        for k in ("AXLE_PG_HOST", "AXLE_MYSQL_HOST", "AXLE_DB_CA"):
            del self.env[k]
        (self.tmp / "bin" / "psql").write_text(
            '#!/usr/bin/env bash\necho "psql $*" >> "$STUB_LOG"\nexit 1\n'
        )
        curl = (
            (self.tmp / "bin" / "curl")
            .read_text()
            .replace(
                'echo "curl $url" >> "$STUB_LOG"',
                'echo "curl $url argv=$*" >> "$STUB_LOG"; for a in "$@"; do [ -r "$a" ] && [ "${a#/dev/fd/}" != "$a" ] && cat "$a" >> "$STUB_LOG.k"; done',
            )
        )
        (self.tmp / "bin" / "curl").write_text(curl)
        r = self.run_mint("--skip-databases")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        calls = self.log.read_text()
        self.assertNotIn("psql", calls)
        self.assertNotIn("mysql", calls)
        self.assertIn("databases and roles skipped", r.stderr)
        vault = next(p for p in self.store.iterdir() if p.name.startswith("kv-ax1-t-"))
        names = {p.name for p in vault.iterdir()}
        self.assertNotIn("tenant--PLANKA-DB-PASSWORD", names)
        for n in [
            "tenant--MCP-TOKEN",
            "tenant--GATEWAY-AUTH-TOKEN",
            "tenant--LLM-PROXY-KEY",
            "tenant--PLANKA-SECRET-KEY",
            "tenant--AKAUNTING-APP-KEY",
        ]:
            self.assertIn(n, names)
        # The master key and the hub token reach curl through -K on a pipe, never on its argv.
        self.assertIn("/key/generate", calls)
        self.assertIn("/api/tenants/alpha/tokens", calls)
        for v in ("Bearer mk", "Bearer hub"):
            self.assertNotIn(v, calls)
        self.assertIn(
            'header = "authorization: Bearer mk"',
            Path(str(self.log) + ".k").read_text(),
        )

    def test_refuses_mysql_without_secure_transport_and_missing_settings(self):
        (self.tmp / "bin" / "mysql").write_text(
            "#!/usr/bin/env bash\n[ -t 0 ] || cat >/dev/null\necho 0\n"
        )
        r = self.run_mint()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("require_secure_transport is not ON", r.stderr)
        env = dict(self.env)
        del env["AXLE_AZURE_PREFIX"]
        r = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "azure",
                "--modules",
                "planka",
                "--models",
                "default",
            ],
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("AXLE_AZURE_PREFIX", r.stderr)

    def _write_fleet(
        self,
        *,
        mempalace_http=False,
        mempalace_key=None,
        personas=None,
        gw_personas=None,
        gg_personas=None,
    ):
        spoke = self.tmp / "fleet/spokes/alpha"
        hub = self.tmp / "fleet/hub"
        spoke.mkdir(parents=True, exist_ok=True)
        hub.mkdir(parents=True, exist_ok=True)
        gw_cfg = {}
        if mempalace_http:
            mp = {"enabled": True, "transport": "http"}
            if mempalace_key:
                mp["tokenKey"] = mempalace_key
            gw_cfg["memory"] = {"mempalace": mp}
        if gw_personas is not None:
            gw_cfg["mcpPersonaClients"] = {
                "enabled": True,
                "servers": ["planka"],
                "personas": gw_personas,
            }
        import yaml

        (spoke / "values.yaml").write_text(
            yaml.safe_dump(
                {
                    "tenant": {"displayName": "Alpha"},
                    "budgets": {"monthlyUsd": 250},
                    "gateway": gw_cfg,
                }
            )
        )
        planka_vals = (
            {"identities": {"enabled": True, "personas": personas}}
            if personas is not None
            else {}
        )
        (spoke / "modules.yaml").write_text(
            yaml.safe_dump({"modules": [{"name": "planka", "values": planka_vals}]})
        )
        if gg_personas is not None:
            (hub / "values.yaml").write_text(
                yaml.safe_dump(
                    {
                        "mcp": {
                            "servers": {
                                "planka": {"enabled": True, "tenants": ["hub", "alpha"]}
                            }
                        },
                        "governedGateway": {
                            "tenants": {
                                "alpha": {
                                    "servers": ["planka"],
                                    "personas": gg_personas,
                                }
                            }
                        },
                    }
                )
            )

    def test_http_mempalace_azure_creates_32_bytes_keeps_existing_and_fails_on_disabled(
        self,
    ):
        self._write_fleet(mempalace_http=True)
        r = self.run_mint("--skip-databases")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        vault = next(p for p in self.store.iterdir() if p.name.startswith("kv-ax1-t-"))
        tok_path = vault / "tenant--MEMPALACE-HUB-TOKEN"
        self.assertTrue(tok_path.exists())
        tok = tok_path.read_text()
        self.assertEqual(len(tok), 44)  # 32 random bytes base64url (with trailing '=')
        self.assertNotIn(tok, r.stdout + r.stderr)
        # Re-running must keep the exact token without rotating.
        r2 = self.run_mint("--skip-databases")
        self.assertEqual(r2.returncode, 0, r2.stderr[-3000:])
        self.assertEqual(tok_path.read_text(), tok)
        # Disabled secret version fails clearly without overwriting or rotating.
        az_orig = (self.tmp / "bin/az").read_text()
        (self.tmp / "bin/az").write_text(
            az_orig.replace(
                'show) [ -f "$f" ] || exit 3;',
                'show) [ -f "$f" ] || exit 3; if [ "$name" = "tenant--MEMPALACE-HUB-TOKEN" ]; then echo \'ERROR: (Forbidden) Operation get is not allowed on a disabled secret.\' >&2; exit 1; fi;',
            )
        )
        r3 = self.run_mint("--skip-databases")
        self.assertNotEqual(r3.returncode, 0)
        self.assertIn("disabled", (r3.stdout + r3.stderr).lower())
        self.assertEqual(tok_path.read_text(), tok)

    def test_gcp_planka_containers_without_minting_and_http_mempalace_iam(self):
        # GCP stub: tracks secrets, versions, concurrent create races, and project IAM policy.
        import base64 as _b64

        sm_dir = self.tmp / "sm"
        sm_dir.mkdir()
        (sm_dir / "policy.json").write_text(
            '{"bindings":[{"role":"roles/secretmanager.secretAccessor","members":["serviceAccount:tenant-alpha@example-proj.iam.gserviceaccount.com"],"condition":{"expression":"resource.name.startsWith(\\"projects/1/secrets/tenant--alpha--\\")"}}]}'
        )
        for seed in (
            "platform--llm-proxy--MASTER_KEY",
            "platform--control-api--HUB_TOKEN",
            "platform--governed-gateway--TENANT_TOKENS",
        ):
            (sm_dir / f"{seed}.versions").write_text("1\tENABLED\n")
            (sm_dir / f"{seed}.val").write_text("{}" if "TOKENS" in seed else "tok")
        (self.tmp / "bin/gcloud").write_text(
            r"""#!/usr/bin/env bash
set -e
echo "gcloud $*" >> "$STUB_LOG"
case "$*" in
  "config get-value project") echo "example-proj" ;;
  "projects get-iam-policy "*)
    [ -z "${FAIL_IAM_POLICY:-}" ] || { echo "ERROR: PERMISSION_DENIED" >&2; exit 1; }
    cat "$SM_DIR/policy.json" ;;
  "secrets get-iam-policy "*)
    [ -z "${FAIL_IAM_POLICY:-}" ] || { echo "ERROR: PERMISSION_DENIED" >&2; exit 1; }
    [ -f "$SM_DIR/sec-policy.json" ] && cat "$SM_DIR/sec-policy.json" || echo '{}' ;;
  "secrets describe "*)
    sec="$3"
    [ -f "$SM_DIR/$sec.versions" ] || exit 1
    echo "projects/1/secrets/$sec" ;;
  "secrets create "*)
    sec="$3"; df=""; for a in "$@"; do [[ "$a" == --data-file=* ]] && df="${a#--data-file=}"; done
    if [ "${RACE_CREATE:-}" = "$sec" ] && [ ! -f "$SM_DIR/$sec.versions" ]; then
      echo "1	ENABLED" > "$SM_DIR/$sec.versions"
      echo "concurrent-existing-secret-token" > "$SM_DIR/$sec.val"
      echo "ERROR: ALREADY_EXISTS" >&2; exit 1
    fi
    : > "$SM_DIR/$sec.versions"
    if [ -n "$df" ]; then
      echo "1	ENABLED" > "$SM_DIR/$sec.versions"
      if [ "$df" = "-" ]; then cat > "$SM_DIR/$sec.val"; else cat "$df" > "$SM_DIR/$sec.val"; fi
    fi ;;
  "secrets versions add "*)
    sec="$4"; df=""; for a in "$@"; do [[ "$a" == --data-file=* ]] && df="${a#--data-file=}"; done
    n=$(($(wc -l < "$SM_DIR/$sec.versions") + 1))
    echo "$n	ENABLED" >> "$SM_DIR/$sec.versions"
    if [ "$df" = "-" ]; then cat > "$SM_DIR/$sec.val"; elif [ -n "$df" ]; then cat "$df" > "$SM_DIR/$sec.val"; fi ;;
  "secrets versions list "*)
    sec="$4"
    if [[ "$*" == *"state=ENABLED"* ]]; then
      grep "ENABLED" "$SM_DIR/$sec.versions" | cut -f1 || true
    else
      cat "$SM_DIR/$sec.versions" || true
    fi ;;
  "secrets versions access "*)
    sec="${*: -1}"
    # strip --secret= or last arg
    prev=""
    for a in "$@"; do [ "$prev" = --secret ] && sec="$a"; prev="$a"; done
    cat "$SM_DIR/$sec.val" ;;
esac
"""
        )
        (self.tmp / "bin/gcloud").chmod(stat.S_IRWXU)
        self._write_fleet(
            mempalace_http=True,
            personas=["main", "engineering"],
            gw_personas=["main", "engineering"],
            gg_personas=["main", "engineering", "coding-agent"],
        )
        gcp_env = {**self.env, "SM_DIR": str(sm_dir), "AXLE_PROJECT": "example-proj"}

        # Missing Terraform-managed Planka persona containers must fail clearly and NEVER call gcloud secrets create.
        r_missing_tf = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env=gcp_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(r_missing_tf.returncode, 0)
        self.assertIn("Terraform", r_missing_tf.stderr)
        self.assertIn("tenant_planka_personas", r_missing_tf.stderr)
        self.assertNotIn("gcloud secrets create int--planka--", self.log.read_text())

        # Once Terraform has created the empty Planka containers, mint-tenant-secrets verifies them without creating or minting.
        self.log.write_text("")
        for p in ("MAIN", "ENGINEERING", "CODING_AGENT"):
            (sm_dir / f"int--planka--alpha--{p}_API_KEY.versions").write_text("")
        r = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env=gcp_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        self.assertNotIn("gcloud secrets create int--planka--", self.log.read_text())
        # Planka persona containers remain empty (0 versions: ONLY identities hook mints keys!).
        for p in ("MAIN", "ENGINEERING", "CODING_AGENT"):
            vfile = sm_dir / f"int--planka--alpha--{p}_API_KEY.versions"
            self.assertTrue(vfile.exists(), p)
            self.assertEqual(
                vfile.read_text(), "", f"mint-tenant-secrets must NOT mint {p} key"
            )
        # MemPalace bearer created (32 random bytes base64url) & not logged.
        mp_val = (sm_dir / "tenant--alpha--MEMPALACE_HUB_TOKEN.val").read_text()
        self.assertEqual(len(_b64.urlsafe_b64decode(mp_val.encode())), 32)
        self.assertNotIn(mp_val, r.stdout + r.stderr)

        # Concurrent retry race: ALREADY_EXISTS from concurrent runner does not rotate/add version.
        (sm_dir / "tenant--alpha--MEMPALACE_HUB_TOKEN.versions").unlink()
        (sm_dir / "tenant--alpha--MEMPALACE_HUB_TOKEN.val").unlink()
        r_race = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env={**gcp_env, "RACE_CREATE": "tenant--alpha--MEMPALACE_HUB_TOKEN"},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(r_race.returncode, 0, r_race.stderr[-3000:])
        self.assertEqual(
            (sm_dir / "tenant--alpha--MEMPALACE_HUB_TOKEN.val").read_text().strip(),
            "concurrent-existing-secret-token",
        )

        # Missing tenant secretAccessor fails clearly before gateway startup.
        (sm_dir / "policy.json").write_text('{"bindings":[]}')
        r_iam = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env=gcp_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(r_iam.returncode, 0)
        self.assertIn("secretAccessor", r_iam.stderr)

        # IAM read failures must fail closed (never silently skip secretAccessor verification).
        r_iam_err = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env={**gcp_env, "FAIL_IAM_POLICY": "1"},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(r_iam_err.returncode, 0)
        self.assertIn("get-iam-policy failed", r_iam_err.stderr)

        # fleetlib import failure must fail closed (never silently skip Planka client coverage).
        empty_tools = self.tmp / "empty-fleet-tools"
        empty_tools.mkdir()
        import_env = {**gcp_env, "FLEET_TOOLS_DIR": str(empty_tools)}
        import_env.pop("PYTHONPATH", None)
        r_import = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env=import_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(r_import.returncode, 0)
        self.assertIn("fleetlib", r_import.stderr)

        # Uncovered Planka identity in hub governedGateway / spoke mcpPersonaClients fails clearly.
        (sm_dir / "policy.json").write_text(
            '{"bindings":[{"role":"roles/secretmanager.secretAccessor","members":["serviceAccount:tenant-alpha@example-proj.iam.gserviceaccount.com"],"condition":{"expression":"resource.name.startsWith(\\"projects/1/secrets/tenant--alpha--\\")"}}]}'
        )
        self._write_fleet(
            mempalace_http=True,
            personas=["main", "engineering"],
            gw_personas=["main"],
            gg_personas=["main", "engineering", "coding-agent"],
        )
        r_cov = subprocess.run(
            [
                "bash",
                str(MINT),
                "alpha",
                "--provider",
                "gcp",
                "--skip-databases",
                "--modules",
                "planka",
            ],
            env=gcp_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(r_cov.returncode, 0)
        self.assertIn("engineering", r_cov.stderr)


if __name__ == "__main__":
    unittest.main()
