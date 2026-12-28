'use strict';
/**
 * P4b — per-user model ceiling (decideUserModelPin) pure unit tests.
 * Run: node --test test/user-model-pin.test.js
 */
// biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const modPath = path.join(__dirname, '..', 'dist', 'index.js');

const PREV_MODE = process.env.SPEND_FRICTION_USER_MODEL_PIN;
const PREV_PIN = process.env.SPEND_FRICTION_PIN_MODEL;
const PREV_TOKEN = process.env.PREPAID_ADMIN_TOKEN;

delete process.env.SPEND_FRICTION_USER_MODEL_PIN;
delete process.env.SPEND_FRICTION_PIN_MODEL;

const plugin = require(modPath);
const I = plugin._internal;

function restoreEnv() {
  if (PREV_MODE === undefined) delete process.env.SPEND_FRICTION_USER_MODEL_PIN;
  else process.env.SPEND_FRICTION_USER_MODEL_PIN = PREV_MODE;
  if (PREV_PIN === undefined) delete process.env.SPEND_FRICTION_PIN_MODEL;
  else process.env.SPEND_FRICTION_PIN_MODEL = PREV_PIN;
  if (PREV_TOKEN === undefined) delete process.env.PREPAID_ADMIN_TOKEN;
  else process.env.PREPAID_ADMIN_TOKEN = PREV_TOKEN;
}

const pinWorthyDirective = {
  subjectId: 'mm:user1',
  stage: 'downshift',
  shouldPin: true,
  wouldApply: true,
  aliasPin: 'Auto-economy',
  ladder: ['Auto-economy', 'deepseek-v4-pro'],
};

after(() => {
  restoreEnv();
  try {
    I.resetUserDirectivesCache();
  } catch (_) {}
});

beforeEach(() => {
  delete process.env.SPEND_FRICTION_USER_MODEL_PIN;
  delete process.env.SPEND_FRICTION_PIN_MODEL;
  try {
    I.resetUserDirectivesCache();
  } catch (_) {}
});

describe('resolveUserModelPinMode', () => {
  it('defaults to audit when unset', () => {
    assert.equal(I.resolveUserModelPinMode({}), 'audit');
    assert.equal(I.resolveUserModelPinMode({ SPEND_FRICTION_USER_MODEL_PIN: '' }), 'audit');
  });

  it('parses off / enforce / audit', () => {
    assert.equal(I.resolveUserModelPinMode({ SPEND_FRICTION_USER_MODEL_PIN: 'off' }), 'off');
    assert.equal(
      I.resolveUserModelPinMode({ SPEND_FRICTION_USER_MODEL_PIN: 'ENFORCE' }),
      'enforce',
    );
    assert.equal(I.resolveUserModelPinMode({ SPEND_FRICTION_USER_MODEL_PIN: 'audit' }), 'audit');
  });
});

