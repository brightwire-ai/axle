import { readFile } from 'node:fs/promises';
import { intakeServer, kubernetesTokenReviewer } from './intake-http.mjs';
import { postgresOutlookRecords } from './outlook-inbound-store.mjs';
import { stuckOutlookSends } from './outlook-reply-ledger.mjs';
import { databasePool, parseBindings } from './runtime-config.mjs';

const sa = '/var/run/secrets/kubernetes.io/serviceaccount/';
const bindings = parseBindings(
  JSON.parse(await readFile(process.env.OUTLOOK_BINDINGS_FILE, 'utf8')),
);
const pool = await databasePool();
const server = intakeServer(
  {
    cert: await readFile(process.env.TLS_CERT_FILE),
    key: await readFile(process.env.TLS_KEY_FILE),
  },
  {
    bindings,
    receiver: postgresOutlookRecords(pool).receiver,
    reviewToken: kubernetesTokenReviewer({
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      ca: await readFile(sa + 'ca.crt'),
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      tokenFile: sa + 'token',
    }),
    async ready() {
      await pool.query('SELECT 1 FROM outlook_inbound LIMIT 0');
    },
  },
);
server.listen(Number(process.env.PORT ?? 8443));
// Report claims left in sending. Reconciliation still owns the status transition.
const stuckSendWatch = setInterval(
  () => {
    stuckOutlookSends(pool)
      .then((rows) => {
        if (!rows.length) return;
        console.error(
          JSON.stringify({
            type: 'outlook.reply.stuck-sending',
            count: rows.length,
            items: rows.map((row) => ({ tenant: row.tenant, inboundId: row.inboundId })),
          }),
        );
      })
      .catch(() => {
        console.error(JSON.stringify({ type: 'outlook.reply.stuck-sending', status: 'error' }));
      });
  },
  15 * 60 * 1000,
);
stuckSendWatch.unref();
process.once('SIGTERM', () => server.close(() => pool.end()));
