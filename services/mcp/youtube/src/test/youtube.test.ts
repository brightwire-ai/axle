/** Public caption client. Fetch is injected; these tests do not contact YouTube. */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import {
  extractPlayerResponse,
  type Fetch,
  fetchTranscript,
  TranscriptError,
  videoIdFromInput,
} from '../youtube.js';

const VIDEO = 'abcdefghijk';
const JSON3 = JSON.stringify({
  events: [
    { tStartMs: 0, segs: [{ utf8: 'Gas Town builds software factories' }] },
    { tStartMs: 1500, segs: [{ utf8: '\n' }, { utf8: 'and leaves trash mountain' }] },
  ],
});
const EN_TRACK = {
  baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO}&lang=en&si=fixture`,
  languageCode: 'en',
  kind: 'asr',
};
const DE_TRACK = {
  baseUrl: `https://www.youtube.com/api/timedtext?v=${VIDEO}&lang=de&si=fixture`,
  languageCode: 'de',
};

function player(tracks: unknown[], status = 'OK'): unknown {
  return {
    playabilityStatus: { status },
    videoDetails: { videoId: VIDEO, title: 'Example talk' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  };
}

function watchHtml(body: unknown): string {
  return `<!doctype html><script>var ytInitialPlayerResponse = ${JSON.stringify(body)};</script>`;
}

interface Seen {
  href: string;
  method: string;
  body?: string;
}

function scripted(routes: {
  watch?: { status?: number; body?: string };
  innertube?: { status?: number; body?: string };
  caption?: { status?: number; body?: string; location?: string };
}): { fetchImpl: Fetch; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      href: url.href,
      method: (init?.method ?? 'GET').toUpperCase(),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, 'www.youtube.com');
    if (url.pathname === '/watch') {
      const route = routes.watch ?? { status: 200, body: '' };
      return new Response(route.body ?? '', { status: route.status ?? 200 });
    }
    if (url.pathname === '/youtubei/v1/player') {
      const route = routes.innertube ?? { status: 500, body: '' };
      return new Response(route.body ?? '', {
        status: route.status ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/timedtext') {
      const route = routes.caption ?? { status: 200, body: '' };
      return new Response(route.body ?? '', {
        status: route.status ?? 200,
        headers: route.location ? { location: route.location } : undefined,
      });
    }
    throw new Error(`unexpected fetch ${url.pathname}`);
  }) as Fetch;
  return { fetchImpl, calls };
}

test('video ids come from watch, youtu.be, and shorts URLs, and from nowhere else', () => {
  const accepted = [
    VIDEO,
    ` ${VIDEO} `,
    `https://youtu.be/${VIDEO}`,
    `https://youtu.be/${VIDEO}?t=12`,
    `http://www.youtube.com/watch?v=${VIDEO}&list=PL`,
    `https://m.youtube.com/watch?v=${VIDEO}`,
    `https://www.youtube.com/shorts/${VIDEO}`,
    `https://www.youtube.com/shorts/${VIDEO}/`,
    `https://www.youtube.com/embed/${VIDEO}`,
    `https://www.youtube.com/live/${VIDEO}`,
  ];
  for (const input of accepted) assert.equal(videoIdFromInput(input), VIDEO, input);
  const rejected = [
    '',
    'short',
    `${VIDEO}X`,
    `https://evil.example/watch?v=${VIDEO}`,
    `https://www.youtube.com.evil.example/watch?v=${VIDEO}`,
    `https://youtu.be/${VIDEO}/extra`,
    `https://www.youtube.com/playlist?list=${VIDEO}`,
    `https://user:pass@www.youtube.com/watch?v=${VIDEO}`,
    `javascript:${VIDEO}`,
  ];
  for (const input of rejected) assert.equal(videoIdFromInput(input), null, input);
});

test('player JSON is taken from the watch page even when a string contains a brace', () => {
  const html =
    'var ytInitialPlayerResponse = null;var ytInitialPlayerResponse = ' +
    `${JSON.stringify({
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: 'brace } in title' },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [EN_TRACK] } },
    })};`;
  const parsed = extractPlayerResponse(html);
  assert.equal(
    (parsed as { videoDetails: { title: string } }).videoDetails.title,
    'brace } in title',
  );
  assert.equal(extractPlayerResponse('<html>consent</html>'), null);
});

