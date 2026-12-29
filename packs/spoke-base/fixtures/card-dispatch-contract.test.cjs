// Card-dispatch contract: example cards in spoke-base skills parse, and no skill teaches a
// runners POST body with keys other than card / cardId (site_preview_push excepted).
// Port of axle services/control-api/src/card-dispatch.js rules used by spoke coding cards.
// Run: node --test spoke-base/fixtures/card-dispatch-contract.test.cjs
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['skills', 'groups', 'defaults'].map((d) => path.join(ROOT, d));
const TITLE_MAX = 120;
const MIN_BRIEF = 20;
const DISPATCH_TIMEOUT_MIN = 60;
const DISPATCH_TIMEOUT_MAX = 3600;
const SECTION_NAMES = ['BRIEF', 'SCOPE', 'VERIFY', 'BUDGET'];
const CONTROL_HEADINGS = ['SCOPE', 'VERIFY', 'BUDGET', 'OWNS'];
const PLACEHOLDER_PATH_RE = /\/<[A-Za-z0-9_.-]+>|<[A-Za-z0-9_.-]+>\//;
const MAX_OWNS = 20;
const SOURCE_PATTERNS = [
  /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/,
  /\bADR-\d{3}\b/i,
  /\bdocs\/status\/[A-Za-z0-9_.-]+\.md\b/,
  /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/,
];
const REQUIRED_EXAMPLE_SKILLS = [
  'skills/board-conventions/SKILL.md',
  'skills/wiki-upkeep/SKILL.md',
  'skills/prd-draft/SKILL.md',
];
const VERIFY_COMMAND_BINS = new Set([
  'cd',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'node',
  'git',
  'gh',
  'curl',
  'wget',
  'make',
  'cmake',
  'python',
  'python3',
  'pip',
  'pip3',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'sh',
  'bash',
  'zsh',
  'echo',
  'cat',
  'ls',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'touch',
  'sed',
  'awk',
  'grep',
  'find',
  'xargs',
  'go',
  'cargo',
  'rustc',
  'mvn',
  'gradle',
  'dotnet',
  'php',
  'composer',
  'ruby',
  'gem',
  'bundle',
  'java',
  'jq',
  'ssh',
  'scp',
  'rsync',
  'tar',
  'zip',
  'unzip',
  'tsc',
  'eslint',
  'prettier',
  'vitest',
  'jest',
  'pytest',
  'sudo',
  'apt',
  'brew',
  'export',
  'source',
  'env',
  'chmod',
  'head',
  'tail',
  'sort',
  'tee',
]);

function fenceOpen(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[2];
  if (marker[0] === '`' && m[3].includes('`')) return null;
  return { char: marker[0], len: marker.length };
}

function fenceClose(line, open) {
  const m = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m || !open) return false;
  return m[2][0] === open.char && m[2].length >= open.len;
}

function bulletText(line) {
  return line.replace(/^[-*]\s+/, '').trim();
}

function appendSection(sections, current, line) {
  if (!current || sections[current] == null) return;
  sections[current] += (sections[current] ? '\n' : '') + line;
}

function sectionMap(description) {
  const sections = { BRIEF: null, SCOPE: null, VERIFY: null, BUDGET: null };
  let current = null;
  for (const line of String(description || '')
    .replace(/\r\n/g, '\n')
    .split('\n')) {
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(line.trim());
    if (heading) {
      const name = heading[1].toUpperCase();
      if (SECTION_NAMES.includes(name)) {
        current = sections[name] == null ? name : null;
        if (current) sections[current] = '';
        continue;
      }
    }
    if (current) sections[current] += (sections[current] ? '\n' : '') + line;
  }
  return sections;
}

function sectionMapData(description) {
  const sections = { BRIEF: null, SCOPE: null, VERIFY: null, BUDGET: null, OWNS: null };
  let current = null;
  let fence = null;
  for (const line of String(description || '')
    .replace(/\r\n/g, '\n')
    .split('\n')) {
    if (fence) {
      if (fenceClose(line, fence)) fence = null;
      appendSection(sections, current, line);
      continue;
    }
    const opened = fenceOpen(line);
    if (opened) {
      fence = opened;
      appendSection(sections, current, line);
      continue;
    }
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(line.trim());
    if (heading) {
      const name = heading[1].toUpperCase();
      if (name === 'BRIEF' || CONTROL_HEADINGS.includes(name)) {
        if (name !== 'BRIEF' && sections[name] != null) {
          const err = new Error(`card has a second ## ${name} heading; fence the quoted text`);
          err.code = 400;
          throw err;
        }
        if (sections[name] != null) {
          current = null;
          continue;
        }
        current = name;
        sections[current] = '';
        continue;
      }
    }
    appendSection(sections, current, line);
  }
  return sections;
}

