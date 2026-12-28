/** Transfer bytes inside the gateway. The loopback Gmail call traverses the SAME
 * authentication, Workspace, tool policy, guards, rate limits and audit as a caller
 * read; it does not share credentials between MCP servers or widen DWD scopes. */
import type { IncomingMessage } from 'node:http';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE = Math.ceil((MAX_BYTES * 4) / 3) + 1024 * 1024;
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
const record = (v: any): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function hasGmailReference(value: any): boolean {
  return (Array.isArray(value) ? value : [value]).some(
    (v) =>
      v?.method === 'tools/call' &&
      v?.params?.name === 'gdrive_upload_file' &&
      Object.hasOwn(v.params.arguments ?? {}, 'gmailAttachment'),
  );
}

export const INTERNAL_LOOPBACK_HEADER = 'x-axle-internal-loopback';

export async function resolveGmailAttachment(
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  value: any,
  req: IncomingMessage,
  timeoutMs: number,
  internalLoopbackToken?: string,
): Promise<Buffer> {
  if (
    !record(value) ||
    value.method !== 'tools/call' ||
    value.params?.name !== 'gdrive_upload_file'
  ) {
    throw new Error('gmailAttachment requires a single gdrive_upload_file call');
  }
  const args = value.params.arguments;
  const ref = args?.gmailAttachment;
  if (
    !record(ref) ||
    Object.keys(ref).some((k) => !['mailbox', 'id', 'filename', 'index'].includes(k)) ||
    typeof ref.mailbox !== 'string' ||
    !ref.mailbox.trim() ||
    typeof ref.id !== 'string' ||
    !ref.id.trim() ||
    (typeof ref.filename === 'string' && !!ref.filename.trim()) === Number.isInteger(ref.index) ||
    (ref.index !== undefined && (!Number.isInteger(ref.index) || ref.index < 0)) ||
    (ref.filename !== undefined && (typeof ref.filename !== 'string' || !ref.filename.trim())) ||
    ['text', 'base64', 'attachmentBase64'].some((k) => Object.hasOwn(args, k))
  ) {
    throw new Error(
      'gmailAttachment requires mailbox, id and exactly one of filename or index; do not pass other content sources',
    );
  }
  // Never use Host, a caller URL, or MCP session headers. This is our own listener.
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (internalLoopbackToken) headers[INTERNAL_LOOPBACK_HEADER] = internalLoopbackToken;
  for (const key of [
    'authorization',
    'x-axle-persona',
    'x-axle-actor',
    'x-axle-hub-agent-audit',
    'x-axle-hub-agent-fetch',
  ]) {
    const v = req.headers[key];
    if (typeof v === 'string') headers[key] = v;
  }
  const result = await fetch(`http://127.0.0.1:${req.socket.localPort}/mcp/gmail`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: value.id,
      method: 'tools/call',
      params: {
        name: 'gmail_get_message',
        arguments: {
          mailbox: ref.mailbox,
          id: ref.id,
          attachment:
            ref.filename !== undefined ? { filename: ref.filename } : { index: ref.index },
        },
      },
    }),
  });
  if (!result.ok || !result.body) {
    await result.body?.cancel();
    throw new Error(
      `Gmail attachment read refused or unavailable (HTTP ${result.status}); no Drive write attempted`,
    );
  }
  const reader = result.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > MAX_RESPONSE) throw new Error('Gmail attachment response exceeds transfer cap');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
  }
  const text = Buffer.concat(chunks).toString('utf8');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let rpc: any;
  try {
    if (result.headers.get('content-type')?.includes('text/event-stream')) {
      const events = text
        .split(/\r?\n\r?\n/)
        .map((e) =>
          e
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n'),
        )
        .filter(Boolean)
        .map((e) => JSON.parse(e));
      rpc = events.find((e) => e.id === value.id && (e.result || e.error));
    } else rpc = JSON.parse(text);
    if (!rpc || rpc.error || rpc.result?.isError) throw new Error();
    const blocks = rpc.result?.content;
    if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0].type !== 'text')
      throw new Error();
    const attachment = JSON.parse(blocks[0].text);
    if (
      attachment.id !== ref.id ||
      typeof attachment.data !== 'string' ||
      !Number.isInteger(attachment.size) ||
      attachment.size < 0 ||
      attachment.size > MAX_BYTES ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(attachment.data)
    )
      throw new Error();
    const bytes = Buffer.from(attachment.data, 'base64');
    if (bytes.length !== attachment.size || bytes.toString('base64') !== attachment.data)
      throw new Error();
    const { gmailAttachment: _, ...upload } = args;
    return Buffer.from(
      JSON.stringify({
        ...value,
        params: { ...value.params, arguments: { ...upload, attachmentBase64: attachment.data } },
      }),
    );
  } catch {
    // Never relay upstream content/errors: they can contain attachment bytes.
    throw new Error(
      'Gmail attachment read failed or returned invalid content; no Drive write attempted',
    );
  }
}
