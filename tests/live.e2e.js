import assert from 'node:assert/strict';
import { PoliteHttpClient } from '../src/http-client.js';
import { runNewsBatch } from '../src/service.js';

const httpClient = new PoliteHttpClient({
  requestDelayMs: 200,
  maxRetries: 2,
  timeoutMs: 15_000,
});

const result = await runNewsBatch(
  {
    queries: ['OpenAI'],
    topics: ['TECHNOLOGY'],
    maxArticlesPerQuery: 5,
    language: 'en-US',
    country: 'US',
    deduplicate: true,
    resolveRedirectUrl: false,
  },
  {
    httpClient,
    collectRecords: true,
    log: (msg) => console.log(`[live-e2e] ${msg}`),
  },
);

assert.equal(result.summary.feedsSucceeded, 2, `Expected 2 feeds succeeded, got ${result.summary.feedsSucceeded}`);
assert.equal(result.summary.feedsFailed, 0, `Expected 0 feed failures, got ${result.summary.feedsFailed}`);
assert.ok(result.articles.length >= 5, `Expected >= 5 live articles, got ${result.articles.length}`);

for (const article of result.articles) {
  assert.ok(article.articleId, 'Missing articleId');
  assert.ok(article.title, 'Missing title');
  assert.ok(article.cleanTitle, 'Missing cleanTitle');
  assert.ok(article.sourceName, `Missing sourceName for ${article.title}`);
  assert.ok(article.publishedAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(article.publishedAt), `Invalid ISO timestamp: ${article.publishedAt}`);
  assert.ok(article.googleNewsUrl?.startsWith('https://news.google.com/'), `Unexpected googleNewsUrl: ${article.googleNewsUrl}`);
}

console.log(
  JSON.stringify(
    {
      summary: result.summary,
      querySummaries: result.querySummaries,
      sampleArticles: result.articles.slice(0, 3),
    },
    null,
    2,
  ),
);
