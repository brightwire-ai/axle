import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import azureConformance from '../checks/azure-conformance.mjs';
import azureCost from '../checks/azure-cost-tags.mjs';
import azurePreflight from '../checks/azure-preflight.mjs';
import azurePlan from '../checks/azure-terraform-plan.mjs';
import backupDr from '../checks/backup-dr.mjs';
import chat from '../checks/chat-roundtrip.mjs';
import controlApi from '../checks/control-api-issue.mjs';
import gateway from '../checks/gateway-health.mjs';
import gcpCost from '../checks/gcp-cost-tags.mjs';
import gcpPlan from '../checks/gcp-terraform-plan.mjs';
import mail from '../checks/mail-roundtrip.mjs';
import modelCall from '../checks/model-call.mjs';
import planka from '../checks/planka-reachability.mjs';
import spoke from '../checks/spoke-health.mjs';
import sso from '../checks/sso-login.mjs';
import { repoRoot } from '../lib/manifest.mjs';

const none = async () => {
  throw new Error('unexpected command');
};
const noFetch = async () => {
  throw new Error('unexpected fetch');
};

function ctx(env, exec = none, fetch = noFetch, extra = {}) {
  return {
    env,
    exec,
    fetch,
    profile: 'azure-customer',
    cardKey: 'p0-preflight',
    repoRoot,
    outDir: extra.outDir || '/tmp/deploy-verify-unused',
    now: () => new Date('2026-11-20T15:00:00.000Z'),
  };
}

function commands(handler) {
  const calls = [];
  return {
    calls,
    exec: async (bin, args) => {
      calls.push([bin, ...args]);
      return handler(bin, args, calls);
    },
  };
}

const account = (state) => ({
  missing: false,
  code: 0,
  stdout: JSON.stringify({ state, name: 'fixture-sub' }),
  stderr: '',
});
const json = (value, code = 0) => ({
  missing: false,
  code,
  stdout: JSON.stringify(value),
  stderr: '',
});
const text = (stdout, code = 0) => ({ missing: false, code, stdout, stderr: '' });
const missing = { missing: true, code: 127, stdout: '', stderr: '' };

test('azure-preflight passes, fails, and skips', async () => {
  const skip = await azurePreflight.run(ctx({}, commands(() => missing).exec));
  assert.equal(skip.status, 'skip');
  assert.match(skip.reason, /not on PATH/);

  const loggedOut = commands(() => text('', 1));
  const out = await azurePreflight.run(ctx({}, loggedOut.exec));
  assert.equal(out.status, 'skip');
  assert.match(out.reason, /not logged in/);
  assert.equal(
    loggedOut.calls.some((call) => call.includes('plan')),
    false,
  );

  assert.equal(
    (await azurePreflight.run(ctx({}, commands(() => account('Enabled')).exec))).status,
    'pass',
  );
  const disabled = await azurePreflight.run(ctx({}, commands(() => account('Disabled')).exec));
  assert.equal(disabled.status, 'fail');
  assert.match(disabled.reason, /Disabled/);
});

test('terraform plan passes, fails, and skips without apply', async () => {
  const absent = commands(() => missing);
  assert.equal((await azurePlan.run(ctx({}, absent.exec))).status, 'skip');
  assert.equal(absent.calls.length, 0);

  const changes = commands((bin, args) => {
    if (bin === 'az') return account('Enabled');
    if (args[0] === 'version') return text('Terraform v1.9.0');
    assert.equal(args.includes('apply'), false);
    assert.ok(args.includes('plan'));
    return text('Plan: 1 to add, 0 to change, 0 to destroy.', 2);
  });
  const dirty = await azurePlan.run(ctx({ AXLE_TF_DIR: '/tmp/fixture-tf' }, changes.exec));
  assert.equal(dirty.status, 'fail');
  assert.match(dirty.reason, /changes/);

  const empty = commands((bin, args) => {
    if (bin === 'gcloud') return text('person@example.com');
    if (args[0] === 'version') return text('Terraform v1.9.0');
    return text('No changes. Your infrastructure matches the configuration.', 0);
  });
  assert.equal(
    (await gcpPlan.run(ctx({ AXLE_TF_DIR: '/tmp/fixture-tf' }, empty.exec))).status,
    'pass',
  );

  const loggedOut = commands((bin) => (bin === 'gcloud' ? text('', 1) : text('should-not-run')));
  const skipped = await gcpPlan.run(ctx({ AXLE_TF_DIR: '/tmp/fixture-tf' }, loggedOut.exec));
  assert.equal(skipped.status, 'skip');
  assert.equal(
    loggedOut.calls.some((call) => call[0] === 'terraform'),
    false,
  );
});

