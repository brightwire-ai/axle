"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pngDimensions } = require("./png.js");
const { officePackage } = require("./office.js");

const HANDLE_RE = /^axle-artifact:[0-9a-f]{32}$/;
const IMAGE_LINE_RE = /^!image\s+(axle-artifact:[0-9a-f]{32})\s*$/;
const MAX_BYTES = 8 * 1024 * 1024;
const TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".docx", ".pptx", ".xlsx", ".txt", ".csv"]);
const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".txt": "text/plain",
  ".csv": "text/csv",
};

const MESSAGE_TOOLS = new Set(["message"]);
const UPLOAD_TOOLS = new Set(["sharepoint_upload_file", "sharepoint_replace_file"]);
const OFFICE_TOOLS = new Set(["office_document_save"]);
const MESSAGE_KEYS = ["mediaUrl", "media", "path", "filePath", "file"];

class HandoffError extends Error {
  constructor(message) {
    super(message);
    this.name = "HandoffError";
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel);
}

function handleId(handle) {
  return HANDLE_RE.test(handle) ? handle.slice("axle-artifact:".length) : null;
}

function outboxDir(stateDir) {
  return path.join(stateDir, "media", "outbound", "axle-artifacts");
}

function displayName(raw, fallback) {
  const base = path.basename(String(raw || fallback || "file")).replace(/[^\p{L}\p{N}._ -]/gu, "");
  return (base || "file").slice(0, 120);
}

async function realOrNull(p) {
  try {
    return await fsp.realpath(p);
  } catch {
    return null;
  }
}

const SEAT_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;

function treeRootFrom(dir) {
  if (typeof dir !== "string" || !dir) return null;
  const parts = dir.split(path.sep);
  const idx = parts.lastIndexOf("workspace");
  if (idx < 1) return null;
  return parts.slice(0, idx + 1).join(path.sep);
}

function rosterIdsOf(opts) {
  const ids = new Set();
  if (Array.isArray(opts.rosterIds)) {
    for (const id of opts.rosterIds) if (typeof id === "string" && SEAT_ID_RE.test(id)) ids.add(id);
  }
  for (const id of Object.keys(opts.workspaces || {})) if (SEAT_ID_RE.test(id)) ids.add(id);
  if (typeof opts.agentId === "string" && SEAT_ID_RE.test(opts.agentId)) ids.add(opts.agentId);
  return [...ids];
}

async function workspaceTrees(opts, extras) {
  const trees = new Set();
  const add = async (p) => {
    if (typeof p !== "string" || !p) return;
    const real = await realOrNull(p);
    const named = treeRootFrom(real || p);
    if (!named) return;
    const tree = await realOrNull(named);
    if (tree) trees.add(tree);
  };
  for (const extra of extras || []) await add(extra);
  for (const ws of Object.values(opts.workspaces || {})) await add(ws);
  const stateDir = typeof opts.stateDir === "string" ? opts.stateDir : "";
  if (path.basename(stateDir) === "runtime") await add(path.join(path.dirname(stateDir), "workspace"));
  return [...trees];
}

async function callerRootsOf(opts) {
  const roots = [];
  const add = async (p) => {
    const real = await realOrNull(p);
    if (real && !roots.includes(real)) roots.push(real);
  };
  if (typeof opts.workspaceDir === "string" && opts.workspaceDir) await add(opts.workspaceDir);
  const own = opts.workspaces && opts.workspaces[opts.agentId];
  if (typeof own === "string") await add(own);
  return roots;
}

// A seat directory is workspace/<id> or workspace/personas/<id> after realpath.
// A symlink that lands on another directory is not that seat.
async function conventionalSeat(tree, id) {
  const found = [];
  for (const rel of [id, path.join("personas", id)]) {
    const real = await realOrNull(path.join(tree, rel));
    if (!real || path.relative(tree, real) !== rel) continue;
    found.push(real);
  }
  return found;
}

async function rootOwners(opts, trees) {
  const owners = new Set();
  for (const [id, ws] of Object.entries(opts.workspaces || {})) {
    if (!SEAT_ID_RE.test(id) || typeof ws !== "string") continue;
    const real = await realOrNull(ws);
    if (real && trees.includes(real)) owners.add(id);
  }
  return owners;
}

