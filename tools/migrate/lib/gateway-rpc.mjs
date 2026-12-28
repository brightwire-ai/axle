#!/usr/bin/env node
// gateway-rpc.mjs <ws-url> <method> [params-json]
// Minimal OpenClaw gateway RPC client (protocol 4, backend client on loopback), same handshake as
// the Axle sidecar (services/sidecar/src/gateway.js). Token from $GATEWAY_TOKEN (never printed).
// Prints the response payload as JSON. Node >= 22 (global WebSocket).
const [url, method, paramsJson] = process.argv.slice(2);
if (!url || !method) {
  console.error('usage: gateway-rpc.mjs <ws-url> <method> [params-json]');
  process.exit(2);
}
const token = process.env.GATEWAY_TOKEN || '';
const params = paramsJson ? JSON.parse(paramsJson) : {};
const ws = new WebSocket(url);
const pending = new Map();
let connected = false;
const timer = setTimeout(() => {
  console.error('timeout');
  process.exit(3);
}, 30000);
function call(m, p) {
  return new Promise((res, rej) => {
    const id = crypto.randomUUID();
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ type: 'req', id, method: m, params: p }));
  });
}
async function connect() {
  if (connected) return;
  connected = true;
  try {
    await call('connect', {
      minProtocol: 4,
      maxProtocol: 4,
      client: {
        id: 'gateway-client',
        mode: 'backend',
        version: 'axle-migrate',
        platform: 'linux',
        displayName: 'axle-migrate-test',
      },
      role: 'operator',
      scopes: ['operator.read'],
      auth: { token },
    });
    const out = await call(method, params);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    process.stdout.write(JSON.stringify(out) + '\n');
    clearTimeout(timer);
    ws.close();
    process.exit(0);
  } catch (e) {
    console.error(String(e.message || e));
    clearTimeout(timer);
    ws.close();
    process.exit(1);
  }
}
ws.onmessage = (m) => {
  let f;
  try {
    f = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString('utf8'));
  } catch {
    return;
  }
  if (f.type === 'event') {
    if (f.event === 'connect.challenge') connect();
    return;
  }
  if (f.type === 'res') {
    const p = pending.get(f.id);
    pending.delete(f.id);
    if (!p) return;
    if (f.ok) p.res(f.payload);
    else p.rej(new Error(f.error?.message || 'rpc error'));
  }
};
ws.onopen = () => setTimeout(connect, 1500);
ws.onerror = () => {
  console.error('websocket error');
  process.exit(1);
};
