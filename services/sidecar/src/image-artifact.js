// Private, opt-in image-gen -> spoke handoff. Ingress is restricted to the hub
// image-gen pod. Verify the gateway's signed persona independently, then create
// an exclusive generated filename inside that roster seat's workspace.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { readBodyCapped } from './controlproxy.js';
import { parseJson5 } from './json5.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export function imageIdentity(headers, slug, publicKey, now = Date.now()) {
  const tenant = headers['x-axle-tenant'];
  const persona = headers['x-axle-persona'];
  const requestId = headers['x-axle-request-id'];
  const signature = headers['x-axle-tenant-signature'];
  if (
    !publicKey ||
    tenant !== slug ||
    typeof persona !== 'string' ||
    !/^[a-z][a-z0-9-]{0,40}$/.test(persona) ||
    typeof requestId !== 'string' ||
    typeof signature !== 'string'
  )
    return null;
  const [version, ts, sig, extra] = signature.split('.');
  if (
    version !== 'v2' ||
    extra ||
    !Number.isFinite(Number(ts)) ||
    Math.abs(now - Number(ts)) > 300_000
  )
    return null;
  try {
    return verify(
      null,
      Buffer.from(`${tenant}\n${persona}\n${requestId}\n${ts}`),
      createPublicKey(publicKey),
      Buffer.from(sig, 'base64url'),
    )
      ? persona
      : null;
  } catch {
    return null;
  }
}

function inside(base, target) {
  const rel = relative(base, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep);
}

export async function saveImageArtifact(
  body,
  { persona, stateDir, overlayDir, gatewayWorkspace = '/home/node/.openclaw/workspace' },
) {
  if (
    !body ||
    !/^generated-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpeg)$/.test(
      body.filename ?? '',
    )
  )
    throw new Error('Invalid generated filename');
  if (!['png', 'jpeg'].includes(body.format) || !body.filename.endsWith(`.${body.format}`))
    throw new Error('Invalid format');
  if (
    !Number.isInteger(body.width) ||
    !Number.isInteger(body.height) ||
    body.width < 1 ||
    body.height < 1 ||
    body.width > 4096 ||
    body.height > 4096
  )
    throw new Error('Invalid dimensions');
  if (
    typeof body.data !== 'string' ||
    body.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(body.data)
  )
    throw new Error('Invalid image payload');
  const data = Buffer.from(body.data, 'base64');
  if (!data.length || data.length > MAX_IMAGE_BYTES) throw new Error('Invalid image size');
  const png = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = data[0] === 255 && data[1] === 216 && data[2] === 255;
  if (body.format === 'png' ? !png : !jpeg) throw new Error('Image type mismatch');
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (sha256 !== body.sha256) throw new Error('Image digest mismatch');
  const roster = parseJson5(await readFile(join(overlayDir, 'agents.local.json5'), 'utf8'));
  const workspace = roster.entries?.[persona]?.workspace;
  if (typeof workspace !== 'string' || !inside(gatewayWorkspace, resolve(workspace)))
    throw new Error('No confined roster workspace');
  const root = await realpath(join(stateDir, 'workspace'));
  const seat = resolve(root, relative(gatewayWorkspace, workspace));
  if (!inside(root, seat)) throw new Error('Invalid workspace');
  const seatReal = await realpath(seat);
  if (!inside(root, seatReal)) throw new Error('Workspace escaped state volume');
  // Check each directory before creating the next, so a preexisting symlink
  // cannot cause even mkdir to create directories outside the seat.
  let media = seatReal;
  for (const part of ['site', 'media']) {
    const next = join(media, part);
    await mkdir(next, { recursive: true });
    media = await realpath(next);
    if (!inside(seatReal, media)) throw new Error('Media directory escaped workspace');
  }
  const path = join(media, body.filename);
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(data);
    await file.sync();
  } catch (e) {
    await unlink(path).catch(() => {});
    throw e;
  } finally {
    await file.close();
  }
  return { path: `site/media/${body.filename}`, workspace, size: data.length, sha256 };
}

export async function imageArtifact(req, cfg) {
  if (!cfg.publicKey) return { status: 503, body: { error: 'Image handoff disabled' } };
  const persona = imageIdentity(req.headers, cfg.slug, cfg.publicKey);
  if (!persona) return { status: 401, body: { error: 'Invalid image handoff identity' } };
  try {
    const raw = await readBodyCapped(req, 14 * 1024 * 1024);
    if (!raw) return { status: 413, body: { error: 'Image handoff too large' } };
    const result = await saveImageArtifact(JSON.parse(raw), { ...cfg, persona });
    return { status: 201, body: result };
  } catch {
    return { status: 400, body: { error: 'Image handoff refused; no file confirmed' } };
  }
}