async function seatDirsFor(id, opts, trees) {
  const dirs = [];
  const add = async (p) => {
    const real = await realOrNull(p);
    if (!real || dirs.includes(real)) return;
    if (trees.length && !trees.some((tree) => real === tree || isInside(tree, real))) return;
    dirs.push(real);
  };
  const named = opts.workspaces && opts.workspaces[id];
  if (typeof named === "string") await add(named);
  for (const tree of trees) {
    for (const seat of await conventionalSeat(tree, id)) await add(seat);
  }
  return dirs;
}

// A directory that contains `matched` is a parent workspace (migrated main keeps the
// workspace root, and every other seat is a directory inside it). That parent does not
// own the nested seat's files. A directory inside the file's location does.
async function foreignSeat(realFile, opts, trees, matched) {
  for (const id of rosterIdsOf(opts)) {
    if (id === opts.agentId) continue;
    for (const foreign of await seatDirsFor(id, opts, trees)) {
      if (foreign === matched || isInside(foreign, matched)) continue;
      if (foreign === realFile || isInside(foreign, realFile)) return id;
    }
  }
  return null;
}

async function readRegularFile(realFile, maxBytes) {
  const lst = await fsp.lstat(realFile);
  if (!lst.isFile() || lst.isSymbolicLink()) throw new HandoffError("That file is not available.");
  if (lst.nlink !== 1) throw new HandoffError("That file is not available.");
  if (lst.size <= 0 || lst.size > maxBytes) throw new HandoffError("That file is empty or larger than 8 MiB.");
  const fh = await fsp.open(realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const again = await fh.stat();
    if (!again.isFile() || again.nlink !== 1 || again.size !== lst.size) throw new HandoffError("That file is not available.");
    const buf = Buffer.alloc(again.size);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead !== buf.length) throw new HandoffError("That file is not available.");
    return buf;
  } finally {
    await fh.close();
  }
}

async function descriptorPath(fh, st) {
  let realFile;
  try {
    realFile = await fsp.realpath(`/proc/self/fd/${fh.fd}`);
  } catch {
    throw new HandoffError("That file is not available.");
  }
  let lst;
  try {
    lst = await fsp.lstat(realFile);
  } catch {
    throw new HandoffError("That file is not available.");
  }
  if (lst.dev !== st.dev || lst.ino !== st.ino) throw new HandoffError("That file is not available.");
  return realFile;
}

async function readOpenedFile(fh, st, maxBytes) {
  if (!st.isFile() || st.nlink !== 1) throw new HandoffError("That file is not available.");
  if (st.size <= 0 || st.size > maxBytes) throw new HandoffError("That file is empty or larger than 8 MiB.");
  const buf = Buffer.alloc(st.size);
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  if (bytesRead !== buf.length) throw new HandoffError("That file is not available.");
  const again = await fh.stat();
  if (!again.isFile() || again.nlink !== 1 || again.size !== st.size || again.dev !== st.dev || again.ino !== st.ino) {
    throw new HandoffError("That file is not available.");
  }
  return buf;
}

function mediaSeatSidecar(realFile) {
  return `${realFile}.seat`;
}

async function readMediaSeat(realFile) {
  const sidecar = mediaSeatSidecar(realFile);
  let lst;
  try {
    lst = await fsp.lstat(sidecar);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw new HandoffError("That file is not available.");
  }
  if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0 || lst.size > 64) {
    throw new HandoffError("That file is not available.");
  }
  let fh;
  try {
    fh = await fsp.open(sidecar, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new HandoffError("That file is not available.");
  }
  try {
    const again = await fh.stat();
    if (!again.isFile() || again.nlink !== 1 || again.size !== lst.size) {
      throw new HandoffError("That file is not available.");
    }
    const buf = Buffer.alloc(again.size);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead !== buf.length) throw new HandoffError("That file is not available.");
    const id = buf.toString("utf8").trim();
    if (!SEAT_ID_RE.test(id)) throw new HandoffError("That file is not available.");
    return id;
  } finally {
    await fh.close();
  }
}

function derivedMediaSeat(realFile, roots) {
  for (const root of roots) {
    if (!root || !isInside(root, realFile)) continue;
    const first = path.relative(root, realFile).split(path.sep)[0];
    if (SEAT_ID_RE.test(first) && first !== "axle-artifacts") return first;
  }
  return null;
}

