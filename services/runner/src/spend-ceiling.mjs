// F4 spend ceiling. soft_budget stays at budget_usd (warn, keep serving).
// When the flag is on, max_budget is min(2 x budget_usd, the deployment cap).
// Reaching that ceiling checkpoints in-scope work and does not forward another
// model call. The flag off path is not this module: the runner does not start the gate.

import http from 'node:http';
import https from 'node:https';

const MODEL_CALL = /\/(?:v1\/)?(?:chat\/completions|completions|messages|responses)(?:\?|$)/;

/** A generation request. Listing models is not one. */
export function isModelCall(pathname) {
  return MODEL_CALL.test(String(pathname || ''));
}

/**
 * `continue` serves the call. `warn` is spend past budget_usd and still serves.
 * `stop` is spend at the ceiling. Unknown spend continues: the key's max_budget
 * is the other stop, and the next read can checkpoint.
 */
export function spendDecision({ spendUsd, budgetUsd, ceilingUsd, enabled = false } = {}) {
  if (enabled !== true) return { action: 'continue' };
  const spend = Number(spendUsd);
  if (!Number.isFinite(spend)) return { action: 'continue' };
  const ceiling = Number(ceilingUsd);
  if (Number.isFinite(ceiling) && ceiling > 0 && spend >= ceiling) return { action: 'stop' };
  const budget = Number(budgetUsd);
  if (Number.isFinite(budget) && budget > 0 && spend > budget) return { action: 'warn' };
  return { action: 'continue' };
}

function drain(req) {
  req.resume();
}

function forward(req, res, upstream) {
  const transport = upstream.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const headers = { ...req.headers, host: upstream.host };
    const out = transport.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: req.url,
        method: req.method,
        headers,
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
        up.on('end', resolve);
        up.on('error', reject);
      },
    );
    out.on('error', reject);
    req.pipe(out);
  });
}

function refuse(req, res) {
  drain(req);
  if (res.headersSent) return;
  res.writeHead(402, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'spend ceiling reached' } }));
}

/**
 * Loopback proxy in front of the model endpoint. A spend past budget_usd is
 * logged and forwarded. A spend at the ceiling checkpoints once and answers
 * 402, including every later model call.
 */
export function startSpendGate({
  upstream,
  budgetUsd,
  ceilingUsd,
  readSpend,
  checkpoint,
  warn,
  onStop,
} = {}) {
  const target = new URL(upstream);
  let stopped = false;
  let checkpointed = null;
  const stats = { forwarded: 0, warned: 0, denied: 0 };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (!isModelCall(url.pathname)) {
        await forward(req, res, target);
        return;
      }
      if (stopped) {
        stats.denied += 1;
        refuse(req, res);
        return;
      }
      let spend = null;
      try {
        spend = await readSpend();
      } catch {
        spend = null;
      }
      const decision = spendDecision({
        spendUsd: spend,
        budgetUsd,
        ceilingUsd,
        enabled: true,
      });
      if (decision.action === 'stop') {
        stopped = true;
        stats.denied += 1;
        try {
          checkpointed = (await checkpoint?.({ spendUsd: spend })) ?? null;
        } catch {
          checkpointed = null;
        }
        try {
          onStop?.();
        } catch {
          /* ending the coder must not keep the model call open */
        }
        refuse(req, res);
        return;
      }
      if (decision.action === 'warn') {
        stats.warned += 1;
        try {
          warn?.({ spendUsd: spend, budgetUsd });
        } catch {
          /* a warn log must not drop the call */
        }
      }
      stats.forwarded += 1;
      await forward(req, res, target);
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'spend gate failed' } }));
      } else {
        res.end();
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        stats,
        stopped: () => stopped,
        checkpointed: () => checkpointed,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
