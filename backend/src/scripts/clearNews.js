const { clearSpecificCacheTypes } = require('../services/redisService');

(async () => {
  console.log('Clearing locally stored news content and related caches...');
  await clearSpecificCacheTypes(['articles', 'article_metrics', 'similar_articles', 'personalized']);
  console.log('✅ Local news storage cleared. User data preserved.');
})();