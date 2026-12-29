import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createQuerySummaryAccumulator,
  decodeXmlEntities,
  parseGoogleNewsRss,
  parsePubDateIso,
  splitTitleAndSource,
  stripHtmlToSnippet,
} from '../src/rss-parser.js';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rss version="2.0">
  <channel>
    <title>"OpenAI" - Google News</title>
    <item>
      <title>OpenAI launches &amp; ships new reasoning model - TechCrunch</title>
      <link>https://news.google.com/rss/articles/CBMiTest1?oc=5</link>
      <guid isPermaLink="false">CBMiTest1</guid>
      <pubDate>Mon, 28 Dec 2026 15:00:00 GMT</pubDate>
      <description>&lt;a href="https://news.google.com/rss/articles/CBMiTest1?oc=5" target="_blank"&gt;OpenAI launches &amp;amp; ships new reasoning model&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;TechCrunch&lt;/font&gt;</description>
      <source url="https://techcrunch.com">TechCrunch</source>
    </item>
    <item>
      <title><![CDATA[AI safety bill advances in Congress — Reuters - Reuters]]></title>
      <link>https://news.google.com/rss/articles/CBMiTest2?oc=5</link>
      <pubDate>Sun, 27 Dec 2026 09:30:00 GMT</pubDate>
      <description><![CDATA[<ol><li><a href="https://news.google.com/rss/articles/CBMiTest2">AI safety bill</a>&nbsp;Reuters</li></ol>]]></description>
      <source url="https://www.reuters.com">Reuters</source>
    </item>
  </channel>
