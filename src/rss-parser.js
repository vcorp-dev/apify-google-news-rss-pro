import crypto from 'node:crypto';
import { MAX_SNIPPET_LENGTH } from './config.js';
import { SecurityError } from './errors.js';
import { sanitizeExternalUrl } from './security.js';

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
});

const XXE_FORBIDDEN_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;
const CDATA_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const ITEM_RE = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g;

const BLOCK_BREAK_TAGS = new Set([
  'br',
  'p',
  'div',
  'li',
  'ol',
  'ul',
  'tr',
  'td',
  'th',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

/**
 * Reject XML payloads containing DTD / entity declarations (XXE & billion-laughs defense).
 * @param {string} xml
 */
export function assertSafeXml(xml) {
  if (typeof xml !== 'string') {
    throw new SecurityError('XML payload must be a string.');
  }
  if (XXE_FORBIDDEN_RE.test(xml)) {
    throw new SecurityError(
      'Blocked unsafe XML containing <!DOCTYPE> or <!ENTITY> declaration.',
      { reason: 'xxe_forbidden' },
    );
  }
}

/**
 * Single-pass XXE-safe XML/HTML entity decoder using `Object.hasOwn`.
 * Never recursively expands entities (immune to billion-laughs), rejects null bytes (`&#0;`),
 * rejects lone surrogates and out-of-range Unicode code points.
 *
 * When `allowAngleBrackets === false`, `&lt;`, `&gt;`, `&#60;`, `&#62;` (and hex equivalents)
 * are NOT decoded so a second decode pass on HTML snippets can never resurrect `<script>`.
 *
 * @param {string} input
 * @param {{ allowAngleBrackets?: boolean }} [options]
 * @returns {string}
 */
export function decodeXmlEntities(input, options = {}) {
  const allowAngles = options.allowAngleBrackets !== false;
  if (!input || typeof input !== 'string') return '';
  if (!input.includes('&')) return input.replaceAll('\0', '');

  return input
    .replace(ENTITY_RE, (match, token) => {
      if (token.startsWith('#x') || token.startsWith('#X')) {
        const codePoint = parseInt(token.slice(2), 16);
        if (
          Number.isInteger(codePoint) &&
          codePoint > 0 && // reject null byte &#x0;
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          if (!allowAngles && (codePoint === 60 || codePoint === 62)) return match;
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      if (token.startsWith('#')) {
        const codePoint = parseInt(token.slice(1), 10);
        if (
          Number.isInteger(codePoint) &&
          codePoint > 0 && // reject null byte &#0;
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          if (!allowAngles && (codePoint === 60 || codePoint === 62)) return match;
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      const key = Object.hasOwn(NAMED_ENTITIES, token)
        ? token
        : Object.hasOwn(NAMED_ENTITIES, token.toLowerCase())
          ? token.toLowerCase()
          : null;
      if (!key) return match;
      if (!allowAngles && (key === 'lt' || key === 'gt')) return match;
      return NAMED_ENTITIES[key];
    })
    .replaceAll('\0', '');
}

/**
 * Unwrap CDATA sections and decode XML entities safely (single pass).
 * @param {string} raw
 * @returns {string}
 */
function extractTextContent(raw) {
  if (!raw) return '';
  let result = '';
  let lastIndex = 0;
  CDATA_RE.lastIndex = 0;
  let m;
  while ((m = CDATA_RE.exec(raw)) !== null) {
    result += decodeXmlEntities(raw.slice(lastIndex, m.index));
    result += m[1].replaceAll('\0', '');
    lastIndex = m.index + m[0].length;
  }
  result += decodeXmlEntities(raw.slice(lastIndex));
  return result.trim();
}

/**
 * Extract the raw inner content and attributes of the first matching XML tag.
 * @param {string} xml
 * @param {string} tagName
 * @returns {{ attrs: string, inner: string } | null}
 */
function extractTag(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = re.exec(xml);
  if (!match) return null;
  return { attrs: match[1] || '', inner: match[2] || '' };
}

/**
 * Extract an XML attribute value from a raw attribute string.
 * @param {string} attrs
 * @param {string} attrName
 * @returns {string | null}
 */
function extractAttr(attrs, attrName) {
  if (!attrs) return null;
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(attrs);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? '';
  return decodeXmlEntities(raw).trim() || null;
}

/**
 * Strictly linear O(n) single-pass HTML/comment/script/style stripper (zero ReDoS risk).
 * @param {string} input
 * @returns {string}
 */
export function stripHtmlLinear(input) {
  const len = input.length;
  const out = [];
  let lowerInput = null;
  let i = 0;

  while (i < len) {
    const ch = input[i];
    if (ch !== '<') {
      out.push(ch);
      i += 1;
      continue;
    }

    // HTML comment: <!-- ... -->
    if (input.startsWith('<!--', i)) {
      const endComment = input.indexOf('-->', i + 4);
      out.push(' ');
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // Check if this looks like a tag start (<letter, </letter, <!, <?)
    const nextCh = input[i + 1];
    if (!nextCh || !(/[a-zA-Z/!?]/.test(nextCh))) {
      out.push(ch);
      i += 1;
      continue;
    }

    // Scan to closing '>' linearly
    const gt = input.indexOf('>', i + 1);
    if (gt === -1) {
      // Unclosed tag: drop remainder cleanly in O(1)
      break;
    }

    // Extract tag name in linear slice
    let nameStart = i + 1;
    const isClosing = input[nameStart] === '/';
    if (isClosing) nameStart += 1;
    let nameEnd = nameStart;
    while (nameEnd < gt && /[a-zA-Z0-9-]/.test(input[nameEnd])) {
      nameEnd += 1;
    }
    const tagName = input.slice(nameStart, nameEnd).toLowerCase();

    // Skip <script>...</script> and <style>...</style> contents linearly
    if (!isClosing && (tagName === 'script' || tagName === 'style')) {
      if (lowerInput === null) lowerInput = input.toLowerCase();
      const closeMarker = `</${tagName}`;
      let searchFrom = gt + 1;
      let closeGt = -1;
      while (searchFrom < len) {
        const closeIdx = lowerInput.indexOf(closeMarker, searchFrom);
        if (closeIdx === -1) {
          closeGt = len;
          break;
        }
        const boundaryCh = input[closeIdx + closeMarker.length];
        if (!boundaryCh || boundaryCh === '>' || boundaryCh === '/' || /\s/.test(boundaryCh)) {
          const foundGt = input.indexOf('>', closeIdx + closeMarker.length);
          closeGt = foundGt === -1 ? len : foundGt + 1;
          break;
        }
        // False prefix match like </scriptfoo>; advance linearly
        searchFrom = closeIdx + closeMarker.length;
      }
      out.push(' ');
      i = closeGt === -1 ? len : closeGt;
      continue;
    }

    if (BLOCK_BREAK_TAGS.has(tagName)) {
      out.push(' ');
    }
    i = gt + 1;
  }

  return out.join('');
}

/**
 * Strip HTML tags from an RSS description string in strictly O(n) time
 * and normalize whitespace for a clean plain-text snippet.
 * Never double-decodes `<` / `>` entities so `<script>` cannot be resurrected.
 * @param {string} rawDescription
 * @param {number} [maxLength=MAX_SNIPPET_LENGTH]
 * @returns {string}
 */
export function stripHtmlToSnippet(rawDescription, maxLength = MAX_SNIPPET_LENGTH) {
  if (!rawDescription) return '';
  const decoded = extractTextContent(rawDescription);
  if (!decoded) return '';

  const stripped = stripHtmlLinear(decoded);
  const cleaned = decodeXmlEntities(stripped, { allowAngleBrackets: false })
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/**
 * Strip trailing ` - Publisher Name` suffix from a Google News headline.
 * @param {string} title
 * @param {string | null} sourceName
 * @returns {{ cleanTitle: string, inferredSource: string | null }}
 */
export function splitTitleAndSource(title, sourceName = null) {
  const rawTitle = String(title || '').trim();
  if (!rawTitle) return { cleanTitle: '', inferredSource: null };

  if (sourceName) {
    const suffix = ` - ${sourceName}`;
    if (rawTitle.endsWith(suffix) && rawTitle.length > suffix.length) {
      return {
        cleanTitle: rawTitle.slice(0, -suffix.length).trim(),
        inferredSource: sourceName,
      };
    }
    const lowerTitle = rawTitle.toLowerCase();
    const lowerSuffix = suffix.toLowerCase();
    if (lowerTitle.endsWith(lowerSuffix) && rawTitle.length > suffix.length) {
      return {
        cleanTitle: rawTitle.slice(0, -suffix.length).trim(),
        inferredSource: sourceName,
      };
    }
  }

  const sepIdx = rawTitle.lastIndexOf(' - ');
  if (sepIdx > 0 && sepIdx < rawTitle.length - 3) {
    const candidateHeadline = rawTitle.slice(0, sepIdx).trim();
    const candidateSource = rawTitle.slice(sepIdx + 3).trim();
    if (candidateHeadline && candidateSource && candidateSource.length <= 80) {
      return {
        cleanTitle: candidateHeadline,
        inferredSource: sourceName || candidateSource,
      };
    }
  }

  return {
    cleanTitle: rawTitle,
    inferredSource: sourceName || null,
  };
}

/**
 * Parse an RFC-2822 / ISO date string into an ISO-8601 UTC string, or null if invalid.
 * @param {string | null | undefined} rawDate
 * @returns {string | null}
 */
export function parsePubDateIso(rawDate) {
  if (!rawDate) return null;
  const trimmed = String(rawDate).trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * Build a stable deterministic article ID when `<guid>` is absent.
 */
function buildArticleId(item) {
  if (item.guid && item.guid.trim()) {
    return item.guid.trim();
  }
  const basis =
    item.googleNewsUrl || `${item.title || ''}|${item.sourceName || ''}|${item.publishedAt || ''}`;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

/**
 * Parse a Google News RSS XML document into normalized article records.
 * XXE-safe zero-dep parser: strictly rejects `<!DOCTYPE>` and `<!ENTITY>`.
 */
export function parseGoogleNewsRss(xml, context = {}) {
  assertSafeXml(xml);

  const fetchedAt = context.fetchedAt || new Date().toISOString();
  const query = context.query ?? null;
  const topic = context.topic ?? null;
  const language = context.language || 'en-US';
  const country = context.country || 'US';

  const items = [];
  ITEM_RE.lastIndex = 0;
  let match;

  while ((match = ITEM_RE.exec(xml)) !== null) {
    const body = match[1];
    const titleTag = extractTag(body, 'title');
    const linkTag = extractTag(body, 'link');
    const guidTag = extractTag(body, 'guid');
    const pubDateTag = extractTag(body, 'pubDate');
    const descriptionTag = extractTag(body, 'description');
    const sourceTag = extractTag(body, 'source');

    const title = titleTag ? extractTextContent(titleTag.inner) : '';
    const googleNewsUrl = linkTag ? sanitizeExternalUrl(extractTextContent(linkTag.inner)) : null;
    const rawGuid = guidTag ? extractTextContent(guidTag.inner) : null;
    const publishedAt = pubDateTag ? parsePubDateIso(extractTextContent(pubDateTag.inner)) : null;
    const snippet = descriptionTag ? stripHtmlToSnippet(descriptionTag.inner) : '';
    const explicitSourceName = sourceTag ? extractTextContent(sourceTag.inner) || null : null;
    const sourceUrl = sourceTag ? sanitizeExternalUrl(extractAttr(sourceTag.attrs, 'url')) : null;

    const { cleanTitle, inferredSource } = splitTitleAndSource(title, explicitSourceName);
    const sourceName = explicitSourceName || inferredSource || null;

    if (!title && !googleNewsUrl) continue;

    const articleId = buildArticleId({
      guid: rawGuid,
      googleNewsUrl,
      title,
      sourceName,
      publishedAt,
    });
    const guid = rawGuid || articleId;

    items.push({
      articleId,
      guid,
      title,
      cleanTitle,
      sourceName,
      sourceUrl,
      googleNewsUrl,
      resolvedUrl: null,
      publishedAt,
      snippet,
      query,
      topic,
      language,
      country,
      diffStatus: null,
      fetchedAt,
    });
  }

  return items;
}

/**
 * Accumulator for per-query/per-topic analytics stored in `QUERY_SUMMARIES` (O(unique publishers) RAM).
 */
export function createQuerySummaryAccumulator({ feedType, query = null, topic = null, feedUrl = null }) {
  let articleCount = 0;
  let newCount = 0;
  let seenCount = 0;
  let duplicatesSkipped = 0;
  let newestMs = null;
  let oldestMs = null;
  let error = null;
  const publisherCounts = new Map();

  return {
    recordArticle(article) {
      articleCount += 1;
      if (article.diffStatus === 'new') newCount += 1;
      else if (article.diffStatus === 'seen') seenCount += 1;

      const pubName = article.sourceName || 'Unknown';
      publisherCounts.set(pubName, (publisherCounts.get(pubName) || 0) + 1);

      if (article.publishedAt) {
        const ms = Date.parse(article.publishedAt);
        if (Number.isFinite(ms)) {
          if (newestMs === null || ms > newestMs) newestMs = ms;
          if (oldestMs === null || ms < oldestMs) oldestMs = ms;
        }
      }
    },
    recordDuplicate() {
      duplicatesSkipped += 1;
    },
    setError(message) {
      error = message;
    },
    toSummary() {
      const topPublishers = [...publisherCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 10)
        .map(([name, count]) => ({ name, count }));

      return {
        feedType,
        query,
        topic,
        feedUrl,
        articleCount,
        newCount,
        seenCount,
        duplicatesSkipped,
        topPublishers,
        newestPublishedAt: newestMs !== null ? new Date(newestMs).toISOString() : null,
        oldestPublishedAt: oldestMs !== null ? new Date(oldestMs).toISOString() : null,
        ...(error ? { error } : {}),
      };
    },
  };
}
