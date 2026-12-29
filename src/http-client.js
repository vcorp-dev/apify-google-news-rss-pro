import {
  ALLOWED_RSS_HOST,
  MAX_RESOLVE_REDIRECT_HOPS,
  MAX_RESPONSE_BYTES,
  RESOLVE_REDIRECT_TIMEOUT_MS,
} from './config.js';
import { UpstreamError } from './errors.js';
import {
  assertSafeGoogleNewsUrl,
  assertSafePublicRedirectUrl,
  redactInlineSecrets,
  redactUrlSecrets,
} from './security.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_REQUEST_DELAY_MS = 150;
const MAX_RSS_REDIRECTS = 3;
const XML_CONTENT_TYPE_RE = /^(?:application\/(?:rss\+xml|atom\+xml|xml)|text\/xml)\s*(?:;|$)/i;
export const DEFAULT_MAX_RESPONSE_BYTES = MAX_RESPONSE_BYTES;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, seconds * 1000);
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(30_000, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

/**
 * Validate that an upstream RSS HTTP response declares an XML/RSS/Atom Content-Type.
 * Allows optional whitespace before `;` (e.g. `application/rss+xml ; charset=utf-8`).
 * @param {string | null | undefined} contentType
 * @returns {boolean}
 */
export function isXmlContentType(contentType) {
  if (!contentType || typeof contentType !== 'string') return false;
  return XML_CONTENT_TYPE_RE.test(contentType.trim());
}

/**
 * Drain and release a Fetch Response body safely without buffering unbounded bytes.
 * @param {Response | null | undefined} response
 */
export async function drainResponseBody(response) {
  try {
    if (response?.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    }
  } catch {
    // Ignore cancellation errors on already-closed streams
  }
}

/**
 * Read a Fetch `Response` body as UTF-8 text while enforcing a strict 5 MB streaming byte cap.
 * @param {Response} response
 * @param {number} [maxBytes=DEFAULT_MAX_RESPONSE_BYTES]
 * @returns {Promise<string>}
 */
export async function readTextWithLimit(response, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  const limit = Math.max(1, Number(maxBytes) || DEFAULT_MAX_RESPONSE_BYTES);
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > limit) {
      await drainResponseBody(response);
      throw new UpstreamError(`Upstream response exceeds ${limit} byte limit.`, {
        code: 'RESPONSE_TOO_LARGE',
        statusCode: 502,
      });
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw new UpstreamError(`Upstream response exceeds ${limit} byte limit.`, {
        code: 'RESPONSE_TOO_LARGE',
        statusCode: 502,
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buf.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new UpstreamError(`Upstream response exceeds ${limit} byte limit.`, {
          code: 'RESPONSE_TOO_LARGE',
          statusCode: 502,
        });
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Polite zero-proxy HTTP client for Google News official public RSS XML endpoints:
 *  - Strict `https://news.google.com` host allowlist on every RSS request AND redirect hop
 *  - `AbortController` timeout kept active through the ENTIRE body read (not just headers!)
 *  - Strict XML/RSS/Atom `Content-Type` validation (rejects HTML consent/block pages)
 *  - `res.body?.cancel?.()` on 3xx redirects and non-2xx/invalid drains
 *  - 5 MB streaming response cap
 *  - Monotonic race-free pacing (`_nextAllowedAt`)
 *  - Exponential backoff + jitter on HTTP 429 and 5xx
 */
export class PoliteHttpClient {
  constructor(options = {}) {
    const rawTimeout = Number(options.timeoutMs);
    const rawRetries = Number(options.maxRetries);
    const rawDelay = Number(options.requestDelayMs);
    const rawResolveTimeout = Number(options.resolveTimeoutMs);
    this.timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS;
    this.resolveTimeoutMs =
      Number.isFinite(rawResolveTimeout) && rawResolveTimeout > 0
        ? rawResolveTimeout
        : Math.min(this.timeoutMs, RESOLVE_REDIRECT_TIMEOUT_MS);
    this.maxRetries =
      Number.isFinite(rawRetries) && rawRetries >= 0 ? Math.floor(rawRetries) : DEFAULT_MAX_RETRIES;
    this.requestDelayMs =
      Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : DEFAULT_REQUEST_DELAY_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.sleepImpl = options.sleepImpl || sleep;
    this.lookupFn = options.lookupFn;
    this._nextAllowedAt = 0;
  }

  async _pace() {
    if (this.requestDelayMs <= 0) return;
    const now = Date.now();
    const scheduled = Math.max(now, this._nextAllowedAt);
    this._nextAllowedAt = scheduled + this.requestDelayMs;
    const waitMs = scheduled - now;
    if (waitMs > 0) {
      await this.sleepImpl(waitMs);
    }
  }

  /**
   * Returns `{ response, cleanup }` where `cleanup()` clears the AbortController timer.
   * Keeping the timer alive until the caller finishes reading/draining the body protects
   * against slow-drip body hangs after headers arrive.
   */
  async _fetchOnceWithRedirects(initialUrl, init = {}) {
    let currentUrl = assertSafeGoogleNewsUrl(initialUrl).toString();
    let redirects = 0;

    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Request timed out')), this.timeoutMs);
      const cleanup = () => clearTimeout(timer);
      let response;
      try {
        response = await this.fetchImpl(currentUrl, {
          ...init,
          headers: {
            Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
            'User-Agent':
              'GoogleNewsRssPro/1.0 (+https://github.com/vcorp-dev/apify-google-news-rss-pro)',
            ...(init.headers || {}),
          },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        cleanup();
        throw err;
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.('location');
        if (!location) return { response, cleanup };
        try {
          await drainResponseBody(response);
        } finally {
          cleanup();
        }
        if (redirects >= MAX_RSS_REDIRECTS) {
          throw new UpstreamError('Too many redirects while fetching Google News RSS feed.');
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = assertSafeGoogleNewsUrl(nextUrl).toString();
        redirects += 1;
        continue;
      }

      return { response, cleanup };
    }
  }

  async _fetchWithRetry(rawUrl, init = {}) {
    let lastError = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this._pace();

      try {
        const { response, cleanup } = await this._fetchOnceWithRedirects(rawUrl, init);

        if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
          if (attempt < this.maxRetries) {
            const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'));
            const backoff =
              retryAfter ??
              Math.min(10_000, 350 * 2 ** attempt + Math.floor(Math.random() * 150));
            try {
              await drainResponseBody(response);
            } finally {
              cleanup();
            }
            await this.sleepImpl(backoff);
            continue;
          }
          return { response, cleanup };
        }

        return { response, cleanup };
      } catch (err) {
        if (err?.name === 'SecurityError' || err?.name === 'ValidationError') {
          throw err;
        }
        lastError = err;
        if (attempt < this.maxRetries) {
          const backoff = Math.min(10_000, 350 * 2 ** attempt + Math.floor(Math.random() * 150));
          await this.sleepImpl(backoff);
          continue;
        }
      }
    }

    const safeTarget = redactUrlSecrets(rawUrl);
    const safeErrMsg = redactInlineSecrets(lastError?.message || 'request failed');
    throw new UpstreamError(`Network error fetching ${safeTarget}: ${safeErrMsg}`, {
      code: 'NETWORK_ERROR',
      statusCode: 502,
    });
  }

  async fetch(rawUrl, init = {}) {
    const { response, cleanup } = await this._fetchWithRetry(rawUrl, init);
    cleanup();
    return response;
  }

  /**
   * Fetch an RSS XML feed with:
   *  - Strict non-2xx body drain
   *  - Strict XML/RSS/Atom Content-Type validation
   *  - AbortController timeout active throughout the entire streaming body read
   *  - 5 MB response cap
   * @param {string} rawUrl
   * @returns {Promise<string>}
   */
  async fetchRssXml(rawUrl) {
    const { response, cleanup } = await this._fetchWithRetry(rawUrl);
    try {
      if (!response.ok) {
        const status = response.status;
        await drainResponseBody(response);
        if (status === 429) {
          throw new UpstreamError('Google News RSS rate limited request (HTTP 429).', {
            code: 'RATE_LIMITED',
            statusCode: 429,
          });
        }
        throw new UpstreamError(
          `Google News RSS returned HTTP ${status} for ${redactUrlSecrets(rawUrl)}.`,
          {
            code: status === 404 ? 'NOT_FOUND' : 'UPSTREAM_HTTP_ERROR',
            statusCode: status === 404 ? 404 : 502,
            details: { upstreamStatus: status },
          },
        );
      }

      const contentType = response.headers?.get?.('content-type') || '';
      if (!isXmlContentType(contentType)) {
        await drainResponseBody(response);
        throw new UpstreamError(
          `Expected XML/RSS Content-Type from Google News RSS, received "${contentType || 'missing'}".`,
          {
            code: 'INVALID_CONTENT_TYPE',
            statusCode: 502,
            details: { contentType: contentType || null },
          },
        );
      }

      return await readTextWithLimit(response, this.maxResponseBytes);
    } finally {
      cleanup();
    }
  }

  /**
   * Opt-in SSRF-hardened redirect resolver for Google News article URLs.
   *
   * Security invariant:
   *  - Only sends requests to `https://news.google.com`.
   *  - Follows 3xx hops ONLY while they stay on `news.google.com`.
   *  - When a `Location` header leaves `news.google.com`, validates the target URL
   *    against SSRF rules (scheme, credentials, private/internal hostnames, IP literals,
   *    and DNS resolution) and returns it WITHOUT connecting to the third-party host.
   *  - Cancels every response body immediately.
   *
   * Note: Modern Google News `CBMi...` links often return HTTP 200 HTML/JS shells
   * instead of HTTP 3xx redirects, in which case this returns `null`.
   */
  async resolveRedirectUrl(googleNewsUrl) {
    if (!googleNewsUrl) return null;
    let currentUrl;
    try {
      currentUrl = assertSafeGoogleNewsUrl(googleNewsUrl).toString();
    } catch {
      return null;
    }

    for (let hop = 0; hop < MAX_RESOLVE_REDIRECT_HOPS; hop++) {
      await this._pace();
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('Redirect check timed out')),
        this.resolveTimeoutMs,
      );
      let response;
      try {
        response = await this.fetchImpl(currentUrl, {
          method: 'HEAD',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent':
              'GoogleNewsRssPro/1.0 (+https://github.com/vcorp-dev/apify-google-news-rss-pro)',
          },
        });
        const location = response.headers?.get?.('location');
        await drainResponseBody(response);

        if (response.status < 300 || response.status >= 400 || !location) {
          return null;
        }

        let nextParsed;
        try {
          nextParsed = new URL(location, currentUrl);
        } catch {
          return null;
        }

        if (nextParsed.hostname.toLowerCase() === ALLOWED_RSS_HOST) {
          try {
            currentUrl = assertSafeGoogleNewsUrl(nextParsed).toString();
            continue;
          } catch {
            return null;
          }
        }

        try {
          const safeTarget = await assertSafePublicRedirectUrl(nextParsed.toString(), {
            lookupFn: this.lookupFn,
          });
          return safeTarget.toString();
        } catch {
          return null;
        }
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }
}

/**
 * Run an async worker across items with bounded concurrency.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {{ shouldStop?: () => boolean }} [options]
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker, options = {}) {
  const limit = Math.max(1, Math.min(6, Math.floor(concurrency || 1)));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      if (options.shouldStop?.()) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}
