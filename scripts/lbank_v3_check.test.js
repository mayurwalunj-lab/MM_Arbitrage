'use strict';

// Run: node --test scripts/lbank_v3_check.test.js
// The order tests run against a simulated exchange — nothing reaches LBank.
const test = require('node:test');
const assert = require('node:assert');
const { parseArgs, testOrderId, sizeFor, placeAndCancel, cancelAllCheck, fillTest, multiTest, loadTest, MAX_TEST_USD } = require('./lbank_v3_check');

const noSleep = async () => {};

// A tiny in-memory L1X/USDT exchange with the LbankV3 method names. Resting
// orders lock their funds; it refuses orders past +-50% of the last price
// (priceLimit) and orders bigger than the free balance (fundsCheck), with
// LBank-style messages. lockedField: where the raw wallet row reports locked
// funds ('assetFrozenAmount' is what shared/lbank_v3.js reads).
function fakeExchange({ bid = 6.97, ask = 7.03, usdt = 20, l1x = 5, echoCid = true, fills = true, cancelFails = 0, lookupFails = false,
  priceLimit = true, fundsCheck = true, lockedField = 'assetFrozenAmount', rateLimitAfter = Infinity, rateLimitCount = 0 } = {}) {
  const orders = new Map();
  let n = 0;
  let creates = 0;
  let limitedLeft = rateLimitCount;
  let cancelFailsLeft = cancelFails;
  const last = (bid + ask) / 2;
  const bal = { USDT: { free: usdt, used: 0 }, L1X: { free: l1x, used: 0 } };
  const lockOf = (o) => (o.side === 'buy' ? ['USDT', (o.amount - o.filled) * o.price] : ['L1X', o.amount - o.filled]);
  const unlock = (o) => { const [cur, v] = lockOf(o); bal[cur].used -= v; bal[cur].free += v; };
  const row = (cur) => ({ currency: cur, availableBalance: String(bal[cur].free), assetFrozenAmount: lockedField === 'assetFrozenAmount' ? String(bal[cur].used) : '0', lockedAmount: lockedField === 'lockedAmount' ? String(bal[cur].used) : '' });
  const parsed = (cur) => ({ free: bal[cur].free, used: lockedField === 'assetFrozenAmount' ? bal[cur].used : 0 });
  const view = (o) => ({ ...o, remaining: o.amount - o.filled, clientOrderId: echoCid ? o.clientOrderId : undefined });
  const ex = {
    orders, bal,
    market: () => ({ id: 'l1x_usdt', priceStep: '0.0001', amountStep: '0.01', limits: { cost: { min: 1 }, amount: { min: 0.01 } } }),
    loadMarkets: async () => {},
    priceToPrecision: (_s, p) => Number(p).toFixed(4),
    amountToPrecision: (_s, a) => (Math.floor(Number(a) * 100 + 1e-9) / 100).toFixed(2),
    fetchOrderBook: async () => ({ bids: [[bid, 10]], asks: [[ask, 10]] }),
    fetchTicker: async () => ({ last: (bid + ask) / 2 }),
    fetchBalance: async () => ({ USDT: parsed('USDT'), L1X: parsed('L1X'), info: { currencyWalletList: [row('USDT'), row('L1X')] } }),
    createOrder: async (_s, type, side, amount, price, params) => {
      creates++;
      if (creates > rateLimitAfter && limitedLeft > 0) { limitedLeft--; throw new Error('lbank v3 /api/v3/order/create 2020020: Too many visits'); }
      const o = { side, type, price: Number(price), amount: Number(amount), filled: 0, status: 'open', clientOrderId: params.clientOrderId };
      if (priceLimit && (o.price < last * 0.5 || o.price > last * 1.5)) throw new Error('lbank v3 /api/v3/order/create 2022024: The order price exceeds the price limitation');
      const [cur, need] = lockOf(o);
      if (fundsCheck && need > bal[cur].free + 1e-9) throw new Error('lbank v3 /api/v3/order/create 2022038: Insufficient balance');
      const id = `o${++n}`;
      o.id = id;
      const crosses = side === 'buy' ? o.price >= ask : o.price <= bid;
      if (crosses && fills) {
        o.filled = o.amount; o.status = 'closed';
        if (side === 'buy') { bal.USDT.free -= o.amount * o.price; bal.L1X.free += o.amount; }
        else { bal.L1X.free -= o.amount; bal.USDT.free += o.amount * o.price; }
      } else { bal[cur].free -= need; bal[cur].used += need; }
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
      const o = orders.get(String(id)); if (o && o.status === 'open') { o.status = 'canceled'; unlock(o); } return { id };
    },
    cancelAllOrders: async () => {
      const open = [...orders.values()].filter((o) => o.status === 'open');
      for (const o of open) { o.status = 'canceled'; unlock(o); }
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
  assert.strictEqual(parseArgs(['test', '--multi-test']).bad, null);
  assert.match(parseArgs(['grid', '--multi-test', '--live-account']).bad, /only on the test account/);
  assert.match(parseArgs(['--multi-test']).bad, /name the account/);
  assert.strictEqual(parseArgs(['test', '--load-test']).bad, null);
  assert.match(parseArgs(['grid', '--load-test', '--live-account']).bad, /only on the test account/);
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

const placedOrders = (ex) => [...ex.orders.values()];

test('multi test: limit refused, 3 open + batch, locked read, funds refused, cancel-all — nothing fills or stays open', async () => {
  const ex = fakeExchange({ usdt: 3.72, l1x: 3.18 }); // the test account's real balance
  const out = collect();
  assert.strictEqual(await multiTest(ex, 'buy', out, { sleep: noSleep }), true, out.lines.join('\n'));
  assert.strictEqual(ex.openCount(), 0);
  const placed = placedOrders(ex);
  assert.strictEqual(placed.length, 3); // the two refused orders never reached the book
  for (const o of placed) {
    assert.strictEqual(o.filled, 0);
    assert.ok(o.price <= 6.97 * 0.9 + 1e-9, `price ${o.price} is not 10%+ under the bid`);
    assert.ok(o.amount * o.price < 1.2, `order $${o.amount * o.price} is not minimum size`);
  }
  assert.ok(Math.abs(ex.bal.USDT.free - 3.72) < 1e-9 && ex.bal.USDT.used < 1e-9, 'funds all released');
  const text = out.lines.join('\n');
  for (const re of [/✅ price limit.*alerts reason "limit"/, /✅ all 3 in open orders/, /✅ batch lookup of all 3 in one call.*: 3 returned, all open/,
    /✅ locked USDT while the orders are open/, /✅ order bigger than the free USDT is refused.*alerts reason "funds"/, /✅ all 3 show cancelled/, /✅ nothing left open/]) {
    assert.match(text, re);
  }
});

test('multi test: sell side, 10%+ above the market', async () => {
  const ex = fakeExchange({ usdt: 0, l1x: 3.18 });
  const out = collect();
  assert.strictEqual(await multiTest(ex, 'sell', out, { sleep: noSleep }), true, out.lines.join('\n'));
  assert.strictEqual(ex.openCount(), 0);
  for (const o of placedOrders(ex)) assert.ok(o.price >= 7.03 * 1.1 - 1e-9 && o.filled === 0);
  assert.match(out.lines.join('\n'), /✅ order bigger than the free L1X is refused/);
});

test('multi test: locked funds reported in lockedAmount → says to read lockedAmount', async () => {
  const ex = fakeExchange({ usdt: 3.72, lockedField: 'lockedAmount' });
  const out = collect();
  assert.strictEqual(await multiTest(ex, 'buy', out, { sleep: noSleep }), false);
  assert.match(out.lines.join('\n'), /❌ locked USDT.*should read lockedAmount/);
  assert.strictEqual(ex.openCount(), 0); // later steps still ran and cancelled everything
});

test('multi test: if LBank accepts the 60% order it is cancelled at once and reported', async () => {
  const ex = fakeExchange({ usdt: 3.72, priceLimit: false });
  const out = collect();
  assert.strictEqual(await multiTest(ex, 'buy', out, { sleep: noSleep }), false);
  const text = out.lines.join('\n');
  assert.match(text, /❌ price limit.*LBank accepted/);
  assert.match(text, /🧹 LBank accepted it — cancelled/);
  assert.strictEqual(ex.openCount(), 0);
  assert.ok(placedOrders(ex).every((o) => o.filled === 0));
});

test('multi test: if LBank accepts the too-big order it is cancelled and reported', async () => {
  const ex = fakeExchange({ usdt: 3.72, fundsCheck: false });
  const out = collect();
  assert.strictEqual(await multiTest(ex, 'buy', out, { sleep: noSleep }), false);
  assert.match(out.lines.join('\n'), /❌ order bigger than the free USDT is refused: LBank accepted/);
  assert.strictEqual(ex.openCount(), 0);
});

test('multi test: not enough for three orders → nothing placed', async () => {
  const ex = fakeExchange({ usdt: 2 });
  await assert.rejects(multiTest(ex, 'buy', collect(), { sleep: noSleep }), /free USDT for three orders/);
  assert.strictEqual(placedOrders(ex).length, 0);
});

test('load test: 15 sells + 3 buys back to back, all found, cancelled one by one — nothing fills or stays open', async () => {
  const ex = fakeExchange({ usdt: 3.72, l1x: 3.18 }); // the test account's real balance
  const out = collect();
  assert.strictEqual(await loadTest(ex, out, { sleep: noSleep }), true, out.lines.join('\n'));
  const placed = placedOrders(ex);
  assert.strictEqual(placed.filter((o) => o.side === 'sell').length, 15);
  assert.strictEqual(placed.filter((o) => o.side === 'buy').length, 3);
  for (const o of placed) {
    assert.strictEqual(o.filled, 0);
    assert.strictEqual(o.status, 'canceled');
    if (o.side === 'sell') assert.ok(o.price >= 7.03 * 1.1 - 1e-9 && o.price <= 7.03 * 1.14 + 1e-3, `sell @ ${o.price}`);
    else assert.ok(o.price <= 6.97 * 0.9 + 1e-9 && o.price >= 6.97 * 0.86 - 1e-3, `buy @ ${o.price}`);
  }
  assert.strictEqual(ex.openCount(), 0);
  assert.ok(Math.abs(ex.bal.L1X.free - 3.18) < 1e-9 && Math.abs(ex.bal.USDT.free - 3.72) < 1e-9, 'funds all released');
  const text = out.lines.join('\n');
  for (const re of [/✅ place 18 orders back to back/, /✅ all 18 in the open orders/, /✅ batch lookup of all 18 in one call.*18 returned, all open/,
    /✅ 5 rounds of ticker/, /✅ cancel all 18 one by one/, /✅ all show cancelled, nothing filled/, /✅ nothing left open/, /⏱️  place: 18 call/, /✅ no rate-limit errors in \d+ calls: none/]) {
    assert.match(text, re);
  }
});

test('load test: short of USDT → fewer buys, sells still run', async () => {
  const ex = fakeExchange({ usdt: 1.5, l1x: 3.18 });
  const out = collect();
  assert.strictEqual(await loadTest(ex, out, { sleep: noSleep }), true, out.lines.join('\n'));
  assert.strictEqual(placedOrders(ex).filter((o) => o.side === 'buy').length, 1);
  assert.match(out.lines.join('\n'), /only 1 of 3 buys fit/);
  assert.strictEqual(ex.openCount(), 0);
});

test('load test: not enough L1X for the sells → nothing placed', async () => {
  const ex = fakeExchange({ l1x: 1 });
  await assert.rejects(loadTest(ex, collect(), { sleep: noSleep }), /free L1X for 15 sells/);
  assert.strictEqual(placedOrders(ex).length, 0);
});

test('load test: LBank rate-limits some orders → reported, and every placed order is still cancelled', async () => {
  const ex = fakeExchange({ usdt: 3.72, l1x: 3.18, rateLimitAfter: 10, rateLimitCount: 3 });
  const out = collect();
  assert.strictEqual(await loadTest(ex, out, { sleep: noSleep }), false);
  const text = out.lines.join('\n');
  assert.match(text, /❌ place 18 orders.*15 of 18 placed.*Too many visits/);
  assert.match(text, /❌ no rate-limit errors in \d+ calls: 3 call\(s\) hit LBank's rate limit/);
  assert.match(text, /⏱️  place: 18 call\(s\).*3 failed/);
  assert.strictEqual(ex.openCount(), 0);
});
