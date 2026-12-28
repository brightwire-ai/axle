import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import {
  buildCloudShellScript,
  createCloudProbe,
  diffGrants,
  enabledTierSet,
  HaaAccess,
  haaAccessSettings,
  loadTemplate,
  parseTemplate,
  readAzureIam,
  readGcpIam,
  scrubAccessText,
} from '../src/haa-access.js';

const PROJECT = 'example-hub-project';
const MEMBER = 'serviceAccount:assistant@example-hub-project.iam.gserviceaccount.com';
const TENANT = '11111111-1111-4111-8111-111111111111';
const SUB = '22222222-2222-4222-8222-222222222222';
const PRINCIPAL = '33333333-3333-4333-8333-333333333333';
const CLUSTER =
  '/subscriptions/22222222-2222-4222-8222-222222222222/resourceGroups/example-rg/providers/Microsoft.ContainerService/managedClusters/example-cluster';
const TOKEN = `ya29.${'a'.repeat(20)}`;

function gcpCtx(tiers = [], extra = {}) {
  return {
    cloud: 'gcp',
    tiers,
    project: PROJECT,
    subscriptionId: '',
    clusterScope: '',
    targetReady: true,
    live: [],
    ...extra,
  };
}

test('the shipped template is the only access file and refuses broad roles', () => {
  const template = loadTemplate();
  assert.equal(template.version, 1);
  const text = readFileSync(
    new URL('../../../kit/hub-admin-assistant/access-template.yaml', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(text, /tenant-a|brightwire|tenant-d|tenant-b|tenant-c/i);
  assert.doesNotMatch(text, /roles\/owner|roles\/editor|roles\/container\.admin|secretAccessor/);
  assert.doesNotMatch(text, /administration:|secrets:|workflows:/);
  const ids = template.entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const entry of template.entries) assert.ok(entry.reason.length >= 8, entry.id);
  assert.ok(template.entries.some((e) => e.id === 'gcp.browser' && e.tier === 'least'));
  assert.ok(template.entries.some((e) => e.id === 'azure.cluster-reader' && e.tier === 'least'));
  assert.ok(template.entries.some((e) => e.surface === 'github-app' && e.name === 'checks'));
  assert.ok(template.entries.some((e) => e.surface === 'argocd' && e.level === 'read'));
  assert.equal(
    template.entries.some((e) => e.surface === 'argocd' && e.level !== 'read'),
    false,
  );
  assert.equal(
    template.entries.some((e) => /redirect/i.test(e.role) || /redirect/i.test(e.name)),
    false,
  );
});

test('the parser rejects owner, secret-read, and GitHub administration', () => {
  const base = {
    id: 'bad',
    cloud: 'gcp',
    tier: 'least',
    kind: 'gcp-iam',
    role: 'roles/owner',
    scope: 'project',
    reason: 'too much access for the assistant',
  };
  assert.throws(
    () => parseTemplate({ version: 1, entries: [base] }),
    (err) => /refused/.test(err.errors?.join('\n') || ''),
  );
  assert.throws(
    () =>
      parseTemplate({
        version: 1,
        entries: [
          {
            id: 'gh.admin',
            cloud: 'any',
            tier: 'operate',
            kind: 'checklist',
            surface: 'github-app',
            name: 'administration',
            level: 'read',
            reason: 'administration is not an assistant permission',
            steps: ['Do not grant administration.'],
          },
        ],
      }),
    (err) => /not an assistant permission/.test(err.errors?.join('\n') || ''),
  );
});

test('least privilege is on and opt-in tiers stay off until named', () => {
  const template = loadTemplate();
  assert.deepEqual([...enabledTierSet([])], ['least']);
  assert.deepEqual(haaAccessSettings({ HAA_ACCESS_TIERS: 'deploy,nope,read-only' }), {
    principal: '',
    principalKind: '',
    ignoredPrincipalKind: '',
    tiers: ['deploy', 'read-only'],
    ignoredTiers: ['nope'],
    clusterScope: '',
  });
  const diff = diffGrants(template.entries, gcpCtx());
  const roles = diff.grants.map((g) => g.role);
  assert.deepEqual(roles, [
    'roles/browser',
    'roles/container.clusterViewer',
    'roles/secretmanager.viewer',
  ]);
  assert.equal(
    diff.grants.every((g) => g.status === 'missing'),
    true,
  );
  assert.ok(diff.off.some((e) => e.id === 'gcp.workloads' && e.tier === 'deploy'));
  assert.equal(
    diff.checklist.some((e) => e.name === 'contents' && e.level === 'write'),
    false,
  );
  assert.ok(diff.checklist.some((e) => e.name === 'checks' && e.level === 'read'));
});

test('a live policy splits granted, missing, and extra without removing the extra', () => {
  const template = loadTemplate();
  const diff = diffGrants(
    template.entries,
    gcpCtx([], {
      live: [
        { role: 'roles/browser', scope: `projects/${PROJECT}`, conditional: false },
        { role: 'roles/owner', scope: `projects/${PROJECT}`, conditional: false },
        { role: 'roles/browser', scope: `projects/${PROJECT}`, conditional: true },
      ],
    }),
  );
  assert.equal(diff.grants.find((g) => g.role === 'roles/browser').status, 'granted');
  assert.equal(
    diff.grants.find((g) => g.role === 'roles/container.clusterViewer').status,
    'missing',
  );
  assert.ok(diff.extra.some((e) => e.role === 'roles/owner'));
  assert.ok(diff.extra.some((e) => e.conditional));
  const script = buildCloudShellScript({
    cloud: 'gcp',
    project: PROJECT,
    principal: MEMBER,
    grants: diff.grants,
  });
  assert.match(script, /add-iam-policy-binding/);
  assert.doesNotMatch(script, /remove-iam-policy-binding|role assignment delete|roles\/owner/);
});

test('deploy workload write is cluster-scoped on Azure and absent until the tier and scope are set', () => {
  const template = loadTemplate();
  const off = diffGrants(template.entries, {
    cloud: 'azure',
    tiers: [],
    project: '',
    subscriptionId: SUB,
    clusterScope: '',
    targetReady: true,
    live: [],
  });
  assert.equal(
    off.grants.some((g) => g.id === 'azure.workloads'),
    false,
  );
  const wide = diffGrants(template.entries, {
    cloud: 'azure',
    tiers: ['deploy'],
    project: '',
    subscriptionId: SUB,
    clusterScope: '',
    targetReady: true,
    live: [],
  });
  assert.equal(wide.grants.find((g) => g.id === 'azure.workloads').status, 'needs-scope');
  const script = buildCloudShellScript({
    cloud: 'azure',
    subscriptionId: SUB,
    tenantId: TENANT,
    principal: PRINCIPAL,
    grants: wide.grants,
  });
  assert.match(script, /AcrPull|7f951dda-4ed3-4680-a7ca-43fe172d538d/);
  assert.doesNotMatch(script, /a7ffa36f-339b-4b5c-8bdf-e2c188b2c0eb/);
  const narrow = diffGrants(template.entries, {
    cloud: 'azure',
    tiers: ['deploy'],
    project: '',
    subscriptionId: SUB,
    clusterScope: CLUSTER,
    targetReady: true,
    live: [],
  });
  assert.equal(narrow.grants.find((g) => g.id === 'azure.workloads').scopeResource, CLUSTER);
  const narrowScript = buildCloudShellScript({
    cloud: 'azure',
    subscriptionId: SUB,
    tenantId: TENANT,
    principal: PRINCIPAL,
    grants: narrow.grants,
  });
  assert.match(narrowScript, /a7ffa36f-339b-4b5c-8bdf-e2c188b2c0eb/);
  assert.match(narrowScript, new RegExp(CLUSTER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

function writeFake(bin, name, body) {
  const file = path.join(bin, name);
  writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function runScript(script, env) {
  const dir = mkdtempSync(path.join(tmpdir(), 'haa-access-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFake(
    bin,
    'gcloud',
    `#!/bin/bash
python3 - "$@" <<'PY'
import json, os, sys
args = sys.argv[1:]
open(os.environ["FAKE_GCLOUD_LOG"], "a").write(" ".join(args) + "\\n")
if args[:2] == ["config", "get-value"]:
    print(os.environ.get("FAKE_GCLOUD_PROJECT", ""))
    sys.exit(0)
if args[:2] == ["projects", "get-iam-policy"]:
    sys.stdout.write(open(os.environ["FAKE_GCLOUD_POLICY"]).read())
    sys.exit(0)
if args[:2] == ["projects", "add-iam-policy-binding"]:
    role = next(a.split("=", 1)[1] for a in args if a.startswith("--role="))
    member = next(a.split("=", 1)[1] for a in args if a.startswith("--member="))
    path = os.environ["FAKE_GCLOUD_POLICY"]
    policy = json.load(open(path))
    bindings = policy.setdefault("bindings", [])
    for b in bindings:
        if b.get("role") == role and not b.get("condition"):
            members = b.setdefault("members", [])
            if member not in members:
                members.append(member)
            break
    else:
        bindings.append({"role": role, "members": [member]})
    json.dump(policy, open(path, "w"))
    sys.exit(0)
sys.stderr.write("unexpected gcloud\\n")
sys.exit(1)
PY
`,
  );
  writeFake(
    bin,
    'az',
    `#!/bin/bash
python3 - "$@" <<'PY'
import os, sys
args = sys.argv[1:]
open(os.environ["FAKE_AZ_LOG"], "a").write(" ".join(args) + "\\n")
state_path = os.environ["FAKE_AZ_STATE"]
def state():
    if not os.path.exists(state_path):
        return []
    return [line.strip() for line in open(state_path) if line.strip()]
if args[:2] == ["account", "show"]:
    print('{"tenantId":"%s","id":"%s"}' % (os.environ["FAKE_AZ_TENANT"], os.environ["FAKE_AZ_SUB"]))
    sys.exit(0)
def flag(name):
    if name not in args:
        return None
    return args[args.index(name) + 1]
if args[:3] == ["role", "assignment", "list"]:
    role, scope = flag("--role"), flag("--scope")
    rows = []
    for line in state():
        got_role, got_scope = line.split("|", 1)
        if role and got_role != role:
            continue
        if scope and got_scope != scope:
            continue
        rows.append((got_role, got_scope))
    query = flag("--query") or ""
    if "[].id" in query:
        for i, _row in enumerate(rows):
            print("/assignments/%s" % i)
    else:
        print("Role  Scope")
        for got_role, got_scope in rows:
            print("%s  %s" % (got_role, got_scope))
        if not rows:
            print("")
    sys.exit(0)
if args[:3] == ["role", "assignment", "create"]:
    open(state_path, "a").write("%s|%s\\n" % (flag("--role"), flag("--scope")))
    sys.exit(0)
sys.stderr.write("unexpected az %s\\n" % args)
sys.exit(1)
PY
`,
  );
  const scriptPath = path.join(dir, 'grant.sh');
  writeFileSync(scriptPath, script);
  execFileSync('bash', ['-n', scriptPath], { stdio: 'pipe' });
  const policy = path.join(dir, 'policy.json');
  const state = path.join(dir, 'state.txt');
  const gcloudLog = path.join(dir, 'gcloud.log');
  const azLog = path.join(dir, 'az.log');
  writeFileSync(policy, env.policy || '{"bindings":[]}\n');
  writeFileSync(state, env.state || '');
  writeFileSync(gcloudLog, '');
  writeFileSync(azLog, '');
  let status = 0;
  let stdout = '';
  let stderr = '';
  try {
    stdout = execFileSync('bash', [scriptPath, '--yes'], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_GCLOUD_PROJECT: env.gcloudProject ?? PROJECT,
        FAKE_GCLOUD_POLICY: policy,
        FAKE_GCLOUD_LOG: gcloudLog,
        FAKE_AZ_TENANT: env.azTenant ?? TENANT,
        FAKE_AZ_SUB: env.azSub ?? SUB,
        FAKE_AZ_STATE: state,
        FAKE_AZ_LOG: azLog,
      },
      encoding: 'utf8',
    });
  } catch (err) {
    status = err.status || 1;
    stdout = err.stdout?.toString() || '';
    stderr = err.stderr?.toString() || '';
  }
  return {
    status,
    stdout,
    stderr,
    policy: readFileSync(policy, 'utf8'),
    state: readFileSync(state, 'utf8'),
    gcloudLog: readFileSync(gcloudLog, 'utf8'),
    azLog: readFileSync(azLog, 'utf8'),
  };
}

test('gcloud script checks the project, adds once, and a second run changes nothing', () => {
  const template = loadTemplate();
  const diff = diffGrants(template.entries, gcpCtx());
  const script = buildCloudShellScript({
    cloud: 'gcp',
    project: PROJECT,
    principal: MEMBER,
    grants: diff.grants,
  });
  assert.match(script, /Verified project/);
  assert.match(script, /Final grants:/);
  assert.doesNotMatch(script, SECRET_RE());
  const wrong = runScript(script, { gcloudProject: 'other-project-id' });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /expected/);
  assert.doesNotMatch(wrong.gcloudLog, /add-iam-policy-binding/);

  const first = runScript(script, {});
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Verified project: example-hub-project/);
  assert.match(first.stdout, /granted: roles\/browser/);
  assert.match(first.stdout, /Final grants:/);
  assert.equal(
    first.gcloudLog.split('\n').filter((l) => l.includes('add-iam-policy-binding')).length,
    3,
  );

  const second = runScript(script, { policy: first.policy });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /No changes/);
  assert.match(second.stdout, /already granted: roles\/browser/);
  assert.doesNotMatch(second.gcloudLog, /add-iam-policy-binding/);
  assert.match(second.stdout, /roles\/browser/);
});

test('az script checks tenant and subscription, adds once, and a second run changes nothing', () => {
  const template = loadTemplate();
  const diff = diffGrants(template.entries, {
    cloud: 'azure',
    tiers: [],
    project: '',
    subscriptionId: SUB,
    clusterScope: '',
    targetReady: true,
    live: [],
  });
  const script = buildCloudShellScript({
    cloud: 'azure',
    subscriptionId: SUB,
    tenantId: TENANT,
    principal: PRINCIPAL,
    grants: diff.grants,
  });
  assert.match(script, /EXPECTED_TENANT/);
  assert.match(script, /EXPECTED_SUB/);
  assert.doesNotMatch(script, /role assignment delete|remove-iam-policy-binding/);
  assert.doesNotMatch(script, SECRET_RE());
  const wrong = runScript(script, { azTenant: '99999999-9999-4999-8999-999999999999' });
  assert.equal(wrong.status, 1);
  assert.doesNotMatch(wrong.azLog, / assignment create/);

  const first = runScript(script, {});
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Verified tenant/);
  assert.match(first.stdout, /granted: Reader/);
  assert.match(first.stdout, /Final grants:/);
  assert.equal(first.azLog.split('\n').filter((l) => l.includes('assignment create')).length, 4);

  const second = runScript(script, { state: first.state });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /No changes/);
  assert.doesNotMatch(second.azLog, /assignment create/);
});

