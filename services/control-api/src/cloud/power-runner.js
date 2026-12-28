// Starts one installation's power runner and reads its result records.
// The callback URL is fetched at the moment of the start and is never stored or logged:
// it is a credential. A 202 from the runner is acceptance, not a result.

import { HttpError } from '../http.js';
import { canonicalJson, hashEnvelope } from '../plans-contract.js';
import { loadPowerMatrix, matrixRowFor } from './azure-power.js';

export const LOGIC_API_VERSION = '2016-06-01';
export const CALLBACK_TRIGGER = 'request';
export const WORKFLOW_ID_RE =
  /^\/subscriptions\/[0-9a-fA-F-]{36}\/resourceGroups\/[^/]{1,90}\/providers\/Microsoft\.Logic\/workflows\/[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const RUN_PAGE_LIMIT = 2;
const RUN_PAGE_SIZE = 50;
const RESUME_READ_LIMIT = 20;
const SIBLING_SUFFIXES = ['-resume', '-pause', '-keep'];

export function assertWorkflowId(workflowId) {
  const id = String(workflowId || '').trim();
  if (!WORKFLOW_ID_RE.test(id)) {
    throw new Error('power runner workflow id is invalid');
  }
  return id;
}

/** Next schedule wake strictly after `nowMs`, or null when the schedule is not a UTC clock. */
export function nextWakeAt(schedule, nowMs) {
  if (!schedule || typeof schedule !== 'object') return null;
  const zone = String(schedule.timeZone || 'UTC');
  if (zone !== 'UTC' && zone !== 'utc') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(schedule.time || ''));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const days = new Set(
    (Array.isArray(schedule.weekDays) ? schedule.weekDays : [])
      .map((day) => WEEKDAYS.indexOf(day))
      .filter((n) => n >= 0),
  );
  if (!days.size) return null;
  const now = new Date(nowMs);
  if (!Number.isFinite(now.getTime())) return null;
  for (let add = 0; add <= 8; add += 1) {
    const wake = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + add, hour, minute, 0, 0),
    );
    if (wake.getTime() <= nowMs) continue;
    if (days.has(wake.getUTCDay())) return wake.toISOString();
  }
  return null;
}

