import crypto from 'node:crypto';
import {
  MAX_ARTICLES_PER_QUERY,
  MAX_ARTICLES_TOTAL,
  MAX_QUERIES,
  MAX_TOPICS,
  PPE_EVENTS,
  PUSH_DATA_BATCH_SIZE,
  RESOLVE_REDIRECT_CONCURRENCY,
} from './config.js';
import { PaymentRequiredError, ValidationError } from './errors.js';
import { mapWithConcurrency } from './http-client.js';
import { createQuerySummaryAccumulator, parseGoogleNewsRss } from './rss-parser.js';
import {
  applyWhenToQuery,
  buildSearchRssUrl,
  buildTopHeadlinesRssUrl,
  buildTopicRssUrl,
  normalizeLocale,
  normalizeTopic,
  normalizeWhen,
  redactInlineSecrets,
} from './security.js';
import { createStateStore, normalizeStateKey } from './state.js';

function toPositiveInt(val, fallback, min, max) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeStringList(raw) {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((v) => String(v ?? '').trim()).filter(Boolean);
}

/**
 * Normalize and validate Google News RSS Pro input options.
 * @param {any} raw
 * @param {{ allowStateKey?: boolean }} [context]
 */
export function normalizeOptions(raw = {}, context = {}) {
  const allowStateKey = context.allowStateKey !== false;

  const rawQueries = [
    ...normalizeStringList(raw.queries),
    ...(raw.query !== undefined && raw.query !== null ? [String(raw.query).trim()] : []),
  ].filter(Boolean);

  if (rawQueries.length > MAX_QUERIES) {
    throw new ValidationError(`Too many queries (${rawQueries.length}). Maximum is ${MAX_QUERIES}.`);
  }

  const queries = [];
  const seenQueries = new Set();
  for (const q of rawQueries) {
    const key = q.toLowerCase();
    if (!seenQueries.has(key)) {
      seenQueries.add(key);
      queries.push(q);
    }
  }

  const rawTopics = [
    ...normalizeStringList(raw.topics),
    ...(raw.topic !== undefined && raw.topic !== null ? [String(raw.topic).trim()] : []),
  ].filter(Boolean);

  if (rawTopics.length > MAX_TOPICS) {
    throw new ValidationError(`Too many topics (${rawTopics.length}). Maximum is ${MAX_TOPICS}.`);
  }

  const topics = [];
  const seenTopics = new Set();
  for (const t of rawTopics) {
    const normalized = normalizeTopic(t);
    if (!seenTopics.has(normalized)) {
      seenTopics.add(normalized);
      topics.push(normalized);
    }
  }

  const rawStateKey = raw.stateKey ? String(raw.stateKey).trim() : null;
  if (rawStateKey && !allowStateKey) {
    throw new ValidationError(
      'stateKey is disabled in multi-tenant Standby mode. Use batch Actor mode for persistent breaking-news diffing.',
    );
  }
  const normalizedState = rawStateKey ? normalizeStateKey(rawStateKey) : null;

  const includeTopHeadlines =
    Boolean(raw.includeTopHeadlines) || (queries.length === 0 && topics.length === 0);

  const when = normalizeWhen(raw.when);
  const locale = normalizeLocale({
    language: raw.language ?? raw.hl,
    country: raw.country ?? raw.gl,
    ceid: raw.ceid,
  });

  const maxArticlesPerQuery = toPositiveInt(
    raw.maxArticlesPerQuery,
    50,
    1,
    MAX_ARTICLES_PER_QUERY,
  );
  const maxArticles = toPositiveInt(raw.maxArticles, 500, 1, MAX_ARTICLES_TOTAL);
  const maxConcurrency = toPositiveInt(raw.maxConcurrency, 3, 1, 6);
  const requestDelayMs = toPositiveInt(raw.requestDelayMs, 150, 0, 5000);

  return {
    queries,
    topics,
    includeTopHeadlines,
    when,
    language: locale.language,
    country: locale.country,
    ceid: locale.ceid,
    maxArticlesPerQuery,
    maxArticles,
    deduplicate: raw.deduplicate !== false,
    resolveRedirectUrl: Boolean(raw.resolveRedirectUrl),
    stateKey: normalizedState?.stateKey ?? null,
    onlyNew: Boolean(raw.onlyNew),
    maxConcurrency,
    requestDelayMs,
  };
}

/**
 * Build the list of RSS feeds to fetch from normalized options.
 */
