import dns from 'node:dns/promises';
import net from 'node:net';
import {
  ALLOWED_RSS_HOST,
  DEFAULT_COUNTRY,
  DEFAULT_LANGUAGE,
  GOOGLE_NEWS_BASE_URL,
  SUPPORTED_TOPICS,
} from './config.js';
import { SecurityError, ValidationError } from './errors.js';

const TOPIC_SET = new Set(SUPPORTED_TOPICS);
const WHEN_RE = /^\d+[hdmy]$/i;
const LANG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const CEID_RE = /^[A-Z]{2}:[a-z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Validate an Apify Standby `x-actor-request-id` header value.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function validateActorRequestId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!REQUEST_ID_RE.test(trimmed)) return null;
  return trimmed;
}

const SECRET_PATTERNS = [
  /apify_api_[A-Za-z0-9]+/gi,
  /(bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /([?&](?:token|api_?key|key|secret|password)=)[^&#\s]+/gi,
];

/**
 * Redact inline tokens, API keys, and credentials from log/error strings.
 * @param {unknown} input
 * @returns {string}
 */
export function redactInlineSecrets(input) {
  let out = String(input ?? '');
  out = out.replace(SECRET_PATTERNS[0], 'apify_api_[REDACTED]');
  out = out.replace(SECRET_PATTERNS[1], '$1[REDACTED]');
  out = out.replace(SECRET_PATTERNS[2], '$1[REDACTED]');
  return out;
}

/**
 * Redact query parameters that might contain secrets from a URL string.
 * @param {string} rawUrl
 * @returns {string}
 */
export function redactUrlSecrets(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    parsed.username = '';
    parsed.password = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(token|api_?key|key|secret|password|auth)$/i.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return redactInlineSecrets(rawUrl);
  }
}

/**
 * Strictly validate that an RSS fetch URL uses HTTPS and targets `news.google.com`.
 * Prevents SSRF via protocol downgrade, credentials, non-standard ports, or foreign hosts.
 * @param {string | URL} rawUrl
 * @returns {URL}
 */
export function assertSafeGoogleNewsUrl(rawUrl) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl));
  } catch {
    throw new SecurityError(`Invalid URL: ${redactInlineSecrets(rawUrl)}`);
  }

  if (parsed.protocol !== 'https:') {
    throw new SecurityError(`Blocked non-HTTPS protocol "${parsed.protocol}" for RSS fetch.`);
  }
  if (parsed.username || parsed.password) {
    throw new SecurityError('Blocked URL containing embedded credentials.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== ALLOWED_RSS_HOST) {
    throw new SecurityError(
      `Blocked disallowed RSS host "${hostname}". Only https://${ALLOWED_RSS_HOST} is permitted.`,
    );
  }
  if (parsed.port && parsed.port !== '443') {
    throw new SecurityError(`Blocked non-standard port "${parsed.port}".`);
  }
  return parsed;
}

/**
 * Validate a publisher or link URL found in RSS XML. Returns the normalized URL string or null.
 * Only allows http:/https: without embedded credentials.
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function sanitizeExternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Return true if an IPv4 address belongs to a private, loopback, link-local,
 * CGNAT, multicast, broadcast, or reserved range.
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Parse an IPv6 address (including compressed `::` and trailing dotted IPv4) into 8 16-bit hextets.
 * Returns null if invalid.
 * @param {string} rawIp
 * @returns {number[] | null}
 */
