// Axle docs module: one Docusaurus config for every tenant. Everything tenant-specific
// arrives through the environment set by build.js (title, URL, visibility) and the
// content copied into ./docs from the tenant's docs bucket. No tenant literals here.
// @ts-check
const path = require('node:path');
const title = process.env.SITE_TITLE || 'Docs';
const url = process.env.SITE_URL || 'https://docs.example.invalid';
const baseUrl = process.env.SITE_BASE_URL || '/';
const isPublic = process.env.SITE_VISIBILITY === 'public';
const tagline = process.env.SITE_TAGLINE || (isPublic ? 'Documentation' : 'Internal documentation');

/** @type {import('@docusaurus/types').Config} */
const config = {
  title,
  tagline,
  url,
  baseUrl,
  // Freshness compares `changed` to this instant (config load = site build or
  // dev server start). The theme rechecks against the page-render clock after
  // hydration. Not a literal date.
  customFields: {
    builtAt: new Date().toISOString(),
  },
  trailingSlash: false,
  onBrokenLinks: isPublic ? 'throw' : 'warn',
  onBrokenMarkdownLinks: 'warn',
  noIndex: !isPublic,
  favicon: 'img/favicon.svg',
  // format detect: .md = CommonMark, .mdx = MDX (PRD F5 / documentation strategy C01).
  markdown: { mermaid: true, format: 'detect' },
  themes: ['@docusaurus/theme-mermaid'],
  // F6: static local search (the Docusaurus v3 local-search plugin). The build
  // writes search-index-*.json into the site output; the browser fetches that
  // file from the same origin and queries it with lunr. There is no search
  // service, so the index stays behind oauth2-proxy with the rest of the site.
  // Blog and standalone pages are disabled in this scaffold, so they are not indexed.
  plugins: [
    [
      '@cmfcmf/docusaurus-search-local',
      {
        indexDocs: true,
        indexBlog: false,
        indexPages: false,
        language: 'en',
      },
    ],
    function axleNoRemoteSearch() {
      return {
        name: 'axle-no-remote-search',
        configureWebpack() {
          return {
            resolve: {
              alias: {
                '@algolia/autocomplete-plugin-algolia-insights': path.join(
                  __dirname,
                  'empty-algolia-insights.js',
                ),
              },
            },
          };
        },
      };
    },
  ],
  i18n: { defaultLocale: 'en', locales: ['en'] },
  presets: [
    [
      'classic',
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        docs: {
          path: 'docs',
          routeBasePath: '/',
          sidebarPath: './sidebars.js',
          editUrl: undefined,
          showLastUpdateTime: false,
        },
        blog: false,
        pages: false,
        theme: { customCss: './src/css/custom.css' },
        sitemap: isPublic ? { changefreq: 'weekly', priority: 0.5 } : false,
      }),
    ],
  ],
  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      colorMode: { respectPrefersColorScheme: true },
      navbar: {
        title,
        logo: { alt: title, src: 'img/logo.svg' },
        items: [],
      },
      footer: {
        style: 'dark',
        copyright: `${title}${isPublic ? '' : ' · internal'} · built with Docusaurus on Axle`,
      },
      prism: { additionalLanguages: ['bash', 'json', 'yaml'] },
    }),
};

module.exports = config;