function buildFeedPlan(opts) {
  const feeds = [];

  for (const q of opts.queries) {
    const effectiveQuery = applyWhenToQuery(q, opts.when);
    feeds.push({
      feedType: 'query',
      query: effectiveQuery,
      topic: null,
      feedUrl: buildSearchRssUrl({
        query: q,
        when: opts.when,
        language: opts.language,
        country: opts.country,
        ceid: opts.ceid,
      }),
    });
  }

  for (const topic of opts.topics) {
    feeds.push({
      feedType: 'topic',
      query: null,
      topic,
      feedUrl: buildTopicRssUrl({
        topic,
        language: opts.language,
        country: opts.country,
        ceid: opts.ceid,
      }),
    });
  }

  if (opts.includeTopHeadlines) {
    feeds.push({
      feedType: 'headlines',
      query: null,
      topic: 'TOP_HEADLINES',
      feedUrl: buildTopHeadlinesRssUrl({
        language: opts.language,
        country: opts.country,
        ceid: opts.ceid,
      }),
    });
  }

  return feeds;
}

/**
 * Fetch, parse, deduplicate, diff, bill, and optionally stream Google News RSS articles.
 *
 * Guarantees:
 *  - Cross-request unique `idempotencyKey` combining `runId`, fresh per-invocation UUID nonce,
 *    sequential `${idx}`, and `articleId`.
 *  - Fail-closed billing: on `failedClosed === true`, article is withheld and NOT committed.
 *  - Paid final article preserved: on `{ chargedCount: >0, eventChargeLimitReached: true }`,
 *    that paid final article IS delivered and committed, while all subsequent articles stop.
 *  - `onRecord` / `onRecordBatch` throws propagate cleanly and are NEVER swallowed into `feedsFailed`.
 *  - `stateStore.commit(articleId)` runs strictly AFTER billing AND delivery/push resolve.
 *  - `resolveRedirectUrl` runs outside the serial billing/emission queue with bounded concurrency.
 *  - Free-tier quota is checked before billing (`checkBeforeArticle`) and consumed strictly
 *    AFTER billing & delivery succeed (`onAfterArticleDelivered`).
 */