test('a caption track is returned with its language and auto-generated flag', async () => {
  const { fetchImpl, calls } = scripted({
    watch: { body: watchHtml(player([EN_TRACK, DE_TRACK])) },
    caption: { body: JSON3 },
  });
  const transcript = await fetchTranscript({ url: `https://youtu.be/${VIDEO}` }, fetchImpl);
  assert.equal(transcript.videoId, VIDEO);
  assert.equal(transcript.title, 'Example talk');
  assert.equal(transcript.language, 'en');
  assert.equal(transcript.autoGenerated, true);
  assert.equal(transcript.text, 'Gas Town builds software factories\nand leaves trash mountain');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.method, 'GET');
  assert.match(calls[0]?.href ?? '', new RegExp(`/watch\\?v=${VIDEO}`));
  assert.equal(calls[1]?.method, 'GET');
  assert.match(calls[1]?.href ?? '', /\/api\/timedtext/);
  assert.match(calls[1]?.href ?? '', /fmt=json3/);
  assert.doesNotMatch(JSON.stringify(transcript), /timedtext|fixture/);

  const german = await fetchTranscript(
    { url: `https://www.youtube.com/shorts/${VIDEO}`, language: 'de' },
    scripted({
      watch: { body: watchHtml(player([EN_TRACK, DE_TRACK])) },
      caption: { body: JSON.stringify({ events: [{ segs: [{ utf8: 'Hallo' }] }] }) },
    }).fetchImpl,
  );
  assert.equal(german.language, 'de');
  assert.equal(german.autoGenerated, false);
  assert.equal(german.text, 'Hallo');
});

test('a video with no public captions is an error and does not request a second host', async () => {
  const { fetchImpl, calls } = scripted({
    watch: { body: watchHtml(player([])) },
  });
  await assert.rejects(
    () => fetchTranscript({ url: `https://www.youtube.com/watch?v=${VIDEO}` }, fetchImpl),
    (e: unknown) =>
      e instanceof TranscriptError && e.message === 'This video has no public captions.',
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.href ?? '', /\/watch/);
});

test('a watch page without a player response falls through to the public player endpoint', async () => {
  const { fetchImpl, calls } = scripted({
    watch: { body: '<html>consent</html>' },
    innertube: { body: JSON.stringify(player([EN_TRACK])) },
    caption: { body: JSON3 },
  });
  const transcript = await fetchTranscript({ url: VIDEO }, fetchImpl);
  assert.match(transcript.text, /Gas Town/);
  assert.equal(calls.length, 3);
  assert.equal(calls[1]?.method, 'POST');
  assert.match(calls[1]?.href ?? '', /\/youtubei\/v1\/player/);
  const body = JSON.parse(calls[1]?.body ?? '{}') as { videoId?: string; key?: string };
  assert.equal(body.videoId, VIDEO);
  assert.equal(body.key, undefined);
  assert.doesNotMatch(calls[1]?.body ?? '', /api_key/);
});

test('a player response for a different video is refused before captions are fetched', async () => {
  const other = player([EN_TRACK]) as { videoDetails: { videoId: string } };
  other.videoDetails.videoId = 'zzzzzzzzzzz';
  const { fetchImpl, calls } = scripted({ watch: { body: watchHtml(other) } });
  await assert.rejects(
    () => fetchTranscript({ url: VIDEO }, fetchImpl),
    /captions for a different video/,
  );
  assert.equal(calls.length, 1);
});

test('a caption track on another host is refused before it is fetched', async () => {
  const evil = {
    ...EN_TRACK,
    baseUrl: 'https://evil.example/api/timedtext?v=abcdefghijk',
  };
  const { fetchImpl, calls } = scripted({ watch: { body: watchHtml(player([evil])) } });
  await assert.rejects(
    () => fetchTranscript({ url: VIDEO }, fetchImpl),
    /not a public timedtext URL/,
  );
  assert.deepEqual(
    calls.map((call) => new URL(call.href).pathname),
    ['/watch'],
  );
});

test('a caption redirect is not followed', async () => {
  const { fetchImpl, calls } = scripted({
    watch: { body: watchHtml(player([EN_TRACK])) },
    caption: { status: 302, location: 'https://evil.example/video.mp4' },
  });
  await assert.rejects(
    () => fetchTranscript({ url: VIDEO }, fetchImpl),
    /YouTube caption request failed \(HTTP 302\)/,
  );
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls.map((call) => call.href).join('\n'), /evil\.example/);
});

test('an XML caption body is read when the track is not JSON', async () => {
  const xml =
    '<?xml version="1.0" encoding="utf-8" ?><transcript>' +
    '<text start="0" dur="1">Gas Town &amp; factories</text>' +
    '<text start="1" dur="1">next line</text></transcript>';
  const { fetchImpl, calls } = scripted({
    watch: {
      body: watchHtml(
        player([{ ...DE_TRACK, baseUrl: `https://youtube.com/api/timedtext?v=${VIDEO}&fmt=srv3` }]),
      ),
    },
    caption: { body: xml },
  });
  const transcript = await fetchTranscript({ url: VIDEO, language: 'de' }, fetchImpl);
  assert.equal(transcript.text, 'Gas Town & factories\nnext line');
  assert.equal(transcript.autoGenerated, false);
  assert.match(calls[1]?.href ?? '', /^https:\/\/www\.youtube\.com\/api\/timedtext\?/);
  assert.match(calls[1]?.href ?? '', /fmt=srv3/);
  assert.doesNotMatch(calls[1]?.href ?? '', /fmt=json3/);
});

