import assert from 'node:assert/strict';
import test from 'node:test';
import { emailTurnBindings, loadEmailTurnConfig, registerEmailTurn } from '../src/email-turn.js';
import { Router } from '../src/http.js';

const slug = 'example';
const mailboxId = '35620624-149b-4821-b5be-5ffc3ef25ba9';
const actor = { kind: 'email-forwarder', objectId: '03559b89-9118-4703-9e56-ce63e43b6fd2' };
const principal = {
  kind: 'service-account',
  binding: 'hub',
  client: 'inbox-worker',
  issuer: 'https://sso.example.test/hub',
};
const profile = { mailboxId, issuer: principal.issuer, client: principal.client };
const body = {
  mailboxId,
  actor,
  inboundId: 'message-1',
  conversationId: 'thread-1',
  message: 'Synthetic instruction.',
};

function fixture() {
  const router = new Router();
  const captured = [];
  const tenants = { mustExist: async () => ({ status: 'active' }) };
  const enqueue = async (...args) => {
    captured.push(args);
    return { created: true, status: 'queued' };
  };
  registerEmailTurn(router, {
    bindings: emailTurnBindings(JSON.stringify({ [slug]: profile })),
    consumerBound: true,
    tenants,
    enqueue,
  });
  const send = (input = body, identity = principal, tenant = slug) => {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const { route, params } = router.match('POST', '/api/tenants/' + tenant + '/email-turn');
    return route.handlers[0]({ principal: identity, params, body: input });
  };
  return { send, captured, tenants };
}

test('disabled by default; duplicate mailbox assignment fails configuration', () => {
  const router = new Router();
  registerEmailTurn(router, { bindings: emailTurnBindings('') });
  assert.equal(router.match('POST', '/api/tenants/example/email-turn').route, null);
  registerEmailTurn(router, {
    bindings: emailTurnBindings(JSON.stringify({ [slug]: profile })),
    consumerBound: false,
    enqueue: () => {
      throw new Error('enqueued');
    },
  });
  assert.equal(router.match('POST', '/api/tenants/example/email-turn').route, null);
  assert.throws(
    () => emailTurnBindings(JSON.stringify({ first: profile, second: profile })),
    /assigned twice/,
  );
});

test('invalid email-turn configuration disables intake instead of throwing', () => {
  const rawBindings = JSON.stringify({ [slug]: profile });
  for (const env of [
    { EMAIL_TURN_BINDINGS: '{', EMAIL_TURN_CONSUMER: 'sidecar' },
    { EMAIL_TURN_BINDINGS: '[]', EMAIL_TURN_CONSUMER: 'sidecar' },
    { EMAIL_TURN_BINDINGS: 'null', EMAIL_TURN_CONSUMER: 'sidecar' },
    {
      EMAIL_TURN_BINDINGS: JSON.stringify({
        [slug]: {
          mailboxId: 'not-a-guid',
          client: 'inbox-worker',
          issuer: 'https://sso.example.test/hub',
        },
      }),
      EMAIL_TURN_CONSUMER: 'sidecar',
    },
    { EMAIL_TURN_BINDINGS: rawBindings, EMAIL_TURN_CONSUMER: 'yes' },
  ]) {
    const loaded = loadEmailTurnConfig(env);
    assert.equal(loaded.consumerBound, false);
    assert.equal(loaded.bindings.size, 0);
    assert.equal(typeof loaded.error, 'string');
    assert.doesNotMatch(loaded.error, /not-a-guid|inbox-worker|sso\.example/);
  }
  const off = loadEmailTurnConfig({});
  assert.equal(off.error, null);
  assert.equal(off.consumerBound, false);
  assert.equal(off.bindings.size, 0);
  const unbound = loadEmailTurnConfig({ EMAIL_TURN_BINDINGS: rawBindings });
  assert.equal(unbound.error, null);
  assert.equal(unbound.consumerBound, false);
  assert.equal(unbound.receiverBindings, 1);
  assert.equal(unbound.bindings.size, 0);
  const ready = loadEmailTurnConfig({
    EMAIL_TURN_BINDINGS: rawBindings,
    EMAIL_TURN_CONSUMER: 'sidecar',
  });
  assert.equal(ready.error, null);
  assert.equal(ready.consumerBound, true);
  assert.equal(ready.bindings.get(slug).mailboxId, mailboxId);
});

test('only the bound service, issuer, spoke and mailbox are admitted', async () => {
  const { send, captured } = fixture();
  for (const changes of [
    { kind: 'human' },
    { kind: 'hub' },
    { kind: 'tenant' },
    { client: 'other' },
    { binding: 'tenant:example' },
    { issuer: 'https://other.test' },
  ]) {
    await assert.rejects(send(body, { ...principal, ...changes }), { status: 403 });
  }
  await assert.rejects(send(body, principal, 'other'), { status: 403 });
  await assert.rejects(send({ ...body, mailboxId: actor.objectId }), { status: 403 });
  assert.equal(captured.length, 0);
});

test('messages, client-controlled authority, actors and archived spokes checked before enqueue', async () => {
  const { send, captured, tenants } = fixture();
  for (const changes of [
    { sessionKey: 'x' },
    { actor: { kind: 'other', objectId: actor.objectId } },
    { actor: { ...actor, admin: true } },
    { message: 'x'.repeat(32769) },
    { timeoutSeconds: 900 },
  ]) {
    await assert.rejects(send({ ...body, ...changes }), { status: 400 });
  }
  tenants.mustExist = async () => ({ status: 'decommissioned' });
  await assert.rejects(send(), { status: 409 });
  assert.equal(captured.length, 0);
});

test('one stable id per inbound and one agent session per conversation and actor', async () => {
  const { send, captured } = fixture();
  const first = await send();
  assert.equal(first.status, 202);
  assert.deepEqual(first.body, { id: captured[0][1], status: 'queued' });
  await send({ ...body });
  await send({ ...body, inboundId: 'message-2' });
  await send({ ...body, inboundId: 'message-3', actor: { ...actor, objectId: mailboxId } });
  assert.equal(captured[0][1], captured[1][1]);
  assert.notEqual(captured[0][1], captured[2][1]);
  const [slugSeen, , turn, requester] = captured[0];
  assert.equal(slugSeen, slug);
  assert.equal(requester, 'service-account:inbox-worker');
  assert.equal(turn.agent, 'main');
  assert.equal(turn.deliver, false);
  assert.deepEqual(turn.actor, actor);
  assert.equal(turn.message, body.message);
  assert.match(turn.sessionKey, /^email:example:[a-f0-9]{64}$/);
  assert.equal(turn.sessionKey, captured[2][2].sessionKey);
  assert.notEqual(turn.sessionKey, captured[3][2].sessionKey);
});
