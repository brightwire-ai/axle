/**
 * Built-in MCP `tools/list` response filtering for `governed-gateway`.
 * Handles both `application/json` and `text/event-stream` (StreamableHTTPServerTransport SSE),
 * single and batch JSON-RPC responses, failing closed on unparseable or unexpected payloads.
 */

export type FilterResult = { ok: true; body: string } | { ok: false; reason: string };

const SSE_FIELDS = new Set(['event', 'data', 'id', 'retry']);

function filterRpcObject(
  obj: unknown,
  isVisible: (toolName: string) => boolean,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, reason: 'invalid-rpc-object' };
  }
  const rec = obj as Record<string, unknown>;
  if (
    Object.hasOwn(rec, 'result') &&
    rec.result !== null &&
    typeof rec.result === 'object' &&
    !Array.isArray(rec.result)
  ) {
    const resultObj = rec.result as Record<string, unknown>;
    if (Object.hasOwn(resultObj, 'tools')) {
      if (!Array.isArray(resultObj.tools)) {
        return { ok: false, reason: 'invalid-tools-list' };
      }
      const filtered = resultObj.tools.filter((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const name = (entry as Record<string, unknown>).name;
        return typeof name === 'string' && isVisible(name);
      });
      return {
        ok: true,
        value: {
          ...rec,
          result: {
            ...resultObj,
            tools: filtered,
          },
        },
      };
    }
  }
  return { ok: true, value: rec };
}

/** Filter a single or batch JSON-RPC response body (`application/json`). Fails closed on parse errors. */
export function filterJsonToolsList(
  rawBody: string,
  isVisible: (toolName: string) => boolean,
): FilterResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (Array.isArray(parsed)) {
    const out: unknown[] = [];
    for (const item of parsed) {
      const r = filterRpcObject(item, isVisible);
      if (!r.ok) return r;
      out.push(r.value);
    }
    return { ok: true, body: JSON.stringify(out) };
  }
  const r = filterRpcObject(parsed, isVisible);
  if (!r.ok) return r;
  return { ok: true, body: JSON.stringify(r.value) };
}

/**
 * Filter a `text/event-stream` SSE response body from StreamableHTTPServerTransport.
 * Parses each SSE frame, joins multi-line `data:` payloads per WHATWG SSE, filters JSON-RPC
 * `result.tools` entries, and fails closed if any message payload or frame is malformed.
 */
export function filterSseToolsList(
  rawBody: string,
  isVisible: (toolName: string) => boolean,
): FilterResult {
  const normalized = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const frames = normalized.split('\n\n');
  const outFrames: string[] = [];

  for (const frame of frames) {
    if (frame === '') {
      outFrames.push('');
      continue;
    }
    const lines = frame.split('\n');
    const nonDataLines: string[] = [];
    const dataLines: string[] = [];
    let eventType: string | null = null;

    for (const line of lines) {
      if (line === '') continue;
      if (line.startsWith(':')) {
        nonDataLines.push(line);
        continue;
      }
      const colonIdx = line.indexOf(':');
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
      if (!SSE_FIELDS.has(field)) {
        return { ok: false, reason: 'invalid-sse' };
      }
      const val =
        colonIdx >= 0
          ? line[colonIdx + 1] === ' '
            ? line.slice(colonIdx + 2)
            : line.slice(colonIdx + 1)
          : '';
      if (field === 'data') {
        dataLines.push(val);
      } else {
        if (field === 'event') eventType = val.trim();
        nonDataLines.push(line);
      }
    }

    if (dataLines.length === 0) {
      outFrames.push(frame);
      continue;
    }
    const payload = dataLines.join('\n');
    const trimmed = payload.trim();
    if (!trimmed) {
      outFrames.push(frame);
      continue;
    }
    const isMessageEvent = eventType === null || eventType === '' || eventType === 'message';
    if (isMessageEvent || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const filtered = filterJsonToolsList(payload, isVisible);
      if (!filtered.ok) return filtered;
      outFrames.push([...nonDataLines, `data: ${filtered.body}`].join('\n'));
    } else {
      outFrames.push(frame);
    }
  }

  return { ok: true, body: outFrames.join('\n\n') };
}

/** Dispatch filtering based on response `content-type`. Fails closed on unsupported content types. */
export function filterToolsListResponse(
  contentType: string | undefined,
  rawBody: string,
  isVisible: (toolName: string) => boolean,
): FilterResult {
  const mediaType = (contentType ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
  if (mediaType === 'application/json') {
    return filterJsonToolsList(rawBody, isVisible);
  }
  if (mediaType === 'text/event-stream') {
    return filterSseToolsList(rawBody, isVisible);
  }
  return { ok: false, reason: 'unsupported-content-type' };
}
