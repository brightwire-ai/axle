'use strict';

// Minimal JSON5 reader for the gateway overlay (specialists.local.json5): comments,
// unquoted keys, single quotes, trailing commas. Same contract as artifact-outbox/sidecar.

function json5ToJson(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      let s = '"';
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === '\\') {
          const e = text[i + 1];
          if (e === q) s += q === "'" ? "'" : '\\"';
          else if (e === '\n') {
            /* line continuation */
          } else s += `\\${e}`;
          i += 2;
          continue;
        }
        if (text[i] === '"' && q === "'") s += '\\"';
        else s += text[i];
        i++;
      }
      i++;
      out += `${s}"`;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++;
      const word = text.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(text[k])) k++;
      if (text[k] === ':' && !['true', 'false', 'null'].includes(word)) {
        out += `"${word}"`;
        i = j;
        continue;
      }
      if (word === 'Infinity' || word === 'NaN') throw new Error(`json5: ${word} is not supported`);
      out += word;
      i = j;
      continue;
    }
    if (c === ',') {
      let k = i + 1;
      for (;;) {
        while (k < n && /\s/.test(text[k])) k++;
        if (text[k] === '/' && text[k + 1] === '/') {
          while (k < n && text[k] !== '\n') k++;
          continue;
        }
        if (text[k] === '/' && text[k + 1] === '*') {
          k += 2;
          while (k < n && !(text[k] === '*' && text[k + 1] === '/')) k++;
          k += 2;
          continue;
        }
        break;
      }
      if (text[k] === '}' || text[k] === ']') {
        i++;
        continue;
      }
    }
    if (c === '+' && /\d/.test(next)) {
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function parseJson5(text) {
  const json = json5ToJson(text);
  if (!json.trim()) return {};
  return JSON.parse(json);
}

module.exports = { parseJson5 };
