// rollout.snag scan (gateway rollout queue PRD 4.8 / R12, plan card GR01): the one snag counter P0
// baselines and G1 counts down to zero. A digest-cadence job calls scanSnags(): for every tenant
// namespace (the hub gateway included) it reads the gateway pods through the Diagnostics lane the
// Control API already holds — pod summaries for the gateway container's termination times, the
// capped, redacted pod-log read for the log text — so nothing here needs a new Kubernetes permission.
// A hit is a `GatewayDrainingError` or "I hit a snag" line timestamped within SNAG_WINDOW_SECONDS
// after a gateway container termination recorded in the pod status (the restart of a live pod, or the
// container's own terminated state). Each hit appends one audit row `rollout.snag` carrying the slug,
// pod, both timestamps and the redacted matched line; `rollout.` is a digest event prefix, so the
// digest prints the snag count per spoke. The window opens at the recorded termination: the drain
// markers logged by the terminated instance itself before it exited are the terminated pod's own
// previous log, out of this scan's scope by construction (the read that exists covers one container).

import { createHash } from 'node:crypto';
import { log } from './log.js';
import { redactSecrets } from './redact.js';

export const SNAG_WINDOW_SECONDS = 360;
export const SNAG_MARKER_RE = /GatewayDrainingError|I hit a snag/;
const LINE_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)\b/;
const LINE_CAP = 300;
// The Diagnostics log read refuses sinceSeconds above one day (SINCE_MAX_SECONDS there).
const SINCE_CAP_SECONDS = 86400;
const ACTOR = { kind: 'hub' };

/** Leading RFC 3339 UTC timestamp of a gateway log line, or null (the same stream gateway-quiet.sh greps). */
export function parseLineTimestamp(line) {
  const m = LINE_TS_RE.exec(String(line));
  return m ? Date.parse(m[1]) : null;
}

/** Gateway container terminations of a summarized pod (Diagnostics.pods): the last terminated instance of a restarted container, plus the current one when it is terminated. */
export function gatewayTerminations(pod) {
  const container = (pod?.containers || []).find((c) => c?.name === 'gateway');
  if (!container) return [];
  const out = [];
  if (container.lastState?.finishedAt) out.push(container.lastState.finishedAt);
  if (container.state === 'terminated' && container.finishedAt) out.push(container.finishedAt);
  return out.filter((t) => Number.isFinite(Date.parse(t)));
}

/** Hits in one gateway log read: marker lines timestamped inside the window after any recorded termination. */
export function snagHits({ terminations, text, windowSeconds = SNAG_WINDOW_SECONDS }) {
  const starts = (terminations || []).map((t) => Date.parse(t)).filter((t) => Number.isFinite(t));
  if (!starts.length) return [];
  const hits = [];
  for (const raw of String(text || '').split('\n')) {
    if (!SNAG_MARKER_RE.test(raw)) continue;
    const at = parseLineTimestamp(raw);
    if (at == null) continue; // an untimestamped line cannot be placed in the window
    const start = starts.find((t) => at >= t && at - t <= windowSeconds * 1000);
    if (start == null) continue;
    const line = redactSecrets(raw).text.trim();
    hits.push({
      terminatedAt: new Date(start).toISOString(),
      hitAt: new Date(at).toISOString(),
      line: line.length > LINE_CAP ? `${line.slice(0, LINE_CAP)}…` : line,
    });
  }
  return hits;
}

/**
 * One pass over every tenant namespace. `seen` is the caller's dedupe state across passes (digest
 * cadence): a fingerprint of namespace, pod, both timestamps and the matched line, pruned when the
 * pod that produced it is gone, so one hit is one row however often the scan runs.
 */
export async function scanSnags({
  diagnostics,
  audit,
  seen = new Set(),
  now = Date.now,
  tailLines = 500,
}) {
  if (!diagnostics?.enabled || !audit?.append) return { namespaces: 0, appended: 0, skipped: true };
  const maxTail = diagnostics.cfg?.logMaxTailLines;
  const tail = maxTail ? Math.min(tailLines, maxTail) : tailLines;
  let namespaces = 0;
  let appended = 0;
  for (const { namespace, kind, slug } of await diagnostics.namespaces()) {
    if (kind !== 'tenant') continue;
    namespaces += 1;
    let pods;
    try {
      pods = (await diagnostics.pods(namespace)).pods;
    } catch (err) {
      log.warn('rollout snag pod list failed', { namespace, error: err.message });
      continue;
    }
    const live = new Set();
    for (const pod of pods) {
      const terminations = gatewayTerminations(pod);
      if (!terminations.length || !pod.name) continue;
      const earliest = Math.min(...terminations.map((t) => Date.parse(t)));
      const sinceSeconds = Math.min(
        SINCE_CAP_SECONDS,
        Math.max(1, Math.ceil((now() - earliest) / 1000)),
      );
      let text;
      try {
        text = (
          await diagnostics.logs(
            namespace,
            pod.name,
            { container: 'gateway', tailLines: tail, sinceSeconds },
            ACTOR,
          )
        ).text;
      } catch (err) {
        log.warn('rollout snag log read failed', { namespace, pod: pod.name, error: err.message });
        continue;
      }
      for (const hit of snagHits({ terminations, text })) {
        const id = `${namespace}/${pod.name}/${hit.terminatedAt}/${hit.hitAt}/${createHash('sha256').update(hit.line).digest('hex').slice(0, 16)}`;
        live.add(id);
        if (seen.has(id)) continue;
        seen.add(id);
        await audit.append({
          slug,
          event: 'rollout.snag',
          actor: 'hub',
          subject: `${namespace}/${pod.name}/gateway`,
          data: {
            namespace,
            pod: pod.name,
            terminatedAt: hit.terminatedAt,
            hitAt: hit.hitAt,
            line: hit.line,
          },
        });
        appended += 1;
      }
    }
    for (const id of [...seen]) {
      if (id.startsWith(`${namespace}/`) && !live.has(id)) seen.delete(id);
    }
  }
  return { namespaces, appended };
}
