#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createBillingController } from './billing.js';
import {
  DEFAULT_PORT,
  MAX_REQUEST_BODY_BYTES,
  SERVER_NAME,
  SERVER_VERSION,
  STANDBY_FREE_TIER_CAP,
  STANDBY_FREE_TIER_MAX_PER_REQUEST,
  STANDBY_MAX_ARTICLES,
  STANDBY_MAX_ARTICLES_PER_QUERY,
  STANDBY_MAX_CONCURRENCY,
  STANDBY_MAX_QUERIES,
  STANDBY_MAX_TOPICS,
} from './config.js';
import {
  AuthError,
  GoogleNewsError,
  PayloadTooLargeError,
  PaymentRequiredError,
  ValidationError,
} from './errors.js';
import { PoliteHttpClient } from './http-client.js';
import { createMcpServer } from './mcp-server.js';
import { redactInlineSecrets, validateActorRequestId } from './security.js';
import { runNewsBatch } from './service.js';

const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, Mcp-Session-Id',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
});

function finiteEnvNumber(val, fallback, min = 0) {
  const n = Number(val);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseRequestUrl(req) {
  const rawPath = req.url || '/';
  try {
    const rawHost =
      typeof req.headers.host === 'string' && req.headers.host.trim()
        ? req.headers.host.trim()
        : 'localhost';
    return new URL(rawPath, `http://${rawHost}`);
  } catch {
    return new URL(rawPath, 'http://localhost');
  }
}

function extractPresentedApiKey(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return undefined;
}

function headerStr(req, name) {
  const val = req.headers[name];
  if (typeof val === 'string' && val.trim()) return val.trim();
  return undefined;
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;

  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid JSON in request body.');
  }
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...CORS_HEADERS,
  });
  res.end(body);
}

/**
 * Dual-mode Standby HTTP + Streamable HTTP MCP server.
 *
 * Security invariants:
 *  - `x-apify-container-server-readiness-probe` is ONLY honored on `GET /` and `GET /health`.
 *  - Standalone `SERVER_API_KEY` is enforced BEFORE body parsing on all POST routes.
 *  - In production Apify Standby (`isStandby && isAtHome`), `x-actor-request-id` MUST be
 *    present and match `/^[A-Za-z0-9._:-]{1,128}$/` (else HTTP 400 pre-work).
 *  - Multi-tenant Standby disables `stateKey` (no shared cross-tenant KV store).
 *  - Free-tier Standby quota uses a conservative shared bucket, checked before billing and
 *    consumed strictly AFTER billing & delivery succeed.
 *  - `res.headersSent` / `res.writableEnded` guarded on every response/error path.
 */
