import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

const PROFILES = ['azure-customer', 'gcp-hub'];

export function profileNames() {
  return [...PROFILES];
}

// The install manifests are a small, stable shape. This reads card keys and
// verify ids without a YAML dependency. Phase keys are indented less than cards.
export function parseManifest(text) {
  const name = text.match(/^ {2}name: ([a-z0-9-]+)\s*$/m)?.[1] || '';
  const cards = [];
  let current = null;
  let inVerify = false;
  for (const line of text.split('\n')) {
    const card = line.match(/^ {8}- key: ([a-z0-9-]+)\s*$/);
    if (card) {
      current = { key: card[1], verify: null };
      cards.push(current);
      inVerify = false;
      continue;
    }
    if (!current) continue;
    if (/^ {10}verify:\s*$/.test(line)) {
      inVerify = true;
      continue;
    }
    if (!inVerify) continue;
    const id = line.match(/^ {12}id: ([a-z0-9-]+)\s*$/);
    if (id) {
      current.verify = id[1];
      inVerify = false;
    }
  }
  return { name, cards };
}

export function loadProfile(profile, root = repoRoot) {
  if (!PROFILES.includes(profile)) throw new Error(`unknown profile ${profile}`);
  const file = path.join(root, 'deploy', 'templates', `${profile}.yaml`);
  const manifest = parseManifest(readFileSync(file, 'utf8'));
  if (manifest.name !== profile)
    throw new Error(`${file} metadata.name is ${manifest.name || 'missing'}`);
  return manifest;
}
