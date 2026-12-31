// Remaining fail-closed branches on token exchange and token verifiers.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorize } from '../src/edge.js';
import {
  createObserverTokenVerifier,
  createPartnerTelemetryTokenVerifier,
  createTokenExchange,
  decodePayload,
} from '../src/exchange.js';

function jwt(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `eyJhbGciOiJub25lIn0.${body}.sig`;
}

test('decodePayload rejects a missing or non-JSON JWT payload', () => {
  assert.throws(
    () => decodePayload('not-a-jwt'),
    (err) => err.code === 'forbidden' && /non-JWT/.test(err.message),
  );
  assert.throws(
    () => decodePayload('aaa.%%% .sig'),
    (err) => err.code === 'forbidden' && /non-JWT/.test(err.message),
  );
});

test('createTokenExchange requires issuer, client, secret, and audience', () => {
  assert.throws(
    () => createTokenExchange({ issuer: 'https://auth.example.test/realms/hub' }),
    /token exchange needs issuer/,
  );
});

test('exchange rejects a token with the wrong audience or no subject', async () => {
  const exchangeWith = (claims) =>
    createTokenExchange({
      issuer: 'https://auth.example.test/realms/hub',
      clientId: 'mcp-axle',
      clientSecret: 'secret',
      audience: 'control-api',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: jwt(claims) }),
      }),
    });

  await assert.rejects(
    () => exchangeWith({ sub: 'sub-1', aud: 'other-api' })('caller-token'),
    (err) => err.code === 'forbidden' && /wrong audience/.test(err.message),
  );
  await assert.rejects(
    () => exchangeWith({ aud: 'control-api' })('caller-token'),
    (err) => err.code === 'forbidden' && /did not preserve the person/.test(err.message),
  );
});

test('authorize rejects observer and partner tokens that fail verification', async () => {
  const observer = `axo_${'a'.repeat(43)}`;
  const partner = `axp_${'b'.repeat(43)}`;
  await assert.rejects(
    () =>
      authorize(observer, {
        verifyObserverToken: async () => ({ principal: {}, controlToken: 'tok' }),
      }),
    (err) => err.code === 'unauthenticated' && /invalid observer token/.test(err.message),
  );
  await assert.rejects(
    () =>
      authorize(partner, {
        verifyPartnerTelemetryToken: async () => null,
      }),
    (err) => err.code === 'unauthenticated' && /invalid partner telemetry token/.test(err.message),
  );
  await assert.rejects(
    () =>
      authorize('caller-token', {
        exchange: async () => ({ principal: { email: 'admin@example.test' }, controlToken: 'api' }),
      }),
    (err) => err.code === 'forbidden' && /did not preserve the person/.test(err.message),
  );
});

test('observer and partner verifiers fail closed on transport and malformed bodies', async () => {
  const observer = createObserverTokenVerifier({
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  await assert.rejects(
    () => observer(`axo_${'c'.repeat(43)}`),
    (err) => err.code === 'unauthenticated' && /unavailable/.test(err.message),
  );

  const partner = createPartnerTelemetryTokenVerifier({
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
    }),
  });
  await assert.rejects(
    () => partner(`axp_${'d'.repeat(43)}`),
    (err) => err.code === 'forbidden' && /verification failed/.test(err.message),
  );

  const malformed = createObserverTokenVerifier({
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ kind: 'observer' }),
    }),
  });
  await assert.rejects(
    () => malformed(`axo_${'e'.repeat(43)}`),
    (err) => err.code === 'forbidden' && /malformed/.test(err.message),
  );
});