/** Infer a UTC weekday schedule from the runner's own `schedule-*-resume` runs. */
export function scheduleFromRuns(runs) {
  const counts = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    const tracking = String(run?.clientTrackingId || '');
    if (!/^schedule-\d{4}-\d{2}-\d{2}-resume$/.test(tracking)) continue;
    if (run?.status === 'Cancelled') continue;
    const started = Date.parse(run?.startTime || '');
    if (!Number.isFinite(started)) continue;
    const when = new Date(started);
    const time = `${String(when.getUTCHours()).padStart(2, '0')}:${String(when.getUTCMinutes()).padStart(2, '0')}`;
    const day = WEEKDAYS[when.getUTCDay()];
    const key = `${day}|${time}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (!counts.size) return null;
  const byTime = new Map();
  for (const [key, n] of counts) {
    const [day, time] = key.split('|');
    const slot = byTime.get(time) || { time, days: new Map(), total: 0 };
    slot.days.set(day, (slot.days.get(day) || 0) + n);
    slot.total += n;
    byTime.set(time, slot);
  }
  let best = null;
  for (const slot of byTime.values()) {
    if (!best || slot.total > best.total) best = slot;
  }
  return {
    timeZone: 'UTC',
    time: best.time,
    weekDays: WEEKDAYS.filter((day) => best.days.has(day)),
  };
}

function scheduleFromWorkflow(body) {
  const triggers = body?.properties?.definition?.triggers;
  if (!triggers || typeof triggers !== 'object') return null;
  for (const trigger of Object.values(triggers)) {
    if (trigger?.type !== 'Recurrence') continue;
    const rec = trigger.recurrence;
    const hours = rec?.schedule?.hours;
    const minutes = rec?.schedule?.minutes;
    const weekDays = rec?.schedule?.weekDays;
    if (!Array.isArray(hours) || !Array.isArray(minutes) || !Array.isArray(weekDays)) continue;
    if (!Number.isInteger(hours[0]) || !Number.isInteger(minutes[0])) continue;
    return {
      timeZone: String(rec.timeZone || 'UTC'),
      time: `${String(hours[0]).padStart(2, '0')}:${String(minutes[0]).padStart(2, '0')}`,
      weekDays: weekDays.filter((day) => WEEKDAYS.includes(day)),
    };
  }
  return null;
}

function header(res, name) {
  const headers = res?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || headers.get(name.toLowerCase()) || '');
  }
  return String(headers[name] || headers[name.toLowerCase()] || '');
}

async function readJson(res) {
  if (typeof res?.json === 'function') return res.json();
  return {};
}

function typeFromId(resourceId) {
  const match = /\/providers\/([^/]+\/[^/]+)\//i.exec(String(resourceId || ''));
  return match ? match[1] : '';
}

function nameFromId(resourceId) {
  const parts = String(resourceId || '')
    .split('/')
    .filter(Boolean);
  return parts[parts.length - 1] || '';
}

function uniqueStrings(values) {
  const out = [];
  for (const value of values) {
    const text = String(value || '').trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

export function projectMember(member) {
  return {
    resourceId: String(member?.resourceId || ''),
    operation: String(member?.operation || ''),
    state: member?.state ?? null,
    verified: member?.verified === true,
    outcome: String(member?.outcome || ''),
    detail: String(member?.detail || ''),
  };
}

export function projectRecord(raw, runName = '') {
  if (!raw || typeof raw !== 'object') return null;
  const members = Array.isArray(raw.members) ? raw.members.map(projectMember) : [];
  return {
    planId: String(raw.planId || ''),
    planHash: String(raw.planHash || ''),
    operation: String(raw.operation || ''),
    outcome: String(raw.outcome || ''),
    runName: String(raw.runName || runName || ''),
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
    endedAt: typeof raw.endedAt === 'string' ? raw.endedAt : null,
    members,
  };
}

/**
 * Map a result record onto a plan state. `partial`, or any failed member, closes as failed.
 * An `unknown` record (a repeated hash whose first run has no record yet) does not settle.
 */
export function executionFromRecord(record, { repeat = false } = {}) {
  if (!record) return null;
  const members = Array.isArray(record.members) ? record.members : [];
  const anyFailed = members.some((member) => member.outcome === 'failed');
  let outcome = record.outcome;
  if (anyFailed && outcome !== 'failed') outcome = 'partial';
  if (outcome !== 'succeeded' && outcome !== 'partial' && outcome !== 'failed') return null;
  const verifiedResult = {
    outcome,
    runName: record.runName || null,
    planId: record.planId || null,
    planHash: record.planHash || null,
  };
  const detail = {
    outcome,
    members,
    runName: record.runName || null,
    repeat: Boolean(repeat),
    providerOperations: members,
    verifiedResult,
  };
  if (outcome === 'succeeded') return { outcome: 'done', reason: 'verified', detail };
  return { outcome: 'failed', reason: outcome === 'partial' ? 'partial' : 'failed', detail };
}

function normalizeRun(item) {
  const props = item?.properties && typeof item.properties === 'object' ? item.properties : {};
  return {
    name: String(item?.name || ''),
    status: String(props.status || ''),
    startTime: String(props.startTime || ''),
    clientTrackingId: String(props.clientTrackingId || ''),
    errorCode: String(props.error?.code || ''),
  };
}

function summaryOf(operation, covered) {
  const names = covered.pauseSet.map((member) => `${member.role} ${member.name}`.trim()).join(', ');
  const route =
    covered.resumeRoute.kind === 'schedule'
      ? covered.resumeRoute.wakeAt
      : 'until an operator resumes';
  const verb = operation === 'resume' ? 'Resume' : 'Pause';
  return `${verb} set: ${names}. Order: ${covered.order}. Impact: ${covered.impact.join('; ')}. Charges that continue: ${covered.continuingCharges.join('; ')}. Resume route: ${route}.`;
}

export class CloudPowerRunner {
  constructor({
    workflowId,
    tokenSource,
    fetchImpl = fetch,
    now = Date.now,
    schedule = null,
    matrix = null,
    managementHost = 'https://management.azure.com',
  } = {}) {
    this.workflowId = assertWorkflowId(workflowId);
    this.tokenSource = tokenSource;
    this.fetch = fetchImpl;
    this.now = now;
    this.schedule = schedule;
    this.matrix = matrix || loadPowerMatrix();
    this.managementHost = String(managementHost || 'https://management.azure.com').replace(
      /\/+$/,
      '',
    );
  }

  pathAllowed(pathname) {
    const path = String(pathname || '');
    if (path === this.workflowId || path.startsWith(`${this.workflowId}/`)) return true;
    for (const suffix of SIBLING_SUFFIXES) {
      const id = `${this.workflowId}${suffix}`;
      if (path === id || path.startsWith(`${id}/`)) return true;
    }
    return false;
  }

  async armJson(resourcePath, { method = 'GET' } = {}) {
    let url = '';
    if (String(resourcePath).startsWith('https://')) {
      let parsed;
      try {
        parsed = new URL(resourcePath);
      } catch {
        throw new Error('power runner URL is outside the workflow');
      }
      if (parsed.origin !== this.managementHost || !this.pathAllowed(parsed.pathname)) {
        throw new Error('power runner URL is outside the workflow');
      }
      url = parsed.href;
    } else {
      const pathOnly = String(resourcePath).split('?')[0];
      if (!this.pathAllowed(pathOnly)) throw new Error('power runner URL is outside the workflow');
      url = `${this.managementHost}${resourcePath}`;
    }
    if (typeof this.tokenSource !== 'function') {
      throw new Error('power runner identity is not configured');
    }
    let token;
    try {
      token = await this.tokenSource();
    } catch {
      throw new Error('power runner identity is not configured');
    }
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      });
    } catch {
      throw new Error('power runner request failed');
    }
    if (!res || res.status === 404 || res.ok === false) {
      const err = new Error('power runner request failed');
      err.status = res?.status || 0;
      throw err;
    }
    try {
      return await readJson(res);
    } catch {
      throw new Error('power runner request failed');
    }
  }

  async callbackUrl() {
    let body;
    try {
      body = await this.armJson(
        `${this.workflowId}/triggers/${CALLBACK_TRIGGER}/listCallbackUrl?api-version=${LOGIC_API_VERSION}`,
        { method: 'POST' },
      );
    } catch (err) {
      const wrapped = new Error('power runner callback URL is unavailable');
      wrapped.code = 'no-callback';
      wrapped.status = err?.status || 0;
      throw wrapped;
    }
    const value = body?.value;
    if (typeof value !== 'string' || !value.startsWith('https://')) {
      const err = new Error('power runner callback URL is unavailable');
      err.code = 'no-callback';
      throw err;
    }
    return value;
  }

  /**
   * POST operation, planId and planHash. The callback URL stays in this call.
   * HTTP 202 is acceptance. It is not the result.
   */
  async start({ operation, planId, planHash }) {
    if (operation !== 'pause' && operation !== 'resume') {
      throw new Error('power runner operation is invalid');
    }
    if (!planId || !planHash) throw new Error('power runner plan id and hash are required');
    const body = { operation, planId, planHash };
    const callbackUrl = await this.callbackUrl();
    let res;
    try {
      res = await this.fetch(callbackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      const err = new Error('power runner start failed');
      err.code = 'ambiguous';
      throw err;
    }
    if (res?.status === 401 || res?.status === 403) {
      return { accepted: false, forbidden: true, runName: '' };
    }
    if (res?.status !== 202) {
      const err = new Error('power runner start was not accepted');
      err.code = 'ambiguous';
      throw err;
    }
    return { accepted: true, forbidden: false, runName: header(res, 'x-ms-workflow-run-id') };
  }

  async getRun(runName) {
    if (!runName) return null;
    try {
      const body = await this.armJson(
        `${this.workflowId}/runs/${encodeURIComponent(runName)}?api-version=${LOGIC_API_VERSION}`,
      );
      return normalizeRun({ ...body, name: runName, properties: body?.properties });
    } catch (err) {
      if (err?.status === 404) return null;
      throw err;
    }
  }

  async listByTracking(trackingId) {
    const filter = `ClientTrackingId eq '${String(trackingId).replaceAll("'", '')}'`;
    try {
      const body = await this.armJson(
        `${this.workflowId}/runs?api-version=${LOGIC_API_VERSION}&$filter=${encodeURIComponent(filter)}`,
      );
      return (Array.isArray(body?.value) ? body.value : []).map(normalizeRun);
    } catch (err) {
      if (err?.status === 404) return [];
      throw err;
    }
  }

  async listRecentRuns() {
    const runs = [];
    let resourcePath = `${this.workflowId}/runs?api-version=${LOGIC_API_VERSION}&$top=${RUN_PAGE_SIZE}`;
    for (let page = 0; page < RUN_PAGE_LIMIT; page += 1) {
      const body = await this.armJson(resourcePath);
      runs.push(...(Array.isArray(body?.value) ? body.value : []).map(normalizeRun));
      const next = typeof body?.nextLink === 'string' ? body.nextLink : '';
      if (!next) break;
      resourcePath = next;
    }
    return runs;
  }

  async resultOf(runName) {
    let body;
    try {
      body = await this.armJson(
        `${this.workflowId}/runs/${encodeURIComponent(runName)}/actions/result?api-version=${LOGIC_API_VERSION}`,
      );
    } catch (err) {
      if (err?.status === 404) return null;
      return null;
    }
    const link = body?.properties?.outputsLink?.uri;
    if (typeof link !== 'string' || !link.startsWith('https://')) return null;
    let res;
    try {
      res = await this.fetch(link, { method: 'GET' });
    } catch {
      return null;
    }
    if (!res || res.ok === false) return null;
    try {
      return projectRecord(await readJson(res), runName);
    } catch {
      return null;
    }
  }

  /**
   * Read the run's `result` action. A Cancelled run is a repeated hash: use the first
   * run's record and do not treat Cancelled as a failure.
   */
  async readResult({ operation, planHash, runName = '' }) {
    const tracking = `${planHash}-${operation}`;
    const listed = await this.listByTracking(tracking);
    const started = runName ? await this.getRun(runName) : null;
    const byName = new Map();
    for (const run of [...listed, ...(started ? [started] : [])]) {
      if (run?.name) byName.set(run.name, run);
    }
    const runs = [...byName.values()].sort(
      (a, b) =>
        String(a.startTime).localeCompare(String(b.startTime)) ||
        String(a.name).localeCompare(String(b.name)),
    );
    const first = runs.find((run) => run.status !== 'Cancelled') || null;
    const cancelled = started?.status === 'Cancelled';
    const target = cancelled ? first : started || first || null;
    if (!target) {
      return {
        repeat: cancelled,
        cancelled,
        failure: false,
        pending: true,
        runName: started?.name || '',
        record: null,
      };
    }
    if (target.errorCode === 'InvalidOperation') {
      return {
        repeat: cancelled,
        cancelled,
        failure: true,
        reason: 'InvalidOperation',
        pending: false,
        runName: target.name,
        record: null,
      };
    }
    if (target.status !== 'Succeeded' && target.status !== 'Failed') {
      return {
        repeat: cancelled,
        cancelled,
        failure: false,
        pending: true,
        runName: target.name,
        record: null,
      };
    }
    const record = await this.resultOf(target.name);
    return {
      repeat: cancelled,
      cancelled,
      failure: false,
      pending: !record,
      runName: target.name,
      record,
    };
  }

  memberView(target) {
    const resourceId = String(target?.id || '');
    const type = typeFromId(resourceId);
    const row = matrixRowFor(this.matrix, 'azure', type);
    const role =
      target?.boundary === 'aks' || /managedClusters/i.test(type) ? 'cluster' : 'database';
    return {
      resourceId,
      name: nameFromId(resourceId),
      type,
      role,
      impact: row?.impact || '',
      keepsBilling: row?.keepsBilling || '',
    };
  }

  async resolveSchedule() {
    if (this.schedule) return this.schedule;
    try {
      const body = await this.armJson(`${this.workflowId}-resume?api-version=${LOGIC_API_VERSION}`);
      const parsed = scheduleFromWorkflow(body);
      if (parsed && (parsed.timeZone === 'UTC' || parsed.timeZone === 'utc')) return parsed;
    } catch {
      // The schedule workflow is not always readable. Run history is the fallback.
    }
    try {
      return scheduleFromRuns(await this.listRecentRuns());
    } catch {
      return null;
    }
  }

  async preview(operation) {
    if (operation !== 'pause' && operation !== 'resume') {
      throw new Error('power runner operation is invalid');
    }
    let workflow;
    try {
      workflow = await this.armJson(`${this.workflowId}?api-version=${LOGIC_API_VERSION}`);
    } catch (err) {
      if (err?.status === 404) return { installed: false };
      throw new Error('power runner preview is unavailable');
    }
    const parameters = workflow?.properties?.definition?.parameters;
    if (!parameters) return { installed: false };
    const pauseTargets = parameters.pauseTargets?.defaultValue;
    const resumeTargets = parameters.resumeTargets?.defaultValue;
    const ordered = operation === 'resume' ? resumeTargets : pauseTargets;
    if (!Array.isArray(ordered) || ordered.length === 0) return { installed: false };
    const pauseSet = ordered.map((target) => this.memberView(target));
    const schedule = await this.resolveSchedule();
    const wakeAt = nextWakeAt(schedule, this.now());
    const resumeRoute = wakeAt
      ? { kind: 'schedule', wakeAt, detail: wakeAt }
      : { kind: 'operator', detail: 'until an operator resumes' };
    const covered = {
      pauseSet,
      order:
        operation === 'resume'
          ? 'start the databases, then the cluster'
          : 'stop the cluster, then the databases',
      impact: uniqueStrings(pauseSet.map((member) => member.impact)),
      continuingCharges: uniqueStrings(pauseSet.map((member) => member.keepsBilling)),
      resumeRoute,
    };
    return { installed: true, covered, summary: summaryOf(operation, covered) };
  }

  async listResumeRecords() {
    const runs = await this.listRecentRuns();
    const out = [];
    for (const run of runs) {
      if (out.length >= RESUME_READ_LIMIT) break;
      if (!String(run.clientTrackingId).endsWith('-resume')) continue;
      if (run.status === 'Cancelled') continue;
      if (run.status !== 'Succeeded' && run.status !== 'Failed') continue;
      const record = await this.resultOf(run.name);
      if (record?.operation !== 'resume') continue;
      out.push({
        name: run.name,
        startTime: run.startTime,
        clientTrackingId: run.clientTrackingId,
        record,
      });
    }
    return out;
  }
}

