// TG01 tool-grant: pack allow doctrine, spoke toolFilter, wildcard coverage, both YAML indents.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { depthOf } from '../src/mergeclasses.js';
import { parseYaml } from '../src/miniyaml.js';
import {
  assertToolGrantPin,
  assessToolGrantPackDiff,
  evaluateDelegation,
  planToolGrantPackEdit,
  Requests,
  requestMergeTargets,
  validateRequestInput,
} from '../src/requests.js';
import {
  assessToolGrantFilterDiff,
  depth0ToolGrantPackAllow,
  packAllowCoverage,
  parseMcpSeed,
  planToolGrantFilterEdit,
  TOOL_GRANT_FILTER_LINE,
} from '../src/toolgrant.js';
import { FakeAudit, FakeDirectives, FakeGitHub, FakeReqPool } from './fakes.js';

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const D1 = 'sha256:' + 'a'.repeat(64);
const REG = 'us-central1-docker.pkg.dev/example/axle-images';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ZERO = 'sha256:' + '0'.repeat(64);

const DELEGATION = `delegation:
  agentApprovable: [budget, persona, module-optin, pack-pin, integration]
  pack-pin:
    targets: [canary]
  integration:
    alreadyConnectedHubMcp: true
`;

const HUB = `mcp:
  servers:
    fireflies:
      enabled: true
      tenants: [canary]
      image: ${REG}/mcp-fireflies@${D1}
    ms-teams:
      enabled: true
      tenants: [canary]
      image: ${REG}/mcp-ms-teams@${D1}
governedGateway:
  tenants:
    canary:
      policySet: default
      servers: [fireflies, planka, ms-teams]
      personas: [main, coding-agent]
`;

// Same column as `allow:` (the tenant-c pack style that broke agent-packs #201).
const PACK = `apiVersion: axle.dev/v1
kind: AgentPack
name: tenant-canary
version: 0.1.0
description: test pack
personas:
- id: main
  name: Main
  tools:
    allow:
    - sessions_list
    # keep me
    - planka/*
    deny:
    - exec
- id: other
  name: Other
  tools:
    allow:
    - memory
`;

// Items two spaces past `allow:`.
const PACK_PLUS = `apiVersion: axle.dev/v1
kind: AgentPack
name: tenant-canary
version: 0.1.0
personas:
  - id: main
    name: Main
    tools:
      allow:
        - sessions_list
      deny:
        - exec
`;

const VALUES = `# spoke header comment
pack:
  version: 0.1.0
  image: x@${ZERO}
description: >
  keep this
  folded
gateway:
  baseConfigOverrides:
    mcp:
      servers:
        outlook:
          url: http://127.0.0.1:8090/mcp/outlook
          transport: streamable-http
          toolFilter:
            include:
              - outlook_whoami
# footer stays
`;

const VALUES_APPEND = `pack:
  version: 0.1.0
  image: x@${ZERO}
gateway:
  baseConfigOverrides:
    mcp:
      servers:
        fireflies:
          url: http://127.0.0.1:8090/mcp/fireflies
          transport: streamable-http
          toolFilter:
            include:
              - get_transcripts
channels:
  slack: folded
`;

const VALUES_SAME = VALUES_APPEND.replace(
  '            include:\n              - get_transcripts',
  '            include:\n            - get_transcripts',
);

const SEED = `{
  // first boot only
  fireflies: {
    url: 'http://127.0.0.1:8090/mcp/fireflies',
    transport: 'streamable-http',
    toolFilter: {
      include: ['get_transcripts'],
    },
  },
  'ms-teams': {
    url: 'http://127.0.0.1:8090/mcp/ms-teams',
    transport: 'streamable-http',
    toolFilter: {
      include: ['teams_find_online_meeting', 'teams_list_meetings'],
    },
  },
}
`;

const hub = { kind: 'hub', slug: null };
const approver = { approver: { kind: 'human', identity: 'a@example.test', ticket: 'T1' } };
const NAMED = { server: 'fireflies', persona: 'main', tools: ['fireflies/get_transcripts'] };

