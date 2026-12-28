/**
 * Install manifests (deploy/templates/<profile>.yaml). The JSON Schema is the
 * contract. This module checks that schema (the keywords these files use) and
 * the cross-card rules the schema cannot express: ordered phase keys
 * (`p0`–`p6` for hub-install profiles; `s1-infrastructure` through `s6-handoff`
 * with stage gating and per-stage verification for `spoke-deployment`), unique
 * keys, and dependsOn targets with no cycles.
 *
 * The image reads services/mcp/planka/templates, a byte copy of deploy/templates.
 * AXLE_DEPLOY_TEMPLATES overrides that directory. No secrets are read or logged.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const PHASE_KEYS = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'] as const;
export const SPOKE_DEPLOYMENT_PHASE_KEYS = [
  's1-infrastructure',
  's2-identity-sso',
  's3-chat',
  's4-models-agents',
  's5-acceptance',
  's6-handoff',
] as const;

const PROFILE_PHASE_KEYS: Record<string, readonly string[]> = {
  'spoke-deployment': SPOKE_DEPLOYMENT_PHASE_KEYS,
};

export function expectedPhaseKeys(profileName?: string): readonly string[] {
  return (profileName && PROFILE_PHASE_KEYS[profileName]) || PHASE_KEYS;
}

export const OWNERS = ['hub-agent', 'haa', 'coding-agent', 'human-gate'] as const;
export type Owner = (typeof OWNERS)[number];

export interface VerifyBlock {
  id: string;
  evidence: string[];
}

export interface ManifestCard {
  key: string;
  title: string;
  description: string;
  owner: Owner;
  dependsOn: string[];
  checklist: string[];
  verify?: VerifyBlock;
}

export interface ManifestPhase {
  key: string;
  title: string;
  cards: ManifestCard[];
}

export interface InstallManifest {
  apiVersion: 'axle.dev/v1';
  kind: 'InstallManifest';
  metadata: { name: string; title: string; summary: string; sources?: string[] };
  spec: { phases: ManifestPhase[] };
}

const ANNOTATIONS = new Set([
  'description',
  'title',
  '$schema',
  '$id',
  '$comment',
  'examples',
  'default',
]);

export function templatesRoot(): string {
  const override = process.env.AXLE_DEPLOY_TEMPLATES;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (override && override.trim()) return override.trim();
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');
}

export function profileNames(root = templatesRoot()): string[] {
  return readdirSync(root)
    .filter((name) => /^[a-z][a-z0-9-]{0,40}\.yaml$/.test(name))
    .map((name) => name.slice(0, -5))
    .sort();
}

function loadSchema(root: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, 'install-manifest.schema.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

function refOf(root: Record<string, unknown>, ref: string): Record<string, unknown> {
  if (!ref.startsWith('#/')) throw new Error(`unsupported schema $ref ${ref}`);
  let cur: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    if (
      !cur ||
      typeof cur !== 'object' ||
      Array.isArray(cur) ||
      !Object.hasOwn(cur as object, part)
    ) {
      throw new Error(`schema $ref ${ref} does not resolve`);
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur))
    throw new Error(`schema $ref ${ref} is not an object`);
  return cur as Record<string, unknown>;
}

function fail(errors: string[], path: string, message: string) {
  errors.push(`${path || '<root>'} ${message}`);
}

/** Keywords this checker honors. Any other keyword is an error, so a schema edit cannot silently stop being checked. */
function checkNode(
  schemaRoot: Record<string, unknown>,
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
) {
  const resolved = typeof schema.$ref === 'string' ? refOf(schemaRoot, schema.$ref) : schema;
  for (const key of Object.keys(resolved)) {
    if (ANNOTATIONS.has(key) || key === '$defs' || key === '$ref') continue;
    if (
      ![
        'type',
        'const',
        'enum',
        'properties',
        'required',
        'additionalProperties',
        'items',
        'minItems',
        'maxItems',
        'minLength',
        'maxLength',
        'pattern',
      ].includes(key)
    ) {
      throw new Error(`unsupported schema keyword ${key}`);
    }
  }
  if (Object.hasOwn(resolved, 'const') && value !== resolved.const) {
    fail(errors, path, `must be ${JSON.stringify(resolved.const)}`);
    return;
  }
  const type = resolved.type;
  if (type === undefined && Object.hasOwn(resolved, 'const')) return;
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(errors, path, 'must be an object');
      return;
    }
    const obj = value as Record<string, unknown>;
    const properties = (resolved.properties ?? {}) as Record<string, Record<string, unknown>>;
    if (resolved.additionalProperties !== false)
      throw new Error('schema additionalProperties must be false');
    for (const key of Object.keys(obj)) {
      if (!Object.hasOwn(properties, key)) fail(errors, path, `has unexpected property ${key}`);
    }
    const required = Array.isArray(resolved.required) ? (resolved.required as string[]) : [];
    for (const key of required) {
      if (!Object.hasOwn(obj, key)) fail(errors, `${path}.${key}`, 'is required');
    }
    for (const [key, child] of Object.entries(properties)) {
      if (Object.hasOwn(obj, key))
        checkNode(schemaRoot, child, obj[key], path ? `${path}.${key}` : key, errors);
    }
    return;
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      fail(errors, path, 'must be an array');
      return;
    }
    if (typeof resolved.minItems === 'number' && value.length < resolved.minItems)
      fail(errors, path, `needs at least ${resolved.minItems} items`);
    if (typeof resolved.maxItems === 'number' && value.length > resolved.maxItems)
      fail(errors, path, `has more than ${resolved.maxItems} items`);
    const items = resolved.items as Record<string, unknown> | undefined;
    if (!items) throw new Error('schema array is missing items');
    // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
    value.forEach((item, i) => checkNode(schemaRoot, items, item, `${path}[${i}]`, errors));
    return;
  }
  if (type === 'string') {
    if (typeof value !== 'string') {
      fail(errors, path, 'must be a string');
      return;
    }
    if (typeof resolved.minLength === 'number' && value.length < resolved.minLength)
      fail(errors, path, 'is empty');
    if (typeof resolved.maxLength === 'number' && value.length > resolved.maxLength)
      fail(errors, path, `is longer than ${resolved.maxLength}`);
    if (typeof resolved.pattern === 'string' && !new RegExp(resolved.pattern).test(value))
      fail(errors, path, `does not match ${resolved.pattern}`);
    if (Array.isArray(resolved.enum) && !resolved.enum.includes(value))
      fail(errors, path, `must be one of ${resolved.enum.join(', ')}`);
    return;
  }
  throw new Error(`unsupported schema type ${String(type)}`);
}

