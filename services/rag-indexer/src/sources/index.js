// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Source registry + selection from RAG_SOURCES (comma-separated).
// gcs (tenant docs bucket) and files (mounted volumes) read storage directly; fireflies,
// sharepoint and gdrive are governed connectors: they call the tenant's MCP servers through the
// governed gateway with a Control API-minted tenant JWT, so credentials stay in the MCP servers
// (PRD 15, plan v0.3 RP-D6).
const gcs = require('./gcs');
const files = require('./files');
const fireflies = require('./fireflies');
const sharepoint = require('./sharepoint');
const gdrive = require('./gdrive');
const teams = require('./teams');
const mattermost = require('./mattermost');

const REGISTRY = { gcs, files, fireflies, sharepoint, gdrive, teams, mattermost };

function selectSources(envValue) {
  const names = String(envValue || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) throw new Error('no sources configured (set RAG_SOURCES)');
  for (const n of names)
    if (!REGISTRY[n])
      throw new Error(`unknown source: ${n} (known: ${Object.keys(REGISTRY).join(', ')})`);
  return names;
}

module.exports = { selectSources, REGISTRY };