function SECRET_RE() {
  return /-----BEGIN |ya29\.|ghp_|github_pat_|Bearer /;
}

test('IAM readers never return the bearer token', async () => {
  const token = TOKEN;
  let seen = '';
  const gcp = await readGcpIam({
    project: PROJECT,
    principal: MEMBER,
    token,
    fetchImpl: async (url, init) => {
      seen = init.headers.authorization;
      assert.equal(
        url,
        `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:getIamPolicy`,
      );
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            bindings: [
              { role: 'roles/browser', members: [MEMBER] },
              { role: 'roles/owner', members: ['user:other@example.com'] },
            ],
          };
        },
      };
    },
  });
  assert.match(seen, /^Bearer /);
  assert.equal(JSON.stringify(gcp).includes(token), false);
  assert.equal(gcp.grants.length, 1);
  assert.equal(gcp.grants[0].role, 'roles/browser');

  const denied = await readAzureIam({
    subscriptionId: SUB,
    principal: PRINCIPAL,
    token,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      async json() {
        return { error: `Bearer ${token}` };
      },
    }),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);
  assert.equal(JSON.stringify(denied).includes(token), false);

  const probe = createCloudProbe({
    identity: {
      async token() {
        throw new Error(`Bearer ${token}`);
      },
    },
  });
  const failed = await probe({ cloud: 'gcp', project: PROJECT, principal: MEMBER });
  assert.equal(JSON.stringify(failed).includes('ya29'), false);
  assert.equal(scrubAccessText(`note Bearer ${token}`).includes('ya29'), false);
});