function build({
  secretsList = [{ name: 'int--fireflies--canary--FIREFLIES_API_KEY' }],
  releases = null,
  packsRepo = 'org/agent-packs',
  planPackEdit = null,
  planFilterEdit = null,
  files = {},
} = {}) {
  const github = new FakeGitHub({
    'policies/delegation.yaml': DELEGATION,
    'hub/values.yaml': HUB,
    'roster.yaml': 'canary: canary\n',
    'spokes/canary/values.yaml': VALUES,
    'tenants/canary/pack.yaml': PACK,
    'tenants/canary/defaults/mcp.local.json5': SEED,
    ...files,
  });
  const secrets = {
    list: async (slug) => secretsList.filter((s) => s.name.includes(`--${slug}--`)),
  };
  const audit = new FakeAudit();
  const directives = new FakeDirectives();
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    directives,
    secrets,
    releases,
    packsRepo,
    planPackEdit,
    planFilterEdit,
    hubSlug: 'hub',
  });
  return { github, requests, audit, secrets };
}

function indentOf(line) {
  return (line.match(/^ */) || [''])[0].length;
}

/** after is before with lines inserted and no other byte changes. */
function insertedOnly(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  let i = 0;
  const extra = [];
  for (const line of b) {
    if (i < a.length && a[i] === line) i += 1;
    else extra.push(line);
  }
  return { ok: i === a.length, extra };
}

test('tool-grant: validate + delegation', () => {
  const policy = parseYaml(DELEGATION);
  assert.equal(
    evaluateDelegation(policy, {
      kind: 'integration',
      payload: { server: 'fireflies', persona: 'main' },
    }).allowed,
    true,
  );
  const off = parseYaml(
    DELEGATION.replace('alreadyConnectedHubMcp: true', 'alreadyConnectedHubMcp: false'),
  );
  assert.equal(evaluateDelegation(off, { kind: 'integration', payload: {} }).allowed, false);
  assert.equal(
    validateRequestInput({
      kind: 'integration',
      summary: 'grant fireflies',
      payload: { server: 'fireflies', persona: 'main' },
    }).kind,
    'integration',
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'integration',
        summary: 'grant other',
        payload: { server: 'fireflies', persona: 'main', tools: ['other/*'] },
      }),
    /tools/,
  );
  const targets = requestMergeTargets({ kind: 'integration', slug: 'canary' });
  assert.deepEqual(
    targets.map((t) => t.files[0]),
    ['spokes/canary/values.yaml', 'tenants/canary/pack.yaml'],
  );
});

