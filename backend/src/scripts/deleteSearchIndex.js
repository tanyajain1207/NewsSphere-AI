const { createSearchIndex } = require('../services/redisService');

(async () => {
  console.log('Resetting local search index...');
  await createSearchIndex();
  console.log('Search index refreshed (local MiniSearch).');
})();