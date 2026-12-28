import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clip, redact } from './redact.mjs';
import { validateResult } from './schema.mjs';

const FILE_RE = /^[a-z][a-z0-9-]{0,63}\.RESULT\.json$/;

export function resultFileName(checkId) {
  return `${checkId}.RESULT.json`;
}

export function finalizeResult(partial, env) {
  const evidence = [];
  for (const item of partial.evidence || []) {
    const text = clip(redact(item?.text, env), 2000);
    if (!text) continue;
    if (item.kind !== 'link' && item.kind !== 'log' && item.kind !== 'note') continue;
    evidence.push({ kind: item.kind, text });
    if (evidence.length === 20) break;
  }
  const result = {
    checkId: partial.checkId,
    status: partial.status,
    timestamp: partial.timestamp,
    evidence,
    cardKey: partial.cardKey,
  };
  if (partial.reason) {
    const reason = clip(redact(partial.reason, env), 500);
    if (reason) result.reason = reason;
  }
  const errors = validateResult(result);
  if (errors.length)
    throw new Error(`RESULT ${partial.checkId || '(missing)'} is invalid: ${errors.join('; ')}`);
  return result;
}

export function writeResult(outDir, result) {
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, resultFileName(result.checkId));
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return file;
}

export function readResults(outDir) {
  const valid = [];
  const invalid = [];
  let names = [];
  try {
    names = readdirSync(outDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { valid, invalid };
    throw err;
  }
  for (const name of names) {
    if (!FILE_RE.test(name)) continue;
    const file = path.join(outDir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      invalid.push({ file: name, errors: ['invalid JSON'] });
      continue;
    }
    const errors = validateResult(parsed);
    if (errors.length) invalid.push({ file: name, errors });
    else valid.push(parsed);
  }
  return { valid, invalid };
}