test('a private or unavailable video is refused without reading a caption track', async () => {
  const locked = scripted({ watch: { body: watchHtml(player([EN_TRACK], 'LOGIN_REQUIRED')) } });
  await assert.rejects(() => fetchTranscript({ url: VIDEO }, locked.fetchImpl), /not public/);
  assert.equal(locked.calls.length, 1);

  const unavailable = player([], 'ERROR') as {
    playabilityStatus: { status: string; reason?: string };
  };
  unavailable.playabilityStatus.reason = 'Video unavailable';
  const gone = scripted({ watch: { body: watchHtml(unavailable) } });
  await assert.rejects(
    () => fetchTranscript({ url: VIDEO }, gone.fetchImpl),
    /YouTube could not play this video: Video unavailable/,
  );
  assert.equal(gone.calls.length, 1);
});

test('an invalid url or language does not call YouTube', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    throw new Error('network');
  }) as Fetch;
  await assert.rejects(
    () => fetchTranscript({ url: 'https://evil.example/watch?v=abcdefghijk' }, fetchImpl),
    /Not a YouTube video URL/,
  );
  await assert.rejects(
    () => fetchTranscript({ url: VIDEO, language: 'english' }, fetchImpl),
    /Language must be a code/,
  );
  assert.equal(calls, 0);
});

async function listen(
  app: ReturnType<typeof createApp>['app'],
): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => srv.once('listening', resolve));
  const address = srv.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => srv.close((error) => (error ? reject(error) : resolve()))),
  };
}

test('POST /mcp returns caption text for a mocked caption track', async () => {
  const { fetchImpl } = scripted({
    watch: { body: watchHtml(player([EN_TRACK])) },
    caption: { body: JSON3 },
  });
  const { app } = createApp({} as NodeJS.ProcessEnv, fetchImpl);
  const srv = await listen(app);
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'youtube_transcript', arguments: { url: `https://youtu.be/${VIDEO}` } },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /Gas Town builds software factories/);
    assert.match(text, /language: en/);
    assert.match(text, /autoGenerated: true/);
    assert.doesNotMatch(text, /fixture|timedtext|api_key/i);
  } finally {
    await srv.close();
  }
});

test('POST /mcp returns an error result when the video has no captions', async () => {
  const { fetchImpl, calls } = scripted({ watch: { body: watchHtml(player([])) } });
  const { app } = createApp({} as NodeJS.ProcessEnv, fetchImpl);
  const srv = await listen(app);
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'youtube_transcript',
          arguments: { url: `https://www.youtube.com/watch?v=${VIDEO}`, language: 'en' },
        },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /This video has no public captions\./);
    assert.match(text, /"isError":\s*true/);
    assert.equal(calls.length, 1);
  } finally {
    await srv.close();
  }
});

