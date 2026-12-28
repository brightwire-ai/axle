export function note(text) {
  return { kind: 'note', text: String(text ?? '') };
}

export function link(text) {
  return { kind: 'link', text: String(text ?? '') };
}

export function log(text) {
  return { kind: 'log', text: String(text ?? '') };
}

export function pass(evidence, reason) {
  return { status: 'pass', evidence: evidence || [], ...(reason ? { reason } : {}) };
}

export function fail(reason, evidence = []) {
  return { status: 'fail', reason, evidence };
}

export function skip(reason, evidence = []) {
  return { status: 'skip', reason, evidence };
}

export function mutationsAllowed(env) {
  return env?.AXLE_VERIFY_ALLOW_MUTATIONS === '1';
}
