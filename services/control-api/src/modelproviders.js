// Shared model subscription provider registry loader for the Control API.
// Source of truth: schemas/model-providers.v1.json (byte-identical copy at ./schemas/model-providers.v1.json).

import { readFileSync } from 'node:fs';

export const MODEL_PROVIDER_REGISTRY = Object.freeze(
  JSON.parse(readFileSync(new URL('./schemas/model-providers.v1.json', import.meta.url), 'utf8')),
);

const gatewaySupported = MODEL_PROVIDER_REGISTRY.providers.filter(
  (p) => p?.gateway?.supported === true,
);
const assistantSupported = MODEL_PROVIDER_REGISTRY.providers.filter(
  (p) => p?.assistant?.supported === true,
);

/** Ordered gateway subscription families (`['xai', 'openai']`). */
export const REGISTRY_GATEWAY_PROVIDERS = Object.freeze([
  ...(MODEL_PROVIDER_REGISTRY.gatewayFailoverOrder || []).filter((f) =>
    gatewaySupported.some((p) => p.gateway.family === f),
  ),
]);

/** Alphabetical picker / capability families (`['openai', 'xai']`). */
export const REGISTRY_PICKER_FAMILIES = Object.freeze(
  gatewaySupported.map((p) => p.gateway.family).sort(),
);

/** Ordered Hub Admin Assistant subscription harnesses (`['cursor', 'claude', 'codex', 'antigravity']`). */
export const REGISTRY_ASSISTANT_PROVIDERS = Object.freeze([
  ...(MODEL_PROVIDER_REGISTRY.assistantFailoverOrder || []).filter((id) =>
    assistantSupported.some((p) => p.assistant.providerId === id),
  ),
]);

/** Combined login authChoice -> canonical login/logout provider family across gateways and HAA. */
export const REGISTRY_AUTH_CHOICES = Object.freeze(
  Object.fromEntries([
    ...gatewaySupported.map((p) => [p.gateway.authChoice, p.gateway.family]),
    ...assistantSupported.map((p) => [p.assistant.authChoice, p.assistant.kind]),
  ]),
);

/** All provider families accepted by model-auth-logout. */
export const REGISTRY_LOGOUT_PROVIDERS = Object.freeze([
  ...new Set([...REGISTRY_PICKER_FAMILIES, ...assistantSupported.map((p) => p.assistant.kind)]),
]);

/** Verification link host allowlist across all supported gateway and HAA providers. */
export const REGISTRY_VERIFICATION_HOSTS = Object.freeze([
  ...new Set([
    ...REGISTRY_PICKER_FAMILIES.flatMap(
      (f) => gatewaySupported.find((p) => p.gateway.family === f)?.gateway.verificationHosts || [],
    ),
    ...REGISTRY_ASSISTANT_PROVIDERS.flatMap(
      (id) =>
        assistantSupported.find((p) => p.assistant.providerId === id)?.assistant
          .verificationHosts || [],
    ),
  ]),
]);

/** `sidecar.modelAuthChain.<key>` per gateway family (`{ openai: 'openaiModel', xai: 'xaiModel' }`). */
export const REGISTRY_DEFAULT_MODEL_KEYS = Object.freeze(
  Object.fromEntries(gatewaySupported.map((p) => [p.gateway.family, p.gateway.defaultModelKey])),
);

/** Apex domains per gateway subscription family (`{ openai: ['openai.com', 'chatgpt.com'], xai: ['x.ai'] }`). */
export const REGISTRY_EGRESS_APEX = Object.freeze(
  Object.fromEntries(
    gatewaySupported.map((p) => [
      p.gateway.family,
      Object.freeze([...(p.gateway.egressApex || [])]),
    ]),
  ),
);

/** Egress allowlist class name per gateway subscription family. */
export const REGISTRY_EGRESS_CLASS = Object.freeze(
  Object.fromEntries(gatewaySupported.map((p) => [p.gateway.family, p.gateway.egressClass])),
);

/** Required sign-in and API hosts per gateway subscription family (same hosts the sidecar probes). */
export const REGISTRY_PROBE_HOSTS = Object.freeze(
  Object.fromEntries(
    gatewaySupported.map((p) => [
      p.gateway.family,
      Object.freeze([...(p.gateway.probeHosts || [])]),
    ]),
  ),
);
