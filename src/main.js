import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { PPE_EVENTS, createBillingController } from './billing.js';
import { DEFAULT_PORT, PUSH_DATA_BATCH_SIZE, SERVER_NAME, STATE_KV_STORE_NAME } from './config.js';
import { PoliteHttpClient } from './http-client.js';
import { createHttpServer } from './http-server.js';
import { redactInlineSecrets } from './security.js';
import { normalizeOptions, runNewsBatch } from './service.js';

function createKvAdapter(store) {
  return {
    getValue: (key) => store.getValue(key),
    setValue: (key, val) => store.setValue(key, val),
  };
}

function buildBaselineRunSummary(opts, overrides = {}) {
  const now = new Date().toISOString();
  return {
    startedAt: now,
    finishedAt: now,
    language: opts?.language ?? 'en-US',
    country: opts?.country ?? 'US',
    ceid: opts?.ceid ?? 'US:en',
    feedsRequested: 0,
    feedsSucceeded: 0,
    feedsFailed: 0,
    articlesDelivered: 0,
    newArticlesCount: 0,
    seenArticlesCount: 0,
    duplicatesSkipped: 0,
    redirectsResolved: 0,
    stateKey: opts?.stateKey ?? null,
    onlyNew: Boolean(opts?.onlyNew),
    deduplicate: opts?.deduplicate !== false,
    resolveRedirectUrl: Boolean(opts?.resolveRedirectUrl),
    chargeLimitReached: false,
    billingFailedClosed: false,
    quotaExceeded: false,
    billingStats: null,
    ...overrides,
  };
}

export async function main() {
  await Actor.init();

  try {
    // Dual-Mode: Apify Standby HTTP + Streamable HTTP MCP
    if (process.env.APIFY_META_ORIGIN === 'STANDBY') {
      const port = Number(
        process.env.ACTOR_WEB_SERVER_PORT ||
          process.env.ACTOR_STANDBY_PORT ||
          process.env.PORT ||
          DEFAULT_PORT,
      );
      const server = createHttpServer({
        isStandby: true,
        isAtHome: Actor.isAtHome(),
        failClosed: Actor.isAtHome(),
        env: process.env,
        kvStore: null, // Multi-tenant Standby MUST NOT share a global KV store
        chargeFn: (opts) => Actor.charge(opts),
        logWarn: (msg) => log.warning(redactInlineSecrets(msg)),
        logError: (msg) => log.error(redactInlineSecrets(msg)),
      });

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', resolve);
      });
      log.info(
        `${SERVER_NAME} Standby HTTP/MCP server listening on port ${port} (GET /health, POST /v1/news, POST /mcp)`,
      );
      return;
    }

    // Batch Apify Actor mode
    const input = (await Actor.getInput()) ?? {};
    // Validate input (including reserved stateKeys!) BEFORE charging actor-start
    const normalizedOpts = normalizeOptions(input, { allowStateKey: true });

    const failClosed = Actor.isAtHome();
    const billing = createBillingController({
      chargeFn: (opts) => Actor.charge(opts),
      failClosed,
      logWarn: (msg) => log.warning(redactInlineSecrets(msg)),
    });

    const startCharge = await billing.charge(PPE_EVENTS.ACTOR_START, 1, {
      idempotencyKey: `actor-start:${process.env.APIFY_ACTOR_RUN_ID || 'local'}:${crypto.randomUUID()}`,
    });

    if (startCharge.failedClosed) {
      log.error('Pay-Per-Event billing could not be confirmed on actor-start; failing closed.');
      await Actor.setValue('QUERY_SUMMARIES', []);
      await Actor.setValue(
        'RUN_SUMMARY',
        buildBaselineRunSummary(normalizedOpts, {
          billingFailedClosed: true,
          billingStats: billing.getStats(),
        }),
      );
      await Actor.exit({ exitCode: 1 });
      return;
    }

    if (startCharge.eventChargeLimitReached) {
      log.warning('Pay-Per-Event spending limit reached on actor-start; aborting cleanly.');
      await Actor.setValue('QUERY_SUMMARIES', []);
      await Actor.setValue(
        'RUN_SUMMARY',
        buildBaselineRunSummary(normalizedOpts, {
          chargeLimitReached: true,
          billingStats: billing.getStats(),
        }),
      );
      await Actor.exit();
      return;
    }

    // Open dedicated persistent named KV store ONLY for batch-mode stateKey
    const stateKvStore = normalizedOpts.stateKey
      ? createKvAdapter(await Actor.openKeyValueStore(STATE_KV_STORE_NAME))
      : null;

    const httpClient = new PoliteHttpClient({
      requestDelayMs: Number(input.requestDelayMs ?? 150),
      maxRetries: 3,
      timeoutMs: 15_000,
    });

    const { querySummaries, summary } = await runNewsBatch(input, {
      httpClient,
      billing,
      collectRecords: false, // Stream in chunks to Dataset to stay well under 256 MB RAM
      batchSize: PUSH_DATA_BATCH_SIZE,
      onRecordBatch: (batch) => Actor.pushData(batch),
      throwOnBillingFailClosed: false, // Persist QUERY_SUMMARIES & RUN_SUMMARY before exiting 1
      kvStore: stateKvStore,
      allowStateKey: true,
      log: (msg) => log.info(msg),
    });

    await Actor.setValue('QUERY_SUMMARIES', querySummaries);
    await Actor.setValue('RUN_SUMMARY', summary);

    if (summary.billingFailedClosed) {
      log.error('Run halted early due to fail-closed PPE billing error.');
      await Actor.exit({ exitCode: 1 });
      return;
    }

    log.info('Google News RSS Pro batch run complete', {
      feedsRequested: summary.feedsRequested,
      feedsSucceeded: summary.feedsSucceeded,
      articlesDelivered: summary.articlesDelivered,
      duplicatesSkipped: summary.duplicatesSkipped,
      chargeLimitReached: summary.chargeLimitReached,
    });

    await Actor.exit();
  } catch (err) {
    const safeMsg = redactInlineSecrets(err?.message || err);
    log.error(`Actor failed: ${safeMsg}`);
    await Actor.fail(safeMsg || 'Actor execution failed');
  }
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  main();
}
