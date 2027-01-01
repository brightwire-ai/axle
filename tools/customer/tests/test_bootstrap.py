"""tools/customer: bootstrap.sh, make-paste.sh and verify-sp.sh against a stub az (and curl) that keeps a fake
tenant in <tmp>/state.json: subscriptions, aliases, app registrations, service principals, directory and Azure role
assignments, resource providers and budgets. Every call is appended to <tmp>/calls.log as "METHOD path" (never a
body), so a test can assert that --check wrote nothing and that a second run is a no-op.

    python3 -m unittest discover -s tools/customer/tests -v
"""

import base64
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOLS = HERE.parent
TENANT = "11111111-1111-1111-1111-111111111111"
BILLING = "/providers/Microsoft.Billing/billingAccounts/acct:1/billingProfiles/prof/invoiceSections/inv"
APP_ADMIN, GROUPS_ADMIN, PRA = (
    "9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3",
    "fdd7a751-b60b-444a-984c-02652fe8fa1c",
    "e8611ab8-c189-46e8-94e1-60213ab1f814",
)
OWNER = "8e3af657-a8ff-443c-a75c-2fe8c4bcb635"
PROVIDERS = (
    "Microsoft.BotService Microsoft.CognitiveServices Microsoft.Compute Microsoft.Consumption "
    "Microsoft.ContainerRegistry Microsoft.ContainerService Microsoft.DBforMySQL Microsoft.DBforPostgreSQL "
    "Microsoft.Insights Microsoft.KeyVault Microsoft.ManagedIdentity Microsoft.Network "
    "Microsoft.OperationalInsights Microsoft.ServiceNetworking Microsoft.Storage"
).split()

