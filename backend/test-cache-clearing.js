const { clearAllCacheExceptUser } = require('./src/services/redisService');

async function testCacheClearing() {
  console.log('🧪 Testing cache clearing functionality...\n');
  
  try {
    // Test the cache clearing function
    const result = await clearAllCacheExceptUser();
    
    console.log('\n✅ Cache clearing test completed successfully!');
    console.log('📊 Results:');
    console.log('   Snapshot before clear:', result.snapshotBefore || {});
    console.log('   Snapshot after clear:', result.snapshotAfter || {});
    console.log('   Cleared cache buckets:', result.clearedCaches || {});
    
    console.log('\n🔍 Verification:');
    console.log('   Article/User views are persisted through dataStore reset, so manual verification is recommended if needed.');
    
  } catch (error) {
    console.error('❌ Error during cache clearing test:', error);
  }
}

// Run the test
testCacheClearing(); 