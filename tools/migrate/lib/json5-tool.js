#!/usr/bin/env node
// JSON5 helper for the migration tools.
//   json5-tool.js json   <file>   -> JSON (full values; callers keep the output in 0600 files)
//   json5-tool.js redact <file>   -> JSON with secret-shaped values replaced by <redacted:N>
//   json5-tool.js write  <file>   <- JSON on stdin, written as commented JSON5 (used by convert-overlay.py)
//
// Needs the `json5` module: resolved from NODE_PATH (an OpenClaw install ships one) or a global install.
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const fs = require('fs');
let JSON5;
try {
  JSON5 = require('json5');
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
} catch (e) {
  console.error(
    'json5 module not found; set NODE_PATH to a directory that contains json5/ (an OpenClaw install has one)',
  );
  process.exit(3);
}
const SECRETISH =
  /token|secret|passw|apikey|api_key|api-key|authorization|bearer|credential|cookie|private/i;
function redact(v, k) {
  if (Array.isArray(v)) return v.map((x) => redact(x, k));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [kk, vv] of Object.entries(v)) o[kk] = redact(vv, kk);
    return o;
  }
  if (typeof v === 'string') {
    if (SECRETISH.test(k || '')) return `<redacted:${v.length}>`;
    if (/^(Bearer |ghp_|github_pat_|xox[abp]-|sk-|AIza|ya29\.|AKIA|eyJ|-----BEGIN)/.test(v))
      return `<redacted:${v.length}>`;
    if (v.length >= 40 && !v.includes('/') && /^[A-Za-z0-9+_=-]+$/.test(v))
      return `<redacted:${v.length}>`;
    return v;
  }
  return v;
}
const [mode, file] = process.argv.slice(2);
if (!mode || !file) {
  console.error('usage: json5-tool.js json|redact|write <file>');
  process.exit(2);
}
if (mode === 'write') {
  const data = JSON.parse(fs.readFileSync(0, 'utf8'));
  const header = data.__comment ? `// ${data.__comment}\n` : '';
  delete data.__comment;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  fs.writeFileSync(file, header + JSON5.stringify(data, null, 2) + '\n', { mode: 0o600 });
  process.exit(0);
}
const doc = JSON5.parse(fs.readFileSync(file, 'utf8'));
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
process.stdout.write(JSON.stringify(mode === 'redact' ? redact(doc, '') : doc, null, 1) + '\n');
