import crypto from 'node:crypto';
import { MAX_STATE_IDS } from './config.js';
import { ValidationError } from './errors.js';

const STATE_KEY_PREFIX = 'STATE_';
const SAFE_KEY_RE = /[^a-zA-Z0-9._-]/g;
const RESERVED_KEYS = new Set(['RUN_SUMMARY', 'QUERY_SUMMARIES', 'INPUT']);

/**
 * Validate and collision-safely normalize a user-supplied `stateKey` into an Apify KV record key.
 * Rejects reserved KV store keys (`RUN_SUMMARY`, `QUERY_SUMMARIES`, `INPUT`).
 *
 * @param {unknown} rawKey
 * @returns {{ stateKey: string, recordKey: string } | null}
 */
export function normalizeStateKey(rawKey) {
  if (rawKey === null || rawKey === undefined) return null;
  const trimmed = String(rawKey).trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  if (RESERVED_KEYS.has(upper)) {
    throw new ValidationError(
      `stateKey "${trimmed}" is reserved. Choose a different key (reserved: ${[...RESERVED_KEYS].join(', ')}).`,
    );
  }

  const sanitizedPrefix = trimmed.replace(SAFE_KEY_RE, '_').slice(0, 64);
  if (RESERVED_KEYS.has(sanitizedPrefix.toUpperCase())) {
    throw new ValidationError(
      `stateKey "${trimmed}" conflicts with a reserved key. Choose a different key.`,
    );
  }

  // Append short SHA-256 hash of exact input so distinct inputs like "a/b" and "a_b" never collide
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
  return {
    stateKey: trimmed.slice(0, 120),
    recordKey: `${STATE_KEY_PREFIX}${sanitizedPrefix}_${hash}`,
  };
}

/**
 * Incremental breaking-news diff state store backed by an injectable KV adapter.
 *
 * Guarantees:
 *  - Only article IDs explicitly committed after successful delivery & billing
 *    are persisted on `flush()`.
 *  - Collision-safe hashed record keys, reserved keys rejected.
 *  - Maintains insertion order with a capped ring buffer (`maxIds`).
 */
export function createStateStore({ stateKey, kvStore, maxIds = MAX_STATE_IDS } = {}) {
  const normalized = normalizeStateKey(stateKey);
  const recordKey = normalized?.recordKey ?? null;
  const normalizedKey = normalized?.stateKey ?? null;
  const cap = Math.max(100, Math.floor(Number(maxIds) || MAX_STATE_IDS));

  const seenSet = new Set();
  const committedIds = [];
  let loaded = false;
  let dirty = false;

  async function load() {
    if (loaded || !recordKey || !kvStore) {
      loaded = true;
      return;
    }
    const existing = await kvStore.getValue(recordKey);
    const ids = Array.isArray(existing?.seenArticleIds) ? existing.seenArticleIds : [];
    for (const id of ids) {
      const s = String(id).trim();
      if (s && !seenSet.has(s)) {
        seenSet.add(s);
        committedIds.push(s);
      }
    }
    if (committedIds.length > cap) {
      const overflow = committedIds.splice(0, committedIds.length - cap);
      for (const old of overflow) seenSet.delete(old);
    }
    loaded = true;
  }

  function hasSeen(articleId) {
    if (!recordKey) return false;
    return seenSet.has(String(articleId));
  }

  /**
   * Commit an articleId ONLY after it has been successfully billed and persisted/delivered.
   * @param {string} articleId
   */
  function commit(articleId) {
    if (!recordKey) return;
    const id = String(articleId ?? '').trim();
    if (!id) return;
    if (seenSet.has(id)) return;
    seenSet.add(id);
    committedIds.push(id);
    dirty = true;
    if (committedIds.length > cap) {
      const dropped = committedIds.shift();
      if (dropped) seenSet.delete(dropped);
    }
  }

  async function flush() {
    if (!recordKey || !kvStore || !dirty) return false;
    await kvStore.setValue(recordKey, {
      stateKey: normalizedKey,
      updatedAt: new Date().toISOString(),
      count: committedIds.length,
      seenArticleIds: committedIds,
    });
    dirty = false;
    return true;
  }

  return {
    enabled: Boolean(recordKey),
    stateKey: normalizedKey,
    recordKey,
    load,
    hasSeen,
    commit,
    flush,
    getSeenCount: () => seenSet.size,
  };
}
