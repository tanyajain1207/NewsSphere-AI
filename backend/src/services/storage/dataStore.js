const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const MiniSearch = require('minisearch');

const DATA_DIR = path.join(__dirname, '../../../storage');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const TEMP_STATE_FILE = path.join(DATA_DIR, 'state.tmp.json');

const defaultState = {
  articles: {},
  userPreferences: {},
  readHistory: {},
  articleMetrics: {},
  articleDailyViews: {},
  articleEngagement: {},
  userArticleViews: {}
};

let state = { ...defaultState };
let persistTimer = null;
let persistPromise = Promise.resolve();

ensureStateLoaded();

const miniSearch = new MiniSearch({
  fields: ['title', 'description', 'summary', 'content', 'keywordsText', 'category', 'sentiment', 'sourceName'],
  storeFields: ['id', 'title', 'description', 'summary', 'sentiment', 'publishedAt', 'sourceName', 'category'],
  searchOptions: {
    prefix: true,
    fuzzy: 0.2
  }
});

rebuildSearchIndex();

function ensureStateLoaded() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(defaultState, null, 2));
    state = { ...defaultState };
    return;
  }

  try {
    const fileContents = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(fileContents || '{}');
    state = {
      ...defaultState,
      ...parsed,
      articles: parsed.articles || {},
      userPreferences: parsed.userPreferences || {},
      readHistory: parsed.readHistory || {},
      articleMetrics: parsed.articleMetrics || {},
      articleDailyViews: parsed.articleDailyViews || {},
      articleEngagement: parsed.articleEngagement || {},
      userArticleViews: parsed.userArticleViews || {}
    };
  } catch (error) {
    console.error('Failed to load local storage state. Reinitializing...', error);
    state = { ...defaultState };
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  }
}

async function writeStateSafely(payload) {
  await fs.promises.writeFile(TEMP_STATE_FILE, payload);
  try {
    await fs.promises.rename(TEMP_STATE_FILE, STATE_FILE);
  } catch (error) {
    if (error.code === 'EEXIST') {
      await fs.promises.unlink(STATE_FILE).catch(() => {});
      await fs.promises.rename(TEMP_STATE_FILE, STATE_FILE);
    } else {
      await fs.promises.unlink(TEMP_STATE_FILE).catch(() => {});
      throw error;
    }
  }
}

function persistState() {
  const snapshot = JSON.stringify(state, null, 2);
  persistPromise = persistPromise
    .then(() => writeStateSafely(snapshot))
    .catch((error) => {
      console.error('Failed to persist state file:', error);
    });
}

function schedulePersist() {
  if (persistTimer) {
    return;
  }

  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistState();
  }, 500);
}

function rebuildSearchIndex() {
  miniSearch.removeAll();
  const articles = Object.values(state.articles);
  if (articles.length === 0) return;
  const docs = articles.map(buildSearchDocument);
  miniSearch.addAll(docs);
}

function buildSearchDocument(article) {
  return {
    id: article.id,
    title: article.title || '',
    description: article.description || '',
    summary: article.summary || '',
    content: article.content || '',
    keywordsText: Array.isArray(article.keywords) ? article.keywords.join(' ') : '',
    category: article.category || '',
    sentiment: article.sentiment || '',
    sourceName: article.source?.name || ''
  };
}

function upsertArticle(article) {
  state.articles[article.id] = {
    ...article,
    vector: Array.isArray(article.vector) ? article.vector : []
  };
  miniSearch.add(buildSearchDocument(article));
  schedulePersist();
  return article;
}

function articleExists(id) {
  return Boolean(state.articles[id]);
}

function getArticle(id) {
  return state.articles[id] || null;
}

function removeAllArticles() {
  state.articles = {};
  rebuildSearchIndex();
  schedulePersist();
}

function getArticlesArray() {
  return Object.values(state.articles).sort((a, b) => {
    const dateA = new Date(a.publishedAt || a.created_at || 0).getTime();
    const dateB = new Date(b.publishedAt || b.created_at || 0).getTime();
    return dateB - dateA;
  });
}

