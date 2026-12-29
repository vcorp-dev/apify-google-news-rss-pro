export const SERVER_NAME = 'google-news-rss-pro';
export const SERVER_VERSION = '1.0.0';

export const ALLOWED_RSS_HOST = 'news.google.com';
export const GOOGLE_NEWS_BASE_URL = 'https://news.google.com';

export const SUPPORTED_TOPICS = Object.freeze([
  'WORLD',
  'BUSINESS',
  'TECHNOLOGY',
  'SCIENCE',
  'HEALTH',
  'SPORTS',
  'ENTERTAINMENT',
  'NATION',
]);

export const DEFAULT_LANGUAGE = 'en-US';
export const DEFAULT_COUNTRY = 'US';
export const DEFAULT_PORT = 4321;
export const STATE_KV_STORE_NAME = 'google-news-rss-pro-state';
export const PUSH_DATA_BATCH_SIZE = 100;

export const MAX_QUERIES = 25;
export const MAX_TOPICS = SUPPORTED_TOPICS.length;
export const MAX_ARTICLES_PER_QUERY = 100;
export const MAX_ARTICLES_TOTAL = 1000;
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB streaming cap
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MB JSON request body cap
export const MAX_STATE_IDS = 10_000;
export const MAX_SNIPPET_LENGTH = 500;
export const MAX_RESOLVE_REDIRECT_HOPS = 5;
export const RESOLVE_REDIRECT_TIMEOUT_MS = 5_000;
export const RESOLVE_REDIRECT_CONCURRENCY = 3;

export const STANDBY_MAX_QUERIES = 5;
export const STANDBY_MAX_TOPICS = 4;
export const STANDBY_MAX_ARTICLES_PER_QUERY = 50;
export const STANDBY_MAX_ARTICLES = 150;
export const STANDBY_MAX_CONCURRENCY = 3;
export const STANDBY_FREE_TIER_CAP = 50;
export const STANDBY_FREE_TIER_MAX_PER_REQUEST = 15;

export const PPE_EVENTS = Object.freeze({
  ACTOR_START: 'actor-start',
  NEWS_ARTICLE: 'news-article',
});