test('azure cost tags pass, fail, and skip', async () => {
  const quiet = commands(() => missing);
  assert.equal((await azureCost.run(ctx({}, quiet.exec))).status, 'skip');
  assert.equal(quiet.calls.length, 0);

  const tags = (plane) => ({
    'axle-managed-by': 'terraform',
    'axle-installation': 'acme',
    'axle-profile': 'small',
    'axle-plane': plane,
  });
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const good = commands((bin, args) => {
    if (args[0] === 'account') return account('Enabled');
    if (args[0] === 'group') {
      const plane = args[args.indexOf('-n') + 1].replace('rg-acme-', '');
      return json({ name: args[args.indexOf('-n') + 1], tags: tags(plane) });
    }
    return text('budget-acme-monthly\n');
  });
  const pass = await azureCost.run(ctx({ AXLE_AZURE_PREFIX: 'acme' }, good.exec));
  assert.equal(pass.status, 'pass');
  assert.match(pass.evidence.map((item) => item.text).join('\n'), /axle-managed-by/);

  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const bad = commands((bin, args) => {
    if (args[0] === 'account') return account('Enabled');
    if (args[0] === 'group') return json({ name: 'rg', tags: { 'axle-plane': 'network' } });
    return text('budget-acme-monthly\n');
  });
  assert.equal((await azureCost.run(ctx({ AXLE_AZURE_PREFIX: 'acme' }, bad.exec))).status, 'fail');
});

test('gcp cost labels pass, fail, and skip', async () => {
  const quiet = commands(() => missing);
  assert.equal((await gcpCost.run(ctx({}, quiet.exec))).status, 'skip');
  assert.equal(quiet.calls.length, 0);

  const cluster = { name: 'hub', resourceLabels: { 'axle-managed-by': 'terraform' } };
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const good = commands((bin, args) => {
    if (args[0] === 'auth') return text('person@example.com');
    if (args[1] === 'clusters') return json([cluster]);
    return json([{ displayName: 'axle budget alerts (person@example.com)' }]);
  });
  const pass = await gcpCost.run(ctx({ AXLE_GCP_PROJECT: 'fixture-project' }, good.exec));
  assert.equal(pass.status, 'pass');
  assert.match(pass.evidence.map((item) => item.text).join('\n'), /axle budget/);

  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const unlabeled = commands((bin, args) => {
    if (args[0] === 'auth') return text('person@example.com');
    return json([{ name: 'hub', resourceLabels: {} }]);
  });
  assert.equal(
    (await gcpCost.run(ctx({ AXLE_GCP_PROJECT: 'fixture-project' }, unlabeled.exec))).status,
    'fail',
  );

  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const budgets = commands((bin, args) => {
    if (args[0] === 'auth') return text('person@example.com');
    if (args[1] === 'clusters') return json([cluster]);
    if (args[1] === 'channels') return json([]);
    return json([{ displayName: 'axle-fixture-project-monthly-500' }]);
  });
  const billed = await gcpCost.run(
    ctx(
      {
        AXLE_GCP_PROJECT: 'fixture-project',
        AXLE_GCP_BILLING_ACCOUNT: '012345-6789AB-CDEF01',
      },
      budgets.exec,
    ),
  );
  assert.equal(billed.status, 'pass');
});