function searchArticles(query, options = {}) {
  if (!query || !query.trim()) {
    return [];
  }
  const results = miniSearch.search(query, options);
  return results.map((result) => state.articles[result.id]).filter(Boolean);
}

function filterArticles(predicate) {
  return Object.values(state.articles).filter(predicate);
}

function getAllSources() {
  const sources = new Set();
  Object.values(state.articles).forEach((article) => {
    if (article.source?.name) {
      sources.add(article.source.name);
    }
  });
  return Array.from(sources).sort();
}

function setUserPreferences(userId, preferences) {
  const now = new Date().toISOString();
  state.userPreferences[userId] = {
    userId,
    preferences,
    createdAt: state.userPreferences[userId]?.createdAt || now,
    updatedAt: now
  };
  schedulePersist();
  return state.userPreferences[userId];
}

function getUserPreferences(userId) {
  return state.userPreferences[userId] || null;
}

function getAllUserPreferences() {
  return state.userPreferences;
}

const READ_TTL_MS = 7200 * 1000;

function markArticleRead(userId, articleId) {
  if (!userId || !articleId) return;
  const now = Date.now();
  if (!state.readHistory[userId]) {
    state.readHistory[userId] = {};
  }
  state.readHistory[userId][articleId] = now;

  if (!state.userArticleViews[userId]) {
    state.userArticleViews[userId] = {};
  }
  state.userArticleViews[userId][articleId] = now;

  schedulePersist();
}

function cleanupReadHistory(userId) {
  const history = state.readHistory[userId];
  if (!history) return;
  const now = Date.now();
  for (const [articleId, timestamp] of Object.entries(history)) {
    if (now - timestamp > READ_TTL_MS) {
      delete history[articleId];
    }
  }
  if (Object.keys(history).length === 0) {
    delete state.readHistory[userId];
  }
}

function getReadArticles(userId) {
  cleanupReadHistory(userId);
  return Object.keys(state.readHistory[userId] || {});
}

function recordArticleMetrics(articleId, userId, metadata = {}) {
  const now = Date.now();
  if (!state.articleMetrics[articleId]) {
    state.articleMetrics[articleId] = {
      totalViews: 0,
      uniqueViewHashes: {},
      userViews: {},
      lastViewed: 0,
      engagement: 0
    };
  }

  const metrics = state.articleMetrics[articleId];
  metrics.totalViews += 1;
  metrics.lastViewed = now;

  if (userId) {
    metrics.userViews[userId] = (metrics.userViews[userId] || 0) + 1;
  }

  if (metadata.ipAddress) {
    const ipHash = crypto.createHash('md5').update(metadata.ipAddress).digest('hex');
    metrics.uniqueViewHashes[ipHash] = now;
  }

  metrics.engagement += 1;

  if (metadata) {
    if (!state.articleEngagement[articleId]) {
      state.articleEngagement[articleId] = [];
    }
    state.articleEngagement[articleId].unshift({
      timestamp: now,
      userAgent: metadata.userAgent || 'unknown',
      referrer: metadata.referrer || 'direct',
      language: metadata.language || 'unknown',
      userId: userId || 'anonymous'
    });
    state.articleEngagement[articleId] = state.articleEngagement[articleId].slice(0, 1000);
  }

  const dateKey = new Date().toISOString().split('T')[0];
  const dailyKey = `${articleId}:${dateKey}`;
  state.articleDailyViews[dailyKey] = (state.articleDailyViews[dailyKey] || 0) + 1;

  schedulePersist();

  return getArticleMetrics(articleId);
}

