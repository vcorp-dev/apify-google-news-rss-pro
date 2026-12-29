import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SERVER_NAME, SERVER_VERSION, SUPPORTED_TOPICS } from './config.js';
import { getGoogleNewsTopic, searchGoogleNews } from './service.js';

export { SERVER_NAME, SERVER_VERSION };

/**
 * Create an MCP Server exposing Google News RSS Pro tools over Streamable HTTP.
 */
export function createMcpServer(options) {
  const {
    httpClient,
    billing,
    chargeMeta = {},
    maxArticles = 50,
    allowStateKey = true,
    onBeforeRequest,
    checkBeforeArticle,
    onAfterArticleDelivered,
    onReleaseArticle,
    kvStore = null,
  } = options;

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    'search_google_news',
    {
      title: 'Search Google News RSS',
      description:
        'Search Google News official public RSS feeds by keyword with optional recency window (when:1h/1d/7d/30d), locale (language/country/ceid), and publisher analytics.',
      inputSchema: {
        query: z.string().min(1).describe('Keyword search query (supports quotes, OR, site:, when:7d).'),
        when: z
          .string()
          .regex(/^(?:when:)?\d+[hdmy]$/i)
          .optional()
          .describe('Optional recency window appended if missing (e.g. "1h", "1d", "7d", "30d").'),
        language: z.string().min(2).max(10).optional().describe('Feed language hl (default "en-US").'),
        country: z.string().length(2).optional().describe('2-letter ISO country gl (default "US").'),
        ceid: z.string().optional().describe('Optional edition ID (e.g. "US:en").'),
        maxArticles: z
          .number()
          .int()
          .min(1)
          .max(maxArticles)
          .optional()
          .describe(`Maximum articles to return (default ${Math.min(15, maxArticles)}, max ${maxArticles}).`),
        resolveRedirectUrl: z
          .boolean()
          .optional()
          .describe('Opt-in SSRF-safe HEAD redirect inspection on news.google.com links (default false). Note: CBMi... links often return HTTP 200 HTML shells so resolvedUrl may remain null.'),
        ...(allowStateKey
          ? {
              stateKey: z.string().optional().describe('Optional KV stateKey for breaking-news diffing.'),
              onlyNew: z.boolean().optional().describe('Emit only unseen articles when stateKey is provided.'),
            }
          : {}),
      },
    },
    async (args) => {
      try {
        onBeforeRequest?.();
        const capped = Math.min(maxArticles, args.maxArticles ?? Math.min(15, maxArticles));
        const result = await searchGoogleNews(
          {
            ...args,
            maxArticles: capped,
          },
          {
            httpClient,
            billing,
            chargeMeta,
            collectRecords: true,
            allowStateKey,
            checkBeforeArticle,
            onAfterArticleDelivered,
            onReleaseArticle,
            kvStore,
          },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err?.message || 'Failed to search Google News.',
                code: err?.code || 'ERROR',
              }),
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    'get_google_news_topic',
    {
      title: 'Get Google News Topic Headlines',
      description:
        'Fetch official Google News RSS headlines for a topic section (WORLD, BUSINESS, TECHNOLOGY, SCIENCE, HEALTH, SPORTS, ENTERTAINMENT, NATION) or Top Headlines when omitted.',
      inputSchema: {
        topic: z
          .enum([...SUPPORTED_TOPICS])
          .optional()
          .describe('News section topic. Omit to fetch Top Headlines (/rss).'),
        language: z.string().min(2).max(10).optional().describe('Feed language hl (default "en-US").'),
        country: z.string().length(2).optional().describe('2-letter ISO country gl (default "US").'),
        ceid: z.string().optional().describe('Optional edition ID (e.g. "US:en").'),
        maxArticles: z
          .number()
          .int()
          .min(1)
          .max(maxArticles)
          .optional()
          .describe(`Maximum articles to return (default ${Math.min(15, maxArticles)}, max ${maxArticles}).`),
        resolveRedirectUrl: z
          .boolean()
          .optional()
          .describe('Opt-in SSRF-safe HEAD redirect inspection on news.google.com links (default false). Note: CBMi... links often return HTTP 200 HTML shells so resolvedUrl may remain null.'),
        ...(allowStateKey
          ? {
              stateKey: z.string().optional().describe('Optional KV stateKey for breaking-news diffing.'),
              onlyNew: z.boolean().optional().describe('Emit only unseen articles when stateKey is provided.'),
            }
          : {}),
      },
    },
    async (args) => {
      try {
        onBeforeRequest?.();
        const capped = Math.min(maxArticles, args.maxArticles ?? Math.min(15, maxArticles));
        const result = await getGoogleNewsTopic(
          {
            ...args,
            maxArticles: capped,
          },
          {
            httpClient,
            billing,
            chargeMeta,
            collectRecords: true,
            allowStateKey,
            checkBeforeArticle,
            onAfterArticleDelivered,
            onReleaseArticle,
            kvStore,
          },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: err?.message || 'Failed to fetch Google News topic.',
                code: err?.code || 'ERROR',
              }),
            },
          ],
        };
      }
    },
  );

  return server;
}
