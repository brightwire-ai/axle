// D4.3: the spoke hub agent identity is secret-free and has no separate
// credential. Disabled, revoked, unready, and kill-switched identities refuse
// before transport. The hub-agent actor is accepted only for the runner
// SharePoint fetch and an approved site template, in its own tenant.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACTOR,
  auditAttribution,
  checkSpokeAction,
  declareIdentity,
  encodeFetchGrants,
  IDENTITY_LABEL,
  identityFromSpokeValues,
  identityName,
  MEDIA_EXTENSIONS,
  MICROSOFT_AUTH,
  parseFetchGrants,
  personLabel,
  preflight,
  REFUSAL_CODES,
  RUNNER_FETCH_TOOLS,
  SPOKE_ACTIONS,
  stampTurnActor,
  validateTurnStamp,
} from '../src/spoke-broker-identity-contract.js';

const SPOKE = 'tenant-d';
const FETCH = {
  actor: ACTOR,
  action: SPOKE_ACTIONS.FETCH_SHAREPOINT,
  tenant: SPOKE,
  spoke: SPOKE,
  killSwitch: false,
  path: 'site/media/team/photo.png',
  driveId: 'b!drive-acme',
  itemId: 'item-photo',
  fetchSources: ['sharepoint'],
};

function ready(spoke = SPOKE, extra = {}) {
  const declared = declareIdentity(spoke);
  assert.equal(declared.ok, true);
  return { ...declared.value, state: 'ready', killSwitch: false, ...extra };
}

test('each spoke has one hub-agent identity labeled Hub agent', () => {
  assert.equal(identityName('brightwire'), 'hub-agent-brightwire');
  assert.equal(identityName(SPOKE), 'hub-agent-tenant-d');
  assert.equal(identityName('Hub'), null);
  const declared = declareIdentity(SPOKE);
  assert.equal(declared.ok, true);
  assert.equal(declared.value.name, 'hub-agent-tenant-d');
  assert.equal(declared.value.label, IDENTITY_LABEL);
  assert.equal(declared.value.label, 'Hub agent');
  assert.equal(declared.value.state, 'declared');
  assert.equal(declared.value.killSwitch, true);
  assert.equal('custody' in declared.value, false);
  assert.equal(JSON.stringify(declared.value).includes('broker'), false);
});

test('a declared identity is not ready and refuses before transport', () => {
  const declared = declareIdentity(SPOKE).value;
  const out = preflight(declared);
  assert.equal(out.ok, false);
  assert.equal(out.code, REFUSAL_CODES.NOT_READY);
});

test('a commissioned identity with the kill switch off may proceed', () => {
  const out = preflight(ready());
  assert.equal(out.ok, true);
  assert.equal(out.value.name, 'hub-agent-tenant-d');
  assert.equal(out.value.state, 'ready');
  assert.equal(out.value.killSwitch, false);
});

test('disabled and revoked refuse before the kill switch', () => {
  assert.equal(
    preflight(ready(SPOKE, { state: 'revoked', killSwitch: false })).code,
    REFUSAL_CODES.REVOKED,
  );
  assert.equal(
    preflight(ready(SPOKE, { state: 'disabled', killSwitch: false })).code,
    REFUSAL_CODES.DISABLED,
  );
  assert.equal(
    preflight(ready(SPOKE, { state: 'revoked', killSwitch: true })).code,
    REFUSAL_CODES.REVOKED,
  );
  assert.equal(preflight(ready(), { killSwitch: true }).code, REFUSAL_CODES.KILL_SWITCH);
  assert.equal(preflight(ready(SPOKE, { killSwitch: true })).code, REFUSAL_CODES.KILL_SWITCH);
});

test('a missing identity refuses not_ready', () => {
  assert.equal(preflight(null).code, REFUSAL_CODES.NOT_READY);
  assert.equal(preflight(undefined).code, REFUSAL_CODES.NOT_READY);
});

test('secret-shaped fields and a leftover custody field refuse', () => {
  const record = ready();
  assert.equal(preflight({ ...record, token: 'x' }).code, REFUSAL_CODES.SECRET_FIELD);
  assert.equal(
    preflight({ ...record, nested: { password: 'x' } }).code,
    REFUSAL_CODES.SECRET_FIELD,
  );
  assert.equal(preflight({ ...record, custody: 'broker-only' }).code, REFUSAL_CODES.INVALID_SCHEMA);
  assert.equal(preflight({ ...record, label: 'Hub admin' }).code, REFUSAL_CODES.INVALID_SCHEMA);
  assert.equal(preflight({ ...record, name: 'admin' }).code, REFUSAL_CODES.INVALID_SCHEMA);
});