test('planToolGrantPackEdit: same-column allow list stays valid YAML', () => {
  const out = planToolGrantPackEdit(PACK, {
    persona: 'main',
    tools: ['fireflies/*'],
    server: 'fireflies',
  });
  assert.equal(out.fromVersion, '0.1.0');
  assert.equal(out.toVersion, '0.1.1');
  const added = out.text.split('\n').find((l) => l.includes('fireflies/*'));
  const existing = PACK.split('\n').find((l) => l.includes('sessions_list'));
  const allowLine = PACK.split('\n').find((l) => /^\s*allow:/.test(l));
  assert.equal(indentOf(added), indentOf(existing));
  assert.equal(indentOf(added), indentOf(allowLine));
  assert.match(out.text, /# keep me/);
  assert.match(out.text, /# 0\.1\.1: tool-grant fireflies for main/);
  assert.deepEqual(parse(out.text).personas[0].tools.allow, [
    'sessions_list',
    'planka/*',
    'fireflies/*',
  ]);
  const shape = assessToolGrantPackDiff(PACK, out.text, {
    server: 'fireflies',
    persona: 'main',
    tools: ['fireflies/*'],
  });
  assert.equal(shape.ok, true, shape.reason);
  assert.throws(
    () => planToolGrantPackEdit(PACK, { persona: 'main', tools: ['crm/*'], server: 'fireflies' }),
    /check 4/,
  );
  assert.throws(
    () =>
      planToolGrantPackEdit(PACK, { persona: 'nope', tools: ['fireflies/*'], server: 'fireflies' }),
    /not found/,
  );
});

test('planToolGrantPackEdit: allow+2 list keeps that indent and parses', () => {
  const out = planToolGrantPackEdit(PACK_PLUS, {
    persona: 'main',
    tools: ['fireflies/get_transcripts'],
    server: 'fireflies',
  });
  const added = out.text.split('\n').find((l) => l.includes('fireflies/get_transcripts'));
  const existing = PACK_PLUS.split('\n').find((l) => l.includes('sessions_list'));
  assert.equal(indentOf(added), indentOf(existing));
  assert.ok(indentOf(added) > indentOf(PACK_PLUS.split('\n').find((l) => l.includes('allow:'))));
  assert.deepEqual(parse(out.text).personas[0].tools.allow, [
    'sessions_list',
    'fireflies/get_transcripts',
  ]);
  const shape = assessToolGrantPackDiff(PACK_PLUS, out.text, {
    server: 'fireflies',
    persona: 'main',
    tools: ['fireflies/get_transcripts'],
  });
  assert.equal(shape.ok, true, shape.reason);
});

test('planToolGrantPackEdit: server/* covers server/tool; a named tool does not cover the wildcard', () => {
  const covered = PACK.replace('    - planka/*', '    - planka/*\n    - ms-teams/*');
  assert.deepEqual(
    packAllowCoverage(covered, {
      persona: 'main',
      tools: ['ms-teams/teams_find_online_meeting'],
      server: 'ms-teams',
    }).missing,
    [],
  );
  assert.throws(
    () =>
      planToolGrantPackEdit(covered, {
        persona: 'main',
        tools: ['ms-teams/teams_find_online_meeting'],
        server: 'ms-teams',
      }),
    /already present/,
  );
  const namedOnly = PACK.replace(
    '    - planka/*',
    '    - planka/*\n    - fireflies/get_transcripts',
  );
  const wild = planToolGrantPackEdit(namedOnly, {
    persona: 'main',
    tools: ['fireflies/*'],
    server: 'fireflies',
  });
  assert.deepEqual(wild.added, ['fireflies/*']);
  assert.equal(parse(wild.text).personas[0].tools.allow.includes('fireflies/*'), true);
});

test('tool-grant pack diff: extra line, deny removal, and a new server are needs-human', () => {
  const out = planToolGrantPackEdit(PACK, {
    persona: 'main',
    tools: ['fireflies/*'],
    server: 'fireflies',
  });
  const toolLine = out.text.split('\n').find((l) => l.includes('fireflies/*'));
  const extra = assessToolGrantPackDiff(
    PACK,
    out.text.replace(toolLine, `${toolLine}\n# not part of the grant`),
    { server: 'fireflies', persona: 'main', tools: ['fireflies/*'] },
  );
  assert.equal(extra.ok, false);
  assert.match(extra.reason, /extra line/);
  const denied = assessToolGrantPackDiff(PACK, out.text.replace(/\n\s*- exec\n/, '\n'), {
    server: 'fireflies',
    persona: 'main',
    tools: ['fireflies/*'],
  });
  assert.match(denied.reason, /deny removal/);
  const server = assessToolGrantPackDiff(
    PACK,
    out.text.replace(toolLine, `${toolLine}\n${toolLine.replace('fireflies/*', 'slack/*')}`),
    { server: 'fireflies', persona: 'main', tools: ['fireflies/*'] },
  );
  assert.match(server.reason, /new server slack/);
});

test('planToolGrantFilterEdit: creates the server from the seed and appends at either include indent', () => {
  const seed = {
    fireflies: {
      url: 'http://127.0.0.1:8090/mcp/fireflies',
      transport: 'streamable-http',
      toolFilter: { include: ['get_transcripts'] },
    },
  };
  const created = planToolGrantFilterEdit(VALUES, {
    server: 'fireflies',
    tools: ['fireflies/list_meetings'],
    persona: 'main',
    seed,
  });
  assert.equal(created.created, true);
  const kept = insertedOnly(VALUES, created.text);
  assert.equal(kept.ok, true);
  assert.ok(kept.extra.some((l) => l.includes('# tool-grant')));
  assert.deepEqual(
    parse(created.text).gateway.baseConfigOverrides.mcp.servers.fireflies.toolFilter.include,
    ['list_meetings'],
  );
  assert.match(created.text, /# spoke header comment/);
  assert.match(created.text, /keep this/);
  assert.match(created.text, /# footer stays/);
  const shape = assessToolGrantFilterDiff(VALUES, created.text, {
    server: 'fireflies',
    tools: ['fireflies/list_meetings'],
    seed,
  });
  assert.equal(shape.ok, true, shape.reason);

  for (const src of [VALUES_APPEND, VALUES_SAME]) {
    const appended = planToolGrantFilterEdit(src, {
      server: 'fireflies',
      tools: ['fireflies/list_meetings'],
      persona: 'main',
      seed,
    });
    assert.equal(appended.created, false);
    const stay = insertedOnly(src, appended.text);
    assert.equal(stay.ok, true);
    assert.deepEqual(
      stay.extra.map((l) => l.trim()),
      ['- list_meetings'],
    );
    assert.equal(
      indentOf(stay.extra[0]),
      indentOf(src.split('\n').find((l) => l.includes('get_transcripts'))),
    );
    const again = assessToolGrantFilterDiff(src, appended.text, {
      server: 'fireflies',
      tools: ['fireflies/list_meetings'],
      seed,
    });
    assert.equal(again.ok, true, again.reason);
    assert.deepEqual(
      parse(appended.text).gateway.baseConfigOverrides.mcp.servers.fireflies.toolFilter.include,
      ['get_transcripts', 'list_meetings'],
    );
  }

  assert.throws(
    () =>
      planToolGrantFilterEdit(VALUES_APPEND, {
        server: 'fireflies',
        tools: ['fireflies/get_transcripts'],
        persona: 'main',
        seed,
      }),
    /already present/,
  );
  assert.throws(
    () =>
      planToolGrantFilterEdit(VALUES, {
        server: 'fireflies',
        tools: ['fireflies/*'],
        persona: 'main',
        seed,
      }),
    /not a toolFilter entry/,
  );
  const noisy = created.text.replace('list_meetings', 'list_meetings\n              # not a grant');
  const bad = assessToolGrantFilterDiff(VALUES, noisy, {
    server: 'fireflies',
    tools: ['fireflies/list_meetings'],
    seed,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /extra line/);
});

test('planToolGrantFilterEdit: a created entry includes exactly the requested tools, never the seed list', () => {
  const seed = {
    fireflies: {
      url: 'http://127.0.0.1:8090/mcp/fireflies',
      transport: 'streamable-http',
      toolFilter: {
        include: ['fireflies_status', 'fireflies_list_transcripts', 'fireflies_get_transcript'],
      },
    },
  };
  const created = planToolGrantFilterEdit(VALUES, {
    server: 'fireflies',
    tools: ['fireflies/fireflies_status'],
    persona: 'main',
    seed,
  });
  assert.equal(created.created, true);
  assert.deepEqual(created.include, ['fireflies_status']);
  assert.deepEqual(
    parse(created.text).gateway.baseConfigOverrides.mcp.servers.fireflies.toolFilter.include,
    ['fireflies_status'],
  );
  const shape = assessToolGrantFilterDiff(VALUES, created.text, {
    server: 'fireflies',
    tools: ['fireflies/fireflies_status'],
    seed,
  });
  assert.equal(shape.ok, true, shape.reason);

  const two = planToolGrantFilterEdit(VALUES, {
    server: 'fireflies',
    tools: ['fireflies/fireflies_status', 'fireflies/fireflies_list_transcripts'],
    persona: 'main',
    seed,
  });
  assert.deepEqual(
    parse(two.text).gateway.baseConfigOverrides.mcp.servers.fireflies.toolFilter.include,
    ['fireflies_status', 'fireflies_list_transcripts'],
  );
  const again = assessToolGrantFilterDiff(VALUES, two.text, {
    server: 'fireflies',
    tools: ['fireflies/fireflies_status', 'fireflies/fireflies_list_transcripts'],
    seed,
  });
  assert.equal(again.ok, true, again.reason);

  // A diff that smuggles the seed list into the created entry is needs-human.
  const greedy = created.text.replace(
    '              - fireflies_status',
    '              - fireflies_status\n              - fireflies_get_transcript',
  );
  const copied = assessToolGrantFilterDiff(VALUES, greedy, {
    server: 'fireflies',
    tools: ['fireflies/fireflies_status'],
    seed,
  });
  assert.equal(copied.ok, false);
  assert.match(copied.reason, /extra line/);
});

/** GitHub-style unified diff (3 context lines) of two texts; enough for these fixtures. */
function unifiedPatch(before, after, context = 3) {
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  if (a.at(-1) === '') a.pop();
  if (b.at(-1) === '') b.pop();
  const n = a.length;
  const m = b.length;
  const dp = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push([' ', a[i]]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push(['-', a[i]]);
      i += 1;
    } else {
      ops.push(['+', b[j]]);
      j += 1;
    }
  }
  while (i < n) ops.push(['-', a[i++]]);
  while (j < m) ops.push(['+', b[j++]]);
  const incl = new Array(ops.length).fill(false);
  ops.forEach(([op], idx) => {
    if (op === ' ') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++)
      incl[k] = true;
  });
  const hunks = [];
  let idx = 0;
  let aLine = 1;
  let bLine = 1;
  while (idx < ops.length) {
    if (!incl[idx]) {
      if (ops[idx][0] === ' ') {
        aLine += 1;
        bLine += 1;
      } else if (ops[idx][0] === '-') aLine += 1;
      else bLine += 1;
      idx += 1;
      continue;
    }
    const hunk = [];
    const aStart = aLine;
    const bStart = bLine;
    let aCount = 0;
    let bCount = 0;
    while (idx < ops.length && incl[idx]) {
      const [op, text] = ops[idx];
      hunk.push(`${op}${text}`);
      if (op === ' ') {
        aCount += 1;
        bCount += 1;
        aLine += 1;
        bLine += 1;
      } else if (op === '-') {
        aCount += 1;
        aLine += 1;
      } else {
        bCount += 1;
        bLine += 1;
      }
      idx += 1;
    }
    hunks.push(
      `@@ -${aCount ? aStart : aStart - 1},${aCount} +${bCount ? bStart : bStart - 1},${bCount} @@\n${hunk.join('\n')}`,
    );
  }
  return hunks.join('\n');
}

test('depth0ToolGrantPackAllow: the applier shape plus files-hash lines qualifies; other personas shapes do not', () => {
  const before = PACK.replace(
    'description: test pack\n',
    'description: test pack\nfiles:\n  - path: AGENTS.md\n    sha256: aaa\n',
  );
  const grant = planToolGrantPackEdit(before, {
    persona: 'main',
    tools: ['fireflies/get_transcripts'],
    server: 'fireflies',
  });
  const after = grant.text.replace('    sha256: aaa', '    sha256: ccc');
  const shape = depth0ToolGrantPackAllow(unifiedPatch(before, after), after);
  assert.ok(shape, 'the applier output plus a files-hash refresh is depth0');
  assert.deepEqual(
    {
      server: shape.server,
      persona: shape.persona,
      fromVersion: shape.fromVersion,
      toVersion: shape.toVersion,
      tools: shape.tools,
    },
    {
      server: 'fireflies',
      persona: 'main',
      fromVersion: '0.1.0',
      toVersion: '0.1.1',
      tools: ['fireflies/get_transcripts'],
    },
  );
  // Without the hash refresh the shape is the same grant.
  const plain = depth0ToolGrantPackAllow(unifiedPatch(before, grant.text), grant.text);
  assert.deepEqual(plain?.tools, ['fireflies/get_transcripts']);

  const toolLine = grant.text.split('\n').find((l) => l.includes('fireflies/get_transcripts'));
  const extra = grant.text.replace(toolLine, `${toolLine}\n# not part of the grant`);
  assert.equal(
    depth0ToolGrantPackAllow(unifiedPatch(before, extra), extra),
    null,
    'an extra line is not depth0',
  );
  const otherPersona = grant.text.replace('    - memory', '    - memory\n    - fireflies/*');
  assert.equal(
    depth0ToolGrantPackAllow(unifiedPatch(before, otherPersona), otherPersona),
    null,
    'a grant to another persona is not depth0',
  );
  const denied = grant.text.replace('\n    - exec\n', '\n');
  assert.equal(
    depth0ToolGrantPackAllow(unifiedPatch(before, denied), denied),
    null,
    'a deny removal is not depth0',
  );
  const noNote = grant.text.replace(/# 0\.1\.1: tool-grant fireflies for main\n/, '');
  assert.equal(
    depth0ToolGrantPackAllow(unifiedPatch(before, noNote), noNote),
    null,
    'a missing changelog comment is not depth0',
  );
  const minor = grant.text.replaceAll('0.1.1', '0.2.0');
  assert.equal(
    depth0ToolGrantPackAllow(unifiedPatch(before, minor), minor),
    null,
    'a minor bump is not depth0',
  );
  assert.equal(depth0ToolGrantPackAllow(null, after), null, 'no patch is not depth0');
});

test('TOOL_GRANT_FILTER_LINE accepts the spoke block and rejects a free comment', () => {
  assert.equal(
    TOOL_GRANT_FILTER_LINE.test(
      '        # tool-grant main: fireflies/get_transcripts. live filter.',
    ),
    true,
  );
  assert.equal(TOOL_GRANT_FILTER_LINE.test('          toolFilter:'), true);
  assert.equal(TOOL_GRANT_FILTER_LINE.test('              - get_transcripts'), true);
  assert.equal(TOOL_GRANT_FILTER_LINE.test('        # not a grant'), false);
});

test('spoke-tool-filter is depth 0 only under the expected fleet pattern', () => {
  const files = ['spokes/canary/values.yaml'];
  const hunks = [
    '+        # tool-grant main: fireflies/get_transcripts. live toolFilter.',
    '+        fireflies:',
    '+          url: http://127.0.0.1:8090/mcp/fireflies',
    '+          transport: streamable-http',
    '+          toolFilter:',
    '+            include:',
    '+              - get_transcripts',
  ];
  const pin = {
    repos: {},
    depth0: [
      {
        pattern: 'fleet-pin-bump',
        repos: ['your-org/fleet-repo'],
        paths: ['spokes/*/values.yaml'],
        hunk: '^[+-]\\s*(chartVersion|version|image|digest|tag):\\s*\\S+\\s*$',
      },
    ],
  };
  assert.equal(depthOf('your-org/fleet-repo', files, hunks, pin), null);
  const withFilter = {
    ...pin,
    depth0: [
      ...pin.depth0,
      {
        pattern: 'spoke-tool-filter',
        repos: ['your-org/fleet-repo'],
        paths: ['spokes/*/values.yaml'],
        hunk: '^[+]\\s*(?:#\\s*tool-grant\\b.*|(?:toolFilter|[a-z0-9-]+):(?:\\s+\\S.*)?|-\\s+[A-Za-z0-9_]+)\\s*$',
      },
    ],
  };
  assert.equal(depthOf('your-org/fleet-repo', files, hunks, withFilter), 0);
  assert.equal(depthOf('your-org/fleet-repo', files, ['+ # not a grant'], withFilter), null);
  assert.equal(
    depthOf('your-org/fleet-repo', files, ['-              - get_transcripts'], withFilter),
    null,
  );
});

test('applyViaIntegrationGrant: check 1 tenant not on MCP', async () => {
  const { requests } = build();
  requests.github.files['hub/values.yaml'] = HUB.replace('tenants: [canary]', 'tenants: [other]');
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant', payload: NAMED }),
    hub,
  );
  await assert.rejects(requests.approve(r.id, hub, approver), /check 1/);
  assert.equal((await requests.get(r.id)).status, 'needs-human');
});

test('applyViaIntegrationGrant: check 2 persona missing on gateway', async () => {
  const { requests } = build();
  requests.github.files['hub/values.yaml'] = HUB.replace(
    'personas: [main, coding-agent]',
    'personas: [coding-agent]',
  );
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant', payload: NAMED }),
    hub,
  );
  await assert.rejects(requests.approve(r.id, hub, approver), /check 2/);
});

test('applyViaIntegrationGrant: check 3 missing credentials', async () => {
  const { requests } = build({ secretsList: [] });
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant', payload: NAMED }),
    hub,
  );
  await assert.rejects(requests.approve(r.id, hub, approver), /check 3/);
});

async function fileAndApprove(requests, payload = NAMED) {
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant fireflies to main', payload }),
    hub,
  );
  return requests.approve(r.id, hub, approver);
}