async function recordMediaSeat(realFile, agentId) {
  const sidecar = mediaSeatSidecar(realFile);
  try {
    const fh = await fsp.open(
      sidecar,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o640,
    );
    try {
      await fh.writeFile(`${agentId}\n`);
    } finally {
      await fh.close();
    }
    return agentId;
  } catch (err) {
    if (err && err.code === "EEXIST") return readMediaSeat(realFile);
    throw new HandoffError("That file is not available.");
  }
}

function mediaCallerAllowed(owner, callerId) {
  if (typeof callerId !== "string" || !SEAT_ID_RE.test(callerId)) return false;
  if (typeof owner !== "string" || !SEAT_ID_RE.test(owner)) return false;
  if (owner === callerId) return true;
  // The parent conversation may publish a media file the producing seat wrote.
  return callerId === "main";
}

async function mediaRoots(stateDir) {
  return {
    browser: await realOrNull(path.join(stateDir, "media", "browser")),
    outbound: await realOrNull(path.join(stateDir, "media", "outbound")),
    artifacts: await realOrNull(outboxDir(stateDir)),
  };
}

async function resolveMediaFile(stateDir, sourcePath) {
  const source = typeof sourcePath === "string" ? sourcePath.trim() : "";
  if (!source || source.length > 4096 || source.includes("\0")) {
    throw new HandoffError("That file is not available.");
  }
  let realFile;
  try {
    realFile = await fsp.realpath(source);
  } catch {
    throw new HandoffError("That file is not available.");
  }
  const roots = await mediaRoots(stateDir);
  if (roots.artifacts && isInside(roots.artifacts, realFile)) {
    throw new HandoffError("That file is not available.");
  }
  if (!((roots.browser && isInside(roots.browser, realFile)) || (roots.outbound && isInside(roots.outbound, realFile)))) {
    throw new HandoffError("That file is not available.");
  }
  return { realFile, roots };
}

async function recordMediaWriter(opts) {
  if (!opts || typeof opts.agentId !== "string" || !SEAT_ID_RE.test(opts.agentId)) {
    throw new HandoffError("This call is not tied to a persona.");
  }
  const { realFile, roots } = await resolveMediaFile(opts.stateDir, opts.sourcePath);
  const derived = derivedMediaSeat(realFile, [roots.browser, roots.outbound]);
  if (derived && derived !== opts.agentId) throw new HandoffError("That file is not available.");
  const recorded = await recordMediaSeat(realFile, opts.agentId);
  if (recorded !== opts.agentId) throw new HandoffError("That file is not available.");
  return recorded;
}

async function assertMediaSeat(realFile, opts) {
  const roots = await mediaRoots(opts.stateDir);
  const derived = derivedMediaSeat(realFile, [roots.browser, roots.outbound]);
  const recorded = await readMediaSeat(realFile);
  if (derived && recorded && derived !== recorded) throw new HandoffError("That file is not available.");
  const owner = recorded || derived;
  if (!mediaCallerAllowed(owner, opts.agentId)) throw new HandoffError("That file is not available.");
}

function handleCallerAllowed(record, callerId) {
  if (typeof callerId !== "string" || !SEAT_ID_RE.test(callerId)) return false;
  if (!record || typeof record.agentId !== "string" || !SEAT_ID_RE.test(record.agentId)) return false;
  if (record.agentId === callerId) return true;
  // The parent conversation delivers a handle the producing seat published.
  return callerId === "main";
}

