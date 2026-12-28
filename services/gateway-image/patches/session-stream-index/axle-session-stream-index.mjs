/**
 * Opt-in streamed session indexing for OpenClaw 2026.9.5.
 *
 * AXLE_MEMORY_SESSION_STREAM_INDEX=1 indexes one SQLite transcript without
 * retaining snapshot.events, the rendered session string, or the chunk and
 * embedding arrays. The page budget bounds the working set. It never drops
 * an eligible record, including a record larger than the budget.
 *
 * Publication uses the native memory worker protocol: stage.start with the
 * known row total, stage.append of bounded fragments, then one source.replace.
 * A failure discards the stage and deletes the private spool. The previously
 * published source is left in place when embedding or replace fails before
 * commit.
 *
 * The renderer matches buildSessionEntryInProcess for SQLite transcripts:
 * sanitation, redaction, provenance, reset cutoff, and original transcript
 * line numbers. Query-time visibility is not involved here.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  a as isSessionArchiveArtifactName,
  c as isUsageCountedSessionTranscriptFileName,
} from './artifacts-C6u8F4sP.mjs';
import { n as estimateStringChars } from './cjk-chars-D02XG87t.mjs';
import { et as withMemoryWorkspaceLock } from './dreaming-dreams-file-DHOB0w85.mjs';
import { t as hashText } from './hash-BOTtT1fO.mjs';
import { n as HEARTBEAT_PROMPT } from './heartbeat-C40cs1ec.mjs';
import { s as isExecCompletionSystemEvent } from './heartbeat-events-filter-BpnzoyZw.mjs';
import { r as isHeartbeatUserMessage } from './heartbeat-filter-CYvXEAFF.mjs';
import { c as hasInterSessionUserProvenance } from './input-provenance-D1LHo5Qj.mjs';
import { g as stripInternalRuntimeContext } from './internal-runtime-context-jhUdZB1v.mjs';
import { t as MemoryIndexRevisionConflictError } from './manager-db-kernel-ZfgK4SV9.mjs';
import { t as isMemorySessionIndexable } from './manager-session-sync-state-dqF88NtL.mjs';
import { i as readMemorySourceHash } from './manager-source-index-kernel-CtrT14Z1.mjs';
import { n as logMemoryVectorDegradedWrite } from './manager-vector-warning-DwyUPhVV.mjs';
import { t as enforceEmbeddingMaxInputTokens } from './memory-core-host-engine-indexing-DXLWEtjQ.mjs';
import { r as openNodeSqliteDatabase } from './node-sqlite-Bt79fUSy.mjs';
import { n as withOpenClawAgentDatabaseReadOnly } from './openclaw-agent-db-readonly-BqeWFh3j.mjs';
import { a as asOptionalRecord } from './record-coerce-TIsquoVR.mjs';
import { s as redactSensitiveText } from './redact-CbIUkHqY.mjs';
import { a as resolveSqliteTranscriptReadScope } from './session-accessor.sqlite-read-scope-gIj7Ffwd.mjs';
import { i as toDatabaseOptions } from './session-accessor.sqlite-scope-helpers-D0O5JMaH.mjs';
import { t as readRestoredSessionTranscript } from './session-cold-storage-read-CGHgsx8e.mjs';
import {
  n as assertSessionTranscriptHot,
  t as SessionTranscriptColdError,
} from './session-cold-storage-state-w_UloLo3.mjs';
import { o as sessionPathForSessionIdentity } from './session-entry-render-Bw_3bXuq.mjs';
import {
  x as isCronRunSessionKey,
  C as isDreamingNarrativeSessionStoreKey,
} from './session-key-CSDERtm3.mjs';
import { t as classifySessionMessageOrigin } from './session-provenance-2cpkCo2r.mjs';
import { r as resolveSqliteSessionTranscriptReadFence } from './session-transcript-read-fence-DeRwfkWn.mjs';
import { r as runSqliteDeferredTransactionSync } from './sqlite-transaction-DgIOHFQh.mjs';
import { o as stripInboundMetadata } from './strip-inbound-meta-D65t0FgP.mjs';
import { t as createSubsystemLogger } from './subsystem-k9t1JyBI.mjs';
import { i as isSilentReplyPayloadText } from './tokens-DHFPcfdZ.mjs';
import { o as parseUsageCountedSessionIdFromFileName } from './transcript-file-names-BZ8jA63H.mjs';
import { r as truncateUtf16Safe } from './utf16-slice-D_ngcYKd.mjs';

const isExecCompletionEvent = (text) => isExecCompletionSystemEvent({ text });
const captureSensitiveTextRedactionSnapshot = () => ({ registryRevision: 0 });
const getSecretRedactionRegistryRevision = () => 0;
const createSensitiveTextRedactor = () => (text) => redactSensitiveText(text, { mode: 'tools' });

const SESSION_EXPORT_CONTENT_WRAP_CHARS = 800;
const MAX_DATE_TIMESTAMP_MS = 864e13;
const DIRECT_CRON_PROMPT_RE = /^\[cron:[^\]]+\]\s*/;
const GENERATED_SYSTEM_MESSAGE_RE = /^System(?: \(untrusted\))?: \[[^\]]+\]\s*/;
const FRAGMENT_CHARS = 16384;
const BATCH_BYTES = 524288;
const EMBEDDING_BATCH_MAX_TOKENS = 8000;
const DEFAULT_PAGE_BYTES = 262144;
const YIELD_BYTES = 8 * 1024 * 1024;
const log = createSubsystemLogger('memory');

export function streamIndexEnabled() {
  return process.env.AXLE_MEMORY_SESSION_STREAM_INDEX === '1';
}

const SESSION_INDEX_ONLY_SKIP_REASONS = new Set(['watch', 'session-start', 'search']);

/** Both flags must be exactly "1". Index-only never turns on the eager session path by itself. */
export function sessionIndexOnlyActive() {
  return streamIndexEnabled() && process.env.AXLE_MEMORY_SESSION_INDEX_ONLY === '1';
}

/**
 * Maintenance and CLI sync may index sessions while configured sources,
 * searchSources, rememberAcrossConversations, and sessionMemory stay as set.
 * Default-purpose startup, watch, session-start, and search sync do not.
 */
export function sessionIndexOnlySync(manager, reason) {
  if (!sessionIndexOnlyActive() || !manager || manager.sources?.has('sessions')) return false;
  if (manager.purpose !== 'maintenance' && manager.purpose !== 'cli') return false;
  return !SESSION_INDEX_ONLY_SKIP_REASONS.has(reason);
}

