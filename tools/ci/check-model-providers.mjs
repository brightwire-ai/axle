#!/usr/bin/env node
// Verify model-providers.v1.json parity across canonical schema, service copies, and charts/axle-spoke/values.schema.json.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CANONICAL = 'schemas/model-providers.v1.json';
const COPIES = [
  'services/control-api/src/schemas/model-providers.v1.json',
  'services/sidecar/src/model-providers.v1.json',
  'services/pulse/lib/model-providers.v1.json',
];
const SPOKE_SCHEMA = 'charts/axle-spoke/values.schema.json';

function read(rel) {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

const errors = [];
const canonicalText = read(CANONICAL);
let registry;
try {
  registry = JSON.parse(canonicalText);
} catch (err) {
  errors.push(`${CANONICAL}: invalid JSON (${err.message})`);
}

for (const copy of COPIES) {
  let text;
  try {
    text = read(copy);
  } catch (err) {
    errors.push(`${copy}: missing or unreadable (${err.message})`);
    continue;
  }
  if (text !== canonicalText) {
    errors.push(`${copy}: differs from ${CANONICAL} (copies must be byte-identical)`);
  }
}

if (registry) {
  const gatewaySupported = (registry.providers || []).filter((p) => p?.gateway?.supported === true);
  const expectedPlugins = gatewaySupported
    .map((p) => p.gateway.pluginId)
    .filter(Boolean)
    .sort();
  const expectedModelKeys = gatewaySupported
    .map((p) => p.gateway.defaultModelKey)
    .filter(Boolean)
    .sort();

  const spokeSchema = JSON.parse(read(SPOKE_SCHEMA));
  const actualPlugins = [
    ...(spokeSchema?.properties?.gateway?.properties?.bundledProviderPlugins?.items?.enum || []),
  ].sort();
  if (JSON.stringify(actualPlugins) !== JSON.stringify(expectedPlugins)) {
    errors.push(
      `${SPOKE_SCHEMA}: gateway.bundledProviderPlugins.items.enum (${JSON.stringify(actualPlugins)}) does not match ${CANONICAL} (${JSON.stringify(expectedPlugins)})`,
    );
  }

  const chainProps = Object.keys(
    spokeSchema?.properties?.sidecar?.properties?.modelAuthChain?.properties || {},
  );
  for (const key of expectedModelKeys) {
    if (!chainProps.includes(key)) {
      errors.push(`${SPOKE_SCHEMA}: sidecar.modelAuthChain is missing property ${key}`);
    }
  }
}

if (errors.length) {
  for (const err of errors) console.error(`FAIL: ${err}`);
  process.exit(1);
}
console.log('model-providers registry parity ok');