test('spoke and gateway health pass, fail, and skip', async () => {
  const quiet = commands(() => missing);
  assert.equal((await spoke.run(ctx({}, quiet.exec))).status, 'skip');
  assert.equal(quiet.calls.length, 0);

  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const up = commands((bin, args) => {
    if (args[0] === 'config') return text('fixture-context');
    if (args[1] === 'ns') return json({ status: { phase: 'Active' } });
    return json({ status: { conditions: [{ type: 'Programmed', status: 'True' }] } });
  });
  assert.equal(
    (await spoke.run(ctx({ AXLE_SPOKE_NAMESPACE: 'spoke-a,spoke-b' }, up.exec))).status,
    'pass',
  );
  assert.equal((await gateway.run(ctx({}, up.exec))).status, 'pass');

  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const down = commands((bin, args) => {
    if (args[0] === 'config') return text('fixture-context');
    if (args[1] === 'ns') return json({ status: { phase: 'Terminating' } });
    return json({ status: { conditions: [{ type: 'Programmed', status: 'False' }] } });
  });
  assert.equal(
    (await spoke.run(ctx({ AXLE_SPOKE_NAMESPACE: 'spoke-a' }, down.exec))).status,
    'fail',
  );
  assert.equal((await gateway.run(ctx({}, down.exec))).status, 'fail');

  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const gone = commands((bin, args) =>
    args[0] === 'config'
      ? text('fixture-context')
      : {
          missing: false,
          code: 1,
          stdout: '',
          stderr: 'Error from server (NotFound): namespaces "spoke-a" not found',
        },
  );
  assert.match(
    (await spoke.run(ctx({ AXLE_SPOKE_NAMESPACE: 'spoke-a' }, gone.exec))).reason,
    /not found/,
  );
});

