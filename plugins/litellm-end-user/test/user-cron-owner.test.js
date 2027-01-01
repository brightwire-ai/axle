'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('../dist/index.js');
const I = mod._internal;

const OWNER = 'msteams:00000000-0000-0000-0000-0000000000a1';
const USER_JOB = 'user-abcd1234-standup-mydbf9k9';

function withStateDir(fn) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leu-user-cron-'));
  I.setStateDir(stateDir);
  try {
    return fn(stateDir);
  } finally {
    I.setStateDir(path.join(os.homedir(), '.openclaw', 'state', 'litellm-end-user'));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

function writeOwnerRecord(stateDir, name, ownerTag) {
  const dir = path.join(stateDir, 'user-cron-owners');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, name + '.json'),
    JSON.stringify({ name, ownerTag, channel: 'msteams' }),
    'utf8',
  );
}

test('resolveIdentity: a user job run resolves to the owner tag', () => {
  withStateDir((stateDir) => {
    writeOwnerRecord(stateDir, USER_JOB, OWNER);
    const sessionKey = 'agent:main:cron:' + USER_JOB + ':run:1';
    const result = I.resolveIdentity({ sessionKey }, {});
    assert.equal(result.tag, OWNER);
    assert.equal(result.surface, 'cron');
    assert.equal(result.job, 'job:' + USER_JOB);
  });
});

test('resolveIdentity: a pack job still resolves to the seat tag', () => {
  withStateDir((stateDir) => {
    writeOwnerRecord(stateDir, USER_JOB, OWNER);
    const sessionKey = 'agent:mateo-reliability:cron:axle.hub.fleet-health:run:1';
    const result = I.resolveIdentity({ sessionKey }, {});
    assert.equal(result.tag, 'agent:mateo-reliability');
    assert.equal(result.surface, 'cron');
    assert.equal(result.job, 'job:axle.hub.fleet-health');
  });
});
