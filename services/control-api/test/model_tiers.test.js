import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RUN_TURN_AGENT_CHAIN } from '../src/directives.js';
import {
  assertNoOptIn,
  guardOptIn,
  harnessClaim,
  MAX_TIER_MODEL,
  MODEL_TIERS,
  parseCardModelTier,
} from '../src/model-tiers.js';

const STATE = (body, lang = 'json') =>
  `## STATE\n\`\`\`${lang}\n${body}\n\`\`\`\n\n## BRIEF\nWrite the release note for the card.\n`;

test('the control-api and sidecar copies of the tier registry match', () => {
  const here = readFileSync(new URL('../src/model-tiers.js', import.meta.url), 'utf8');
  const there = readFileSync(new URL('../../sidecar/src/model-tiers.js', import.meta.url), 'utf8');
  assert.equal(here, there);
});

test('parse: a selected max tier, a yaml card, and case folding', () => {
  const json = parseCardModelTier(
    STATE(JSON.stringify({ schema: 'card-state.v1', model_tier: 'max' })),
  );
  assert.equal(json.outcome, 'selected');
  assert.equal(json.tier, 'max');
  assert.equal(json.model, MAX_TIER_MODEL);
  assert.equal(json.harnessModel, 'max');
  assert.deepEqual(json.chain, [
    'litellm/gpt-6-astra-xhigh',
    'litellm/claude-fable-5',
    'litellm/claude-opus-5-max',
  ]);
  const yaml = parseCardModelTier(STATE('schema: card-state.v1\nmodel_tier: "Max"\n', 'yaml'));
  assert.equal(yaml.outcome, 'selected');
  assert.equal(yaml.tier, 'max');
});

test('parse: absent keeps the seat chain; invalid and unknown values carry a visible message', () => {
  assert.equal(parseCardModelTier('## BRIEF\nno state\n').outcome, 'absent');
  assert.equal(
    parseCardModelTier(STATE(JSON.stringify({ schema: 'card-state.v1' }))).outcome,
    'absent',
  );
  assert.equal(parseCardModelTier(STATE(JSON.stringify({ model_tier: null }))).outcome, 'absent');
  assert.equal(parseCardModelTier(STATE(JSON.stringify({ model_tier: '' }))).outcome, 'absent');
  assert.equal(parseCardModelTier(STATE('model_tier:\n', 'yaml')).outcome, 'absent');
  const numeric = parseCardModelTier(STATE(JSON.stringify({ model_tier: 1 })));
  assert.equal(numeric.outcome, 'invalid');
  assert.equal(numeric.tier, null);
  assert.match(
    numeric.message,
    /model_tier 1 is not a tier; known tiers: plan, review, coding, max/,
  );
  const phrase = parseCardModelTier(STATE('model_tier: max please\n', 'yaml'));
  assert.equal(phrase.outcome, 'invalid');
  assert.match(phrase.message, /model_tier "max please" is not a tier/);
  const unknown = parseCardModelTier(STATE(JSON.stringify({ model_tier: 'banana' })));
  assert.equal(unknown.outcome, 'unknown');
  assert.match(unknown.message, /unknown model_tier "banana"/);
  assert.match(unknown.message, /plan, review, coding, max/);
  assert.equal(
    parseCardModelTier(STATE(JSON.stringify({ model_tier: 'premium' }))).outcome,
    'unknown',
  );
});

test('opt-in guard: max is explicit only and is not on an automatic chain', () => {
  assert.throws(() => guardOptIn('max'), /opt-in/);
  assert.equal(guardOptIn('max', { explicit: true }).sessionModel, MAX_TIER_MODEL);
  assert.equal(guardOptIn('plan').billing, 'subscription');
  assert.throws(() => guardOptIn('astra'), /unknown model tier/);
  assertNoOptIn(RUN_TURN_AGENT_CHAIN, 'run-turn');
  assertNoOptIn(MODEL_TIERS.plan.chain, 'plan');
  assertNoOptIn(MODEL_TIERS.review.chain, 'review');
  assertNoOptIn(MODEL_TIERS.coding.chain, 'coding');
  assertNoOptIn(['litellm/default', 'xai/grok-4.7', 'openai/gpt-5.6-sol'], 'seat chain');
  assert.throws(
    () => assertNoOptIn(['litellm/default', MAX_TIER_MODEL], 'default'),
    /opt-in model litellm\/max/,
  );
  assert.throws(() => assertNoOptIn(['litellm/gpt-6-astra-xhigh'], 'fallback'), /opt-in/);
  const claim = harnessClaim('max');
  assert.equal(claim.model, 'max');
  assert.deepEqual(claim.models, ['max', 'claude-fable-5', 'claude-opus-5-max']);
  assert.deepEqual(claim.tags, ['tier:max']);
  assert.equal(harnessClaim('plan'), null);
  assert.equal(harnessClaim('coding'), null);
  assert.equal(harnessClaim('review').model, 'reviewer');
});