test('backup evidence passes, fails, and skips', async () => {
  assert.equal((await backupDr.run(ctx({}))).status, 'skip');
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-verify-backup-'));
  try {
    const good = path.join(dir, 'good.json');
    writeFileSync(
      good,
      JSON.stringify({
        backup: { object: 'az://account/container/planka/pre-upgrade.sql.gz', bytes: 2048 },
        restore: { verified: true, drillAt: '2026-11-20T00:00:00Z' },
      }),
    );
    const pass = await backupDr.run(ctx({ AXLE_BACKUP_EVIDENCE: good }));
    assert.equal(pass.status, 'pass');
    assert.match(pass.evidence.map((item) => item.text).join('\n'), /restore verified/);

    const bad = path.join(dir, 'bad.json');
    writeFileSync(
      bad,
      JSON.stringify({
        backup: { object: 'az://account/container/x' },
        restore: { verified: false },
      }),
    );
    assert.equal((await backupDr.run(ctx({ AXLE_BACKUP_EVIDENCE: bad }))).status, 'fail');

    const secret = path.join(dir, 'secret.json');
    writeFileSync(
      secret,
      `{"backup":{"object":"az://a/b"},"note":"Bearer ${'fixture-token-fixture-token'}"}`,
    );
    const refused = await backupDr.run(ctx({ AXLE_BACKUP_EVIDENCE: secret }));
    assert.equal(refused.status, 'fail');
    assert.equal(JSON.stringify(refused).includes('fixture-token-fixture-token'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('azure conformance passes, fails, and skips', async () => {
  const quiet = commands(() => missing);
  assert.equal((await azureConformance.run(ctx({}, quiet.exec))).status, 'skip');
  assert.equal(quiet.calls.length, 0);

  const ran = commands((bin, args) => {
    if (bin === 'az') return account('Enabled');
    assert.equal(args[1], '--provider');
    assert.equal(args[2], 'azure');
    assert.equal(bin, 'python3');
    return text('conformance ok', 0);
  });
  const pass = await azureConformance.run(
    ctx({ AXLE_FLEET_DIR: '/tmp/fixture-fleet' }, ran.exec, noFetch, {
      outDir: '/tmp/deploy-verify-unused',
    }),
  );
  assert.equal(pass.status, 'pass');

  const failed = commands((bin) => (bin === 'az' ? account('Enabled') : text('check failed', 1)));
  assert.equal(
    (await azureConformance.run(ctx({ AXLE_FLEET_DIR: '/tmp/fixture-fleet' }, failed.exec))).status,
    'fail',
  );
});

function roundTrip(status = 200, echo = true) {
  const calls = [];
  let probe = '';
  const fetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
    if (opts.method === 'POST') {
      probe = JSON.parse(opts.body).probe;
      return { status: 202, body: 'accepted', location: '' };
    }
    return { status, body: echo ? `seen ${probe}` : 'nope', location: '' };
  };
  return { fetch, calls };
}

test('sso login passes, fails, and skips', async () => {
  const quiet = roundTrip();
  assert.equal((await sso.run(ctx({}, none, quiet.fetch))).status, 'skip');
  assert.equal(quiet.calls.length, 0);

  const page = async (url) => ({
    status: 302,
    body: '',
    location: `${url.includes('login') ? '' : ''}https://login.microsoftonline.com/tenant/oauth2/authorize?code=fixturecode`,
  });
  const pass = await sso.run(ctx({ AXLE_SSO_URL: 'https://hub.example/login' }, none, page));
  assert.equal(pass.status, 'pass');
  assert.equal(JSON.stringify(pass).includes('fixturecode'), false);
  assert.match(pass.evidence[0].text, /login.microsoftonline.com/);

  const down = await sso.run(
    ctx({ AXLE_SSO_URL: 'https://hub.example/login' }, none, async () => ({
      status: 500,
      body: 'down',
      location: '',
    })),
  );
  assert.equal(down.status, 'fail');

  const who = await sso.run(
    ctx(
      {
        AXLE_SSO_USERINFO_URL: 'https://login.example/userinfo',
        AXLE_SSO_TOKEN: 'fixture-token-fixture-token',
      },
      none,
      async (url, opts) => {
        assert.equal(opts.headers.authorization, 'Bearer fixture-token-fixture-token');
        assert.equal(url, 'https://login.example/userinfo');
        return {
          status: 200,
          body: JSON.stringify({ sub: 'user-1', email: 'person@example.com' }),
          location: '',
        };
      },
    ),
  );
  assert.equal(who.status, 'pass');
  assert.equal(JSON.stringify(who).includes('person@example.com'), false);
  assert.equal(JSON.stringify(who).includes('user-1'), false);
});

test('chat and mail round-trip pass, fail, and skip', async () => {
  const quiet = roundTrip();
  assert.equal((await chat.run(ctx({}, none, quiet.fetch))).status, 'skip');
  assert.equal(
    (await mail.run(ctx({ AXLE_MAIL_SEND_URL: 'https://mail.example/send' }, none, quiet.fetch)))
      .status,
    'skip',
  );
  assert.equal(quiet.calls.length, 0);

  const held = roundTrip();
  const blocked = await chat.run(
    ctx(
      {
        AXLE_TEAMS_SEND_URL: 'https://teams.example/send?code=fixturecode',
        AXLE_TEAMS_READ_URL: 'https://teams.example/read',
        AXLE_TEAMS_TOKEN: 'fixture-token-fixture-token',
      },
      none,
      held.fetch,
    ),
  );
  assert.equal(blocked.status, 'skip');
  assert.match(blocked.reason, /AXLE_VERIFY_ALLOW_MUTATIONS/);
  assert.equal(held.calls.length, 0);

  const ok = roundTrip();
  const env = {
    AXLE_VERIFY_ALLOW_MUTATIONS: '1',
    AXLE_TEAMS_SEND_URL: 'https://teams.example/send',
    AXLE_TEAMS_READ_URL: 'https://teams.example/read',
    AXLE_CHAT_SEND_URL: 'https://chat.example/send',
    AXLE_CHAT_READ_URL: 'https://chat.example/read',
  };
  assert.equal((await chat.run(ctx(env, none, ok.fetch))).status, 'pass');
  assert.equal(ok.calls.length, 4);

  const missed = roundTrip(200, false);
  assert.equal(
    (
      await mail.run(
        ctx(
          {
            AXLE_VERIFY_ALLOW_MUTATIONS: '1',
            AXLE_MAIL_SEND_URL: 'https://mail.example/send',
            AXLE_MAIL_READ_URL: 'https://mail.example/read',
          },
          none,
          missed.fetch,
        ),
      )
    ).status,
    'fail',
  );
});

test('control api issue and model call pass, fail, and skip', async () => {
  const quiet = roundTrip();
  assert.equal((await controlApi.run(ctx({}, none, quiet.fetch))).status, 'skip');
  assert.equal(
    (
      await modelCall.run(
        ctx(
          {
            AXLE_MODEL_URL: 'https://llm.example/v1',
            AXLE_MODEL_KEY: 'fixture-token-fixture-token',
          },
          none,
          quiet.fetch,
        ),
      )
    ).status,
    'skip',
  );
  assert.equal(quiet.calls.length, 0);

  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({
      url,
      method: opts.method,
      authorization: opts.headers.authorization,
      body: opts.body,
    });
    if (url.endsWith('/issues'))
      return {
        status: 201,
        body: JSON.stringify({
          number: 12,
          url: 'https://github.com/acme/axle/issues/12?token=fixture-token-fixture-token',
        }),
        location: '',
      };
    if (url.endsWith('/comments'))
      return { status: 201, body: JSON.stringify({ id: 3 }), location: '' };
    const marker = 'LEAKED-MARKER';
    return {
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: `pong ${marker}` }, finish_reason: 'stop' }],
      }),
      location: '',
    };
  };
  const issue = await controlApi.run(
    ctx(
      {
        AXLE_VERIFY_ALLOW_MUTATIONS: '1',
        AXLE_CONTROL_API_URL: 'https://hub.example',
        AXLE_CONTROL_API_TOKEN: 'fixture-token-fixture-token',
      },
      none,
      fetch,
    ),
  );
  assert.equal(issue.status, 'pass');
  assert.equal(issue.evidence[0].text, 'https://github.com/acme/axle/issues/12');
  assert.equal(JSON.stringify(issue).includes('fixture-token-fixture-token'), false);
  assert.match(issue.evidence.map((item) => item.text).join('\n'), /does not close/);
  assert.equal(calls[0].authorization.startsWith('Bearer '), true);

  const completion = await modelCall.run(
    ctx(
      {
        AXLE_VERIFY_ALLOW_MUTATIONS: '1',
        AXLE_MODEL_URL: 'https://llm.example/v1',
        AXLE_MODEL_KEY: 'fixture-token-fixture-token',
      },
      none,
      fetch,
    ),
  );
  assert.equal(completion.status, 'pass');
  assert.equal(JSON.stringify(completion).includes('LEAKED-MARKER'), false);
  assert.equal(
    calls.some((call) => call.url === 'https://llm.example/v1/chat/completions'),
    true,
  );

  const nope = await modelCall.run(
    ctx(
      {
        AXLE_VERIFY_ALLOW_MUTATIONS: '1',
        AXLE_MODEL_URL: 'https://llm.example/v1',
        AXLE_MODEL_KEY: 'fixture-token-fixture-token',
      },
      none,
      async () => ({
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: 'hello' } }] }),
        location: '',
      }),
    ),
  );
  assert.equal(nope.status, 'fail');
});

