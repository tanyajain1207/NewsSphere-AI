require('dotenv').config();

const { createClient } = require('redis');
const crypto = require('crypto');

const dataStore = require('./storage/dataStore');
const cacheManager = require('./storage/cacheManager');
const { generateEmbedding } = require('./geminiService');

const CACHE_TTL_MS = 30 * 60 * 1000;
const PERSONALIZED_CACHE_BUCKET = 'personalized';
const PERSONALIZED_VERSION_BUCKET = 'personalizedVersions';
const PERSONALIZED_SEARCH_BUCKET = 'personalizedSearch';
const SIMILAR_CACHE_BUCKET = 'similar';

const redisStackAvailable = { detected: false };

detectRedisStackModules();

const redisFacade = {
  json: {
    async get(key) {
      if (!key.startsWith('news:')) return null;
      const id = key.replace('news:', '');
      return dataStore.getArticle(id);
    },
    async set(key, path, value) {
      if (!key.startsWith('news:') || path !== '$') return null;
      dataStore.upsertArticle(value);
      return 'OK';
    }
  }
};

function detectRedisStackModules() {
  const url = process.env.REDIS_URL;
  if (!url) {
    console.warn('REDIS_URL not configured. Using local fallback storage/search.');
    return;
  }
  const client = createClient({ url });
  client
    .connect()
    .then(async () => {
      try {
        const modules = await client.sendCommand(['INFO', 'modules']);
        const hasSearch = modules.toLowerCase().includes('name=search');
        const hasJson = modules.toLowerCase().includes('name=rejson');
        if (!hasSearch || !hasJson) {
          console.warn(
            'Redis Stack modules not detected. Falling back to local storage/search implementation.'
          );
        } else {
          console.info(
            'Redis Stack detected, but NewsHub now uses a local search/vector implementation to ensure portability.'
          );
        }
        redisStackAvailable.detected = hasSearch && hasJson;
      } finally {
        client.disconnect();
      }
    })
    .catch((err) => {
      console.warn(
        'Unable to reach Redis instance. Continuing with portable local storage/search.',
        err.message
      );
    });
}

function paginate(items, offset, limit) {
  const safeOffset = Math.max(0, offset);
  const safeLimit = Math.max(0, limit);
  return items.slice(safeOffset, safeOffset + safeLimit);
}

function hashPreferences(preferences = []) {
  return crypto.createHash('md5').update(JSON.stringify(preferences)).digest('hex');
}

function calculateCosineSimilarity(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function storeArticle(article) {
  dataStore.upsertArticle(article);
  return article;
}

async function articleExists(id) {
  return dataStore.articleExists(id);
}

async function createSearchIndex() {
  console.info('Local MiniSearch index kept in sync automatically. No Redis FT index required.');
}

async function searchArticlesByTopic(topic, limit = 10, offset = 0) {
  if (!topic) {
    return { articles: [], totalCount: 0 };
  }
  const matches = dataStore.searchArticles(topic.trim(), {
    boost: { title: 4, keywordsText: 3, summary: 2 }
  });
  const unique = dedupeArticles(matches);
  const totalCount = unique.length;
  return {
    articles: paginate(unique, offset, limit),
    totalCount
  };
}

async function searchArticlesBySentiment(sentiment, limit = 10, offset = 0) {
  const normalized = (sentiment || '').toLowerCase();
  const articles = dataStore.filterArticles(
    (article) => (article.sentiment || '').toLowerCase() === normalized
  );
  const totalCount = articles.length;
  return {
    articles: paginate(articles, offset, limit),
    totalCount
  };
}

async function getAllArticles(limit = 10, offset = 0) {
  const articles = dataStore.getArticlesArray();
  return {
    articles: paginate(articles, offset, limit),
    totalCount: articles.length
  };
}

async function searchNewsWithQuery(query, sentiment, source, limit = 10, offset = 0) {
  let baseResults = [];
  if (query && query.trim()) {
    baseResults = dedupeArticles(
      dataStore.searchArticles(query.trim(), {
        boost: { title: 4, summary: 2, description: 2, keywordsText: 3 }
      })
    );
  } else {
    baseResults = dataStore.getArticlesArray();
  }

  const filtered = baseResults.filter((article) => {
    if (sentiment && article.sentiment !== sentiment) return false;
    if (source && (article.source?.name || '').toLowerCase() !== source.toLowerCase()) return false;
    return true;
  });

  return {
    articles: paginate(filtered, offset, limit),
    totalCount: filtered.length
  };
}

async function searchArticlesByTopicIntersection(query, sentiment, source, topic, limit, offset) {
  const topicResults = await searchArticlesByTopic(topic, 1000, 0);
  const queryResults = await searchNewsWithQuery(query, sentiment, source, 1000, 0);
  const topicIds = new Set(topicResults.articles.map((article) => article.id));
  const intersection = queryResults.articles.filter((article) => topicIds.has(article.id));
  return {
    articles: paginate(intersection, offset, limit),
    totalCount: intersection.length
  };
}

async function searchNews(filters, pagination) {
  const { q, sentiment, source, topic } = filters;
  const { limit, offset } = pagination;

  if (topic && !q && !sentiment && !source) {
    return searchArticlesByTopic(topic, limit, offset);
  }

  if (topic) {
    return searchArticlesByTopicIntersection(q, sentiment, source, topic, limit, offset);
  }

  return searchNewsWithQuery(q, sentiment, source, limit, offset);
}

async function vectorSearchSimilarNews(searchText, limit = 10, threshold = 0.4, filters = {}, excludeId = null) {
  const articles = dataStore.getArticlesArray();
  if (!articles.length) return [];
  const vector = await generateEmbedding(searchText);
  if (!Array.isArray(vector)) {
    throw new Error('Failed to generate embedding for vector search');
  }

  const filtered = articles.filter((article) => {
    if (excludeId && article.id === excludeId) return false;
    if (filters.category && article.category !== filters.category) return false;
    if (filters.source && (article.source?.name || '').toLowerCase() !== filters.source.toLowerCase())
      return false;
    if (filters.sentiment && article.sentiment !== filters.sentiment) return false;
    return Array.isArray(article.vector) && article.vector.length === vector.length;
  });

  const scored = filtered
    .map((article) => {
      const similarity = calculateCosineSimilarity(vector, article.vector);
      return { ...article, similarity, distance: 1 - similarity };
    })
    .filter((article) => article.similarity >= threshold)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);

  return scored;
}