function parseIpv6Hextets(rawIp) {
  let ip = rawIp.toLowerCase().split('%')[0];
  if (!ip) return null;

  // Handle trailing dotted IPv4 (e.g. ::ffff:127.0.0.1, ::127.0.0.1, 64:ff9b::10.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblIdx = ip.indexOf('::');
  if (dblIdx !== -1 && ip.indexOf('::', dblIdx + 2) !== -1) {
    return null; // Multiple '::' not valid
  }

  let left = [];
  let right = [];
  if (dblIdx !== -1) {
    const leftStr = ip.slice(0, dblIdx);
    const rightStr = ip.slice(dblIdx + 2);
    left = leftStr ? leftStr.split(':') : [];
    right = rightStr ? rightStr.split(':') : [];
    const fill = 8 - (left.length + right.length);
    if (fill < 1) return null;
    const expanded = [...left, ...Array(fill).fill('0'), ...right];
    const nums = expanded.map((h) => parseInt(h, 16));
    if (nums.length !== 8 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
      return null;
    }
    return nums;
  }

  const parts = ip.split(':');
  if (parts.length !== 8) return null;
  const nums = parts.map((h) => parseInt(h, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  return nums;
}

/**
 * Convert two 16-bit hextets into a dotted IPv4 string.
 */
function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Return true if an IPv6 address is loopback, unspecified, link-local, site-local,
 * unique-local, multicast, discard, NAT64, 6to4, documentation, IPv4-compatible,
 * or IPv4-mapped (including expanded forms like `0:0:0:0:0:ffff:...`).
 * @param {string} rawIp
 * @returns {boolean}
 */
export function isPrivateOrReservedIpv6(rawIp) {
  const h = parseIpv6Hextets(rawIp);
  if (!h) return true;

  const isZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (isZeroPrefix5 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
    return true;
  }
  // ::/96 IPv4-compatible (deprecated, e.g. ::127.0.0.1)
  if (isZeroPrefix5 && h[5] === 0) {
    return true;
  }
  // ::ffff:0:0/96 IPv4-mapped (covers ::ffff:127.0.0.1 and 0:0:0:0:0:ffff:7f00:1)
  if (isZeroPrefix5 && h[5] === 0xffff) {
    return isPrivateOrReservedIpv4(hextetsToIpv4(h[6], h[7]));
  }
  // ::ffff:0:0:0/96 IPv4-translated (RFC 2765)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    return true;
  }
  // 100::/64 (discard-only)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
    return true;
  }
  // 2001::/32 (Teredo tunneling)
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    return true;
  }
  // 2001:db8::/32 (documentation)
  if (h[0] === 0x2001 && h[1] === 0x0db8) {
    return true;
  }
  // 2002::/16 (6to4 — embeds IPv4 in h[1], h[2])
  if (h[0] === 0x2002) {
    return true;
  }
  // fc00::/7 (ULA)
  if ((h[0] & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 (link-local)
  if ((h[0] & 0xffc0) === 0xfe80) {
    return true;
  }
  // fec0::/10 (deprecated site-local)
  if ((h[0] & 0xffc0) === 0xfec0) {
    return true;
  }
  // ff00::/8 (multicast)
  if ((h[0] & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

/**
 * Return true if an IP literal (IPv4 or IPv6) is non-public.
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateOrReservedIp(ip) {
  const cleaned = String(ip || '').trim().replace(/^\[|\]$/g, '');
  const family = net.isIP(cleaned);
  if (family === 4) return isPrivateOrReservedIpv4(cleaned);
  if (family === 6) return isPrivateOrReservedIpv6(cleaned);
  return true;
}

/**
 * Validate whether a hostname is structurally safe (not localhost / internal / private IP literal).
 * @param {string} rawHostname
 * @returns {boolean}
 */
export function isDisallowedHostname(rawHostname) {
  const host = String(rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    host === 'metadata' ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  if (net.isIP(host) !== 0) {
    return isPrivateOrReservedIp(host);
  }
  // Reject numeric/octal/hex obfuscated IPv4 literals (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  return false;
}

/**
 * SSRF-hardened check for a redirect target URL (used only when `resolveRedirectUrl: true`).
 * Validates scheme, credentials, hostname, IP literal, and DNS resolution records.
 * @param {string} rawUrl
 * @param {{ lookupFn?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string }>> }} [options]
 * @returns {Promise<URL>}
 */
export async function assertSafePublicRedirectUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new SecurityError('Invalid redirect URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SecurityError(`Blocked redirect protocol "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new SecurityError('Blocked redirect URL with embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isDisallowedHostname(host)) {
    throw new SecurityError(`Blocked disallowed redirect host "${host}".`);
  }

  // If hostname is a literal public IP, isDisallowedHostname already cleared it
  if (net.isIP(host) !== 0) {
    return parsed;
  }

  const lookupFn = options.lookupFn || ((h, opts) => dns.lookup(h, opts));
  let records;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    throw new SecurityError(`Could not safely resolve redirect host "${host}".`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SecurityError(`Redirect host "${host}" resolved to no addresses.`);
  }

  for (const rec of records) {
    if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
      throw new SecurityError(`Blocked redirect host "${host}" resolving to non-public IP.`);
    }
  }

  return parsed;
}

/**
 * Normalize locale parameters (`language`/`hl`, `country`/`gl`, `ceid`).
 * @param {{ language?: string, country?: string, ceid?: string }} [raw]
 */
export function normalizeLocale(raw = {}) {
  const language = String(raw.language || DEFAULT_LANGUAGE).trim();
  if (!LANG_RE.test(language)) {
    throw new ValidationError(
      `Invalid language (hl) code "${language}". Expected values like "en-US", "en-GB", "es-419", "fr".`,
    );
  }

  const country = String(raw.country || DEFAULT_COUNTRY).trim().toUpperCase();
  if (!COUNTRY_RE.test(country)) {
    throw new ValidationError(
      `Invalid country (gl) code "${country}". Expected a 2-letter ISO code like "US", "GB", "DE".`,
    );
  }

  let ceid;
  if (raw.ceid !== undefined && raw.ceid !== null && String(raw.ceid).trim() !== '') {
    ceid = String(raw.ceid).trim();
    if (!CEID_RE.test(ceid)) {
      throw new ValidationError(
        `Invalid ceid "${ceid}". Expected format like "US:en" or "GB:en".`,
      );
    }
  } else {
    const [rawBase, rawSub] = language.split('-');
    const baseLang = rawBase.toLowerCase();
    if (baseLang === 'zh') {
      const sub = (rawSub || '').toLowerCase();
      if (sub === 'hant' || sub === 'tw' || sub === 'hk' || country === 'TW' || country === 'HK') {
        ceid = `${country}:zh-Hant`;
      } else {
        ceid = `${country}:zh-Hans`;
      }
    } else {
      ceid = `${country}:${baseLang}`;
    }
  }

  return { language, country, ceid };
}

/**
 * Validate and normalize an optional `when` window (e.g. "1h", "1d", "7d", "30d").
 * @param {unknown} rawWhen
 * @returns {string | null}
 */
export function normalizeWhen(rawWhen) {
  if (rawWhen === undefined || rawWhen === null || String(rawWhen).trim() === '') return null;
  const cleaned = String(rawWhen).trim().replace(/^when:/i, '').toLowerCase();
  if (!WHEN_RE.test(cleaned)) {
    throw new ValidationError(
      `Invalid time window "${rawWhen}". Use formats like "1h", "1d", "7d", "30d", or "1y".`,
    );
  }
  return cleaned;
}

/**
 * Validate and normalize a Google News section topic.
 * @param {unknown} rawTopic
 * @returns {string}
 */
export function normalizeTopic(rawTopic) {
  const topic = String(rawTopic ?? '').trim().toUpperCase();
  if (!TOPIC_SET.has(topic)) {
    throw new ValidationError(
      `Unsupported topic "${rawTopic}". Supported topics: ${SUPPORTED_TOPICS.join(', ')}.`,
    );
  }
  return topic;
}

/**
 * Apply a default `when:` window to a query string if it doesn't already specify one.
 * @param {string} query
 * @param {string | null} defaultWhen
 * @returns {string}
 */
export function applyWhenToQuery(query, defaultWhen) {
  const trimmed = String(query ?? '').trim();
  if (!defaultWhen) return trimmed;
  if (/(?:^|\s)when:\S+/i.test(trimmed)) return trimmed;
  return `${trimmed} when:${defaultWhen}`;
}

/**
 * Build the official Google News RSS search URL.
 */
export function buildSearchRssUrl({ query, language, country, ceid, when = null }) {
  const locale = normalizeLocale({ language, country, ceid });
  const effectiveQuery = applyWhenToQuery(query, when);
  if (!effectiveQuery) {
    throw new ValidationError('Search query cannot be empty.');
  }
  const url = new URL('/rss/search', GOOGLE_NEWS_BASE_URL);
  url.searchParams.set('q', effectiveQuery);
  url.searchParams.set('hl', locale.language);
  url.searchParams.set('gl', locale.country);
  url.searchParams.set('ceid', locale.ceid);
  return assertSafeGoogleNewsUrl(url).toString();
}

/**
 * Build the official Google News RSS topic headlines URL.
 */
export function buildTopicRssUrl({ topic, language, country, ceid }) {
  const normalizedTopic = normalizeTopic(topic);
  const locale = normalizeLocale({ language, country, ceid });
  const url = new URL(`/rss/headlines/section/topic/${encodeURIComponent(normalizedTopic)}`, GOOGLE_NEWS_BASE_URL);
  url.searchParams.set('hl', locale.language);
  url.searchParams.set('gl', locale.country);
  url.searchParams.set('ceid', locale.ceid);
  return assertSafeGoogleNewsUrl(url).toString();
}

/**
 * Build the official Google News RSS top headlines URL (`/rss`).
 */
export function buildTopHeadlinesRssUrl({ language, country, ceid }) {
  const locale = normalizeLocale({ language, country, ceid });
  const url = new URL('/rss', GOOGLE_NEWS_BASE_URL);
  url.searchParams.set('hl', locale.language);
  url.searchParams.set('gl', locale.country);
  url.searchParams.set('ceid', locale.ceid);
  return assertSafeGoogleNewsUrl(url).toString();
}
