/**
 * Convert a pulse.dashboard.v1 grid into a pulse.dashboard.v2 document.
 *
 *   npx tsx scripts/convert-dashboard.ts <in.v1.json> [out.json] [--id <new-id>]
 *
 * Reads the grid, runs the same converter the framework uses for `?render=v2`,
 * validates the result against schemas/pulse-dashboard.v2.json and the
 * authoring rules, and writes it (stdout when no output path). Exit 1 on any
 * validation error. Used to migrate tenant dashboards into `<slug>-content/dashboards/`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { DashboardSpec } from '../lib/dashboards/types';
import { convertV1ToV2 } from '../lib/dashboards/v2/convert';
import { validateDashboardV2 } from '../lib/dashboards/v2/validate';
import { validateAgainstSchema } from '../lib/schema';

const args = process.argv.slice(2);
const idIdx = args.indexOf('--id');
const newId = idIdx >= 0 ? args.splice(idIdx, 2)[1] : undefined;
const [input, output] = args;
if (!input) {
  console.error('usage: convert-dashboard.ts <in.v1.json> [out.json] [--id <new-id>]');
  process.exit(2);
}
const spec = JSON.parse(readFileSync(input, 'utf8')) as DashboardSpec;
const v1Errors = validateAgainstSchema('pulse-dashboard.v1', spec);
if (v1Errors.length)
  console.error(`warning: input fails pulse-dashboard.v1: ${v1Errors.join('; ')}`);
const doc = convertV1ToV2(spec, newId ? { id: newId } : {});
const errors = [...validateAgainstSchema('pulse-dashboard.v2', doc), ...validateDashboardV2(doc)];
if (errors.length) {
  console.error(`converted document is invalid:\n  ${errors.join('\n  ')}`);
  process.exit(1);
}
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const json = JSON.stringify(doc, null, 2) + '\n';
if (output) {
  writeFileSync(output, json);
  console.error(`wrote ${output} (${doc.blocks.length} top-level blocks)`);
} else {
  process.stdout.write(json);
}