export function schemaErrors(doc: unknown, schema = loadSchema(templatesRoot())): string[] {
  const errors: string[] = [];
  checkNode(schema, schema, doc, '', errors);
  return errors;
}

function asManifest(doc: unknown): InstallManifest | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const spec = (doc as { spec?: { phases?: unknown } }).spec;
  if (!spec || !Array.isArray(spec.phases)) return null;
  return doc as InstallManifest;
}

/** Phase order, unique keys, and dependsOn. Runs only after the schema matches. */
export function linkErrors(doc: unknown): string[] {
  const manifest = asManifest(doc);
  if (!manifest) return ['manifest is not an object with spec.phases'];
  const errors: string[] = [];
  const profileName = manifest.metadata?.name;
  const expectedPhases = expectedPhaseKeys(profileName);
  const keys = manifest.spec.phases.map((phase) => phase?.key);
  if (keys.join(',') !== expectedPhases.join(',')) {
    errors.push(`phases must be ${expectedPhases.join(', ')} in that order`);
  }
  const seenPhase = new Set<string>();
  const seenCard = new Set<string>();
  const cards: ManifestCard[] = [];
  const stageCardKeys = new Map<string, Set<string>>();
  const cardStageIndex = new Map<string, number>();
  for (let i = 0; i < manifest.spec.phases.length; i++) {
    const phase = manifest.spec.phases[i];
    if (!phase || typeof phase.key !== 'string') continue;
    if (seenPhase.has(phase.key)) errors.push(`duplicate phase key ${phase.key}`);
    seenPhase.add(phase.key);
    const cardSet = new Set<string>();
    stageCardKeys.set(phase.key, cardSet);
    for (const card of phase.cards ?? []) {
      if (!card || typeof card.key !== 'string') continue;
      if (seenCard.has(card.key)) errors.push(`duplicate card key ${card.key}`);
      seenCard.add(card.key);
      cardSet.add(card.key);
      cardStageIndex.set(card.key, i);
      cards.push(card);
    }
  }
  const byKey = new Map(cards.map((card) => [card.key, card]));
  for (const card of cards) {
    const deps = Array.isArray(card.dependsOn) ? card.dependsOn : [];
    for (const dep of deps) {
      if (dep === card.key) errors.push(`${card.key} depends on itself`);
      else if (!byKey.has(dep)) errors.push(`${card.key} depends on unknown card ${dep}`);
    }
  }
  if (profileName === 'spoke-deployment') {
    for (let i = 0; i < manifest.spec.phases.length; i++) {
      const phase = manifest.spec.phases[i];
      if (!phase) continue;
      const stageCards = phase.cards ?? [];
      const hasVerify = stageCards.some((card) =>
        Boolean(card.verify && card.verify.evidence.length > 0),
      );
      if (!hasVerify) {
        errors.push(`stage ${phase.key} must include at least one verify block with evidence`);
      }
      for (const card of stageCards) {
        const deps = Array.isArray(card.dependsOn) ? card.dependsOn : [];
        if (i > 0 && deps.length === 0) {
          errors.push(`card ${card.key} in stage ${phase.key} must declare non-empty dependsOn`);
        }
        for (const dep of deps) {
          const depStage = cardStageIndex.get(dep);
          if (depStage !== undefined && depStage > i) {
            const depPhaseKey = manifest.spec.phases[depStage]?.key ?? String(depStage);
            errors.push(
              `card ${card.key} in stage ${phase.key} cannot depend on later stage ${depPhaseKey} card ${dep}`,
            );
          }
        }
      }
      if (i > 0) {
        const prev = manifest.spec.phases[i - 1];
        const prevKeys = prev
          ? (stageCardKeys.get(prev.key) ?? new Set<string>())
          : new Set<string>();
        const gatedOnPrev = stageCards.some((card) =>
          (card.dependsOn ?? []).some((dep) => prevKeys.has(dep)),
        );
        if (prev && !gatedOnPrev) {
          errors.push(`stage ${phase.key} must depend on a card from stage ${prev.key}`);
        }
      }
    }
  }
  const color = new Map<string, number>();
  const visit = (key: string, stack: string[]) => {
    const state = color.get(key) ?? 0;
    if (state === 1) {
      errors.push(`dependsOn cycle: ${[...stack.slice(stack.indexOf(key)), key].join(' -> ')}`);
      return;
    }
    if (state === 2) return;
    color.set(key, 1);
    for (const dep of byKey.get(key)?.dependsOn ?? [])
      if (byKey.has(dep)) visit(dep, [...stack, key]);
    color.set(key, 2);
  };
  for (const card of cards) visit(card.key, []);
  return errors;
}