/**
 * Native sqlite corpus entries use the session key as sessionFile. Retained
 * windows and the active window often share that key, and the default store
 * path remains sessions.json. The identity path is unique per session id and
 * is what stat, dirty tracking, and source replace already publish. Rewriting
 * only the work path leaves sessionKey, storePath, and query policy unchanged.
 */
export function assignSqliteWorkPaths(entries) {
  if (!streamIndexEnabled() || !Array.isArray(entries)) return entries;
  return entries.map((entry) => {
    if (entry?.transcriptSource !== 'sqlite' || !entry.sessionId || !entry.agentId) return entry;
    const sessionFile = sessionPathForSessionIdentity(entry.agentId, entry.sessionId);
    if (entry.sessionFile === sessionFile) return entry;
    return {
      ...entry,
      sessionFile,
    };
  });
}

function pageBytesFromEnv() {
  const raw = Number(process.env.AXLE_MEMORY_SESSION_STREAM_PAGE_BYTES);
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  return DEFAULT_PAGE_BYTES;
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new Error('Memory session stream index cancelled');
}

function isHighSurrogate(code) {
  return code >= 55296 && code <= 56319;
}
function isLowSurrogate(code) {
  return code >= 56320 && code <= 57343;
}

function normalizeSessionText(value) {
  return value
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function collectRawSessionText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}
function splitLongSessionLine(text, maxChars = SESSION_EXPORT_CONTENT_WRAP_CHARS) {
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];
  const segments = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    if (normalized.length - cursor <= maxChars) {
      segments.push(normalized.slice(cursor).trim());
      break;
    }
    const limit = cursor + maxChars;
    let splitAt = limit;
    for (let index = limit; index > cursor; index -= 1)
      if (normalized[index] === ' ') {
        splitAt = index;
        break;
      }
    if (
      splitAt < normalized.length &&
      splitAt > cursor &&
      isHighSurrogate(normalized.charCodeAt(splitAt - 1)) &&
      isLowSurrogate(normalized.charCodeAt(splitAt))
    )
      splitAt -= 1;
    segments.push(normalized.slice(cursor, splitAt).trim());
    cursor = splitAt;
    while (cursor < normalized.length && normalized[cursor] === ' ') cursor += 1;
  }
  return segments.filter(Boolean);
}
function renderSessionExportLines(label, text) {
  return splitLongSessionLine(text).map((segment) => `${label}: ${segment}`);
}
function sanitizeSessionText(text, role) {
  const strippedInbound = role === 'user' ? stripInboundMetadata(text) : text;
  const normalized = normalizeSessionText(stripInternalRuntimeContext(strippedInbound));
  if (!normalized) return null;
  if (
    role === 'user' &&
    (GENERATED_SYSTEM_MESSAGE_RE.test(normalized) ||
      DIRECT_CRON_PROMPT_RE.test(normalized) ||
      isHeartbeatUserMessage(
        {
          role,
          content: normalized,
        },
        HEARTBEAT_PROMPT,
      ))
  )
    return null;
  if (isSilentReplyPayloadText(normalized)) return null;
  if (role === 'assistant' && normalized === 'HEARTBEAT_OK') return null;
  const withoutSystemEnvelope = normalized.replace(GENERATED_SYSTEM_MESSAGE_RE, '').trim();
  if (isExecCompletionEvent(withoutSystemEnvelope)) return null;
  return normalized;
}
function isRecalledMemoryMessage(message) {
  const provenance = message.provenance;
  return (
    provenance?.kind === 'internal_system' &&
    (provenance.sourceTool === 'memory_search' || provenance.sourceTool === 'memory_get')
  );
}
function parseSessionTimestampMs(record, message) {
  const candidates = [message.timestamp, record.timestamp];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const ms = value > 0 && value < 1e11 ? value * 1e3 : value;
      if (Number.isFinite(ms) && ms > 0 && ms <= MAX_DATE_TIMESTAMP_MS) return Math.floor(ms);
    }
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}
function eventId(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return;
  const id = event.id;
  return typeof id === 'string' && id.trim() ? id : void 0;
}
function hasDreamingNarrativeIdentity(value) {
  return typeof value === 'string' && isDreamingNarrativeSessionStoreKey(value);
}
function isDreamingNarrativeGeneratedRecord(record) {
  const candidate = asOptionalRecord(record);
  if (!candidate) return false;
  const data = asOptionalRecord(candidate.data);
  if (
    candidate.type === 'custom' &&
    candidate.customType === 'openclaw:bootstrap-context:full' &&
    typeof data?.runId === 'string' &&
    data.runId.startsWith('dreaming-narrative-')
  )
    return true;
  const message = candidate.type === 'message' ? asOptionalRecord(candidate.message) : void 0;
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  const metadata = asOptionalRecord(message?.['__openclaw']);
  return (
    hasDreamingNarrativeIdentity(candidate.runId) ||
    hasDreamingNarrativeIdentity(candidate.sessionKey) ||
    hasDreamingNarrativeIdentity(data?.runId) ||
    hasDreamingNarrativeIdentity(data?.sessionKey) ||
    ((message?.role === 'assistant' || message?.role === 'toolResult') &&
      hasDreamingNarrativeIdentity(metadata?.runId))
  );
}
function hasCronRunSessionKey(value) {
  return typeof value === 'string' && isCronRunSessionKey(value);
}
function isCronRunGeneratedRecord(record) {
  const candidate = asOptionalRecord(record);
  return (
    hasCronRunSessionKey(candidate?.sessionKey) ||
    hasCronRunSessionKey(asOptionalRecord(candidate?.data)?.sessionKey)
  );
}
function allowsArchiveCronClassification(absPath) {
  const fileName = path.basename(absPath ?? '');
  return (
    isUsageCountedSessionTranscriptFileName(fileName) &&
    isSessionArchiveArtifactName(fileName) &&
    parseUsageCountedSessionIdFromFileName(fileName) !== null
  );
}
function takeTailByEstimatedChars(text, budget) {
  let acc = 0;
  let start = text.length;
  while (start > 0) {
    const previous = start - ((text.codePointAt(start - 2) ?? 0) > 65535 ? 2 : 1);
    acc += estimateStringChars(text.slice(previous, start));
    if (!(acc <= budget)) break;
    start = previous;
  }
  return text.slice(start);
}
function provenanceFor(segments) {
  const origins = new Set();
  const kinds = new Set();
  let observedAt = 0;
  const seen = new Set();
  for (const segment of segments) {
    if (seen.has(segment.lineNo)) continue;
    seen.add(segment.lineNo);
    const item = segment.meta.provenance;
    origins.add(item.originClass);
    kinds.add(item.sessionKind);
    if (item.observedAt > observedAt) observedAt = item.observedAt;
  }
  const originClass =
    ['untrusted', 'system', 'agent', 'owner'].find((origin) => origins.has(origin)) ?? 'untrusted';
  return {
    originClass,
    sessionKind: kinds.size === 1 ? [...kinds][0] : 'unknown',
    observedAt,
  };
}
function createChunker(chunking, emit) {
  const maxChars = Math.max(32, chunking.tokens * 4);
  const overlapChars = Math.max(0, chunking.overlap * 4);
  let current = [];
  let currentChars = 0;
  const flush = () => {
    const first = current[0];
    const last = current[current.length - 1];
    if (!first || !last) return;
    const text = current.map((entry) => entry.line).join('\n');
    if (text.trim().length === 0) return;
    const provenance = provenanceFor(current);
    emit({
      startLine: first.meta.sourceLine,
      endLine: last.meta.sourceLine,
      text,
      hash: hashText(text),
      provenance,
    });
  };
  const carryOverlap = (window) => {
    if (window <= 0 || current.length === 0) {
      current = [];
      currentChars = 0;
      return;
    }
    let acc = 0;
    const kept = [];
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const entry = current[index];
      if (!entry) continue;
      const entrySize = estimateStringChars(entry.line) + 1;
      const remaining = window - acc;
      if (entrySize > remaining) {
        const tail = kept.length === 0 ? takeTailByEstimatedChars(entry.line, remaining - 1) : '';
        if (tail.length > 0) {
          kept.unshift({
            line: tail,
            lineNo: entry.lineNo,
            meta: entry.meta,
          });
          acc += estimateStringChars(tail) + 1;
        }
        break;
      }
      acc += entrySize;
      kept.unshift(entry);
      if (acc >= window) break;
    }
    current = kept;
    currentChars = acc;
  };
  const appendSegment = (segment, lineNo, chars, meta) => {
    const lineSize = chars + 1;
    if (currentChars + lineSize > maxChars && current.length > 0) {
      flush();
      carryOverlap(Math.min(overlapChars, Math.max(0, maxChars - lineSize)));
    }
    current.push({
      line: segment,
      lineNo,
      meta,
    });
    currentChars += lineSize;
  };
  return {
    pushLine(line, meta) {
      const lineNo = meta.contentLine;
      if (line.length === 0) appendSegment('', lineNo, 0, meta);
      else
        for (let start = 0; start < line.length; ) {
          const coarse = truncateUtf16Safe(line.slice(start), maxChars);
          const coarseChars = estimateStringChars(coarse);
          if (coarseChars > maxChars) {
            let partStart = 0;
            let partEnd = 0;
            let partChars = 0;
            for (const character of coarse) {
              const chars = estimateStringChars(character);
              if (partChars + chars > maxChars) {
                appendSegment(coarse.slice(partStart, partEnd), lineNo, partChars, meta);
                partStart = partEnd;
                partChars = 0;
              }
              partEnd += character.length;
              partChars += chars;
            }
            appendSegment(coarse.slice(partStart), lineNo, partChars, meta);
          } else appendSegment(coarse, lineNo, coarseChars, meta);
          start += coarse.length;
        }
    },
    finish() {
      flush();
    },
  };
}