function ownsFromSection(text) {
  const owns = [];
  let fence = null;
  for (const raw of String(text || '').split('\n')) {
    if (fence) {
      if (fenceClose(raw, fence)) fence = null;
      continue;
    }
    const opened = fenceOpen(raw);
    if (opened) {
      fence = opened;
      continue;
    }
    const line = raw.trim();
    if (/^[-*]\s+/.test(line)) owns.push(bulletText(line));
  }
  return owns;
}

function ownsFromHeading(description) {
  const owns = [];
  let inOwns = false;
  for (const raw of String(description || '').split('\n')) {
    const line = raw.trim();
    if (/^##\s+OWNS\s*$/i.test(line)) {
      inOwns = true;
      continue;
    }
    if (!inOwns) continue;
    if (/^##\s+/.test(line)) {
      inOwns = false;
      continue;
    }
    if (/^[-*]\s+/.test(line)) owns.push(bulletText(line));
    else if (line && !/^owns\s*:/i.test(line)) inOwns = false;
  }
  return owns;
}

function parseScope(text) {
  const owns = [];
  let repo = '';
  let base = '';
  let agent = '';
  let inOwns = false;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^owns\s*:/i.test(line)) {
      inOwns = true;
      const rest = line.replace(/^owns\s*:/i, '').trim();
      if (rest) owns.push(bulletText(rest));
      continue;
    }
    if (inOwns && /^[-*]\s+/.test(line)) {
      owns.push(bulletText(line));
      continue;
    }
    inOwns = false;
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === 'repo') repo = value;
    else if (key === 'base') base = value;
    else if (key === 'agent') agent = value;
  }
  return { repo, base, agent, owns };
}

function parseBudget(text) {
  const out = { budgetUsd: null, timeoutSeconds: null, tier: '', runner: 'coding' };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === 'budget_usd') out.budgetUsd = Number(value);
    else if (key === 'timeout_seconds') out.timeoutSeconds = Number(value);
    else if (key === 'tier') out.tier = value;
    else if (key === 'runner') out.runner = value;
  }
  return out;
}

function parseVerify(text) {
  return String(text || '')
    .split('\n')
    .map((line) => bulletText(line.trim()))
    .filter(Boolean);
}

