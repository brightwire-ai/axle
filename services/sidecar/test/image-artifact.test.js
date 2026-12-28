import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { imageIdentity, saveImageArtifact } from '../src/image-artifact.js';

test('handoff signature binds tenant, persona, request id and freshness', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const now = Date.now();
  const headers = {
    'x-axle-tenant': 'brightwire',
    'x-axle-persona': 'diana-designer',
    'x-axle-request-id': 'request',
    'x-axle-tenant-signature': `v2.${now}.${sign(null, Buffer.from(`brightwire\ndiana-designer\nrequest\n${now}`), privateKey).toString('base64url')}`,
  };
  assert.equal(imageIdentity(headers, 'brightwire', pem, now), 'diana-designer');
  assert.equal(imageIdentity(headers, 'other', pem, now), null);
  assert.equal(
    imageIdentity({ ...headers, 'x-axle-persona': 'main' }, 'brightwire', pem, now),
    null,
  );
  assert.equal(imageIdentity(headers, 'brightwire', pem, now + 300001), null);
  assert.equal(imageIdentity(headers, 'brightwire', '', now), null);
});
test('file lands in roster workspace, confirms hash and size, refuses overwrite, bad type/digest/path and symlink escape', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'image-handoff-'));
  const overlayDir = join(stateDir, 'overlay');
  const seat = join(stateDir, 'workspace/personas/diana-designer');
  try {
    await mkdir(overlayDir);
    await mkdir(seat, { recursive: true });
    await writeFile(
      join(overlayDir, 'agents.local.json5'),
      JSON.stringify({
        entries: {
          'diana-designer': { workspace: '/home/node/.openclaw/workspace/personas/diana-designer' },
        },
      }),
    );
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=',
      'base64',
    );
    const body = {
      filename: `generated-${randomUUID()}.png`,
      data: bytes.toString('base64'),
      format: 'png',
      width: 1,
      height: 1,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const cfg = { stateDir, overlayDir, persona: 'diana-designer' };
    const result = await saveImageArtifact(body, cfg);
    assert.equal(result.path, `site/media/${body.filename}`);
    assert.equal(result.size, bytes.length);
    assert.deepEqual(await readFile(join(seat, result.path)), bytes);
    await assert.rejects(saveImageArtifact(body, cfg), /EEXIST/);
    await assert.rejects(saveImageArtifact({ ...body, filename: '../hero.png' }, cfg), /filename/);
    await assert.rejects(saveImageArtifact({ ...body, sha256: 'bad' }, cfg), /digest/);
    await assert.rejects(
      saveImageArtifact(
        { ...body, format: 'jpeg', filename: `generated-${randomUUID()}.jpeg` },
        cfg,
      ),
      /type/,
    );
    await assert.rejects(saveImageArtifact(body, { ...cfg, persona: 'main' }), /roster/);
    await rm(join(seat, 'site'), { recursive: true });
    await symlink(tmpdir(), join(seat, 'site'));
    await assert.rejects(saveImageArtifact(body, cfg), /escaped/);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
