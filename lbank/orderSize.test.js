'use strict';

// Run: node --test lbank/orderSize.test.js
const test = require('node:test');
const assert = require('node:assert');
const { formatOrder } = require('./orderSize');
const { LbankV3 } = require('../shared/lbank_v3');

// The real V3 client with L1X's live market rules (qty step 0.01, price 0.0001).
function v3Client() {
  const c = new LbankV3({});
  const m = { id: 'l1x_usdt', symbol: 'L1X/USDT', priceStep: '0.0001', amountStep: '0.01', limits: { cost: { min: 1 }, amount: { min: 0.01 }, priceLimitPct: { buy: 50, sell: 50 } } };
  c.markets = { 'L1X/USDT': m };
  c.marketsById = { l1x_usdt: m };
  return c;
}

test('V3: amounts from the volume bot (4 decimals) go out at the 0.01 step', () => {
  const c = v3Client();
  for (const [amount, want] of [[2.5464, '2.54'], [4.1448, '4.14'], [3.3649, '3.36'], [3.7001, '3.70'], [3.5470, '3.54']]) {
    const o = formatOrder(c, 'L1X/USDT', amount, 7.0, {});
    assert.strictEqual(Number(o.amountStr), Number(want), `${amount} -> ${o.amountStr}`);
    assert.ok(/^\d+(\.\d{1,2})?$/.test(o.amountStr), `${o.amountStr} has more than 2 decimals`);
  }
});

test('V3: price keeps 4 decimals, usd is what will actually trade', () => {
  const o = formatOrder(v3Client(), 'L1X/USDT', 25 / 7.0015, 7.0015, {});
  assert.strictEqual(Number(o.priceStr), 7.0015);
  assert.strictEqual(Number(o.amountStr), 3.57);
  assert.ok(Math.abs(o.usd - 3.57 * 7.0015) < 1e-9);
});

test('V2-style client with 4-decimal precision: same strings as before', () => {
  const v2 = { amountToPrecision: (_p, a) => (Math.floor(a * 1e4) / 1e4).toFixed(4), priceToPrecision: (_p, p) => Number(p).toFixed(4) };
  const o = formatOrder(v2, 'L1X/USDT', 3.5420, 7.0015, {});
  assert.deepStrictEqual([o.amountStr, o.priceStr], ['3.5420', '7.0015']);
});

test('dry run, no client, or a client that throws: old 4-decimal strings', () => {
  const want = ['2.5464', '7.0000'];
  for (const bot of [null, {}, v3Client()]) {
    const o = formatOrder(bot, 'L1X/USDT', 2.5464, 7, { dryRun: true });
    assert.deepStrictEqual([o.amountStr, o.priceStr], want);
  }
  const throwing = { amountToPrecision: () => { throw new Error('markets not loaded'); }, priceToPrecision: () => { throw new Error('markets not loaded'); } };
  const o = formatOrder(throwing, 'L1X/USDT', 2.5464, 7, {});
  assert.deepStrictEqual([o.amountStr, o.priceStr], want);
});

test('an amount that rounds to 0 is refused (null), never sent', () => {
  assert.strictEqual(formatOrder(v3Client(), 'L1X/USDT', 0.004, 7, {}), null);
  assert.strictEqual(formatOrder(v3Client(), 'L1X/USDT', 0, 7, {}), null);
});