export function createCloudPowerRunner(options) {
  const workflowId = String(options?.workflowId || '').trim();
  if (!workflowId) return null;
  return new CloudPowerRunner(options);
}

function coveredSame(approved, live) {
  if (!approved || !live) return false;
  try {
    return canonicalJson(approved) === canonicalJson(live);
  } catch {
    return false;
  }
}

export function createCloudPowerExecutors(power, { AmbiguousExecutionError } = {}) {
  const ambiguous = (message) => {
    if (typeof AmbiguousExecutionError === 'function') {
      throw new AmbiguousExecutionError(message, {});
    }
    const err = new Error(message);
    err.code = 'ambiguous';
    throw err;
  };

  const make = (operation) => ({
    async resolveTarget() {
      if (!power?.preview) {
        throw new HttpError(409, 'no power runner is installed');
      }
      let preview;
      try {
        preview = await power.preview(operation);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(503, err?.message || 'power runner preview is unavailable');
      }
      if (!preview?.installed) {
        throw new HttpError(409, 'no power runner is installed');
      }
      return {
        targets: { covered: preview.covered },
        preconditions: { runnerInstalled: true },
        displayEffect: preview.summary,
      };
    },
    async execute(envelope) {
      if (!power?.start || !power?.preview) {
        return { outcome: 'failed', reason: 'no_runner' };
      }
      let live;
      try {
        live = await power.preview(operation);
      } catch {
        return { outcome: 'failed', reason: 'preview_unavailable' };
      }
      if (!live?.installed) return { outcome: 'failed', reason: 'no_runner' };
      if (!coveredSame(envelope?.targets?.covered, live.covered)) {
        return {
          outcome: 'failed',
          reason: 'stale_plan',
          detail: 'pause set or resume route changed',
        };
      }
      const planId = String(envelope?.plan?.id || '');
      let planHash = '';
      try {
        planHash = hashEnvelope(envelope);
      } catch {
        return { outcome: 'failed', reason: 'hash_mismatch' };
      }
      let started;
      try {
        started = await power.start({ operation, planId, planHash });
      } catch (err) {
        if (err?.code === 'no-callback') return { outcome: 'failed', reason: 'no_runner' };
        ambiguous('power runner start did not return a result');
      }
      if (started?.forbidden) return { outcome: 'failed', reason: 'runner_forbidden' };
      if (!started?.accepted) ambiguous('power runner start did not return a result');
      let read = null;
      try {
        read = await power.readResult({ operation, planHash, runName: started.runName });
      } catch {
        read = null;
      }
      if (read?.repeat) {
        if (read.failure) {
          return {
            outcome: 'failed',
            reason: read.reason || 'failed',
            detail: { runName: read.runName },
          };
        }
        if (read.record) {
          const mapped = executionFromRecord(read.record, { repeat: true });
          if (mapped) return mapped;
        }
        return {
          outcome: 'unknown',
          reason: 'repeat_pending',
          detail: { runName: read.runName || started.runName || null, repeat: true, operation },
        };
      }
      // 202 only means the run was accepted. The result is read on the next start.
      return {
        outcome: 'unknown',
        reason: 'runner_started',
        detail: {
          runName: started.runName || null,
          operation,
          planId,
        },
      };
    },
    async reconcile(envelope, plan) {
      if (!power?.readResult) return { settled: false };
      const planHash = plan?.planHash || '';
      const runName = plan?.result?.detail?.runName || '';
      let read;
      try {
        read = await power.readResult({
          operation,
          planHash,
          runName,
        });
      } catch {
        return { settled: false };
      }
      if (read?.failure) {
        return {
          settled: true,
          targetState: 'failed',
          detail: {
            outcome: 'failed',
            reason: read.reason || 'failed',
            runName: read.runName || null,
            targetSet: envelope?.targets?.covered?.pauseSet || [],
          },
        };
      }
      if (!read?.record) return { settled: false };
      const mapped = executionFromRecord(read.record, { repeat: Boolean(read.repeat) });
      if (!mapped) return { settled: false };
      return {
        settled: true,
        targetState: mapped.outcome === 'done' ? 'done' : 'failed',
        detail: {
          ...mapped.detail,
          targetSet: envelope?.targets?.covered?.pauseSet || [],
        },
      };
    },
  });

  return {
    'cloud-power-pause': make('pause'),
    'cloud-power-resume': make('resume'),
  };
}