test('audit string names the calling hub agent and the person', () => {
  const out = auditAttribution({ hubAgent: 'carlos', person: 'casey' });
  assert.equal(out.ok, true);
  assert.equal(out.value, 'Hub agent (Carlos) for Casey');
  assert.equal(
    auditAttribution({ hubAgent: 'assistant', person: 'Alex Example' }).value,
    'Hub agent (Assistant) for Alex Example',
  );
  assert.equal(
    auditAttribution({ hubAgent: 'admin', person: 'Casey' }).code,
    REFUSAL_CODES.INVALID_SCHEMA,
  );
  assert.equal(
    auditAttribution({ hubAgent: 'hub-admin', person: 'Casey' }).code,
    REFUSAL_CODES.INVALID_SCHEMA,
  );
});

test('personLabel keeps a display name and drops the email domain', () => {
  assert.equal(personLabel('Casey@Example.test'), 'Casey');
  assert.equal(personLabel('alex.example@example.test'), 'Alex Example');
  assert.equal(personLabel('not-an-email'), null);
  assert.equal(JSON.stringify(personLabel('Casey@Example.test')).includes('@'), false);
});

test('a turn stamp carries the identity, the caller, and the person', () => {
  const stamp = stampTurnActor({ spoke: SPOKE, hubAgent: 'carlos', person: 'Casey' });
  assert.equal(stamp.ok, true);
  assert.equal(stamp.value.actor, ACTOR);
  assert.equal(stamp.value.identity, 'hub-agent-tenant-d');
  assert.equal(stamp.value.audit, 'Hub agent (Carlos) for Casey');
  assert.equal(stamp.value.tenant, SPOKE);
  assert.equal(validateTurnStamp(stamp.value).ok, true);
  assert.equal(
    validateTurnStamp({ ...stamp.value, audit: 'Hub agent (Admin) for Casey' }).code,
    REFUSAL_CODES.INVALID_SCHEMA,
  );
  assert.equal(validateTurnStamp({ ...stamp.value, apiKey: 'x' }).code, REFUSAL_CODES.SECRET_FIELD);
});

test('the runner SharePoint fetch is the allowlisted action, app-only, own tenant', () => {
  const ok = checkSpokeAction(FETCH);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.microsoftAuth, MICROSOFT_AUTH);
  assert.equal(ok.value.microsoftAuth, 'app-only');
  assert.equal(ok.value.action, 'runner_fetch_sharepoint');
  assert.equal(ok.value.path, 'site/media/team/photo.png');
  assert.equal(ok.value.driveId, 'b!drive-acme');
  assert.equal(ok.value.itemId, 'item-photo');
  assert.equal(SPOKE_ACTIONS.FETCH_SHAREPOINT, 'runner_fetch_sharepoint');
  assert.deepEqual(RUNNER_FETCH_TOOLS, [
    'sharepoint_list_sites',
    'sharepoint_list_drives',
    'sharepoint_download_file',
  ]);
  for (const tool of ['sharepoint_list_sites', 'sharepoint_list_drives']) {
    const read = checkSpokeAction({
      actor: ACTOR,
      action: tool,
      tenant: SPOKE,
      spoke: SPOKE,
      killSwitch: false,
    });
    assert.equal(read.ok, true, tool);
    assert.equal(read.value.microsoftAuth, 'app-only');
    assert.equal(read.value.scope, 'metadata');
  }
  const download = checkSpokeAction({ ...FETCH, action: 'sharepoint_download_file' });
  assert.equal(download.ok, true);
  assert.equal(download.value.path, 'site/media/team/photo.png');
  assert.equal(download.value.driveId, 'b!drive-acme');
  const unnamed = checkSpokeAction({
    actor: ACTOR,
    action: 'sharepoint_download_file',
    tenant: SPOKE,
    spoke: SPOKE,
    killSwitch: false,
  });
  assert.equal(unnamed.code, REFUSAL_CODES.FILE_REFUSED);
  const header = encodeFetchGrants([
    { path: FETCH.path, driveId: FETCH.driveId, itemId: FETCH.itemId },
  ]);
  assert.deepEqual(parseFetchGrants(header), [
    { driveId: 'b!drive-acme', itemId: 'item-photo', path: 'site/media/team/photo.png' },
  ]);
  assert.equal(
    encodeFetchGrants([
      { path: 'site/media/notes.docx', driveId: FETCH.driveId, itemId: FETCH.itemId },
    ]),
    null,
  );
  assert.equal(
    encodeFetchGrants([
      { path: 'site/media/logo.svg', driveId: FETCH.driveId, itemId: FETCH.itemId },
    ]),
    null,
  );
  assert.equal(
    parseFetchGrants(
      JSON.stringify([
        { drive_id: 'https://contoso.sharepoint.com/x', item_id: 'item-photo', path: FETCH.path },
      ]),
    ),
    null,
  );
  assert.ok(
    MEDIA_EXTENSIONS.includes('png') &&
      !MEDIA_EXTENSIONS.includes('svg') &&
      !MEDIA_EXTENSIONS.includes('docx'),
  );
  const site = checkSpokeAction({
    actor: { kind: ACTOR, actor: ACTOR },
    action: SPOKE_ACTIONS.CREATE_SITE,
    tenant: SPOKE,
    spoke: SPOKE,
    killSwitch: false,
    template: 'group',
    approvedTemplates: ['group'],
  });
  assert.equal(site.ok, true);
});

