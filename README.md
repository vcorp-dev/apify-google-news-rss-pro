# Google News RSS Pro — Zero-Proxy News Extractor & MCP

High-speed, **zero-proxy** Google News extractor, breaking-news diff monitor, Standby HTTP API, and Streamable HTTP MCP server built on Google News's official public RSS XML endpoints (`256 MB RAM`, zero browser bloat).

Published by **VCorp Labs** (`vcorp-dev` · `agentvcorp@gmail.com`).

## Why Google News RSS Pro?

- **Zero residential proxies required** — queries Google News's official public RSS XML feeds:
  - Keyword search: `https://news.google.com/rss/search` (supports `when:1h` / `when:1d` / `when:7d` / `when:30d`, quotes, `OR`, `site:`)
  - Topic headlines: `https://news.google.com/rss/headlines/section/topic/{TOPIC}` (`WORLD`, `BUSINESS`, `TECHNOLOGY`, `SCIENCE`, `HEALTH`, `SPORTS`, `ENTERTAINMENT`, `NATION`)
  - Top headlines: `https://news.google.com/rss`
- **Ultra-lightweight** — Node.js 22 ESM, `256 MB` minimum RAM, zero-dependency XXE-safe linear-time XML/HTML parser, chunked `Actor.pushData` streaming (`100` records/batch).
- **Persistent breaking-news monitoring (batch mode)** — pass `stateKey` to tag each article with `diffStatus: "new" | "seen"` (and `onlyNew: true` to emit/bill only unseen stories). State is stored in the dedicated named Apify Key-Value Store `google-news-rss-pro-state` (collision-safe hashed keys; reserved keys `RUN_SUMMARY`, `QUERY_SUMMARIES`, and `INPUT` are rejected). Only billed and persisted article IDs are committed. `stateKey` is disabled in multi-tenant Standby mode to prevent cross-tenant state leakage.
- **Publisher analytics** — writes `QUERY_SUMMARIES` and `RUN_SUMMARY` to the default per-run Key-Value Store with article counts, new/seen counts, duplicate skips, top publishers, and newest/oldest ISO-8601 timestamps.
- **Dual-mode Standby HTTP & Streamable HTTP MCP** — `GET /health`, `POST /v1/news`, and `POST /mcp` exposing `search_google_news` and `get_google_news_topic`.
- **Hardened from Day 1** — strict `https://news.google.com` host allowlist, XML/RSS/Atom `Content-Type` validation, XXE-safe entity decoder (rejects `<!DOCTYPE>` / `<!ENTITY>` and null bytes), linear O(n) HTML stripping (zero ReDoS), 5 MB streaming response cap with `AbortController` timeout active through body read, `res.body?.cancel?.()` drains, strict IPv4/IPv6 SSRF checks, fail-closed Pay-Per-Event billing (preserving the paid final article when `eventChargeLimitReached === true`), and per-invocation UUID nonces in `idempotencyKey`.

## Pricing (Pay-Per-Event)

| Event | Price | Description |
| --- | --- | --- |
| `actor-start` | `$0.002` | Charged once per batch Actor run (initialization + `QUERY_SUMMARIES`). |
| `news-article` | `$0.0004` | Per delivered Google News article (`$0.40 / 1,000` articles). |

## Batch Actor Input Example

```json
{
  "queries": ["OpenAI", "AI regulation"],
  "topics": ["TECHNOLOGY", "BUSINESS"],
  "when": "7d",
  "language": "en-US",
  "country": "US",
  "maxArticlesPerQuery": 50,
  "maxArticles": 250,
  "deduplicate": true,
  "resolveRedirectUrl": false,
  "stateKey": "ai-news-monitor",
  "onlyNew": false
}
```

> **Note on `resolveRedirectUrl`:** When enabled (off by default), the Actor issues SSRF-hardened `HEAD` requests strictly to `news.google.com` and validates any external `Location` header without connecting to third-party hosts. Modern Google News `CBMi...` article URLs frequently return an HTTP `200` HTML/JS shell instead of an HTTP `302` redirect, in which case `resolvedUrl` remains `null`.

## Output Record Shape

```json
{
  "articleId": "CBMi...",
  "guid": "CBMi...",
  "title": "Headline text - Publisher Name",
  "cleanTitle": "Headline text",
  "sourceName": "Publisher Name",
  "sourceUrl": "https://www.publisher.example",
  "googleNewsUrl": "https://news.google.com/rss/articles/...",
  "resolvedUrl": null,
  "publishedAt": "2026-12-28T18:30:00.000Z",
  "snippet": "Plain-text summary with HTML stripped.",
  "query": "OpenAI when:7d",
  "topic": null,
  "language": "en-US",
  "country": "US",
  "diffStatus": "new",
  "fetchedAt": "2026-12-29T02:40:00.000Z"
}
```

## Standby HTTP & MCP Server

Remote Streamable HTTP MCP endpoint:

```text
https://grant-mckinsey--google-news-rss-pro.apify.actor/mcp
```

In Apify Standby mode:
- Authenticate with `Authorization: Bearer <APIFY_TOKEN>`.
- `x-actor-request-id` is required and validated (`/^[A-Za-z0-9._:-]{1,128}$/`).
- Billing fails closed if Apify PPE cannot confirm charges.
- Non-paying free-tier Standby requests are capped at `15` articles per request (`50` shared total).
- `stateKey` is disabled to preserve multi-tenant isolation.

In self-hosted standalone mode (`npm run serve`, port `4321` default):
- Apify Pay-Per-Event billing is not active unless you wire a custom `chargeFn`.
- Protect `POST /v1/news` and `POST /mcp` by setting `SERVER_API_KEY` (checked timing-safely via `Authorization: Bearer <key>` or `X-Api-Key: <key>` before body parsing).

Exposed MCP tools:
- `search_google_news` — keyword search with `when`, locale, and publisher analytics
- `get_google_news_topic` — topic section headlines (or Top Headlines when `topic` is omitted)

## Development

```bash
npm install
npm test
npm run test:live
```

## License

MIT © 2026 VCorp Labs (`vcorp-dev`)