async function storeUserPreferences(userId, preferences) {
  return dataStore.setUserPreferences(userId, preferences);
}

async function getUserPreferences(userId) {
  return dataStore.getUserPreferences(userId);
}

async function updateUserPreferences(userId, preferences) {
  return dataStore.setUserPreferences(userId, preferences);
}

async function markArticleAsRead(userId, articleId) {
  dataStore.markArticleRead(userId, articleId);
}

function getReadArticles(userId) {
  return new Set(dataStore.getReadArticles(userId));
}

function filterOutReadArticles(userId, articles) {
  const read = getReadArticles(userId);
  if (!read.size) return articles;
  return articles.filter((article) => !read.has(article.id));
}

async function getPersonalizedNews(userId, limit = 10, offset = 0, options = {}) {
  const { forceRefresh = false, cacheTimeout = 1800 } = options;
  const cacheKey = `personalized_simple:${userId}:${limit}:${offset}`;
  const versionKey = `prefs_version_simple:${userId}`;
  const prefs = (await getUserPreferences(userId)) || { preferences: [] };
  const preferences = prefs.preferences || [];
  const currentPrefsHash = hashPreferences(preferences);

  if (!forceRefresh) {
    const cachedVersion = cacheManager.getCache(PERSONALIZED_VERSION_BUCKET, versionKey);
    const cachedPayload = cacheManager.getCache(PERSONALIZED_CACHE_BUCKET, cacheKey);
    if (cachedPayload && cachedVersion === currentPrefsHash) {
      const filtered = filterOutReadArticles(userId, cachedPayload.results);
      return {
        articles: paginate(filtered, offset, limit),
        totalCount: filtered.length,
        cached: true,
        personalizedCount: cachedPayload.personalizedCount || filtered.length
      };
    }
  }

  if (!preferences.length) {
    const general = dataStore.getArticlesArray();
    const filtered = filterOutReadArticles(userId, general);
    return {
      articles: paginate(filtered, offset, limit),
      totalCount: filtered.length,
      cached: false,
      fallback: true,
      personalizedCount: 0
    };
  }

  const allResults = [];
  const seenIds = new Set();
  const articlesPerPreference = Math.max(limit + offset + 20, 40);

  for (let i = 0; i < preferences.length; i += 1) {
    const preference = preferences[i];
    try {
      const vectorMatches = await vectorSearchSimilarNews(preference, articlesPerPreference, 0.35, {}, null);
      vectorMatches.forEach((article) => {
        if (seenIds.has(article.id)) return;
        seenIds.add(article.id);
        const weight = 1 - i * 0.1;
        allResults.push({
          ...article,
          matched_preference: preference,
          preference_order: i,
          preference_weight: weight,
          final_score: article.similarity * weight
        });
      });
    } catch (error) {
      console.error(`Vector search failed for preference "${preference}":`, error.message);
    }
  }

  const sorted = allResults.sort((a, b) => b.final_score - a.final_score);
  const filtered = filterOutReadArticles(userId, sorted);
  const totalCount = filtered.length;

  cacheManager.setCache(
    PERSONALIZED_CACHE_BUCKET,
    cacheKey,
    {
      results: filtered,
      personalizedCount: filtered.length,
      timestamp: Date.now()
    },
    cacheTimeout * 1000
  );
  cacheManager.setCache(PERSONALIZED_VERSION_BUCKET, versionKey, currentPrefsHash, cacheTimeout * 1000);

  return {
    articles: paginate(filtered, offset, limit),
    totalCount,
    cached: false,
    personalizedCount: filtered.length
  };
}

