import { PPE_EVENTS } from './config.js';

export { PPE_EVENTS };

/**
 * Pay-Per-Event (PPE) billing controller for Apify Actor.
 *
 * Pricing:
 *  - actor-start:  $0.002 per run
 *  - news-article: $0.0004 per delivered article ($0.40 / 1,000 articles)
 *
 * Invariants:
 *  - Latch strictly when `eventChargeLimitReached === true`.
 *  - When `failClosed === true` (production Apify platform runs), missing `chargeFn`,
 *    thrown charge errors, or missing/non-numeric/zero `chargedCount` (without
 *    `eventChargeLimitReached === true`) return `failedClosed: true` so callers
 *    NEVER deliver unbilled records.
 *  - When `{ chargedCount: 1, eventChargeLimitReached: true }`, returns BOTH
 *    `chargedCount: 1` and `eventChargeLimitReached: true` so the caller delivers
 *    the paid final article and stops further delivery.
 *  - Serialized async queue guarantees concurrent workers never issue overlapping
 *    charge calls once the spending limit is reached.
 */
export function createBillingController(options = {}) {
  const chargeFn = options.chargeFn;
  const logWarn = options.logWarn || (() => {});
  const failClosed = Boolean(options.failClosed);
  let limitReached = false;
  let totalChargedEvents = 0;
  const chargedByEvent = {
    [PPE_EVENTS.ACTOR_START]: 0,
    [PPE_EVENTS.NEWS_ARTICLE]: 0,
  };
  let queue = Promise.resolve();

  async function executeCharge(eventName, count, meta) {
    if (limitReached) {
      return {
        chargedCount: 0,
        eventChargeLimitReached: true,
        reason: 'limit_reached',
      };
    }

    if (typeof chargeFn !== 'function') {
      return {
        chargedCount: 0,
        eventChargeLimitReached: false,
        reason: 'no_charge_fn',
        ...(failClosed ? { failedClosed: true } : {}),
      };
    }

    const chargeOpts = { eventName, count };
    if (meta?.requestId) chargeOpts.requestId = meta.requestId;
    if (meta?.idempotencyKey) chargeOpts.idempotencyKey = meta.idempotencyKey;

    try {
      const result = await chargeFn(chargeOpts);
      const isLimitReached = result?.eventChargeLimitReached === true;
      const hasValidChargedCount =
        typeof result?.chargedCount === 'number' &&
        Number.isInteger(result.chargedCount) &&
        result.chargedCount >= 0;
      const rawChargedCount = hasValidChargedCount ? result.chargedCount : 0;

      if (isLimitReached) {
        limitReached = true;
      }

      if (rawChargedCount > 0) {
        totalChargedEvents += rawChargedCount;
        chargedByEvent[eventName] = (chargedByEvent[eventName] || 0) + rawChargedCount;
        return {
          chargedCount: rawChargedCount,
          eventChargeLimitReached: isLimitReached,
          reason: isLimitReached ? 'limit_reached' : 'charged',
        };
      }

      if (isLimitReached) {
        return {
          chargedCount: 0,
          eventChargeLimitReached: true,
          reason: 'limit_reached',
        };
      }

      // Missing, non-numeric, negative, or zero chargedCount without eventChargeLimitReached
      return {
        chargedCount: 0,
        eventChargeLimitReached: false,
        reason: 'invalid_charge_result',
        ...(failClosed ? { failedClosed: true } : {}),
      };
    } catch (err) {
      const message = err?.message || String(err);
      logWarn(`PPE charge error for "${eventName}" (count=${count}): ${message}`);
      return {
        chargedCount: 0,
        eventChargeLimitReached: false,
        reason: 'charge_error',
        chargeError: message,
        ...(failClosed ? { failedClosed: true } : {}),
      };
    }
  }

  /**
   * Charge an Apify PPE event through the serialized billing queue.
   * @param {string} eventName
   * @param {number} [count=1]
   * @param {{ requestId?: string, idempotencyKey?: string }} [meta]
   */
  async function charge(eventName, count = 1, meta = {}) {
    if (!Number.isFinite(count) || count <= 0) {
      return {
        chargedCount: 0,
        eventChargeLimitReached: limitReached,
        reason: 'invalid_count',
      };
    }

    const next = queue.then(() => executeCharge(eventName, count, meta));
    queue = next.catch(() => {});
    return next;
  }

  return {
    charge,
    isLimitReached: () => limitReached,
    getTotalChargedEvents: () => totalChargedEvents,
    isFailClosed: () => failClosed,
    getStats: () => ({
      limitReached,
      totalChargedEvents,
      chargedByEvent: { ...chargedByEvent },
    }),
  };
}