test('timestamps: true prefixes caption cues across json3, XML (srv1 and srv3), and WebVTT, while default omits them', async () => {
  // JSON3: normal events, >1 hour timestamp, newline-only event skipped, invalid/missing timestamp omitted cleanly
  const json3Body = JSON.stringify({
    events: [
      { tStartMs: 0, segs: [{ utf8: 'Intro line' }] },
      { tStartMs: 1200, segs: [{ utf8: '\n' }] },
      { tStartMs: 65_400, segs: [{ utf8: 'Second' }, { utf8: ' part\ncontinued' }] },
      { tStartMs: 3_725_000, segs: [{ utf8: 'Past one hour' }] },
      { tStartMs: -500, segs: [{ utf8: 'Negative ignored' }] },
      { segs: [{ utf8: 'No timestamp' }] },
    ],
  });
  const json3Res = await fetchTranscript(
    { url: VIDEO, timestamps: true },
    scripted({
      watch: { body: watchHtml(player([EN_TRACK])) },
      caption: { body: json3Body },
    }).fetchImpl,
  );
  assert.equal(
    json3Res.text,
    [
      '[00:00] Intro line',
      '[01:05] Second part continued',
      '[1:02:05] Past one hour',
      'Negative ignored',
      'No timestamp',
    ].join('\n'),
  );

  // XML srv1 (<text start="seconds">)
  const xmlSrv1 =
    '<?xml version="1.0" encoding="utf-8" ?><transcript>' +
    '<text start="0" dur="1.5">Opening &amp; setup</text>' +
    '<text start="83.9" dur="2">Key point</text>' +
    '<text start="3661.2" dur="2">Wrap up</text>' +
    '<text start="   " dur="1">Blank start</text>' +
    '<text start="10" dur="1">   </text>' +
    '</transcript>';
  const xmlSrv1Res = await fetchTranscript(
    { url: VIDEO, language: 'de', timestamps: true },
    scripted({
      watch: {
        body: watchHtml(
          player([
            { ...DE_TRACK, baseUrl: `https://youtube.com/api/timedtext?v=${VIDEO}&fmt=srv1` },
          ]),
        ),
      },
      caption: { body: xmlSrv1 },
    }).fetchImpl,
  );
  assert.equal(
    xmlSrv1Res.text,
    ['[00:00] Opening & setup', '[01:23] Key point', '[1:01:01] Wrap up', 'Blank start'].join('\n'),
  );

  // XML srv3 (<p t="ms">)
  const xmlSrv3 =
    '<?xml version="1.0" encoding="utf-8" ?><timedtext><body>' +
    '<p t="5000" d="2000"><s>First</s> <s>segment</s></p>' +
    '<p t="125000" d="3000">Second segment</p>' +
    '</body></timedtext>';
  const xmlSrv3Res = await fetchTranscript(
    { url: VIDEO, language: 'de', timestamps: true },
    scripted({
      watch: {
        body: watchHtml(
          player([
            { ...DE_TRACK, baseUrl: `https://youtube.com/api/timedtext?v=${VIDEO}&fmt=srv3` },
          ]),
        ),
      },
      caption: { body: xmlSrv3 },
    }).fetchImpl,
  );
  assert.equal(xmlSrv3Res.text, ['[00:05] First segment', '[02:05] Second segment'].join('\n'));

  // WebVTT (YouTube header metadata, MM:SS.mmm and HH:MM:SS.mmm cues, multi-line cue collapsed)
  const vtt = [
    'WEBVTT',
    'Kind: captions',
    'Language: de',
    '',
    'NOTE ignored comment',
    'second note line',
    '',
    '1',
    '00:01.500 --> 00:04.000 align:start',
    'Hello <c>world</c>',
    'on two lines',
    '',
    '01:02:03.400 --> 01:02:06.000',
    'Late quote',
  ].join('\n');
  const vttRes = await fetchTranscript(
    { url: VIDEO, language: 'de', timestamps: true },
    scripted({
      watch: {
        body: watchHtml(
          player([
            { ...DE_TRACK, baseUrl: `https://youtube.com/api/timedtext?v=${VIDEO}&fmt=vtt` },
          ]),
        ),
      },
      caption: { body: vtt },
    }).fetchImpl,
  );
  assert.equal(
    vttRes.text,
    ['[00:01] Hello world on two lines', '[1:02:03] Late quote'].join('\n'),
  );

  // Default (timestamps omitted or false) still omits timestamps on VTT
  const vttPlain = await fetchTranscript(
    { url: VIDEO, language: 'de', timestamps: false },
    scripted({
      watch: {
        body: watchHtml(
          player([
            { ...DE_TRACK, baseUrl: `https://youtube.com/api/timedtext?v=${VIDEO}&fmt=vtt` },
          ]),
        ),
      },
      caption: { body: vtt },
    }).fetchImpl,
  );
  assert.equal(vttPlain.text, 'Hello world\non two lines\nLate quote');
});

test('POST /mcp returns timestamped caption lines when timestamps: true is passed', async () => {
  const { fetchImpl } = scripted({
    watch: { body: watchHtml(player([EN_TRACK])) },
    caption: { body: JSON3 },
  });
  const { app } = createApp({} as NodeJS.ProcessEnv, fetchImpl);
  const srv = await listen(app);
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'youtube_transcript',
          arguments: { url: `https://youtu.be/${VIDEO}`, timestamps: true },
        },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /\[00:00\] Gas Town builds software factories/);
    assert.match(text, /\[00:01\] and leaves trash mountain/);
  } finally {
    await srv.close();
  }
});

test('sources do not shell out, download media, or call a paid caption service', () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  const src = readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => readFileSync(join(srcDir, name), 'utf8'))
    .join('\n');
  assert.ok(src.includes('fetchTranscript'));
  assert.doesNotMatch(src, /child_process/);
  assert.doesNotMatch(src, /yt-dlp/);
  assert.doesNotMatch(src, /apify/i);
  assert.doesNotMatch(src, /googlevideo\.com/);
  assert.doesNotMatch(src, /execFile|spawn\(/);
});
