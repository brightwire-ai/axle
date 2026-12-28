// @ts-check
// Axle site kit. Per-target switches come from the environment set by the module chart
// (SITE_URL, NOINDEX, SITE_TARGET); tenant configuration from src/site.json and
// src/redirects.json, written by build.js from the tenant's site/site.yaml and
// site/redirects.yaml before the build.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';

const here = path.dirname(fileURLToPath(import.meta.url));

function isNoIndex() {
  const raw = (process.env.NOINDEX ?? 'on').trim().toLowerCase();
  return !(raw === 'off' || raw === 'false' || raw === '0');
}
function siteUrl() {
  const raw = (process.env.SITE_URL ?? 'https://site.example.invalid').trim().replace(/\/$/, '');
  return raw || 'https://site.example.invalid';
}
function readJson(rel, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(here, rel), 'utf8'));
  } catch {
    return fallback;
  }
}

/** robots.txt per target: Disallow everything on noindex builds; Allow + Sitemap otherwise. */
function robotsTxt() {
  return {
    name: 'axle-robots-txt',
    hooks: {
      'astro:build:done': async ({ dir }) => {
        const out = fileURLToPath(dir);
        const body = isNoIndex()
          ? 'User-agent: *\nDisallow: /\n'
          : `User-agent: *\nAllow: /\nDisallow: /email/\nSitemap: ${siteUrl()}/sitemap-index.xml\n`;
        fs.writeFileSync(path.join(out, 'robots.txt'), body, 'utf8');
      },
    },
  };
}

// Redirects: [{from, to, code}] -> Astro static redirects (HTML meta refresh pages). The
// module's nginx-level 301 map is a follow-up; every entry is also published as _redirects.json.
const redirects = {};
for (const r of readJson('src/redirects.json', [])) {
  if (r && typeof r.from === 'string' && typeof r.to === 'string')
    redirects[r.from] = { status: r.code === 302 ? 302 : 301, destination: r.to };
}

// Sitemap exclusions from site.yaml (sitemap.exclude: ['/design-system/']): internal pages that are served
// but should not be listed. Each entry excludes the path and everything under it.
const siteCfg = readJson('src/site.json', {});
const sitemapExclude = Array.isArray(siteCfg?.sitemap?.exclude)
  ? siteCfg.sitemap.exclude.filter((p) => typeof p === 'string' && p.startsWith('/'))
  : [];
function inSitemap(page) {
  const p = new URL(page).pathname;
  if (/\/(email|404)(\/|$)/.test(p)) return false;
  return !sitemapExclude.some((e) => {
    const base = e.replace(/\/$/, '');
    return p === base || p === `${base}/` || p.startsWith(`${base}/`);
  });
}

export default defineConfig({
  output: 'static',
  site: siteUrl(),
  // Astro's content-layer store defaults to node_modules/.astro (read-only in the image): keep it in the staged copy.
  cacheDir: path.join(here, '.astro-cache'),
  trailingSlash: 'ignore',
  integrations: [mdx(), sitemap({ filter: inSitemap }), robotsTxt()],
  redirects,
  vite: {
    resolve: { alias: { '@kit': path.join(here, 'src') } },
    // node_modules is a symlink into the read-only image; Vite's dep cache must live in the staged copy.
    cacheDir: path.join(here, '.vite'),
  },
});