async function assertAllowedSource(realFile, opts) {
  const stateDir = opts.stateDir;
  const artifacts = await realOrNull(outboxDir(stateDir));
  const browser = await realOrNull(path.join(stateDir, "media", "browser"));
  const outbound = await realOrNull(path.join(stateDir, "media", "outbound"));
  if (artifacts && isInside(artifacts, realFile)) {
    throw new HandoffError("Artifact files are opened by handle, not by path.");
  }
  if ((browser && isInside(browser, realFile)) || (outbound && isInside(outbound, realFile))) {
    return "media";
  }
  const callerRoots = await callerRootsOf(opts);
  const trees = await workspaceTrees(opts, callerRoots);
  const owners = await rootOwners(opts, trees);
  const allowed = [];
  for (const root of callerRoots) {
    // The workspace root is one seat's work area only when the roster says so.
    // A specialist whose directory sits inside that root does not inherit it.
    if (trees.includes(root) && !owners.has(opts.agentId)) continue;
    allowed.push(root);
  }
  if (typeof opts.agentId === "string" && SEAT_ID_RE.test(opts.agentId)) {
    for (const tree of trees) {
      for (const seat of await conventionalSeat(tree, opts.agentId)) {
        if (!allowed.includes(seat)) allowed.push(seat);
      }
    }
  }
  let matched = null;
  for (const root of allowed) {
    if ((root === realFile || isInside(root, realFile)) && (!matched || root.length > matched.length)) matched = root;
  }
  if (!matched) {
    if (!callerRoots.length && !allowed.length) throw new HandoffError("This persona has no work area for that file.");
    throw new HandoffError("That file is outside this persona's work area. Browser screenshots live in the media store; publish that path. Do not copy another persona's files.");
  }
  if (await foreignSeat(realFile, opts, trees, matched)) {
    throw new HandoffError("This workspace cannot read another persona's work area.");
  }
  return "workspace";
}

async function writeArtifact(stateDir, bytes, ext, meta) {
  const dir = outboxDir(stateDir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o750 });
  const realDir = await fsp.realpath(dir);
  const root = await fsp.realpath(path.join(stateDir, "media", "outbound"));
  if (!isInside(root, realDir) && realDir !== root) throw new HandoffError("Artifact store is not available.");
  const id = crypto.randomBytes(16).toString("hex");
  const fileName = `${id}${ext}`;
  const filePath = path.join(realDir, fileName);
  const fh = await fsp.open(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o640);
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } catch (err) {
    await fsp.unlink(filePath).catch(() => {});
    throw err;
  } finally {
    await fh.close();
  }
  const record = { ...meta, id, ext, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), createdAt: meta.createdAt };
  await fsp.writeFile(path.join(realDir, `${id}.json`), JSON.stringify(record), { mode: 0o640 });
  return { handle: `axle-artifact:${id}`, filePath, record };
}

async function publishFile(opts) {
  const source = typeof opts.sourcePath === "string" ? opts.sourcePath.trim() : "";
  if (!source || source.length > 4096 || source.includes("\0")) throw new HandoffError("That file is not available.");
  if (HANDLE_RE.test(source)) throw new HandoffError("Pass the file in your work area. A handle is already published.");
  if (!opts.agentId || typeof opts.agentId !== "string") throw new HandoffError("This call is not tied to a persona.");
  const maxBytes = opts.maxBytes || MAX_BYTES;
  let fh;
  try {
    fh = await fsp.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new HandoffError("That file is not available.");
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) throw new HandoffError("That file is not available.");
    if (st.size <= 0 || st.size > maxBytes) throw new HandoffError("That file is empty or larger than 8 MiB.");
    const realFile = await descriptorPath(fh, st);
    const kind = await assertAllowedSource(realFile, opts);
    if (kind === "media") await assertMediaSeat(realFile, opts);
    const checked = await descriptorPath(fh, st);
    if (checked !== realFile) throw new HandoffError("That file is not available.");
    const ext = path.extname(realFile).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) throw new HandoffError("That file type cannot be handed off.");
    const bytes = await readOpenedFile(fh, st, maxBytes);
    const dim = ext === ".png" ? pngDimensions(bytes) : null;
    const saved = await writeArtifact(opts.stateDir, bytes, ext, {
      name: displayName(opts.displayName, realFile),
      mime: MIME[ext],
      agentId: opts.agentId,
      width: dim ? dim.width : null,
      height: dim ? dim.height : null,
      createdAt: opts.now || Date.now(),
    });
    return publicRecord(saved.record, saved.handle);
  } finally {
    await fh.close();
  }
}

async function publishBytes(opts) {
  if (!opts.agentId) throw new HandoffError("This call is not tied to a persona.");
  const ext = opts.ext;
  if (!ALLOWED_EXT.has(ext)) throw new HandoffError("That file type cannot be handed off.");
  if (!Buffer.isBuffer(opts.bytes) || opts.bytes.length <= 0 || opts.bytes.length > (opts.maxBytes || MAX_BYTES)) {
    throw new HandoffError("That file is empty or larger than 8 MiB.");
  }
  const saved = await writeArtifact(opts.stateDir, opts.bytes, ext, {
    name: displayName(opts.displayName, `file${ext}`),
    mime: MIME[ext],
    agentId: opts.agentId,
    width: opts.width ?? null,
    height: opts.height ?? null,
    createdAt: opts.now || Date.now(),
  });
  return publicRecord(saved.record, saved.handle);
}

