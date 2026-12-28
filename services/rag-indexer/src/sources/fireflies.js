// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Fireflies meeting transcripts through the governed mcp-fireflies server (PRD 4.1: transcripts
// are durable records; collection `meetings`). The API key stays in mcp-fireflies (PRD 15).
//
// Listing: fireflies_list_transcripts returns one line per meeting ("• <title> — <date> ... id:<id>").
// Each transcript in the window (FIREFLIES_SINCE_DAYS, default 90) becomes one document
// `fireflies://<id>` whose text is what fireflies_get_transcript returns (summary first, then the
// transcript when the tool offers a sentences switch). Argument names are read from the tool's
// schema (tools/list), so a renamed argument in the server does not break ingestion silently.
// A transcript never changes after the meeting: an indexed one is not fetched again. No
// reconcile: meetings that age out of the window stay indexed.
//
// Env: FIREFLIES_SINCE_DAYS (90), FIREFLIES_LIMIT (50), FIREFLIES_COLLECTION (meetings),
//      FIREFLIES_SERVER (fireflies) + the governed MCP env (src/mcp.js)
const { GovernedMcp } = require('../mcp');
const { runConnector } = require('./connector');

const LINE =
  /^\s*[•*-]\s*(.+?)\s+[—-]\s+(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?.*?\bid:\s*([A-Za-z0-9_-]+)/;

function parseList(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (m) out.push({ title: m[1].trim(), date: m[2], time: m[3] || null, id: m[4] });
  }
  return out;
}

function argNames(tool) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const props = (tool && tool.inputSchema && tool.inputSchema.properties) || {};
  const keys = Object.keys(props);
  const id = keys.find((k) => /^(id|transcript_?id|transcriptId)$/i.test(k)) || 'id';
  const sentences = keys.find(
    (k) => /sentence/i.test(k) && (!props[k].type || props[k].type === 'boolean'),
  );
  const limit = keys.find((k) => /^limit$/i.test(k));
  return { id, sentences, limit };
}

async function run({ ragUrl, log = () => {}, env = process.env, mcp, fetchImpl = fetch } = {}) {
  const client = mcp || GovernedMcp.fromEnv(env, { fetchImpl });
  const server = env.FIREFLIES_SERVER || 'fireflies';
  const collection = env.FIREFLIES_COLLECTION || 'meetings';
  const sinceDays = Math.max(1, Number(env.FIREFLIES_SINCE_DAYS) || 90);
  const limit = Math.max(1, Math.min(200, Number(env.FIREFLIES_LIMIT) || 50));
  const tools = await client.listTools(server);
  const listTool = tools.get('fireflies_list_transcripts');
  const getTool = tools.get('fireflies_get_transcript');
  if (!listTool || !getTool)
    throw new Error(
      `${server}: fireflies_list_transcripts / fireflies_get_transcript not available to this tenant`,
    );
  const la = argNames(listTool);
  const ga = argNames(getTool);
  const cutoff = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10);

  return runConnector({
    name: 'fireflies',
    collection,
    ragUrl,
    env,
    log,
    fetchImpl,
    reconcile: false,
    listItems: async () => {
      const text = await client.callText(
        server,
        'fireflies_list_transcripts',
        la.limit ? { [la.limit]: limit } : {},
      );
      const meetings = parseList(text).filter((m) => m.date >= cutoff);
      return {
        items: meetings.map((m) => ({
          key: m.id,
          name: `${m.date} ${m.title}`,
          title: m.title,
          // Constant per meeting: an indexed transcript is never fetched again.
          modifiedAt: `${m.date}T${m.time || '00:00'}:00Z`,
          url: `https://app.fireflies.ai/view/${encodeURIComponent(m.id)}`,
          meta: { meeting_date: m.date },
        })),
      };
    },
    fetchDocument: async (item) => {
      const args = { [ga.id]: item.key };
      if (ga.sentences) args[ga.sentences] = true;
      const text = await client.callText(server, 'fireflies_get_transcript', args);
      return {
        text: `# ${item.title}\n\nMeeting date: ${item.meta.meeting_date}\n\n${text}`,
        title: item.title,
        format: 'transcript',
      };
    },
  });
}

module.exports = { run, parseList, argNames };
