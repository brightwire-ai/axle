// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// @algolia/autocomplete-js imports the optional Algolia insights plugin, whose
// implementation loads https://cdn.jsdelivr.net/npm/search-insights. Docs search
// does not enable insights. This stub is aliased in so that loader is not part
// of the static bundle.
exports.createAlgoliaInsightsPlugin = function createAlgoliaInsightsPlugin() {
  throw new Error('Algolia insights is not used by Axle docs search');
};
