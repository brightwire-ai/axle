/**
 * Shared model subscription provider registry for Pulse (server & client bundles).
 * Source of truth: schemas/model-providers.v1.json (byte-identical copy at ./model-providers.v1.json).
 */

import rawRegistry from './model-providers.v1.json';

export type AssistantProviderId = 'cursor' | 'claude' | 'codex' | 'antigravity';
export type GatewayProviderId = 'xai' | 'openai';
export type ModelAuthProviderKind = 'openai' | 'xai' | 'cursor' | 'claude' | 'antigravity';

export interface RegistryGatewayConfig {
  showOnModelsPage: boolean;
  supported: boolean;
  family?: string;
  label?: string;
  shortName?: string;
  spokeName?: string;
  pluginId?: string;
  authChoice?: string;
  defaultModelKey?: string;
  defaultModel?: string;
  verificationHosts?: string[];
  egressClass?: string;
  egressApex?: string[];
  probeHosts?: string[];
  aliases?: string[];
  unavailableReason: string | null;
}

export interface RegistryAssistantConfig {
  showOnModelsPage: boolean;
  supported: boolean;
  providerId?: AssistantProviderId;
  kind?: ModelAuthProviderKind;
  label?: string;
  authChoice?: string;
  verificationHosts?: string[];
  aliases?: string[];
  unavailableReason: string | null;
}

export interface RegistryProviderEntry {
  id: string;
  displayName: string;
  gateway: RegistryGatewayConfig;
  assistant: RegistryAssistantConfig;
  maintainer: { supported: boolean };
}

export interface ModelProviderRegistry {
  version: number;
  description: string;
  gatewayFailoverOrder: GatewayProviderId[];
  assistantFailoverOrder: AssistantProviderId[];
  providers: RegistryProviderEntry[];
}

export const MODEL_PROVIDER_REGISTRY = rawRegistry as ModelProviderRegistry;

/** All four canonical model providers rendered on every OpenClaw gateway (hub + every spoke). */
export const GATEWAY_DISPLAY_PROVIDERS: readonly RegistryProviderEntry[] =
  MODEL_PROVIDER_REGISTRY.providers.filter((p) => p.gateway.showOnModelsPage);

/** Gateway-supported subscription families (`['xai', 'openai']`) in failover order. */
export const REGISTRY_GATEWAY_PROVIDERS: readonly GatewayProviderId[] =
  MODEL_PROVIDER_REGISTRY.gatewayFailoverOrder;

/** Supported Hub Admin Assistant harnesses (`['cursor', 'claude', 'codex', 'antigravity']`) in failover order. */
export const REGISTRY_ASSISTANT_PROVIDERS: readonly AssistantProviderId[] =
  MODEL_PROVIDER_REGISTRY.assistantFailoverOrder;

/** Providers shown as disabled rows under Hub Admin Assistant (e.g. xAI, which has no HAA harness yet). */
export const ASSISTANT_UNAVAILABLE_PROVIDERS: readonly RegistryProviderEntry[] =
  MODEL_PROVIDER_REGISTRY.providers.filter(
    (p) => p.assistant.showOnModelsPage && !p.assistant.supported,
  );

const gatewaySupported = MODEL_PROVIDER_REGISTRY.providers.filter((p) => p.gateway.supported);
const assistantSupported = MODEL_PROVIDER_REGISTRY.providers.filter((p) => p.assistant.supported);

export const REGISTRY_ALL_PROVIDER_KINDS: readonly ModelAuthProviderKind[] = [
  ...new Set([
    ...gatewaySupported.map((p) => p.gateway.family as ModelAuthProviderKind).sort(),
    ...assistantSupported.map((p) => p.assistant.kind as ModelAuthProviderKind),
  ]),
];

export const REGISTRY_AUTH_CHOICES: Record<ModelAuthProviderKind, string> = Object.fromEntries([
  ...gatewaySupported.map((p) => [p.gateway.family, p.gateway.authChoice]),
  ...assistantSupported.map((p) => [p.assistant.kind, p.assistant.authChoice]),
]) as Record<ModelAuthProviderKind, string>;

export const REGISTRY_PROVIDER_LABELS: Record<ModelAuthProviderKind, string> = Object.fromEntries([
  ...gatewaySupported.map((p) => [p.gateway.family, p.gateway.label]),
  ...assistantSupported
    .filter((p) => p.assistant.kind !== 'openai')
    .map((p) => [p.assistant.kind, p.assistant.label]),
]) as Record<ModelAuthProviderKind, string>;

export const REGISTRY_SPOKE_PROVIDER_NAMES: Record<ModelAuthProviderKind, string> =
  Object.fromEntries([
    ...gatewaySupported.map((p) => [p.gateway.family, p.gateway.spokeName]),
    ...assistantSupported
      .filter((p) => p.assistant.kind !== 'openai')
      .map((p) => [p.assistant.kind, p.assistant.label]),
  ]) as Record<ModelAuthProviderKind, string>;

export const REGISTRY_SPOKE_PROVIDER_KINDS: readonly ModelAuthProviderKind[] = gatewaySupported
  .map((p) => p.gateway.family as ModelAuthProviderKind)
  .sort();

export const REGISTRY_VERIFICATION_HOSTS: readonly string[] = [
  ...new Set([
    ...REGISTRY_SPOKE_PROVIDER_KINDS.flatMap(
      (f) => gatewaySupported.find((p) => p.gateway.family === f)?.gateway.verificationHosts ?? [],
    ),
    ...REGISTRY_ASSISTANT_PROVIDERS.flatMap(
      (id) =>
        assistantSupported.find((p) => p.assistant.providerId === id)?.assistant
          .verificationHosts ?? [],
    ),
  ]),
];
