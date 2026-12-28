// Minimal YAML subset reader/writer for fleet files the Control API edits or
// reads (PRD 12.3, 13.3): nested maps, lists of scalars or maps, scalars,
// comments. Enough for spokes/<slug>/values.yaml budgets, modules.yaml,
// hub/values.yaml tenant policy sets and policies/delegation.yaml. Anchors,
// multi-line strings and flow collections are out of scope; a file using them
// is edited textually (see fleet.js), never re-serialised wholesale.

function scalar(raw) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s.startsWith('[') && s.endsWith(']'))
    return s
      .slice(1, -1)
      .split(',')
      .map((x) => scalar(x))
      .filter((x) => x !== null);
  return s;
}

function stripComment(line) {
  // Drop a trailing comment; keep '#' inside quotes.
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** Parse the subset. Throws on structures it does not understand. */
export function parseYaml(text) {
  const lines = [];
  const rawLines = String(text).split(/\r?\n/);
  for (let r = 0; r < rawLines.length; r++) {
    const raw = rawLines[r];
    const l = stripComment(raw).replace(/\s+$/, '');
    if (!l.trim()) continue;
    const indent = l.match(/^ */)[0].length;
    // Block scalar (`key: |` or `key: >`): swallow the more-indented lines that
    // follow into one string value (PEM keys, multi-line notes in fleet files).
    const block = /^([^:]+):\s*([|>])[-+]?\s*$/.exec(l.trim());
    if (block) {
      const body = [];
      let bodyIndent = null;
      while (r + 1 < rawLines.length) {
        const next = rawLines[r + 1];
        if (next.trim() === '') {
          body.push('');
          r++;
          continue;
        }
        const ni = next.match(/^ */)[0].length;
        if (ni <= indent) break;
        if (bodyIndent === null) bodyIndent = ni;
        body.push(next.slice(bodyIndent));
        r++;
      }
      while (body.length && body[body.length - 1] === '') body.pop();
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const value = block[2] === '|' ? body.join('\n') + '\n' : body.join(' ');
      lines.push({ indent, text: `${block[1].trim()}: ${JSON.stringify(value)}` });
      continue;
    }
    lines.push({ indent, text: l.trim() });
  }
  let i = 0;
  function block(indent) {
    if (i >= lines.length) return null;
    if (lines[i].text.startsWith('- ')) return list(indent);
    return map(indent);
  }
  function map(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith('- ')) {
      const m = /^([^:]+):(?:\s+(.*))?$/.exec(lines[i].text);
      if (!m) throw new Error(`yaml: cannot parse line "${lines[i].text}"`);
      const key = m[1].trim().replace(/^["']|["']$/g, '');
      const rest = m[2];
      i++;
      if (rest !== undefined && rest !== '') out[key] = scalar(rest);
      else if (i < lines.length && lines[i].indent > indent) out[key] = block(lines[i].indent);
      else if (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith('- '))
        out[key] = list(indent);
      else out[key] = null;
    }
    return out;
  }
  function list(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith('- ')) {
      const rest = lines[i].text.slice(2).trim();
      const kv = /^([^:]+):(?:\s+(.*))?$/.exec(rest);
      if (kv && !/^["']/.test(rest)) {
        // list item is a map; rewrite the first line as an indented key
        lines[i] = { indent: indent + 2, text: rest };
        out.push(map(indent + 2));
      } else {
        i++;
        out.push(scalar(rest));
      }
    }
    return out;
  }
  const v = block(lines[0]?.indent ?? 0);
  if (i < lines.length) throw new Error(`yaml: unexpected content at "${lines[i].text}"`);
  return v ?? {};
}

/** Read a dotted path from a parsed document. */
export function getPath(doc, path) {
  return path
    .split('.')
    .reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), doc);
}