test('a kill switch, another tenant, a url, and anything off the runner path refuse', () => {
  assert.equal(checkSpokeAction({ ...FETCH, killSwitch: true }).code, REFUSAL_CODES.KILL_SWITCH);
  assert.equal(
    checkSpokeAction({ ...FETCH, tenant: 'brightwire' }).code,
    REFUSAL_CODES.TENANT_MISMATCH,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, action: 'sharepoint_fetch_named_file' }).code,
    REFUSAL_CODES.ACTION_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, action: 'sharepoint_delete_site' }).code,
    REFUSAL_CODES.ACTION_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, action: 'teams_list_messages' }).code,
    REFUSAL_CODES.ACTION_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, actor: '00000000-0000-0000-0000-0000000000a1' }).code,
    REFUSAL_CODES.ACTOR_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, path: 'site/media/../secrets.env' }).code,
    REFUSAL_CODES.FILE_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, path: 'wiki/photo.png' }).code,
    REFUSAL_CODES.FILE_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, path: 'site/media/notes.docx' }).code,
    REFUSAL_CODES.FILE_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, path: 'site/media/logo.svg' }).code,
    REFUSAL_CODES.FILE_REFUSED,
  );
  assert.equal(
    checkSpokeAction({ ...FETCH, driveId: 'https://contoso.sharepoint.com/:i:/s/x' }).code,
    REFUSAL_CODES.FILE_REFUSED,
  );
  assert.equal(checkSpokeAction({ ...FETCH, fetchSources: [] }).code, REFUSAL_CODES.ACTION_REFUSED);
  assert.equal(
    checkSpokeAction({ ...FETCH, fetchSources: undefined }).code,
    REFUSAL_CODES.ACTION_REFUSED,
  );
  assert.match(
    checkSpokeAction({ ...FETCH, fetchSources: ['https'] }).detail,
    /fetchSources does not include sharepoint/,
  );
  assert.equal(
    checkSpokeAction({
      actor: ACTOR,
      action: SPOKE_ACTIONS.CREATE_SITE,
      tenant: SPOKE,
      spoke: SPOKE,
      killSwitch: false,
      template: 'sts',
      approvedTemplates: ['group'],
    }).code,
    REFUSAL_CODES.TEMPLATE_REFUSED,
  );
});

test('fleet values declare state and the kill switch and nothing else', () => {
  const missing = identityFromSpokeValues({}, SPOKE);
  assert.equal(missing.code, REFUSAL_CODES.NOT_READY);
  const readyDoc = identityFromSpokeValues(
    { hubAgentIdentity: { state: 'ready', killSwitch: false } },
    'brightwire',
  );
  assert.equal(readyDoc.ok, true);
  assert.equal(readyDoc.value.name, 'hub-agent-brightwire');
  assert.equal('custody' in readyDoc.value, false);
  assert.equal(
    identityFromSpokeValues({ hubAgentIdentity: { state: 'revoked', killSwitch: false } }, SPOKE)
      .code,
    REFUSAL_CODES.REVOKED,
  );
  assert.equal(
    identityFromSpokeValues(
      { hubAgentIdentity: { state: 'ready', killSwitch: false, token: 'x' } },
      SPOKE,
    ).code,
    REFUSAL_CODES.SECRET_FIELD,
  );
  assert.equal(
    identityFromSpokeValues(
      { hubAgentIdentity: { state: 'ready', killSwitch: false, clientSecret: 'x' } },
      SPOKE,
    ).code,
    REFUSAL_CODES.SECRET_FIELD,
  );
  assert.equal(
    identityFromSpokeValues(
      { hubAgentIdentity: { state: 'ready', killSwitch: false, custody: 'broker-only' } },
      SPOKE,
    ).code,
    REFUSAL_CODES.INVALID_SCHEMA,
  );
});
