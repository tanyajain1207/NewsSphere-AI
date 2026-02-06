const DEFAULT_TTL = 30 * 60 * 1000; // 30 minutes

const cacheBuckets = {
  personalized: new Map(),
  personalizedVersions: new Map(),
  personalizedStats: new Map(),
  personalizedSearch: new Map(),
  similar: new Map(),
  general: new Map()
};

const cacheStats = {
  personalized: { hits: 0, misses: 0 },
  personalizedSearch: { hits: 0, misses: 0 },
  similar: { hits: 0, misses: 0 },
  general: { hits: 0, misses: 0 }
};

function setCache(bucketName, key, value, ttlMs = DEFAULT_TTL) {
  const bucket = cacheBuckets[bucketName];
  if (!bucket) return;
  bucket.set(key, {
    value,
    expiresAt: Date.now() + ttlMs
  });
}

function getCache(bucketName, key) {
  const bucket = cacheBuckets[bucketName];
  if (!bucket) return null;
  const entry = bucket.get(key);
  if (!entry) {
    registerMiss(bucketName);
    return null;
  }
  if (Date.now() > entry.expiresAt) {
    bucket.delete(key);
    registerMiss(bucketName);
    return null;
  }
  registerHit(bucketName);
  return entry.value;
}

function deleteCache(bucketName, key) {
  const bucket = cacheBuckets[bucketName];
  if (!bucket) return;
  bucket.delete(key);
}

function clearCache(bucketName, predicate = null) {
  const bucket = cacheBuckets[bucketName];
  if (!bucket) return 0;
  if (!predicate) {
    const size = bucket.size;
    bucket.clear();
    return size;
  }
  let cleared = 0;
  for (const [key, value] of bucket.entries()) {
    if (predicate(key, value)) {
      bucket.delete(key);
      cleared += 1;
    }
  }
  return cleared;
}

function registerHit(bucketName) {
  if (!cacheStats[bucketName]) return;
  cacheStats[bucketName].hits += 1;
}

function registerMiss(bucketName) {
  if (!cacheStats[bucketName]) return;
  cacheStats[bucketName].misses += 1;
}

function getCacheStatistics() {
  const summary = {};
  Object.keys(cacheBuckets).forEach((bucket) => {
    summary[bucket] = {
      keys: cacheBuckets[bucket].size,
      stats: cacheStats[bucket] || { hits: 0, misses: 0 }
    };
  });
  return summary;
}

function resetCacheStatistics() {
  Object.keys(cacheStats).forEach((bucket) => {
    cacheStats[bucket].hits = 0;
    cacheStats[bucket].misses = 0;
  });
}

module.exports = {
  setCache,
  getCache,
  deleteCache,
  clearCache,
  getCacheStatistics,
  resetCacheStatistics
};