AZ = r"""#!/usr/bin/env python3
import base64, hashlib, json, os, re, sys, uuid
from pathlib import Path
from urllib.parse import unquote
T = Path(os.environ['STUB_ROOT'])
S = json.loads((T / 'state.json').read_text())
def save(): (T / 'state.json').write_text(json.dumps(S, indent=1))
def log(line):
    with open(T / 'calls.log', 'a') as f: f.write(line + '\n')
def opt(name, default=None):
    return a[a.index(name) + 1] if name in a else default
def out(obj): print(json.dumps(obj)); save(); sys.exit(0)
def err(msg, code=1): sys.stderr.write('ERROR: ' + msg + '\n'); save(); sys.exit(code)
def fault(key):
    q = S.setdefault('faults', {}).get(key) or []
    if q:
        msg = q.pop(0); save(); err(msg)
def thumb_of(pem_text):
    der = base64.b64decode(''.join(l for l in pem_text.splitlines() if l and not l.startswith('-----')))
    return hashlib.sha1(der).hexdigest().upper()
a = sys.argv[1:]
if a[:2] == ['account', 'show']:
    log('az account show')
    if S.get('signed_out'): err('Please run az login')
    out({'tenantId': S['tenant'], 'user': S.get('user', {'name': 'admin@customer.example', 'type': 'user'})})
if a[:1] == ['login']:
    log('az login ' + opt('-u', ''))
    fault('login')
    S['login'] = {'appId': opt('-u'), 'thumb': thumb_of(Path(opt('--certificate')).read_text().split('-----END PRIVATE KEY-----')[-1])}
    out([])
if a[:2] == ['account', 'set']:
    log('az account set ' + opt('--subscription')); out({})
if a[:4] == ['ad', 'app', 'credential', 'reset']:
    oid = opt('--id'); log('az ad app credential reset %s append=%s' % (oid, '--append' in a))
    app = next(x for x in S['apps'] if oid in (x['id'], x['appId']))
    t = thumb_of(Path(opt('--cert')[1:]).read_text())
    keys = app['keyCredentials'] if '--append' in a else []
    keys.append({'customKeyIdentifier': t, 'type': 'AsymmetricX509Cert', 'usage': 'Verify', 'displayName': opt('--display-name')})
    app['keyCredentials'] = keys
    out({'appId': app['appId'], 'tenant': S['tenant']})
if a[:1] != ['rest']:
    err('stub az: unhandled ' + ' '.join(a[:3]), 2)
method, url = opt('--method').upper(), unquote(opt('--url'))
body = json.loads(Path(opt('--body')[1:]).read_text()) if opt('--body') else None
path, _, query = url.partition('?')
path = re.sub(r'^https://(management\.azure\.com|graph\.microsoft\.com/v1\.0)', '', path)
log('%s %s' % (method, path))
fault('%s %s' % (method, path))
filt = re.search(r"\$filter=(\w+) eq '([^']*)'", query)
subs = S.setdefault('subs', [])
if path == '/subscriptions' and method == 'GET':
    out({'value': subs})
m = re.fullmatch(r'/providers/Microsoft.Subscription/aliases/([^/]+)', path)
if m:
    al = S.setdefault('aliases', {})
    if method == 'PUT':
        sid = str(uuid.uuid4())
        subs.append({'subscriptionId': sid, 'displayName': body['properties']['displayName'], 'state': 'Enabled'})
        al[m.group(1)] = {'polls': S.get('alias_polls', 0), 'id': sid}
        out({'name': m.group(1), 'properties': {'provisioningState': 'Accepted'}})
    x = al.get(m.group(1))
    if not x: err('(404) Not Found')
    if x['polls'] > 0:
        x['polls'] -= 1; out({'properties': {'provisioningState': 'Accepted'}})
    out({'properties': {'provisioningState': 'Succeeded', 'subscriptionId': x['id']}})
if path == '/applications':
    if method == 'GET':
        out({'value': [{k: v for k, v in x.items() if k != 'keyCredentials'} for x in S['apps'] if x['displayName'] == filt.group(2)]})
    app = {'id': str(uuid.uuid4()), 'appId': str(uuid.uuid4()), 'displayName': body['displayName'],
           'signInAudience': body['signInAudience'], 'passwordCredentials': [], 'keyCredentials': []}
    S['apps'].append(app); out(app)
m = re.fullmatch(r'/applications/([^/]+)', path)
if m and method == 'GET':
    app = next(x for x in S['apps'] if x['id'] == m.group(1))
    out({'keyCredentials': app['keyCredentials']})
if path == '/servicePrincipals':
    if method == 'GET':
        out({'value': [x for x in S['sps'] if x['appId'] == filt.group(2)]})
    if not any(x['appId'] == body['appId'] for x in S['apps']):
        err('The appId of the service principal does not reference a valid application object.')
    sp = {'id': str(uuid.uuid4()), 'appId': body['appId']}
    S['sps'].append(sp); out(sp)
if path == '/roleManagement/directory/roleAssignments':
    ra = S.setdefault('dir_roles', [])
    if method == 'GET':
        out({'value': [x for x in ra if x['principalId'] == filt.group(2)]})
    ra.append({'id': str(uuid.uuid4()), 'principalId': body['principalId'], 'roleDefinitionId': body['roleDefinitionId'],
               'directoryScopeId': body['directoryScopeId']})
    out(ra[-1])
m = re.fullmatch(r'/subscriptions/([^/]+)', path)
if m and method == 'GET':
    if S.get('login') and S.get('rbac_lag', 0) > 0:
        S['rbac_lag'] -= 1; err('(AuthorizationFailed) The client does not have authorization to perform action')
    s = next((x for x in subs if x['subscriptionId'] == m.group(1)), None)
    out(s) if s else err('(SubscriptionNotFound) not found')
m = re.fullmatch(r'/subscriptions/([^/]+)/providers', path)
if m:
    reg = S.setdefault('registered', [])
    out({'value': [{'namespace': n, 'registrationState': 'Registered' if n in reg else 'NotRegistered'} for n in S['all_providers']]})
m = re.fullmatch(r'/subscriptions/([^/]+)/providers/([^/]+)/register', path)
if m:
    S.setdefault('registered', []).append(m.group(2)); out({'namespace': m.group(2), 'registrationState': 'Registering'})
m = re.fullmatch(r'/subscriptions/([^/]+)/providers/Microsoft.Authorization/roleAssignments(?:/([^/]+))?', path)
if m:
    ra = S.setdefault('rbac', [])
    if method == 'GET':
        out({'value': [x for x in ra if x['properties']['principalId'] == filt.group(2)]})
    p = dict(body['properties']); p['scope'] = '/subscriptions/' + m.group(1)
    ra[:] = [x for x in ra if x['name'] != m.group(2)] + [{'name': m.group(2), 'properties': p}]
    out(ra[-1])
m = re.fullmatch(r'/subscriptions/([^/]+)/providers/Microsoft.Consumption/budgets/([^/]+)', path)
if m:
    bs = S.setdefault('budgets', {})
    if method == 'GET':
        out(bs[m.group(2)]) if m.group(2) in bs else err("(404) Not Found ({'code': 'NotFound'})")
    old = bs.get(m.group(2))
    if old and body.get('eTag') != old['eTag']: err('(412) eTag mismatch')
    body['eTag'] = str(uuid.uuid4()); bs[m.group(2)] = body; out(body)
err('stub az: no route for %s %s' % (method, path), 2)
"""

