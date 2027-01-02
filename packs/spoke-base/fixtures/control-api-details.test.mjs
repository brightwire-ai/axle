import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  fs.readFileSync(path.join(here, '../plugins/control-api/openclaw.plugin.json'), 'utf8'),
);
const persona = fs.readFileSync(path.join(here, '../defaults/personas/main/AGENTS.md'), 'utf8');
const hubTicket = fs.readFileSync(path.join(here, '../skills/hub-ticket/SKILL.md'), 'utf8');

test('control-api docs say the JSON body is in the text content and details is metadata', () => {
  for (const text of [manifest.description, persona, hubTicket]) {
    assert.match(text, /text content/);
    assert.match(text, /details/);
    assert.match(text, /metadata only/);
  }
  assert.match(manifest.description, /Tokens never appear in tool output/);
});

test('hub-ticket origin line uses a role, not a personal name', () => {
  const origin = hubTicket.split('\n').find((line) => line.trimStart().startsWith('origin:'));
  assert.ok(origin, 'hub-ticket SKILL.md has an origin line');
  assert.match(origin, /the hub admin 2026-10-26: one escalation path/);
});
