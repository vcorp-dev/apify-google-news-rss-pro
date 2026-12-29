import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyWhenToQuery,
  assertSafeGoogleNewsUrl,
  assertSafePublicRedirectUrl,
  buildSearchRssUrl,
  buildTopHeadlinesRssUrl,
  buildTopicRssUrl,
  isPrivateOrReservedIp,
  normalizeLocale,
  normalizeTopic,
  normalizeWhen,
  redactInlineSecrets,
  sanitizeExternalUrl,
  validateActorRequestId,
} from '../src/security.js';

test('assertSafeGoogleNewsUrl allows only https://news.google.com', () => {
  const ok = assertSafeGoogleNewsUrl('https://news.google.com/rss/search?q=OpenAI&hl=en-US&gl=US&ceid=US:en');
  assert.equal(ok.hostname, 'news.google.com');

  assert.throws(() => assertSafeGoogleNewsUrl('http://news.google.com/rss'), /non-HTTPS/i);
  assert.throws(() => assertSafeGoogleNewsUrl('https://evil.example/rss'), /disallowed RSS host/i);
  assert.throws(() => assertSafeGoogleNewsUrl('https://news.google.com.evil.example/rss'), /disallowed RSS host/i);
  assert.throws(() => assertSafeGoogleNewsUrl('https://user:pass@news.google.com/rss'), /credentials/i);
  assert.throws(() => assertSafeGoogleNewsUrl('https://news.google.com:8443/rss'), /port/i);
  assert.throws(() => assertSafeGoogleNewsUrl('file:///etc/passwd'), /non-HTTPS/i);
});

test('isPrivateOrReservedIp blocks IPv4, IPv6, NAT64, 6to4, discard, site-local, IPv4-compatible, and expanded mapped forms', () => {
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.5',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    '100::1',
    '2001:db8::1',
    '2001::1',
    '2002:7f00:0001::',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::1',
    '::127.0.0.1',
    '::ffff:0:127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1',
  ]) {
    assert.equal(isPrivateOrReservedIp(blocked), true, `expected ${blocked} to be blocked`);
  }

  for (const allowed of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateOrReservedIp(allowed), false, `expected ${allowed} to be allowed`);
  }
});

test('assertSafePublicRedirectUrl blocks SSRF hostnames, obfuscated IPs, and private DNS resolutions', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34' }];
  const ok = await assertSafePublicRedirectUrl('https://www.reuters.com/technology/story', {
    lookupFn: publicLookup,
  });
  assert.equal(ok.hostname, 'www.reuters.com');

  await assert.rejects(
    () => assertSafePublicRedirectUrl('http://127.0.0.1/admin', { lookupFn: publicLookup }),
    /disallowed redirect host/i,
  );
  await assert.rejects(
    () => assertSafePublicRedirectUrl('http://localhost:8080/secret', { lookupFn: publicLookup }),
    /disallowed redirect host/i,
  );
  await assert.rejects(
    () => assertSafePublicRedirectUrl('http://metadata.google.internal/computeMetadata/v1/', { lookupFn: publicLookup }),
    /disallowed redirect host/i,
  );
  await assert.rejects(
    () => assertSafePublicRedirectUrl('http://2130706433/', { lookupFn: publicLookup }),
    /disallowed redirect host/i,
  );
  await assert.rejects(
    () => assertSafePublicRedirectUrl('ftp://example.com/file', { lookupFn: publicLookup }),
    /protocol/i,
  );
  await assert.rejects(
    () => assertSafePublicRedirectUrl('https://user:pass@example.com/', { lookupFn: publicLookup }),
    /credentials/i,
  );
  await assert.rejects(
    () =>
      assertSafePublicRedirectUrl('https://rebind.attacker.example/', {
        lookupFn: async () => [{ address: '93.184.216.34' }, { address: '169.254.169.254' }],
      }),
    /non-public IP/i,
  );
});

test('locale, Chinese ceid, topic, when normalization and URL builders work cleanly', () => {
  assert.deepEqual(normalizeLocale({ language: 'en-GB', country: 'gb' }), {
    language: 'en-GB',
    country: 'GB',
    ceid: 'GB:en',
  });
  assert.deepEqual(normalizeLocale({ language: 'zh-TW', country: 'TW' }), {
    language: 'zh-TW',
    country: 'TW',
    ceid: 'TW:zh-Hant',
  });
  assert.deepEqual(normalizeLocale({ language: 'zh-CN', country: 'CN' }), {
    language: 'zh-CN',
    country: 'CN',
    ceid: 'CN:zh-Hans',
  });
  assert.throws(() => normalizeLocale({ language: 'bad lang!' }), /Invalid language/);
  assert.throws(() => normalizeLocale({ country: 'USA' }), /Invalid country/);
  assert.throws(() => normalizeLocale({ ceid: 'bad:ceid:extra' }), /Invalid ceid/);

  assert.equal(normalizeTopic('technology'), 'TECHNOLOGY');
  assert.throws(() => normalizeTopic('INVALID_TOPIC'), /Unsupported topic/);

  assert.equal(normalizeWhen('when:7d'), '7d');
  assert.equal(normalizeWhen('30d'), '30d');
  assert.throws(() => normalizeWhen('forever'), /Invalid time window/);

  assert.equal(applyWhenToQuery('OpenAI', '7d'), 'OpenAI when:7d');
  assert.equal(applyWhenToQuery('OpenAI when:1d', '7d'), 'OpenAI when:1d');

  const searchUrl = new URL(buildSearchRssUrl({ query: 'OpenAI', when: '7d', language: 'en-US', country: 'US' }));
  assert.equal(searchUrl.origin, 'https://news.google.com');
  assert.equal(searchUrl.pathname, '/rss/search');
  assert.equal(searchUrl.searchParams.get('q'), 'OpenAI when:7d');

  const topicUrl = new URL(buildTopicRssUrl({ topic: 'science', language: 'en-US', country: 'US' }));
  assert.equal(topicUrl.pathname, '/rss/headlines/section/topic/SCIENCE');

  const headlinesUrl = new URL(buildTopHeadlinesRssUrl({ language: 'en-US', country: 'US' }));
  assert.equal(headlinesUrl.pathname, '/rss');
});

test('validateActorRequestId, sanitizeExternalUrl, and redactInlineSecrets', () => {
  assert.equal(validateActorRequestId('req_123-abc:456.789'), 'req_123-abc:456.789');
  assert.equal(validateActorRequestId(''), null);
  assert.equal(validateActorRequestId('bad id with spaces'), null);
  assert.equal(validateActorRequestId('a'.repeat(129)), null);

  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeExternalUrl('https://user:pass@example.com'), null);
  assert.equal(sanitizeExternalUrl('https://example.com/news'), 'https://example.com/news');

  const redacted = redactInlineSecrets('Error with apify_api_SECRET123 and Bearer tok_abc?api_key=xyz');
  assert.doesNotMatch(redacted, /SECRET123/);
  assert.doesNotMatch(redacted, /tok_abc/);
  assert.doesNotMatch(redacted, /xyz/);
});