</rss>`;

test('parseGoogleNewsRss extracts normalized fields cleanly', () => {
  const articles = parseGoogleNewsRss(SAMPLE_RSS, {
    query: 'OpenAI',
    language: 'en-US',
    country: 'US',
    fetchedAt: '2026-12-29T00:00:00.000Z',
  });

  assert.equal(articles.length, 2);
  assert.deepEqual(articles[0], {
    articleId: 'CBMiTest1',
    guid: 'CBMiTest1',
    title: 'OpenAI launches & ships new reasoning model - TechCrunch',
    cleanTitle: 'OpenAI launches & ships new reasoning model',
    sourceName: 'TechCrunch',
    sourceUrl: 'https://techcrunch.com/',
    googleNewsUrl: 'https://news.google.com/rss/articles/CBMiTest1?oc=5',
    resolvedUrl: null,
    publishedAt: '2026-12-28T15:00:00.000Z',
    snippet: 'OpenAI launches & ships new reasoning model TechCrunch',
    query: 'OpenAI',
    topic: null,
    language: 'en-US',
    country: 'US',
    diffStatus: null,
    fetchedAt: '2026-12-29T00:00:00.000Z',
  });

  assert.equal(articles[1].articleId.length, 32);
  assert.equal(articles[1].guid, articles[1].articleId);
  assert.equal(articles[1].sourceName, 'Reuters');
  assert.equal(articles[1].cleanTitle, 'AI safety bill advances in Congress — Reuters');
  assert.equal(articles[1].publishedAt, '2026-12-27T09:30:00.000Z');
  assert.equal(articles[1].snippet, 'AI safety bill Reuters');
});

test('parseGoogleNewsRss rejects XXE <!DOCTYPE> and <!ENTITY> payloads', () => {
  assert.throws(
    () => parseGoogleNewsRss('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><item><title>&xxe;</title></item></rss>'),
    /DOCTYPE|ENTITY/i,
  );
  assert.throws(
    () => parseGoogleNewsRss('<!entity lol "lol"><rss></rss>'),
    /DOCTYPE|ENTITY/i,
  );
});

test('decodeXmlEntities uses Object.hasOwn, rejects null bytes, and prevents angle-bracket resurrection', () => {
  assert.equal(decodeXmlEntities('&toString;&constructor;&hasOwnProperty;'), '&toString;&constructor;&hasOwnProperty;');
  assert.equal(decodeXmlEntities('&amp;lt;'), '&lt;'); // single-pass: no double decode
  assert.equal(decodeXmlEntities('&#x41;&#66;'), 'AB');
  assert.equal(decodeXmlEntities('&#0;&#x0;a\0b'), '&#0;&#x0;ab');
  assert.equal(decodeXmlEntities('&#999999999;'), '&#999999999;');
  assert.equal(decodeXmlEntities('&#xD800;'), '&#xD800;');
  assert.equal(decodeXmlEntities('&lt;script&gt;&#60;x&#x3e;', { allowAngleBrackets: false }), '&lt;script&gt;&#60;x&#x3e;');
});

test('stripHtmlToSnippet is linear O(n) (no ReDoS), respects </script> boundaries, and never resurrects literal <script>', () => {
  const nasty = '<script ' + 'a=1 '.repeat(10_000) + '><!--' + 'x'.repeat(10_000);
  const start = Date.now();
  const out = stripHtmlToSnippet(nasty);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 250, `Expected linear runtime <250ms, took ${elapsed}ms`);
  assert.equal(out, '');

  const manyScripts = '<script></script>'.repeat(5_000) + '<p>kept</p>';
  const startMany = Date.now();
  const outMany = stripHtmlToSnippet(manyScripts);
  const elapsedMany = Date.now() - startMany;
  assert.ok(elapsedMany < 100, `Expected 5000 <script></script> pairs <100ms, took ${elapsedMany}ms`);
  assert.equal(outMany, 'kept');

  // </scriptfoo> must NOT falsely close <script>
  assert.equal(stripHtmlToSnippet('<script>evil()</scriptfoo>hidden</script>visible'), 'visible');

  const doubleEncoded = '&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;';
  const snippet = stripHtmlToSnippet(doubleEncoded);
  assert.doesNotMatch(snippet, /<script>/i);
});

test('splitTitleAndSource, stripHtmlToSnippet, and parsePubDateIso edge cases', () => {
  assert.deepEqual(splitTitleAndSource('Big Launch - Acme News', 'Acme News'), {
    cleanTitle: 'Big Launch',
    inferredSource: 'Acme News',
  });
  assert.deepEqual(splitTitleAndSource('Headline Without Tag - The Verge', null), {
    cleanTitle: 'Headline Without Tag',
    inferredSource: 'The Verge',
  });
  assert.equal(stripHtmlToSnippet('<script>evil()</script><style>.a{}</style><p>Hello &amp; <b>world</b></p>'), 'Hello & world');
  assert.equal(parsePubDateIso('not-a-date'), null);
});

test('createQuerySummaryAccumulator tracks counts, topPublishers, and timestamps', () => {
  const acc = createQuerySummaryAccumulator({
    feedType: 'query',
    query: 'OpenAI',
    feedUrl: 'https://news.google.com/rss/search?q=OpenAI',
  });
  acc.recordArticle({ sourceName: 'Reuters', publishedAt: '2026-12-28T10:00:00.000Z', diffStatus: 'new' });
  acc.recordArticle({ sourceName: 'Reuters', publishedAt: '2026-12-28T12:00:00.000Z', diffStatus: 'seen' });
  acc.recordArticle({ sourceName: 'TechCrunch', publishedAt: '2026-12-27T08:00:00.000Z', diffStatus: 'new' });
  acc.recordDuplicate();

  const summary = acc.toSummary();
  assert.equal(summary.articleCount, 3);
  assert.equal(summary.newCount, 2);
  assert.equal(summary.seenCount, 1);
  assert.equal(summary.duplicatesSkipped, 1);
  assert.equal(summary.newestPublishedAt, '2026-12-28T12:00:00.000Z');
  assert.equal(summary.oldestPublishedAt, '2026-12-27T08:00:00.000Z');
  assert.deepEqual(summary.topPublishers, [
    { name: 'Reuters', count: 2 },
    { name: 'TechCrunch', count: 1 },
  ]);
});
