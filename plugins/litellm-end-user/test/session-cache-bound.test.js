'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('../dist/index.js');
const I = mod._internal;

function freshState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'litellm-session-cache-'));
  I.setStateDir(dir);
  I.resetSessionCaches();
  return dir;
}

test('session maps stay at the cap and keep the newest key', () => {
  freshState();
  const n = I.SESSION_CACHE_MAX + 40;
  for (let i = 0; i < n; i++) I.persistTag(`session-${i}`, `agent:s${i}`, 'chat');
  const snap = I.sessionCacheSnapshot();
  assert.equal(snap.tags.length, I.SESSION_CACHE_MAX);
  assert.equal(snap.tags.includes(`session-${n - 1}`), true);
  assert.equal(snap.tags.includes('session-0'), false);
});

test('cached correlation bodies are truncated; on-disk files are kept', () => {
  const dir = freshState();
  const body = 'x'.repeat(I.SESSION_CORR_BODY_MAX + 5000);
  I.persistCorrelation('session-body', 'corr-1', { messageBody: body });
  const snap = I.sessionCacheSnapshot();
  assert.equal(snap.corr.length, 1);
  assert.equal(snap.corr[0].bodyLen, I.SESSION_CORR_BODY_MAX);
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.corr.json'));
  assert.equal(files.length, 1);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
  assert.equal(onDisk.correlationId, 'corr-1');
  assert.equal(onDisk.messageBody, undefined);
});

test('entries older than the ttl leave the maps and stay on disk', () => {
  const dir = freshState();
  for (let i = 0; i < 10; i++) I.persistTag(`aged-${i}`, `agent:a${i}`, 'chat');
  const before = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'current.json');
  assert.equal(before.length, 10);
  I.pruneSessionCaches(Date.now() + I.SESSION_CACHE_TTL_MS + 1000);
  assert.equal(I.sessionCacheSnapshot().tags.length, 0);
  const after = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'current.json');
  assert.equal(after.length, 10);
});

test('a just-written key is kept when it is the only one inside the ttl window', () => {
  freshState();
  I.persistTag('keep-me', 'agent:keep', 'chat');
  I.pruneSessionCaches(Date.now() + I.SESSION_CACHE_TTL_MS + 1000, 'keep-me');
  assert.deepEqual(I.sessionCacheSnapshot().tags, ['keep-me']);
});

test('loading identity from disk still prunes the in-memory map', () => {
  const dir = freshState();
  const extra = I.SESSION_CACHE_MAX + 5;
  for (let i = 0; i < extra; i++) I.persistTag(`disk-${i}`, `agent:d${i}`, 'chat');
  I.resetSessionCaches();
  assert.equal(I.sessionCacheSnapshot().tags.length, 0);
  for (let i = 0; i < extra; i++) {
    const ident = I.loadIdentityExact(`disk-${i}`);
    assert.equal(ident.tag, `agent:d${i}`);
  }
  const snap = I.sessionCacheSnapshot();
  assert.equal(snap.tags.length, I.SESSION_CACHE_MAX);
  assert.equal(snap.tags.includes(`disk-${extra - 1}`), true);
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && !name.startsWith('current'));
  assert.ok(files.length >= extra);
});