test('applyViaIntegrationGrant: a named tool opens the spoke filter and a doctrine pack PR', async () => {
  const { github, requests } = build();
  const approved = await fileAndApprove(requests);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.application.mode, 'fleet-pr');
  assert.equal(approved.application.subtype, 'tool-grant');
  assert.equal(approved.application.pin, undefined);
  assert.equal(github.prs.length, 2);
  const packPr = github.prs.find((p) => p.repo === 'org/agent-packs');
  const fleetPr = github.prs.find((p) => p.repo === 'org/fleet');
  assert.ok(packPr && fleetPr);
  assert.deepEqual(packPr.labels, ['tool-grant']);
  assert.deepEqual(fleetPr.labels, ['tool-grant']);
  const pack = packPr.files['tenants/canary/pack.yaml'];
  assert.equal(
    assessToolGrantPackDiff(PACK, pack, {
      server: 'fireflies',
      persona: 'main',
      tools: ['fireflies/get_transcripts'],
    }).ok,
    true,
  );
  assert.deepEqual(parse(pack).personas[0].tools.allow.at(-1), 'fireflies/get_transcripts');
  const values = fleetPr.files['spokes/canary/values.yaml'];
  const filterShape = assessToolGrantFilterDiff(VALUES, values, {
    server: 'fireflies',
    tools: NAMED.tools,
    seed: parseMcpSeed(SEED),
  });
  assert.equal(filterShape.ok, true, filterShape.reason);
  const include =
    parse(values).gateway.baseConfigOverrides.mcp.servers.fireflies.toolFilter.include;
  assert.deepEqual(include, ['get_transcripts']);
  assert.equal(insertedOnly(VALUES, values).ok, true);
  fleetPr.merged = true;
  await requests.poll();
  const applied = await requests.get(approved.id);
  assert.equal(applied.status, 'applied');
  assert.match(applied.decisionNote, /toolFilter PR #\d+ merged/);
});