export function createHttpServer(options = {}) {
  const env = options.env || process.env;
  const isStandby = options.isStandby ?? env.APIFY_META_ORIGIN === 'STANDBY';
  const isAtHome = options.isAtHome ?? env.APIFY_IS_AT_HOME === '1';
  const failClosed = options.failClosed ?? (isStandby && isAtHome);
  const serverApiKey = options.serverApiKey ?? env.SERVER_API_KEY;
  const freeTierCap = finiteEnvNumber(options.freeTierCap, STANDBY_FREE_TIER_CAP, 1);
  const freeTierMaxPerReq = finiteEnvNumber(
    options.freeTierMaxPerRequest,
    STANDBY_FREE_TIER_MAX_PER_REQUEST,
    1,
  );
  const logWarn = options.logWarn || (() => {});
  const logError = options.logError || (() => {});
  // Multi-tenant Standby MUST NOT share a global KV store across tenants
  const allowStateKey = !isStandby;
  const kvStore = allowStateKey ? options.kvStore || null : null;

  const sharedBilling = createBillingController({
    chargeFn: options.chargeFn,
    failClosed,
    logWarn,
  });

  const httpClient =
    options.httpClient ||
    new PoliteHttpClient({
      requestDelayMs: finiteEnvNumber(env.REQUEST_DELAY_MS, 150, 0),
      maxRetries: Math.min(5, Math.floor(finiteEnvNumber(env.MAX_RETRIES, 3, 0))),
      timeoutMs: Math.min(60_000, finiteEnvNumber(env.REQUEST_TIMEOUT_MS, 15_000, 1000)),
    });

  // Conservative shared free-tier counter with atomic in-flight reservation (prevents TOCTOU overshoot)
  const state = {
    sharedFreeTierUsed: 0,
    sharedFreeTierReserved: 0,
  };

  function isPayingRun() {
    return env.APIFY_USER_IS_PAYING === 'true';
  }

  function effectiveMaxArticlesPerRequest() {
    if (!isStandby) return STANDBY_MAX_ARTICLES;
    return isPayingRun()
      ? STANDBY_MAX_ARTICLES
      : Math.min(freeTierMaxPerReq, freeTierCap);
  }

  function reserveFreeTierQuota(units = 1) {
    if (!isStandby || isPayingRun()) return;
    if (state.sharedFreeTierUsed + state.sharedFreeTierReserved + units > freeTierCap) {
      throw new PaymentRequiredError(
        `Free-tier Standby demo limit (${freeTierCap} articles) reached. Upgrade to a paid Apify plan.`,
        { limit: freeTierCap, used: state.sharedFreeTierUsed },
      );
    }
    state.sharedFreeTierReserved += units;
  }

  function releaseFreeTierQuota(units = 1) {
    if (!isStandby || isPayingRun()) return;
    state.sharedFreeTierReserved = Math.max(0, state.sharedFreeTierReserved - units);
  }

  function consumeFreeTierQuota(units = 1) {
    if (!isStandby || isPayingRun()) return;
    state.sharedFreeTierReserved = Math.max(0, state.sharedFreeTierReserved - units);
    state.sharedFreeTierUsed += units;
  }

  function extractAndValidateRequestId(req) {
    const raw = headerStr(req, 'x-actor-request-id');
    if (raw !== undefined) {
      const valid = validateActorRequestId(raw);
      if (!valid) {
        throw new ValidationError('Invalid x-actor-request-id header format.');
      }
      return valid;
    }
    if (isStandby && isAtHome) {
      throw new ValidationError('Missing required x-actor-request-id header in Apify Standby mode.');
    }
    return undefined;
  }

  function getRequestBilling(requestId) {
    if (requestId) {
      return createBillingController({
        chargeFn: options.chargeFn,
        failClosed,
        logWarn,
      });
    }
    return sharedBilling;
  }

  function checkAccess(req, { billing }) {
    if (!isStandby && serverApiKey) {
      const presented = extractPresentedApiKey(req);
      if (!presented || !timingSafeEqualStr(presented, serverApiKey)) {
        throw new AuthError('Invalid or missing API key.');
      }
    }

    if (isStandby && billing.isLimitReached()) {
      throw new PaymentRequiredError(
        'Apify Actor charge limit reached. Increase maxTotalChargeUsd to continue.',
      );
    }

    if (isStandby && !isPayingRun() && state.sharedFreeTierUsed >= freeTierCap) {
      throw new PaymentRequiredError(
        `Free-tier Standby demo limit (${freeTierCap} articles) reached. Upgrade to a paid Apify plan.`,
        { limit: freeTierCap },
      );
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = parseRequestUrl(req);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      // Readiness probe is ONLY honored on GET / and GET /health
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        if (headerStr(req, 'x-apify-container-server-readiness-probe')) {
          sendJson(res, 200, { status: 'ok', probe: true });
          return;
        }
        sendJson(res, 200, {
          status: 'ok',
          service: SERVER_NAME,
          version: SERVER_VERSION,
          endpoints: {
            health: '/health',
            news: 'POST /v1/news',
            mcp: 'POST /mcp',
          },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/news') {
        const requestId = extractAndValidateRequestId(req);
        const billing = getRequestBilling(requestId);
        const chargeMeta = requestId ? { requestId } : {};

        // Auth & charge-limit gate BEFORE body parsing (never bypassed by readiness probe)
        checkAccess(req, { billing });

        const body = (await readJsonBody(req)) || {};
        if (isStandby) {
          const queryCount =
            Array.isArray(body.queries) ? body.queries.length : body.query ? 1 : 0;
          const topicCount =
            Array.isArray(body.topics) ? body.topics.length : body.topic ? 1 : 0;
          if (queryCount > STANDBY_MAX_QUERIES) {
            throw new ValidationError(
              `Standby requests accept at most ${STANDBY_MAX_QUERIES} queries per call.`,
            );
          }
          if (topicCount > STANDBY_MAX_TOPICS) {
            throw new ValidationError(
              `Standby requests accept at most ${STANDBY_MAX_TOPICS} topics per call.`,
            );
          }
        }

        const reqMaxArticles = effectiveMaxArticlesPerRequest();
        const effectiveBody = isStandby
          ? {
              ...body,
              maxArticlesPerQuery: Math.min(
                STANDBY_MAX_ARTICLES_PER_QUERY,
                reqMaxArticles,
                Number(body.maxArticlesPerQuery) || Math.min(20, reqMaxArticles),
              ),
              maxArticles: Math.min(
                reqMaxArticles,
                Number(body.maxArticles) || reqMaxArticles,
              ),
              maxConcurrency: Math.min(STANDBY_MAX_CONCURRENCY, Number(body.maxConcurrency) || 3),
              requestDelayMs: Math.min(500, Math.max(0, Number(body.requestDelayMs) || 150)),
            }
          : body;

        const result = await runNewsBatch(effectiveBody, {
          httpClient,
          billing,
          chargeMeta,
          collectRecords: true,
          allowStateKey,
          kvStore,
          checkBeforeArticle: (n) => reserveFreeTierQuota(n),
          onReleaseArticle: (n) => releaseFreeTierQuota(n),
          onAfterArticleDelivered: (n) => consumeFreeTierQuota(n),
        });

        sendJson(res, 200, result);
        return;
      }

      if (url.pathname === '/mcp') {
        for (const [k, v] of Object.entries(CORS_HEADERS)) {
          res.setHeader(k, v);
        }

        if (req.method === 'POST') {
          const requestId = extractAndValidateRequestId(req);
          const billing = getRequestBilling(requestId);
          const chargeMeta = requestId ? { requestId } : {};

          // Auth & charge-limit gate BEFORE body parsing, McpServer, or transport allocation
          checkAccess(req, { billing });

          const parsedBody = await readJsonBody(req);
          const mcpServer = createMcpServer({
            httpClient,
            billing,
            chargeMeta,
            maxArticles: Math.min(STANDBY_MAX_ARTICLES_PER_QUERY, effectiveMaxArticlesPerRequest()),
            allowStateKey,
            kvStore,
            onBeforeRequest: () => checkAccess(req, { billing }),
            checkBeforeArticle: (n) => reserveFreeTierQuota(n),
            onReleaseArticle: (n) => releaseFreeTierQuota(n),
            onAfterArticleDelivered: (n) => consumeFreeTierQuota(n),
          });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });

          res.on('close', () => {
            transport.close().catch(() => {});
            mcpServer.close().catch(() => {});
          });

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        sendJson(res, 405, {
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method not allowed. Use POST /mcp for stateless Streamable HTTP MCP requests.',
          },
          id: null,
        });
        return;
      }

      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          status: 404,
          message: `Route ${req.method} ${url.pathname} not found.`,
        },
      });
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof GoogleNewsError) {
        sendJson(res, err.statusCode, err.toJSON());
        return;
      }
      logError(`Unhandled HTTP error: ${redactInlineSecrets(err?.message || err)}`);
      sendJson(res, 500, {
        error: {
          code: 'INTERNAL_ERROR',
          status: 500,
          message: 'Internal server error.',
        },
      });
    }
  });

  return server;
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  const port = Number(
    process.env.ACTOR_WEB_SERVER_PORT ||
      process.env.ACTOR_STANDBY_PORT ||
      process.env.PORT ||
      DEFAULT_PORT,
  );
  const host = process.env.HOST || '0.0.0.0';
  const server = createHttpServer();
  server.listen(port, host, () => {
    process.stdout.write(
      `[${SERVER_NAME}] HTTP/MCP server listening on http://${host}:${port} (/health, POST /v1/news, POST /mcp)\n`,
    );
  });
}
