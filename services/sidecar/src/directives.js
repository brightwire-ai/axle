// Directive channel, spoke side (ADR-003 channel 2). Polls ConfigMap
// axle-directives, executes the directive in the axle.dev/directive annotation
// exactly once, records the result in axle.dev/directive-result and in
// data.last-result, and reports it to the Control API. Anything outside the
// manifest is rejected, never executed.

import { log } from './log.js';

export const MANIFEST = Object.freeze([
  'restart',
  'reload-config',
  'run-diagnostic',
  'rotate-tokens',
  'pause',
  'resume',
  'apply-overlay-patch',
  'run-turn',
  'run-subagent',
  'archive-personas',
  'chat-turn',
  'hub-notice',
  'hub-agent-post',
  'verify-turn',
  'reconcile-specialists',
  'idle-status',
]);

export function parseDirective(annotationValue) {
  if (!annotationValue) return null;
  let d;
  try {
    d = JSON.parse(annotationValue);
  } catch {
    return { invalid: true, error: 'annotation is not JSON' };
  }
  if (!d || typeof d.id !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(d.id))
    return { invalid: true, error: 'missing id' };
  if (typeof d.type !== 'string') return { id: d.id, invalid: true, error: 'missing type' };
  return {
    id: d.id,
    type: d.type,
    reason: String(d.reason || ''),
    ticket: String(d.ticket || ''),
    requester: String(d.requester || ''),
    params: d.params && typeof d.params === 'object' ? d.params : {},
    issuedAt: d.issuedAt || null,
  };
}

export function parseResult(annotationValue) {
  if (!annotationValue) return null;
  try {
    const r = JSON.parse(annotationValue);
    return r && typeof r.id === 'string' ? r : null;
  } catch {
    return null;
  }
}

/**
 * Decide what to do with the channel state. Pure function so it is testable:
 *   { action: 'none' } | { action: 'reject', directive, error } | { action: 'execute', directive }
 */
export function plan(directiveAnnotation, resultAnnotation, handled, manifest = MANIFEST) {
  const d = parseDirective(directiveAnnotation);
  if (!d) return { action: 'none' };
  if (d.invalid)
    return d.id
      ? { action: 'reject', directive: d, error: d.error }
      : { action: 'none', error: d.error };
  if (handled.has(d.id)) return { action: 'none' };
  const prev = parseResult(resultAnnotation);
  if (prev && prev.id === d.id) return { action: 'none', alreadyDone: true };
  if (!manifest.includes(d.type))
    return {
      action: 'reject',
      directive: d,
      error: `type ${d.type} is not in the sidecar manifest`,
    };
  return { action: 'execute', directive: d };
}

export class DirectiveLoop {
  /**
   * handlers: { [type]: async (directive, ctx) => result }
   * A handler returns a result object; throwing marks the directive failed.
   *
   * One loop runs one directive at a time. A second lane (model-auth, see modelauth.js) is another
   * DirectiveLoop over its own annotation pair, result data key and manifest, run concurrently, so a
   * long sign-in neither blocks nor is blocked by the serial lane. `localResult(result)` is what the
   * loop keeps where the hub API is not the reader (ConfigMap record, /status history, audit
   * payload); the full result goes only to the directive result endpoint.
   */
  constructor({
    kube,
    controlApi,
    config,
    handlers,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    lane = 'serial',
    manifest = MANIFEST,
    directiveAnnotation = null,
    resultAnnotation = null,
    resultDataKey = 'last-result',
    pollSeconds = null,
    localResult = (r) => r,
  }) {
    this.kube = kube;
    this.controlApi = controlApi;
    this.cfg = config;
    this.handlers = handlers;
    this.sleep = sleep;
    this.lane = lane;
    this.manifest = manifest;
    this.directiveAnnotation = directiveAnnotation || config.directiveAnnotation;
    this.resultAnnotation = resultAnnotation || config.resultAnnotation;
    this.resultDataKey = resultDataKey;
    this.pollSeconds = pollSeconds ?? config.directivePollSeconds;
    this.localResult = localResult;
    this.handled = new Set();
    this.lastPollOk = null;
    this.lastPollError = null;
    this.current = null;
    this.history = [];
    this.stopped = false;
  }

  async pollOnce() {
    let cm;
    try {
      cm = await this.kube.getConfigMap(this.cfg.directivesConfigMap);
      this.lastPollOk = new Date().toISOString();
      this.lastPollError = null;
    } catch (err) {
      this.lastPollError = { at: new Date().toISOString(), error: err.message };
      log.warn('directive poll failed', { lane: this.lane, error: err.message });
      return null;
    }
    const ann = cm.metadata?.annotations || {};
    const p = plan(
      ann[this.directiveAnnotation],
      ann[this.resultAnnotation],
      this.handled,
      this.manifest,
    );
    if (p.action === 'none') {
      if (p.alreadyDone) {
        const prev = parseResult(ann[this.resultAnnotation]);
        this.handled.add(prev.id);
      }
      return p;
    }
    if (p.action === 'reject') {
      await this.finish(p.directive, 'rejected', { error: p.error });
      return p;
    }
    await this.execute(p.directive);
    return p;
  }

  async execute(d) {
    this.current = { id: d.id, type: d.type, startedAt: new Date().toISOString() };
    log.info('directive received', {
      lane: this.lane,
      id: d.id,
      type: d.type,
      requester: d.requester,
      ticket: d.ticket,
    });
    let status = 'done';
    let result;
    try {
      result = (await this.handlers[d.type](d, this)) || {};
      if (result.__status) {
        status = result.__status;
        delete result.__status;
      }
    } catch (err) {
      status = 'failed';
      result = { error: err.message };
      log.error('directive failed', {
        lane: this.lane,
        id: d.id,
        type: d.type,
        error: err.message,
      });
    }
    await this.finish(d, status, result);
  }

  async finish(d, status, result) {
    this.handled.add(d.id);
    const local = this.localResult(result);
    const record = {
      id: d.id,
      type: d.type,
      status,
      result: local,
      completedAt: new Date().toISOString(),
      pod: this.cfg.pod?.name || '',
    };
    this.history.unshift(record);
    this.history = this.history.slice(0, 20);
    this.current = null;
    try {
      await this.kube.patchConfigMap(this.cfg.directivesConfigMap, {
        metadata: { annotations: { [this.resultAnnotation]: JSON.stringify(record) } },
        data: { [this.resultDataKey]: JSON.stringify(record, null, 2) },
      });
    } catch (err) {
      log.warn('result annotation patch failed', { id: d.id, error: err.message });
    }
    if (this.controlApi?.enabled) {
      try {
        await this.controlApi.postDirectiveResult(d.id, status, result);
      } catch (err) {
        // 409: the hub already ended it (e.g. a model-auth cancel); expected, not a fault.
        if (err.status === 409)
          log.info('result already terminal on the hub', { lane: this.lane, id: d.id });
        else log.warn('result report failed', { id: d.id, error: err.message, status: err.status });
      }
      try {
        await this.controlApi.postAudit(
          `sidecar.directive.${status}`,
          {
            type: d.type,
            requester: d.requester,
            reason: d.reason,
            ticket: d.ticket,
            result: local,
          },
          d.id,
        );
      } catch (err) {
        log.warn('audit report failed', { id: d.id, error: err.message });
      }
    }
    log.info('directive finished', { lane: this.lane, id: d.id, type: d.type, status });
    return record;
  }

  async run() {
    while (!this.stopped) {
      await this.pollOnce();
      await this.sleep(this.pollSeconds * 1000);
    }
  }

  stop() {
    this.stopped = true;
  }
}
