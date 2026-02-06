require('dotenv').config();
const { GoogleGenAI } = require('@google/genai');
const axios = require('axios');

const PRIMARY_SUMMARY_MODEL = process.env.GEMINI_SUMMARY_MODEL || 'gemini-1.5-flash-latest';
const FALLBACK_SUMMARY_MODEL = process.env.GEMINI_SUMMARY_FALLBACK_MODEL || 'gemini-2.5-flash-lite';
const PRIMARY_KEYWORD_MODEL = process.env.GEMINI_KEYWORD_MODEL || PRIMARY_SUMMARY_MODEL;
const FALLBACK_KEYWORD_MODEL = process.env.GEMINI_KEYWORD_FALLBACK_MODEL || FALLBACK_SUMMARY_MODEL;
async function generateWithFallback(aiClient, prompt, primaryModel, fallbackModel) {
  try {
    return await aiClient.models.generateContent({
      model: primaryModel,
      contents: prompt
    });
  } catch (error) {
    if (error?.status === 404 && fallbackModel && fallbackModel !== primaryModel) {
      console.warn(
        `Model ${primaryModel} unavailable (404). Falling back to ${fallbackModel}.`
      );
      return await aiClient.models.generateContent({
        model: fallbackModel,
        contents: prompt
      });
    }
    throw error;
  }
}

// Initialize separate clients for different operations
const summaryApiKeys = Array.from(
  new Set(
    [
      ...(process.env.GEMINI_SUMMARY_API_KEYS
        ? process.env.GEMINI_SUMMARY_API_KEYS.split(',').map((key) => key.trim())
        : []),
      process.env.GEMINI_API_KEY_SUMMARY,
      process.env.GEMINI_API_KEY_SUMMARY2,
      process.env.GEMINI_API_KEY
    ].filter(Boolean)
  )
);

if (summaryApiKeys.length === 0) {
  throw new Error('No Gemini summary API keys configured. Please set GEMINI_API_KEY or GEMINI_API_KEY_SUMMARY.');
}

const summaryClients = summaryApiKeys.map((key, idx) => ({
  client: new GoogleGenAI({ apiKey: key }),
  label: idx + 1
}));

const aiEmbedding = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY_EMBEDDING || process.env.GEMINI_API_KEY
});

// Rate limiting variables
let summaryUsage = summaryClients.map(() => 0);
let embeddingCallCount = 0;
const RATE_LIMIT_DELAY = 1000; // 1 second between calls
const MAX_CALLS_PER_MINUTE = parseInt(process.env.GEMINI_SUMMARY_CALLS_PER_MINUTE || '15', 10);
let summaryClientIndex = 0;

// Helper function to add delay between API calls
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Rate limiter for summary operations with key rotation
async function acquireSummaryClient() {
  const totalKeys = summaryClients.length;
  while (true) {
    for (let i = 0; i < totalKeys; i++) {
      const idx = (summaryClientIndex + i) % totalKeys;
      if (summaryUsage[idx] < MAX_CALLS_PER_MINUTE) {
        summaryClientIndex = (idx + 1) % totalKeys;
        summaryUsage[idx] += 1;
        return summaryClients[idx];
      }
    }

    console.log(
      `All summary API keys exhausted (${summaryUsage
        .map((count, i) => `key${i + 1}: ${count}/${MAX_CALLS_PER_MINUTE}`)
        .join(', ')}). Waiting 60s for reset...`
    );
    await delay(60000);
    summaryUsage = summaryUsage.map(() => 0);
  }
}

async function rateLimitedSummaryCall(callFunction) {
  await delay(RATE_LIMIT_DELAY);
  const { client, label } = await acquireSummaryClient();
  return await callFunction(client, label);
}

// Rate limiter for embedding operations
async function rateLimitedEmbeddingCall(callFunction) {
  if (embeddingCallCount >= MAX_CALLS_PER_MINUTE) {
    console.log('Embedding API rate limit reached, waiting...');
    await delay(60000); // Wait 1 minute
    embeddingCallCount = 0;
  }
  
  await delay(RATE_LIMIT_DELAY);
  embeddingCallCount++;
  return await callFunction();
}

async function summarizeAndAnalyze(title, content) {
  const prompt = `You are an intelligent assistant helping categorize news articles.
  
Given the following news content, do the following:
1. Summarize it in 2-3 sentences.
2. Determine its sentiment (positive, negative, or neutral).
3. Generate 10-15 relevant keywords or key phrases for search and categorization. These keywords should reflect the *topic*, *context*, and *implications*, even if they are *not directly mentioned* in the article. Include related people, events, organizations, or terms.

Title: ${title}
Content: ${content}

Respond in strict JSON format like this:
{
  "summary": "...",
  "sentiment": "...",
  "keywords": ["...", "...", "..."]
}`;

  return await rateLimitedSummaryCall(async (aiClient, keyNumber) => {
    try {
      console.log(`Using summary API key ${keyNumber} for article processing`);
      const response = await generateWithFallback(
        aiClient,
        prompt,
        PRIMARY_SUMMARY_MODEL,
        FALLBACK_SUMMARY_MODEL
      );

      let text = response.text.trim();

      // Remove markdown code block if present
      if (text.startsWith('```json')) {
        text = text.replace(/^```json\s*/, '').replace(/\s*```$/, '');
      } else if (text.startsWith('```')) {
        text = text.replace(/^```\s*/, '').replace(/\s*```$/, '');
      }

      return JSON.parse(text);
    } catch (e) {
      console.error('Error calling Gemini Summary API:', e);
      return { summary: '', sentiment: 'neutral', keywords: [] };
    }
  });
}