test('applyViaIntegrationGrant: server/* on the allow list opens only the fleet filter PR', async () => {
  const pack = PACK.replace('    - planka/*', '    - planka/*\n    - ms-teams/*');
  const { github, requests } = build({
    files: { 'tenants/canary/pack.yaml': pack },
    secretsList: [
      { name: 'int--fireflies--canary--FIREFLIES_API_KEY' },
      { name: 'int--ms-teams--canary--TEAMS_TOKEN' },
    ],
  });
  const approved = await fileAndApprove(requests, {
    server: 'ms-teams',
    persona: 'main',
    tools: ['ms-teams/teams_find_online_meeting'],
  });
  assert.equal(github.prs.length, 1);
  assert.equal(github.prs[0].repo, 'org/fleet');
  assert.equal(approved.application.packsPr, undefined);
  const values = github.prs[0].files['spokes/canary/values.yaml'];
  const include =
    parse(values).gateway.baseConfigOverrides.mcp.servers['ms-teams'].toolFilter.include;
  assert.deepEqual(include, ['teams_find_online_meeting']);
  assert.equal(insertedOnly(VALUES, values).ok, true);
  assert.equal(pack, github.files['tenants/canary/pack.yaml']);
});

test('applyViaIntegrationGrant: appends a bare name onto an existing include list', async () => {
  const { github, requests } = build({ files: { 'spokes/canary/values.yaml': VALUES_SAME } });
  await fileAndApprove(requests, {
    server: 'fireflies',
    persona: 'main',
    tools: ['fireflies/list_meetings'],
  });
  const fleetPr = github.prs.find((p) => p.repo === 'org/fleet');
  const values = fleetPr.files['spokes/canary/values.yaml'];
  const stay = insertedOnly(VALUES_SAME, values);
  assert.equal(stay.ok, true);
  assert.equal(
    indentOf(stay.extra.find((l) => l.includes('list_meetings'))),
    indentOf('            - get_transcripts'),
  );
  assert.deepEqual(
    parse(values).gateway.baseConfigOverrides.mcp.servers.fireflies.toolFilter.include,
    ['get_transcripts', 'list_meetings'],
  );
});

