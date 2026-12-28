// Pod-local handshake so the gateway does not start OpenClaw while the sidecar
// is still projecting the overlay.
//
// OpenClaw's gateway config-guard reads the selected config before
// database-readiness and again after it. It exits 1 when `snapshot.valid`
// differs ("config validity changed") or when an included file's bytes differ
// ("included config contents or targets changed"). The MCP JWT is not an
// included input. Included overlay writes after this stamp are held until the
// gateway is past admission (services/sidecar/src/overlay-admission.js).
//
// OpenClaw 2026.9.5 exits 78 ("migration inputs changed during startup") when
// the config snapshot changes between the two reads in startup preflight.
// The sidecar writes included overlay files during specialist reconcile, and
// that races the first start of a Recreate rollout. The stamp lives on an
// emptyDir, not the state PVC, so a previous pod's "ready" cannot pass.

import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const BOOT_STAMP_FILE = 'sidecar';

export async function writeBootPhase(dir, phase) {
  if (!dir) return null;
  if (phase !== 'pending' && phase !== 'ready')
    throw new Error(`boot phase must be pending or ready: ${phase}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, BOOT_STAMP_FILE);
  const tmp = join(dir, `.${BOOT_STAMP_FILE}.${process.pid}.tmp`);
  await writeFile(tmp, `${phase}\n`, { mode: 0o640 });
  await rename(tmp, path);
  return path;
}
