// F12. The pull request body names the run id from the audit record when the
// claim carries one. A claim without a run id keeps today's footer.

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPORT_HEADING = /^## Runner report\b/;
const FOOTER_SENTENCE =
  /^Opened by the Axle coding runner `[^`]*` \(Control API job\)\. Requester and audit trail live in the Control API `runners` record\.$/;
const RUN_LINE = /^Run: `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`$/i;

export function runnerPullRequestBody(body, { id = '', runId = '' } = {}) {
  const id8 = String(id || '').slice(0, 8);
  const run = RUN_ID.test(String(runId || '')) ? `\nRun: \`${runId}\`` : '';
  const footer =
    `\n\n---\nOpened by the Axle coding runner \`${id8}\` (Control API job). ` +
    `Requester and audit trail live in the Control API \`runners\` record.${run}`;
  return `${body ?? ''}${footer}`;
}

/**
 * Bounds of the runner report inside a pull request description.
 * Start is the first line matching `## Runner report`. End is the trailing footer this module
 * writes: the `---` line, the `Opened by the Axle coding runner` sentence, and the optional
 * `Run: \`<uuid>\`` line on the next line. A heading with no footer runs through the end of the text.
 * Returns null when the heading is absent.
 */
export function runnerReportSpan(text) {
  const src = String(text ?? '');
  const lines = src.split('\n');
  const offsets = [];
  let offset = 0;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    offsets.push(offset);
    if (start < 0 && REPORT_HEADING.test(lines[i])) start = offset;
    offset += lines[i].length + 1;
  }
  if (start < 0) return null;
  for (let i = 0; i < lines.length; i++) {
    if (offsets[i] < start || lines[i] !== '---') continue;
    if (!FOOTER_SENTENCE.test(lines[i + 1] || '')) continue;
    let endLine = i + 1;
    if (RUN_LINE.test(lines[i + 2] || '')) endLine = i + 2;
    return { start, end: offsets[endLine] + lines[endLine].length };
  }
  return { start, end: src.length };
}

/**
 * Replace the existing description's runner report with the report section of `next`.
 * Text outside that section, including card text above the heading and anything after the
 * footer, stays. A description with no report section gets the new section appended.
 * `next` with no report section leaves the description unchanged.
 */
export function replaceRunnerReport(existing, next) {
  const src = String(existing ?? '');
  const incoming = runnerReportSpan(next);
  if (!incoming) return src;
  const section = String(next ?? '')
    .slice(incoming.start, incoming.end)
    .replace(/\s+$/, '');
  const old = runnerReportSpan(src);
  if (!old) {
    const base = src.replace(/\s+$/, '');
    return base ? `${base}\n\n${section}` : section;
  }
  const before = src.slice(0, old.start).replace(/\s+$/, '');
  const after = src.slice(old.end).replace(/^\s+/, '');
  let out = before ? `${before}\n\n${section}` : section;
  if (after) out = `${out}\n\n${after}`;
  return out;
}
