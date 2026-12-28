// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Content-hash helper for incremental RAG sync (P2).
// Computes a stable sha256 of normalized text so a re-index run can detect unchanged docs.

const crypto = require('node:crypto');

function computeContentHash(text) {
  const normalized = String(text == null ? '' : text)
    .trim()
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\s+/g, ' ');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

module.exports = { computeContentHash };
