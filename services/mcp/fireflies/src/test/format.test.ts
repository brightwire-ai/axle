import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fmtTimestamp, fmtTranscript, normalizeSentence } from '../format.js';

test('fmtTimestamp handles Fireflies seconds as HH:MM:SS', () => {
  assert.equal(fmtTimestamp(65), '00:01:05');
  assert.equal(fmtTimestamp(65.7), '00:01:05');
  assert.equal(fmtTimestamp(3661), '01:01:01');
  assert.equal(fmtTimestamp(0), '00:00:00');
  assert.equal(fmtTimestamp(null), '??:??:??');
});

test('fmtTimestamp treats large values as milliseconds', () => {
  // 125000 ms = 125 s = 00:02:05
  assert.equal(fmtTimestamp(125000), '00:02:05');
  // 3661000 ms = 3661 s = 01:01:01
  assert.equal(fmtTimestamp(3661000), '01:01:01');
});

test('normalizeSentence maps Fireflies fields', () => {
  const n = normalizeSentence({
    index: 3,
    speaker_name: 'Casey',
    speaker_id: 's1',
    text: 'Hello world',
    raw_text: 'Hello world',
    start_time: 12,
    end_time: 34.2,
  });
  assert.equal(n.speaker, 'Casey');
  assert.equal(n.text, 'Hello world');
  assert.equal(n.raw_text, 'Hello world');
  assert.equal(n.index, 3);
  assert.equal(n.start_label, '00:00:12');
  assert.equal(n.end_label, '00:00:34');
});

test('fmtTranscript includes Dialogue by default and can omit', () => {
  const t = {
    title: 'Demo',
    date: Date.parse('2026-09-02T12:00:00Z'),
    duration: 35,
    host_email: 'host@example.com',
    organizer_email: 'org@example.com',
    meeting_attendees: [{ displayName: 'Casey', email: 'c@x' }],
    summary: {
      overview: 'Talked about solar',
      action_items: ['Follow up'],
      topics_discussed: ['4CP'],
      keywords: ['transmission'],
      meeting_type: 'call',
    },
    transcript_url: 'https://app.fireflies.ai/view/x',
    sentences: [
      {
        index: 0,
        speaker_name: 'Casey',
        text: 'Welcome everyone',
        raw_text: 'Welcome everyone',
        start_time: 0,
        end_time: 2,
      },
      {
        index: 1,
        speaker_name: 'Alex',
        text: 'Thanks for joining',
        raw_text: 'Thanks for joining',
        start_time: 83,
        end_time: 90,
      },
    ],
  };

  const full = fmtTranscript(t);
  assert.match(full, /^[\s\S]*Dialogue:/m);
  assert.match(full, /sentence_count: 2/);
  assert.match(full, /\[00:00:00\] Casey: Welcome everyone/);
  assert.match(full, /\[00:01:23\] Alex: Thanks for joining/);
  assert.match(full, /UNTRUSTED meeting data/);
  assert.match(full, /Overview:/);
  assert.match(full, /Talked about solar/);
  assert.match(full, /Action items:/);
  assert.match(full, /Follow up/);
  assert.match(full, /Topics: 4CP/);
  assert.doesNotMatch(full, /sentences_json:/);

  const summaryOnly = fmtTranscript(t, { includeSentences: false });
  assert.match(summaryOnly, /sentences omitted/);
  assert.doesNotMatch(summaryOnly, /Dialogue:/);
  assert.doesNotMatch(summaryOnly, /Welcome everyone/);
  assert.match(summaryOnly, /Talked about solar/);
});

test('fmtTranscript empty sentences still keeps summary header', () => {
  const t = {
    title: 'Empty',
    date: Date.parse('2026-09-02T12:00:00Z'),
    duration: 1,
    summary: { overview: 'Nothing said' },
    sentences: [],
  };
  const full = fmtTranscript(t, { includeSentences: true });
  assert.match(full, /Nothing said/);
  assert.match(full, /no sentences returned/);
});