export async function runNewsBatch(rawInput, deps) {
  const startedAt = new Date().toISOString();
  const {
    httpClient,
    billing,
    chargeMeta = {},
    collectRecords = true,
    onRecord,
    onRecordBatch,
    batchSize = PUSH_DATA_BATCH_SIZE,
    checkBeforeArticle,
    onAfterArticleDelivered,
    onReleaseArticle,
    throwOnBillingFailClosed = true,
    kvStore = null,
    allowStateKey = true,
    log = () => {},
  } = deps;

  const opts = normalizeOptions(rawInput, { allowStateKey });

  const runId =
    chargeMeta.requestId ||
    process.env.APIFY_ACTOR_RUN_ID ||
    crypto.randomUUID();
  const invocationNonce = crypto.randomUUID();

  const stateStore = createStateStore({ stateKey: opts.stateKey, kvStore });
  await stateStore.load();

  const feeds = buildFeedPlan(opts);
  const records = collectRecords ? [] : undefined;
  const seenIds = new Set();
  const summaryAccumulators = feeds.map((f) => createQuerySummaryAccumulator(f));
  const pendingBatch = [];

  let articlesDelivered = 0;
  let articlesAttempted = 0;
  let newArticlesCount = 0;
  let seenArticlesCount = 0;
  let duplicatesSkipped = 0;
  let feedsSucceeded = 0;
  let feedsFailed = 0;
  let redirectsResolved = 0;
  let chargeLimitReached = false;
  let billingFailedClosed = false;
  let quotaError = null;
  let deliveryError = null;
  let emissionQueue = Promise.resolve();

  function shouldStop() {
    return (
      chargeLimitReached ||
      billingFailedClosed ||
      quotaError !== null ||
      deliveryError !== null ||
      articlesDelivered >= opts.maxArticles ||
      Boolean(billing?.isLimitReached?.())
    );
  }

  async function flushPendingBatch() {
    if (!onRecordBatch || pendingBatch.length === 0) return;
    const chunk = pendingBatch.splice(0, pendingBatch.length);
    const items = chunk.map((entry) => entry.article);
    try {
      await onRecordBatch(items);
    } catch (err) {
      if (typeof onReleaseArticle === 'function') {
        onReleaseArticle(chunk.length);
      }
      deliveryError = err;
      throw err;
    }
    for (const entry of chunk) {
      articlesDelivered += 1;
      if (entry.article.resolvedUrl) redirectsResolved += 1;
      if (entry.article.diffStatus === 'new') newArticlesCount += 1;
      else if (entry.article.diffStatus === 'seen') seenArticlesCount += 1;
      entry.acc.recordArticle(entry.article);
      if (stateStore.enabled) {
        stateStore.commit(entry.article.articleId);
      }
      if (typeof onAfterArticleDelivered === 'function') {
        onAfterArticleDelivered(1);
      }
    }
  }

  async function deliverArticle(article, acc) {
    if (shouldStop()) return false;

    if (opts.deduplicate && seenIds.has(article.articleId)) {
      duplicatesSkipped += 1;
      acc.recordDuplicate();
      return false;
    }

    const wasSeenBefore = stateStore.enabled ? stateStore.hasSeen(article.articleId) : false;
    if (stateStore.enabled) {
      article.diffStatus = wasSeenBefore ? 'seen' : 'new';
      if (opts.onlyNew && wasSeenBefore) {
        return false;
      }
    }

    const reservedCount = articlesDelivered + pendingBatch.length;
    if (reservedCount >= opts.maxArticles) return false;

    // Reserve quota slot BEFORE billing so concurrent requests cannot TOCTOU overshoot
    let reserved = false;
    if (typeof checkBeforeArticle === 'function') {
      try {
        checkBeforeArticle(1);
        reserved = true;
      } catch (err) {
        quotaError = err;
        return false;
      }
    }

    const releaseIfReserved = () => {
      if (reserved && typeof onReleaseArticle === 'function') {
        reserved = false;
        onReleaseArticle(1);
      }
    };

    const idx = ++articlesAttempted;
    if (billing) {
      const chargeResult = await billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1, {
        ...chargeMeta,
        idempotencyKey: `news-article:${runId}:${invocationNonce}:${idx}:${article.articleId}`,
      });

      if (chargeResult.failedClosed) {
        releaseIfReserved();
        billingFailedClosed = true;
        return false;
      }

      if (chargeResult.eventChargeLimitReached) {
        chargeLimitReached = true;
        // Preserve paid final article! Only abort without delivery if chargedCount === 0.
        if (chargeResult.chargedCount <= 0) {
          releaseIfReserved();
          return false;
        }
      } else if (billing.isFailClosed?.() && chargeResult.chargedCount <= 0) {
        releaseIfReserved();
        billingFailedClosed = true;
        return false;
      }
    }

    if (opts.deduplicate) seenIds.add(article.articleId);

    if (typeof onRecordBatch === 'function') {
      if (collectRecords) records.push(article);
      pendingBatch.push({ article, acc });
      reserved = false; // Handled on flush (or released if flush fails)
      if (pendingBatch.length >= Math.max(1, batchSize)) {
        await flushPendingBatch();
      }
      return true;
    }

    if (typeof onRecord === 'function') {
      try {
        await onRecord(article);
      } catch (err) {
        releaseIfReserved();
        deliveryError = err;
        throw err;
      }
    }

    if (collectRecords) {
      records.push(article);
    }

    articlesDelivered += 1;
    if (article.resolvedUrl) redirectsResolved += 1;
    if (article.diffStatus === 'new') newArticlesCount += 1;
    else if (article.diffStatus === 'seen') seenArticlesCount += 1;
    acc.recordArticle(article);

    // Commit state ID strictly AFTER billing AND delivery succeeded
    if (stateStore.enabled) {
      stateStore.commit(article.articleId);
    }

    // Convert reserved free-tier quota to consumed strictly AFTER billing AND delivery succeeded
    reserved = false;
    if (typeof onAfterArticleDelivered === 'function') {
      onAfterArticleDelivered(1);
    }

    return true;
  }

  function enqueueDelivery(article, acc) {
    const task = emissionQueue.then(() => deliverArticle(article, acc));
    emissionQueue = task.catch(() => {});
    return task;
  }

  await mapWithConcurrency(
    feeds,
    opts.maxConcurrency,
    async (feed, feedIndex) => {
      const acc = summaryAccumulators[feedIndex];
      if (shouldStop()) return;

      let parsed;
      try {
        log(
          `Fetching ${feed.feedType} feed: ${feed.query || feed.topic || 'TOP_HEADLINES'} (${opts.language}/${opts.country})`,
        );
        const xml = await httpClient.fetchRssXml(feed.feedUrl);
        parsed = parseGoogleNewsRss(xml, {
          query: feed.query,
          topic: feed.topic,
          language: opts.language,
          country: opts.country,
        });
        feedsSucceeded += 1;
      } catch (err) {
        feedsFailed += 1;
        const safeErr = redactInlineSecrets(err?.message || err);
        acc.setError(safeErr);
        log(`Feed error (${feed.query || feed.topic}): ${safeErr}`);
        return;
      }

      // Filter duplicates / onlyNew and cap to remaining maxArticles budget BEFORE redirect checks
      const remainingBudget = Math.max(0, opts.maxArticles - (articlesDelivered + pendingBatch.length));
      const preFiltered = [];
      const localSeen = new Set();
      for (const article of parsed) {
        if (preFiltered.length >= opts.maxArticlesPerQuery || preFiltered.length >= remainingBudget) {
          break;
        }
        if (opts.deduplicate && (seenIds.has(article.articleId) || localSeen.has(article.articleId))) {
          duplicatesSkipped += 1;
          acc.recordDuplicate();
          continue;
        }
        if (stateStore.enabled && opts.onlyNew && stateStore.hasSeen(article.articleId)) {
          continue;
        }
        if (opts.deduplicate) localSeen.add(article.articleId);
        preFiltered.push(article);
      }

      // Run opt-in redirect inspection OUTSIDE the serial billing/emission queue
      // Only count redirectsResolved when the article is actually delivered!
      if (opts.resolveRedirectUrl && preFiltered.length > 0 && !shouldStop()) {
        await mapWithConcurrency(
          preFiltered,
          RESOLVE_REDIRECT_CONCURRENCY,
          async (article) => {
            if (!article.googleNewsUrl || shouldStop()) return;
            article.resolvedUrl = await httpClient.resolveRedirectUrl(article.googleNewsUrl);
          },
          { shouldStop },
        );
      }

      // Delivery errors MUST propagate out — never caught into feedsFailed!
      let deliveredForFeed = 0;
      for (const article of preFiltered) {
        if (shouldStop() || deliveredForFeed >= opts.maxArticlesPerQuery) break;
        const delivered = await enqueueDelivery(article, acc);
        if (delivered) deliveredForFeed += 1;
      }
    },
    { shouldStop },
  );

  await emissionQueue;

  if (!deliveryError && pendingBatch.length > 0) {
    await flushPendingBatch().catch(() => {});
  }

  if (stateStore.enabled && !deliveryError) {
    await stateStore.flush();
  }

  if (deliveryError) {
    throw deliveryError;
  }

  if (quotaError && articlesDelivered === 0) {
    throw quotaError;
  }

  if (throwOnBillingFailClosed && billingFailedClosed && articlesDelivered === 0) {
    throw new PaymentRequiredError(
      'Unable to confirm Apify Pay-Per-Event billing; withholding unbilled articles.',
    );
  }

  const querySummaries = summaryAccumulators.map((acc) => acc.toSummary());
  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    language: opts.language,
    country: opts.country,
    ceid: opts.ceid,
    feedsRequested: feeds.length,
    feedsSucceeded,
    feedsFailed,
    articlesDelivered,
    newArticlesCount,
    seenArticlesCount,
    duplicatesSkipped,
    redirectsResolved,
    stateKey: stateStore.stateKey,
    onlyNew: opts.onlyNew,
    deduplicate: opts.deduplicate,
    resolveRedirectUrl: opts.resolveRedirectUrl,
    chargeLimitReached: chargeLimitReached || Boolean(billing?.isLimitReached?.()),
    billingFailedClosed,
    quotaExceeded: quotaError !== null,
    billingStats: billing ? billing.getStats() : null,
  };

  return {
    ...(collectRecords ? { articles: records } : {}),
    querySummaries,
    summary,
  };
}