describe('decideUserModelPin (pure)', () => {
  it('off → none', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [pinWorthyDirective],
      mode: 'off',
    });
    assert.equal(d.action, 'none');
  });

  it('audit pinWorthy → would_pin', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [pinWorthyDirective],
      mode: 'audit',
      now: Date.now(),
    });
    assert.equal(d.action, 'would_pin');
    assert.equal(d.targetModel, 'Auto-economy');
    assert.equal(d.subjectId, 'mm:user1');
    assert.equal(d.stage, 'downshift');
  });

  it('enforce pinWorthy → pin', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [pinWorthyDirective],
      mode: 'enforce',
    });
    assert.equal(d.action, 'pin');
    assert.equal(d.targetModel, 'Auto-economy');
    assert.equal(d.subjectId, 'mm:user1');
  });

  it('non-matching tag → none', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:other',
      directives: [pinWorthyDirective],
      mode: 'enforce',
    });
    assert.equal(d.action, 'none');
  });

  it('pinWorthy via stage only (approve) without shouldPin flags', () => {
    const d = I.decideUserModelPin({
      identityTag: 'kc:sub-1',
      directives: [
        {
          subjectId: 'kc:sub-1',
          stage: 'approve',
          shouldPin: false,
          wouldApply: false,
          ladder: ['Auto-economy'],
        },
      ],
      mode: 'audit',
    });
    assert.equal(d.action, 'would_pin');
    assert.equal(d.targetModel, 'Auto-economy');
    assert.equal(d.stage, 'approve');
  });

  it('observe stage not pinWorthy → none', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [
        {
          subjectId: 'mm:user1',
          stage: 'observe',
          shouldPin: false,
          wouldApply: false,
          aliasPin: 'Auto-economy',
        },
      ],
      mode: 'enforce',
    });
    assert.equal(d.action, 'none');
  });

  it('uses ladder[0] when aliasPin missing', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [
        {
          subjectId: 'mm:user1',
          stage: 'suspend',
          shouldPin: true,
          ladder: ['deepseek-v4-pro', 'Auto-economy'],
        },
      ],
      mode: 'enforce',
    });
    assert.equal(d.action, 'pin');
    assert.equal(d.targetModel, 'deepseek-v4-pro');
  });

  it('falls back to SPEND_FRICTION_PIN_MODEL then Auto-economy', () => {
    const d1 = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [{ subjectId: 'mm:user1', stage: 'downshift', shouldPin: true }],
      mode: 'enforce',
      env: { SPEND_FRICTION_PIN_MODEL: 'Auto-budget' },
    });
    assert.equal(d1.targetModel, 'Auto-budget');

    const d2 = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [{ subjectId: 'mm:user1', stage: 'downshift', shouldPin: true }],
      mode: 'enforce',
      env: {},
    });
    assert.equal(d2.targetModel, 'Auto-economy');
  });

  it('accepts nested compact directive shape from /users', () => {
    const d = I.decideUserModelPin({
      identityTag: 'mm:user1',
      directives: [
        {
          subjectId: 'mm:user1',
          directive: {
            stage: 'downshift',
            shouldPin: true,
            wouldApply: true,
            aliasPin: { effectiveAlias: 'Auto-economy', litellmPrimary: 'litellm/Auto-economy' },
          },
        },
      ],
      mode: 'audit',
    });
    assert.equal(d.action, 'would_pin');
    assert.equal(d.targetModel, 'Auto-economy');
  });

  it('never throws on bad input', () => {
    assert.equal(I.decideUserModelPin(undefined).action, 'none');
    assert.equal(I.decideUserModelPin({ identityTag: null, directives: null }).action, 'none');
    assert.equal(
      I.decideUserModelPin({ identityTag: 'mm:x', directives: [null, 1, 'x'], mode: 'enforce' })
        .action,
      'none',
    );
  });

  it('agent tags are not pin targets', () => {
    const d = I.decideUserModelPin({
      identityTag: 'agent:cron',
      directives: [{ subjectId: 'agent:cron', stage: 'downshift', shouldPin: true }],
      mode: 'enforce',
    });
    assert.equal(d.action, 'none');
  });
});

describe('injectUserIntoBody model pin (enforce path)', () => {
  it('rewrites model when modelPin provided and body has model', () => {
    const body = JSON.stringify({ model: 'gpt-premium', messages: [] });
    const out = I.injectUserIntoBody(body, 'mm:user1', 'mattermost', null, 'Auto-economy');
    const obj = JSON.parse(out);
    assert.equal(obj.model, 'Auto-economy');
    assert.equal(obj.user, 'mm:user1');
    assert.equal(obj.litellm_metadata.bw_user_model_pin, 'Auto-economy');
  });

  it('does not invent model field when absent', () => {
    const body = JSON.stringify({ messages: [] });
    const out = I.injectUserIntoBody(body, 'mm:user1', 'mattermost', null, 'Auto-economy');
    const obj = JSON.parse(out);
    assert.equal(obj.model, undefined);
    assert.equal(obj.user, 'mm:user1');
  });
});

describe('fetchUserDirectives fail-open', () => {
  it('returns [] when PREPAID_ADMIN_TOKEN missing', async () => {
    delete process.env.PREPAID_ADMIN_TOKEN;
    I.resetUserDirectivesCache();
    const list = await I.fetchUserDirectives('hub');
    assert.deepEqual(list, []);
  });
});
