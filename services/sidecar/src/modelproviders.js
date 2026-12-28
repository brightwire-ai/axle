// Shared model subscription provider registry loader for the sidecar.
// Source of truth: schemas/model-providers.v1.json (byte-identical copy at ./model-providers.v1.json).

import { readFileSync } from 'node:fs';

export const MODEL_PROVIDER_REGISTRY = Object.freeze(
  JSON.parse(readFileSync(new URL('./model-providers.v1.json', import.meta.url), 'utf8')),
);

const gatewaySupported = MODEL_PROVIDER_REGISTRY.providers.filter(
  (p) => p?.gateway?.supported === true,
);

/** Supported OpenClaw gateway subscription families, alphabetically sorted (`['openai', 'xai']`). */
export const GATEWAY_PROVIDERS = Object.freeze(
  gatewaySupported.map((p) => p.gateway.family).sort(),
);

/** Gateway login authChoice -> family map (`openai/openai-device-code` -> `openai`, `xai/xai-oauth` -> `xai`). */
export const GATEWAY_AUTH_CHOICES = Object.freeze(
  Object.fromEntries(gatewaySupported.map((p) => [p.gateway.authChoice, p.gateway.family])),
);

/** Trusted verification link host suffixes for gateway device-code sign-in. */
export const GATEWAY_VERIFY_HOSTS = Object.freeze([
  ...new Set(gatewaySupported.flatMap((p) => p.gateway.verificationHosts || [])),
]);

/** Live egress CONNECT probe hosts per gateway subscription family. */
export const GATEWAY_PROBE_HOSTS = Object.freeze(
  Object.fromEntries(
    gatewaySupported.map((p) => [
      p.gateway.family,
      Object.freeze([...(p.gateway.probeHosts || [])]),
    ]),
  ),
);

/** Default subscription failover chain order on OpenClaw gateways (`['xai', 'openai']`). */
export const GATEWAY_CHAIN_ORDER = Object.freeze([
  ...(MODEL_PROVIDER_REGISTRY.gatewayFailoverOrder || []).filter((f) =>
    GATEWAY_PROVIDERS.includes(f),
  ),
]);

/** Default model ref per gateway subscription family (`{ xai: 'xai/grok-4.7', openai: 'openai/gpt-5.6-sol' }`). */
export const GATEWAY_DEFAULT_MODELS = Object.freeze(
  Object.fromEntries(gatewaySupported.map((p) => [p.gateway.family, p.gateway.defaultModel])),
);