function verifyFirstWord(raw) {
  return raw
    .replace(/^[\s`"']*/, '')
    .split(/\s+/)[0]
    .replace(/[`'".,;:]+$/, '')
    .toLowerCase();
}

function safeRelPath(p) {
  if (
    typeof p !== 'string' ||
    p.length === 0 ||
    p.startsWith('/') ||
    p.startsWith('~') ||
    /^[A-Za-z]:/.test(p)
  )
    return false;
  if (p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  return parts.length > 0 && parts.every((seg) => seg.length > 0 && seg !== '..' && seg !== '.');
}

function classifyVerifyLine(line) {
  const raw = String(line ?? '').trim();
  if (!raw) return { kind: 'text' };
  if (!VERIFY_COMMAND_BINS.has(verifyFirstWord(raw))) return { kind: 'text' };
  const parts = raw.split('&&');
  if (parts.some((p) => !p.trim())) return { kind: 'refuse', reason: 'empty step' };
  let cwd = '';
  let steps = 0;
  for (const seg of parts.map((p) => p.trim())) {
    if (/["'`]/.test(seg)) return { kind: 'refuse', reason: 'quoted' };
    if (/^cd\s+/i.test(seg)) {
      if (cwd || steps) return { kind: 'refuse', reason: 'cd' };
      const dir = seg.slice(2).trim();
      if (!safeRelPath(dir)) return { kind: 'refuse', reason: 'cd path' };
      cwd = dir;
      continue;
    }
    if (seg === 'npm ci' || seg === 'npm test') {
      steps += 1;
      continue;
    }
    return { kind: 'refuse', reason: `bad step ${seg}` };
  }
  if (!steps) return { kind: 'refuse', reason: 'no npm' };
  return { kind: 'command', cwd };
}

function titleFromBrief(brief) {
  const line =
    brief
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || '';
  return line.slice(0, TITLE_MAX).trim();
}

function parseCardBrief(description, { briefIsData = false } = {}) {
  if (typeof description !== 'string' || !description.trim()) {
    const err = new Error('card could not be read');
    err.code = 400;
    throw err;
  }
  const sections = briefIsData ? sectionMapData(description) : sectionMap(description);
  if (sections.BRIEF == null || !sections.BRIEF.trim()) {
    const err = new Error('card is missing BRIEF');
    err.code = 400;
    throw err;
  }
  const brief = sections.BRIEF.trim();
  if (brief.length < MIN_BRIEF) {
    const err = new Error('card BRIEF is too short');
    err.code = 400;
    throw err;
  }
  const title = titleFromBrief(brief);
  if (title.length < 3) {
    const err = new Error(`card BRIEF title is required (3-${TITLE_MAX} chars)`);
    err.code = 400;
    throw err;
  }
  const scope = parseScope(sections.SCOPE || '');
  const owns = [...scope.owns];
  const headingOwns = briefIsData
    ? ownsFromSection(sections.OWNS || '')
    : ownsFromHeading(description);
  for (const glob of headingOwns) {
    if (!owns.includes(glob)) owns.push(glob);
  }
  const budget = parseBudget(sections.BUDGET || '');
  const runner = (budget.runner || 'coding').toLowerCase();
  if (runner !== 'coding' && runner !== 'subagent') {
    const err = new Error('card runner must be coding or subagent');
    err.code = 400;
    throw err;
  }
  if (runner === 'coding' && !scope.repo) {
    const err = new Error('card is missing SCOPE.repo');
    err.code = 400;
    throw err;
  }
  if (runner === 'subagent' && !scope.agent) {
    const err = new Error('card is missing SCOPE.agent');
    err.code = 400;
    throw err;
  }
  if (budget.budgetUsd == null || !Number.isFinite(budget.budgetUsd) || budget.budgetUsd <= 0) {
    const err = new Error('card is missing BUDGET.budget_usd');
    err.code = 400;
    throw err;
  }
  if (
    budget.timeoutSeconds != null &&
    budget.timeoutSeconds !== '' &&
    (!Number.isInteger(budget.timeoutSeconds) ||
      budget.timeoutSeconds < DISPATCH_TIMEOUT_MIN ||
      budget.timeoutSeconds > DISPATCH_TIMEOUT_MAX)
  ) {
    const err = new Error(
      `card timeout_seconds must be an integer between ${DISPATCH_TIMEOUT_MIN} and ${DISPATCH_TIMEOUT_MAX}`,
    );
    err.code = 400;
    throw err;
  }
  if (budget.tier && budget.tier !== 'budget' && budget.tier !== 'premium') {
    const err = new Error('card tier must be budget or premium');
    err.code = 400;
    throw err;
  }
  const verify = sections.VERIFY == null ? [] : parseVerify(sections.VERIFY);
  for (const v of verify) {
    if (classifyVerifyLine(v).kind === 'refuse') {
      const err = new Error(`VERIFY ${JSON.stringify(String(v).slice(0, 120))} is refused`);
      err.code = 400;
      throw err;
    }
  }
  if (PLACEHOLDER_PATH_RE.test(brief)) {
    const err = new Error('BRIEF names a placeholder path with a <...> segment');
    err.code = 400;
    throw err;
  }
  if (owns.some((glob) => /[<>]/.test(String(glob)))) {
    const err = new Error('OWNS contains a placeholder <...> segment');
    err.code = 400;
    throw err;
  }
  return { brief, title, repo: scope.repo, agent: scope.agent, owns, verify, budget, runner };
}

/** Fenced blocks that look like example cards (contain ## BRIEF and ## BUDGET). Nested fences by length. */
function extractExampleCards(markdown) {
  const lines = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const cards = [];
  let i = 0;
  while (i < lines.length) {
    const opened = fenceOpen(lines[i]);
    if (!opened) {
      i += 1;
      continue;
    }
    const start = i + 1;
    let j = start;
    const body = [];
    // Close only on a fence at least as long as the opener (nested shorter fences are body).
    while (j < lines.length) {
      if (fenceClose(lines[j], opened)) break;
      body.push(lines[j]);
      j += 1;
    }
    const text = body.join('\n');
    if (/^ {0,3}##\s+BRIEF\s*$/m.test(text) && /^ {0,3}##\s+BUDGET\s*$/m.test(text)) {
      cards.push({ text, startLine: start + 1 });
    }
    i = j + 1;
  }
  return cards;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, out);
    else if (/\.(md|ya?ml|json|js|cjs|mjs|ts)$/i.test(ent.name)) out.push(p);
  }
  return out;
}

/** Balanced `{...}` slices in `text`, outer objects first (nested braces included in the slice). */
function braceObjects(text) {
  const out = [];
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inStr = null;
    let esc = false;
    for (let j = i; j < s.length; j += 1) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === inStr) inStr = null;
        continue;
      }
      if (c === '"' || c === "'") {
        inStr = c;
        continue;
      }
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(s.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/** Top-level keys of one brace object: "key":, bare key:, or `{a, b, c}` / `{a, b: true, c}` shorthand. */
function objectKeys(block) {
  const keys = [];
  const inner = String(block || '')
    .replace(/^\{|\}$/g, '')
    .trim();
  if (!inner) return keys;
  // Shorthand list: repo, title, body, task, review: true, card
  if (!inner.includes('\n') && !/"/.test(inner)) {
    for (const part of inner.split(',')) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::|$)/.exec(part);
      if (m) keys.push(m[1]);
    }
    return keys;
  }
  let depth = 0;
  let inStr = null;
  let esc = false;
  let i = 0;
  while (i < inner.length) {
    const c = inner[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      i += 1;
      continue;
    }
    if (depth === 0) {
      const quoted = /^"([A-Za-z_][A-Za-z0-9_]*)"\s*:/.exec(inner.slice(i));
      if (quoted) {
        keys.push(quoted[1]);
        i += quoted[0].length;
        continue;
      }
      const bare = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(inner.slice(i));
      if (bare && (i === 0 || /[\s,{]/.test(inner[i - 1] || '{'))) {
        keys.push(bare[1]);
        i += bare[0].length;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      inStr = c;
      i += 1;
      continue;
    }
    if (c === '{' || c === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === '}' || c === ']') {
      depth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return keys;
}

/** Line ranges covered by fenced example cards (contain ## BRIEF). */
function exampleCardLineRanges(lines) {
  const ranges = [];
  let i = 0;
  while (i < lines.length) {
    const opened = fenceOpen(lines[i]);
    if (!opened) {
      i += 1;
      continue;
    }
    const start = i;
    let j = i + 1;
    const body = [];
    while (j < lines.length) {
      if (fenceClose(lines[j], opened)) break;
      body.push(lines[j]);
      j += 1;
    }
    const text = body.join('\n');
    if (/^ {0,3}##\s+BRIEF\s*$/m.test(text)) ranges.push([start, j]);
    i = j + 1;
  }
  return ranges;
}

function lineInRanges(lineIdx, ranges) {
  return ranges.some(([a, b]) => lineIdx >= a && lineIdx <= b);
}

/** True when the line is a runners POST (not GET .../runners/<id> or ?query). */
function isRunnersPostLine(line) {
  if (!/\/runners\b(?![/?])/.test(line)) return false;
  if (!/\bPOST\b/i.test(line) && !/control_api_request/i.test(line)) return false;
  return true;
}

/** Line ranges of non-example fenced blocks (``` / ~~~), for nearby runners body JSON. */
function nonExampleFenceRanges(lines, cardRanges) {
  const ranges = [];
  let i = 0;
  while (i < lines.length) {
    const opened = fenceOpen(lines[i]);
    if (!opened) {
      i += 1;
      continue;
    }
    const start = i;
    let j = i + 1;
    while (j < lines.length) {
      if (fenceClose(lines[j], opened)) break;
      j += 1;
    }
    if (!lineInRanges(start, cardRanges)) ranges.push([start, j]);
    i = j + 1;
  }
  return ranges;
}

function findBadRunnerBodies(text) {
  const hits = [];
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const cardRanges = exampleCardLineRanges(lines);
  const fenceRanges = nonExampleFenceRanges(lines, cardRanges);
  for (let i = 0; i < lines.length; i += 1) {
    if (lineInRanges(i, cardRanges)) continue;
    const line = lines[i];
    if (!isRunnersPostLine(line)) continue;
    // site_preview_push may post a cardless runners body; skip when that tool is the poster.
    if (/site_preview_push/.test(line)) continue;
    const from = Math.max(0, i - 15);
    const to = Math.min(lines.length, i + 16);

    const badKeys = new Set();
    // Brace objects in nearby non-example fences (wiki/coder-dispatch JSON before the POST).
    for (const [fs, fe] of fenceRanges) {
      if (fe < from || fs >= to) continue;
      const fenceText = lines.slice(fs + 1, fe).join('\n');
      for (const block of braceObjects(fenceText)) {
        for (const key of objectKeys(block)) {
          if (key !== 'card' && key !== 'cardId' && key !== 'submission') badKeys.add(key);
        }
      }
    }
    // Same-line braces and shorthand (engineering AGENTS.md).
    for (const block of braceObjects(line)) {
      for (const key of objectKeys(block)) {
        if (key !== 'card' && key !== 'cardId' && key !== 'submission') badKeys.add(key);
      }
    }
    // Same-line body field after the route, e.g. with `review: true` (content-edit).
    const afterRoute = line.replace(/^[\s\S]*?\/runners\b(?![/?])/, '');
    for (const m of afterRoute.matchAll(/\bwith\s+`([A-Za-z_][A-Za-z0-9_]*)\s*:/gi)) {
      const key = m[1];
      if (key !== 'card' && key !== 'cardId' && key !== 'submission') badKeys.add(key);
    }
    if (badKeys.size) {
      hits.push({ line: i + 1, keys: [...badKeys].sort(), snippet: line.trim().slice(0, 120) });
    }
  }
  return hits;
}

function briefHasAcceptedSource(brief) {
  return SOURCE_PATTERNS.some((re) => re.test(String(brief || '')));
}

const SKILL_FILES = [
  'skills/coder-dispatch/SKILL.md',
  'skills/cards-from-plan/SKILL.md',
  'skills/board-conventions/SKILL.md',
  'skills/wiki-upkeep/SKILL.md',
  'skills/prd-draft/SKILL.md',
  'skills/card-execute/SKILL.md',
  'skills/website-module/SKILL.md',
  'skills/website-module/references/content-edit.md',
  'defaults/personas/engineering/AGENTS.md',
  'defaults/personas/engineering/SOUL.md',
].map((p) => path.join(ROOT, p));

test('example cards in changed skills parse in both briefIsData modes with the same owns', () => {
  const perFile = new Map();
  for (const file of SKILL_FILES) {
    if (!fs.existsSync(file)) continue;
    const rel = path.relative(ROOT, file);
    const md = fs.readFileSync(file, 'utf8');
    const cards = extractExampleCards(md);
    perFile.set(rel, cards.length);
    for (const card of cards) {
      const off = parseCardBrief(card.text, { briefIsData: false });
      const on = parseCardBrief(card.text, { briefIsData: true });
      assert.deepEqual(
        on.owns.slice().sort(),
        off.owns.slice().sort(),
        `${rel}:${card.startLine} owns differ across briefIsData modes`,
      );
      assert.ok(
        off.owns.length > 0 || off.agent,
        `${rel}: coding/subagent card needs owns or agent`,
      );
      assert.ok(
        off.owns.length <= MAX_OWNS,
        `${rel}:${card.startLine} owns ${off.owns.length} exceeds MAX_OWNS ${MAX_OWNS}`,
      );
      assert.ok(!PLACEHOLDER_PATH_RE.test(off.brief), `${rel}: BRIEF must not use /<...> paths`);
      assert.ok(!off.owns.some((g) => /[<>]/.test(g)), `${rel}: owns must not contain < or >`);
      assert.ok(
        briefHasAcceptedSource(off.brief),
        `${rel}:${card.startLine} BRIEF needs a Source matching owner/repo#N, ADR-00N, docs/status/NAME.md, or owner/repo:path/file`,
      );
    }
  }
  for (const rel of REQUIRED_EXAMPLE_SKILLS) {
    assert.ok(
      (perFile.get(rel) || 0) >= 1,
      `expected at least one example card in ${rel}, found ${perFile.get(rel) || 0}`,
    );
  }
});

test('no runners POST body teaches keys other than card or cardId (site_preview_push excepted)', () => {
  const files = SCAN_DIRS.flatMap((d) => walkFiles(d));
  const bad = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const hit of findBadRunnerBodies(text)) {
      bad.push(`${path.relative(ROOT, file)}:${hit.line} keys=${hit.keys.join(',')}`);
    }
  }
  assert.equal(bad.length, 0, bad.join('\n'));
});