test('HTTP route is hub-scoped, hides a poisoned grant, and is 503 when disabled', async () => {
  assert.equal(HUMAN_ROUTES['GET /api/tenants/:slug/integrations/haa-access'], 'tenant');
  const hubTok = mintTenantToken('hub');
  const otherTok = mintTenantToken('other');
  const byHash = new Map([
    [hubTok.hash, { slug: 'hub' }],
    [otherTok.hash, { slug: 'other' }],
  ]);
  const access = new HaaAccess({
    cloud: 'gcp',
    project: PROJECT,
    principal: MEMBER,
    hubSlug: 'hub',
    now: () => Date.parse('2026-12-14T00:00:00Z'),
    probe: async () => ({
      ok: true,
      status: 200,
      grants: [
        { role: 'roles/browser', scope: `projects/${PROJECT}` },
        { role: `roles/owner Bearer ${TOKEN}`, scope: `projects/${PROJECT}` },
      ],
    }),
  });
  const tenants = { mustExist: async (slug) => ({ slug }) };
  const serve = async (haaAccess) => {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: { append: async () => {}, list: async () => [] },
      breakglass: {},
      haaAccess,
    });
    const server = createServer(
      createHandler({
        router,
        authenticator: createAuthenticator({
          hubToken: 'H'.repeat(48),
          lookupTenantToken: async (h) => byHash.get(h) || null,
        }),
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  };
  const { server, base } = await serve(access);
  try {
    const ok = await fetch(`${base}/api/tenants/hub/integrations/haa-access`, {
      headers: { authorization: `Bearer ${hubTok.token}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.configured, true);
    assert.equal(body.liveStatus, 'checked');
    assert.equal(body.grants.find((g) => g.id === 'gcp.browser').status, 'granted');
    assert.ok(body.counts.missing > 0);
    assert.equal(JSON.stringify(body).includes('ya29'), false);
    assert.match(body.cloudShellScript, /Verified project/);
    const cross = await fetch(`${base}/api/tenants/hub/integrations/haa-access`, {
      headers: { authorization: `Bearer ${otherTok.token}` },
    });
    assert.equal(cross.status, 403);
    const spoke = await fetch(`${base}/api/tenants/other/integrations/haa-access`, {
      headers: { authorization: `Bearer ${otherTok.token}` },
    });
    assert.equal(spoke.status, 200);
    assert.equal((await spoke.json()).reason, 'hub_only');
  } finally {
    server.close();
  }
  const off = await serve(null);
  try {
    const res = await fetch(`${off.base}/api/tenants/hub/integrations/haa-access`, {
      headers: { authorization: `Bearer ${hubTok.token}` },
    });
    assert.equal(res.status, 503);
  } finally {
    off.server.close();
  }
});

test('no script is emitted until the principal and the project or subscription are known', async () => {
  const access = new HaaAccess({
    cloud: 'gcp',
    project: PROJECT,
    hubSlug: 'hub',
    probe: async () => ({ ok: true, grants: [] }),
  });
  const body = await access.read('hub');
  assert.equal(body.cloudShellScript, '');
  assert.match(body.liveNotice, /principal/);
  assert.equal(
    body.grants.every((g) => g.status === 'unknown'),
    true,
  );
});
