/** AWS SDK clients bind only the resolved tenant credentials and never mix tenants. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeRoute53Client, makeStsClient } from '../aws.js';

const alpha = {
  slug: 'alpha',
  accessKeyId: 'key-alpha',
  secretAccessKey: 'sec-alpha',
  sessionToken: 'sess-alpha',
  region: 'eu-west-1',
};
const beta = {
  slug: 'beta',
  accessKeyId: 'key-beta',
  secretAccessKey: 'sec-beta',
  region: 'us-east-1',
};

test('STS client uses the tenant region, access key, secret, and session token', async () => {
  const client = makeStsClient(alpha);
  const creds = await client.config.credentials();
  assert.equal(await client.config.region(), 'eu-west-1');
  assert.equal(creds.accessKeyId, 'key-alpha');
  assert.equal(creds.secretAccessKey, 'sec-alpha');
  assert.equal(creds.sessionToken, 'sess-alpha');
});

test('Route 53 client uses us-east-1 and only the tenant credentials', async () => {
  const client = makeRoute53Client(alpha);
  const creds = await client.config.credentials();
  assert.equal(await client.config.region(), 'us-east-1');
  assert.equal(creds.accessKeyId, 'key-alpha');
  assert.equal(creds.secretAccessKey, 'sec-alpha');
  assert.equal(creds.sessionToken, 'sess-alpha');
});

test('each tenant client is bound to that tenant key pair only', async () => {
  const stsAlpha = await makeStsClient(alpha).config.credentials();
  const stsBeta = await makeStsClient(beta).config.credentials();
  const r53Alpha = await makeRoute53Client(alpha).config.credentials();
  const r53Beta = await makeRoute53Client(beta).config.credentials();

  assert.equal(stsAlpha.accessKeyId, 'key-alpha');
  assert.equal(stsBeta.accessKeyId, 'key-beta');
  assert.equal(r53Alpha.secretAccessKey, 'sec-alpha');
  assert.equal(r53Beta.secretAccessKey, 'sec-beta');
  assert.equal(stsBeta.sessionToken, undefined);
  assert.notEqual(stsAlpha.accessKeyId, stsBeta.accessKeyId);
  assert.notEqual(stsAlpha.secretAccessKey, stsBeta.secretAccessKey);
});