function getArticleMetrics(articleId) {
  const metrics = state.articleMetrics[articleId] || {
    totalViews: 0,
    uniqueViewHashes: {},
    userViews: {},
    lastViewed: 0,
    engagement: 0
  };

  const uniqueViews = Object.keys(metrics.uniqueViewHashes).length;
  const uniqueUsers = Object.keys(metrics.userViews).length;

  const dateKey = new Date().toISOString().split('T')[0];
  const dailyViews = state.articleDailyViews[`${articleId}:${dateKey}`] || 0;
  const engagementRecords = state.articleEngagement[articleId] || [];

  const engagementByHour = {};
  const engagementByReferrer = {};
  const engagementByLanguage = {};

  engagementRecords.slice(0, 50).forEach((record) => {
    const hour = new Date(record.timestamp).getHours();
    engagementByHour[hour] = (engagementByHour[hour] || 0) + 1;
    engagementByReferrer[record.referrer] = (engagementByReferrer[record.referrer] || 0) + 1;
    engagementByLanguage[record.language] = (engagementByLanguage[record.language] || 0) + 1;
  });

  return {
    totalViews: metrics.totalViews,
    uniqueViews,
    userViews: uniqueUsers,
    dailyViews,
    engagement: engagementRecords.length,
    lastViewed: metrics.lastViewed,
    engagementByHour,
    engagementByReferrer,
    engagementByLanguage,
    recentActivity: engagementRecords.length
  };
}

function getUserArticleHistory(userId) {
  const userViews = state.userArticleViews[userId] || {};
  return Object.entries(userViews)
    .map(([articleId, viewedAt]) => {
      const article = getArticle(articleId);
      if (!article) return null;
      return {
        articleId,
        title: article.title,
        viewedAt,
        source: article.source?.name || 'unknown'
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.viewedAt - a.viewedAt);
}

function getTrendingArticles(limit = 10) {
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400 * 1000).toISOString().split('T')[0];

  const trending = [];
  Object.keys(state.articles).forEach((articleId) => {
    const todayViews = state.articleDailyViews[`${articleId}:${today}`] || 0;
    const yesterdayViews = state.articleDailyViews[`${articleId}:${yesterday}`] || 0;
    if (todayViews > 0) {
      const article = state.articles[articleId];
      trending.push({
        ...article,
        todayViews,
        yesterdayViews,
        growth: yesterdayViews > 0 ? ((todayViews - yesterdayViews) / yesterdayViews) * 100 : todayViews * 100
      });
    }
  });

  return trending.sort((a, b) => b.todayViews - a.todayViews).slice(0, limit);
}

function clearCacheData(types = []) {
  const cleared = {
    articles: 0,
    metrics: 0,
    search: 0,
    similar: 0,
    personalized: 0,
    temp: 0
  };

  if (types.length === 0 || types.includes('articles')) {
    const articleCount = Object.keys(state.articles).length;
    removeAllArticles();
    cleared.articles = articleCount;
  }

  if (types.length === 0 || types.includes('article_metrics')) {
    const metricCount = Object.keys(state.articleMetrics).length;
    state.articleMetrics = {};
    state.articleDailyViews = {};
    state.articleEngagement = {};
    schedulePersist();
    cleared.metrics = metricCount;
  }

  return cleared;
}

function resetStatePreservingUserData() {
  const preservedUserPreferences = state.userPreferences;
  const preservedUserHistory = state.userArticleViews;
  state = {
    ...defaultState,
    userPreferences: preservedUserPreferences,
    userArticleViews: preservedUserHistory
  };
  rebuildSearchIndex();
  schedulePersist();
}

function getStateSnapshot() {
  return {
    articles: Object.keys(state.articles).length,
    userPreferences: Object.keys(state.userPreferences).length,
    readHistory: Object.keys(state.readHistory).length,
    articleMetrics: Object.keys(state.articleMetrics).length,
    userArticleViews: Object.keys(state.userArticleViews).length
  };
}

module.exports = {
  upsertArticle,
  articleExists,
  getArticle,
  getArticlesArray,
  searchArticles,
  filterArticles,
  getAllSources,
  setUserPreferences,
  getUserPreferences,
  getAllUserPreferences,
  markArticleRead,
  getReadArticles,
  recordArticleMetrics,
  getArticleMetrics,
  getUserArticleHistory,
  getTrendingArticles,
  clearCacheData,
  resetStatePreservingUserData,
  getStateSnapshot
};