// Generate an embedding vector using the dedicated embedding API key
async function generateEmbedding(text) {
  return await rateLimitedEmbeddingCall(async () => {
    try {
      const response = await aiEmbedding.models.embedContent({
        model: 'gemini-embedding-001',
        contents: text,
        outputDimensionality: 768
      });

      return response.embeddings[0].values;
    } catch (e) {
      console.error('Error generating embedding with primary method:', e);
      // Fallback to direct API call if needed
      return await generateEmbeddingDirect(text);
    }
  });
}

// Fallback direct API call for embeddings
async function generateEmbeddingDirect(text) {
  try {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/embedding-001:embedContent?key=' + process.env.GEMINI_API_KEY_EMBEDDING;
    const body = {
      content: { parts: [{ text }] }
    };
    const response = await axios.post(url, body);
    
    const embedding = response.data.embedding.values;
    
    if (!Array.isArray(embedding)) {
      console.error('Expected array, got:', typeof embedding);
      return [];
    }
    
    return embedding;
  } catch (e) {
    console.error('Error generating embedding with direct API:', e?.response?.data || e);
    return [];
  }
}

// Extract keywords from news content using the summary API key
async function extractKeywords(title, description = '', content = '') {
  const prompt = `Extract 5-8 most important keywords from this news article. Focus on:
- Main topics/subjects
- Key entities (people, places, organizations)
- Important concepts or technologies
- Current events or trends mentioned

Title: ${title}
Description: ${description}
Content: ${content}

Return only the keywords as a JSON array, no explanations:
["keyword1", "keyword2", "keyword3", ...]`;

  return await rateLimitedSummaryCall(async (aiClient, keyNumber) => {
    try {
      console.log(`Using summary API key ${keyNumber} for keyword extraction`);
      const response = await generateWithFallback(
        aiClient,
        prompt,
        PRIMARY_KEYWORD_MODEL,
        FALLBACK_KEYWORD_MODEL
      );
      
      const text = response.text;
      
      // Clean up the response - remove markdown code blocks if present
      let jsonText = text.trim();
      if (jsonText.startsWith('```json')) {
        jsonText = jsonText.replace(/^```json\s*/, '').replace(/\s*```$/, '');
      } else if (jsonText.startsWith('```')) {
        jsonText = jsonText.replace(/^```\s*/, '').replace(/\s*```$/, '');
      }
      
      const keywords = JSON.parse(jsonText);
      
      // Validate that it's an array of strings
      if (Array.isArray(keywords) && keywords.every(k => typeof k === 'string')) {
        console.log('Extracted keywords:', keywords);
        return keywords;
      } else {
        throw new Error('Invalid keywords format');
      }
    } catch (e) {
      console.error('Error extracting keywords:', e);
      // Fallback: extract basic keywords from title
      const fallbackKeywords = title
        .toLowerCase()
        .replace(/[^\w\s]/g, '')
        .split(/\s+/)
        .filter(word => word.length > 3 && !isStopWord(word))
        .slice(0, 5);
      
      console.log('Using fallback keywords:', fallbackKeywords);
      return fallbackKeywords;
    }
  });
}

// Simple stop words for fallback keyword extraction
function isStopWord(word) {
  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'this', 'that', 'have', 'will', 'from', 'they',
    'been', 'were', 'said', 'each', 'which', 'their', 'time', 'would', 'there',
    'could', 'other', 'than', 'first', 'very', 'after', 'where', 'most', 'over',
    'even', 'much', 'make', 'before', 'great', 'back', 'through', 'years', 'should',
    'well', 'people', 'down', 'just', 'because', 'good', 'those', 'feel', 'seem',
    'how', 'high', 'too', 'place', 'little', 'world', 'still', 'nation', 'hand',
    'life', 'tell', 'write', 'become', 'here', 'show', 'house', 'both', 'between',
    'need', 'mean', 'call', 'develop', 'under', 'last', 'right', 'move', 'thing',
    'general', 'school', 'never', 'same', 'another', 'begin', 'while', 'number',
    'part', 'turn', 'real', 'leave', 'might', 'want', 'point', 'form', 'child',
    'small', 'since', 'against', 'late', 'hard', 'major', 'example', 'hear', 'talk',
    'report', 'today', 'bring', 'tomorrow', 'carry', 'clear', 'above', 'news', 'article'
  ]);
  
  return stopWords.has(word);
}

// Reset rate limit counters every minute
let resetInterval = null;

// Function to start the reset interval
function startRateLimitReset() {
  if (!resetInterval) {
    resetInterval = setInterval(() => {
      summaryUsage = summaryUsage.map(() => 0);
      embeddingCallCount = 0;
      console.log('Rate limit counters reset');
    }, 60000);
    console.log('Rate limit reset interval started');
  }
}

// Function to stop the reset interval
function stopRateLimitReset() {
  if (resetInterval) {
    clearInterval(resetInterval);
    resetInterval = null;
    console.log('Rate limit reset interval stopped');
  }
}

module.exports = { 
  summarizeAndAnalyze, 
  generateEmbedding, 
  extractKeywords,
  generateEmbeddingDirect,
  startRateLimitReset,
  stopRateLimitReset
};