test('applyViaIntegrationGrant: already on the filter is 409 and opens nothing, even if the pack is stale', async () => {
  const { github, requests } = build({ files: { 'spokes/canary/values.yaml': VALUES_APPEND } });
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant', payload: NAMED }),
    hub,
  );
  await assert.rejects(requests.approve(r.id, hub, approver), /already present/);
  assert.equal(github.prs.length, 0);
  assert.equal((await requests.get(r.id)).status, 'needs-human');
});

test('applyViaIntegrationGrant: server/* is not a filter entry', async () => {
  const { github, requests } = build();
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'integration',
      summary: 'grant',
      payload: { server: 'fireflies', persona: 'main' },
    }),
    hub,
  );
  await assert.rejects(requests.approve(r.id, hub, approver), /not a toolFilter entry/);
  assert.equal(github.prs.length, 0);
});

test('applyViaIntegrationGrant: a filter diff with an extra line opens no PR', async () => {
  const { github, requests } = build({
    planFilterEdit: (text) => ({
      text: text.replace('outlook_whoami', 'outlook_whoami\n# not a grant'),
      added: ['nope'],
      created: false,
    }),
  });
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant', payload: NAMED }),
    hub,
  );
  await assert.rejects(requests.approve(r.id, hub, approver), /extra line/);
  assert.equal(github.prs.length, 0);
  assert.equal((await requests.get(r.id)).status, 'needs-human');
});