async function getPersonalizedNewsSearch(userId, limit = 10, offset = 0, searchQuery = '', sentiment = null, source = null, options = {}) {
  const { forceRefresh = false, cacheTimeout = 900 } = options;
  const params = { q: searchQuery || '', sentiment: sentiment || '', source: source || '' };
  const hash = hashPreferences([params]);
  const cacheKey = `personalized_search_simple:${userId}:${hash}:${limit}:${offset}`;

  if (!forceRefresh) {
    const cached = cacheManager.getCache(PERSONALIZED_SEARCH_BUCKET, cacheKey);
    if (cached) {
      const filtered = filterOutReadArticles(userId, cached.results);
      return {
        articles: paginate(filtered, offset, limit),
        totalCount: filtered.length,
        cached: true,
        personalizedCount: cached.personalizedCount || filtered.length,
        searchQuery,
        filters: { sentiment, source }
      };
    }
  }

  const personalized = await getPersonalizedNews(userId, limit * 4 + offset, 0, { forceRefresh });
  let searchPool = personalized.articles;

  if (searchQuery && searchQuery.trim()) {
    const queryWords = searchQuery.toLowerCase().split(/\s+/);
    searchPool = searchPool.filter((article) => {
      const haystack = `${article.title || ''} ${article.description || ''} ${article.content || ''}`.toLowerCase();
      return queryWords.some((word) => haystack.includes(word));
    });
  }

  if (sentiment) {
    searchPool = searchPool.filter((article) => article.sentiment === sentiment);
  }
  if (source) {
    searchPool = searchPool.filter(
      (article) => (article.source?.name || '').toLowerCase() === source.toLowerCase()
    );
  }

  cacheManager.setCache(
    PERSONALIZED_SEARCH_BUCKET,
    cacheKey,
    {
      results: searchPool,
      personalizedCount: personalized.personalizedCount || searchPool.length,
      timestamp: Date.now()
    },
    cacheTimeout * 1000
  );

  return {
    articles: paginate(searchPool, offset, limit),
    totalCount: searchPool.length,
    cached: false,
    personalizedCount: personalized.personalizedCount || searchPool.length,
    searchQuery,
    filters: { sentiment, source }
  };
}

async function clearPersonalizedCache(userId) {
  const pattern = `:${userId}:`;
  cacheManager.clearCache(PERSONALIZED_CACHE_BUCKET, (key) => key.includes(pattern));
  cacheManager.clearCache(PERSONALIZED_SEARCH_BUCKET, (key) => key.includes(`:${userId}:`));
  cacheManager.clearCache(PERSONALIZED_VERSION_BUCKET, (key) => key.includes(`:${userId}`));
  return true;
}

async function findSimilarArticles(articleId, limit = 6, offset = 0, options = {}) {
  const { forceRefresh = false, cacheTimeout = 3600 } = options;
  const cacheKey = `similar:${articleId}`;

  if (!forceRefresh) {
    const cached = cacheManager.getCache(SIMILAR_CACHE_BUCKET, cacheKey);
    if (cached) {
      return {
        articles: paginate(cached, offset, limit),
        totalCount: cached.length,
        cached: true
      };
    }
  }

  const article = dataStore.getArticle(articleId);
  if (!article) {
    return { articles: [], totalCount: 0, cached: false };
  }

  const searchText =
    (Array.isArray(article.keywords) && article.keywords.join(' ')) ||
    article.summary ||
    article.title;

  let similar = [];
  if (searchText) {
    similar = await vectorSearchSimilarNews(searchText, limit + offset + 20, 0.35, {}, articleId);
  }

  if (!similar.length) {
    similar = dataStore
      .getArticlesArray()
      .filter((candidate) => candidate.id !== articleId)
      .slice(0, limit + offset + 20);
  }

  cacheManager.setCache(SIMILAR_CACHE_BUCKET, cacheKey, similar, cacheTimeout * 1000);

  return {
    articles: paginate(similar, offset, limit),
    totalCount: similar.length,
    cached: false
  };
}