export function validateInstallManifest(doc: unknown, schema?: Record<string, unknown>): string[] {
  const shape = schemaErrors(doc, schema);
  if (shape.length) return shape;
  return linkErrors(doc);
}

const PROFILE_RE = /^[a-z][a-z0-9-]{0,40}$/;

export function loadProfile(profile: string, root = templatesRoot()): InstallManifest {
  if (!PROFILE_RE.test(profile)) throw new Error(`unknown install profile '${profile}'`);
  const file = join(root, `${profile}.yaml`);
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep))
    throw new Error(`unknown install profile '${profile}'`);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    const known = profileNames(root);
    throw new Error(
      `unknown install profile '${profile}'${known.length ? ` (have ${known.join(', ')})` : ''}`,
    );
  }
  const doc = parse(text);
  const errors = validateInstallManifest(doc, loadSchema(root));
  if (errors.length) throw new Error(`${profile}: ${errors.slice(0, 8).join('; ')}`);
  const manifest = doc as InstallManifest;
  if (manifest.metadata.name !== profile) {
    throw new Error(`profile file ${profile} declares metadata.name ${manifest.metadata.name}`);
  }
  return manifest;
}

export function cardDescription(card: ManifestCard, titles: Map<string, string>): string {
  const lines = [
    `<!-- deploy-key: ${card.key} -->`,
    '',
    card.description.trim(),
    '',
    '## Depends on',
  ];
  if (!card.dependsOn.length) lines.push('None.');
  else {
    for (const key of card.dependsOn) {
      const title = titles.get(key);
      lines.push(title ? `- \`${key}\` — ${title}` : `- \`${key}\``);
    }
  }
  if (card.verify) {
    lines.push('', '## Verify', `id: \`${card.verify.id}\``);
    for (const item of card.verify.evidence) lines.push(`- ${item}`);
  }
  lines.push('');
  return lines.join('\n');
}

export const DEPLOY_KEY_RE = /<!--\s*deploy-key:\s*([a-z][a-z0-9-]{0,63})\s*-->/;

export const OWNER_LABELS: Record<Owner, { name: string; color: string }> = {
  'hub-agent': { name: 'owner:hub-agent', color: 'lagoon-blue' },
  haa: { name: 'owner:haa', color: 'bright-moss' },
  'coding-agent': { name: 'owner:coding-agent', color: 'gun-metal' },
  'human-gate': { name: 'owner:human-gate', color: 'pumpkin-orange' },
};
