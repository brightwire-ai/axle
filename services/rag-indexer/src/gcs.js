// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Object listing + download for the docs-bucket source, on the shared objects interface (plan unit A3):
// src/objects/objects.js (byte-identical to tools/objects/node, ESM, loaded with import()) speaks the Cloud
// Storage JSON API for gs:// and Blob REST for az:// URLs. The token is the pod identity's `objects` token
// (identity.js: the metadata server on GCP, Entra Workload Identity on Azure); it lives in memory for the run
// and is never logged.
const { identityFromEnv, METADATA_TOKEN_URL } = require('./identity');

let objectsModule;
async function objectsFor(token, { fetchImpl = fetch, env = process.env } = {}) {
  objectsModule ||= await import('./objects/objects.js');
  return objectsModule.createObjects({
    token: async () => token,
    fetchImpl,
    blobEndpoint: env.AZURE_BLOB_ENDPOINT || undefined,
  });
}

async function accessToken({ fetchImpl = fetch, env = process.env } = {}) {
  return identityFromEnv(env, { fetchImpl }).token('objects');
}

/** Objects under `prefixUrl` (gs://<bucket>/<prefix> or az://<account>/<container>/<prefix>), folder markers dropped. */
async function listObjects(prefixUrl, token, opts = {}) {
  const items = await (await objectsFor(token, opts)).list(prefixUrl);
  return items
    .filter((it) => !it.key.endsWith('/'))
    .map((it) => ({
      name: it.key,
      size: String(it.size),
      updated: it.updated,
      contentType: it.contentType,
      url: it.url,
    }));
}

async function downloadObject(url, token, opts = {}) {
  const res = await (await objectsFor(token, opts)).get(url);
  if (!res) throw new Error(`object get ${url} -> HTTP 404`);
  return res.data;
}

module.exports = { accessToken, listObjects, downloadObject, METADATA_TOKEN_URL };
