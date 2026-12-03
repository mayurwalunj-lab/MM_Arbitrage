'use strict';

// Run: node --test scripts/lbank_v3_check.test.js
// The order tests run against a simulated exchange — nothing reaches LBank.
const test = require('node:test');
const assert = require('node:assert');
const { parseArgs, testOrderId, sizeFor, placeAndCancel, cancelAllCheck, fillTest, MAX_TEST_USD } = require('./lbank_v3_check');

const noSleep = async () => {};

// A tiny in-memory L1X/USDT exchange with the LbankV3 method names.
function fakeExchange({ bid = 6.97, ask = 7.03, usdt = 20, l1x = 5, echoCid = true, fills = true, cancelFails = 0, lookupFails = false } = {}) {
  const orders = new Map();
  let n = 0;
  let cancelFailsLeft = cancelFails;
  const bal = { USDT: { free: usdt, used: 0 }, L1X: { free: l1x, used: 0 } };
  const view = (o) => ({ ...o, remaining: o.amount - o.filled, clientOrderId: echoCid ? o.clientOrderId : undefined });
  const ex = {
    orders, bal,
    market: () => ({ id: 'l1x_usdt', priceStep: '0.0001', amountStep: '0.01', limits: { cost: { min: 1 }, amount: { min: 0.01 } } }),
    loadMarkets: async () => {},
    priceToPrecision: (_s, p) => Number(p).toFixed(4),
    amountToPrecision: (_s, a) => (Math.floor(Number(a) * 100 + 1e-9) / 100).toFixed(2),
    fetchOrderBook: async () => ({ bids: [[bid, 10]], asks: [[ask, 10]] }),
    fetchTicker: async () => ({ last: (bid + ask) / 2 }),
    fetchBalance: async () => ({ USDT: { ...bal.USDT }, L1X: { ...bal.L1X } }),
    createOrder: async (_s, type, side, amount, price, params) => {
      const id = `o${++n}`;
      const o = { id, side, type, price: Number(price), amount: Number(amount), filled: 0, status: 'open', clientOrderId: params.clientOrderId };
      const crosses = side === 'buy' ? o.price >= ask : o.price <= bid;
      if (crosses && fills) {
        o.filled = o.amount; o.status = 'closed';
        if (side === 'buy') { bal.USDT.free -= o.amount * o.price; bal.L1X.free += o.amount; }
        else { bal.L1X.free -= o.amount; bal.USDT.free += o.amount * o.price; }
      }
      orders.set(id, o);
      return { id, clientOrderId: params.clientOrderId };
    },
    fetchOpenOrders: async () => [...orders.values()].filter((o) => o.status === 'open').map(view),
    fetchOrder: async (id) => {
      if (lookupFails) throw new Error('lbank v3 /api/v3/order/user/his/detail 2020002: System busy');
      const o = orders.get(String(id)); if (!o) throw new Error('order not exists'); return view(o);
    },
    fetchOrdersByIds: async (ids) => ids.map((id) => orders.get(String(id))).filter(Boolean).map(view),
    cancelOrder: async (id) => {
      if (cancelFailsLeft > 0) { cancelFailsLeft--; throw new Error('request timed out'); }
      const o = orders.get(String(id)); if (o && o.status === 'open') o.status = 'canceled'; return { id };
    },
    cancelAllOrders: async () => {
      const open = [...orders.values()].filter((o) => o.status === 'open');
      for (const o of open) o.status = 'canceled';
      return open.map((o) => ({ id: o.id }));
    }
  };
  ex.openCount = () => [...orders.values()].filter((o) => o.status === 'open').length;
  return ex;
}

const collect = () => { const lines = []; const out = (m) => lines.push(m); out.lines = lines; return out; };

test('parseArgs: order tests only on the test account unless --live-account', () => {
  assert.strictEqual(parseArgs([]).bad, null);
  assert.strictEqual(parseArgs(['grid']).bad, null);
  assert.match(parseArgs(['grid', '--order-test']).bad, /--live-account/);
  assert.strictEqual(parseArgs(['grid', '--order-test', '--live-account']).bad, null);
  assert.match(parseArgs(['--order-test']).bad, /name the account/);
  assert.match(parseArgs(['test', '--order-test', '--side', 'up']).bad, /--side buy or --side sell/);
  assert.match(parseArgs(['nope']).bad, /unknown account/);
  const a = parseArgs(['test', '--fill-test', '--side=sell', '--yes']);
  assert.deepStrictEqual([a.account, a.fillTest, a.side, a.yes], ['test', true, 'sell', true]);
});