test('planka reachability passes, fails, and skips', async () => {
  const quiet = roundTrip();
  assert.equal((await planka.run(ctx({}, none, quiet.fetch))).status, 'skip');
  assert.equal(quiet.calls.length, 0);

  const open = await planka.run(
    ctx({ AXLE_PLANKA_URL: 'https://boards.example' }, none, async (url) => {
      assert.equal(url, 'https://boards.example/api/bootstrap');
      return { status: 200, body: '{"version":"2"}', location: '' };
    }),
  );
  assert.equal(open.status, 'skip');
  assert.match(open.reason, /AXLE_PLANKA_TOKEN/);

  const board = await planka.run(
    ctx(
      {
        AXLE_PLANKA_URL: 'https://boards.example',
        AXLE_PLANKA_TOKEN: 'fixture-token-fixture-token',
      },
      none,
      async (url) => {
        if (url.endsWith('/api/bootstrap')) return { status: 200, body: '{}', location: '' };
        assert.equal(url, 'https://boards.example/api/projects');
        return {
          status: 200,
          body: JSON.stringify({ items: [{ name: 'SecretProjectName' }] }),
          location: '',
        };
      },
    ),
  );
  assert.equal(board.status, 'pass');
  assert.equal(JSON.stringify(board).includes('SecretProjectName'), false);

  const down = await planka.run(
    ctx({ AXLE_PLANKA_URL: 'https://boards.example' }, none, async () => ({
      status: 503,
      body: 'down',
      location: '',
    })),
  );
  assert.equal(down.status, 'fail');
});