/**
 * Convenience helper for single-query keyword search (used by MCP tool).
 */
export function searchGoogleNews(params, deps) {
  return runNewsBatch(
    {
      queries: [params.query],
      when: params.when,
      language: params.language,
      country: params.country,
      ceid: params.ceid,
      maxArticlesPerQuery: params.maxArticles ?? 20,
      maxArticles: params.maxArticles ?? 20,
      resolveRedirectUrl: Boolean(params.resolveRedirectUrl),
      stateKey: params.stateKey,
      onlyNew: Boolean(params.onlyNew),
      deduplicate: true,
    },
    deps,
  );
}

/**
 * Convenience helper for single-topic headlines (used by MCP tool).
 */
export function getGoogleNewsTopic(params, deps) {
  return runNewsBatch(
    {
      topics: params.topic ? [params.topic] : [],
      includeTopHeadlines: !params.topic,
      language: params.language,
      country: params.country,
      ceid: params.ceid,
      maxArticlesPerQuery: params.maxArticles ?? 20,
      maxArticles: params.maxArticles ?? 20,
      resolveRedirectUrl: Boolean(params.resolveRedirectUrl),
      stateKey: params.stateKey,
      onlyNew: Boolean(params.onlyNew),
      deduplicate: true,
    },
    deps,
  );
}
