import assert from 'node:assert/strict';
import test from 'node:test';
import { createBillingController } from '../src/billing.js';
import { PoliteHttpClient } from '../src/http-client.js';
import { runNewsBatch } from '../src/service.js';
import { normalizeStateKey } from '../src/state.js';

const XML_HEADERS = { 'content-type': 'application/rss+xml; charset=utf-8' };

function makeRss(items) {
  const body = items
    .map(
      (item) => `<item>
        <title>${item.title} - ${item.source}</title>
        <link>https://news.google.com/rss/articles/${item.id}</link>
        <guid isPermaLink="false">${item.id}</guid>
        <pubDate>${item.pubDate}</pubDate>
        <description>${item.title} summary</description>
        <source url="${item.sourceUrl}">${item.source}</source>
      </item>`,
    )
    .join('\n');
  return `<?xml version="1.0"?><rss version="2.0"><channel>${body}</channel></rss>`;
}

function makeMemoryKv() {
  const store = new Map();
  return {
    store,
    getValue: async (k) => store.get(k),
    setValue: async (k, v) => {
      store.set(k, v);
    },
  };
}

test('stateKey rejects reserved keys and hashes collision-safely', () => {
  for (const reserved of ['RUN_SUMMARY', 'QUERY_SUMMARIES', 'INPUT', 'run_summary']) {
    assert.throws(() => normalizeStateKey(reserved), /reserved/i);
  }
  const k1 = normalizeStateKey('a/b');
  const k2 = normalizeStateKey('a_b');
  assert.notEqual(k1.recordKey, k2.recordKey);
});