CURL = r"""#!/usr/bin/env python3
import os, sys
from pathlib import Path
T = Path(os.environ['STUB_ROOT'])
a = sys.argv[1:]
with open(T / 'calls.log', 'a') as f: f.write('curl ' + a[-3] + '\n')
Path(a[a.index('-o') + 1]).write_bytes((T / 'served.pem').read_bytes())
"""


def openssl(*args, **kw):
    return subprocess.run(["openssl", *args], check=True, capture_output=True, **kw)


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.keys = Path(tempfile.mkdtemp())
        openssl(
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-sha256",
            "-days",
            "30",
            "-nodes",
            "-subj",
            "/CN=acme-axle-terraform",
            "-keyout",
            str(cls.keys / "key.pem"),
            "-out",
            str(cls.keys / "cert.pem"),
        )
        (cls.keys / "combined.pem").write_text(
            (cls.keys / "key.pem").read_text() + (cls.keys / "cert.pem").read_text()
        )
        der = openssl(
            "x509", "-in", str(cls.keys / "cert.pem"), "-outform", "der"
        ).stdout
        cls.der_b64 = base64.b64encode(der).decode()
        cls.thumb = hashlib.sha1(der).hexdigest().upper()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.keys)

    def setUp(self):
        self.t = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.t)
        b = self.t / "bin"
        b.mkdir()
        for name, src in (("az", AZ), ("curl", CURL)):
            (b / name).write_text(src)
            (b / name).chmod(0o755)
        (self.t / "calls.log").write_text("")
        self.state(
            {
                "tenant": TENANT,
                "subs": [],
                "apps": [],
                "sps": [],
                "all_providers": PROVIDERS + ["Microsoft.Web"],
            }
        )

    def state(self, s=None):
        p = self.t / "state.json"
        if s is not None:
            p.write_text(json.dumps(s))
        return json.loads(p.read_text())

    def patch(self, **kw):
        s = self.state()
        s.update(kw)
        self.state(s)

    def env(self, **kw):
        e = dict(
            os.environ,
            STUB_ROOT=str(self.t),
            PATH="{}:{}".format(self.t / "bin", os.environ["PATH"]),
            AXLE_PROPAGATION_SLEEP="0",
            AXLE_PROPAGATION_TIMEOUT="30",
            HOME=str(self.t),
        )
        e.update(kw)
        return e

    def calls(self):
        return (self.t / "calls.log").read_text().splitlines()

    def writes(self):
        return [
            c for c in self.calls() if not c.startswith(("GET ", "az account show"))
        ]

    def run_bootstrap(self, *extra, cert=True, **env):
        args = [
            "bash",
            str(TOOLS / "bootstrap.sh"),
            "--slug",
            "acme",
            "--yes",
            "--region",
            "eastus2",
        ]
        if cert:
            args += ["--cert-b64", self.der_b64, "--thumbprint", self.thumb]
        return subprocess.run(
            args + list(extra),
            capture_output=True,
            text=True,
            env=self.env(**env),
            stdin=subprocess.DEVNULL,
        )

    def summary(self, r):
        lines = r.stdout.splitlines()
        return json.loads(
            lines[
                lines.index(
                    next(line for line in lines if line.startswith("----- send"))
                )
                + 1
            ]
        )

    def full_apply(self):
        r = self.run_bootstrap(
            "--billing-scope",
            BILLING,
            "--budget-amount",
            "500",
            "--budget-email",
            "it@acme.example,ops@op.example",
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r


class TestBootstrap(Base):
    def test_fresh_tenant_apply_then_rerun_is_noop(self):
        r = self.full_apply()
        s, st = self.summary(r), self.state()
        self.assertTrue(s["complete"])
        self.assertEqual(s["tenantId"], TENANT)
        self.assertEqual(s["certThumbprint"], self.thumb)
        self.assertEqual([x["displayName"] for x in st["subs"]], ["acme-axle"])
        self.assertEqual(s["subscriptionId"], st["subs"][0]["subscriptionId"])
        app = st["apps"][0]
        self.assertEqual(
            (app["displayName"], app["signInAudience"], s["appId"]),
            ("acme-axle-terraform", "AzureADMyOrg", app["appId"]),
        )
        self.assertEqual(
            [k["customKeyIdentifier"] for k in app["keyCredentials"]], [self.thumb]
        )
        self.assertEqual(s["servicePrincipalObjectId"], st["sps"][0]["id"])
        self.assertEqual(
            sorted(x["roleDefinitionId"] for x in st["dir_roles"]),
            sorted([APP_ADMIN, GROUPS_ADMIN]),
        )
        self.assertTrue(
            all(
                x["principalId"] == s["servicePrincipalObjectId"]
                and x["directoryScopeId"] == "/"
                for x in st["dir_roles"]
            )
        )
        self.assertEqual(sorted(st["registered"]), sorted(PROVIDERS))
        (owner,) = st["rbac"]
        p = owner["properties"]
        self.assertTrue(p["roleDefinitionId"].endswith(OWNER))
        self.assertEqual(
            (p["principalType"], p["conditionVersion"], p["scope"]),
            ("ServicePrincipal", "2.0", "/subscriptions/" + s["subscriptionId"]),
        )
        for g in (
            OWNER,
            "18d7d88d-d35e-4fb5-a5c3-7773c20a72d9",
            "f58310d9-a9f6-439a-9e8d-f62e7b41a168",
        ):
            self.assertEqual(p["condition"].count(g), 2, g)
        b = st["budgets"]["acme-axle-monthly"]["properties"]
        self.assertEqual((b["amount"], b["timeGrain"]), (500, "Monthly"))
        self.assertTrue(b["timePeriod"]["startDate"].endswith("-01T00:00:00Z"))
        self.assertEqual(
            sorted(
                (n["threshold"], n["thresholdType"])
                for n in b["notifications"].values()
            ),
            [(80, "Actual"), (100, "Actual"), (100, "Forecasted")],
        )
        self.assertEqual(
            b["notifications"]["actual_80"]["contactEmails"],
            ["it@acme.example", "ops@op.example"],
        )
        self.assertNotIn("PRIVATE", r.stdout + r.stderr)

        (self.t / "calls.log").write_text("")
        r2 = self.run_bootstrap(
            "--billing-scope",
            BILLING,
            "--budget-amount",
            "500",
            "--budget-email",
            "ops@op.example, it@acme.example",
        )
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        self.assertEqual(self.writes(), [])
        self.assertNotIn(" done ", r2.stdout)
        self.assertEqual(self.summary(r2), s)

        r3 = self.run_bootstrap(
            "--check",
            "--budget-amount",
            "500",
            "--budget-email",
            "it@acme.example,ops@op.example",
        )
        self.assertEqual(r3.returncode, 0, r3.stdout + r3.stderr)
        self.assertIn("Check: nothing to change.", r3.stdout)

    def test_check_on_fresh_tenant_writes_nothing(self):
        r = self.run_bootstrap(
            "--check",
            "--billing-scope",
            BILLING,
            "--budget-amount",
            "500",
            "--budget-email",
            "it@acme.example",
        )
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertEqual(self.writes(), [])
        for step in (
            "subscription",
            "app",
            "certificate",
            "service-principal",
            "directory-roles",
            "providers",
            "owner",
            "budget",
        ):
            self.assertRegex(r.stdout, rf"\n  {step} +would ")
        self.assertFalse(self.summary(r)["complete"])
        self.assertIn("mode: check, read only", r.stdout)

    def test_inputs_are_printed_before_anything_runs(self):
        r = self.run_bootstrap("--check", "--github-org", "Acme-Corp")
        head = r.stdout.split("\n\n")[0]
        for s in (
            "acme-axle",
            "acme-axle-terraform",
            self.thumb,
            "eastus2",
            "Acme-Corp",
            TENANT,
            "admin@customer.example",
            "Application Administrator",
            "Groups Administrator",
            "none requested",
        ):
            self.assertIn(s, head)
        self.assertNotIn("Privileged Role Administrator", head)

    def test_without_billing_ids_does_entra_and_explains_the_portal_step(self):
        r = self.run_bootstrap()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertRegex(
            r.stdout,
            r"subscription +todo +no Enabled subscription named acme-axle\. Create it in the portal",
        )
        st = self.state()
        self.assertEqual(len(st["dir_roles"]), 2)
        self.assertNotIn("rbac", st)
        s = self.summary(r)
        self.assertIsNone(s["subscriptionId"])
        self.assertIsNotNone(s["servicePrincipalObjectId"])
        # The admin creates the subscription in the portal; the same paste then finishes.
        st["subs"].append(
            {"subscriptionId": "sub-1", "displayName": "acme-axle", "state": "Enabled"}
        )
        self.state(st)
        r = self.run_bootstrap()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.summary(r)["subscriptionId"], "sub-1")

    def test_disabled_subscription_with_the_same_name_is_ignored(self):
        self.patch(
            subs=[
                {
                    "subscriptionId": "old",
                    "displayName": "acme-axle",
                    "state": "Disabled",
                },
                {
                    "subscriptionId": "new",
                    "displayName": "acme-axle",
                    "state": "Enabled",
                },
            ]
        )
        r = self.run_bootstrap("--check")
        self.assertIn("subscription      ok      acme-axle new", r.stdout)
        self.assertIn("ignoring acme-axle old, state Disabled", r.stderr)

    def test_waits_for_replication(self):
        self.patch(
            alias_polls=2,
            faults={
                "POST /servicePrincipals": [
                    "The appId of the service principal does not reference a valid application object."
                ]
                * 2,
                "POST /roleManagement/directory/roleAssignments": [
                    "Request_BadRequest: The principal with id 'x' was not found."
                ],
            },
        )
        r = self.full_apply()
        self.assertEqual(
            r.stderr.count("waiting for Entra/Azure replication"), 5, r.stderr
        )
        self.assertEqual(len(self.state()["dir_roles"]), 2)

    def test_other_errors_stop_at_once(self):
        self.patch(
            faults={
                "POST /servicePrincipals": [
                    "Authorization_RequestDenied: Insufficient privileges to complete the operation."
                ]
            }
        )
        r = self.run_bootstrap()
        self.assertEqual(r.returncode, 1)
        self.assertIn("service principal for", r.stderr)
        self.assertIn("Insufficient privileges", r.stderr)
        self.assertNotIn("waiting", r.stderr)
        self.assertEqual(
            [c for c in self.calls() if c == "POST /servicePrincipals"],
            ["POST /servicePrincipals"],
        )

    def test_owner_without_condition_gets_it_in_place(self):
        self.full_apply()
        st = self.state()
        del st["rbac"][0]["properties"]["condition"]
        name = st["rbac"][0]["name"]
        self.state(st)
        r = self.run_bootstrap("--check")
        self.assertIn("add the condition to the existing Owner assignment", r.stdout)
        r = self.run_bootstrap()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("added the condition to Owner", r.stdout)
        (owner,) = self.state()["rbac"]
        self.assertEqual(owner["name"], name)
        self.assertIn(OWNER, owner["properties"]["condition"])

    def test_budget_update_keeps_etag_and_start(self):
        self.full_apply()
        st = self.state()
        st["budgets"]["acme-axle-monthly"]["properties"]["timePeriod"] = {
            "startDate": "2026-01-01T00:00:00Z"
        }
        self.state(st)
        r = self.run_bootstrap(
            "--check", "--budget-amount", "900", "--budget-email", "it@acme.example"
        )
        self.assertIn(
            "update acme-axle-monthly (now amount 500, alerts to it@acme.example,ops@op.example)",
            r.stdout,
        )
        r = self.run_bootstrap(
            "--budget-amount", "900", "--budget-email", "it@acme.example"
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        b = self.state()["budgets"]["acme-axle-monthly"]["properties"]
        self.assertEqual(
            (b["amount"], b["timePeriod"]["startDate"]), (900, "2026-01-01T00:00:00Z")
        )

    def test_existing_app_keeps_other_certificates_and_warns_on_secrets(self):
        self.patch(
            apps=[
                {
                    "id": "obj-1",
                    "appId": "app-1",
                    "displayName": "acme-axle-terraform",
                    "signInAudience": "AzureADMultipleOrgs",
                    "passwordCredentials": [{"keyId": "p"}],
                    "keyCredentials": [{"customKeyIdentifier": "OTHER"}],
                }
            ]
        )
        r = self.run_bootstrap()
        self.assertIn("expected AzureADMyOrg", r.stdout)
        self.assertIn("has 1 client secret(s)", r.stdout)
        self.assertIn("az ad app credential reset obj-1 append=True", self.calls())
        self.assertEqual(
            [
                k["customKeyIdentifier"]
                for k in self.state()["apps"][0]["keyCredentials"]
            ],
            ["OTHER", self.thumb],
        )

    def test_duplicate_app_names_stop(self):
        app = {
            "appId": "a",
            "displayName": "acme-axle-terraform",
            "signInAudience": "AzureADMyOrg",
            "keyCredentials": [],
        }
        self.patch(apps=[dict(app, id="1"), dict(app, id="2")])
        r = self.run_bootstrap("--check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("2 app registrations are named acme-axle-terraform", r.stderr)

    def test_certificate_inputs(self):
        pem = (self.keys / "cert.pem").read_text()
        r = self.run_bootstrap(
            "--check", "--cert-b64", base64.b64encode(pem.encode()).decode(), cert=False
        )
        self.assertIn(self.thumb, r.stdout)
        (self.t / "served.pem").write_text(pem)
        r = self.run_bootstrap(
            "--check", "--cert-url", "https://op.example/acme.pem", cert=False
        )
        self.assertIn(self.thumb, r.stdout)
        self.assertIn("curl https://op.example/acme.pem", self.calls())
        r = self.run_bootstrap(
            "--check", "--cert-file", str(self.keys / "combined.pem"), cert=False
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("contains a PRIVATE KEY", r.stderr)
        self.assertEqual(self.writes(), ["curl https://op.example/acme.pem"])
        r = self.run_bootstrap(
            "--check", "--cert-b64", self.der_b64, "--thumbprint", "00" * 20, cert=False
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("is not the expected", r.stderr)
        r = self.run_bootstrap("--check", "--cert-b64", "bm90IGEgY2VydA==", cert=False)
        self.assertEqual(r.returncode, 1)
        self.assertIn("not an X.509 certificate", r.stderr)

    def test_usage_errors(self):
        for extra, msg in (
            (["--slug", "Bad_Slug"], "--slug is required"),
            (["--billing-account", "a"], "go together"),
            (["--billing-scope", "/subscriptions/x"], "--billing-scope must be"),
            (["--budget-amount", "10"], "--budget-email is required"),
            (["--cert-url", "https://x"], "exactly one of"),
        ):
            r = self.run_bootstrap("--check", *extra)
            self.assertEqual(r.returncode, 2, extra)
            self.assertIn(msg, r.stderr)

    def test_apply_without_terminal_needs_yes(self):
        r = subprocess.run(
            [
                "bash",
                str(TOOLS / "bootstrap.sh"),
                "--slug",
                "acme",
                "--cert-b64",
                self.der_b64,
            ],
            capture_output=True,
            text=True,
            env=self.env(),
            stdin=subprocess.DEVNULL,
        )
        self.assertEqual(r.returncode, 2)
        self.assertIn("add --yes", r.stderr)
        self.assertEqual(self.writes(), [])

    def test_three_billing_names_make_the_scope(self):
        r = self.run_bootstrap(
            "--check",
            "--billing-account",
            "acct:1",
            "--billing-profile",
            "prof",
            "--invoice-section",
            "inv",
        )
        self.assertIn(BILLING, r.stdout)

    def test_legacy_terraform_consent_grants_privileged_role_administrator(self):
        r = self.run_bootstrap("--legacy-terraform-consent")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("Privileged Role Administrator", r.stdout)
        self.assertIn("entra_admin_consent_enabled = true", r.stdout)
        self.assertEqual(
            sorted(x["roleDefinitionId"] for x in self.state()["dir_roles"]),
            sorted([APP_ADMIN, GROUPS_ADMIN, PRA]),
        )

    def test_legacy_terraform_consent_env_var_grants_the_third_role(self):
        r = self.run_bootstrap(AXLE_LEGACY_TERRAFORM_CONSENT="1")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("Privileged Role Administrator", r.stdout)
        self.assertIn("entra_admin_consent_enabled = true", r.stdout)
        self.assertEqual(
            sorted(x["roleDefinitionId"] for x in self.state()["dir_roles"]),
            sorted([APP_ADMIN, GROUPS_ADMIN, PRA]),
        )

    def test_existing_privileged_role_is_kept_and_noticed_when_flag_is_off(self):
        r = self.run_bootstrap()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        st = self.state()
        sp = st["sps"][0]["id"]
        st["dir_roles"].append(
            {
                "id": "pra-existing",
                "principalId": sp,
                "roleDefinitionId": PRA,
                "directoryScopeId": "/",
            }
        )
        self.state(st)
        r = self.run_bootstrap("--check")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("Privileged Role Administrator is already assigned", r.stdout)
        self.assertIn("legacy Terraform consent", r.stdout)
        self.assertEqual(
            [x["roleDefinitionId"] for x in self.state()["dir_roles"]].count(PRA), 1
        )
        self.assertFalse(
            any(c.startswith("DELETE ") for c in self.calls()),
            self.calls(),
        )
        r = self.run_bootstrap()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("Privileged Role Administrator is already assigned", r.stdout)
        self.assertIn("can be removed after confirming", r.stdout)
        self.assertEqual(
            sorted(x["roleDefinitionId"] for x in self.state()["dir_roles"]),
            sorted([APP_ADMIN, GROUPS_ADMIN, PRA]),
        )


class TestMakePaste(Base):
    def make(self, *args, **env):
        return subprocess.run(
            ["bash", str(TOOLS / "make-paste.sh"), *args],
            capture_output=True,
            text=True,
            env=self.env(**env),
        )

    def test_line_carries_script_and_public_cert_only(self):
        r = self.make(
            "acme",
            str(self.keys / "combined.pem"),
            "--budget-amount",
            "500",
            "--budget-email",
            "a@acme.example,b@acme.example",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        line = r.stdout.strip()
        self.assertEqual(len(r.stdout.splitlines()), 1)
        key_body = "".join((self.keys / "key.pem").read_text().splitlines()[1:-1])
        self.assertNotIn("PRIVATE", line)
        self.assertNotIn(key_body[:40], line)
        self.assertIn(f"--cert-b64 {self.der_b64} --thumbprint {self.thumb}", line)
        self.assertIn(self.thumb, r.stderr)
        # The admin's paste, with --check appended, runs the embedded script against the tenant.
        p = subprocess.run(
            ["bash", "-c", line.replace("; rc=", " --check; rc=", 1)],
            capture_output=True,
            text=True,
            env=self.env(),
        )
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertIn("Axle customer bootstrap (axle ", p.stdout)
        self.assertIn("alerts to a@acme.example,b@acme.example", p.stdout)
        self.assertEqual(self.writes(), [])
        p = subprocess.run(
            ["bash", "-c", line.replace("; rc=", " --yes; rc=", 1)],
            capture_output=True,
            text=True,
            env=self.env(),
        )
        self.assertEqual(
            p.returncode, 3, p.stdout + p.stderr
        )  # no subscription and no billing ids: Entra done, portal step left
        self.assertEqual(len(self.state()["dir_roles"]), 2)

    def test_legacy_terraform_consent_flag_is_passed_through(self):
        r = self.make(
            "acme",
            str(self.keys / "cert.pem"),
            "--legacy-terraform-consent",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("--legacy-terraform-consent", r.stdout)
        p = subprocess.run(
            ["bash", "-c", r.stdout.strip().replace("; rc=", " --yes; rc=", 1)],
            capture_output=True,
            text=True,
            env=self.env(),
        )
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertEqual(
            sorted(x["roleDefinitionId"] for x in self.state()["dir_roles"]),
            sorted([APP_ADMIN, GROUPS_ADMIN, PRA]),
        )

    def test_new_key_writes_the_customer_files_once(self):
        d = self.t / "sp"
        r = self.make("--new-key", "acme", AXLE_SP_DIR=str(d))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            sorted(p.name for p in d.iterdir()),
            [
                "acme-axle-terraform.cer",
                "acme-axle-terraform.pem",
                "acme-axle-terraform.pfx",
            ],
        )
        self.assertEqual(stat.S_IMODE(d.stat().st_mode), 0o700)
        self.assertTrue(
            all(stat.S_IMODE(p.stat().st_mode) == 0o600 for p in d.iterdir())
        )
        self.assertIn("PRIVATE KEY", (d / "acme-axle-terraform.pem").read_text())
        self.assertNotIn("PRIVATE", r.stdout)
        r = self.make("--new-key", "acme", AXLE_SP_DIR=str(d))
        self.assertEqual(r.returncode, 1)
        self.assertIn("already has a key pair", r.stderr)

    def test_refuses_flags_it_sets(self):
        r = self.make("acme", str(self.keys / "cert.pem"), "--thumbprint", "X")
        self.assertEqual(r.returncode, 2)
        self.assertIn("set by make-paste.sh", r.stderr)


class TestVerifySp(Base):
    def setUp(self):
        super().setUp()
        self.sp_dir = self.t / "sp"
        self.sp_dir.mkdir()
        shutil.copy(self.keys / "combined.pem", self.sp_dir / "acme-axle-terraform.pem")

    def verify(self, summary, **env):
        f = self.t / "summary.json"
        f.write_text(json.dumps(summary))
        return subprocess.run(
            ["bash", str(TOOLS / "verify-sp.sh"), "acme", str(f)],
            capture_output=True,
            text=True,
            env=self.env(
                AXLE_SP_DIR=str(self.sp_dir), AZURE_CONFIG_DIR=str(self.t / "az"), **env
            ),
        )

    def test_waits_for_sign_in_and_rbac_then_passes(self):
        s = self.summary(self.full_apply())
        self.patch(
            rbac_lag=2,
            faults={
                "login": [
                    "AADSTS700027: Client assertion contains an invalid signature"
                ]
            },
        )
        r = self.verify(s)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(r.stderr.count("waiting for replication"), 3, r.stderr)
        self.assertEqual(
            self.state()["login"], {"appId": s["appId"], "thumb": self.thumb}
        )
        self.assertIn("az account set " + s["subscriptionId"], self.calls())
        self.assertIn("ready:", r.stdout)

    def test_missing_role_fails_after_timeout(self):
        s = self.summary(self.full_apply())
        st = self.state()
        st["dir_roles"] = st["dir_roles"][:1]
        self.state(st)
        r = self.verify(s, AXLE_PROPAGATION_TIMEOUT="0")
        self.assertEqual(r.returncode, 1)
        self.assertIn("missing directory roles: " + GROUPS_ADMIN, r.stderr)

    def test_two_directory_roles_are_enough_by_default(self):
        s = self.summary(self.full_apply())
        self.assertEqual(
            sorted(x["roleDefinitionId"] for x in self.state()["dir_roles"]),
            sorted([APP_ADMIN, GROUPS_ADMIN]),
        )
        r = self.verify(s)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("ready:", r.stdout)

    def test_legacy_consent_verify_requires_privileged_role_administrator(self):
        r = self.run_bootstrap(
            "--legacy-terraform-consent",
            "--billing-scope",
            BILLING,
            "--budget-amount",
            "500",
            "--budget-email",
            "it@acme.example,ops@op.example",
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        s = self.summary(r)
        st = self.state()
        st["dir_roles"] = [x for x in st["dir_roles"] if x["roleDefinitionId"] != PRA]
        self.state(st)
        r = self.verify(
            s,
            AXLE_PROPAGATION_TIMEOUT="0",
            AXLE_LEGACY_TERRAFORM_CONSENT="1",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("missing directory roles: " + PRA, r.stderr)

    def test_wrong_certificate_or_incomplete_summary(self):
        s = self.summary(self.full_apply())
        r = self.verify(dict(s, certThumbprint="00" * 20))
        self.assertEqual(r.returncode, 1)
        self.assertIn("the admin uploaded", r.stderr)
        r = self.verify(dict(s, subscriptionId=None))
        self.assertEqual(r.returncode, 1)
        self.assertIn("has no SUB", r.stderr)


if __name__ == "__main__":
    unittest.main()