async function getSimilarArticleCacheStats() {
  const stats = cacheManager.getCacheStatistics();
  return {
    similarCache: stats[SIMILAR_CACHE_BUCKET] || { keys: 0, stats: { hits: 0, misses: 0 } }
  };
}

async function clearSimilarArticleCache(articleId = null) {
  if (!articleId) {
    return cacheManager.clearCache(SIMILAR_CACHE_BUCKET);
  }
  return cacheManager.clearCache(SIMILAR_CACHE_BUCKET, (key) => key.includes(articleId));
}

async function getAllSources() {
  return dataStore.getAllSources();
}

async function trackArticleMetrics(articleId, userId, metadata) {
  return dataStore.recordArticleMetrics(articleId, userId, metadata);
}

async function getArticleMetrics(articleId) {
  return dataStore.getArticleMetrics(articleId);
}

async function getUserArticleHistory(userId) {
  return dataStore.getUserArticleHistory(userId);
}

async function getTrendingArticles(limit = 10) {
  return dataStore.getTrendingArticles(limit);
}

async function clearAllCacheExceptUser() {
  const snapshotBefore = dataStore.getStateSnapshot();
  dataStore.resetStatePreservingUserData();

  const clearedCaches = {
    personalized: cacheManager.clearCache(PERSONALIZED_CACHE_BUCKET),
    personalizedSearch: cacheManager.clearCache(PERSONALIZED_SEARCH_BUCKET),
    personalizedVersions: cacheManager.clearCache(PERSONALIZED_VERSION_BUCKET),
    similar: cacheManager.clearCache(SIMILAR_CACHE_BUCKET),
    general: cacheManager.clearCache('general')
  };

  cacheManager.resetCacheStatistics();

  return {
    clearedCaches,
    snapshotBefore,
    snapshotAfter: dataStore.getStateSnapshot()
  };
}

async function clearSpecificCacheTypes(types = []) {
  const normalized = types.map((type) => type.toLowerCase());
  if (!normalized.length) {
    return clearAllCacheExceptUser();
  }

  if (normalized.includes('articles')) {
    dataStore.clearCacheData(['articles']);
  }
  if (normalized.includes('article_metrics')) {
    dataStore.clearCacheData(['article_metrics']);
  }
  if (normalized.includes('personalized')) {
    cacheManager.clearCache(PERSONALIZED_CACHE_BUCKET);
    cacheManager.clearCache(PERSONALIZED_SEARCH_BUCKET);
    cacheManager.clearCache(PERSONALIZED_VERSION_BUCKET);
  }
  if (normalized.includes('similar') || normalized.includes('similar_articles')) {
    cacheManager.clearCache(SIMILAR_CACHE_BUCKET);
  }
  if (normalized.includes('search')) {
    cacheManager.clearCache('general');
  }

  return true;
}

async function getCacheStatistics() {
  return {
    cacheBuckets: cacheManager.getCacheStatistics(),
    state: dataStore.getStateSnapshot()
  };
}

function dedupeArticles(list = []) {
  const seen = new Set();
  return list.filter((article) => {
    if (!article || !article.id) return false;
    if (seen.has(article.id)) return false;
    seen.add(article.id);
    return true;
  });
}

module.exports = {
  redis: redisFacade,
  searchArticlesByTopic,
  searchArticlesBySentiment,
  getAllArticles,
  createSearchIndex,
  findSimilarArticles,
  getSimilarArticleCacheStats,
  clearSimilarArticleCache,
  storeArticle,
  articleExists,
  storeUserPreferences,
  getUserPreferences,
  clearPersonalizedCache,
  updateUserPreferences,
  getPersonalizedNews,
  getPersonalizedNewsSearch,
  getAllSources,
  markArticleAsRead,
  searchNewsWithQuery,
  searchNewsWithTopicIntersection: searchArticlesByTopicIntersection,
  searchNews,
  trackArticleMetrics,
  getArticleMetrics,
  getUserArticleHistory,
  getTrendingArticles,
  clearAllCacheExceptUser,
  clearSpecificCacheTypes,
  getCacheStatistics
};

