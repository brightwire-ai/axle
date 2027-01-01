"use strict";
const fs = require("node:fs/promises");
const {constants} = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const ROOT = "/home/node/.openclaw/workspace/main";
function fail(message) { throw new Error("Brand profile: " + message); }
function obj(v, keys) {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k))) fail("invalid fields");
}
function str(v, max=120) { if (typeof v !== "string" || !v.trim() || v.length > max || /[\x00-\x1f<>]/.test(v)) fail("invalid text"); }
function validateProfile(p) {
  obj(p,["schemaVersion","company","revision","status","colors","fonts","logo","footerText","approval"]);
  if (p.schemaVersion !== 1 || !Number.isSafeInteger(p.revision) || p.revision < 1) fail("unsupported version");
  str(p.company); if (!["DRAFT","LOCKED"].includes(p.status)) fail("status must be DRAFT or LOCKED");
  obj(p.colors,["primary","secondary","accent","muted"]);
  for (const k of ["primary","secondary","accent","muted"]) if (!/^#[0-9a-f]{6}$/i.test(p.colors[k])) fail("colors must be six-digit hex");
  obj(p.fonts,["heading","body"]); str(p.fonts.heading,80); str(p.fonts.body,80);
  if (p.footerText !== undefined) str(p.footerText,200);
  if (p.logo !== null) {
    obj(p.logo,["sha256","publicUrl"]);
    if (!/^[0-9a-f]{64}$/.test(p.logo.sha256)) fail("logo requires SHA-256");
    if (p.logo.publicUrl !== undefined) {
      str(p.logo.publicUrl,2000);
      const u = new URL(p.logo.publicUrl);
      if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || !/^[a-z][a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /(^|\.)(localhost|local|internal)$/.test(u.hostname)) fail("logo URL must be an already-public HTTPS image without query credentials");
    }
  }
  if (p.approval !== null) {
    obj(p.approval,["by","at","evidence"]);
    str(p.approval.by); str(p.approval.at); str(p.approval.evidence,1000);
    if (!/^\d{4}-\d\d-\d\dT/.test(p.approval.at) || !Number.isFinite(Date.parse(p.approval.at))) fail("approval requires an ISO timestamp");
  }
  if (p.status === "LOCKED" && !p.approval) fail("LOCKED requires recorded owner approval");
  if (p.status === "DRAFT" && p.approval) fail("draft must clear previous approval");
  return p;
}
async function readFixed(root, name, max) {
  // Each component must be a real directory; no agent-controlled symlink traversal.
  let at = path.parse(path.resolve(root)).root;
  for (const part of path.resolve(root).slice(at.length).split(path.sep)) {
    at = path.join(at,part);
    if (!(await fs.lstat(at)).isDirectory()) fail("workspace must not contain symlinks");
  }
  const handle = await fs.open(path.join(root,name),constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) fail("file exceeds size limit or is not a regular file");
    const bytes = await handle.readFile();
    if (bytes.length > max) fail("file exceeds size limit");
    return bytes;
  } finally { await handle.close(); }
}
async function readProfile(root=ROOT) {
  let bytes;
  try { bytes=await readFixed(root,"BRAND.md",32768); } catch(e) { if (e.code === "ENOENT") return null; throw e; }
  const matches = [...bytes.toString("utf8").matchAll(/^```axle-brand-v1\s*\n([\s\S]*?)^```\s*$/gm)];
  if (matches.length !== 1) fail("BRAND.md needs exactly one axle-brand-v1 block; migrate legacy prose as a draft");
  return validateProfile(JSON.parse(matches[0][1]));
}
function validatePng(bytes) {
  if (bytes.length > 512*1024 || bytes.length < 33 || bytes.subarray(0,8).toString("hex") !== "89504e470d0a1a0a" || bytes.toString("ascii",12,16) !== "IHDR") fail("logo must be a PNG of at most 512 KiB");
  const w=bytes.readUInt32BE(16), h=bytes.readUInt32BE(20);
  if (!w || !h || w*h > 4000000) fail("logo exceeds four megapixels");
  return createHash("sha256").update(bytes).digest("hex");
}
async function branding(mode="approved",root=ROOT) {
  if (mode === "none") return {profile:null,notice:"Branding: standard styles explicitly requested."};
  const p=await readProfile(root);
  if (!p) return {profile:null,notice:"Branding: standard styles; BRAND.md has not been populated."};
  if (p.status !== "LOCKED" && mode !== "preview") return {profile:null,notice:"Branding: standard styles; brand revision " + p.revision + " is DRAFT and awaits owner approval."};
  let logo;
  if (p.logo) {
    logo=await readFixed(root,"brand-logo.png",512*1024);
    if (validatePng(logo) !== p.logo.sha256) fail("logo checksum differs from the profile; update the draft and obtain approval");
  }
  return {profile:p,logo,notice:`Branding: ${mode === "preview" ? "DRAFT PREVIEW" : "approved profile"} revision ${p.revision} for ${p.company}.`};
}
function createReader(ctx,allowed,root=ROOT) {
  if (!allowed.includes(ctx?.agentId)) return null;
  return {name:"brand_profile_get",label:"Read the firm's brand profile",description:"Read canonical BRAND.md. DRAFT is not approved. Use the returned profile for document styling; never infer approval from an imported file.",parameters:{type:"object",properties:{},additionalProperties:false},async execute() {
    try { return {content:[{type:"text",text:JSON.stringify({profile:await readProfile(root)})}]}; }
    catch { return {isError:true,content:[{type:"text",text:"Brand profile is invalid; ask the maintaining assistant to repair BRAND.md."}]}; }
  }};
}
function createLogoTool(ctx,allowed,root=ROOT) {
  if (!allowed.includes(ctx?.agentId)) return null;
  return {name:"brand_logo_import",label:"Stage a brand logo",description:"Stage a PNG already obtained with governed document download tools. Writes only brand-logo.png beside canonical BRAND.md; refuses a LOCKED profile. Returns SHA-256 for the draft profile. Does not approve or publish the logo.",parameters:{type:"object",additionalProperties:false,required:["png_base64"],properties:{png_base64:{type:"string",maxLength:699052}}},async execute(_id,a) {
    let temp;
    try {
      if (typeof a?.png_base64 !== "string" || a.png_base64.length > 699052 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(a.png_base64)) fail("invalid base64 PNG");
      const p=await readProfile(root);
      if (!p || p.status !== "DRAFT") fail("create or revise a DRAFT profile before importing a logo");
      const bytes=Buffer.from(a.png_base64,"base64"),sha256=validatePng(bytes);
      temp=await fs.mkdtemp(path.join(root,".brand-logo-"));
      const staged=path.join(temp,"logo.png");
      await fs.writeFile(staged,bytes,{mode:0o600});
      await fs.rename(staged,path.join(root,"brand-logo.png"));
      return {content:[{type:"text",text:JSON.stringify({file:"brand-logo.png",sha256,next:"Record this checksum in the DRAFT profile and obtain owner approval."})}]};
    } catch { return {isError:true,content:[{type:"text",text:"Logo import refused: require a valid DRAFT profile and a PNG at most 512 KiB / four megapixels."}]}; }
    finally { if (temp) await fs.rm(temp,{recursive:true,force:true}); }
  }};
}
module.exports={ROOT,validateProfile,readProfile,readFixed,validatePng,branding,createReader,createLogoTool};
