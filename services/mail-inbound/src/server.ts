/**
 * mail-inbound: hub-side receiver for the standard spoke email channel.
 *
 * Mailgun receiving routes forward mail for agents@<slug>.<MAIL_DOMAIN_SUFFIX>
 * to POST /inbound/<slug>. This service verifies the Mailgun signature,
 * applies loop/spam/allowlist/rate guards, optionally stores attachments in
 * the tenant docs bucket and forwards a normalized JSON message to that
 * tenant's OpenClaw gateway hooks endpoint. Single replica; stateless except
 * for in-memory replay/rate caches.
 *
 * Endpoints:
 *   GET  /healthz          -> 200 {ok:true}
 *   POST /inbound/:slug    -> 200 accepted | 401 signature | 406 rejected | 413 too large | 502 gateway
 */

import { createApp, VERSION } from './app.js';
import { loadConfig, summary } from './config.js';

const config = loadConfig(process.env);
const app = createApp({ config });
app.listen(config.port, () => {
  process.stdout.write(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    JSON.stringify({ type: 'mail-inbound.start', version: VERSION, ...summary(config) }) + '\n',
  );
});
