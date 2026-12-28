#!/usr/bin/env node
// F13 scheduled check. Fails loudly when AXLE_ADMINISTRATION_READ is unset (#1695).
// The secret is a GitHub App installation token, not a personal access token.

import { readFileSync } from 'node:fs';
import { runFactoryDrift } from '../../services/control-api/src/factory-drift.js';

const code = await runFactoryDrift({
  env: process.env,
  fetchImpl: globalThis.fetch,
  readFile: (file) => readFileSync(file, 'utf8'),
  log: (line) => console.log(line),
  error: (line) => console.error(line),
});
process.exit(code);
