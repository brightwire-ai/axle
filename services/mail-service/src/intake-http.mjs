import { readFile } from 'node:fs/promises';
import { createServer, request as httpsRequest } from 'node:https';

const audience = 'axle-mail-service';
const maxBytes = 131072;

class HttpFailure extends Error {
  constructor(status) {
    super('Intake request failed');
    this.status = status;
  }
}

async function readBody(req) {
  if (Number(req.headers['content-length']) > maxBytes) throw new HttpFailure(413);
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpFailure(413);
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new HttpFailure(400);
  }
}

export function authenticatedReceiver(status, expectedUser) {
  return (
    status?.authenticated === true &&
    !status.error &&
    Array.isArray(status.audiences) &&
    status.audiences.includes(audience) &&
    status.user?.username === expectedUser &&
    status.user?.uid?.length > 0 &&
    status.user?.extra?.['authentication.kubernetes.io/pod-uid']?.length === 1
  );
}

export function kubernetesTokenReviewer({ ca, tokenFile }) {
  return async (token) => {
    // Read on each call to support rotation of the reviewing pod's API token.
    const reviewer = (await readFile(tokenFile, 'utf8')).trim();
    const body = JSON.stringify({
      apiVersion: 'authentication.k8s.io/v1',
      kind: 'TokenReview',
      spec: { token, audiences: [audience] },
    });
    return new Promise((resolve, reject) => {
      const request = httpsRequest(
        'https://kubernetes.default.svc/apis/authentication.k8s.io/v1/tokenreviews',
        {
          method: 'POST',
          ca,
          rejectUnauthorized: true,
          headers: {
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
            authorization: 'Bearer ' + reviewer,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
          signal: AbortSignal.timeout(7000),
        },
        (response) => {
          const data = [];
          let size = 0;
          response.on('data', (chunk) => {
            size += chunk.length;
            if (size > 65536) response.destroy(new Error('Oversize authentication response'));
            else data.push(chunk);
          });
          response.on('error', reject);
          response.on('end', () => {
            if (response.statusCode !== 201 && response.statusCode !== 200)
              return reject(new Error('Authentication service unavailable'));
            try {
              resolve(JSON.parse(Buffer.concat(data)).status);
            } catch {
              reject(new Error('Invalid authentication response'));
            }
          });
        },
      );
      request.on('error', reject);
      request.end(body);
    });
  };
}

export function intakeHandler({ bindings, receiver, reviewToken, ready }) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      if (req.url === '/readyz' && req.method === 'GET') {
        await ready();
        res.writeHead(200).end('{}');
        return;
      }
      const route =
        /^\/internal\/outlook\/([a-z0-9][a-z0-9-]{0,62})\/inbound\/([a-f0-9]{64})$/.exec(req.url);
      if (!route) throw new HttpFailure(404);
      if (req.method !== 'GET' && req.method !== 'PUT') throw new HttpFailure(405);
      const bearer = /^Bearer ([A-Za-z0-9_.-]{1,12288})$/.exec(req.headers.authorization ?? '');
      if (!bearer) throw new HttpFailure(401);
      const binding = bindings.get(route[1]);
      if (!binding) throw new HttpFailure(403);
      const status = await reviewToken(bearer[1]);
      if (!authenticatedReceiver(status, binding.receiverServiceAccount))
        throw new HttpFailure(403);
      let row;
      if (req.method === 'GET') {
        row = await receiver.read(binding, route[2]);
        if (!row) throw new HttpFailure(404);
      } else {
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
          throw new HttpFailure(415);
        const body = await readBody(req);
        if (
          !body ||
          body.inboundId !== route[2] ||
          body.tenant !== binding.slug ||
          body.tenantId !== binding.tenantId ||
          body.mailboxId !== binding.mailboxId
        )
          throw new HttpFailure(400);
        row = await receiver.accept(binding, body);
      }
      res.writeHead(200).end(JSON.stringify(row));
    } catch (error) {
      const status =
        error instanceof HttpFailure
          ? error.status
          : error.code === 'AXLE_INBOUND_INVALID'
            ? 400
            : error.code === 'AXLE_INBOUND_LIMIT'
              ? 429
              : error.code === '23505' || error.code === 'AXLE_INBOUND_CONFLICT'
                ? 409
                : 503;
      // Do not echo tokens, address lists, message bodies or database exceptions.
      if (!res.headersSent) res.writeHead(status).end('{}');
      else res.end();
    }
  };
}

export function intakeServer(tls, deps) {
  const server = createServer(
    { ...tls, minVersion: 'TLSv1.2', maxHeaderSize: 16384 },
    intakeHandler(deps),
  );
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  return server;
}
