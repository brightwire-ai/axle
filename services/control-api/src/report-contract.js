// Card report contract `hub-card-report.v1` (PRD hub-admin-kit 6.11.1, HK-D13; plan unit PM2).
//
//   ## REPORT <kind>
//   <one paragraph>
//   ### Done / ### Verified / ### Learned / ### Next
//   RESULT: PASS|FAIL <one line>
//
// Pure helpers, no I/O: the fast path puts the parsed `### Learned` lines on its comment records, the sweep's
// REPORT_NO_LEARNED rule asks whether a kit harness REPORT has the heading, and reporting.js checks that a run's
// `.axle/report.md` looks like the contract before it goes on the succeeded `## REPORT coding-agent` comment.

export const REPORT_CONTRACT = 'hub-card-report.v1';
/** Kinds of `## REPORT <kind>` written by a kit harness (6.11.2); `coding-agent` is the runner's state voice. */
export const REPORT_HARNESS_KINDS = Object.freeze(['claude-code', 'cursor', 'codex', 'grok-bot']);
export const LEARNED_KINDS = Object.freeze(['fact', 'rule', 'decision']);
const LEARNED_MAX_ITEMS = 50;
// Same bound as a hub_memory_notes row, so a line can be filed as a note unchanged.
const LEARNED_MAX_CHARS = 1000;

const SECTION_RE = /^###[ \t]+(Done|Verified|Learned|Next)\b[ \t]*$/i;
const LEARNED_RE = /^###[ \t]+Learned\b[ \t]*$/im;
const END_RE = /^(?:#{1,3}[ \t]+\S|RESULT:)/;
const RESULT_RE = /^RESULT:[ \t]*(\S.*)?$/m;
const BULLET_RE = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+(.*)$/;
const PREFIX_RE = /^(rule|decision|fact)[ \t]*:[ \t]*/i;

/** True when the text has a `### Learned` heading. */
export function hasLearned(text) {
  return LEARNED_RE.test(String(text ?? ''));
}

/** True when the text looks like the contract: at least one of its `###` sections or a `RESULT:` line. */
export function isContractBlock(text) {
  const s = String(text ?? '');
  return s.split('\n').some((l) => SECTION_RE.test(l.trim())) || RESULT_RE.test(s);
}

/** One `### Learned` line -> { text, kind }; `rule:` and `decision:` (and `fact:`) prefixes set the kind. */
function learnedItem(raw) {
  let text = String(raw).replace(/\s+/g, ' ').trim();
  let kind = 'fact';
  const m = PREFIX_RE.exec(text);
  if (m) {
    kind = m[1].toLowerCase();
    text = text.slice(m[0].length).trim();
  }
  if (!text) return null;
  return { text: text.slice(0, LEARNED_MAX_CHARS), kind };
}

/**
 * The `### Learned` lines of a report: [{ text, kind: fact|rule|decision }], in order. A bullet starts an item;
 * an indented or plain line continues it. The section ends at the next heading or the `RESULT:` line.
 * Lines inside a fenced code block are skipped. No section: [].
 */
export function learnedLines(text) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const out = [];
  let inSection = false;
  let fenced = false;
  let cur = null;
  const flush = () => {
    if (cur != null) {
      const item = learnedItem(cur);
      if (item && out.length < LEARNED_MAX_ITEMS) out.push(item);
    }
    cur = null;
  };
  for (const line of lines) {
    if (!inSection) {
      if (/^###[ \t]+Learned\b[ \t]*$/i.test(line.trim())) inSection = true;
      continue;
    }
    if (/^[ \t]*(?:[-*+][ \t]+)?(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (END_RE.test(line.trim()) && !BULLET_RE.test(line)) break;
    const b = BULLET_RE.exec(line);
    if (b) {
      flush();
      cur = b[1];
    } else if (line.trim() === '') {
      flush();
    } else if (cur != null) {
      cur += ` ${line.trim()}`;
    } else {
      cur = line.trim();
    }
  }
  flush();
  return out;
}

/** The kind word of a `## REPORT <kind> ...` heading (first word after REPORT), or null. */
export function reportKindOf(text) {
  const m = /^##[ \t]+REPORT\b[ \t]*([^\n]*)/m.exec(String(text ?? '').trimStart());
  if (!m) return null;
  const rest = (m[1] || '').trim();
  return rest ? rest.split(/\s+/)[0].replace(/[^A-Za-z0-9_.:-]/g, '') || null : null;
}

/** `## REPORT` comment by a kit harness kind (never `coding-agent`). `kinds` is the configured harness list. */
export function isHarnessReport(comment, kinds = REPORT_HARNESS_KINDS) {
  if (!comment) return false;
  const text = String(comment.text ?? '');
  const shape = comment.shape ?? (/^##[ \t]+REPORT\b/.test(text.trimStart()) ? 'REPORT' : null);
  if (shape !== 'REPORT') return false;
  const kind = String(comment.kind ?? reportKindOf(text) ?? '').toLowerCase();
  if (!kind || kind === 'coding-agent') return false;
  return kinds.map((k) => String(k).toLowerCase()).includes(kind);
}