function publicRecord(record, handle) {
  return {
    handle,
    name: record.name,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
    width: record.width,
    height: record.height,
  };
}

async function resolveHandle(stateDir, handle, now = Date.now(), callerId) {
  const id = handleId(typeof handle === "string" ? handle.trim() : "");
  if (!id) return null;
  const dir = await realOrNull(outboxDir(stateDir));
  if (!dir) return null;
  const metaPath = path.join(dir, `${id}.json`);
  let record;
  try {
    record = JSON.parse(await fsp.readFile(metaPath, "utf8"));
  } catch {
    return null;
  }
  if (!record || record.id !== id || typeof record.ext !== "string" || !ALLOWED_EXT.has(record.ext)) return null;
  if (!handleCallerAllowed(record, callerId)) return null;
  if (!Number.isFinite(record.createdAt) || now - record.createdAt > TTL_MS || record.createdAt > now + 60_000) return null;
  const filePath = path.join(dir, `${id}${record.ext}`);
  let realFile;
  try {
    realFile = await fsp.realpath(filePath);
  } catch {
    return null;
  }
  if (!isInside(dir, realFile)) return null;
  const bytes = await readRegularFile(realFile, MAX_BYTES);
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== record.sha256) return null;
  return { handle: `axle-artifact:${id}`, filePath: realFile, bytes, record };
}

async function rewriteMessage(params, stateDir, now, callerId) {
  const next = { ...params };
  let changed = false;
  for (const key of MESSAGE_KEYS) {
    if (typeof next[key] !== "string") continue;
    const token = next[key].trim();
    if (!HANDLE_RE.test(token)) continue;
    const resolved = await resolveHandle(stateDir, token, now, callerId);
    if (!resolved) throw new HandoffError("That artifact handle is unknown or expired. Publish the file again.");
    next[key] = resolved.filePath;
    changed = true;
  }
  if (Array.isArray(next.mediaUrls)) {
    const urls = [];
    for (const item of next.mediaUrls) {
      if (typeof item === "string" && HANDLE_RE.test(item.trim())) {
        const resolved = await resolveHandle(stateDir, item.trim(), now, callerId);
        if (!resolved) throw new HandoffError("That artifact handle is unknown or expired. Publish the file again.");
        urls.push(resolved.filePath);
        changed = true;
      } else urls.push(item);
    }
    next.mediaUrls = urls;
  }
  return changed ? next : null;
}

async function rewriteUpload(params, stateDir, now, callerId) {
  const raw = typeof params.content_base64 === "string" ? params.content_base64.trim() : "";
  if (!HANDLE_RE.test(raw)) return null;
  const resolved = await resolveHandle(stateDir, raw, now, callerId);
  if (!resolved) throw new HandoffError("That artifact handle is unknown or expired. Publish the file again.");
  return { ...params, content_base64: resolved.bytes.toString("base64") };
}

