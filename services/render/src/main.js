// render-api entrypoint: configuration from the environment (charts/axle-hub render.*), then listen.
// Exit 2 on missing configuration so a misconfigured pod crash-loops visibly instead of serving.

import { readFileSync } from 'node:fs';
import { createAuditLog } from './audit.js';
import { loadPublicKeys, RenderAuth } from './auth.js';
import { DrawioEngine } from './drawio.js';
import { GotenbergClient, HtmlEngine } from './html.js';
import { BrowserHost, MermaidEngine } from './mermaid.js';
import { FairScheduler } from './scheduler.js';
import { createRenderServer } from './server.js';
import { MAX_PREVIEW_PAGES } from './validate.js';

const env = process.env;
const int = (name, fallback, lo = 0) => {
  const n = Number(env[name]);
  return Number.isInteger(n) && n >= lo ? n : fallback;
};

function fatal(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const keyFile = env.RENDER_JWT_PUBLIC_KEYS_FILE;
if (!keyFile)
  fatal('RENDER_JWT_PUBLIC_KEYS_FILE is required (the Control API tenant JWT public key, PEM)');
let keys;
try {
  keys = loadPublicKeys(readFileSync(keyFile, 'utf8'));
} catch (err) {
  fatal(`RENDER_JWT_PUBLIC_KEYS_FILE: ${err.message}`);
}

const [{ default: puppeteer }, { renderMermaid }] = await Promise.all([
  import('puppeteer'),
  import('@mermaid-js/mermaid-cli'),
]);
const installed = (pkg) => {
  try {
    return JSON.parse(
      readFileSync(new URL(`../node_modules/${pkg}/package.json`, import.meta.url), 'utf8'),
    ).version;
  } catch {
    return 'unknown';
  }
};
const versions = {
  mermaid: installed('mermaid'),
  mermaidCli: installed('@mermaid-js/mermaid-cli'),
};

const host = new BrowserHost({
  launch: (opts) => puppeteer.launch(opts),
  executablePath: env.CHROMIUM_PATH || '/usr/bin/chromium',
  maxUses: int('RENDER_BROWSER_MAX_USES', 200, 1),
});
const gotenberg = new GotenbergClient({
  url: env.GOTENBERG_URL || 'http://127.0.0.1:3000',
  timeoutMs: int('RENDER_HTML_TIMEOUT_MS', 60_000, 5000),
});
const maxPreviewPages = Math.min(
  MAX_PREVIEW_PAGES,
  int('RENDER_PREVIEW_MAX_PAGES', MAX_PREVIEW_PAGES, 0),
);

const server = createRenderServer({
  auth: new RenderAuth({
    keys,
    agentMaxSeconds: int('RENDER_AGENT_TOKEN_MAX_SECONDS', 600, 60),
    moduleMaxSeconds: int('RENDER_MODULE_TOKEN_MAX_DAYS', 90, 1) * 86_400,
  }),
  scheduler: new FairScheduler({
    concurrency: int('RENDER_CONCURRENCY', 2, 1),
    perTenant: int('RENDER_TENANT_CONCURRENCY', 1, 1),
    reserveInteractive: int('RENDER_RESERVE_INTERACTIVE', 1, 0),
    queueMax: int('RENDER_QUEUE_MAX', 32, 1),
    perTenantQueueMax: int('RENDER_TENANT_QUEUE_MAX', 8, 1),
    maxWaitMs: int('RENDER_QUEUE_WAIT_MS', 30_000, 1000),
  }),
  mermaid: new MermaidEngine({
    host,
    renderMermaid,
    timeoutMs: int('RENDER_MERMAID_TIMEOUT_MS', 30_000, 5000),
    versions,
  }),
  drawio: new DrawioEngine({
    host,
    timeoutMs: int('RENDER_DRAWIO_TIMEOUT_MS', 30_000, 5000),
  }),
  html: new HtmlEngine({ gotenberg }),
  audit: createAuditLog(),
  maxPreviewPages,
  ready: async () => {
    if (env.RENDER_HTML_DISABLED !== 'true' && !(await gotenberg.health())) return false;
    await host.version();
    return true;
  },
});

const port = int('PORT', 8080, 1);
server.listen(port, env.BIND_ADDRESS || '0.0.0.0', () => {
  process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'render-api listening', port })}\n`);
});

const stop = async () => {
  server.close();
  await host.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