test('runNewsBatch deduplicates, emits QUERY_SUMMARIES, and generates unique cross-request idempotencyKeys', async () => {
  const chargeKeys = [];
  const billing = createBillingController({
    failClosed: true,
    chargeFn: async (opts) => {
      chargeKeys.push(opts.idempotencyKey);
      return { chargedCount: opts.count, eventChargeLimitReached: false };
    },
  });

  const httpClient = new PoliteHttpClient({
    requestDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('/rss/search')) {
        return new Response(
          makeRss([
            { id: 'id-1', title: 'Alpha', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
            { id: 'id-2', title: 'Beta', source: 'Verge', sourceUrl: 'https://theverge.com', pubDate: 'Mon, 28 Dec 2026 11:00:00 GMT' },
          ]),
          { status: 200, headers: XML_HEADERS },
        );
      }
      return new Response(
        makeRss([
          { id: 'id-1', title: 'Alpha', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
          { id: 'id-3', title: 'Gamma', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 10:00:00 GMT' },
        ]),
        { status: 200, headers: XML_HEADERS },
      );
    },
  });

  const r1 = await runNewsBatch(
    { queries: ['OpenAI'], topics: ['TECHNOLOGY'], maxArticlesPerQuery: 5 },
    { httpClient, billing, chargeMeta: { requestId: 'same-req-id' }, collectRecords: true },
  );
  const r2 = await runNewsBatch(
    { queries: ['OpenAI'], topics: ['TECHNOLOGY'], maxArticlesPerQuery: 5 },
    { httpClient, billing, chargeMeta: { requestId: 'same-req-id' }, collectRecords: true },
  );

  assert.equal(r1.articles.length, 3);
  assert.equal(r2.articles.length, 3);
  assert.equal(r1.summary.duplicatesSkipped, 1);
  assert.equal(chargeKeys.length, 6);
  // Every key across BOTH invocations is unique (UUID nonce + seq idx + articleId)
  assert.equal(new Set(chargeKeys).size, 6);
  assert.match(chargeKeys[0], /:1:id-1$/);
  assert.match(chargeKeys[3], /:1:id-1$/);
  assert.notEqual(chargeKeys[0], chargeKeys[3]);
});

test('runNewsBatch preserves paid final article when chargedCount=1 and eventChargeLimitReached=true', async () => {
  const kvStore = makeMemoryKv();
  let chargeCount = 0;
  const billing = createBillingController({
    failClosed: true,
    chargeFn: async () => {
      chargeCount += 1;
      if (chargeCount === 2) {
        return { chargedCount: 1, eventChargeLimitReached: true };
      }
      return { chargedCount: 1, eventChargeLimitReached: false };
    },
  });

  const pushedBatches = [];
  const httpClient = new PoliteHttpClient({
    requestDelayMs: 0,
    fetchImpl: async () =>
      new Response(
        makeRss([
          { id: 'a1', title: 'One', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
          { id: 'a2', title: 'Two', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 11:00:00 GMT' },
          { id: 'a3', title: 'Three', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 10:00:00 GMT' },
        ]),
        { status: 200, headers: XML_HEADERS },
      ),
  });

  const run1 = await runNewsBatch(
    { queries: ['OpenAI'], stateKey: 'breaking-ai' },
    {
      httpClient,
      billing,
      collectRecords: false,
      batchSize: 2,
      onRecordBatch: (batch) => pushedBatches.push(batch),
      kvStore,
    },
  );

  assert.equal(run1.articles, undefined);
  assert.equal(pushedBatches.length, 1);
  assert.deepEqual(
    pushedBatches[0].map((a) => a.articleId),
    ['a1', 'a2'], // a2 IS preserved because it was paid! a3 withheld!
  );
  assert.equal(run1.summary.chargeLimitReached, true);

  const { recordKey } = normalizeStateKey('breaking-ai');
  const saved = await kvStore.getValue(recordKey);
  assert.deepEqual(saved.seenArticleIds, ['a1', 'a2']); // a3 NOT committed

  const run2 = await runNewsBatch(
    { queries: ['OpenAI'], stateKey: 'breaking-ai', onlyNew: true },
    { httpClient, kvStore, collectRecords: true },
  );
  assert.equal(run2.articles.length, 1);
  assert.equal(run2.articles[0].articleId, 'a3');
});

test('runNewsBatch propagates onRecord errors instead of swallowing into feedsFailed', async () => {
  const httpClient = new PoliteHttpClient({
    requestDelayMs: 0,
    fetchImpl: async () =>
      new Response(
        makeRss([
          { id: 'e1', title: 'One', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
        ]),
        { status: 200, headers: XML_HEADERS },
      ),
  });

  await assert.rejects(
    () =>
      runNewsBatch(
        { queries: ['OpenAI'] },
        {
          httpClient,
          onRecord: async () => {
            throw new Error('Dataset write failure');
          },
        },
      ),
    /Dataset write failure/,
  );
});

test('runNewsBatch rejects stateKey when allowStateKey is false', async () => {
  const httpClient = new PoliteHttpClient({ requestDelayMs: 0 });
  await assert.rejects(
    () =>
      runNewsBatch(
        { queries: ['OpenAI'], stateKey: 'tenant-key' },
        { httpClient, allowStateKey: false },
      ),
    /disabled in multi-tenant Standby/i,
  );
});

test('runNewsBatch withholds unbilled records when billing fails closed (and can return summary when throwOnBillingFailClosed=false)', async () => {
  const billing = createBillingController({
    failClosed: true,
    chargeFn: async () => {
      throw new Error('charge service unreachable');
    },
  });

  const httpClient = new PoliteHttpClient({
    requestDelayMs: 0,
    fetchImpl: async () =>
      new Response(
        makeRss([
          { id: 'x1', title: 'One', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
        ]),
        { status: 200, headers: XML_HEADERS },
      ),
  });

  await assert.rejects(
    () => runNewsBatch({ queries: ['OpenAI'] }, { httpClient, billing }),
    (err) => err.statusCode === 402,
  );

  const batchResult = await runNewsBatch(
    { queries: ['OpenAI'] },
    { httpClient, billing, collectRecords: false, throwOnBillingFailClosed: false },
  );
  assert.equal(batchResult.summary.billingFailedClosed, true);
  assert.equal(batchResult.summary.articlesDelivered, 0);
  assert.equal(batchResult.querySummaries.length, 1);
});

test('runNewsBatch skips redirect resolution for duplicates/excess budget and counts only delivered redirects', async () => {
  const resolvedCalls = [];
  const httpClient = new PoliteHttpClient({
    requestDelayMs: 0,
    fetchImpl: async () =>
      new Response(
        makeRss([
          { id: 'r1', title: 'One', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
          { id: 'r1', title: 'One Dup', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 12:00:00 GMT' },
          { id: 'r2', title: 'Two', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 11:00:00 GMT' },
          { id: 'r3', title: 'Three', source: 'Reuters', sourceUrl: 'https://reuters.com', pubDate: 'Mon, 28 Dec 2026 10:00:00 GMT' },
        ]),
        { status: 200, headers: XML_HEADERS },
      ),
  });
  httpClient.resolveRedirectUrl = async (url) => {
    resolvedCalls.push(url);
    return 'https://www.reuters.com/resolved';
  };

  let charges = 0;
  const billing = createBillingController({
    failClosed: true,
    chargeFn: async () => {
      charges += 1;
      if (charges === 2) return { chargedCount: 0, eventChargeLimitReached: true };
      return { chargedCount: 1, eventChargeLimitReached: false };
    },
  });

  const res = await runNewsBatch(
    { queries: ['OpenAI'], maxArticles: 2, resolveRedirectUrl: true },
    { httpClient, billing, collectRecords: true },
  );

  // Only r1 and r2 pre-filtered (r1 duplicate & r3 over budget skipped!)
  assert.deepEqual(resolvedCalls, [
    'https://news.google.com/rss/articles/r1',
    'https://news.google.com/rss/articles/r2',
  ]);
  // Only r1 was delivered, so redirectsResolved is 1 (not 2!)
  assert.equal(res.articles.length, 1);
  assert.equal(res.summary.redirectsResolved, 1);
});