async function stageDiagram(opts, png, id) {
  if (!opts.workspaceDir) throw new HandoffError("This persona has no work area to embed the image from.");
  const callerRoot = await realOrNull(opts.workspaceDir);
  if (!callerRoot) throw new HandoffError("This persona has no work area to embed the image from.");
  const trees = await workspaceTrees(opts, [callerRoot]);
  const owners = await rootOwners(opts, trees);
  let writeRoot = callerRoot;
  if (trees.includes(callerRoot) && !owners.has(opts.agentId)) {
    const seats = [];
    if (SEAT_ID_RE.test(opts.agentId || "")) {
      for (const tree of trees) seats.push(...await conventionalSeat(tree, opts.agentId));
    }
    const named = opts.workspaces && typeof opts.workspaces[opts.agentId] === "string" ? await realOrNull(opts.workspaces[opts.agentId]) : null;
    writeRoot = named || seats[0] || null;
    if (!writeRoot) throw new HandoffError("This persona has no work area to embed the image from.");
  }
  if (await foreignSeat(writeRoot, opts, trees, writeRoot)) {
    throw new HandoffError("This workspace cannot write another persona's work area.");
  }
  const diagrams = path.join(writeRoot, "diagrams");
  await fsp.mkdir(diagrams, { recursive: true, mode: 0o750 });
  const realDiagrams = await fsp.realpath(diagrams);
  if (!isInside(writeRoot, realDiagrams)) throw new HandoffError("The diagrams directory is not inside this work area.");
  if (await foreignSeat(realDiagrams, opts, trees, realDiagrams)) {
    throw new HandoffError("This workspace cannot write another persona's work area.");
  }
  const name = `art-${id}.png`;
  if (!/^art-[0-9a-f]{32}\.png$/.test(name)) throw new HandoffError("Could not stage the image.");
  const dest = path.join(realDiagrams, name);
  try {
    const fh = await fsp.open(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o640);
    try {
      await fh.writeFile(png);
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (err && err.code !== "EEXIST") throw err;
    const existing = await readRegularFile(dest, MAX_BYTES);
    if (!existing.equals(png)) throw new HandoffError("Could not stage the image.");
  }
  const staged = await fsp.realpath(dest);
  if (path.dirname(staged) !== realDiagrams) throw new HandoffError("Could not stage the image.");
  return `diagrams/${name}`;
}

async function rewriteOffice(params, opts) {
  if (typeof params.content !== "string" || !params.content.includes("axle-artifact:")) return null;
  const lines = params.content.split(/\r?\n/);
  const format = params.format;
  let changed = false;
  const nextLines = [];
  for (const line of lines) {
    const match = IMAGE_LINE_RE.exec(line.trim());
    if (!match) {
      nextLines.push(line);
      continue;
    }
    if (format === "pptx") {
      throw new HandoffError("PowerPoint files from office_document_save do not take image lines. Call artifact_office_package with format pptx and this handle, then upload that new handle with sharepoint_upload_file.");
    }
    if (format !== "docx") throw new HandoffError("Only a Word document can embed an artifact image line.");
    const resolved = await resolveHandle(opts.stateDir, match[1], opts.now, opts.agentId);
    if (!resolved) throw new HandoffError("That artifact handle is unknown or expired. Publish the file again.");
    if (!pngDimensions(resolved.bytes)) throw new HandoffError("Only a PNG artifact can be embedded.");
    const rel = await stageDiagram(opts, resolved.bytes, handleId(match[1]));
    nextLines.push(`!image ${rel}`);
    changed = true;
  }
  return changed ? { ...params, content: nextLines.join("\n") } : null;
}

async function rewriteToolParams(toolName, params, opts) {
  const name = String(toolName || "");
  const body = params && typeof params === "object" ? params : {};
  if (MESSAGE_TOOLS.has(name)) return rewriteMessage(body, opts.stateDir, opts.now, opts.agentId);
  if (UPLOAD_TOOLS.has(name)) return rewriteUpload(body, opts.stateDir, opts.now, opts.agentId);
  if (OFFICE_TOOLS.has(name)) return rewriteOffice(body, opts);
  return null;
}

async function officeFromHandle(opts) {
  const format = opts.format;
  if (format !== "docx" && format !== "pptx") throw new HandoffError("format must be docx or pptx");
  const resolved = await resolveHandle(opts.stateDir, opts.handle, opts.now, opts.agentId);
  if (!resolved) throw new HandoffError("That artifact handle is unknown or expired. Publish the file again.");
  const dim = pngDimensions(resolved.bytes);
  if (!dim) throw new HandoffError("Only a PNG artifact can be embedded.");
  const packed = officePackage(format, resolved.bytes);
  return publishBytes({
    stateDir: opts.stateDir,
    agentId: opts.agentId,
    bytes: packed,
    ext: `.${format}`,
    displayName: opts.displayName || `image.${format}`,
    width: dim.width,
    height: dim.height,
    now: opts.now,
  });
}

function textResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

function errorResult(err) {
  const message = err instanceof HandoffError ? err.message : "Artifact handoff failed.";
  return { isError: true, content: [{ type: "text", text: message }] };
}

module.exports = {
  HANDLE_RE,
  MAX_BYTES,
  TTL_MS,
  HandoffError,
  outboxDir,
  isInside,
  publishFile,
  publishBytes,
  recordMediaWriter,
  resolveHandle,
  rewriteToolParams,
  officeFromHandle,
  textResult,
  errorResult,
};
