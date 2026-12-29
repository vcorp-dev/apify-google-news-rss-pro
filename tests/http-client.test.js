import assert from 'node:assert/strict';
import test from 'node:test';
import { PoliteHttpClient, isXmlContentType, readTextWithLimit } from '../src/http-client.js';

function makeStreamResponse(chunks, { status = 200, headers = {} } = {}) {
  let cancelled = false;
  let index = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        const c = chunks[index++];
        controller.enqueue(typeof c === 'string' ? new TextEncoder().encode(c) : c);
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = new Response(stream, { status, headers });
  return { res, wasCancelled: () => cancelled };
}

test('isXmlContentType accepts XML/RSS/Atom (with optional whitespace) and rejects HTML/JSON/text', () => {
  assert.equal(isXmlContentType('application/rss+xml; charset=utf-8'), true);
  assert.equal(isXmlContentType('application/rss+xml ; charset=UTF-8'), true);
  assert.equal(isXmlContentType('application/atom+xml'), true);
  assert.equal(isXmlContentType('application/xml'), true);
  assert.equal(isXmlContentType('text/xml; charset=UTF-8'), true);
  assert.equal(isXmlContentType('text/html; charset=utf-8'), false);
  assert.equal(isXmlContentType('application/json'), false);
  assert.equal(isXmlContentType('text/plain'), false);
  assert.equal(isXmlContentType(''), false);
});

test('readTextWithLimit enforces streaming byte cap and cancels body', async () => {
  const { res, wasCancelled } = makeStreamResponse(['a'.repeat(60), 'b'.repeat(60)]);
  await assert.rejects(() => readTextWithLimit(res, 100), /exceeds 100 byte limit/i);
  assert.equal(wasCancelled(), true);
});

test('readTextWithLimit rejects oversized Content-Length header immediately', async () => {
  const { res, wasCancelled } = makeStreamResponse(['small'], {
    headers: { 'content-length': '999999' },
  });
  await assert.rejects(() => readTextWithLimit(res, 100), /exceeds 100 byte limit/i);
  assert.equal(wasCancelled(), true);
});

test('PoliteHttpClient rejects text/html responses and cancels body', async () => {
  let checkCancelled = null;
  const client = new PoliteHttpClient({
    requestDelayMs: 0,
    maxRetries: 0,
    fetchImpl: async () => {
      const { res, wasCancelled } = makeStreamResponse(['<html>consent</html>'], {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
      checkCancelled = wasCancelled;
      return res;
    },
  });

  await assert.rejects(
    () => client.fetchRssXml('https://news.google.com/rss'),
    /Expected XML\/RSS Content-Type/i,
  );
  assert.equal(checkCancelled(), true);
});

test('PoliteHttpClient keeps AbortController timeout active through slow body read', async () => {
  let abortedDuringBody = false;
  const client = new PoliteHttpClient({
    requestDelayMs: 0,
    maxRetries: 0,
    timeoutMs: 40,
    fetchImpl: async (_url, init) => {
      const stream = new ReadableStream({
        pull(controller) {
          return new Promise((resolve) => {
            init.signal.addEventListener('abort', () => {
              abortedDuringBody = true;
              controller.error(init.signal.reason || new Error('aborted'));
              resolve();
            });
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
      });
    },
  });

  await assert.rejects(() => client.fetchRssXml('https://news.google.com/rss'));
  assert.equal(abortedDuringBody, true);
});

test('PoliteHttpClient blocks redirects off news.google.com and cancels 3xx body', async () => {
  let cancelled = false;
  const client = new PoliteHttpClient({
    requestDelayMs: 0,
    maxRetries: 0,
    fetchImpl: async () => {
      const { res, wasCancelled } = makeStreamResponse(['redirecting'], {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' },
      });
      res._wasCancelled = wasCancelled;
      cancelled = res;
      return res;
    },
  });

  await assert.rejects(
    () => client.fetchRssXml('https://news.google.com/rss/search?q=test'),
    /disallowed RSS host/i,
  );
  assert.equal(cancelled._wasCancelled(), true);
});

test('PoliteHttpClient cancels non-2xx error body and retries 429', async () => {
  let calls = 0;
  let firstRes = null;
  const client = new PoliteHttpClient({
    requestDelayMs: 0,
    maxRetries: 2,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        const { res, wasCancelled } = makeStreamResponse(['rate limited'], { status: 429 });
        firstRes = wasCancelled;
        return res;
      }
      return new Response('<rss><channel></channel></rss>', {
        status: 200,
        headers: { 'content-type': 'application/rss+xml ; charset=utf-8' },
      });
    },
  });

  const xml = await client.fetchRssXml('https://news.google.com/rss');
  assert.equal(calls, 2);
  assert.equal(firstRes(), true);
  assert.equal(xml, '<rss><channel></channel></rss>');
});

test('resolveRedirectUrl follows news.google.com hops and SSRF-checks external Location without fetching it', async () => {
  const fetchedUrls = [];
  const client = new PoliteHttpClient({
    requestDelayMs: 0,
    lookupFn: async (host) => {
      if (host === 'evil-internal.example') return [{ address: '10.0.0.5' }];
      return [{ address: '93.184.216.34' }];
    },
    fetchImpl: async (url) => {
      fetchedUrls.push(url);
      if (url.includes('/step1')) {
        return new Response(null, { status: 302, headers: { location: 'https://news.google.com/step2' } });
      }
      if (url.includes('/step2')) {
        return new Response(null, { status: 302, headers: { location: 'https://www.reuters.com/story' } });
      }
      if (url.includes('/ssrf')) {
        return new Response(null, { status: 302, headers: { location: 'https://evil-internal.example/secret' } });
      }
      return new Response(null, { status: 200 });
    },
  });

  const safe = await client.resolveRedirectUrl('https://news.google.com/step1');
  assert.equal(safe, 'https://www.reuters.com/story');
  assert.deepEqual(fetchedUrls, [
    'https://news.google.com/step1',
    'https://news.google.com/step2',
  ]);

  const blocked = await client.resolveRedirectUrl('https://news.google.com/ssrf');
  assert.equal(blocked, null);
});
