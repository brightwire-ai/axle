import { readFileSync } from 'node:fs';
import { fail, note, pass, skip } from '../lib/outcome.mjs';

export const id = 'backup-dr';

const SECRET =
  /-----BEGIN |Bearer\s+[A-Za-z0-9._~+/=-]|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

function objectRef(value) {
  if (typeof value !== 'string' || value.length > 300) return '';
  if (/^(gs|az):\/\/[A-Za-z0-9._/-]+$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search) return '';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

export async function run(ctx) {
  const file = ctx.env.AXLE_BACKUP_EVIDENCE || '';
  if (!file) return skip('AXLE_BACKUP_EVIDENCE is not set');
  if (/[\0\n]/.test(file)) return fail('AXLE_BACKUP_EVIDENCE is not a file path');
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return fail('AXLE_BACKUP_EVIDENCE could not be read');
  }
  if (SECRET.test(raw)) return fail('evidence file contains secret-looking material');
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return fail('AXLE_BACKUP_EVIDENCE is not JSON');
  }
  const ref = objectRef(doc?.backup?.object);
  if (!ref) return fail('backup evidence has no object URL');
  if (doc?.restore?.verified !== true) return fail('restore evidence is not verified');
  const evidence = [note(`backup ${ref}`), note('restore verified')];
  if (Number.isFinite(doc.backup.bytes)) evidence.push(note(`backup bytes ${doc.backup.bytes}`));
  const when = doc.restore.drillAt;
  if (typeof when === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(when))
    evidence.push(note(`drill ${when.slice(0, 40)}`));
  return pass(evidence);
}

export default { id, run };