class TextSink {
  constructor(file) {
    this.fd = fs.openSync(file, 'w');
    this.buf = '';
    this.file = file;
  }
  add(text) {
    this.buf += text;
    if (this.buf.length >= 65536) this.flush();
  }
  flush() {
    if (!this.buf) return;
    fs.writeSync(this.fd, this.buf);
    this.buf = '';
  }
  close() {
    if (this.fd === void 0) return;
    this.flush();
    fs.closeSync(this.fd);
    this.fd = void 0;
  }
}
function hashFile(hash, file) {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(65536);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
}
function openPrivateDatabase(file) {
  const db = openNodeSqliteDatabase(file);
  db.exec('PRAGMA synchronous = OFF');
  db.exec('PRAGMA temp_store = FILE');
  db.exec('PRAGMA mmap_size = 0');
  db.exec('PRAGMA cache_size = -2048');
  return db;
}
function openWorkspace(directory) {
  const root = directory || process.env.AXLE_MEMORY_SESSION_STREAM_DIR || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'axle-session-stream-'));
  fs.chmodSync(dir, 0o700);
  const events = openPrivateDatabase(path.join(dir, 'events.sqlite'));
  events.exec(`CREATE TABLE events (ord INTEGER PRIMARY KEY, event_json TEXT NOT NULL);
CREATE TABLE ids (id TEXT PRIMARY KEY, ord INTEGER NOT NULL) WITHOUT ROWID;`);
  const chunks = openPrivateDatabase(path.join(dir, 'chunks.sqlite'));
  chunks.exec(`CREATE TABLE chunks (
  row INTEGER PRIMARY KEY,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL,
  hash TEXT NOT NULL,
  origin_class TEXT NOT NULL,
  session_kind TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  embedding TEXT
);`);
  return {
    dir,
    events,
    chunks,
    lines: new TextSink(path.join(dir, 'lines.txt')),
    times: new TextSink(path.join(dir, 'times.txt')),
    provenance: new TextSink(path.join(dir, 'provenance.txt')),
    close() {
      this.lines.close();
      this.times.close();
      this.provenance.close();
      if (this.events.isOpen) this.events.close();
      if (this.chunks.isOpen) this.chunks.close();
      fs.rmSync(this.dir, { recursive: true, force: true });
    },
  };
}
function readPragma(db, name) {
  try {
    const row = db.prepare(`PRAGMA ${name}`).get();
    const value = row?.[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : void 0;
  } catch {
    return;
  }
}
function withBoundedRead(db, run) {
  const cache = readPragma(db, 'cache_size');
  const mmap = readPragma(db, 'mmap_size');
  db.exec('PRAGMA cache_size = -2048');
  db.exec('PRAGMA mmap_size = 0');
  try {
    return run();
  } finally {
    if (cache !== void 0) db.exec(`PRAGMA cache_size = ${cache}`);
    if (mmap !== void 0) db.exec(`PRAGMA mmap_size = ${mmap}`);
  }
}
function copyRows(database, resolved, workspace) {
  const sessionId = resolved.sessionId;
  const sessionKey = resolved.sessionKey;
  const fence = resolveSqliteSessionTranscriptReadFence({
    database,
    ...resolved,
  });
  const statsRow = database.db
    .prepare(`SELECT events.event_count AS event_count, events.max_seq AS max_seq, events.size_bytes AS size_bytes,
  cold.event_count AS cold_event_count, cold.last_seq AS cold_last_seq, cold.raw_bytes AS cold_raw_bytes,
  session.transcript_observed_at AS transcript_observed_at, session.transcript_updated_at AS transcript_updated_at
FROM (
  SELECT COUNT(seq) AS event_count, MAX(seq) AS max_seq,
    COALESCE(SUM(OCTET_LENGTH(event_json)), 0) + CASE WHEN COUNT(*) > 0 THEN COUNT(*) - 1 ELSE 0 END AS size_bytes
  FROM transcript_events WHERE session_id = ?
) AS events
LEFT JOIN session_transcript_cold_archives AS cold ON cold.session_id = ?
LEFT JOIN session_windows AS session ON session.session_id = ?`)
    .get(sessionId, sessionId, sessionId);
  let resolvedKey = sessionKey;
  if (!resolvedKey)
    resolvedKey = database.db
      .prepare('SELECT session_key FROM session_windows WHERE session_id = ? LIMIT 1')
      .get(sessionId)?.session_key;
  const sql =
    fence?.beforeRawSeq !== void 0
      ? 'SELECT event_json FROM transcript_events WHERE session_id = ? AND seq < ? ORDER BY seq ASC'
      : 'SELECT event_json FROM transcript_events WHERE session_id = ? ORDER BY seq ASC';
  const select = database.db.prepare(sql);
  const insert = workspace.events.prepare('INSERT INTO events (ord, event_json) VALUES (?, ?)');
  const binds = fence?.beforeRawSeq !== void 0 ? [sessionId, fence.beforeRawSeq] : [sessionId];
  workspace.events.exec('BEGIN');
  let ord = 0;
  let snapshotBytes = 0;
  try {
    for (const row of select.iterate(...binds)) {
      if (typeof row.event_json !== 'string')
        throw new Error(`Session transcript row ${ord} is not text`);
      snapshotBytes += Buffer.byteLength(row.event_json);
      insert.run(ord, row.event_json);
      ord += 1;
    }
    workspace.events.exec('COMMIT');
  } catch (error) {
    try {
      workspace.events.exec('ROLLBACK');
    } catch {}
    throw error;
  }
  return {
    sessionKey: resolvedKey,
    sourceEvents: ord,
    snapshotBytes,
    stats: {
      eventCount: statsRow?.cold_event_count ?? statsRow?.event_count ?? 0,
      ...(statsRow?.transcript_updated_at != null
        ? { lastMutationAtMs: statsRow.transcript_updated_at }
        : {}),
      maxSeq: statsRow?.cold_last_seq ?? statsRow?.max_seq ?? 0,
      sizeBytes: statsRow?.cold_raw_bytes ?? statsRow?.size_bytes ?? 0,
    },
  };
}
function copyOnce(scope, workspace) {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const opened = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteDeferredTransactionSync(
        database.db,
        () => {
          assertSessionTranscriptHot(database.db, resolved.sessionId);
          return withBoundedRead(database.db, () => copyRows(database, resolved, workspace));
        },
        { operationLabel: 'axle session stream snapshot' },
      ),
    toDatabaseOptions(resolved),
    { throwOnMissingTable: true },
  );
  if (!opened.found) return null;
  return opened.value;
}
async function copySnapshot(scope, workspace) {
  try {
    return copyOnce(scope, workspace);
  } catch (error) {
    if (!(error instanceof SessionTranscriptColdError) || scope.sessionId !== error.sessionId)
      throw error;
    return readRestoredSessionTranscript(scope, () => copyOnce(scope, workspace));
  }
}
async function scanSnapshot(workspace, options) {
  const insertId = workspace.events.prepare('INSERT OR IGNORE INTO ids (id, ord) VALUES (?, ?)');
  const count = Number(workspace.events.prepare('SELECT COUNT(*) AS n FROM events').get().n ?? 0);
  const select = workspace.events.prepare('SELECT event_json FROM events WHERE ord = ?');
  let generatedByDreamingNarrative =
    options.generatedByDreamingNarrative ??
    (!options.sessionKey && options.snapshotSessionKey
      ? isDreamingNarrativeSessionStoreKey(options.snapshotSessionKey)
      : void 0) ??
    false;
  let generatedByCronRun =
    options.generatedByCronRun ??
    (!options.sessionKey && options.snapshotSessionKey
      ? isCronRunSessionKey(options.snapshotSessionKey)
      : void 0) ??
    false;
  const allowCron = allowsArchiveCronClassification(options.absPath);
  let lastReset = null;
  let bytesSinceYield = 0;
  workspace.events.exec('BEGIN');
  try {
    for (let ord = 0; ord < count; ord += 1) {
      const row = select.get(ord);
      if (!row) throw new Error(`Session transcript row ${ord} was missing from the snapshot`);
      let record;
      try {
        record = JSON.parse(row.event_json);
      } catch (error) {
        throw new Error(`Session transcript row ${ord} is not valid JSON`, { cause: error });
      }
      const id = eventId(record);
      if (id) insertId.run(id, ord);
      if (!generatedByDreamingNarrative && isDreamingNarrativeGeneratedRecord(record))
        generatedByDreamingNarrative = true;
      if (!generatedByCronRun && allowCron && isCronRunGeneratedRecord(record))
        generatedByCronRun = true;
      if (record && typeof record === 'object' && !Array.isArray(record) && record.type === 'reset')
        lastReset = {
          ord,
          firstKeptEntryId: record.firstKeptEntryId,
        };
      bytesSinceYield += Buffer.byteLength(row.event_json);
      if (bytesSinceYield >= YIELD_BYTES) {
        bytesSinceYield = 0;
        options.settle?.();
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    workspace.events.exec('COMMIT');
  } catch (error) {
    try {
      workspace.events.exec('ROLLBACK');
    } catch {}
    throw error;
  }
  let resetRecallCutoff = { state: 'absent' };
  if (lastReset) {
    if (lastReset.firstKeptEntryId === void 0)
      resetRecallCutoff = {
        state: 'valid',
        cutoffLine: lastReset.ord + 1,
      };
    else if (typeof lastReset.firstKeptEntryId !== 'string' || !lastReset.firstKeptEntryId.trim())
      resetRecallCutoff = { state: 'invalid' };
    else {
      const kept = workspace.events
        .prepare('SELECT ord FROM ids WHERE id = ?')
        .get(lastReset.firstKeptEntryId);
      resetRecallCutoff =
        !kept || kept.ord >= lastReset.ord
          ? { state: 'invalid' }
          : {
              state: 'valid',
              cutoffLine: kept.ord + 1,
            };
    }
  }
  return {
    generatedByDreamingNarrative,
    generatedByCronRun,
    resetRecallCutoff,
  };
}
function noteSentinel(found, text, needles) {
  if (!needles?.length || !text) return;
  for (const needle of needles) if (!found.has(needle) && text.includes(needle)) found.add(needle);
}
async function renderSnapshot(workspace, options, noteRss) {
  const scanned = await scanSnapshot(workspace, options);
  const chunking = {
    tokens: options.chunking?.tokens ?? 400,
    overlap: options.chunking?.overlap ?? 80,
  };
  const sessionKind = options.sessionKind ?? 'unknown';
  const mtimeMs = options.mtimeMs ?? 0;
  const suppress = scanned.generatedByDreamingNarrative || scanned.generatedByCronRun;
  const provider = options.provider;
  const hardMax = options.hardMaxInputTokens ?? EMBEDDING_BATCH_MAX_TOKENS;
  const insert = workspace.chunks.prepare(
    'INSERT INTO chunks (row, start_line, end_line, text, hash, origin_class, session_kind, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  let chunkRow = 0;
  let pending = 0;
  const sentinels = new Set();
  const emit = (chunk) => {
    const pieces = provider ? enforceEmbeddingMaxInputTokens(provider, [chunk], hardMax) : [chunk];
    if (pending === 0) workspace.chunks.exec('BEGIN');
    for (const piece of pieces) {
      if (!piece.text || piece.text.trim().length === 0) continue;
      noteSentinel(sentinels, piece.text, options.sentinels);
      insert.run(
        chunkRow,
        piece.startLine,
        piece.endLine,
        piece.text,
        piece.hash,
        piece.provenance.originClass,
        piece.provenance.sessionKind,
        piece.provenance.observedAt,
      );
      chunkRow += 1;
      pending += 1;
      if (pending >= 200) {
        workspace.chunks.exec('COMMIT');
        pending = 0;
      }
    }
  };
  let chunker = createChunker(chunking, emit);
  let seenBefore = false;
  const cutoffLine =
    scanned.resetRecallCutoff.state === 'valid' ? scanned.resetRecallCutoff.cutoffLine : void 0;
  let boundary = cutoffLine === void 0 ? 'none' : 'pending';
  const contentHash = createHash('sha256');
  let lineCount = 0;
  let messageCount = 0;
  let sawNonSystem = false;
  let contentLine = 0;
  let bytesSinceYield = 0;
  const select = workspace.events.prepare('SELECT ord, event_json FROM events ORDER BY ord');
  let insideHeartbeatTurn = false;
  let insideRecalledMemoryTurn = false;
  let turnOrigin = 'untrusted';
  let index = 0;
  for (const row of select.iterate()) {
    bytesSinceYield += Buffer.byteLength(row.event_json);
    if (index > 0 && (index % 250 === 0 || bytesSinceYield >= YIELD_BYTES)) {
      bytesSinceYield = 0;
      options.settle?.();
      noteRss();
      throwIfCancelled(options.signal);
      if (options.closed?.()) throw new Error('Memory source owner changed before replacement');
      await new Promise((resolve) => setImmediate(resolve));
    }
    index += 1;
    let record;
    try {
      record = JSON.parse(row.event_json);
    } catch (error) {
      throw new Error(`Session transcript row ${row.ord} is not valid JSON`, { cause: error });
    }
    if (suppress) continue;
    if (!record || typeof record !== 'object' || record.type !== 'message') continue;
    const message = record.message;
    if (!message || typeof message.role !== 'string') continue;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const timestampMs = parseSessionTimestampMs(record, message);
    const inputProvenance = message.provenance;
    const isHeartbeatUser =
      message.role === 'user' &&
      inputProvenance?.kind === 'internal_system' &&
      inputProvenance.sourceTool === 'heartbeat';
    if (message.role === 'user') {
      insideHeartbeatTurn = isHeartbeatUser;
      insideRecalledMemoryTurn = isRecalledMemoryMessage(message);
      turnOrigin = classifySessionMessageOrigin(message, turnOrigin);
    }
    if (message.role === 'user' && hasInterSessionUserProvenance(message)) continue;
    if (insideHeartbeatTurn || insideRecalledMemoryTurn) continue;
    const rawText = collectRawSessionText(message.content);
    if (rawText === null) continue;
    const text = sanitizeSessionText(rawText, message.role);
    if (!text) continue;
    const safe = options.redactText(text);
    const renderedLines = renderSessionExportLines(
      message.role === 'user' ? 'User' : 'Assistant',
      safe,
    );
    if (renderedLines.length === 0) continue;
    const sourceLine = row.ord + 1;
    const observedAt = Math.max(0, Math.floor(timestampMs || mtimeMs));
    const provenance = {
      originClass: classifySessionMessageOrigin(message, turnOrigin),
      sessionKind,
      observedAt,
    };
    if (provenance.originClass !== 'system') sawNonSystem = true;
    messageCount += 1;
    for (const line of renderedLines) {
      noteSentinel(sentinels, line, options.sentinels);
      contentLine += 1;
      if (boundary === 'pending' && sourceLine >= cutoffLine) {
        if (seenBefore) {
          chunker.finish();
          chunker = createChunker(chunking, emit);
        }
        boundary = 'after';
      }
      seenBefore = true;
      if (lineCount) {
        contentHash.update('\n');
        workspace.lines.add(',');
        workspace.times.add(',');
        workspace.provenance.add(',');
      } else workspace.provenance.add('[');
      contentHash.update(line);
      workspace.lines.add(String(sourceLine));
      workspace.times.add(String(timestampMs));
      workspace.provenance.add(JSON.stringify(provenance));
      lineCount += 1;
      chunker.pushLine(line, {
        contentLine,
        sourceLine,
        provenance,
      });
    }
  }
  if (!suppress) chunker.finish();
  if (pending) workspace.chunks.exec('COMMIT');
  workspace.lines.close();
  workspace.times.close();
  if (lineCount) workspace.provenance.add(']');
  else workspace.provenance.add('[]');
  workspace.provenance.close();
  contentHash.update('\n');
  hashFile(contentHash, workspace.lines.file);
  contentHash.update('\n');
  hashFile(contentHash, workspace.times.file);
  contentHash.update('\n');
  hashFile(contentHash, workspace.provenance.file);
  contentHash.update('\n');
  contentHash.update(JSON.stringify(scanned.resetRecallCutoff));
  options.onRendered?.();
  return {
    ...scanned,
    hash: contentHash.digest('hex'),
    lineCount: suppress ? 0 : lineCount,
    messageCount: suppress ? 0 : messageCount,
    chunkCount: suppress ? 0 : chunkRow,
    allSystem: !suppress && lineCount > 0 && !sawNonSystem,
    sentinels: [...sentinels],
    sessionKind,
  };
}
function readChunks(workspace) {
  return workspace.chunks
    .prepare(
      'SELECT start_line AS startLine, end_line AS endLine, text, hash, origin_class AS originClass, session_kind AS sessionKind, observed_at AS observedAt FROM chunks ORDER BY row',
    )
    .all()
    .map((row) => ({
      startLine: row.startLine,
      endLine: row.endLine,
      text: row.text,
      hash: row.hash,
      importance: null,
      triggers: null,
      projectKey: null,
      provenance: {
        originClass: row.originClass,
        sessionKind: row.sessionKind,
        observedAt: row.observedAt,
      },
    }));
}
function indexableEntry(rendered) {
  return isMemorySessionIndexable({
    ...(rendered.generatedByDreamingNarrative ? { generatedByDreamingNarrative: true } : {}),
    ...(rendered.generatedByCronRun ? { generatedByCronRun: true } : {}),
    sessionKind: rendered.sessionKind,
    lineOriginClasses:
      rendered.lineCount === 0 ? [] : rendered.allSystem ? ['system'] : ['untrusted'],
  });
}
async function embedChunks(workspace, options, noteRss) {
  const total = Number(workspace.chunks.prepare('SELECT COUNT(*) AS n FROM chunks').get().n ?? 0);
  if (!options.embedPage || total === 0)
    return {
      total,
      sampleDimensions: 0,
    };
  const read = workspace.chunks.prepare(
    'SELECT row, start_line, end_line, text, hash, origin_class, session_kind, observed_at FROM chunks WHERE row = ?',
  );
  const write = workspace.chunks.prepare('UPDATE chunks SET embedding = ? WHERE row = ?');
  const budget = options.pageBytes ?? pageBytesFromEnv();
  let row = 0;
  let sampleDimensions = 0;
  let pages = 0;
  while (row < total) {
    throwIfCancelled(options.signal);
    if (options.closed?.()) throw new Error('Memory source owner changed before replacement');
    const page = [];
    let bytes = 0;
    while (row < total) {
      const record = read.get(row);
      if (!record) throw new Error(`Session stream chunk ${row} was missing from the spool`);
      const cost = Buffer.byteLength(record.text);
      if (page.length > 0 && bytes + cost > budget) break;
      page.push({
        row: record.row,
        startLine: record.start_line,
        endLine: record.end_line,
        text: record.text,
        hash: record.hash,
        embeddingInput: { text: record.text },
        provenance: {
          originClass: record.origin_class,
          sessionKind: record.session_kind,
          observedAt: record.observed_at,
        },
      });
      bytes += cost;
      row += 1;
      if (page.length === 1 && bytes > budget) break;
    }
    const embeddings = await options.embedPage(page);
    if (!Array.isArray(embeddings) || embeddings.length !== page.length)
      throw new Error('Memory session stream embedding count did not match the page');
    workspace.chunks.exec('BEGIN');
    try {
      for (let index = 0; index < page.length; index += 1) {
        const embedding = embeddings[index] ?? [];
        if (!sampleDimensions && embedding.length > 0) sampleDimensions = embedding.length;
        write.run(JSON.stringify(embedding), page[index].row);
      }
      workspace.chunks.exec('COMMIT');
    } catch (error) {
      try {
        workspace.chunks.exec('ROLLBACK');
      } catch {}
      throw error;
    }
    pages += 1;
    options.settle?.();
    noteRss();
    throwIfCancelled(options.signal);
  }
  return {
    total,
    sampleDimensions,
    pages,
  };
}
function publicationValue(record) {
  const embedding = record.embedding ? JSON.parse(record.embedding) : [];
  return {
    chunk: {
      startLine: record.start_line,
      endLine: record.end_line,
      text: record.text,
      hash: record.hash,
      importance: null,
      triggers: null,
      projectKey: null,
      provenance: {
        originClass: record.origin_class,
        sessionKind: record.session_kind,
        observedAt: record.observed_at,
      },
    },
    embedding,
  };
}
function* jsonParts(value) {
  if (typeof value === 'string') {
    yield '"';
    for (let offset = 0; offset < value.length; offset += FRAGMENT_CHARS)
      yield JSON.stringify(value.slice(offset, offset + FRAGMENT_CHARS)).slice(1, -1);
    yield '"';
  } else if (Array.isArray(value)) {
    yield '[';
    for (let index = 0; index < value.length; index += 1) {
      if (index) yield ',';
      yield* jsonParts(value[index] ?? null);
    }
    yield ']';
  } else if (value && typeof value === 'object') {
    yield '{';
    let first = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === void 0) continue;
      if (!first) yield ',';
      first = false;
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      yield JSON.stringify(key) + ':';
      yield* jsonParts(item);
    }
    yield '}';
  } else yield JSON.stringify(value) ?? 'null';
}
function* rowFragments(value) {
  let pending = '';
  for (const part of jsonParts(value)) {
    pending += part;
    while (pending.length >= FRAGMENT_CHARS) {
      let end = FRAGMENT_CHARS;
      const last = pending.charCodeAt(end - 1);
      const next = pending.charCodeAt(end);
      if (last >= 55296 && last <= 56319 && next >= 56320 && next <= 57343) end -= 1;
      yield pending.slice(0, end);
      pending = pending.slice(end);
    }
  }
  if (pending) yield pending;
}
function* publicationBatches(db, rows) {
  let batch = [];
  let bytes = 0;
  const read = db.prepare(
    'SELECT row, start_line, end_line, text, hash, origin_class, session_kind, observed_at, embedding FROM chunks WHERE row = ?',
  );
  for (let row = 0; row < rows; row += 1) {
    const record = read.get(row);
    if (!record) throw new Error(`Session stream publication row ${row} was missing`);
    const fragments = rowFragments(publicationValue(record));
    let current = fragments.next();
    let part = 0;
    let produced = false;
    while (!current.done) {
      const next = fragments.next();
      const cost = Math.max(Buffer.byteLength(current.value), current.value.length * 2) + 128;
      if (batch.length && bytes + cost > BATCH_BYTES) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push({
        row,
        part: part++,
        json: current.value,
        last: next.done === true,
      });
      bytes += cost;
      produced = true;
      current = next;
    }
    if (!produced) throw new Error(`Session stream publication row ${row} produced no fragments`);
  }
  if (batch.length) yield batch;
}
export async function replaceStreamedSource(database, replacement, assertCurrent, prepare) {
  const publish = () =>
    database.runPublication(async (scope) => {
      let needsDiscard = true;
      try {
        await scope.execute({
          type: 'stage.start',
          input: {
            header: replacement.header,
          },
        });
        for (const fragments of publicationBatches(replacement.database, replacement.rows)) {
          throwIfCancelled(replacement.signal);
          await scope.execute({
            type: 'stage.append',
            input: {
              fragments,
            },
          });
        }
        const result = await database.retryPublication(async () => {
          const outcome = await scope.execute({
            type: 'source.replace',
            input: {
              state: database.publicationState(),
            },
          });
          if (outcome?.ok || outcome?.entered) needsDiscard = false;
          return outcome;
        }, prepare);
        if (database.isShadow) assertCurrent();
        return result;
      } finally {
        if (needsDiscard) {
          try {
            await scope.execute({
              type: 'stage.discard',
              input: void 0,
            });
          } catch {}
        }
      }
    }, assertCurrent);
  return database.withSourceMutation ? database.withSourceMutation(publish) : publish();
}
function existingContentHash(existingHash) {
  return existingHash?.startsWith('sqlite:')
    ? existingHash.slice(existingHash.lastIndexOf(':') + 1)
    : existingHash;
}
async function projectWorkspace(scope, options = {}) {
  const workspace = openWorkspace(options.directory);
  options.onTemp?.(workspace.dir);
  const rssStart = process.memoryUsage().rss;
  let maxRss = rssStart;
  const noteRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > maxRss) maxRss = rss;
  };
  try {
    throwIfCancelled(options.signal);
    const copied = await copySnapshot(scope, workspace);
    noteRss();
    if (!copied) return null;
    const rendered = await renderSnapshot(
      workspace,
      {
        ...options,
        snapshotSessionKey: copied.sessionKey,
        mtimeMs: options.updatedAtMs ?? copied.stats.maxSeq ?? 0,
        redactText: options.redactText ?? ((text) => redactSensitiveText(text, { mode: 'tools' })),
      },
      noteRss,
    );
    const chunks = options.returnChunks ? readChunks(workspace) : void 0;
    return {
      ...rendered,
      ...copied,
      chunks,
      rssStart,
      maxRss,
      path: sessionPathForSessionIdentity(scope.agentId, scope.sessionId),
    };
  } finally {
    workspace.close();
  }
}
export async function projectRecords(records, options = {}) {
  const workspace = openWorkspace(options.directory);
  const rssStart = process.memoryUsage().rss;
  let maxRss = rssStart;
  try {
    const insert = workspace.events.prepare('INSERT INTO events (ord, event_json) VALUES (?, ?)');
    workspace.events.exec('BEGIN');
    // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
    records.forEach((record, ord) => insert.run(ord, JSON.stringify(record)));
    workspace.events.exec('COMMIT');
    const rendered = await renderSnapshot(
      workspace,
      {
        ...options,
        redactText: options.redactText ?? ((text) => redactSensitiveText(text, { mode: 'tools' })),
      },
      () => {
        const rss = process.memoryUsage().rss;
        if (rss > maxRss) maxRss = rss;
      },
    );
    return {
      ...rendered,
      sourceEvents: records.length,
      chunks: options.returnChunks ? readChunks(workspace) : void 0,
      rssStart,
      maxRss,
    };
  } finally {
    workspace.close();
  }
}
export async function projectAgentSession(scope, options = {}) {
  return projectWorkspace(scope, options);
}
export async function runStreamIndex(options) {
  const capture = options.captureRedaction ?? captureSensitiveTextRedactionSnapshot;
  const revision = options.currentRevision ?? getSecretRedactionRegistryRevision;
  const createRedactor = options.createRedactor ?? createSensitiveTextRedactor;
  const rssStart = process.memoryUsage().rss;
  let maxRss = rssStart;
  const noteRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > maxRss) maxRss = rss;
  };
  let published = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = capture();
    const workspace = openWorkspace(options.directory);
    options.onTemp?.(workspace.dir);
    try {
      throwIfCancelled(options.signal);
      const copied = await copySnapshot(options.scope, workspace);
      options.settle?.();
      noteRss();
      if (!copied)
        return {
          handled: true,
          action: 'missing',
          rssStart,
          maxRss,
        };
      const rendered = await renderSnapshot(
        workspace,
        {
          ...options,
          snapshotSessionKey: copied.sessionKey,
          mtimeMs: options.updatedAtMs ?? copied.stats.maxSeq ?? 0,
          redactText: createRedactor(snapshot),
        },
        noteRss,
      );
      if (snapshot.registryRevision !== revision()) continue;
      const summary = {
        ...rendered,
        ...copied,
        rssStart,
        maxRss,
        path: sessionPathForSessionIdentity(options.scope.agentId, options.scope.sessionId),
      };
      if (!indexableEntry(rendered)) {
        await options.deleteIndexed?.(summary.path);
        return {
          handled: true,
          action: 'skipped',
          ...summary,
        };
      }
      const storedHash = `sqlite:${copied.stats.lastMutationAtMs ?? copied.stats.maxSeq}:${rendered.hash}`;
      const existingHash = options.existingHash?.(summary.path);
      if (
        !options.needsFullReindex &&
        existingHash !== void 0 &&
        existingContentHash(existingHash) === rendered.hash
      ) {
        if (
          (options.isDirty?.(options.scope.absPath) || existingHash !== storedHash) &&
          options.updateUnchanged
        ) {
          const updated = await options.updateUnchanged({
            path: summary.path,
            mtimeMs: options.updatedAtMs ?? copied.stats.maxSeq,
            size: copied.stats.sizeBytes,
            hash: storedHash,
            existingHash,
          });
          if (updated === false)
            throw new MemoryIndexRevisionConflictError(
              `Memory session source ${summary.path} changed during metadata refresh; retry incremental sync.`,
            );
        }
        return {
          handled: true,
          action: 'unchanged',
          ...summary,
          storedHash,
        };
      }
      const embedded = await embedChunks(workspace, options, noteRss);
      noteRss();
      if (snapshot.registryRevision !== revision()) continue;
      const vectorReady =
        embedded.sampleDimensions && options.ensureVectorReady
          ? await options.ensureVectorReady(embedded.sampleDimensions)
          : false;
      const mtimeMs = options.updatedAtMs ?? copied.stats.maxSeq;
      const header = {
        entry: {
          path: summary.path,
          hash: storedHash,
          mtimeMs,
          size: copied.stats.sizeBytes,
        },
        model: options.model ?? 'fts-only',
        now: Date.now(),
        vectorReady: Boolean(vectorReady),
        source: 'sessions',
        agentId: options.scope.agentId,
        sessionId: options.scope.sessionId,
        delta: false,
      };
      const result = await options.publish({
        axleStreamPublication: true,
        header,
        rows: embedded.total,
        database: workspace.chunks,
        signal: options.signal,
      });
      options.settle?.();
      noteRss();
      published = true;
      return {
        handled: true,
        action: 'indexed',
        ...summary,
        maxRss,
        storedHash,
        chunkCount: embedded.total,
        embedPages: embedded.pages ?? 0,
        vectorReady: Boolean(vectorReady),
        published,
        publication: result,
      };
    } finally {
      workspace.close();
    }
  }
  throw new Error('Session transcript redaction changed during preparation; retry the operation.');
}
export async function indexSqliteSession(manager, params) {
  if (!streamIndexEnabled()) return { handled: false };
  const corpus = params.corpusEntry;
  if (corpus?.transcriptSource !== 'sqlite' || !corpus.storePath || !corpus.sessionId)
    return { handled: false };
  const built = manager.buildSessionEntryOptions(corpus);
  manager.beginSyncProviderGeneration();
  try {
    const generation = manager.syncProviderGeneration;
    const semantic = generation?.kind === 'semantic' && generation.provider;
    const memoryPath = sessionPathForSessionIdentity(
      built.agentId ?? corpus.agentId,
      corpus.sessionId,
    );
    const result = await runStreamIndex({
      scope: {
        agentId: built.agentId ?? corpus.agentId,
        sessionId: corpus.sessionId,
        ...(built.sessionKey ? { sessionKey: built.sessionKey } : {}),
        storePath: corpus.storePath,
        absPath: params.absPath,
      },
      absPath: params.absPath,
      sessionKey: built.sessionKey,
      sessionKind: built.sessionKind,
      generatedByDreamingNarrative: built.generatedByDreamingNarrative,
      generatedByCronRun: built.generatedByCronRun,
      updatedAtMs: built.updatedAtMs,
      chunking: manager.settings.chunking,
      needsFullReindex: params.needsFullReindex,
      provider: semantic
        ? {
            id: generation.provider.id,
            maxInputTokens: generation.provider.maxInputTokens,
          }
        : void 0,
      hardMaxInputTokens: EMBEDDING_BATCH_MAX_TOKENS,
      model: semantic ? generation.provider.model : 'fts-only',
      signal: params.signal,
      closed: () => manager.closed,
      existingHash: (pathname) =>
        params.existingHashes
          ? params.existingHashes.get(pathname)
          : readMemorySourceHash(manager.db, 'sessions', pathname),
      isDirty: (absPath) => manager.sessionsDirtyFiles.has(absPath),
      updateUnchanged: async (entry) => {
        const database = manager.database;
        const assertCurrent = () => {
          if (manager.closed || !database.isOpen || manager.database !== database)
            throw new Error('Memory source owner changed during hash lookup');
        };
        return database.refreshSourceState(
          {
            path: entry.path,
            hash: entry.hash,
            mtime: entry.mtimeMs,
            size: entry.size,
            expectedHash: entry.existingHash,
          },
          assertCurrent,
        );
      },
      deleteIndexed: (pathname) => manager.deleteIndexedFile(pathname, 'sessions'),
      ensureVectorReady: semantic ? (dimensions) => manager.ensureVectorReady(dimensions) : void 0,
      embedPage: semantic
        ? async (page) => {
            const candidates = page.map((chunk) => ({
              chunk,
              entry: { path: memoryPath },
              source: 'sessions',
            }));
            return manager.batch.enabled
              ? manager.embedChunksWithBatch(candidates, 'sessions', generation)
              : manager.embedChunksInBatches(candidates, generation);
          }
        : void 0,
      publish: async (replacement) => {
        const database = manager.database;
        const sourceDatabase = generation?.database ?? manager.publishedDatabase ?? database;
        const assertCurrent = () => {
          if (
            manager.closed ||
            database.closed ||
            !database.isOpen ||
            manager.database !== database ||
            (generation &&
              (sourceDatabase !== manager.publishedDatabase ||
                sourceDatabase.closed ||
                !sourceDatabase.isOpen ||
                manager.syncProviderGeneration !== generation))
          )
            throw new Error('Memory source owner changed before replacement');
        };
        const assertNotForgotten = async () => {
          assertCurrent();
          const predicate = await sourceDatabase.read(
            {
              type: 'session.current',
              input: {
                agentId: manager.agentId,
                sessionId: corpus.sessionId,
              },
            },
            assertCurrent,
          );
          assertCurrent();
          if (predicate === 'forgotten') {
            manager.markFailedFullReindexRetry({
              memory: false,
              sessions: true,
            });
            throw new Error(
              'A session was forgotten while memory indexing was running; retry the memory index.',
            );
          }
        };
        return withMemoryWorkspaceLock(manager.workspaceDir, async () => {
          await assertNotForgotten();
          const published = await database.replaceSource(replacement, assertCurrent, async () => {
            await assertNotForgotten();
            return true;
          });
          if (
            published &&
            typeof published === 'object' &&
            published.databaseRevision !== void 0 &&
            generation &&
            database === generation.database
          ) {
            if (published.beforeRevision !== generation.databaseRevision)
              generation.cacheWritesInvalidated = true;
            generation.databaseRevision = published.databaseRevision;
          }
          database.vectorDegradedWriteWarningShown = logMemoryVectorDegradedWrite({
            vectorEnabled: manager.vector.enabled,
            vectorReady: replacement.header.vectorReady,
            chunkCount: replacement.rows,
            warningShown: database.vectorDegradedWriteWarningShown,
            loadError: manager.vector.loadError,
            warn: (message) => log.warn(message),
          });
          return published;
        });
      },
    });
    return result;
  } finally {
    manager.endSyncProviderGeneration();
  }
}
