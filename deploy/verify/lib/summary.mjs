import { CLOSE_RULE } from './satisfy.mjs';

function cell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, ' ');
}

function detail(result) {
  if (result.reason) return result.reason;
  const first = (result.evidence || [])[0];
  return first ? first.text : '';
}

export function renderSummary({ profile, cardKey, results, judgment }) {
  const lines = [
    '## deploy-verify',
    '',
    `Profile \`${profile}\`. Card \`${cardKey}\`.`,
    '',
    CLOSE_RULE,
    '',
    'This library does not post anywhere. Paste this summary onto the card.',
    '',
    '| Check | Status | Detail |',
    '| --- | --- | --- |',
  ];
  for (const result of results) {
    lines.push(
      `| \`${cell(result.checkId)}\` | ${cell(result.status)} | ${cell(detail(result))} |`,
    );
  }
  lines.push('', '### Cards', '');
  const sat = judgment.satisfied.map((card) => `\`${card.key}\``);
  lines.push(sat.length ? `- satisfied: ${sat.join(', ')}` : '- satisfied: none');
  if (judgment.open.length) {
    lines.push('- open:');
    for (const card of judgment.open) {
      const why = card.checks
        .filter((item) => item.status !== 'pass')
        .map((item) => `${item.id} ${item.status}${item.reason ? ` (${item.reason})` : ''}`)
        .join('; ');
      lines.push(`  - \`${card.key}\` — ${why}`);
    }
  } else {
    lines.push('- open: none');
  }
  lines.push(`- manual (no verify id): ${judgment.manual.length}`);
  if (judgment.invalid?.length) {
    lines.push('', '### Unreadable results', '');
    for (const item of judgment.invalid) lines.push(`- ${item.file}: ${item.errors.join('; ')}`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