test('testOrderId: 36 characters, unique', () => {
  const a = testOrderId(); const b = testOrderId();
  assert.strictEqual(a.length, 36);
  assert.ok(a.startsWith('v3test_'));
  assert.notStrictEqual(a, b);
});

test('sizeFor: clears the $1 minimum, refuses more than the cap', () => {
  const ex = fakeExchange();
  const s = sizeFor(ex, 6.27, 1.2);
  assert.ok(s.cost >= 1.05 && s.cost <= 1.3, `cost ${s.cost}`);
  assert.strictEqual(s.amount, '0.20');
  assert.ok(sizeFor(ex, 6.27, 0.5).cost >= 1.05); // bumped up to the minimum
  assert.throws(() => sizeFor(ex, 6.27, MAX_TEST_USD + 1), /max \$3/);
});

test('order test: place 10% away, see it, look it up, cancel, verify — nothing left open', async () => {
  const ex = fakeExchange();
  const out = collect();
  assert.strictEqual(await placeAndCancel(ex, 'buy', out, { sleep: noSleep }), true, out.lines.join('\n'));
  assert.strictEqual(ex.openCount(), 0);
  const o = [...ex.orders.values()][0];
  assert.ok(Math.abs(o.price - 6.27) < 0.01, `price ${o.price}`); // 10% under the 6.97 bid
  assert.strictEqual(o.filled, 0);
  assert.ok(out.lines.some((l) => /✅ shows cancelled/.test(l)));
});

test('order test: sell side needs L1X and rests 10% above', async () => {
  const ex = fakeExchange();
  assert.strictEqual(await placeAndCancel(ex, 'sell', collect(), { sleep: noSleep }), true);
  assert.ok(Math.abs([...ex.orders.values()][0].price - 7.733) < 0.01);
  await assert.rejects(placeAndCancel(fakeExchange({ l1x: 0 }), 'sell', collect(), { sleep: noSleep }), /free L1X/);
  await assert.rejects(placeAndCancel(fakeExchange({ usdt: 0.5 }), 'buy', collect(), { sleep: noSleep }), /free USDT/);
});

test('order test: a custom id that does not come back is a failure (the grid relies on it)', async () => {
  const ex = fakeExchange({ echoCid: false });
  const out = collect();
  assert.strictEqual(await placeAndCancel(ex, 'buy', out, { sleep: noSleep }), false);
  assert.ok(out.lines.some((l) => /❌ shows in open orders.*custom id came back/.test(l)));
  assert.strictEqual(ex.openCount(), 0); // still cancelled
});

test('order test: if lookups fail, the test order is still cancelled', async () => {
  const ex = fakeExchange({ lookupFails: true });
  const out = collect();
  assert.strictEqual(await placeAndCancel(ex, 'buy', out, { sleep: noSleep }), false);
  assert.strictEqual(ex.openCount(), 0);
});

test('order test: a cancel that times out is retried in clean-up', async () => {
  const ex = fakeExchange({ cancelFails: 1 });
  const out = collect();
  assert.strictEqual(await placeAndCancel(ex, 'buy', out, { sleep: noSleep }), false);
  assert.strictEqual(ex.openCount(), 0);
  assert.ok(out.lines.some((l) => /🧹 cancelled test order/.test(l)));
});

test('cancel-all check: second order cleared by cancel-all', async () => {
  const ex = fakeExchange();
  assert.strictEqual(await cancelAllCheck(ex, 'buy', collect(), { sleep: noSleep }), true);
  assert.strictEqual(ex.openCount(), 0);
});

test('fill test: buy at the ask fills, fill check says FILLED, balance moves', async () => {
  const ex = fakeExchange();
  const out = collect();
  assert.strictEqual(await fillTest(ex, 'buy', out, { sleep: noSleep }), true, out.lines.join('\n'));
  const o = [...ex.orders.values()][0];
  assert.strictEqual(o.status, 'closed');
  assert.strictEqual(o.price, 7.03);
  assert.ok(ex.bal.L1X.free > 5);
  assert.ok(out.lines.some((l) => /✅ LBank reports it filled.*filled 0.18/.test(l)), out.lines.join('\n'));
});

test('fill test: if it does not fill, the rest is cancelled', async () => {
  const ex = fakeExchange({ fills: false });
  const out = collect();
  assert.strictEqual(await fillTest(ex, 'buy', out, { sleep: noSleep }), false);
  assert.strictEqual(ex.openCount(), 0);
  assert.ok(out.lines.some((l) => /not filled within 15s/.test(l)));
});
