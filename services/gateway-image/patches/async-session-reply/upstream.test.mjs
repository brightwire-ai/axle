import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  makeHandoff,
  requesterRoute,
  requesterSessionEntry,
  resolveRequesterEntry,
} from './async-session-reply.mjs';

const upstream = process.env.OPENCLAW_DIST;
const here = path.dirname(fileURLToPath(import.meta.url));
function find(dir, prefix, contains) {
  return fs
    .readdirSync(dir)
    .map((f) => path.join(dir, f))
    .find(
      (f) =>
        path.basename(f).startsWith(prefix) &&
        f.endsWith('.mjs') &&
        fs.readFileSync(f, 'utf8').includes(contains),
    );
}
function fn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  return src.slice(start, src.indexOf('\n}', start) + 2);
}

test('pinned upstream patch, imports, admission order and native SQLite restart roundtrip', {
  skip: !upstream,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-reply-'));
  try {
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist);
    // The patch touches only two chunks. Copy metadata chunks for import
    // resolution without installing or running the upstream dependency tree.
    for (const file of fs.readdirSync(upstream).filter((f) => f.endsWith('.mjs'))) {
      fs.copyFileSync(path.join(upstream, file), path.join(dist, file));
    }
    execFileSync('python3', [path.join(here, 'patch.py'), '--dist', dist, '--mode', 'apply']);
    execFileSync('python3', [path.join(here, 'patch.py'), '--dist', dist, '--mode', 'apply']);
    const sessionPath = find(dist, 'sessions-spawn-tool-', 'axle durable async peer admission');
    const drainPath = find(dist, 'server-restart-sentinel-', 'axle durable async peer drain');
    const drainSrc = fs.readFileSync(drainPath, 'utf8');
    const drainAt = drainSrc.indexOf('axle durable async peer drain');
    const settleAt = drainSrc.indexOf(
      'markSessionDeliverySettlement(entry, "moved-to-failed", queueContext)',
      drainAt,
    );
    const warnAt = drainSrc.indexOf('async handoff delivery dead-lettered', drainAt);
    const throwAt = drainSrc.indexOf('new SessionDeliveryDeadLetteredError(reason)', drainAt);
    assert.ok(settleAt > drainAt && warnAt > settleAt && throwAt > warnAt);
    assert.equal(drainSrc.split('async handoff delivery dead-lettered').length - 1, 1);
    const warnCall = drainSrc.slice(warnAt, throwAt);
    assert.match(warnCall, /queueId: entry\.id/);
    assert.match(warnCall, /runId: entry\.axleAsyncReply\?\.runId/);
    assert.match(warnCall, /reason/);
    assert.doesNotMatch(warnCall, /message/);
    const instancePath = find(
      dist,
      'server-instance-runtime-',
      'axle async reply receipt retention',
    );
    assert.match(
      fs.readFileSync(instancePath, 'utf8'),
      /completionRetention: payload.completionRetention \?\? RECOVERY_NOTICE_COMPLETION_RETENTION/,
    );
    for (const file of [sessionPath, drainPath, instancePath]) {
      execFileSync(process.execPath, ['--check', file]);
      const src = fs.readFileSync(file, 'utf8');
      for (const match of src.matchAll(/import \{ (\w+) as (axle\w+) \} from "\.\/(.*?)";/g)) {
        const imported = fs.readFileSync(path.join(dist, match[3]), 'utf8');
        assert.match(
          imported,
          new RegExp(
            `(?:function|const) ${match[1]}\\b|export \\{[^}]*\\bas ${match[1]}\\b|export \\{[^}]*\\b${match[1]}\\b`,
          ),
        );
      }
    }
    const src = fs.readFileSync(sessionPath, 'utf8');
    assert.match(src, /loadGatewaySessionEntryReadOnlyInWorker as \w+|as axleLoadSessionEntry/);
    const begin = src.indexOf('if (timeoutSeconds === 0 && replyContext.replyMode');
    const end = src.indexOf('const { start,', begin);
    assert.ok(begin >= 0 && end > begin, 'admission block bounds');
    const admission = src.slice(begin, end);
    const events = [];
    let admitted;
    const readerCalls = [];
    const scope = {
      timeoutSeconds: 0,
      replyContext: { replyMode: 'peer' },
      expectedSessionId: undefined,
      requesterAgentId: 'main',
      targetAgentId: 'marketing',
      mode: undefined,
      cfg: {},
      readRuntimeConfig: () => ({}),
      requesterSession: {
        canonicalKey: 'agent:main:original-thread',
        store: {
          'agent:main:original-thread': {
            sessionId: 'requester',
            delivery: {
              kind: 'external',
              context: { channel: 'msteams', to: 'private', threadId: 'original' },
            },
          },
        },
      },
      requesterChannel: 'msteams',
      INTERNAL_MESSAGE_CHANNEL: 'internal',
      runId: 'stable-run',
      displayKey: 'agent:marketing:main',
      resolvedKey: 'agent:marketing:main',
      targetSessionEntry: { sessionId: 'target' },
      sendParams: { sessionKey: 'agent:marketing:main', message: 'private test' },
      axleDeliveryContextFromSession: (entry) =>
        entry?.delivery?.kind === 'external' ? entry.delivery.context : undefined,
      getGatewayToolCallerIdentity: () => ({
        turnSourceChannel: 'msteams',
        turnSourceTo: 'private',
        turnSourceThreadId: 'original',
      }),
      axleRequesterRoute: requesterRoute,
      axleRequesterSessionEntry: requesterSessionEntry,
      axleResolveRequesterEntry: resolveRequesterEntry,
      axleLoadSessionEntry: async (params) => {
        readerCalls.push(params);
        return { canonicalKey: params.key, entry: undefined };
      },
      onAdmissionComplete: () => {},
      axleCaptureQueueContext: () => ({
        environment: {},
        admission: { assertCurrent() {} },
      }),
      axleMakeHandoff: makeHandoff,
      axleEnqueueDelivery: async (row) => {
        events.push('persisted');
        admitted = row;
        return 'queue-id';
      },
      axleScheduleDelivery: async () => events.push('scheduled'),
      recordSessionToolActionFact: () => events.push('recorded'),
      jsonResult: (v) => v,
    };
    const execute = vm.runInNewContext(`(async () => { ${admission} })`, scope);
    const result = await execute();
    assert.deepEqual(events, ['persisted', 'scheduled', 'recorded']);
    assert.equal(result.status, 'accepted');
    assert.equal(result.targetDisposition, 'queued');
    assert.equal(admitted.sessionKey, scope.requesterSession.canonicalKey);
    assert.equal(admitted.axleAsyncReply.requesterSessionId, 'requester');
    assert.equal(admitted.route.threadId, 'original');
    assert.equal(readerCalls.length, 0, 'canonical snapshot must not re-read the store');
    const firstAdmitted = admitted;

    // Channel-session fixture: persisted store is keyed by the canonical
    // channel key. An admission snapshot that omits that key is recovered by
    // the native worker reader, which is the drain's session reader.
    const channelKey = 'agent:main:msteams:channel:19:example@thread.tacv2';
    const channelEntry = {
      sessionId: 'requester',
      chatType: 'channel',
      delivery: {
        kind: 'external',
        context: { channel: 'msteams', to: '19:example@thread.tacv2', threadId: 'original' },
      },
    };
    const channelReaderCalls = [];
    const channelScope = {
      ...scope,
      requesterSession: { canonicalKey: channelKey, store: {} },
      axleLoadSessionEntry: async (params) => {
        channelReaderCalls.push(params.key);
        assert.equal(params.key, channelKey);
        return {
          canonicalKey: channelKey,
          store: { [channelKey]: channelEntry },
          entry: channelEntry,
        };
      },
    };
    const channelResult = await vm.runInNewContext(
      `(async () => { ${admission} })`,
      channelScope,
    )();
    assert.equal(channelResult.status, 'accepted');
    assert.equal(admitted.axleAsyncReply.requesterSessionId, 'requester');
    assert.deepEqual(channelReaderCalls, [channelKey]);

    // Missing canonical requester entry in store must still fail closed.
    const missingEvents = [];
    const missingScope = {
      ...scope,
      requesterSession: { canonicalKey: 'agent:main:missing', store: {} },
      axleEnqueueDelivery: async () => {
        missingEvents.push('persisted');
        return 'queue-id';
      },
    };
    await assert.rejects(
      vm.runInNewContext(`(async () => { ${admission} })`, missingScope)(),
      /existing requester session \(no session entry for the requester canonical key\)/,
    );
    assert.deepEqual(missingEvents, []);

    // A reader result for another key is ignored and nothing is queued.
    const otherKeyEvents = [];
    const otherKeyScope = {
      ...scope,
      requesterSession: { canonicalKey: channelKey, store: {} },
      axleLoadSessionEntry: async (params) => {
        assert.equal(params.key, channelKey);
        return {
          canonicalKey: 'agent:main:other',
          entry: { sessionId: 'other-session' },
        };
      },
      axleEnqueueDelivery: async () => {
        otherKeyEvents.push('persisted');
        return 'queue-id';
      },
    };
    await assert.rejects(
      vm.runInNewContext(`(async () => { ${admission} })`, otherKeyScope)(),
      /no session entry for the requester canonical key/,
    );
    assert.deepEqual(otherKeyEvents, []);
    // Exercise the upstream's real serializer/inflater across a closed SQLite
    // connection: custom custody fields and pre-dispatch claims must survive.
    const dbSource = fs.readFileSync(
      find(dist, 'openclaw-state-db-', 'function bindDeliveryQueueEntry('),
      'utf8',
    );
    const native = vm.runInNewContext(
      `(() => {
      ${fn(dbSource, 'deliveryQueueMetadata')}
      ${fn(dbSource, 'bindDeliveryQueueEntry')}
      ${fn(dbSource, 'inflateDeliveryQueueRow')}
      return { bindDeliveryQueueEntry, inflateDeliveryQueueRow };
    })()`,
      {
        coerceRequiredSqliteNumber: Number,
        deriveDeliveryQueueRetentionColumns: () => ({
          retention_id_prefix: null,
          retention_max_age_ms: null,
          retention_max_entries: null,
        }),
      },
    );
    const { DatabaseSync } = await import('node:sqlite');
    const filename = path.join(dir, 'state.sqlite');
    let db = new DatabaseSync(filename);
    db.exec(
      'CREATE TABLE delivery (id TEXT PRIMARY KEY, entry_json TEXT, enqueued_at INTEGER, retry_count INTEGER)',
    );
    const bound = native.bindDeliveryQueueEntry({
      queueName: 'session',
      entry: {
        ...firstAdmitted,
        id: 'queue-id',
        enqueuedAt: 100,
        retryCount: 0,
        deliveryStartedAt: 101,
      },
    }).row;
    db.prepare('INSERT INTO delivery VALUES (?, ?, ?, ?)').run(
      bound.id,
      bound.entry_json,
      bound.enqueued_at,
      bound.retry_count,
    );
    db.close();
    db = new DatabaseSync(filename);
    const restored = native.inflateDeliveryQueueRow(db.prepare('SELECT * FROM delivery').get());
    db.close();
    assert.equal(restored.deliveryStartedAt, 101);
    assert.equal(restored.axleAsyncReply.runId, 'stable-run');
    assert.equal(restored.route.threadId, 'original');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
