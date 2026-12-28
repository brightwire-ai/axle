/**
 * site-forms: hub-side receiver for spoke website contact forms.
 *
 * Spoke sites are static. They POST JSON to
 *   POST /v1/<slug>/<formId>
 * This process validates the body, applies the per-client and per-form rate
 * limits, stores through the Store interface, then notifies through the Mailer
 * interface when the form has a mailbox. Single replica; stateless except for
 * the in-memory rate counters.
 *
 * Endpoints:
 *   GET     /healthz                 -> 200 (no secrets)
 *   OPTIONS /v1/:slug/:formId        -> 204 when the origin is listed, else 403/404
 *   POST    /v1/:slug/:formId        -> 200 stored | 4xx rejected | 429 limited | 503 store
 */
import { createApp, VERSION } from './app.js';
import { loadCatalog, loadConfig, summary } from './config.js';
import { UnconfiguredMailer, UnconfiguredStore } from './store.js';

const config = loadConfig(process.env);
const app = createApp({
  config,
  store: new UnconfiguredStore(),
  mailer: new UnconfiguredMailer(),
});
app.listen(config.port, () => {
  const cat = loadCatalog(config.configFile);
  const view = cat.ok ? cat.catalog : { tenants: [] };
  process.stdout.write(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    JSON.stringify({
      type: 'site-forms.start',
      version: VERSION,
      configOk: cat.ok,
      ...summary(config, view),
    }) + '\n',
  );
});
