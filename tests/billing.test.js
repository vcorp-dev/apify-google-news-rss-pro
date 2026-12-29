import assert from 'node:assert/strict';
import test from 'node:test';
import { PPE_EVENTS, createBillingController } from '../src/billing.js';

test('billing controller fails closed on missing chargeFn when failClosed=true', async () => {
  const billing = createBillingController({ failClosed: true });
  const r = await billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1);
  assert.equal(r.reason, 'no_charge_fn');
  assert.equal(r.failedClosed, true);
  assert.equal(r.chargedCount, 0);
});

test('billing controller rejects missing, non-numeric, or zero chargedCount as invalid_charge_result', async () => {
  const cases = [
    undefined,
    {},
    { chargedCount: '1', eventChargeLimitReached: false },
    { chargedCount: '0', eventChargeLimitReached: false },
    { chargedCount: 0.5, eventChargeLimitReached: false },
    { chargedCount: 1.5, eventChargeLimitReached: false },
    { chargedCount: NaN, eventChargeLimitReached: false },
    { chargedCount: -1, eventChargeLimitReached: false },
    { chargedCount: 0, eventChargeLimitReached: false },
  ];

  for (const mockResult of cases) {
    const billing = createBillingController({
      failClosed: true,
      chargeFn: async () => mockResult,
    });
    const r = await billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1);
    assert.equal(r.reason, 'invalid_charge_result', `unexpected reason for ${JSON.stringify(mockResult)}`);
    assert.equal(r.failedClosed, true);
    assert.equal(billing.isLimitReached(), false);
  }
});

test('billing controller does NOT latch on chargedCount === 0 when failClosed=false and limit not reached', async () => {
  let calls = 0;
  const billing = createBillingController({
    failClosed: false,
    chargeFn: async () => {
      calls += 1;
      return { chargedCount: 0, eventChargeLimitReached: false };
    },
  });

  const r1 = await billing.charge(PPE_EVENTS.ACTOR_START, 1);
  const r2 = await billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1);
  assert.equal(r1.eventChargeLimitReached, false);
  assert.equal(r1.failedClosed, undefined);
  assert.equal(r2.eventChargeLimitReached, false);
  assert.equal(billing.isLimitReached(), false);
  assert.equal(calls, 2);
});

test('billing controller preserves paid final article when chargedCount > 0 and eventChargeLimitReached === true', async () => {
  let calls = 0;
  const billing = createBillingController({
    failClosed: true,
    chargeFn: async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      if (calls === 2) {
        return { chargedCount: 1, eventChargeLimitReached: true };
      }
      return { chargedCount: 1, eventChargeLimitReached: false };
    },
  });

  const [r1, r2, r3] = await Promise.all([
    billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1, { idempotencyKey: 'k1' }),
    billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1, { idempotencyKey: 'k2' }),
    billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1, { idempotencyKey: 'k3' }),
  ]);

  assert.equal(calls, 2); // 3rd call never fired after latch
  assert.equal(r1.reason, 'charged');
  assert.equal(r1.chargedCount, 1);
  assert.equal(r2.eventChargeLimitReached, true);
  assert.equal(r2.chargedCount, 1); // PAID final article preserved!
  assert.equal(r3.reason, 'limit_reached');
  assert.equal(r3.chargedCount, 0);
  assert.equal(billing.isLimitReached(), true);
  assert.equal(billing.getTotalChargedEvents(), 2);
});

test('billing controller supports failClosed on charge errors in Standby and batch at-home', async () => {
  const billing = createBillingController({
    failClosed: true,
    chargeFn: async () => {
      throw new Error('billing API down');
    },
  });

  const res = await billing.charge(PPE_EVENTS.NEWS_ARTICLE, 1);
  assert.equal(res.reason, 'charge_error');
  assert.equal(res.failedClosed, true);
  assert.equal(billing.isLimitReached(), false);
});
