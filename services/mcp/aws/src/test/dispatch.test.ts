/** Configured tenant dispatch reports that tenant only and never returns AWS secrets. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../server.js';

test('aws_status uses the resolved tenant and never returns access keys or secrets', async () => {
  const { app } = createApp({
    AWS__ALPHA__AWS_ACCESS_KEY_ID: 'key-alpha',
    AWS__ALPHA__AWS_SECRET_ACCESS_KEY: 'sec-alpha',
    AWS__ALPHA__AWS_ROUTE53_HOSTED_ZONE_ID: 'ZALPHA',
    AWS__BETA__AWS_ACCESS_KEY_ID: 'key-beta',
    AWS__BETA__AWS_SECRET_ACCESS_KEY: 'sec-beta',
    AWS__BETA__AWS_ROUTE53_HOSTED_ZONE_ID: 'ZBETA',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const call = (slug: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': slug,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'aws_status', arguments: {} },
      }),
    });
  try {
    const alpha = await call('alpha');
    assert.equal(alpha.status, 200);
    const alphaText = await alpha.text();
    assert.match(alphaText, /\\"tenant\\":\\"alpha\\"/);
    assert.match(alphaText, /\\"configured\\":true/);
    assert.match(alphaText, /ZALPHA/);
    assert.doesNotMatch(alphaText, /key-alpha|sec-alpha|key-beta|sec-beta|ZBETA/);

    const beta = await call('beta');
    assert.equal(beta.status, 200);
    const betaText = await beta.text();
    assert.match(betaText, /\\"tenant\\":\\"beta\\"/);
    assert.match(betaText, /ZBETA/);
    assert.doesNotMatch(betaText, /key-alpha|sec-alpha|key-beta|sec-beta|ZALPHA/);
  } finally {
    srv.close();
  }
});
