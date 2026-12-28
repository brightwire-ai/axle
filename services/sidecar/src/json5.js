// Minimal JSON5 reader for OpenClaw overlay files (agents.local.json5 and
// friends): comments (// and /* */), unquoted identifier keys, single-quoted
// strings, trailing commas. Output is plain JSON via JSON.parse. Writing goes
// through JSON.stringify (valid JSON5) with a header comment; the sidecar never
// re-emits the tenant's comments, so it keeps the original file as
// <file>.prev for one generation.

export function json5ToJson(text) {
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
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          } else s += '\\' + e;
          i += 2;
          continue;
        }
        if (text[i] === '"' && q === "'") s += '\\"';
        else s += text[i];
        i++;
      }
      i++;
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      out += s + '"';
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
      // Trailing comma: skip whitespace and comments to see what follows.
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

export function parseJson5(text) {
  const json = json5ToJson(text);
  if (!json.trim()) return {};
  return JSON.parse(json);
}