test('applyViaIntegrationGrant: releaseId does not select a pin', async () => {
  const releases = {
    config: { sources: { pack: 'org/agent-packs' } },
    async get() {
      throw new Error('release catalog must not be read for a filter grant');
    },
  };
  const { github, requests } = build({ releases });
  const approved = await fileAndApprove(requests, { ...NAMED, releaseId: 'rel-manual' });
  assert.equal(approved.application.mode, 'fleet-pr');
  assert.equal(approved.application.pin, undefined);
  assert.ok(github.prs.some((p) => p.repo === 'org/fleet'));
});

test('in-flight tool-grant still pins after the packs PR merges', async () => {
  const builds = [];
  const release = {
    id: 'rel-main',
    kind: 'pack',
    name: 'tenants/canary',
    version: '0.1.1',
    digest: D1,
    image: `${REG}/packs/tenants/canary@${D1}`,
    provenance: 'trigger-main',
    onMain: true,
    gitSha: 'deadbeef',
    createdAt: '2026-01-01T01:00:00Z',
  };
  const releases = {
    config: { sources: { pack: 'org/agent-packs' }, triggers: { pack: ['pack-trigger-1'] } },
    async get(id) {
      return id === release.id ? release : null;
    },
    async list() {
      return [release];
    },
    async build(body) {
      builds.push(body);
      return { buildId: 'build-1', triggerId: body.trigger, status: 'QUEUED' };
    },
  };
  const { github, requests } = build({ releases });
  const created = await requests.create(
    'canary',
    validateRequestInput({ kind: 'integration', summary: 'grant', payload: NAMED }),
    hub,
  );
  const row = requests.pool.rows.find((r) => r.id === created.id);
  row.status = 'approved';
  row.decidedBy = 'human:a@example.test';
  github.prs.push({
    number: 7,
    repo: 'org/agent-packs',
    state: 'open',
    merged: false,
    labels: ['tool-grant'],
    files: {},
  });
  row.application = {
    mode: 'tool-grant',
    subtype: 'tool-grant',
    server: 'fireflies',
    persona: 'main',
    tools: ['fireflies/get_transcripts'],
    packsRepo: 'org/agent-packs',
    packPath: 'tenants/canary/pack.yaml',
    packVersion: { from: '0.1.0', to: '0.1.1' },
    packsPr: {
      number: 7,
      url: 'https://example.test/pr/7',
      branch: 'request/canary/x',
      merged: false,
    },
    awaiting: 'packs-merge',
  };
  assert.equal(builds.length, 0);
  github.prs[0].merged = true;
  await requests.poll();
  assert.equal(builds.length, 1);
  assert.equal(builds[0].trigger, 'pack-trigger-1');
  const pin = github.prs.find((p) => p.repo === 'org/fleet');
  assert.match(pin.title, /pin\(canary\): tool-grant/);
  assert.deepEqual(pin.labels, ['tool-grant']);
  assertToolGrantPin(VALUES, pin.files['spokes/canary/values.yaml'], release);
  assert.equal((await requests.get(created.id)).status, 'approved');
  pin.merged = true;
  await requests.poll();
  const applied = await requests.get(created.id);
  assert.equal(applied.status, 'applied');
  assert.match(applied.decisionNote, /pin PR #\d+ synced/);
});
