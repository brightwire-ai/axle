#!/usr/bin/env node
// Render an install manifest to a markdown runbook on stdout.
// Does not replace docs/runbooks. Requires the yaml package from mcp-planka:
//   node deploy/templates/render-runbook.mjs deploy/templates/azure-customer.yaml
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const file = process.argv[2];
if (!file) {
  console.error('usage: node deploy/templates/render-runbook.mjs <manifest.yaml>');
  process.exit(2);
}

let parse;
try {
  const require = createRequire(new URL('../../services/mcp/planka/package.json', import.meta.url));
  ({ parse } = require('yaml'));
} catch {
  console.error('yaml is not installed. From services/mcp/planka run: npm ci');
  process.exit(1);
}

const doc = parse(readFileSync(file, 'utf8'));
const meta = doc?.metadata ?? {};
const lines = [`# ${meta.title || meta.name || 'Install'}`, ''];
if (meta.summary) lines.push(String(meta.summary).trim(), '');
if (Array.isArray(meta.sources) && meta.sources.length) {
  lines.push('Sources:', '');
  for (const source of meta.sources) lines.push(`- ${source}`);
  lines.push('');
}
for (const phase of doc?.spec?.phases ?? []) {
  lines.push(`## ${phase.title}`, '');
  for (const card of phase.cards ?? []) {
    lines.push(`### ${card.title}`, '');
    lines.push(`Owner \`${card.owner}\` · key \`${card.key}\``, '');
    if (card.description) lines.push(String(card.description).trim(), '');
    const deps = Array.isArray(card.dependsOn) ? card.dependsOn : [];
    lines.push(
      deps.length
        ? `Depends on: ${deps.map((key) => `\`${key}\``).join(', ')}`
        : 'Depends on: none',
      '',
    );
    lines.push('Checklist:', '');
    for (const item of card.checklist ?? []) lines.push(`- [ ] ${item}`);
    lines.push('');
    if (card.verify) {
      lines.push(`Verify \`${card.verify.id}\`:`, '');
      for (const item of card.verify.evidence ?? []) lines.push(`- ${item}`);
      lines.push('');
    }
  }
}
process.stdout.write(`${lines.join('\n')}\n`);
