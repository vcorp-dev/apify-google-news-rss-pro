import assert from 'node:assert/strict';
import test from 'node:test';
import { PoliteHttpClient } from '../src/http-client.js';
import { createHttpServer } from '../src/http-server.js';

const MOCK_RSS = `<?xml version="1.0"?><rss version="2.0"><channel>
  <item>
    <title>Mock Headline - Reuters</title>
    <link>https://news.google.com/rss/articles/mock1</link>
    <guid>mock1</guid>
    <pubDate>Mon, 28 Dec 2026 12:00:00 GMT</pubDate>
    <description>Mock snippet text</description>
    <source url="https://www.reuters.com">Reuters</source>
  </item>
  <item>
    <title>Second Headline - TechCrunch</title>
    <link>https://news.google.com/rss/articles/mock2</link>
    <guid>mock2</guid>
    <pubDate>Mon, 28 Dec 2026 11:00:00 GMT</pubDate>
    <description>Second snippet</description>
    <source url="https://techcrunch.com">TechCrunch</source>
  </item>
  <item>
    <title>Third Headline - WIRED</title>
    <link>https://news.google.com/rss/articles/mock3</link>
    <guid>mock3</guid>
    <pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate>
    <description>Third snippet</description>
    <source url="https://www.wired.com">WIRED</source>
  </item>
</channel></rss>`;

function makeMockClient() {
  return new PoliteHttpClient({
    requestDelayMs: 0,
    fetchImpl: async () =>
      new Response(MOCK_RSS, {
        status: 200,
        headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
      }),
  });
}

async function withServer(options, fn) {
  const server = createHttpServer({ httpClient: makeMockClient(), ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /health honors readiness probe; standalone SERVER_API_KEY blocks POST routes even with probe header', async () => {
  await withServer({ isStandby: false, serverApiKey: 'secret-123' }, async (baseUrl) => {
    const probeRes = await fetch(`${baseUrl}/health`, {
      headers: { 'x-apify-container-server-readiness-probe': 'true' },
    });
    assert.equal(probeRes.status, 200);
    assert.equal((await probeRes.json()).probe, true);

    const bypassRes = await fetch(`${baseUrl}/v1/news`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-apify-container-server-readiness-probe': 'true',
      },
      body: JSON.stringify({ queries: ['OpenAI'] }),
    });
    assert.equal(bypassRes.status, 401);

    const authedRes = await fetch(`${baseUrl}/v1/news`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-123',
      },
      body: JSON.stringify({ queries: ['OpenAI'], maxArticles: 2 }),
    });
    assert.equal(authedRes.status, 200);
    const data = await authedRes.json();
    assert.equal(data.articles.length, 2);
    assert.equal(data.articles[0].cleanTitle, 'Mock Headline');
  });
});

test('Standby at-home rejects missing/invalid x-actor-request-id with HTTP 400 and disables stateKey', async () => {
  await withServer(
    {
      isStandby: true,
      isAtHome: true,
      failClosed: true,
      chargeFn: async ({ count }) => ({ chargedCount: count, eventChargeLimitReached: false }),
      env: { APIFY_META_ORIGIN: 'STANDBY', APIFY_USER_IS_PAYING: 'true' },
    },
    async (baseUrl) => {
      const missingRes = await fetch(`${baseUrl}/v1/news`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: ['OpenAI'] }),
      });
      assert.equal(missingRes.status, 400);

      const invalidRes = await fetch(`${baseUrl}/v1/news`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-actor-request-id': 'bad id!' },
        body: JSON.stringify({ queries: ['OpenAI'] }),
      });
      assert.equal(invalidRes.status, 400);

      const stateKeyRes = await fetch(`${baseUrl}/v1/news`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-actor-request-id': 'req-1' },
        body: JSON.stringify({ queries: ['OpenAI'], stateKey: 'cross-tenant-test' }),
      });
      assert.equal(stateKeyRes.status, 400);
    },
  );
});

test('Standby free-tier cap caps per-request articles, ignores spoofed headers, and does not burn quota on failed billing', async () => {
  let failBilling = true;
  await withServer(
    {
      isStandby: true,
      failClosed: true,
      freeTierCap: 2,
      freeTierMaxPerRequest: 2,
      chargeFn: async ({ count }) => {
        if (failBilling) throw new Error('temp billing outage');
        return { chargedCount: count, eventChargeLimitReached: false };
      },
      env: { APIFY_META_ORIGIN: 'STANDBY', APIFY_USER_IS_PAYING: 'false' },
    },
    async (baseUrl) => {
      // Failed billing returns 402 and MUST NOT burn free-tier quota
      const failRes = await fetch(`${baseUrl}/v1/news`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-ID': 'spoof-0' },
        body: JSON.stringify({ queries: ['OpenAI'], maxArticles: 10 }),
      });
      assert.equal(failRes.status, 402);

      // Once billing recovers, full 2-article free-tier quota is still available (capped at 2/req)
      failBilling = false;
      const r1 = await fetch(`${baseUrl}/v1/news`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-ID': 'spoof-1' },
        body: JSON.stringify({ queries: ['OpenAI'], maxArticles: 10 }),
      });
      assert.equal(r1.status, 200);
      assert.equal((await r1.json()).articles.length, 2);

      const r2 = await fetch(`${baseUrl}/v1/news`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-ID': 'spoof-2' },
        body: JSON.stringify({ queries: ['OpenAI'], maxArticles: 1 }),
      });
      assert.equal(r2.status, 402);
    },
  );
});

test('POST /mcp exposes search_google_news and get_google_news_topic via Streamable HTTP MCP', async () => {
  await withServer({ isStandby: false }, async (baseUrl) => {
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.match(listText, /search_google_news/);
    assert.match(listText, /get_google_news_topic/);

    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'search_google_news',
          arguments: { query: 'OpenAI', when: '7d', maxArticles: 1 },
        },
      }),
    });
    assert.equal(callRes.status, 200);
    const callText = await callRes.text();
    assert.match(callText, /Mock Headline/);

    const getRes = await fetch(`${baseUrl}/mcp`, { method: 'GET' });
    assert.equal(getRes.status, 405);
  });
});
