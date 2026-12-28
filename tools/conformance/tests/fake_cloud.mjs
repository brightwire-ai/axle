// Fake cloud for the probe tests: tools/objects/node/fake-storage.js (Cloud Storage + Blob) and one token server that
// answers the GCE metadata endpoint and the Entra token endpoint with the token fake-storage accepts. Prints
// "<gcs endpoint> <blob endpoint template> <metadata token url> <authority host>" and runs until stdin closes.
import { createServer } from 'node:http';

const { fakeStorage } = await import(process.argv[2]);
const TOKEN = 'conformance-fake-token-0123456789';
const s = await fakeStorage({ token: TOKEN });
const srv = createServer((req, res) => {
  let ok = false;
  if (req.method === 'GET' && req.url.startsWith('/computeMetadata/'))
    ok = req.headers['metadata-flavor'] === 'Google';
  if (req.method === 'POST' && /\/oauth2\/v2\.0\/token$/.test(req.url)) ok = true;
  req.resume();
  req.on('end', () => {
    res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' });
    res.end(
      ok ? JSON.stringify({ access_token: TOKEN, expires_in: 3599, token_type: 'Bearer' }) : '{}',
    );
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;
console.log(
  `${s.gcsEndpoint} ${s.blobEndpoint} ${base}/computeMetadata/v1/instance/service-accounts/default/token ${base}`,
);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
